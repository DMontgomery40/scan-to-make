import SwiftUI
import AppKit
import ImageIO

/// A picture from the project's folder, read off the main thread and keyed on the file's modification
/// time. `version` (the project's `updatedAtMs`) stands in when that can't be read. It is decoded at the size it is
/// shown (ImageIO, orientation applied), never at the camera's: a 12 MP photo is 46.5 MB decoded, 93 MB in HDR, and a
/// 26 pt thumbnail needs a few hundred KB (PRD §9.6).
struct FileImage: View {
    let url: URL
    let version: Double
    var contentMode: ContentMode = .fit
    @Environment(\.displayScale) private var scale
    @State private var loaded: FileImages.Loaded?
    /// The longest side to decode, in pixels: the shown size, rounded up to a step so resizing rarely reloads.
    @State private var pixels = 0
    /// The longest shown side, in points: with the scale, it gives `pixels` (a move to a Retina display re-decodes).
    @State private var side: CGFloat = 0
    var body: some View {
        let source = "\(url.path)#\(FileVersion.of(url, else: version))"
        let key = "\(source)@\(pixels)x\(scale)"
        return Group {
            if let image = FileImages.displayed(loaded, source: source, key: key) {
                Image(nsImage: image).resizable().interpolation(.high).aspectRatio(contentMode: contentMode)
            } else {
                Color.clear
            }
        }
        .onGeometryChange(for: CGFloat.self) { max($0.size.width, $0.size.height) } action: { shown in
            side = max(side, shown)
            grow()
        }
        .onChange(of: scale) { grow() }
        .task(id: key) {
            guard pixels > 0 else { return }
            let url = url, pixels = pixels, scale = scale
            let image = await FileImages.load(key, maxPixels: pixels) { FileImages.decode(url, maxPixels: pixels, scale: scale) }
            guard !Task.isCancelled else { return }
            loaded = image.map { FileImages.Loaded(source: source, key: key, image: $0) }
        }
    }

    /// Only ever larger: a fitted image is smaller than its box, and shrinking would reload it.
    private func grow() {
        let step = FileImages.step(side * scale)
        if step > pixels { pixels = step }
    }
}

/// Fills a fixed box without widening the layout around it.
struct FillImage: View {
    let url: URL
    let version: Double
    var body: some View {
        Color.clear.overlay { FileImage(url: url, version: version, contentMode: .fill) }.clipped()
    }
}

struct SendableImage: @unchecked Sendable { let image: NSImage; let bytes: Int }

@MainActor enum FileImages {
    struct Loaded {
        let source: String
        let key: String
        let image: NSImage
    }

    /// Keep the current resolution visible during a resize or display-scale change. An old file
    /// version must never stand in for the new one, even when they have the same path.
    static func displayed(_ loaded: Loaded?, source: String, key: String) -> NSImage? {
        if loaded?.key == key { return loaded?.image }
        return cached(key) ?? (loaded?.source == source ? loaded?.image : nil)
    }

    /// The full stage always decodes the same pixels and fits their aspect ratio. Changing
    /// screens needs no second copy. A cached picture can appear before the view's task starts.
    static func stage(_ file: URL?, version: Double, loaded: (key: String, image: NSImage?)?)
        -> (key: String, image: NSImage?, decoded: Bool?) {
        guard let file else { return ("", nil, nil) }
        let key = "\(file.path)#\(FileVersion.of(file, else: version))@stage"
        let current = loaded?.key == key
        let image = (current ? loaded?.image : nil) ?? cached(key)
        return (key, image, image != nil ? true : (current ? false : nil))
    }

    /// Decoded pictures, limited by their bytes rather than their number.
    private static let cache: NSCache<NSString, NSImage> = {
        let cache = NSCache<NSString, NSImage>()
        cache.totalCostLimit = 96 << 20
        return cache
    }()
    static func cached(_ key: String) -> NSImage? { cache.object(forKey: key as NSString) }
    static func store(_ image: NSImage, _ key: String, bytes: Int) { cache.setObject(image, forKey: key as NSString, cost: bytes) }

    /// Keep large decodes bounded. The sidebar has its own small-image queue so a pair
    /// of full-size stage images cannot stall every thumbnail while scrolling.
    private static func queue(_ name: String, limit: Int) -> OperationQueue {
        let queue = OperationQueue()
        queue.name = "Counterpart \(name)"
        queue.qualityOfService = .userInitiated
        queue.maxConcurrentOperationCount = limit
        return queue
    }
    private static let images = queue("image decode", limit: 2)
    private static let thumbnails = queue("thumbnail decode", limit: min(8, max(2, ProcessInfo.processInfo.activeProcessorCount / 2)))
    private final class Decode {
        let id = UUID()
        let operation = BlockOperation()
        var waiters: [UUID: CheckedContinuation<NSImage?, Never>] = [:]
    }
    private static var pending: [String: Decode] = [:]
    static func waiterCount(_ key: String) -> Int { pending[key]?.waiters.count ?? 0 }

    static func load(_ key: String, maxPixels: Int = 2400, decode: @escaping @Sendable () -> SendableImage?) async -> NSImage? {
        guard !Task.isCancelled else { return nil }
        if let hit = cached(key) { return hit }
        let waiter = UUID()
        return await withTaskCancellationHandler {
            await withCheckedContinuation { continuation in
                guard !Task.isCancelled else { continuation.resume(returning: nil); return }
                if let job = pending[key] {
                    job.waiters[waiter] = continuation
                    return
                }
                let job = Decode(), id = job.id
                job.waiters[waiter] = continuation
                pending[key] = job
                job.operation.addExecutionBlock {
                    let result = autoreleasepool(invoking: decode)
                    Task { @MainActor in
                        // An in-progress ImageIO call can finish after cancellation and a reopen.
                        guard let job = pending[key], job.id == id else { return }
                        pending[key] = nil
                        if let result { store(result.image, key, bytes: result.bytes) }
                        for waiter in job.waiters.values { waiter.resume(returning: result?.image) }
                    }
                }
                (maxPixels <= 512 ? thumbnails : images).addOperation(job.operation)
            }
        } onCancel: {
            Task { @MainActor in
                guard let job = pending[key], let request = job.waiters.removeValue(forKey: waiter) else { return }
                if job.waiters.isEmpty { pending[key] = nil; job.operation.cancel() }
                request.resume(returning: nil)
            }
        }
    }

    /// The decode size for a side of `pixels`: the next of 128, 256, 512, 1024, 2048, 4096.
    nonisolated static func step(_ pixels: CGFloat) -> Int {
        guard pixels > 0 else { return 0 }
        var step = 128
        while CGFloat(step) < pixels && step < 4096 { step *= 2 }
        return step
    }

    /// The picture at most `maxPixels` on its longest side, 8-bit, upright.
    nonisolated static func decode(_ url: URL, maxPixels: Int, scale: CGFloat) -> SendableImage? {
        guard let source = CGImageSourceCreateWithURL(url as CFURL, [kCGImageSourceShouldCache: false] as CFDictionary) else { return nil }
        let options: [CFString: Any] = [kCGImageSourceCreateThumbnailFromImageAlways: true, kCGImageSourceCreateThumbnailWithTransform: true,
                                        kCGImageSourceThumbnailMaxPixelSize: maxPixels, kCGImageSourceShouldCacheImmediately: true]
        guard let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else { return nil }
        let size = NSSize(width: CGFloat(image.width) / max(scale, 1), height: CGFloat(image.height) / max(scale, 1))
        return SendableImage(image: NSImage(cgImage: image, size: size), bytes: image.bytesPerRow * image.height)
    }
}

/// A file's modification time, so a picture or model reloads when its file is rewritten (a new pass reuses
/// the same names) and not when only the project's state changes. `fallback` if it can't be read.
enum FileVersion {
    /// Read at most once a second per file: views ask on every update, and a `stat` each time adds up (PRD §9.6).
    @MainActor private static var read: [String: (at: Date, value: Double, fallback: Double)] = [:]

    static func of(_ url: URL, else fallback: Double) -> Double {
        existing(url, projectVersion: fallback) ?? fallback
    }

    /// A multipart stage needs both existence and version for every file. One metadata lookup gives both.
    static func existing(_ url: URL, projectVersion fallback: Double) -> Double? {
        guard Thread.isMainThread else { return stat(url) }
        return MainActor.assumeIsolated {
            // A new project version (a pass finished) reads the file again at once, whatever the second says.
            if let cached = read[url.path], cached.fallback == fallback, Date().timeIntervalSince(cached.at) < 1 { return cached.value }
            // A newly delivered file can appear before the next project update. Never cache absence.
            guard let value = stat(url) else { read[url.path] = nil; return nil }
            if read.count > 512 { read.removeAll() }
            read[url.path] = (Date(), value, fallback)
            return value
        }
    }

    private static func stat(_ url: URL) -> Double? {
        ((try? FileManager.default.attributesOfItem(atPath: url.path))?[.modificationDate] as? Date)?.timeIntervalSince1970
    }
}

extension View {
    /// Calls `change` with whether the hosting window is actually visible: on screen, not minimized, not covered
    /// and its app not hidden. SwiftUI keeps a minimized or hidden window's views mounted, so `onAppear` and
    /// `onDisappear` can't say this.
    func onWindowVisibilityChange(_ change: @escaping (Bool) -> Void) -> some View {
        background(WindowVisibilityProbe(change: change))
    }
}

private struct WindowVisibilityProbe: NSViewRepresentable {
    let change: (Bool) -> Void
    func makeNSView(context: Context) -> Probe { Probe(change: change) }
    func updateNSView(_ view: Probe, context: Context) { view.change = change }

    final class Probe: NSView {
        var change: (Bool) -> Void
        private var observers: [NSObjectProtocol] = []
        private var last: Bool?
        init(change: @escaping (Bool) -> Void) { self.change = change; super.init(frame: .zero) }
        required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }

        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            observers.forEach(NotificationCenter.default.removeObserver)
            observers = []
            guard let window else { report(false); return }
            let names: [Notification.Name] = [NSWindow.didChangeOcclusionStateNotification, NSWindow.didMiniaturizeNotification,
                                              NSWindow.didDeminiaturizeNotification, NSWindow.willCloseNotification]
            for name in names {
                observers.append(NotificationCenter.default.addObserver(forName: name, object: window, queue: .main) { [weak self] note in
                    MainActor.assumeIsolated { self?.evaluate(closing: note.name == NSWindow.willCloseNotification) }
                })
            }
            evaluate(closing: false)
        }

        private func evaluate(closing: Bool) {
            guard let window else { report(false); return }
            report(!closing && window.isVisible && !window.isMiniaturized && window.occlusionState.contains(.visible))
        }

        private func report(_ visible: Bool) {
            guard visible != last else { return }
            last = visible
            change(visible)
        }

        deinit { observers.forEach(NotificationCenter.default.removeObserver) }
    }
}
