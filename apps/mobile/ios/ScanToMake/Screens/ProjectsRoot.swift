import SwiftUI
import CounterpartKit

/// The app once a Mac is paired: Home and a project on iPhone (and Duo folded); a sidebar and the project side by
/// side on iPad and Duo unfolded. New, Print and search have keyboard shortcuts.
struct ProjectsRoot: View {
    @Environment(AppModel.self) private var app
    @Environment(\.scenePhase) private var scenePhase
    @Bindable var store: ProjectsStore
    let pairingKey: Int
    @Environment(\.horizontalSizeClass) private var width
    /// The open project, the column a collapsed split shows and the one sheet that may be up: one value, whose
    /// transitions are unit-tested in CounterpartKit (`ProjectsNavigationTests`). Views say what happened.
    @State private var nav = ProjectsNavigation()
    /// A sheet of the iPhone and iPad app's own, up only while `nav` has none.
    @State private var extra: ExtraSheet?
    /// The page Printers opens on, for the next time it is presented.
    @State private var printersPage: PrinterLink?
    /// A plate Print Together just made from Home: its print sheet says so.
    @State private var madePlate: String?
    @Environment(\.projectBarEdge) private var barEdge
    @Environment(\.dynamicTypeSize) private var typeSize
    // One search field across the two presentations. Recreating it on resize discarded the query,
    // the insertion point and the keyboard along with the old list.
    @State private var query = ""
    @State private var showArchived = false
    @FocusState private var searching: Bool
    @State private var reference = ProjectReference()
    private var comparing: String? {
        width == .regular && barEdge != nil && nav.detail?.page == .project ? nav.project : nil
    }

    var body: some View {
        TabView(selection: $nav.destination) {
            Tab(WorkspaceDestination.projects.title, systemImage: WorkspaceDestination.projects.symbol, value: WorkspaceDestination.projects) {
                split
            }
            Tab(WorkspaceDestination.printers.title, systemImage: WorkspaceDestination.printers.symbol, value: WorkspaceDestination.printers) {
                PrintersView(store: store, opening: printersPage, isTab: true, isActive: nav.destination == .printers && shown == nil)
            }
            .badge(store.printerProblems)
            Tab(WorkspaceDestination.materials.title, systemImage: WorkspaceDestination.materials.symbol, value: WorkspaceDestination.materials) {
                MaterialsTabView(store: store, isActive: nav.destination == .materials && shown == nil)
            }
            Tab(WorkspaceDestination.settings.title, systemImage: WorkspaceDestination.settings.symbol, value: WorkspaceDestination.settings) {
                SettingsView(store: store, isTab: true)
            }
        }
        .tabViewStyle(.tabBarOnly)
        .preferredColorScheme(.dark)
        .onChange(of: nav.destination, initial: true) { _, next in
            app.activeDestination = next
            if next != .printers { printersPage = nil }
        }
        // One sheet at a time. A route's sheet takes the place of Settings or Printers, never of New or Print
        // (`ProjectsNavigation.apply`).
        .sheet(item: Binding(get: { shown }, set: { if $0 == nil { dismissSheet() } })) { shown in
            switch shown {
            case .extra(.whatsNew): WhatsNewView(store: store) { dismissSheet() }.presentationSizing(.page)
            case .extra(.printTogether(let plan)):
                PrintTogetherView(plan: plan, store: store) { created in
                    dismissSheet()
                    if let created { madePlate = created.id; nav.open(created.id); nav.present(.print(created.id)) }
                }
                .presentationSizing(.page)
            case .app(let presented): switch presented.sheet {
            case .new(let job):
                NewObjectView(store: store, job: job.flatMap(NewProjectJob.init(rawValue:))) { project in
                    nav.dismissSheet()
                    nav.open(project.id)
                }
                .presentationDetents([.large])
                // The system's page size on the iPad (and the Mac): room for the question after a scan and its three
                // answers, not a small card over a dimmed Home (U5). The iPhone keeps its full-height sheet.
                .presentationSizing(.page)
            case .newFromScan(let id):
                // "Make something else from this scan" (design §3.3): New holding that project's scan, asking first what it becomes.
                NewObjectView(store: store, reusing: store.project(id)) { project in
                    nav.dismissSheet()
                    nav.open(project.id)
                }
                .presentationDetents([.large])
                .presentationSizing(.page)
            case .print(let id): PrintSheet(store: store, projectId: id, createdPlate: madePlate == id)
            case .settings: SettingsView(store: store)
            // It has a navigation stack of its own: inside another, its pages opened in the wrong one.
            case .printers: PrintersView(store: store, opening: printersPage)
            } }
        }
        // A page under a sheet stays "appeared"; its notifications show while the sheet is up (F7).
        .onChange(of: shown != nil, initial: true) { _, up in app.sheetUp = up }
        .task(id: pairingKey) {
            store.reset()
            HandheldCapture.previewIfAsked()
            store.canScan = await store.mac.canScan()
            #if DEBUG
            // The screenshot comparisons show a LiDAR iPhone, as the mockups do; the Simulator has no LiDAR.
            if Fixtures.folder != nil { store.canScan = true }
            #endif
            await store.loadPrinters()
        }
        .task(id: "\(pairingKey)#\(scenePhase)") {
            guard scenePhase == .active else { return }
            // Events received while suspended are intentionally skipped; refresh once when returning.
            await store.load()
            await store.follow()
        }
        // What the Mac can do may have changed with an update there: its new features show on coming back, not on the next
        // launch. Beside the task above, which should wait for nothing more.
        .task(id: "\(pairingKey)#\(scenePhase)#capabilities") {
            guard scenePhase == .active else { return }
            await store.loadCapabilities()
        }
        #if DEBUG
        .task { if app.debugSettings != nil { nav.selectDestination(.settings) } }
        #endif
        .onChange(of: app.route, initial: true) { _, route in
            guard let route else { return }
            app.route = nil
            // What's New gives way to a notification or link. A plate being put together keeps its sheet, as New and Print
            // do: the page behind it still changes.
            if extra == .whatsNew { extra = nil }
            nav.apply(route)
            if extra != nil { nav.dismissSheet() }
        }
        .onChange(of: app.requestedDestination, initial: true) { _, target in
            guard let target else { return }
            app.requestedDestination = nil
            if extra == .whatsNew { extra = nil }
            nav.selectDestination(target)
        }
        .onChange(of: app.jump, initial: true) { _, jump in
            guard let jump else { return }
            app.jump = nil
            open(jump)
        }
        .task(id: mayShowNews) {
            guard mayShowNews else { return }
            // A notification that opened the app brings its own screen moments later.
            try? await Task.sleep(for: .seconds(1))
            guard !Task.isCancelled, mayShowNews else { return }
            app.whatsNewDue = false
            WhatsNew.markSeen()
            extra = .whatsNew
        }
        .onChange(of: nav.project) { searching = false }
        .onChange(of: nav.column) {
            // The system Back button in the collapsed split returns to Home. Do not resurrect that
            // project when the window expands again (Duo unfold or iPad multitasking).
            nav.columnChanged(compact: width == .compact)
        }
    }

    /// Only over the project list at rest: never over a sheet (a scan is one), another tab, a project or its print's question, or typing.
    private var mayShowNews: Bool {
        app.whatsNewDue && scenePhase == .active && nav.destination == .projects && shown == nil && nav.project == nil && app.route == nil && !app.showPairing && !searching
    }

    /// The one sheet that is up.
    private var shown: ShownSheet? { nav.presented.map(ShownSheet.app) ?? extra.map(ShownSheet.extra) }
    private func dismissSheet() {
        if nav.presented != nil { nav.dismissSheet() } else { extra = nil }
        printersPage = nil
    }
    private func present(_ sheet: ProjectsNavigation.Sheet) { extra = nil; nav.present(sheet) }

    private func open(_ jump: AppJump) {
        switch jump {
        case .filamentLibrary: nav.selectDestination(.materials)
        case .printers: nav.selectDestination(.printers)
        case .printTogether: nav.selectDestination(.projects); printTogether()
        }
    }

    private var offersTogether: Bool { MobilePlatePlan.isOffered(capabilities: store.macCapabilities, projects: store.projects, catalog: store.catalog) }
    private func printTogether() {
        guard let printer = MobilePlatePlan.startingPrinter(store.catalog, preferred: store.savedDefaultPrinter) else { return }
        nav.dismissSheet()
        extra = .printTogether(MobilePlatePlan(printer: printer, library: store.projects))
    }

    private func newProject(_ job: NewProjectJob?) { nav.present(.new(job: job?.rawValue)) }

    @ToolbarContentBuilder private var railButtons: some ToolbarContent {
        EmptyView()
    }

    /// One split and one detail stack survive every size-class change. Only the leading column's
    /// presentation changes: Home's cards in compact width, grouped rows at regular width.
    private var split: some View {
        NavigationSplitView(preferredCompactColumn: Binding(
            get: { nav.column == .detail ? NavigationSplitViewColumn.detail : .sidebar },
            set: { nav.show($0 == .detail ? .detail : .sidebar) })) {
            browser
        } detail: {
            // Invariant: the only value this stack ever pushes is `printing:<open project id>`. `nav.path` is derived
            // from `nav.detail`, and its setter ignores anything else.
            NavigationStack(path: $nav.path) {
                Group {
                    if let selected = nav.project { projectPage(selected, close: { nav.close() }) }
                    else {
                        StartPane(hasProjects: !store.projects.isEmpty, unavailableMessage: store.starterUnavailableMessage,
                                  newProject: newProject, addStarter: addStarter)
                    }
                }
                .toolbar { railButtons }
                .navigationDestination(for: String.self) { id in page(id, close: { nav.close() }).toolbar { railButtons } }
            }
            // A new project gets a new stack, built with the path set beside the selection (a Live Activity or print
            // notification opens Printing on top of its project). With only the root keyed, the iPad dropped that push.
            .id(nav.project)
            // Hide the bottom tab bar on compact iPhone pushed project pages so the composer and Print bar have full room.
            .toolbar(nav.detail != nil && width == .compact ? .hidden : .visible, for: .tabBar)
        }
        .environment(\.projectReference, comparing != nil ? reference : nil)
        .onChange(of: comparing) { _, project in
            if let item = reference.item, item.projectID != project { reference.remove(instance: item.instance) }
        }
    }

    private var browser: some View {
        let projects = store.projects
        let matches = query.isEmpty ? projects : projects.filter {
            $0.matchesSearch(query, additional: [store.printerName($0) ?? ""])
        }
        return VStack(spacing: 0) {
            if width == .regular && !typeSize.isAccessibilitySize { ProjectsStatus(store: store, compact: barEdge != nil) }
            ProjectSearchBar(query: $query, searching: $searching, matched: matches.count, total: projects.count,
                             compact: barEdge != nil)
                .overlay(alignment: .bottom) { FoldLight(rulerOnly: true).frame(height: 10) }
            if width == .regular {
                // A list can clear its own selection during collapse. Only Back or Close leaves the project.
                SidebarList(store: store, selection: Binding(get: { nav.project }, set: { nav.select($0) }),
                            newProject: { newProject(nil) }, addStarter: addStarter,
                            openPrinters: { nav.selectDestination(.printers) }, openSettings: { nav.selectDestination(.settings) },
                            showsToolbarButtons: barEdge == nil, query: query, searching: searching,
                            showArchived: $showArchived, matches: matches, printTogether: offersTogether ? printTogether : nil)
            } else {
                HomeView(store: store, openProject: { value in
                    if let id = Page.printingId(value) { nav.openPrinting(id) }
                    else { nav.open(value) }
                }, newProject: newProject, openPrinters: { nav.selectDestination(.printers) }, openSettings: { nav.selectDestination(.settings) },
                         query: query, showArchived: $showArchived, searched: matches, printTogether: offersTogether ? printTogether : nil)
            }
        }
        .background { Button("Search") { searching = true }.keyboardShortcut("f", modifiers: .command).hidden() }
        .background(Color.black)
    }

    /// A starter becomes a project on the Mac, which then opens.
    private func addStarter(_ starter: StarterProject) async throws {
        let ticket = store.startRequest()
        let project = try await store.mac.client.addStarter(starter)
        store.replace(project, ticket: ticket)
        nav.open(project.id)
    }

    private func projectPage(_ id: String, close: @escaping () -> Void) -> some View {
        ProjectView(store: store, id: id, close: close, openPrint: { nav.present(.print($0)) },
                    openPrinting: { nav.openPrinting($0) }, makeFromScan: { nav.present(.newFromScan($0)) },
                    openProject: { nav.open($0) })
    }

    /// A pushed page: a project, or a print's Printing screen.
    @ViewBuilder private func page(_ value: String, close: @escaping () -> Void) -> some View {
        if let id = Page.printingId(value) { PrintingView(store: store, id: id, openProject: { nav.open($0) }) } else { projectPage(value, close: close) }
    }
}

/// Navigation values are strings: a project id, or `printing:<id>` for its Printing screen (`ProjectsNavigation`).
enum Page {
    static func printing(_ id: String) -> String { ProjectsNavigation.printingValue(id) }
    static func printingId(_ value: String) -> String? { ProjectsNavigation.printingProject(value) }
}

struct IdentifiedProject: Identifiable { let id: String }

/// The sheets only this app has. The rest, and every rule about them, are CounterpartKit's `ProjectsNavigation`.
private enum ExtraSheet: Equatable {
    case whatsNew, printTogether(MobilePlatePlan)
    static func == (a: Self, b: Self) -> Bool { a.id == b.id }
    var id: String { switch self { case .whatsNew: "whats-new"; case .printTogether: "print-together" } }
}
private enum ShownSheet: Identifiable {
    case app(ProjectsNavigation.Presented), extra(ExtraSheet)
    var id: String { switch self { case .app(let presented): "app-\(presented.id)"; case .extra(let sheet): sheet.id } }
}

/// Print Together from the project list: several finished models on one plate.
struct PrintTogetherLabel: View {
    var body: some View {
        HStack(spacing: 14) {
            Image(systemName: "square.stack.3d.up.fill").font(.title3).foregroundStyle(Color.filament).frame(width: 32)
            VStack(alignment: .leading, spacing: 2) {
                Text("Print Together").font(.headline).foregroundStyle(.white)
                Text("Put several finished models on one plate").font(.caption).foregroundStyle(.secondary)
            }
            Spacer(minLength: 0)
            Image(systemName: "chevron.right").font(.footnote.weight(.semibold)).foregroundStyle(.tertiary)
        }
        .contentShape(.rect)
    }
}

/// Bar placement depends on the window. An open Duo in portrait has horizontal bars.
extension EnvironmentValues {
    var projectBarEdge: HorizontalEdge? {
        if #available(iOS 27.1, *) { return toolbarVerticalEdge }
        return nil
    }
}

/// App actions form a separate group from Share and More on a vertical bar.
struct PrintersAndSettingsButtons: ToolbarContent {
    let store: ProjectsStore
    var separate = false
    let openPrinters: () -> Void
    let openSettings: () -> Void
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.projectBarEdge) private var barEdge

    var body: some ToolbarContent {
        ToolbarItem(placement: .topBarTrailing) {
            // At the largest text size a numeric badge can cover the entire printer symbol.
            // Keep the alert on the icon, and the exact count in the spoken button name.
            if barEdge != nil && typeSize.isAccessibilitySize && store.printerProblems > 0 {
                Button("Printers (\(store.printerProblems))", systemImage: "printer.fill", action: openPrinters)
                    .badge(Text(verbatim: ""))
                    .accessibilityLabel(store.printersLabel)
            } else {
                // The overflow menu uses the title, even if the icon has an accessibility label.
                Button(barEdge == nil ? "Printers" : store.printersLabel, systemImage: "printer.fill", action: openPrinters)
                    .badge(store.printerProblems).accessibilityLabel(store.printersLabel)
            }
        }
        .visibilityPriority(store.printerProblems > 0 ? .high : .automatic)
        if separate { ToolbarSpacer(.fixed, placement: .topBarTrailing) }
        ToolbarItem(placement: .topBarTrailing) {
            Button("Settings", systemImage: "person.crop.circle", action: openSettings)
        }
        .visibilityPriority(barEdge != nil ? .low : .automatic)
    }
}

private struct ProjectsStatus: View {
    let store: ProjectsStore
    var compact = false
    var body: some View {
        Text(store.homeSubtitle).font(.footnote).foregroundStyle(Color(uiColor: .secondaryLabel))
            .frame(maxWidth: .infinity, alignment: .leading).fixedSize(horizontal: false, vertical: true)
            .padding(.horizontal, 16).padding(.vertical, compact ? 3 : 8)
            .accessibilityIdentifier("projects-status")
    }
}

/// The iPad detail with no project selected: what to start with, never an empty "Choose a project".
struct StartPane: View {
    let hasProjects: Bool
    var unavailableMessage: String? = nil
    let newProject: (NewProjectJob?) -> Void
    let addStarter: (StarterProject) async throws -> Void
    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 28) {
                Text(hasProjects ? "Choose a project, or start something new" : "Your next project starts here")
                    .font(.largeTitle.bold())
                StarterProjectsView(unavailableMessage: unavailableMessage, start: addStarter)
                EmptyHome(start: newProject)
            }
            .padding(24).frame(maxWidth: 680, alignment: .leading)
            .frame(maxWidth: .infinity)
        }
        .background(Color.black)
    }
}

/// The iPad and Duo sidebar: Now, Needs you, Ready, Printed, the rest, and the starters (screens/ipad-split.jpg).
struct SidebarList: View {
    @Bindable var store: ProjectsStore
    @Binding var selection: String?
    let newProject: () -> Void
    let addStarter: (StarterProject) async throws -> Void
    let openPrinters: () -> Void
    let openSettings: () -> Void
    /// False on an open Duo, where the same two buttons are in the trailing rail.
    var showsToolbarButtons = true
    let query: String
    let searching: Bool
    @Binding var showArchived: Bool
    let matches: [Project]
    /// Nil where there is nothing to combine, or no printer that can.
    var printTogether: (() -> Void)?
    @Environment(\.projectReference) private var reference
    @State private var openedStarter: StarterProject?
    @State private var confirmingDelete: Project?
    @Environment(\.dynamicTypeSize) private var typeSize

    /// Why a search found this project, when its title doesn't say (U10): under the row, lined up with its title.
    private func reason(_ project: Project) -> SearchSnippet? {
        query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : project.searchSnippet(query, additional: [store.printerName(project) ?? ""])
    }

    /// The projects in these phases, in the order the phases are given (printing before working, as on Home).
    /// Archived projects are only in Archived.
    private func group(_ phases: [ProjectPhase]) -> [Project] {
        // A scan still on this phone needs you (Send to your Mac or Scan again), so it's listed near the top, not
        // under Other where David couldn't find his unicorn.
        let phase = { (p: Project) in store.localScanWords(p) != nil ? ProjectPhase.needsYou : store.words(p).phase }
        let rank = { (p: Project) in phases.firstIndex(of: phase(p)) ?? phases.count }
        return matches.enumerated()
            .filter { !$0.element.isArchived && phases.contains(phase($0.element)) }
            .sorted { (rank($0.element), $0.offset) < (rank($1.element), $1.offset) }
            .map(\.element)
    }
    private var archived: [Project] { matches.filter(\.isArchived) }

    var body: some View {
        List(selection: $selection) {
            // Don't pin a paragraph above the results at accessibility sizes.
            if typeSize.isAccessibilitySize && showsToolbarButtons {
                ProjectsStatus(store: store)
                    .listRowInsets(EdgeInsets()).listRowBackground(Color.clear).selectionDisabled()
            }
            // The away banner is the list's first row, so it scrolls with the projects (#720: pinned above the list, it
            // took about 390 of an iPad Air's 820 landscape points and left four rows; "Mic mount" was in the list, 2 of
            // 7 by the sidebar's search, but below them).
            if let error = store.error ?? (store.away ? CompanionError.unreachable : nil) {
                ConnectionBanner(error: error, line: store.away && !error.needsPairing ? store.awayLine() : nil, pair: store.onPair) {
                    Task { await store.load(); await store.loadPrinters() }
                }
                .listRowBackground(Color.clear).listRowInsets(EdgeInsets(top: 4, leading: 0, bottom: 8, trailing: 0))
                .listRowSeparator(.hidden).selectionDisabled()
            }
            if !searching, query.isEmpty, let reference, let item = reference.item,
               item.projectID == selection, let project = store.project(item.projectID), project.mediaVersionTag == item.version {
                ProjectReferenceRow(project: project, item: item, reference: reference)
                    .listRowInsets(EdgeInsets()).listRowBackground(Color.clear).selectionDisabled()
            }
            section("Now", group([.printing, .preparing, .working, .sending]))
            section("Needs you", group([.needsYou, .failed]))
            if let printTogether, query.isEmpty {
                Button(action: printTogether) { PrintTogetherLabel() }
                    .selectionDisabled().accessibilityIdentifier("home-print-together")
            }
            section("Ready", group([.ready]))
            section("Done", group([.confirmed]))
            section("Printed", group([.printed, .sent]))
            section("Other", group([.draft, .unknown]))
            if typeSize.isAccessibilitySize && !showsToolbarButtons {
                // On Duo a four-line connection summary above the comparison hid every project.
                // The away banner remains first, and a healthy connection follows the project rows.
                ProjectsStatus(store: store)
                    .listRowInsets(EdgeInsets()).listRowBackground(Color.clear).selectionDisabled()
            }
            if !archived.isEmpty {
                Section(isExpanded: Binding(get: { showArchived || !query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }, set: { showArchived = $0 })) {
                    ForEach(archived) { project in
                        SidebarRow(store: store, project: project, compact: !showsToolbarButtons)
                            .accessibilityIdentifier("sidebar-project-\(project.id)")
                            .searchReason(reason(project), indent: 56)
                            .tag(project.id)
                            .listRowBackground(selection == project.id ? Color.filament.opacity(0.32) : nil)
                            .contextMenu {
                                Button("Unarchive", systemImage: "tray.and.arrow.up") {
                                    Task { let ticket = store.startRequest(); if let next = try? await store.archive(project, false) { store.replace(next, ticket: ticket) } else { await store.reload(project.id) } }
                                }
                                DeleteProjectButton(store: store, project: project, confirming: $confirmingDelete)
                            }
                    }
                } header: { Text("Archived · \(archived.count)") }
            }
            // The starters stay one tap away while a project is open, as at the end of iPhone Home.
            if query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                Section("Start with these") {
                    ForEach(StarterProject.all) { starter in
                        Button { openedStarter = starter } label: { StarterRow(starter) }
                            .accessibilityIdentifier("sidebar-starter-\(starter.id)")
                    }
                }
            }
        }
        // New sits in a bottom bar the list scrolls under (first look U11): with the list cut flat at the button, "Done"
        // hid below it with nothing to say more was there. The hard edge keeps rows from showing through the button
        // (iPad build 202611052142, Nov 5: a floating "+" over a row), the indicators flash so the scroll is evident,
        // and the last row still ends above New.
        .scrollEdgeEffectStyle(.hard, for: .bottom)
        .listSectionSpacing(showsToolbarButtons ? .default : .compact)
        .scrollIndicatorsFlash(onAppear: true)
        .safeAreaBar(edge: .bottom) {
            // While a search is typed, New steps aside: riding above the keyboard it covered the only results' lines on an
            // iPad Air in landscape (train gate, Nov 10: the match's reason sat under it). ⌘N still works (below).
            if showsToolbarButtons && !searching {
                Button(action: newProject) {
                    // A two-line label took 178 points from the list at the largest text size.
                    ViewThatFits(in: .horizontal) {
                        Label("New Project", systemImage: "plus").fixedSize()
                        Label("New", systemImage: "plus").fixedSize()
                        Image(systemName: "plus")
                    }
                    .fontWeight(.semibold).frame(maxWidth: .infinity)
                }
                .buttonStyle(.glassProminent).controlSize(.large)
                .accessibilityLabel("New Project")
                .accessibilityIdentifier("new-project")
                .padding(.horizontal, 16).padding(.vertical, 10)
            }
        }
        .background { Button("New Project", action: newProject).keyboardShortcut("n", modifiers: .command).hidden() }
        .sheet(item: $openedStarter) { starter in StarterDetail(project: starter, unavailableMessage: store.starterUnavailableMessage, start: addStarter) }
        .deleteProjectConfirmation(store: store, project: $confirmingDelete) { id in
            if selection == id { selection = nil }
        }
        .navigationTitle("Projects")
        .refreshable { await store.load() }
        .toolbar {
            if !showsToolbarButtons {
                // The short sidebar keeps its own New action beside the title. A pinned bar above
                // the split keyboard would cover the selected row and most of the comparison.
                ToolbarItem(placement: .topBarLeading) {
                    Button("New Project", systemImage: "plus", action: newProject)
                        .labelStyle(.iconOnly).buttonStyle(.glassProminent)
                        .accessibilityIdentifier("new-project")
                }
            }
        }
    }

    @ViewBuilder private func section(_ title: String, _ projects: [Project]) -> some View {
        if !projects.isEmpty {
            Section(title) {
                ForEach(projects) { project in
                    SidebarRow(store: store, project: project, compact: !showsToolbarButtons)
                        // The row's identifier first: on the whole cell it would replace the reason's own.
                        .accessibilityIdentifier("sidebar-project-\(project.id)")
                        .searchReason(reason(project), indent: 56)
                        .tag(project.id)
                        .listRowBackground(selection == project.id ? Color.filament.opacity(0.32) : nil)
                        .contextMenu { DeleteProjectButton(store: store, project: project, confirming: $confirmingDelete) }
                }
            }
        }
    }
}

struct SidebarRow: View {
    let store: ProjectsStore
    let project: Project
    var compact = false
    @Environment(\.backgroundProminence) private var prominence
    @Environment(\.dynamicTypeSize) private var typeSize
    var body: some View {
        let words = store.words(project)
        // At the accessibility text sizes two lines hold a word or two (seen at the largest: "First plate fr…",
        // "Wall holder…"): the name and its line take as many lines as they need, and the picture goes above them
        // so they get the row's whole width.
        let large = typeSize.isAccessibilitySize
        let wrap = large || compact
        let layout = large ? AnyLayout(VStackLayout(alignment: .leading, spacing: 6)) : AnyLayout(HStackLayout(spacing: compact ? 8 : 12))
        let side: CGFloat = compact && !large ? 36 : 44
        layout {
            ProjectImage(project: project, path: project.thumbnailPath, maxPixelSize: 160).frame(width: side, height: side).clipShape(.rect(cornerRadius: 10))
            VStack(alignment: .leading, spacing: 2) {
                // A project's name is how a person finds it: it wraps before it is ever cut. Rows may grow taller.
                Text(words.title).font((compact && !large ? Font.subheadline : .body).weight(.semibold))
                    .lineLimit(wrap ? nil : 2).fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("sidebar-title-\(project.id)")
                // A scan still on this phone, as on Home's card. Under its section's heading the row shows only what
                // differs, on two lines so it isn't cut off where the meaning is.
                let summary = compact ? Project.DesignDraft.capsule(project, phase: words.phase) : nil
                Text(store.localScanWords(project) ?? summary ?? ProjectWords.row(project, line: words.line)).font(.caption)
                    .foregroundStyle(prominence == .increased ? .white.opacity(0.9) : words.phase.color).lineLimit(wrap ? nil : 2)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("sidebar-line-\(project.id)")
            }
        }
        .accessibilityElement(children: .combine)
    }
}
