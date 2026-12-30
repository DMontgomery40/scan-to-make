import Foundation

/// Visual light transmission of a filament. Preserved end-to-end with 8-digit RGBA hex (`#RRGGBB80` / `#00000000`).
public enum FilamentOpacity: String, Codable, CaseIterable, Equatable, Hashable, Sendable {
    case opaque
    case translucent
    case clear

    public var title: String {
        switch self {
        case .opaque: "Opaque"
        case .translucent: "Translucent"
        case .clear: "Clear"
        }
    }

    public static func infer(colour: String?, name: String? = nil) -> FilamentOpacity {
        if let raw = colour?.trimmingCharacters(in: .whitespacesAndNewlines) {
            let hex = raw.hasPrefix("#") ? String(raw.dropFirst()) : raw
            if hex.count == 8, let alpha = Int(hex.suffix(2), radix: 16) {
                if alpha == 0 { return .clear }
                if alpha < 0xF0 { return .translucent }
            }
        }
        let lowered = (name ?? "").lowercased()
        if lowered.contains("translucent") {
            if lowered.contains("clear") && !["pink", "teal", "blue", "green", "red", "orange", "purple", "gray", "grey", "brown", "olive", "yellow", "smoke", "black"].contains(where: lowered.contains) {
                return .clear
            }
            return .translucent
        }
        if lowered.contains("transparent") || lowered.contains("clear") {
            return .clear
        }
        return .opaque
    }
}

/// What tells one loaded spool from another, in either kit's `PrinterFilament`.
public protocol LoadedSpool: Equatable, Sendable {
    var slot: Int { get }
    var destinationId: String { get }
    var filamentId: String { get }
    var material: String { get }
    var colour: String { get }
    var feed: String? { get }
    /// The printer service's proposed spool, when set.
    var suggested: Bool? { get }
    /// "A2 · Sunflower Yellow PLA Basic", as the sheets name it.
    var title: String { get }
    /// What to do by hand to load it, in the companion's words. Not part of which spool it is (`slot(keeping:in:suggested:)`),
    /// but part of what is previewed and sent.
    var manualFeedNote: String? { get }
}

public extension LoadedSpool {
    /// What the print sheet says beside Print while this spool is chosen; nil when there is nothing to do by hand.
    var loadingNote: SpoolLoadingNote? { manualFeedNote.said.map { .init(slot: slot, spool: title, note: $0) } }
}

/// How to load one chosen spool by hand, and which spool it is.
public struct SpoolLoadingNote: Identifiable, Equatable, Sendable {
    public let slot: Int
    public let spool: String
    /// The companion's words.
    public let note: String
    public var id: Int { slot }

    public init(slot: Int, spool: String, note: String) { self.slot = slot; self.spool = spool; self.note = note }
}

/// A spool that is in the printer but can't be chosen now, with the companion's reason (#912, David: "it USED to list
/// them all"). A type of its own, never a `PrinterFilament`: nothing that offers, suggests or sends spools can take one.
/// Only the companion decides which spools these are. The printer can sense a spool without knowing what it is, so its
/// name, material, colour and filament id can be missing; nothing is made up for them.
public struct UnavailableSpool: Decodable, Identifiable, Equatable, Hashable, Sendable {
    public let slot: Int
    /// Where it sits, in the printer MCP's words.
    public let label: String
    public let feed: String
    public let destinationId: String
    /// Why, in the companion's words.
    public let reason: String
    public let name: String?, material: String?, colour: String?, filamentId: String?
    public let opacity: FilamentOpacity?
    public var id: String { "\(destinationId)#\(slot)" }

    public init(slot: Int, label: String, feed: String, destinationId: String, reason: String, name: String? = nil,
                material: String? = nil, colour: String? = nil, filamentId: String? = nil, opacity: FilamentOpacity? = nil) {
        self.slot = slot; self.label = label; self.feed = feed; self.destinationId = destinationId; self.reason = reason
        self.name = name; self.material = material; self.colour = colour; self.filamentId = filamentId; self.opacity = opacity
    }

    /// "A5 · Green PETG", as an available spool reads; its place alone when the printer doesn't know what it is.
    public var title: String { [label, name.said ?? material.said].compactMap { $0 }.joined(separator: " · ") }
    public var isExternal: Bool { feed == "external" }
    public var resolvedOpacity: FilamentOpacity { opacity ?? .infer(colour: colour, name: name ?? material) }

    /// Red, green, blue in 0…1; nil when the colour isn't known.
    public var rgb: (red: Double, green: Double, blue: Double)? {
        guard let digits = colour?.drop(while: { $0 == "#" }).prefix(6), digits.count == 6, let value = Int(digits, radix: 16) else { return nil }
        return (Double((value >> 16) & 255) / 255, Double((value >> 8) & 255) / 255, Double(value & 255) / 255)
    }

    public var rgba: (red: Double, green: Double, blue: Double, alpha: Double)? {
        guard let rgb else { return nil }
        if let raw = colour?.drop(while: { $0 == "#" }), raw.count == 8, let a = Int(raw.suffix(2), radix: 16) {
            return (rgb.red, rgb.green, rgb.blue, Double(a) / 255)
        }
        return (rgb.red, rgb.green, rgb.blue, resolvedOpacity == .clear ? 0 : resolvedOpacity == .translucent ? 0.5 : 1)
    }
}

/// A spool list that isn't the one asked for, as the print sheets say it.
public enum SpoolReportError: String, Error {
    case otherPrinter = "The spools belong to another printer. Read the spools again."
    case changed = "The printer’s spool list changed. Read the spools again."
}

/// Optional server-verified last-preview settings returned alongside `objects.filaments` (`SpoolReport`)
/// and `objects.colourMapping` (`ColourMapping`). Used only to initialize the print sheet for that saved
/// preview; `cachedEstimate` still validates every setting before displaying or enabling Print.
public struct PrintResumeSettings: Decodable, Equatable, Sendable {
    public let quality: PrintQuality?
    public let strength: PrintStrength?
    public let copies: Int?
    public let pauseBeforeLayers: [Int]?
    public let libraryFilamentId: String?
    public let libraryFilamentIds: [String?]?

    public init(quality: PrintQuality? = nil, strength: PrintStrength? = nil, copies: Int? = nil,
                pauseBeforeLayers: [Int]? = nil, libraryFilamentId: String? = nil, libraryFilamentIds: [String?]? = nil) {
        self.quality = quality
        self.strength = strength
        self.copies = copies.flatMap { (1...64).contains($0) ? $0 : nil }
        if let rawPauses = pauseBeforeLayers {
            let cleaned = Array(Set(rawPauses.filter { $0 >= 2 })).sorted()
            self.pauseBeforeLayers = cleaned.count <= 16 ? cleaned : nil
        } else {
            self.pauseBeforeLayers = nil
        }
        self.libraryFilamentId = libraryFilamentId.said
        if let rawIds = libraryFilamentIds {
            self.libraryFilamentIds = rawIds.map { $0.said }
        } else {
            self.libraryFilamentIds = nil
        }
    }

    private enum CodingKeys: String, CodingKey {
        case quality, strength, copies, pauseBeforeLayers, libraryFilamentId, libraryFilamentIds
    }

    public init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        self.init(
            quality: try? values.decodeIfPresent(PrintQuality.self, forKey: .quality),
            strength: try? values.decodeIfPresent(PrintStrength.self, forKey: .strength),
            copies: try? values.decodeIfPresent(Int.self, forKey: .copies),
            pauseBeforeLayers: try? values.decodeIfPresent([Int].self, forKey: .pauseBeforeLayers),
            libraryFilamentId: try? values.decodeIfPresent(String.self, forKey: .libraryFilamentId),
            libraryFilamentIds: try? values.decodeIfPresent([String?].self, forKey: .libraryFilamentIds)
        )
    }
}

/// What a printer has loaded (`objects.filaments`): the spools to choose from, the ones that can't be used now, and why
/// there may be nothing suitable. Each kit's `LoadedSpools` is this with its own `PrinterFilament`.
public struct SpoolReport<Spool: LoadedSpool & Decodable>: Decodable, Equatable, Sendable {
    /// The choices: never a spool that `unavailable` lists.
    public let filaments: [Spool]
    public let unavailable: [UnavailableSpool]
    /// The companion's words when no choice among them would let the model print.
    public let problem: String?
    /// Advisory notice from the companion (e.g. the design calls for a material that isn't loaded).
    public var notice: String?
    /// Optional server-verified last-preview settings to initialize the print sheet for this scope.
    public let resume: PrintResumeSettings?

    public init(filaments: [Spool] = [], unavailable: [UnavailableSpool] = [], problem: String? = nil, notice: String? = nil, resume: PrintResumeSettings? = nil) {
        var listed = Set<String>()
        self.unavailable = unavailable.filter { listed.insert($0.id).inserted }
        self.filaments = filaments.filter { !listed.contains("\($0.destinationId)#\($0.slot)") }
        self.problem = problem.said
        self.notice = notice.said
        self.resume = resume
    }

    private enum CodingKeys: String, CodingKey { case filaments, unavailable, problem, notice, resume }
    public init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        // An older companion sends the spools alone.
        try self.init(filaments: values.decode([Spool].self, forKey: .filaments),
                      unavailable: values.decodeIfPresent([UnavailableSpool].self, forKey: .unavailable) ?? [],
                      problem: values.decodeIfPresent(String.self, forKey: .problem),
                      notice: values.decodeIfPresent(String.self, forKey: .notice),
                      resume: try? values.decodeIfPresent(PrintResumeSettings.self, forKey: .resume))
    }

    /// Nothing was reported at all: no spool, blocked or not, and no reason or notice.
    public var isEmpty: Bool { filaments.isEmpty && unavailable.isEmpty && problem == nil && notice == nil }
    /// Something here isn't resolved: a blocked spool, or none that suits. The sheets offer to read the spools again.
    public var hasBlocked: Bool { !unavailable.isEmpty || problem != nil }
    /// Why nothing can be chosen, when spools are loaded; nil when there is a choice, or nothing is loaded.
    public var nothingToChoose: String? {
        guard filaments.isEmpty else { return nil }
        return problem ?? (unavailable.isEmpty ? nil : "None of the loaded spools can be used now.")
    }
    /// Why nothing here can be previewed or printed, whatever is chosen: the companion's reason holds even beside spools.
    public var stuck: String? { problem ?? nothingToChoose }

    /// "AMS · 4 slots", or "AMS · 4 of 9 available" with blocked ones; nil with nothing but an external spool.
    public var slotCount: String? {
        let free = filaments.filter { $0.feed != "external" }.count, blocked = unavailable.filter { !$0.isExternal }.count
        guard free + blocked > 0 else { return nil }
        return blocked == 0 ? "AMS · \(free) slots" : "AMS · \(free) of \(free + blocked) available"
    }

    /// This printer's spools alone. A list that is all another printer's, or names one slot twice, is refused.
    public func checked(for printer: String?) throws(SpoolReportError) -> Self {
        let mine = filaments.filter { $0.destinationId == printer }, blocked = unavailable.filter { $0.destinationId == printer }
        if mine.isEmpty && blocked.isEmpty && !(filaments.isEmpty && unavailable.isEmpty) { throw .otherPrinter }
        guard Set(mine.map(\.slot)).count == mine.count else { throw .changed }
        return Self(filaments: mine, unavailable: blocked, problem: problem, notice: notice, resume: resume)
    }

    /// The choice after the spools were read again: the same spool, still available, in the same slot. A replacement in
    /// that slot, or a spool that is blocked now, needs a fresh choice. With no earlier choice, the suggestion.
    public static func slot(keeping previous: Spool?, in spools: [Spool], suggested: Int?) -> Int? {
        guard let previous else { return suggested.flatMap { slot in spools.contains { $0.slot == slot } ? slot : nil } }
        return spools.first {
            $0.destinationId == previous.destinationId && $0.slot == previous.slot && $0.filamentId == previous.filamentId
                && $0.material == previous.material && $0.colour == previous.colour && $0.feed == previous.feed
        }?.slot
    }
}

/// One of a multi-part model's filaments, in either kit's `ModelColourFilament`.
public protocol SpoolPart {
    var index: Int { get }
    /// The suggested spool.
    var slot: Int? { get }
}

/// A model's filaments and the spools they can print from, in either kit's `ColourMapping`: one set of rules for what is
/// suggested, kept, sent and ready on iPhone, iPad and Mac.
public protocol SpoolMapping {
    associatedtype Part: SpoolPart
    associatedtype Spool: LoadedSpool & Decodable
    var filaments: [Part] { get }
    var trays: [Spool] { get }
    var unavailable: [UnavailableSpool] { get }
    var problem: String? { get }
    var notice: String? { get }
    var modelVersion: String? { get }
    /// The companion says one print here can use spools from different feeds. An older one doesn't say, and it can't.
    var mixedFeeds: Bool { get }
    var resume: PrintResumeSettings? { get }
}

public extension SpoolMapping {
    var notice: String? { nil }
    var resume: PrintResumeSettings? { nil }

    /// The same spools as a one-colour model's list.
    var report: SpoolReport<Spool> { .init(filaments: trays, unavailable: unavailable, problem: problem, notice: notice, resume: resume) }

    /// The suggested spool for each filament (filament index → slot): the sheet's starting choices. A suggestion that
    /// isn't among the choices is none.
    var suggestedSlots: [Int: Int] {
        filaments.reduce(into: [:]) { slots, part in
            if let slot = part.slot, trays.contains(where: { $0.slot == slot }) { slots[part.index] = slot }
        }
    }

    /// The choices after the spools were read again: each part keeps its spool while that spool is still available and
    /// the model is the one it was chosen for (`SpoolReport.slot(keeping:in:suggested:)`).
    func slots(keeping previous: Self?, chosen: [Int: Int]) -> [Int: Int] {
        let earlier = previous.flatMap { $0.modelVersion == modelVersion ? $0 : nil }
        return filaments.reduce(into: [:]) { slots, part in
            let old = earlier?.trays.first { $0.slot == chosen[part.index] }
            slots[part.index] = SpoolReport.slot(keeping: old, in: trays, suggested: part.slot)
        }
    }

    /// The chosen spools in filament order, when every colour has one: what Print and Estimate send.
    func spools(slots: [Int: Int]) -> [Spool]? {
        guard !filaments.isEmpty else { return nil }
        let choices = filaments.compactMap { part in trays.first { $0.slot == slots[part.index] } }
        return choices.count == filaments.count ? choices : nil
    }

    /// The chosen spools come from more than one feed (the printer MCP's `feed`), and this print can't take that: one
    /// print feeds from one, unless the companion says otherwise (`mixedFeeds`).
    func mixesFeeds(slots: [Int: Int]) -> Bool {
        !mixedFeeds && Set(slots.values.compactMap { slot in trays.first { $0.slot == slot }?.feed }).count > 1
    }

    /// How to load the chosen spools that need it by hand: each spool once, in the model's order.
    func loadingNotes(slots: [Int: Int]) -> [SpoolLoadingNote] {
        var listed = Set<Int>()
        return filaments.compactMap { part -> SpoolLoadingNote? in
            guard let slot = slots[part.index], listed.insert(slot).inserted else { return nil }
            return trays.first { $0.slot == slot }?.loadingNote
        }
    }

    /// These choices as a preview's key: another spool for a part, or the same spool with another loading note, is another
    /// preview. The note goes with Estimate and Print, so a slice made before it changed isn't one to print.
    func signature(slots: [Int: Int]) -> String {
        slots.keys.sorted().map { index in
            let slot = slots[index] ?? -1
            return "\(index):\(slot):\(String(reflecting: trays.first { $0.slot == slot }?.manualFeedNote))"
        }.joined(separator: ",")
    }

    /// Whether these choices can be previewed and printed. The companion sends a `problem` when no choice here would lift
    /// it, and refuses the preview and the print. Otherwise every part needs an available spool; a model that doesn't
    /// name its parts leaves the match to the companion, unless every loaded spool is blocked.
    func ready(slots: [Int: Int]) -> Bool {
        guard problem == nil else { return false }
        guard !filaments.isEmpty else { return !trays.isEmpty || unavailable.isEmpty }
        return spools(slots: slots) != nil && !mixesFeeds(slots: slots)
    }

    /// Why this can't be previewed when no choice here would change it: the companion's reason, or nothing to choose from.
    var stuck: String? { report.stuck }

    /// Refuses a mapping that isn't this printer's, or names one slot twice.
    func check(for printer: String?) throws(SpoolReportError) {
        guard trays.allSatisfy({ $0.destinationId == printer }), unavailable.allSatisfy({ $0.destinationId == printer }),
              Set(trays.map(\.slot)).count == trays.count else { throw .changed }
    }
}

private extension String? {
    /// Nil for text that says nothing.
    var said: String? { flatMap { $0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : $0 } }
}

/// The most recent read wins, even if the prior printer was slow to reply.
public struct PrinterInventoryState<Spool: LoadedSpool & Decodable>: Equatable, Sendable {
    public enum Response {
        case success(SpoolReport<Spool>)
        case failure(String)
    }

    public init() {}

    public private(set) var printerId: String?
    public private(set) var report: SpoolReport<Spool>?
    public private(set) var loading = false
    public private(set) var error: String?
    public private(set) var isStale = false
    public private(set) var generation = 0

    public mutating func beginLoad(for printerId: String) -> Int {
        generation += 1
        if self.printerId != printerId {
            self.printerId = printerId
            report = nil
            isStale = false
        }
        loading = true
        error = nil
        return generation
    }

    public mutating func finishLoad(generation: Int, printerId: String, result: Response) {
        guard generation == self.generation, printerId == self.printerId else { return }
        loading = false
        switch result {
        case .success(let loaded):
            report = loaded
            error = nil
            isStale = false
        case .failure(let message):
            error = message
            isStale = report != nil
        }
    }

    public mutating func markOffline(for printerId: String) {
        generation += 1
        if self.printerId != printerId {
            self.printerId = printerId
            report = nil
        }
        loading = false
        error = nil
        isStale = report != nil
    }

    public mutating func clear() {
        generation += 1
        printerId = nil
        report = nil
        loading = false
        error = nil
        isStale = false
    }
}
