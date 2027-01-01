import SwiftUI
import UIKit
import CounterpartKit

/// Shared by the library, the Add sheet and a non-RFID slot.
struct SpoolPhotoMenu: View {
    let store: ProjectsStore
    let printer: String?
    let title: String
    @Binding var scanning: Bool
    @Binding var problem: String?
    let received: (FilamentPhotoScan) -> Void

    var body: some View {
        if scanning {
            HStack { ProgressView(); Text("Reading spool label…") }
        } else {
            Menu {
                Button("Take Photo", systemImage: "camera") { read(camera: true) }
                Button("Choose Photo", systemImage: "photo") { read(camera: false) }
            } label: {
                Label(title, systemImage: "camera.viewfinder")
            }
        }
    }

    private func read(camera: Bool) {
        guard !scanning else { return }
        scanning = true
        problem = nil
        Task {
            defer { scanning = false }
            do {
                let picked: PickedPhoto?
                if camera { picked = try await PhotoSources.takePhoto() }
                else { picked = try await PhotoSources.pick(limit: 1).first }
                guard let picked else { return }
                let type = picked.ext == "jpg" ? "image/jpeg" : "image/" + picked.ext
                let result = try await store.mac.client.identifyFilament(picked.data, contentType: type, destinationId: printer)
                received(result)
            } catch {
                problem = (error as? CompanionError ?? .unreachable).message
            }
        }
    }
}

/// Top-level Materials tab: Filament Library + Material Lab in one permanent workspace destination.
struct MaterialsTabView: View {
    let store: ProjectsStore
    var isActive: Bool = true

    var body: some View {
        NavigationStack {
            Group {
                if !store.capabilitiesLoaded {
                    ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
                } else if !store.macCapabilities.contains("filamentLibrary") {
                    ContentUnavailableView {
                        Label("Materials Unavailable", systemImage: "swatchpalette")
                    } description: {
                        Text("Update Counterpart on \(store.macName ?? "your Mac") to manage your filament library and Material Lab here.")
                    }
                } else {
                    FilamentLibraryView(store: store, title: "Materials")
                }
            }
            .background(Color.black)
        }
        .task(id: isActive) {
            guard isActive else { return }
            await store.loadCapabilities()
            await store.loadPrinters()
        }
    }
}

/// Your filaments, kept on the Mac: what each one is, how it looks and the slicer settings it prints with. Designs can
/// suggest them, a print can use their settings, and a printer's slot can be set to one.
struct FilamentLibraryView: View {
    let store: ProjectsStore
    var title: String = "Filament Library"
    @State private var spools: [SpareFilament]?
    @State private var selectedPrinterId: String?
    @State private var live = LiveSpoolsState()
    @State private var liveTask: Task<Void, Never>?
    @State private var showLab = false
    @State private var search = ""
    @State private var editing: SpareFilamentForm?
    @State private var scanning = false
    @State private var warnings: [String] = []
    @State private var removing: SpareFilament?
    @State private var busy = false
    @State private var problem: String?
    /// Why the open editor's filament wasn't saved.
    @State private var editorProblem: String?
    /// What the last import did.
    @State private var note: String?
    @State private var pendingReload = false
    /// The slicer's presets, kept while this page is open: reading them starts the printer's MCP.
    @State private var catalog: FilamentPresetsCatalog?

    private enum Operation { case read, save(SpareFilamentForm), remove(String), bringIn }

    private var offersPresets: Bool { store.macCapabilities.contains("filamentPresets") }
    private var supportsPrinterFilaments: Bool { store.macCapabilities.contains("printerFilaments") }
    private var destinations: [PrinterDestination] { store.catalog?.destinations ?? [] }
    private var selectedPrinter: PrinterDestination? {
        FilamentLibraryInventory.scopedPrinter(from: destinations, preferred: selectedPrinterId, savedDefault: store.savedDefaultPrinter)
    }
    /// The printer whose slicer presets to list: the selected/default one when its MCP can, else any that can.
    private var presetPrinter: String? {
        let able = destinations.filter { $0.capabilities?.filamentPresets == true }
        return (able.first { $0.id == selectedPrinter?.id } ?? able.first { $0.id == store.savedDefaultPrinter } ?? able.first)?.id
    }

    var body: some View {
        List {
            if store.macCapabilities.contains("materialLab") {
                Button { showLab = true } label: {
                    Label("Material Lab", systemImage: "ruler")
                }.accessibilityIdentifier("material-lab")
            }
            if store.macCapabilities.contains("filamentPhotoScan") {
                SpoolPhotoMenu(store: store, printer: presetPrinter, title: "Scan Spool Photo",
                               scanning: $scanning, problem: $problem) { result in
                    editorProblem = nil
                    warnings = result.warnings
                    editing = result.draft
                }
                .disabled(busy || spools == nil || (spools?.count ?? 0) >= 256)
            }
            if offersPresets {
                Section {
                    Button { Task { await perform(.bringIn) } } label: {
                        Label("Import from Slicer", systemImage: "square.and.arrow.down")
                    }
                    .disabled(busy || spools == nil)
                    .accessibilityIdentifier("import-slicer-filaments")
                    if let note {
                        Label(note, systemImage: "checkmark.circle").font(.subheadline).foregroundStyle(.secondary)
                            .fixedSize(horizontal: false, vertical: true).accessibilityIdentifier("import-result")
                    }
                } footer: {
                    Text("Adds the filaments you saved in Bambu Studio or OrcaSlicer on \(store.macName ?? "your Mac"), with their settings.")
                }
            }
            if let problem {
                Section {
                    Label(problem, systemImage: "exclamationmark.triangle.fill")
                        .foregroundStyle(.orange).font(.subheadline)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            if supportsPrinterFilaments, let printer = selectedPrinter {
                loadedPrinterSection(printer)
            }
            Section {
                if let spools {
                    let loadedMatches = FilamentLibraryInventory.loadedSlotLabelsByLibraryId(in: live.printerId == selectedPrinter?.id ? live.report : nil, saved: spools)
                    let filtered = spools.filter { FilamentWords.matches($0, search) }
                    if spools.isEmpty {
                        ContentUnavailableView("No saved profiles yet", systemImage: "swatchpalette",
                                               description: Text("Add one from its label or from a slicer preset."))
                            .listRowBackground(Color.clear)
                    } else if filtered.isEmpty {
                        Text("No matching saved profiles.").foregroundStyle(.secondary)
                    } else {
                        ForEach(filtered) { spool in
                            Button { openEditor(spool) } label: {
                                HStack(spacing: 8) {
                                    FilamentSummaryRow(spool: spool, loadedBadge: FilamentLibraryInventory.loadedBadge(for: spool.id, matches: loadedMatches))
                                    Image(systemName: "chevron.right").font(.caption.weight(.semibold)).foregroundStyle(.tertiary)
                                }
                                .contentShape(.rect)
                            }
                            .buttonStyle(.plain)
                            .accessibilityIdentifier("spare-filament-\(spool.id)")
                            .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                                Button("Remove", role: .destructive) { removing = spool }
                            }
                            .contextMenu {
                                Button("Edit…", systemImage: "pencil") { openEditor(spool) }
                                Button("Remove", systemImage: "trash", role: .destructive) { removing = spool }
                            }
                        }
                    }
                    if spools.count >= 256 {
                        Text("The library holds 256 filaments. Remove one to add another.").font(.caption).foregroundStyle(.secondary)
                    }
                } else if busy {
                    HStack(spacing: 10) { ProgressView(); Text("Reading filament library…").foregroundStyle(.secondary) }
                } else {
                    Button("Reload Library") { Task { await perform(.read); refreshLiveSpools() } }
                        .accessibilityIdentifier("reload-spare-filaments")
                }
            } header: {
                Text("Saved Profiles")
            } footer: {
                Text(store.macCapabilities.contains("filamentProfiles")
                     ? "Saved profiles keep slicer settings for reuse across prints or printer slots. Profiles already on the selected printer are marked Loaded."
                     : "Saved profiles can be suggested when designing a project.")
            }
        }
        .disabled(scanning)
        .navigationTitle(title)
        .sheet(isPresented: $showLab) {
            MaterialLabView(destination: selectedPrinter?.id ?? store.savedDefaultPrinter) { command in
                try await store.mac.client.materialLab(command)
            }
        }
        .navigationBarTitleDisplayMode(.inline)
        .searchable(text: $search, prompt: "Name, brand, material or color")
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button("Add Filament", systemImage: "plus") { openEditor(nil) }
                    .disabled(busy || scanning || spools == nil || (spools?.count ?? 0) >= 256)
                    .accessibilityIdentifier("add-spare-filament")
            }
        }
        .sheet(isPresented: Binding(get: { editing != nil }, set: { if !$0 { editing = nil } })) {
            if let form = editing {
                FilamentEditorSheet(store: store, initial: form, offersPresets: offersPresets, printer: presetPrinter, catalog: $catalog,
                                    busy: busy, problem: editorProblem, warnings: warnings) { saved in
                    Task { await perform(.save(saved)) }
                }
            }
        }
        .confirmationDialog("Remove this filament?", isPresented: Binding(get: { removing != nil }, set: { if !$0 { removing = nil } }),
                            titleVisibility: .visible, presenting: removing) { spool in
            Button("Remove", role: .destructive) { Task { await perform(.remove(spool.id)) } }
            Button("Cancel", role: .cancel) {}
        } message: { spool in
            Text("\(FilamentWords.title(spool)) and its settings will be removed from the library. Your printer and slicer stay the same.")
        }
        .task {
            if selectedPrinterId == nil { selectedPrinterId = selectedPrinter?.id }
            refreshLiveSpools()
            await perform(.read)
        }
        .onDisappear { liveTask?.cancel(); liveTask = nil }
        .onChange(of: selectedPrinter?.id) { refreshLiveSpools() }
        .onChange(of: selectedPrinter?.isOffline) { refreshLiveSpools() }
        .onChange(of: store.settingsChanges) {
            if busy || scanning || editing != nil || removing != nil { pendingReload = true; return }
            pendingReload = false
            Task { await perform(.read) }
            refreshLiveSpools()
        }
        .onChange(of: editing != nil) { reloadIfPending() }
        .onChange(of: removing != nil) { reloadIfPending() }
        .onChange(of: busy) { reloadIfPending() }
        .onChange(of: scanning) { reloadIfPending() }
        .refreshable {
            refreshLiveSpools()
            await perform(.read)
        }
    }

    @ViewBuilder private func loadedPrinterSection(_ printer: PrinterDestination) -> some View {
        Section {
            if destinations.count > 1 {
                Picker("Printer", selection: Binding(get: { selectedPrinter?.id ?? printer.id }, set: { selectedPrinterId = $0 })) {
                    ForEach(destinations) { dest in
                        Text(dest.isOffline ? "\(dest.name) (Offline)" : dest.name).tag(dest.id)
                    }
                }
                .accessibilityIdentifier("library-printer-picker")
            }
            if printer.capabilities?.filaments == "none" {
                Text("\(printer.name) doesn’t report loaded spools.").font(.subheadline).foregroundStyle(.secondary)
            } else if printer.isOffline {
                VStack(alignment: .leading, spacing: 4) {
                    Label("\(printer.name) is offline.", systemImage: "wifi.slash")
                        .font(.subheadline).foregroundStyle(.secondary)
                    if live.printerId == printer.id, live.report != nil {
                        Text("Showing last known slots.").font(.caption).foregroundStyle(.secondary)
                    }
                }
                .accessibilityIdentifier("library-printer-offline")
            }
            if live.printerId == printer.id, let error = live.error {
                VStack(alignment: .leading, spacing: 6) {
                    Label(live.isStale ? "Couldn’t refresh — showing last read. \(error)" : error,
                          systemImage: "exclamationmark.triangle.fill")
                        .font(.subheadline).foregroundStyle(.orange)
                        .fixedSize(horizontal: false, vertical: true)
                    Button("Retry") { refreshLiveSpools() }.font(.subheadline)
                }
                .accessibilityIdentifier("library-printer-error")
            }
            if live.printerId == printer.id, live.loading, live.report == nil, !printer.isOffline {
                HStack(spacing: 10) {
                    ProgressView()
                    Text("Checking \(printer.name)…").foregroundStyle(.secondary)
                }
            } else if live.printerId == printer.id, let report = live.report {
                let ordered = report.filaments.sorted { $0.slot < $1.slot }
                let filteredLoaded = ordered.filter { FilamentLibraryInventory.matchesLoaded($0, search) }
                let filteredBlocked = report.unavailable.sorted { $0.slot < $1.slot }
                    .filter { FilamentLibraryInventory.matchesUnavailable($0, search) }
                if ordered.isEmpty && report.unavailable.isEmpty {
                    Text(report.problem ?? "No spools reported on \(printer.name).")
                        .font(.subheadline).foregroundStyle(.secondary)
                        .accessibilityIdentifier("library-printer-empty")
                } else if filteredLoaded.isEmpty && filteredBlocked.isEmpty {
                    Text("No matching loaded spools.").foregroundStyle(.secondary)
                } else {
                    ForEach(filteredLoaded, id: \.slot) { spool in
                        HStack(spacing: 14) {
                            SpoolDot(color: hexColor(spool.colour) ?? Color(white: 0.5), opacity: spool.resolvedOpacity, size: 30)
                            VStack(alignment: .leading, spacing: 2) {
                                HStack(spacing: 6) {
                                    Text(spool.spoolName).font(.headline).lineLimit(2)
                                    if spool.libraryFilamentId != nil {
                                        Text("Saved").font(.caption2.weight(.semibold)).foregroundStyle(.secondary)
                                            .padding(.horizontal, 6).padding(.vertical, 2).background(.quaternary, in: .capsule).fixedSize()
                                    }
                                }
                                HStack(spacing: 6) {
                                    Text(spool.slotLabel).font(.caption).foregroundStyle(.secondary)
                                    if spool.resolvedOpacity != .opaque { OpacityBadge(opacity: spool.resolvedOpacity) }
                                }
                            }
                            Spacer(minLength: 0)
                        }
                        .padding(.vertical, 2)
                        .accessibilityIdentifier("loaded-slot-\(spool.destinationId)-\(spool.slot)")
                    }
                    if !filteredBlocked.isEmpty || (search.isEmpty && report.problem != nil) {
                        UnavailableSpools(filteredBlocked, problem: search.isEmpty ? report.problem : nil)
                            .padding(.vertical, 4)
                    }
                }
            }
        } header: {
            HStack {
                Text("Loaded on \(printer.name)")
                if live.loading && live.report != nil { ProgressView().controlSize(.mini) }
            }
        }
    }

    private func refreshLiveSpools() {
        liveTask?.cancel()
        liveTask = nil
        guard supportsPrinterFilaments, let printer = selectedPrinter else { live.clear(); return }
        if printer.capabilities?.filaments == "none" { live.clear(); return }
        if printer.isOffline { live.markOffline(for: printer.id); return }
        let printerId = printer.id
        let token = live.beginLoad(for: printerId)
        liveTask = Task {
            do {
                let loaded = try await store.mac.printerFilaments(printerId)
                guard !Task.isCancelled else { return }
                live.finishLoad(generation: token, printerId: printerId, result: .success(loaded))
            } catch {
                guard !Task.isCancelled else { return }
                let message = (error as? CompanionError ?? .unreachable).message
                live.finishLoad(generation: token, printerId: printerId, result: .failure(message))
            }
        }
    }

    private func reloadIfPending() {
        guard pendingReload, !scanning, !busy, editing == nil, removing == nil else { return }
        pendingReload = false
        Task { await perform(.read) }
        refreshLiveSpools()
    }

    private func openEditor(_ spool: SpareFilament?) {
        guard !busy else { return }
        problem = nil; editorProblem = nil; note = nil
        warnings = []
        editing = SpareFilamentForm(spool)
    }

    private func perform(_ operation: Operation) async {
        guard !scanning, !busy else { return }
        busy = true
        problem = nil; editorProblem = nil
        defer { busy = false }
        do {
            switch operation {
            case .read: spools = try await store.mac.spareFilaments()
            case .save(let draft):
                spools = try await store.mac.saveSpareFilament(draft); search = ""; editing = nil
                refreshLiveSpools()
            case .remove(let id):
                spools = try await store.mac.removeSpareFilament(id)
                refreshLiveSpools()
            case .bringIn:
                note = nil
                let result = try await store.mac.importFilamentPresets(destinationId: presetPrinter)
                spools = result.spools; note = FilamentWords.imported(result.imported)
                refreshLiveSpools()
            }
        } catch {
            if Task.isCancelled { return }
            let failure = error as? CompanionError ?? .unreachable
            switch operation {
            case .read: problem = failure.message
            case .save where !failure.isUnreachable: editorProblem = failure.message
            case .remove where !failure.isUnreachable, .bringIn where !failure.isUnreachable: problem = failure.message
            default:
                // A lost reply can follow a successful change. Read the library before offering another.
                editing = nil
                spools = nil
                problem = "Counterpart couldn’t confirm the change. Reload the library to check your filaments."
            }
        }
    }
}

/// Adds or changes one filament: what it is, how it looks, and every slicer setting it prints with.
struct FilamentEditorSheet: View {
    @State private var scanning = false
    @State private var scanProblem: String?
    @State private var warnings: [String]
    private let saveTitle: String
    let store: ProjectsStore
    let offersPresets: Bool
    let printer: String?
    @Binding var catalog: FilamentPresetsCatalog?
    let busy: Bool
    let problem: String?
    let onSave: (SpareFilamentForm) -> Void
    private let isNew: Bool
    @State private var draft: FilamentDraft
    @State private var catalogProblem: String?
    @State private var open: Set<String> = []
    /// The setting being typed.
    @FocusState private var typing: String?
    @Environment(\.dismiss) private var dismiss

    private static let materials = ["PLA", "PETG", "TPU", "ABS", "ASA", "PC", "PA", "PLA-CF", "PETG-CF", "PA-CF"]
    private static let finishes = ["Basic", "Matte", "Silk", "Translucent", "Glow", "Wood", "Marble", "CF"]

    init(store: ProjectsStore, initial: SpareFilamentForm, offersPresets: Bool, printer: String?, catalog: Binding<FilamentPresetsCatalog?>,
         busy: Bool, problem: String?, warnings: [String] = [], saveTitle: String = "Save", onSave: @escaping (SpareFilamentForm) -> Void) {
        self.store = store; self.offersPresets = offersPresets; self.printer = printer; _catalog = catalog
        self.saveTitle = saveTitle
        _warnings = State(initialValue: warnings)
        self.busy = busy; self.problem = problem; self.onSave = onSave
        isNew = initial.id == nil
        _draft = State(initialValue: FilamentDraft(initial))
    }

    var body: some View {
        NavigationStack {
            ScrollViewReader { scroll in
            Form {
                if isNew && store.macCapabilities.contains("filamentPhotoScan") {
                    Section {
                        SpoolPhotoMenu(store: store, printer: printer, title: "Scan Spool Photo",
                                       scanning: $scanning, problem: $scanProblem) { result in
                            draft = FilamentDraft(result.draft)
                            warnings = result.warnings
                        }
                        if let scanProblem { Text(scanProblem).foregroundStyle(.orange) }
                        if !warnings.isEmpty { Text(warnings.joined(separator: " ")).foregroundStyle(.secondary) }
                    }
                }
                if offersPresets {
                    Section {
                        NavigationLink {
                            FilamentPresetPicker(catalog: catalog, problem: catalogProblem, retry: { Task { await loadCatalog() } }) { draft.apply($0) }
                        } label: {
                            LabeledContent("Start from Slicer Preset", value: draft.presetName ?? draft.form.basePreset ?? "")
                        }
                        .accessibilityIdentifier("spare-start-preset")
                    } footer: {
                        Text("Fills in the brand, material, color and every setting below. You can change any of them.")
                    }
                }
                identity
                appearance
                slicerSettings
                Section("Notes") {
                    TextField("Optional", text: $draft.form.notes).accessibilityLabel("Notes").accessibilityIdentifier("spare-notes")
                }
            }
            .disabled(busy || scanning)
            .scrollDismissesKeyboard(.interactively)
            .safeAreaInset(edge: .bottom) { trouble }
            // The words that say what is wrong rise over the setting they are about: bring it back into view.
            .onChange(of: draft.problem) { _, problem in
                if problem != nil, let typing { withAnimation { scroll.scrollTo(typing, anchor: .center) } }
            }
            }
            .navigationTitle(isNew ? "Add Filament" : "Edit Filament")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }.disabled(busy || scanning)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(saveTitle) { onSave(draft.saved) }
                        .disabled(draft.problem != nil || busy || scanning)
                        .accessibilityIdentifier("save-spare-filament")
                }
            }
            .interactiveDismissDisabled(busy || scanning)
        }
        .preferredColorScheme(.dark)
        .task { if offersPresets, catalog == nil { await loadCatalog() } }
        .onChange(of: draft.form.material) { fillTypical() }
        .onChange(of: draft.form.opacity) { fillTypical() }
        .onChange(of: catalog) { fillTypical() }
    }

    /// Why Save is off, or why the Mac didn't save: over the foot of the form, wherever it is scrolled to.
    @ViewBuilder private var trouble: some View {
        if let problem {
            Label(problem, systemImage: "exclamationmark.triangle.fill").foregroundStyle(.red).troubleBar()
                .accessibilityIdentifier("spare-editor-problem")
        } else if let issue = draft.problem {
            Text(issue).foregroundStyle(.secondary).troubleBar().accessibilityIdentifier("spare-editor-issue")
        }
    }

    private var identity: some View {
        Section {
            suggesting(Self.materials, "Materials", text: $draft.form.material) {
                TextField("Material, such as PLA", text: $draft.form.material)
                    .autocorrectionDisabled()
                    .accessibilityLabel("Material")
                    .accessibilityIdentifier("spare-material")
            }
            TextField("Name, such as Walnut", text: $draft.form.name)
                .accessibilityLabel("Name")
                .accessibilityIdentifier("spare-name")
            TextField("Brand, such as Bambu Lab", text: $draft.form.vendor)
                .accessibilityLabel("Brand")
                .accessibilityIdentifier("spare-vendor")
            suggesting(Self.finishes, "Finishes", text: $draft.form.finish) {
                TextField("Finish, such as Matte", text: $draft.form.finish)
                    .accessibilityLabel("Finish")
                    .accessibilityIdentifier("spare-finish")
            }
        }
    }

    private func suggesting(_ choices: [String], _ title: String, text: Binding<String>, @ViewBuilder field: () -> some View) -> some View {
        HStack {
            field()
            Menu(title, systemImage: "chevron.up.chevron.down") {
                ForEach(choices, id: \.self) { choice in Button(choice) { text.wrappedValue = choice } }
            }
            .labelStyle(.iconOnly).foregroundStyle(.secondary)
        }
    }

    private var appearance: some View {
        Section("Appearance") {
            Picker("Opacity", selection: Binding(get: { draft.form.opacity }, set: { draft.setOpacity($0) })) {
                ForEach(FilamentOpacity.allCases, id: \.self) { Text($0.title).tag($0) }
            }
            .pickerStyle(.segmented)
            .accessibilityIdentifier("spare-opacity")
            HStack(spacing: 12) {
                SpoolDot(color: hexColor(draft.form.hex) ?? Color(white: 0.5), opacity: draft.form.opacity, size: 32)
                if draft.form.opacity == .clear {
                    Text("Clear filament has no color.").font(.subheadline).foregroundStyle(.secondary).accessibilityIdentifier("spare-clear-note")
                } else {
                    ColorPicker("Color", selection: Binding(get: {
                        hexColor(draft.form.hex) ?? Color(white: 0.5)
                    }, set: { color in
                        var r: CGFloat = 0, g: CGFloat = 0, b: CGFloat = 0, a: CGFloat = 0
                        guard UIColor(color).getRed(&r, green: &g, blue: &b, alpha: &a) else { return }
                        let bytes = [r, g, b].map { UInt8(clamping: Int(($0 * 255).rounded())) }
                        draft.form.colour = String(format: "#%02X%02X%02X", bytes[0], bytes[1], bytes[2])
                    }), supportsOpacity: false)
                    TextField("#RRGGBB", text: $draft.form.colour)
                        .multilineTextAlignment(.trailing)
                        .monospaced()
                        .textInputAutocapitalization(.characters)
                        .autocorrectionDisabled()
                        .frame(maxWidth: 120)
                        .accessibilityLabel("Hex color")
                        .accessibilityIdentifier("spare-hex")
                }
            }
        }
    }

    private var slicerSettings: some View {
        Section {
            ForEach(SlicerField.groups) { group in
                DisclosureGroup(isExpanded: Binding(get: { open.contains(group.id) }, set: { if $0 { open.insert(group.id) } else { open.remove(group.id) } })) {
                    ForEach(group.fields) { field in
                        SlicerFieldRow(field: field, text: Binding(get: { draft.slicer[field] }, set: { draft.slicer[field] = $0 }), wrong: draft.slicer.problem(field) != nil, typing: $typing)
                            .id(field.id)
                        if field.id == "zHop" {
                            // Unset is the slicer's own choice, which a plain switch can't say.
                            Picker("Wipe while retracting", selection: $draft.slicer.wipe) {
                                Text("Slicer’s choice").tag(Bool?.none)
                                Text("On").tag(Bool?.some(true))
                                Text("Off").tag(Bool?.some(false))
                            }
                            .accessibilityIdentifier("spare-setting-wipe")
                        }
                    }
                } label: {
                    // On the label: on the group it would replace every field's own identifier.
                    Label(group.title, systemImage: group.symbol).accessibilityIdentifier("spare-group-\(group.id)")
                }
            }
        } header: { Text("Slicer Settings") } footer: {
            if draft.usesTypicalSettings, let family = draft.filledFor {
                Text("Filled in with typical \(family) settings. Check them against your spool’s label.").accessibilityIdentifier("spare-typical-note")
            } else {
                Text("A blank setting is left to the slicer.")
            }
        }
    }

    private func fillTypical() { if let catalog { draft.fillTypical(catalog.fallbackDefaults) } }

    private func loadCatalog() async {
        catalogProblem = nil
        do { catalog = try await store.mac.filamentPresets(destinationId: printer) }
        catch { if !Task.isCancelled { catalogProblem = (error as? CompanionError ?? .unreachable).message } }
    }
}

private extension View {
    func troubleBar() -> some View {
        font(.footnote).fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 16).padding(.vertical, 12)
            .glassEffect(.regular, in: .rect(cornerRadius: 18))
            .padding(.horizontal, 16).padding(.vertical, 8)
    }
}

private struct SlicerFieldRow: View {
    let field: SlicerField
    @Binding var text: String
    let wrong: Bool
    var typing: FocusState<String?>.Binding
    var body: some View {
        HStack(spacing: 8) {
            Text(field.title).foregroundStyle(wrong ? .red : .primary)
            Spacer(minLength: 8)
            TextField("–", text: $text)
                .keyboardType({ if case .whole = field.value { .numberPad } else { .decimalPad } }())
                .multilineTextAlignment(.trailing).monospacedDigit()
                .focused(typing, equals: field.id)
                .frame(minWidth: 44, maxWidth: 84)
                .accessibilityLabel(field.unit.isEmpty ? field.title : "\(field.title), \(field.unit)")
                .accessibilityIdentifier("spare-setting-\(field.id)")
            if !field.unit.isEmpty { Text(field.unit).font(.subheadline).foregroundStyle(.secondary).accessibilityHidden(true) }
        }
        .font(.subheadline)
    }
}

/// The slicer's filament presets, yours before the slicer's own.
struct FilamentPresetPicker: View {
    let catalog: FilamentPresetsCatalog?
    let problem: String?
    let retry: () -> Void
    let choose: (FilamentPreset) -> Void
    @State private var query = ""
    @State private var material = ""
    @Environment(\.dismiss) private var dismiss

    /// The presets that match, as (yours, the slicer's own).
    static func shown(_ presets: [FilamentPreset], query: String, material: String) -> (user: [FilamentPreset], system: [FilamentPreset]) {
        let words = query.split(whereSeparator: \.isWhitespace)
        let matching = presets.filter { preset in
            (material.isEmpty || FilamentWords.family(preset.material) == material)
                && words.allSatisfy { "\(preset.displayName) \(preset.vendor) \(preset.material)".localizedCaseInsensitiveContains($0) }
        }
        return (matching.filter { $0.source == "user" }, matching.filter { $0.source != "user" })
    }

    var body: some View {
        List {
            if let catalog {
                let shown = Self.shown(catalog.presets, query: query, material: material)
                let materials = Set(catalog.presets.map { FilamentWords.family($0.material) }).sorted()
                if materials.count > 1 {
                    Picker("Material", selection: $material) {
                        Text("All").tag("")
                        ForEach(materials, id: \.self) { Text($0).tag($0) }
                    }
                    .accessibilityIdentifier("preset-material")
                }
                if catalog.presets.isEmpty {
                    Text("No slicer presets were found on your Mac. Fill in the settings yourself instead.").foregroundStyle(.secondary)
                } else if shown.user.isEmpty && shown.system.isEmpty { Text("No matching presets.").foregroundStyle(.secondary) }
                if !shown.user.isEmpty { Section("Your Presets") { rows(shown.user) } }
                if !shown.system.isEmpty { Section("System Presets") { rows(shown.system) } }
            } else if let problem {
                Label(problem, systemImage: "exclamationmark.triangle.fill").foregroundStyle(.orange).fixedSize(horizontal: false, vertical: true)
                Button("Try Again", action: retry)
            } else {
                HStack(spacing: 10) { ProgressView(); Text("Reading your slicer’s presets…").foregroundStyle(.secondary) }
            }
        }
        .searchable(text: $query, placement: .navigationBarDrawer(displayMode: .always), prompt: "Name, brand or material")
        .navigationTitle("Slicer Presets").navigationBarTitleDisplayMode(.inline)
    }

    private func rows(_ presets: [FilamentPreset]) -> some View {
        ForEach(presets) { preset in
            Button { choose(preset); dismiss() } label: {
                HStack(spacing: 12) {
                    if let colour = preset.defaultColour { SpoolDot(color: hexColor(colour) ?? Color(white: 0.5), opacity: preset.defaultOpacity, size: 26) }
                    VStack(alignment: .leading, spacing: 2) {
                        Text(preset.displayName).foregroundStyle(.primary)
                        HStack(spacing: 6) {
                            Text([preset.vendor, preset.material].filter { !$0.isEmpty }.joined(separator: " · ")).font(.caption).foregroundStyle(.secondary)
                            if preset.defaultOpacity != .opaque { OpacityBadge(opacity: preset.defaultOpacity) }
                        }
                    }
                    Spacer(minLength: 0)
                }
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("preset-\(preset.id)")
        }
    }
}
