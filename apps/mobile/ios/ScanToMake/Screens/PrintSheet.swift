import SwiftUI
import CounterpartKit

/// A snapshot of the library when Print Together opens. Colours follow the order models are picked; the same project
/// can appear more than once to arrange repeated copies on one plate.
struct MobilePlatePlan: Identifiable {
    struct Entry: Identifiable, Equatable {
        let id: UUID
        let projectId: String
        var group: UUID
    }

    static let limit = 64
    let id: String
    /// The project whose print sheet this started from: always on the plate. Nil from Home, where nothing is chosen yet.
    let pinned: String?
    var printer: PrinterDestination
    let projects: [Project]
    private(set) var entries: [Entry]
    var shared = false

    var selected: [String] { entries.map(\.projectId) }

    static func canUse(_ project: Project) -> Bool {
        guard [.ready, .printed, .confirmed, .sent, .failed].contains(project.state),
              project.current?.draft == nil, !project.printNeedsCheck,
              let model = project.current?.model else { return false }
        let lower = model.lowercased()
        return lower.hasSuffix(".stl") || lower.hasSuffix(".3mf")
    }

    init(starting project: Project, printer: PrinterDestination, library: [Project]) {
        id = project.id
        pinned = project.id
        self.printer = printer
        projects = [project] + library.filter { $0.id != project.id && Self.canUse($0) }
        entries = [Entry(id: UUID(), projectId: project.id, group: UUID())]
    }

    /// From Home: any finished project, on a printer chosen in the sheet.
    init(printer: PrinterDestination, library: [Project]) {
        id = "print-together"
        pinned = nil
        self.printer = printer
        projects = Self.usable(library)
        entries = []
    }

    /// The projects Home offers to combine: finished, printable and not archived.
    static func usable(_ library: [Project]) -> [Project] { library.filter { canUse($0) && !$0.isArchived } }

    /// The printers whose MCP can lay out a plate. One that is offline is still listed, so it's clear why it can't be used.
    static func printers(_ catalog: PrinterCatalog?) -> [PrinterDestination] {
        (catalog?.destinations ?? []).filter { $0.offersPlateLayout && !$0.isMonitoring }
    }

    /// The printer the sheet starts on: the default one when it can be used now, else any that can.
    static func startingPrinter(_ catalog: PrinterCatalog?, preferred: String?) -> PrinterDestination? {
        let able = printers(catalog), usable = able.filter(\.canPreparePrint)
        return usable.first { $0.id == preferred } ?? usable.first ?? able.first
    }

    /// Whether Home offers Print Together. The default printer has no say: it can be offline while another one is ready.
    static func isOffered(capabilities: Set<String>, projects: [Project], catalog: PrinterCatalog?) -> Bool {
        capabilities.contains("makePlate") && !printers(catalog).isEmpty && usable(projects).count >= 2
    }

    func count(of projectId: String) -> Int { entries.filter { $0.projectId == projectId }.count }
    func entries(for projectId: String) -> [Entry] { entries.filter { $0.projectId == projectId } }

    mutating func toggle(_ project: Project) {
        guard project.id != pinned else { return }
        if entries.contains(where: { $0.projectId == project.id }) {
            entries.removeAll { $0.projectId == project.id }
        } else if entries.count < Self.limit {
            entries.append(Entry(id: UUID(), projectId: project.id, group: UUID()))
        }
    }

    mutating func addCopy(_ project: Project) {
        guard entries.count < Self.limit else { return }
        entries.append(Entry(id: UUID(), projectId: project.id, group: UUID()))
    }

    mutating func removeCopy(_ project: Project) {
        let minimum = project.id == pinned ? 1 : 0
        guard count(of: project.id) > minimum, let index = entries.lastIndex(where: { $0.projectId == project.id }) else { return }
        entries.remove(at: index)
    }

    mutating func useColour(forEntry entryId: UUID, matching otherEntryId: UUID?) {
        guard let index = entries.firstIndex(where: { $0.id == entryId }) else { return }
        entries[index].group = otherEntryId.flatMap { id in entries.first(where: { $0.id == id })?.group } ?? UUID()
    }

    mutating func useColour(for id: String, matching other: String?) {
        let target = other.flatMap { otherId in entries.first(where: { $0.projectId == otherId })?.group } ?? UUID()
        for index in entries.indices where entries[index].projectId == id {
            entries[index].group = target
        }
    }

    var exceededSpoolLimit: Int? {
        guard let limit = printer.capabilities?.plateFilamentLimit, !shared, Set(entries.map(\.group)).count > limit else { return nil }
        return limit
    }

    func filamentNumber(for entryId: UUID) -> Int? {
        if shared { return entries.contains(where: { $0.id == entryId }) ? 1 : nil }
        var numbers = [UUID: Int]()
        for entry in entries {
            let number = numbers[entry.group] ?? (numbers.count + 1)
            numbers[entry.group] = number
            if entry.id == entryId { return number }
        }
        return nil
    }

    var items: [PlateLayoutItem] {
        var numbers = [UUID: Int]()
        return entries.compactMap { entry in
            guard let project = projects.first(where: { $0.id == entry.projectId }) else { return nil }
            let number = numbers[entry.group] ?? (numbers.count + 1)
            numbers[entry.group] = number
            return PlateLayoutItem(id: entry.projectId, updatedAtMs: project.updatedAtMs, filament: shared ? 1 : number)
        }
    }
}

/// Give a newly created Print Together plate its own fresh print sheet, preview, model and spool choices.
struct PrintSheet: View {
    let store: ProjectsStore
    let projectId: String
    /// This project is a plate Print Together just made from Home.
    var createdPlate = false
    @State private var plan: MobilePlatePlan?
    @State private var madeId: String?

    static func suggestedSlot(_ reported: [PrinterFilament], for printer: String?) -> Int? {
        ProjectPrintSheet.suggestedSlot(reported, for: printer)
    }

    var body: some View {
        ProjectPrintSheet(store: store, projectId: madeId ?? projectId, createdPlate: createdPlate || madeId != nil) { project, printer in
            plan = MobilePlatePlan(starting: project, printer: printer, library: store.projects)
        }
        .id(madeId ?? projectId)
        .sheet(item: $plan) { selection in
            PrintTogetherView(plan: selection, store: store) { created in
                plan = nil
                if let created { madeId = created.id }
            }
            .presentationSizing(.page)
        }
    }
}

/// Several finished models on one plate: which projects, which spools they share and, from Home, which printer.
struct PrintTogetherView: View {
    @State var plan: MobilePlatePlan
    let store: ProjectsStore
    let finish: (Project?) -> Void
    @State private var search = ""
    @State private var creating = false
    @State private var error: String?
    @State private var checkLibrary = false

    var body: some View {
        let items = plan.items
        let groupCount = Set(items.map(\.filament)).count
        let filtered = plan.projects.filter { $0.id == plan.pinned || search.isEmpty || ProjectWords.title($0).localizedCaseInsensitiveContains(search) }
        NavigationStack {
            List {
                if plan.pinned == nil { printerSection }
                Section {
                    Picker("Spools", selection: $plan.shared) {
                        Text("A spool per project").tag(false)
                        Text("One shared spool").tag(true)
                    }
                    .pickerStyle(.segmented)
                    .disabled(creating || checkLibrary)
                    .accessibilityIdentifier("plate-spool-mode")
                } footer: {
                    Text("Give each model its own spot on one plate for \(plan.printer.name). The original projects stay unchanged.")
                }

                if !plan.projects.isEmpty {
                    Section {
                        ForEach(filtered) { project in
                            projectRow(project)
                        }
                        if !search.isEmpty, filtered.count == (plan.pinned == nil ? 0 : 1) {
                            Text(plan.pinned == nil ? "No matching projects." : "No other matching projects.").foregroundStyle(.secondary)
                        }
                    } header: {
                        Text("\(items.count) selected · \(groupCount) \(groupCount == 1 ? "color" : "colors")")
                            .monospacedDigit()
                    } footer: {
                        Text(plan.shared ? "Choose one spool for the whole plate in the preview."
                             : "Use + to add repeated copies of any model, or the same color number to share a spool.")
                    }
                } else {
                    Section {
                        ContentUnavailableView("Add a finished model", systemImage: "square.stack.3d.up",
                                               description: Text("Finished STL and 3MF projects appear here when their models are ready."))
                            .listRowBackground(Color.clear)
                    }
                }

                if let limit = plan.exceededSpoolLimit {
                    Section {
                        Label("This printer supports up to \(limit) colors on one plate. Share a spool or choose fewer projects.",
                              systemImage: "exclamationmark.triangle.fill")
                            .foregroundStyle(.orange)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                } else if let error {
                    Section {
                        Label(error, systemImage: "exclamationmark.triangle.fill")
                            .foregroundStyle(.orange)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
            }
            .navigationTitle("Print Together")
            .navigationBarTitleDisplayMode(.inline)
            .searchable(text: $search, prompt: "Find a project")
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(checkLibrary ? "Close" : "Cancel") { finish(nil) }.disabled(creating)
                }
                ToolbarItem(placement: .confirmationAction) {
                    if creating {
                        ProgressView()
                    } else {
                        Button("Create Plate") { create() }
                            .disabled(items.count < 2 || plan.exceededSpoolLimit != nil || !printerReady || creating || checkLibrary)
                            .accessibilityIdentifier("create-plate")
                    }
                }
            }
            .interactiveDismissDisabled(creating)
            .task(id: plan.printer.id) {
                if store.spools[plan.printer.id] == nil { await store.loadSpools(only: plan.printer.id) }
            }
        }
    }

    /// The chosen printer as the Mac lists it now: it can go offline while projects are being picked.
    private var printer: PrinterDestination { store.catalog?.destinations.first { $0.id == plan.printer.id } ?? plan.printer }
    /// From a print sheet the printer was checked there; from Home it is checked here.
    private var printerReady: Bool { plan.pinned != nil || printer.canPreparePrint }

    private var printerSection: some View {
        Section {
            ForEach(MobilePlatePlan.printers(store.catalog)) { destination in
                Button { plan.printer = destination } label: {
                    HStack(spacing: 12) {
                        Image(systemName: "printer.fill").foregroundStyle(.secondary)
                        VStack(alignment: .leading, spacing: 1) {
                            Text(destination.name).foregroundStyle(destination.canPreparePrint ? .primary : .secondary)
                            Text(PrinterWords.state(destination, store: store)).font(.caption).foregroundStyle(.secondary)
                        }
                        Spacer(minLength: 0)
                        if destination.id == plan.printer.id { Image(systemName: "checkmark").fontWeight(.semibold).foregroundStyle(Color.filament) }
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(!destination.canPreparePrint || creating || checkLibrary)
                .accessibilityAddTraits(destination.id == plan.printer.id ? .isSelected : [])
                .accessibilityIdentifier("plate-printer-\(destination.id)")
            }
        } header: { Text("Printer") } footer: {
            if !printerReady { Text("\(printer.name) can’t take a plate now. Choose another printer, or wait for it to reconnect.") }
        }
    }

    private func projectRow(_ project: Project) -> some View {
        let projectEntries = plan.entries(for: project.id)
        let count = projectEntries.count
        let title = ProjectWords.title(project)
        let minCount = project.id == plan.pinned ? 1 : 0
        return VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 12) {
                Button { plan.toggle(project) } label: {
                    HStack(spacing: 10) {
                        Image(systemName: count > 0 ? "checkmark.circle.fill" : "circle")
                            .font(.title3)
                            .foregroundStyle(count > 0 ? Color.filament : .secondary)
                        Text(title).foregroundStyle(.primary).lineLimit(2).multilineTextAlignment(.leading)
                        Spacer(minLength: 0)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(project.id == plan.pinned || (count == 0 && plan.entries.count >= MobilePlatePlan.limit) || creating || checkLibrary)
                .accessibilityValue(count > 0 ? "Selected, \(count) \(count == 1 ? "copy" : "copies")" : "Not selected")
                .accessibilityIdentifier("plate-project-\(project.id)")
                if count > 0 {
                    HStack(spacing: 6) {
                        Button { plan.removeCopy(project) } label: { Image(systemName: "minus.circle") }
                            .buttonStyle(.plain).foregroundStyle(count > minCount ? Color.primary : Color.secondary)
                            .disabled(count <= minCount || creating || checkLibrary)
                            .accessibilityLabel("Remove a copy of \(title)")
                            .accessibilityIdentifier("plate-remove-copy-\(project.id)")
                        Text("\(count)").font(.subheadline.monospacedDigit()).frame(minWidth: 18)
                        Button { plan.addCopy(project) } label: { Image(systemName: "plus.circle") }
                            .buttonStyle(.plain).foregroundStyle(plan.entries.count < MobilePlatePlan.limit ? Color.filament : Color.secondary)
                            .disabled(plan.entries.count >= MobilePlatePlan.limit || creating || checkLibrary)
                            .accessibilityLabel("Add another copy of \(title)")
                            .accessibilityIdentifier("plate-add-copy-\(project.id)")
                    }
                }
                if !plan.shared, count == 1, let only = projectEntries.first {
                    colorMenu(for: only, label: title, identifier: "plate-color-\(project.id)")
                }
            }
            if !plan.shared, count > 1 {
                ForEach(Array(projectEntries.enumerated()), id: \.element.id) { copyIndex, entry in
                    HStack {
                        Text("Copy \(copyIndex + 1)").font(.caption).foregroundStyle(.secondary).padding(.leading, 32)
                        Spacer()
                        colorMenu(for: entry, label: "\(title) copy \(copyIndex + 1)", identifier: "plate-color-\(project.id)-\(copyIndex + 1)")
                    }
                }
            }
        }
        .padding(.vertical, 2)
    }

    private func colorMenu(for entry: MobilePlatePlan.Entry, label: String, identifier: String) -> some View {
        let colour = plan.filamentNumber(for: entry.id) ?? 1
        let loaded = store.spools[plan.printer.id]?.filaments ?? []
        let display = PrintPreviewPresentation.plateGroupDisplay(group: colour, loaded: loaded)
        return Menu {
            Button("Use its own spool") { plan.useColour(forEntry: entry.id, matching: nil) }
            Divider()
            ForEach(plan.entries.filter { plan.filamentNumber(for: $0.id) != colour }) { other in
                if let match = plan.projects.first(where: { $0.id == other.projectId }) {
                    let otherCopy = plan.entries(for: other.projectId)
                    let suffix = otherCopy.count > 1 ? " (Copy \((otherCopy.firstIndex(of: other) ?? 0) + 1))" : ""
                    let otherNumber = plan.filamentNumber(for: other.id) ?? 1
                    let otherDisplay = PrintPreviewPresentation.plateGroupDisplay(group: otherNumber, loaded: loaded)
                    Button("Share \(otherDisplay.title) with \(ProjectWords.title(match))\(suffix)") {
                        plan.useColour(forEntry: entry.id, matching: other.id)
                    }
                }
            }
        } label: {
            HStack(spacing: 6) {
                if let spool = display.spool { SpoolDot(spool, size: 16) }
                Text(display.title).font(.subheadline.weight(.medium)).lineLimit(1)
            }
        }
        .disabled(creating || checkLibrary)
        .accessibilityLabel("Color for \(label)")
        .accessibilityValue(display.title)
        .accessibilityIdentifier(identifier)
    }

    private func create() {
        guard !creating, !checkLibrary, printerReady, plan.exceededSpoolLimit == nil else { return }
        creating = true
        error = nil
        let destinationId = plan.printer.id
        let items = plan.items
        Task {
            do {
                let ticket = store.startRequest()
                let created = try await store.mac.makePlate(destinationId: destinationId, items: items)
                store.replace(created, ticket: ticket)
                finish(created)
            } catch let failure as CompanionError {
                creating = false
                if failure.isUnreachable {
                    checkLibrary = true
                    error = "Counterpart couldn’t confirm the new plate. Check your projects before creating another one."
                    await store.load()
                } else { error = failure.message }
            } catch {
                creating = false
                checkLibrary = true
                self.error = "Counterpart couldn’t confirm the new plate. Check your projects before creating another one."
                await store.load()
            }
        }
    }
}

/// The print sheet (screens/phone-print-one.jpg, phone-print-noams.jpg, phone-print-loaded.jpg): pick the printer,
/// see the model and its sliced estimate, choose the filament the printer reports (or the material, when it doesn't
/// say), quality and strength when its MCP takes them, then Print. The printer's own confirmation follows on the
/// project page.
///
/// Guards: one load or print at a time (`busy`); a printer change, here or on another device, starts the spools and the
/// estimate again (`destinationId`) and a stale estimate never lands (`estimateKey`). Print is single flight, and names the
/// printer its preview was made for.
private struct ProjectPrintSheet: View {
    let store: ProjectsStore
    let projectId: String
    let createdPlate: Bool
    let startPlate: (Project, PrinterDestination) -> Void
    @Environment(\.dismiss) private var dismiss
    /// The project, the printers and what this Mac can do have been read once: the sheet knows which printer it is for.
    @State private var started = false
    /// The printer this print goes to: the project's own, else the default. Always read from what the Mac says now, so a
    /// default or a project printer changed elsewhere while the sheet is open moves its spools, preview and Print too (#913).
    private var destinationId: String {
        guard started else { return "" }
        return store.catalog?.printerId(for: project?.printerDestinationId) ?? project?.printerDestinationId ?? ""
    }
    /// What the printer has loaded: the choices, and the spools that can't be used now (#912).
    @State private var loaded = LoadedSpools()
    private var filaments: [PrinterFilament] { loaded.filaments }
    @State private var feedState: MappingState = .loading
    /// What the spools, and the mapping below, were read for (`feedSource`, `mappingSource`): another printer's or
    /// plate's never count as read.
    @State private var feedFrom = ""
    @State private var mappingFrom: PartSpoolsRequest.Source?
    // A read can finish between two redraws with identical spools. Restart a preview that
    // gave way to that read even if SwiftUI never drew the intermediate loading state.
    @State private var completedReads = 0
    @State private var feedRetry = 0
    @State private var mappingRetry = 0
    @State private var spool: Int?
    @State private var userPickedSlot = false
    @State private var userPickedNotice: String?
    @State private var quality = PrintQuality.standard
    @State private var strength = PrintStrength.standard
    /// You chose Quality / Strength in this sheet; until then each starts at a designer's file's own settings.
    @State private var qualityPicked = false
    @State private var strengthPicked = false
    /// How many on the plate, where `offersCopies`; nil until you choose (the printer profile's count).
    @State private var copies: Int?
    /// "Before layer N" pauses (the slicer's Add pause, for magnets or nuts), where `offersPauses`. Empty: none.
    @State private var pauseRows: [PauseRow] = []
    /// The layers, in order. Setting them keeps each remaining row's identity, so SwiftUI animates the right one.
    private var pauses: [Int] {
        get { pauseRows.map(\.layer) }
        nonmutating set { pauseRows = newValue.enumerated().map { PauseRow(id: $0.offset < pauseRows.count ? pauseRows[$0.offset].id : UUID(), layer: $0.element) } }
    }
    /// The pause whose layer is being typed, and what's typed.
    @State private var editingPause: Int?
    @State private var typedLayer = ""
    @State private var slice = EstimateState()
    @State private var lastLayerCount: (key: String, layers: Int)?
    @State private var checkingCache = false
    @State private var shownPrinter: String?
    @Environment(\.horizontalSizeClass) private var widthClass
    private var wide: Bool { widthClass == .regular }
    /// The check "I checked" was ticked for. It counts only while it is the one Print asks for (`printerCheck`).
    @State private var approved: PrinterCheck?
    /// The design this sheet is on, also while the Mac leaves its name out.
    @State private var sheetDesign = PrintSheetDesign()
    private var design: String? { sheetDesign.id(project) }
    @State private var choosingPlate = false
    @State private var busy: String?
    @State private var problem: String?
    @State private var modelURL: URL?
    /// Live preview mode: defaults to instant client-side 3D color preview; Sliced Preview shows companion toolpath PNGs once sliced.
    @State private var previewMode: PrintPreviewMode = .color
    /// Explicit slice task triggered ONLY when the user taps "Slice to Print".
    @State private var sliceTask: Task<Void, Never>?
    /// What each printer last reported, so its card keeps its spools after you move on.
    @State private var spools: [String: LoadedSpools] = [:]
    /// A multi-part model: its filaments, the loaded spools, and the spool chosen for each (filament index → slot).
    @State private var mapping: ColourMapping?
    @State private var mappingSlots: [Int: Int] = [:]
    @State private var mappingState: MappingState = .loading
    private enum MappingState: Equatable { case loading, done, failed(String) }
    /// Your Filament Library, and the filament whose settings this print uses: one for a one-spool print, or one for each
    /// part of a multi-part model (filament index → library id). None: the printer service's own preset for the spool.
    @State private var library: [SpareFilament] = []
    @State private var libraryLoaded = false
    @State private var profile: String?
    @State private var partProfiles: [Int: String] = [:]
    @State private var userEditedCopies = false
    @State private var userEditedPauses = false
    @State private var userEditedProfile = false
    @State private var userEditedPartProfiles: Set<Int> = []
    @State private var resumedFeedSource: String?
    @State private var resumedMappingSource: PartSpoolsRequest.Source?
    @State private var choosingProfile: ProfileTarget?
    private struct ProfileTarget: Identifiable { let part: Int?, spool: PrinterFilament?; var id: Int { part ?? 0 } }

    private var project: Project? { store.project(projectId) }
    private var canPrepare: Bool { printer?.canPreparePrint == true }
    private var published: Bool { project?.preservesPublishedFilaments == true }
    private var slicedOriginal: Bool { project?.publishedSelection?.sliced == true }
    private var title: String { project.map { ProjectWords.title($0) } ?? "Model" }
    private var destinations: [PrinterDestination] { store.catalog?.destinations ?? [] }
    private var printer: PrinterDestination? { destinations.first { $0.id == destinationId } }
    /// What the printer's MCP says about its filament: ams, single or none.
    private var filamentKind: String {
        // Any individually selectable tray needs the MCP's proposal or an explicit choice, even if
        // this printer has only one spool left and the capability read hasn't finished.
        // Blocked spools too: with nothing chosen, nothing is sent.
        if !filaments.isEmpty || loaded.hasBlocked { return "ams" }
        return printer?.capabilities?.filaments ?? "none"
    }
    private var chosen: PrinterFilament? { filaments.first { $0.slot == spool } }

    /// Library filaments are for a Mac and a printer MCP that both take their settings, never for a file already sliced.
    private var offersProfiles: Bool {
        store.macCapabilities.contains("filamentProfiles") && printer?.capabilities?.customFilaments == true && !slicedOriginal && !library.isEmpty
    }
    /// The library filament this print uses. One that no longer suits the chosen spool isn't used, or sent.
    private var chosenProfile: SpareFilament? {
        guard offersProfiles, !published, let profile, filamentKind != "ams" || chosen != nil else { return nil }
        return FilamentWords.compatible(library, with: chosen?.material, approved: chosen?.compatibleLibraryIds).first { $0.id == profile }
    }
    private func chosenProfile(part: ModelColourFilament) -> SpareFilament? {
        guard offersProfiles, let id = partProfiles[part.index], let tray = chosenTray(part) else { return nil }
        return FilamentWords.compatible(library, with: tray.material, approved: tray.compatibleLibraryIds).first { $0.id == id }
    }
    /// One entry for each of the model's filaments, in its order; nil when none has a library filament.
    private var libraryIds: [String?]? {
        guard published, chosenSpoolPerColour != nil, let mapping else { return nil }
        let ids = mapping.filaments.map { chosenProfile(part: $0)?.id }
        return ids.contains { $0 != nil } ? ids : nil
    }
    /// The chosen library filaments whole, not only their ids: settings edited elsewhere need a new preview.
    private var profileKey: String {
        published ? (mapping?.filaments ?? []).map { String(describing: chosenProfile(part: $0)) }.joined(separator: "|") : String(describing: chosenProfile)
    }

    var body: some View {
        // A task queued before start() finished can run after the printer became available, before
        // SwiftUI redraws. Keep the request that scheduled it so it can't start a second read.
        let feed = feedLoadKey
        let mappingRequest = mappingLoadKey
        let previewRequest = estimateLoadKey
        let partMeshes = partMeshPaths
        NavigationStack {
            ScrollViewReader { scroll in
                ScrollView {
                    VStack(alignment: .leading, spacing: 22) {
                        if store.away {
                            Label(store.awayLine(projectId), systemImage: "wifi.exclamationmark").font(.subheadline).foregroundStyle(.secondary)
                                .accessibilityIdentifier("print-away")
                        }
                        // Above the printers, and scrolled to: a refusal can move the sheet to another printer, and says why.
                        if let problem {
                            Label(problem, systemImage: "exclamationmark.triangle.fill").font(.subheadline).foregroundStyle(.red)
                                .fixedSize(horizontal: false, vertical: true)
                                .accessibilityIdentifier("print-problem")
                        }
                        if createdPlate {
                            Text("Plate created. Choose the spools under Colors and check the preview before printing.")
                                .font(.subheadline).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                                .accessibilityIdentifier("plate-created-note")
                        }
                        // #788: a draft prints, but the sheet says what wasn't checked before anything is sent.
                        if project?.current?.draft != nil {
                            Label(Project.DesignDraft.printNote, systemImage: "exclamationmark.triangle")
                                .font(.subheadline).foregroundStyle(.orange).fixedSize(horizontal: false, vertical: true)
                                .accessibilityIdentifier("print-draft-note")
                        }
                        if let project, (project.plates?.count ?? 0) > 1 {
                            ProjectPlatePicker(project: project, busy: busy == "print" || choosingPlate) { plate in choosePlate(plate) }
                                .font(.headline)
                        }
                        printers
                        if let advisory = printer?.printAdvisory { PrintAdvisoryBanner(advisory) }
                        if let project, let printer, store.macCapabilities.contains("makePlate"),
                           printer.offersPlateLayout, canPrepare, MobilePlatePlan.canUse(project) {
                            Button { startPlate(project, printer) } label: {
                                Label("Print Together…", systemImage: "square.stack.3d.up")
                                    .frame(maxWidth: .infinity)
                            }
                            .buttonStyle(.glass)
                            .disabled(busy != nil)
                            .accessibilityIdentifier("print-together")
                        }
                        if printer?.isMonitoring == true {
                            Label("This connection shows printer status only. Choose another printer to preview or print this model.", systemImage: "info.circle")
                                .foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                                .accessibilityIdentifier("print-status-only")
                        } else if let printer, printer.isOffline {
                            Label("\(printer.name) is offline. Choose another printer or wait for it to reconnect.", systemImage: "wifi.slash")
                                .foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                                .accessibilityIdentifier("print-printer-offline")
                        } else {
                            printOptions
                        }
                    }
                    .padding(20)
                    .frame(maxWidth: 640)
                    .frame(maxWidth: .infinity)
                    .id("top")
                }
                .onChange(of: problem) { _, now in if now != nil { withAnimation { scroll.scrollTo("top", anchor: .top) } } }
                .onChange(of: estimate.map { "\($0.sliceSha256 ?? ""):\($0.layers ?? 0)" }, initial: true) { _, _ in
                    if let layers = estimate?.layers, layers > 1 { lastLayerCount = (layerEstimateKey, layers) }
                }
                // The bar belongs to this scroll view: its content insets above it and fades under it.
                .scrollEdgeEffectStyle(.soft, for: .bottom)
                // The last card keeps the same gap above the Print button as the cards keep between them.
                .contentMargins(.bottom, 16, for: .scrollContent)
                .safeAreaBar(edge: .bottom) {
                    VStack(spacing: 10) {
                        // Beside Print, never under the scroll. Its text stops growing before it could cover the sheet.
                        if !loadingNotes.isEmpty {
                            SpoolLoadingNotes(loadingNotes)
                                .padding(14)
                                .glassEffect(.regular.tint(.orange.opacity(0.12)), in: .rect(cornerRadius: 20))
                                .padding(.horizontal, 20)
                                .dynamicTypeSize(...DynamicTypeSize.accessibility1)
                        }
                        printButton
                    }
                }
                #if DEBUG
                .onChange(of: pauses.count) { old, new in if old == 0 && new > 1 { withAnimation { scroll.scrollTo("pauses", anchor: .bottom) } } }
                #endif
                .navigationTitle("Print \(title)")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) { Button(role: .close) { dismiss() }.disabled(busy == "print") }
                    if canPrepare {
                        ToolbarItem(placement: .topBarTrailing) {
                            Button { withAnimation { scroll.scrollTo("settings", anchor: .top) } } label: { Image(systemName: "slider.horizontal.3") }
                                .accessibilityLabel("Quality and strength")
                        }
                    }
                }
            }

        }
        .presentationDetents([.large])
        .task {
            await start()
            #if DEBUG
            if !Fixtures.pauses.isEmpty { pauses = Fixtures.pauses; Fixtures.pauses = [] }
            #endif
            // The companion returns cached status while it reads the latest route guidance.
            while !Task.isCancelled {
                do { try await Task.sleep(for: .seconds(10)) } catch { return }
                await store.loadPrinters()
            }
        }
        // Fetch any multi-part STL meshes locally so the live 3D color preview can tint each part immediately (zero slicing).
        .task(id: "\(project?.id ?? "")#\(project?.mediaVersionTag ?? "")#\(partMeshes.joined(separator: ","))") {
            guard let project else { return }
            for mesh in partMeshes { store.models.want(project, mesh) }
            if !published, project.current != nil { store.models.want(project, project.partMesh ?? "model.stl") }
        }
        // Changing spools, quality, strength, copies, pauses, printer, or a completed spool read invalidates any prior
        // slice immediately without starting a background slice: the live 3D color preview updates in <1ms and the user
        // decides when to slice.
        .onChange(of: estimateLoadKey) { _, _ in
            sliceTask?.cancel()
            sliceTask = nil
            slice.forget()
            checkingCache = false
            if previewMode == .sliced { previewMode = .color }
        }
        // Reuse an already-sliced file or a verified cached slice for these exact choices without forcing "Slice to Print".
        .latestTask(id: store.away ? nil : previewRequest) { await loadCachedOrAlreadySliced(for: previewRequest) }
        .onDisappear {
            sliceTask?.cancel()
            sliceTask = nil
        }
        // The printer's MCP can say while the sheet is open that this file prints with its own settings.
        .onChange(of: project?.printsWithOwnSettings == true) { _, own in
            if own && !qualityPicked { quality = .standard }
            if own && !strengthPicked { strength = .standard }
        }
        // The spool rows belong to this printer, plate and model version; any of them changing reloads them,
        // so a mapping made for another printer, plate or model is never reused.
        .latestTask(id: mappingRequest) { await loadMapping(for: mappingRequest) }
        .latestTask(id: feed) { await loadFilaments(for: feed) }
        .sheet(item: $choosingProfile) { target in
            FilamentProfilePicker(library: FilamentWords.compatible(library, with: target.spool?.material, approved: target.spool?.compatibleLibraryIds), material: target.spool?.material,
                                  selected: target.part.map { partProfiles[$0] } ?? profile) { id in
                if let part = target.part { partProfiles[part] = id; userEditedPartProfiles.insert(part) }
                else { profile = id; userEditedProfile = true }
            }
        }
        .onChange(of: destinationId) { profile = nil; partProfiles = [:]; userEditedProfile = false; userEditedPartProfiles = []; resumedFeedSource = nil; resumedMappingSource = nil }
        .onChange(of: project?.selectedPlate?.id) { profile = nil; partProfiles = [:]; userEditedProfile = false; userEditedPartProfiles = []; resumedFeedSource = nil; resumedMappingSource = nil }
        // Another material needs a fresh choice, also when its spool is chosen again later.
        .onChange(of: chosen?.material) { if libraryLoaded && chosenProfile == nil { profile = nil } }
        .onChange(of: mappingSignature) {
            guard libraryLoaded else { return }
            for part in mapping?.filaments ?? [] where chosenProfile(part: part) == nil { partProfiles[part.index] = nil }
        }
        .onChange(of: store.settingsChanges) { Task { await loadLibrary() } }
        .onChange(of: project?.current?.designId, initial: true) { sheetDesign.see(project) }
        // "I checked" was about one send, plate and design. Another one asks again, also when the first comes back.
        .onChange(of: printerCheck) { approved = nil }
    }

    /// Another plate, chosen in the sheet: the companion selects it, and the estimate, pictures and colours follow it.
    private func choosePlate(_ plate: ProjectPlate) {
        guard busy != "print", !choosingPlate else { return }
        choosingPlate = true; problem = nil
        Task {
            defer { choosingPlate = false }
            do {
                let ticket = store.startRequest()
                store.replace(try await store.mac.client.selectPlate(projectId, fileIndex: plate.fileIndex, plateIndex: plate.plateIndex), ticket: ticket)
            } catch let failure as CompanionError { problem = failure.message }
            catch { problem = CompanionError.unreachable.message }
        }
    }

    // MARK: Sections

    @ViewBuilder private var printOptions: some View {
        if shownSlice != nil, let plan = estimate?.insertPlan { PrintAssemblyGuide(plan) }
        preview
        if previewWait == nil, case .failed(let message) = slice.shown(for: estimateKey, fallback: project?.print?.estimate) {
            Label(message, systemImage: "exclamationmark.triangle.fill").font(.footnote).foregroundStyle(.orange)
                .fixedSize(horizontal: false, vertical: true)
        }
        if let note = estimate?.processNote, !note.isEmpty {
            Label(note, systemImage: "info.circle").font(.footnote).foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
        }
        if let warning = estimate?.slicerWarning, !warning.isEmpty {
            Label(warning, systemImage: "exclamationmark.triangle.fill").font(.footnote).foregroundStyle(.orange)
                .fixedSize(horizontal: false, vertical: true)
        }
        Group {
            if published { multiColours }
            else if case .failed(let message) = feedState {
                VStack(alignment: .leading, spacing: 12) {
                    Text(message).font(.subheadline).foregroundStyle(.secondary)
                    Button("Read Again") { feedRetry += 1 }.buttonStyle(.glass)
                }
            } else { colourSection }
        }
            .padding(16)
            .frame(maxWidth: .infinity, alignment: .leading)
            .glassEffect(.regular, in: .rect(cornerRadius: 24))
        if slicedOriginal { Text("Uses the quality, strength and copies already saved in this sliced file. Share an editable 3MF to change them.").font(.footnote).foregroundStyle(.secondary) } else { settingsSection.id("settings") }
        if offersPauses {
            DisclosureGroup {
                pauseSection.padding(.top, 8)
            } label: {
                // On the label: on the group it would replace every control's own identifier.
                Text(pauses.isEmpty ? "Advanced" : "Advanced · \(pauses.count) manual stops")
                    .accessibilityIdentifier("advanced-stops")
            }
            .id("pauses")
        }
        if !offersCopies, project?.settings?.printDefaults?.copies != nil {
            Text("This printer uses one copy.").font(.caption).foregroundStyle(.secondary)
        }
        if let printerCheck { uncertainCard(printerCheck) }
    }

    private var printers: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 10) {
                ForEach(destinations) { destination in
                    Button { Task { await choose(destination.id) } } label: {
                        PrinterChoice(printer: destination, selected: destination.id == destinationId, loaded: spools[destination.id] ?? .init())
                    }
                    .buttonStyle(.plain)
                    .disabled(busy != nil || !destination.canPreparePrint)
                    .accessibilityIdentifier("print-destination-\(destination.id)")
                    .accessibilityAddTraits(destination.id == destinationId ? .isSelected : [])
                    // Two whole cards across a phone (three on a wide screen): none is ever cut off at an edge.
                    .containerRelativeFrame(.horizontal, count: wide ? 3 : 2, spacing: 10)
                    .id(destination.id)
                }
                if destinations.isEmpty {
                    Text(store.printerProblem ?? "Reading your Mac's printers…").font(.subheadline).foregroundStyle(.secondary).padding(.vertical, 30)
                }
            }
            .scrollTargetLayout()
        }
        .scrollTargetBehavior(.viewAligned)
        .contentMargins(.horizontal, 16, for: .scrollContent)
        .scrollPosition(id: $shownPrinter, anchor: .leading)
        .padding(.horizontal, -20)
        // The chosen printer is in view, snapped whole to the leading edge.
        .onChange(of: destinationId, initial: true) { _, id in if !id.isEmpty { withAnimation { shownPrinter = id } } }
    }

    private var preview: some View {
        VStack(alignment: .leading, spacing: 0) {
            whatWillPrint
                .frame(minHeight: 220)
                .clipShape(.rect(cornerRadius: 24))
            HStack(spacing: 8) {
                switch slice.shown(for: estimateKey, fallback: project?.print?.estimate) {
                case _ where previewWait != nil:
                    if !published && settled && filamentKind == "ams" && chosen == nil && loaded.stuck == nil {
                        Text("Choose a spool")
                            .font(.caption).foregroundStyle(.secondary)
                            .accessibilityIdentifier("print-slice-hint")
                    }
                case .idle:
                    if checkingCache {
                        Metric(symbol: "clock", text: "Checking for an existing slice…")
                    } else {
                        Text("Tap Slice to Print for time, weight and sliced preview.")
                            .font(.caption).foregroundStyle(.secondary)
                            .accessibilityIdentifier("print-slice-hint")
                    }
                case .pending: Metric(symbol: "clock", text: "Slicing…")
                case .failed: Metric(symbol: "exclamationmark.triangle", text: "Couldn't slice")
                case .ready(let seconds, let grams, let layers):
                    if let time = Format.duration(seconds) { Metric(symbol: "clock", text: time) }
                    if let grams = Format.grams(grams) { Metric(symbol: "scalemass", text: grams) }
                    if let layers { Metric(symbol: "square.stack.3d.up", text: "\(layers) layers") }
                }
            }
            .padding(12)
        }
        .accessibilityElement(children: .contain)
    }

    private var activeResultParts: [Project.ResultPart] {
        guard let parts = project?.current?.parts, !parts.isEmpty else { return [] }
        let plate = project?.selectedPlate?.plateIndex
        let filtered = parts.filter { plate == nil || $0.plate == nil || $0.plate == plate }
        return filtered.isEmpty ? parts : filtered
    }

    private var partMeshPaths: [String] {
        published ? activeResultParts.map(\.mesh) : []
    }

    /// Live single-color tint for the 3D preview, updated synchronously when tapping any spool or library profile.
    private var liveSingleTint: PrintPreviewPresentation.StageTint? {
        PrintPreviewPresentation.singleTint(
            chosenColour: chosen?.colour,
            chosenOpacity: chosen?.resolvedOpacity,
            profileColour: chosenProfile?.colour,
            profileOpacity: chosenProfile?.resolvedOpacity
        )
    }

    /// Live per-part tints for a multi-part 3MF model, updated synchronously when changing any part's spool or library profile.
    private var livePartTints: [PrintPreviewPresentation.StageTint?] {
        guard published else { return [] }
        var byIndex: [Int: (colour: String, opacity: FilamentOpacity)] = [:]
        for filament in mapping?.filaments ?? [] {
            if let profile = chosenProfile(part: filament) {
                byIndex[filament.index] = (profile.colour, profile.resolvedOpacity)
            } else if let tray = chosenTray(filament) {
                byIndex[filament.index] = (tray.colour, tray.resolvedOpacity)
            }
        }
        return PrintPreviewPresentation.partTints(
            parts: activeResultParts,
            filaments: mapping?.filaments ?? [],
            chosenByFilamentIndex: byIndex
        )
    }

    /// Deterministic token describing the currently displayed live 3D color(s) for UI/accessibility verification.
    private var livePreviewColorToken: String {
        if published {
            let tokens = livePartTints.compactMap { $0?.token }
            if !tokens.isEmpty { return tokens.joined(separator: ",") }
            let mappedTokens = (mapping?.filaments ?? []).compactMap { filament -> String? in
                if let profile = chosenProfile(part: filament) {
                    return PrintPreviewPresentation.stageTint(colour: profile.colour, opacity: profile.resolvedOpacity)?.token
                }
                guard let tray = chosenTray(filament) else { return nil }
                return PrintPreviewPresentation.stageTint(colour: tray.colour, opacity: tray.resolvedOpacity)?.token
            }
            return mappedTokens.isEmpty ? "neutral" : mappedTokens.joined(separator: ",")
        }
        return liveSingleTint?.token ?? "neutral"
    }

    private var liveStageModelURL: URL? {
        if let project, let live = ProjectGalleryView.stageModel(store: store, project: project),
           FileManager.default.fileExists(atPath: live.path) {
            return live
        }
        if let modelURL, FileManager.default.fileExists(atPath: modelURL.path) {
            return modelURL
        }
        return nil
    }

    private var liveStageParts: [StagePart] {
        guard published, let project else { return [] }
        let parts = activeResultParts
        let tints = livePartTints
        let resolved: [StagePart] = parts.enumerated().compactMap { index, part in
            guard let file = store.models.file(project, part.mesh),
                  FileManager.default.fileExists(atPath: file.path) else { return nil }
            let tint = index < tints.count ? tints[index].map(Self.uiColor) : nil
            return StagePart(url: file, tint: tint)
        }
        return resolved.count == parts.count ? resolved : []
    }

    private static func uiColor(_ tint: PrintPreviewPresentation.StageTint) -> UIColor {
        let rgb = tint.rgb
        return UIColor(red: rgb.red, green: rgb.green, blue: rgb.blue, alpha: tint.alpha)
    }

    /// The model's preview takes the chosen spool's colour; light grey when the printer doesn't say.
    private var spoolColour: Color { chosen?.color ?? Color(white: 0.72) }

    /// The spool Print sends, and so the one the estimate slices with.
    private var printColour: PrintColour? {
        switch filamentKind {
        // The tray as reported, so the Mac slices with its profile and routes it (AMS or external) as shown.
        case "ams": chosen.map { .tray($0) }
        // With no reported spool, a library filament is the whole choice: its own material and settings.
        case _ where chosenProfile != nil: nil
        case "single": filaments.first.map { .tray($0) }
        // A printer that doesn't report its filament prints with its own profile's material.
        default: (project?.settings?.printDefaults?.colour?.object?["material"]?.string).map(PrintColour.material)
        }
    }

    /// The sliced file shown on this sheet, when its pictures are of it: the only file Print may send.
    private var shownSlice: String? {
        guard let estimate, isForThisPrinter(estimate), let sha = estimate.sliceSha256, estimate.preview?.sha256 == sha else { return nil }
        return sha
    }

    /// The preview was made for the printer on this sheet.
    private func isForThisPrinter(_ estimate: SliceEstimate) -> Bool {
        !destinationId.isEmpty && (store.catalog?.listed(estimate.destinationId) ?? estimate.destinationId) == destinationId
    }

    private static let previewImageCache: NSCache<NSString, UIImage> = {
        let cache = NSCache<NSString, UIImage>()
        cache.countLimit = 12
        return cache
    }()

    private static func decodedPreviewImage(_ view: PrintPreviewImages.Picture) -> UIImage? {
        let key = view.png as NSString
        if let cached = previewImageCache.object(forKey: key) { return cached }
        guard let data = view.pngData, let image = UIImage(data: data) else { return nil }
        previewImageCache.setObject(image, forKey: key)
        return image
    }

    /// Instant client-side 3D color preview (default) + Sliced Preview toggle once sliced.
    @ViewBuilder private var whatWillPrint: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                Text(previewMode == .sliced ? "What will print" : "Preview").font(.headline)
                Spacer(minLength: 8)
                Picker("Preview mode", selection: $previewMode) {
                    ForEach(PrintPreviewMode.allCases, id: \.self) { mode in
                        Text(mode.title).tag(mode)
                    }
                }
                .pickerStyle(.segmented)
                .labelsHidden()
                .frame(maxWidth: 240)
                .accessibilityIdentifier("print-preview-mode")
            }

            if previewMode == .color {
                liveColorPreview
            } else {
                slicedPreviewContent
            }
        }
        .padding(12)
        .glassEffect(.regular, in: .rect(cornerRadius: 24))
    }

    @ViewBuilder private var liveColorPreview: some View {
        let stageParts = liveStageParts
        let stageURL = stageParts.first?.url ?? liveStageModelURL
        ZStack(alignment: .topLeading) {
            if let stageURL {
                ModelStage(
                    url: stageURL,
                    interactive: true,
                    fit: 0.24,
                    tint: stageParts.isEmpty ? liveSingleTint.map(Self.uiColor) : nil,
                    parts: stageParts,
                    placeholder: project.map { AnyView(StagePicture(project: $0, still: $0.picturePath.map { .picture($0) } ?? .notAvailable, label: title, unavailableLine: "")) }
                )
            } else if let project, let picture = project.picturePath {
                StagePicture(project: project, still: .picture(picture), label: title, unavailableLine: "Preview ready when sliced.")
            } else {
                ZStack {
                    StageBackground()
                    Image(systemName: "cube.fill")
                        .font(.system(size: 64))
                        .foregroundStyle(liveSingleTint.map { Color(red: $0.rgb.red, green: $0.rgb.green, blue: $0.rgb.blue).opacity($0.alpha) } ?? Color(white: 0.65))
                }
            }
            liveColorOverlayBadge
                .padding(.top, 14)
                .padding(.leading, 12)
                .padding(.trailing, 152)
        }
        .frame(maxWidth: .infinity)
        .frame(height: 220)
        .clipShape(.rect(cornerRadius: 16))
        .accessibilityElement(children: .contain)
        .accessibilityLabel("3D color preview")
        .accessibilityValue(livePreviewColorToken)
        .accessibilityIdentifier("print-color-preview")
    }

    @ViewBuilder private var liveColorOverlayBadge: some View {
        if published, let mapping, !mapping.filaments.isEmpty {
            let dots: [(color: Color, opacity: FilamentOpacity)] = mapping.filaments.compactMap { filament in
                if let profile = chosenProfile(part: filament) {
                    let rgb = profile.rgb
                    return (Color(red: rgb.red, green: rgb.green, blue: rgb.blue), profile.resolvedOpacity)
                }
                guard let tray = chosenTray(filament) else { return nil }
                return (tray.color, tray.resolvedOpacity)
            }
            if !dots.isEmpty {
                HStack(spacing: 6) {
                    ForEach(Array(dots.prefix(4).enumerated()), id: \.offset) { _, dot in
                        SpoolDot(color: dot.color, opacity: dot.opacity, size: 16)
                    }
                    if dots.count > 4 {
                        Text("+\(dots.count - 4)").font(.caption2.weight(.semibold))
                    }
                }
                .padding(.horizontal, 10).padding(.vertical, 6)
                .glassEffect(.regular, in: .capsule)
            }
        } else if let chosen {
            HStack(spacing: 6) {
                SpoolDot(chosen, size: 16)
                Text("\(chosen.chipSlotMaterial) · \(chosen.chipColorName)")
                    .font(.caption.weight(.medium))
                    .lineLimit(1)
            }
            .padding(.horizontal, 10).padding(.vertical, 6)
            .glassEffect(.regular, in: .capsule)
        } else if let chosenProfile {
            HStack(spacing: 6) {
                SpoolDot(chosenProfile, size: 16)
                Text(FilamentWords.title(chosenProfile)).font(.caption.weight(.medium)).lineLimit(1)
            }
            .padding(.horizontal, 10).padding(.vertical, 6)
            .glassEffect(.regular, in: .capsule)
        }
    }

    @ViewBuilder private var slicedPreviewContent: some View {
        if let previewWait {
            Text(previewWait).font(.callout).foregroundStyle(.secondary)
                .frame(maxWidth: .infinity, minHeight: 160)
        } else if shownSlice != nil, let views = estimate?.preview?.views {
            ForEach(views) { view in
                VStack(alignment: .leading, spacing: 4) {
                    if let image = Self.decodedPreviewImage(view) {
                        Image(uiImage: image).resizable().interpolation(.high).aspectRatio(contentMode: .fit)
                            .frame(maxWidth: .infinity, maxHeight: 220).background(.white, in: .rect(cornerRadius: 16))
                            .accessibilityLabel(view.label)
                    }
                    Text(view.label).font(.caption).foregroundStyle(.secondary)
                }
            }
            Text("Drawn from the sliced file Print sends.").font(.caption2).foregroundStyle(.tertiary)
        } else if isSlicing {
            Label("Slicing it to show you…", systemImage: "clock").font(.callout).foregroundStyle(.secondary)
                .frame(maxWidth: .infinity, minHeight: 160)
        } else if estimate != nil {
            Text("Update \(printer?.via ?? "your printer service") on your Mac in Settings → Printers so Counterpart can show you what will print.")
                .font(.callout).foregroundStyle(.secondary).frame(maxWidth: .infinity, minHeight: 120, alignment: .topLeading)
        } else {
            VStack(spacing: 10) {
                Text("Not sliced yet for these settings.")
                    .font(.callout).foregroundStyle(.secondary)
                if canSlice {
                    Button("Slice to Preview") { triggerSlice() }
                        .buttonStyle(.glass)
                        .accessibilityIdentifier("slice-preview-button")
                }
            }
            .frame(maxWidth: .infinity, minHeight: 160)
        }
    }

    @ViewBuilder private func materialNoticeBanner(_ text: String) -> some View {
        HStack(alignment: .top, spacing: 10) {
            Image(systemName: "exclamationmark.triangle.fill")
                .foregroundStyle(.orange)
                .padding(.top, 1)
            Text(text)
                .font(.subheadline)
                .foregroundStyle(.primary)
                .fixedSize(horizontal: false, vertical: true)
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .glassEffect(.regular.tint(.orange.opacity(0.16)), in: .rect(cornerRadius: 16))
        .accessibilityIdentifier("filament-material-notice")
    }

    @ViewBuilder private var colourSection: some View {
        let name = printer?.name ?? "the printer"
        switch filamentKind {
        case "ams" where !filaments.isEmpty || loaded.hasBlocked:
            VStack(alignment: .leading, spacing: 12) {
                HStack(spacing: 8) {
                    Text("Color").font(.headline)
                    if feedState != .loading {
                        Button { feedRetry += 1 } label: { Image(systemName: "arrow.clockwise").font(.caption.weight(.semibold)) }
                            .buttonStyle(.plain).foregroundStyle(.secondary)
                            .disabled(busy != nil)
                            .accessibilityLabel("Refresh spools")
                            .accessibilityIdentifier("refresh-filaments")
                    }
                    Spacer()
                    if let count = loaded.slotCount { Text(count).font(.caption).foregroundStyle(.secondary) }
                }
                if feedState == .done, let notice = loaded.notice {
                    materialNoticeBanner(notice)
                }
                if let chosen {
                    HStack(spacing: 12) {
                        SpoolDot(chosen, size: 34)
                        VStack(alignment: .leading, spacing: 1) {
                            Text(chosen.title).font(.body.weight(.medium))
                            Text([Format.grams(estimate?.grams), chosen.suggestion ?? estimate?.spoolNote].compactMap { $0 }.joined(separator: " · "))
                                .font(.caption).foregroundStyle(.secondary)
                        }
                        Spacer()
                    }
                } else if !filaments.isEmpty {
                    Text("Choose a spool")
                        .font(.subheadline).foregroundStyle(.secondary)
                        .accessibilityIdentifier("choose-a-spool-hint")
                }
                if !filaments.isEmpty { SpoolPickerRow(filaments: filaments, selected: manualSpoolSelection).disabled(busy != nil) }
                if let chosen { profileRow(chosenProfile, part: nil, spool: chosen) }
                if loaded.hasBlocked { blockedSpools(loaded, reading: feedState == .loading) { feedRetry += 1 } }
            }
        case "ams":
            VStack(alignment: .leading, spacing: 12) {
                HStack { Text("Color").font(.headline); Spacer(); Text("AMS").font(.caption).foregroundStyle(.secondary) }
                if feedState == .done, let notice = loaded.notice { materialNoticeBanner(notice) }
                Text(feedState == .loading ? "Reading \(name)'s spools…" : "Couldn't read \(name)'s spools, so there's nothing to choose yet.")
                    .font(.subheadline).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                if feedState != .loading { Button("Read Again") { feedRetry += 1 }.buttonStyle(.glass) }
            }
        case "single":
            VStack(alignment: .leading, spacing: 12) {
                HStack { Text("Filament").font(.headline); Spacer(); Text("No AMS").font(.caption).foregroundStyle(.secondary) }
                if feedState == .done, let notice = loaded.notice { materialNoticeBanner(notice) }
                if let loaded = filaments.first {
                    HStack(spacing: 12) {
                        SpoolDot(loaded, size: 34)
                        VStack(alignment: .leading, spacing: 1) {
                            Text("Uses the loaded filament: \(loaded.spoolName)").font(.body.weight(.medium)).fixedSize(horizontal: false, vertical: true)
                            if let grams = Format.grams(estimate?.grams) { Text(grams).font(.caption).foregroundStyle(.secondary) }
                        }
                    }
                } else {
                    Text(estimate?.spoolNote ?? "Check the loaded spool against the slicer’s preset before printing.")
                        .font(.subheadline).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                }
                profileRow(chosenProfile, part: nil, spool: filaments.first)
                Label("Want a different one? Change the spool on \(name) before you print.", systemImage: "arrow.triangle.2.circlepath")
                    .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            }
        default:
            VStack(alignment: .leading, spacing: 12) {
                HStack { Text("What's loaded?").font(.headline); Spacer(); if let g = Format.grams(estimate?.grams) { Text(g).font(.caption).foregroundStyle(.secondary) } }
                if feedState == .done, let notice = loaded.notice { materialNoticeBanner(notice) }
                // The Mac can't switch a printer that doesn't report its filament to another material yet, so it
                // prints with the profile's own; saying so beats offering choices it would refuse.
                Text(chosenProfile.map { "Prints with \(FilamentWords.title($0))’s settings. Load it before printing." } ?? project?.settings?.printDefaults?.colour?.object?["material"]?.string.map { "Uses \($0), saved in Project Settings. Load it before printing." } ?? "\(name) doesn't say which filament it has, so your Mac prints with its profile's material. Load that before you print.")
                    .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                profileRow(chosenProfile, part: nil, spool: nil)
            }
        }
    }

    /// Which filament's settings the slicer uses, and the Filament Library to choose another from.
    @ViewBuilder private func profileRow(_ current: SpareFilament?, part: ModelColourFilament?, spool: PrinterFilament?) -> some View {
        if offersProfiles {
            Button { choosingProfile = .init(part: part?.index, spool: spool) } label: {
                HStack(spacing: 12) {
                    if let current { SpoolDot(current, size: 24) }
                    else { Image(systemName: "swatchpalette").frame(width: 24).foregroundStyle(.secondary) }
                    VStack(alignment: .leading, spacing: 1) {
                        Text(current.map { FilamentWords.title($0) } ?? "Printer’s own settings").font(.subheadline.weight(.medium))
                        Text(current.map { $0.settingsSummary ?? "From your Filament Library" } ?? "Choose from your Filament Library")
                            .font(.caption.monospacedDigit()).foregroundStyle(.secondary)
                    }
                    Spacer(minLength: 0)
                    Image(systemName: "chevron.right").font(.caption.weight(.semibold)).foregroundStyle(.tertiary)
                }
                .frame(minHeight: 44).contentShape(.rect)
            }
            .buttonStyle(.plain)
            .disabled(busy != nil)
            .accessibilityElement(children: .combine)
            .accessibilityLabel(part.map { "Filament settings for \($0.name ?? "Part \($0.index)")" } ?? "Filament settings")
            .accessibilityValue([current.map { FilamentWords.title($0) } ?? "Printer’s own settings", current?.settingsSummary].compactMap { $0 }.joined(separator: ", "))
            .accessibilityIdentifier(part.map { "print-library-filament-\($0.index)" } ?? "print-library-filament")
        }
    }

    private func loadLibrary() async {
        guard store.macCapabilities.contains("filamentProfiles") else { libraryLoaded = true; return }
        if let latest = try? await store.mac.spareFilaments(), !Task.isCancelled {
            library = latest
            libraryLoaded = true
        }
    }

    /// The loaded spools that can't be used now, why, and another read of them: outside the choices, so they show even
    /// when there are none.
    private func blockedSpools(_ loaded: LoadedSpools, reading: Bool, again: @escaping () -> Void) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            UnavailableSpools(loaded.unavailable, problem: loaded.problem)
            Button("Read Again", action: again).buttonStyle(.glass).disabled(reading || busy != nil)
        }
    }

    // MARK: Colours (multi-part: one spool per part colour, as on the Mac)

    /// The spool currently chosen for one of the model's filaments.
    private func chosenTray(_ filament: ModelColourFilament) -> PrinterFilament? {
        mapping?.trays.first { $0.slot == mappingSlots[filament.index] }
    }

    /// The mapping choices as a task key, so editing a spool, or a reread that changes how to load it, re-slices the estimate.
    private var mappingSignature: String { mapping?.signature(slots: mappingSlots) ?? "" }

    /// The chosen spools come from more than one of the MCP's feeds, and this print can't take the mix.
    private var mixedFeedSources: Bool { mapping?.mixesFeeds(slots: mappingSlots) ?? false }

    /// How to load the chosen spools that need it by hand, in the companion's words.
    private var loadingNotes: [SpoolLoadingNote] {
        published ? mapping?.loadingNotes(slots: mappingSlots) ?? [] : [chosen?.loadingNote].compactMap { $0 }
    }

    /// The chosen spools in filament order, when every colour has one: what Print sends.
    private var chosenSpoolPerColour: [PrinterFilament]? { mapping?.spools(slots: mappingSlots) }

    private func colourChoice(_ filament: ModelColourFilament, mapping: ColourMapping) -> some View {
        let part = HStack(spacing: 10) {
            SpoolDot(hex: filament.colour, size: 26)
            VStack(alignment: .leading, spacing: 1) {
                Text(filament.name ?? "Part \(filament.index)").font(.body.weight(.medium))
                let wanted = [filament.colour, filament.material].compactMap { $0 }.joined(separator: " · ")
                if !wanted.isEmpty { Text(wanted).font(.caption).foregroundStyle(.secondary) }
            }
            .fixedSize(horizontal: false, vertical: true)
        }
        let spool = Menu {
            ForEach(mapping.trays) { tray in
                Button { mappingSlots[filament.index] = tray.slot } label: {
                    Text(mappingSlots[filament.index] == tray.slot ? "✓ \(Self.spoolName(tray))" : Self.spoolName(tray))
                }
                // Mixed AMS/external choices stay selectable (else no row could be the
                // first to switch source); the note below and Print say what's wrong.
                .disabled(slicedOriginal && filament.material != nil && tray.material.caseInsensitiveCompare(filament.material!) != .orderedSame)
            }
        } label: {
            HStack(spacing: 8) {
                if let tray = chosenTray(filament) { SpoolDot(tray, size: 26) }
                Text(chosenTray(filament).map(Self.spoolName) ?? "Choose a spool")
                    .multilineTextAlignment(.leading)
                    .fixedSize(horizontal: false, vertical: true)
                Image(systemName: "chevron.up.chevron.down").font(.caption.weight(.semibold))
            }
            .frame(minHeight: 44)
        }
        .disabled(mapping.trays.isEmpty || busy != nil)
        .accessibilityLabel("Spool for \(filament.name ?? "Part \(filament.index)")")
        .accessibilityValue(chosenTray(filament).map(Self.spoolName) ?? "None chosen")

        // A long part name and a long spool name each need to be legible at the same time.
        return ViewThatFits(in: .horizontal) {
            HStack(spacing: 10) {
                part
                Spacer(minLength: 4)
                Image(systemName: "arrow.right").foregroundStyle(.secondary)
                spool
            }
            VStack(alignment: .leading, spacing: 4) {
                part
                HStack(spacing: 10) {
                    Image(systemName: "arrow.turn.down.right").frame(width: 26).foregroundStyle(.secondary)
                    spool
                }
            }
        }
    }

    @ViewBuilder private var multiColours: some View {
        VStack(alignment: .leading, spacing: 12) {
            ViewThatFits(in: .horizontal) {
                HStack {
                    Text("Colors").font(.headline)
                    Spacer()
                    if let count = mapping?.report.slotCount { Text(count).font(.caption).foregroundStyle(.secondary) }
                }
                Text("Colors").font(.headline)
            }
            switch mappingState {
            case .loading:
                HStack(spacing: 8) { ProgressView().controlSize(.small); Text("Reading the printer’s filament…").foregroundStyle(.secondary) }
            case .failed(let text):
                Text(text).font(.subheadline).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                Button("Try Again") { mappingRetry += 1 }.buttonStyle(.glass)
            case .done:
                if mappingState == .done, let notice = mapping?.notice {
                    materialNoticeBanner(notice)
                }
                if let mapping, !mapping.filaments.isEmpty {
                    VStack(alignment: .leading, spacing: 14) {
                        ForEach(mapping.filaments) { filament in
                            VStack(alignment: .leading, spacing: 2) {
                                colourChoice(filament, mapping: mapping)
                                if let note = mappingNote(filament) {
                                    Text(note).font(.caption).foregroundStyle(.secondary).padding(.leading, 36)
                                }
                                if let tray = chosenTray(filament) {
                                    profileRow(chosenProfile(part: filament), part: filament, spool: tray).padding(.leading, 36)
                                }
                            }
                        }
                        if mapping.trays.isEmpty && !mapping.report.hasBlocked {
                            Text("No filament is loaded. Load a spool, then read again.").font(.subheadline).foregroundStyle(.secondary)
                            Button("Read Again") { mappingRetry += 1 }.buttonStyle(.glass)
                        }
                        if mixedFeedSources {
                            Text("One print feeds from one source: put every colour on AMS spools, or every colour on the external spool.")
                                .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                        }
                    }
                } else {
                    Text("Keeps the model’s filament assignments. The printer service confirms the loaded spools.").font(.subheadline).foregroundStyle(.secondary)
                }
                if let report = mapping?.report, report.hasBlocked { blockedSpools(report, reading: false) { mappingRetry += 1 } }
            }
        }
        .disabled(busy == "print")
    }

    /// What the person should know about this row's match, in their words (the Mac's notes).
    private func mappingNote(_ filament: ModelColourFilament) -> String? {
        if filament.colour == nil { return "The model doesn’t say this part’s colour — pick its spool." }
        guard let tray = chosenTray(filament) else { return nil }
        if let other = mapping?.filaments.first(where: { $0.index != filament.index && mappingSlots[$0.index] == tray.slot
                && $0.colour != nil && $0.colour?.caseInsensitiveCompare(filament.colour ?? "") != .orderedSame }) {
            return "Shares this spool with \(other.name ?? "Part \(other.index)") — both parts print this colour."
        }
        // The printer MCP's own words while its proposal stands; the person's other choice in another material, said plainly.
        if let note = mapping?.note(filament, slots: mappingSlots) { return note }
        if let material = filament.material, tray.material.caseInsensitiveCompare(material) != .orderedSame {
            return "Prints in \(tray.material), not \(material)."
        }
        return nil
    }

    /// "A2 · Sunflower Yellow PLA Basic", in the printer MCP's words.
    private static func spoolName(_ filament: PrinterFilament) -> String { filament.title }

    @ViewBuilder private var settingsSection: some View {
        let offersQuality = printer?.offersQuality ?? false, offersStrength = printer?.offersStrength ?? false
        VStack(alignment: .leading, spacing: 12) {
            if offersQuality || offersStrength {
                if offersQuality {
                    Text("Quality").font(.headline)
                    Picker("Quality", selection: Binding(get: { quality }, set: { quality = $0; qualityPicked = true })) { ForEach(PrintQuality.allCases, id: \.self) { Text($0.title).tag($0) } }.pickerStyle(.segmented)
                }
                if offersStrength {
                    Text("Strength").font(.headline)
                    Picker("Strength", selection: Binding(get: { strength }, set: { strength = $0; strengthPicked = true })) { ForEach(PrintStrength.allCases, id: \.self) { Text($0.title).tag($0) } }.pickerStyle(.segmented)
                }
            } else {
                HStack { Text("Quality").font(.headline); Spacer(); Text("Standard").foregroundStyle(.secondary) }
                Text(presetOnlyWords).font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            }
            if offersQuality || offersStrength, let words = project?.designerSettingsWords(quality: quality.rawValue, strength: strength.rawValue) {
                Text(words)
                    .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("designer-settings")
            }
            if let update = estimate?.ownSettingsUpdate {
                Text(update).font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            }
            if !profileLine.isEmpty { Text(profileLine).font(.caption).foregroundStyle(.secondary) }
            if offersCopies {
                Stepper(value: Binding(get: { copies ?? 1 }, set: { copies = $0; userEditedCopies = true }), in: 1...64) {
                    HStack {
                        Text("Copies").font(.headline)
                        Spacer()
                        Text(PrintPreviewPresentation.copiesDisplay(copies)).monospacedDigit().foregroundStyle(.secondary)
                    }
                }
                .accessibilityIdentifier("copies")
            }
        }
        .padding(16)
        .frame(maxWidth: .infinity, alignment: .leading)
        .glassEffect(.regular, in: .rect(cornerRadius: 24))
        .disabled(busy == "print")
    }

    // MARK: Pauses

    /// The slicer's "Add pause" through the printer's MCP (`pause_at_layers`): the printer stops by itself before
    /// each layer, as on the Mac. Only for an MCP that takes it, and not for a file that's already sliced.
    private var offersPauses: Bool { !slicedOriginal && printer?.offersLayerPauses == true }
    /// The slice's layer count, once the estimate has it — kept while editing manual pauses for the same slice inputs.
    private var layerCount: Int? {
        if let layers = estimate?.layers, layers > 1 { return layers }
        if let lastLayerCount, lastLayerCount.key == layerEstimateKey { return lastLayerCount.layers }
        return nil
    }
    private var pauseTooLate: Bool { layerCount.map { count in pauses.contains { $0 > count } } ?? false }

    /// The layers a row may take: above the pause before it and below the one after, so the list stays in order.
    private func pauseRange(_ index: Int) -> ClosedRange<Int> {
        let low = index > 0 ? pauses[index - 1] + 1 : 2
        let high = index + 1 < pauses.count ? pauses[index + 1] - 1 : (layerCount ?? 100_000)
        return low...max(low, high)
    }
    /// Room for another pause after the last one.
    private var canAddPause: Bool { pauses.count < PrintChoice.maxPauses && (pauses.max() ?? 1) < (layerCount ?? 100_000) }

    private var pauseSection: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("Manual layer stops").font(.subheadline.weight(.semibold))
            ForEach(Array(pauseRows.enumerated()), id: \.element.id) { index, row in
                HStack(spacing: 4) {
                    Button { withAnimation { pauseRows.removeAll { $0.id == row.id }; userEditedPauses = true } } label: {
                        Image(systemName: "xmark.circle.fill").font(.title3).foregroundStyle(.secondary)
                            .frame(width: 44, height: 44).contentShape(.rect)
                    }
                    .buttonStyle(.plain)
                    .padding(.leading, -10)
                    .accessibilityLabel("Remove the pause before layer \(row.layer)")
                    Button { typedLayer = String(row.layer); editingPause = index } label: {
                        HStack(spacing: 0) {
                            Text("Before layer ")
                            // A tinted capsule: the number is the thing to tap to type one.
                            Text("\(row.layer)").fontWeight(.semibold).foregroundStyle(Color.filament)
                                .padding(.horizontal, 7).padding(.vertical, 2)
                                .background(Color.filament.opacity(0.16), in: .capsule)
                            if let count = layerCount { Text(" of \(count)").foregroundStyle(.secondary) }
                        }
                        .monospacedDigit().lineLimit(1).minimumScaleFactor(0.8)
                        .frame(minHeight: 44).contentShape(.rect)
                    }
                    .buttonStyle(.plain)
                    .accessibilityHint("Type the layer")
                    Spacer(minLength: 8)
                    Stepper("Before layer \(row.layer)", value: Binding(get: { row.layer }, set: { value in
                        if let at = pauseRows.firstIndex(where: { $0.id == row.id }) { pauseRows[at].layer = value; userEditedPauses = true } }), in: pauseRange(index))
                        .labelsHidden()
                        .accessibilityIdentifier("pause-\(index)")
                }
                .foregroundStyle(layerCount.map { row.layer > $0 } == true ? .red : .primary)
            }
            if canAddPause {
                Button {
                    let next = (pauses.max() ?? 1) + 1
                    withAnimation { pauseRows.append(PauseRow(layer: min(next, layerCount ?? next))); userEditedPauses = true }
                } label: {
                    Label(pauses.isEmpty ? "Add a layer stop" : "Add another stop", systemImage: "plus.circle.fill")
                }
                .frame(minHeight: 44)
                .accessibilityIdentifier("add-pause")
            }
            Text("Use this for an extra stop before a layer. The printer waits for you to resume. The design’s automatic pauses are already included.")
                .font(.footnote).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            if pauseTooLate, let count = layerCount {
                Label("This print has \(count) layers.", systemImage: "exclamationmark.triangle.fill").font(.footnote).foregroundStyle(.red)
            }
        }
        .padding(16)
        .frame(maxWidth: .infinity, alignment: .leading)
        .glassEffect(.regular, in: .rect(cornerRadius: 24))
        .disabled(busy == "print")
        .alert("Pause before layer", isPresented: Binding(get: { editingPause != nil }, set: { if !$0 { editingPause = nil } })) {
            TextField("Layer", text: $typedLayer).keyboardType(.numberPad)
            Button("Cancel", role: .cancel) { editingPause = nil }
            Button("Done") { setTypedLayer() }
        } message: {
            Text(layerCount.map { "A layer from 2 to \($0)." } ?? "A layer from 2 up.")
        }
    }

    /// A typed layer: kept within the print, and the list sorted with no layer twice.
    private func setTypedLayer() {
        defer { editingPause = nil }
        guard let index = editingPause, pauses.indices.contains(index), let typed = Int(typedLayer.trimmingCharacters(in: .whitespaces)) else { return }
        var next = pauseRows
        next[index].layer = min(max(2, typed), layerCount ?? 100_000)
        // In order, and no layer twice (the row just typed wins).
        let edited = next[index].id
        next.sort { $0.layer < $1.layer }
        userEditedPauses = true
        withAnimation { pauseRows = next.filter { row in !next.contains { $0.layer == row.layer && $0.id == edited && row.id != edited } } }
    }

    /// Why Draft, Fine and Strength aren't offered: the update that unlocks them, in the Mac's words when it gives them.
    private var presetOnlyWords: String {
        if printer?.capabilities == nil { return "Your Mac hasn't read this printer's MCP yet, so the printer's preset is used." }
        return "Draft, Fine and Strength need a newer \(printer?.via ?? "printer MCP") on your Mac. Until then the printer's preset is used."
    }

    /// "0.20 mm layers · 2 walls · 15% default infill · Bambu PLA Basic profile": the slice's own settings, as the printer
    /// MCP reported them, once it's back. The app never guesses slicer numbers.
    private var profileLine: String {
        var parts: [String] = []
        if let layer = estimate?.layerHeightMm { parts.append(String(format: "%.2f mm layers", layer)) }
        if let walls = estimate?.wallLoops { parts.append("\(walls) walls") }
        if let infill = estimate?.infillPercent { parts.append("\(Int(saturating: infill))% default infill") }
        if let chosenProfile { parts.append("\(FilamentWords.title(chosenProfile)) settings") }
        else if let chosen { parts.append("\(chosen.displayName) profile") }
        return parts.joined(separator: " · ")
    }

    /// The last print may still be running: what Print asks to be checked first, on a Done project too. Nil when nothing.
    private var printerCheck: PrinterCheck? { project?.printerCheck(design: design) }
    /// Copies on a Mac that takes them, for a printer whose MCP really makes them (KAN-214 PR 8b).
    private var offersCopies: Bool { store.macCapabilities.contains("printCopies") && printer?.offersCopies == true }

    /// The tick is for the check drawn here, whatever the Mac says by the time it is tapped.
    private func uncertainCard(_ check: PrinterCheck) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Label("Check the previous print", systemImage: "exclamationmark.triangle.fill").font(.headline).foregroundStyle(.orange)
            Text(project?.uncertainPrintWords ?? "")
                .font(.subheadline).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            Toggle("I checked; it isn't printing this model", isOn: Binding(get: { approved == check }, set: { approved = $0 ? check : nil }))
                .disabled(busy == "print")
                .accessibilityIdentifier("print-checked")
        }
        .padding(16)
        .glassEffect(.regular.tint(.orange.opacity(0.12)), in: .rect(cornerRadius: 24))
    }

    private var isSlicing: Bool {
        if case .pending = slice.shown(for: estimateKey, fallback: nil) { return true }
        return false
    }

    private var canSlice: Bool {
        guard busy == nil, !checkingCache, !isSlicing, settled, !choosingPlate, !store.away, canPrepare else { return false }
        if !mappingReady { return false }
        if !published && (loaded.stuck != nil || filamentKind == "ams" && chosen == nil) { return false }
        if offersPauses && pauseTooLate { return false }
        return true
    }

    private var printButton: some View {
        let readyToPrint = shownSlice != nil
        return Button {
            if readyToPrint { Task { await print() } }
            else { triggerSlice() }
        } label: {
            VStack(spacing: 0) {
                if busy == "print" {
                    Text("Sending to \(printer?.name ?? "the printer")…").fontWeight(.semibold)
                } else if readyToPrint {
                    Text("Print on \(printer?.name ?? "printer")").fontWeight(.semibold)
                    if let plan = estimate?.insertPlan {
                        Text(plan.title).font(.caption).opacity(0.9)
                    } else if let done = doneAround { Text("Done around \(done)").font(.caption).opacity(0.8) }
                } else if isSlicing {
                    HStack(spacing: 8) {
                        ProgressView().controlSize(.small)
                        Text(slicedOriginal ? "Checking sliced file…" : "Slicing…").fontWeight(.semibold)
                    }
                } else if checkingCache {
                    HStack(spacing: 8) {
                        ProgressView().controlSize(.small)
                        Text("Checking…").fontWeight(.semibold)
                    }
                } else {
                    Text(slicedOriginal ? "Check Sliced File" : "Slice to Print").fontWeight(.semibold)
                }
            }
            .frame(maxWidth: .infinity).frame(height: 44)
        }
        .buttonStyle(.glassProminent)
        .controlSize(.large)
        .padding(.horizontal, 20)
        .disabled(readyToPrint ? !canPrint : !canSlice)
        .accessibilityValue(readyToPrint ? "ready" : isSlicing ? "slicing" : checkingCache ? "checking" : "needs-slice")
        .accessibilityIdentifier("print-now")
    }

    private var doneAround: String? {
        guard canPrepare, case .ready(let seconds?, _, _) = slice.shown(for: estimateKey, fallback: project?.print?.estimate) else { return nil }
        return Date().addingTimeInterval(seconds).formatted(date: .omitted, time: .shortened)
    }

    /// A multi-part model whose colours are known prints only once every colour has a spool.
    /// Keep Print waiting until the sheet can show the complete choice.
    private var mappingReady: Bool {
        guard published else { return true }
        if mappingState != .done { return false }
        return mapping?.ready(slots: mappingSlots) ?? true
    }

    private var canPrint: Bool {
        // Nothing goes to a Mac that isn't answering (X100): the sheet says so above, and Print waits.
        guard busy == nil, settled, !choosingPlate, !store.away, canPrepare else { return false }
        // Only the file shown above prints.
        if shownSlice == nil { return false }
        if let printerCheck, approved != printerCheck { return false }
        if !mappingReady { return false }
        // An AMS printer prints the spool you can see chosen here, never whatever the Mac last had set.
        if !published && (loaded.stuck != nil || filamentKind == "ams" && chosen == nil) { return false }
        // A pause after the last layer would never happen: the Mac refuses it the same way.
        if offersPauses && pauseTooLate { return false }
        return true
    }

    // MARK: Actions

    private func start() async {
        // Ensure the project is loaded before picking its printer so destinationId and mappingLoadKey settle in one pass.
        if project == nil { await store.load() }
        // Fresh capabilities: a Mac that just started reads its printers in the background (Copies depends on them).
        await store.loadPrinters()
        await store.loadCapabilities()
        await loadLibrary()
        started = true
        // Print another: the last print's quality and strength again (its printer is the project's).
        // Do not overwrite settings already initialized from a server-verified `resume` payload or edited by the user.
        if resumedFeedSource == nil && resumedMappingSource == nil {
            let previous = project?.print?.destinationId ?? project?.print?.destination?.id
            let samePrinter = previous.flatMap { store.catalog?.listed($0) } == destinationId
            if let last = project?.printSheetStart(destinationId: samePrinter ? previous : destinationId) {
                if !qualityPicked { quality = last.quality.flatMap(PrintQuality.init(rawValue:)) ?? quality }
                if !strengthPicked { strength = last.strength.flatMap(PrintStrength.init(rawValue:)) ?? strength }
                if !userEditedCopies { copies = last.copies }
            }
            // Print Another keeps the last print's pauses (the magnets go in at the same layers), as on the Mac.
            if !userEditedPauses { pauses = project?.print?.settings?.pauseBeforeLayers ?? [] }
        }
        if destinationId.isEmpty { problem = store.printerProblem ?? "No printer is set up on your Mac." }
        if let project, project.current != nil, !published { modelURL = try? await store.mac.download(project, "model.stl") }
    }

    private func choose(_ id: String) async {
        guard id != destinationId, busy == nil else { return }
        busy = "load"; problem = nil
        defer { busy = nil }
        do {
            let ticket = store.startRequest()
            // Newer news of this project already arrived: show the project as it is now, whichever printer it has.
            if !store.replace(try await store.mac.selectPrinter(projectId, destinationId: id), ticket: ticket) { await store.reload(projectId) }
        } catch let failure as CompanionError { problem = failure.message; return }
        catch { problem = CompanionError.unreachable.message; return }
    }

    // Print Another comes back through the MCP. A local slot number cannot identify a spool.
    static func suggestedSlot(_ reported: [PrinterFilament], for printer: String?) -> Int? {
        let matches = reported.filter { $0.suggested == true && $0.destinationId == printer }
        return matches.count == 1 ? matches.first?.slot : nil
    }

    private var manualSpoolSelection: Binding<Int?> {
        Binding(get: { spool }, set: { next in
            spool = next
            userPickedSlot = next != nil
            userPickedNotice = next != nil ? loaded.notice : nil
        })
    }

    private func applyResume(_ resume: PrintResumeSettings?, filamentIndices: [Int]) {
        guard let update = PrintPreviewPresentation.resumeUpdate(
            from: resume,
            slicedOriginal: slicedOriginal,
            offersQuality: !slicedOriginal && printer?.offersQuality == true,
            offersStrength: !slicedOriginal && printer?.offersStrength == true,
            offersCopies: offersCopies,
            offersPauses: offersPauses,
            offersCustomFilaments: store.macCapabilities.contains("filamentProfiles") && printer?.capabilities?.customFilaments == true && !slicedOriginal,
            qualityPicked: qualityPicked,
            strengthPicked: strengthPicked,
            userEditedCopies: userEditedCopies,
            userEditedPauses: userEditedPauses,
            userEditedProfile: userEditedProfile,
            userEditedPartProfiles: userEditedPartProfiles,
            filamentIndices: filamentIndices
        ) else { return }
        if let q = update.quality { quality = q }
        if let s = update.strength { strength = s }
        if let c = update.copies { copies = c }
        if let layers = update.pauseBeforeLayers { pauses = layers }
        if let singleProfile = update.libraryFilamentId { profile = singleProfile }
        if let partMap = update.partLibraryFilamentIds {
            for (index, id) in partMap { partProfiles[index] = id }
        }
    }

    private func loadFilaments(for key: String) async {
        guard !Task.isCancelled, key == feedLoadKey else { return }
        // Another printer, plate or design starts over; Read Again keeps the spools on screen until the answer.
        if feedFrom != feedSource {
            loaded = .init(); spool = nil; userPickedSlot = false; userPickedNotice = nil; feedFrom = ""
            resumedFeedSource = nil; profile = nil; userEditedProfile = false
        }
        feedState = .loading
        guard project != nil, !published, !destinationId.isEmpty, canPrepare else { return }
        let id = destinationId
        let currentSource = feedSource
        do {
            let reported = try await store.mac.filaments(projectId)
            guard key == feedLoadKey, id == destinationId, !Task.isCancelled else { return }
            let latest = try reported.checked(for: id)
            // Keep a manual override only for the same notice state; an automatic pick never survives a notice that removes suggestion.
            let resolved = PrintPreviewPresentation.initialSingleSpoolSlot(
                menu: latest,
                for: id,
                keeping: chosen,
                userPicked: userPickedSlot,
                previousNotice: userPickedNotice
            )
            spool = resolved
            if !userPickedSlot || resolved == nil || latest.notice != userPickedNotice {
                userPickedSlot = false
                userPickedNotice = nil
            }
            loaded = latest
            spools[id] = latest
            feedFrom = currentSource
            if resumedFeedSource != currentSource {
                resumedFeedSource = currentSource
                applyResume(latest.resume, filamentIndices: [])
            }
            completedReads += 1
            feedState = .done
        } catch let failure as SpoolReportError {
            feedState = .failed(failure.rawValue)
        } catch let failure as CompanionError {
            guard key == feedLoadKey, id == destinationId, !Task.isCancelled else { return }
            feedState = .failed(failure.message)
        } catch {
            guard key == feedLoadKey, id == destinationId, !Task.isCancelled else { return }
            feedState = .failed(CompanionError.unreachable.message)
        }
    }

    /// What a single-spool filament read is for: this printer, readiness, plate and design; and which read of it this is.
    private var feedSource: String {
        "\(project != nil)#\(canPrepare)#\(published)#\(project?.selectedPlate?.id ?? "")#\(destinationId)#\(project?.current?.model ?? "")#\(project?.mediaVersionTag ?? "")#\(design ?? "")#\(Int64(project?.updatedAtMs ?? 0))"
    }
    private var feedLoadKey: String { "\(feedSource)#\(feedRetry)" }

    /// What the spool rows are for: this printer, plate and design. The mapping reloads when any of them changes, or on Read Again.
    private var mappingSource: PartSpoolsRequest.Source {
        .init(canPrepare: canPrepare, published: published, plate: project?.selectedPlate?.id, destination: destinationId,
              version: project?.mediaVersion ?? 0, design: design)
    }
    private var mappingLoadKey: PartSpoolsRequest { .init(source: mappingSource, retry: mappingRetry) }

    /// The spool per colour for a multi-part model; the suggestions arrive chosen. A reply for another
    /// printer, plate or model version (a change while it ran) is dropped, never shown or sent.
    private func loadMapping(for key: PartSpoolsRequest) async {
        guard !Task.isCancelled, key == mappingLoadKey else { return }
        guard project != nil, canPrepare else { mapping = nil; mappingSlots = [:]; return }
        guard published, !destinationId.isEmpty else { return }
        let id = destinationId
        // Another printer, plate or design starts over; Read Again keeps the choices whose spools are still available.
        if mappingFrom.map({ key.source.keepsChoices(of: $0) }) != true {
            mapping = nil; mappingSlots = [:]; mappingFrom = nil
            resumedMappingSource = nil; partProfiles = [:]; userEditedPartProfiles = []
        }
        mappingState = .loading
        do {
            let latest = try await store.mac.colourMapping(projectId)
            guard !Task.isCancelled, key == mappingLoadKey, id == destinationId else { return }
            try latest.check(for: id)
            mappingSlots = latest.slots(keeping: mapping, chosen: mappingSlots)
            mapping = latest
            spools[id] = latest.report
            mappingFrom = mappingSource
            if resumedMappingSource.map({ key.source.keepsChoices(of: $0) }) != true {
                resumedMappingSource = key.source
                applyResume(latest.resume, filamentIndices: latest.filaments.map(\.index))
            }
            completedReads += 1
            mappingState = .done
        } catch let failure as SpoolReportError {
            mapping = nil; mappingSlots = [:]
            mappingState = .failed(failure.rawValue)
        } catch let failure as CompanionError {
            guard !Task.isCancelled, key == mappingLoadKey, id == destinationId, failure.code != "cancelled" else { return }
            mapping = nil; mappingSlots = [:]
            mappingState = .failed(failure.message)
        } catch {
            guard !Task.isCancelled, key == mappingLoadKey, id == destinationId else { return }
            mapping = nil; mappingSlots = [:]
            mappingState = .failed("Couldn’t match this model’s colours to the loaded spools.")
        }
    }

    private var resolvedCopies: Int? {
        PrintPreviewPresentation.resolvedCopies(
            slicedOriginal: slicedOriginal,
            offersCopies: offersCopies,
            copies: copies,
            hasSavedDefaultCopies: project?.settings?.printDefaults?.copies != nil
        )
    }

    /// The model, printer and settings an estimate is for. Only an estimate for exactly these is shown. The design too:
    /// another one can be the very same plate of the same file. The chosen spools are part of it, so changing one drops the
    /// old estimate and slices again.
    private var effectiveQuality: PrintQuality { !slicedOriginal && printer?.offersQuality == true ? quality : .standard }
    private var effectiveStrength: PrintStrength { !slicedOriginal && printer?.offersStrength == true ? strength : .standard }
    private var layerEstimateKey: String { "\(project?.selectedPlate?.id ?? "")#\(project?.mediaVersion ?? 0)#\(design ?? "")#\(destinationId)#\(canPrepare)#\(slicedOriginal)#\(effectiveQuality)#\(effectiveStrength)#\(resolvedCopies.map(String.init) ?? "profile")#\(published ? mappingSignature : "")#\(published ? mapping?.modelVersion ?? "" : "")#\(published ? "" : String(describing: printColour))#\(profileKey)" }
    private var estimateKey: String { "\(layerEstimateKey)#\(offersPauses ? pauses.map(String.init).joined(separator: ",") : "")" }
    private var estimateLoadKey: String { "\(estimateKey)|\(settled)|\(completedReads)" }
    /// The slice estimate on screen: always for these settings, or pending.
    private var estimate: SliceEstimate? { slice.estimate(for: estimateKey) }

    /// Only show a slicing wait or failure once an estimate could actually start.
    private var previewWait: String? {
        guard !destinationId.isEmpty, canPrepare else { return "Choose a printer to see the preview." }
        guard project?.current != nil else { return "Waiting for the model." }
        switch published ? mappingState : feedState {
        case .failed: return "Read the spools again to see the preview."
        case .loading: return "Reading the printer’s spools…"
        case .done: break
        }
        guard settled else { return "Reading the printer’s spools…" }
        if !mappingReady { return mapping?.stuck ?? "Check the spool for each colour to see the preview." }
        if !published, let stuck = loaded.stuck { return stuck }
        if !published && filamentKind == "ams" && chosen == nil { return "Choose a spool to see the preview." }
        return nil
    }

    private func loadCachedOrAlreadySliced(for request: String) async {
        guard !Task.isCancelled, request == estimateLoadKey else { return }
        guard previewWait == nil, !store.away, estimate == nil else {
            checkingCache = false
            return
        }
        if slicedOriginal {
            // Already-sliced 3MF: inspect/reuse immediately (0 slice_stl calls) without forcing "Slice to Print".
            await refreshEstimate(for: request)
            return
        }
        let key = estimateKey
        checkingCache = true
        defer { if request == estimateLoadKey { checkingCache = false } }
        var lookup: MacConnection.CachedEstimateResult = .miss
        for attempt in 0...1 {
            do {
                lookup = try await store.mac.cachedEstimate(projectId, destinationId: destinationId, choice: choice(), overrideDefaults: true)
                break
            } catch is CancellationError {
                return
            } catch {
                if attempt == 0 && !Task.isCancelled && request == estimateLoadKey {
                    try? await Task.sleep(for: .milliseconds(1500))
                    continue
                }
                lookup = .miss
            }
        }
        guard !Task.isCancelled, request == estimateLoadKey else { return }
        switch lookup {
        case .running:
            checkingCache = false
            await refreshEstimate(for: request)
        case .hit(let next):
            guard isForThisPrinter(next), sheetDesign.accepts(next.designId, for: project) else { return }
            slice.restore(next, for: key, request: request, currentRequest: estimateLoadKey)
        case .miss:
            break
        }
    }

    private func triggerSlice() {
        guard canSlice else { return }
        let request = estimateLoadKey
        sliceTask?.cancel()
        sliceTask = Task { await refreshEstimate(for: request) }
    }

    private func refreshEstimate(for request: String) async {
        guard !Task.isCancelled, request == estimateLoadKey else { slice.cancelPending(for: request); return }
        guard previewWait == nil else { slice.forget(); return }
        let key = estimateKey
        slice.start(key, request: request)
        defer { slice.cancelPending(for: request) }
        guard !Task.isCancelled, request == estimateLoadKey, previewWait == nil else { return }
        do {
            let next = if chosenProfile != nil || libraryIds != nil {
                try await store.mac.estimate(projectId, destinationId: destinationId, choice: choice(), overrideDefaults: true)
            } else { try await store.mac.client.estimate(projectId, destinationId: destinationId,
                                                           quality: !slicedOriginal && printer?.offersQuality == true ? quality : .standard,
                                                           strength: !slicedOriginal && printer?.offersStrength == true ? strength : .standard,
                                                           copies: resolvedCopies, overrideDefaults: true,
                                                           filaments: published ? chosenSpoolPerColour ?? [] : [],
                                                           filamentsModelVersion: published ? mapping?.modelVersion : nil,
                                                           colour: published ? nil : printColour, pauseBeforeLayers: offersPauses ? pauses : [])
            }
            guard !Task.isCancelled, request == estimateLoadKey else { return }
            guard isForThisPrinter(next) else {
                slice.fail(key, "The preview was for another printer. Check the selected printer and try again.")
                return
            }
            guard sheetDesign.accepts(next.designId, for: project) else {
                // Another design is on the page by now. Reading the project starts the preview again for that one, once the
                // Mac names it; until then this sheet stays on its own.
                await store.reload(projectId)
                guard !Task.isCancelled, request == estimateLoadKey else { return }
                slice.fail(key, PrintSheetDesign.changed)
                return
            }
            slice.finish(key, next)
            if shownSlice != nil { previewMode = .sliced }
        } catch let failure as CompanionError {
            guard !Task.isCancelled, request == estimateLoadKey, failure.code != "cancelled" else { return }
            if failure.isUnsupported { slice.unsupported(key) } else { slice.fail(key, failure.message) }
        } catch {
            // Any other failure still ends the wait: the sheet never stays on "Slicing…" forever.
            guard !Task.isCancelled, request == estimateLoadKey else { return }
            slice.fail(key, CompanionError.unreachable.message)
        }
    }

    /// The printer's spools, and a multi-colour model's mapping to them, have answered: what Print would slice is known.
    private var settled: Bool {
        guard busy != "load" else { return false }
        return published ? mappingState == .done && mappingFrom == mappingSource : feedState == .done && feedFrom == feedSource
    }

    /// Everything chosen on this sheet, as Print sends it and as a preview with library filaments is sliced.
    private func choice(checked: Bool = false, slice: String? = nil, design: String? = nil, printCheckId: String? = nil) -> PrintChoice {
        // A multi-part model prints from the spool chosen for each colour, bound to the model version
        // those choices were made against; with no complete mapping the companion's own matching applies.
        let perColour = published ? chosenSpoolPerColour : nil
        return PrintChoice(colour: published ? nil : printColour,
                           quality: !slicedOriginal && printer?.offersQuality == true ? quality : .standard,
                           strength: !slicedOriginal && printer?.offersStrength == true ? strength : .standard,
                           checked: checked, copies: resolvedCopies,
                           pauseBeforeLayers: offersPauses ? pauses : [],
                           filaments: perColour ?? [],
                           filamentsModelVersion: perColour != nil ? mapping?.modelVersion : nil,
                           sliceSha256: slice, designId: design, printCheckId: printCheckId,
                           libraryFilamentId: chosenProfile?.id, libraryFilamentIds: libraryIds)
    }

    private func print() async {
        guard canPrint else { return }
        // The check on screen when Print was pressed (`canPrint`: it is ticked). Only this one is ever sent.
        let check = printerCheck
        busy = "print"; problem = nil
        defer { busy = nil }
        // Whether this Mac checks the previewed printer before it prints: asked again when it hasn't said yet.
        let previewed = estimateKey, seen = shownSlice, design = estimate?.designId
        if !store.capabilitiesLoaded { await store.loadCapabilities() }
        // The printer and design the preview on screen was made for, taken with its slice: Print never goes to another (#913),
        // and never sends another design's identical file. Nor after another send came into doubt, or this one was settled.
        guard check == printerCheck, previewed == estimateKey, let hash = shownSlice, hash == seen, estimate?.designId == design,
              let printerId = estimate?.destinationId else { return }
        let choice = choice(checked: check != nil, slice: hash, design: design, printCheckId: check?.id)
        do {
            let ticket = store.startRequest()
            store.replace(try await store.mac.client.print(projectId, choice: choice, overrideDefaults: true, expectedPlate: project?.selectedPlate?.id,
                                                           expectedDestinationId: store.macCapabilities.contains("defaultPrinter") ? printerId : nil), ticket: ticket)
            dismiss()
        } catch let failure as CompanionError {
            if failure.needsPairing { dismiss(); store.onPair(); return }
            problem = failure.message
            await followTheMac()
        } catch {
            problem = CompanionError.unreachable.message
            await followTheMac()
        }
    }

    /// A print that was refused may have been about another printer or model than the Mac has now: read both again, so the
    /// sheet shows the printer Print would use and previews it before anything can be sent.
    private func followTheMac() async {
        busy = "check"
        // One tick is for one Print: one that failed may still have reached the printer.
        approved = nil
        if let failure = await store.reload(projectId), failure.isUnreachable { return }
        await store.loadPrinters()
    }
}

/// What a model's part spools are read for. A retry is another read of the same source.
struct PartSpoolsRequest: Equatable {
    struct Source: Equatable {
        var canPrepare: Bool
        var published: Bool
        var plate: String?
        var destination: String
        /// `mediaVersion`: any finished pass changes it, also one that left the same design.
        var version: Double
        /// `current.designId`. Another design can be the very same file, in other colours.
        var design: String?

        /// Whether the spools chosen for `earlier` can still stand; the new read then keeps the ones still loaded and still
        /// chosen for this version of the model. Another printer, plate or design starts over.
        func keepsChoices(of earlier: Source) -> Bool {
            guard canPrepare == earlier.canPrepare, published == earlier.published, plate == earlier.plate,
                  destination == earlier.destination else { return false }
            return Project.sameDesign(design, earlier.design) ?? (version == earlier.version)
        }
    }
    var source: Source
    var retry: Int
}

/// The Filament Library filaments that suit a spool, to print with one's settings.
struct FilamentProfilePicker: View {
    let library: [SpareFilament]
    /// The loaded spool's material; nil when the printer doesn't say what is loaded.
    let material: String?
    let selected: String?
    let choose: (String?) -> Void
    @State private var query = ""
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            List {
                Section {
                    row(nil, id: "print-profile-none") {
                        VStack(alignment: .leading, spacing: 2) {
                            Text("Printer’s own settings").font(.headline)
                            Text("The preset \(material == nil ? "your printer service uses" : "for the loaded spool")").font(.caption).foregroundStyle(.secondary)
                        }
                    }
                }
                Section {
                    let shown = library.filter { FilamentWords.matches($0, query) }
                    ForEach(shown) { spool in row(spool.id, id: "print-profile-\(spool.id)") { FilamentSummaryRow(spool: spool) } }
                    if shown.isEmpty {
                        Text(library.isEmpty ? "No \(material.map(FilamentWords.family) ?? "") filament in your library yet." : "No matching filaments.").foregroundStyle(.secondary)
                    }
                } header: { Text("Filament Library") } footer: {
                    if let material { Text("Only \(FilamentWords.family(material)) filaments are listed, because that is what is loaded.") }
                }
            }
            .searchable(text: $query, prompt: "Name, brand or material")
            .navigationTitle("Filament Settings").navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } } }
        }
        .preferredColorScheme(.dark)
    }

    private func row(_ value: String?, id: String, @ViewBuilder content: () -> some View) -> some View {
        Button { choose(value); dismiss() } label: {
            HStack {
                content()
                Spacer(minLength: 0)
                if selected == value { Image(systemName: "checkmark").fontWeight(.semibold).foregroundStyle(Color.filament) }
            }
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(selected == value ? .isSelected : [])
        .accessibilityIdentifier(id)
    }
}

/// One "Pause before layer" row, with an identity of its own so removing or reordering animates the right row.
struct PauseRow: Identifiable, Equatable {
    var id = UUID()
    var layer: Int
}

/// One printer in the sheet's row: name, model, whether it's ready, and every spool it reported.
struct PrinterChoice: View {
    let printer: PrinterDestination
    let selected: Bool
    var loaded = LoadedSpools()

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Image(systemName: "printer.fill").font(.title3)
                Spacer()
                Circle().fill(printer.isReady == true ? Color.okGreen : printer.isOffline || printer.isMonitoring ? Color.gray : Color.orange).frame(width: 8, height: 8)
            }
            Text(printer.name).font(.headline).lineLimit(1)
            if loaded.slotCount != nil { SpoolDots(loaded: loaded, size: 12) }
            else {
                Text(printer.isOffline ? "Offline" : printer.isMonitoring ? "Monitoring" : printer.capabilities?.filaments == "none" ? "Filament not reported" : " ")
                    .font(.caption2).foregroundStyle(.secondary)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(14)
        .glassEffect(selected ? .regular.tint(Color.filament.opacity(0.35)).interactive() : .regular.interactive(), in: .rect(cornerRadius: 22))
        .overlay { if selected { RoundedRectangle(cornerRadius: 22).strokeBorder(Color.filament, lineWidth: 2) } }
        .opacity(printer.isOffline ? 0.5 : 1)
        .accessibilityElement(children: .combine)
        .accessibilityLabel("\(printer.name), \(PrinterWords.readiness(printer).lowercased())")
    }
}

/// The AMS slots and the external spool, the chosen one ringed.
struct SpoolPickerRow: View {
    let filaments: [PrinterFilament]
    @Binding var selected: Int?

    var body: some View {
        // Two AMS units and an external spool don't fit across a phone; the row scrolls.
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 12) {
                ForEach(filaments) { spool in
                    let isSelected = selected == spool.slot
                    Button { selected = spool.slot } label: {
                        VStack(spacing: 4) {
                            SpoolDot(spool, size: 34, selected: isSelected)
                            VStack(spacing: 1) {
                                Text(spool.chipSlotMaterial)
                                    .font(.caption2.weight(.semibold))
                                    .foregroundStyle(isSelected ? .primary : .secondary)
                                    .lineLimit(1)
                                    .minimumScaleFactor(0.8)
                                Text(spool.chipColorName)
                                    .font(.caption2)
                                    .foregroundStyle(.secondary)
                                    .lineLimit(1)
                                    .minimumScaleFactor(0.75)
                            }
                            .frame(minWidth: 58, maxWidth: 84)
                        }
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("\(spool.slotLabel), \(spool.spoolName)")
                    .accessibilityValue("\(spool.chipSlotMaterial), \(spool.chipColorName)")
                    .accessibilityIdentifier("spool-chip-\(spool.slot)")
                    .accessibilityAddTraits(isSelected ? .isSelected : [])
                }
            }
            // Room for the ring around the chosen spool, which the scroll view would cut.
            .padding(.horizontal, 5).padding(.top, 5)
            .frame(minWidth: 280)
        }
    }
}

struct MaterialChip: View {
    let name: String, selected: Bool, note: String?
    var body: some View {
        HStack(spacing: 5) {
            if selected { Image(systemName: "checkmark").font(.caption.weight(.bold)) }
            Text(name).font(.subheadline.weight(.semibold))
            if let note { Text(note).font(.caption2.weight(.semibold)).opacity(0.75) }
        }
        .lineLimit(1).fixedSize()
        .padding(.horizontal, 14).padding(.vertical, 9)
        .foregroundStyle(selected ? .white : .primary)
        .glassEffect(selected ? .regular.tint(Color.filament).interactive() : .regular.interactive(), in: .capsule)
    }
}

/// The print bed's perspective lines under the model.
struct BedGrid: View {
    var body: some View {
        Canvas { ctx, size in
            for i in 0...14 {
                let x = size.width * CGFloat(i) / 14
                var p = Path(); p.move(to: .init(x: size.width / 2 + (x - size.width / 2) * 0.55, y: 0)); p.addLine(to: .init(x: x, y: size.height))
                ctx.stroke(p, with: .color(.white.opacity(0.18)), lineWidth: 1)
            }
            for j in 0...4 {
                let y = size.height * CGFloat(j) / 4
                var p = Path(); p.move(to: .init(x: 0, y: y)); p.addLine(to: .init(x: size.width, y: y))
                ctx.stroke(p, with: .color(.white.opacity(0.12)), lineWidth: 1)
            }
        }
    }
}

/// Chips that wrap onto the next line.
struct FlowRow: Layout {
    var spacing: CGFloat = 8
    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let width = proposal.width ?? .infinity
        var x: CGFloat = 0, y: CGFloat = 0, row: CGFloat = 0, widest: CGFloat = 0
        for view in subviews {
            let size = view.sizeThatFits(.unspecified)
            if x > 0 && x + size.width > width { y += row + spacing; x = 0; row = 0 }
            x += size.width + spacing; row = max(row, size.height); widest = max(widest, x - spacing)
        }
        return CGSize(width: min(widest, width), height: y + row)
    }
    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        var x = bounds.minX, y = bounds.minY, row: CGFloat = 0
        for view in subviews {
            let size = view.sizeThatFits(.unspecified)
            if x > bounds.minX && x + size.width > bounds.maxX { y += row + spacing; x = bounds.minX; row = 0 }
            view.place(at: CGPoint(x: x, y: y), proposal: .unspecified)
            x += size.width + spacing; row = max(row, size.height)
        }
    }
}

/// What the preview's estimate shows: a slice for exactly these settings, pending while it runs, or the
/// failure. The pass's own estimate stands in only on a Mac without the estimate route.
struct EstimateState: Equatable {
    enum Shown: Equatable { case idle, pending, failed(String), ready(seconds: Double?, grams: Double?, layers: Int?) }
    private(set) var key = ""
    /// The specific load key (`estimateLoadKey`, including `settled` and `completedReads`) for the current attempt.
    private(set) var request = ""
    private(set) var result: SliceEstimate?
    private(set) var failure: String?
    private(set) var older = false

    mutating func start(_ key: String, request: String? = nil) {
        let nextRequest = request ?? key
        if key != self.key || nextRequest != self.request { result = nil }
        // A retry with the same selections is pending even if its previous request failed.
        failure = nil
        self.key = key
        self.request = nextRequest
    }
    mutating func finish(_ key: String, _ estimate: SliceEstimate) { guard key == self.key else { return }; result = estimate; failure = nil }
    /// A lookup never started a slice. Bind its verified result directly, without showing a pending
    /// slice or replacing a manual attempt that started while the lookup was in flight.
    mutating func restore(_ estimate: SliceEstimate, for key: String, request: String, currentRequest: String) {
        // A reconnect can recover the exact file the Mac finished while this client was offline.
        guard request == currentRequest, self.request != request || failure != nil else { return }
        older = false
        start(key, request: request)
        finish(key, estimate)
    }
    mutating func fail(_ key: String, _ message: String) { guard key == self.key else { return }; result = nil; failure = message }
    mutating func unsupported(_ key: String) { guard key == self.key else { return }; older = true }
    /// Clears a pending wait started for an obsolete or cancelled request without disturbing a newer attempt or a settled result.
    mutating func cancelPending(for request: String) {
        guard self.request == request, result == nil, failure == nil, !older else { return }
        forget()
    }
    mutating func forget() { key = ""; request = ""; result = nil; failure = nil }

    func estimate(for key: String) -> SliceEstimate? { key == self.key ? result : nil }

    func shown(for key: String, fallback: Project.PrintEstimate?) -> Shown {
        if older { return .ready(seconds: fallback?.seconds, grams: fallback?.grams, layers: nil) }
        guard key == self.key else { return .idle }
        if let result { return .ready(seconds: result.seconds, grams: result.grams, layers: result.layers) }
        if let failure { return .failed(failure) }
        return .pending
    }
}

