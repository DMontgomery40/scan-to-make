import SwiftUI
import CounterpartKit

/// Words and rules for Filament Library filaments, shared by the library, the print sheet and a printer's slots.
enum FilamentWords {
    /// The polymer a material is, as the Mac compares a library filament with a loaded spool (`polymerFamily` in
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

    /// The Mac's starting settings for a material that came from no preset.
    static func fallback(_ material: String, opacity: FilamentOpacity, in defaults: [String: FilamentSlicerSettings]) -> FilamentSlicerSettings? {
        let family = family(material)
        if family == "PETG", opacity != .opaque || material.localizedCaseInsensitiveContains("translucent"), let translucent = defaults["PETG TRANSLUCENT"] {
            return translucent
        }
        return defaults[family] ?? defaults[String(family.prefix { $0 != "-" })]
    }

    static func imported(_ count: Int) -> String {
        switch count {
        case 0: "Nothing new to import. Filaments you saved in Bambu Studio or OrcaSlicer show here."
        case 1: "Imported 1 filament from your slicer."
        default: "Imported \(count) filaments from your slicer."
        }
    }
}

/// A library filament in a list: its color as it looks, what it is, and the settings it prints with.
struct FilamentSummaryRow: View {
    let spool: SpareFilament
    var loadedBadge: String? = nil
    var body: some View {
        HStack(spacing: 14) {
            SpoolDot(spool, size: 32)
            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 6) {
                    Text(FilamentWords.title(spool)).font(.headline).foregroundStyle(.primary).lineLimit(2)
                    if let loadedBadge { LoadedBadge(text: loadedBadge) }
                }
                HStack(spacing: 6) {
                    Text(FilamentWords.detail(spool)).font(.caption).foregroundStyle(.secondary)
                    if spool.resolvedOpacity != .opaque { OpacityBadge(opacity: spool.resolvedOpacity) }
                }
                if let summary = spool.settingsSummary { Text(summary).font(.caption.monospacedDigit()).foregroundStyle(.secondary) }
            }
            Spacer(minLength: 0)
        }
        .padding(.vertical, 2)
    }
}

struct LoadedBadge: View {
    let text: String
    var body: some View {
        Text(text).font(.caption2.weight(.semibold)).foregroundStyle(.tint)
            .padding(.horizontal, 7).padding(.vertical, 2).background(.tint.opacity(0.14), in: .capsule).fixedSize()
    }
}

/// Pure helpers for combining live printer slots with saved Filament Library profiles without conflating them.
enum FilamentLibraryInventory {
    /// Picks one scoped printer without starting the rest of the farm: preferred → default → first online reporting spools → first printer.
    static func scopedPrinter(from destinations: [PrinterDestination], preferred: String? = nil, savedDefault: String? = nil) -> PrinterDestination? {
        if let preferred, let match = destinations.first(where: { $0.id == preferred }) { return match }
        if let savedDefault, let match = destinations.first(where: { $0.id == savedDefault }) { return match }
        return destinations.first(where: { !$0.isOffline && $0.capabilities?.filaments != "none" })
            ?? destinations.first(where: { !$0.isOffline })
            ?? destinations.first
    }

    /// Maps each saved profile ID to the ordered live slot labels that uniquely reference it via `libraryFilamentId`.
    /// Older companions omit `libraryFilamentId` (nil), yielding an empty map rather than guessing.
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

    static func matchesLoaded(_ spool: PrinterFilament, _ query: String) -> Bool {
        let words = query.split(whereSeparator: \.isWhitespace)
        if words.isEmpty { return true }
        let text = [spool.slotLabel, spool.shortSlotLabel, spool.spoolName, spool.name, spool.material, spool.colour, spool.filamentId, spool.resolvedOpacity.title].joined(separator: " ")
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

struct OpacityBadge: View {
    let opacity: FilamentOpacity
    var body: some View {
        Text(opacity.title).font(.caption2.weight(.semibold)).foregroundStyle(.secondary)
            .padding(.horizontal, 7).padding(.vertical, 2).background(.quaternary, in: .capsule).fixedSize()
    }
}

/// One slicer setting as the editor shows it, with the range the Mac takes.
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
        case .whole(let path): settings[keyPath: path].map(String.init) ?? ""
        case .decimal(let path): settings[keyPath: path].map(Self.plain) ?? ""
        }
    }
    static func plain(_ number: Double) -> String { number == number.rounded() && abs(number) < 1e9 ? String(Int(number)) : String(number) }
}

/// The slicer settings while they are being typed: each field's own text, so nothing typed is lost when Save is pressed
/// from inside a field, and a number the Mac would refuse says so here.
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

    /// The number in a field. A decimal comma counts as a point.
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

    /// The settings as typed; a field left blank, or that isn't a number, is left to the slicer.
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

/// A filament being added or changed, and how its parts follow each other: a preset fills everything, a material brings
/// its usual settings while they are still nobody's own, and Clear has no color.
struct FilamentDraft: Equatable {
    var form: SpareFilamentForm
    var slicer: SlicerSettingsDraft
    /// The preset picked in this sheet, by name.
    private(set) var presetName: String?
    /// The usual settings that were filled in for the material, while they are untouched.
    private var filled: SlicerSettingsDraft?
    /// The material whose usual settings are filled in.
    private(set) var filledFor: String?
    /// The color to go back to when Clear is turned off.
    private var solidColour: String

    init(_ form: SpareFilamentForm) {
        self.form = form
        slicer = .init(form.settings)
        solidColour = form.opacity == .clear ? "#808080" : form.colour
    }

    /// What Save sends.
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
        // The name an earlier preset gave goes with that preset; a name you typed stays.
        if form.name == presetName { form.name = "" }
        let colour = form.opacity == .clear ? solidColour : form.colour
        form.apply(preset: preset)
        if preset.defaultColour == nil, form.opacity != .clear { form.colour = colour }
        if form.opacity != .clear { solidColour = form.colour }
        slicer = .init(preset.settings)
        presetName = preset.displayName
        filled = nil; filledFor = nil
    }

    /// The usual settings for the material, only where there are none yet or only the last material's.
    mutating func fillTypical(_ defaults: [String: FilamentSlicerSettings]) {
        guard form.basePreset == nil, form.id == nil, slicer == SlicerSettingsDraft() || usesTypicalSettings else { return }
        let settings = FilamentWords.fallback(form.material, opacity: form.opacity, in: defaults)
        slicer = settings.map { SlicerSettingsDraft($0) } ?? .init()
        filled = settings == nil ? nil : slicer
        filledFor = settings == nil ? nil : FilamentWords.family(form.material)
    }
}
