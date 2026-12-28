import SwiftUI
import AppKit
import UniformTypeIdentifiers
import CounterpartKit
#if canImport(ControlKit)
import ControlKit
#endif

// The Counterpart window (screens/mac-main.jpg): a sidebar of projects by what they need, the project's model full
// height on the dark stage with glass over it, a toolbar of the Mac's own tools, and an inspector. Every word about a
// project comes from ObjectWords.

struct MainWindow: View {
    @ObservedObject var model: ObjectsModel
    /// The AI choice, for what the start page says is still missing (#827).
    @ObservedObject var ai: ModelAccessModel = AppModels.modelAccess
    private let opened = OpenedFiles.shared
    @ObservedObject private var localNetwork = AppModels.localNetwork
    @State private var inspector = true
    @State private var deleting: Project?
    @State private var stopping: Project?
    @State private var newProject: NewProjectDraft?
    @State private var printing: Project?
    @State private var editorError: String?
    /// An opened file New Project can't use, named (`ObjectsModel.refusal`).
    @State private var openRefusal: String?
    /// "Opened in Blender", for a moment.
    @State private var editorNote: String?
    @State private var showingWhatsNew = false

    var body: some View {
        NavigationSplitView {
            Sidebar(model: model, deleting: $deleting, stopping: $stopping)
        } detail: {
            detail
                .safeAreaInset(edge: .top, spacing: 0) {
                    if localNetwork.denied {
                        LocalNetworkNotice()
                            .padding(.horizontal, 16).padding(.vertical, 10)
                            .background(.bar)
                    }
                }
                .toolbar { toolbar }
                .inspector(isPresented: Binding(get: { inspector && newProject == nil }, set: { inspector = $0 })) {
                    Group {
                        if let object = model.selected { InspectorView(object: object, model: model, print: { printing = model.objects.first { $0.id == object.id } }).id(object.id) }
                        else { Color.clear }
                    }
                    .inspectorColumnWidth(min: 280, ideal: 320)
                }
        }
        .frame(minWidth: 900, minHeight: 600)
        .tint(.filament)
        // Read the companion only while the window can be seen: hidden, minimized or covered, it stops.
        .onWindowVisibilityChange { visible in
            model.setVisible(visible)
            if !visible { ModelStage.releaseCachedModels() }
        }
        .onDisappear { model.setVisible(false); ModelStage.releaseCachedModels() }
        .onReceive(NotificationCenter.default.publisher(for: NSWindow.didBecomeKeyNotification)) { _ in model.wake() }
        .dropDestination(for: URL.self) { urls, _ in
            guard newProject == nil, let draft = NewProjectDraft.from(urls) else { return false }
            startNewProject(draft)
            return true
        }
        .modifier(OpenedFilesHandler(opened: opened, composing: newProject != nil, refusal: $openRefusal) { startNewProject($0) })
        .onChange(of: model.selection) { _, selection in if selection != nil { newProject = nil } }
        .onChange(of: newProject) { _, draft in model.composing = draft != nil }
        // A project's "Make something else from this scan": New, holding that scan (design §3.3).
        .onChange(of: model.makingFromScan) { _, source in
            guard let source else { return }
            model.makingFromScan = nil
            startNewProject(NewProjectDraft(seed: source))
        }
        .onAppear {
            #if DEBUG
            if DesignFixtures.assets != nil, DesignFixtures.screen == "new" { startNewProject(NewProjectDraft()) }
            if DesignFixtures.assets != nil, DesignFixtures.screen == "print" {
                Task { try? await Task.sleep(for: .seconds(2)); printing = model.selected }
            }
            if let id = DesignFixtures.realProject {
                Task {
                    try? await Task.sleep(for: .seconds(2))
                    model.selection = id
                    if DesignFixtures.realScreen == "print" { printing = model.selected }
                }
            }
            #endif
        }
        .sheet(item: $printing) { object in PrintSheet(opened: object, model: model) }
        .sheet(isPresented: $showingWhatsNew) { MacWhatsNewSheet() }
        .onReceive(NotificationCenter.default.publisher(for: MacWhatsNew.openRequest)) { _ in showingWhatsNew = true }
        .confirmationDialog(deleting.map { "Delete “\($0.words.title)”?" } ?? "Delete?",
                            isPresented: Binding(get: { deleting != nil }, set: { if !$0 { deleting = nil } }),
                            titleVisibility: .visible, presenting: deleting) { object in
            Button("Delete", role: .destructive) { Task { await model.delete(object.id) } }
            Button("Cancel", role: .cancel) {}
        } message: { object in
            Text(object.state == .touchingUp
                 ? "Its active pass will be stopped, and its scan, photos and model are removed from this Mac. This can’t be undone."
                 : "Its scan, photos and model are removed from this Mac. This can’t be undone.")
        }
        .modifier(StopPrintDialog(stopping: $stopping, model: model))
        .overlay(alignment: .top) {
            if let editorNote {
                Label(editorNote, systemImage: "checkmark.circle.fill").font(.callout.weight(.medium))
                    .padding(.horizontal, 14).padding(.vertical, 8).glassEffect(.regular, in: .capsule).padding(.top, 12)
                    .transition(.opacity)
            }
        }
        .alert("Couldn’t Open the Model", isPresented: Binding(get: { editorError != nil }, set: { if !$0 { editorError = nil } })) {
            Button("OK", role: .cancel) { editorError = nil }
        } message: { Text(editorError ?? "") }
        .focusedSceneValue(\.newProjectAction) { startNewProject(NewProjectDraft()) }
    }

    /// The detail becomes New Project; choosing a project in the sidebar (or Cancel) leaves it.
    private func startNewProject(_ draft: NewProjectDraft) {
        model.composing = true
        model.selection = nil
        newProject = draft
    }

    @ViewBuilder private var detail: some View {
        if let draft = newProject {
            NewProjectPane(model: model, draft: draft) {
                newProject = nil
                if model.selection == nil { model.selection = model.ordered.first?.id }
            }
            .id(draft.id)
        } else {
            projectDetail
        }
    }

    @ViewBuilder private var projectDetail: some View {
        switch model.availability {
        case .loading where model.objects.isEmpty:
            ProgressView().controlSize(.small).frame(maxWidth: .infinity, maxHeight: .infinity)
                .navigationTitle("Counterpart")
        case .notSetUp:
            // Only a companion from before #827 refuses projects with no printer; this one lists them regardless.
            VStack(spacing: 16) {
                QuietMessage(title: "Add Your Printer", text: "In Settings › Printers, add your printer. Printing published models needs no AI.")
                    .frame(maxHeight: 260)
                Button("Add a Printer…") { SettingsTab.open(.printers) }.buttonStyle(.glassProminent)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .navigationTitle("Counterpart")
        // A project already shown stays, with one line that the companion isn't answering (board X100); the whole page
        // says so only when there is nothing to show.
        case .notRunning where model.selected == nil:
            QuietMessage(title: "Not Running", text: "Counterpart couldn’t start in the background.")
                .navigationTitle("Counterpart")
        default:
            if let object = model.selected {
                ProjectDetail(object: object, model: model, print: { printing = model.objects.first { $0.id == object.id } }).id(object.id)
            } else {
                ScrollView {
                    VStack(alignment: .leading, spacing: 24) {
                        Text(model.objects.isEmpty ? "Your next project starts here" : "Choose a project, or make something new").font(.largeTitle.bold())
                        SetupNeedsView(lines: setupNeeds)
                        StarterProjectsView { starter in try await model.addStarter(starter) }
                        Button("New Project", systemImage: "plus") { startNewProject(NewProjectDraft()) }.buttonStyle(.glassProminent)
                    }.padding(32).frame(maxWidth: 820)
                }.navigationTitle("Projects")
                .task { if ai.snapshot == nil { await ai.refresh() } }
            }
        }
    }

    /// #827: what this Mac still needs, each with its next step; nothing while the companion hasn't said.
    private var setupNeeds: [SetupNeeds.Line] {
        let ai: Bool? = self.ai.snapshot.map { $0.choice != .none }
        return SetupNeeds.lines(printers: model.printerCatalog?.destinations.count, aiChosen: ai)
    }

    @ToolbarContentBuilder private var toolbar: some ToolbarContent {
        let model3D = model.selected?.modelURL
        ToolbarItemGroup {
            Button { open(.blender) } label: { Label("Open in Blender", systemImage: "cube") }
                .help("Open in Blender").disabled(model3D == nil)
            Menu {
                Button("Bambu Studio") { open(.bambu) }
                Button("OrcaSlicer") { open(.orca) }
                Divider()
                Button("Choose Another App…") { open(.other) }
            } label: { Label("Open in Slicer", systemImage: "slider.horizontal.3") }
                .help("Open in Slicer").disabled(model3D == nil)
            Button { showInFinder() } label: { Label("Show in Finder", systemImage: "folder") }
                .help("Show in Finder").disabled(model.selected == nil)
        }
        ToolbarSpacer(.fixed)
        ToolbarItem {
            Button { startNewProject(NewProjectDraft()) } label: { Label("New Project", systemImage: "plus") }.help("New Project")
        }
        ToolbarItem {
            Button { inspector.toggle() } label: { Label("Inspector", systemImage: "sidebar.trailing") }.help("Inspector")
        }
    }

    private func showInFinder() {
        guard let object = model.selected else { return }
        guard let target = object.modelURL ?? object.scanURL ?? object.folderURL else { return }
        NSWorkspace.shared.activateFileViewerSelecting([target])
    }

    private func open(_ editor: ModelEditor) {
        guard let object = model.selected else { return }
        if editor == .blender {
            // Blender imports STL: a multi-colour design opens its merged mesh, and a
            // published 3MF (which has none) says so instead of sending Blender a 3MF.
            guard let source = object.blenderModelURL else {
                if object.modelURL != nil { editorError = "Blender can’t open this 3MF. Open it in a slicer instead, or use Show in Finder." }
                return
            }
            Task {
                switch await ModelEditor.openInBlender(source) {
                case .success(let note):
                    withAnimation { editorNote = note }
                    try? await Task.sleep(for: .seconds(2.5))
                    withAnimation { editorNote = nil }
                case .failure(let problem): editorError = problem.text
                }
            }
            return
        }
        guard let source = object.modelURL else { return }
        if let problem = ModelEditor.open(source, in: editor) { editorError = problem }
    }
}

// MARK: - The sidebar

private struct Sidebar: View {
    @ObservedObject var model: ObjectsModel
    @Binding var deleting: Project?
    @Binding var stopping: Project?
    @State private var shownPrinter: PrinterDestination?
    @State private var openedStarter: StarterProject?
    @State private var showArchived = false
    @State private var query = ""

    private func rows(_ objects: [Project]) -> some View {
        ForEach(objects) { object in
            ProjectRow(object: object, selected: model.selection == object.id)
                .searchReason(model.searchReason(object, query: query), indent: 46)
                .tag(object.id)
                .contextMenu {
                    if object.words.printRunning && model.capabilities?.printControl == true {
                        let capabilities = model.printer(for: object)?.capabilities
                        // One command at a time, as on the project page: a second would be dropped while the first runs.
                        Group {
                            // The project is shown first, so a refusal appears where the person is looking.
                            if object.print?.live?.state == "paused" {
                                if capabilities?.resume ?? true {
                                    Button("Resume Print") { model.selection = object.id; Task { await model.control(object.id, .resume) } }
                                }
                            } else if capabilities?.pause ?? true {
                                Button("Pause Print") { model.selection = object.id; Task { await model.control(object.id, .pause) } }
                            }
                            if capabilities?.cancel ?? true { Button("Stop Print…", role: .destructive) { model.selection = object.id; stopping = object } }
                        }
                        .disabled(model.working.contains(object.id))
                        Divider()
                    }
                    if object.state == .touchingUp {
                        Button("Cancel Pass", role: .destructive) { model.selection = object.id; Task { await model.cancelPass(object.id) } }
                            .disabled(model.working.contains(object.id))
                        Divider()
                    }
                    if model.capabilities?.projectSettings == true { ProjectStatusMenu(object: object, model: model) }
                    Button("Show in Finder") { if let folder = object.folderURL { NSWorkspace.shared.activateFileViewerSelecting([folder]) } }
                        .disabled(object.folderURL == nil)
                    Divider()
                    Button("Delete…", role: .destructive) { deleting = object }
                        .disabled(model.working.contains(object.id) || object.state == .printing)
                }
        }
    }

    var body: some View {
        let search = model.groups(matching: query)
        List(selection: $model.selection) {
            // A search never hides projects silently: the sidebar says how many it leaves out, with the way back.
            if search.hidden > 0 {
                Section {
                    HStack(spacing: 6) {
                        Text(search.groups.isEmpty ? "No projects match “\(query)”"
                             : "\(model.objects.count - search.hidden) of \(model.objects.count) projects match “\(query)”")
                            .font(.caption).foregroundStyle(.secondary).lineLimit(2)
                        Spacer(minLength: 4)
                        Button("Show All") { query = "" }.buttonStyle(.link).font(.caption)
                    }
                    .selectionDisabled()
                }
            }
            ForEach(search.groups, id: \.group) { entry in
                if entry.group == .archived {
                    // Search opens matching archived projects without changing their saved visibility.
                    Section(isExpanded: Binding(get: { showArchived || !query.isEmpty }, set: { showArchived = $0 })) { rows(entry.objects) } header: { Text(entry.group.title) }
                } else {
                    Section(entry.group.title) { rows(entry.objects) }
                }
            }
            if !search.starters.isEmpty {
                Section("Start with These") {
                    ForEach(search.starters) { starter in
                        Button { openedStarter = starter } label: { StarterRow(starter) }
                            .buttonStyle(.plain)
                            .selectionDisabled()
                            .help("Open \(starter.title)")
                            .accessibilityIdentifier("sidebar-starter-\(starter.id)")
                    }
                }
            }
            if let printers = model.printerCatalog?.destinations, !printers.isEmpty {
                Section {
                    ForEach(printers) { printer in
                        Button { shownPrinter = printer } label: {
                            Label {
                                VStack(alignment: .leading, spacing: 2) {
                                    HStack { Text(model.sidebarPrinterStatus(printer)).fixedSize(horizontal: false, vertical: true); Spacer(); ReadyDot(state: printer.displayState) }
                                    if printer.state == "offline" || printer.capabilities?.update != nil {
                                        Label("Needs attention", systemImage: "exclamationmark.circle.fill").font(.caption).foregroundStyle(.red)
                                    }
                                }
                            } icon: { Image(systemName: printer.mcpName == "bambu-printer-mcp" ? "printer.fill" : "printer").foregroundStyle(.blue) }
                        }
                        .buttonStyle(.plain)
                        .selectionDisabled()
                        .help("Open \(printer.name)")
                    }
                } header: {
                    HStack {
                        Text("Printers")
                        if model.printerProblems > 0 {
                            Text("\(model.printerProblems)").foregroundStyle(.white).padding(.horizontal, 5).background(.red, in: .capsule)
                                .accessibilityLabel("\(model.printerProblems) \(model.printerProblems == 1 ? "needs" : "need") attention")
                        }
                    }
                }
            }
        }
        // In the sidebar, above the projects it filters; previously the field sat in the window toolbar,
        // outside the sidebar.
        .searchable(text: $query, placement: .sidebar, prompt: "Projects, printers, notes")
        .listStyle(.sidebar)
        .navigationSplitViewColumnWidth(min: 240, ideal: 260)
        .onDeleteCommand {
            guard let selected = model.selected,
                  !model.working.contains(selected.id),
                  selected.state != .printing else { return }
            deleting = selected
        }
        .safeAreaInset(edge: .bottom) { footer }
        .sheet(item: $openedStarter) { starter in StarterDetail(project: starter) { try await model.addStarter($0) } }
        .sheet(item: $shownPrinter) { printer in
            SidebarPrinter(opened: printer, model: model) { project in
                model.selection = project.id
                shownPrinter = nil
            }
        }
    }

    /// "David's iPhone connected · Claude": who is paired and what does the work. Connected only on evidence of a
    /// recent request; otherwise when it was last heard from.
    private var footer: some View {
        TimelineView(.periodic(from: .now, by: 15)) { context in
            HStack(spacing: 8) {
                let device = model.latestDevice
                let recent = device?.connectedNow(at: context.date) ?? false
                Circle().fill(recent ? Color.okGreen : Color.gray).frame(width: 7).accessibilityHidden(true)
                Group {
                    if let device {
                        if recent { Text("\(device.deviceName) connected") }
                        else if device.lastSeenAt == nil { Text("\(device.deviceName) · not seen yet") }
                        else { Text("\(device.deviceName) · seen \(Date(timeIntervalSince1970: (device.lastSeenAt ?? device.pairedAt) / 1000), format: .relative(presentation: .named))") }
                    } else {
                        Text(model.missingPhoneText)
                    }
                }
                .font(.caption).lineLimit(1)
                Spacer()
                if let ai = model.aiProvider { Text(ai).font(.caption).foregroundStyle(.secondary) }
            }
            .padding(10)
        }
    }
}

/// One sidebar row: the real render, the title and the status line in the state's colour.
struct ProjectRow: View {
    let object: Project
    /// Inside the selected row's accent highlight a state colour would vanish, so the line goes secondary there.
    var selected = false
    var body: some View {
        let words = object.words
        HStack(spacing: 10) {
            ProjectThumbnail(object: object).frame(width: 36, height: 36).clipShape(.rect(cornerRadius: 8))
            VStack(alignment: .leading, spacing: 1) {
                // The name wraps before it is ever cut; the row grows taller instead.
                Text(words.title).font(.body.weight(.medium)).lineLimit(2).fixedSize(horizontal: false, vertical: true)
                Text(words.row).font(.caption).lineLimit(2)
                    .foregroundStyle(selected ? AnyShapeStyle(.secondary) : AnyShapeStyle(words.done ? Color.okGreen : words.stage.tint))
            }
        }
        .padding(.vertical, 2)
        .accessibilityElement(children: .combine)
        .accessibilityValue(words.stage.label)
    }
}

/// The real object first (a photo or scan frame), else its render, else a quiet symbol. Never a fake picture.
struct ProjectThumbnail: View {
    let object: Project
    var body: some View {
        ZStack {
            Color.stageBottom
            if let url = object.thumbnailURL {
                FillImage(url: url, version: object.updatedAtMs)
            } else if object.words.busy {
                ProgressView().controlSize(.small)
            } else {
                Image(systemName: "cube").font(.system(size: 15, weight: .light)).foregroundStyle(.white.opacity(0.4))
            }
        }
        .environment(\.colorScheme, .dark)
    }
}

// MARK: - Opening the model in another app

enum ModelEditor {
    case bambu, orca, blender, other

    struct Problem: Error { let text: String }
    static let blenderId = "org.blenderfoundation.blender"

    /// Open in Blender: never a new Blender per click, and at most one that Counterpart started. The Blender
    /// Counterpart started for editing, while it is open, imports from its inbox; otherwise one starts, watching the
    /// inbox, and later clicks reuse it. Any other Blender (the person's own, or the companion's touch-up Blender
    /// during a pass) is never sent anything: this one is then its own instance. The copy keeps the project's own
    /// file untouched.
    @MainActor static func openInBlender(_ source: URL) async -> Result<String, Problem> {
        let workspace = NSWorkspace.shared
        guard let application = workspace.urlForApplication(withBundleIdentifier: blenderId) else {
            return .failure(Problem(text: "Blender isn’t on this Mac. Install it, or choose a slicer."))
        }
        guard let copy = try? editorCopy(source) else { return .failure(Problem(text: "The model couldn’t be copied for Blender.")) }
        let running = NSRunningApplication.runningApplications(withBundleIdentifier: blenderId).filter { !$0.isTerminated }
        // No await from here until `launching` is set, so a second click can't start a second Blender.
        do {
            if let ours = ownBlender() {
                try BlenderBridge.drop(copy)
                ours.activate()
                return .success("Opened in Blender")
            }
            if launching {
                try BlenderBridge.drop(copy) // the Blender starting now imports it once it is up
                return .success("Opening in Blender…")
            }
            BlenderBridge.clear()
            try BlenderBridge.drop(copy)
        } catch {
            return .failure(Problem(text: "The model couldn’t be copied for Blender."))
        }
        launching = true
        defer { launching = false }
        let configuration = NSWorkspace.OpenConfiguration()
        configuration.createsNewApplicationInstance = !running.isEmpty
        configuration.arguments = ["--python-expr", BlenderBridge.watcher, "--", BlenderBridge.inbox.path]
        do {
            started = try await workspace.openApplication(at: application, configuration: configuration)
            return .success("Opened in Blender")
        } catch {
            return .failure(Problem(text: "Blender didn’t open. Try again, or open the model from Show in Finder."))
        }
    }

    /// The Blender this Mac started, while it runs: its inbox heartbeat, or the launch itself until that begins.
    @MainActor private static func ownBlender() -> NSRunningApplication? {
        if let pid = BlenderBridge.listeningPid(), let app = NSRunningApplication(processIdentifier: pid), !app.isTerminated,
           app.bundleIdentifier == blenderId { return app }
        return started.flatMap { $0.isTerminated ? nil : $0 }
    }
    @MainActor private static var started: NSRunningApplication?
    /// A launch in flight.
    @MainActor private static var launching = false

    /// A copy of the model, so another app's edits never change the project.
    static func editorCopy(_ source: URL) throws -> URL {
        let root = try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
            .appendingPathComponent("Scan to Make/Editor Copies", isDirectory: true)
            .appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        let copy = root.appendingPathComponent(source.lastPathComponent)
        try FileManager.default.copyItem(at: source, to: copy)
        return copy
    }

    /// Opens a copy of the STL in a slicer (Blender has `openInBlender`). Returns a sentence on failure.
    @MainActor static func open(_ source: URL, in editor: ModelEditor) -> String? {
        let workspace = NSWorkspace.shared
        let application: URL?
        switch editor {
        case .bambu: application = workspace.urlForApplication(withBundleIdentifier: "com.bambulab.bambu-studio")
        case .orca: application = workspace.urlForApplication(withBundleIdentifier: "com.orcaslicer.OrcaSlicer")
            ?? workspace.urlForApplication(withBundleIdentifier: "com.softfever3d.orca-slicer")
        case .blender: application = workspace.urlForApplication(withBundleIdentifier: blenderId)
        case .other:
            let panel = NSOpenPanel()
            panel.allowedContentTypes = [.applicationBundle]
            panel.directoryURL = URL(fileURLWithPath: "/Applications")
            panel.prompt = "Choose App"
            panel.message = "Choose the slicer to open this model."
            application = panel.runModal() == .OK ? panel.url : nil
            if application == nil { return nil }
        }
        guard let application else { return "That app isn’t on this Mac. Install it or choose another one." }
        guard let copy = try? editorCopy(source) else { return "The model couldn’t be copied for the other app." }
        workspace.open([copy], withApplicationAt: application, configuration: NSWorkspace.OpenConfiguration()) { _, _ in }
        return nil
    }
}

/// A file opened with Counterpart, or from File ▸ Open…: the same as dropping it on the window. With New Project
/// already open, the pane takes it as a drop on its drop zone. Files it can't use are named: in the drop zone beside
/// the ones it took, or alone in an alert.
private struct OpenedFilesHandler: ViewModifier {
    let opened: OpenedFiles
    let composing: Bool
    @Binding var refusal: String?
    let start: (NewProjectDraft) -> Void
    func body(content: Content) -> some View {
        content
            .onReceive(opened.arrivals) { waiting in
                guard !waiting.isEmpty, !composing else { return }
                let urls = opened.take()
                guard !urls.isEmpty else { return }
                if let draft = NewProjectDraft.from(urls) { start(draft) } else { refusal = ObjectsModel.refusal(for: urls) }
            }
            .alert("Couldn’t Open That File", isPresented: Binding(get: { refusal != nil }, set: { if !$0 { refusal = nil } })) {
                Button("OK", role: .cancel) { refusal = nil }
            } message: { Text(refusal ?? "") }
    }
}

// MARK: - Menu commands

struct NewProjectActionKey: FocusedValueKey { typealias Value = () -> Void }
extension FocusedValues {
    var newProjectAction: (() -> Void)? {
        get { self[NewProjectActionKey.self] }
        set { self[NewProjectActionKey.self] = newValue }
    }
}

/// Status, set by hand (Done is `works`), and Archive, which hides a project and keeps its status. The sidebar row's
/// context menu, and the status capsule on the project page.
struct ProjectStatusMenu: View {
    let object: Project
    @ObservedObject var model: ObjectsModel
    var body: some View {
        Menu("Status") { ProjectStatusItems(object: object, model: model) }
            .disabled(model.working.contains(object.id))
    }
}

struct ProjectStatusItems: View {
    let object: Project
    @ObservedObject var model: ObjectsModel
    static let statuses: [(value: String, label: String)] = [("not-printed", "Not Printed"), ("printed", "Printed"), ("works", "Done"),
                                                              ("needs-changes", "Needs Changes")]
    var body: some View {
        let current = model.extras[object.id]?.status ?? (object.words.done ? "works" : nil)
        let archived = model.extras[object.id]?.archived == true
        ForEach(Self.statuses, id: \.value) { status in
            Button { Task { await model.setStatus(status.value, for: object.id) } } label: {
                if current == status.value { Label(status.label, systemImage: "checkmark") } else { Text(status.label) }
            }
        }
        Divider()
        if archived {
            Button("Unarchive") { Task { await model.setArchived(false, for: object.id) } }
        } else {
            Button("Archive (Hide from Sidebar)") { Task { await model.setArchived(true, for: object.id) } }
        }
    }
}

/// Stop… from the sidebar asks first, as the project page does.
private struct StopPrintDialog: ViewModifier {
    @Binding var stopping: Project?
    let model: ObjectsModel
    func body(content: Content) -> some View {
        content.confirmationDialog("Stop the print?", isPresented: Binding(get: { stopping != nil }, set: { if !$0 { stopping = nil } }),
                                   titleVisibility: .visible, presenting: stopping) { object in
            Button("Stop Printing", role: .destructive) { Task { await model.control(object.id, .cancel) } }
                .disabled(model.working.contains(object.id))
            Button("Keep Printing", role: .cancel) {}
        }
    }
}

/// The selected printer's status and projects, using only the companion's structured catalog.
private struct SidebarPrinter: View {
    @Environment(\.dismiss) private var dismiss
    let opened: PrinterDestination
    @ObservedObject var model: ObjectsModel
    let openProject: (Project) -> Void
    private var printer: PrinterDestination? { model.printerCatalog?.destination(for: opened.id) }

    var body: some View {
        VStack(alignment: .leading, spacing: 20) {
            HStack {
                Label(printer?.name ?? opened.name, systemImage: "printer").font(.title2.bold())
                Spacer()
                Button("Done") { dismiss() }.keyboardShortcut(.cancelAction)
            }
            if let printer {
                ScrollView {
                    VStack(alignment: .leading, spacing: 16) {
                        HStack { ReadyDot(state: printer.displayState); Text(PrinterReadiness.label(printer.displayState)) }
                        if let address = printer.address { LabeledContent("Address", value: address) }
                        MacPrinterSpoolsSection(
                            printer: printer,
                            socketPath: ModelAccessModel.socketPath(for: Installation(bundle: .main)),
                            inUse: model.activeFilamentSlot(forPrinter: printer.id),
                            initiallyExpanded: true
                        )
                        let projects = model.projects(forPrinter: printer.id)
                        if projects.isEmpty {
                            Text("No projects have printed on this printer yet.").foregroundStyle(.secondary)
                        } else {
                            Text("Projects").font(.headline)
                            VStack(alignment: .leading, spacing: 12) {
                                ForEach(projects) { project in
                                    Button { openProject(project) } label: {
                                        HStack {
                                            Text(project.words.title)
                                            Spacer()
                                            Text(project.words.status).foregroundStyle(.secondary)
                                            Image(systemName: "chevron.right")
                                        }
                                        .contentShape(Rectangle())
                                    }.buttonStyle(.plain)
                                }
                            }
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
            } else {
                Text("This printer is no longer available.").foregroundStyle(.secondary)
            }
        }
        .padding(24).frame(width: 520, height: 420)
    }
}

/// #827: the start page's "still to do on this Mac" rows: what's missing, in the setup page's words, and the button
/// that opens the Settings tab where it's done. Starters and New Project stay usable beside them.
struct SetupNeedsView: View {
    let lines: [SetupNeeds.Line]
    var body: some View {
        if !lines.isEmpty {
            VStack(alignment: .leading, spacing: 12) {
                ForEach(lines) { line in
                    HStack(alignment: .center, spacing: 12) {
                        Image(systemName: line.place == .printers ? "printer" : "sparkles").font(.title3).foregroundStyle(Color.filament)
                            .frame(width: 36, height: 36).glassEffect(.regular, in: .rect(cornerRadius: 10))
                        VStack(alignment: .leading, spacing: 2) {
                            Text(line.title).font(.headline)
                            Text(line.text).font(.subheadline).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                        }
                        Spacer(minLength: 12)
                        Button(line.action) { SettingsTab.open(line.place == .printers ? .printers : .ai) }
                            .buttonStyle(.glass)
                            .accessibilityIdentifier("setup-\(line.place == .printers ? "printer" : "ai")")
                    }
                }
            }
            .padding(16)
            .glassEffect(.regular, in: .rect(cornerRadius: 18))
        }
    }
}
