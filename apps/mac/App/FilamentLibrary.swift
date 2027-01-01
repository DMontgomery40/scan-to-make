import SwiftUI
import AppKit
import UniformTypeIdentifiers
import CounterpartKit
#if canImport(ControlKit)
import ControlKit
#endif

/// Words and rules for Filament Library filaments, shared by the library, the print sheet and a printer's slots.
enum FilamentWords {
    /// The polymer a material is, as the companion compares a library filament with a loaded spool (`polymerFamily` in
    /// filament-library.ts): "PLA Wood" is PLA, while a carbon-fiber blend is a family of its own.
    static func family(_ material: String) -> String {
        let name = material.uppercased().split(whereSeparator: \.isWhitespace).joined(separator: " ")
        func starts(_ pattern: String) -> Bool { name.range(of: "^" + pattern + "\\b", options: .regularExpression) != nil }
        let blends = [("PLA[- ]?(CF|GF)", "PLA-CF"), ("PET[- ]?G[- ]?(CF|GF)", "PETG-CF"), ("ABS[- ]?(CF|GF)", "ABS-GF"), ("ASA[- ]?(CF|GF)", "ASA-CF"),
                      ("(PA|PA6|PA12|PAHT)[- ]?(CF|GF)", "PA-CF")]
        if let blend = blends.first(where: { starts($0.0) }) { return blend.1 }
        if starts("PET[- ]?G") { return "PETG" }
        for plain in ["PLA", "TPU", "ABS", "ASA"] where starts(plain) { return plain }
        if starts("(PA|PA6|PA12|PAHT|NYLON)") { return "PA" }
        return ["PC", "PVA", "BVOH", "HIPS", "PP"].first { starts($0) } ?? name
    }

    /// The library filaments a loaded spool can be printed with; all of them when the printer doesn't say what is loaded.
    static func compatible(_ library: [SpareFilament], with loaded: String?, approved: [String]? = nil) -> [SpareFilament] {
        if let approved {
            let ids = Set(approved)
            return library.filter { ids.contains($0.id) }
        }
        guard let loaded else { return library }
        return library.filter { family($0.material) == family(loaded) }
    }

    static func title(_ spool: SpareFilament) -> String { spool.name ?? spool.material }

    /// "Bambu Lab · PETG · Matte", under the title; its color when there is nothing else to say. A finish that only repeats
    /// the opacity is left to the badge beside it.
    static func detail(_ spool: SpareFilament) -> String {
        let finish = spool.resolvedOpacity != .opaque && spool.finish?.caseInsensitiveCompare(spool.resolvedOpacity.title) == .orderedSame ? nil : spool.finish
        let words = [spool.vendor, spool.name == nil ? nil : spool.material, finish].compactMap { $0 }.filter { !$0.isEmpty }
        return words.isEmpty ? (spool.resolvedOpacity == .clear ? "No color" : spool.colour) : words.joined(separator: " · ")
    }

    static func matches(_ spool: SpareFilament, _ query: String) -> Bool {
        let words = query.split(whereSeparator: \.isWhitespace)
        let text = [spool.name, spool.vendor, spool.material, spool.finish, spool.colour, spool.notes, spool.resolvedOpacity.title].compactMap { $0 }.joined(separator: " ")
        return words.allSatisfy { text.localizedCaseInsensitiveContains($0) }
    }

    /// The companion's starting settings for a material that came from no preset.
    static func fallback(_ material: String, opacity: FilamentOpacity, in defaults: [String: FilamentSlicerSettings]) -> FilamentSlicerSettings? {
        let family = family(material)
        if family == "PETG", opacity != .opaque || material.localizedCaseInsensitiveContains("translucent"), let translucent = defaults["PETG TRANSLUCENT"] {
            return translucent
        }
        return defaults[family] ?? defaults[String(family.prefix { $0 != "-" })]
    }

    static func imported(_ count: Int) -> String {
        switch count {
        case 0: return "Nothing new to import. Filaments you saved in Bambu Studio or OrcaSlicer show here."
        case 1: return "Imported 1 filament from your slicer."
        default: return "Imported \(count) filaments from your slicer."
        }
    }
}

/// How the slot API names a place (`printers.setSlot`), from the slot number the printer MCP reports.
struct MacSpoolSlotAddress: Equatable, Sendable {
    var amsId: Int?, trayId: Int?
    var external = false
    /// Which nozzle an external spool feeds, on a printer that reports one for each.
    var nozzle: String?

    /// Nil when the MCP takes no declaration for that place, such as an external feed beside an AMS-3H rack.
    init?(slot: Int, in places: SpoolPlaces) {
        switch slot {
        case 0...15: amsId = slot / 4; trayId = slot % 4
        case 28...36: amsId = 32; trayId = slot - 28
        case 128...135: amsId = slot; trayId = 0
        case 254, 255:
            guard !places.rack.contains(where: { (28...36).contains($0.slot) }) else { return nil }
            external = true
            // Only a printer with two nozzles reports 255: the main one's spool, with 254 the deputy's.
            if places.external.contains(where: { $0.slot == 255 }) { nozzle = slot == 255 ? "main" : "deputy" }
        default: return nil
        }
    }
}

struct OpacityBadge: View {
    let opacity: FilamentOpacity
    var body: some View {
        Text(opacity.title).font(.caption2.weight(.semibold)).foregroundStyle(.secondary)
            .padding(.horizontal, 6).padding(.vertical, 2).background(.quaternary, in: .capsule).fixedSize()
    }
}

struct LoadedBadge: View {
    let text: String
    var body: some View {
        Text(text).font(.caption2.weight(.semibold)).foregroundStyle(.tint)
            .padding(.horizontal, 6).padding(.vertical, 2).background(.tint.opacity(0.14), in: .capsule).fixedSize()
    }
}

struct FilamentSummaryRow: View {
    let spool: SpareFilament
    var loadedBadge: String? = nil
    var body: some View {
        HStack(spacing: 12) {
            SpoolDot(spool, size: 30)
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                    Text(FilamentWords.title(spool)).font(.headline).lineLimit(2)
                    if let loadedBadge { LoadedBadge(text: loadedBadge) }
                }
                HStack(spacing: 6) {
                    Text(FilamentWords.detail(spool)).font(.caption).foregroundStyle(.secondary)
                    if spool.resolvedOpacity != .opaque { OpacityBadge(opacity: spool.resolvedOpacity) }
                }
                if let summary = spool.settingsSummary {
                    Text(summary).font(.caption.monospacedDigit()).foregroundStyle(.secondary)
                }
            }
            Spacer(minLength: 0)
        }
    }
}

/// Pure helpers for combining live printer slots with saved Filament Library profiles without conflating them.
enum FilamentLibraryInventory {
    static func scopedPrinter(from destinations: [PrinterDestination], preferred: String? = nil, savedDefault: String? = nil) -> PrinterDestination? {
        if let preferred, let match = destinations.first(where: { $0.id == preferred }) { return match }
        if let savedDefault, let match = destinations.first(where: { $0.id == savedDefault }) { return match }
        return destinations.first(where: { !$0.isOffline && $0.capabilities?.filaments != "none" })
            ?? destinations.first(where: { !$0.isOffline })
            ?? destinations.first
    }

    static func loadedSlotLabelsByLibraryId(in report: LoadedSpools?, saved: [SpareFilament]) -> [String: [String]] {
        guard let report else { return [:] }
        let savedIds = Set(saved.map(\.id))
        var result: [String: [String]] = [:]
        for spool in report.filaments.sorted(by: { $0.slot < $1.slot }) {
            guard let id = spool.libraryFilamentId, !id.isEmpty, savedIds.contains(id) else { continue }
            result[id, default: []].append(spool.shortSlotLabel)
        }
        return result
    }

    static func loadedBadge(for savedId: String, matches: [String: [String]]) -> String? {
        guard let slots = matches[savedId], !slots.isEmpty else { return nil }
        return "Loaded · \(slots.joined(separator: ", "))"
    }

    static func spoolDisplayName(_ spool: PrinterFilament) -> String {
        spool.label != nil ? spool.name : "\(spool.material) \(spool.name)"
    }

    static func matchesLoaded(_ spool: PrinterFilament, _ query: String) -> Bool {
        let words = query.split(whereSeparator: \.isWhitespace)
        if words.isEmpty { return true }
        let text = [spool.slotLabel, spool.shortSlotLabel, spoolDisplayName(spool), spool.name, spool.material, spool.colour, spool.filamentId, spool.resolvedOpacity.title].joined(separator: " ")
        return words.allSatisfy { text.localizedCaseInsensitiveContains($0) }
    }

    static func matchesUnavailable(_ spool: UnavailableSpool, _ query: String) -> Bool {
        let words = query.split(whereSeparator: \.isWhitespace)
        if words.isEmpty { return true }
        let text = [spool.label, spool.title, spool.name, spool.material, spool.colour, spool.filamentId, spool.reason, spool.resolvedOpacity.title].compactMap { $0 }.joined(separator: " ")
        return words.allSatisfy { text.localizedCaseInsensitiveContains($0) }
    }
}

/// Generation-guarded state for one printer's live spool read, discarding out-of-order/overlapping replies.
typealias LiveSpoolsState = PrinterInventoryState<PrinterFilament>

/// One slicer setting as the editor shows it, with the range the companion accepts.
struct SlicerField: Identifiable {
    enum Value { case whole(WritableKeyPath<FilamentSlicerSettings, Int?>), decimal(WritableKeyPath<FilamentSlicerSettings, Double?>) }
    let id: String
    let title: String
    var unit = ""
    let range: ClosedRange<Double>
    let value: Value

    struct Group: Identifiable { let id: String, title: String, symbol: String, fields: [SlicerField] }

    private static func whole(_ id: String, _ title: String, _ unit: String, _ range: ClosedRange<Double>, _ path: WritableKeyPath<FilamentSlicerSettings, Int?>) -> Self {
        .init(id: id, title: title, unit: unit, range: range, value: .whole(path))
    }
    private static func decimal(_ id: String, _ title: String, _ unit: String, _ range: ClosedRange<Double>, _ path: WritableKeyPath<FilamentSlicerSettings, Double?>) -> Self {
        .init(id: id, title: title, unit: unit, range: range, value: .decimal(path))
    }

    static let groups: [Group] = [
        Group(id: "temperatures", title: "Temperatures", symbol: "thermometer.medium", fields: [
            whole("nozzleTempInitial", "Nozzle, first layer", "°C", 1...350, \.nozzleTempInitial),
            whole("nozzleTemp", "Nozzle, other layers", "°C", 1...350, \.nozzleTemp),
            whole("nozzleTempMin", "Nozzle minimum", "°C", 1...350, \.nozzleTempMin),
            whole("nozzleTempMax", "Nozzle maximum", "°C", 1...350, \.nozzleTempMax),
            whole("bedTempTexturedInitial", "Textured PEI, first layer", "°C", 0...150, \.bedTempTexturedInitial),
            whole("bedTempTextured", "Textured PEI, other layers", "°C", 0...150, \.bedTempTextured),
            whole("bedTempSmoothInitial", "Smooth PEI, first layer", "°C", 0...150, \.bedTempSmoothInitial),
            whole("bedTempSmooth", "Smooth PEI, other layers", "°C", 0...150, \.bedTempSmooth),
            whole("bedTempCoolInitial", "Cool plate, first layer", "°C", 0...150, \.bedTempCoolInitial),
            whole("bedTempCool", "Cool plate, other layers", "°C", 0...150, \.bedTempCool),
            whole("bedTempSuperTackInitial", "SuperTack plate, first layer", "°C", 0...150, \.bedTempSuperTackInitial),
            whole("bedTempSuperTack", "SuperTack plate, other layers", "°C", 0...150, \.bedTempSuperTack),
            whole("bedTempEngInitial", "Engineering plate, first layer", "°C", 0...150, \.bedTempEngInitial),
            whole("bedTempEng", "Engineering plate, other layers", "°C", 0...150, \.bedTempEng),
            whole("chamberTemp", "Chamber", "°C", 0...100, \.chamberTemp),
            whole("softeningTemp", "Softening temperature", "°C", 20...300, \.softeningTemp),
        ]),
        Group(id: "flow", title: "Flow and Speed", symbol: "speedometer", fields: [
            decimal("flowRatio", "Flow ratio", "", 0.5...1.5, \.flowRatio),
            decimal("maxVolumetricSpeed", "Maximum volumetric speed", "mm³/s", 0.5...100, \.maxVolumetricSpeed),
            decimal("pressureAdvance", "Pressure advance", "", 0...2, \.pressureAdvance),
            decimal("diameterMm", "Diameter", "mm", 1.5...3, \.diameterMm),
            decimal("density", "Density", "g/cm³", 0.5...5, \.density),
            decimal("shrinkagePct", "Shrinkage", "%", 80...120, \.shrinkagePct),
            decimal("costPerKg", "Cost", "$/kg", 0...10_000, \.costPerKg),
        ]),
        Group(id: "cooling", title: "Cooling", symbol: "fan", fields: [
            whole("fanMinSpeed", "Minimum fan speed", "%", 0...100, \.fanMinSpeed),
            whole("fanMaxSpeed", "Maximum fan speed", "%", 0...100, \.fanMaxSpeed),
            whole("noCoolingFirstLayers", "No cooling for the first", "layers", 0...100, \.noCoolingFirstLayers),
            whole("fullFanSpeedLayer", "Full fan speed at layer", "", 0...100, \.fullFanSpeedLayer),
            decimal("slowDownLayerTime", "Slow down below layer time", "s", 0...300, \.slowDownLayerTime),
            decimal("slowDownMinSpeed", "Minimum print speed", "mm/s", 1...500, \.slowDownMinSpeed),
            whole("overhangFanSpeed", "Overhang fan speed", "%", 0...100, \.overhangFanSpeed),
            whole("auxFanSpeed", "Auxiliary fan speed", "%", 0...100, \.auxFanSpeed),
            whole("exhaustFanSpeed", "Exhaust fan speed", "%", 0...100, \.exhaustFanSpeed),
        ]),
        Group(id: "retraction", title: "Retraction and Drying", symbol: "arrow.up.and.down", fields: [
            decimal("retractionLength", "Retraction length", "mm", 0...15, \.retractionLength),
            decimal("retractionSpeed", "Retraction speed", "mm/s", 1...150, \.retractionSpeed),
            decimal("zHop", "Z-hop", "mm", 0...10, \.zHop),
            decimal("wipeDistance", "Wipe distance", "mm", 0...20, \.wipeDistance),
            whole("dryingTemp", "Drying temperature", "°C", 30...120, \.dryingTemp),
            whole("dryingHours", "Drying time", "hours", 1...72, \.dryingHours),
            whole("requiredNozzleHrc", "Required nozzle hardness", "HRC", 0...100, \.requiredNozzleHrc),
        ]),
    ]
    static let all = groups.flatMap(\.fields)

    func text(in settings: FilamentSlicerSettings) -> String {
        switch value {
        case .whole(let path): return settings[keyPath: path].map(String.init) ?? ""
        case .decimal(let path): return settings[keyPath: path].map(Self.plain) ?? ""
        }
    }
    static func plain(_ number: Double) -> String { number == number.rounded() && abs(number) < 1e9 ? String(Int(number)) : String(number) }
}

/// The slicer settings while they are being typed.
struct SlicerSettingsDraft: Equatable {
    var texts: [String: String] = [:]
    var wipe: Bool?

    init(_ settings: FilamentSlicerSettings = .init()) {
        for field in SlicerField.all { let text = field.text(in: settings); if !text.isEmpty { texts[field.id] = text } }
        wipe = settings.wipe
    }

    subscript(_ field: SlicerField) -> String {
        get { texts[field.id] ?? "" }
        set { texts[field.id] = newValue.isEmpty ? nil : newValue }
    }

    private func number(_ field: SlicerField) -> Double? {
        Double(self[field].trimmingCharacters(in: .whitespaces).replacingOccurrences(of: ",", with: "."))
    }
    private func isBlank(_ field: SlicerField) -> Bool { self[field].trimmingCharacters(in: .whitespaces).isEmpty }

    func problem(_ field: SlicerField) -> String? {
        guard !isBlank(field) else { return nil }
        let unit = field.unit.isEmpty ? "" : field.unit == "%" || field.unit == "°C" ? field.unit : " \(field.unit)"
        let range = "\(SlicerField.plain(field.range.lowerBound)) to \(SlicerField.plain(field.range.upperBound))\(unit)"
        guard let number = number(field), number.isFinite else { return "\(field.title): enter a number from \(range)." }
        if case .whole = field.value, number != number.rounded() { return "\(field.title): enter a whole number from \(range)." }
        return field.range.contains(number) ? nil : "\(field.title): use \(range)."
    }
    var problem: String? { SlicerField.all.lazy.compactMap { problem($0) }.first }

    var settings: FilamentSlicerSettings {
        var settings = FilamentSlicerSettings()
        for field in SlicerField.all where !isBlank(field) && problem(field) == nil {
            guard let number = number(field) else { continue }
            switch field.value {
            case .whole(let path): settings[keyPath: path] = Int(number)
            case .decimal(let path): settings[keyPath: path] = number
            }
        }
        settings.wipe = wipe
        return settings
    }
}

/// A filament being added or changed: a preset fills everything, a material brings its usual settings while they are
/// still nobody's own, and Clear has no color.
struct FilamentDraft: Equatable {
    var form: SpareFilamentForm
    var slicer: SlicerSettingsDraft
    private(set) var presetName: String?
    private var filled: SlicerSettingsDraft?
    private(set) var filledFor: String?
    private var solidColour: String

    init(_ form: SpareFilamentForm) {
        self.form = form
        slicer = .init(form.settings)
        solidColour = form.opacity == .clear ? "#808080" : form.colour
    }

    var saved: SpareFilamentForm { var form = form; form.settings = slicer.settings; return form }
    var problem: String? { slicer.problem ?? saved.problem }
    var usesTypicalSettings: Bool { filled != nil && slicer == filled }

    mutating func setOpacity(_ opacity: FilamentOpacity) {
        guard opacity != form.opacity else { return }
        if form.opacity != .clear, form.hex != nil { solidColour = form.colour }
        form.opacity = opacity
        form.colour = opacity == .clear ? "#00000000" : solidColour
    }

    mutating func apply(_ preset: FilamentPreset) {
        if form.name == presetName { form.name = "" }
        let colour = form.opacity == .clear ? solidColour : form.colour
        form.apply(preset: preset)
        if preset.defaultColour == nil, form.opacity != .clear { form.colour = colour }
        if form.opacity != .clear { solidColour = form.colour }
        slicer = .init(preset.settings)
        presetName = preset.displayName
        filled = nil; filledFor = nil
    }

    mutating func fillTypical(_ defaults: [String: FilamentSlicerSettings]) {
        guard form.basePreset == nil, form.id == nil, slicer == SlicerSettingsDraft() || usesTypicalSettings else { return }
        let settings = FilamentWords.fallback(form.material, opacity: form.opacity, in: defaults)
        slicer = settings.map { SlicerSettingsDraft($0) } ?? .init()
        filled = settings == nil ? nil : slicer
        filledFor = settings == nil ? nil : FilamentWords.family(form.material)
    }
}

/// Your filaments, kept on this Mac: what each one is, how it looks and the slicer settings it prints with. Designs can
/// suggest them, a print can use their settings, and a printer's slot can be set to one.
struct SpareFilamentLibrary: View {
    @State private var canScan = false
    @State private var scanning = false
    @State private var warnings: [String] = []
    private let onAdded: (([SpareFilament]) -> Void)?
    static let settingsChangedNotification = Notification.Name("com.scantomake.mac.settingsChanged")
    @Environment(\.dismiss) private var dismiss
    private let socketPath: String
    private let presetPrinter: String?
    private let printers: [PrinterDestination]
    private let defaultPrinter: String?
    private let embedded: Bool
    @State private var spools: [SpareFilament]?
    @State private var selectedPrinterId: String?
    @State private var live = LiveSpoolsState()
    @State private var liveTask: Task<Void, Never>?
    @State private var draft = FilamentDraft(.init())
    @State private var editing = false
    @State private var pickingPreset = false
    @State private var removing: SpareFilament?
    @State private var busy = false
    @State private var problem: String?
    @State private var note: String?
    @State private var search = ""
    @State private var pendingReload = false
    @State private var catalog: FilamentPresetsCatalog?
    @State private var catalogProblem: String?
    @State private var openGroups: Set<String> = ["temperatures"]
    @State private var hoveredSpoolId: String?
    @State private var showLab = false

    private enum Operation { case read, save(SpareFilamentForm), remove(String), bringIn }

    private static let materials = ["PLA", "PETG", "TPU", "ABS", "ASA", "PC", "PA", "PLA-CF", "PETG-CF", "PA-CF"]
    private static let finishes = ["Basic", "Matte", "Silk", "Translucent", "Glow", "Wood", "Marble", "CF"]

    init(socketPath: String, presetPrinter: String? = nil, printers: [PrinterDestination] = [],
         defaultPrinter: String? = nil, scan: FilamentPhotoScan? = nil, embedded: Bool = false,
         onAdded: (([SpareFilament]) -> Void)? = nil) {
        self.onAdded = onAdded
        self.embedded = embedded
        if let scan {
            _draft = State(initialValue: FilamentDraft(scan.draft))
            _editing = State(initialValue: true)
            _warnings = State(initialValue: scan.warnings)
            _canScan = State(initialValue: true)
        }
        self.socketPath = socketPath
        self.presetPrinter = presetPrinter
        self.printers = printers
        self.defaultPrinter = defaultPrinter
    }

    private var selectedPrinter: PrinterDestination? {
        FilamentLibraryInventory.scopedPrinter(from: printers, preferred: selectedPrinterId ?? presetPrinter, savedDefault: defaultPrinter)
    }

    private var activePrinterId: String? {
        selectedPrinter?.id ?? selectedPrinterId ?? presetPrinter
    }

    private var activePrinterName: String {
        selectedPrinter?.name ?? activePrinterId ?? "Printer"
    }

    private var activePresetPrinter: String? {
        if let selected = selectedPrinter, selected.capabilities?.filamentPresets == true { return selected.id }
        return presetPrinter ?? selectedPrinter?.id
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack {
                Text(editing ? (draft.form.id == nil ? "Add Filament" : "Edit Filament") : (embedded ? "Materials" : "Filament Library"))
                    .font(.title2.bold())
                Spacer()
                if canScan && (!editing || draft.form.id == nil) {
                    Button("Choose Spool Photo…", systemImage: "camera.viewfinder") {
                        Task { await scanPhoto() }
                    }
                    .disabled(!editing && (spools?.count ?? 256) >= 256)
                    .help("Choose a label photo or drop one on the Add Filament form.")
                }
                if !editing {
                    Button("Import from Slicer", systemImage: "square.and.arrow.down") {
                        Task { await perform(.bringIn) }
                    }
                    .disabled(busy || spools == nil)
                    .help("Adds the filaments you saved in Bambu Studio or OrcaSlicer on this Mac, with their settings.")
                    .accessibilityIdentifier("import-slicer-filaments")
                }
            }
            Text(editing
                 ? "Start from a slicer preset or fill in what’s printed on the spool. A blank setting is left to the slicer."
                 : "See what’s loaded on your printer alongside your saved filament profiles and slicer settings.")
                .foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            if let note, !editing {
                Label(note, systemImage: "checkmark.circle").font(.callout).foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("import-result")
            }
            if scanning { ProgressView("Reading spool label…").controlSize(.small) }
            if editing {
                editor.dropDestination(for: URL.self, isEnabled: canScan && !busy && draft.form.id == nil) { urls, _ in
                    guard urls.count == 1, let url = urls.first, url.isFileURL else { return }
                    Task { await scanPhoto(url) }
                }
            } else if let spools {
                library(spools)
            } else if busy {
                ProgressView("Reading filament library…")
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                Spacer(minLength: 0)
            }
            if let problem {
                Label(problem, systemImage: "exclamationmark.triangle.fill")
                    .foregroundStyle(.orange).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
            } else if editing, let issue = draft.problem {
                Text(issue).font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            }
            HStack {
                if !editing && onAdded == nil {
                    Button("Material Lab…", systemImage: "ruler") { showLab = true }
                        .accessibilityIdentifier("material-lab")
                }
                if busy && !scanning && (editing || spools != nil) { ProgressView().controlSize(.small) }
                Spacer()
                if editing {
                    Button("Cancel") {
                        if onAdded != nil { dismiss() }
                        else { editing = false; problem = nil }
                    }.keyboardShortcut(.cancelAction)
                    Button(onAdded == nil ? "Save" : "Save and Assign") { Task { await perform(.save(draft.saved)) } }
                        .buttonStyle(.glassProminent)
                        .keyboardShortcut(.defaultAction).disabled(draft.problem != nil)
                        .accessibilityIdentifier("save-spare-filament")
                } else {
                    if spools == nil && !busy {
                        Button("Reload Library") { Task { await perform(.read); refreshLiveSpools() } }
                    }
                    if !embedded {
                        Button("Done") { dismiss() }.keyboardShortcut(.cancelAction)
                    }
                    if let spools {
                        Button("Add Filament…", systemImage: "plus") { edit(nil) }
                            .buttonStyle(.glassProminent).disabled(spools.count >= 256)
                            .accessibilityIdentifier("add-spare-filament")
                    }
                }
            }
            .controlSize(.large)
        }
        .padding(24)
        .frame(
            minWidth: embedded ? 480 : 620,
            idealWidth: embedded ? nil : 620,
            maxWidth: embedded ? .infinity : 620,
            minHeight: embedded ? 420 : (editing ? 640 : 500),
            idealHeight: embedded ? nil : (editing ? 640 : 500),
            maxHeight: embedded ? .infinity : (editing ? 640 : 500)
        )
        .tint(.filament)
        .disabled(busy).interactiveDismissDisabled(busy || editing)
        .task {
            if onAdded == nil {
                if selectedPrinterId == nil { selectedPrinterId = activePrinterId }
                await perform(.read)
                refreshLiveSpools()
                canScan = await MacSpoolPhoto.available(socketPath)
            }
        }
        .onDisappear { liveTask?.cancel(); liveTask = nil }
        .onChange(of: activePrinterId) { refreshLiveSpools() }
        .onReceive(NotificationCenter.default.publisher(for: Self.settingsChangedNotification)) { _ in
            if busy || editing || removing != nil { pendingReload = true; return }
            pendingReload = false
            Task { await perform(.read) }
            refreshLiveSpools()
        }
        .onChange(of: editing) { reloadIfPending() }
        .onChange(of: removing) { reloadIfPending() }
        .onChange(of: busy) { reloadIfPending() }
        .onChange(of: draft.form.material) { fillTypical() }
        .onChange(of: draft.form.opacity) { fillTypical() }
        .onChange(of: catalog) { fillTypical() }
        .sheet(isPresented: $showLab) {
            MaterialLabView(destination: activePrinterId) { command in
                try await ControlClient(socketPath: socketPath).materialLab(command)
            }
        }
        .sheet(isPresented: $pickingPreset) {
            MacFilamentPresetPicker(catalog: catalog, problem: catalogProblem, retry: { Task { await loadCatalog() } }) { preset in
                draft.apply(preset)
            }
        }
        .confirmationDialog("Remove this filament?", isPresented: Binding(get: { removing != nil }, set: { if !$0 { removing = nil } }),
                            titleVisibility: .visible, presenting: removing) { spool in
            Button("Remove", role: .destructive) { Task { await perform(.remove(spool.id)) } }
            Button("Cancel", role: .cancel) {}
        } message: { spool in
            Text("\(FilamentWords.title(spool)) and its settings will be removed from the library. Your printer and slicer stay the same.")
        }
    }

    @ViewBuilder private func library(_ spools: [SpareFilament]) -> some View {
        let hasLiveScope = activePrinterId != nil
        let loadedMatches = FilamentLibraryInventory.loadedSlotLabelsByLibraryId(in: live.printerId == activePrinterId ? live.report : nil, saved: spools)
        let filtered = spools.filter { FilamentWords.matches($0, search) }
        if spools.isEmpty && !hasLiveScope {
            ContentUnavailableView("No saved profiles yet", systemImage: "swatchpalette",
                                   description: Text("Add one from its label, from a slicer preset, or import your saved slicer filaments."))
                .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else {
            TextField("Find a name, brand, material, slot or color", text: $search).textFieldStyle(.roundedBorder)
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 0) {
                    if let printerId = activePrinterId {
                        loadedSection(printerId: printerId)
                    }
                    if hasLiveScope {
                        Text("Saved Profiles")
                            .font(.caption.weight(.semibold)).foregroundStyle(.secondary)
                            .padding(.top, 10).padding(.bottom, 4).padding(.horizontal, 8)
                    }
                    if spools.isEmpty {
                        Text("No saved profiles yet. Add one from its label, from a slicer preset, or import your saved slicer filaments.")
                            .font(.callout).foregroundStyle(.secondary).padding(8)
                    } else if filtered.isEmpty {
                        Text("No matching saved profiles.").foregroundStyle(.secondary).padding()
                    }
                    ForEach(filtered) { spool in
                        HStack(spacing: 12) {
                            Button { edit(spool) } label: {
                                FilamentSummaryRow(spool: spool, loadedBadge: FilamentLibraryInventory.loadedBadge(for: spool.id, matches: loadedMatches))
                                    .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            Button("Edit…") { edit(spool) }.accessibilityLabel("Edit \(FilamentWords.title(spool))")
                            Button("Remove", systemImage: "trash", role: .destructive) { removing = spool }
                                .labelStyle(.iconOnly).accessibilityLabel("Remove \(FilamentWords.title(spool))").help("Remove filament")
                        }
                        .padding(.vertical, 8).padding(.horizontal, 8)
                        .background(
                            hoveredSpoolId == spool.id ? Color.primary.opacity(0.06) : Color.clear,
                            in: .rect(cornerRadius: 8)
                        )
                        .onHover { hovering in
                            if hovering { hoveredSpoolId = spool.id }
                            else if hoveredSpoolId == spool.id { hoveredSpoolId = nil }
                        }
                        Divider()
                    }
                }
            }
            .frame(maxHeight: .infinity)
            if spools.count >= 256 { Text("The library holds 256 filaments. Remove one to add another.").font(.caption) }
        }
    }

    @ViewBuilder private func loadedSection(printerId: String) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 8) {
                Text("Loaded on \(activePrinterName)")
                    .font(.caption.weight(.semibold)).foregroundStyle(.secondary)
                if printers.count > 1 {
                    Picker("Printer", selection: Binding(get: { activePrinterId ?? printerId }, set: { selectedPrinterId = $0 })) {
                        ForEach(printers) { dest in
                            Text(dest.isOffline ? "\(dest.name) (Offline)" : dest.name).tag(dest.id)
                        }
                    }
                    .labelsHidden().controlSize(.small).frame(maxWidth: 200)
                    .accessibilityIdentifier("library-printer-picker")
                }
                if live.loading && live.report != nil { ProgressView().controlSize(.mini) }
                Spacer(minLength: 0)
                if selectedPrinter?.isOffline != true && selectedPrinter?.capabilities?.filaments != "none" {
                    Button("Refresh", systemImage: "arrow.clockwise") { refreshLiveSpools() }
                        .labelStyle(.iconOnly).buttonStyle(.borderless).controlSize(.small)
                        .disabled(live.loading).help("Refresh loaded spools")
                        .accessibilityIdentifier("library-refresh-loaded")
                }
            }
            if selectedPrinter?.capabilities?.filaments == "none" {
                Text("\(activePrinterName) doesn’t report loaded spools.").font(.callout).foregroundStyle(.secondary)
            } else if selectedPrinter?.isOffline == true {
                VStack(alignment: .leading, spacing: 2) {
                    Label("\(activePrinterName) is offline.", systemImage: "wifi.slash")
                        .font(.callout).foregroundStyle(.secondary)
                    if live.printerId == printerId, live.report != nil {
                        Text("Showing last known slots.").font(.caption).foregroundStyle(.secondary)
                    }
                }
                .accessibilityIdentifier("library-printer-offline")
            }
            if live.printerId == printerId, let error = live.error {
                HStack(spacing: 8) {
                    Label(live.isStale ? "Couldn’t refresh — showing last read. \(error)" : error,
                          systemImage: "exclamationmark.triangle.fill")
                        .font(.caption).foregroundStyle(.orange).fixedSize(horizontal: false, vertical: true)
                    Button("Retry") { refreshLiveSpools() }.controlSize(.small)
                }
                .accessibilityIdentifier("library-printer-error")
            }
            if live.printerId == printerId, live.loading, live.report == nil, selectedPrinter?.isOffline != true {
                HStack(spacing: 8) {
                    ProgressView().controlSize(.small)
                    Text("Checking \(activePrinterName)…").font(.callout).foregroundStyle(.secondary)
                }
            } else if live.printerId == printerId, let report = live.report {
                let ordered = report.filaments.sorted { $0.slot < $1.slot }
                let filteredLoaded = ordered.filter { FilamentLibraryInventory.matchesLoaded($0, search) }
                let filteredBlocked = report.unavailable.sorted { $0.slot < $1.slot }
                    .filter { FilamentLibraryInventory.matchesUnavailable($0, search) }
                if ordered.isEmpty && report.unavailable.isEmpty {
                    Text(report.problem ?? "No spools reported on \(activePrinterName).")
                        .font(.callout).foregroundStyle(.secondary)
                        .accessibilityIdentifier("library-printer-empty")
                } else if filteredLoaded.isEmpty && filteredBlocked.isEmpty {
                    Text("No matching loaded spools.").font(.callout).foregroundStyle(.secondary)
                } else {
                    ForEach(filteredLoaded, id: \.slot) { spool in
                        HStack(spacing: 12) {
                            SpoolDot(hex: spool.colour, opacity: spool.resolvedOpacity, size: 26)
                            VStack(alignment: .leading, spacing: 2) {
                                HStack(spacing: 6) {
                                    Text(FilamentLibraryInventory.spoolDisplayName(spool)).font(.subheadline.weight(.medium)).lineLimit(2)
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
                        .padding(.vertical, 4)
                        .accessibilityIdentifier("loaded-slot-\(spool.destinationId)-\(spool.slot)")
                    }
                    if !filteredBlocked.isEmpty || (search.isEmpty && report.problem != nil) {
                        UnavailableSpools(filteredBlocked, problem: search.isEmpty ? report.problem : nil)
                            .padding(.top, 4)
                    }
                }
            }
        }
        .padding(.vertical, 8).padding(.horizontal, 8)
        Divider()
    }

    private func refreshLiveSpools() {
        liveTask?.cancel()
        liveTask = nil
        guard onAdded == nil, let printerId = activePrinterId else { live.clear(); return }
        if selectedPrinter?.capabilities?.filaments == "none" { live.clear(); return }
        if selectedPrinter?.isOffline == true { live.markOffline(for: printerId); return }
        let token = live.beginLoad(for: printerId)
        liveTask = Task {
            do {
                let client = try ControlClient(socketPath: socketPath, timeout: ControlClient.timeout(for: "printers.filaments"))
                let loaded = try await client.printerFilaments(destinationId: printerId)
                guard !Task.isCancelled else { return }
                live.finishLoad(generation: token, printerId: printerId, result: .success(loaded))
            } catch {
                guard !Task.isCancelled else { return }
                live.finishLoad(generation: token, printerId: printerId, result: .failure(error.localizedDescription))
            }
        }
    }

    private var editor: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                if !warnings.isEmpty {
                    Text(warnings.joined(separator: " ")).foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
                HStack {
                    Button("Start from Slicer Preset…", systemImage: "slider.horizontal.3") {
                        pickingPreset = true
                        if catalog == nil { Task { await loadCatalog() } }
                    }
                    .accessibilityIdentifier("spare-start-preset")
                    if let preset = draft.presetName ?? draft.form.basePreset {
                        Text(preset).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                    }
                    Spacer()
                }
                Grid(alignment: .leading, horizontalSpacing: 12, verticalSpacing: 10) {
                    GridRow {
                        Text("Material").frame(width: 72, alignment: .trailing)
                        HStack(spacing: 6) {
                            TextField("PLA", text: $draft.form.material).accessibilityLabel("Material")
                            Menu {
                                ForEach(Self.materials, id: \.self) { choice in Button(choice) { draft.form.material = choice } }
                            } label: { Image(systemName: "chevron.up.chevron.down") }
                            .menuStyle(.borderlessButton).fixedSize()
                        }
                    }
                    GridRow {
                        Text("Name").frame(width: 72, alignment: .trailing)
                        TextField("Optional, such as Walnut", text: $draft.form.name).accessibilityLabel("Name")
                    }
                    GridRow {
                        Text("Brand").frame(width: 72, alignment: .trailing)
                        TextField("Optional, such as Bambu Lab", text: $draft.form.vendor).accessibilityLabel("Brand")
                    }
                    GridRow {
                        Text("Finish").frame(width: 72, alignment: .trailing)
                        HStack(spacing: 6) {
                            TextField("Optional, such as Matte", text: $draft.form.finish).accessibilityLabel("Finish")
                            Menu {
                                ForEach(Self.finishes, id: \.self) { choice in Button(choice) { draft.form.finish = choice } }
                            } label: { Image(systemName: "chevron.up.chevron.down") }
                            .menuStyle(.borderlessButton).fixedSize()
                        }
                    }
                    GridRow {
                        Text("Opacity").frame(width: 72, alignment: .trailing)
                        Picker("Opacity", selection: Binding(get: { draft.form.opacity }, set: { draft.setOpacity($0) })) {
                            ForEach(FilamentOpacity.allCases, id: \.self) { Text($0.title).tag($0) }
                        }
                        .pickerStyle(.segmented).labelsHidden()
                        .accessibilityIdentifier("spare-opacity")
                    }
                    GridRow {
                        Text("Color").frame(width: 72, alignment: .trailing)
                        HStack(spacing: 10) {
                            SpoolDot(hex: draft.form.hex ?? "#808080", opacity: draft.form.opacity, size: 28)
                            if draft.form.opacity == .clear {
                                Text("Clear filament has no color.").font(.callout).foregroundStyle(.secondary)
                            } else {
                                ColorPicker("Color", selection: Binding(get: { Color(hex: draft.form.hex ?? "#808080") }, set: { color in
                                    guard let rgb = NSColor(color).usingColorSpace(.sRGB) else { return }
                                    let bytes = [rgb.redComponent, rgb.greenComponent, rgb.blueComponent].map { UInt8(clamping: Int(($0 * 255).rounded())) }
                                    draft.form.colour = String(format: "#%02X%02X%02X", bytes[0], bytes[1], bytes[2])
                                }), supportsOpacity: false).labelsHidden()
                                TextField("#RRGGBB", text: $draft.form.colour).accessibilityLabel("Hex color").frame(width: 116).monospaced()
                            }
                        }
                    }
                    GridRow {
                        Text("Notes").frame(width: 72, alignment: .trailing)
                        TextField("Optional", text: $draft.form.notes).accessibilityLabel("Notes")
                    }
                }
                .textFieldStyle(.roundedBorder)

                Divider()
                VStack(alignment: .leading, spacing: 8) {
                    HStack {
                        Text("Slicer Settings").font(.headline)
                        Spacer()
                        if draft.usesTypicalSettings, let family = draft.filledFor {
                            Text("Typical \(family) settings — check against your spool’s label.").font(.caption).foregroundStyle(.secondary)
                        }
                    }
                    ForEach(SlicerField.groups) { group in
                        DisclosureGroup(isExpanded: Binding(
                            get: { openGroups.contains(group.id) },
                            set: { if $0 { openGroups.insert(group.id) } else { openGroups.remove(group.id) } }
                        )) {
                            VStack(spacing: 6) {
                                ForEach(group.fields) { field in
                                    HStack(spacing: 8) {
                                        Text(field.title)
                                            .font(.callout)
                                            .foregroundStyle(draft.slicer.problem(field) != nil ? .red : .primary)
                                        Spacer()
                                        TextField("–", text: Binding(get: { draft.slicer[field] }, set: { draft.slicer[field] = $0 }))
                                            .textFieldStyle(.roundedBorder)
                                            .multilineTextAlignment(.trailing).monospacedDigit()
                                            .frame(width: 84)
                                            .accessibilityLabel(field.unit.isEmpty ? field.title : "\(field.title), \(field.unit)")
                                            .accessibilityIdentifier("spare-setting-\(field.id)")
                                        Text(field.unit).font(.caption).foregroundStyle(.secondary).frame(width: 44, alignment: .leading)
                                    }
                                    if field.id == "zHop" {
                                        HStack {
                                            Text("Wipe while retracting").font(.callout)
                                            Spacer()
                                            Picker("Wipe while retracting", selection: $draft.slicer.wipe) {
                                                Text("Slicer’s choice").tag(Bool?.none)
                                                Text("On").tag(Bool?.some(true))
                                                Text("Off").tag(Bool?.some(false))
                                            }
                                            .labelsHidden().frame(width: 140)
                                        }
                                    }
                                }
                            }
                            .padding(.top, 6).padding(.leading, 12)
                        } label: {
                            Label(group.title, systemImage: group.symbol).font(.subheadline.weight(.medium))
                        }
                    }
                }
            }
            .padding(.trailing, 8)
        }
        .frame(maxHeight: .infinity)
        .task { if catalog == nil { await loadCatalog() } }
    }

    private func fillTypical() { if let catalog { draft.fillTypical(catalog.fallbackDefaults) } }

    private func loadCatalog() async {
        catalogProblem = nil
        do {
            let client = try ControlClient(socketPath: socketPath, timeout: ControlClient.timeout(for: "filaments.presets"))
            catalog = try await client.filamentPresets(destinationId: presetPrinter)
        } catch {
            if !Task.isCancelled { catalogProblem = error.localizedDescription }
        }
    }

    private func reloadIfPending() {
        guard pendingReload, !busy, !editing, removing == nil else { return }
        pendingReload = false
        Task { await perform(.read) }
        refreshLiveSpools()
    }

    private func scanPhoto(_ url: URL? = nil) async {
        guard !busy else { return }
        busy = true
        problem = nil
        defer { busy = false; scanning = false }
        do {
            let picked: URL?
            if let url { picked = url }
            else { picked = await MacSpoolPhoto.choose() }
            guard let picked else { return }
            scanning = true
            let scan = try await MacSpoolPhoto.read(picked, socketPath: socketPath, printer: presetPrinter)
            draft = FilamentDraft(scan.draft)
            warnings = scan.warnings
            note = nil
            editing = true
        } catch { problem = error.localizedDescription }
    }

    private func edit(_ spool: SpareFilament?) {
        warnings = []
        problem = nil; note = nil
        draft = FilamentDraft(SpareFilamentForm(spool))
        editing = true
    }

    private func perform(_ operation: Operation) async {
        guard !busy else { return }
        busy = true
        problem = nil
        defer { busy = false }
        do {
            switch operation {
            case .read:
                let client = try ControlClient(socketPath: socketPath)
                spools = try await client.spareFilaments()
            case .save(let saved):
                let client = try ControlClient(socketPath: socketPath)
                let updated = try await client.saveSpareFilament(saved)
                if let onAdded {
                    guard updated.last != nil else { throw ControlClientError.invalidResponse }
                    onAdded(updated)
                    return
                }
                spools = updated; search = ""; editing = false
                refreshLiveSpools()
            case .remove(let id):
                let client = try ControlClient(socketPath: socketPath)
                spools = try await client.removeSpareFilament(id)
                refreshLiveSpools()
            case .bringIn:
                note = nil
                let client = try ControlClient(socketPath: socketPath, timeout: ControlClient.timeout(for: "filaments.import"))
                let result = try await client.importFilamentPresets(destinationId: activePresetPrinter)
                spools = result.spools
                note = FilamentWords.imported(result.imported)
                refreshLiveSpools()
            }
        } catch {
            if case .read = operation { problem = error.localizedDescription }
            else if error is ControlClientError || (error as? ControlRemoteError)?.code == "timed-out" {
                if onAdded != nil {
                    onAdded?([])
                    return
                }
                editing = false
                spools = nil
                problem = "Counterpart couldn’t confirm the change. Reload the library to check your filaments."
            } else { problem = error.localizedDescription }
        }
    }
}

/// The slicer's filament presets, yours before the slicer's own.
struct MacFilamentPresetPicker: View {
    let catalog: FilamentPresetsCatalog?
    let problem: String?
    let retry: () -> Void
    let choose: (FilamentPreset) -> Void
    @State private var query = ""
    @State private var material = ""
    @Environment(\.dismiss) private var dismiss

    static func shown(_ presets: [FilamentPreset], query: String, material: String) -> (user: [FilamentPreset], system: [FilamentPreset]) {
        let words = query.split(whereSeparator: \.isWhitespace)
        let matching = presets.filter { preset in
            (material.isEmpty || FilamentWords.family(preset.material) == material)
                && words.allSatisfy { "\(preset.displayName) \(preset.vendor) \(preset.material)".localizedCaseInsensitiveContains($0) }
        }
        return (matching.filter { $0.source == "user" }, matching.filter { $0.source != "user" })
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text("Slicer Presets").font(.title3.bold())
                Spacer()
                Button("Cancel") { dismiss() }.keyboardShortcut(.cancelAction)
            }
            if let catalog {
                let shown = Self.shown(catalog.presets, query: query, material: material)
                let materials = Set(catalog.presets.map { FilamentWords.family($0.material) }).sorted()
                HStack {
                    TextField("Name, brand or material", text: $query).textFieldStyle(.roundedBorder)
                    if materials.count > 1 {
                        Picker("Material", selection: $material) {
                            Text("All").tag("")
                            ForEach(materials, id: \.self) { Text($0).tag($0) }
                        }
                        .labelsHidden().frame(width: 120)
                    }
                }
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 0) {
                        if catalog.presets.isEmpty {
                            Text("No slicer presets were found on this Mac. Fill in the settings yourself instead.")
                                .foregroundStyle(.secondary).padding()
                        } else if shown.user.isEmpty && shown.system.isEmpty {
                            Text("No matching presets.").foregroundStyle(.secondary).padding()
                        }
                        if !shown.user.isEmpty {
                            Text("Your Presets").font(.caption.weight(.semibold)).foregroundStyle(.secondary).padding(.vertical, 6)
                            rows(shown.user)
                        }
                        if !shown.system.isEmpty {
                            Text("System Presets").font(.caption.weight(.semibold)).foregroundStyle(.secondary).padding(.vertical, 6)
                            rows(shown.system)
                        }
                    }
                }
                .frame(maxHeight: .infinity)
            } else if let problem {
                Label(problem, systemImage: "exclamationmark.triangle.fill").foregroundStyle(.orange).fixedSize(horizontal: false, vertical: true)
                Button("Try Again", action: retry)
                Spacer()
            } else {
                HStack(spacing: 10) { ProgressView().controlSize(.small); Text("Reading your slicer’s presets…").foregroundStyle(.secondary) }
                Spacer()
            }
        }
        .padding(20).frame(width: 520, height: 480)
    }

    private func rows(_ presets: [FilamentPreset]) -> some View {
        ForEach(presets) { preset in
            Button { choose(preset); dismiss() } label: {
                HStack(spacing: 12) {
                    if let colour = preset.defaultColour {
                        SpoolDot(hex: colour, opacity: preset.defaultOpacity, size: 24)
                    }
                    VStack(alignment: .leading, spacing: 2) {
                        Text(preset.displayName).foregroundStyle(.primary)
                        HStack(spacing: 6) {
                            Text([preset.vendor, preset.material].filter { !$0.isEmpty }.joined(separator: " · "))
                                .font(.caption).foregroundStyle(.secondary)
                            if preset.defaultOpacity != .opaque { OpacityBadge(opacity: preset.defaultOpacity) }
                        }
                    }
                    Spacer(minLength: 0)
                }
                .padding(.vertical, 7).padding(.horizontal, 4)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            Divider()
        }
    }
}

@MainActor enum MacSpoolPhoto {
    static func available(_ socketPath: String) async -> Bool {
        guard let client = try? ControlClient(socketPath: socketPath) else { return false }
        return (try? await client.status().capabilities.filamentPhotoScan) == true
    }

    static func choose() async -> URL? {
        let panel = NSOpenPanel()
        panel.allowedContentTypes = [.jpeg, .png, .heic, .webP]
        panel.allowsMultipleSelection = false
        panel.message = "Choose a spool label for your AI provider to read. Review the details before saving."
        guard await panel.begin() == .OK else { return nil }
        return panel.url
    }

    static func read(_ url: URL, socketPath: String, printer: String?) async throws -> FilamentPhotoScan {
        let client = try ControlClient(socketPath: socketPath, timeout: ControlClient.timeout(for: "filaments.identify"))
        let scoped = url.startAccessingSecurityScopedResource()
        defer { if scoped { url.stopAccessingSecurityScopedResource() } }
        return try await client.identifyFilament(path: url.path, destinationId: printer)
    }
}
