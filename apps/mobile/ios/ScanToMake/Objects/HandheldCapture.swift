import SwiftUI
import UIKit
import AVFoundation
import CoreImage
import ImageIO
import Vision

// Handheld capture records synchronized rear-camera RGB and LiDAR depth. The object can move independently
// of the phone; reconstruction must estimate object-relative poses. These are measured inputs, not a claim
// that a photo count constitutes complete coverage. The separate Object Capture scanner is unchanged.

enum HandheldDiagnosticOptions {
    static func seconds(arguments: [String], previewState: String) -> Int? {
        let key = "-STMHandheldDiagnosticSeconds"
        guard previewState == "ready", arguments.filter({ $0 == key }).count == 1,
              let index = arguments.firstIndex(of: key), index + 1 < arguments.count,
              let value = Int(arguments[index + 1]), (3...15).contains(value) else { return nil }
        return value
    }
}

enum HandheldCaptureArchive {
    enum ArchiveError: Error { case notShortLegacyCapture }

    /// Rename the complete old folder before opening a fresh one; no saved file is replaced or merged.
    static func preserveLegacy(_ folder: URL, identifier: UUID = UUID()) throws -> URL {
        let fm = FileManager.default
        let files = try fm.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil)
        let photos = files.filter { ["heic", "heif"].contains($0.pathExtension.lowercased()) }
        guard !photos.isEmpty, photos.count < HandheldCapture.minimumPhotos,
              !files.contains(where: { $0.lastPathComponent == "finished" || $0.lastPathComponent == "capture-frames.jsonl" || $0.lastPathComponent.hasSuffix(".depth.plist") }) else {
            throw ArchiveError.notShortLegacyCapture
        }
        let parent = folder.deletingLastPathComponent().appending(path: "Archives/\(folder.lastPathComponent)", directoryHint: .isDirectory)
        try fm.createDirectory(at: parent, withIntermediateDirectories: true)
        let archive = parent.appending(path: identifier.uuidString.lowercased(), directoryHint: .isDirectory)
        try fm.moveItem(at: folder, to: archive)
        return archive
    }
}

enum HandheldCapture {
    static let minimumPhotos = 24

    static var backCamera: AVCaptureDevice? { AVCaptureDevice.default(.builtInLiDARDepthCamera, for: .video, position: .back) }
    /// Whether New offers Scan in hand. Off until it's rebuilt on Apple's still-photo capture (KAN-217 P0).
    static let offered = false

    static var isAvailable: Bool {
        #if targetEnvironment(simulator)
        return true   // so the screens can be checked in the Simulator, which has no camera to capture with
        #else
        return backCamera != nil
        #endif
    }

    /// Launched with `-STMHandheldPreview ready` the capture screen opens at once, so a build can be checked on a
    /// device or the Simulator without tapping through. `capturing` (Simulator only) shows the capturing layout.
    /// Simulator screenshots only. On a phone the camera opens only from a tap on Scan in Hand (KAN-217 P0).
    @MainActor static func previewIfAsked() {
        #if DEBUG && targetEnvironment(simulator)
        guard let state = UserDefaults.standard.string(forKey: "STMHandheldPreview") else { return }
        UserDefaults.standard.removeObject(forKey: "STMHandheldPreview")
        let preview = state == "capturing"
        let diagnosticSeconds: Int? = nil
        // This launch-only path has no companion/project uploader. The random object's files stay local.
        Task { _ = await run(objectId: UUID().uuidString.lowercased(), preview: preview,
                             diagnosticSeconds: diagnosticSeconds, keepAwake: true) }
        #endif
    }

    /// One folder per object: Documents/HandheldCaptures/<object id>/0000.heic … plus `finished` when complete.
    static func folder(_ objectId: String) -> URL {
        URL.documentsDirectory.appending(path: "HandheldCaptures/\(objectId)", directoryHint: .isDirectory)
    }
    /// A capture that finished on this phone, so a send cut short can resume.
    static func finished(_ objectId: String) -> Bool {
        FileManager.default.fileExists(atPath: folder(objectId).appending(path: "finished").path)
    }

    /// Shows the capture full screen. True when photos were taken and finished; false when cancelled.
    @MainActor static func run(objectId: String, preview: Bool = false, diagnosticSeconds: Int? = nil, keepAwake: Bool = false) async -> Bool {
        guard let presenter = topViewController() else { return false }
        return await withCheckedContinuation { continuation in
            var resumed = false
            let host = UIHostingController(rootView: AnyView(EmptyView()))
            host.rootView = AnyView(HandheldCaptureView(folder: folder(objectId), preview: preview,
                                                      diagnosticSeconds: diagnosticSeconds, keepAwake: keepAwake) { done in
                host.dismiss(animated: true)
                guard !resumed else { return }
                resumed = true
                continuation.resume(returning: done)
            })
            host.modalPresentationStyle = .fullScreen
            presenter.present(host, animated: true)
        }
    }

    @MainActor private static func topViewController() -> UIViewController? {
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        var top = scenes.flatMap(\.windows).first { $0.isKeyWindow }?.rootViewController
        while let presented = top?.presentedViewController { top = presented }
        return top
    }
}

/// The two ways to scan, for a "Scan It" menu: walk around it (Object Capture) or hold it up and turn it.
struct ScanChoices: View {
    let walkAround: Bool
    let choose: (_ handheld: Bool) -> Void
    var body: some View {
        if HandheldCapture.isAvailable {
            Button("Hold It Up and Turn It", systemImage: "hand.raised") { choose(true) }
        }
        if walkAround {
            Button("Walk Around It", systemImage: "figure.walk") { choose(false) }
        }
    }
}

// MARK: - Camera

/// Sensor evidence, separate from how dark the object itself is. A valid exposure can legitimately
/// produce a very dark photo; the failed capture had both near-black pixels and zero exposure/ISO.
enum HandheldCaptureQuality {
    static func canCapture(lastFrameAt: TimeInterval?, lastDepthAt: TimeInterval?, now: TimeInterval, exposure: Double, iso: Double) -> Bool {
        guard let lastFrameAt, let lastDepthAt, exposure.isFinite, exposure > 0, iso.isFinite, iso > 0 else { return false }
        return now >= lastFrameAt && now - lastFrameAt < 1.5 && now >= lastDepthAt && now - lastDepthAt < 1.5
    }
}

/// At most one live analysis at a time, four a second: late frames are simply skipped.
private final class AnalysisGate: @unchecked Sendable {
    private let lock = NSLock()
    private var busy = false
    private var last = Date.distantPast
    func enter() -> Bool {
        lock.lock(); defer { lock.unlock() }
        guard !busy, Date().timeIntervalSince(last) > 0.25 else { return false }
        busy = true; last = Date()
        return true
    }
    func leave() { lock.lock(); busy = false; lock.unlock() }
}
private let readinessGate = AnalysisGate()
private let depthReadinessGate = AnalysisGate()

// fileprivate keeps the AVFoundation owner out of the generated Objective-C header.
@MainActor @Observable fileprivate final class HandheldCamera: NSObject {
    enum Phase: Equatable { case ready, countdown(Int), capturing, paused, saving, finished }
    var phase: Phase = .ready
    var taken = 0
    var bytesSaved: Int64 = 0
    var failure: String?
    var notice: String?
    var mask: CGImage?
    var lastVideoFrameAt: TimeInterval?
    var lastDepthFrameAt: TimeInterval?
    var previewRendering = false
    var previewSize = CGSize.zero
    var legacyCapture = false
    var recordingLimitReached = false
    var diagnosticOutcome: String?

    let session = AVCaptureSession()
    let folder: URL
    private let videoOutput = AVCaptureVideoDataOutput()
    private let queue = DispatchQueue(label: "handheld.camera")
    private var device: AVCaptureDevice?
    private var recorder: HandheldDepthRecorder?
    private var countdownTask: Task<Void, Never>?
    private var watchdog: Timer?
    private var diagnosticsTask: Task<Void, Never>?
    nonisolated private let analysisGate = AnalysisGate()
    @ObservationIgnored private var maskJob: Task<Void, Never>?
    @ObservationIgnored private var preparedMask = false
    @ObservationIgnored private var lastMaskAt: TimeInterval?
    private var closed = false
    private var finishInProgress = false
    private var restartInProgress = false
    private var didFinish = false

    init(folder: URL) {
        self.folder = folder
        super.init()
        // The LiDAR session must never outlive the app's time on screen: going to the background (which
        // swiping the app away passes through) or the scene going away stops it at once (KAN-217 P0: a session
        // left running when the app was killed left every app's camera black).
        let center = NotificationCenter.default
        for name in [UIApplication.didEnterBackgroundNotification, UIScene.didDisconnectNotification] {
            lifecycle.append(center.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated { self?.close() }
            })
        }
    }
    @ObservationIgnored private var lifecycle: [NSObjectProtocol] = []
    isolated deinit { lifecycle.forEach(NotificationCenter.default.removeObserver) }

    var canStart: Bool {
        let now = ProcessInfo.processInfo.systemUptime
        guard !closed, !recordingLimitReached, !legacyCapture, failure == nil, recorder != nil, session.isRunning, let device,
              previewRendering, previewSize.width > 1, previewSize.height > 1 else { return false }
        return HandheldCaptureQuality.canCapture(lastFrameAt: lastVideoFrameAt, lastDepthAt: lastDepthFrameAt, now: now,
            exposure: CMTimeGetSeconds(device.exposureDuration), iso: Double(device.iso))
    }

    var canRecordAgain: Bool {
        !closed && !restartInProgress && !finishInProgress && phase == .paused && legacyCapture &&
            recorder == nil && taken > 0 && taken < HandheldCapture.minimumPhotos
    }

    func recordAgain() async {
        guard canRecordAgain else { return }
        restartInProgress = true; phase = .saving
        defer { restartInProgress = false }
        do {
            _ = try HandheldCaptureArchive.preserveLegacy(folder)
            legacyCapture = false; taken = 0; bytesSaved = 0
            recordingLimitReached = false; failure = nil; didFinish = false
            lastVideoFrameAt = nil; lastDepthFrameAt = nil; mask = nil
            notice = "Your previous photos are preserved in this project's capture archive."
            phase = .ready
            await open()
        } catch {
            phase = .paused
            failure = "Your previous capture could not be archived. Its photos have not been deleted."
        }
    }

    fileprivate func previewChanged(rendering: Bool, size: CGSize) {
        previewRendering = rendering; previewSize = size
    }

    private func recordDiagnostics(_ event: String) {
        let now = ProcessInfo.processInfo.systemUptime
        func number(_ value: Double?) -> Any {
            guard let value, value.isFinite else { return NSNull() }
            return value
        }
        let report: [String: Any] = [
            "event": event, "at": ISO8601DateFormatter().string(from: Date()),
            "captureMethod": "synchronized-rear-lidar", "sessionRunning": session.isRunning,
            "previewRendering": previewRendering, "previewWidth": previewSize.width,
            "previewHeight": previewSize.height, "framesSaved": taken, "bytesSaved": bytesSaved,
            "rgbReceived": lastVideoFrameAt != nil, "depthReceived": lastDepthFrameAt != nil,
            "secondsSinceRGB": number(lastVideoFrameAt.map { now - $0 }),
            "secondsSinceDepth": number(lastDepthFrameAt.map { now - $0 }),
            "exposureSeconds": number(device.map { CMTimeGetSeconds($0.exposureDuration) }),
            "iso": number(device.map { Double($0.iso) }), "canStart": canStart,
            "sessionInterrupted": session.isInterrupted, "phase": String(describing: phase),
            "diagnosticOutcome": diagnosticOutcome ?? "",
            "failure": failure ?? "", "notice": notice ?? ""
        ]
        if let data = try? JSONSerialization.data(withJSONObject: report, options: [.sortedKeys]) {
            try? data.write(to: folder.appending(path: "capture-ui-diagnostics.json"), options: .atomic)
        }
    }

    private func observeStream() {
        diagnosticsTask?.cancel()
        diagnosticsTask = Task { @MainActor [weak self] in
            while !Task.isCancelled {
                guard let self, !self.closed else { return }
                if let snapshot = await self.recorder?.diagnosticSnapshot(), !self.closed, !Task.isCancelled,
                   let data = try? JSONEncoder().encode(snapshot) {
                    try? data.write(to: self.folder.appending(path: "capture-stream-diagnostics.json"), options: .atomic)
                }
                guard !self.closed, !Task.isCancelled else { return }
                self.recordDiagnostics("live")
                do { try await Task.sleep(for: .seconds(1)) } catch { return }
            }
        }
    }

    private func retain(_ summary: HandheldDepthRecorder.Summary) {
        taken = summary.framesSaved; bytesSaved = summary.bytes
        recordingLimitReached = summary.limitReached
        if let data = try? JSONEncoder().encode(summary) {
            try? data.write(to: folder.appending(path: "capture-diagnostics.json"), options: .atomic)
        }
    }

    func open() async {
        guard await AVCaptureDevice.requestAccess(for: .video) else {
            failure = "Counterpart needs camera access. You can enable it in Settings."; return
        }
        guard !closed else { return }
        guard let device = HandheldCapture.backCamera else {
            failure = "Handheld depth capture needs a rear LiDAR camera."; return
        }
        // A completed capture belongs to the retry flow; opening a camera must never erase it.
        if FileManager.default.fileExists(atPath: folder.appending(path: "finished").path) {
            failure = "This capture is already saved. Return to the project to send it."; return
        }
        do { try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true) }
        catch { failure = "Counterpart couldn't create a folder for this capture."; return }
        self.device = device
        let callbacks = HandheldDepthRecorder.Callbacks(
            onVideo: { [weak self] sample in self?.receivedVideo(sample) },
            onSaved: { [weak self] frame in
                Task { @MainActor in
                    guard let self, !self.closed else { return }
                    self.taken = frame.framesSaved
                    self.bytesSaved += frame.byteCount
                }
            },
            onDepthReady: { [weak self] in
                guard depthReadinessGate.enter() else { return }
                let now = ProcessInfo.processInfo.systemUptime
                Task { @MainActor in self?.lastDepthFrameAt = now }
                depthReadinessGate.leave()
            },
            onFailure: { [weak self] message in Task { @MainActor in await self?.captureFailed(message) } },
            onLimitReached: { [weak self] message in Task { @MainActor in await self?.recordingLimit(message) } })
        let recorder = HandheldDepthRecorder(device: device, videoOutput: videoOutput, folder: folder, callbacks: callbacks)
        self.recorder = recorder
        do {
            let recovered = try await recorder.recover()
            retain(recovered)
            if recovered.framesSaved > 0 {
                phase = .paused
                notice = "Your recorded frames are still here. Resume capture or save them to the project."
            }
        } catch is HandheldDepthFrameCodec.LegacyCapture {
            // An older photo capture can be saved, but must not be mixed with a new RGB-D stream.
            self.recorder = nil; legacyCapture = true; phase = .paused
            let files = (try? FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: [.fileSizeKey])) ?? []
            let images = files.filter { ["heic", "heif"].contains($0.pathExtension.lowercased()) }
            taken = images.count
            bytesSaved = images.reduce(Int64(0)) { $0 + Int64((try? $1.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0) }
            notice = taken < HandheldCapture.minimumPhotos
                ? "This older capture has too few photos to save. Record Again preserves these photos and starts a fresh capture."
                : "Your previous photos are still here. Save this capture to the project."
            return
        } catch {
            failure = "The saved capture couldn't be reopened: \(error.localizedDescription)"; return
        }
        guard !closed else { return }
        let session = session, videoOutput = videoOutput
        let error: String? = await withCheckedContinuation { continuation in
            queue.async {
                session.beginConfiguration()
                do {
                    let input = try AVCaptureDeviceInput(device: device)
                    guard session.canAddInput(input) else { throw CaptureSetupError.input }
                    session.addInput(input)
                    videoOutput.videoSettings = [kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA]
                    videoOutput.alwaysDiscardsLateVideoFrames = true
                    guard session.canAddOutput(videoOutput) else { throw CaptureSetupError.output }
                    session.addOutput(videoOutput)
                    try recorder.install(in: session)
                    session.commitConfiguration()
                    session.startRunning()
                    continuation.resume(returning: nil)
                } catch {
                    // Nothing stays configured on the LiDAR camera after a failed start: the next open starts clean.
                    for output in session.outputs { session.removeOutput(output) }
                    for input in session.inputs { session.removeInput(input) }
                    session.commitConfiguration()
                    continuation.resume(returning: error.localizedDescription)
                }
            }
        }
        if closed { let session = session; queue.async { session.stopRunning() }; return }
        if let error { failure = "The depth camera couldn't start: \(error)" }
        recordDiagnostics("configured")
        observeStream()
    }

    private enum CaptureSetupError: LocalizedError {
        case input, output
        var errorDescription: String? { "The camera does not support this capture configuration." }
    }

    /// Explicit launch argument only. Readiness, countdown, admission and finish use the production flow.
    func diagnosticCapture(seconds: Int) async -> Bool {
        guard (3...15).contains(seconds), !closed else { return false }
        diagnosticOutcome = "waiting-for-readiness"
        notice = "Diagnostic capture: waiting for camera and LiDAR, then recording for \(seconds) seconds."
        let readyDeadline = ProcessInfo.processInfo.systemUptime + 30
        while !canStart {
            guard !closed, !Task.isCancelled, failure == nil, ProcessInfo.processInfo.systemUptime < readyDeadline else {
                diagnosticOutcome = "not-ready"
                notice = "Diagnostic capture did not start. Camera readiness details are saved on this phone."
                recordDiagnostics("diagnostic-not-ready"); return false
            }
            do { try await Task.sleep(for: .milliseconds(100)) } catch { return false }
        }
        start()
        let startDeadline = ProcessInfo.processInfo.systemUptime + 6
        while phase != .capturing {
            guard !closed, !Task.isCancelled, failure == nil, ProcessInfo.processInfo.systemUptime < startDeadline else {
                countdownTask?.cancel(); diagnosticOutcome = "start-failed"
                recordDiagnostics("diagnostic-start-failed"); return false
            }
            do { try await Task.sleep(for: .milliseconds(100)) } catch { countdownTask?.cancel(); return false }
        }
        diagnosticOutcome = "recording-\(seconds)-seconds"
        recordDiagnostics("diagnostic-recording")
        do { try await Task.sleep(for: .seconds(seconds)) }
        catch { await pause(); diagnosticOutcome = "cancelled"; return false }
        guard !closed, !Task.isCancelled else { return false }
        let saved = await finish()
        diagnosticOutcome = saved ? "saved-locally" : "stopped-with-retained-frames"
        recordDiagnostics("diagnostic-stopped")
        return saved
    }

    func start() {
        guard (phase == .ready || phase == .paused), canStart else { return }
        countdownTask?.cancel()
        phase = .countdown(3)
        countdownTask = Task { @MainActor [weak self] in
            guard let self else { return }
            for remaining in stride(from: 3, to: 0, by: -1) {
                guard !Task.isCancelled, !self.closed else { return }
                self.phase = .countdown(remaining)
                do { try await Task.sleep(for: .seconds(1)) } catch { return }
            }
            guard self.canStart, let recorder = self.recorder else {
                self.phase = .paused
                self.notice = "Waiting for synchronized camera and depth data."; return
            }
            do {
                try await recorder.start()
                guard !self.closed else { _ = await recorder.stop(); return }
                self.phase = .capturing; self.notice = nil
                self.watchdog?.invalidate()
                self.watchdog = Timer.scheduledTimer(withTimeInterval: 0.5, repeats: true) { [weak self] _ in
                    Task { @MainActor in
                        guard let self, self.phase == .capturing else { return }
                        if !self.canStart {
                            self.notice = "Capture was interrupted. Recorded frames are preserved."
                            await self.pause()
                        }
                    }
                }
                self.recordDiagnostics("recording")
            } catch { await self.captureFailed(error.localizedDescription) }
        }
    }

    func pause() async {
        guard phase == .capturing else { return }
        phase = .saving; watchdog?.invalidate(); watchdog = nil
        if let summary = await recorder?.stop() {
            retain(summary)
            if let failure = summary.failure { self.failure = failure }
        }
        guard !closed else { return }
        phase = .paused; recordDiagnostics("paused")
    }

    private func captureFailed(_ message: String) async {
        guard !closed, phase != .finished else { return }
        failure = message; countdownTask?.cancel(); watchdog?.invalidate(); watchdog = nil
        phase = .saving
        if let summary = await recorder?.stop() { retain(summary) }
        guard !closed else { return }
        phase = .paused; recordDiagnostics("capture-failed")
    }

    private func recordingLimit(_ message: String) async {
        guard !closed else { return }
        notice = message
        await pause()
        recordDiagnostics("recording-limit")
    }

    /// Stop admitting frames and drain the single writer before the upload can see a finished marker.
    func finish() async -> Bool {
        guard !closed, !finishInProgress else { return didFinish }
        finishInProgress = true
        let savingKnownFailure = failure != nil
        countdownTask?.cancel(); watchdog?.invalidate(); watchdog = nil; phase = .saving
        if let summary = await recorder?.stop() {
            retain(summary)
            if let failure = summary.failure, !savingKnownFailure {
                self.failure = failure; phase = .paused; finishInProgress = false
                return false
            }
        }
        guard !closed else { finishInProgress = false; return false }
        guard taken >= HandheldCapture.minimumPhotos else {
            phase = .paused; notice = "There aren't enough recorded frames to send yet."
            finishInProgress = false; return false
        }
        do {
            try Data().write(to: folder.appending(path: "finished"), options: .atomic)
            failure = nil
            didFinish = true; phase = .finished; recordDiagnostics("saved")
        } catch { failure = "Counterpart couldn't save the capture."; phase = .paused }
        finishInProgress = false
        return didFinish
    }

    func close() {
        guard !closed else { return }
        closed = true; countdownTask?.cancel(); watchdog?.invalidate(); watchdog = nil
        diagnosticsTask?.cancel(); diagnosticsTask = nil
        maskJob?.cancel(); maskJob = nil; mask = nil
        let recorder = recorder, session = session, queue = queue
        // The camera is released first, whatever the writer is doing; the last write drains after.
        queue.async { session.stopRunning() }
        Task { _ = await recorder?.stop() }
    }

    nonisolated private func receivedVideo(_ sample: CMSampleBuffer) {
        guard let pixels = CMSampleBufferGetImageBuffer(sample) else { return }
        if readinessGate.enter() {
            let now = ProcessInfo.processInfo.systemUptime
            Task { @MainActor [weak self] in self?.lastVideoFrameAt = now }
            readinessGate.leave()
        }
        guard analysisGate.enter() else { return }
        nonisolated(unsafe) let frame = pixels
        Task { @MainActor [weak self, analysisGate] in
            guard let self, !self.closed else { analysisGate.leave(); return }
            self.startMask(frame)
        }
    }

    /// The outline is optional. No frame waits for a Vision asset download and
    /// no part of the RGB/depth recorder depends on the outline being ready.
    private func startMask(_ pixels: CVPixelBuffer) {
        let now = ProcessInfo.processInfo.systemUptime
        let budget = PowerBudget.current
        guard budget.wantsOutline(last: lastMaskAt, now: now) else {
            if budget == .hot { mask = nil }
            analysisGate.leave()
            return
        }
        if maskJob == nil {
            // One attempt per camera, including when offline. Don't capture pixels.
            maskJob = Task(priority: .utility) { [weak self, analysisGate] in
                defer { analysisGate.leave() }
                let ready = await Self.prepareOutline()
                if !Task.isCancelled { self?.preparedMask = ready }
            }
            return
        }
        guard preparedMask else { analysisGate.leave(); return }
        lastMaskAt = now
        nonisolated(unsafe) let frame = pixels
        maskJob = Task.detached(priority: .utility) { [weak self, analysisGate] in
            defer { analysisGate.leave() }
            guard !Task.isCancelled, let mask = await Self.objectMask(frame), !Task.isCancelled else { return }
            await self?.showMask(mask)
        }
    }

    private func showMask(_ image: CGImage) {
        if !closed, PowerBudget.current != .hot { mask = image }
    }

    @available(iOS 27.0, *)
    nonisolated private static func outlineRequest() -> GenerateIterativeSegmentationRequest {
        let request = GenerateIterativeSegmentationRequest(seedPoint: NormalizedPoint(x: 0.5, y: 0.5))
        request.qualityLevel = .fast
        return request
    }

    nonisolated private static func prepareOutline() async -> Bool {
        guard #available(iOS 27.0, *), !Task.isCancelled else { return false }
        let request = outlineRequest()
        if case .ready = await request.assetStatus { return true }
        guard !Task.isCancelled else { return false }
        do { try await request.downloadAssets() } catch { return false }
        if case .ready = await request.assetStatus { return true }
        return false
    }

    nonisolated static func objectMask(_ pixels: CVPixelBuffer) async -> CGImage? {
        guard #available(iOS 27.0, *) else { return nil }
        return try? await outlineRequest().perform(on: pixels, orientation: nil)?.cgImage
    }
}


// MARK: - Screen

struct HandheldCaptureView: View {
    let folder: URL
    let done: (Bool) -> Void
    private let preview: Bool
    private let diagnosticSeconds: Int?
    private let keepAwake: Bool
    @State private var camera: HandheldCamera
    @State private var previousIdleTimerDisabled: Bool?
    @Environment(\.scenePhase) private var scenePhase

    fileprivate init(folder: URL, preview: Bool = false, diagnosticSeconds: Int? = nil, keepAwake: Bool = false, done: @escaping (Bool) -> Void) {
        self.folder = folder
        self.done = done
        self.preview = preview
        self.diagnosticSeconds = diagnosticSeconds
        self.keepAwake = keepAwake
        let camera = HandheldCamera(folder: folder)
        if preview { camera.phase = .capturing; camera.taken = 52 }
        _camera = State(initialValue: camera)
    }

    private var instruction: String {
        switch camera.phase {
        case .ready: return "Hold the whole object in view."
        case .countdown, .capturing: return "Show different views of the object. You can pause to change your grip."
        case .paused: return "Capture paused. Resume when you're ready, or save what you've captured."
        case .saving: return "Saving the recorded camera and depth data."
        case .finished: return "Capture saved."
        }
    }

    var body: some View {
        ZStack {
            Color.black.ignoresSafeArea()
            CameraPreview(session: camera.session, mirrored: false) { rendering, size in
                camera.previewChanged(rendering: rendering, size: size)
            }
            .ignoresSafeArea()
            if let mask = camera.mask {
                Image(decorative: mask, scale: 1, orientation: .right)
                    .resizable()
                    .scaledToFill()
                    .colorMultiply(cobalt)
                    .blendMode(.screen)
                    .opacity(0.45)
                    .ignoresSafeArea()
                    .allowsHitTesting(false)
            }
            Circle()
                .strokeBorder(.white.opacity(0.7), style: StrokeStyle(lineWidth: 2, dash: [8, 8]))
                .frame(width: 260, height: 260)
                .allowsHitTesting(false)
            if case .countdown(let seconds) = camera.phase {
                Text("\(seconds)")
                    .font(.system(size: 88, weight: .bold, design: .rounded))
                    .foregroundStyle(.white)
                    .contentTransition(.numericText(countsDown: true))
                    .accessibilityLabel("Starting in \(seconds)")
            }
            VStack(spacing: 12) {
                HStack {
                    Button("Cancel", systemImage: "xmark") { camera.close(); done(false) }
                        .labelStyle(.iconOnly)
                        .buttonStyle(.glass)
                        .controlSize(.large)
                    Spacer()
                    Label(diagnosticSeconds != nil ? "Diagnostic Capture" : camera.legacyCapture ? "Saved Capture" : "Handheld LiDAR", systemImage: "viewfinder")
                        .font(.headline).padding(12).glassEffect(.regular, in: .capsule)
                }
                Text(camera.failure ?? (camera.phase == .ready && !camera.canStart ? "Waiting for the camera and LiDAR." : instruction))
                    .font(.title3.weight(.semibold))
                    .multilineTextAlignment(.center)
                    .padding(.horizontal, 18).padding(.vertical, 12)
                    .glassEffect(.regular, in: .rect(cornerRadius: 22))
                if let notice = camera.notice {
                    Label(notice, systemImage: "info.circle")
                        .font(.headline)
                        .padding(.horizontal, 16).padding(.vertical, 10)
                        .glassEffect(.regular.tint(.orange), in: .capsule)
                }
                Spacer()
                if camera.phase != .ready {
                    HStack {
                        if camera.phase == .saving { ProgressView() }
                        Text("\(camera.taken) depth frames recorded")
                        Spacer()
                        Text(ByteCountFormatter.string(fromByteCount: camera.bytesSaved, countStyle: .file))
                            .foregroundStyle(.secondary)
                    }
                    .font(.subheadline.monospacedDigit())
                    .padding(.horizontal, 18).padding(.vertical, 12)
                    .glassEffect(.regular, in: .rect(cornerRadius: 22))
                }
                if camera.phase == .ready {
                    Button { camera.start() } label: { Label("Start", systemImage: "record.circle").frame(maxWidth: .infinity) }
                        .buttonStyle(.glassProminent)
                        .controlSize(.extraLarge)
                        .disabled(!camera.canStart)
                } else if camera.phase == .paused {
                    if camera.canRecordAgain {
                        Button { Task { await camera.recordAgain() } } label: { Label("Record Again", systemImage: "arrow.counterclockwise").frame(maxWidth: .infinity) }
                            .buttonStyle(.glassProminent)
                            .controlSize(.extraLarge)
                    }
                    if !camera.recordingLimitReached && !camera.legacyCapture && camera.failure == nil {
                        Button { camera.start() } label: { Label("Resume", systemImage: "record.circle").frame(maxWidth: .infinity) }
                            .buttonStyle(.glassProminent)
                            .controlSize(.extraLarge)
                            .disabled(!camera.canStart)
                    }
                    Button { Task { if await camera.finish() { done(true) } } } label: { Label("Save Capture", systemImage: "checkmark").frame(maxWidth: .infinity) }
                        .buttonStyle(.glass)
                        .controlSize(.large)
                        .disabled(camera.taken < HandheldCapture.minimumPhotos)
                } else if camera.phase == .capturing {
                    HStack {
                        Button { Task { await camera.pause() } } label: { Label("Pause", systemImage: "pause.fill").frame(maxWidth: .infinity) }
                            .buttonStyle(.glass)
                        Button { Task { if await camera.finish() { done(true) } } } label: { Label("Done", systemImage: "checkmark").frame(maxWidth: .infinity) }
                            .buttonStyle(.glassProminent)
                            .disabled(camera.taken < HandheldCapture.minimumPhotos)
                    }
                    .controlSize(.extraLarge)
                }
            }
            .padding(20)
        }
        .tint(cobalt)
        .task {
            if !preview {
                await camera.open()
                // A stand-mounted diagnostic stays visible/awake after saving until explicitly closed.
                if let diagnosticSeconds { _ = await camera.diagnosticCapture(seconds: diagnosticSeconds) }
            }
        }
        .onAppear {
            if keepAwake, previousIdleTimerDisabled == nil {
                previousIdleTimerDisabled = UIApplication.shared.isIdleTimerDisabled
                UIApplication.shared.isIdleTimerDisabled = true
            }
        }
        .onChange(of: scenePhase) { _, phase in
            // Leaving the foreground ends the capture: the camera is released and the screen closes, with
            // whatever was saved kept for the next open.
            if phase == .background { camera.close(); done(false) }
        }
        .onDisappear {
            camera.close()
            if let previousIdleTimerDisabled { UIApplication.shared.isIdleTimerDisabled = previousIdleTimerDisabled }
        }
    }
}

/// The live camera image. The front camera's preview is mirrored like a mirror; the photos never are.
private struct CameraPreview: UIViewRepresentable {
    let session: AVCaptureSession
    let mirrored: Bool
    let stateChanged: (Bool, CGSize) -> Void

    final class PreviewView: UIView {
        override class var layerClass: AnyClass { AVCaptureVideoPreviewLayer.self }
        var preview: AVCaptureVideoPreviewLayer { layer as! AVCaptureVideoPreviewLayer }
        var stateChanged: ((Bool, CGSize) -> Void)?
        private var observation: NSKeyValueObservation?
        private var lastRendering: Bool?
        private var lastSize = CGSize.zero
        func observePreview() {
            observation = preview.observe(\.isPreviewing, options: [.initial, .new]) { [weak self] _, _ in
                DispatchQueue.main.async { self?.reportState() }
            }
        }
        override func layoutSubviews() { super.layoutSubviews(); reportState() }
        override func didMoveToWindow() { super.didMoveToWindow(); reportState() }
        private func reportState() {
            let rendering = window != nil && preview.isPreviewing
            let size = bounds.size
            guard rendering != lastRendering || size != lastSize else { return }
            lastRendering = rendering; lastSize = size
            DispatchQueue.main.async { [weak self] in self?.stateChanged?(rendering, size) }
        }
    }

    func makeUIView(context: Context) -> PreviewView {
        let view = PreviewView()
        view.stateChanged = stateChanged
        view.preview.session = session
        view.preview.videoGravity = .resizeAspectFill
        view.observePreview()
        return view
    }

    func updateUIView(_ view: PreviewView, context: Context) {
        view.stateChanged = stateChanged
        guard let connection = view.preview.connection else { return }
        if connection.isVideoRotationAngleSupported(90) { connection.videoRotationAngle = 90 }
        connection.automaticallyAdjustsVideoMirroring = false
        if connection.isVideoMirroringSupported { connection.isVideoMirrored = mirrored }
    }
}
