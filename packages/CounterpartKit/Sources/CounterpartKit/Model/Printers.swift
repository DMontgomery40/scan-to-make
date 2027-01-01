import Foundation

/// Pre-print guidance from the latest progress report for this connection.
public struct PrintAdvisory: Codable, Hashable, Sendable {
    public let code: String
    public let message: String

    public init(code: String, message: String) {
        self.code = code
        self.message = message
    }
}

/// A printer configured in the user's MCPs on the Mac (`GET /v1/objects/printers`). These are
/// configured destinations, not claims about live connectivity. Settings are never duplicated in the app.
public struct PrinterDestination: Codable, Identifiable, Equatable, Hashable, Sendable {
    public var id: String
    public var name: String
    /// `bambu-printer-mcp` or `mcp-3d-printer-server`.
    public var backend: String
    public var model: String?
    public var address: String?
    /// `current` (the Mac app's own configuration) or `mcp-profile`.
    public var source: String
    /// Which client config it came from: claude-code, claude-desktop, cursor, codemode, codex, printer-handoff (PR 1).
    public var origin: String?
    /// ready, monitoring, busy, offline, unknown. Absent on older Macs.
    public var state: String?
    public var stateCheckedAt: String?
    public var printAdvisory: PrintAdvisory?
    /// What its installed MCP can do. Absent until the MCP has connected once since the Mac started (PR 1).
    public var capabilities: Capabilities?
    /// The MCP install that serves it, for `POST /v1/printers/mcp/<mcpId>/update`.
    public var mcpId: String?
    /// The same printer reached through both MCPs, the one in use first (`PUT …/printers/<id>/mcp`). Absent on older Macs.
    public var mcps: [McpChoice]?
    /// Other catalog ids that now stand for this same printer (a duplicate profile, an earlier MCP's id), as the Mac
    /// resolves them. Absent on older Macs.
    public var aliases: [String]?

    /// One MCP that reaches this printer, and the printer's id through it.
    public struct McpChoice: Codable, Equatable, Hashable, Sendable {
        public var backend: String
        public var destinationId: String
        public init(backend: String, destinationId: String) { self.backend = backend; self.destinationId = destinationId }
        /// The MCP as people know it.
        public var name: String { PrinterDestination.mcpName(backend) }
    }

    public struct Capabilities: Codable, Equatable, Hashable, Sendable {
        public struct Server: Codable, Equatable, Hashable, Sendable { public var name: String; public var version: String }
        public struct Update: Codable, Equatable, Hashable, Sendable {
            public var message: String; public var package: String?; public var command: [String]?
            /// The newest published version, when the Mac knows it.
            public var latestVersion: String?
        }
        public var server: Server?
        public var contract: String?
        public var progress: Bool
        public var layers: Bool
        public var statusOnly: Bool?
        /// bambu-tcp, rtsp, http-snapshot, none
        public var camera: String
        /// ams, single, none
        public var filaments: String
        public var pause: Bool
        public var resume: Bool
        public var cancel: Bool
        /// `slice_stl` takes `layer_height`.
        public var quality: Bool
        /// `slice_stl` takes `wall_loops` and `sparse_infill_density`.
        public var strength: Bool
        public var multiColour: Bool?
        /// `slice_stl` takes `repetitions` and really makes them (KAN-214 PR 8b): Print and Estimate take `copies`.
        public var copies: Bool?
        /// `slice_stl` takes `pause_at_layers`: Print takes `pauseBeforeLayers` (the slicer's "Add pause", e.g. for magnets).
        public var layerPauses: Bool?
        public var materialChoice: Bool?
        /// `counterpart_make_plate` arranges independent STL projects on one editable plate.
        public var plateLayout: Bool?
        public var plateFilamentLimit: Int?
        public var filamentPresets: Bool?
        public var customFilaments: Bool?
        public var missing: [String]?
        public var update: Update?
        public var detectedAt: String?

        public init(progress: Bool = true, layers: Bool = true, camera: String = "bambu-tcp", filaments: String = "ams", pause: Bool = true,
                    resume: Bool = true, cancel: Bool = true, quality: Bool = true, strength: Bool = true, update: Update? = nil) {
            self.progress = progress; self.layers = layers; self.camera = camera; self.filaments = filaments; self.pause = pause
            self.resume = resume; self.cancel = cancel; self.quality = quality; self.strength = strength; self.update = update
        }
    }

    public init(id: String, name: String, backend: String, model: String? = nil, address: String? = nil, source: String = "mcp-profile",
                origin: String? = nil, state: String? = nil, capabilities: Capabilities? = nil, printAdvisory: PrintAdvisory? = nil) {
        self.id = id; self.name = name; self.backend = backend; self.model = model; self.address = address; self.source = source
        self.origin = origin; self.state = state; self.capabilities = capabilities
        self.printAdvisory = printAdvisory
    }

    /// The MCP that reaches it, as the user knows it.
    public var via: String { Self.mcpName(backend) }
    public static func mcpName(_ backend: String) -> String { backend == "bambu-printer-mcp" ? "bambu-printer-mcp" : "mcp-3D-printer-server" }
    /// Both MCPs reach it: Settings → Printers offers the choice.
    public var offersMcpChoice: Bool { (mcps?.count ?? 0) > 1 }
    /// Its MCP's slicer takes `pause_at_layers`: the print sheet offers "Before layer N" pauses.
    public var offersLayerPauses: Bool { capabilities?.layerPauses ?? false }
    /// Ready to take a print, when the Mac knows; nil when it hasn't read the printer yet.
    public var isReady: Bool? { state.flatMap { $0 == "unknown" ? nil : $0 == "ready" && !isMonitoring } }
    public var isOffline: Bool { state == "offline" }
    public var isMonitoring: Bool { state == "monitoring" || capabilities?.statusOnly == true }
    /// A saved offline printer stays selected. Resume spool reads once it reconnects.
    /// An unknown state can still be probed, and a busy printer can preview the next job.
    public var canPreparePrint: Bool { !isOffline && !isMonitoring }
    /// An idle monitor cannot accept a print. Live busy and offline states still matter.
    public var displayState: String? { isMonitoring && state == "ready" ? "monitoring" : state }
    /// A connection must actually report a camera before the view asks for frames.
    public var hasCamera: Bool { capabilities.map { $0.camera != "none" } ?? false }
    public var canPause: Bool { capabilities?.pause ?? false }
    public var canResume: Bool { capabilities?.resume ?? false }
    public var canCancel: Bool { capabilities?.cancel ?? false }
    public var offersQuality: Bool { capabilities?.quality ?? false }
    public var offersCopies: Bool { capabilities?.copies ?? false }
    public var offersStrength: Bool { capabilities?.strength ?? false }
    public var offersPlateLayout: Bool { capabilities?.plateLayout == true }
}

/// How a printer's MCP reaches the printer (`GET …/printers/<id>/route`): the MCP's own setting
/// (`counterpart_print_route`, both MCPs) with its own words for each connection. Counterpart keeps no copy.
public struct PrinterConnection: Codable, Equatable, Sendable {
    public struct Option: Codable, Equatable, Hashable, Sendable {
        public var id: String
        public var label: String
        public var available: Bool
        /// True when the MCP can install and configure this connection in place (`setup: true`).
        public var canSetUp: Bool?
        /// Why it can't be chosen, when `available` is false.
        public var reason: String?
        /// What Pause, Resume and Stop do on this connection, in the MCP's words.
        public var controls: String?
        public var offersSetUp: Bool { !available && canSetUp == true }
        public init(id: String, label: String, available: Bool = true, canSetUp: Bool? = nil, reason: String? = nil, controls: String? = nil) {
            self.id = id; self.label = label; self.available = available; self.canSetUp = canSetUp; self.reason = reason; self.controls = controls
        }
    }
    /// `lan`, `cloud`, `developer`, or a newer id the MCP names.
    public var route: String
    public var mode: String
    public var type: String
    public var choices: [String]
    /// Nil from an MCP that reports only `choices`.
    public var options: [Option]?
    public var savedTo: String?
    public init(route: String, mode: String = "", type: String = "", choices: [String], options: [Option]? = nil, savedTo: String? = nil) {
        self.route = route; self.mode = mode; self.type = type; self.choices = choices; self.options = options; self.savedTo = savedTo
    }

    /// Every choice with the MCP's words (including unavailable routes and their setup reasons), or the known names for an MCP without `options`.
    public var shown: [Option] {
        if let options, !options.isEmpty { return options }
        return choices.map { id in Option(id: id, label: Self.fallbackLabel(id)) }
    }
    public var current: Option? { shown.first { $0.id == route } }
    static func fallbackLabel(_ id: String) -> String {
        switch id {
        case "lan": "Local network"
        case "cloud": "Bambu Cloud"
        case "developer": "Local network, Developer Mode"
        case "open_bamboo_networking": "Open Bamboo Networking"
        default: id
        }
    }
}

public struct PrinterCatalog: Codable, Equatable, Sendable {
    public var destinations: [PrinterDestination]
    public var defaultDestinationId: String
    public init(destinations: [PrinterDestination], defaultDestinationId: String) {
        self.destinations = destinations; self.defaultDestinationId = defaultDestinationId
    }
    public func destination(_ id: String?) -> PrinterDestination? {
        destinations.first { $0.id == (id ?? defaultDestinationId) }
    }
    /// The listed printer an id stands for now: itself, or the printer it became after a Printer MCP change
    /// (its id through the other MCP, in `mcps`), or one of the catalog's `aliases` for it (S4: as the Mac resolves them).
    public func listed(_ id: String) -> String? {
        if destinations.contains(where: { $0.id == id }) { return id }
        return destinations.first { $0.mcps?.contains { $0.destinationId == id } == true || $0.aliases?.contains(id) == true }?.id
    }
    /// The printer a saved id stands for now, as the print sheet resolves it: itself, or the printer it became under its
    /// other MCP's id (review F2: matched exactly, the Result row said a listed printer "isn't on your Mac anymore").
    /// Nil id: the default printer.
    public func resolved(_ id: String?) -> PrinterDestination? {
        destination(id.flatMap { listed($0) } ?? id)
    }
}

/// Real editable slicer parameters stored on a Filament Library profile and compiled for the slicer.
public struct FilamentSlicerSettings: Codable, Equatable, Hashable, Sendable {
    public var nozzleTempInitial: Int?
    public var nozzleTemp: Int?
    public var nozzleTempMin: Int?
    public var nozzleTempMax: Int?
    public var bedTempTexturedInitial: Int?
    public var bedTempTextured: Int?
    public var bedTempSmoothInitial: Int?
    public var bedTempSmooth: Int?
    public var bedTempCoolInitial: Int?
    public var bedTempCool: Int?
    public var bedTempSuperTackInitial: Int?
    public var bedTempSuperTack: Int?
    public var bedTempEngInitial: Int?
    public var bedTempEng: Int?
    public var chamberTemp: Int?
    public var softeningTemp: Int?
    public var flowRatio: Double?
    public var maxVolumetricSpeed: Double?
    public var pressureAdvance: Double?
    public var diameterMm: Double?
    public var density: Double?
    public var shrinkagePct: Double?
    public var costPerKg: Double?
    public var fanMinSpeed: Int?
    public var fanMaxSpeed: Int?
    public var noCoolingFirstLayers: Int?
    public var fullFanSpeedLayer: Int?
    public var slowDownLayerTime: Double?
    public var slowDownMinSpeed: Double?
    public var overhangFanSpeed: Int?
    public var auxFanSpeed: Int?
    public var exhaustFanSpeed: Int?
    public var retractionLength: Double?
    public var retractionSpeed: Double?
    public var zHop: Double?
    public var wipe: Bool?
    public var wipeDistance: Double?
    public var dryingTemp: Int?
    public var dryingHours: Int?
    public var requiredNozzleHrc: Int?

    public init(
        nozzleTempInitial: Int? = nil, nozzleTemp: Int? = nil, nozzleTempMin: Int? = nil, nozzleTempMax: Int? = nil,
        bedTempTexturedInitial: Int? = nil, bedTempTextured: Int? = nil,
        bedTempSmoothInitial: Int? = nil, bedTempSmooth: Int? = nil,
        bedTempCoolInitial: Int? = nil, bedTempCool: Int? = nil,
        bedTempSuperTackInitial: Int? = nil, bedTempSuperTack: Int? = nil,
        bedTempEngInitial: Int? = nil, bedTempEng: Int? = nil,
        chamberTemp: Int? = nil, softeningTemp: Int? = nil,
        flowRatio: Double? = nil, maxVolumetricSpeed: Double? = nil, pressureAdvance: Double? = nil,
        diameterMm: Double? = nil, density: Double? = nil, shrinkagePct: Double? = nil, costPerKg: Double? = nil,
        fanMinSpeed: Int? = nil, fanMaxSpeed: Int? = nil, noCoolingFirstLayers: Int? = nil, fullFanSpeedLayer: Int? = nil,
        slowDownLayerTime: Double? = nil, slowDownMinSpeed: Double? = nil, overhangFanSpeed: Int? = nil,
        auxFanSpeed: Int? = nil, exhaustFanSpeed: Int? = nil,
        retractionLength: Double? = nil, retractionSpeed: Double? = nil, zHop: Double? = nil, wipe: Bool? = nil, wipeDistance: Double? = nil,
        dryingTemp: Int? = nil, dryingHours: Int? = nil, requiredNozzleHrc: Int? = nil
    ) {
        self.nozzleTempInitial = nozzleTempInitial; self.nozzleTemp = nozzleTemp
        self.nozzleTempMin = nozzleTempMin; self.nozzleTempMax = nozzleTempMax
        self.bedTempTexturedInitial = bedTempTexturedInitial; self.bedTempTextured = bedTempTextured
        self.bedTempSmoothInitial = bedTempSmoothInitial; self.bedTempSmooth = bedTempSmooth
        self.bedTempCoolInitial = bedTempCoolInitial; self.bedTempCool = bedTempCool
        self.bedTempSuperTackInitial = bedTempSuperTackInitial; self.bedTempSuperTack = bedTempSuperTack
        self.bedTempEngInitial = bedTempEngInitial; self.bedTempEng = bedTempEng
        self.chamberTemp = chamberTemp; self.softeningTemp = softeningTemp
        self.flowRatio = flowRatio; self.maxVolumetricSpeed = maxVolumetricSpeed; self.pressureAdvance = pressureAdvance
        self.diameterMm = diameterMm; self.density = density; self.shrinkagePct = shrinkagePct; self.costPerKg = costPerKg
        self.fanMinSpeed = fanMinSpeed; self.fanMaxSpeed = fanMaxSpeed
        self.noCoolingFirstLayers = noCoolingFirstLayers; self.fullFanSpeedLayer = fullFanSpeedLayer
        self.slowDownLayerTime = slowDownLayerTime; self.slowDownMinSpeed = slowDownMinSpeed
        self.overhangFanSpeed = overhangFanSpeed; self.auxFanSpeed = auxFanSpeed; self.exhaustFanSpeed = exhaustFanSpeed
        self.retractionLength = retractionLength; self.retractionSpeed = retractionSpeed
        self.zHop = zHop; self.wipe = wipe; self.wipeDistance = wipeDistance
        self.dryingTemp = dryingTemp; self.dryingHours = dryingHours; self.requiredNozzleHrc = requiredNozzleHrc
    }

    public var isEmpty: Bool {
        jsonDictionary.isEmpty
    }

    public var jsonDictionary: [String: Any] {
        var d: [String: Any] = [:]
        if let v = nozzleTempInitial { d["nozzleTempInitial"] = v }
        if let v = nozzleTemp { d["nozzleTemp"] = v }
        if let v = nozzleTempMin { d["nozzleTempMin"] = v }
        if let v = nozzleTempMax { d["nozzleTempMax"] = v }
        if let v = bedTempTexturedInitial { d["bedTempTexturedInitial"] = v }
        if let v = bedTempTextured { d["bedTempTextured"] = v }
        if let v = bedTempSmoothInitial { d["bedTempSmoothInitial"] = v }
        if let v = bedTempSmooth { d["bedTempSmooth"] = v }
        if let v = bedTempCoolInitial { d["bedTempCoolInitial"] = v }
        if let v = bedTempCool { d["bedTempCool"] = v }
        if let v = bedTempSuperTackInitial { d["bedTempSuperTackInitial"] = v }
        if let v = bedTempSuperTack { d["bedTempSuperTack"] = v }
        if let v = bedTempEngInitial { d["bedTempEngInitial"] = v }
        if let v = bedTempEng { d["bedTempEng"] = v }
        if let v = chamberTemp { d["chamberTemp"] = v }
        if let v = softeningTemp { d["softeningTemp"] = v }
        if let v = flowRatio { d["flowRatio"] = v }
        if let v = maxVolumetricSpeed { d["maxVolumetricSpeed"] = v }
        if let v = pressureAdvance { d["pressureAdvance"] = v }
        if let v = diameterMm { d["diameterMm"] = v }
        if let v = density { d["density"] = v }
        if let v = shrinkagePct { d["shrinkagePct"] = v }
        if let v = costPerKg { d["costPerKg"] = v }
        if let v = fanMinSpeed { d["fanMinSpeed"] = v }
        if let v = fanMaxSpeed { d["fanMaxSpeed"] = v }
        if let v = noCoolingFirstLayers { d["noCoolingFirstLayers"] = v }
        if let v = fullFanSpeedLayer { d["fullFanSpeedLayer"] = v }
        if let v = slowDownLayerTime { d["slowDownLayerTime"] = v }
        if let v = slowDownMinSpeed { d["slowDownMinSpeed"] = v }
        if let v = overhangFanSpeed { d["overhangFanSpeed"] = v }
        if let v = auxFanSpeed { d["auxFanSpeed"] = v }
        if let v = exhaustFanSpeed { d["exhaustFanSpeed"] = v }
        if let v = retractionLength { d["retractionLength"] = v }
        if let v = retractionSpeed { d["retractionSpeed"] = v }
        if let v = zHop { d["zHop"] = v }
        if let v = wipe { d["wipe"] = v }
        if let v = wipeDistance { d["wipeDistance"] = v }
        if let v = dryingTemp { d["dryingTemp"] = v }
        if let v = dryingHours { d["dryingHours"] = v }
        if let v = requiredNozzleHrc { d["requiredNozzleHrc"] = v }
        return d
    }
}

/// An installed Bambu Studio / OrcaSlicer / PrusaSlicer preset (`GET /v1/filaments/presets`).
public struct FilamentPreset: Codable, Identifiable, Equatable, Hashable, Sendable {
    public let id: String
    public let displayName: String
    public let vendor: String
    public let material: String
    public let source: String
    public let inherits: String?
    public let filamentId: String?
    public let defaultColour: String?
    public let defaultOpacity: FilamentOpacity
    public let settings: FilamentSlicerSettings

    public init(id: String, displayName: String, vendor: String, material: String, source: String,
                inherits: String? = nil, filamentId: String? = nil, defaultColour: String? = nil,
                defaultOpacity: FilamentOpacity = .opaque, settings: FilamentSlicerSettings = .init()) {
        self.id = id; self.displayName = displayName; self.vendor = vendor; self.material = material
        self.source = source; self.inherits = inherits; self.filamentId = filamentId
        self.defaultColour = defaultColour; self.defaultOpacity = defaultOpacity; self.settings = settings
    }
}

public struct FilamentPresetsCatalog: Codable, Equatable, Sendable {
    public let slicer: String?
    public let model: String?
    public let nozzleDiameter: String?
    public let presets: [FilamentPreset]
    public let fallbackDefaults: [String: FilamentSlicerSettings]

    public init(slicer: String? = nil, model: String? = nil, nozzleDiameter: String? = nil,
                presets: [FilamentPreset] = [], fallbackDefaults: [String: FilamentSlicerSettings] = [:]) {
        self.slicer = slicer; self.model = model; self.nozzleDiameter = nozzleDiameter
        self.presets = presets; self.fallbackDefaults = fallbackDefaults
    }
}

/// A slicer-backed filament profile in the user's shared Filament Library (`GET`/`POST` `/v1/filaments`).
public struct SpareFilament: Codable, Sendable, Identifiable, Equatable, Hashable {
    public let id: String
    public let material: String
    public let colour: String
    public let opacity: FilamentOpacity?
    public let name: String?
    public let vendor: String?
    public let finish: String?
    public let basePreset: String?
    public let filamentId: String?
    public let settings: FilamentSlicerSettings?
    public let notes: String?
    public let source: String?

    public init(id: String, material: String, colour: String, name: String? = nil,
                opacity: FilamentOpacity? = nil, vendor: String? = nil, finish: String? = nil,
                basePreset: String? = nil, filamentId: String? = nil,
                settings: FilamentSlicerSettings? = nil, notes: String? = nil, source: String? = nil) {
        self.id = id
        self.material = material
        self.colour = colour
        self.opacity = opacity
        self.name = name
        self.vendor = vendor
        self.finish = finish
        self.basePreset = basePreset
        self.filamentId = filamentId
        self.settings = settings
        self.notes = notes
        self.source = source
    }

    public var resolvedOpacity: FilamentOpacity {
        opacity ?? .infer(colour: colour, name: [name, finish, material].compactMap { $0 }.joined(separator: " "))
    }

    public var rgb: (red: Double, green: Double, blue: Double) {
        let hex = colour.hasPrefix("#") ? String(colour.dropFirst()) : colour
        let value = Int(hex.prefix(6), radix: 16) ?? 0
        return (Double((value >> 16) & 255) / 255, Double((value >> 8) & 255) / 255, Double(value & 255) / 255)
    }

    public var rgba: (red: Double, green: Double, blue: Double, alpha: Double) {
        let base = rgb
        let hex = colour.hasPrefix("#") ? String(colour.dropFirst()) : colour
        if hex.count == 8, let a = Int(hex.suffix(2), radix: 16) {
            return (base.red, base.green, base.blue, Double(a) / 255)
        }
        return (base.red, base.green, base.blue, resolvedOpacity == .clear ? 0 : resolvedOpacity == .translucent ? 0.5 : 1)
    }

    /// Short plain summary of the real slicer temperatures and volumetric speed when configured.
    public var settingsSummary: String? {
        guard let s = settings else { return nil }
        var parts: [String] = []
        if let nozzle = s.nozzleTemp ?? s.nozzleTempInitial {
            if let bed = s.bedTempTextured ?? s.bedTempSmooth {
                parts.append("\(nozzle)°C / \(bed)°C")
            } else {
                parts.append("\(nozzle)°C")
            }
        }
        if let mvs = s.maxVolumetricSpeed {
            let formatted = mvs.truncatingRemainder(dividingBy: 1) == 0 ? "\(Int(mvs))" : String(format: "%.1f", mvs)
            parts.append("\(formatted) mm³/s")
        }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }
}

public struct SpareFilamentForm: Sendable, Equatable {
    public let id: String?
    public var material: String
    public var colour: String
    public var opacity: FilamentOpacity
    public var name: String
    public var vendor: String
    public var finish: String
    public var basePreset: String?
    public var filamentId: String?
    public var settings: FilamentSlicerSettings
    public var notes: String
    public var source: String?

    public init(_ spool: SpareFilament? = nil) {
        id = spool?.id
        material = spool?.material ?? ""
        colour = spool?.colour ?? "#808080"
        opacity = spool?.resolvedOpacity ?? .opaque
        name = spool?.name ?? ""
        vendor = spool?.vendor ?? ""
        finish = spool?.finish ?? ""
        basePreset = spool?.basePreset
        filamentId = spool?.filamentId
        settings = spool?.settings ?? .init()
        notes = spool?.notes ?? ""
        source = spool?.source
    }

    public mutating func apply(preset: FilamentPreset) {
        material = preset.material
        vendor = preset.vendor
        if name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            name = preset.displayName
        }
        basePreset = preset.id
        filamentId = preset.filamentId
        opacity = preset.defaultOpacity
        if let defaultColour = preset.defaultColour {
            colour = defaultColour
        } else if preset.defaultOpacity == .clear {
            colour = "#00000000"
        }
        settings = preset.settings
        source = preset.source == "user" ? "slicer-import" : "preset"
    }

    public var hex: String? {
        if opacity == .clear { return "#00000000" }
        var value = colour.trimmingCharacters(in: .whitespacesAndNewlines)
        if value.hasPrefix("#") { value.removeFirst() }
        guard (value.utf8.count == 6 || value.utf8.count == 8), value.allSatisfy({ $0.isASCII && $0.isHexDigit }) else { return nil }
        let rgb = String(value.prefix(6)).uppercased()
        switch opacity {
        case .opaque:
            return "#" + rgb
        case .translucent:
            let alpha: String = value.utf8.count == 8 ? {
                let raw = Int(value.suffix(2), radix: 16) ?? 0x80
                return raw > 0 && raw < 0xF0 ? String(value.suffix(2)).uppercased() : "80"
            }() : "80"
            return "#" + rgb + alpha
        case .clear:
            return "#00000000"
        }
    }
    public var trimmedMaterial: String { material.trimmingCharacters(in: .whitespacesAndNewlines) }
    public var trimmedName: String { name.trimmingCharacters(in: .whitespacesAndNewlines) }
    public var trimmedVendor: String { vendor.trimmingCharacters(in: .whitespacesAndNewlines) }
    public var trimmedFinish: String { finish.trimmingCharacters(in: .whitespacesAndNewlines) }
    public var trimmedNotes: String { notes.trimmingCharacters(in: .whitespacesAndNewlines) }
    public var problem: String? {
        if trimmedMaterial.isEmpty { return "Enter the material printed on the spool." }
        if trimmedMaterial.utf16.count > 48 { return "Use up to 48 characters for the material." }
        if hex == nil { return "Choose a color or enter six hex digits, such as #7C4F35." }
        if trimmedName.utf16.count > 80 { return "Use up to 80 characters for the name." }
        if trimmedVendor.utf16.count > 64 { return "Use up to 64 characters for the brand." }
        if trimmedFinish.utf16.count > 48 { return "Use up to 48 characters for the finish." }
        if trimmedNotes.utf16.count > 240 { return "Use up to 240 characters for notes." }
        let hidden = CharacterSet.controlCharacters.union(.newlines)
        if [trimmedMaterial, trimmedName, trimmedVendor, trimmedFinish, trimmedNotes].contains(where: { $0.rangeOfCharacter(from: hidden) != nil }) {
            return "Enter each label on one line using visible characters."
        }
        if let lo = settings.nozzleTempMin, let hi = settings.nozzleTempMax, lo > hi {
            return "Minimum nozzle temperature cannot exceed the maximum."
        }
        if let t = settings.nozzleTemp, let hi = settings.nozzleTempMax, t > hi {
            return "Nozzle temperature cannot exceed the maximum."
        }
        if let t0 = settings.nozzleTempInitial, let hi = settings.nozzleTempMax, t0 > hi {
            return "First-layer nozzle temperature cannot exceed the maximum."
        }
        if let fmin = settings.fanMinSpeed, let fmax = settings.fanMaxSpeed, fmin > fmax {
            return "Minimum fan speed cannot exceed maximum fan speed."
        }
        return nil
    }

    public var jsonBody: [String: Any] {
        var body: [String: Any] = ["material": trimmedMaterial, "colour": hex ?? "#808080", "opacity": opacity.rawValue]
        if let id { body["id"] = id }
        if !trimmedName.isEmpty { body["name"] = trimmedName }
        if !trimmedVendor.isEmpty { body["vendor"] = trimmedVendor }
        if !trimmedFinish.isEmpty { body["finish"] = trimmedFinish }
        if let basePreset = basePreset?.trimmingCharacters(in: .whitespacesAndNewlines), !basePreset.isEmpty {
            body["basePreset"] = basePreset
        }
        if let filamentId = filamentId?.trimmingCharacters(in: .whitespacesAndNewlines), !filamentId.isEmpty {
            body["filamentId"] = filamentId
        }
        let s = settings.jsonDictionary
        if !s.isEmpty { body["settings"] = s }
        if !trimmedNotes.isEmpty { body["notes"] = trimmedNotes }
        if let source { body["source"] = source }
        return body
    }
}

/// One library model selected for Print Together. The filament number identifies a colour group on this plate.
public struct PlateLayoutItem: Codable, Equatable, Sendable {
    public let id: String
    public let updatedAtMs: Double
    public let filament: Int

    public init(id: String, updatedAtMs: Double, filament: Int) {
        self.id = id
        self.updatedAtMs = updatedAtMs
        self.filament = filament
    }
}

/// A spool the printer reports (`GET /v1/objects/<id>/filaments`): an AMS slot or the external spool.
public struct PrinterFilament: Codable, Identifiable, Equatable, Hashable, Sendable, LoadedSpool {
    /// Library profiles allowed by the printer service. Nil means the service
    /// predates these results. An empty list explicitly selects none.
    public var compatibleLibraryIds: [String]?
    /// A unique equivalent in the library for this live report. Display only.
    public var libraryFilamentId: String?
    public var slot: Int
    /// `#RRGGBB` or `#RRGGBBAA`.
    public var colour: String
    public var opacity: FilamentOpacity?
    public var material: String
    public var name: String
    public var filamentId: String
    public var destinationId: String
    /// The printer service’s proposal and its explanation. Display only.
    public var suggested: Bool?
    public var suggestion: String?
    /// Where the spool sits, in the printer MCP's own words; nil from an older Mac.
    public var label: String?
    /// Which spools can feed one print together (`ams`, `external`), as the printer MCP groups them.
    public var feed: String?
    /// What to do by hand to load it, in the companion's words. Shown, and sent back exactly with this spool: that is how the
    /// companion knows the step was on the sheet.
    public var manualFeedNote: String?
    public var id: Int { slot }

    public init(slot: Int, colour: String, material: String, name: String, filamentId: String, destinationId: String, suggested: Bool? = nil,
                label: String? = nil, feed: String? = nil, manualFeedNote: String? = nil, opacity: FilamentOpacity? = nil) {
        self.slot = slot; self.colour = colour; self.opacity = opacity; self.material = material; self.name = name; self.filamentId = filamentId
        self.destinationId = destinationId; self.suggested = suggested; self.label = label; self.feed = feed
        self.manualFeedNote = manualFeedNote
    }

    public var resolvedOpacity: FilamentOpacity { opacity ?? .infer(colour: colour, name: "\(name) \(material)") }

    public var rgba: (red: Double, green: Double, blue: Double, alpha: Double) {
        let base = rgb
        let hex = colour.hasPrefix("#") ? String(colour.dropFirst()) : colour
        if hex.count == 8, let a = Int(hex.suffix(2), radix: 16) {
            return (base.red, base.green, base.blue, Double(a) / 255)
        }
        return (base.red, base.green, base.blue, resolvedOpacity == .clear ? 0 : resolvedOpacity == .translucent ? 0.5 : 1)
    }

    public var isExternal: Bool { feed == "external" }
    /// The printer MCP's label for the spool; its material from an older Mac that doesn't send one.
    public var slotLabel: String { label ?? material }
    /// The spool as a person reads it: the printer MCP's name ("Sunflower Yellow PLA Basic"), which already says its material.
    public var spoolName: String { label != nil ? name : "\(material) \(displayName)" }
    /// "<label> · <name>", both the printer MCP's.
    public var title: String { label.map { "\($0) · \(name)" } ?? spoolName }
    /// Short slot token without nozzle suffix or rack prefix ("AMS-3H 1 · 0.4 mm Standard" → "1", "8-Ext" → "8-Ext").
    public var shortSlotLabel: String { SpoolChipWords.shortSlot(from: slotLabel, isExternal: isExternal) }
    /// Concise top chip line ("1 · PLA", "7 · PETG", "8-Ext · TPU").
    public var chipSlotMaterial: String { SpoolChipWords.slotMaterial(slotLabel: slotLabel, material: material, isExternal: isExternal) }
    /// Concise second chip line ("Blue Gray", "Sunflower Yellow", "Pink", "Clear").
    public var chipColorName: String { SpoolChipWords.colorName(name: name, material: material) }

    /// The spool's name without its colour code or a repeated material ("Bambu PLA Basic #FFFFFF" → "Bambu PLA Basic").
    public var displayName: String {
        var text = name.replacingOccurrences(of: #"\s*#[0-9a-fA-F]{6,8}\s*$"#, with: "", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let suffix = " " + material
        if text.count > suffix.count, text.uppercased().hasSuffix(suffix.uppercased()) { text.removeLast(suffix.count) }
        return text.isEmpty ? material : text
    }

    /// This tray as the companion takes it in `filament`/`filaments`: the same identity it reported, and its loading note
    /// when it has one. No key otherwise, so an ordinary spool is what every companion accepts.
    var jsonObject: [String: Any] {
        var tray: [String: Any] = ["slot": slot, "colour": colour, "material": material, "name": name,
                                   "filamentId": filamentId, "destinationId": destinationId]
        if let opacity { tray["opacity"] = opacity.rawValue }
        if let manualFeedNote { tray["manualFeedNote"] = manualFeedNote }
        return tray
    }

    /// Red, green, blue in 0…1, from `colour`.
    public var rgb: (red: Double, green: Double, blue: Double) {
        let hex = colour.hasPrefix("#") ? String(colour.dropFirst()) : colour
        let value = Int(hex.prefix(6), radix: 16) ?? 0
        return (Double((value >> 16) & 255) / 255, Double((value >> 8) & 255) / 255, Double(value & 255) / 255)
    }
}

/// What a printer has loaded (`GET /v1/objects/<id>/filaments`): the spools to choose from, and the ones it can't use now.
public typealias LoadedSpools = SpoolReport<PrinterFilament>
public typealias FilamentMenu = LoadedSpools

/// One filament of a multi-part model, with the spool the Mac suggests for it
/// (`GET /v1/objects/<id>/colour-mapping`; the same shape the Mac app reads over its control socket).
public struct ModelColourFilament: Codable, Identifiable, Equatable, Hashable, Sendable, SpoolPart {
    /// 1-based project filament, as the 3MF numbers them.
    public var index: Int
    public var name: String?
    /// The colour this part belongs in, `#RRGGBB`, when the model or its design pass says one.
    public var colour: String?
    public var material: String?
    /// The suggested spool's absolute slot; nil when nothing is loaded.
    public var slot: Int?
    /// How far the suggested spool's colour is from `colour` (0 exact); nil when the colour is unknown.
    public var distance: Double?
    public var materialMismatch: Bool?
    /// No colour was known: the suggestion is only a starting point.
    public var guessed: Bool?
    /// The printer MCP's verdict on its proposal (`same-colour`, `closest`, `no-colour`, `none`) and what the person should know.
    public var verdict: String?
    public var note: String?
    public var id: Int { index }
    public init(index: Int, name: String? = nil, colour: String? = nil, material: String? = nil, slot: Int? = nil,
                distance: Double? = nil, materialMismatch: Bool? = nil, guessed: Bool? = nil, verdict: String? = nil, note: String? = nil) {
        self.index = index; self.name = name; self.colour = colour; self.material = material
        self.slot = slot; self.distance = distance; self.materialMismatch = materialMismatch; self.guessed = guessed
        self.verdict = verdict; self.note = note
    }
}

/// A multi-part model's filaments and the printer's loaded spools: which spool each colour prints from. What is suggested,
/// kept, sent and ready is `SpoolMapping`'s.
public struct ColourMapping: Decodable, Equatable, Sendable, SpoolMapping {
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

/// The print sheet's choices, sent as chosen: the printer MCP turns them into its slicer's settings. The sheet shows
/// the numbers only from the slice the MCP reports.
public enum PrintQuality: String, CaseIterable, Codable, Sendable {
    case draft, standard, fine
    public var title: String { rawValue.capitalized }
}

public enum PrintStrength: String, CaseIterable, Codable, Sendable {
    case standard, strong, max
    public var title: String { rawValue.capitalized }
}

/// Which filament a print uses (`colour` in `POST …/print`).
public enum PrintColour: Equatable, Sendable {
    /// A tray the printer reported, sent as the full tray identity every companion accepts.
    case tray(PrinterFilament)
    /// The tray the Mac suggested, kept: the MCP matches the AMS itself.
    case auto
    /// The external spool, not the AMS.
    case external
    /// A printer that doesn't report its filament: the material, so the Mac slices at the right temperatures.
    case material(String)

    var json: (key: String, value: Any) {
        switch self {
        case .tray(let f): ("filament", f.jsonObject)
        case .auto: ("colour", ["auto": true])
        case .external: ("colour", ["external": true])
        case .material(let m): ("colour", ["material": m])
        }
    }
}

/// What the print sheet sends with Print.
public struct PrintChoice: Equatable, Sendable {
    /// Nil leaves the filament to the MCP's own defaults.
    public var colour: PrintColour?
    public var quality: PrintQuality
    public var strength: PrintStrength
    /// The previous print may have reached the printer, and you said it isn't printing this.
    public var checked: Bool
    /// The check you answered (`PrinterCheck.id`), as the sheet showed it: sent only with `checked`, and only when the Mac
    /// named one, because an older Mac refuses the key.
    public var printCheckId: String?
    /// How many on the plate (`slice_stl` `repetitions`), only when you chose a number: nil leaves the printer
    /// profile's own count (KAN-214 #230).
    public var copies: Int?
    /// The layers the printer stops before (the slicer's "Add pause", for magnets or nuts). Empty: no pause, and
    /// no key, so the body stays one every companion accepts.
    public var pauseBeforeLayers: [Int]
    /// A multi-part 3MF: the spool chosen for each of the model's filaments, in filament order. Sent instead
    /// of `colour` (never both), with the model version those choices were made against.
    public var filaments: [PrinterFilament]
    public var filamentsModelVersion: String?
    /// The sheet's estimate (`SliceEstimate.sliceSha256`): the Mac prints exactly that sliced file, the one its preview showed.
    public var sliceSha256: String?
    /// That same estimate's design (`SliceEstimate.designId`), never the project's: sent only with its slice, and only when
    /// the estimate named one, because an older Mac refuses the key.
    public var designId: String?
    /// Optional Filament Library profile override for a single-spool / fixed-feed print.
    public var libraryFilamentId: String?
    /// Optional positional Filament Library profile overrides for a multi-part print.
    public var libraryFilamentIds: [String?]?
    public init(colour: PrintColour?, quality: PrintQuality = .standard, strength: PrintStrength = .standard, checked: Bool = false, copies: Int? = nil,
                pauseBeforeLayers: [Int] = [], filaments: [PrinterFilament] = [], filamentsModelVersion: String? = nil, sliceSha256: String? = nil,
                designId: String? = nil, printCheckId: String? = nil,
                libraryFilamentId: String? = nil, libraryFilamentIds: [String?]? = nil) {
        self.printCheckId = printCheckId
        self.colour = colour; self.quality = quality; self.strength = strength; self.checked = checked; self.copies = copies.map { max(1, $0) }
        self.pauseBeforeLayers = Array(Array(Set(pauseBeforeLayers.filter { $0 >= 2 })).sorted().prefix(Self.maxPauses))
        self.filaments = filaments; self.filamentsModelVersion = filamentsModelVersion; self.sliceSha256 = sliceSha256; self.designId = designId
        self.libraryFilamentId = libraryFilamentId; self.libraryFilamentIds = libraryFilamentIds
    }
    public init(filament: PrinterFilament, quality: PrintQuality = .standard, strength: PrintStrength = .standard, checked: Bool = false, copies: Int? = nil) {
        self.init(colour: .tray(filament), quality: quality, strength: strength, checked: checked, copies: copies)
    }
    /// The companion takes at most 16 pauses.
    public static let maxPauses = 16

    /// The `POST …/print` body. Standard quality and strength send nothing (the MCP's preset decides), and a
    /// chosen tray goes as `filament`, so a plain print is the body every companion accepts.
    public var body: [String: Any] {
        var json: [String: Any] = ["checked": checked]
        if checked, let printCheckId { json["printCheckId"] = printCheckId }
        if !filaments.isEmpty {
            json["filaments"] = filaments.map(\.jsonObject)
            if let filamentsModelVersion { json["filamentsModelVersion"] = filamentsModelVersion }
        } else if let colour { json[colour.json.key] = colour.json.value }
        if quality != .standard { json["quality"] = quality.rawValue }
        if strength != .standard { json["strength"] = strength.rawValue }
        // Only a number you chose; otherwise the printer profile's count applies.
        if let copies { json["copies"] = copies }
        let pauses = Array(Array(Set(pauseBeforeLayers.filter { $0 >= 2 })).sorted().prefix(Self.maxPauses))
        if !pauses.isEmpty { json["pauseBeforeLayers"] = pauses }
        if let sliceSha256 {
            json["sliceSha256"] = sliceSha256
            if let designId { json["designId"] = designId }
        }
        if let libraryFilamentId { json["libraryFilamentId"] = libraryFilamentId }
        if let libraryFilamentIds, libraryFilamentIds.contains(where: { $0 != nil }) {
            json["libraryFilamentIds"] = libraryFilamentIds.map { $0 as Any }
        }
        return json
    }
}

extension PrinterDestination {
    /// "1.4.2 → 1.5.0" when the installed MCP is behind the newest version; nil when it's current or unknown.
    public var updateWords: String? {
        guard let installed = capabilities?.server?.version, let latest = capabilities?.update?.latestVersion,
              Self.isOlder(installed, than: latest) else { return nil }
        return "\(installed) → \(latest)"
    }

    /// Dotted version order: 1.4.10 is newer than 1.4.9.
    public static func isOlder(_ a: String, than b: String) -> Bool {
        let x = a.split(separator: ".").map { Int($0.prefix { $0.isNumber }) ?? 0 }, y = b.split(separator: ".").map { Int($0.prefix { $0.isNumber }) ?? 0 }
        for i in 0..<max(x.count, y.count) {
            let l = i < x.count ? x[i] : 0, r = i < y.count ? y[i] : 0
            if l != r { return l < r }
        }
        return false
    }
}


/// Readiness is independent of job progress. A monitor can be idle without accepting prints.
public enum PrinterReadiness {
    public static func label(_ state: String?) -> String {
        switch state {
        case "monitoring": return "Monitoring"
        case "ready": return "Ready"
        case "busy": return "Busy"
        case "offline": return "Offline"
        default: return "Not checked yet"
        }
    }
}
