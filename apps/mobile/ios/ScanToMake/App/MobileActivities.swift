import ActivityKit
import UIKit
import UserNotifications
import CounterpartKit

/// Starts locally only in the foreground. Background pushes may update existing activities during
/// their granted runtime; continuous delivery comes from the Mac's APNs relay once configured.
@MainActor final class MobileActivities {
    private weak var app: AppModel?
    private var observers: [Task<Void, Never>] = []
    private var watched: [String: [Task<Void, Never>]] = [:]
    private var reconcileTask: Task<Void, Never>?
    private var ignored: Set<String> = []
    private var activityForPrint: [String: String] = [:]
    private var tokens: [String: String] = [:]
    private var removed = Set(UserDefaults.standard.stringArray(forKey: "CounterpartEndedPrintActivities") ?? []) {
        didSet { UserDefaults.standard.set(Array(removed), forKey: "CounterpartEndedPrintActivities") }
    }
    private var startToken: String?
    private var publishing = false
    private var publishAgain = false
    private var lastPublished: String?
    private var dismissed = Set(UserDefaults.standard.stringArray(forKey: "CounterpartDismissedPrintActivities") ?? [])
    private var boundDevice = UserDefaults.standard.string(forKey: "CounterpartActivityDevice")
    private let artwork = ActivityPictures()
    #if DEBUG
    /// The fixture's activity takes no push token: there is no relay to give it to.
    private static var pushType: PushType? { Fixtures.liveActivity ? nil : .token }
    private var postedFixtureMilestone = false
    #else
    private static let pushType: PushType? = .token
    #endif

    isolated deinit {
        for observer in observers { observer.cancel() }
        for pair in watched.values { for observer in pair { observer.cancel() } }
        reconcileTask?.cancel()
    }

    func allowArtwork(_ allowed: Bool) { artwork.setActive(allowed) }

    func setActive(_ active: Bool) {
        if !active { reconcileTask?.cancel(); reconcileTask = nil }
    }

    func projectsChanged(_ projects: [Project]) {
        reconcileTask?.cancel()
        reconcileTask = Task { [weak self] in
            guard !Task.isCancelled else { return }
            await self?.reconcile(projects.compactMap { PrintActivitySnapshot($0) }, mayStart: true)
            if !Task.isCancelled { self?.reconcileTask = nil }
        }
    }

    func attach(_ app: AppModel) {
        #if DEBUG
        // The canned Mac starts no activities, except for `-CounterpartScreen live-activity`'s screenshots, which
        // start one through `reconcile` like a real print (no tokens are published).
        guard Fixtures.folder == nil else { if Fixtures.liveActivity { self.app = app }; return }
        #endif
        self.app = app
        guard let device = try? app.pairing.store.read()?.deviceId else { return }
        if let boundDevice, boundDevice != device {
            for pair in watched.values { for observer in pair { observer.cancel() } }
            watched.removeAll()
            tokens = [:]; removed = []; lastPublished = nil; activityForPrint = [:]
            for activity in Activity<PrintAttributes>.activities {
                ignored.insert(activity.id)
                Task { await activity.end(nil, dismissalPolicy: .immediate) }
            }
        }
        boundDevice = device; UserDefaults.standard.set(device, forKey: "CounterpartActivityDevice")
        // A push can start an activity while this process is suspended. Reconcile the system's
        // current activities on every foreground attachment, even when observers already exist.
        for activity in Activity<PrintAttributes>.activities { watch(activity) }
        if let token = Activity<PrintAttributes>.pushToStartToken { startToken = Self.hex(token) }
        guard observers.isEmpty else { Task { await publish() }; return }
        let activities = Task { [weak self] in
            for await activity in Activity<PrintAttributes>.activityUpdates { self?.watch(activity) }
        }
        let startTokens = Task { [weak self] in
            for await token in Activity<PrintAttributes>.pushToStartTokenUpdates {
                self?.startToken = Self.hex(token)
                await self?.publish()
            }
        }
        observers = [activities, startTokens]
        Task { await publish() }
    }

    func reconcile(_ snapshots: [PrintActivitySnapshot], mayStart: Bool) async {
        guard let app, !app.needsMac, ActivityAuthorizationInfo().areActivitiesEnabled else { return }
        // Refresh artwork independently. ActivityKit applies the received state now using the cached
        // project picture or the mark, even when this phone cannot reach the Mac.
        let starting = Set(snapshots.lazy.filter { $0.content.canStart }.map { $0.attributes.projectId })
        await artwork.refresh(app.projects.projects.filter { $0.state == .ready || starting.contains($0.id) }, mac: app.projects.mac)
        for snapshot in snapshots {
            guard !Task.isCancelled else { return }
            // Only a current companion snapshot may retire another print. An older CloudKit mirror
            // can otherwise race a freshly started activity before its mirror upsert arrives.
            let currentPrint = app.projects.projects.first { $0.id == snapshot.attributes.projectId }?.print?.printId
            for activity in Activity<PrintAttributes>.activities where currentPrint == snapshot.attributes.printId && snapshot.supersedes(activity.attributes) {
                await activity.end(nil, dismissalPolicy: .immediate)
                let old = activity.attributes.printId
                tokens[old] = nil; removed.insert(old)
            }
            let content = ActivityContent(state: snapshot.content, staleDate: snapshot.observedAt.addingTimeInterval(5 * 60))
            if let activity = Activity<PrintAttributes>.activities.first(where: { $0.attributes.printId == snapshot.attributes.printId }) {
                if snapshot.content.terminal {
                    await activity.end(content, dismissalPolicy: .after(Date().addingTimeInterval(4 * 60 * 60)), timestamp: snapshot.observedAt)
                    tokens[snapshot.attributes.printId] = nil; removed.insert(snapshot.attributes.printId)
                } else { await activity.update(content, timestamp: snapshot.observedAt) }
            } else if snapshot.shouldStart(foreground: mayStart && UIApplication.shared.applicationState == .active, dismissed: dismissed) {
                // The system can refuse when disabled, at capacity, or when the app loses foreground.
                // Printing remains independent of the activity's availability.
                if let activity = try? Activity.request(attributes: snapshot.attributes, content: content, pushType: Self.pushType) {
                    watch(activity)
                }
            }
        }
        #if DEBUG
        if Fixtures.liveActivity, !postedFixtureMilestone, let live = snapshots.first(where: { $0.content.canStart }) {
            postedFixtureMilestone = true
            await Self.postFixtureMilestone(live)
        }
        #endif
        Task { await publish() }
    }

    private func watch(_ activity: Activity<PrintAttributes>) {
        let print = activity.attributes.printId
        guard !ignored.contains(activity.id) else { return }
        // Recover a token missed during suspension without creating duplicate stream observers.
        if !dismissed.contains(print), activityForPrint[print].map({ $0 == activity.id }) ?? true,
           activity.activityState == .active || activity.activityState == .stale,
           let token = activity.pushToken {
            let recovered = Self.hex(token)
            let changed = tokens[print] != recovered
            tokens[print] = recovered
            removed.remove(print)
            // The token may already exist when activityUpdates yields the activity; do not
            // wait for another pushTokenUpdates element to upload this first value.
            if changed { Task { await publish() } }
        }
        guard watched[activity.id] == nil, activity.activityState == .active || activity.activityState == .stale else { return }
        // A remote start can race the foreground start for the same print. Keep one surface and one
        // update token, and respect a prior dismissal even if its remote start arrived late.
        if dismissed.contains(print) || activityForPrint[print].map({ $0 != activity.id }) == true {
            ignored.insert(activity.id)
            Task { await activity.end(nil, dismissalPolicy: .immediate) }
            return
        }
        activityForPrint[print] = activity.id
        let owner = boundDevice
        let tokenTask = Task { [weak self] in
            for await token in activity.pushTokenUpdates {
                guard !Task.isCancelled, self?.boundDevice == owner else { break }
                guard activity.activityState == .active || activity.activityState == .stale else { break }
                self?.tokens[print] = Self.hex(token); self?.removed.remove(print)
                await self?.publish()
            }
        }
        let stateTask = Task { [weak self] in
            for await state in activity.activityStateUpdates where state == .ended || state == .dismissed {
                guard !Task.isCancelled, self?.boundDevice == owner else { break }
                tokenTask.cancel()
                self?.watched[activity.id] = nil
                self?.tokens[print] = nil; self?.removed.insert(print)
                self?.activityForPrint[print] = nil
                self?.dismissed.insert(print)
                if let self { UserDefaults.standard.set(Array(self.dismissed.sorted().suffix(256)), forKey: "CounterpartDismissedPrintActivities") }
                await self?.publish(); break
            }
        }
        watched[activity.id] = [tokenTask, stateTask]
    }

    /// Serializes complete token snapshots, retries failures on the next foreground/data update,
    /// and never logs tokens. LAN registration is authenticated; CloudKit stays in the private zone.
    func publish() async {
        guard let app, !app.needsMac, let device = try? app.pairing.store.read()?.deviceId else { return }
        guard startToken != nil || !tokens.isEmpty || !removed.isEmpty else { return }
        guard !publishing else { publishAgain = true; return }
        publishing = true
        defer {
            publishing = false
            if publishAgain { Task { await publish() } }
        }
        func sameDevice() -> Bool { (try? app.pairing.store.read()?.deviceId) == device }
        repeat {
            publishAgain = false
            guard sameDevice() else { lastPublished = nil; return }
            let current = tokens, forgotten = removed, push = startToken
            let signature = device + (push ?? "") + current.sorted { $0.key < $1.key }.map { $0.key + $0.value }.joined()
            if lastPublished == signature, forgotten.isEmpty { continue }
            var sent = true
            if let push { do { try await app.companion.registerLiveActivity(pushToStart: push) } catch { sent = false } }
            for (id, token) in current {
                guard sameDevice() else { lastPublished = nil; return }
                do { try await app.companion.registerLiveActivity(printId: id, token: token) } catch { sent = false }
            }
            for id in forgotten {
                guard sameDevice() else { lastPublished = nil; return }
                do { try await app.companion.registerLiveActivity(printId: id, token: nil); removed.remove(id) }
                catch { sent = false }
            }
            guard sameDevice() else { lastPublished = nil; return }
            let cloudSent = await app.cloud.saveActivityTokens(device: device, pushToStart: push, activities: current)
            if sent || cloudSent { lastPublished = signature }
        } while publishAgain
    }

    #if DEBUG
    /// The halfway notification, composed as the notification service composes a CloudKit event (title and
    /// body from the companion's words, the printer camera frame attached, threaded by project), for the
    /// screenshots that put it beside the activity. Not a CloudKit delivery.
    private static func postFixtureMilestone(_ snapshot: PrintActivitySnapshot) async {
        let center = UNUserNotificationCenter.current()
        guard (try? await center.requestAuthorization(options: [.alert, .sound])) == true, let folder = Fixtures.folder else { return }
        let content = UNMutableNotificationContent()
        content.title = "\(snapshot.attributes.title) is halfway"
        content.body = "\(max(1, Int(saturating: (snapshot.content.endsAt.timeIntervalSinceNow / 60).rounded()))) min left · " + PrintActivityWords.detail(snapshot.content, printer: snapshot.attributes.printerName)
        content.threadIdentifier = snapshot.attributes.projectId
        content.interruptionLevel = .active
        content.userInfo = ["projectId": snapshot.attributes.projectId, "printId": snapshot.attributes.printId, "type": "print.milestone"]
        let frame = FileManager.default.temporaryDirectory.appendingPathComponent("\(UUID().uuidString).jpg")
        do {
            // Read and write the bytes: a copy would also carry the assets folder's extended attributes.
            try Data(contentsOf: folder.appendingPathComponent("bed.jpg")).write(to: frame)
            content.attachments = [try UNNotificationAttachment(identifier: "frame", url: frame, options: nil)]
        } catch { print("Fixture milestone: no camera frame attached: \(error)") }
        try? await center.add(UNNotificationRequest(identifier: "fixture-milestone", content: content,
                                                    trigger: UNTimeIntervalNotificationTrigger(timeInterval: 20, repeats: false)))
    }
    #endif

    private static func hex(_ data: Data) -> String { data.map { String(format: "%02x", $0) }.joined() }
}
