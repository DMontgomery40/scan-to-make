import SwiftUI
import AppKit
import CounterpartKit
#if canImport(ControlKit)
import ControlKit
#endif

// The print sheet (PRD §7.3, screens/mac-print.jpg): the same choices as the phone's (§5.5) laid out as a
// sheet. Printer cards, the model's preview, colours, quality and strength, and Print on *printer*. The printer MCP's
// own confirmation is what the person answers. The printer MCP slices and prints; the companion gives the estimate and
// carries the settings.

/// A snapshot of the library when Print Together opens. Colours follow the order projects are picked.
struct PlatePlan: Identifiable {
    static let limit = 64
    let id: String
    let printer: PrinterDestination
    let projects: [Project]
    private(set) var selected: [String]
    private var groups: [String: UUID]
    var shared = false

    static func canUse(_ project: Project) -> Bool {
        guard [.ready, .printed, .confirmed, .sent, .failed].contains(project.state),
              project.current?.draft == nil, !project.printNeedsCheck,
              let url = project.modelURL, url.pathExtension.lowercased() == "stl",
              let file = try? url.resourceValues(forKeys: [.isRegularFileKey, .isReadableKey, .fileSizeKey]) else { return false }
        return file.isRegularFile == true && file.isReadable == true && (file.fileSize ?? 0) > 0
    }

    init(starting project: Project, printer: PrinterDestination, library: [Project], busy: Set<String>) {
        id = project.id
        self.printer = printer
        projects = [project] + library.filter { $0.id != project.id && !busy.contains($0.id) && Self.canUse($0) }
        selected = [project.id]
        groups = [project.id: UUID()]
    }

    mutating func toggle(_ project: Project) {
        guard project.id != id else { return }
        if groups.removeValue(forKey: project.id) != nil {
            selected.removeAll { $0 == project.id }
        } else if selected.count < Self.limit {
            selected.append(project.id)
            groups[project.id] = UUID()
        }
    }

    /// Joining another colour or separating one project never renumbers the remaining colours out of sequence.
    mutating func useColour(for id: String, matching other: String?) {
        groups[id] = other.flatMap { groups[$0] } ?? UUID()
    }

    var exceededSpoolLimit: Int? {
        guard let limit = printer.capabilities?.plateFilamentLimit, !shared, Set(groups.values).count > limit else { return nil }
        return limit
    }

    var items: [PlateLayoutItem] {
        var numbers = [UUID: Int]()
        return selected.compactMap { id in
            guard let project = projects.first(where: { $0.id == id }), let group = groups[id] else { return nil }
            let number = numbers[group] ?? (numbers.count + 1)
            numbers[group] = number
            return PlateLayoutItem(id: id, updatedAtMs: project.updatedAtMs, filament: shared ? 1 : number)
        }
    }
}

/// Give the created project an entirely fresh print sheet, including its own preview, model and spool choices.
struct PrintSheet: View {
    let opened: Project
    @ObservedObject var model: ObjectsModel
    @State private var plan: PlatePlan?
    @State private var made: Project?

    var body: some View {
        ProjectPrintSheet(opened: made ?? opened, model: model, createdPlate: made != nil) { project, printer in
            plan = PlatePlan(starting: project, printer: printer, library: model.ordered, busy: model.working)
        }
        .id(made?.id ?? opened.id)
        .sheet(item: $plan) { selection in
            ChoosePlateProjects(plan: selection, model: model) { result in
                plan = nil
                if let result { made = result }
            }
        }
    }
}

private struct ChoosePlateProjects: View {
    @State var plan: PlatePlan
    @ObservedObject var model: ObjectsModel
    let finish: (Project?) -> Void
    @State private var search = ""
    @State private var creating = false
    @State private var error: String?
    @State private var checkLibrary = false

    var body: some View {
        let items = plan.items
        let filtered = plan.projects.filter { $0.id == plan.id || search.isEmpty || $0.words.title.localizedCaseInsensitiveContains(search) }
        VStack(alignment: .leading, spacing: 14) {
            Text("Print Together").font(.title2.bold())
            Text("Give each model its own spot on one plate for \(plan.printer.name). The original projects stay unchanged.")
                .foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            Picker("Spools", selection: $plan.shared) {
                Text("A spool per project").tag(false)
                Text("One shared spool").tag(true)
            }
            .pickerStyle(.segmented).labelsHidden().disabled(creating || checkLibrary)
            if plan.projects.count > 1 {
                TextField("Find a project", text: $search).textFieldStyle(.roundedBorder)
                ScrollView {
                    LazyVStack(spacing: 0) {
                        ForEach(filtered) { project in
                            projectRow(project, items: items)
                            Divider()
                        }
                        if filtered.count == 1 { Text("No other matching projects.").foregroundStyle(.secondary).padding() }
                    }
                }
                .frame(height: 252)
                Text("\(items.count) selected · \(Set(items.map(\.filament)).count) \(Set(items.map(\.filament)).count == 1 ? "color" : "colors")")
                    .font(.headline).monospacedDigit()
                Text(plan.shared ? "Choose one spool for the whole plate in the preview." :
                        "Use the same color number to share a spool. Choose the spools in the preview.")
                    .font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            } else {
                ContentUnavailableView("Add another STL project", systemImage: "square.stack.3d.up",
                                       description: Text("Other local STL projects appear here when their models are ready."))
                    .frame(height: 160)
            }
            if let limit = plan.exceededSpoolLimit {
                Label("This printer supports up to \(limit) colors on one plate. Share a spool or choose fewer projects.",
                      systemImage: "exclamationmark.triangle.fill")
                    .foregroundStyle(.orange).fixedSize(horizontal: false, vertical: true)
            } else if let error {
                Label(error, systemImage: "exclamationmark.triangle.fill")
                    .foregroundStyle(.orange).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
            }
            HStack {
                if creating { ProgressView("Creating plate…").controlSize(.small) }
                Spacer()
                Button(checkLibrary ? "Close" : "Cancel") { finish(nil) }
                    .keyboardShortcut(.cancelAction).disabled(creating)
                Button("Create Plate") { create() }.buttonStyle(.glassProminent)
                    .disabled(items.count < 2 || plan.exceededSpoolLimit != nil || creating || checkLibrary)
                    .accessibilityIdentifier("create-plate")
            }
            .controlSize(.large)
        }
        .padding(24).frame(width: 540).tint(.filament).interactiveDismissDisabled(creating)
    }

    private func projectRow(_ project: Project, items: [PlateLayoutItem]) -> some View {
        let item = items.first { $0.id == project.id }
        let title = project.words.title
        return HStack(spacing: 10) {
            Toggle(isOn: Binding(get: { item != nil }, set: { _ in plan.toggle(project) })) {
                HStack(spacing: 10) {
                    Group {
                        if let picture = project.thumbnailURL { FileImage(url: picture, version: project.mediaVersion) }
                        else { Image(systemName: "cube").foregroundStyle(.secondary) }
                    }
                    .frame(width: 36, height: 36).background(.quaternary, in: .rect(cornerRadius: 8)).clipped()
                    Text(title).lineLimit(2).multilineTextAlignment(.leading)
                }
            }
            .toggleStyle(.checkbox)
            .disabled(project.id == plan.id || (item == nil && items.count >= PlatePlan.limit))
            .accessibilityIdentifier("plate-project-\(project.id)")
            Spacer(minLength: 4)
            if !plan.shared, let item {
                Menu("Color \(item.filament)") {
                    Button("Use its own spool") { plan.useColour(for: item.id, matching: nil) }
                    Divider()
                    ForEach(items.filter { $0.filament != item.filament }, id: \.id) { other in
                        if let match = plan.projects.first(where: { $0.id == other.id }) {
                            Button("Share with \(match.words.title)") { plan.useColour(for: item.id, matching: other.id) }
                        }
                    }
                }
                .fixedSize().accessibilityLabel("Color for \(title)").accessibilityValue("Color \(item.filament)")
            }
        }
        .padding(.vertical, 7).padding(.horizontal, 4).disabled(creating || checkLibrary)
    }

    private func create() {
        guard !creating, !checkLibrary, plan.exceededSpoolLimit == nil else { return }
        creating = true
        error = nil
        Task {
            do { finish(try await model.makePlate(plan)) }
            catch {
                creating = false
                // A lost reply may follow a successful creation. Never replay the request.
                if error is ControlClientError || (error as? ControlRemoteError)?.code == "timed-out" {
                    checkLibrary = true
                    self.error = "Counterpart couldn’t confirm the new plate. Check your projects before creating another one."
                    model.wake()
                } else { self.error = ObjectsModel.sentence(for: error) }
            }
        }
    }
}

/// A retry is another read of the same source. A different printer, plate or design starts a new selection.
struct PrintInventoryRequest: Equatable {
    struct Source: Equatable {
        let project: String
        let destination: String?
        let plate: String?
        let file: URL?
        let version: Double
        let published: Bool
        let filamentMode: String?
        /// `current.designId`. Another design can be the very same file, and a pass writes its file before the project says
        /// which design that is.
        var design: String? = nil

        /// Whether the spools chosen for `earlier` can still stand; the new read then keeps the ones still loaded and, for a
        /// model's parts, still chosen for this version of it. A part's spool is chosen for its design. A single spool is
        /// chosen from what the printer has, so another design of the same file keeps it.
        func keepsChoices(of earlier: Source) -> Bool {
            guard project == earlier.project, destination == earlier.destination, plate == earlier.plate,
                  published == earlier.published, filamentMode == earlier.filamentMode else { return false }
            let sameDesign = Project.sameDesign(design, earlier.design)
            let sameFile = file == earlier.file && version == earlier.version
            return published ? (sameDesign ?? sameFile) : (sameFile || sameDesign == true)
        }
    }
    let source: Source
    let retry: Int

    /// A single-spool list can contain choices for more than one printer. A model mapping is already positional.
    func choices(in reported: LoadedSpools) throws -> LoadedSpools { try reported.checked(for: source.destination) }

    func validate(_ mapping: ColourMapping) throws { try mapping.check(for: source.destination) }
}

struct PrintPreviewRequest: Equatable {
    let inventory: PrintInventoryRequest
    let ready: Bool
    let settingsServed: Bool
    let offersQuality: Bool
    let offersStrength: Bool
    let offersCopies: Bool
    let offersPauses: Bool
    let printsWithOwnSettings: Bool
    let slicedOriginal: Bool
    let settings: PrintSettings
    let filaments: [PrinterFilament]
    let mappingVersion: String?
    let retry: Int
}

@MainActor enum PlatePreviewCache {
    private static let images: NSCache<NSString, NSImage> = {
        let cache = NSCache<NSString, NSImage>()
        cache.countLimit = 12
        return cache
    }()

    static func canDisplay(_ preview: PrintPreview, for digest: String?) -> Bool {
        guard let digest, !digest.isEmpty, preview.sha256 == digest,
              preview.views.count == 2, Set(preview.views.map(\.name)) == ["top", "bed_side"] else { return false }
        return preview.views.allSatisfy { image($0) != nil }
    }

    static func image(_ view: PrintPreview.Picture) -> NSImage? {
        // Two plates in the same archive can have the same view name and PNG length.
        let key = view.png as NSString
        if let cached = images.object(forKey: key) { return cached }
        guard let data = view.pngData, let image = NSImage(data: data), image.isValid else { return nil }
        images.setObject(image, forKey: key)
        return image
    }
}

private struct ProjectPrintSheet: View {
    /// The project as it was when the sheet opened; `object` reads the current one, so a printer change shows at once.
    let opened: Project
    @ObservedObject var model: ObjectsModel
    let createdPlate: Bool
    let startPlate: (Project, PrinterDestination) -> Void
    @Environment(\.dismiss) private var dismiss
    /// What the printer has loaded: the choices, and the spools that can't be used now (#912).
    @State private var loaded = LoadedSpools()
    private var filaments: [PrinterFilament] { loaded.filaments }
    @State private var filamentState = Loading.loading
    @State private var inventoryRetry = 0
    @State private var loadedInventory: PrintInventoryRequest?
    @State private var slot: Int?
    /// A multi-part model: its filaments, the loaded spools, and the spool chosen for each (filament index → slot).
    @State private var mapping: ColourMapping?
    @State private var mappingSlots: [Int: Int] = [:]
    @State private var quality = PrintSettings.Quality.standard
    @State private var strength = PrintSettings.Strength.standard
    /// The person chose Quality / Strength in this sheet; until then each starts at a designer's file's own settings.
    @State private var qualityPicked = false
    @State private var strengthPicked = false
    @State private var copies = 1
    /// The person changed Copies; until then the printer profile's own count applies.
    @State private var copiesPicked = false
    /// The check "I checked the printer" was ticked for. It counts only while it is the one Print asks for (`printerCheck`).
    @State private var approved: PrinterCheck?
    /// The design this sheet is on, also while the companion leaves its name out.
    @State private var sheetDesign: PrintSheetDesign
    /// "Pause before layer" rows (the slicer's Add pause), e.g. to drop in magnets. Empty: no pause.
    @State private var pauses: [Int] = []
    @State private var estimate: PrintEstimate?
    @State private var estimateState = Loading.idle
    @State private var previewRetry = 0
    @State private var presentedPreview: PrintPreviewRequest?
    /// `refused`: Bambu Studio refused this slice (its words); Print is held for it.
    enum Loading: Equatable { case idle, loading, done, failed(String), refused(String) }

    /// The saved material for a fixed feed. The MCP verifies selectable spools on every open.
    private let lastColour: PrintSettings.Colour?

    init(opened: Project, model: ObjectsModel, createdPlate: Bool, startPlate: @escaping (Project, PrinterDestination) -> Void) {
        self.opened = opened
        self.createdPlate = createdPlate
        self.startPlate = startPlate
        _model = ObservedObject(wrappedValue: model)
        _sheetDesign = State(initialValue: PrintSheetDesign(opened))
        let saved = opened.printerDestinationId ?? model.printerCatalog?.defaultDestinationId
        let previous = opened.print?.destinationId ?? opened.print?.destination?.id
        let resolved = model.printerCatalog?.resolved(saved)?.id
        let samePrinter = resolved != nil && resolved == model.printerCatalog?.resolved(previous)?.id
        let last = PrintSettings(saved: opened.printSheetStart(destinationId: samePrinter ? previous : saved))
        _quality = State(initialValue: last.quality)
        _strength = State(initialValue: last.strength)
        _copies = State(initialValue: last.copies ?? 1)
        _copiesPicked = State(initialValue: last.copies != nil)
        // Print Another keeps the last print's pauses (the magnets go in at the same layers); saved defaults have none.
        _pauses = State(initialValue: opened.print?.settings?.pauseBeforeLayers ?? [])
        lastColour = last.colour
    }

    private var object: Project { model.objects.first { $0.id == opened.id } ?? opened }
    private var published: Bool { object.preservesPublishedFilaments }
    private var slicedOriginal: Bool { object.publishedSelection?.sliced == true }
    private var printer: PrinterDestination? { model.printer(for: object) }
    private var monitoring: Bool { printer?.isMonitoring == true }
    private var canPrepare: Bool { model.printDestination(for: object) != nil }
    /// The printer's spools, and a multi-colour model's mapping to them, have answered: what Print would slice is known.
    private var settled: Bool { filamentState == .done && loadedInventory == inventoryRequest }
    private var needsSpool: Bool {
        !published && (loaded.stuck != nil || chosen == nil && (!filaments.isEmpty || loaded.hasBlocked || printer?.capabilities?.filaments == "ams"))
    }
    private var spoolNote: String? { chosen?.suggestion ?? (estimateState == .done ? estimate?.spoolNote : nil) }
    /// How to load the chosen spools that need it by hand, in the companion's words.
    private var loadingNotes: [SpoolLoadingNote] {
        published ? mapping?.loadingNotes(slots: mappingSlots) ?? [] : [chosen?.loadingNote].compactMap { $0 }
    }
    private var settingsServed: Bool { model.capabilities?.printSettings == true }
    private var words: ObjectWords { object.words }
    /// What Print asks to be checked first; nil when nothing.
    private var printerCheck: PrinterCheck? { object.printerCheck(design: sheetDesign.id(object)) }
    private var chosen: PrinterFilament? { filaments.first { $0.slot == slot } }
    /// The current model's file version (a correction rewrites the same file), or the project's when it can't be read.
    private var modelVersion: Double { object.modelURL.map { FileVersion.of($0, else: object.updatedAtMs) } ?? object.updatedAtMs }

    private var inventoryRequest: PrintInventoryRequest {
        .init(source: .init(project: object.id, destination: model.printDestination(for: object)?.id,
                            plate: object.selectedPlate?.id, file: object.modelURL, version: modelVersion, published: published,
                            filamentMode: printer?.capabilities?.filaments, design: sheetDesign.id(object)),
              retry: inventoryRetry)
    }

    private var previewRequest: PrintPreviewRequest {
        let settings = PrintSettings(quality: offersQuality ? quality : .standard, strength: offersStrength ? strength : .standard, colour: colour,
                                     copies: slicedOriginal ? 1 : offersCopies && copiesPicked ? copies : (object.settings?.printDefaults?.copies != nil ? 1 : nil),
                                     pauseBeforeLayers: offersPauses ? Array(Set(pauses)).sorted() : [])
        return .init(inventory: inventoryRequest, ready: settled && !needsSpool && mappingReady,
                     settingsServed: settingsServed, offersQuality: offersQuality, offersStrength: offersStrength,
                     offersCopies: offersCopies, offersPauses: offersPauses, printsWithOwnSettings: object.printsWithOwnSettings,
                     slicedOriginal: slicedOriginal, settings: settings, filaments: published ? chosenSpoolPerColour ?? [] : [],
                     mappingVersion: mapping?.modelVersion, retry: previewRetry)
    }

    var body: some View {
        let inventory = inventoryRequest
        let preview = previewRequest
        VStack(alignment: .leading, spacing: 16) {
            HStack {
                Text("Print \(words.title)").font(.title2.bold()).lineLimit(2)
                Spacer()
                if let printer, printer.capabilities?.plateLayout == true, canPrepare, PlatePlan.canUse(object) {
                    Button("Print Together…", systemImage: "square.stack.3d.up") { startPlate(object, printer) }
                        .buttonStyle(.glass).disabled(model.working.contains(object.id))
                        .accessibilityIdentifier("print-together")
                }
            }
            if createdPlate {
                Text("Plate created. Choose the spools under Colors and check the preview before printing.")
                    .foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            }
            // #788: a draft prints, but the sheet says what wasn't checked before anything is sent.
            if object.current?.draft != nil {
                Label { Text(Project.DesignDraft.printNote).fixedSize(horizontal: false, vertical: true) } icon: { Image(systemName: "exclamationmark.triangle") }
                    .font(.callout).foregroundStyle(.orange)
                    .accessibilityIdentifier("print-draft-note")
            }
            if (object.plates?.count ?? 0) > 1 {
                ProjectPlatePicker(project: object, busy: model.working.contains(object.id)) { plate in
                    Task { await model.selectPlate(object.id, plate: plate) }
                }
                .font(.headline).fixedSize()
            }
            printers
            if printer == nil, model.printerCatalog?.destinations.isEmpty == false {
                Label("Choose a printer to preview this project. Its previous printer is unavailable.", systemImage: "info.circle")
            } else if monitoring {
                Label("This connection shows printer status only. Choose another printer to preview or print this model.", systemImage: "info.circle")
                    .fixedSize(horizontal: false, vertical: true)
            } else if let printer, printer.isOffline {
                Label("\(printer.name) is offline. Choose another printer or wait for it to reconnect.", systemImage: "wifi.slash")
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("print-printer-offline")
            } else {
                printOptions
            }
            if canPrepare, let check = printerCheck {
                // Why Print waits (Nov 2–3 review: the toggle blocked Print and nothing said why).
                Label { Text(object.uncertainPrintWords).fixedSize(horizontal: false, vertical: true) } icon: { Image(systemName: "exclamationmark.triangle.fill") }
                    .font(.callout).foregroundStyle(.orange)
                // The tick is for the check drawn here, whatever the companion says by the time it is clicked.
                Toggle("I checked the printer: it isn’t already printing this.", isOn: Binding(get: { approved == check }, set: { approved = $0 ? check : nil }))
                    .disabled(model.working.contains(object.id))
                    .accessibilityIdentifier("print-checked")
            }
            // Bambu Studio's own warning on this slice, word for word (KAN-224). Print stays on: the run asks
            // "Print anyway" with the same words before the printer is asked anything.
            if canPrepare, estimateState == .done, let warning = estimate?.slicerWarning, !warning.isEmpty {
                Label { Text(warning).textSelection(.enabled) } icon: { Image(systemName: "exclamationmark.triangle.fill") }
                    .font(.callout).foregroundStyle(.orange)
            }
            if let problem = model.problem, problem.id == object.id {
                Label(problem.text, systemImage: "exclamationmark.circle.fill").foregroundStyle(.red)
            }
            // Beside Print, never in the list of parts: that one scrolls.
            if !loadingNotes.isEmpty { SpoolLoadingNotes(loadingNotes) }
            HStack {
                Spacer()
                if model.working.contains(object.id) { ProgressView().controlSize(.small) }
                Button("Cancel") { dismiss() }.controlSize(.large).keyboardShortcut(.cancelAction)
                // No keyboard shortcut: Print starts the printer, so it is always a deliberate click.
                Button("Print on \(printer?.name ?? "Printer")") { send() }
                    .buttonStyle(.glassProminent).controlSize(.large)
                    .disabled(!canPrint)
                    .accessibilityIdentifier("print-now")
            }
        }
        .padding(24)
        .frame(width: 720)
        .tint(.filament)
        // The plate too: each plate of a 3MF has its own colours, and the sheet can change plates (Nov 6).
        .latestTask(id: inventory) { await loadFilaments(inventory) }
        .onChange(of: object.current?.designId, initial: true) { sheetDesign.see(object) }
        // "I checked the printer" was about one send, plate and design. Another one asks again, also when the first comes back.
        .onChange(of: printerCheck) { approved = nil }
        // The MCP's answer can arrive while the sheet is open: a designer's file then starts at its own settings.
        .onChange(of: object.printsWithOwnSettings) { _, own in
            if own && !qualityPicked { quality = .standard }
            if own && !strengthPicked { strength = .standard }
        }
        // The model's version too: a correction rewrites the same current/model.stl, and a refusal of the old one
        // must not hold Print for the new one. The chosen spools too: they change what the estimate slices.
        .latestTask(id: preview) { await loadEstimate(preview) }
    }

    private var printOptions: some View {
        HStack(alignment: .top, spacing: 16) {
            // What will print (Nov 5): the printer MCP's pictures of the exact sliced file Print sends, never a
            // design render or a thumbnail the file carried along.
            whatWillPrint.frame(width: 300)
            VStack(alignment: .leading, spacing: 12) {
                HStack {
                    Text("Colors").font(.headline)
                    if settled && !loaded.isEmpty {
                        Button("Refresh spools", systemImage: "arrow.clockwise") { inventoryRetry += 1 }
                            .labelStyle(.iconOnly).buttonStyle(.borderless).help("Read the printer’s spools again")
                            .accessibilityIdentifier("refresh-filaments")
                    }
                }
                if published { multiColours } else { colours }
                if slicedOriginal { Text("Uses the quality, strength and copies saved in this sliced file. Share an editable 3MF to change them.").font(.callout) } else {
                Text("Quality").font(.headline)
                Picker("Quality", selection: Binding(get: { quality }, set: { quality = $0; qualityPicked = true })) {
                    Text("Draft").tag(PrintSettings.Quality.draft)
                    Text("Standard").tag(PrintSettings.Quality.standard)
                    Text("Fine").tag(PrintSettings.Quality.fine)
                }
                .pickerStyle(.segmented).labelsHidden().disabled(!offersQuality)
                Text("Strength").font(.headline)
                Picker("Strength", selection: Binding(get: { strength }, set: { strength = $0; strengthPicked = true })) {
                    Text("Standard").tag(PrintSettings.Strength.standard)
                    Text("Strong").tag(PrintSettings.Strength.strong)
                    Text("Max").tag(PrintSettings.Strength.max)
                }
                .pickerStyle(.segmented).labelsHidden().disabled(!offersStrength)
                if let words = object.designerSettingsWords(quality: quality.rawValue, strength: strength.rawValue) {
                    Text(words).font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                }
                if estimateState == .done, let update = estimate?.ownSettingsUpdate {
                    Text(update).font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                }
                if offersCopies { copiesRow }
                if !offersCopies, object.settings?.printDefaults?.copies != nil { Text("This printer uses one copy.").font(.caption).foregroundStyle(.secondary) }
                }
                if offersPauses { pauseRows }
                estimateLine
            }
        }
    }

    // MARK: Printers

    private var printers: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 10) {
                ForEach(model.printerCatalog?.destinations ?? []) { destination in
                    Button {
                        guard destination.id != printer?.id else { return }
                        Task { await model.selectPrinter(object.id, destinationId: destination.id) }
                    } label: {
                        PrinterCard(printer: destination, selected: destination.id == printer?.id,
                                    loaded: destination.id == printer?.id && settled ? loaded : .init())
                    }
                    .buttonStyle(.plain)
                    .disabled(model.working.contains(object.id) || !destination.canPreparePrint)
                    .accessibilityAddTraits(destination.id == printer?.id ? .isSelected : [])
                }
            }
        }
        .overlay {
            if model.printerCatalog?.destinations.isEmpty ?? true {
                Text(model.missingPrinterText).foregroundStyle(.secondary)
            }
        }
        .frame(minHeight: 72)
    }

    // MARK: Colours (v1: one colour, PRD §5.5)

    @ViewBuilder private var colours: some View {
        switch filamentState {
        case .loading:
            HStack(spacing: 8) { ProgressView().controlSize(.small); Text("Reading the printer’s filament…").foregroundStyle(.secondary) }
        case .failed(let text):
            HStack(spacing: 8) {
                Text(text).foregroundStyle(.secondary)
                Button("Try Again") { inventoryRetry += 1 }.accessibilityIdentifier("retry-filaments")
            }
        default:
            if filaments.isEmpty && needsSpool {
                HStack {
                    // Blocked spools aren't an empty printer: they are listed below, with their reasons.
                    Text(loaded.hasBlocked ? "Nothing to choose now." : "No loaded spools were reported.").foregroundStyle(.secondary)
                    Button("Read Again") { inventoryRetry += 1 }.accessibilityIdentifier("retry-filaments")
                }
            } else if filaments.isEmpty {
                if let spoolNote {
                    Text(spoolNote).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                } else if case .material(let material)? = colour {
                    Text("Uses \(material), saved in Project Settings. Load it on the printer before printing.").foregroundStyle(.secondary)
                } else {
                    Text("Check the loaded spool against the slicer’s preset before printing.").foregroundStyle(.secondary)
                }
            } else {
                HStack(spacing: 10) {
                    RoundedRectangle(cornerRadius: 4).fill(Color.secondary.opacity(0.5)).frame(width: 18, height: 18)
                    Text("Model").frame(width: 60, alignment: .leading)
                    Image(systemName: "arrow.right").foregroundStyle(.secondary)
                    Menu {
                        ForEach(filaments) { filament in
                            Button { slot = filament.slot } label: {
                                Text(Self.name(filament))
                            }
                        }
                    } label: {
                        HStack(spacing: 8) {
                            if let chosen { SpoolDot(hex: chosen.colour, size: 18); Text(Self.name(chosen)) } else { Text("Choose a spool") }
                        }
                    }
                    .menuStyle(.borderlessButton).fixedSize()
                }
                if let note = spoolNote {
                    Text(note).font(.caption).foregroundStyle(.secondary).fixedSize(horizontal:false, vertical:true)
                }
            }
            if loaded.hasBlocked { NaturalHeightScroll(max: 200) { UnavailableSpools(loaded.unavailable, problem: loaded.problem) } }
        }
    }

    /// "A2 · Sunflower Yellow PLA Basic", in the printer MCP's words.
    static func name(_ filament: PrinterFilament) -> String { filament.title }

    // MARK: Pauses

    /// The slicer's "Add pause" through the printer's MCP (`pause_at_layers`): the printer stops by itself before the layer.
    private var offersPauses: Bool { !slicedOriginal && printer?.capabilities?.layerPauses == true }
    /// The slice's layer count once the estimate has it.
    private var layerCount: Int? { estimate?.layers.flatMap { $0 > 1 ? $0 : nil } }

    private static let maxPauses = 16

    @ViewBuilder private var pauseRows: some View {
        Text("Pause").font(.headline)
        ForEach(pauses.indices, id: \.self) { index in
            HStack {
                Stepper(value: Binding(get: { pauses[index] }, set: { pauses[index] = $0 }), in: 2...(layerCount ?? 100_000)) {
                    Text(layerCount.map { "Before layer \(pauses[index]) of \($0)" } ?? "Before layer \(pauses[index])").monospacedDigit()
                }
                Button { pauses.remove(at: index) } label: { Image(systemName: "minus.circle.fill") }
                    .buttonStyle(.borderless).foregroundStyle(.secondary).accessibilityLabel("Remove this pause")
            }
        }
        // Print takes at most 16 pauses (PrintSettingsSchema.pauseBeforeLayers).
        if pauses.count < Self.maxPauses {
            Button(pauses.isEmpty ? "Add a Pause…" : "Add Another Pause") {
                let next = (pauses.max() ?? 1) + 1
                pauses.append(min(next, layerCount ?? next))
            }
            .accessibilityIdentifier("add-pause")
        }
        if !pauses.isEmpty {
            Text("The printer stops before each of these layers and waits, so you can drop in magnets or nuts. Press Resume on the printer when they’re in. Layers count as in Bambu Studio’s and OrcaSlicer’s preview.")
                .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
        }
        if let count = layerCount, pauses.contains(where: { $0 > count }) {
            Text("This print has \(count) layers.").font(.caption).foregroundStyle(.red)
        }
    }

    // MARK: Colours (multi-part: one spool per part colour)

    /// The spool currently chosen for one of the model's filaments.
    private func chosenTray(_ filament: ModelColourFilament) -> PrinterFilament? {
        mapping?.trays.first { $0.slot == mappingSlots[filament.index] }
    }

    /// The chosen spools come from more than one of the MCP's feeds, and this print can't take the mix.
    private var mixedFeedSources: Bool { mapping?.mixesFeeds(slots: mappingSlots) ?? false }

    /// The chosen spools in filament order, when every colour has one: what Print sends.
    private var chosenSpoolPerColour: [PrinterFilament]? { mapping?.spools(slots: mappingSlots) }

    private func colourChoice(_ filament: ModelColourFilament, mapping: ColourMapping) -> some View {
        let part = HStack(spacing: 10) {
            SpoolDot(hex: filament.colour ?? "#808080", size: 18)
            Text(filament.name ?? "Part \(filament.index)").fixedSize(horizontal: false, vertical: true)
        }
        let menu = Menu {
            ForEach(mapping.trays) { tray in
                Button { mappingSlots[filament.index] = tray.slot } label: {
                    Text(mappingSlots[filament.index] == tray.slot ? "✓ \(Self.name(tray))" : Self.name(tray))
                }
                // Mixed AMS/external choices stay selectable (else no row could be the
                // first to switch source); the note below and Print say what's wrong.
                .disabled(slicedOriginal && filament.material != nil && tray.material.caseInsensitiveCompare(filament.material!) != .orderedSame)
            }
        } label: {
            Text(chosenTray(filament).map(Self.name) ?? "Choose a spool")
        }
        .menuStyle(.borderlessButton)
        .accessibilityLabel("Spool for \(filament.name ?? "part \(filament.index)")")
        .accessibilityValue(chosenTray(filament).map(Self.name) ?? "Choose a spool")
        .disabled(mapping.trays.isEmpty)
        let spool = HStack(spacing: 6) {
            if let tray = chosenTray(filament) { SpoolDot(hex: tray.colour, size: 18) }
            menu
        }
        return ViewThatFits(in: .horizontal) {
            HStack(spacing: 10) {
                part
                Image(systemName: "arrow.right").foregroundStyle(.secondary)
                spool
            }
            VStack(alignment: .leading, spacing: 4) {
                part
                HStack(spacing: 10) {
                    Image(systemName: "arrow.turn.down.right").frame(width: 18).foregroundStyle(.secondary)
                    spool
                }
            }
        }
    }

    @ViewBuilder private var multiColours: some View {
        switch filamentState {
        case .loading:
            HStack(spacing: 8) { ProgressView().controlSize(.small); Text("Reading the printer’s filament…").foregroundStyle(.secondary) }
        case .failed(let text):
            HStack(spacing: 8) {
                Text(text).foregroundStyle(.secondary)
                Button("Try Again") { inventoryRetry += 1 }.accessibilityIdentifier("retry-filaments")
            }
        default:
            if let mapping, !mapping.filaments.isEmpty {
                // A max height alone can collapse to a single row as the preview arrives.
                // Show the choices at their natural height and scroll only longer lists.
                NaturalHeightScroll(max: mapping.report.hasBlocked ? 260 : 176) {
                    VStack(alignment: .leading, spacing: 8) {
                        ForEach(mapping.filaments) { filament in
                            VStack(alignment: .leading, spacing: 2) {
                                colourChoice(filament, mapping: mapping)
                                if let note = mappingNote(filament) {
                                    Text(note).font(.caption).foregroundStyle(.secondary).padding(.leading, 28)
                                }
                            }
                        }
                        if mapping.trays.isEmpty {
                            if !mapping.report.hasBlocked { Text("No loaded spools were reported. Load a spool, then try again.").foregroundStyle(.secondary) }
                            Button("Read Again") { inventoryRetry += 1 }.accessibilityIdentifier("retry-filaments")
                        }
                        if mixedFeedSources {
                            Text("One print feeds from one source: put every colour on AMS spools, or every colour on the external spool.")
                                .font(.caption).foregroundStyle(.secondary)
                        }
                        if mapping.report.hasBlocked { UnavailableSpools(mapping.unavailable, problem: mapping.problem) }
                    }
                }
            } else {
                Text("Keeps the model’s filament assignments. The printer service confirms the loaded spools.").font(.callout)
                if loaded.hasBlocked { NaturalHeightScroll(max: 200) { UnavailableSpools(loaded.unavailable, problem: loaded.problem) } }
            }
        }
    }

    /// What the person should know about this row's match, in their words.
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

    // MARK: Estimate

    private var offersQuality: Bool { !slicedOriginal && settingsServed && (printer?.capabilities?.quality ?? true) }
    private var offersStrength: Bool { !slicedOriginal && settingsServed && (printer?.capabilities?.strength ?? true) }
    /// Copies need the companion (`printCopies`) and this printer's MCP (`capabilities.copies`): copies are per printer.
    private var offersCopies: Bool { !slicedOriginal && model.capabilities?.printCopies == true && printer?.capabilities?.copies == true }

    @ViewBuilder private var estimateLine: some View {
        switch estimateState {
        case .loading:
            HStack(spacing: 6) { ProgressView().controlSize(.mini); Text("Slicing to estimate…") }.font(.callout).foregroundStyle(.secondary)
        case .failed, .refused:
            EmptyView() // The full reason and retry are in the preview pane.
        default:
            if let estimate {
                Text(Self.summary(estimate)).font(.callout.monospacedDigit()).foregroundStyle(.secondary)
            } else if let last = object.print?.estimate, last.seconds != nil || last.grams != nil {
                Text([last.seconds.map { ObjectWords.formatMinutes($0 / 60) }, Format.grams(last.grams)]
                    .compactMap { $0 }.joined(separator: " · ") + " last time").font(.callout.monospacedDigit()).foregroundStyle(.secondary)
            } else if !settingsServed {
                Text("Uses your printer’s saved settings when you print.").font(.callout).foregroundStyle(.secondary)
            }
        }
        if settingsServed, let printer, printer.capabilities?.quality == false || printer.capabilities?.strength == false,
           let update = printer.capabilities?.update {
            Text(update.message).font(.caption).foregroundStyle(.secondary)
        }
    }

    /// Copies: the printer profile's count until the person chooses one, then a stepper that reads what it sends.
    @ViewBuilder private var copiesRow: some View {
        if copiesPicked {
            HStack {
                Stepper(value: $copies, in: 1...64) { Text("Copies: \(copies)").font(.headline) }
                    .accessibilityValue("\(copies)")
                Button("Use the profile’s count") { copiesPicked = false; copies = 1 }.buttonStyle(.link)
            }
        } else {
            HStack {
                Text("Copies: as the printer profile says").font(.headline)
                Button("Choose") { copies = 1; copiesPicked = true }.buttonStyle(.link)
            }
        }
    }

    /// "1 h 12 min · 22 g · 0.20 mm · 15% infill".
    static func summary(_ estimate: PrintEstimate) -> String {
        [estimate.seconds.map { ObjectWords.formatMinutes($0 / 60) }, Format.grams(estimate.grams),
         estimate.layerHeightMm.map { String(format: "%.2f mm", $0) }, estimate.infillPercent.map { "\(Int($0.rounded()))% infill" }]
            .compactMap { $0 }.joined(separator: " · ")
    }

    private var previewFailure: String? {
        switch estimateState {
        case .failed(let message), .refused(let message): return message
        default: return nil
        }
    }

    /// The two pictures of the sliced file, labelled; while it slices, or when the MCP can't draw them, the reason.
    @ViewBuilder private var whatWillPrint: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("What will print").font(.headline)
            if shownSlice != nil, let preview = estimate?.preview {
                ForEach(preview.views) { view in
                    VStack(alignment: .leading, spacing: 4) {
                        if let image = PlatePreviewCache.image(view) {
                            Image(nsImage: image).resizable().interpolation(.high).aspectRatio(contentMode: .fit)
                                .frame(maxWidth: .infinity, maxHeight: 200).background(.white, in: .rect(cornerRadius: 12))
                                .accessibilityLabel(view.label)
                        }
                        Text(view.label).font(.caption).foregroundStyle(.secondary)
                    }
                }
                Text("Drawn from the sliced file this button sends.").font(.caption2).foregroundStyle(.tertiary)
            } else if settled && (needsSpool || !mappingReady) {
                Text(mapping?.stuck ?? loaded.stuck ?? "Choose a spool for each colour to see the preview.").font(.callout).foregroundStyle(.secondary)
                    .frame(maxWidth: .infinity, minHeight: 120)
            } else if let failure = previewFailure {
                Label("Couldn’t preview this plate", systemImage: "exclamationmark.triangle.fill").foregroundStyle(.orange)
                ScrollView {
                    Text(failure).font(.callout).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                .frame(height: 176)
                Button("Retry Preview", systemImage: "arrow.clockwise") { previewRetry += 1 }
                    .accessibilityIdentifier("retry-preview")
            } else if estimateState == .loading {
                HStack(spacing: 6) { ProgressView().controlSize(.mini); Text("Slicing it to show you…") }.font(.callout).foregroundStyle(.secondary)
                    .frame(maxWidth: .infinity, minHeight: 200)
            } else if estimateState == .done {
                Text("Update \(printer?.mcpName ?? "your printer service") in Settings → Printers so Counterpart can show you what will print.")
                    .font(.callout).foregroundStyle(.secondary).frame(maxWidth: .infinity, minHeight: 120, alignment: .topLeading)
            } else {
                Text("Nothing to show yet.").font(.callout).foregroundStyle(.secondary).frame(maxWidth: .infinity, minHeight: 120, alignment: .topLeading)
            }
        }
    }

    /// The sliced file shown above, when its pictures are of it: the only file Print may send.
    private var shownSlice: String? {
        guard estimateState == .done, presentedPreview == previewRequest,
              let estimate, let sha = estimate.sliceSha256, estimate.preview?.sha256 == sha else { return nil }
        return sha
    }

    // MARK: Actions

    /// Bambu Studio refused this slice: printing it would fail the same way.
    private var refused: Bool { if case .refused = estimateState { return true } else { return false } }

    /// A multi-part model whose colours are known prints only once every colour has a spool.
    /// Wait for a complete mapping before requesting a preview.
    private var mappingReady: Bool {
        guard published else { return true }
        if !settled { return false }
        return mapping?.ready(slots: mappingSlots) ?? true
    }

    private var canPrint: Bool {
        canPrepare && settled && !needsSpool && shownSlice != nil && !model.working.contains(object.id) && (printerCheck == nil || approved == printerCheck) && !refused && mappingReady
            && (words.actions.contains(.print) || words.actions.contains(.printChecked))
            && (settingsServed || chosen != nil || (filamentState == .done && filaments.isEmpty))
            && !(offersPauses && (layerCount.map { count in pauses.contains { $0 > count } } ?? false))
    }

    private var colour: PrintSettings.Colour? {
        if published { return nil }
        guard let chosen else {
            let saved = opened.printerDestinationId ?? model.printerCatalog?.defaultDestinationId
            if case .material? = lastColour, let id = printer?.id, model.printerCatalog?.resolved(saved)?.id == id { return lastColour }
            return nil
        }
        return .tray(chosen)
    }

    private func send() {
        guard canPrint, let request = presentedPreview, let hash = shownSlice, let previewed = estimate?.destinationId else { return }
        // The estimate's own design, with its slice: the same file can be another design's too.
        let design = estimate?.designId
        let source = request.inventory.source
        // The check on screen when Print was clicked (`canPrint`: it is ticked). Only this one is ever sent.
        let check = printerCheck
        let filament = published ? nil : chosen
        Task {
            guard canPrint, check == printerCheck, request == previewRequest, shownSlice == hash, estimate?.designId == design else { return }
            var settings = request.settings
            settings.sliceSha256 = hash
            settings.designId = design
            settings.printCheckId = check?.id
            let sent: Bool
            if !request.filaments.isEmpty {
                sent = await model.print(source.project, checked: check != nil, settings: settings,
                                         filaments: request.filaments, modelVersion: request.mappingVersion, expectedPlate: source.plate,
                                         expectedDestinationId: previewed)
            } else {
                sent = await model.print(source.project, checked: check != nil, settings: settings, filament: filament, expectedPlate: source.plate,
                                         expectedDestinationId: previewed)
            }
            // One tick is for one Print: one that failed may still have reached the printer.
            if sent { dismiss() } else { approved = nil }
        }
    }

    private func loadFilaments(_ request: PrintInventoryRequest) async {
        guard !Task.isCancelled, request == inventoryRequest else { return }
        if loadedInventory.map({ request.source.keepsChoices(of: $0.source) }) != true {
            loaded = .init(); slot = nil; mapping = nil; mappingSlots = [:]
        }
        guard let destination = request.source.destination else { filamentState = .idle; return }
        filamentState = .loading
        do {
            if request.source.published {
                let latest = try await model.colourMapping(request.source.project)
                guard !Task.isCancelled, request == inventoryRequest else { return }
                try request.validate(latest)
                // Keeps each choice only on a reread of this exact version of the model, while its spool is still available.
                mappingSlots = latest.slots(keeping: mapping, chosen: mappingSlots)
                mapping = latest
                loaded = latest.report
            } else {
                let reported = try await model.filaments(request.source.project)
                guard !Task.isCancelled, request == inventoryRequest else { return }
                let latest = try request.choices(in: reported)
                slot = LoadedSpools.slot(keeping: chosen, in: latest.filaments, suggested: PrintSettings.suggestedSlot(latest.filaments, for: destination))
                loaded = latest
            }
            loadedInventory = request
            filamentState = .done
        } catch {
            guard !Task.isCancelled, request == inventoryRequest else { return }
            let fallback = request.source.published ? "Couldn’t match this model’s colors to the loaded spools." : "Couldn’t read the printer’s filament."
            filamentState = .failed((error as? SpoolReportError)?.rawValue ?? (error as? ControlRemoteError)?.message.nilIfEmpty ?? fallback)
        }
    }

    private static let mismatched = "The preview was incomplete or didn’t match the slice. Try creating it again."

    private func loadEstimate(_ request: PrintPreviewRequest) async {
        guard !Task.isCancelled, request == previewRequest else { return }
        estimate = nil
        presentedPreview = nil
        guard let destination = request.inventory.source.destination, request.inventory.source.file != nil,
              request.settingsServed, request.ready else { estimateState = .idle; return }
        estimateState = .loading
        try? await Task.sleep(for: .milliseconds(600))
        guard !Task.isCancelled, request == previewRequest else { return }
        do {
            let settings = request.settings
            let result = try await model.estimate(request.inventory.source.project, destinationId: destination,
                                                  quality: settings.quality, strength: settings.strength, copies: settings.copies,
                                                  filaments: request.filaments, modelVersion: request.mappingVersion,
                                                  colour: settings.colour, pauseBeforeLayers: settings.pauseBeforeLayers)
            guard !Task.isCancelled, request == previewRequest else { return }
            guard result.destinationId == destination else {
                estimateState = .failed("The preview was for another printer. Check the selected printer and try again.")
                return
            }
            guard sheetDesign.accepts(result.designId, for: object) else {
                // Another design is on the page by now. Reading the project starts the preview again for that one, once the
                // companion names it; in a task of its own, because that new preview cancels this one.
                _ = await Task { await model.refresh() }.value
                guard !Task.isCancelled, request == previewRequest else { return }
                estimateState = .failed(PrintSheetDesign.changed)
                return
            }
            if let preview = result.preview, !PlatePreviewCache.canDisplay(preview, for: result.sliceSha256) {
                estimateState = .failed(Self.mismatched)
                return
            }
            estimate = result
            presentedPreview = request
            estimateState = .done
        } catch {
            guard !Task.isCancelled, request == previewRequest else { return }
            switch EstimateOutcome(error: error) {
            case .refused(let words): estimateState = .refused(words)
            case .unavailable(let words): estimateState = .failed(words)
            case .estimate: estimateState = .idle
            }
        }
    }
}

/// Content at its natural height, scrolling only past `max`: a short list never scrolls and a long one never pushes the
/// rest of the sheet off screen.
private struct NaturalHeightScroll<Content: View>: View {
    let max: CGFloat
    @ViewBuilder let content: Content
    @State private var height: CGFloat = 80
    var body: some View {
        ScrollView {
            content.onGeometryChange(for: CGFloat.self) { $0.size.height.rounded(.up) } action: { height = $0 }
        }
        .frame(height: min(max, height))
    }
}

/// One printer in the sheet, with every spool it reports: the ones it can't use now faded, with a line through them.
struct PrinterCard: View {
    let printer: PrinterDestination
    let selected: Bool
    var loaded = LoadedSpools()
    private var detail: String {
        let state = printer.displayState?.capitalized ?? "Checking…"
        guard let model = printer.model, !model.isEmpty, !printer.name.localizedCaseInsensitiveContains(model) else { return state }
        return "\(model.uppercased()) · \(state)"
    }
    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack {
                Image(systemName: "printer.fill")
                Text(printer.name).font(.headline).lineLimit(1)
                Spacer()
                ReadyDot(state: printer.displayState)
            }
            Text(detail).font(.caption2).foregroundStyle(.secondary)
            LazyVGrid(columns: [GridItem(.adaptive(minimum: 11, maximum: 11), spacing: 3)], alignment: .leading, spacing: 3) {
                ForEach(loaded.filaments) { SpoolDot(hex: $0.colour, size: 11) }
                ForEach(loaded.unavailable) { UnavailableSpoolDot($0, size: 11) }
            }
            .frame(minHeight: 11)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel((loaded.filaments.map(\.title) + loaded.unavailable.map { "\($0.title), not available" }).joined(separator: ", "))
        }
        .padding(12).frame(width: 200, alignment: .leading)
        .contentShape(.rect(cornerRadius: 14))
        .glassEffect(selected ? .regular.tint(Color.filament.opacity(0.3)) : .regular, in: .rect(cornerRadius: 14))
        .opacity(printer.state == "offline" ? 0.5 : 1)
    }
}

/// A spool's colour, as a filled dot with its hub.
struct SpoolDot: View {
    let hex: String
    var size: CGFloat = 30
    var body: some View {
        ZStack {
            Circle().fill(Color(hex: hex))
            Circle().strokeBorder(.white.opacity(0.25), lineWidth: 1)
            Circle().fill(.black.opacity(0.35)).frame(width: size * 0.32)
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }
}

extension Color {
    /// "#RRGGBB" or "RRGGBB(AA)", as the printer reports a filament colour; grey when it can't be read.
    init(hex: String) {
        let digits = hex.trimmingCharacters(in: CharacterSet(charactersIn: "#")).prefix(6)
        guard digits.count == 6, let value = Int(digits, radix: 16) else { self = .gray; return }
        self = Color(red: Double((value >> 16) & 255) / 255, green: Double((value >> 8) & 255) / 255, blue: Double(value & 255) / 255)
    }
}

private extension String {
    var nilIfEmpty: String? { isEmpty ? nil : self }
}
