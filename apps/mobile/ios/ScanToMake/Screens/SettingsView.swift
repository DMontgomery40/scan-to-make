import SwiftUI
import UserNotifications
import UniformTypeIdentifiers
import CounterpartKit
import GuidedObjectCapture

/// Settings (screens/phone-settings.jpg), opened from the account button on Home as a sheet: your Mac, notifications,
/// help and About. Printers are configured on the Mac and never duplicated here.
struct SettingsView: View {
    @Environment(AppModel.self) private var app
    let store: ProjectsStore
    var isTab: Bool = false
    @State private var path: [String] = []
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openURL) private var openURL
    @State private var checking = false
    /// The Mac's own settings, shown here as they are there.
    @State private var macSettings: MacSettingsModel

    init(store: ProjectsStore, isTab: Bool = false) {
        self.store = store
        self.isTab = isTab
        _macSettings = State(initialValue: MacSettingsModel(store: store))
    }

    private var deviceKind: String { UIDevice.current.userInterfaceIdiom == .pad ? "iPad" : "iPhone" }
    private var computerName: String { store.macName ?? "Your Mac" }

    private var aiSummary: String {
        guard let ai = macSettings.settings?.ai, let choice = ai.choice else { return store.away ? "Mac offline" : "Configure" }
        let base: String
        if ai.automatic == true { base = "Automatic" }
        else if choice.kind == "api" { base = SettingsSchema.apiProviderLabel(choice.provider) }
        else { base = ai.menu.first { $0.kind == choice.kind }?.label ?? SettingsSchema.aiLabel(choice.kind) }
        if choice.kind != "none", let effort = choice.reasoningEffort, !effort.isEmpty {
            return "\(base) · \(SettingsSchema.reasoningEffortLabel(effort))"
        }
        return base
    }

    private var softwareSummary: String {
        let updates = (store.mcpCopies ?? []).filter {
            if case .available = $0.row().status { return true }
            return false
        }.count
        if updates > 0 { return updates == 1 ? "1 update available" : "\(updates) updates available" }
        return (store.mcpCopies ?? []).isEmpty ? "Printer MCPs" : "Up to date"
    }

    private var devicesSummary: String {
        guard let count = macSettings.devices?.count else { return "Paired devices" }
        return count == 1 ? "1 device" : "\(count) devices"
    }

    private var storageSummary: String {
        let used = ByteCountFormatter.string(fromByteCount: app.library.usage, countStyle: .file)
        return "\(app.library.keep.title) · \(used)"
    }

    var body: some View {
        NavigationStack(path: $path) {
            List {
                Section {
                    HStack(spacing: 14) {
                        Image(systemName: "macmini.fill").font(.title2).foregroundStyle(.white)
                            .frame(width: 50, height: 50)
                            .glassEffect(.regular.tint(connectionTint.opacity(0.28)), in: .rect(cornerRadius: 16))
                        VStack(alignment: .leading, spacing: 3) {
                            Text(computerName).font(.headline)
                            switch checking ? MacLink.checking : store.link {
                            case .checking:
                                Label(MacLink.checking.settingsWords, systemImage: "arrow.triangle.2.circlepath").font(.subheadline.weight(.medium)).foregroundStyle(.secondary)
                            case .connected:
                                Label(MacLink.connected.settingsWords, systemImage: "checkmark.circle.fill").font(.subheadline.weight(.medium)).foregroundStyle(Color.okGreen)
                            case .notAnswering:
                                Label(MacLink.notAnswering.settingsWords, systemImage: "exclamationmark.circle.fill").font(.subheadline.weight(.medium)).foregroundStyle(.orange)
                            case .needsPairing:
                                Label(store.link.settingsWords, systemImage: "desktopcomputer.trianglebadge.exclamationmark").font(.subheadline.weight(.medium)).foregroundStyle(.orange)
                            }
                            if let host = store.connection?.host { Text("On your network · \(host)").font(.caption.monospacedDigit()).foregroundStyle(.secondary) }
                        }
                    }
                    .padding(.vertical, 2)
                    .accessibilityElement(children: .combine)
                    .accessibilityIdentifier("mac-status")
                    GlassEffectContainer(spacing: 8) {
                        HStack(spacing: 8) {
                            Button { check() } label: { Text("Check Connection").minimumScaleFactor(0.75).frame(maxWidth: .infinity) }
                                .disabled(checking)
                            Button { if !isTab { dismiss() }; store.onPair() } label: { Text("Different Mac…").minimumScaleFactor(0.75).frame(maxWidth: .infinity) }
                                .accessibilityLabel("Connect a Different Mac")
                        }
                        .buttonStyle(.glass).controlSize(.regular).font(.subheadline.weight(.semibold)).lineLimit(1)
                    }
                } header: { Text("Your Mac") }

                Section("This \(deviceKind)") {
                    NavigationLink(value: "notifications") {
                        HStack(spacing: 12) {
                            SettingsIcon(symbol: "bell.badge.fill", tint: .red)
                            VStack(alignment: .leading, spacing: 1) {
                                Text("Notifications")
                                Text(notificationSummary).font(.caption).foregroundStyle(.secondary)
                            }
                        }
                    }
                    .accessibilityIdentifier("settings-notifications")
                    NavigationLink(value: "storage") {
                        HStack(spacing: 12) {
                            SettingsIcon(symbol: "internaldrive.fill", tint: .gray)
                            VStack(alignment: .leading, spacing: 1) {
                                Text("Storage")
                                Text(storageSummary).font(.caption).foregroundStyle(.secondary)
                            }
                        }
                    }
                    .accessibilityIdentifier("settings-storage")
                }

                Section(computerName) {
                    NavigationLink(value: "ai") {
                        HStack(spacing: 12) {
                            SettingsIcon(symbol: "sparkles", tint: .filament)
                            VStack(alignment: .leading, spacing: 1) {
                                Text("AI & Design")
                                Text(aiSummary).font(.caption).foregroundStyle(.secondary)
                            }
                        }
                    }
                    .accessibilityIdentifier("settings-ai")
                    NavigationLink(value: "printer-software") {
                        HStack(spacing: 12) {
                            SettingsIcon(symbol: "shippingbox.fill", tint: .blue)
                            VStack(alignment: .leading, spacing: 1) {
                                Text("Printer Software")
                                Text(softwareSummary).font(.caption).foregroundStyle(.secondary)
                            }
                        }
                    }
                    .accessibilityIdentifier("settings-printer-software")
                    NavigationLink(value: "devices") {
                        HStack(spacing: 12) {
                            SettingsIcon(symbol: "iphone.and.ipad", tint: .green)
                            VStack(alignment: .leading, spacing: 1) {
                                Text("Phones & iPads")
                                Text(devicesSummary).font(.caption).foregroundStyle(.secondary)
                            }
                        }
                    }
                    .accessibilityIdentifier("settings-devices")
                    NavigationLink(value: "general") {
                        HStack(spacing: 12) {
                            SettingsIcon(symbol: "gearshape.fill", tint: .secondary)
                            VStack(alignment: .leading, spacing: 1) {
                                Text("General")
                                Text("Login, Dock, and sleep on \(computerName)").font(.caption).foregroundStyle(.secondary)
                            }
                        }
                    }
                    .accessibilityIdentifier("settings-general")
                }

                Section("Help & About") {
                    NavigationLink(value: "help") {
                        HStack(spacing: 12) {
                            SettingsIcon(symbol: "questionmark.circle.fill", tint: .blue)
                            VStack(alignment: .leading, spacing: 1) {
                                Text("Help & Diagnostics")
                                Text("Guide, scanning tips, and diagnostics ZIP").font(.caption).foregroundStyle(.secondary)
                            }
                        }
                    }
                    .accessibilityIdentifier("settings-help")
                    NavigationLink(value: "about") {
                        HStack(spacing: 12) {
                            AppIcon(size: 30)
                            Text("About Counterpart")
                            Spacer()
                            Text(AboutView.version).foregroundStyle(.secondary).monospacedDigit()
                        }
                    }
                    .accessibilityIdentifier("settings-about")
                }
            }
            .listSectionSpacing(12)
            .navigationTitle("Settings")
            .navigationBarTitleDisplayMode(isTab ? .large : .inline)
            .toolbar {
                if !isTab {
                    ToolbarItem(placement: .confirmationAction) { Button(role: .confirm) { dismiss() } }
                }
            }
            .navigationDestination(for: String.self) { page in
                switch page {
                case "about": AboutView()
                case "whats-new": WhatsNewView(store: store).navigationBarTitleDisplayMode(.inline)
                case "filament-library": FilamentLibraryView(store: store)
                case "storage":
                    List { LibrarySettingsSection() }
                        .navigationTitle("Storage")
                        .navigationBarTitleDisplayMode(.inline)
                case "ai": AIDesignSettingsPage(model: macSettings)
                case "printer-software": PrinterSoftwareSettingsPage(model: macSettings)
                case "devices": DevicesSettingsPage(model: macSettings)
                case "general": GeneralMacSettingsPage(model: macSettings)
                case "help": helpAndDiagnosticsPage
                default:
                    if macSettings.settings?.isFull == true { MacNotificationSettings(model: macSettings) }
                    else { NotificationSettingsView(store: store) }
                }
            }
            .task { await macSettings.load(); app.library.refreshUsage() }
            .onChange(of: store.settingsChanges) { Task { await macSettings.load() } }
            .refreshable { await macSettings.load(); await store.loadPrinters(); app.library.refreshUsage() }
        }
        #if DEBUG
        .task {
            if let page = app.debugSettings, page != "settings" { path = [page] }
            app.debugSettings = nil
        }
        #endif
    }

    private var helpAndDiagnosticsPage: some View {
        List {
            Section("Help") {
                link(CounterpartIdentifiers.helpPage, SettingsLinkRow(symbol: "book.fill", tint: .blue, title: "Guide", detail: nil))
                link(URL(string: "#scan", relativeTo: CounterpartIdentifiers.helpPage)!.absoluteURL,
                     SettingsLinkRow(symbol: "cube.transparent.fill", tint: .indigo, title: "How scanning works", detail: nil))
                link(URL(string: "#scan", relativeTo: CounterpartIdentifiers.helpPage)!.absoluteURL,
                     SettingsLinkRow(symbol: "ruler.fill", tint: .teal, title: "Getting the size right", detail: "Measure the size that needs to fit"))
                link(URL(string: "#privacy", relativeTo: CounterpartIdentifiers.helpPage)!.absoluteURL,
                     SettingsLinkRow(symbol: "hand.raised.fill", tint: .blue, title: "Privacy", detail: nil))
                link(URL(string: "#report", relativeTo: CounterpartIdentifiers.helpPage)!.absoluteURL,
                     SettingsLinkRow(symbol: "exclamationmark.bubble.fill", tint: .orange, title: "Report a Problem", detail: nil))
                link(CounterpartIdentifiers.scanRig,
                     SettingsLinkRow(symbol: "rotate.3d.fill", tint: .filament, title: "Print the scan rig", detail: "By Kass 3D on MakerWorld. For casual photos, not professional equipment."))
            }
            Section {
                ShareLink(item: DiagnosticsShare(store: store, cloud: app.cloud),
                          preview: SharePreview(PhoneDiagnostics.fileName())) {
                    SettingsRow(symbol: "stethoscope", tint: .gray, title: "Share Diagnostics…")
                }
                .foregroundStyle(.primary)
                .accessibilityIdentifier("share-diagnostics")
            } footer: {
                Text("A ZIP of this \(deviceKind)'s connection, the scans kept on it, its recent errors and its picture trace, with codes, tokens, emails and addresses removed. Send it by Mail or with TestFlight feedback.")
            }
        }
        .navigationTitle("Help & Diagnostics")
        .navigationBarTitleDisplayMode(.inline)
    }

    private var notificationSummary: String { app.cloud.alertsMessage }

    private var connectionTint: Color {
        if checking || store.link == .checking { return .secondary }
        return store.link == .connected ? .okGreen : .orange
    }

    private func link<Label: View>(_ url: URL, _ label: Label) -> some View {
        Button { openURL(url) } label: { label }.foregroundStyle(.primary)
    }

    private func check() {
        guard !checking else { return }
        checking = true
        Task {
            defer { checking = false }
            await store.load()
            await macSettings.load()
        }
    }
}

/// Settings → Share Diagnostics… (#799): the ZIP is made when the share sheet asks for it, from what this phone keeps
/// (never a request to the Mac, so it works with the Mac away or paired only through iCloud). The contents and their
/// redaction are CounterpartKit's `PhoneDiagnostics`.
struct DiagnosticsShare: Transferable {
    let snapshot: @MainActor @Sendable () -> PhoneDiagnostics

    @MainActor init(store: ProjectsStore, cloud: MobileCloud) {
        snapshot = { Self.gather(store: store, cloud: cloud) }
    }

    static var transferRepresentation: some TransferRepresentation {
        FileRepresentation(exportedContentType: .zip) { share in
            let diagnostics = await share.snapshot()
            let folder = FileManager.default.temporaryDirectory.appendingPathComponent("Diagnostics", isDirectory: true)
            let zip = try await Task.detached(priority: .userInitiated) { try diagnostics.makeZIP(in: folder) }.value
            return SentTransferredFile(zip)
        }
    }

    @MainActor static func gather(store: ProjectsStore, cloud: MobileCloud) -> PhoneDiagnostics {
        let info = Bundle.main.infoDictionary
        let device = UIDevice.current
        var status: PairingStatus?, unreadable = false, notes: [String] = [], secrets: [String] = []
        do {
            let record = try store.pairingClient.store.read()
            status = PairingStatus(record)
            // Removed by value from every file, in every form (CounterpartKit `DiagnosticsRedaction`).
            secrets = [record?.token, record?.certificateSha256, record?.publicKeySha256, record?.deviceId].compactMap { $0 }
        } catch {
            unreadable = true
            notes.append("The pairing couldn’t be read (\((error as NSError).domain) \((error as NSError).code)); the phone may have been locked.")
        }
        var errors: [String] = []
        if let error = store.error { errors.append("Projects: \(error.code): \(error.message)") }
        if let problem = store.printerProblem { errors.append("Printers: \(problem)") }
        for (project, failure) in store.sendFailures.sorted(by: { $0.key < $1.key }) { errors.append("Send \(project): \(failure)") }
        var listed: [[String: Any]] = []
        do { listed = try NativeCaptureCoordinator.shared.drafts() }
        catch { notes.append("The scans kept on this phone couldn’t be listed (\((error as NSError).domain) \((error as NSError).code)).") }
        let drafts = listed.compactMap { draft -> PhoneDiagnostics.Draft? in
            guard let run = draft["runID"] as? String else { return nil }
            return PhoneDiagnostics.Draft(run: run, project: (draft["origin"] as? [String: Any])?["projectId"] as? String ?? "–",
                                          status: draft["status"] as? String ?? "–", createdAt: draft["createdAt"] as? String ?? "–",
                                          photos: MacConnection.photoCount(run), hasModel: draft["file"] is [String: Any],
                                          stitchingIncomplete: draft["stitchingIncomplete"] as? Bool == true, message: draft["message"] as? String)
        }
        return PhoneDiagnostics(
            about: .init(version: info?["CFBundleShortVersionString"] as? String ?? "–", build: info?["CFBundleVersion"] as? String ?? "–",
                         system: "\(device.systemName) \(device.systemVersion)", model: modelIdentifier),
            pairing: .init(status: status, unreadable: unreadable, link: store.link, macName: store.macName,
                           cloudConfigured: MobileCloud.configured, cloudMacs: cloud.macs.count, cloudMessage: cloud.message),
            errors: errors, drafts: drafts, trace: MediaTrace.shared.url, secrets: secrets, notes: notes)
    }

    /// "iPhone18,2"; in the Simulator, the model it simulates.
    static var modelIdentifier: String {
        if let simulated = ProcessInfo.processInfo.environment["SIMULATOR_MODEL_IDENTIFIER"] { return "Simulator (\(simulated))" }
        var system = utsname(); uname(&system)
        return withUnsafeBytes(of: &system.machine) { String(decoding: $0.prefix { $0 != 0 }, as: UTF8.self) }
    }
}

/// Counterpart's mark, as the mockups draw it: two interlocking parts, the object and its counterpart.
struct AppIcon: View {
    let size: CGFloat
    var body: some View {
        ZStack {
            RoundedRectangle(cornerRadius: size * 0.23, style: .continuous)
                .fill(LinearGradient(colors: [Color.filament, Color(red: 0.85, green: 0.2, blue: 0.1)], startPoint: .topLeading, endPoint: .bottomTrailing))
            ZStack {
                RoundedRectangle(cornerRadius: size * 0.08).fill(.white).frame(width: size * 0.34, height: size * 0.5).offset(x: -size * 0.1)
                RoundedRectangle(cornerRadius: size * 0.08).strokeBorder(.white, lineWidth: size * 0.07).frame(width: size * 0.34, height: size * 0.5)
                    .offset(x: size * 0.1, y: size * 0.06)
            }
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }
}

/// An iOS Settings-style row: a coloured symbol tile, a title and a value.
struct SettingsRow: View {
    let symbol: String, tint: Color, title: String
    var value: String? = nil
    var body: some View {
        HStack(spacing: 12) {
            SettingsIcon(symbol: symbol, tint: tint)
            Text(title)
            Spacer()
            if let value { Text(value).foregroundStyle(.secondary) }
        }
    }
}

struct SettingsIcon: View {
    let symbol: String, tint: Color
    var body: some View {
        Image(systemName: symbol).font(.system(size: 15, weight: .semibold)).foregroundStyle(.white)
            .frame(width: 30, height: 30)
            .background(tint.gradient, in: .rect(cornerRadius: 8))
            .accessibilityHidden(true)
    }
}

/// A row that opens a web page: the docs site or a MakerWorld model page.
struct SettingsLinkRow: View {
    let symbol: String, tint: Color, title: String, detail: String?
    var body: some View {
        HStack(spacing: 12) {
            SettingsIcon(symbol: symbol, tint: tint)
            VStack(alignment: .leading, spacing: 2) {
                Text(title).foregroundStyle(.primary)
                if let detail { Text(detail).font(.caption).foregroundStyle(.secondary) }
            }
            Spacer()
            Image(systemName: "arrow.up.right").font(.footnote.weight(.semibold)).foregroundStyle(.tertiary)
        }
        .accessibilityAddTraits(.isLink)
    }
}

/// Which notifications you want. Kept on this phone for the notification service to read (a seam for the
/// notifications milestone); the progress milestones live on the Mac (`/v1/settings`), because the Mac decides when
/// to send them.
enum NotificationChoices {
    struct Kind: Identifiable { let id: String; let symbol: String; let tint: Color; let title: String; var urgent = false }
    static let projects = [Kind(id: "ready", symbol: "checkmark.seal.fill", tint: .filament, title: "Ready to print"),
                           Kind(id: "ask", symbol: "hand.raised.fill", tint: .orange, title: "Your Mac has a question")]
    static let beforePrint = [Kind(id: "confirm", symbol: "checkmark.shield.fill", tint: .blue, title: "A printer needs a yes", urgent: true)]
    static let whilePrinting = [Kind(id: "live", symbol: "livephoto", tint: .okGreen, title: "Live Activity"),
                                Kind(id: "first", symbol: "square.stack.3d.down.forward.fill", tint: .okGreen, title: "First layer's down")]
    static let afterProgress = [Kind(id: "paused", symbol: "pause.circle.fill", tint: .orange, title: "Printer paused", urgent: true),
                                Kind(id: "done", symbol: "shippingbox.fill", tint: .okGreen, title: "Print done")]
    static let problems = [Kind(id: "problem", symbol: "xmark.octagon.fill", tint: .red, title: "Stopped or couldn't finish", urgent: true),
                           Kind(id: "lost", symbol: "wifi.exclamationmark", tint: .gray, title: "Lost contact with a printer")]
    static var all: [Kind] { projects + beforePrint + whilePrinting + afterProgress + problems }

    /// `CounterpartNotify.<kind>`: on unless you turned it off.
    static func isOn(_ kind: String) -> Bool { UserDefaults.standard.object(forKey: "CounterpartNotify." + kind) as? Bool ?? true }
    static func set(_ kind: String, _ on: Bool) { UserDefaults.standard.set(on, forKey: "CounterpartNotify." + kind) }
    /// The Mac's milestone choice, as last read.
    static var milestones: String { UserDefaults.standard.string(forKey: "CounterpartNotify.milestones") ?? "50" }

    static func milestoneWords(_ value: String) -> String {
        switch value { case "off": "no progress"; case "25-50-75": "progress at 25, 50 and 75%"; case "every-10": "progress every 10%"; default: "progress at halfway" }
    }

    /// "All on · progress at halfway"
    static var summary: String {
        let off = all.filter { !isOn($0.id) }.count
        let state = off == 0 ? "All on" : off == all.count ? "All off" : "\(all.count - off) of \(all.count) on"
        return "\(state) · \(milestoneWords(milestones))"
    }
}

/// Settings → Notifications (screens/phone-settings-notifications.jpg): one switch per kind, and the progress
/// milestones, which the Mac keeps.
struct NotificationSettingsView: View {
    @Environment(AppModel.self) private var app
    @Environment(\.openURL) private var openURL
    let store: ProjectsStore
    @State private var milestones = NotificationChoices.milestones
    @State private var milestonesAvailable = true
    @State private var problem: String?
    /// One milestone change at a time; the first read never overwrites one.
    @State private var savingMilestones = false
    /// Set once you change it here: the first read then never replaces your choice.
    @State private var editedMilestones = false

    private var deviceKind: String { UIDevice.current.userInterfaceIdiom == .pad ? "iPad" : "iPhone" }
    private var osName: String { UIDevice.current.userInterfaceIdiom == .pad ? "iPadOS" : "iOS" }

    var body: some View {
        List {
            NotificationPermissionRow()
            // Per-event switches aren't ready yet: no disabled list (F9), one sentence and the way
            // to the app's system notification settings. The saved choices stay saved.
            Section {
                Text("Counterpart sends every alert to this \(deviceKind); turn them off in \(osName) Settings → Notifications.")
                Button("Open Notification Settings") {
                    if let url = URL(string: UIApplication.openNotificationSettingsURLString) { openURL(url) }
                }
                .accessibilityIdentifier("open-notification-settings")
            } footer: {
                Text(app.cloud.alertsMessage + " Your saved choices are kept; individual alert types cannot be changed here yet.")
            }
            Section {
                HStack(spacing: 12) {
                    SettingsIcon(symbol: "percent", tint: .okGreen)
                    Picker("Progress", selection: Binding(get: { milestones }, set: { setMilestones($0) })) {
                        Text("Off").tag("off")
                        Text("Halfway").tag("50")
                        Text("25, 50 and 75%").tag("25-50-75")
                        Text("Every 10%").tag("every-10")
                    }
                    .pickerStyle(.menu)
                    .disabled(!milestonesAvailable || savingMilestones)
                }
                .listRowInsets(EdgeInsets(top: 5, leading: 16, bottom: 5, trailing: 16))
            } header: { Text("While printing") } footer: {
                if !milestonesAvailable { Text("Update Counterpart on your Mac to choose progress milestones.") }
                else if let problem { Text(problem).foregroundStyle(.red) }
                else { Text("Sent from your Mac through iCloud, so use the same Apple Account on both.") }
            }
        }
        .listSectionSpacing(10)
        .environment(\.defaultMinListRowHeight, 44)
        .navigationTitle("Notifications")
        .navigationBarTitleDisplayMode(.inline)
        .task {
            await app.refreshCloud()
            do {
                let value = try await store.mac.client.settings().milestones
                guard !savingMilestones, !editedMilestones else { return }
                milestones = value
                UserDefaults.standard.set(value, forKey: "CounterpartNotify.milestones")
            } catch let failure as CompanionError where failure.isUnsupported { milestonesAvailable = false }
            catch {}
        }
    }

    private func setMilestones(_ value: String) {
        guard !savingMilestones else { return }
        let previous = milestones
        milestones = value; problem = nil; savingMilestones = true; editedMilestones = true
        Task {
            defer { savingMilestones = false }
            do {
                let saved = try await store.mac.client.setMilestones(value).milestones
                milestones = saved
                UserDefaults.standard.set(saved, forKey: "CounterpartNotify.milestones")
            } catch let failure as CompanionError {
                milestones = previous
                if failure.isUnsupported { milestonesAvailable = false } else { problem = failure.message }
            } catch { milestones = previous; problem = CompanionError.unreachable.message }
        }
    }
}

/// About (credits §15, screens/phone-about.jpg).
struct AboutView: View {
    @Environment(\.openURL) private var openURL

    static var version: String {
        let info = Bundle.main.infoDictionary
        return "\(info?["CFBundleShortVersionString"] as? String ?? "–") (\(info?["CFBundleVersion"] as? String ?? "–"))"
    }

    var body: some View {
        List {
            Section {
                VStack(spacing: 10) {
                    AppIcon(size: 112)
                        .shadow(color: Color.filament.opacity(0.45), radius: 24, y: 8)
                        .padding(.top, 8)
                    Text("Counterpart").font(.title.bold())
                    Text("Version \(Self.version)").font(.subheadline.monospacedDigit()).foregroundStyle(.secondary)
                    Text("Makes physical things that fit your life, with your \(UIDevice.current.userInterfaceIdiom == .pad ? "iPad" : "iPhone"), your Mac and your 3D printer.")
                        .font(.footnote).foregroundStyle(.secondary).multilineTextAlignment(.center).padding(.horizontal, 12)
                }
                .frame(maxWidth: .infinity)
                .padding(.bottom, 6)
                .listRowBackground(Color.clear)
            }

            Section {
                NavigationLink(value: "whats-new") { SettingsRow(symbol: "sparkles", tint: .filament, title: "What’s New") }
                    .accessibilityIdentifier("whats-new-row")
                Button { openURL(CounterpartIdentifiers.docsSite) } label: {
                    SettingsLinkRow(symbol: "globe", tint: .blue, title: CounterpartIdentifiers.docsSite.host() ?? "Website", detail: nil)
                }
                .foregroundStyle(.primary)
                NavigationLink { NoticesView() } label: { SettingsRow(symbol: "chevron.left.forwardslash.chevron.right", tint: .gray, title: "Open-source notices") }
            }

            Section {
                CreditRow(title: "Scan rig", detail: "“Fully 3D-printed 360° photography turntable” by Kass 3D, on MakerWorld")
                CreditRow(title: "Fusion bridge", detail: "fusion360-mcp-server by Faust Machines and contributors · MIT")
                CreditRow(title: "Printing", detail: "bambu-printer-mcp and mcp-3D-printer-server, on your Mac")
            } header: { Text("Thanks to") }
        }
        .navigationTitle("About")
        .navigationBarTitleDisplayMode(.inline)
    }
}

struct CreditRow: View {
    let title: String, detail: String
    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            Text(title).font(.subheadline.weight(.semibold))
            Text(detail).font(.footnote).foregroundStyle(.secondary)
        }
        .padding(.vertical, 2)
        .accessibilityElement(children: .combine)
    }
}

/// The app's third-party notices (apps/mobile/THIRD_PARTY_NOTICES.md, generated by tools/licence-audit).
struct NoticesView: View {
    private var text: String {
        Bundle.main.url(forResource: "THIRD_PARTY_NOTICES", withExtension: "md").flatMap { try? String(contentsOf: $0, encoding: .utf8) }
            ?? "The notices aren't in this build."
    }
    var body: some View {
        ScrollView {
            Text(text).font(.footnote.monospaced()).textSelection(.enabled).padding(20).frame(maxWidth: .infinity, alignment: .leading)
        }
        .navigationTitle("Open-source notices")
        .navigationBarTitleDisplayMode(.inline)
    }
}

/// Notifications need the system's permission. Undecided: ask here (after "Not Now" on first run). Denied: the
/// Settings app is the only place to change it.
struct NotificationPermissionRow: View {
    @Environment(\.openURL) private var openURL
    @Environment(\.scenePhase) private var scenePhase
    @State private var status: UNAuthorizationStatus?

    var body: some View {
        Group {
            switch status {
            case .notDetermined?:
                Section {
                    Button("Turn On Notifications") {
                        Task { _ = try? await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge]); await read() }
                    }
                } footer: { Text("So you know when it's ready and when the print is done.") }
            case .denied?:
                Section {
                    Button("Open Settings") { if let url = URL(string: UIApplication.openNotificationSettingsURLString) { openURL(url) } }
                } footer: { Text("Notifications are off for Counterpart. Turn them on in Settings.") }
            default: EmptyView()
            }
        }
        .task { await read() }
        .onChange(of: scenePhase) { _, phase in if phase == .active { Task { await read() } } }
    }

    private func read() async { status = await UNUserNotificationCenter.current().notificationSettings().authorizationStatus }
}

