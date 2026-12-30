import Foundation
import CounterpartKit

public enum JSONValue: Codable, Sendable, Equatable {
    case object([String: JSONValue]), array([JSONValue]), string(String), number(Double), bool(Bool), null
    public init(from decoder: Decoder) throws {
        let value = try decoder.singleValueContainer()
        if value.decodeNil() { self = .null }
        else if let v = try? value.decode(Bool.self) { self = .bool(v) }
        else if let v = try? value.decode(Double.self) { self = .number(v) }
        else if let v = try? value.decode(String.self) { self = .string(v) }
        else if let v = try? value.decode([JSONValue].self) { self = .array(v) }
        else { self = .object(try value.decode([String: JSONValue].self)) }
    }
    public func encode(to encoder: Encoder) throws {
        var value = encoder.singleValueContainer()
        switch self {
        case .object(let v): try value.encode(v)
        case .array(let v): try value.encode(v)
        case .string(let v): try value.encode(v)
        case .number(let v): try value.encode(v)
        case .bool(let v): try value.encode(v)
        case .null: try value.encodeNil()
        }
    }
    public var string: String? { if case .string(let value) = self { return value }; return nil }
}
public struct ControlStatus: Decodable, Sendable {
    public struct Capabilities: Decodable, Sendable, Equatable {
        public let capture: Bool, cleanup: Bool, printerHandoff: Bool
        /// Nearby pairing (MAC-5): poll `nearbyRequests()` while true. False from a companion that predates it.
        public let nearbyPairing: Bool
        /// `objects.create` and `objects.addFile`: projects can start on this Mac.
        public let objectsCreate: Bool
        public let allowIncompleteCapture: Bool
        /// `events.wait`: the event log.
        public let events: Bool
        /// Pause, resume and cancel a running print.
        public let printControl: Bool
        /// Quality, strength and colour on `objects.print`, and `objects.estimate`.
        public let printSettings: Bool
        /// Title, kind, Ask, what changed, pass stages and estimates, and the design engine.
        public let structuredPasses: Bool
        /// The printer's confirmation is relayed with every elicitation field type, and answered with typed values.
        public let genericConfirmations: Bool
        /// `printers.updateMcp` and the `mcp.update.*` events.
        public let mcpUpdates: Bool
        /// Published models: `objects.create {url}`, `file` and `choice` Asks, `kind: "model"` files.
        public let publishedModels: Bool
        /// Project Settings: `objects.settings.set {id, status | archived}`, the Done state.
        public let projectPreferences: Bool
        public let projectSettings: Bool
        public let projectRename: Bool
        public let messagePhotos: Bool
        /// `messageId` on `objects.correct`: the companion records a note once per id.
        public let messageIds: Bool
        /// `copies` on `objects.print` and `objects.estimate`.
        public let printCopies: Bool
        /// Settings → Printers: `printers.mcps`, Download (`printers.installMcp`), and finding and adding printers.
        public let printerSetup: Bool
        /// `printers.setDefault`, and `expectedDestinationId` on `objects.print` (#913).
        public let defaultPrinter: Bool
        /// A reviewable draft from a spool label via filaments.identify.
        public let filamentPhotoScan: Bool
        /// `destinationId` on `objects.create` and `objects.makeFromScan`.
        public let targetPrinterOnCreate: Bool
        /// `photos` and `deferStart` on `objects.makeFromScan`.
        public let makeFromScanPhotos: Bool
        /// `objects.cachedEstimate` and `clientId` on `objects.estimate`.
        public let cachedEstimate: Bool
        private enum CodingKeys: String, CodingKey { case capture, cleanup, printerHandoff, nearbyPairing, objectsCreate, allowIncompleteCapture, events, printControl, printSettings, structuredPasses, genericConfirmations, mcpUpdates, publishedModels, projectPreferences, projectSettings, projectRename, messagePhotos, messageIds, printCopies, printerSetup, defaultPrinter, targetPrinterOnCreate, filamentPhotoScan, makeFromScanPhotos, cachedEstimate }
        public init(capture: Bool = true, cleanup: Bool = true, printerHandoff: Bool = true, nearbyPairing: Bool = false,
                    objectsCreate: Bool = false, events: Bool = false, printControl: Bool = false, printSettings: Bool = false,
                    structuredPasses: Bool = false, genericConfirmations: Bool = false, mcpUpdates: Bool = false, publishedModels: Bool = false,
                    projectPreferences: Bool = false, projectSettings: Bool = false, projectRename: Bool = false, messagePhotos: Bool = false, printCopies: Bool = false, printerSetup: Bool = false, messageIds: Bool = false, defaultPrinter: Bool = false, targetPrinterOnCreate: Bool = false, filamentPhotoScan: Bool = false, allowIncompleteCapture: Bool = false, makeFromScanPhotos: Bool = false, cachedEstimate: Bool = false) {
            self.filamentPhotoScan = filamentPhotoScan
            self.capture = capture; self.cleanup = cleanup; self.printerHandoff = printerHandoff; self.nearbyPairing = nearbyPairing
            self.allowIncompleteCapture = allowIncompleteCapture
            self.objectsCreate = objectsCreate; self.events = events; self.printControl = printControl; self.printSettings = printSettings
            self.structuredPasses = structuredPasses; self.genericConfirmations = genericConfirmations; self.mcpUpdates = mcpUpdates
            self.publishedModels = publishedModels; self.projectPreferences = projectPreferences; self.projectSettings = projectSettings; self.projectRename = projectRename; self.messagePhotos = messagePhotos; self.printCopies = printCopies
            self.printerSetup = printerSetup; self.messageIds = messageIds; self.defaultPrinter = defaultPrinter; self.targetPrinterOnCreate = targetPrinterOnCreate; self.makeFromScanPhotos = makeFromScanPhotos; self.cachedEstimate = cachedEstimate
        }
        public init(from decoder: Decoder) throws {
            let values = try decoder.container(keyedBy: CodingKeys.self)
            capture = try values.decode(Bool.self, forKey: .capture)
            cleanup = try values.decode(Bool.self, forKey: .cleanup)
            printerHandoff = try values.decode(Bool.self, forKey: .printerHandoff)
            nearbyPairing = try values.decodeIfPresent(Bool.self, forKey: .nearbyPairing) ?? false
            allowIncompleteCapture = try values.decodeIfPresent(Bool.self, forKey: .allowIncompleteCapture) ?? false
            objectsCreate = try values.decodeIfPresent(Bool.self, forKey: .objectsCreate) ?? false
            events = try values.decodeIfPresent(Bool.self, forKey: .events) ?? false
            printControl = try values.decodeIfPresent(Bool.self, forKey: .printControl) ?? false
            printSettings = try values.decodeIfPresent(Bool.self, forKey: .printSettings) ?? false
            structuredPasses = try values.decodeIfPresent(Bool.self, forKey: .structuredPasses) ?? false
            genericConfirmations = try values.decodeIfPresent(Bool.self, forKey: .genericConfirmations) ?? false
            mcpUpdates = try values.decodeIfPresent(Bool.self, forKey: .mcpUpdates) ?? false
            publishedModels = try values.decodeIfPresent(Bool.self, forKey: .publishedModels) ?? false
            projectPreferences = try values.decodeIfPresent(Bool.self, forKey: .projectPreferences) ?? false
            projectSettings = try values.decodeIfPresent(Bool.self, forKey: .projectSettings) ?? false
            projectRename = try values.decodeIfPresent(Bool.self, forKey: .projectRename) ?? false
            messagePhotos = try values.decodeIfPresent(Bool.self, forKey: .messagePhotos) ?? false
            messageIds = try values.decodeIfPresent(Bool.self, forKey: .messageIds) ?? false
            printerSetup = try values.decodeIfPresent(Bool.self, forKey: .printerSetup) ?? false
            printCopies = try values.decodeIfPresent(Bool.self, forKey: .printCopies) ?? false
            defaultPrinter = try values.decodeIfPresent(Bool.self, forKey: .defaultPrinter) ?? false
            filamentPhotoScan = try values.decodeIfPresent(Bool.self, forKey: .filamentPhotoScan) ?? false
            targetPrinterOnCreate = try values.decodeIfPresent(Bool.self, forKey: .targetPrinterOnCreate) ?? false
            makeFromScanPhotos = try values.decodeIfPresent(Bool.self, forKey: .makeFromScanPhotos) ?? false
            cachedEstimate = try values.decodeIfPresent(Bool.self, forKey: .cachedEstimate) ?? false
        }
    }
    public let protocolVersion: Int
    public let companionVersion: String, transport: String
    public let pairedDeviceCount: Int
    public let capabilities: Capabilities
    /// #850: the app build (CFBundleVersion) and payload that launched the companion; absent before #850.
    public let appBuild: String?, appPayload: String?
    public init(protocolVersion: Int = 1, companionVersion: String, transport: String = "lan", pairedDeviceCount: Int, capabilities: Capabilities,
                appBuild: String? = nil, appPayload: String? = nil) {
        self.protocolVersion = protocolVersion; self.companionVersion = companionVersion; self.transport = transport
        self.pairedDeviceCount = pairedDeviceCount; self.capabilities = capabilities; self.appBuild = appBuild; self.appPayload = appPayload
    }
}
public struct ControlDevice: Decodable, Sendable, Identifiable {
    public struct PairedVia: Decodable, Sendable {
        public let transport: String, login: String
        public init(transport: String, login: String) { self.transport = transport; self.login = login }
    }
    public let deviceId: String, deviceName: String
    public let scopes: [String]
    public let pairedAt: Double, lastRefreshedAt: Double, expiresAt: Double
    public let pairedVia: PairedVia
    /// "iPhone", "iPad" or the hardware name, once the companion records it.
    public let model: String?
    /// The device's last authenticated request (ms), once the companion records it.
    public let lastSeenAt: Double?
    /// A pairing from before devices had a stable identity (KAN-214): never shown as connected, and the companion
    /// removes it after 14 idle days. Absent from a companion that doesn't mark them.
    public let legacy: Bool?
    public var id: String { deviceId }
    public init(deviceId: String, deviceName: String, scopes: [String] = [], pairedAt: Double, lastRefreshedAt: Double,
                expiresAt: Double, pairedVia: PairedVia = .init(transport: "lan", login: "lan"), model: String? = nil, lastSeenAt: Double? = nil,
                legacy: Bool? = nil) {
        self.deviceId = deviceId; self.deviceName = deviceName; self.scopes = scopes; self.pairedAt = pairedAt
        self.lastRefreshedAt = lastRefreshedAt; self.expiresAt = expiresAt; self.pairedVia = pairedVia; self.model = model; self.lastSeenAt = lastSeenAt
        self.legacy = legacy
    }
    /// Credential activity for grouping older pairings, not connection presence.
    public var seenAt: Double { max(lastSeenAt ?? 0, lastRefreshedAt) }
    public func connectedNow(at now: Date) -> Bool {
        DeviceConnection.connected(lastSeenAt: lastSeenAt.map { Date(timeIntervalSince1970: $0 / 1000) }, legacy: legacy == true, now: now)
    }
}
public struct ControlInvitation: Decodable, Sendable, CustomStringConvertible, CustomDebugStringConvertible {
    public let version: Int
    public let baseUrl: String, code: String, qrPayload: String
    public let expiresAt: Double
    public let certificateSha256: String?
    public var description: String { "ControlInvitation(<private>)" }
    public var debugDescription: String { description }
}
/// A nearby phone waiting for Allow (MAC-5). Show `code` with the request: it must match the
/// phone's screen before the user allows it. Each request expires two minutes after it starts.
public struct ControlNearbyRequest: Decodable, Sendable, Identifiable, Equatable {
    public let id: String, deviceName: String, code: String
    public let expiresAt: Double
}
public struct ControlJob: Decodable, Sendable, Identifiable {
    public let kind: String
    public let projectId: String?, projectName: String?
    /// Original ScanProcessingJob or HandoffManifest; no lossy status translation.
    public let job: [String: JSONValue]
    public var id: String { kind + ":" + (job["jobId"]?.string ?? job["id"]?.string ?? "") }
    public var status: String? { job["status"]?.string }
}
public struct ControlJobsPage: Decodable, Sendable {
    public let items: [ControlJob]
    public let nextCursor: String?
}
public struct ControlConfirmation: Decodable, Sendable, Identifiable {
    public let id: String, mode: String, message: String
    public let requestedSchema: JSONValue?
    public let url: String?, elicitationId: String?
    public let createdAtMs: Double, expiresAtMs: Double
}
public enum ConfirmationAnswer: Sendable {
    case accept([String: JSONValue]), decline, cancel
    var json: JSONValue {
        switch self {
        case .accept(let content): return .object(["action": .string("accept"), "content": .object(content)])
        case .decline: return .object(["action": .string("decline")])
        case .cancel: return .object(["action": .string("cancel")])
        }
    }
}
public enum ControlDoor: String, Sendable { case finder, bambuStudio = "bambu-studio", orca }
public enum DoorTarget: Sendable { case project(String), handoff(String) }
public struct PreparedDoor: Decodable, Sendable {
    public let action: String, fileURL: URL
    public let applicationBundleId: String?
    public let projectRevision: Int?
}
public struct ControlRemoteError: Error, Decodable, Sendable, Equatable {
    public let code: String, message: String
    public init(code: String, message: String) { self.code = code; self.message = message }
}
/// #827: a refusal shown anywhere with `localizedDescription` reads as the companion's own sentence, or a plain one for
/// its code, never "The operation couldn’t be completed. (Counterpart.ControlRemoteError error 1.)".
extension ControlRemoteError: LocalizedError {
    public var errorDescription: String? {
        let said = message.trimmingCharacters(in: .whitespacesAndNewlines)
        if code != "internal", !said.isEmpty, !Self.legacyDefaults.contains(said) { return said }
        switch code {
        case "conflict": return "That can’t be done right now."
        case "not-found": return "This one is no longer on your Mac."
        case "unavailable": return "That isn’t available on your Mac right now."
        case "invalid-request", "unsupported-version": return "Update Counterpart on this Mac, then try again."
        case "timed-out": return "Your Mac took too long to answer. It may still finish; this page updates when it does."
        case "busy": return "Your Mac is answering too many requests at once. Try again in a moment."
        default: return "Something went wrong on your Mac."
        }
    }
    /// The words a companion from before Nov 6 sent with each code: written for developers, never shown.
    static let legacyDefaults: Set<String> = [
        "Invalid local control request", "Unsupported local control version", "The requested item is no longer available",
        "The requested operation conflicts with current state", "The requested capability is unavailable", "The local control operation failed",
    ]
}
public enum ControlClientError: Error, Sendable, Equatable {
    case invalidEndpoint, oversizedRequest, unavailable, timedOut, invalidResponse, cancelled
}
extension ControlClientError: LocalizedError {
    public var errorDescription: String? {
        switch self {
        case .unavailable, .invalidEndpoint: return "Counterpart couldn’t start in the background."
        case .timedOut: return "That's taking longer than usual. Try again in a moment."
        case .cancelled: return "That was stopped before it finished."
        case .invalidResponse: return "Your Mac didn’t answer. Try again in a moment."
        case .oversizedRequest: return "Update Counterpart on this Mac, then try again."
        }
    }
}
