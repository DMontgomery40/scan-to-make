import Foundation

// PROJECT_READS

struct Project {
    enum State { case new, touchingUp, failed }
    var id = "object-1"
    var state = State.new
    var scan: String?
    var capture: [String]?
}
typealias StmObject = Project
struct CompanionError: Error {
    var code: String
    var message: String
    var needsPairing: Bool { false }
    static let unreachable = Self(code: "unreachable", message: "Interrupted upload")
}
typealias MacError = CompanionError
struct ChosenPhoto: Equatable { var id: String }

@MainActor enum HandheldCapture {
    static var frames: [String] = []
    static var captures = 0
    static var isFinished = false
    static func finished(_ id: String) -> Bool { isFinished }
    static func run(objectId: String) async -> Bool {
        captures += 1
        frames = (0..<3).map { "capture-\(captures)-frame-\($0)" }
        isFinished = true
        return true
    }
    static func reset() { frames = []; captures = 0; isFinished = false; MacConnection.pending = [:]; MacConnection.pendingEfforts = [:]; MacConnection.requested = [] }
}

/// The Mac side: what it has received, keyed by file, and whether start came before every file.
@MainActor final class MacConnection {
    static var pending: [String: [ChosenPhoto]] = [:]
    static var pendingEfforts: [String: String] = [:]
    static var requested: Set<String> = []
    var events: [String] = []
    var startedEfforts: [String?] = []
    var received: [Int: String] = [:]
    var photos: Set<String> = []
    // KeptScan
    var savedRun: String?
    var stopped: KeptScan?
    func keptScan(_ id: String) -> KeptScan? { stopped ?? savedRun.map { .finished(run: $0) } }
    var client: MacConnection { self }
    func makeFromScan(_ id: String, kind: String, instructions: String, fit: String?, destinationId: String? = nil, deferStart: Bool = false, reasoningEffort: String? = nil) async throws -> Project {
        fatalError("Retrying a draft cannot reuse a different project")
    }
    func get(_ id: String) async throws -> Project { Project(id: id) }
    static var removedRun: String?
    static func isRemoved(_ project: String, _ run: String, _ defaults: UserDefaults) -> Bool { run == removedRun }
    static let removedWhileSending = MacError(code: "scan-removed", message: "Removed during upload")
    static func setPendingDeclare(project: String, run: String?) {}
    func recordStoppedDeclare(_ id: String) -> Bool { false }
    func retryPendingDeclares() async {}
    var atStart: (() async throws -> Void)?
    var beforeUpload: (() async -> Void)?
    var captureWarning: String?
    func localScanWarning(_ id: String) -> String? { captureWarning }
    var captures = 0
    var failUpload = false
    var startedWithIncompleteCapture = false
    var startedWithoutPhotos = false
    var expectedPhotos: Set<String> = []
    func scan(_ id: String) async throws -> String? {
        captures += 1
        savedRun = "run-\(captures)"
        events.append("capture-walkaround")
        return savedRun
    }
    func finishedScan(_ id: String) async -> String? { savedRun }
    var manifests: [[String: Any]?] = []
    var captureExtraTotals: [Int] = []
    var sendChosenCalls: [(offset: Int, total: Int?, reportProgress: Bool)] = []
    func sendCapture(_ id: String, run: String, modelRequired: Bool = true) async throws -> [String: Any]? {
        try await sendCaptureWithCount(id, run: run, modelRequired: modelRequired).manifest
    }
    func sendCaptureWithCount(_ id: String, run: String, modelRequired: Bool = true, extraTotal: Int = 0) async throws -> (manifest: [String: Any]?, count: Int) {
        captureExtraTotals.append(extraTotal)
        if let check = beforeUpload { beforeUpload = nil; await check() }
        events.append("send-walkaround:\(run)")
        let frames = (0..<3).map { "\(run)-frame-\($0)" }
        try upload(frames)
        return (["version": 1, "images": frames, "depthRequired": false, "source": "object-capture"], frames.count)
    }
    func sendHandheld(_ id: String) async throws -> StmObject {
        _ = try await uploadHandheld(id)
        return try await start(id)
    }
    func uploadHandheld(_ id: String) async throws -> [String: Any] {
        try await uploadHandheldWithCount(id).manifest
    }
    func uploadHandheldWithCount(_ id: String, extraTotal: Int = 0) async throws -> (manifest: [String: Any], count: Int) {
        captureExtraTotals.append(extraTotal)
        events.append("send-handheld")
        try upload(HandheldCapture.frames)
        return (["images": HandheldCapture.frames], HandheldCapture.frames.count)
    }
    func sendChosen(_ id: String, _ chosen: [ChosenPhoto], forMessage: Bool = false, offset: Int = 0, total: Int? = nil, reportProgress: Bool = false) async throws {
        if !chosen.isEmpty { sendChosenCalls.append((offset, total, reportProgress)) }
        for photo in chosen where !photos.contains(photo.id) {
            events.append("send-photo")
            if failUpload { failUpload = false; throw CompanionError(code: "unreachable", message: "Interrupted upload") }
            photos.insert(photo.id)
        }
    }
    private func upload(_ frames: [String]) throws {
        for (index, frame) in frames.enumerated() where received[index] == nil {
            received[index] = frame
            if failUpload {
                failUpload = false
                throw CompanionError(code: "unreachable", message: "Interrupted upload")
            }
        }
    }
    func start(_ id: String, captureManifest: [String: Any]? = nil, reasoningEffort: String? = nil) async throws -> StmObject {
        events.append("start")
        startedEfforts.append(reasoningEffort)
        if let check = atStart { atStart = nil; try await check() }
        manifests.append(captureManifest)
        if (HandheldCapture.isFinished || savedRun != nil) && received.count < 3 { startedWithIncompleteCapture = true }
        if !expectedPhotos.isSubset(of: photos) { startedWithoutPhotos = true }
        return StmObject(state: .touchingUp)
    }
    static func pendingPhotos(_ id: String) -> [ChosenPhoto] { pending[id] ?? [] }
    static func savePending(_ id: String, _ photos: [ChosenPhoto]) { pending[id] = photos }
    static func savePendingEffort(_ id: String, _ effort: String) { pendingEfforts[id] = effort }
    static func pendingEffort(_ id: String) -> String? { pendingEfforts[id] }
    static func clearPending(_ id: String) { pending[id] = nil; pendingEfforts[id] = nil; requested.remove(id) }
    static func sendRequested(_ id: String) -> Bool { requested.contains(id) }
    static func markSendRequested(_ id: String) { requested.insert(id) }
    // SEND_PROJECT
}

/// Upload scheduling runs as in the app. Only the final background send is awaited inline.
@MainActor final class ProjectsStore {
    let mac = MacConnection()
    var sending: Set<String> = []
    var failure: Error?
    var latest: Project?
    private var reads = ProjectReads()
    func startRequest() -> Int { reads.start() }
    var makeFromScanPhotos = true
    func reset() { reads.reset(); latest = nil }
    func project(_ id: String) -> Project? { latest?.id == id ? latest : nil }
    var uploadTasks: [String: Task<Void, Never>] = [:]
    var sendFailures: [String: String] = [:]
    func refreshStoppedScans() {}
    func reload(_ id: String) async {}
    func onPair() { fatalError("Unexpected pairing request") }
    // DRAFT_SEND_METHODS
    @discardableResult func replace(_ project: Project, ticket: Int) -> Bool {
        guard reads.accept(project.id, ticket: ticket) else { return false }
        latest = project
        return true
    }
    func replace(_ project: Project) { latest = project }
    func sendInBackground(_ id: String, _ body: @escaping @MainActor () async throws -> Void) async {
        sending.insert(id)
        defer { sending.remove(id) }
        do { try await body() } catch { failure = error }
    }
}
@propertyWrapper final class FixtureState<Value> {
    var wrappedValue: Value
    init(wrappedValue: Value) { self.wrappedValue = wrappedValue }
}

// Only UI state and native boundaries are replaced. The async methods below are extracted verbatim
// from the production views and MacConnection, as in the lifecycle seam alongside this test.
@MainActor struct NewObjectView {
    enum Attached: Equatable { case walkAround, inHand }
    let store = ProjectsStore()
    // ScanUse
    enum Job { case fit, copy }
    let job: Job? = .copy
    let seed: Project? = nil
    let fitChoice: String? = nil
    let makeFromScanDestinationId: String? = nil
    let makeFromScanPrinterProblem: String? = nil
    var typedInstructions: String { instructions }
    var holdsScan: Bool { attached != nil }
    var described: Bool { !instructions.isEmpty }
    var measurementMissing: Bool { false }
    var canSend: Bool { !holdsScan || scanUse != nil }
    struct Stop {
        mutating func clear() {}
        mutating func stopped(run: String, photos: Int) {}
    }
    @FixtureState var scanUse: ScanUse? = nil
    @FixtureState var stop = Stop()
    @FixtureState var measuring = false
    @FixtureState var showMeasurement = 0
    @FixtureState var reuseWords = ""
    @FixtureState var dismissed = false
    func dismiss() { dismissed = true }
    @FixtureState var askedForDescription = false
    @FixtureState var describing = false
    @FixtureState var instructions = "A cup holder"
    @FixtureState var draftId = "object-1"
    @FixtureState var reasoningEffort = ""
    @FixtureState var photos: [ChosenPhoto] = []
    @FixtureState var attached: Attached? = nil
    @FixtureState var captureWarning: String? = nil
    @FixtureState var draft = Project()
    @FixtureState var seededCreated: Project? = nil
    @FixtureState var result: Project? = nil
    @FixtureState var failure: Error? = nil
    @FixtureState var beforeObjectReturn: (() -> Void)? = nil
    func object(scanning: Bool = false) async throws -> Project { beforeObjectReturn?(); return draft }
    func started(_ object: Project) { result = object }
    func run(_ kind: String, _ body: () async throws -> Void) async {
        do { try await body() } catch { failure = error }
    }
    // NEW_OBJECT_METHODS
}

@MainActor struct ProjectView {
    let store = ProjectsStore()
    @FixtureState var object: Project? = Project()
    @FixtureState var resumed = false
    @FixtureState var away = false
    @FixtureState var captureWarning: String? = nil
    @FixtureState var working = false
    @FixtureState var pending: (() async throws -> Project?)? = nil
    func act(_ body: @escaping () async throws -> Project?) { pending = body }
    // PROJECT_METHODS
}

@main struct RetryTests {
    @MainActor static func main() async throws {
        var failures: [String] = []
        func check(_ value: Bool, _ message: String) { if !value { failures.append(message) } }

        // A background refresh can finish while draft creation/update awaits its reply.
        let refreshed = NewObjectView()
        refreshed.beforeObjectReturn = { refreshed.store.replace(Project(), ticket: refreshed.store.startRequest()) }
        await refreshed.make()
        check(refreshed.store.mac.events.contains("start"), "newer draft refresh cancelled the requested Send")
        check(refreshed.result != nil, "requested Send never opened the project")

        let refreshedStarted = NewObjectView()
        refreshedStarted.beforeObjectReturn = { refreshedStarted.store.replace(Project(state: .touchingUp), ticket: refreshedStarted.store.startRequest()) }
        await refreshedStarted.make()
        check(refreshedStarted.store.mac.events.isEmpty, "already-started refresh uploaded the draft twice")
        check(refreshedStarted.result?.state == .touchingUp, "already-started refresh did not open the project")

        let reset = NewObjectView()
        reset.beforeObjectReturn = { reset.store.reset() }
        await reset.make()
        check(reset.store.mac.events.isEmpty && reset.result == nil, "pairing reset allowed an old draft to send or navigate")

        // New can transfer files immediately, but only Send starts the project. Interrupt
        // both the early transfer and the send, then resume from the same saved capture.
        HandheldCapture.reset()
        let handheld = NewObjectView()
        handheld.store.mac.failUpload = true
        await handheld.scan(handheld: true)
        await handheld.store.uploadTasks["object-1"]?.value
        check(handheld.attached == .inHand && handheld.store.mac.received.count == 1 &&
              !handheld.store.mac.events.contains("start"), "an early transfer must not start the project")
        handheld.store.mac.failUpload = true
        await handheld.make()
        check(handheld.store.failure != nil, "fixture must interrupt the first upload")
        await handheld.scan(handheld: true)
        check(HandheldCapture.captures == 1, "handheld retry reopened the camera")
        await handheld.make()
        check(handheld.store.mac.received == [0: "capture-1-frame-0", 1: "capture-1-frame-1", 2: "capture-1-frame-2"],
              "handheld retry mixed photos from different captures")
        check(!handheld.store.mac.startedWithIncompleteCapture, "handheld started before all saved photos arrived")

        // Press Send inside the in-flight transfer, then lose its connection. The send must
        // await that transfer, finish the same capture and start once, without a second tap.
        HandheldCapture.reset()
        let queued = NewObjectView()
        queued.store.mac.failUpload = true
        queued.store.mac.beforeUpload = {
            await queued.make()
            check(queued.result != nil && !queued.store.mac.events.contains("start"),
                  "Send must open the project without racing the early upload")
        }
        let (starts, signal) = AsyncStream<Void>.makeStream()
        queued.store.mac.atStart = { signal.finish() }
        await queued.scan(handheld: false)
        for await _ in starts {}
        check(queued.store.mac.events.filter { $0 == "start" }.count == 1 &&
              queued.store.mac.captures == 1 && !queued.store.mac.startedWithIncompleteCapture &&
              queued.store.mac.received.count == 3, "queued Send did not resume the original transfer exactly once")

        HandheldCapture.reset()
        let walkaround = NewObjectView()
        walkaround.store.mac.captureWarning = "Check every side"
        walkaround.store.mac.failUpload = true
        await walkaround.scan(handheld: false)
        await walkaround.store.uploadTasks["object-1"]?.value
        check(!walkaround.store.mac.events.contains("start"), "attaching a scan started its project")
        await walkaround.scan(handheld: true)
        check(walkaround.store.mac.captures == 1 && HandheldCapture.captures == 0,
              "changing scan mode replaced the saved walkaround capture")
        check(walkaround.attached == .walkAround, "the saved walkaround scan wasn't attached")
        check(walkaround.captureWarning == "Check every side", "saved scan warning disappeared from Send")
        walkaround.store.mac.failUpload = true
        await walkaround.make()
        await walkaround.make()
        check(walkaround.store.mac.received == [0: "run-1-frame-0", 1: "run-1-frame-1", 2: "run-1-frame-2"],
              "walkaround retry mixed or omitted original photos")
        check(!walkaround.store.mac.startedWithIncompleteCapture, "Send started an incomplete saved capture")
        check(walkaround.store.mac.manifests.last??["source"] as? String == "object-capture"
              && walkaround.store.mac.manifests.last??["images"] as? [String] == ["run-1-frame-0", "run-1-frame-1", "run-1-frame-2"],
              "a walk-around started without naming every image it sent")

        // The same project opened from a second window must see the active send.
        HandheldCapture.reset()
        let shared = ProjectView()
        shared.store.mac.atStart = {
            check(shared.store.sending.contains("object-1"), "the project still showed Draft saved during Send")
            let duplicate = try await shared.finishSending(Project())
            check(duplicate == nil && shared.store.sending.contains("object-1"), "a second page stole the send")
        }
        _ = try await shared.finishSending(Project())
        check(shared.store.mac.events == ["start"] && shared.store.sending.isEmpty, "duplicate or leaked send")

        HandheldCapture.reset()
        let saved = NewObjectView()
        await saved.scan(handheld: false)
        saved.scanUse = .later
        await saved.make()
        await saved.store.uploadTasks["object-1"]?.value
        check(saved.dismissed && !saved.store.mac.events.contains("start") && !MacConnection.sendRequested("object-1"),
              "Just save this scan started or requested a send")

        HandheldCapture.reset()
        let stopped = ProjectView()
        stopped.store.mac.stopped = .stopped(run: "stopped", photos: 68)
        MacConnection.removedRun = "stopped"
        do { _ = try await stopped.finishSending(Project()) }
        catch let error as MacError where error.code == "scan-removed" {}
        check(!stopped.store.mac.events.contains("start") && stopped.store.sending.isEmpty,
              "a removed scan started or kept the send claim")
        MacConnection.removedRun = nil

        // Photos chosen in New survive a send cut short, and the project page sends the rest before start.
        HandheldCapture.reset()
        let chosen = NewObjectView()
        chosen.photos = [ChosenPhoto(id: "a.jpg"), ChosenPhoto(id: "b.jpg")]
        chosen.store.mac.expectedPhotos = ["a.jpg", "b.jpg"]
        chosen.store.mac.failUpload = true
        await chosen.make()
        check(chosen.store.failure != nil && !chosen.store.mac.events.contains("start"), "a failed photo upload still started")
        let page = ProjectView()
        page.store.mac.photos = chosen.store.mac.photos
        page.store.mac.expectedPhotos = chosen.store.mac.expectedPhotos
        _ = try await page.finishSending(Project())
        check(page.store.mac.photos == ["a.jpg", "b.jpg"] && !page.store.mac.startedWithoutPhotos,
              "the project page didn't finish sending the photos chosen in New")
        check(MacConnection.pendingPhotos("object-1").isEmpty, "sent photos stayed pending")
        check(!MacConnection.sendRequested("object-1"), "a finished send stayed marked as requested")

        // Combined scan + attached photos forward extraTotal to capture upload and offset/total to sendChosen.
        HandheldCapture.reset()
        let combined = ProjectView()
        combined.store.mac.savedRun = "run-combined"
        combined.store.mac.expectedPhotos = ["c.jpg", "d.jpg"]
        MacConnection.savePending("object-1", [ChosenPhoto(id: "c.jpg"), ChosenPhoto(id: "d.jpg")])
        _ = try await combined.finishSending(Project())
        check(combined.store.mac.captureExtraTotals == [2], "walkaround send did not pass attached photo extraTotal")
        check(combined.store.mac.sendChosenCalls.count == 1
              && combined.store.mac.sendChosenCalls[0].offset == 3
              && combined.store.mac.sendChosenCalls[0].total == 5
              && combined.store.mac.sendChosenCalls[0].reportProgress,
              "walkaround send did not forward combined offset/total to sendChosen")

        // The project page: Scan again after a failed send reuses the saved capture.
        HandheldCapture.reset()
        let detail = ProjectView()
        detail.store.mac.failUpload = true
        do { _ = try await detail.scan(Project(), handheld: true) } catch { }
        _ = try await detail.scan(Project(), handheld: false)
        check(HandheldCapture.captures == 1 && detail.store.mac.captures == 0,
              "page retry replaced the saved handheld capture")
        check(detail.store.mac.received == [0: "capture-1-frame-0", 1: "capture-1-frame-1", 2: "capture-1-frame-2"],
              "page retry mixed photos")

        HandheldCapture.reset()
        let detailFinish = ProjectView()
        detailFinish.store.mac.failUpload = true
        do { _ = try await detailFinish.scan(Project(), handheld: false) } catch { }
        _ = try await detailFinish.finishSending(Project())
        check(detailFinish.store.mac.received.count == 3 && !detailFinish.store.mac.startedWithIncompleteCapture,
              "Finish Sending started before the saved scan arrived")

        // A scan attached in New but never sent stays a draft: opening it doesn't send it.
        HandheldCapture.reset()
        _ = await HandheldCapture.run(objectId: "object-1")
        let unsent = ProjectView()
        await unsent.resumeSavedCapture()
        check(unsent.pending == nil, "opening an unsent draft sent its scan")

        HandheldCapture.reset()
        _ = await HandheldCapture.run(objectId: "object-1")
        MacConnection.requested.insert("object-1")
        let relaunched = ProjectView()
        relaunched.store.mac.received[0] = HandheldCapture.frames[0]
        await relaunched.resumeSavedCapture()
        check(relaunched.pending != nil, "relaunch did not resume the saved handheld capture")
        _ = try await relaunched.pending?()
        check(relaunched.store.mac.received.count == 3 && !relaunched.store.mac.startedWithIncompleteCapture,
              "relaunch did not finish sending handheld photos")
        relaunched.pending = nil
        await relaunched.resumeSavedCapture()
        check(relaunched.pending == nil, "the same project page resumed twice")

        HandheldCapture.reset()
        let stillSending = ProjectView()
        _ = await HandheldCapture.run(objectId: "object-1")
        MacConnection.requested.insert("object-1")
        stillSending.store.sending.insert("object-1")
        await stillSending.resumeSavedCapture()
        check(stillSending.pending == nil, "the page resumed a send New is still running")

        HandheldCapture.reset()
        let modelAlreadySent = ProjectView()
        MacConnection.requested.insert("object-1")
        modelAlreadySent.object = Project(scan: "scan.usdz")
        modelAlreadySent.store.mac.savedRun = "saved-walkaround"
        modelAlreadySent.store.mac.received[0] = "saved-walkaround-frame-0"
        await modelAlreadySent.resumeSavedCapture()
        check(modelAlreadySent.pending != nil, "an already-uploaded model prevented recovering the remaining photos")
        _ = try await modelAlreadySent.pending?()
        check(modelAlreadySent.store.mac.received.count == 3 && !modelAlreadySent.store.mac.startedWithIncompleteCapture,
              "relaunch started before the remaining walkaround photos arrived")

        HandheldCapture.reset()
        _ = await HandheldCapture.run(objectId: "object-1")
        let alreadyStarted = ProjectView()
        MacConnection.requested.insert("object-1")
        alreadyStarted.object = Project(state: .touchingUp)
        await alreadyStarted.resumeSavedCapture()
        check(alreadyStarted.pending == nil, "relaunch resent a capture for a running project")
        let alreadyStartedForm = NewObjectView()
        alreadyStartedForm.draft = Project(state: .touchingUp)
        await alreadyStartedForm.make()
        await alreadyStartedForm.scan(handheld: true)
        check(alreadyStartedForm.store.mac.events.isEmpty, "a lost start reply caused another upload or start")

        HandheldCapture.reset()
        let missingLocal = NewObjectView()
        missingLocal.draft = Project(capture: ["0000.heic"])
        await missingLocal.scan(handheld: true)
        check(missingLocal.failure != nil && HandheldCapture.captures == 0,
              "a missing local capture silently reused a project with uploaded frames")
        let missingLocalDetail = ProjectView()
        var refused = false
        do { _ = try await missingLocalDetail.scan(Project(scan: "scan.usdz"), handheld: false) }
        catch { refused = true }
        check(refused && missingLocalDetail.store.mac.captures == 0,
              "the page replaced an uploaded scan when the local capture was gone")

        if !failures.isEmpty {
            failures.forEach { print("FAIL: \($0)") }
            exit(1)
        }
        print("Capture retry checks passed")
    }
}
