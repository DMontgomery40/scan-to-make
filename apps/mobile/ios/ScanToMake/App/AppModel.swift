import SwiftUI
import CounterpartKit

/// The app's long-lived state: the pairing, the companion client, and where to go next. One per process.
@MainActor @Observable final class AppModel {
    let pairing: PairingClient
    let companion: CompanionClient
    let nearby: NearbyPairing
    let projects: ProjectsStore
    let cloud = MobileCloud()
    let activities = MobileActivities()
    /// What this phone keeps of the Mac's projects, and its background fill (`LibraryFiller`).
    let library: LibraryFiller

    /// Nil until the stored pairing has been read once.
    private(set) var status: PairingStatus?
    /// The stored pairing couldn't be read (the phone is locked, or the item is damaged).
    private(set) var statusUnreadable = false
    /// Bumped when the pairing changes, so the screens read the Mac again.
    private(set) var pairingKey = 0
    /// Find your Mac, on top of the app (connecting a different Mac, or a pairing link that arrived).
    var showPairing = false
    /// Keeps the first-run pairing screen up until its Connected step is done, though a pairing now exists.
    var holdPairingScreen = false
    /// A `scantomake://pair` link waiting for the pairing screen.
    var pendingLink: String?
    /// A screen to open (from a notification or a link), consumed by the root view.
    var route: AppRoute?
    /// A screen to open from What's New, consumed by the projects screen.
    var jump: AppJump?
    /// An update brought news that hasn't been shown yet.
    var whatsNewDue = false
    /// Debug builds: which project section a screenshot opens on.
    var debugSection: String?
    /// DEBUG: the printer whose page `-CounterpartScreen printer` opens.
    var debugPrinter: String?
    /// DEBUG: `-CounterpartScreen welcome` or `notify` shows that first-run step.
    var debugFirstRun: String?
    /// DEBUG: the Settings page `-CounterpartScreen notifications` or `about` opens.
    var debugSettings: String?
    private var lastLink: (url: String, at: Date)?
    private var observer: NSObjectProtocol?

    init(store: SecureStore = KeychainStore()) {
        // First: everything after this may write what tells an update from a first install.
        #if DEBUG
        // The canned Mac names itself on every launch, so UI tests ask for the update with `-CounterpartWhatsNew YES`.
        whatsNewDue = Fixtures.folder != nil ? UserDefaults.standard.bool(forKey: "CounterpartWhatsNew") : WhatsNew.isDue()
        #else
        whatsNewDue = WhatsNew.isDue()
        #endif
        let (pairing, companion, transport) = Self.clients(store: store)
        self.pairing = pairing
        self.companion = companion
        nearby = NearbyPairing(client: pairing, transport: transport)
        projects = ProjectsStore(mac: MacConnection(client: companion), pairing: pairing)
        library = LibraryFiller(client: companion)
        observer = NotificationCenter.default.addObserver(forName: PairingStore.changed, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated {
                self?.readStatus()
                self?.pairingKey += 1
            }
        }
        readStatus()
        projects.onPair = { [weak self] in self?.showPairing = true }
        #if DEBUG
        debugRoute()
        #endif
    }

    isolated deinit {
        if let observer { NotificationCenter.default.removeObserver(observer) }
    }

    /// The pairing and the companion client, from the stored pairing (or the debug build's canned Mac). Also used
    /// alone by a notification button pressed while the app isn't running, before any window exists.
    static func clients(store: SecureStore = KeychainStore()) -> (PairingClient, CompanionClient, HTTPTransport) {
        var store = store
        var transport: HTTPTransport = PinnedTransport()
        #if DEBUG
        if let folder = Fixtures.folder { store = Fixtures.store(); transport = FixtureTransport(folder: folder) }
        // `-CounterpartPairingRecord <json>`: `scripts/ux_screens.py` paired a real companion serving a copy of real projects
        // (http://127.0.0.1:9078, simulator only) and passes its record here, so the real client and transport show real data.
        else if let json = UserDefaults.standard.string(forKey: "CounterpartPairingRecord"), !json.isEmpty {
            let memory = MemoryStore()
            try? memory.write("current", Data(json.utf8))
            store = memory
        }
        #endif
        let pairing = PairingClient(store: PairingStore(store: store), transport: transport)
        var library = OnDeviceLibrary(base: OnDeviceLibrary.defaultBase)
        #if DEBUG
        // The canned Mac's library is the test's own: kept in its folder across a relaunch only when the test asks
        // (`-CounterpartFixtureKeepsLibrary YES`), otherwise new for every launch so no test's files reach another.
        if let folder = Fixtures.folder {
            library = OnDeviceLibrary(base: Fixtures.keepsLibrary ? folder.appending(path: "library", directoryHint: .isDirectory)
                                      : FileManager.default.temporaryDirectory.appending(path: "library-\(UUID().uuidString)", directoryHint: .isDirectory))
        }
        #endif
        return (pairing, CompanionClient(pairing: pairing, transport: transport, deviceName: pairing.store.userAssignedName(), library: library), transport)
    }

    /// Projects whose page or Printing screen is showing now, counted, so a push then a pop never loses one. A
    /// notification about one of them isn't shown again as a banner: the screen already shows it.
    private(set) var onScreen: [String: Int] = [:]
    /// Which top-level tab is currently active; a retained project in an inactive tab must never suppress notifications.
    var activeDestination: WorkspaceDestination = .projects
    /// Keyboard-shortcut destination switch (`⌘1`–`⌘4`) that preserves any retained project selection.
    var requestedDestination: WorkspaceDestination?
    /// A sheet (New, Print, etc.) covers the page: a page under a sheet doesn't disappear, but isn't seen.
    var sheetUp = false
    /// The project whose page or Printing screen the person is looking at now, for `willPresent`.
    func isShowing(_ id: String) -> Bool { activeDestination == .projects && !sheetUp && onScreen[id] != nil }
    func showing(_ id: String, _ visible: Bool) {
        if visible { library.opened(id) }
        let count = (onScreen[id] ?? 0) + (visible ? 1 : -1)
        onScreen[id] = count > 0 ? count : nil
    }

    /// No usable pairing: Find your Mac is the first screen.
    var needsMac: Bool { status.map { $0.state != .paired } ?? false }

    func readStatus() {
        do {
            status = try pairing.store.status(); statusUnreadable = false
            #if DEBUG
            let fixture = Fixtures.folder != nil
            #else
            let fixture = false
            #endif
            library.paired(status, fixture: fixture)
        }
        catch { statusUnreadable = true; status = status ?? .disconnected }
    }

    /// Keeps the credential alive when the app opens and each time it comes back. Quiet unless the Mac
    /// refuses it, which shows the pairing screen.
    func keepFresh() async {
        readStatus()
        if await PairingFreshness.keep(pairing) == .pairAgain {
            readStatus()
            pairingKey += 1
        }
    }

    func refreshCloud() async {
        guard !needsMac else { return }
        await cloud.refresh()
        guard MobileCloud.configured else { return }
        // A missed push is recovered on foreground refresh, before any unavailable LAN request.
        await activities.reconcile(cloud.printUpdates, mayStart: true)
        var settings: CompanionSettings?
        var macAnswered = false
        do {
            let read = try await companion.settings()
            settings = read
            macAnswered = true
            if let deviceId = status?.deviceId,
               let patch = PhoneNotificationMigration.patch(settings: read, deviceId: deviceId) {
                // Reconcile real local opt-outs before enabling any shared subscription. A failed
                // write keeps the local gate below and retries when the phone next refreshes.
                if let saved = try? await companion.changeSettings(patch) { settings = saved }
            }
        } catch let failure as CompanionError where failure.isUnsupported {
            macAnswered = true
        } catch {}
        await cloud.configureAlerts(settings: settings, localChoices: NotificationChoices.all.map { NotificationChoices.isOn($0.id) }, macAnswered: macAnswered)
    }

    /// After pairing finishes on the pairing screen.
    func paired() {
        readStatus()
        showPairing = false
        pairingKey += 1
    }

    // MARK: Links and routes

    #if DEBUG
    /// `-CounterpartLayoutTesting YES` with fixtures: the resize UI tests may change the window's size class.
    static var layoutTesting: Bool { Fixtures.folder != nil && UserDefaults.standard.bool(forKey: "CounterpartLayoutTesting") }

    /// The window's own size class, as a Duo fold or an iPad resize changes it, set on each root view controller so
    /// UIKit's split view really collapses and expands. (Overriding only SwiftUI's environment value, or the scene's
    /// traits, left the split as it was: the gate and agent-device, Nov 9.)
    static func setFixtureWidth(_ width: UIUserInterfaceSizeClass) {
        for case let scene as UIWindowScene in UIApplication.shared.connectedScenes {
            for window in scene.windows { window.rootViewController?.traitOverrides.horizontalSizeClass = width }
        }
    }
    #endif

    /// A link that opened the app. A cold start can deliver the same pairing link twice within moments.
    func open(_ url: URL) {
        #if DEBUG
        if Self.layoutTesting, url.host == "fixture-width" { Self.setFixtureWidth(url.path == "/compact" ? .compact : .regular); return }
        #endif
        guard let route = AppRoute(url: url) else { return }
        if case .pair(let link) = route {
            let now = Date()
            if let last = lastLink, last.url == link, now.timeIntervalSince(last.at) < 2 { return }
            lastLink = (link, now)
            pendingLink = link
            if !needsMac { showPairing = true }
            return
        }
        self.route = route
    }

    /// The one entry point for notification routing (a later milestone's notification delegate calls it).
    func open(notification userInfo: [AnyHashable: Any], action: String?) {
        if let route = AppRoute(notification: userInfo, action: action) { self.route = route }
    }

    #if DEBUG
    /// `-CounterpartScreen <name>` opens one screen directly, as the mockup app's `-screen` does.
    private func debugRoute() {
        // `-CounterpartFreshDraft YES`: New starts with no words or draft kept from an earlier run (UI tests that type).
        if UserDefaults.standard.bool(forKey: "CounterpartFreshDraft") {
            UserDefaults.standard.removeObject(forKey: "CounterpartNewDraft")
            UserDefaults.standard.removeObject(forKey: "CounterpartNewDraftId")
        }
        // `-CounterpartOpen counterpart://project/<id>` (or print/, printing/, printers, new) and `-CounterpartSection
        // inputs|activity`: any project's screen, for `scripts/ux_screens.py` with a real companion.
        if let link = UserDefaults.standard.string(forKey: "CounterpartOpen"), let url = URL(string: link), let opened = AppRoute(url: url) {
            route = opened
        }
        if let section = UserDefaults.standard.string(forKey: "CounterpartSection") { debugSection = section }
        guard let screen = UserDefaults.standard.string(forKey: "CounterpartScreen") else { return }
        let ids = Fixtures.ids
        switch screen {
        case "ready": route = .project(ids.mic)
        case "printed": route = .project(ids.first)
        case "preparing": Fixtures.preparing = true
        case "inputs": route = .project(ids.mic); debugSection = "inputs"
        case "working": route = .project(ids.potato)
        case "ask": route = .project(ids.plush)
        case "failed": route = .project(ids.failed); debugSection = "activity"
        case "printing": route = .printing(ids.clip)
        case "print-finished": Fixtures.finished = true; route = .printing(ids.clip)
        case "live-activity": Fixtures.liveActivity = true
        // The one-colour sheet: v1 prints one filament; "print" shows the same until parts arrive (M3b).
        case "print", "print-one": route = .print(ids.mic)
        case "print-pauses": Fixtures.pauses = [12, 140]; route = .print(ids.mic)
        case "print-noams": Fixtures.printer = "mcp-garage"; route = .print(ids.mic)
        case "print-loaded": Fixtures.printer = "mcp-ender"; route = .print(ids.mic)
        case "confirm": Fixtures.confirmation = "supported"; route = .project(ids.mic)
        case "confirm-mac": Fixtures.confirmation = "unsupported"; route = .project(ids.mic)
        case "confirm-mac-answers": Fixtures.confirmation = "unsupported"; Fixtures.macAnswers = true; route = .project(ids.mic)
        case "confirm-generic": Fixtures.confirmation = "generic"; route = .project(ids.mic)
        case "welcome", "notify": debugFirstRun = screen
        case "settings", "notifications", "about": debugSettings = screen
        case "new": route = .newProject
        case "printers": route = .printers
        case "printer": debugPrinter = "current"; route = .printers
        case "printer-connection": Fixtures.idlePrinter = true; debugSection = "connection"; debugPrinter = "current"; route = .printers
        case "printer-update": debugPrinter = "mcp-ender"; route = .printers
        default: break
        }
    }
    #endif
}
