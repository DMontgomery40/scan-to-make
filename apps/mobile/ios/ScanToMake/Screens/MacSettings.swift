import SwiftUI
import CounterpartKit

/// Every setting the Mac has, on the phone (docs/protocols/settings.md): a window onto the companion's settings,
/// never a copy. Values are read on appear, after each change and on `settings.changed`.
@MainActor @Observable final class MacSettingsModel {
    var settings: CompanionSettings?
    var devices: [CompanionDevice]?
    /// What the Mac said no to, or an action that failed. It stays until the next change.
    var refusal: String?
    /// The last read failed. The next read that works clears it.
    var readFailure: String?
    var problem: String? { refusal ?? readFailure }
    var working: String?
    let store: ProjectsStore

    init(store: ProjectsStore) { self.store = store }

    var deviceId: String? { store.connection?.deviceId }
    var macName: String { store.macName ?? "your Mac" }

    /// Reads the Mac's values. A refusal from the last change stays on screen.
    func load() async {
        do { settings = try await store.mac.client.settings(); readFailure = nil }
        catch let failure as CompanionError { readFailure = failure.isUnsupported ? nil : failure.message }
        catch { readFailure = CompanionError.unreachable.message }
        if settings?.isFull == true { devices = try? await store.mac.client.devices() }
        await store.loadCapabilities()
        await store.loadMCPCopies()
    }

    /// One change, then the companion's values (it's the source of truth). A sentence it refuses with is shown as is.
    @discardableResult func change(_ key: String, _ patch: [String: Any]) async -> Bool {
        guard working == nil else { return false }
        working = key; refusal = nil
        defer { working = nil }
        do { settings = try await store.mac.client.changeSettings(patch); readFailure = nil; return true }
        catch let failure as CompanionError { refusal = failure.message; await load(); return false }
        catch { refusal = CompanionError.unreachable.message; return false }
    }

    /// Changing providers never submits a model request. Testing is an explicit action.
    func chooseAI(_ kind: String) async {
        guard let revision = settings?.ai?.revision else { return }
        await change("ai", SettingsPatch.ai(kind: kind, expectedRevision: revision))
    }

    func chooseReasoningEffort(_ effort: String) async {
        guard let revision = settings?.ai?.revision else { return }
        await change("ai.effort", SettingsPatch.aiReasoningEffort(effort.isEmpty ? nil : effort, expectedRevision: revision))
    }

    @discardableResult func saveAIApiKey(provider: String, model: String, apiKey: String, reasoningEffort: String?) async -> Bool {
        guard let revision = settings?.ai?.revision, working == nil else { return false }
        working = "ai.api-key"; refusal = nil
        defer { working = nil }
        do {
            settings = try await store.mac.client.setAIApiKey(
                revision: revision,
                provider: provider,
                model: model.trimmingCharacters(in: .whitespacesAndNewlines),
                apiKey: apiKey.trimmingCharacters(in: .whitespacesAndNewlines),
                reasoningEffort: reasoningEffort?.isEmpty == false ? reasoningEffort : nil
            )
            readFailure = nil
            return true
        } catch let failure as CompanionError {
            refusal = failure.message
            await load()
            return false
        } catch {
            refusal = CompanionError.unreachable.message
            return false
        }
    }

    func testAI() async {
        guard let revision = settings?.ai?.revision, working == nil else { return }
        working = "ai.test"; refusal = nil
        defer { working = nil }
        do {
            try await store.mac.client.testAI(revision: revision)
            settings = try await store.mac.client.settings()
            readFailure = nil
        } catch is CancellationError { return }
        catch let failure as CompanionError { refusal = failure.message }
        catch { readFailure = CompanionError.unreachable.message }
    }

    /// Bound to the visible row, including when the test was started on another device.
    func followCheck(_ ai: CompanionSettings.AI) async {
        guard ai.check?.state == "checking", let revision = ai.revision else { return }
        do {
            for attempt in 1...36 {
                try await Task.sleep(for: .seconds(min(attempt, 5)))
                guard working == nil, settings?.ai?.revision == revision else { continue }
                let current = try await store.mac.client.settings()
                try Task.checkCancellation()
                guard working == nil, settings?.ai?.revision == revision else { continue }
                settings = current
                readFailure = nil
                guard current.ai?.revision == revision, current.ai?.check?.state == "checking" else { return }
            }
        } catch is CancellationError { return }
        catch { if !Task.isCancelled { readFailure = CompanionError.unreachable.message } }
    }

    func setUpFusion() async {
        guard working == nil else { return }
        working = "fusion"; refusal = nil
        defer { working = nil }
        do { try await store.mac.client.setUpFusion(); await load() }
        catch let failure as CompanionError { refusal = failure.message } catch {}
    }

    func remove(_ ids: [String]) async {
        guard working == nil else { return }
        working = "devices"; refusal = nil
        defer { working = nil }
        for id in ids where id != deviceId && devices?.first(where: { $0.deviceId == id })?.current != true {
            do { try await store.mac.client.removeDevice(id) }
            catch let failure as CompanionError { refusal = failure.message; break } catch { break }
        }
        devices = try? await store.mac.client.devices()
    }

    func update(_ printer: PrinterDestination, fresh: Bool = false) async {
        guard let mcpId = printer.mcpId, working == nil else { return }
        working = "mcp." + mcpId; refusal = nil
        defer { working = nil }
        do { store.recordMCPUpdate(mcpId, MCPUpdateProgress(try await store.mac.client.updateMCP(mcpId, fresh: fresh))) }
        catch let failure as CompanionError { refusal = failure.message } catch {}
        await store.loadPrinters()
    }
}

/// Settings → Notifications: this iPhone's alerts and the Mac's switches, and the progress updates. Per-event
/// switches for this iPhone aren't ready yet, so instead of a disabled list (F9) the top says so in one sentence and
/// links to the app's iOS notification settings; the Mac's own switches below are live.
struct MacNotificationSettings: View {
    @Environment(AppModel.self) private var app
    @Environment(\.openURL) private var openURL
    let model: MacSettingsModel

    private var deviceKind: String { UIDevice.current.userInterfaceIdiom == .pad ? "iPad" : "iPhone" }
    private var osName: String { UIDevice.current.userInterfaceIdiom == .pad ? "iPadOS" : "iOS" }

    var body: some View {
        List {
            // Skipped or denied: Turn On, or the way to Settings.
            NotificationPermissionRow()
            Section {
                Text("Counterpart sends every alert to this \(deviceKind); turn them off in \(osName) Settings → Notifications.")
                Button("Open Notification Settings") {
                    if let url = URL(string: UIApplication.openNotificationSettingsURLString) { openURL(url) }
                }
                .accessibilityIdentifier("open-notification-settings")
            } footer: {
                Text(app.cloud.alertsMessage + " Your saved choices are kept.")
            }
            if let settings = model.settings, settings.notifications != nil {
                Section {
                    ForEach(SettingsSchema.notificationTypes) { type in
                        toggle(type.label, settings.macNotifies(type.id)) { on in SettingsPatch.macNotification(type.id, on) }
                    }
                } header: { Text("On \(model.macName)") }
            }
            Section {
                Picker("Progress updates", selection: Binding(get: { model.settings?.milestones ?? "50" },
                                                               set: { value in Task { await model.change("milestones", SettingsPatch.milestones(value)) } })) {
                    ForEach(SettingsSchema.milestones, id: \.value) { Text($0.label).tag($0.value) }
                }
                .pickerStyle(.menu)
            } footer: {
                if let problem = model.problem { Text(problem).foregroundStyle(.red) }
                else { Text("Sent from your Mac through iCloud, so use the same Apple Account on both.") }
            }
        }
        .navigationTitle("Notifications")
        .navigationBarTitleDisplayMode(.inline)
        .disabled(model.working != nil)
        .task { await app.refreshCloud(); await model.load() }
    }

    private func toggle(_ label: String, _ on: Bool, _ patch: @escaping (Bool) -> [String: Any]) -> some View {
        Toggle(label, isOn: Binding(get: { on }, set: { value in Task { await model.change(label, patch(value)) } }))
    }
}

/// Dedicated subpages for computer-scoped settings pushed from the scoped Settings index.
struct AIDesignSettingsPage: View {
    let model: MacSettingsModel
    @State private var showingApiKey = false
    private var deviceKind: String { UIDevice.current.userInterfaceIdiom == .pad ? "iPad" : "iPhone" }

    var body: some View {
        List {
            if let settings = model.settings, settings.isFull {
                if let ai = settings.ai {
                    MacAISettingsSection(model: model, ai: ai, deviceKind: deviceKind, showingApiKey: $showingApiKey)
                }
            } else {
                Section {
                    Text("Connect to \(model.macName) to configure AI model jobs and credentials.")
                        .foregroundStyle(.secondary)
                } header: { Text("AI model jobs") }
            }
            CodeEngineSettingsSection { action in try await model.store.mac.client.codeEngine(action) }
            if let fusion = model.settings?.fusion {
                MacFusionSettingsSection(model: model, fusion: fusion)
            }
            if let problem = model.problem {
                Section { Label(problem, systemImage: "exclamationmark.triangle.fill").foregroundStyle(.orange).font(.subheadline) }
            }
        }
        .navigationTitle("AI & Design")
        .navigationBarTitleDisplayMode(.inline)
        .task { await model.load() }
        .refreshable { await model.load() }
    }
}

struct PrinterSoftwareSettingsPage: View {
    let model: MacSettingsModel
    var body: some View {
        List {
            Section("Printer software") {
                MacAutoUpdateMCPSwitch(model: model)
                MCPCopiesView(store: model.store)
            }
            if let problem = model.problem {
                Section { Label(problem, systemImage: "exclamationmark.triangle.fill").foregroundStyle(.orange).font(.subheadline) }
            }
        }
        .navigationTitle("Printer Software")
        .navigationBarTitleDisplayMode(.inline)
        .task { await model.load() }
        .refreshable { await model.load() }
    }
}

struct DevicesSettingsPage: View {
    let model: MacSettingsModel
    @State private var confirmRemoveAll = false
    private var deviceKind: String { UIDevice.current.userInterfaceIdiom == .pad ? "iPad" : "iPhone" }

    var body: some View {
        List {
            if model.settings?.isFull == true {
                MacDevicesSettingsSection(model: model, deviceKind: deviceKind, confirmRemoveAll: $confirmRemoveAll)
            } else {
                Section {
                    Text("Connect to \(model.macName) to manage paired phones and iPads.")
                        .foregroundStyle(.secondary)
                }
            }
            if let problem = model.problem {
                Section { Label(problem, systemImage: "exclamationmark.triangle.fill").foregroundStyle(.orange).font(.subheadline) }
            }
        }
        .navigationTitle("Phones & iPads")
        .navigationBarTitleDisplayMode(.inline)
        .task { await model.load() }
        .refreshable { await model.load() }
    }
}

struct GeneralMacSettingsPage: View {
    let model: MacSettingsModel
    var body: some View {
        List {
            if let settings = model.settings, settings.isFull {
                MacGeneralSettingsSection(model: model, general: settings.general)
            } else {
                Section {
                    Text("Connect to \(model.macName) to change its General settings.")
                        .foregroundStyle(.secondary)
                }
            }
            if let problem = model.problem {
                Section { Label(problem, systemImage: "exclamationmark.triangle.fill").foregroundStyle(.orange).font(.subheadline) }
            }
        }
        .navigationTitle("General")
        .navigationBarTitleDisplayMode(.inline)
        .task { await model.load() }
        .refreshable { await model.load() }
    }
}

struct MacAutoUpdateMCPSwitch: View {
    let model: MacSettingsModel
    var body: some View {
        let item = SettingsSchema.autoUpdateMcps
        if let on = model.settings?.general?.autoUpdateMcps {
            VStack(alignment: .leading, spacing: 6) {
                Toggle(item.label, isOn: Binding(get: { on },
                    set: { value in Task { await model.change(item.key, SettingsPatch.general(item.key, value)) } }))
                    .accessibilityIdentifier("auto-update-mcps")
                    .disabled(model.working != nil)
                Text(item.footer).font(.footnote).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("auto-update-mcps-words")
            }
        }
    }
}

struct MacAISettingsSection: View {
    let model: MacSettingsModel
    let ai: CompanionSettings.AI
    let deviceKind: String
    @Binding var showingApiKey: Bool

    var body: some View {
        Section {
            Picker("AI provider", selection: Binding(get: { ai.selection }, set: { kind in Task { await model.chooseAI(kind) } })) {
                ForEach(ai.menu, id: \.kind) { Text($0.label).tag($0.kind) }
            }
            .pickerStyle(.menu)
            .accessibilityIdentifier("ai-provider")
            .accessibilityValue(ai.menu.first { $0.kind == ai.selection }?.label ?? ai.selection)
            .task(id: ai.check?.state == "checking" ? ai.check?.id ?? ai.revision : nil) {
                await model.followCheck(ai)
            }
            .disabled(model.working != nil || ai.revision == nil)
            if ai.choice?.kind != "none" {
                Picker("Reasoning level", selection: Binding(
                    get: { ai.choice?.reasoningEffort ?? "" },
                    set: { value in Task { await model.chooseReasoningEffort(value) } }
                )) {
                    ForEach(SettingsSchema.reasoningEfforts, id: \.value) { Text($0.label).tag($0.value) }
                }
                .pickerStyle(.menu)
                .accessibilityIdentifier("ai-reasoning-effort")
                .disabled(model.working != nil || ai.revision == nil)
            }
            Button {
                showingApiKey = true
            } label: {
                HStack {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(ai.choice?.kind == "api" ? "Change API key…" : "Use an API key…")
                        if ai.choice?.kind == "api", let provider = ai.choice?.provider, let modelName = ai.choice?.model {
                            Text("\(SettingsSchema.apiProviderLabel(provider)) · \(modelName)")
                                .font(.caption).foregroundStyle(.secondary)
                        } else {
                            Text("OpenRouter, Anthropic, or OpenAI")
                                .font(.caption).foregroundStyle(.secondary)
                        }
                    }
                    Spacer()
                    Image(systemName: "key").foregroundStyle(.secondary)
                }
            }
            .accessibilityIdentifier("ai-api-key-button")
            .disabled(model.working != nil || ai.revision == nil)
            .sheet(isPresented: $showingApiKey) {
                AIApiKeySheet(model: model, ai: ai, deviceKind: deviceKind)
            }
            if ai.choice?.kind == "antigravity-cli" {
                Text("Uses your Antigravity plan quota. Credit overages are off.")
                    .font(.footnote).foregroundStyle(.secondary).accessibilityIdentifier("ai-credit-policy")
            }
            if ai.automatic == true && ai.choice?.kind == "none" {
                Button("Check for logins") { Task { await model.chooseAI("automatic") } }
                    .disabled(model.working != nil || ai.revision == nil)
            } else if ai.choice?.kind != "none" {
                HStack {
                    if let check = ai.check {
                        if check.state == "checking" { ProgressView().controlSize(.small) }
                        Text(checkWords(check)).font(.subheadline).foregroundStyle(check.state == "connected" ? Color.okGreen : .secondary)
                            .fixedSize(horizontal: false, vertical: true)
                    } else {
                        Text("Not tested yet").font(.subheadline).foregroundStyle(.secondary)
                    }
                    Spacer()
                    Button("Test") { Task { await model.testAI() } }.disabled(model.working != nil || ai.revision == nil || ai.check?.state == "checking")
                }
            }
        } header: { Text("AI model jobs") } footer: {
            Text("Automatic uses the first available login on \(model.macName) in the order shown. Test sends a small request. Running jobs keep their provider. API keys are saved only on \(model.macName).")
        }
    }

    private func checkWords(_ check: CompanionSettings.AI.Check) -> String {
        if check.outcome == "needs-gui-session" { return "Finish signing in on \(model.macName)" }
        switch check.state {
        case "connected": return "Connected"
        case "checking": return "Testing…"
        case "skipped": return "AI off"
        default: return check.message ?? "Not connected"
        }
    }
}

struct MacFusionSettingsSection: View {
    let model: MacSettingsModel
    let fusion: CompanionSettings.Fusion
    var body: some View {
        Section {
            HStack {
                if fusion.state == "setting-up" { ProgressView().controlSize(.small) }
                Text(fusion.message).font(.subheadline).fixedSize(horizontal: false, vertical: true)
                Spacer()
                if fusion.state == "not-set-up" || fusion.state == "not-running" || fusion.state == "connected" {
                    Button(fusion.state == "not-set-up" ? "Set Up" : "Set Up Again") { Task { await model.setUpFusion() } }.disabled(model.working != nil)
                }
            }
        } header: { Text("Design with Fusion · Optional") }
        .task(id: fusion.state) {
            guard fusion.state == "setting-up" else { return }
            while !Task.isCancelled {
                do { try await Task.sleep(for: .seconds(2)) } catch { return }
                await model.load()
                if model.settings?.fusion?.state != "setting-up" { return }
            }
        }
    }
}

struct MacDevicesSettingsSection: View {
    let model: MacSettingsModel
    let deviceKind: String
    @Binding var confirmRemoveAll: Bool
    var body: some View {
        let isCurrent: (CompanionDevice) -> Bool = { $0.current == true || $0.deviceId == model.deviceId }
        let current = (model.devices ?? []).filter { $0.legacy != true || isCurrent($0) }
        let older = (model.devices ?? []).filter { $0.legacy == true && !isCurrent($0) }
        Section {
            ForEach(current) { device in
                HStack {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(device.deviceName ?? device.model ?? "A phone").font(.body)
                        TimelineView(.periodic(from: .now, by: 15)) { context in
                            Text(isCurrent(device) ? "This \(deviceKind)" : device.connectedNow(at: context.date) ? "Connected" : (device.lastSeenAt.flatMap(ISO.date).map { "Seen " + Format.whenInSentence($0, now: context.date) } ?? "Not seen yet"))
                                .font(.caption).foregroundStyle(.secondary)
                        }
                    }
                    Spacer()
                    if !isCurrent(device) {
                        Button("Remove", role: .destructive) { Task { await model.remove([device.deviceId]) } }.disabled(model.working != nil)
                    }
                }
            }
        } header: { Text("Phones and iPads") }
        if !older.isEmpty {
            Section {
                ForEach(older) { device in Text(device.deviceName ?? "An older pairing").foregroundStyle(.secondary) }
                Button("Remove All", role: .destructive) { confirmRemoveAll = true }.disabled(model.working != nil)
            } header: { Text("Older connections") } footer: { Text("Remove these only if you no longer use those devices. They'll need to connect again.") }
            .confirmationDialog("Remove \(older.count) older pairings?", isPresented: $confirmRemoveAll, titleVisibility: .visible) {
                Button("Remove All", role: .destructive) { Task { await model.remove(older.map(\.deviceId)) } }
            }
        }
    }
}

struct MacGeneralSettingsSection: View {
    let model: MacSettingsModel
    let general: CompanionSettings.General?
    var body: some View {
        Section {
            ForEach(SettingsSchema.general, id: \.key) { item in
                if let value = general?[item.key] {
                    Toggle(item.label, isOn: Binding(get: { value },
                        set: { on in Task { await model.change(item.key, SettingsPatch.general(item.key, on)) } }))
                }
            }
            if general == nil || SettingsSchema.general.allSatisfy({ general?[$0.key] == nil }) {
                Text("Open Counterpart on your Mac to share its current General settings.").foregroundStyle(.secondary)
            }
        } header: { Text("General") } footer: { Text("Each one changes \(model.macName).") }
        .disabled(model.working != nil)
    }
}

/// The Settings sections that change the Mac: printers, AI, Fusion, phones and iPads, general.
struct MacSettingsSections: View {
    let model: MacSettingsModel
    var openProject: ((String) -> Void)? = nil
    @State private var confirmRemoveAll = false
    @State private var showingApiKey = false
    private var deviceKind: String { UIDevice.current.userInterfaceIdiom == .pad ? "iPad" : "iPhone" }

    var body: some View {
        printers
        DefaultPrinterSection(store: model.store)
        if model.store.capabilitiesLoaded || !(model.store.mcpCopies ?? []).isEmpty || model.store.mcpCopiesProblem != nil || model.settings?.general?.autoUpdateMcps != nil {
            Section("Printer software") {
                autoUpdateSwitch
                MCPCopiesView(store: model.store)
            }
        }
        // The printer MCP's code design engine; hidden when the computer's companion predates it.
        CodeEngineSettingsSection { action in try await model.store.mac.client.codeEngine(action) }
        if let settings = model.settings, settings.isFull {
            if let ai = settings.ai { aiSection(ai) }
            if let fusion = settings.fusion { fusionSection(fusion) }
            devicesSection
            generalSection(settings.general)
        }
        if let problem = model.problem {
            Section { Label(problem, systemImage: "exclamationmark.triangle.fill").foregroundStyle(.orange).font(.subheadline) }
        }
    }

    // MARK: Printer software

    /// Q9, `general.autoUpdateMcps`: beside the MCP copies and their Update buttons, as on the Mac (Settings → Printers),
    /// Linux (Printer tools) and Android (Printers). Only when the Mac sends it; an older companion has no automatic updates.
    @ViewBuilder private var autoUpdateSwitch: some View {
        let item = SettingsSchema.autoUpdateMcps
        if let on = model.settings?.general?.autoUpdateMcps {
            VStack(alignment: .leading, spacing: 6) {
                Toggle(item.label, isOn: Binding(get: { on },
                    set: { value in Task { await model.change(item.key, SettingsPatch.general(item.key, value)) } }))
                    .accessibilityIdentifier("auto-update-mcps")
                    .disabled(model.working != nil)
                Text(item.footer).font(.footnote).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("auto-update-mcps-words")
            }
        }
    }

    // MARK: Printers

    private var printers: some View {
        Section {
            ForEach(model.store.catalog?.destinations ?? []) { printer in
                VStack(alignment: .leading, spacing: 6) {
                    NavigationLink {
                        PrinterDetailView(store: model.store, id: printer.id, openProject: openProject)
                    } label: {
                        VStack(alignment: .leading, spacing: 6) {
                            HStack {
                                Text(printer.name).font(.headline)
                                if model.store.showsAsDefault(printer) { DefaultPrinterTag() }
                                Spacer()
                                Text(PrinterWords.state(printer, store: model.store)).font(.caption).foregroundStyle(printer.isReady == true ? Color.okGreen : .secondary)
                            }
                            Text([printer.via, printer.capabilities?.server?.version].compactMap { $0 }.joined(separator: " ")).font(.caption).foregroundStyle(.secondary)
                        }
                    }
                    if let missing = printer.capabilities?.update?.message { Text(missing).font(.caption).foregroundStyle(.secondary) }
                    if let progress = printer.mcpId.flatMap({ model.store.mcpUpdates[$0] }) {
                        HStack(spacing: 6) {
                            if progress.isWorking { ProgressView().controlSize(.small) }
                            Text(progress.words).font(.caption).foregroundStyle(progress.state == "failed" ? .red : .secondary)
                        }
                        if progress.state == "unresolved" {
                            Button("Install a Fresh Copy") { Task { await model.update(printer, fresh: true) } }.font(.caption.weight(.semibold))
                        }
                    }
                    if !model.store.macCapabilities.contains("mcpCopies"), model.store.macCapabilities.contains("mcpUpdates"), let words = printer.updateWords,
                       !(printer.mcpId.flatMap { model.store.mcpUpdates[$0]?.isRunning } ?? false) {
                        Button { Task { await model.update(printer) } } label: { Text("Update · \(words)").fontWeight(.semibold) }
                            .buttonStyle(.glassProminent).controlSize(.small)
                            .disabled(model.working != nil)
                    }
                }
                .padding(.vertical, 2)
            }
            if model.store.macCapabilities.contains("filamentLibrary") {
                NavigationLink(value: "filament-library") {
                    Label("Filament Library", systemImage: "swatchpalette")
                }
                .accessibilityIdentifier("filament-library-row")
            }
        } header: { Text("Printers") } footer: {
            Text("Printer software and updates run on \(model.macName).")
        }
    }

    // MARK: AI

    private func aiSection(_ ai: CompanionSettings.AI) -> some View {
        Section {
            Picker("AI provider", selection: Binding(get: { ai.selection }, set: { kind in Task { await model.chooseAI(kind) } })) {
                ForEach(ai.menu, id: \.kind) { Text($0.label).tag($0.kind) }
            }
            .pickerStyle(.menu)
            .accessibilityIdentifier("ai-provider")
            .accessibilityValue(ai.menu.first { $0.kind == ai.selection }?.label ?? ai.selection)
            .task(id: ai.check?.state == "checking" ? ai.check?.id ?? ai.revision : nil) {
                await model.followCheck(ai)
            }
            .disabled(model.working != nil || ai.revision == nil)
            if ai.choice?.kind != "none" {
                Picker("Reasoning level", selection: Binding(
                    get: { ai.choice?.reasoningEffort ?? "" },
                    set: { value in Task { await model.chooseReasoningEffort(value) } }
                )) {
                    ForEach(SettingsSchema.reasoningEfforts, id: \.value) { Text($0.label).tag($0.value) }
                }
                .pickerStyle(.menu)
                .accessibilityIdentifier("ai-reasoning-effort")
                .disabled(model.working != nil || ai.revision == nil)
            }
            Button {
                showingApiKey = true
            } label: {
                HStack {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(ai.choice?.kind == "api" ? "Change API key…" : "Use an API key…")
                        if ai.choice?.kind == "api", let provider = ai.choice?.provider, let modelName = ai.choice?.model {
                            Text("\(SettingsSchema.apiProviderLabel(provider)) · \(modelName)")
                                .font(.caption).foregroundStyle(.secondary)
                        } else {
                            Text("OpenRouter, Anthropic, or OpenAI")
                                .font(.caption).foregroundStyle(.secondary)
                        }
                    }
                    Spacer()
                    Image(systemName: "key").foregroundStyle(.secondary)
                }
            }
            .accessibilityIdentifier("ai-api-key-button")
            .disabled(model.working != nil || ai.revision == nil)
            .sheet(isPresented: $showingApiKey) {
                AIApiKeySheet(model: model, ai: ai, deviceKind: deviceKind)
            }
            if ai.choice?.kind == "antigravity-cli" {
                Text("Uses your Antigravity plan quota. Credit overages are off.")
                    .font(.footnote).foregroundStyle(.secondary).accessibilityIdentifier("ai-credit-policy")
            }
            if ai.automatic == true && ai.choice?.kind == "none" {
                Button("Check for logins") { Task { await model.chooseAI("automatic") } }
                    .disabled(model.working != nil || ai.revision == nil)
            } else if ai.choice?.kind != "none" {
                HStack {
                    if let check = ai.check {
                        if check.state == "checking" { ProgressView().controlSize(.small) }
                        Text(checkWords(check)).font(.subheadline).foregroundStyle(check.state == "connected" ? Color.okGreen : .secondary)
                            .fixedSize(horizontal: false, vertical: true)
                    } else {
                        Text("Not tested yet").font(.subheadline).foregroundStyle(.secondary)
                    }
                    Spacer()
                    Button("Test") { Task { await model.testAI() } }.disabled(model.working != nil || ai.revision == nil || ai.check?.state == "checking")
                }
            }
        } header: { Text("AI model jobs") } footer: {
            Text("Automatic uses the first available login on \(model.macName) in the order shown. Test sends a small request. Running jobs keep their provider. API keys are saved only on \(model.macName).")
        }
    }

    private func checkWords(_ check: CompanionSettings.AI.Check) -> String {
        if check.outcome == "needs-gui-session" { return "Finish signing in on \(model.macName)" }
        switch check.state {
        case "connected": return "Connected"
        case "checking": return "Testing…"
        case "skipped": return "AI off"
        default: return check.message ?? "Not connected"
        }
    }

    // MARK: Fusion

    private func fusionSection(_ fusion: CompanionSettings.Fusion) -> some View {
        Section {
            HStack {
                if fusion.state == "setting-up" { ProgressView().controlSize(.small) }
                Text(fusion.message).font(.subheadline).fixedSize(horizontal: false, vertical: true)
                Spacer()
                if fusion.state == "not-set-up" || fusion.state == "not-running" || fusion.state == "connected" {
                    Button(fusion.state == "not-set-up" ? "Set Up" : "Set Up Again") { Task { await model.setUpFusion() } }.disabled(model.working != nil)
                }
            }
        } header: { Text("Design with Fusion · Optional") }
        .task(id: fusion.state) {
            guard fusion.state == "setting-up" else { return }
            while !Task.isCancelled {
                do { try await Task.sleep(for: .seconds(2)) } catch { return }
                await model.load()
                if model.settings?.fusion?.state != "setting-up" { return }
            }
        }
    }

    // MARK: Phones and iPads

    @ViewBuilder private var devicesSection: some View {
        let isCurrent: (CompanionDevice) -> Bool = { $0.current == true || $0.deviceId == model.deviceId }
        let current = (model.devices ?? []).filter { $0.legacy != true || isCurrent($0) }
        let older = (model.devices ?? []).filter { $0.legacy == true && !isCurrent($0) }
        Section {
            ForEach(current) { device in
                HStack {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(device.deviceName ?? device.model ?? "A phone").font(.body)
                        TimelineView(.periodic(from: .now, by: 15)) { context in
                            Text(isCurrent(device) ? "This \(deviceKind)" : device.connectedNow(at: context.date) ? "Connected" : (device.lastSeenAt.flatMap(ISO.date).map { "Seen " + Format.whenInSentence($0, now: context.date) } ?? "Not seen yet"))
                                .font(.caption).foregroundStyle(.secondary)
                        }
                    }
                    Spacer()
                    if !isCurrent(device) {
                        Button("Remove", role: .destructive) { Task { await model.remove([device.deviceId]) } }.disabled(model.working != nil)
                    }
                }
            }
        } header: { Text("Phones and iPads") }
        if !older.isEmpty {
            Section {
                ForEach(older) { device in Text(device.deviceName ?? "An older pairing").foregroundStyle(.secondary) }
                Button("Remove All", role: .destructive) { confirmRemoveAll = true }.disabled(model.working != nil)
            } header: { Text("Older connections") } footer: { Text("Remove these only if you no longer use those devices. They'll need to connect again.") }
            .confirmationDialog("Remove \(older.count) older pairings?", isPresented: $confirmRemoveAll, titleVisibility: .visible) {
                Button("Remove All", role: .destructive) { Task { await model.remove(older.map(\.deviceId)) } }
            }
        }
    }

    // MARK: General

    private func generalSection(_ general: CompanionSettings.General?) -> some View {
        Section {
            ForEach(SettingsSchema.general, id: \.key) { item in
                if let value = general?[item.key] {
                    Toggle(item.label, isOn: Binding(get: { value },
                        set: { on in Task { await model.change(item.key, SettingsPatch.general(item.key, on)) } }))
                }
            }
            if general == nil || SettingsSchema.general.allSatisfy({ general?[$0.key] == nil }) {
                Text("Open Counterpart on your Mac to share its current General settings.").foregroundStyle(.secondary)
            }
        } header: { Text("General") } footer: { Text("Each one changes \(model.macName).") }
        .disabled(model.working != nil)
    }
}


/// Settings → Printer software (#775), shared by Settings and Printers on compact and regular-width layouts: one
/// quiet row per MCP from the companion's fields (CounterpartKit `PrinterSoftwareRow`). Its name and version; "Up to
/// date", or "<version> available" with one Update; the printers that use it, each once; and only when a printer runs
/// another copy, one line and one "Use Counterpart’s".
struct MCPCopiesView: View {
    let store: ProjectsStore
    var printerId: String? = nil
    @State private var working: String?
    @State private var problem: String?
    @State private var checking = false
    private var packages: [MCPPackageCopies] {
        (store.mcpCopies ?? []).filter { package in printerId == nil || package.uses.contains { $0.printerId == printerId } }
    }
    private var canChange: Bool { store.macCapabilities.contains("mcpUpdates") }
    private func busy(_ id: String) -> Bool { checking || working != nil || store.mcpCopiesProblem != nil || store.mcpUpdates[id]?.isRunning == true }

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            ForEach(packages) { package in
                let row = package.row(printerId: printerId)
                VStack(alignment: .leading, spacing: 4) {
                    HStack(alignment: .firstTextBaseline) {
                        Text(row.name).font(.headline)
                        Spacer(minLength: 8)
                        if let version = row.version { Text(version).font(.subheadline.monospacedDigit()).foregroundStyle(.secondary) }
                    }
                    statusLine(row, package)
                    Text(row.usedBy).font(.subheadline).foregroundStyle(.secondary)
                    ForEach(row.others, id: \.mcpId) { other in
                        VStack(alignment: .leading, spacing: 6) {
                            Text(other.words).font(.subheadline).fixedSize(horizontal: false, vertical: true)
                            if let progress = store.mcpUpdates[other.mcpId], progress.isRunning || !canChange {
                                progressWords(progress)
                            } else if canChange {
                                Button(other.button) { Task { await update(other.mcpId, fresh: true, package: package.package) } }
                                    .buttonStyle(.glass).controlSize(.small)
                                    .disabled(busy(other.mcpId))
                                    .accessibilityLabel(other.accessibilityLabel)
                                    .accessibilityIdentifier("mcp-move-" + other.mcpId)
                                if let progress = store.mcpUpdates[other.mcpId] { progressWords(progress) }
                            }
                            Text(other.footnote).font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                        }
                        .padding(.top, 6)
                    }
                    // A finished Use Counterpart’s leaves the list; how it ended stays on its MCP's row.
                    ForEach(store.attemptedMcpMoves.filter { $0.value == package.package && !row.others.map(\.mcpId).contains($0.key) }.keys.sorted(), id: \.self) { id in
                        if let progress = store.mcpUpdates[id] { progressWords(progress) }
                    }
                }
                // One container per MCP: VoiceOver reads its name first, and its buttons belong to it.
                .accessibilityElement(children: .contain)
                .accessibilityLabel(package.label)
                .accessibilityIdentifier("mcp-package-" + package.package)
            }
            if let problem = problem ?? store.mcpCopiesProblem { Text(problem).font(.footnote).foregroundStyle(.orange) }
            if store.capabilitiesLoaded && !store.macCapabilities.contains("mcpCopies") { Text("Update Counterpart on your computer to see its printer software here.").font(.footnote) }
        }
        .padding(.vertical, 4)
        .buttonStyle(.borderless)
        .task { await store.loadCapabilities(); await store.loadMCPCopies() }
    }

    /// "Up to date", or "<version> available" and Update; while updating, its progress in place of the button.
    @ViewBuilder private func statusLine(_ row: PrinterSoftwareRow, _ package: MCPPackageCopies) -> some View {
        let progress = store.mcpUpdates[package.appMcpId]
        HStack(alignment: .firstTextBaseline) {
            if let progress, progress.isRunning || row.status == nil {
                progressWords(progress)
            } else if let status = row.status {
                switch status {
                case .upToDate: Text("\(Image(systemName: "checkmark.circle.fill")) \(status.words)").font(.subheadline).foregroundStyle(.secondary).accessibilityLabel(status.words)
                case .available: Text(status.words).font(.subheadline.weight(.semibold)).foregroundStyle(Color.accentColor)
                }
            }
            Spacer(minLength: 8)
            if package.canCheck == true, row.status == nil, progress?.isRunning != true {
                Button(checking ? "Checking…" : "Check for updates") {
                    checking = true
                    Task {
                        defer { checking = false }
                        await store.loadMCPCopies(retry: true)
                    }
                }
                .buttonStyle(.glass).controlSize(.small)
                .disabled(checking || working != nil)
                .accessibilityLabel(checking ? "Checking \(row.name)…" : "Check for updates to \(row.name)")
                .accessibilityIdentifier("mcp-check-" + package.package)
            }
            if let id = row.update, canChange, progress?.isRunning != true {
                Button("Update") { Task { await update(id, fresh: false) } }
                    .buttonStyle(.glassProminent).controlSize(.small)
                    .disabled(busy(id))
                    .accessibilityLabel("Update \(row.name)")
                    .accessibilityIdentifier("mcp-update-" + package.package)
            }
        }
        if let progress, !progress.isRunning, row.status != nil, progress.state == "failed" || progress.state == "unheard" { progressWords(progress) }
    }
    @ViewBuilder private func progressWords(_ progress: MCPUpdateProgress) -> some View {
        Text(progress.words).font(.caption).foregroundStyle(progress.state == "failed" ? .red : .secondary).fixedSize(horizontal: false, vertical: true)
    }
    private func update(_ id: String, fresh: Bool, package: String? = nil) async {
        guard working == nil else { return }
        working = id; problem = nil
        if let package { store.attemptedMcpMoves[id] = package }
        defer { working = nil }
        do { store.recordMCPUpdate(id, MCPUpdateProgress(try await store.mac.client.updateMCP(id, fresh: fresh))); await store.loadMCPCopies() }
        catch let failure as CompanionError { problem = failure.message }
        catch { problem = CompanionError.unreachable.message }
    }
}

/// Sheet for saving an OpenRouter, Anthropic, or OpenAI API key into the paired computer's Keychain / keyring.
private struct AIApiKeySheet: View {
    let model: MacSettingsModel
    let ai: CompanionSettings.AI
    let deviceKind: String
    @Environment(\.dismiss) private var dismiss
    @State private var provider: String
    @State private var modelName: String
    @State private var apiKey = ""
    @State private var reasoningEffort: String
    @State private var saving = false
    @State private var problem: String?

    init(model: MacSettingsModel, ai: CompanionSettings.AI, deviceKind: String) {
        self.model = model
        self.ai = ai
        self.deviceKind = deviceKind
        let initialProvider = ai.choice?.kind == "api" ? (ai.choice?.provider ?? "openrouter") : "openrouter"
        _provider = State(initialValue: initialProvider)
        _modelName = State(initialValue: ai.choice?.kind == "api" ? (ai.choice?.model ?? Self.suggestedModel(for: initialProvider)) : Self.suggestedModel(for: initialProvider))
        _reasoningEffort = State(initialValue: ai.choice?.reasoningEffort ?? "")
    }

    private static func suggestedModel(for provider: String) -> String {
        switch provider {
        case "anthropic": return "claude-sonnet-4-6"
        case "openai": return "gpt-5.4"
        default: return "anthropic/claude-sonnet-4.6"
        }
    }

    private var canSave: Bool {
        !saving && !apiKey.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && !modelName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    var body: some View {
        NavigationStack {
            Form {
                Section("Provider") {
                    Picker("Provider", selection: $provider) {
                        Text("OpenRouter").tag("openrouter")
                        Text("Anthropic").tag("anthropic")
                        Text("OpenAI").tag("openai")
                    }
                    .pickerStyle(.segmented)
                    .accessibilityIdentifier("api-key-provider")
                }
                Section {
                    SecureField("API key", text: $apiKey)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .accessibilityIdentifier("api-key-field")
                    TextField("Model", text: $modelName, prompt: Text(Self.suggestedModel(for: provider)))
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .accessibilityIdentifier("api-key-model")
                    Picker("Reasoning level", selection: $reasoningEffort) {
                        ForEach(SettingsSchema.reasoningEfforts, id: \.value) { Text($0.label).tag($0.value) }
                    }
                    .pickerStyle(.menu)
                    .accessibilityIdentifier("api-key-effort")
                } footer: {
                    Text("Sent over your paired encrypted connection and saved only in \(model.macName)’s Keychain. Never stored on this \(deviceKind).")
                }
                if let problem {
                    Section {
                        Label(problem, systemImage: "exclamationmark.triangle.fill")
                            .foregroundStyle(.red).font(.subheadline)
                    }
                }
            }
            .navigationTitle("API Key")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { apiKey = ""; dismiss() }.disabled(saving)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Save") { save() }.disabled(!canSave).accessibilityIdentifier("api-key-save")
                }
            }
            .onChange(of: provider) { old, next in
                let trimmed = modelName.trimmingCharacters(in: .whitespacesAndNewlines)
                if trimmed.isEmpty || trimmed == Self.suggestedModel(for: old) {
                    modelName = Self.suggestedModel(for: next)
                }
            }
            .interactiveDismissDisabled(saving)
        }
    }

    private func save() {
        guard canSave else { return }
        saving = true; problem = nil
        let keyToSend = apiKey
        Task {
            defer { saving = false }
            let ok = await model.saveAIApiKey(provider: provider, model: modelName, apiKey: keyToSend, reasoningEffort: reasoningEffort)
            if ok {
                apiKey = ""
                dismiss()
            } else {
                problem = model.refusal ?? "Couldn't save the API key. Try again."
            }
        }
    }
}
