import Foundation

/// One HTTP answer from the companion.
public struct HTTPReply: Sendable {
    public var status: Int
    public var body: Data
    public var headers: [String: String]
    public init(status: Int, body: Data, headers: [String: String] = [:]) { self.status = status; self.body = body; self.headers = headers }
    public func header(_ name: String) -> String? { headers.first { $0.key.caseInsensitiveCompare(name) == .orderedSame }?.value }
}

/// A transport failure, in the codes the screens turn into words.
public struct TransportError: Error, Equatable, Sendable {
    /// `network`, `timeout`, `certificate`, `certificate-changed`, `too-large` or `cancelled`.
    public var code: String
    public init(_ code: String) { self.code = code }
}

/// Who the server must be for a request.
public enum TrustPolicy: Sendable {
    /// The paired companion: its pin when it has one (v1 certificate, v2 public key), else system trust.
    case record(PairingRecord)
    /// A pairing attempt at one address, pinned like the record it would become.
    case pending(PairingRecord)
    /// Nearby pairing: trust on first use, then only that key. `seen` carries S between requests.
    case nearby(base: URL, seen: NearbySeen)
}

/// The key a nearby session saw first (S), shared by its requests.
public final class NearbySeen: @unchecked Sendable {
    private let lock = NSLock()
    private var value: Data?
    public init() {}
    public var key: Data? { lock.lock(); defer { lock.unlock() }; return value }
    func set(_ key: Data) { lock.lock(); value = key; lock.unlock() }
}

/// Sends requests to the companion. The default is `PinnedTransport`; tests supply their own.
public protocol HTTPTransport: Sendable {
    func send(_ request: URLRequest, trust: TrustPolicy, limit: Int, resourceTimeout: TimeInterval) async throws -> HTTPReply
    /// Calls response once, then each bounded line in order on the calling task. Error bodies are bounded too.
    func lines(_ request: URLRequest, trust: TrustPolicy, lineLimit: Int,
               response: (HTTPReply) throws -> Void, line: (Data) throws -> Void) async throws
    /// A reply written to a file as it arrives (a scan can be tens of MB): never held in memory whole. The file is the
    /// caller's to move or delete; an error reply comes back with its (bounded) body and no file.
    func download(_ request: URLRequest, trust: TrustPolicy, limit: Int, resourceTimeout: TimeInterval) async throws -> (reply: HTTPReply, file: URL?)
}

public extension HTTPTransport {
    func lines(_ request: URLRequest, trust: TrustPolicy, lineLimit: Int,
               response: (HTTPReply) throws -> Void, line: (Data) throws -> Void) async throws {
        throw CompanionError.unsupported
    }

    /// Through `send` (test transports): the reply's body written to a temporary file.
    func download(_ request: URLRequest, trust: TrustPolicy, limit: Int, resourceTimeout: TimeInterval) async throws -> (reply: HTTPReply, file: URL?) {
        let reply = try await send(request, trust: trust, limit: limit, resourceTimeout: resourceTimeout)
        guard reply.status == 200 else { return (reply, nil) }
        let file = FileManager.default.temporaryDirectory.appending(path: "download-\(UUID().uuidString)")
        try reply.body.write(to: file)
        return (HTTPReply(status: reply.status, body: Data(), headers: reply.headers), file)
    }
}

/// Keeps the bound before allocation, including a peer that never sends a newline.
struct HTTPLineBuffer {
    let limit: Int
    // Keep the array allocation across frames. Appending to Data once per
    // byte of a JPEG was the most expensive step in the stream.
    private var bytes: [UInt8] = []
    init(limit: Int) { self.limit = limit }
    mutating func append(_ byte: UInt8) throws -> Data? {
        guard bytes.count < limit else { throw TransportError("too-large") }
        if byte == 10 { let complete = Data(bytes); bytes.removeAll(keepingCapacity: true); return complete }
        bytes.append(byte)
        return nil
    }
    mutating func append(_ chunk: Data, emit: (Data) throws -> Void) throws {
        var cursor = chunk.startIndex
        let end = chunk.endIndex
        while cursor < end {
            if let nl = chunk[cursor..<end].firstIndex(of: 10) {
                let segmentLen = chunk.distance(from: cursor, to: nl)
                guard bytes.count + segmentLen < limit else { throw TransportError("too-large") }
                if bytes.isEmpty {
                    try emit(Data(chunk[cursor..<nl]))
                } else {
                    bytes.append(contentsOf: chunk[cursor..<nl])
                    let complete = Data(bytes)
                    bytes.removeAll(keepingCapacity: true)
                    try emit(complete)
                }
                cursor = chunk.index(after: nl)
            } else {
                let remainingLen = chunk.distance(from: cursor, to: end)
                guard bytes.count + remainingLen <= limit else { throw TransportError("too-large") }
                bytes.append(contentsOf: chunk[cursor..<end])
                return
            }
        }
    }
    var isEmpty: Bool { bytes.isEmpty }
}

/// URLSession with exactly the pinning the app has always used: a pinned companion is trusted only by its
/// certificate or key, on its own host and port; redirects are refused; replies over `limit` bytes are cut
/// off as they arrive, never buffered first.
public struct PinnedTransport: HTTPTransport {
    public init() {}

    public func send(_ request: URLRequest, trust: TrustPolicy, limit: Int, resourceTimeout: TimeInterval) async throws -> HTTPReply {
        let exchange = Exchange(trust: trust, limit: limit)
        let pooled = SessionPool.shared.session(for: trust, resourceTimeout: resourceTimeout)
        let session = pooled ?? {
            let configuration = URLSessionConfiguration.ephemeral
            configuration.urlCache = nil
            configuration.httpShouldSetCookies = false
            configuration.timeoutIntervalForRequest = request.timeoutInterval
            configuration.timeoutIntervalForResource = resourceTimeout
            return URLSession(configuration: configuration)
        }()
        defer { if pooled == nil { session.finishTasksAndInvalidate() } }
        let task = session.dataTask(with: request)
        task.delegate = exchange
        do {
            let reply = try await withTaskCancellationHandler {
                try await withCheckedThrowingContinuation { continuation in
                    exchange.start(task, continuation)
                }
            } onCancel: {
                task.cancel()
            }
            if let reused = exchange.reusedConnection { MediaTrace.record("request.connection", ["reused": String(reused)]) }
            return reply
        } catch {
            if exchange.rejectedPin { SessionPool.shared.drop(trust) }
            throw error
        }
    }

    /// A URLSession download task, pinned as every request is: the reply goes to disk as it arrives. Over `limit` (by
    /// its declared length, or by what arrived) the file is deleted and the transfer refused.
    public func download(_ request: URLRequest, trust: TrustPolicy, limit: Int, resourceTimeout: TimeInterval) async throws -> (reply: HTTPReply, file: URL?) {
        let delegate = TrustDelegate(trust: trust)
        // The paired Mac's files share one session, so they share its connections: one TLS handshake, then each picture
        // and model rides the open connection (audit row 3: a new session, and handshake, for every file).
        let pooled = SessionPool.shared.session(for: trust, resourceTimeout: resourceTimeout)
        let session = pooled ?? {
            let configuration = URLSessionConfiguration.ephemeral
            configuration.urlCache = nil
            configuration.httpShouldSetCookies = false
            configuration.timeoutIntervalForRequest = request.timeoutInterval
            configuration.timeoutIntervalForResource = resourceTimeout
            return URLSession(configuration: configuration)
        }()
        defer { if pooled == nil { session.finishTasksAndInvalidate() } }
        let file: URL, answer: URLResponse
        do { (file, answer) = try await session.download(for: request, delegate: delegate) }
        catch {
            if Task.isCancelled || error is CancellationError { throw TransportError("cancelled") }
            if delegate.rejectedPin { SessionPool.shared.drop(trust) }
            throw TransportError(delegate.rejectedPin ? "certificate-changed" : Self.code(for: error))
        }
        if let reused = delegate.reusedConnection { MediaTrace.record("request.connection", ["reused": String(reused)]) }
        var headers: [String: String] = [:]
        for (key, value) in (answer as? HTTPURLResponse)?.allHeaderFields ?? [:] {
            if let key = key as? String, let value = value as? String { headers[key] = value }
        }
        let status = (answer as? HTTPURLResponse)?.statusCode ?? 0
        let size = (try? FileManager.default.attributesOfItem(atPath: file.path)[.size] as? Int) ?? 0
        guard status == 200 else {
            // An error reply is a few bytes of JSON: read it (bounded) and drop the file.
            let body = size <= 16_384 ? ((try? Data(contentsOf: file)) ?? Data()) : Data()
            try? FileManager.default.removeItem(at: file)
            return (HTTPReply(status: status, body: body, headers: headers), nil)
        }
        guard size <= limit, answer.expectedContentLength <= Int64(limit) else {
            try? FileManager.default.removeItem(at: file)
            throw TransportError("too-large")
        }
        // URLSession owns the file it hands back and may remove it once the session is invalidated or the call returns.
        // The caller is promised a file that is its own to move or delete, so it is moved to one of ours at once (review
        // of #527, part 2, F1).
        let kept = FileManager.default.temporaryDirectory.appending(path: "download-\(UUID().uuidString)")
        do { try FileManager.default.moveItem(at: file, to: kept) }
        catch { try? FileManager.default.removeItem(at: file); throw TransportError("network") }
        return (HTTPReply(status: status, body: Data(), headers: headers), kept)
    }

    public func lines(_ request: URLRequest, trust: TrustPolicy, lineLimit: Int,
                      response: (HTTPReply) throws -> Void, line: (Data) throws -> Void) async throws {
        do {
            // A cancel must never invalidate the session before the task has been made. URLSession raises an
            // Objective-C exception for a task made on an invalidated session; no Swift `catch` sees it and the app
            // dies. A camera view that went away as its stream started did exactly that (Nov 10: 24 simulator crash
            // reports, all here). So a cancel stops the task, and the session stays valid until this returns.
            try Task.checkCancellation()
            let configuration = URLSessionConfiguration.ephemeral
            configuration.urlCache = nil
            configuration.httpShouldSetCookies = false
            configuration.timeoutIntervalForRequest = request.timeoutInterval
            configuration.timeoutIntervalForResource = 86_400
            let (stream, continuation) = AsyncThrowingStream<LineStreamEvent, Error>.makeStream()
            let delegate = LineStreamDelegate(trust: trust, continuation: continuation)
            let session = URLSession(configuration: configuration, delegate: delegate, delegateQueue: nil)
            defer {
                continuation.finish()
                session.invalidateAndCancel()
            }
            let task = session.dataTask(with: request)
            try await withTaskCancellationHandler {
                task.resume()
                var iterator = stream.makeAsyncIterator()
                guard let first = try await iterator.next() else {
                    try Task.checkCancellation()
                    throw TransportError("network")
                }
                guard case .response(var reply) = first else { throw TransportError("network") }
                if reply.status != 200 {
                    while let event = try await iterator.next() {
                        try Task.checkCancellation()
                        if case .chunk(let chunk) = event {
                            guard reply.body.count + chunk.count <= 16_384 else { throw TransportError("too-large") }
                            reply.body.append(chunk)
                        }
                    }
                    try Task.checkCancellation()
                    try response(reply)
                    return
                }
                try response(reply)
                var buffer = HTTPLineBuffer(limit: lineLimit)
                while let event = try await iterator.next() {
                    if case .chunk(let chunk) = event {
                        // The cancellation handler stops the network task even on an
                        // incomplete line. Check before delivering each buffered frame.
                        try buffer.append(chunk) { complete in
                            try Task.checkCancellation()
                            try line(complete)
                        }
                    }
                }
                try Task.checkCancellation()
                guard buffer.isEmpty else { throw TransportError("network") }
            } onCancel: {
                task.cancel()
                continuation.finish(throwing: CancellationError())
            }
        } catch {
            if Task.isCancelled || error is CancellationError { throw TransportError("cancelled") }
            if error is CompanionError || error is TransportError { throw error }
            throw TransportError(Self.code(for: error))
        }
    }

    static func code(for error: Error) -> String {
        let error = error as NSError
        guard error.domain == NSURLErrorDomain else { return "network" }
        if error.code == NSURLErrorCancelled { return "cancelled" }
        if error.code <= NSURLErrorSecureConnectionFailed && error.code >= NSURLErrorClientCertificateRequired { return "certificate" }
        if error.code == NSURLErrorTimedOut { return "timeout" }
        return "network"
    }

    /// Shared by buffered and streaming requests: redirects never bypass the paired endpoint's pin.
    private class TrustDelegate: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
        let trust: TrustPolicy
        private let lock = NSLock()
        private var pinRejected = false
        private var reused: Bool?
        var rejectedPin: Bool { lock.lock(); defer { lock.unlock() }; return pinRejected }
        /// Whether the request rode a connection already open (`URLSessionTaskTransactionMetrics.isReusedConnection`).
        var reusedConnection: Bool? { lock.lock(); defer { lock.unlock() }; return reused }
        init(trust: TrustPolicy) { self.trust = trust }

        func urlSession(_ session: URLSession, task: URLSessionTask, didFinishCollecting metrics: URLSessionTaskMetrics) {
            lock.lock(); reused = metrics.transactionMetrics.last?.isReusedConnection; lock.unlock()
        }

        func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                        newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
            completionHandler(nil)
        }

        func urlSession(_ session: URLSession, task: URLSessionTask, didReceive challenge: URLAuthenticationChallenge,
                        completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
            let space = challenge.protectionSpace
            guard space.authenticationMethod == NSURLAuthenticationMethodServerTrust, let serverTrust = space.serverTrust else {
                completionHandler(.performDefaultHandling, nil); return
            }
            let leaf = CompanionTrust.leaf(serverTrust)
            switch trust {
            case .record(let record), .pending(let record):
                guard record.pin != nil else { completionHandler(.performDefaultHandling, nil); return }
                if CompanionTrust.accepts(record: record, host: space.host, port: space.port, leafCertificate: leaf) {
                    completionHandler(.useCredential, URLCredential(trust: serverTrust))
                } else {
                    lock.lock(); pinRejected = true; lock.unlock()
                    completionHandler(.cancelAuthenticationChallenge, nil)
                }
            case .nearby(let base, let seen):
                if let key = NearbyCrypto.trust(host: space.host, port: space.port, leafCertificate: leaf, base: base, seen: seen.key) {
                    seen.set(key)
                    completionHandler(.useCredential, URLCredential(trust: serverTrust))
                } else {
                    lock.lock(); pinRejected = seen.key != nil; lock.unlock()
                    completionHandler(.cancelAuthenticationChallenge, nil)
                }
            }
        }

    }

    private final class Exchange: TrustDelegate, URLSessionDataDelegate, @unchecked Sendable {
        let limit: Int
        private let lock = NSLock()
        private var continuation: CheckedContinuation<HTTPReply, Error>?
        private var received = Data()
        private var status = 0
        private var headers: [String: String] = [:]
        private var tooLarge = false

        init(trust: TrustPolicy, limit: Int) { self.limit = limit; super.init(trust: trust) }

        func start(_ task: URLSessionDataTask, _ continuation: CheckedContinuation<HTTPReply, Error>) {
            lock.lock(); self.continuation = continuation; lock.unlock()
            task.resume()
        }

        func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
                        completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
            lock.lock()
            if response.expectedContentLength > Int64(limit) { tooLarge = true; lock.unlock(); completionHandler(.cancel); return }
            status = (response as? HTTPURLResponse)?.statusCode ?? 0
            for (key, value) in (response as? HTTPURLResponse)?.allHeaderFields ?? [:] {
                if let key = key as? String, let value = value as? String { headers[key] = value }
            }
            lock.unlock()
            completionHandler(.allow)
        }

        func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
            lock.lock()
            if data.count > limit - min(limit, received.count) { tooLarge = true; lock.unlock(); dataTask.cancel(); return }
            received.append(data)
            lock.unlock()
        }

        func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
            lock.lock()
            let continuation = self.continuation; self.continuation = nil
            let result: Result<HTTPReply, Error>
            if tooLarge { result = .failure(TransportError("too-large")) }
            else if let error {
                result = .failure(TransportError(rejectedPin ? "certificate-changed" : PinnedTransport.code(for: error)))
            } else { result = .success(HTTPReply(status: status, body: received, headers: headers)) }
            lock.unlock()
            continuation?.resume(with: result)
        }
    }

    private enum LineStreamEvent: Sendable {
        case response(HTTPReply)
        case chunk(Data)
    }

    private final class LineStreamDelegate: TrustDelegate, URLSessionDataDelegate, @unchecked Sendable {
        private let continuation: AsyncThrowingStream<LineStreamEvent, Error>.Continuation

        init(trust: TrustPolicy, continuation: AsyncThrowingStream<LineStreamEvent, Error>.Continuation) {
            self.continuation = continuation
            super.init(trust: trust)
        }

        func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
                        completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
            var headers: [String: String] = [:]
            for (key, value) in (response as? HTTPURLResponse)?.allHeaderFields ?? [:] {
                if let key = key as? String, let value = value as? String { headers[key] = value }
            }
            let status = (response as? HTTPURLResponse)?.statusCode ?? 0
            continuation.yield(.response(HTTPReply(status: status, body: Data(), headers: headers)))
            completionHandler(.allow)
        }

        func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
            if !data.isEmpty { continuation.yield(.chunk(data)) }
        }

        func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
            if let error {
                continuation.finish(throwing: TransportError(rejectedPin ? "certificate-changed" : PinnedTransport.code(for: error)))
            } else {
                continuation.finish()
            }
        }
    }
}

/// One URLSession per paired Mac (its pin, address and transfer budget), kept for the app's life, so file transfers reuse
/// open connections. Only the paired record is pooled: a pairing attempt and nearby pairing keep a session per request.
/// The session has no delegate of its own; each task's delegate checks the pin. With no session delegate, URLSession
/// gives the server-trust challenge to the task's delegate (Apple, `URLSessionTaskDelegate.urlSession(_:task:didReceive:
/// completionHandler:)`), and a connection is only reused within the session it was checked in, so a reused connection
/// is always one this pin accepted.
final class SessionPool: @unchecked Sendable {
    static let shared = SessionPool()
    private let lock = NSLock()
    private var sessions: [String: URLSession] = [:]
    private var order: [String] = []

    private static func key(_ trust: TrustPolicy) -> String? {
        guard case .record(let record) = trust, let base = record.requestBaseURL else { return nil }
        return [record.publicKeySha256 ?? "", record.certificateSha256 ?? "", base.scheme ?? "", base.host ?? "", String(base.port ?? 0)].joined(separator: "|")
    }

    func session(for trust: TrustPolicy, resourceTimeout: TimeInterval) -> URLSession? {
        guard let identity = Self.key(trust) else { return nil }
        let key = identity + "|" + String(Int(resourceTimeout))
        return lock.withLock {
            if let session = sessions[key] { return session }
            let configuration = URLSessionConfiguration.ephemeral
            configuration.urlCache = nil
            configuration.httpShouldSetCookies = false
            configuration.timeoutIntervalForResource = resourceTimeout
            configuration.timeoutIntervalForRequest = 90  // a file transfer's inactivity limit (`fetchFile`)
            configuration.httpMaximumConnectionsPerHost = 4
            let session = URLSession(configuration: configuration)
            sessions[key] = session; order.append(key)
            // Another address or a new pairing makes a new session; the oldest goes.
            while order.count > 6 { let old = order.removeFirst(); sessions.removeValue(forKey: old)?.finishTasksAndInvalidate() }
            return session
        }
    }

    /// A pin was refused on this Mac's session: it is not used again.
    func drop(_ trust: TrustPolicy) {
        guard let identity = Self.key(trust) else { return }
        lock.withLock {
            for key in sessions.keys where key.hasPrefix(identity + "|") { sessions.removeValue(forKey: key)?.finishTasksAndInvalidate() }
            order.removeAll { $0.hasPrefix(identity + "|") }
        }
    }
}
