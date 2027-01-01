import SwiftUI
import UserNotifications
import CounterpartKit

/// Keep the person’s requests. Adapt speculative downloads, camera cadence and live rendering.
enum PowerBudget: Equatable, Sendable {
    case normal, reduced, hot
    static func budget(thermal: ProcessInfo.ThermalState, lowPower: Bool) -> Self {
        if thermal == .serious || thermal == .critical { return .hot }
        return lowPower ? .reduced : .normal
    }
    static var current: Self {
        let process = ProcessInfo.processInfo
        return budget(thermal: process.thermalState, lowPower: process.isLowPowerModeEnabled)
    }
    func stageIdle(_ regular: Double) -> Double {
        switch self {
        case .normal: regular
        case .reduced: min(regular, 2)
        case .hot: min(regular, 1)
        }
    }
    var pictureLimit: Int { switch self { case .normal: .max; case .reduced: 900; case .hot: 600 } }
    /// The model is projected into a square and aspect-fitted into the visible stage.
    func turnPixels(shortEdge: CGFloat, scale: CGFloat) -> Int {
        let cap = min(1024, pictureLimit)
        guard shortEdge > 0, scale > 0 else { return cap }
        return Int(min(CGFloat(cap), (shortEdge * scale).rounded(.up)))
    }
    func wantsOutline(last: TimeInterval?, now: TimeInterval) -> Bool {
        switch self {
        case .normal: true
        case .reduced: last.map { now - $0 >= 1 } ?? true
        case .hot: false
        }
    }
    func cameraInterval(_ regular: Double, fullScreen: Bool) -> Double {
        switch self {
        case .normal: regular
        case .reduced: max(regular, fullScreen ? 6 : 20)
        case .hot: max(regular, fullScreen ? 15 : 30)
        }
    }
}

extension EnvironmentValues {
    @Entry var powerBudget: PowerBudget = .normal
}

/// Counterpart for iPhone and iPad: a SwiftUI app, no other runtime.
@main
struct CounterpartApp: App {
    @UIApplicationDelegateAdaptor(MobileNotifications.self) private var notifications
    @State private var app = AppModel()
    @State private var budget = PowerBudget.current
    @Environment(\.scenePhase) private var scenePhase

    var body: some Scene {
        WindowGroup {
            RootView()
                .environment(app)
                .tint(.filament)
                .environment(\.powerBudget, budget)
                .onReceive(NotificationCenter.default.publisher(for: ProcessInfo.thermalStateDidChangeNotification)) { _ in
                    budget = .current
                }
                .onReceive(NotificationCenter.default.publisher(for: .NSProcessInfoPowerStateDidChange)) { _ in
                    budget = .current
                }
                .onReceive(NotificationCenter.default.publisher(for: UIApplication.didReceiveMemoryWarningNotification)) { _ in
                    ImageMemory.shared.clear()
                    app.projects.models.trim()
                    ModelStage.releaseCachedModels()
                }
                .onOpenURL { app.open($0) }
                // A link goes to the window that is already open. The app allows several windows on iPad, and
                // without this a link from a widget, a Live Activity or another app opened a second one beside
                // the project the person was in.
                .handlesExternalEvents(preferring: ["*"], allowing: ["*"])
                .task(id: "\(app.pairingKey)#\(scenePhase == .active)") {
                    notifications.attach(app)
                    guard scenePhase == .active else { return }
                    // Discover push-started activities before any network check can suspend.
                    app.activities.attach(app)
                    await app.keepFresh()
                    guard !Task.isCancelled else { return }
                    await app.refreshCloud()
                    guard !Task.isCancelled else { return }
                    await app.activities.reconcile(app.projects.projects.compactMap { PrintActivitySnapshot($0) }, mayStart: true)
                }
                .onChange(of: scenePhase, initial: true) { _, phase in
                    if phase == .active { budget = .current }
                    if phase == .background {
                        app.projects.models.trim()
                        ImageMemory.shared.clear()
                        ModelStage.releaseCachedModels()
                    }
                    app.activities.setActive(phase != .background)
                }
                .onChange(of: scenePhase == .active && budget == .normal, initial: true) { _, allowed in
                    app.library.setActive(allowed)
                    app.activities.allowArtwork(allowed)
                }
                .onChange(of: budget) { _, pressure in
                    if pressure == .hot {
                        app.projects.models.trim()
                        ImageMemory.shared.clear()
                        ModelStage.releaseCachedModels()
                    }
                }
                .onChange(of: app.pairingKey) { _, _ in
                    ImageMemory.shared.clear()
                    app.projects.models.trim()
                    ModelStage.releaseCachedModels()
                }
                .onChange(of: app.projects.projects) { _, projects in
                    app.library.fill(projects, fromMac: app.projects.listedFromMac && app.projects.reachable == true)
                    if scenePhase == .active { app.activities.projectsChanged(projects) }
                }
                .onChange(of: app.projects.listedFromMac && app.projects.reachable == true, initial: true) { _, authoritative in
                    // A complete list can affirm the same projects the phone restored from disk.
                    app.library.fill(app.projects.projects, fromMac: authoritative)
                }
                .onChange(of: app.projects.settingsChanges) { _, _ in
                    if scenePhase == .active { Task { await app.refreshCloud() } }
                }
        }
        .commands {
            CommandGroup(replacing: .newItem) {
                Button("New Project…") { app.route = .newProject }
                    .keyboardShortcut("n", modifiers: .command)
                    .disabled(app.needsMac)
            }
            CommandMenu("View") {
                Button("Projects") { app.requestedDestination = .projects }
                    .keyboardShortcut("1", modifiers: .command)
                    .disabled(app.needsMac)
                Button("Printers") { app.requestedDestination = .printers }
                    .keyboardShortcut("2", modifiers: .command)
                    .disabled(app.needsMac)
                Button("Materials") { app.requestedDestination = .materials }
                    .keyboardShortcut("3", modifiers: .command)
                    .disabled(app.needsMac)
                Button("Settings") { app.requestedDestination = .settings }
                    .keyboardShortcut("4", modifiers: .command)
                    .disabled(app.needsMac)
            }
        }
    }
}

/// Which first-run step shows. A paired phone always shows Home, whatever else is undecided: Welcome is only for an
/// unpaired first launch, and the notifications question only comes straight after pairing on this phone. Nothing
/// here waits on the system, so no state can leave the window empty.
enum FirstRunStep: Equatable {
    case loading, welcome, pair, notify, home

    static func step(statusKnown: Bool, paired: Bool, holdPairing: Bool, welcomed: Bool, justPaired: Bool,
                     notificationsUndecided: Bool?, askedNotifications: Bool) -> FirstRunStep {
        guard statusKnown else { return .loading }
        if !paired { return welcomed ? .pair : .welcome }
        // The pairing screen holds its success state for a moment after pairing.
        if holdPairing { return .pair }
        if justPaired && !askedNotifications && notificationsUndecided == true { return .notify }
        return .home
    }
}

struct RootView: View {
    @Environment(AppModel.self) private var app
    @AppStorage(FirstRun.welcomedKey) private var welcomed = false
    @AppStorage(FirstRun.notificationsAskedKey) private var askedNotifications = false
    /// Nil until the system says whether it has asked before.
    @State private var notificationsUndecided: Bool?
    /// A Mac was paired during this run: the moment to ask about notifications.
    @State private var justPaired = false
    /// DEBUG: `-CounterpartScreen welcome` shows Welcome over a paired canned Mac.
    @State private var debugWelcome = false

    private var step: FirstRunStep {
        FirstRunStep.step(statusKnown: app.status != nil, paired: !app.needsMac, holdPairing: app.holdPairingScreen, welcomed: welcomed,
                          justPaired: justPaired, notificationsUndecided: notificationsUndecided, askedNotifications: askedNotifications)
    }

    var body: some View {
        @Bindable var app = app
        Group {
            if debugWelcome {
                WelcomeView { debugWelcome = false }
            } else {
                switch step {
                case .loading: Color.black.ignoresSafeArea()
                case .welcome: WelcomeView { withAnimation { welcomed = true } }
                case .pair: CloudPairingView()
                case .notify: NotifyPermissionView { withAnimation { askedNotifications = true } }
                case .home: ProjectsRoot(store: app.projects, pairingKey: app.pairingKey)
                }
            }
        }
        .fullScreenCover(isPresented: $app.showPairing) {
            FindYourMacView(mode: .replace)
                .environment(app)
                .tint(.filament)
        }
        .onChange(of: app.needsMac) { wasUnpaired, unpaired in if wasUnpaired && !unpaired { justPaired = true } }
        .task { notificationsUndecided = await UNUserNotificationCenter.current().notificationSettings().authorizationStatus == .notDetermined }
        #if DEBUG
        .modifier(FixtureWindowChecks())
        .onChange(of: app.debugFirstRun, initial: true) { _, step in
            switch step {
            case "welcome": debugWelcome = true
            case "notify": justPaired = true; notificationsUndecided = true; askedNotifications = false
            default: break
            }
        }
        #endif
    }
}

#if DEBUG
/// The iPad tests change the split width behind an open sheet without relaunching.
/// Each window records its identity and size class so a link that opens another
/// window instead of reusing this one is visible to the test.
private struct FixtureWindowChecks: ViewModifier {
    @Environment(\.horizontalSizeClass) private var width
    @State private var window = UUID()

    func body(content: Content) -> some View {
        content
            .onChange(of: width, initial: true) { _, size in
                guard AppModel.layoutTesting, let folder = Fixtures.folder, let size else { return }
                let record = folder.appendingPathComponent("window-\(ProcessInfo.processInfo.processIdentifier)-\(window)")
                try? (size == .compact ? "compact" : "regular").write(to: record, atomically: true, encoding: .utf8)
            }
            .task {
                guard AppModel.layoutTesting, let folder = Fixtures.folder else { return }
                let fd = Darwin.open(folder.path, O_EVTONLY)
                guard fd >= 0 else { return }
                let source = DispatchSource.makeFileSystemObjectSource(fileDescriptor: fd, eventMask: .write, queue: .main)
                let (events, changes) = AsyncStream<Void>.makeStream(bufferingPolicy: .bufferingNewest(1))
                source.setCancelHandler { Darwin.close(fd) }
                source.setEventHandler { changes.yield(()) }
                source.activate()
                defer { source.cancel() }
                changes.yield(())
                let command = folder.appendingPathComponent("fixture-action")
                for await _ in events {
                    guard let action = try? String(contentsOf: command, encoding: .utf8) else { continue }
                    try? FileManager.default.removeItem(at: command)
                    if let project = UUID(uuidString: action),
                       let url = URL(string: "counterpart://project/\(project.uuidString.lowercased())") {
                        _ = await UIApplication.shared.open(url)
                        continue
                    }
                    guard action == "compact" || action == "regular" else { continue }
                    AppModel.setFixtureWidth(action == "compact" ? .compact : .regular)
                }
            }
    }
}
#endif
