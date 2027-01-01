import Foundation

/// A photo can only create a new draft. Never decode a library ID from a scan.
public struct FilamentPhotoScan: Decodable, Sendable {
    public let draft: SpareFilamentForm
    public let confidence: String
    public let warnings: [String]
    public let matchedPreset: FilamentPreset?

    public init(from decoder: Decoder) throws {
        struct Draft: Decodable {
            let material, colour: String
            let name, vendor, finish, basePreset, filamentId, notes, source: String?
            let opacity: FilamentOpacity?
            let settings: FilamentSlicerSettings?
        }
        struct Reply: Decodable {
            let draft: Draft
            let confidence: String
            let warnings: [String]?
            let matchedPreset: FilamentPreset?
        }
        let reply = try Reply(from: decoder)
        let fields = reply.draft
        var form = SpareFilamentForm()
        form.material = fields.material
        form.colour = fields.colour
        form.opacity = fields.opacity ?? .infer(colour: fields.colour)
        form.name = fields.name ?? ""
        form.vendor = fields.vendor ?? ""
        form.finish = fields.finish ?? ""
        form.basePreset = fields.basePreset
        form.filamentId = fields.filamentId
        form.settings = fields.settings ?? .init()
        form.notes = fields.notes ?? ""
        form.source = fields.source
        draft = form
        confidence = reply.confidence
        warnings = reply.warnings ?? []
        matchedPreset = reply.matchedPreset
    }
}

/// A refusal in one sentence a screen can show as it is.
public struct CompanionError: Error, Equatable, Sendable {
    public var code: String
    public var message: String
    public init(code: String, message: String) { self.code = code; self.message = message }

    /// The phone has to pair (again) before anything else will work.
    public var needsPairing: Bool { ["pairing-required", "pairing-changed", "certificate-changed", "scope-denied", "pairing"].contains(code) }
    /// Protected storage is temporarily unavailable, without invalidating this pairing.
    public var isLocked: Bool { code == "device-locked" }
    /// The Mac didn't answer: nothing is wrong with the project itself.
    public var isUnreachable: Bool { code == "unreachable" }
    /// An older Mac without this route or field.
    public var isUnsupported: Bool { code == "not-supported" }

    public static let unreachable = CompanionError(code: "unreachable", message: "Your Mac isn't answering. Check it's on and awake, then try again.")
    public static let cancelled = CompanionError(code: "cancelled", message: "Cancelled.")
    public static let unsupported = CompanionError(code: "not-supported", message: "Update Counterpart on your Mac to use this here.")

    static func transport(_ code: String) -> CompanionError {
        switch code {
        case "pairing-required", "scope-denied", "pairing-changed": .init(code: code, message: "Connect to your Mac again.")
        case "certificate-changed": .init(code: code, message: "Your Mac presented a different certificate. Scan a new QR code from it.")
        case "too-large", "payload-too-large": .init(code: "payload-too-large", message: "That file is too large to send.")
        case "invalid-request": .init(code: code, message: "That request isn't allowed.")
        case "cancelled": .cancelled
        case "network", "timeout", "certificate", "unreachable": .unreachable
        default: .init(code: code, message: "Something went wrong talking to your Mac. Try again.")
        }
    }
}

/// The companion's phone API (docs/protocols/objects-api.md), over the paired, pinned connection.
/// Credentials stay in `PairingStore`; every request carries the device token and is pinned like pairing.
public final class CompanionClient: @unchecked Sendable {
    public let pairing: PairingClient
    private let transport: HTTPTransport
    public let cache: URL
    /// What this phone keeps of the paired Mac's projects (`OnDeviceLibrary`): files of the kinds the person keeps are
    /// read from and written to it; anything else uses `cache` as before. Inactive (no Mac set) until the app says which.
    public let library: OnDeviceLibrary
    private let downloads = MediaDownloads()
    /// `X-Scan-Device-Model`: the hardware identifier ("iPhone18,2"), shown in the Mac's device list.
    public let deviceModel: String?
    /// `X-Scan-Device-Name`: the phone's own name, percent-encoded UTF-8; absent when iOS gives only "iPhone".
    public let deviceName: String?

    public static let jsonLimit = 4 * 1024 * 1024
    public static let scanLimit = 64 * 1024 * 1024
    /// The Mac's code for a refusal: `{"error":{"code":…}}` or `{"error":"…"}`.
    static func refusalCode(_ body: Data) -> String? {
        guard let object = try? JSONSerialization.jsonObject(with: body) as? [String: Any] else { return nil }
        if let error = object["error"] as? [String: Any] { return error["code"] as? String }
        return object["error"] as? String
    }
    public static let photoLimit = 25 * 1024 * 1024
    public static let depthLimit = 8 * 1024 * 1024
    static let uuid = "[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}"

    public init(pairing: PairingClient, transport: HTTPTransport = PinnedTransport(), deviceModel: String? = DeviceModel.identifier, deviceName: String? = nil,
                cache: URL = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0].appending(path: "Objects", directoryHint: .isDirectory),
                library: OnDeviceLibrary = OnDeviceLibrary(base: OnDeviceLibrary.defaultBase)) {
        self.pairing = pairing; self.transport = transport; self.cache = cache; self.library = library
        self.deviceModel = deviceModel.flatMap { Pattern("[A-Za-z0-9,._ -]{1,64}").matches($0) ? $0 : nil }
        // Percent-encoded as JavaScript's encodeURIComponent does, so "David’s iPhone" survives the header.
        self.deviceName = deviceName.flatMap { $0.count <= 80 ? Self.encodeURIComponent($0) : nil }
    }

    /// `encodeURIComponent`: everything but ASCII letters, digits and `-_.!~*'()` is percent-encoded (UTF-8).
    static func encodeURIComponent(_ text: String) -> String? {
        var allowed = CharacterSet(charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789")
        allowed.insert(charactersIn: "-_.!~*'()")
        return text.addingPercentEncoding(withAllowedCharacters: allowed)
    }

    // MARK: Routes and scopes

    /// The scope a route needs (its path without the query), or nil when the phone never calls it.
    static func scope(_ method: String, _ path: String) -> String? {
        let one = "/v1/objects/\(uuid)"
        func is_(_ pattern: String) -> Bool { Pattern(pattern).matches(path) }
        switch method {
        case "GET":
            if path == "/v1/printers/mcps" { return "projects:read" }
            if is_("/v1/objects(?:/printers)?") || is_(one) || is_(one + "/passes/(0|[1-9][0-9]{0,15})/activity") { return "projects:read" }
            if is_("/healthz") { return "generation:health" }
            if is_("/v1/events") || is_("/v1/settings") || is_("/v1/settings/cad") || is_("/v1/devices") || path == "/v1/filaments" || path == "/v1/filaments/presets" { return "projects:read" }
            // #691: a multi-part design's part meshes (current/parts/…, versions/<id>/parts/…).
            if is_(one + "/(?:current|versions/[^/]+)/parts/[^/]+\\.stl") { return "projects:read" }
            if is_(one + "/(model\\.stl|current/(?:model\\.stl|use\\.stl|together\\.usdz)|renders/[^/]+|photos/[^/]+|capture/[^/]+|scan/[^/]+|pictures/[^/]+|original/[0-9]+|asks/[^/]+|prints/[^/]+/frames/[^/]+|versions/[^/]+/(?:(?:renders|pictures)/)?[^/]+)") { return "projects:read" }
            if is_(one + "/(filaments|colour-mapping|camera\\.jpg)") || is_("/v1/objects/printers/[^/]+/camera\\.jpg") { return "printer-handoff:use" }
            if is_("/v1/objects/printers/[A-Za-z0-9_-]{1,256}/(route|filaments)") { return "printer-handoff:use" }
        case "PATCH":
            if is_(one) { return "captures:import" }
            if is_(one + "/settings") { return "captures:import" }
            if is_("/v1/settings") { return "projects:write" }
        case "DELETE":
            // A project, or a walk-around's declared list (Remove on a stopped scan, #819), as the Mac checks them.
            if is_(one) || is_(one + "/capture-manifest") { return "captures:import" }
            if is_("/v1/devices/[^/]+") || is_("/v1/filaments/\(uuid)") { return "projects:write" }
        case "PUT":
            if is_(one + "/scan") { return "captures:import" }
            // The Mac also checks printing (`printer-handoff:use`); every phone pairing has both.
            if is_("/v1/objects/printers/[A-Za-z0-9_-]+/(route|mcp)") || path == "/v1/filaments" { return "projects:write" }
        case "POST":
            if is_("/v1/objects") || path == "/v1/objects/plate" || is_(one + "/(start|cancel-pass|duplicate|make-from-scan|locate|corrections|closeup|model|ask|plate-selection|photos|capture|capture-manifest|capture-depth)") { return "captures:import" }
            if is_(one + "/(print|printer|print-confirmation|estimate|estimate/cached|print/pause|print/resume|print/cancel)") { return "printer-handoff:use" }
            if is_("/v1/devices/live-activity-tokens") { return "projects:write" }
            if is_("/v1/settings/(ai/test|fusion/setup|cad/setup)") || path == "/v1/filaments" || path == "/v1/filaments/identify" || path == "/v1/filaments/import" || path == "/v1/filaments/lab" { return "projects:write" }
            if is_("/v1/printers/mcp/[^/]+/update") { return "projects:write" }
            if is_("/v1/objects/printers/[A-Za-z0-9_-]{1,256}/route") { return "printer-handoff:use" }
            if is_("/v1/objects/printers/[A-Za-z0-9_-]{1,256}/(mcp|default|slot)") { return "projects:write" }
            // Add printer… (the Mac also checks printing, `printer-handoff:use`; every phone pairing has both).
            if is_("/v1/printers/setup/(discover|check|obtain|add)") { return "projects:write" }
        default: break
        }
        return nil
    }

    /// The current record, if it is unexpired and holds `scope`.
    private func record(_ scope: String) throws -> PairingRecord {
        let record: PairingRecord?
        do {
            record = try pairing.store.read()
            MediaTrace.record("pairing.read", ["success": "true"])
        } catch {
            MediaTrace.record("pairing.read", ["success": "false", "code": String((error as? PairingError)?.status ?? 0)])
            throw Self.storageFailure(error)
        }
        return try validated(record, for: scope)
    }

    private func validated(_ record: PairingRecord?, for scope: String) throws -> PairingRecord {
        guard let record, record.requestBaseURL != nil, !record.isExpired() else { throw CompanionError.transport("pairing-required") }
        guard record.has(scope: scope) else { throw CompanionError.transport("scope-denied") }
        return record
    }

    private static func storageFailure(_ error: Error) -> CompanionError {
        if (error as? PairingError)?.isLocked == true {
            return CompanionError(code: "device-locked", message: "Unlock your iPhone to load this model.")
        }
        return CompanionError(code: "secure-storage", message: "Your connection couldn't be read securely. Try again.")
    }

    /// One request: pinned, size-limited, and refused afterwards if the pairing changed while it ran.
    public func send(_ method: String, _ path: String, body: Data? = nil, contentType: String = "application/json",
                     limit: Int = CompanionClient.jsonLimit, timeout: TimeInterval = 90, ifNoneMatch: String? = nil) async throws -> HTTPReply {
        try await exchange(method, path, body: body, contentType: contentType, limit: limit, timeout: timeout, ifNoneMatch: ifNoneMatch) {
            let reply = try await self.transport.send($0, trust: $1, limit: limit, resourceTimeout: $2)
            MediaTrace.record("request.response", ["status": String(reply.status), "bytes": String(reply.body.count)])
            return reply
        }
    }

    /// A project file fetched to disk as it arrives (`HTTPTransport.download`): never held in memory whole. The link may
    /// be slow (a busy Mac over Wi-Fi), so the transfer has half an hour; a link that stops sending for 90 s still fails.
    func fetchFile(_ path: String, limit: Int, ifNoneMatch: String? = nil) async throws -> (reply: HTTPReply, file: URL?) {
        try await exchange("GET", path, limit: limit, timeout: 90, ifNoneMatch: ifNoneMatch, resourceTimeout: 1800, discard: { value in
            if let file = value.file { try? FileManager.default.removeItem(at: file) }
        }) {
            let result = try await self.transport.download($0, trust: $1, limit: limit, resourceTimeout: $2)
            let bytes = result.file.flatMap { try? FileManager.default.attributesOfItem(atPath: $0.path)[.size] as? Int } ?? result.reply.body.count
            MediaTrace.record("request.response", ["status": String(result.reply.status), "bytes": String(bytes)])
            return result
        }
    }

    private func exchange<T>(_ method: String, _ path: String, body: Data? = nil, contentType: String = "application/json",
                             limit: Int, timeout: TimeInterval, ifNoneMatch: String? = nil, resourceTimeout fixed: TimeInterval? = nil,
                             discard: (T) -> Void = { _ in },
                             perform: (URLRequest, TrustPolicy, TimeInterval) async throws -> T) async throws -> T {
        guard let scope = Self.scope(method, path.components(separatedBy: "?")[0]) else { throw CompanionError.transport("invalid-request") }
        var attempt = try record(scope)
        // A GET that can't reach the Mac checks its other addresses once, moving to whichever answers.
        for retry in 0...1 {
            guard let base = attempt.requestBaseURL, let token = attempt.token, let device = attempt.deviceId,
                  let url = URL(string: path, relativeTo: base)?.absoluteURL else { throw CompanionError.transport("invalid-request") }
            var request = URLRequest(url: url, timeoutInterval: timeout)
            request.httpMethod = method
            request.httpBody = body
            if let ifNoneMatch { request.setValue(ifNoneMatch, forHTTPHeaderField: "If-None-Match") }
            request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
            request.setValue(device, forHTTPHeaderField: "X-Scan-Device")
            if let deviceModel { request.setValue(deviceModel, forHTTPHeaderField: "X-Scan-Device-Model") }
            if let deviceName { request.setValue(deviceName, forHTTPHeaderField: "X-Scan-Device-Name") }
            if body != nil { request.setValue(contentType, forHTTPHeaderField: "Content-Type") }
            MediaTrace.record("request.start", ["method": method, "route": path.contains("/model.stl") ? "model" : "other", "pairingRead": "true",
                                                "pin": attempt.publicKeySha256 != nil ? "public-key" : attempt.certificateSha256 != nil ? "certificate" : "system",
                                                "endpoint": base.host?.hasSuffix(".local") == true ? "mdns" : base.host?.hasSuffix(".ts.net") == true ? "tailscale" : "ip-or-dns",
                                                "attempt": String(retry)])
            do {
                // Metadata deadlines bound the whole reply, including a peer trickling bytes. Commands and
                // file transfers keep their budgets; event long polls pass their own 40-second timeout.
                let metadata = method == "GET" && limit <= Self.jsonLimit
                let resourceTimeout = fixed ?? (metadata ? timeout + 5 : (body?.count ?? 0) > Self.photoLimit ? 600 : max(180, timeout + 10))
                let reply = try await perform(request, .record(attempt), resourceTimeout)
                do {
                    let latest: PairingRecord?
                    do { latest = try pairing.store.read(); MediaTrace.record("pairing.reread", ["success": "true"]) }
                    catch {
                        MediaTrace.record("pairing.reread", ["success": "false", "code": String((error as? PairingError)?.status ?? 0)])
                        throw Self.storageFailure(error)
                    }
                    guard attempt.isSamePairing(as: latest) else { throw CompanionError.transport("pairing-changed") }
                    MediaTrace.record("request.end")
                    return reply
                } catch { discard(reply); throw error }
            } catch let error as TransportError {
                MediaTrace.record("request.error", ["code": error.code])
                // A long poll that ends early says nothing about the address: only an ordinary request moves it.
                if retry == 0, method == "GET", !path.hasPrefix("/v1/events"), ["network", "timeout"].contains(error.code), (attempt.addresses?.count ?? 0) > 1,
                   let checked = try? await pairing.check(), checked.activeUrl != attempt.activeUrl,
                   let moved = try? self.record(scope) {
                    attempt = moved
                    continue
                }
                throw CompanionError.transport(error.code)
            } catch {
                MediaTrace.record("request.error", ["code": (error as? CompanionError)?.code ?? String((error as NSError).code)])
                throw error
            }
        }
        throw CompanionError.unreachable
    }

    /// Request body byte budget aligned with the companion's HTTP & local-control limits.
    static func jsonRequestLimit(_ method: String, _ path: String) -> Int {
        if (method == "POST" || method == "DELETE") && path.hasSuffix("/capture-manifest") {
            return 256 * 1024
        }
        guard method == "POST" else { return 16 * 1024 }
        if path.hasSuffix("/start") { return 128 * 1024 }
        if path == "/v1/filaments/lab" || path.hasSuffix("/estimate") || path.hasSuffix("/estimate/cached") || path.hasSuffix("/print") {
            return 64 * 1024
        }
        return 16 * 1024
    }

    /// A JSON request and its decoded reply, with the Mac's refusals in plain words.
    public func request<T: Decodable>(_ method: String, _ path: String, json: [String: Any]? = nil, as type: T.Type,
                                      timeout: TimeInterval = 90) async throws -> T {
        var body: Data?
        if let json {
            guard JSONSerialization.isValidJSONObject(json), let data = try? JSONSerialization.data(withJSONObject: json) else {
                throw CompanionError.transport("invalid-request")
            }
            guard data.count <= Self.jsonRequestLimit(method, path) else { throw CompanionError.transport("invalid-request") }
            body = data
        }
        let reply = try await send(method, path, body: body, timeout: timeout)
        return try Self.decode(reply, path: path, as: type)
    }

    static func decode<T: Decodable>(_ reply: HTTPReply, path: String, as type: T.Type) throws -> T {
        if (200..<300).contains(reply.status) {
            do { return try JSONDecoder().decode(T.self, from: reply.body) }
            catch { throw CompanionError(code: "invalid-response", message: "Your Mac sent something this app doesn't understand. Update both apps.") }
        }
        throw refusal(reply, path: path)
    }

    /// What's missing when an older Mac won't list projects: it has no printer yet (#827), not that it isn't open.
    public static let noPrinterYet = "Add your printer on your Mac first: in Counterpart, open Settings › Printers."

    /// The Mac's refusal in plain words. A 409's message is written for the person, so it's shown as is.
    static func refusal(_ reply: HTTPReply, path: String) -> CompanionError {
        let error = JSONValue.object(from: reply.body)?["error"]?.object
        let message = error?["message"]?.string, code = error?["code"]?.string
        let newer = path.hasPrefix("/v1/events") || path.hasPrefix("/v1/settings") || path.hasSuffix("/camera.jpg") || path.contains("/print/")
            || path.hasSuffix("/estimate") || path.hasSuffix("/estimate/cached") || path.hasSuffix("/cancel-pass") || path.contains("/asks/") || path.hasPrefix("/v1/devices") || path.hasSuffix("/settings")
            || path.hasPrefix("/v1/printers/") || path == "/v1/filaments" || path.hasPrefix("/v1/filaments/") || path == "/v1/objects/plate"
            || (path.hasPrefix("/v1/objects/printers/") && (path.hasSuffix("/route") || path.hasSuffix("/mcp")))
        switch reply.status {
        case 401, 403: return CompanionError(code: "pairing", message: "Connect to your Mac again.")
        // #827: only a companion from before the fix refuses the project list, and it does so when no printer is set up.
        // A newer companion refuses it only when it runs without a capture folder; that companion is unsupported (the
        // Mac app's agent always has one), so it isn't told apart here (review F8).
        case 404 where path == "/v1/objects": return CompanionError(code: "not-set-up", message: Self.noPrinterYet)
        case 404 where path.hasPrefix("/v1/objects/") && path.hasSuffix("/filaments"): return CompanionError(code: "not-set-up", message: "Update Counterpart on your Mac to choose a filament here.")
        case 404 where path.hasSuffix("/colour-mapping"): return CompanionError(code: "not-set-up", message: "Update Counterpart on your Mac to choose a spool for each colour here.")
        case 404 where path.hasSuffix("/camera.jpg") && code == "not-found" && message?.contains("camera") == true:
            return CompanionError(code: "no-camera", message: "This printer has no camera Counterpart can use.")
        case 404 where newer || code == "method-not-allowed": return .unsupported
        case 405: return .unsupported
        // The Mac's own sentence, whatever the status, when it says the message is written for the person.
        case _ where !(error?["sentence"]?.string ?? "").isEmpty: return CompanionError(code: code ?? "refused", message: error!["sentence"]!.string!)
        // Offered only with `defaultPrinter`, so a 404 is about the printer, not an older companion.
        case 404 where path.hasPrefix("/v1/objects/printers/") && path.hasSuffix("/default"):
            return CompanionError(code: "not-found", message: "That printer is no longer set up on your Mac.")
        case 404: return CompanionError(code: "not-found", message: "This is no longer on your Mac.")
        case 409: return CompanionError(code: "conflict", message: message ?? "Wait until the current step finishes.")
        case 503: return CompanionError(code: "unavailable", message: path.hasSuffix("/camera.jpg") ? "The printer's camera isn't answering right now."
                                        : "The printer isn't answering right now. Try again in a moment.")
        case 400 where code == "invalid-request": return CompanionError(code: "invalid-request", message: "Your Mac didn't accept that. Update Counterpart on your Mac, then try again.")
        default: return CompanionError(code: "failed", message: "Something went wrong on your Mac. Try again.")
        }
    }

    // MARK: Projects

    private struct One: Decodable { var object: Project }
    private struct Many: Decodable { var objects: [Project] }
    private struct Deleted: Decodable { var deleted: Bool }
    private struct SparesReply: Decodable { var spools: [SpareFilament] }
    private struct ActivityReply: Decodable { var activity: [Project.Activity] }

    public func list() async throws -> [Project] { try await request("GET", "/v1/objects", as: Many.self, timeout: 10).objects }
    public func get(_ id: String) async throws -> Project { try await request("GET", "/v1/objects/\(id)", as: One.self, timeout: 10).object }
    /// Creates a project. `kind` is `fit` (make something that fits) or `copy` (copy what you scanned). Without it the
    /// Mac infers it (a scan means copy).
    public func addStarter(_ starter: StarterProject) async throws -> Project {
        try await request("POST", "/v1/objects", json: ["starterId": starter.id], as: One.self).object
    }
    public func create(_ instructions: String, kind: String? = nil, url: URL? = nil, fit: ProjectFit? = nil, destinationId: String? = nil) async throws -> Project {
        try await request("POST", "/v1/objects", json: Self.createBody(instructions, kind: kind, url: url, fit: fit, destinationId: destinationId), as: One.self).object
    }
    /// `instructions` is what the person typed; how a fit's size is settled goes beside it as `fit`, never inside it.
    static func createBody(_ instructions: String, kind: String?, url: URL?, fit: ProjectFit?, destinationId: String? = nil) -> [String: Any] {
        let text = instructions.trimmingCharacters(in: .whitespacesAndNewlines)
        var json: [String: Any] = text.isEmpty ? [:] : ["instructions": text]
        if let kind, ["fit", "copy", "published"].contains(kind) { json["kind"] = kind }
        if let url { json["url"] = url.absoluteString }
        if let fit, kind == "fit", !text.isEmpty { json["fit"] = fit.json }
        if let destinationId = destinationId?.trimmingCharacters(in: .whitespacesAndNewlines), !destinationId.isEmpty {
            json["destinationId"] = destinationId
        }
        return json
    }
    /// A draft's fit choice is sent every time: the fields, or null when the draft is no longer a fit.
    public func updateDraft(_ id: String, instructions: String, kind: String? = nil, fit: ProjectFit? = nil) async throws -> Project {
        try await request("PATCH", "/v1/objects/\(id)", json: Self.draftBody(instructions, kind: kind, fit: fit), as: One.self).object
    }
    static func draftBody(_ instructions: String, kind: String?, fit: ProjectFit?) -> [String: Any] {
        var json: [String: Any] = ["instructions": instructions]
        if let kind, ["fit", "copy"].contains(kind) { json["kind"] = kind }
        json["fit"] = kind == "fit" ? fit?.json ?? NSNull() : NSNull()
        return json
    }
    public func start(_ id: String, captureManifest: [String: Any]? = nil, reasoningEffort: String? = nil) async throws -> Project {
        var json: [String: Any] = captureManifest.map { ["captureManifest": $0] } ?? [:]
        if let reasoningEffort, !reasoningEffort.isEmpty { json["reasoningEffort"] = reasoningEffort }
        return try await request("POST", "/v1/objects/\(id)/start", json: json, as: One.self).object
    }
    /// Separate from normal starts and upload retries. Only the confirmation button uses this path.
    public func startIncompleteCapture(_ id: String, capture: Project.IncompleteCapture) async throws -> Project {
        guard capture.enough else { throw CompanionError(code: "conflict", message: "At least 20 scan photos are needed.") }
        guard capture.canStart else {
            throw CompanionError(code: "conflict", message: "Start this scan on the phone that recorded it or on your Mac.")
        }
        var expected: [String: Any] = ["received": capture.received, "total": capture.total]
        expected["run"] = capture.run
        return try await request("POST", "/v1/objects/\(id)/start",
                                 json: ["allowIncompleteCapture": true, "expectedCapture": expected], as: One.self).object
    }

    /// Cancels an active or queued pass on the Mac (`POST /v1/objects/<id>/cancel-pass`).
    public func cancelPass(_ id: String) async throws -> Project {
        try await request("POST", "/v1/objects/\(id)/cancel-pass", json: [:], as: One.self).object
    }
    /// A walk-around's every image, named before any is sent (`source: "object-capture"`): the Mac then refuses to
    /// start on part of it without explicit confirmation, and takes no frame outside the list. Needs `objectCaptureImages`.
    public func declareCapture(_ id: String, manifest: [String: Any]) async throws -> Project {
        try await request("POST", "/v1/objects/\(id)/capture-manifest", json: manifest, as: One.self).object
    }
    /// Takes a walk-around off before its touch-up starts: the Mac drops the declared list and every frame of it that
    /// came. Sent by Remove on a stopped scan, and before a different run is declared (runs share frame names).
    /// Names the run and its list, so it never takes off another phone's scan (409) or capture data nobody declared.
    public func forgetCapture(_ id: String, run: String, images: [String], timeout: TimeInterval = 90) async throws -> Project {
        try await request("DELETE", "/v1/objects/\(id)/capture-manifest", json: ["run": run, "images": images], as: One.self, timeout: timeout).object
    }
    /// Ask for changes: a new pass with your text. Upload new photos first.
    /// `messageId` is this note's own id (`NoteAttempts`, `CorrectionQueue.Message.id`): the Mac records it once.
    public func correct(_ id: String, _ note: String, photoNames: [String]? = nil, messageId: String? = nil, reasoningEffort: String? = nil) async throws -> Project {
        var json: [String: Any] = ["note": note]
        if let photoNames { json["photoNames"] = photoNames }
        if let messageId { json["messageId"] = messageId }
        if let reasoningEffort, !reasoningEffort.isEmpty { json["reasoningEffort"] = reasoningEffort }
        return try await request("POST", "/v1/objects/\(id)/corrections", json: json, as: One.self).object
    }
    /// Answers the open Ask with explicitly named uploaded photos, a best guess, or words.
    /// `sizes`: a sizes question's numbers (`AskSizesForm.answer`), which may go with words and photos.
    public func answerAsk(_ id: String, bestGuess: Bool = false, text: String? = nil, photoNames: [String] = [], sizes: [AskSizesForm.Answer] = []) async throws -> Project {
        try await request("POST", "/v1/objects/\(id)/closeup", json: Self.answerBody(bestGuess: bestGuess, text: text, photoNames: photoNames, sizes: sizes), as: One.self).object
    }
    static func answerBody(bestGuess: Bool, text: String?, photoNames: [String], sizes: [AskSizesForm.Answer]) -> [String: Any] {
        var json: [String: Any] = [:]
        if bestGuess { json["bestGuess"] = true }
        if let text { json["text"] = text }
        json["photoNames"] = photoNames
        // The ids the person typed go beside the numbers, not in them, so a Mac from before Nov 12 still takes the answer (#622).
        if !sizes.isEmpty { json["sizes"] = sizes.map { ["id": $0.id, "mm": $0.mm] as [String: Any] }; json["measured"] = sizes.filter(\.measured).map(\.id) }
        return json
    }
    public func selectPlate(_ id: String, fileIndex: Int, plateIndex: Int) async throws -> Project {
        try await request("POST", "/v1/objects/\(id)/plate-selection", json: ["fileIndex": fileIndex, "plateIndex": plateIndex], as: One.self).object
    }
    public func answerPreference(_ id: String, askId: String, text: String) async throws -> Project {
        try await request("POST", "/v1/objects/\(id)/ask", json: ["askId": askId, "choices": [String](), "text": text], as: One.self).object
    }
    public func choosePublishedPlate(_ id: String, askId: String, choice: String) async throws -> Project {
        try await request("POST", "/v1/objects/\(id)/ask", json: ["askId": askId, "choices": [choice]], as: One.self).object
    }
    public func addModelFile(_ id: String, file: URL) async throws -> Project {
        let access = file.startAccessingSecurityScopedResource()
        defer { if access { file.stopAccessingSecurityScopedResource() } }
        let size = try file.resourceValues(forKeys: [.fileSizeKey]).fileSize ?? 0
        guard size > 0, size <= 64 * 1024 * 1024, ["3mf", "stl"].contains(file.pathExtension.lowercased()) else {
            throw CompanionError(code: "invalid-model", message: "Choose a 3MF or STL file at most 64 MB.")
        }
        let data = try Data(contentsOf: file)
        guard data.count <= 64 * 1024 * 1024 else { throw CompanionError(code: "invalid-model", message: "Choose a model file at most 64 MB.") }
        var query = URLComponents(); query.queryItems = [URLQueryItem(name: "name", value: file.lastPathComponent)]
        let path = "/v1/objects/\(id)/model?\(query.percentEncodedQuery!)"
        let response = try await send("POST", path, body: data, contentType: "application/octet-stream").checked(path: path)
        return try JSONDecoder().decode(One.self, from: response.body).object
    }
    private struct MaybeOne: Decodable { var object: Project? }
    /// Sets the project's status: It works, Needs changes, Archived… Returns the project when the Mac sends it back;
    /// otherwise read it again. An older Mac answers `not-supported`.
    public func setStatus(_ id: String, _ status: ProjectStatus, versionId: String? = nil) async throws -> Project? {
        var patch = ["status": status.rawValue]
        if let versionId { patch["versionId"] = versionId }
        return try await changeProjectSettings(id, patch)
    }
    /// Hides it from Home or shows it again, keeping its status (a Mac whose settings carry `archived`).
    public func setArchived(_ id: String, _ archived: Bool) async throws -> Project? {
        try await changeProjectSettings(id, ["archived": archived])
    }
    public func rename(_ id: String, title: String) async throws -> Project? {
        try await changeProjectSettings(id, ["title": title])
    }
    private func changeProjectSettings(_ id: String, _ patch: [String: Any]) async throws -> Project? {
        let reply = try await send("PATCH", "/v1/objects/\(id)/settings", body: try JSONSerialization.data(withJSONObject: patch))
            .checked(path: "/v1/objects/\(id)/settings")
        return (try? JSONDecoder().decode(MaybeOne.self, from: reply.body))?.object
    }
    /// Project preferences are available when the companion advertises `projectPreferences`.
    public func setProjectSettings(_ id: String, _ patch: [String: JSONValue]) async throws -> Project {
        let reply = try await send("PATCH", "/v1/objects/\(id)/settings", body: try JSONEncoder().encode(patch)).checked(path: "/v1/objects/\(id)/settings")
        return try JSONDecoder().decode(One.self, from: reply.body).object
    }
    /// Make something else from this project's scan (design §3.3): a new project of `kind` (`fit` or `copy`) with the
    /// person's words, seeded on the Mac with a copy of this one's scan, photos and checked sizes. Nothing is sent from
    /// this phone. `POST /v1/objects/<id>/make-from-scan`.
    public func makeFromScan(_ id: String, kind: String, instructions: String, fit: ProjectFit? = nil, destinationId: String? = nil, deferStart: Bool = false, reasoningEffort: String? = nil) async throws -> Project {
        try await request("POST", "/v1/objects/\(id)/make-from-scan", json: Self.makeFromScanBody(kind: kind, instructions: instructions, fit: fit, destinationId: destinationId, deferStart: deferStart, reasoningEffort: reasoningEffort), as: One.self).object
    }
    static func makeFromScanBody(kind: String, instructions: String, fit: ProjectFit?, destinationId: String? = nil, deferStart: Bool = false, reasoningEffort: String? = nil) -> [String: Any] {
        let text = instructions.trimmingCharacters(in: .whitespacesAndNewlines)
        var json: [String: Any] = ["kind": kind == "fit" ? "fit" : "copy"]
        if !text.isEmpty { json["instructions"] = text }
        if let fit, kind == "fit", !text.isEmpty { json["fit"] = fit.json }
        if let destinationId = destinationId?.trimmingCharacters(in: .whitespacesAndNewlines), !destinationId.isEmpty {
            json["destinationId"] = destinationId
        }
        if deferStart { json["deferStart"] = true }
        if let reasoningEffort, !reasoningEffort.isEmpty { json["reasoningEffort"] = reasoningEffort }
        return json
    }
    public func duplicate(_ id: String) async throws -> Project {
        try await request("POST", "/v1/objects/\(id)/duplicate", json: [:], as: One.self).object
    }
    /// Print Together: arrange 2–64 finished STL projects on one editable plate (`POST /v1/objects/plate`).
    public func makePlate(destinationId: String, items: [PlateLayoutItem]) async throws -> Project {
        let body: [String: Any] = [
            "destinationId": destinationId,
            "items": items.map { ["id": $0.id, "updatedAtMs": Int64($0.updatedAtMs.rounded()), "filament": $0.filament] as [String: Any] },
        ]
        return try await request("POST", "/v1/objects/plate", json: body, as: One.self, timeout: 190).object
    }
    /// Slicer-backed filament library (`GET`/`POST`/`DELETE /v1/filaments`, `GET /v1/filaments/presets`, `POST /v1/filaments/import`).
    public func materialLab(_ command: MaterialLabCommand) async throws -> MaterialLabReply {
        let path = "/v1/filaments/lab"
        let body = try JSONEncoder().encode(command)
        guard body.count <= Self.jsonRequestLimit("POST", path) else { throw CompanionError.transport("invalid-request") }
        let reply = try await send("POST", path, body: body, timeout: command.action == "ask" ? 255 : 130)
        return try Self.decode(reply, path: path, as: MaterialLabReply.self)
    }

    public func spareFilaments() async throws -> [SpareFilament] {
        try await request("GET", "/v1/filaments", as: SparesReply.self).spools
    }
    public func identifyFilament(_ photo: Data, contentType: String, destinationId: String? = nil) async throws -> FilamentPhotoScan {
        guard !photo.isEmpty, photo.count <= 15 * 1024 * 1024,
              ["image/jpeg", "image/png", "image/heic", "image/webp"].contains(contentType) else {
            throw CompanionError(code: "invalid-photo", message: "Choose a JPEG, PNG, HEIC or WebP photo up to 15 MB.")
        }
        var components = URLComponents()
        components.path = "/v1/filaments/identify"
        if let destinationId { components.queryItems = [URLQueryItem(name: "destinationId", value: destinationId)] }
        guard let path = components.string else { throw CompanionError.transport("invalid-request") }
        let reply = try await send("POST", path, body: photo, contentType: contentType, timeout: 130)
        return try Self.decode(reply, path: components.path, as: FilamentPhotoScan.self)
    }

    public func filamentPresets(destinationId: String? = nil, material: String? = nil, query: String? = nil) async throws -> FilamentPresetsCatalog {
        var components = URLComponents()
        components.path = "/v1/filaments/presets"
        var items: [URLQueryItem] = []
        if let destinationId, !destinationId.isEmpty { items.append(URLQueryItem(name: "destinationId", value: destinationId)) }
        if let material, !material.isEmpty { items.append(URLQueryItem(name: "material", value: material)) }
        if let query, !query.isEmpty { items.append(URLQueryItem(name: "query", value: query)) }
        if !items.isEmpty { components.queryItems = items }
        let path = components.percentEncodedQuery.map { "/v1/filaments/presets?\($0)" } ?? "/v1/filaments/presets"
        return try await request("GET", path, as: FilamentPresetsCatalog.self, timeout: 130)
    }
    public func importFilamentPresets(destinationId: String? = nil, presetIds: [String]? = nil) async throws -> (spools: [SpareFilament], imported: Int) {
        struct ImportReply: Decodable { var spools: [SpareFilament]; var imported: Int }
        var body: [String: Any] = [:]
        if let destinationId, !destinationId.isEmpty { body["destinationId"] = destinationId }
        if let presetIds { body["presetIds"] = presetIds }
        let reply = try await request("POST", "/v1/filaments/import", json: body, as: ImportReply.self, timeout: 130)
        return (reply.spools, reply.imported)
    }
    public func saveSpareFilament(_ form: SpareFilamentForm) async throws -> [SpareFilament] {
        guard form.problem == nil, form.hex != nil else {
            throw CompanionError(code: "invalid-request", message: form.problem ?? "Choose a color.")
        }
        return try await request("POST", "/v1/filaments", json: form.jsonBody, as: SparesReply.self).spools
    }
    public func removeSpareFilament(_ id: String) async throws -> [SpareFilament] {
        guard Pattern(Self.uuid).matches(id.lowercased()) else { throw CompanionError.transport("invalid-request") }
        return try await request("DELETE", "/v1/filaments/\(id.lowercased())", as: SparesReply.self).spools
    }
    /// Direct live spool read for a printer without needing a project (`GET /v1/objects/printers/<id>/filaments`).
    public func printerFilaments(destinationId: String) async throws -> LoadedSpools {
        guard Pattern("[A-Za-z0-9_-]{1,256}").matches(destinationId) else { throw CompanionError.transport("invalid-request") }
        return try await request("GET", "/v1/objects/printers/\(destinationId)/filaments", as: LoadedSpools.self, timeout: 130)
    }
    /// Declare a non-RFID AMS or external slot from a Filament Library entry (`POST /v1/objects/printers/<id>/slot`).
    public func setPrinterSlot(destinationId: String, amsId: Int? = nil, trayId: Int? = nil, external: Bool = false,
                               nozzle: String? = nil, libraryFilamentId: String? = nil, clear: Bool = false) async throws -> LoadedSpools? {
        guard Pattern("[A-Za-z0-9_-]{1,256}").matches(destinationId) else { throw CompanionError.transport("invalid-request") }
        struct SlotReply: Decodable { var spools: LoadedSpools? }
        var body: [String: Any] = [:]
        if external { body["external"] = true }
        if let amsId { body["amsId"] = amsId }
        if let trayId { body["trayId"] = trayId }
        if let nozzle { body["nozzle"] = nozzle }
        if let libraryFilamentId { body["libraryFilamentId"] = libraryFilamentId }
        if clear { body["clear"] = true }
        return try await request("POST", "/v1/objects/printers/\(destinationId)/slot", json: body, as: SlotReply.self, timeout: 130).spools
    }
    /// Asks the Mac where the scanned object sits in a fit part made before passes said (docs/protocols/seats.md):
    /// a short pass that changes no geometry. `POST /v1/objects/<id>/locate`.
    public func locate(_ id: String, versionId: String? = nil, refresh: Bool = false) async throws -> Project {
        var body: [String: Any] = [:]
        if let versionId { body["versionId"] = versionId }
        if refresh { body["refresh"] = true }
        return try await request("POST", "/v1/objects/\(id)/locate", json: body, as: One.self).object
    }
    public func delete(_ id: String) async throws { _ = try await request("DELETE", "/v1/objects/\(id)", as: Deleted.self) }
    public func passActivity(_ id: String, index: Int) async throws -> [Project.Activity] {
        try await request("GET", "/v1/objects/\(id)/passes/\(index)/activity", as: ActivityReply.self).activity
    }

    // MARK: Printing

    /// What the running companion can do, as the names of its true capability flags (`genericConfirmations`, …),
    /// from `GET /healthz`. Empty from a Mac that doesn't list them.
    /// A quick "are you there?": `/healthz` with a short timeout, for when a long poll ends early.
    public func answers() async -> Bool {
        (try? await send("GET", "/healthz", timeout: 6).checked(path: "/healthz")) != nil
    }

    public func capabilities(timeout: TimeInterval = 90) async throws -> Set<String> { try await health(timeout: timeout).capabilities }

    /// `/healthz`: the capability flags that are on, and the Mac's own name when it gives one.
    public func health(timeout: TimeInterval = 90) async throws -> (capabilities: Set<String>, name: String?) {
        struct Health: Decodable { var capabilities: [String: JSONValue]?; var name: String?; var macName: String? }
        let health = try await request("GET", "/healthz", as: Health.self, timeout: timeout)
        let name = (health.name ?? health.macName)?.trimmingCharacters(in: .whitespacesAndNewlines)
        return (Set((health.capabilities ?? [:]).compactMap { $0.value == .bool(true) ? $0.key : nil }), name?.isEmpty == false ? name : nil)
    }

    public func printers() async throws -> PrinterCatalog { try await request("GET", "/v1/objects/printers", as: PrinterCatalog.self) }
    private struct RouteReply: Decodable { var route: PrinterConnection? }
    static func printerPath(_ destinationId: String, _ leaf: String) throws -> String {
        guard Pattern("[A-Za-z0-9_-]{1,256}").matches(destinationId) else { throw CompanionError.transport("invalid-request") }
        return "/v1/objects/printers/\(destinationId)/\(leaf)"
    }
    /// How the printer's MCP reaches it, in the MCP's words; nil when that MCP has no choice (needs `printerChoices`).
    public func printerConnection(_ destinationId: String) async throws -> PrinterConnection? {
        try await request("GET", Self.printerPath(destinationId, "route"), as: RouteReply.self, timeout: 40).route
    }
    /// Changes the connection in the MCP's own settings (optionally setting it up first). Refused (409) while the printer prints.
    public func setPrinterConnection(_ destinationId: String, route: String, setup: Bool = false) async throws -> PrinterConnection {
        var payload: [String: Any] = ["route": route]
        if setup { payload["setup"] = true }
        guard let saved = try await request("PUT", Self.printerPath(destinationId, "route"), json: payload, as: RouteReply.self, timeout: setup ? 200 : 40).route
        else { throw CompanionError(code: "invalid-response", message: "Your Mac sent something this app doesn't understand. Update both apps.") }
        return saved
    }
    private struct McpReply: Decodable { var destinationId: String }
    /// Which MCP a printer reached through both uses. Returns the printer's id now, which may change.
    public func choosePrinterMcp(_ destinationId: String, backend: String) async throws -> String {
        try await request("PUT", Self.printerPath(destinationId, "mcp"), json: ["backend": backend], as: McpReply.self, timeout: 40).destinationId
    }
    public func filaments(_ id: String) async throws -> LoadedSpools {
        try await request("GET", "/v1/objects/\(id)/filaments", as: LoadedSpools.self, timeout: 100)
    }
    /// A multi-part model's filaments, the loaded spools, and the suggested spool for each colour.
    public func colourMapping(_ id: String) async throws -> ColourMapping {
        try await request("GET", "/v1/objects/\(id)/colour-mapping", as: ColourMapping.self, timeout: 100)
    }
    public func selectPrinter(_ id: String, destinationId: String) async throws -> Project {
        try await request("POST", "/v1/objects/\(id)/printer", json: ["destinationId": destinationId], as: One.self).object
    }
    /// The slice estimate for these settings (PR 2): time, grams and layers. Can take up to 150 s.
    /// It takes every choice Print takes (the spool and layer pauses too): its sliced file is the one Print sends.
    public func estimate(_ id: String, destinationId: String?, quality: PrintQuality, strength: PrintStrength, copies: Int? = nil, overrideDefaults: Bool = false,
                         filaments: [PrinterFilament] = [], filamentsModelVersion: String? = nil,
                         colour: PrintColour? = nil, pauseBeforeLayers: [Int] = []) async throws -> SliceEstimate {
        // The spool and pauses exactly as Print's body sends them.
        var json = PrintChoice(colour: filaments.isEmpty ? colour : nil, pauseBeforeLayers: pauseBeforeLayers).body
        json["checked"] = nil
        if let destinationId { json["destinationId"] = destinationId }
        if overrideDefaults || quality != .standard { json["quality"] = quality.rawValue }
        if overrideDefaults || strength != .standard { json["strength"] = strength.rawValue }
        if let copies { json["copies"] = max(1, copies) }
        if !filaments.isEmpty { json["filaments"] = filaments.map(\.jsonObject) }
        if let filamentsModelVersion { json["filamentsModelVersion"] = filamentsModelVersion }
        // The companion may slice for 600 s (630 s with what it reads first): wait a little longer than that.
        return try await request("POST", "/v1/objects/\(id)/estimate", json: json, as: SliceEstimate.self, timeout: 640)
    }
    /// Starts preparing the print. The printer MCP still asks its own confirmation. `expectedDestinationId` is the printer
    /// the preview was made for (`SliceEstimate.destinationId`): the Mac refuses to print anywhere else. Only for a
    /// companion with `defaultPrinter`; an older one refuses the field.
    public func print(_ id: String, choice: PrintChoice, overrideDefaults: Bool = false, expectedPlate: String? = nil,
                      expectedDestinationId: String? = nil) async throws -> Project {
        var body = choice.body
        if let expectedPlate { body["expectedPlate"] = expectedPlate }
        if let expectedDestinationId { body["expectedDestinationId"] = expectedDestinationId }
        // Standard is an explicit choice when replacing a saved Fine/Strong project default.
        if overrideDefaults { body["quality"] = choice.quality.rawValue; body["strength"] = choice.strength.rawValue }
        return try await request("POST", "/v1/objects/\(id)/print", json: body, as: One.self, timeout: 140).object
    }
    public func answerPrintConfirmation(_ id: String, response: PrintConfirmationResponse) async throws -> Project {
        let json = try JSONSerialization.jsonObject(with: JSONEncoder().encode(response)) as? [String: Any]
        return try await request("POST", "/v1/objects/\(id)/print-confirmation", json: json, as: One.self).object
    }
    public enum PrintControl: String, Sendable { case pause, resume, cancel }
    /// Pause, resume or stop a running print (PR 2). The MCP's own confirmation, if it asks, arrives as
    /// `printConfirmation`. Older Macs answer `not-supported`.
    public func control(_ id: String, _ action: PrintControl) async throws -> Project {
        // The printer's confirmation question may stay open 10 min (730 s on the companion).
        try await request("POST", "/v1/objects/\(id)/print/\(action.rawValue)", json: [:], as: One.self, timeout: 740).object
    }

    /// A watched camera frame. New companions use shared MCP streams and conditional responses;
    /// older companions keep their snapshot behavior.
    public struct CameraFrame: Sendable {
        public var jpeg: Data
        public var capturedAt: Date?
        public var etag: String?
        public var streaming: Bool
        public init(jpeg: Data, capturedAt: Date? = nil, etag: String? = nil, streaming: Bool = false) {
            self.jpeg = jpeg; self.capturedAt = capturedAt; self.etag = etag; self.streaming = streaming
        }
    }
    public func camera(project id: String, fullScreen: Bool = false, previous: CameraFrame? = nil) async throws -> CameraFrame {
        try await camera(path: "/v1/objects/\(id)/camera.jpg", fullScreen: fullScreen, previous: previous)
    }
    public func camera(printer destinationId: String, fullScreen: Bool = false, previous: CameraFrame? = nil) async throws -> CameraFrame {
        let id = destinationId.addingPercentEncoding(withAllowedCharacters: .alphanumerics.union(.init(charactersIn: "-_."))) ?? destinationId
        return try await camera(path: "/v1/objects/printers/\(id)/camera.jpg", fullScreen: fullScreen, previous: previous)
    }
    public func cameraFrames(project id: String, fullScreen: Bool = false) -> AsyncThrowingStream<CameraFrame, Error> {
        cameraFrames(path: "/v1/objects/\(id)/camera.jpg", fullScreen: fullScreen)
    }
    public func cameraFrames(printer destinationId: String, fullScreen: Bool = false) -> AsyncThrowingStream<CameraFrame, Error> {
        let id = destinationId.addingPercentEncoding(withAllowedCharacters: .alphanumerics.union(.init(charactersIn: "-_."))) ?? destinationId
        return cameraFrames(path: "/v1/objects/printers/\(id)/camera.jpg", fullScreen: fullScreen)
    }
    private func cameraFrames(path: String, fullScreen: Bool) -> AsyncThrowingStream<CameraFrame, Error> {
        AsyncThrowingStream(bufferingPolicy: .bufferingNewest(1)) { continuation in
            let task = Task {
                do {
                    guard let scope = Self.scope("GET", path) else { throw CompanionError.transport("invalid-request") }
                    let paired = try record(scope)
                    guard let base = paired.requestBaseURL, let token = paired.token, let device = paired.deviceId,
                          let url = URL(string: path + "?stream=1" + (fullScreen ? "&size=full" : ""), relativeTo: base)?.absoluteURL
                    else { throw CompanionError.transport("invalid-request") }
                    var request = URLRequest(url: url, timeoutInterval: 35)
                    request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
                    request.setValue(device, forHTTPHeaderField: "X-Scan-Device")
                    request.setValue("application/x-ndjson", forHTTPHeaderField: "Accept")
                    if let deviceModel { request.setValue(deviceModel, forHTTPHeaderField: "X-Scan-Device-Model") }
                    if let deviceName { request.setValue(deviceName, forHTTPHeaderField: "X-Scan-Device-Name") }
                    func checkPairing() throws {
                        try Task.checkCancellation()
                        // One current Keychain snapshot per frame. A second read could
                        // check permission against a different pairing from the first.
                        let current = try? pairing.store.read()
                        guard paired.isSamePairing(as: current) else { throw CompanionError.transport("pairing-changed") }
                        _ = try validated(current, for: scope)
                    }
                    var decoder = CameraFrameDecoder(fullScreen: fullScreen)
                    try await transport.lines(request, trust: .record(paired), lineLimit: 65_536, response: { reply in
                        try checkPairing()
                        let type = reply.header("Content-Type")?.components(separatedBy: ";").first?.lowercased()
                        if reply.status == 200, type == "image/jpeg" { throw CompanionError.unsupported }
                        if reply.status == 404, JSONValue.object(from: reply.body)?["error"]?.object?["code"]?.string == "not-supported" {
                            throw CompanionError.unsupported
                        }
                        guard reply.status == 200 else {
                            let error = Self.refusal(reply, path: path)
                            throw error.isUnsupported ? CompanionError(code: "unavailable", message: error.message) : error
                        }
                        guard type == "application/x-ndjson", reply.header("X-Camera-Protocol") == "1" else {
                            throw CompanionError(code: "invalid-response", message: "Your Mac sent an unsupported camera stream. Update both apps.")
                        }
                    }, line: { data in
                        try checkPairing()
                        if let frame = try decoder.decode(data) { continuation.yield(frame) }
                    })
                    throw CompanionError(code: "unavailable", message: "The printer's camera connection ended. Reconnecting…")
                } catch let error as TransportError {
                    // Preserve the snapshot client's address recovery when the phone changes networks.
                    if !Task.isCancelled, ["network", "timeout"].contains(error.code),
                       let known = try? record("printer-handoff:use"), (known.addresses?.count ?? 0) > 1 {
                        _ = try? await pairing.check()
                    }
                    continuation.finish(throwing: CompanionError.transport(error.code))
                }
                catch is CancellationError { continuation.finish(throwing: CompanionError.cancelled) }
                catch { continuation.finish(throwing: error) }
            }
            continuation.onTermination = { _ in task.cancel() }
        }
    }

    private func camera(path: String, fullScreen: Bool, previous: CameraFrame?) async throws -> CameraFrame {
        let reply = try await send("GET", path + (fullScreen ? "?size=full" : ""), limit: Self.photoLimit, timeout: 30, ifNoneMatch: previous?.etag)
        if reply.status == 304, let previous {
            return CameraFrame(jpeg: previous.jpeg, capturedAt: previous.capturedAt, etag: previous.etag, streaming: reply.header("X-Camera-Stream") == "1")
        }
        guard reply.status == 200 else { throw Self.refusal(reply, path: path) }
        guard !reply.body.isEmpty else { throw CompanionError(code: "unavailable", message: "The printer's camera isn't answering right now.") }
        return CameraFrame(jpeg: reply.body, capturedAt: reply.header("X-Captured-At").flatMap(ISO.date), etag: reply.header("ETag"), streaming: reply.header("X-Camera-Stream") == "1")
    }

    // MARK: Settings and events

    private struct SettingsReply: Codable { var settings: CompanionSettings }
    /// Every setting the Mac has (docs/protocols/settings.md); an older Mac returns only `milestones`.
    public func settings() async throws -> CompanionSettings { try await request("GET", "/v1/settings", as: SettingsReply.self).settings }
    /// Changes only the keys `patch` names (`SettingsPatch`). Something only the Mac can do is refused with
    /// the sentence to show.
    public func changeSettings(_ patch: [String: Any]) async throws -> CompanionSettings {
        try await request("PATCH", "/v1/settings", json: patch, as: SettingsReply.self).settings
    }
    public func setMilestones(_ value: String) async throws -> CompanionSettings { try await changeSettings(SettingsPatch.milestones(value)) }
    /// Tests the AI choice at `revision`; its progress shows in `settings.ai.check`.
    public func testAI(revision: String) async throws { _ = try await send("POST", "/v1/settings/ai/test", body: try JSONSerialization.data(withJSONObject: ["revision": revision])).checked(path: "/v1/settings/ai/test") }
    /// Sends an API key over the paired TLS connection to be stored only in the computer's Keychain / Secret Service.
    public func setAIApiKey(revision: String, provider: String, model: String, apiKey: String, reasoningEffort: String? = nil) async throws -> CompanionSettings {
        var json: [String: Any] = ["expectedRevision": revision, "provider": provider, "model": model, "apiKey": apiKey]
        if let reasoningEffort, !reasoningEffort.isEmpty { json["reasoningEffort"] = reasoningEffort }
        return try await request("POST", "/v1/settings/ai/api-key", json: json, as: SettingsReply.self).settings
    }
    /// Asks the Mac to set up Fusion (it installs an add-in there).
    public func setUpFusion() async throws { _ = try await send("POST", "/v1/settings/fusion/setup", body: Data("{}".utf8)).checked(path: "/v1/settings/fusion/setup") }
    /// The code design engine's row: its own fresh read (the plain settings read never starts the printer MCP), or
    /// Set Up, which the computer starts and returns from at once. Nil when the companion predates the engine.
    public func codeEngine(_ action: CodeEngineStatus.Action = .status) async throws -> CodeEngineStatus? {
        if action == .status {
            struct Reply: Decodable { let cad: CodeEngineStatus? }
            let response = try await send("GET", "/v1/settings/cad")
            if response.status == 404 { return nil }
            return try JSONDecoder().decode(Reply.self, from: response.checked(path: "/v1/settings/cad").body).cad
        }
        return try await request("POST", "/v1/settings/cad/setup", json: action == .remove ? ["remove": true] : [:], as: SettingsReply.self).settings.cad
    }

    private struct DevicesReply: Decodable { var devices: [CompanionDevice] }
    public func devices() async throws -> [CompanionDevice] { try await request("GET", "/v1/devices", as: DevicesReply.self).devices }
    public func removeDevice(_ deviceId: String) async throws {
        let id = deviceId.addingPercentEncoding(withAllowedCharacters: .alphanumerics.union(.init(charactersIn: "-"))) ?? deviceId
        _ = try await send("DELETE", "/v1/devices/\(id)").checked(path: "/v1/devices/\(id)")
    }

    public func mcpCopies(retry: Bool = false) async throws -> [MCPPackageCopies] {
        struct Reply: Decodable { let packages: [MCPPackageCopies] }
        return try await request("GET", retry ? "/v1/printers/mcps?retry=1" : "/v1/printers/mcps", as: Reply.self).packages
    }

    private struct UpdateReply: Decodable { var update: MCPUpdate }
    /// Updates a printer MCP on the Mac. `fresh` installs a fresh copy when the install couldn't be told.
    public func updateMCP(_ mcpId: String, fresh: Bool = false) async throws -> MCPUpdate {
        let id = mcpId.addingPercentEncoding(withAllowedCharacters: .alphanumerics.union(.init(charactersIn: "-_."))) ?? mcpId
        return try await request("POST", "/v1/printers/mcp/\(id)/update", json: fresh ? ["fresh": true] : [:], as: UpdateReply.self).update
    }

    // MARK: Files

    /// Downloads one project file into the cache, once per project version, and returns where it is.
    public func download(_ project: Project, _ name: String, grid: Bool = false) async throws -> URL {
        let context = MediaTrace.context ?? MediaTrace.Context(project: project.id, version: project.mediaVersionTag)
        return try await MediaTrace.$context.withValue(context) { try await downloadFile(project, name, grid: grid) }
    }

    /// The newest copy of this file the phone has, of any version: what a screen draws at once, before (and whether or
    /// not) the Mac answers. No network, no Keychain.
    public func stored(_ project: Project, _ name: String) -> URL? {
        if let file = project.assemblyFilename(for: name) {
            return library.file(project: project.id, name: name, version: project.mediaVersionNumber, file: file)
        }
        return library.latest(project: project.id, name: name)?.url
    }

    private func downloadFile(_ project: Project, _ name: String, grid: Bool) async throws -> URL {
        // #691: a multi-part design's part meshes (`current/parts/…`, `versions/<id>/parts/…`), as the companion serves them.
        let allowed = Pattern(#"original/[0-9]+|model\.stl|current/(?:model\.stl|use\.stl|together\.usdz)|current/parts/[A-Za-z0-9][A-Za-z0-9._-]{0,120}\.stl|versions/[a-f0-9-]{36}/parts/[A-Za-z0-9][A-Za-z0-9._-]{0,120}\.stl|renders/[A-Za-z0-9][A-Za-z0-9._-]{0,120}\.png|asks/[a-f0-9-]{36}\.(jpg|png)|prints/[a-f0-9-]{36}/frames/[a-f0-9-]{36}\.jpg|(?:photos|capture|scan)/[A-Za-z0-9][A-Za-z0-9._ -]{0,127}|pictures/[A-Za-z0-9][A-Za-z0-9._-]{0,120}\.png|versions/[a-f0-9-]{36}/(?:(?:renders|pictures)/)?[A-Za-z0-9][A-Za-z0-9._-]{0,120}"#)
        guard Pattern(Self.uuid).matches(project.id), allowed.matches(name), !name.contains("..") else { throw CompanionError.transport("invalid-request") }
        let version = project.mediaVersionTag
        let folder = cache.appending(path: project.id, directoryHint: .isDirectory).appending(path: version, directoryHint: .isDirectory)
        var filename = project.assemblyFilename(for: name) ?? name.replacingOccurrences(of: "/", with: "_")
        var resource = name
        // The historical route serves the current model, including a 3MF (published or designed multi-colour).
        if name == "model.stl", let model = project.current?.model,
           project.kind == "published" || model.lowercased().hasSuffix(".3mf") {
            let original = Hex.sha256(Data(model.utf8))
            filename = "model-\(original).\(project.preservesPublishedFilaments ? "3mf" : "stl")"
            // Bind this request to the selected original even if another choice
            // reaches the Mac before this download is served.
            if case .array(let originals)? = project.files?.object?["original"],
               let index = originals.firstIndex(where: { $0.string == model }) { resource = "original/\(index)" }
        }
        if name.hasPrefix("original/"), let index = Int(name.dropFirst(9)),
           case .array(let originals)? = project.files?.object?["original"], originals.indices.contains(index), let path = originals[index].string {
            filename += "_" + URL(fileURLWithPath: path).lastPathComponent
        }
        // The library first: its copy of this version is the file, with no network and no Keychain read.
        try Task.checkCancellation()
        let preview = grid && name.hasPrefix("capture/")
        if preview { filename = "grid_" + filename + ".jpg" }
        let request = MediaDownloads.Key(generation: library.transferGeneration, project: project.id,
                                         name: preview ? "grid/" + name : name, grid: preview,
                                         version: version, filename: filename, resource: resource)
        return try await downloads.file(request) { [self] in
            try await cachedOrFetched(request, folder: folder, mediaVersion: project.mediaVersionNumber, digest: project.assemblyDigest(for: name))
        }
    }

    private func cachedOrFetched(_ request: MediaDownloads.Key, folder: URL, mediaVersion: Int64, digest: String?) async throws -> URL {
        try Task.checkCancellation()
        let generation = request.generation
        guard library.transferGeneration == generation else { throw CancellationError() }
        let (name, filename, resource) = (request.name, request.filename, request.resource)
        let kept = library.isActive && OnDeviceLibrary.Keep.chosen.keeps(OnDeviceLibrary.Kind.of(name))
        if kept, let hit = library.file(project: request.project, name: name, version: mediaVersion, file: filename) {
            MediaTrace.record("file.hit", ["bytes": String((try? FileManager.default.attributesOfItem(atPath: hit.path)[.size] as? Int) ?? 0), "store": "library"])
            return hit
        }
        // A refusal for size is remembered for any file, kept or not, so it is never asked for again.
        if library.isActive, library.isTooLarge(project: request.project, name: name, version: mediaVersion, file: filename) {
            MediaTrace.record("file.refused", ["status": "413", "store": "library"])
            throw CompanionError(code: "file-too-large", message: "This file is too large for this phone.")
        }
        let target = folder.appending(path: filename)
        let cachedBytes = (try? FileManager.default.attributesOfItem(atPath: target.path)[.size] as? Int) ?? 0
        MediaTrace.record(cachedBytes > 0 ? "file.hit" : "file.miss", ["bytes": String(cachedBytes)])
        if cachedBytes > 0 {
            guard kept else { return target }
            // Fetched before this kind was kept (an earlier choice, or the app before the library): it goes into the
            // library as it is, never over the network again (review of #556, Cursor P2.2).
            let copy = FileManager.default.temporaryDirectory.appending(path: "promote-\(UUID().uuidString)")
            defer { try? FileManager.default.removeItem(at: copy) }
            if (try? FileManager.default.copyItem(at: target, to: copy)) != nil,
               let stored = try? library.commit(copy, project: request.project, name: name, version: mediaVersion, file: filename, etag: Self.validator(of: target), generation: generation) {
                MediaTrace.record("file.committed", ["bytes": String(cachedBytes), "store": "library", "from": "cache"])
                return stored
            }
            guard library.transferGeneration == generation else { throw CancellationError() }
            return target
        }
        // An older version's copy and the Mac's validator for it: the Mac answers 304 when the bytes are the same, and
        // the copy is this version's too. A completed pass changes the project's version, not its unchanged files
        // (audit row 3: every pass fetched every model and photo again).
        var older: URL?
        let validator: String?
        if kept { validator = library.validator(project: request.project, name: name, file: filename) }
        else {
            older = Self.olderCopy(of: filename, in: folder)
            validator = older.flatMap(Self.validator(of:))
        }
        let encoded = resource.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? resource
        // The Ask's picture is served by its id; the field gives `asks/<id>.<ext>`.
        let path = "/v1/objects/\(request.project)/\(encoded)" + (request.grid ? "?size=grid" : "")
        var (reply, fetched) = try await fetchFile(path, limit: Self.scanLimit, ifNoneMatch: validator)
        defer { if let fetched { try? FileManager.default.removeItem(at: fetched) } }
        guard !Task.isCancelled, generation == library.transferGeneration else { throw CancellationError() }
        if reply.status == 304 {
            if kept, let same = library.revalidated(project: request.project, name: name, version: mediaVersion, file: filename, generation: generation) {
                MediaTrace.record("file.unchanged", ["store": "library"])
                return same
            }
            if !kept, let older, (try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)) != nil,
               (try? FileManager.default.moveItem(at: older, to: target)) != nil || FileManager.default.fileExists(atPath: target.path) {
                if let validator { Self.setValidator(validator, of: target) }
                Self.pruneOlder(filename, before: folder)
                MediaTrace.record("file.unchanged")
                return target
            }
            // The copy went meanwhile (Clear, eviction): the file itself.
            if let fetched { try? FileManager.default.removeItem(at: fetched) }
            (reply, fetched) = try await fetchFile(path, limit: Self.scanLimit)
            guard !Task.isCancelled, generation == library.transferGeneration else { throw CancellationError() }
        }
        guard reply.status == 200, let fetched else {
            MediaTrace.record("file.refused", ["status": String(reply.status)])
            if reply.status == 413, Self.refusalCode(reply.body) == "file-too-large", library.isActive {
                library.markTooLarge(project: request.project, name: name, version: mediaVersion, file: filename, generation: generation)
            }
            // Too large only when the Mac says so in its own words (`file-too-large`, the companion's limit for a phone); any
            // other refusal is a refusal, never "too large" (board X100: a refused part was called "too detailed").
            throw reply.status == 404 ? CompanionError(code: "not-found", message: "This is no longer on your Mac.")
                : reply.status == 413 && Self.refusalCode(reply.body) == "file-too-large" ? CompanionError(code: "file-too-large", message: "This file is too large for this phone.")
                : CompanionError(code: "http-\(reply.status)", message: "Your Mac couldn't send this file. Try again.")
        }
        if let digest, Hex.sha256(try Data(contentsOf: fetched, options: .mappedIfSafe)) != digest {
            throw CompanionError(code: "download-failed", message: "The assembled view changed. Open this design again.")
        }
        let etag = reply.header("ETag")
        guard ((try? FileManager.default.attributesOfItem(atPath: fetched.path)[.size] as? Int) ?? 0) > 0 else {
            throw CompanionError(code: "download-failed", message: "That file couldn't be saved on this phone.")
        }
        if kept {
            // Whole, then into the library; the older copy of this one file goes only now (the rest of the project stays).
            do {
                let stored = try library.commit(fetched, project: request.project, name: name, version: mediaVersion, file: filename, etag: etag, generation: generation)
                MediaTrace.record("file.committed", ["bytes": String((try? FileManager.default.attributesOfItem(atPath: stored.path)[.size] as? Int) ?? 0), "store": "library"])
                return stored
            } catch {
                MediaTrace.record("file.write-error", ["code": String((error as NSError).code), "store": "library"])
                throw CompanionError(code: "download-failed", message: "That file couldn't be saved on this phone.")
            }
        }
        // Older versions of this one file are no longer shown; the project's other files stay in their folders until
        // their own newer version is asked for, so an unchanged photo or scan can still be answered 304 (#720; before,
        // every older folder went with the first file of a new version). Only older ones: a slow download of an earlier
        // version can finish after a newer version's files have landed (review of #527, part 2, F2).
        Self.pruneOlder(filename, before: folder)
        do { try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true) }
        catch { MediaTrace.record("file.write-error", ["code": String((error as NSError).code)]); throw error }
        // Moved into place whole, so a reader never sees half a file; another download of it may have won the race.
        if FileManager.default.fileExists(atPath: target.path) { return target }
        do { try FileManager.default.moveItem(at: fetched, to: target); if let etag { Self.setValidator(etag, of: target) } }
        catch {
            if FileManager.default.fileExists(atPath: target.path) { return target }
            MediaTrace.record("file.write-error", ["code": String((error as NSError).code)])
            throw CompanionError(code: "download-failed", message: "That file couldn't be saved on this phone.")
        }
        MediaTrace.record("file.committed", ["bytes": String((try? FileManager.default.attributesOfItem(atPath: target.path)[.size] as? Int) ?? 0)])
        return target
    }

    // MARK: Validators beside cached files (files the library doesn't keep)

    /// The Mac's `ETag` for a cached file, kept beside it (`<file>.etag`).
    static func validator(of file: URL) -> String? {
        (try? String(contentsOf: file.appendingPathExtension("etag"), encoding: .utf8)).flatMap { $0.isEmpty ? nil : $0 }
    }
    static func setValidator(_ etag: String, of file: URL) {
        try? Data(etag.utf8).write(to: file.appendingPathExtension("etag"), options: .atomic)
    }
    /// Removes `filename` (and its validator) from the project's version folders older than `folder`, and any folder
    /// left empty.
    static func pruneOlder(_ filename: String, before folder: URL) {
        let mine = Int64(folder.lastPathComponent) ?? 0
        for other in (try? FileManager.default.contentsOfDirectory(at: folder.deletingLastPathComponent(), includingPropertiesForKeys: nil)) ?? []
        where (Int64(other.lastPathComponent) ?? Int64.min) < mine {
            let copy = other.appending(path: filename)
            try? FileManager.default.removeItem(at: copy)
            try? FileManager.default.removeItem(at: copy.appendingPathExtension("etag"))
            if ((try? FileManager.default.contentsOfDirectory(atPath: other.path)) ?? []).isEmpty { try? FileManager.default.removeItem(at: other) }
        }
    }
    /// The newest older version's copy of `filename` beside `folder` (the project's other version folders), if it has a
    /// validator to ask the Mac with.
    static func olderCopy(of filename: String, in folder: URL) -> URL? {
        let mine = Int64(folder.lastPathComponent) ?? Int64.max
        let versions = ((try? FileManager.default.contentsOfDirectory(at: folder.deletingLastPathComponent(), includingPropertiesForKeys: nil)) ?? [])
            .compactMap { url in Int64(url.lastPathComponent).map { (url, $0) } }
            .filter { $0.1 < mine }.sorted { $0.1 > $1.1 }
        for (url, _) in versions {
            let copy = url.appending(path: filename)
            if FileManager.default.fileExists(atPath: copy.path), validator(of: copy) != nil { return copy }
        }
        return nil
    }
}

/// This device's hardware identifier ("iPhone18,2"), for the Mac's device list.
public enum DeviceModel {
    public static let identifier: String? = {
        #if targetEnvironment(simulator)
        if let model = ProcessInfo.processInfo.environment["SIMULATOR_MODEL_IDENTIFIER"] { return model }
        #endif
        var info = utsname()
        uname(&info)
        let text = withUnsafeBytes(of: &info.machine) { raw in String(decoding: raw.prefix { $0 != 0 }, as: UTF8.self) }
        return text.isEmpty ? nil : text
    }()
}

extension HTTPReply {
    /// The reply when the Mac accepted the request; its refusal otherwise.
    func checked(path: String) throws -> HTTPReply {
        guard (200..<300).contains(status) else { throw CompanionClient.refusal(self, path: path) }
        return self
    }
}


/// A single HTTP stream has ordered frames; heartbeats carry no image and never refresh its timestamp.
struct CameraFrameDecoder {
    let fullScreen: Bool
    private var lastSequence: Int64 = -1
    init(fullScreen: Bool) { self.fullScreen = fullScreen }
    private let json = JSONDecoder()
    private struct Wire: Decodable { let v: Int; let seq: Int64; let capturedAt: String; let base64: Data }
    mutating func decode(_ line: Data) throws -> CompanionClient.CameraFrame? {
        if line.isEmpty || line == Data([13]) { return nil }
        guard line.count < 65_536, let wire = try? json.decode(Wire.self, from: line),
              wire.v == 1, wire.seq >= 0, wire.seq > lastSequence, let capturedAt = ISO.date(wire.capturedAt),
              wire.base64.count <= (fullScreen ? 42_000 : 20_000), wire.base64.starts(with: [0xff, 0xd8, 0xff]) else {
            throw CompanionError(code: "invalid-response", message: "Your Mac sent an invalid camera frame. Update both apps.")
        }
        lastSequence = wire.seq
        return .init(jpeg: wire.base64, capturedAt: capturedAt, streaming: true)
    }
}

/// A card, its full-screen page, the offline library and a Live Activity can all
/// request the same media. Each has an independent lifetime. The last reader to
/// leave cancels the network task, and the next reader may start a fresh one.
private actor MediaDownloads {
    struct Key: Hashable {
        let generation: UInt64
        let project, name: String
        let grid: Bool
        let version, filename, resource: String
    }

    private struct Transfer {
        let id: UUID
        let task: Task<Void, Never>
        var readers: [UUID: CheckedContinuation<URL, Error>]
    }
    private var active: [Key: Transfer] = [:]

    func file(_ key: Key, fetch: @escaping @Sendable () async throws -> URL) async throws -> URL {
        let reader = UUID()
        let url: URL = try await withTaskCancellationHandler {
            try Task.checkCancellation()
            return try await withCheckedThrowingContinuation { reply in
                if active[key] != nil {
                    active[key]?.readers[reader] = reply
                    return
                }
                let task = Task {
                    let result: Result<URL, Error>
                    do { result = .success(try await fetch()) }
                    catch { result = .failure(error) }
                    // A cancelled transfer may finish after a retry for the same key.
                    guard active[key]?.id == reader, let done = active.removeValue(forKey: key) else { return }
                    for waiter in done.readers.values { waiter.resume(with: result) }
                }
                active[key] = Transfer(id: reader, task: task, readers: [reader: reply])
            }
        } onCancel: {
            Task { await self.cancel(reader, for: key) }
        }
        try Task.checkCancellation()
        return url
    }

    private func cancel(_ reader: UUID, for key: Key) {
        guard let reply = active[key]?.readers.removeValue(forKey: reader) else { return }
        if active[key]?.readers.isEmpty == true { active.removeValue(forKey: key)?.task.cancel() }
        reply.resume(throwing: CancellationError())
    }
}
