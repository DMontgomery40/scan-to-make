import Foundation

public struct MaterialLabExchange: Codable, Sendable {
    public let followUp, reply: String
}

/// A specimen becomes a normal project. This endpoint never requests printing or a heater change.
public struct MaterialLabCommand: Encodable, Sendable {
    public var history: [MaterialLabExchange]?
    public var action: String
    public var destinationId: String?
    public var enabled: Bool?
    public var question, followUp, reply: String?
    public var label, availability, printerToken: String?
    public var diameterMm: Double?
    public var feedToken, projectId: String?
    public var setup: [String: String]?
    public var token, partnerToken, test, source, conditions, readings, id: String?

    public init(_ action: String, destinationId: String? = nil) {
        self.action = action
        self.destinationId = destinationId
    }
}

public struct MaterialLabReply: Decodable, Sendable {
    public struct Destination: Decodable, Identifiable, Sendable {
        public let id, name: String
    }
    public struct Spool: Decodable, Identifiable, Sendable {
        public let token, label: String
        public let estimate: String?
        public var linkedFeed: String?
        public var id: String { token }
    }
    public struct SetupField: Decodable, Identifiable, Sendable {
        public let id, label: String
        public let numeric: Bool?
        public let preset, example: String?
        public let options: [String]?
    }
    public struct Project: Decodable, Identifiable, Sendable {
        public let projectId, title, token, test, createdAt: String
        public let partnerToken: String?
        public let setup: [String: String]?
        public var id: String { projectId }
    }
    public struct Feed: Decodable, Identifiable, Sendable {
        public let feedToken, label: String
        public var id: String { feedToken }
    }
    public var specimens: [Project]?
    public var feeds: [Feed]?
    public struct Specimen: Decodable, Identifiable, Sendable {
        public let id, title, instrument, model, instructions: String
        public let columns: [String]
        public let minRows: Int
        public let paired, precision: Bool
        public var setupFields: [SetupField]?
    }
    public struct Record: Decodable, Identifiable, Sendable {
        public let id, test, title, printer, spool, source, conditions, readings, summary, recordedAt: String
        public let partner: String?
        public let count: Int
        public let active: Bool
        public var reusable: Bool?
        public var setup: [String: String]?
        public var geometry, scopeNote, regime, projectId: String?
    }

    public struct Answer: Decodable, Sendable {
        public struct Calculation: Decodable, Sendable {
            public let title, detail: String
        }
        public let answer, assumptions, followUp: String
        public var history: [MaterialLabExchange]?
        public let choices: [String]
        public let calculations: [Calculation]
    }
    public var answer: Answer?
    public struct Tool: Decodable, Identifiable, Sendable {
        public let id, label, availability: String
        public let diameterMm: Double?
    }
    public var printerToken: String?
    public var tools: [Tool]?
    public let enabled: Bool
    public let destinations: [Destination]
    public let destinationId: String?
    public let spools: [Spool]
    public let tests: [Specimen]
    public let records: [Record]
    public let notice, projectId, projectTitle: String?
}
