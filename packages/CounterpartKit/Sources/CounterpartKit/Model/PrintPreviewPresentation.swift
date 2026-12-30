import Foundation

/// Shared formatting and preview-state helpers for the iOS and Mac print sheets.
public enum PrintPreviewMode: String, CaseIterable, Equatable, Sendable {
    case color
    case sliced

    public var title: String {
        switch self {
        case .color: return "Color Preview"
        case .sliced: return "Sliced Preview"
        }
    }
}

/// Concise, legible 2-line chip captions for loaded spools under spool swatches, keeping full nozzle & profile
/// details for the wide selected-spool header.
public enum SpoolChipWords {
    private static let brandPrefixes = [
        "Bambu Lab ", "Bambu ", "Generic ", "Overture ", "Polymaker ",
        "eSUN ", "Prusament ", "Sunlu ", "Elegoo ", "Creality ", "Hatchbox ",
    ]

    /// Extracts a concise slot identifier from a printer MCP label:
    /// `"AMS-3H 1 · 0.4 mm Standard"` → `"1"`, `"8-Ext · 0.4 mm Standard"` → `"8-Ext"`,
    /// `"External"` → `"Ext"`, `"A2"` → `"A2"`.
    public static func shortSlot(from slotLabel: String, isExternal: Bool = false) -> String {
        let base = SpoolPlaces.split(slotLabel).label.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !base.isEmpty else { return isExternal ? "Ext" : "" }
        if base.caseInsensitiveCompare("External") == .orderedSame { return "Ext" }
        if let stripped = stripPrefix(base, pattern: #"^AMS(?:-[A-Za-z0-9]+)?\s+"#), !stripped.isEmpty {
            return stripped
        }
        if let stripped = stripPrefix(base, pattern: #"^Dock\s+"#), !stripped.isEmpty {
            return stripped
        }
        return base
    }

    /// Top caption line under a spool circle: e.g. `"1 · PLA"`, `"7 · PETG"`, `"6 · TPU"`, `"8-Ext · TPU"`.
    public static func slotMaterial(slotLabel: String, material: String, isExternal: Bool = false) -> String {
        let slot = shortSlot(from: slotLabel, isExternal: isExternal)
        let mat = shortMaterial(material)
        guard !mat.isEmpty else { return slot }
        guard !slot.isEmpty else { return mat }
        if slot.caseInsensitiveCompare(mat) == .orderedSame { return mat }
        return "\(slot) · \(mat)"
    }

    /// Concise polymer token for a chip: `"PLA Basic"` → `"PLA"`, `"PETG Translucent"` → `"PETG"`, `"TPU 95A HF"` → `"TPU"`.
    public static func shortMaterial(_ material: String) -> String {
        let trimmed = material.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "" }
        let first = trimmed.split(whereSeparator: \.isWhitespace).first.map(String.init) ?? trimmed
        return first
    }

    /// Second caption line under a spool circle: e.g. `"Blue Gray"`, `"Yellow"`, `"Pink"`, `"Clear"`.
    public static func colorName(name: String, material: String) -> String {
        var text = name
            .replacingOccurrences(of: #"\s*#[0-9a-fA-F]{6,8}\s*$"#, with: "", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return shortMaterial(material) }

        for prefix in brandPrefixes {
            if text.count > prefix.count, text.lowercased().hasPrefix(prefix.lowercased()) {
                let candidate = String(text.dropFirst(prefix.count)).trimmingCharacters(in: .whitespacesAndNewlines)
                if !candidate.isEmpty { text = candidate; break }
            }
        }

        // Strip trailing material + finish phrases (e.g. "PLA Basic", "PETG Translucent", "TPU 95A HF", "ASA", "ABS").
        let materialToken = NSRegularExpression.escapedPattern(for: shortMaterial(material))
        let patterns = [
            materialToken.isEmpty ? nil : #"\s+"# + materialToken + #"(?:[-+][A-Za-z0-9]+)?(?:\s+(?:Basic|Matte|Silk\+?|Sparkle|Marble|Metal|Galaxy|Aero|Wood|Glow|Lite|HF|High\s+Flow|Translucent|Transparent|Clear|Rapid|Pro|Plus|Tough|Support|\d{2,3}[AD]))*$"#,
            #"\s+(?:PLA|PETG|TPU|ABS|ASA|PA6|PAHT|PA|PC|PVA|HIPS|PCTG|PP|PPS)(?:-[A-Za-z0-9]+|\+)?(?:\s+(?:Basic|Matte|Silk\+?|Sparkle|Marble|Metal|Galaxy|Aero|Wood|Glow|Lite|HF|High\s+Flow|Translucent|Transparent|Clear|Rapid|Pro|Plus|Tough|Support|\d{2,3}[AD]))*$"#,
            #"\s+(?:Basic|Matte|HF|High\s+Flow|Translucent)$"#,
        ].compactMap { $0 }

        for pattern in patterns {
            let stripped = text.replacingOccurrences(of: pattern, with: "", options: [.regularExpression, .caseInsensitive])
                .trimmingCharacters(in: .whitespacesAndNewlines)
            if !stripped.isEmpty { text = stripped }
        }

        // Avoid redundant "Translucent Pink" → "Pink" when the swatch already conveys translucency, while preserving "Clear".
        if text.lowercased().hasPrefix("translucent ") {
            let rest = String(text.dropFirst("translucent ".count)).trimmingCharacters(in: .whitespacesAndNewlines)
            if !rest.isEmpty { text = rest }
        }

        return text.isEmpty ? shortMaterial(material) : text
    }

    private static func stripPrefix(_ text: String, pattern: String) -> String? {
        guard let range = text.range(of: pattern, options: [.regularExpression, .caseInsensitive]) else { return nil }
        return String(text[range.upperBound...]).trimmingCharacters(in: .whitespacesAndNewlines)
    }
}

/// Pure, testable presentation model for instant 3D color previews, debounce timing, copies text, and Print Together spools.
public enum PrintPreviewPresentation {
    /// Debounce interval for companion `objects.estimate` calls so rapid spool/setting taps coalesce cleanly.
    public static let estimateDebounceMilliseconds = 350

    /// Stage tint ready for RealityKit / SceneKit rendering: RGB hex (dark-floored for opaque dark filaments) + alpha.
    public struct StageTint: Equatable, Sendable {
        public let hex: String
        public let alpha: Double
        public let opacity: FilamentOpacity

        public init(hex: String, alpha: Double, opacity: FilamentOpacity) {
            self.hex = hex
            self.alpha = alpha
            self.opacity = opacity
        }

        public var rgb: (red: Double, green: Double, blue: Double) {
            let digits = hex.hasPrefix("#") ? String(hex.dropFirst()) : hex
            let value = Int(digits.prefix(6), radix: 16) ?? 0x949499
            return (Double((value >> 16) & 255) / 255, Double((value >> 8) & 255) / 255, Double(value & 255) / 255)
        }

        /// Deterministic accessibility token used by tests to confirm instant color updates.
        public var token: String { "\(hex.uppercased())·\(opacity.rawValue)" }
    }

    /// Converts a spool or library filament colour + opacity into a visible stage tint.
    /// Clear filaments render as frosted crystal rather than invisible black.
    public static func stageTint(colour: String?, opacity: FilamentOpacity) -> StageTint? {
        if opacity == .clear {
            return StageTint(hex: "#DCE6F2", alpha: 0.28, opacity: .clear)
        }
        guard let colour, let six = normalizedSixHex(colour) else { return nil }
        let drawn = StageMaterial.drawnHex(hex: "#\(six)")
        let alpha: Double = opacity == .translucent ? 0.58 : 1.0
        return StageTint(hex: drawn, alpha: alpha, opacity: opacity)
    }

    /// Live tint for a single-color print: uses the selected loaded spool immediately, falling back to a chosen library profile.
    public static func singleTint(chosenColour: String?, chosenOpacity: FilamentOpacity?,
                                  profileColour: String? = nil, profileOpacity: FilamentOpacity? = nil) -> StageTint? {
        if let chosenColour {
            return stageTint(colour: chosenColour, opacity: chosenOpacity ?? .infer(colour: chosenColour))
        }
        if let profileColour {
            return stageTint(colour: profileColour, opacity: profileOpacity ?? .infer(colour: profileColour))
        }
        return nil
    }

    /// Live per-part tints for a multi-part 3MF model, resolving each part against the currently mapped printer spool
    /// immediately (before slicing finishes).
    public static func partTints(parts: [Project.ResultPart],
                                 filaments: [ModelColourFilament],
                                 chosenByFilamentIndex: [Int: (colour: String, opacity: FilamentOpacity)]) -> [StageTint?] {
        parts.enumerated().map { index, part in
            if let filamentIndex = part.filament, let chosen = chosenByFilamentIndex[filamentIndex] {
                return stageTint(colour: chosen.colour, opacity: chosen.opacity)
            }
            let matched = matchFilament(for: part, at: index, in: filaments)
            if let matched, let chosen = chosenByFilamentIndex[matched.index] {
                return stageTint(colour: chosen.colour, opacity: chosen.opacity)
            }
            if let colour = part.colour {
                return stageTint(colour: colour, opacity: .infer(colour: colour))
            }
            return nil
        }
    }

    private static func matchFilament(for part: Project.ResultPart, at index: Int, in filaments: [ModelColourFilament]) -> ModelColourFilament? {
        guard !filaments.isEmpty else { return nil }
        if let filamentIndex = part.filament,
           let byIndex = filaments.first(where: { $0.index == filamentIndex }) {
            return byIndex
        }
        if let partName = part.name?.trimmingCharacters(in: .whitespacesAndNewlines), !partName.isEmpty,
           let byName = filaments.first(where: { $0.name?.trimmingCharacters(in: .whitespacesAndNewlines).caseInsensitiveCompare(partName) == .orderedSame }) {
            return byName
        }
        if let partHex = normalizedSixHex(part.colour),
           let byColour = filaments.first(where: { normalizedSixHex($0.colour) == partHex }) {
            return byColour
        }
        return filaments[min(index, filaments.count - 1)]
    }

    private static func normalizedSixHex(_ raw: String?) -> String? {
        guard let raw else { return nil }
        let stripped = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        let digits = stripped.hasPrefix("#") ? String(stripped.dropFirst()) : stripped
        guard digits.count >= 6, Int(digits.prefix(6), radix: 16) != nil else { return nil }
        return String(digits.prefix(6)).uppercased()
    }

    /// Always renders a numeric count ("1", "2", ...), never "From printer profile".
    public static func copiesDisplay(_ copies: Int?) -> String {
        "\(max(1, copies ?? 1))"
    }

    /// Explicit numeric copy count sent on both `estimate` and `print`.
    /// When the sheet offers Copies (displaying a numeric count >= 1), or for a pre-sliced file, or when saved
    /// project defaults specify a copy count, always send an explicit numeric count so saved defaults or printer
    /// profile repetitions can never silently print more copies than shown on screen.
    public static func resolvedCopies(slicedOriginal: Bool,
                                      offersCopies: Bool,
                                      copies: Int?,
                                      hasSavedDefaultCopies: Bool) -> Int? {
        if slicedOriginal { return 1 }
        if offersCopies { return max(1, copies ?? 1) }
        return hasSavedDefaultCopies ? 1 : nil
    }

    /// Human-readable Print Together spool label backed by the printer's actual loaded spools when known.
    public static func plateGroupDisplay(group: Int, loaded: [PrinterFilament]) -> (title: String, spool: PrinterFilament?) {
        guard group >= 1, group <= loaded.count else {
            return ("Spool \(max(1, group))", nil)
        }
        let spool = loaded[group - 1]
        return ("\(spool.shortSlotLabel) · \(spool.chipColorName)", spool)
    }

    /// Resolves the single-spool selection for a loaded spool menu (`SpoolReport` / `FilamentMenu`).
    /// - `keeping`: when a previously selected spool disappeared, became blocked, or changed identity in its slot,
    ///   returns `nil` immediately so the user makes a fresh choice instead of silently falling through to `suggested`.
    /// - `userPicked`: `true` only when the user explicitly tapped a spool (manual choice); `false` for automatic suggestions.
    /// - `previousNotice`: the notice shown when the user made their manual choice. If a new or different `menu.notice`
    ///   arrives (e.g. after a redesign requiring an unloaded material), prior choices do not carry over silently.
    /// - When `menu.notice != nil` and no spool is suggested, returns `nil` (never preserving an earlier automatic
    ///   selection or falling back to `savedSlot` / `menu.filaments.first`).
    public static func initialSingleSpoolSlot<Spool: LoadedSpool & Decodable>(
        menu: SpoolReport<Spool>,
        for printer: String? = nil,
        keeping previous: Spool? = nil,
        userPicked: Bool = false,
        previousNotice: String? = nil,
        savedSlot: Int? = nil
    ) -> Int? {
        if let previous {
            guard let keptSlot = SpoolReport.slot(keeping: previous, in: menu.filaments, suggested: nil) else {
                return nil
            }
            if userPicked, menu.notice == previousNotice {
                return keptSlot
            }
            let matches = menu.filaments.filter { spool in
                spool.suggested == true && (printer == nil || spool.destinationId == printer)
            }
            if matches.count == 1, let suggested = matches.first?.slot {
                return suggested
            }
            if menu.notice != nil {
                return nil
            }
            return keptSlot
        }
        let matches = menu.filaments.filter { spool in
            spool.suggested == true && (printer == nil || spool.destinationId == printer)
        }
        if matches.count == 1, let suggested = matches.first?.slot {
            return suggested
        }
        if menu.notice != nil {
            return nil
        }
        if let savedSlot, menu.filaments.contains(where: { $0.slot == savedSlot }) {
            return savedSlot
        }
        return nil
    }

    /// Target printer menu label showing name and model when the model isn't already part of the name.
    public static func targetPrinterLabel(name: String, model: String?) -> String {
        guard let raw = model?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty,
              !name.localizedCaseInsensitiveContains(raw) else {
            return name
        }
        return "\(name) (\(raw))"
    }

    /// Which fields of a server-returned `PrintResumeSettings` may initialize the print sheet for a scope.
    /// Never overwrites user edits, never ignores capability restrictions or already-sliced originals, and
    /// maps positional `libraryFilamentIds` strictly in filament order.
    public struct ResumeUpdate: Equatable, Sendable {
        public let quality: PrintQuality?
        public let strength: PrintStrength?
        public let copies: Int?
        public let pauseBeforeLayers: [Int]?
        /// Single-spool custom library profile override; `some(id)` sets it, `some(nil)` clears a stale default, `nil` leaves unchanged.
        public let libraryFilamentId: String??
        /// Multi-part custom library profile overrides keyed by filament `index`; only non-user-edited indices are present.
        public let partLibraryFilamentIds: [Int: String?]?

        public init(quality: PrintQuality? = nil, strength: PrintStrength? = nil, copies: Int? = nil,
                    pauseBeforeLayers: [Int]? = nil, libraryFilamentId: String?? = nil,
                    partLibraryFilamentIds: [Int: String?]? = nil) {
            self.quality = quality; self.strength = strength; self.copies = copies
            self.pauseBeforeLayers = pauseBeforeLayers
            self.libraryFilamentId = libraryFilamentId
            self.partLibraryFilamentIds = partLibraryFilamentIds
        }
    }

    public static func resumeUpdate(
        from resume: PrintResumeSettings?,
        slicedOriginal: Bool,
        offersQuality: Bool,
        offersStrength: Bool,
        offersCopies: Bool,
        offersPauses: Bool,
        offersCustomFilaments: Bool,
        qualityPicked: Bool,
        strengthPicked: Bool,
        userEditedCopies: Bool,
        userEditedPauses: Bool,
        userEditedProfile: Bool,
        userEditedPartProfiles: Set<Int> = [],
        filamentIndices: [Int] = []
    ) -> ResumeUpdate? {
        guard let resume, !slicedOriginal else { return nil }
        let quality = (offersQuality && !qualityPicked) ? resume.quality : nil
        let strength = (offersStrength && !strengthPicked) ? resume.strength : nil
        let copies = (offersCopies && !userEditedCopies) ? resume.copies : nil
        // Always clear stale manual stops when a resumed preview had none (`[]` or omitted on older servers).
        let pauses = (offersPauses && !userEditedPauses) ? (resume.pauseBeforeLayers ?? []) : nil

        var singleProfile: String?? = nil
        var partProfiles: [Int: String?]? = nil
        if offersCustomFilaments {
            if filamentIndices.isEmpty {
                if !userEditedProfile {
                    singleProfile = .some(resume.libraryFilamentId)
                }
            } else {
                var mapped: [Int: String?] = [:]
                let ids = resume.libraryFilamentIds ?? []
                for (pos, index) in filamentIndices.enumerated() where !userEditedPartProfiles.contains(index) {
                    mapped[index] = pos < ids.count ? ids[pos] : nil
                }
                if !mapped.isEmpty { partProfiles = mapped }
            }
        }
        return ResumeUpdate(
            quality: quality,
            strength: strength,
            copies: copies,
            pauseBeforeLayers: pauses,
            libraryFilamentId: singleProfile,
            partLibraryFilamentIds: partProfiles
        )
    }
}

/// Pure target-printer resolution for New Project, Make From Scan, and Project Detail on iOS, iPadOS, and Mac.
/// Keeps placeholder or removed printer IDs off the wire, omits `destinationId` unless explicitly chosen
/// with >1 configured printers on a capable companion, and provides safe fallbacks for older companions.
public enum TargetPrinterSelection {
    public struct Plan: Equatable, Sendable {
        public let showsPicker: Bool
        public let displayedId: String?
        public let createDestinationId: String?
        public let fallbackSelectPrinterId: String?
        public let makeFromScanUnsupportedMessage: String?

        public init(
            showsPicker: Bool,
            displayedId: String?,
            createDestinationId: String?,
            fallbackSelectPrinterId: String?,
            makeFromScanUnsupportedMessage: String?
        ) {
            self.showsPicker = showsPicker
            self.displayedId = displayedId
            self.createDestinationId = createDestinationId
            self.fallbackSelectPrinterId = fallbackSelectPrinterId
            self.makeFromScanUnsupportedMessage = makeFromScanUnsupportedMessage
        }
    }

    public struct ProjectPill: Equatable, Sendable {
        public let showsPill: Bool
        public let isUnavailable: Bool
        public let label: String

        public init(showsPill: Bool, isUnavailable: Bool, label: String) {
            self.showsPill = showsPill
            self.isUnavailable = isUnavailable
            self.label = label
        }
    }

    public static let updateForMakeFromScanPrinter =
        "Update Counterpart on your Mac to choose a different target printer when reusing a scan."
    public static let unavailablePrinterLabel = "Unavailable printer"
    public static let defaultPrinterLabel = "Default printer"

    /// Resolves whether a project's target-printer pill is shown and its label.
    /// Shows normally when >1 printer is configured, and also when the project's saved printer is no longer
    /// listed (even with a single replacement printer) so the user can repair the project.
    public static func projectPill(
        savedPrinterId: String?,
        destinationCount: Int,
        resolvedActiveName: String?
    ) -> ProjectPill {
        let hasSavedPrinter = !(savedPrinterId?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
        let isUnavailable = hasSavedPrinter && resolvedActiveName == nil
        let showsPill = destinationCount > 1 || (isUnavailable && destinationCount >= 1)
        let label = resolvedActiveName ?? (isUnavailable ? unavailablePrinterLabel : defaultPrinterLabel)
        return ProjectPill(showsPill: showsPill, isUnavailable: isUnavailable, label: label)
    }

    public static func resolve(
        destinationIds: [String],
        resolvedDefaultId: String?,
        resolvedSeedOrDraftId: String?,
        resolvedExplicitId: String?,
        supportsTargetPrinterOnCreate: Bool,
        isMakeFromScan: Bool = false
    ) -> Plan {
        guard !destinationIds.isEmpty else {
            return Plan(showsPicker: false, displayedId: nil, createDestinationId: nil,
                        fallbackSelectPrinterId: nil, makeFromScanUnsupportedMessage: nil)
        }
        let listed = Set(destinationIds)
        let defaultId = resolvedDefaultId.flatMap { listed.contains($0) ? $0 : nil }
        let rawSeedOrDraftId: String? = {
            guard let raw = resolvedSeedOrDraftId?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else { return nil }
            return raw
        }()
        let seedId = rawSeedOrDraftId.flatMap { listed.contains($0) ? $0 : nil }
        let explicitId = resolvedExplicitId.flatMap { listed.contains($0) ? $0 : nil }

        guard destinationIds.count > 1 else {
            return Plan(showsPicker: false, displayedId: defaultId ?? destinationIds.first,
                        createDestinationId: nil, fallbackSelectPrinterId: nil,
                        makeFromScanUnsupportedMessage: nil)
        }

        if isMakeFromScan {
            // Reusing a scan without an explicit user pick omits destinationId so companion offline-printer recovery runs.
            let displayedId = explicitId ?? defaultId ?? destinationIds.first
            if supportsTargetPrinterOnCreate {
                return Plan(showsPicker: true, displayedId: displayedId, createDestinationId: explicitId,
                            fallbackSelectPrinterId: nil, makeFromScanUnsupportedMessage: nil)
            }
            let nonDefaultExplicit = (explicitId != nil && explicitId != defaultId) ? explicitId : nil
            return Plan(showsPicker: true, displayedId: displayedId, createDestinationId: nil,
                        fallbackSelectPrinterId: nil,
                        makeFromScanUnsupportedMessage: nonDefaultExplicit != nil ? updateForMakeFromScanPrinter : nil)
        }

        let inheritedNonDefault = (seedId != nil && seedId != defaultId) ? seedId : nil
        let displayedId = explicitId ?? inheritedNonDefault ?? defaultId ?? destinationIds.first

        if supportsTargetPrinterOnCreate {
            let requestedId = explicitId ?? inheritedNonDefault
            return Plan(showsPicker: true, displayedId: displayedId, createDestinationId: requestedId,
                        fallbackSelectPrinterId: nil, makeFromScanUnsupportedMessage: nil)
        }

        let fallbackSelect: String?
        if let explicitId {
            let movesExistingDraft = rawSeedOrDraftId != nil && rawSeedOrDraftId != explicitId
            fallbackSelect = (explicitId != defaultId || movesExistingDraft) ? explicitId : nil
        } else {
            fallbackSelect = inheritedNonDefault
        }
        return Plan(showsPicker: true, displayedId: displayedId, createDestinationId: nil,
                    fallbackSelectPrinterId: fallbackSelect, makeFromScanUnsupportedMessage: nil)
    }
}
