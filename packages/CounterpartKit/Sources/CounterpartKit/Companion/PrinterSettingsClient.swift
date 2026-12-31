import Foundation

/// The printer MCP's connection choices, as reported by `counterpart_print_route` on either backend.
public struct PrinterPrintRoute: Decodable, Equatable, Sendable {
    public struct Option: Decodable, Equatable, Identifiable, Sendable {
        public let id: String
        public let label: String
        public let available: Bool
        public let canSetUp: Bool?
        public let reason: String?
        public let controls: String?
    }
    public let route: String
    public let mode: String
    public let type: String
    public let choices: [String]
    public let options: [Option]?

    /// Older MCPs report only ids; newer ones supply their own labels and availability.
    public func label(_ id: String) -> String {
        if let option = options?.first(where: { $0.id == id }) { return option.label }
        switch id { case "lan": return "Local network"; case "cloud": return "Bambu Cloud"; case "developer": return "Local network, Developer Mode"; case "open_bamboo_networking": return "Open Bamboo Networking"; default: return id }
    }
    public func available(_ id: String) -> Bool { options?.first(where: { $0.id == id })?.available ?? true }
}

public struct PrinterMCPSelection: Decodable, Sendable {
    public let destinationId: String
    public let destinations: [PrinterDestination]
    public let defaultDestinationId: String
    public var catalog: PrinterCatalog { PrinterCatalog(destinations: destinations, defaultDestinationId: defaultDestinationId) }
}

public extension CompanionClient {
    /// Reads or changes the same MCP-owned connection as Mac Settings; no second copy is kept on the phone.
    func printerPrintRoute(_ destinationId: String, route: String? = nil, setup: Bool = false) async throws -> PrinterPrintRoute? {
        struct Reply: Decodable { let route: PrinterPrintRoute? }
        guard Pattern("[A-Za-z0-9_-]{1,256}").matches(destinationId), route.map({ Pattern("[a-z][a-z0-9_-]{0,31}").matches($0) }) ?? true else {
            throw CompanionError(code: "invalid-request", message: "That printer connection isn't valid.")
        }
        let body: [String: Any]? = route.map { setup ? ["route": $0, "setup": true] : ["route": $0] }
        let reply = try await request(route == nil ? "GET" : "POST", "/v1/objects/printers/\(destinationId)/route",
                                      json: body, as: Reply.self, timeout: setup ? 200 : 35)
        return reply.route
    }

    /// The printer for projects without their own (`defaultPrinter`). Returns the printers as `printers()` does; no
    /// project's own printer changes.
    func setDefaultPrinter(_ destinationId: String) async throws -> PrinterCatalog {
        try await request("POST", Self.printerPath(destinationId, "default"), json: [:], as: PrinterCatalog.self, timeout: 40)
    }

    /// Changes the existing preference for a printer available through both installed MCPs.
    func choosePrinterMcpWithCatalog(_ destinationId: String, backend: String) async throws -> PrinterMCPSelection {
        guard Pattern("[A-Za-z0-9_-]{1,256}").matches(destinationId), ["bambu-printer-mcp", "mcp-3d-printer-server"].contains(backend) else {
            throw CompanionError(code: "invalid-request", message: "That printer MCP isn't valid.")
        }
        return try await request("POST", "/v1/objects/printers/\(destinationId)/mcp", json: ["backend": backend], as: PrinterMCPSelection.self, timeout: 40)
    }
}
