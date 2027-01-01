import Foundation
import CounterpartKit

public typealias SpareFilament = CounterpartKit.SpareFilament
public typealias SpareFilamentForm = CounterpartKit.SpareFilamentForm
public typealias FilamentOpacity = CounterpartKit.FilamentOpacity
public typealias FilamentSlicerSettings = CounterpartKit.FilamentSlicerSettings
public typealias FilamentPreset = CounterpartKit.FilamentPreset
public typealias FilamentPresetsCatalog = CounterpartKit.FilamentPresetsCatalog
public typealias PrintChoice = CounterpartKit.PrintChoice
public typealias PlateLayoutItem = CounterpartKit.PlateLayoutItem

public extension ControlClient {
    private struct SpareReply: Decodable { let spools: [SpareFilament] }

    func materialLab(_ command: MaterialLabCommand) async throws -> MaterialLabReply {
        let parameters = try JSONDecoder().decode([String: JSONValue].self, from: JSONEncoder().encode(command))
        return try await call("filaments.lab", parameters)
    }

    func spareFilaments() async throws -> [SpareFilament] {
        let result: SpareReply = try await call("filaments.list")
        return result.spools
    }

    func identifyFilament(path: String, destinationId: String? = nil) async throws -> FilamentPhotoScan {
        var params = ["path": JSONValue.string(path)]
        if let destinationId { params["destinationId"] = .string(destinationId) }
        return try await call("filaments.identify", params)
    }

    func filamentPresets(destinationId: String? = nil, material: String? = nil, query: String? = nil) async throws -> FilamentPresetsCatalog {
        var params: [String: JSONValue] = [:]
        if let destinationId, !destinationId.isEmpty { params["destinationId"] = .string(destinationId) }
        if let material, !material.isEmpty { params["material"] = .string(material) }
        if let query, !query.isEmpty { params["query"] = .string(query) }
        return try await call("filaments.presets", params)
    }

    func importFilamentPresets(destinationId: String? = nil, presetIds: [String]? = nil) async throws -> (spools: [SpareFilament], imported: Int) {
        struct ImportReply: Decodable { let spools: [SpareFilament]; let imported: Int }
        var params: [String: JSONValue] = [:]
        if let destinationId, !destinationId.isEmpty { params["destinationId"] = .string(destinationId) }
        if let presetIds { params["presetIds"] = .array(presetIds.map(JSONValue.string)) }
        let reply: ImportReply = try await call("filaments.import", params)
        return (reply.spools, reply.imported)
    }

    func saveSpareFilament(_ form: SpareFilamentForm) async throws -> [SpareFilament] {
        guard form.problem == nil, form.hex != nil else {
            throw ControlRemoteError(code: "invalid-request", message: form.problem ?? "Choose a color.")
        }
        let encoded = try JSONSerialization.data(withJSONObject: form.jsonBody)
        let params = try JSONDecoder().decode([String: JSONValue].self, from: encoded)
        let result: SpareReply = try await call("filaments.save", params)
        return result.spools
    }

    func removeSpareFilament(_ id: String) async throws -> [SpareFilament] {
        let result: SpareReply = try await call("filaments.remove", ["id": .string(id)])
        return result.spools
    }

    /// Reads live spools directly for a printer without needing a project (`printers.filaments`).
    func printerFilaments(destinationId: String) async throws -> LoadedSpools {
        try await call("printers.filaments", ["destinationId": .string(destinationId)])
    }

    /// Declares a non-RFID AMS or external slot from a Filament Library entry, or clears it (`printers.setSlot`).
    func setPrinterSlot(destinationId: String, amsId: Int? = nil, trayId: Int? = nil, external: Bool = false,
                        nozzle: String? = nil, libraryFilamentId: String? = nil, clear: Bool = false) async throws -> LoadedSpools? {
        struct SlotReply: Decodable { let spools: LoadedSpools? }
        var params: [String: JSONValue] = ["destinationId": .string(destinationId)]
        if external { params["external"] = .bool(true) }
        if let amsId { params["amsId"] = .number(Double(amsId)) }
        if let trayId { params["trayId"] = .number(Double(trayId)) }
        if let nozzle { params["nozzle"] = .string(nozzle) }
        if let libraryFilamentId { params["libraryFilamentId"] = .string(libraryFilamentId) }
        if clear { params["clear"] = .bool(true) }
        let reply: SlotReply = try await call("printers.setSlot", params)
        return reply.spools
    }
}

public struct PrinterFilament: Codable, Sendable, Identifiable, Equatable, LoadedSpool {
    /// Optional service decision for this live feed. Never sent back as authority.
    public let compatibleLibraryIds: [String]?
    /// A unique equivalent in the library for this live report. Display only.
    public let libraryFilamentId: String?
    public let slot: Int
    public let colour: String, material: String, name: String, filamentId: String, destinationId: String
    public let opacity: FilamentOpacity?
    /// The printer service’s proposed spool and its explanation.
    public let suggested: Bool?
    public let suggestion: String?
    /// Where the spool sits and which spools feed one print together, in the printer MCP's own words.
    public let label: String?, feed: String?
    /// What to do by hand to load it, in the companion's words. Shown, and sent back exactly with this spool: that is how the
    /// companion knows the step was on the sheet.
    public let manualFeedNote: String?
    public var id: Int { slot }
    public var external: Bool { feed == "external" }
    public var resolvedOpacity: FilamentOpacity { opacity ?? .infer(colour: colour, name: "\(name) \(material)") }
    /// "<label> · <name>", both the printer MCP's (its name already says the material); from an older companion, material and name.
    public var title: String { label.map { "\($0) · \(name)" } ?? "\(material) \(name)" }
    public init(slot: Int, colour: String, material: String, name: String, filamentId: String, destinationId: String, suggested: Bool? = nil,
                label: String? = nil, feed: String? = nil, manualFeedNote: String? = nil, opacity: FilamentOpacity? = nil) {
        self.slot = slot; self.colour = colour; self.opacity = opacity; self.material = material; self.name = name
        self.filamentId = filamentId; self.destinationId = destinationId; self.suggested = suggested; self.suggestion = nil; self.label = label; self.feed = feed
        self.manualFeedNote = manualFeedNote
        self.compatibleLibraryIds = nil
        self.libraryFilamentId = nil
    }
    // label and feed are display: Estimate and Print send a tray back with the identity the companion checks, and its loading
    // note when it has one.
    private enum CodingKeys: String, CodingKey { case slot, colour, opacity, material, name, filamentId, destinationId, manualFeedNote }
    private enum DisplayKeys: String, CodingKey { case label, feed, suggestion, compatibleLibraryIds, libraryFilamentId }
    public init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        slot = try values.decode(Int.self, forKey: .slot)
        colour = try values.decode(String.self, forKey: .colour)
        opacity = try? values.decodeIfPresent(FilamentOpacity.self, forKey: .opacity)
        material = try values.decode(String.self, forKey: .material)
        name = try values.decode(String.self, forKey: .name)
        filamentId = try values.decode(String.self, forKey: .filamentId)
        destinationId = try values.decode(String.self, forKey: .destinationId)
        suggested = try? decoder.container(keyedBy: SuggestedKey.self).decodeIfPresent(Bool.self, forKey: .suggested)
        let display = try? decoder.container(keyedBy: DisplayKeys.self)
        libraryFilamentId = try display?.decodeIfPresent(String.self, forKey: .libraryFilamentId)
        compatibleLibraryIds = try display?.decodeIfPresent([String].self, forKey: .compatibleLibraryIds)
        suggestion = try? display?.decodeIfPresent(String.self, forKey: .suggestion)
        label = try? display?.decodeIfPresent(String.self, forKey: .label)
        feed = try? display?.decodeIfPresent(String.self, forKey: .feed)
        manualFeedNote = try? values.decodeIfPresent(String.self, forKey: .manualFeedNote)
    }
    private enum SuggestedKey: String, CodingKey { case suggested }

    /// Convert to CounterpartKit's `PrinterFilament` for shared layout views (`SpoolPlaces`).
    public var counterpartFilament: CounterpartKit.PrinterFilament {
        .init(slot: slot, colour: colour, material: material, name: name, filamentId: filamentId,
              destinationId: destinationId, suggested: suggested, label: label, feed: feed,
              manualFeedNote: manualFeedNote, opacity: opacity)
    }

    public var isExternal: Bool { feed == "external" }
    public var slotLabel: String { label ?? material }
    public var shortSlotLabel: String { SpoolChipWords.shortSlot(from: slotLabel, isExternal: isExternal) }
    public var chipSlotMaterial: String { SpoolChipWords.slotMaterial(slotLabel: slotLabel, material: material, isExternal: isExternal) }
    public var chipColorName: String { SpoolChipWords.colorName(name: name, material: material) }
}

public extension SpoolReport where Spool == PrinterFilament {
    var counterpartReport: CounterpartKit.LoadedSpools {
        .init(filaments: filaments.map(\.counterpartFilament), unavailable: unavailable, problem: problem, notice: notice, resume: resume)
    }
}

/// What a printer has loaded (`objects.filaments`): the spools to choose from, and the ones it can't use now.
public typealias LoadedSpools = SpoolReport<PrinterFilament>
public typealias FilamentMenu = LoadedSpools

/// One filament of a multi-part model, with the spool the companion suggests for it (`objects.colourMapping`).
public struct ModelColourFilament: Codable, Sendable, Identifiable, Equatable, SpoolPart {
    /// 1-based project filament, as the 3MF numbers them.
    public let index: Int
    public let name: String?
    /// The colour this part belongs in, `#RRGGBB`, when the model or its design pass says one.
    public let colour: String?
    public let material: String?
    /// The suggested spool's absolute slot; nil when nothing is loaded.
    public let slot: Int?
    /// How far the suggested spool's colour is from `colour` (0 exact); nil when the colour is unknown.
    public let distance: Double?
    public let materialMismatch: Bool?
    /// No colour was known: the suggestion is only a starting point.
    public let guessed: Bool?
    /// The printer MCP's verdict on its proposal (`same-colour`, `closest`, `no-colour`, `none`) and what the person should know.
    public let verdict: String?
    public let note: String?
    public var id: Int { index }
    public init(index: Int, name: String? = nil, colour: String? = nil, material: String? = nil, slot: Int? = nil,
                distance: Double? = nil, materialMismatch: Bool? = nil, guessed: Bool? = nil, verdict: String? = nil, note: String? = nil) {
        self.index = index; self.name = name; self.colour = colour; self.material = material
        self.slot = slot; self.distance = distance; self.materialMismatch = materialMismatch; self.guessed = guessed
        self.verdict = verdict; self.note = note
    }
}

/// A multi-part model's filaments and the printer's loaded spools: which spool each colour prints from. What is suggested,
/// kept, sent and ready is `SpoolMapping`'s, in the shared kit.
public struct ColourMapping: Decodable, Sendable, Equatable, SpoolMapping {
    public let filaments: [ModelColourFilament]
    /// The choices: never a spool that `unavailable` lists.
    public let trays: [PrinterFilament]
    /// The loaded spools that can't be used now, and the companion's words when none suits (#912).
    public let unavailable: [UnavailableSpool]
    public let problem: String?
    public let notice: String?
    /// The model version these rows describe; sent back with Print so a redesign can't inherit old choices.
    public let modelVersion: String?
    public let mixedFeeds: Bool
    public let resume: PrintResumeSettings?
    public init(filaments: [ModelColourFilament], trays: [PrinterFilament], modelVersion: String? = nil,
                unavailable: [UnavailableSpool] = [], problem: String? = nil, notice: String? = nil, mixedFeeds: Bool = false,
                resume: PrintResumeSettings? = nil) {
        let loaded = LoadedSpools(filaments: trays, unavailable: unavailable, problem: problem, notice: notice, resume: resume)
        self.filaments = filaments; self.trays = loaded.filaments; self.modelVersion = modelVersion
        self.unavailable = loaded.unavailable; self.problem = loaded.problem; self.notice = loaded.notice; self.mixedFeeds = mixedFeeds
        self.resume = loaded.resume
    }
    private enum CodingKeys: String, CodingKey { case filaments, trays, modelVersion, unavailable, problem, notice, mixedFeeds, resume }
    public init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        try self.init(filaments: values.decode([ModelColourFilament].self, forKey: .filaments), trays: values.decode([PrinterFilament].self, forKey: .trays),
                      modelVersion: values.decodeIfPresent(String.self, forKey: .modelVersion),
                      unavailable: values.decodeIfPresent([UnavailableSpool].self, forKey: .unavailable) ?? [],
                      problem: values.decodeIfPresent(String.self, forKey: .problem),
                      notice: values.decodeIfPresent(String.self, forKey: .notice),
                      mixedFeeds: values.decodeIfPresent(Bool.self, forKey: .mixedFeeds) ?? false,
                      resume: try? values.decodeIfPresent(PrintResumeSettings.self, forKey: .resume))
    }
    /// The MCP's note for a row while the person keeps its proposed spool.
    public func note(_ filament: ModelColourFilament, slots: [Int: Int]) -> String? {
        slots[filament.index] == filament.slot ? filament.note : nil
    }
}

/// What the print sheet asks for. Standard quality and strength send nothing, so the MCP's preset decides.
public struct PrintSettings: Sendable, Equatable {
    public enum Quality: String, Sendable, CaseIterable { case draft, standard, fine }
    public enum Strength: String, Sendable, CaseIterable { case standard, strong, max }
    public enum Colour: Sendable, Equatable { case auto, amsSlot(Int), external, material(String), tray(PrinterFilament) }
    public var quality: Quality
    public var strength: Strength
    public var colour: Colour?
    /// How many on the plate (`capabilities.printCopies`), only when the person picked a number: nil sends nothing,
    /// so the printer profile's own count applies (one named overrides a profile set to three, KAN-214 #230).
    public var copies: Int?
    /// Pause before these 1-based layers, as the slicer preview numbers them: the printer stops there by itself.
    public var pauseBeforeLayers: [Int]
    /// The sheet's estimate (`PrintEstimate.sliceSha256`): Print sends exactly that sliced file, the one its preview showed.
    public var sliceSha256: String?
    /// That same estimate's design (`PrintEstimate.designId`), never the project's: sent only with its slice, and only when
    /// the estimate named one, because an older companion refuses the key.
    public var designId: String?
    /// The printer check the person answered (`PrinterCheck.id`), as the sheet showed it. Not one of `params`: a print sends
    /// it only with `checked`, and only when the companion named one, because an older companion refuses the key.
    public var printCheckId: String?
    /// Optional Filament Library profile override for a single-spool / fixed-feed print.
    public var libraryFilamentId: String?
    /// Optional positional Filament Library profile overrides for a multi-part print.
    public var libraryFilamentIds: [String?]?
    public init(quality: Quality = .standard, strength: Strength = .standard, colour: Colour? = nil, copies: Int? = nil, pauseBeforeLayers: [Int] = [], sliceSha256: String? = nil,
                designId: String? = nil, printCheckId: String? = nil, libraryFilamentId: String? = nil, libraryFilamentIds: [String?]? = nil) {
        self.quality = quality; self.strength = strength; self.colour = colour; self.copies = copies; self.pauseBeforeLayers = pauseBeforeLayers
        self.sliceSha256 = sliceSha256; self.designId = designId; self.printCheckId = printCheckId
        self.libraryFilamentId = libraryFilamentId; self.libraryFilamentIds = libraryFilamentIds
    }
    /// The `objects.print` fields: standard values are left out.
    public var params: [String: JSONValue] {
        var params: [String: JSONValue] = [:]
        if quality != .standard { params["quality"] = .string(quality.rawValue) }
        if strength != .standard { params["strength"] = .string(strength.rawValue) }
        switch colour {
        case .tray(let tray)?: params["filament"] = ControlClient.value(tray)
        case .auto?: params["colour"] = .object(["auto": .bool(true)])
        case .amsSlot(let slot)?: params["colour"] = .object(["amsSlot": .number(Double(slot))])
        case .external?: params["colour"] = .object(["external": .bool(true)])
        case .material(let material)?: params["colour"] = .object(["material": .string(material)])
        case nil: break
        }
        if let copies { params["copies"] = .number(Double(copies)) }
        let pauses = Array(Set(pauseBeforeLayers.filter { $0 >= 2 })).sorted()
        if !pauses.isEmpty { params["pauseBeforeLayers"] = .array(pauses.map { .number(Double($0)) }) }
        if let sliceSha256 {
            params["sliceSha256"] = .string(sliceSha256)
            if let designId { params["designId"] = .string(designId) }
        }
        if let libraryFilamentId { params["libraryFilamentId"] = .string(libraryFilamentId) }
        if let libraryFilamentIds, libraryFilamentIds.contains(where: { $0 != nil }) {
            params["libraryFilamentIds"] = .array(libraryFilamentIds.map { $0.map(JSONValue.string) ?? .null })
        }
        return params
    }
}

/// `objects.estimate`: the slice of the current model with the sheet's settings, through the printer's MCP.
public struct PrintEstimate: Decodable, Sendable, Equatable {
    public let destinationId: String
    public let quality: String
    public let strength: String
    public let seconds: Double?
    public let grams: Double?
    public let layers: Int?
    public let layerHeightMm: Double?
    public let infillPercent: Double?
    public let wallLoops: Int?
    /// Bambu Studio's own warning on this slice, word for word (KAN-224), such as a floating cantilever. Print still
    /// goes ahead: the run asks "Print anyway" with the same words.
    public let slicerWarning: String?
    public let processNote: String?
    public let insertPlan: PrintInsertPlan?
    /// The printer's reason for the spool or preset used by this preview.
    public let spoolNote: String?
    /// The SHA-256 of this estimate's sliced file: Print sends it (`PrintSettings.sliceSha256`) and prints exactly that file.
    public let sliceSha256: String?
    /// The design it was sliced from: Print sends it back with `sliceSha256`, since another design can slice to the very same
    /// file. Absent from an older companion, and for a published file.
    public let designId: String?
    /// The printer MCP's pictures of that file's G-code: what will print. Absent when the MCP can't draw them.
    public let preview: PrintPreview?
    /// The installed printer MCP can't say whether this 3MF prints with its own settings: the companion's words to update it.
    public let ownSettingsUpdate: String?

    public init(destinationId: String, quality: String, strength: String, seconds: Double? = nil, grams: Double? = nil, layers: Int? = nil,
                layerHeightMm: Double? = nil, infillPercent: Double? = nil, wallLoops: Int? = nil, slicerWarning: String? = nil, processNote: String? = nil, insertPlan: PrintInsertPlan? = nil, spoolNote: String? = nil,
                sliceSha256: String? = nil, preview: PrintPreview? = nil, ownSettingsUpdate: String? = nil, designId: String? = nil) {
        self.destinationId = destinationId; self.quality = quality; self.strength = strength; self.seconds = seconds; self.grams = grams
        self.layers = layers; self.layerHeightMm = layerHeightMm; self.infillPercent = infillPercent; self.wallLoops = wallLoops
        self.spoolNote = spoolNote
        self.insertPlan = insertPlan
        self.slicerWarning = slicerWarning; self.processNote = processNote; self.sliceSha256 = sliceSha256; self.preview = preview; self.ownSettingsUpdate = ownSettingsUpdate
        self.designId = designId
    }
}

/// What will print, drawn by the printer MCP from the exact sliced G-code (never a thumbnail or a design render).
public struct PrintPreview: Decodable, Sendable, Equatable {
    public struct Picture: Decodable, Sendable, Equatable, Identifiable {
        /// `top` (as it sits on the bed) or `bed_side` (the face on the bed, turned over toward you).
        public let name: String
        public let label: String
        /// PNG, base64.
        public let png: String
        public let width: Int
        public let height: Int
        public var id: String { name }
        public var pngData: Data? { Data(base64Encoded: png) }
    }
    public let sha256: String
    public let views: [Picture]
}

/// An estimate can be unavailable, or the slicer can refuse this particular file.
public enum EstimateOutcome: Sendable, Equatable {
    case estimate(PrintEstimate)
    /// Bambu Studio refused to slice this model: its words, verbatim.
    case refused(String)
    /// Any other failure, with the companion's words when available.
    case unavailable(String)

    public init(error: Error) {
        let remote = error as? ControlRemoteError
        let trimmed = remote?.message.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let words = trimmed.isEmpty ? nil : trimmed
        if remote?.code == "slicer-error", let words { self = .refused(words) }
        else { self = .unavailable(words ?? "Counterpart couldn’t get a preview from the printer service. Try again.") }
    }
    /// A refusal specifically blocks this slice. The sheet also waits for a successful preview before sending.
    public var holdsPrint: Bool { if case .refused = self { return true } else { return false } }
}

/// Files held in this Mac's project folder, as reported over the local control socket.
public extension Project {
    /// The pass that wrote these notes, never the date of a later print, rename or printer change.
    var designNotesDate: Date? {
        guard let current else { return nil }
        // Two designs can say the same: the one on the page is the one its notes are of.
        let version = versions?.last {
            Project.sameDesign($0.id, current.designId) != false && $0.result.summary == current.summary && $0.result.changes == current.changes
        }
        let pass = passes.last {
            $0.status == "done" && $0.trigger != "locate" && $0.endedAtMs != nil
                && current.summary?.isEmpty == false && $0.summary == current.summary
        }
        guard let stamp = version?.sealedAtMs ?? pass?.endedAtMs, stamp.isFinite, stamp > 0 else { return nil }
        return Date(timeIntervalSince1970: stamp / 1_000)
    }

    /// A file named by the companion, kept inside the project's folder.
    func file(_ relative: String) -> URL? {
        let parts = relative.split(separator: "/", omittingEmptySubsequences: false)
        guard let directory, directory.hasPrefix("/"), !relative.isEmpty, !relative.hasPrefix("/"),
              !parts.contains(where: { $0 == ".." || $0 == "." || $0.isEmpty }) else { return nil }
        return URL(fileURLWithPath: directory, isDirectory: true).appendingPathComponent(relative)
    }
    /// The project's folder on this Mac.
    var folderURL: URL? { directory.flatMap { $0.hasPrefix("/") ? URL(fileURLWithPath: $0, isDirectory: true) : nil } }
    /// The current model: exactly what will print (an STL, or a multi-part model's 3MF).
    var modelURL: URL? { current.flatMap { file($0.model) } }
    /// The current model as one STL: the model itself, or the merged mesh saved beside a multi-colour 3MF.
    /// Nil when there is neither (a published 3MF).
    var mergedMeshURL: URL? {
        guard let url = modelURL else { return nil }
        if url.pathExtension.lowercased() == "stl" { return url }
        return file("current/model.stl").flatMap { FileManager.default.fileExists(atPath: $0.path) ? $0 : nil }
    }
    var renderURLs: [URL] { current?.renders.compactMap(file) ?? [] }
    var photoURLs: [URL] { photos.compactMap { file("photos/\($0)") } }
    var captureURLs: [URL] { (capture ?? []).compactMap { file("capture/\($0)") } }
    /// The project's picture everywhere on the Mac and in CloudKit (the phone's notifications and Live Activity): the
    /// object alone on the stage (CounterpartKit `picturePath`), never a photo with its room.
    var thumbnailURL: URL? {
        picture.flatMap(file) ?? (selectedPlate?.thumbnail ?? plates?.first?.thumbnail).flatMap(file) ?? renderURLs.first
    }
    /// The Ask's picture, with `ask.region` to highlight on it.
    var askPhotoURL: URL? { ask?.photo.flatMap(file) }
    /// A file the companion names relative to this project's folder (an event's `frame`).
    func projectFile(_ relative: String) -> URL? { file(relative) }
    /// The scan as it arrived (a USDZ under scan/), shown until there is a model.
    var scanURL: URL? { scan.flatMap { file("scan/\($0)") } }
}

public extension ControlClient {
    /// Read one by one, so an object this app can't read never hides the rest of the list.
    private struct ObjectReply: Decodable { let object: Project }
    private struct PassActivityReply: Decodable { let activity: [Project.Activity] }

    func printers() async throws -> PrinterCatalog { try await call("objects.printers") }
    /// The printer for projects without their own (`capabilities.defaultPrinter`). Returns the printers as `printers()`
    /// does; no project's own printer changes.
    func setDefaultPrinter(_ destinationId: String) async throws -> PrinterCatalog {
        try await call("printers.setDefault", ["destinationId": .string(destinationId)])
    }
    func filaments(_ id: String) async throws -> LoadedSpools { try await call("objects.filaments", ["id": .string(id)]) }
    /// A multi-part model's filaments, the loaded spools, and the suggested spool for each colour.
    func colourMapping(_ id: String) async throws -> ColourMapping {
        try await call("objects.colourMapping", ["id":.string(id)])
    }
    func selectPrinter(_ id: String, destinationId: String) async throws -> Project {
        let result: ObjectReply = try await call("objects.selectPrinter", ["id": .string(id), "destinationId": .string(destinationId)])
        return result.object
    }
    /// Every object on this Mac, newest first. Refused with `unavailable` when objects aren't set up here.
    func objects() async throws -> [Project] {
        let result: ProjectList.Reply = try await call("objects.list")
        return try ProjectList(result, against: nil).projects
    }
    /// Older companions only report projects. A busy answer also covers work without a project.
    func workBeforeUpdate() async throws -> (projects: [Project], busy: Bool?) {
        let result: ProjectList.Reply = try await call("objects.list")
        return (result.objects.compactMap(\.project), result.updateBusy)
    }
    private struct RestartReply: Decodable { let ready: Bool }
    /// Called only after an idle list. Check again and briefly reserve printer admission for the relaunch.
    func prepareUpdate() async throws -> Bool {
        let result: RestartReply = try await call("app.prepareUpdate")
        return result.ready
    }
    func object(_ id: String) async throws -> Project {
        let result: ObjectReply = try await call("objects.get", ["id": .string(id)]); return result.object
    }
    func passActivity(_ id: String, index: Int) async throws -> [Project.Activity] {
        let result: PassActivityReply = try await call("objects.passActivity", ["id": .string(id), "index": .number(Double(index))])
        return result.activity
    }
    /// Starts the touch-up again, after one that failed without a model.
    func startObject(_ id: String, reasoningEffort: String? = nil) async throws -> Project {
        var params: [String: JSONValue] = ["id": .string(id)]
        if let reasoningEffort, !reasoningEffort.isEmpty { params["reasoningEffort"] = .string(reasoningEffort) }
        let result: ObjectReply = try await call("objects.start", params); return result.object
    }
    func startIncompleteCapture(_ id: String, capture: Project.IncompleteCapture) async throws -> Project {
        guard capture.enough, capture.canStart else { throw ControlClientError.invalidResponse }
        var expected: [String: JSONValue] = ["received": .number(Double(capture.received)), "total": .number(Double(capture.total))]
        if let run = capture.run { expected["run"] = .string(run) }
        let result: ObjectReply = try await call("objects.start", [
            "id": .string(id), "allowIncompleteCapture": .bool(true), "expectedCapture": .object(expected)
        ])
        return result.object
    }
    /// Cancels an active or queued design/cleanup pass (`objects.cancelPass`).
    func cancelPass(_ id: String) async throws -> Project {
        let result: ObjectReply = try await call("objects.cancelPass", ["id": .string(id)]); return result.object
    }
    /// Sends a correction back to the touch-up; the object returns to touching up. `photos` are absolute paths on
    /// this Mac, sent only to a companion with `objectsCreate` (it copies them into the project).
    /// `messageId` (this note's own id) only to a companion with `messageIds`; an older one refuses the field.
    func correctObject(_ id: String, note: String, photos: [String] = [], photoNames: [String]? = nil, messageId: String? = nil, reasoningEffort: String? = nil) async throws -> Project {
        var params: [String: JSONValue] = ["id": .string(id), "note": .string(note)]
        if let messageId { params["messageId"] = .string(messageId) }
        if !photos.isEmpty { params["photos"] = .array(photos.map(JSONValue.string)) }
        if let photoNames { params["photoNames"] = .array(photoNames.map(JSONValue.string)) }
        if let reasoningEffort, !reasoningEffort.isEmpty { params["reasoningEffort"] = .string(reasoningEffort) }
        let client = try ControlClient(socketPath: socketPath, timeout: max(timeout, Self.timeout(for: "objects.correct")))
        let result: ObjectReply = try await client.call("objects.correct", params); return result.object
    }
    /// A new project started on this Mac (`capabilities.objectsCreate`). Files follow with `addFile`, then `startObject`.
    /// `kind` (`fit` or `copy`) only to a companion with `structuredPasses`; an older one refuses the field.
    func createObject(instructions: String?, kind: String? = nil, destinationId: String? = nil) async throws -> Project {
        var params: [String: JSONValue] = [:]
        if let instructions, !instructions.isEmpty { params["instructions"] = .string(instructions) }
        if let kind { params["kind"] = .string(kind) }
        if let destinationId = destinationId?.trimmingCharacters(in: .whitespacesAndNewlines), !destinationId.isEmpty {
            params["destinationId"] = .string(destinationId)
        }
        let result: ObjectReply = try await call("objects.create", params); return result.object
    }
    /// Copies a file on this Mac into the project: `photos` (JPEG, HEIC, PNG) or `scan` (STL, 3MF, USDZ).
    func addFile(_ id: String, kind: String, path: String, forMessage: Bool = false) async throws -> Project {
        var params: [String: JSONValue] = ["id": .string(id), "kind": .string(kind), "path": .string(path)]
        if forMessage { params["forMessage"] = .bool(true) }
        let result: ObjectReply = try await call("objects.addFile", params)
        return result.object
    }
    /// The companion may sanitize or disambiguate a local filename. Only its receipt identifies this upload.
    func addPhotoFile(_ id: String, path: String, forMessage: Bool = false) async throws -> String {
        struct Receipt: Decodable { let photoName: String? }
        var params: [String: JSONValue] = ["id": .string(id), "kind": .string("photos"), "path": .string(path)]
        if forMessage { params["forMessage"] = .bool(true) }
        let receipt: Receipt = try await call("objects.addFile", params)
        guard let name = receipt.photoName, !name.isEmpty else {
            throw ControlRemoteError(code: "not-supported", message: "Update Counterpart on your Mac to answer with these photos.")
        }
        return name
    }
    func answerCloseup(_ id: String, bestGuess: Bool, photoNames: [String] = []) async throws -> Project {
        let result: ObjectReply = try await call("objects.answerCloseup", ["id": .string(id), "bestGuess": .bool(bestGuess), "photoNames": .array(photoNames.map(JSONValue.string))]); return result.object
    }
    /// A size question's numbers (`AskSizesForm.answer`): the sizes it listed, accepted as asked or measured.
    func answerSizes(_ id: String, sizes: [AskSizesForm.Answer]) async throws -> Project {
        let result: ObjectReply = try await call("objects.answerCloseup", Self.sizesParams(id, sizes)); return result.object
    }
    /// The numbers, and `measured`: the ids the person typed or edited (contracts `SizesAnswerSchema`, #622).
    static func sizesParams(_ id: String, _ sizes: [AskSizesForm.Answer]) -> [String: JSONValue] {
        ["id": .string(id), "bestGuess": .bool(false), "sizes": .array(sizes.map { .object(["id": .string($0.id), "mm": .number($0.mm)]) }),
         "measured": .array(sizes.filter(\.measured).map { .string($0.id) })]
    }
    /// Prints the current model. `checked` only after an
    /// uncertain print, once the user has looked at the printer. Like every mutation, a deadline after
    /// sending has an unknown outcome: read the object again, never resend.
    func printObject(_ id: String, checked: Bool = false) async throws -> Project {
        var params: [String: JSONValue] = ["id": .string(id)]
        if checked { params["checked"] = .bool(true) }
        let result: ObjectReply = try await call("objects.print", params); return result.object
    }
    func printObject(_ id: String, checked: Bool, filament: PrinterFilament) async throws -> Project {
        let result: ObjectReply = try await call("objects.print", ["id":.string(id), "checked":.bool(checked), "filament": Self.value(filament)])
        return result.object
    }
    /// Prints a multi-part model with the spool chosen for each of its filaments, in filament order.
    /// `expectedDestinationId` is the printer the preview was made for (`PrintEstimate.destinationId`): the companion refuses
    /// to print anywhere else. Only for one with `capabilities.defaultPrinter`; an older one refuses the field.
    func printObject(_ id: String, checked: Bool, settings: PrintSettings, filaments: [PrinterFilament], modelVersion: String? = nil, expectedPlate: String? = nil,
                     expectedDestinationId: String? = nil) async throws -> Project {
        var params = settings.params
        // As the settings send does: Standard is a choice too, never the saved default in disguise.
        params["quality"] = .string(settings.quality.rawValue); params["strength"] = .string(settings.strength.rawValue)
        params["id"] = .string(id)
        if checked {
            params["checked"] = .bool(true)
            if let check = settings.printCheckId { params["printCheckId"] = .string(check) }
        }
        params["filaments"] = .array(filaments.map(Self.value))
        if let expectedPlate { params["expectedPlate"] = .string(expectedPlate) }
        if let expectedDestinationId { params["expectedDestinationId"] = .string(expectedDestinationId) }
        if let modelVersion { params["filamentsModelVersion"] = .string(modelVersion) }
        let result: ObjectReply = try await call("objects.print", params)
        return result.object
    }
    /// The chosen spool for Estimate and Print. No `manualFeedNote` or `opacity` key for one that has none: an older companion refuses unknown keys.
    fileprivate static func value(_ filament: PrinterFilament) -> JSONValue {
        var tray: [String: JSONValue] = ["slot":.number(Double(filament.slot)), "colour":.string(filament.colour),
            "material":.string(filament.material), "name":.string(filament.name), "filamentId":.string(filament.filamentId), "destinationId":.string(filament.destinationId)]
        if let opacity = filament.opacity { tray["opacity"] = .string(opacity.rawValue) }
        if let note = filament.manualFeedNote { tray["manualFeedNote"] = .string(note) }
        return .object(tray)
    }
    /// Prints with the sheet's settings (`capabilities.printSettings`). A deadline after sending has an unknown outcome.
    func printObject(_ id: String, checked: Bool, settings: PrintSettings, overrideDefaults: Bool = false, expectedPlate: String? = nil,
                     expectedDestinationId: String? = nil) async throws -> Project {
        var params = settings.params
        if let expectedPlate { params["expectedPlate"] = .string(expectedPlate) }
        if let expectedDestinationId { params["expectedDestinationId"] = .string(expectedDestinationId) }
        if overrideDefaults { params["quality"] = .string(settings.quality.rawValue); params["strength"] = .string(settings.strength.rawValue) }
        params["id"] = .string(id)
        if checked {
            params["checked"] = .bool(true)
            if let check = settings.printCheckId { params["printCheckId"] = .string(check) }
        }
        let result: ObjectReply = try await call("objects.print", params)
        return result.object
    }
    /// Slices the current model as a Print with these settings would, without printing. Up to 180 s.
    /// It takes every choice Print takes (the colour, library profile and layer pauses too): its sliced file is the one Print sends.
    func estimate(_ id: String, destinationId: String?, quality: PrintSettings.Quality, strength: PrintSettings.Strength, copies: Int? = nil,
                  filaments: [PrinterFilament] = [], modelVersion: String? = nil, colour: PrintSettings.Colour? = nil, pauseBeforeLayers: [Int] = [],
                  libraryFilamentId: String? = nil, libraryFilamentIds: [String?]? = nil, clientId: String? = nil) async throws -> PrintEstimate {
        var params = PrintSettings(colour: colour, pauseBeforeLayers: pauseBeforeLayers,
                                   libraryFilamentId: filaments.isEmpty ? libraryFilamentId : nil,
                                   libraryFilamentIds: filaments.isEmpty ? nil : libraryFilamentIds).params
        params["id"] = .string(id); params["quality"] = .string(quality.rawValue); params["strength"] = .string(strength.rawValue)
        if let destinationId { params["destinationId"] = .string(destinationId) }
        if let copies { params["copies"] = .number(Double(copies)) }
        if !filaments.isEmpty { params["filaments"] = .array(filaments.map(Self.value)) }
        if let modelVersion { params["filamentsModelVersion"] = .string(modelVersion) }
        if let clientId { params["clientId"] = .string(clientId) }
        return try await call("objects.estimate", params)
    }
    public enum CachedEstimateResult: Sendable {
        case hit(PrintEstimate)
        case running
        case miss
    }

    /// Checks whether the companion already has a verified sliced artifact (or an in-flight slice) for these exact
    /// settings without ever invoking the slicer. Returns `.miss` against an older companion; throws on transient errors
    /// so callers can retry.
    func cachedEstimate(_ id: String, destinationId: String?, quality: PrintSettings.Quality, strength: PrintSettings.Strength, copies: Int? = nil,
                        filaments: [PrinterFilament] = [], modelVersion: String? = nil, colour: PrintSettings.Colour? = nil, pauseBeforeLayers: [Int] = [],
                        libraryFilamentId: String? = nil, libraryFilamentIds: [String?]? = nil, clientId: String? = nil) async throws -> CachedEstimateResult {
        struct Reply: Decodable { let status: String?; let estimate: PrintEstimate? }
        var params = PrintSettings(colour: colour, pauseBeforeLayers: pauseBeforeLayers,
                                   libraryFilamentId: filaments.isEmpty ? libraryFilamentId : nil,
                                   libraryFilamentIds: filaments.isEmpty ? nil : libraryFilamentIds).params
        params["id"] = .string(id); params["quality"] = .string(quality.rawValue); params["strength"] = .string(strength.rawValue)
        if let destinationId { params["destinationId"] = .string(destinationId) }
        if let copies { params["copies"] = .number(Double(copies)) }
        if !filaments.isEmpty { params["filaments"] = .array(filaments.map(Self.value)) }
        if let modelVersion { params["filamentsModelVersion"] = .string(modelVersion) }
        if let clientId { params["clientId"] = .string(clientId) }
        do {
            let reply: Reply = try await call("objects.cachedEstimate", params)
            if reply.status == "running" { return .running }
            if let estimate = reply.estimate { return .hit(estimate) }
            return .miss
        } catch let error as ControlRemoteError where error.code == "unknown-method" || error.code == "not-found" {
            return .miss
        }
    }
    /// Pause, resume or cancel this project's print (`capabilities.printControl`).
    func controlPrint(_ id: String, _ action: PrintControl) async throws -> Project {
        let result: ObjectReply = try await call(action.method, ["id": .string(id)]); return result.object
    }
    /// Copies the current model and project preferences, leaving the source and its print history alone.
    func duplicateObject(_ id: String) async throws -> Project {
        let result: ObjectReply = try await call("objects.duplicate", ["id": .string(id)])
        return result.object
    }
    /// Creates a separate project for the selected models. The usual print sheet previews and prints it.
    func makePlate(destinationId: String, items: [PlateLayoutItem]) async throws -> Project {
        let result: ObjectReply = try await call("objects.makePlate", [
            "destinationId": .string(destinationId),
            "items": .array(items.map { .object(["id": .string($0.id), "updatedAtMs": .number($0.updatedAtMs),
                                                "filament": .number(Double($0.filament))]) }),
        ])
        return result.object
    }
    /// Make something else from this project's scan (design §3.3): a new project of `kind` with these words, seeded on
    /// this Mac with a copy of the scan, its photos and checked sizes. `objects.makeFromScan`.
    /// A fit carries `fit` (how its exact size is settled), as the iPhone's request does (`CompanionClient.makeFromScanBody`).
    func makeFromScanObject(_ id: String, kind: String, instructions: String, fit: ProjectFit? = nil, destinationId: String? = nil, photos: [String] = [], reasoningEffort: String? = nil) async throws -> Project {
        let result: ObjectReply = try await call("objects.makeFromScan", Self.makeFromScanParameters(id, kind: kind, instructions: instructions, fit: fit, destinationId: destinationId, photos: photos, reasoningEffort: reasoningEffort))
        return result.object
    }
    /// `objects.makeFromScan`'s parameters: `fit` only with a fit's words, like the iPhone's body.
    static func makeFromScanParameters(_ id: String, kind: String, instructions: String, fit: ProjectFit?, destinationId: String? = nil, photos: [String] = [], reasoningEffort: String? = nil) -> [String: JSONValue] {
        var parameters: [String: JSONValue] = ["id": .string(id), "kind": .string(kind == "fit" ? "fit" : "copy")]
        let words = instructions.trimmingCharacters(in: .whitespacesAndNewlines)
        if !words.isEmpty { parameters["instructions"] = .string(words) }
        if let fit, kind == "fit", !words.isEmpty {
            var value: [String: JSONValue] = ["sizeSource": .string(fit.sizeSource.rawValue)]
            if fit.sizeSource == .measured {
                value["measured"] = .array(fit.measured.map { .object(["id": .string($0.id), "label": .string($0.label), "mm": .number($0.mm)]) })
            }
            parameters["fit"] = .object(value)
        }
        if let destinationId = destinationId?.trimmingCharacters(in: .whitespacesAndNewlines), !destinationId.isEmpty {
            parameters["destinationId"] = .string(destinationId)
        }
        if !photos.isEmpty {
            parameters["photos"] = .array(photos.map { .string($0) })
        }
        if let reasoningEffort, !reasoningEffort.isEmpty {
            parameters["reasoningEffort"] = .string(reasoningEffort)
        }
        return parameters
    }
    /// A short pass that reports where the scanned object sits in the finished part, changing nothing (docs/protocols/seats.md).
    func locateObject(_ id: String, versionId: String? = nil, refresh: Bool = false) async throws -> Project {
        var params: [String: JSONValue] = ["id": .string(id)]
        if let versionId { params["versionId"] = .string(versionId) }
        if refresh { params["refresh"] = .bool(true) }
        let result: ObjectReply = try await call("objects.locate", params)
        return result.object
    }
    /// Removes the object and its folder from this Mac. Refused (`conflict`) while it is printing.
    func deleteObject(_ id: String) async throws {
        struct Deleted: Decodable { let deleted: Bool }
        let result: Deleted = try await call("objects.delete", ["id": .string(id)])
        guard result.deleted else { throw ControlRemoteError(code: "conflict", message: "") }
    }
    func answerPrintConfirmation(_ id: String, confirmationId: String, answer: PrintConfirmationAnswer) async throws -> Project {
        var value: [String: JSONValue] = ["action": .string(answer.action.rawValue)]
        if let content = answer.content {
            // CounterpartKit's values, as this client's JSON: a string, number or bool per field.
            value["content"] = try JSONDecoder().decode(JSONValue.self, from: JSONEncoder().encode(content))
        }
        let result: ObjectReply = try await call("objects.answerPrintConfirmation", [
            "id": .string(id), "confirmationId": .string(confirmationId), "answer": .object(value)
        ])
        return result.object
    }
}

/// `printers.updateMcp`: the companion updates an MCP install in its own way and reports progress as `mcp.update.*`
/// events.
public struct McpUpdate: Decodable, Sendable, Equatable {
    /// `started`, `waiting` (until Counterpart's own send, slice or design on it finishes), `current` (already the latest) or `unresolved` (it couldn't
    /// tell how this copy is installed; `found` says what it saw, and a fresh copy can be installed instead).
    public let state: String
    public let mcpId: String
    public let fromVersion: String?
    public let toVersion: String?
    public let found: String?
    public init(state: String, mcpId: String, fromVersion: String? = nil, toVersion: String? = nil, found: String? = nil) {
        self.state = state; self.mcpId = mcpId; self.fromVersion = fromVersion; self.toVersion = toVersion; self.found = found
    }
}

public extension ControlClient {
    /// Asks the companion to update one MCP install; `fresh` installs the app's own copy instead.
    func updateMcp(_ mcpId: String, fresh: Bool = false) async throws -> McpUpdate {
        struct Reply: Decodable { let update: McpUpdate }
        var params: [String: JSONValue] = ["mcpId": .string(mcpId)]
        if fresh { params["fresh"] = .bool(true) }
        let reply: Reply = try await call("printers.updateMcp", params)
        return reply.update
    }
}

/// `printers.route`: how a destination's printer MCP reaches the printer. The MCP keeps this setting
/// (bambu-printer-mcp `counterpart_print_route`); Counterpart only shows and changes it.
public struct PrintRoute: Decodable, Sendable, Equatable {
    /// One connection as the MCP describes it: its own label, whether it can be chosen and what controls do on it.
    public struct Option: Decodable, Sendable, Equatable {
        public let id: String
        public let label: String
        public let available: Bool
        public let canSetUp: Bool?
        public let reason: String?
        public let controls: String?
        public var offersSetUp: Bool { !available && canSetUp == true }
        public init(id: String, label: String, available: Bool, canSetUp: Bool? = nil, reason: String? = nil, controls: String? = nil) {
            self.id = id; self.label = label; self.available = available; self.canSetUp = canSetUp; self.reason = reason; self.controls = controls
        }
    }
    /// `lan` (the local network), `cloud` (Bambu Cloud), `developer` (LAN Only + Developer Mode), or a newer id.
    public let route: String
    /// The MCP's connection mode and type, for example `bambu_network` / `lan`.
    public let mode: String
    public let type: String
    public let choices: [String]
    /// Every connection with the MCP's own words; nil from an MCP that only reports `choices`.
    public let options: [Option]?
    /// The config file the MCP saved it to; nil when it has none to update.
    public let savedTo: String?
    public init(route: String, mode: String, type: String, choices: [String], options: [Option]? = nil, savedTo: String? = nil) {
        self.route = route; self.mode = mode; self.type = type; self.choices = choices; self.options = options; self.savedTo = savedTo
    }
}

public extension ControlClient {
    /// Reads, or with `route` changes (optionally setting it up first), the destination MCP's print route. Nil when that MCP has no route choice.
    func printRoute(_ destinationId: String, route: String? = nil, setup: Bool = false) async throws -> PrintRoute? {
        struct Reply: Decodable { let route: PrintRoute? }
        var params: [String: JSONValue] = ["destinationId": .string(destinationId)]
        if let route { params["route"] = .string(route) }
        if setup { params["setup"] = .bool(true) }
        let reply: Reply = try await call("printers.route", params)
        return reply.route
    }
}

public enum PrintControl: String, Sendable { case pause, resume, cancel
    public var method: String { "objects.\(rawValue)Print" }
}

public extension ControlClient {
    /// How long to wait for a method's reply: the companion's own deadline for it (local-control.md "Deadlines") plus
    /// time for the reply to arrive. `events.wait` sets its own from `timeoutMs`.
    static func timeout(for method: String) -> TimeInterval {
        switch method {
        case "filaments.lab": return 255
        case "filaments.identify": return 130
        case "objects.estimate": return 640 // it slices: 630 s on the companion
        case "objects.cachedEstimate", "objects.print": return 140 // receipt verification + MCP cold start: 135 s on the companion
        case "objects.makePlate": return 190 // load, place and verify the selected models: 180 s on the companion
        case "objects.addFile": return 130 // 120 s on the companion: a model file up to 64 MB is read, hashed and kept
        case "objects.pausePrint", "objects.resumePrint", "objects.cancelPrint": return 740 // 730 s on the companion: the printer's question may stay open 10 min
        case "printers.filaments", "printers.setSlot", "filaments.presets", "filaments.import": return 130 // 120 s on the companion: may cold-start the printer MCP
        case "objects.filaments", "objects.colourMapping": return 100 // 90 s on the companion: MCP connect + model plates
        case "objects.selectPlate": return 85 // 75 s on the companion: modelPlates is bounded to 60 s
        case "objects.makeFromScan": return 70 // 60 s on the companion: copies scan + photos
        case "printers.route", "printers.setDefault", "objects.correct": return 35 // 25 s on the companion
        case "objects.camera", "printers.camera": return 30 // 25 s on the companion: camera cap + snapshot
        case "printers.mcps": return 15 // it looks for copies in the home folder
        case "diagnostics.bundle": return 55 // 45 s on the companion: it may start each printer's MCP to ask for its own bundle
        case "printers.updateMcp", "printers.installMcp", "printers.discover": return 25 // 15 s on the companion (npm lookup 7 s; discovery about 4 s)
        case "printers.check": return 70 // 60 s on the companion: it starts the MCP, then reads status and the camera
        case "printers.obtain": return 70 // 60 s on the companion: it starts the MCP, or waits about 20 s for the person's answer
        case "printers.add", "printers.remove", "printers.chooseMcp", "printers.completeSettings": return 40 // 30 s on the companion
        default: return 30
        }
    }
}


public struct PrinterDestination: Decodable, Sendable, Identifiable, Equatable {
    public let id: String
    /// Other catalog IDs the companion resolves to this printer, including recorded print destinations.
    public let aliases: [String]?
    public let name: String
    public let backend: String
    public let model: String?
    public let address: String?
    public let source: String
    /// `ready`, `monitoring`, `busy`, `offline` or `unknown`, once the companion's printer sessions report it.
    public let state: String?
    public let printAdvisory: CounterpartKit.PrintAdvisory?
    /// Which client config it came from: `printer-handoff`, `claude-code`, `claude-desktop`, `cursor`, `codemode`, `codex`.
    public let origin: String?
    public let capabilities: PrinterCapabilities?
    public var isMonitoring: Bool { state == "monitoring" || capabilities?.statusOnly == true }
    public var isOffline: Bool { state == "offline" }
    public var canPreparePrint: Bool { !isOffline && !isMonitoring }
    /// An idle monitor cannot accept a print. Live busy and offline states still matter.
    public var displayState: String? { isMonitoring && state == "ready" ? "monitoring" : state }
    /// The MCP install this printer uses, shared by its printers (`printers.updateMcp`).
    public let mcpId: String?
    /// The MCP its prints go through, as people know it, from the companion (absent before Nov 8).
    public let mcpLabel: String?
    /// The same printer reached through both MCPs: the profile for each, the one in use first (`printers.chooseMcp`).
    public let mcps: [McpChoice]?
    /// A printer added in Counterpart: the folder its MCP runs in (its `.env` holds the settings).
    public let folder: String?
    /// Its `.env` lacks settings its MCP needs: their names, and what Complete Settings adds (only the model).
    public let incomplete: Incomplete?
    public struct Incomplete: Decodable, Sendable, Equatable {
        public let missing: [String]
        public let fill: [String: String]
        /// The variable its MCP reads the model from (its kind's `model` field), by the companion.
        public let modelSetting: String?
        /// Complete Settings also copies another MCP's authenticated route for this printer (lines in `fill`).
        public let route: Bool?
        public init(missing: [String], fill: [String: String] = [:], modelSetting: String? = nil, route: Bool? = nil) {
            self.missing = missing; self.fill = fill; self.modelSetting = modelSetting; self.route = route
        }
        /// Its MCP needs a model nobody could tell: Settings asks.
        public var needsModel: Bool { modelSetting.map { missing.contains($0) && fill[$0] == nil } ?? false }
    }
    public struct McpChoice: Decodable, Sendable, Equatable {
        public let backend: String
        public let destinationId: String
        /// The install that MCP's profile runs, its name as people know it, and its versions, so the MCP prints don't
        /// go through still has its own Settings row and Update. Absent from a companion before Nov 7.
        public let mcpId: String?
        public let label: String?
        public let version: String?
        public let latestVersion: String?
        public init(backend: String, destinationId: String, mcpId: String? = nil, label: String? = nil, version: String? = nil, latestVersion: String? = nil) {
            self.backend = backend; self.destinationId = destinationId; self.mcpId = mcpId; self.label = label; self.version = version; self.latestVersion = latestVersion
        }
    }
    /// The MCP that reaches this printer, as people know it.
    public var mcpName: String {
        switch backend {
        case "bambu", "bambu-printer-mcp": return "bambu-printer-mcp"
        default: return "mcp-3D-printer-server"
        }
    }
    private enum CodingKeys: String, CodingKey { case id, aliases, name, backend, model, address, source, state, printAdvisory, origin, capabilities, mcpId, mcpLabel, mcps, folder, incomplete }
    public init(id: String, name: String, backend: String, model: String? = nil, address: String? = nil, source: String = "mcp-profile",
                state: String? = nil, origin: String? = nil, capabilities: PrinterCapabilities? = nil, mcpId: String? = nil,
                mcps: [McpChoice]? = nil, folder: String? = nil, incomplete: Incomplete? = nil, aliases: [String]? = nil, mcpLabel: String? = nil,
                printAdvisory: CounterpartKit.PrintAdvisory? = nil) {
        self.printAdvisory = printAdvisory
        self.mcpLabel = mcpLabel
        self.id = id; self.name = name; self.backend = backend; self.model = model; self.address = address; self.source = source
        self.state = state; self.origin = origin; self.capabilities = capabilities; self.mcpId = mcpId; self.mcps = mcps; self.folder = folder
        self.incomplete = incomplete
        self.aliases = aliases
    }
    public init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        id = try values.decode(String.self, forKey: .id)
        aliases = try values.decodeIfPresent([String].self, forKey: .aliases)
        name = try values.decode(String.self, forKey: .name)
        backend = try values.decode(String.self, forKey: .backend)
        model = try values.decodeIfPresent(String.self, forKey: .model)
        address = try values.decodeIfPresent(String.self, forKey: .address)
        source = try values.decodeIfPresent(String.self, forKey: .source) ?? "mcp-profile"
        state = try? values.decodeIfPresent(String.self, forKey: .state)
        printAdvisory = try? values.decodeIfPresent(CounterpartKit.PrintAdvisory.self, forKey: .printAdvisory)
        origin = try? values.decodeIfPresent(String.self, forKey: .origin)
        capabilities = try? values.decodeIfPresent(PrinterCapabilities.self, forKey: .capabilities)
        mcpId = try? values.decodeIfPresent(String.self, forKey: .mcpId)
        mcpLabel = try? values.decodeIfPresent(String.self, forKey: .mcpLabel)
        mcps = try? values.decodeIfPresent([McpChoice].self, forKey: .mcps)
        folder = try? values.decodeIfPresent(String.self, forKey: .folder)
        incomplete = try? values.decodeIfPresent(Incomplete.self, forKey: .incomplete)
    }
}

/// What a printer's installed MCP can do, read by the companion from its tool list.
public struct PrinterCapabilities: Decodable, Sendable, Equatable {
    public struct Update: Decodable, Sendable, Equatable {
        public let message: String
        public let package: String
        public let command: [String]?
        /// The newest published version (`npm view`, daily and when Settings opens), once the companion checks it.
        public let latestVersion: String?
        public init(message: String, package: String, command: [String]?, latestVersion: String? = nil) {
            self.message = message; self.package = package; self.command = command; self.latestVersion = latestVersion
        }
    }
    /// The installed MCP's own name and version, from its `initialize` reply.
    public struct Server: Decodable, Sendable, Equatable {
        public let name: String; public let version: String
        public init(name: String, version: String) { self.name = name; self.version = version }
    }
    public let server: Server?
    public let progress: Bool
    public let layers: Bool?
    /// `bambu-tcp`, `rtsp`, `http-snapshot` or `none`.
    public let camera: String
    /// `ams`, `single` or `none`.
    public let filaments: String
    public let pause: Bool, resume: Bool, cancel: Bool
    public let quality: Bool, strength: Bool
    public let multiColour: Bool?
    /// The printer service can lay out different projects on one plate.
    public var plateLayout: Bool? = nil
    public var plateFilamentLimit: Int? = nil
    public var filamentPresets: Bool? = nil
    public var customFilaments: Bool? = nil
    /// This printer's MCP can put several on the plate (`slice_stl` `repetitions`, KAN-214 PR 8b).
    public let copies: Bool?
    /// slice_stl takes pause_at_layers: the print sheet offers Pause before a layer.
    public var layerPauses: Bool? = nil
    public var statusOnly: Bool? = nil
    public let materialChoice: Bool?
    public let missing: [String]?
    public let update: Update?
    public init(server: Server? = nil, progress: Bool = true, layers: Bool? = nil, camera: String = "none", filaments: String = "none",
                pause: Bool = false, resume: Bool = false, cancel: Bool = false, quality: Bool = false, strength: Bool = false,
                multiColour: Bool? = nil, copies: Bool? = nil, materialChoice: Bool? = nil, missing: [String]? = nil, update: Update? = nil) {
        self.server = server; self.progress = progress; self.layers = layers; self.camera = camera; self.filaments = filaments
        self.pause = pause; self.resume = resume; self.cancel = cancel; self.quality = quality; self.strength = strength
        self.multiColour = multiColour; self.copies = copies; self.materialChoice = materialChoice; self.missing = missing; self.update = update
    }
}
public struct PrinterCatalog: Decodable, Sendable, Equatable {
    public let destinations: [PrinterDestination]
    public let defaultDestinationId: String
    public init(destinations: [PrinterDestination], defaultDestinationId: String) {
        self.destinations = destinations; self.defaultDestinationId = defaultDestinationId
    }
    /// Resolve only identities supplied by the companion; names and models do not establish identity.
    public func destination(for id: String) -> PrinterDestination? {
        destinations.first { $0.id == id } ?? destinations.first { $0.aliases?.contains(id) == true }
    }
    /// The printer a saved id stands for now, as the print sheet resolves it: itself, a recorded alias, or the printer it
    /// is listed under when the id is its id through its other MCP (review F2: matched exactly, a project's printer read
    /// as gone when it was only listed under the other MCP). Nil for no id or an id nothing lists; the caller falls back.
    public func resolved(_ id: String?) -> PrinterDestination? {
        guard let id else { return nil }
        return destination(for: id) ?? destinations.first { $0.mcps?.contains { $0.destinationId == id } == true }
    }
}

public extension PrintSettings {
    /// Print Another: the settings the last print was sent with, so a reprint is the same print. Standard, and the
    /// suggested colour, for what it didn't record.
    init(last: Project.Print?) {
        self.init(saved: last?.settings)
    }

    init(saved: CounterpartKit.PrintSettings?) {
        var colour: Colour?
        if case .object(let value)? = saved?.colour {
            if case .number(let slot)? = value["amsSlot"] { colour = .amsSlot(Int(slot)) }
            else if value["external"] == .bool(true) { colour = .external }
            else if case .string(let material)? = value["material"] { colour = .material(material) }
            else if value["auto"] == .bool(true) { colour = .auto }
        }
        self.init(quality: saved?.quality.flatMap(Quality.init(rawValue:)) ?? .standard,
                  strength: saved?.strength.flatMap(Strength.init(rawValue:)) ?? .standard, colour: colour, copies: saved?.copies)
    }

    /// A slot number saved before a spool change is not a selection. The MCP rechecks the identity.
    static func suggestedSlot(_ reported: [PrinterFilament], for printer: String?) -> Int? {
        let matches = reported.filter { $0.suggested == true && $0.destinationId == printer }
        return matches.count == 1 ? matches.first?.slot : nil
    }
}

public extension ControlClient {
    /// The code design engine's row: `cad.status` reads the printer MCP's cad_status; `cad.setup` starts its
    /// cad_setup (Take Out with `remove`) and returns at once, and the row follows its progress with `cad.status`.
    func codeEngine(_ action: CodeEngineStatus.Action = .status) async throws -> CodeEngineStatus? {
        struct Reply: Decodable { let cad: CodeEngineStatus }
        let reply: Reply = switch action {
        case .status: try await call("cad.status")
        case .setup: try await call("cad.setup")
        case .remove: try await call("cad.setup", ["remove": .bool(true)])
        }
        return reply.cad
    }
}

/// `printers.mcps`: one of the two printer MCPs, and whether this Mac has a copy of it (a printer's, the app's own,
/// or a folder of its own). One it hasn't is offered as Download.
public struct PrinterMcpPackage: Decodable, Sendable, Equatable, Identifiable {
    public struct Install: Decodable, Sendable, Equatable {
        /// `npx`, `global`, `app`, `checkout` or `folder`.
        public let kind: String
        public let path: String?
        public let version: String?
        public init(kind: String, path: String? = nil, version: String? = nil) { self.kind = kind; self.path = path; self.version = version }
    }
    public struct Usage: Decodable, Sendable, Equatable, Identifiable {
        public let destinationId: String
        /// The printer's catalog id: two profiles of one printer share it.
        public let printerId: String?
        public let printer: String
        public let mcpId: String
        public let kind: String
        public let path: String?
        public let version: String?
        public let canMove: Bool
        /// It runs Counterpart's own copy. A companion from before Nov 6 doesn't say; its `canMove` does.
        public let managed: Bool?
        /// The companion's sentence: which copy, its version, and whether it's older than Counterpart's.
        let sentence: String?
        public var id: String { destinationId }
        enum CodingKeys: String, CodingKey { case destinationId, printerId, printer, mcpId, kind, path, version, canMove, managed, sentence = "words" }
        public var words: String {
            if let sentence { return sentence }
            let place = path.map { " at " + ($0 as NSString).abbreviatingWithTildeInPath } ?? ""
            let location = managed ?? !canMove ? "Counterpart’s copy" : kind == "app" ? "Counterpart’s older copy" + place : "your copy" + place
            return "\(printer) uses \(location) (\(version ?? "version unknown"))."
        }
    }
    /// One Move to Counterpart's updated copy, named by its printers, MCP and the copy they leave. #775's companion adds
    /// `printers` (each once), `words` (the row's one line) and `reason` (why it isn't kept current, Q9).
    public struct Move: Decodable, Sendable, Equatable {
        public let mcpId: String; public let title: String
        public var printers: [String]? = nil; public var words: String? = nil; public var reason: String? = nil
        public init(mcpId: String, title: String, printers: [String]? = nil, words: String? = nil, reason: String? = nil) {
            self.mcpId = mcpId; self.title = title; self.printers = printers; self.words = words; self.reason = reason
        }
    }
    public let uses: [Usage]?
    /// #775: the printers that use it, each once; a newer version Update installs; npm said nothing is newer.
    public let usedBy: [String]?
    public let available: String?
    public let upToDate: Bool?
    public let canCheck: Bool?
    let listedMoves: [Move]?
    /// The Moves in the order their printers are listed (never by id), each titled so it reads apart from the others.
    public var moves: [Move] {
        if let listedMoves { return listedMoves }
        let uses = uses ?? []
        var seen = Set<String>()
        return uses.filter { $0.canMove && seen.insert($0.mcpId).inserted }.map { first in
            let printers = uses.filter { $0.mcpId == first.mcpId }.map(\.printer).reduce(into: [String]()) { if !$0.contains($1) { $0.append($1) } }
            let place = first.path.map { ($0 as NSString).abbreviatingWithTildeInPath }
            let from = first.kind == "app" ? "Counterpart’s older copy" + (place.map { " at " + $0 } ?? "") : place.map { "your copy at " + $0 } ?? "your copy"
            return Move(mcpId: first.mcpId, title: "Move \(printers.joined(separator: ", ")) (\(label), \(from)) to Counterpart’s updated copy")
        }
    }
    public let appCopy: Install?
    /// The npm package: `bambu-printer-mcp` or `mcp-3d-printer-server`.
    public let package: String
    /// As people know it: `mcp-3D-printer-server`.
    public let label: String
    public let description: String
    public let installed: Bool
    public let version: String?
    public let latestVersion: String?
    /// The id Download's `mcp.update.*` events carry.
    public let appMcpId: String
    public let installs: [Install]
    public var id: String { package }
    enum CodingKeys: String, CodingKey { case uses, appCopy, package, label, description, installed, version, latestVersion, appMcpId, installs, usedBy, available, upToDate, canCheck, listedMoves = "moves" }
    public init(package: String, label: String, description: String, installed: Bool, version: String? = nil, latestVersion: String? = nil,
                appMcpId: String, installs: [Install] = [], uses: [Usage]? = nil, appCopy: Install? = nil, moves: [Move]? = nil,
                usedBy: [String]? = nil, available: String? = nil, upToDate: Bool? = nil, canCheck: Bool? = nil) {
        self.package = package; self.label = label; self.description = description; self.installed = installed; self.version = version
        self.latestVersion = latestVersion; self.appMcpId = appMcpId; self.installs = installs; self.uses = uses; self.appCopy = appCopy
        self.listedMoves = moves; self.usedBy = usedBy; self.available = available; self.upToDate = upToDate; self.canCheck = canCheck
    }
}

/// Export Diagnostics' companion part (#799): its own redacted state and each printer MCP's own bundle, in the shape the
/// MCPs' `counterpart_diagnostics` uses. Names are relative paths; an MCP too old for it, or one that didn't answer, is a note.
public struct CompanionDiagnostics: Decodable, Sendable, Equatable {
    public struct File: Decodable, Sendable, Equatable {
        public let name: String
        public let content: String
        public let truncated: Bool
        public init(name: String, content: String, truncated: Bool) { self.name = name; self.content = content; self.truncated = truncated }
    }
    public let files: [File]
    public let notes: [String]
    public init(files: [File], notes: [String]) { self.files = files; self.notes = notes }
}

public extension ControlClient {
    /// `diagnostics.bundle`: what Export Diagnostics adds as its `companion/` folder.
    func diagnosticsBundle() async throws -> CompanionDiagnostics { try await call("diagnostics.bundle") }
}

/// Download's answer: already on this Mac, or the install it started (its progress comes as `mcp.update.*` events).
public enum McpInstallReply: Sendable {
    case installed
    case started(McpUpdate)
}

public extension ControlClient {
    /// Settings → Printers, Printer MCPs: both packages, always.
    func printerMcps() async throws -> [PrinterMcpPackage] { try await printerSetupState().packages }
    /// `printers.mcps` in full: the packages, and the choices Add printer… and Complete Settings offer.
    func printerSetupState(retry: Bool = false) async throws -> (packages: [PrinterMcpPackage], options: PrinterSetupOptions?) {
        struct Reply: Decodable { let packages: [PrinterMcpPackage]; let options: PrinterSetupOptions? }
        let reply: Reply = try await call("printers.mcps", retry ? ["retry": .bool(true)] : [:])
        return (reply.packages, reply.options)
    }

    /// Download: installs only `package`, into the app's own copy, when this Mac has no copy of it.
    func installPrinterMcp(_ package: String) async throws -> McpInstallReply {
        struct Reply: Decodable { let installed: Bool?; let update: McpUpdate? }
        let reply: Reply = try await call("printers.installMcp", ["package": .string(package)])
        if let update = reply.update { return .started(update) }
        return .installed
    }
}

/// Add printer…: what the sheet offers, from the printer MCPs (`printers.discover` `options`).
/// Add printer…'s types live in CounterpartKit (the phones use them too); these names keep the Mac's code as it was.
public typealias PrinterSetupOptions = CounterpartKit.PrinterSetupOptions
public typealias PrinterCandidate = CounterpartKit.PrinterCandidate
public typealias PrinterDiscovery = CounterpartKit.PrinterDiscovery
public typealias SlicerControls = CounterpartKit.SlicerControls
public typealias AddressField = CounterpartKit.AddressField
public typealias ObtainControl = CounterpartKit.ObtainControl
public typealias ObtainStep = CounterpartKit.ObtainStep
public typealias PrinterForm = CounterpartKit.PrinterForm
public typealias PrinterCheckResult = CounterpartKit.PrinterCheckResult
public typealias PrinterAdded = CounterpartKit.PrinterAdded

public extension CounterpartKit.PrinterForm {
    /// The form as the control socket sends it: exactly its `Encodable` wire form.
    var json: JSONValue {
        guard let data = try? JSONEncoder().encode(self), let value = try? JSONDecoder().decode(JSONValue.self, from: data) else { return .object([:]) }
        return value
    }
}

public extension ControlClient {
    func discoverPrinters() async throws -> PrinterDiscovery { try await call("printers.discover") }
    func checkPrinter(_ form: PrinterForm) async throws -> PrinterCheckResult {
        struct Reply: Decodable { let check: PrinterCheckResult }
        let reply: Reply = try await call("printers.check", ["printer": form.json])
        return reply.check
    }
    func addPrinter(_ form: PrinterForm) async throws -> PrinterAdded { try await call("printers.add", ["printer": form.json]) }
    /// One `printers.obtain` step for the form's printer: starts without `session`, waits about 20 s for the answer with it.
    func obtainSetupValue(_ form: PrinterForm, field: String, session: String? = nil) async throws -> ObtainStep {
        var params: [String: JSONValue] = ["backend": .string(form.backend), "printerType": .string(form.printerType),
                                           "host": .string(form.host.trimmingCharacters(in: .whitespaces)), "field": .string(field)]
        if let port = form.port, !port.isEmpty { params["port"] = .string(port) }
        if let session { params["session"] = .string(session) }
        return try await call("printers.obtain", params)
    }
    func removePrinter(_ destinationId: String) async throws {
        struct Reply: Decodable { let removed: Bool }
        let _: Reply = try await call("printers.remove", ["destinationId": .string(destinationId)])
    }
    /// Adds the settings a Counterpart printer's `.env` lacks (only the model; `model` when it can't be told) and restarts its MCP.
    func completePrinterSettings(_ destinationId: String, model: String? = nil) async throws {
        struct Reply: Decodable { let destinationId: String }
        var params: [String: JSONValue] = ["destinationId": .string(destinationId)]
        if let model { params["model"] = .string(model) }
        let _: Reply = try await call("printers.completeSettings", params)
    }
    /// Which MCP a printer reachable through both uses. Returns the printer's id now.
    func choosePrinterMcp(_ destinationId: String, backend: String) async throws -> String {
        struct Reply: Decodable { let destinationId: String }
        let reply: Reply = try await call("printers.chooseMcp", ["destinationId": .string(destinationId), "backend": .string(backend)])
        return reply.destinationId
    }
}
