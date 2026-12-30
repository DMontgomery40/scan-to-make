import SwiftUI
import AppKit
import RealityKit
import CounterpartKit
#if canImport(ControlKit)
import ControlKit
#endif

// The print sheet (screens/mac-print.jpg): the same choices as the phone's (§5.5) laid out as a sheet. Printer cards,
// the model's preview, colours, quality and strength, and Print on *printer*. The printer MCP's own confirmation is
// what the person answers. The printer MCP slices and prints; the companion gives the estimate and carries the
// settings.

/// A snapshot of the library when Print Together opens. Colours follow the order models are picked; the same project can
/// appear more than once to arrange repeated copies on one plate.
struct PlatePlan: Identifiable {
    struct Entry: Identifiable, Equatable {
        let id: UUID
        let projectId: String
        var group: UUID
    }

    static let limit = 64
    let id: String
    let printer: PrinterDestination
    let projects: [Project]
    private(set) var entries: [Entry]
    var shared = false

    var selected: [String] { entries.map(\.projectId) }

    static func canUse(_ project: Project) -> Bool {
        guard [.ready, .printed, .confirmed, .sent, .failed].contains(project.state),
              project.current?.draft == nil, !project.printNeedsCheck,
              let url = project.modelURL, ["stl", "3mf"].contains(url.pathExtension.lowercased()),
              let file = try? url.resourceValues(forKeys: [.isRegularFileKey, .isReadableKey, .fileSizeKey]) else { return false }
        return file.isRegularFile == true && file.isReadable == true && (file.fileSize ?? 0) > 0
    }

    init(starting project: Project, printer: PrinterDestination, library: [Project], busy: Set<String>) {
        id = project.id
        self.printer = printer
        projects = [project] + library.filter { $0.id != project.id && !busy.contains($0.id) && Self.canUse($0) }
        entries = [Entry(id: UUID(), projectId: project.id, group: UUID())]
    }

    func count(of projectId: String) -> Int { entries.filter { $0.projectId == projectId }.count }
    func entries(for projectId: String) -> [Entry] { entries.filter { $0.projectId == projectId } }

    mutating func toggle(_ project: Project) {
        guard project.id != id else { return }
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
        let minimum = project.id == id ? 1 : 0
        guard count(of: project.id) > minimum, let index = entries.lastIndex(where: { $0.projectId == project.id }) else { return }
        entries.remove(at: index)
    }

    /// Joining another colour or separating one entry never renumbers the remaining colours out of sequence.
    mutating func useColour(forEntry entryId: UUID, matching otherEntryId: UUID?) {
        guard let index = entries.firstIndex(where: { $0.id == entryId }) else { return }
        entries[index].group = otherEntryId.flatMap { id in entries.first(where: { $0.id == id })?.group } ?? UUID()
    }

    /// Joining another colour or separating one project never renumbers the remaining colours out of sequence.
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
    @State private var loadedSpools: [PrinterFilament] = []

    var body: some View {
        let items = plan.items
        let filtered = plan.projects.filter { $0.id == plan.id || search.isEmpty || $0.words.title.localizedCaseInsensitiveContains(search) }
        VStack(alignment: .leading, spacing: 14) {
            Text("Print Together").font(.title2.bold())
            Text("Give each model its own spot on one plate for \(plan.printer.name). The original projects stay unchanged.")
                .foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            Picker("Spools", selection: $plan.shared) {
                Text("A spool per model").tag(false)
                Text("One shared spool").tag(true)
            }
            .pickerStyle(.segmented).labelsHidden().disabled(creating || checkLibrary)
            if plan.projects.count > 1 {
                TextField("Find a project", text: $search).textFieldStyle(.roundedBorder)
            }
            ScrollView {
                LazyVStack(spacing: 0) {
                    ForEach(filtered) { project in
                        projectRow(project)
                        Divider()
                    }
                    if !search.isEmpty && filtered.count == 1 { Text("No other matching projects.").foregroundStyle(.secondary).padding() }
                }
            }
            .frame(height: 252)
            Text("\(items.count) selected · \(Set(items.map(\.filament)).count) \(Set(items.map(\.filament)).count == 1 ? "color" : "colors")")
                .font(.headline).monospacedDigit()
            Text(plan.shared ? "Choose one spool for the whole plate in the preview." :
                    "Use + to add repeated copies of any model, or the same color number to share a spool.")
                .font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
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
        .task(id: plan.printer.id) {
            if let report = try? await model.printerFilaments(destinationId: plan.printer.id), !Task.isCancelled {
                loadedSpools = report.filaments
            }
        }
    }

    private func projectRow(_ project: Project) -> some View {
        let projectEntries = plan.entries(for: project.id)
        let count = projectEntries.count
        let title = project.words.title
        let minCount = project.id == plan.id ? 1 : 0
        return VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 10) {
                Toggle(isOn: Binding(get: { count > 0 }, set: { _ in plan.toggle(project) })) {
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
                .disabled(project.id == plan.id || (count == 0 && plan.entries.count >= PlatePlan.limit))
                .accessibilityIdentifier("plate-project-\(project.id)")
                Spacer(minLength: 4)
                if count > 0 {
                    HStack(spacing: 4) {
                        Button { plan.removeCopy(project) } label: { Image(systemName: "minus.circle") }
                            .buttonStyle(.borderless).disabled(count <= minCount)
                            .accessibilityLabel("Remove a copy of \(title)")
                            .accessibilityIdentifier("plate-remove-copy-\(project.id)")
                        Text("\(count)").font(.callout.monospacedDigit()).frame(minWidth: 18)
                        Button { plan.addCopy(project) } label: { Image(systemName: "plus.circle") }
                            .buttonStyle(.borderless).disabled(plan.entries.count >= PlatePlan.limit)
                            .accessibilityLabel("Add another copy of \(title)")
                            .accessibilityIdentifier("plate-add-copy-\(project.id)")
                    }
                }
                if !plan.shared, count == 1, let only = projectEntries.first {
                    colorMenu(for: only, label: title)
                }
            }
            if !plan.shared, count > 1 {
                ForEach(Array(projectEntries.enumerated()), id: \.element.id) { copyIndex, entry in
                    HStack {
                        Text("Copy \(copyIndex + 1)").font(.caption).foregroundStyle(.secondary).padding(.leading, 56)
                        Spacer()
                        colorMenu(for: entry, label: "\(title) copy \(copyIndex + 1)")
                    }
                }
            }
        }
        .padding(.vertical, 7).padding(.horizontal, 4).disabled(creating || checkLibrary)
    }

    private func colorMenu(for entry: PlatePlan.Entry, label: String) -> some View {
        let colour = plan.filamentNumber(for: entry.id) ?? 1
        let counterpartSpools = loadedSpools.map(\.counterpartFilament)
        let display = PrintPreviewPresentation.plateGroupDisplay(group: colour, loaded: counterpartSpools)
        return Menu {
            Button("Use its own spool") { plan.useColour(forEntry: entry.id, matching: nil) }
            Divider()
            ForEach(plan.entries.filter { plan.filamentNumber(for: $0.id) != colour }) { other in
                if let match = plan.projects.first(where: { $0.id == other.projectId }) {
                    let otherCopy = plan.entries(for: other.projectId)
                    let suffix = otherCopy.count > 1 ? " (Copy \((otherCopy.firstIndex(of: other) ?? 0) + 1))" : ""
                    let otherNumber = plan.filamentNumber(for: other.id) ?? 1
                    let otherDisplay = PrintPreviewPresentation.plateGroupDisplay(group: otherNumber, loaded: counterpartSpools)
                    Button("Share \(otherDisplay.title) with \(match.words.title)\(suffix)") {
                        plan.useColour(forEntry: entry.id, matching: other.id)
                    }
                }
            }
        } label: {
            HStack(spacing: 6) {
                if let spool = display.spool { SpoolDot(spool, size: 14) }
                Text(display.title)
            }
        }
        .fixedSize().accessibilityLabel("Color for \(label)").accessibilityValue(display.title)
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

        /// Even with one spool, a material-only revision can have the same model file.
        /// Only use the file as a fallback when the companion lacks revision identity.
        func keepsChoices(of earlier: Source) -> Bool {
            guard project == earlier.project, destination == earlier.destination, plate == earlier.plate,
                  published == earlier.published, filamentMode == earlier.filamentMode else { return false }
            let sameDesign = Project.sameDesign(design, earlier.design)
            let sameFile = file == earlier.file && version == earlier.version
            return sameDesign ?? sameFile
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
    let profileKey: String
    let retry: Int

    /// Slice inputs excluding manual pause layers and retry counter, so editing pauses keeps the known layer count.
    var withoutPauses: PrintPreviewRequest {
        var stripped = settings
        stripped.pauseBeforeLayers = []
        return PrintPreviewRequest(
            inventory: inventory, ready: ready, settingsServed: settingsServed,
            offersQuality: offersQuality, offersStrength: offersStrength, offersCopies: offersCopies,
            offersPauses: offersPauses, printsWithOwnSettings: printsWithOwnSettings, slicedOriginal: slicedOriginal,
            settings: stripped, filaments: filaments, mappingVersion: mappingVersion, profileKey: profileKey, retry: 0
        )
    }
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
    /// Last reported spools per printer so unselected printer cards keep their spool dots.
    @State private var spoolsByPrinter: [String: LoadedSpools] = [:]
    private var filaments: [PrinterFilament] { loaded.filaments }
    @State private var filamentState = Loading.loading
    @State private var inventoryRetry = 0
    @State private var loadedInventory: PrintInventoryRequest?
    @State private var slot: Int?
    @State private var userPickedSlot = false
    @State private var userPickedNotice: String?
    /// A multi-part model: its filaments, the loaded spools, and the spool chosen for each (filament index → slot).
    @State private var mapping: ColourMapping?
    @State private var mappingSlots: [Int: Int] = [:]
    /// Your Filament Library, and the custom profile override (one for a single-spool print, or per part for a 3MF).
    @State private var library: [SpareFilament] = []
    @State private var libraryLoaded = false
    @State private var profile: String?
    @State private var partProfiles: [Int: String] = [:]
    @State private var quality = PrintSettings.Quality.standard
    @State private var strength = PrintSettings.Strength.standard
    /// The person chose Quality / Strength in this sheet; until then each starts at a designer's file's own settings.
    @State private var qualityPicked = false
    @State private var strengthPicked = false
    @State private var copies = 1
    /// The person changed Copies (or loaded a saved copy count); `userEditedCopies` tracks explicit edits in this sheet.
    @State private var copiesPicked = false
    @State private var userEditedCopies = false
    @State private var userEditedPauses = false
    @State private var userEditedProfile = false
    @State private var userEditedPartProfiles: Set<Int> = []
    /// Scope for which server-provided `resume` settings were already applied once (prevents Read Again clobbering).
    @State private var resumedSource: PrintInventoryRequest.Source?
    /// The check "I checked the printer" was ticked for. It counts only while it is the one Print asks for (`printerCheck`).
    @State private var approved: PrinterCheck?
    /// The design this sheet is on, also while the companion leaves its name out.
    @State private var sheetDesign: PrintSheetDesign
    /// "Pause before layer" rows (the slicer's Add pause), e.g. to drop in magnets. Empty: no pause.
    @State private var pauseItems: [PauseRow] = []
    private var pauses: [Int] { pauseItems.map(\.layer) }
    @State private var estimate: PrintEstimate?
    @State private var lastLayerCount: (request: PrintPreviewRequest, layers: Int)?
    @State private var estimateState = Loading.idle
    @State private var checkingCache = false
    /// Stable per-sheet identity so two Mac Print windows never cancel each other's in-flight slice.
    @State private var sheetClientId = "mac-\(UUID().uuidString)"
    @State private var previewRetry = 0
    @State private var presentedPreview: PrintPreviewRequest?
    /// Live preview mode: defaults to instant client-side 3D color preview; Sliced Preview shows companion toolpath PNGs once sliced.
    @State private var previewMode: PrintPreviewMode = .color
    /// Explicit slice task triggered ONLY when the user clicks "Slice to Print".
    @State private var sliceTask: Task<Void, Never>?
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
        // Print Another keeps the last print's pauses (only user-entered layers); saved defaults have none.
        _pauseItems = State(initialValue: (opened.print?.settings?.pauseBeforeLayers ?? []).map { PauseRow(layer: $0) })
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
    private var offersProfiles: Bool { printer?.capabilities?.customFilaments == true && !slicedOriginal && !library.isEmpty }
    private var chosenProfile: SpareFilament? {
        guard offersProfiles, !published, let profile, filaments.isEmpty || chosen != nil else { return nil }
        return FilamentWords.compatible(library, with: chosen?.material, approved: chosen?.compatibleLibraryIds).first { $0.id == profile }
    }
    private func chosenProfile(part: ModelColourFilament) -> SpareFilament? {
        guard offersProfiles, let id = partProfiles[part.index], let tray = chosenTray(part) else { return nil }
        return FilamentWords.compatible(library, with: tray.material, approved: tray.compatibleLibraryIds).first { $0.id == id }
    }
    private var libraryIds: [String?]? {
        guard published, chosenSpoolPerColour != nil, let mapping else { return nil }
        let ids = mapping.filaments.map { chosenProfile(part: $0)?.id }
        return ids.contains { $0 != nil } ? ids : nil
    }
    /// The chosen library filaments whole, not only their ids: settings edited elsewhere need a new preview and layer count.
    private var profileKey: String {
        published ? (mapping?.filaments ?? []).map { String(describing: chosenProfile(part: $0)) }.joined(separator: "|") : String(describing: chosenProfile)
    }
    /// The current model's file version (a correction rewrites the same file), or the project's when it can't be read.
    private var modelVersion: Double { object.modelURL.map { FileVersion.of($0, else: object.updatedAtMs) } ?? object.updatedAtMs }

    private var inventoryRequest: PrintInventoryRequest {
        .init(source: .init(project: object.id, destination: model.printDestination(for: object)?.id,
                            plate: object.selectedPlate?.id, file: object.modelURL, version: modelVersion, published: published,
                            filamentMode: printer?.capabilities?.filaments, design: sheetDesign.id(object)),
              retry: inventoryRetry)
    }

    private var previewRequest: PrintPreviewRequest {
        let resolvedCopies = PrintPreviewPresentation.resolvedCopies(
            slicedOriginal: slicedOriginal,
            offersCopies: offersCopies,
            copies: copiesPicked ? copies : 1,
            hasSavedDefaultCopies: object.settings?.printDefaults?.copies != nil
        )
        let settings = PrintSettings(quality: offersQuality ? quality : .standard, strength: offersStrength ? strength : .standard, colour: colour,
                                     copies: resolvedCopies,
                                     pauseBeforeLayers: offersPauses ? Array(Set(pauses)).sorted() : [],
                                     libraryFilamentId: chosenProfile?.id,
                                     libraryFilamentIds: libraryIds)
        return .init(inventory: inventoryRequest, ready: settled && !needsSpool && mappingReady,
                     settingsServed: settingsServed, offersQuality: offersQuality, offersStrength: offersStrength,
                     offersCopies: offersCopies, offersPauses: offersPauses, printsWithOwnSettings: object.printsWithOwnSettings,
                     slicedOriginal: slicedOriginal, settings: settings, filaments: published ? chosenSpoolPerColour ?? [] : [],
                     mappingVersion: mapping?.modelVersion, profileKey: profileKey, retry: previewRetry)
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
            if let advisory = printer?.printAdvisory {
                NaturalHeightScroll(max: 100) { PrintAdvisoryBanner(advisory) }
            }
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
                if shownSlice != nil, let plan = estimate?.insertPlan { PrintAssemblyGuide(plan) }
                printOptions
            }
            if canPrepare, let check = printerCheck {
                // Why Print waits.
                Label { Text(object.uncertainPrintWords).fixedSize(horizontal: false, vertical: true) } icon: { Image(systemName: "exclamationmark.triangle.fill") }
                    .font(.callout).foregroundStyle(.orange)
                // The tick is for the check drawn here, whatever the companion says by the time it is clicked.
                Toggle("I checked the printer: it isn’t already printing this.", isOn: Binding(get: { approved == check }, set: { approved = $0 ? check : nil }))
                    .disabled(model.working.contains(object.id))
                    .accessibilityIdentifier("print-checked")
            }
            // Bambu Studio's own warning on this slice, word for word (KAN-224). Print stays on: the run asks
            // "Print anyway" with the same words before the printer is asked anything.
            if canPrepare, estimateState == .done, let note = estimate?.processNote, !note.isEmpty {
                Label { Text(note).textSelection(.enabled) } icon: { Image(systemName: "info.circle") }
                    .font(.callout).foregroundStyle(.secondary)
            }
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
                if model.working.contains(object.id) || estimateState == .loading || checkingCache { ProgressView().controlSize(.small) }
                Button("Cancel") { dismiss() }.controlSize(.large).keyboardShortcut(.cancelAction)
                // No keyboard shortcut: Print starts the printer, so it is always a deliberate click.
                if shownSlice != nil {
                    Button("Print on \(printer?.name ?? "Printer")") { send() }
                        .buttonStyle(.glassProminent).controlSize(.large)
                        .disabled(!canPrint)
                        .accessibilityValue("ready")
                        .accessibilityIdentifier("print-now")
                } else {
                    Button(estimateState == .loading ? (slicedOriginal ? "Checking sliced file…" : "Slicing…") : (checkingCache ? "Checking…" : (slicedOriginal ? "Check Sliced File" : "Slice to Print"))) { triggerSlice() }
                        .buttonStyle(.glassProminent).controlSize(.large)
                        .disabled(!canSlice)
                        .accessibilityValue(estimateState == .loading ? "slicing" : checkingCache ? "checking" : "needs-slice")
                        .accessibilityIdentifier("print-now")
                }
            }
        }
        .padding(24)
        .frame(width: 720)
        .tint(.filament)
        // The plate too: each plate of a 3MF has its own colours, and the sheet can change plates.
        .latestTask(id: inventory) { await loadFilaments(inventory) }
        .task { await loadLibrary() }
        .task {
            while !Task.isCancelled {
                await model.refreshPrinters()
                do { try await Task.sleep(for: .seconds(10)) } catch { return }
            }
        }
        .onReceive(NotificationCenter.default.publisher(for: SpareFilamentLibrary.settingsChangedNotification)) { _ in Task { await loadLibrary() } }
        .onChange(of: printer?.id) { profile = nil; partProfiles = [:]; userEditedProfile = false; userEditedPartProfiles = []; resumedSource = nil }
        .onChange(of: object.selectedPlate?.id) { profile = nil; partProfiles = [:]; userEditedProfile = false; userEditedPartProfiles = []; resumedSource = nil }
        .onChange(of: chosen?.material) { if libraryLoaded && chosenProfile == nil { profile = nil } }
        .onChange(of: mappingSlots) {
            guard libraryLoaded else { return }
            for part in mapping?.filaments ?? [] where chosenProfile(part: part) == nil { partProfiles[part.index] = nil }
        }
        .onChange(of: object.current?.designId, initial: true) { sheetDesign.see(object) }
        // "I checked the printer" was about one send, plate and design. Another one asks again, also when the first comes back.
        .onChange(of: printerCheck) { approved = nil }
        // The MCP's answer can arrive while the sheet is open: a designer's file then starts at its own settings.
        .onChange(of: object.printsWithOwnSettings) { _, own in
            if own && !qualityPicked { quality = .standard }
            if own && !strengthPicked { strength = .standard }
        }
        // Changing spools, quality, strength, copies, pauses or printer invalidates any prior slice immediately
        // without starting a background slice: the live 3D color preview updates in <1ms and the user decides when to slice.
        .onChange(of: preview) { _, _ in
            sliceTask?.cancel()
            sliceTask = nil
            estimate = nil
            presentedPreview = nil
            estimateState = .idle
            checkingCache = false
            if previewMode == .sliced { previewMode = .color }
        }
        .onChange(of: presentedPreview, initial: true) { _, presented in
            if let presented, let layers = estimate?.layers, layers > 1 {
                lastLayerCount = (presented.withoutPauses, layers)
            }
        }
        // Reuse an already-sliced file or a verified cached slice for these exact choices without forcing "Slice to Print".
        .latestTask(id: preview) { await loadCachedOrAlreadySliced(preview) }
        .onDisappear {
            sliceTask?.cancel()
            sliceTask = nil
        }
    }

    private var printOptions: some View {
        HStack(alignment: .top, spacing: 16) {
            // Live 3D preview and on-demand sliced preview for the selected spools and settings.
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
                if offersPauses {
                    DisclosureGroup {
                        VStack(alignment: .leading, spacing: 8) { pauseRows }.padding(.top, 6)
                    } label: {
                        Text(pauses.isEmpty ? "Advanced" : "Advanced · \(pauses.count) manual stops")
                            .accessibilityIdentifier("advanced-stops")
                    }
                }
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
                                    loaded: destination.id == printer?.id && settled ? loaded : (spoolsByPrinter[destination.id] ?? .init()))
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

    // MARK: Colours (v1: one colour)

    @ViewBuilder private func materialNoticeBanner(_ text: String) -> some View {
        HStack(alignment: .top, spacing: 8) {
            Image(systemName: "exclamationmark.triangle.fill")
                .foregroundStyle(.orange)
                .padding(.top, 1)
            Text(text)
                .font(.callout)
                .foregroundStyle(.primary)
                .fixedSize(horizontal: false, vertical: true)
        }
        .padding(10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .glassEffect(.regular.tint(.orange.opacity(0.16)), in: .rect(cornerRadius: 12))
        .accessibilityIdentifier("filament-material-notice")
    }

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
            if let notice = loaded.notice {
                materialNoticeBanner(notice)
            }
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
                VStack(alignment: .leading, spacing: 10) {
                    if let chosen {
                        HStack(spacing: 8) {
                            SpoolDot(chosen, size: 22)
                            Text(Self.name(chosen)).font(.subheadline.weight(.medium)).lineLimit(2)
                        }
                    } else {
                        Text("Choose a spool").font(.subheadline).foregroundStyle(.secondary)
                            .accessibilityIdentifier("choose-a-spool-hint")
                    }
                    MacSpoolPickerRow(filaments: filaments, selected: manualSlotSelection)
                        .disabled(model.working.contains(object.id))
                    if let note = spoolNote {
                        Text(note).font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                    }
                }
            }
            if filaments.isEmpty || chosen != nil {
                profileMenu(current: chosenProfile, part: nil, spool: chosen)
            }
            if loaded.hasBlocked { NaturalHeightScroll(max: 200) { UnavailableSpools(loaded.unavailable, problem: loaded.problem) } }
        }
    }

    /// Filament Library profile selector for a single-spool / fixed-feed print or one part of a 3MF.
    @ViewBuilder private func profileMenu(current: SpareFilament?, part: ModelColourFilament?, spool: PrinterFilament?) -> some View {
        if offersProfiles {
            let compatible = FilamentWords.compatible(library, with: spool?.material, approved: spool?.compatibleLibraryIds)
            HStack(spacing: 8) {
                Text("Profile").font(.caption).foregroundStyle(.secondary)
                Menu {
                    Button {
                        if let part { partProfiles[part.index] = nil; userEditedPartProfiles.insert(part.index) }
                        else { profile = nil; userEditedProfile = true }
                    } label: {
                        Text(current == nil ? "✓ Printer’s own settings" : "Printer’s own settings")
                    }
                    if !compatible.isEmpty {
                        Divider()
                        ForEach(compatible) { spool in
                            let label = [FilamentWords.title(spool), spool.settingsSummary].compactMap { $0 }.joined(separator: " · ")
                            Button {
                                if let part { partProfiles[part.index] = spool.id; userEditedPartProfiles.insert(part.index) }
                                else { profile = spool.id; userEditedProfile = true }
                            } label: {
                                Text(current?.id == spool.id ? "✓ \(label)" : label)
                            }
                        }
                    }
                } label: {
                    HStack(spacing: 6) {
                        if let current { SpoolDot(current, size: 14) }
                        Text(current.map { FilamentWords.title($0) } ?? "Printer’s own settings")
                            .font(.caption)
                    }
                }
                .menuStyle(.borderlessButton).fixedSize()
                .disabled(model.working.contains(object.id))
                .accessibilityIdentifier(part.map { "print-library-filament-\($0.index)" } ?? "print-library-filament")
            }
        }
    }

    private func loadLibrary() async {
        if let latest = try? await model.spareFilaments(), !Task.isCancelled {
            library = latest
            libraryLoaded = true
        }
    }

    /// "A2 · Sunflower Yellow PLA Basic", in the printer MCP's words.
    static func name(_ filament: PrinterFilament) -> String { filament.title }

    // MARK: Pauses

    /// The slicer's "Add pause" through the printer's MCP (`pause_at_layers`): the printer stops by itself before the layer.
    private var offersPauses: Bool { !slicedOriginal && printer?.capabilities?.layerPauses == true }
    /// The slice's layer count once the estimate has it — kept while editing manual pauses for the same slice inputs.
    private var layerCount: Int? {
        if let layers = estimate?.layers, layers > 1 { return layers }
        if let lastLayerCount, lastLayerCount.request == previewRequest.withoutPauses { return lastLayerCount.layers }
        return nil
    }

    private static let maxPauses = 16
    /// Room for another pause after the last one.
    private var canAddPause: Bool { pauseItems.count < Self.maxPauses && (pauses.max() ?? 1) < (layerCount ?? 100_000) }

    @ViewBuilder private var pauseRows: some View {
        Text("Manual layer stops").font(.subheadline.weight(.semibold))
        ForEach(Array($pauseItems.enumerated()), id: \.element.id) { index, $row in
            HStack(spacing: 6) {
                Text("Before layer")
                TextField("Layer", value: $row.layer, format: .number.grouping(.never))
                    .textFieldStyle(.roundedBorder)
                    .multilineTextAlignment(.trailing)
                    .monospacedDigit()
                    .frame(width: 64)
                    .onChange(of: row.layer) { _, newValue in
                        userEditedPauses = true
                        let clamped = min(max(2, newValue), layerCount ?? 100_000)
                        if clamped != newValue { row.layer = clamped }
                    }
                    .accessibilityLabel("Pause before layer")
                if let count = layerCount {
                    Text("of \(count)").monospacedDigit().foregroundStyle(.secondary)
                }
                Stepper("Before layer \(row.layer)", value: Binding(get: { row.layer }, set: { row.layer = $0; userEditedPauses = true }), in: 2...(layerCount ?? 100_000))
                    .labelsHidden()
                    .accessibilityIdentifier("pause-\(index)")
                Spacer(minLength: 4)
                Button { pauseItems.removeAll { $0.id == row.id }; userEditedPauses = true } label: { Image(systemName: "minus.circle.fill") }
                    .buttonStyle(.borderless).foregroundStyle(.secondary).accessibilityLabel("Remove this pause")
            }
            .foregroundStyle(layerCount.map { row.layer > $0 } == true ? .red : .primary)
        }
        // Print takes at most 16 pauses (PrintSettingsSchema.pauseBeforeLayers).
        if canAddPause {
            Button(pauseItems.isEmpty ? "Add a layer stop" : "Add another stop") {
                let next = (pauses.max() ?? 1) + 1
                pauseItems.append(PauseRow(layer: min(next, layerCount ?? next)))
                userEditedPauses = true
            }
            .accessibilityIdentifier("add-pause")
        }
        if !pauseItems.isEmpty {
            Text("These are extra stops for this print. The printer waits for you to resume. The design’s automatic pauses are already included.")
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
            if let tray = chosenTray(filament) { SpoolDot(tray, size: 18) }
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
            if let notice = mapping?.notice {
                materialNoticeBanner(notice)
            }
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
                                if let tray = chosenTray(filament) {
                                    profileMenu(current: chosenProfile(part: filament), part: filament, spool: tray)
                                        .padding(.leading, 28)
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
            } else if checkingCache {
                HStack(spacing: 6) { ProgressView().controlSize(.mini); Text("Checking for an existing slice…") }.font(.callout).foregroundStyle(.secondary)
            } else if !settingsServed {
                Text("Uses your printer’s saved settings when you print.").font(.callout).foregroundStyle(.secondary)
            } else if !published && settled && needsSpool && chosen == nil && !filaments.isEmpty {
                Text("Choose a spool to slice and print.")
                    .font(.caption).foregroundStyle(.secondary)
            } else {
                Text("Click Slice to Print for exact time, weight and sliced preview.")
                    .font(.caption).foregroundStyle(.secondary)
            }
        }
        if settingsServed, let printer, printer.capabilities?.quality == false || printer.capabilities?.strength == false,
           let update = printer.capabilities?.update {
            Text(update.message).font(.caption).foregroundStyle(.secondary)
        }
    }

    /// Copies: displays "1" by default and disables "-" at 1, never "as the printer profile says".
    @ViewBuilder private var copiesRow: some View {
        let displayed = PrintPreviewPresentation.copiesDisplay(copiesPicked ? copies : nil)
        Stepper(value: Binding(get: { copiesPicked ? copies : 1 }, set: { copies = $0; copiesPicked = true; userEditedCopies = true }), in: 1...64) {
            Text("Copies: \(displayed)").font(.headline).monospacedDigit()
        }
        .accessibilityValue(displayed)
        .accessibilityIdentifier("copies")
    }

    /// "1 h 12 min · 22 g · 0.20 mm · 15% default infill".
    static func summary(_ estimate: PrintEstimate) -> String {
        [estimate.seconds.map { ObjectWords.formatMinutes($0 / 60) }, Format.grams(estimate.grams),
         estimate.layerHeightMm.map { String(format: "%.2f mm", $0) }, estimate.infillPercent.map { "\(Int($0.rounded()))% default infill" }]
            .compactMap { $0 }.joined(separator: " · ")
    }

    private var previewFailure: String? {
        switch estimateState {
        case .failed(let message), .refused(let message): return message
        default: return nil
        }
    }

    private var activeResultParts: [Project.ResultPart] {
        guard let parts = object.current?.parts, !parts.isEmpty else { return [] }
        let plate = object.selectedPlate?.plateIndex
        let filtered = parts.filter { plate == nil || $0.plate == nil || $0.plate == plate }
        return filtered.isEmpty ? parts : filtered
    }

    private var liveSingleTint: PrintPreviewPresentation.StageTint? {
        PrintPreviewPresentation.singleTint(
            chosenColour: chosen?.colour,
            chosenOpacity: chosen?.resolvedOpacity,
            profileColour: chosenProfile?.colour,
            profileOpacity: chosenProfile?.resolvedOpacity
        )
    }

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
        let counterpartFilaments: [CounterpartKit.ModelColourFilament] = (mapping?.filaments ?? []).map {
            .init(index: $0.index, name: $0.name, colour: $0.colour, material: $0.material, slot: $0.slot)
        }
        return PrintPreviewPresentation.partTints(
            parts: activeResultParts,
            filaments: counterpartFilaments,
            chosenByFilamentIndex: byIndex
        )
    }

    private var livePreviewColorToken: String {
        if published {
            let tokens = livePartTints.compactMap { $0?.token }
            if !tokens.isEmpty { return tokens.joined(separator: ",") }
            let mapped = (mapping?.filaments ?? []).compactMap { filament -> String? in
                if let profile = chosenProfile(part: filament) {
                    return PrintPreviewPresentation.stageTint(colour: profile.colour, opacity: profile.resolvedOpacity)?.token
                }
                guard let tray = chosenTray(filament) else { return nil }
                return PrintPreviewPresentation.stageTint(colour: tray.colour, opacity: tray.resolvedOpacity)?.token
            }
            return mapped.isEmpty ? "neutral" : mapped.joined(separator: ",")
        }
        return liveSingleTint?.token ?? "neutral"
    }

    private var liveStageParts: [StageModel.Part] {
        guard published else { return [] }
        let parts = activeResultParts
        let tints = livePartTints
        let resolved: [StageModel.Part] = parts.enumerated().compactMap { index, part in
            guard let url = object.projectFile(part.mesh),
                  let version = FileVersion.existing(url, projectVersion: object.updatedAtMs) else { return nil }
            let tint = index < tints.count ? tints[index].map(Self.nsColor) : nil
            return StageModel.Part(url: url, version: version, tint: tint)
        }
        return resolved.count == parts.count ? resolved : []
    }

    private var liveSingleModelURL: URL? {
        if let own = object.partMesh, own != "model.stl",
           let url = object.projectFile(own), FileManager.default.fileExists(atPath: url.path) { return url }
        if let url = object.modelURL, url.pathExtension.lowercased() == "stl",
           FileManager.default.fileExists(atPath: url.path) { return url }
        if let merged = object.current?.mergedMesh, let url = object.projectFile(merged),
           FileManager.default.fileExists(atPath: url.path) { return url }
        if let url = object.mergedMeshURL, FileManager.default.fileExists(atPath: url.path) { return url }
        return nil
    }

    private static func nsColor(_ tint: PrintPreviewPresentation.StageTint) -> NSColor {
        let rgb = tint.rgb
        return NSColor(srgbRed: rgb.red, green: rgb.green, blue: rgb.blue, alpha: tint.alpha)
    }

    /// Instant client-side 3D color preview (default) + Sliced Preview toggle once sliced.
    @ViewBuilder private var whatWillPrint: some View {
        VStack(alignment: .leading, spacing: 8) {
            Picker("Preview mode", selection: $previewMode) {
                ForEach(PrintPreviewMode.allCases, id: \.self) { mode in
                    Text(mode.title).tag(mode)
                }
            }
            .pickerStyle(.segmented)
            .labelsHidden()
            .accessibilityIdentifier("print-preview-mode")

            if previewMode == .color {
                liveColorPreview
            } else {
                slicedPreviewContent
            }

            if let failure = previewFailure {
                VStack(alignment: .leading, spacing: 6) {
                    Label("Couldn’t slice this plate", systemImage: "exclamationmark.triangle.fill").foregroundStyle(.orange)
                    ScrollView {
                        Text(failure).font(.callout).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .frame(maxHeight: 96)
                    Button("Retry Slice", systemImage: "arrow.clockwise") { triggerSlice() }
                        .disabled(!canSlice)
                        .accessibilityIdentifier("retry-preview")
                }
            }
        }
    }

    @ViewBuilder private var liveColorPreview: some View {
        let stageParts = liveStageParts
        ZStack(alignment: .topLeading) {
            if let first = stageParts.first {
                PrintModelStage(
                    url: first.url,
                    version: first.version,
                    parts: stageParts
                )
            } else if let url = liveSingleModelURL {
                PrintModelStage(
                    url: url,
                    version: FileVersion.of(url, else: object.updatedAtMs),
                    tint: liveSingleTint.map(Self.nsColor)
                )
            } else if let thumb = object.thumbnailURL {
                FileImage(url: thumb, version: object.mediaVersion)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .background(printStageBackdrop)
            } else {
                ZStack {
                    printStageBackdrop
                    Image(systemName: "cube.fill")
                        .font(.system(size: 56))
                        .foregroundStyle(liveSingleTint.map { Color(red: $0.rgb.red, green: $0.rgb.green, blue: $0.rgb.blue).opacity($0.alpha) } ?? Color(white: 0.65))
                }
            }
            liveColorOverlayBadge
                .padding(.top, 8)
                .padding(.leading, 8)
                .padding(.trailing, 72)
        }
        .frame(maxWidth: .infinity)
        .frame(height: 240)
        .clipShape(.rect(cornerRadius: 14))
        .accessibilityElement(children: .contain)
        .accessibilityLabel("3D color preview")
        .accessibilityValue(livePreviewColorToken)
        .accessibilityIdentifier("print-color-preview")
    }

    private var printStageBackdrop: some View {
        ZStack {
            LinearGradient(colors: [.stageTop, .stageBottom], startPoint: .top, endPoint: .bottom)
            RadialGradient(colors: [Color.white.opacity(0.10), .clear], center: .init(x: 0.5, y: 0.62), startRadius: 4, endRadius: 220)
        }
    }

    @ViewBuilder private var liveColorOverlayBadge: some View {
        if published, let mapping, !mapping.filaments.isEmpty {
            let dots: [(hex: String, opacity: FilamentOpacity)] = mapping.filaments.compactMap { filament in
                if let profile = chosenProfile(part: filament) {
                    return (profile.colour, profile.resolvedOpacity)
                }
                guard let tray = chosenTray(filament) else { return nil }
                return (tray.colour, tray.resolvedOpacity)
            }
            if !dots.isEmpty {
                HStack(spacing: 5) {
                    ForEach(Array(dots.prefix(4).enumerated()), id: \.offset) { _, dot in
                        SpoolDot(hex: dot.hex, opacity: dot.opacity, size: 14)
                    }
                    if dots.count > 4 { Text("+\(dots.count - 4)").font(.caption2.weight(.semibold)) }
                }
                .padding(.horizontal, 8).padding(.vertical, 5)
                .glassEffect(.regular, in: .capsule)
            }
        } else if let chosen {
            HStack(spacing: 6) {
                SpoolDot(chosen, size: 14)
                Text("\(chosen.chipSlotMaterial) · \(chosen.chipColorName)").font(.caption.weight(.medium)).lineLimit(1)
            }
            .padding(.horizontal, 8).padding(.vertical, 5)
            .glassEffect(.regular, in: .capsule)
        } else if let chosenProfile {
            HStack(spacing: 6) {
                SpoolDot(chosenProfile, size: 14)
                Text(FilamentWords.title(chosenProfile)).font(.caption.weight(.medium)).lineLimit(1)
            }
            .padding(.horizontal, 8).padding(.vertical, 5)
            .glassEffect(.regular, in: .capsule)
        }
    }

    @ViewBuilder private var slicedPreviewContent: some View {
        if shownSlice != nil, let preview = estimate?.preview {
            ForEach(preview.views) { view in
                VStack(alignment: .leading, spacing: 4) {
                    if let image = PlatePreviewCache.image(view) {
                        Image(nsImage: image).resizable().interpolation(.high).aspectRatio(contentMode: .fit)
                            .frame(maxWidth: .infinity, maxHeight: 190).background(.white, in: .rect(cornerRadius: 12))
                            .accessibilityLabel(view.label)
                    }
                    Text(view.label).font(.caption).foregroundStyle(.secondary)
                }
            }
            Text("Drawn from the sliced file this button sends.").font(.caption2).foregroundStyle(.tertiary)
        } else if settled && (needsSpool || !mappingReady) {
            Text(mapping?.stuck ?? loaded.stuck ?? "Choose a spool for each colour to slice this plate.")
                .font(.callout).foregroundStyle(.secondary)
                .frame(maxWidth: .infinity, minHeight: 160)
        } else if estimateState == .loading {
            HStack(spacing: 6) { ProgressView().controlSize(.mini); Text("Slicing it to show you…") }
                .font(.callout).foregroundStyle(.secondary)
                .frame(maxWidth: .infinity, minHeight: 160)
        } else if estimateState == .done {
            Text("Update \(printer?.mcpName ?? "your printer service") in Settings → Printers so Counterpart can show you what will print.")
                .font(.callout).foregroundStyle(.secondary).frame(maxWidth: .infinity, minHeight: 120, alignment: .topLeading)
        } else {
            VStack(spacing: 10) {
                Text("Not sliced yet for these settings.")
                    .font(.callout).foregroundStyle(.secondary)
                if canSlice {
                    Button("Slice to Preview") { triggerSlice() }
                        .accessibilityIdentifier("slice-preview-button")
                }
            }
            .frame(maxWidth: .infinity, minHeight: 160)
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

    private var canSlice: Bool {
        canPrepare && settled && !needsSpool && estimateState != .loading && !model.working.contains(object.id) && mappingReady
            && (words.actions.contains(.print) || words.actions.contains(.printChecked))
            && (settingsServed || chosen != nil || (filamentState == .done && filaments.isEmpty))
            && !(offersPauses && (layerCount.map { count in pauses.contains { $0 > count } } ?? false))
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

    private var manualSlotSelection: Binding<Int?> {
        Binding(get: { slot }, set: { next in
            slot = next
            userPickedSlot = next != nil
            userPickedNotice = next != nil ? loaded.notice : nil
        })
    }

    private func applyResumeIfInitial(_ resume: PrintResumeSettings?, for source: PrintInventoryRequest.Source, filamentIndices: [Int]) {
        guard resumedSource.map({ source.keepsChoices(of: $0) }) != true else { return }
        resumedSource = source
        guard let update = PrintPreviewPresentation.resumeUpdate(
            from: resume,
            slicedOriginal: slicedOriginal,
            offersQuality: offersQuality,
            offersStrength: offersStrength,
            offersCopies: offersCopies,
            offersPauses: offersPauses,
            offersCustomFilaments: printer?.capabilities?.customFilaments == true && !slicedOriginal,
            qualityPicked: qualityPicked,
            strengthPicked: strengthPicked,
            userEditedCopies: userEditedCopies,
            userEditedPauses: userEditedPauses,
            userEditedProfile: userEditedProfile,
            userEditedPartProfiles: userEditedPartProfiles,
            filamentIndices: filamentIndices
        ) else { return }
        if let q = update.quality, let macQuality = PrintSettings.Quality(rawValue: q.rawValue) { quality = macQuality }
        if let s = update.strength, let macStrength = PrintSettings.Strength(rawValue: s.rawValue) { strength = macStrength }
        if let c = update.copies { copies = c; copiesPicked = true }
        if let layers = update.pauseBeforeLayers { pauseItems = layers.map { PauseRow(layer: $0) } }
        if let singleProfile = update.libraryFilamentId { profile = singleProfile }
        if let partMap = update.partLibraryFilamentIds {
            for (index, id) in partMap { partProfiles[index] = id }
        }
    }

    private func loadFilaments(_ request: PrintInventoryRequest) async {
        guard !Task.isCancelled, request == inventoryRequest else { return }
        if loadedInventory.map({ request.source.keepsChoices(of: $0.source) }) != true {
            loaded = .init(); slot = nil; userPickedSlot = false; userPickedNotice = nil; mapping = nil; mappingSlots = [:]
            resumedSource = nil; profile = nil; partProfiles = [:]; userEditedProfile = false; userEditedPartProfiles = []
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
                applyResumeIfInitial(latest.resume, for: request.source, filamentIndices: latest.filaments.map(\.index))
            } else {
                let reported = try await model.filaments(request.source.project)
                guard !Task.isCancelled, request == inventoryRequest else { return }
                let latest = try request.choices(in: reported)
                let resolved = PrintPreviewPresentation.initialSingleSpoolSlot(
                    menu: latest,
                    for: destination,
                    keeping: chosen,
                    userPicked: userPickedSlot,
                    previousNotice: userPickedNotice
                )
                slot = resolved
                if !userPickedSlot || resolved == nil || latest.notice != userPickedNotice {
                    userPickedSlot = false
                    userPickedNotice = nil
                }
                loaded = latest
                applyResumeIfInitial(latest.resume, for: request.source, filamentIndices: [])
            }
            spoolsByPrinter[destination] = loaded
            loadedInventory = request
            filamentState = .done
        } catch {
            guard !Task.isCancelled, request == inventoryRequest else { return }
            let fallback = request.source.published ? "Couldn’t match this model’s colors to the loaded spools." : "Couldn’t read the printer’s filament."
            filamentState = .failed((error as? SpoolReportError)?.rawValue ?? (error as? ControlRemoteError)?.message.nilIfEmpty ?? fallback)
        }
    }

    private static let mismatched = "The preview was incomplete or didn’t match the slice. Try creating it again."

    private func loadCachedOrAlreadySliced(_ request: PrintPreviewRequest) async {
        guard !Task.isCancelled, request == previewRequest else { return }
        guard let destination = request.inventory.source.destination, request.inventory.source.file != nil,
              request.settingsServed, request.ready else { checkingCache = false; return }
        if request.slicedOriginal {
            // Already-sliced 3MF: inspect/reuse immediately (0 slice_stl calls) without forcing "Slice to Print".
            await loadEstimate(request)
            return
        }
        checkingCache = true
        defer { if request == previewRequest { checkingCache = false } }
        let settings = request.settings
        var lookup: ControlClient.CachedEstimateResult = .miss
        for attempt in 0...1 {
            do {
                lookup = try await model.cachedEstimate(
                    request.inventory.source.project, destinationId: destination,
                    quality: settings.quality, strength: settings.strength, copies: settings.copies,
                    filaments: request.filaments, modelVersion: request.mappingVersion,
                    colour: settings.colour, pauseBeforeLayers: settings.pauseBeforeLayers,
                    libraryFilamentId: settings.libraryFilamentId,
                    libraryFilamentIds: settings.libraryFilamentIds,
                    clientId: sheetClientId
                )
                break
            } catch is CancellationError {
                return
            } catch {
                if attempt == 0 && !Task.isCancelled && request == previewRequest && checkingCache {
                    try? await Task.sleep(for: .milliseconds(1500))
                    guard !Task.isCancelled, request == previewRequest, checkingCache else { return }
                    continue
                }
                lookup = .miss
            }
        }
        // A manual slice may have started and even finished while this lookup was pending.
        // In particular, joining an old "running" result would erase the finished preview.
        guard !Task.isCancelled, request == previewRequest, checkingCache, estimateState == .idle else { return }
        switch lookup {
        case .running:
            checkingCache = false
            await loadEstimate(request)
        case .hit(let result):
            guard result.destinationId == destination, sheetDesign.accepts(result.designId, for: object) else { return }
            if let preview = result.preview, !PlatePreviewCache.canDisplay(preview, for: result.sliceSha256) { return }
            estimate = result
            presentedPreview = request
            estimateState = .done
        case .miss:
            break
        }
    }

    private func triggerSlice() {
        guard canSlice else { return }
        checkingCache = false
        let request = previewRequest
        sliceTask?.cancel()
        sliceTask = Task { await loadEstimate(request) }
    }

    private func loadEstimate(_ request: PrintPreviewRequest) async {
        guard !Task.isCancelled, request == previewRequest else { return }
        estimate = nil
        presentedPreview = nil
        guard let destination = request.inventory.source.destination, request.inventory.source.file != nil,
              request.settingsServed, request.ready else { estimateState = .idle; return }
        estimateState = .loading
        guard !Task.isCancelled, request == previewRequest else { return }
        do {
            let settings = request.settings
            let result = try await model.estimate(request.inventory.source.project, destinationId: destination,
                                                  quality: settings.quality, strength: settings.strength, copies: settings.copies,
                                                  filaments: request.filaments, modelVersion: request.mappingVersion,
                                                  colour: settings.colour, pauseBeforeLayers: settings.pauseBeforeLayers,
                                                  libraryFilamentId: settings.libraryFilamentId,
                                                  libraryFilamentIds: settings.libraryFilamentIds,
                                                  clientId: model.capabilities?.cachedEstimate == true ? sheetClientId : nil)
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
            if shownSlice != nil { previewMode = .sliced }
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

/// One "Pause before layer" row, with an identity of its own so removing or editing never indexes out of bounds.
struct PauseRow: Identifiable, Equatable {
    var id = UUID()
    var layer: Int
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
                ForEach(loaded.filaments) { SpoolDot($0, size: 11) }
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

/// A spool's colour, as a filled dot with its hub. Translucent and clear filaments show a glass-over-checkerboard swatch.
struct SpoolDot: View {
    let hex: String
    var opacity: FilamentOpacity? = nil
    var size: CGFloat = 30
    var selected = false
    private var resolved: FilamentOpacity { opacity ?? .infer(colour: hex) }
    var body: some View {
        ZStack {
            FilamentSwatch(Color(hex: hex), opacity: resolved, size: size)
            if resolved == .opaque { Circle().strokeBorder(.white.opacity(0.25), lineWidth: 1) }
            Circle().fill(.black.opacity(resolved == .opaque ? 0.35 : 0.25)).frame(width: size * 0.32)
        }
        .frame(width: size, height: size)
        .overlay { if selected { Circle().strokeBorder(Color.filament, lineWidth: 2.5).padding(-4) } }
        .accessibilityHidden(true)
    }
}

extension SpoolDot {
    init(_ spool: SpareFilament, size: CGFloat = 30, selected: Bool = false) {
        self.init(hex: spool.colour, opacity: spool.resolvedOpacity, size: size, selected: selected)
    }
    init(_ spool: PrinterFilament, size: CGFloat = 30, selected: Bool = false) {
        self.init(hex: spool.colour, opacity: spool.resolvedOpacity, size: size, selected: selected)
    }
    init(_ spool: CounterpartKit.PrinterFilament, size: CGFloat = 30, selected: Bool = false) {
        self.init(hex: spool.colour, opacity: spool.resolvedOpacity, size: size, selected: selected)
    }
}

/// Concise 2-line spool chips matching iOS, keeping the full slot/nozzle title in the wide header above.
struct MacSpoolPickerRow: View {
    let filaments: [PrinterFilament]
    @Binding var selected: Int?

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 10) {
                ForEach(filaments) { spool in
                    let isSelected = selected == spool.slot
                    Button { selected = spool.slot } label: {
                        VStack(spacing: 4) {
                            SpoolDot(spool, size: 28, selected: isSelected)
                            VStack(spacing: 1) {
                                Text(spool.chipSlotMaterial)
                                    .font(.caption2.weight(.semibold))
                                    .foregroundStyle(isSelected ? .primary : .secondary)
                                    .lineLimit(1)
                                Text(spool.chipColorName)
                                    .font(.caption2)
                                    .foregroundStyle(.secondary)
                                    .lineLimit(1)
                            }
                            .frame(minWidth: 54, maxWidth: 80)
                        }
                        .padding(.vertical, 4)
                    }
                    .buttonStyle(.plain)
                    .help(spool.title)
                    .accessibilityLabel("\(spool.slotLabel), \(spool.title)")
                    .accessibilityValue("\(spool.chipSlotMaterial), \(spool.chipColorName)")
                    .accessibilityIdentifier("spool-chip-\(spool.slot)")
                    .accessibilityAddTraits(isSelected ? .isSelected : [])
                }
            }
            .padding(.horizontal, 5).padding(.top, 4)
        }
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

/// Instant tinted 3D stage for the Mac Print sheet, built directly on `StageModel` so it works identically in both
/// the app and `AgentKitTests`, keeping the last tinted still visible across color taps with zero spinner flash.
private struct PrintModelStage: View {
    let url: URL
    let version: Double
    var tint: NSColor? = nil
    var parts: [StageModel.Part] = []
    @State private var still: CGImage?
    @State private var stillIdentity: String?
    @State private var stillGeometryIdentity: String?
    @State private var live = false

    private var source: StageModel {
        StageModel(url: url, version: version, tint: tint, parts: parts)
    }

    var body: some View {
        let source = source
        let yaw = ModelPoster.initialYaw
        let pitch = ModelPoster.initialPitch
        let fit: Float = 0.15
        let imageIdentity = "\(source.modelKey)#\(yaw)#\(pitch)#\(fit)"
        let geometryIdentity = "\(url.absoluteString)#\(version)#\(parts.map { "\($0.url.absoluteString)#\($0.version)" }.joined(separator: "|"))"
        let cached = ModelPoster.cached(key: source.modelKey, yaw: yaw, pitch: pitch, fit: fit)
        let shown = cached ?? ((stillIdentity == imageIdentity || stillGeometryIdentity == geometryIdentity) ? still : nil)
        ZStack {
            LinearGradient(colors: [.stageTop, .stageBottom], startPoint: .top, endPoint: .bottom)
            RadialGradient(colors: [Color.white.opacity(0.10), .clear], center: .init(x: 0.5, y: 0.62), startRadius: 4, endRadius: 220)
            if live {
                RealityView { content in
                    content.camera = .virtual
                    if let loaded = await source.cached(), !Task.isCancelled {
                        content.add(ModelPoster.scene(model: loaded, yaw: yaw, pitch: pitch, fit: fit).root)
                    }
                }
                .realityViewCameraControls(.orbit)
                .id(source.modelKey)
            } else if let shown {
                Image(decorative: shown, scale: 1).resizable().scaledToFit()
                    .contentShape(Rectangle())
                    .gesture(DragGesture(minimumDistance: 2).onChanged { _ in live = true })
            } else {
                ProgressView()
            }
            if !live {
                VStack {
                    HStack {
                        Spacer()
                        Button { live = true } label: { Label("3D", systemImage: "rotate.3d") }
                            .buttonStyle(.glass).controlSize(.small).padding(8)
                            .environment(\.colorScheme, .dark)
                    }
                    Spacer()
                }
            }
        }
        .task(id: imageIdentity) {
            if stillIdentity == imageIdentity, still != nil { return }
            if let image = await source.prepareStill(yaw: yaw, pitch: pitch, fit: fit, measured: nil), !Task.isCancelled {
                still = image
                stillIdentity = imageIdentity
                stillGeometryIdentity = geometryIdentity
            }
        }
        .onChange(of: imageIdentity) { _, _ in live = false }
    }
}
