import Foundation
import Combine
import UniformTypeIdentifiers
import CounterpartKit
#if canImport(ControlKit)
import ControlKit
#endif

/// #827: what the main window says is still missing on this Mac, each with its next step, in the setup page's words
/// (beta.html: "In Settings › Printers, add your printer."; "Printing published models needs none of this."). A Mac
/// with no printer and no AI, one with a printer and no AI (printing an existing file needs no AI), and one with both.
struct SetupNeeds {
    enum Place: Equatable { case printers, ai }
    struct Line: Equatable, Identifiable {
        let place: Place, title: String, text: String, action: String
        var id: Place { place }
    }
    /// The setup page's design tools section.
    static let designGuide = URL(string: "https://counterpart.dtmont.com/beta.html#cleanup")!
    /// `nil` is not known yet (the companion hasn't answered): nothing is claimed missing then.
    static func lines(printers: Int?, aiChosen: Bool?) -> [Line] {
        var lines: [Line] = []
        if printers == 0 {
            lines.append(Line(place: .printers, title: "Add your printer",
                              text: "In Settings › Printers, add your printer. Counterpart installs the printer software it needs.", action: "Add a Printer…"))
        }
        if aiChosen == false {
            lines.append(Line(place: .ai, title: "Choose your AI for design",
                              text: "For design and changes, choose your AI in Settings › AI. Printing published models needs none of this.", action: "Choose AI…"))
        }
        return lines
    }
}

/// What the objects window needs from the companion: local-control's `objects.*` methods.
protocol ObjectsCompanion: Sendable {
    func makePlate(destinationId: String, items: [PlateLayoutItem]) async throws -> Project
    func addStarter(_ starterId: String) async throws -> Project
    func selectPlate(_ id: String, fileIndex: Int, plateIndex: Int) async throws -> Project
    /// `expectedDestinationId`: the printer the preview was made for, so a print never goes to another (#913).
    func print(_ id: String, checked: Bool, settings: PrintSettings, expectedPlate: String?, expectedDestinationId: String?) async throws -> Project
    func printers() async throws -> PrinterCatalog
    /// The printer for projects without their own (`capabilities.defaultPrinter`).
    func setDefaultPrinter(_ destinationId: String) async throws -> PrinterCatalog
    func filaments(_ id: String) async throws -> LoadedSpools
    func colourMapping(_ id: String) async throws -> ColourMapping
    func print(_ id: String, checked: Bool, filament: PrinterFilament) async throws -> Project
    func print(_ id: String, checked: Bool, settings: PrintSettings, filaments: [PrinterFilament], modelVersion: String?, expectedPlate: String?, expectedDestinationId: String?) async throws -> Project
    func passActivity(_ id: String, index: Int) async throws -> [Project.Activity]
    func selectPrinter(_ id: String, destinationId: String) async throws -> Project
    func objects() async throws -> [Project]
    func correct(_ id: String, note: String) async throws -> Project
    func correct(_ id: String, note: String, photoNames: [String]) async throws -> Project
    func correct(_ id: String, note: String, photos: [String], photoNames: [String]) async throws -> Project
    /// The same sends carrying the note's own id, for a companion with `messageIds`.
    func correct(_ id: String, note: String, photos: [String], photoNames: [String]?, messageId: String) async throws -> Project
    func answerCloseup(_ id: String, bestGuess: Bool) async throws -> Project
    func answerSizes(_ id: String, sizes: [AskSizesForm.Answer]) async throws -> Project
    func print(_ id: String, checked: Bool) async throws -> Project
    func answerPrintConfirmation(_ id: String, confirmationId: String, answer: PrintConfirmationAnswer) async throws -> Project
    func start(_ id: String) async throws -> Project
    func startIncompleteCapture(_ id: String, capture: Project.IncompleteCapture) async throws -> Project
    func cancelPass(_ id: String) async throws -> Project
    func delete(_ id: String) async throws
    func spareFilaments() async throws -> [SpareFilament]
    func printerFilaments(destinationId: String) async throws -> LoadedSpools
    func setPrinterSlot(destinationId: String, amsId: Int?, trayId: Int?, external: Bool, nozzle: String?, libraryFilamentId: String?, clear: Bool) async throws -> LoadedSpools?
    /// What the companion can do (capability flags) and the phones paired with it, for the footer and gating.
    func status() async throws -> ControlStatus
    func devices() async throws -> [ControlDevice]
    /// The selected provider for subsequent model jobs.
    func aiProvider() async -> String?
    /// Settings → AI → Design engine: the printer MCP's code design engine, read or set up by the companion.
    func codeEngine(_ action: CodeEngineStatus.Action) async throws -> CodeEngineStatus?
    func create(instructions: String?, kind: String?, destinationId: String?) async throws -> Project
    func addFile(_ id: String, kind: String, path: String) async throws -> Project
    func addPhotoFile(_ id: String, path: String, forMessage: Bool) async throws -> String
    func correct(_ id: String, note: String, photos: [String]) async throws -> Project
    func print(_ id: String, checked: Bool, settings: PrintSettings) async throws -> Project
    func estimate(_ id: String, destinationId: String?, quality: PrintSettings.Quality, strength: PrintSettings.Strength, copies: Int?, filaments: [PrinterFilament], modelVersion: String?, colour: PrintSettings.Colour?, pauseBeforeLayers: [Int], libraryFilamentId: String?, libraryFilamentIds: [String?]?, clientId: String?) async throws -> PrintEstimate
    func cachedEstimate(_ id: String, destinationId: String?, quality: PrintSettings.Quality, strength: PrintSettings.Strength, copies: Int?, filaments: [PrinterFilament], modelVersion: String?, colour: PrintSettings.Colour?, pauseBeforeLayers: [Int], libraryFilamentId: String?, libraryFilamentIds: [String?]?, clientId: String?) async throws -> ControlClient.CachedEstimateResult
    func control(_ id: String, _ action: PrintControl) async throws -> Project
    /// The objects with what a published model adds (credit, files, the Ask's type).
    func objectsWithExtras() async throws -> (projects: [Project], extras: [String: PublishedExtras])
    func answerAsk(_ id: String, askId: String, choices: [String]) async throws -> Project
    func answerPreference(_ id: String, askId: String, text: String) async throws -> Project
    func createPublished(url: String, instructions: String?, destinationId: String?) async throws -> Project
    /// Project Settings: `status` or `archived`.
    func setProjectSettings(_ id: String, _ patch: [String: JSONValue]) async throws -> Project
    func duplicate(_ id: String) async throws -> Project
    func fusionAvailable() async -> Bool
    /// Where the scanned object sits in a fit part made before passes said (`objects.locate`, docs/protocols/seats.md).
    func locate(_ id: String) async throws -> Project
    func locate(_ id: String, versionId: String) async throws -> Project
    func refreshPlacement(_ id: String, versionId: String?) async throws -> Project
    /// Make something else from this scan (`objects.makeFromScan`, design §3.3).
    func makeFromScan(_ id: String, kind: String, instructions: String, fit: ProjectFit?, destinationId: String?, photos: [URL]) async throws -> Project
    func makeFromScan(_ id: String, kind: String, instructions: String, fit: ProjectFit?, destinationId: String?, photos: [URL], reasoningEffort: String?) async throws -> Project
    func start(_ id: String, reasoningEffort: String?) async throws -> Project
    func correct(_ id: String, note: String, photos: [String], photoNames: [String]?, messageId: String?, reasoningEffort: String?) async throws -> Project
}

extension ObjectsCompanion {
    func startIncompleteCapture(_ id: String, capture: Project.IncompleteCapture) async throws -> Project { throw ControlClientError.unavailable }
    func refreshPlacement(_ id: String, versionId: String?) async throws -> Project { throw ControlClientError.unavailable }
    func locate(_ id: String) async throws -> Project { throw ControlClientError.unavailable }
    func locate(_ id: String, versionId: String) async throws -> Project { throw ControlClientError.unavailable }
    func cancelPass(_ id: String) async throws -> Project { throw ControlClientError.unavailable }
    func spareFilaments() async throws -> [SpareFilament] { [] }
    func printerFilaments(destinationId: String) async throws -> LoadedSpools { throw ControlClientError.unavailable }
    func setPrinterSlot(destinationId: String, amsId: Int?, trayId: Int?, external: Bool, nozzle: String?, libraryFilamentId: String?, clear: Bool) async throws -> LoadedSpools? { throw ControlClientError.unavailable }
    func makeFromScan(_ id: String, kind: String, instructions: String, fit: ProjectFit?, destinationId: String?, photos: [URL]) async throws -> Project { throw ControlClientError.unavailable }
    func makeFromScan(_ id: String, kind: String, instructions: String, fit: ProjectFit?, destinationId: String?, photos: [URL], reasoningEffort: String?) async throws -> Project {
        try await makeFromScan(id, kind: kind, instructions: instructions, fit: fit, destinationId: destinationId, photos: photos)
    }
    func start(_ id: String, reasoningEffort: String?) async throws -> Project { try await start(id) }
    func correct(_ id: String, note: String, photos: [String], photoNames: [String]?, messageId: String?, reasoningEffort: String?) async throws -> Project {
        if let messageId { return try await correct(id, note: note, photos: photos, photoNames: photoNames, messageId: messageId) }
        if let photoNames { return try await correct(id, note: note, photos: photos, photoNames: photoNames) }
        return try await correct(id, note: note, photos: photos)
    }
}

extension ObjectsCompanion {
    func addStarter(_ starterId: String) async throws -> Project { throw ControlClientError.unavailable }
    func selectPlate(_ id: String, fileIndex: Int, plateIndex: Int) async throws -> Project { throw ControlClientError.unavailable }
    func print(_ id: String, checked: Bool, settings: PrintSettings, expectedPlate: String?, expectedDestinationId: String?) async throws -> Project {
        guard expectedPlate == nil, expectedDestinationId == nil else { throw ControlClientError.unavailable }
        return try await print(id, checked: checked, settings: settings)
    }

    func correct(_ id: String, note: String, photos: [String], photoNames: [String]) async throws -> Project { try await correct(id, note: note, photos: photos) }
    func correct(_ id: String, note: String, photoNames: [String]) async throws -> Project { try await correct(id, note: note) }
    func correct(_ id: String, note: String, photos: [String], photoNames: [String]?, messageId: String) async throws -> Project {
        if let photoNames { return try await correct(id, note: note, photos: photos, photoNames: photoNames) }
        return try await correct(id, note: note, photos: photos)
    }
    func filaments(_ id: String) async throws -> LoadedSpools { throw ControlClientError.unavailable }
    func colourMapping(_ id: String) async throws -> ColourMapping { throw ControlClientError.unavailable }
    func print(_ id: String, checked: Bool, filament: PrinterFilament) async throws -> Project { throw ControlClientError.unavailable }
    func print(_ id: String, checked: Bool, settings: PrintSettings, filaments: [PrinterFilament], modelVersion: String?, expectedPlate: String?, expectedDestinationId: String?) async throws -> Project { throw ControlClientError.unavailable }
    func answerPrintConfirmation(_ id: String, confirmationId: String, answer: PrintConfirmationAnswer) async throws -> Project { throw ControlClientError.unavailable }
    func passActivity(_ id: String, index: Int) async throws -> [Project.Activity] { throw ControlClientError.unavailable }
    func printers() async throws -> PrinterCatalog { throw ControlClientError.unavailable }
    func setDefaultPrinter(_ destinationId: String) async throws -> PrinterCatalog { throw ControlClientError.unavailable }
    func selectPrinter(_ id: String, destinationId: String) async throws -> Project { throw ControlClientError.unavailable }
    func status() async throws -> ControlStatus { throw ControlClientError.unavailable }
    func devices() async throws -> [ControlDevice] { throw ControlClientError.unavailable }
    func aiProvider() async -> String? { nil }
    func codeEngine(_ action: CodeEngineStatus.Action) async throws -> CodeEngineStatus? { throw ControlClientError.unavailable }
    func create(instructions: String?, kind: String?, destinationId: String?) async throws -> Project { throw ControlClientError.unavailable }
    func addFile(_ id: String, kind: String, path: String) async throws -> Project { throw ControlClientError.unavailable }
    func addPhotoFile(_ id: String, path: String, forMessage: Bool) async throws -> String { throw ControlClientError.unavailable }
    func correct(_ id: String, note: String, photos: [String]) async throws -> Project {
        guard photos.isEmpty else { throw ControlClientError.unavailable }
        return try await correct(id, note: note)
    }
    func print(_ id: String, checked: Bool, settings: PrintSettings) async throws -> Project { throw ControlClientError.unavailable }
    func estimate(_ id: String, destinationId: String?, quality: PrintSettings.Quality, strength: PrintSettings.Strength, copies: Int?, filaments: [PrinterFilament], modelVersion: String?, colour: PrintSettings.Colour?, pauseBeforeLayers: [Int]) async throws -> PrintEstimate {
        throw ControlClientError.unavailable
    }
    func estimate(_ id: String, destinationId: String?, quality: PrintSettings.Quality, strength: PrintSettings.Strength, copies: Int?, filaments: [PrinterFilament], modelVersion: String?, colour: PrintSettings.Colour?, pauseBeforeLayers: [Int], libraryFilamentId: String?, libraryFilamentIds: [String?]?) async throws -> PrintEstimate {
        try await estimate(id, destinationId: destinationId, quality: quality, strength: strength, copies: copies, filaments: filaments, modelVersion: modelVersion, colour: colour, pauseBeforeLayers: pauseBeforeLayers)
    }
    func estimate(_ id: String, destinationId: String?, quality: PrintSettings.Quality, strength: PrintSettings.Strength, copies: Int?, filaments: [PrinterFilament], modelVersion: String?, colour: PrintSettings.Colour?, pauseBeforeLayers: [Int], libraryFilamentId: String?, libraryFilamentIds: [String?]?, clientId: String?) async throws -> PrintEstimate {
        try await estimate(id, destinationId: destinationId, quality: quality, strength: strength, copies: copies, filaments: filaments, modelVersion: modelVersion, colour: colour, pauseBeforeLayers: pauseBeforeLayers, libraryFilamentId: libraryFilamentId, libraryFilamentIds: libraryFilamentIds)
    }
    func cachedEstimate(_ id: String, destinationId: String?, quality: PrintSettings.Quality, strength: PrintSettings.Strength, copies: Int?, filaments: [PrinterFilament], modelVersion: String?, colour: PrintSettings.Colour?, pauseBeforeLayers: [Int], libraryFilamentId: String?, libraryFilamentIds: [String?]?, clientId: String?) async throws -> ControlClient.CachedEstimateResult {
        .miss
    }
    func control(_ id: String, _ action: PrintControl) async throws -> Project { throw ControlClientError.unavailable }
    func objectsWithExtras() async throws -> (projects: [Project], extras: [String: PublishedExtras]) { (try await objects(), [:]) }
    func answerPreference(_ id: String, askId: String, text: String) async throws -> Project { throw ControlClientError.unavailable }
    func answerAsk(_ id: String, askId: String, choices: [String]) async throws -> Project { throw ControlClientError.unavailable }
    func createPublished(url: String, instructions: String?, destinationId: String?) async throws -> Project { throw ControlClientError.unavailable }
    func setProjectSettings(_ id: String, _ patch: [String: JSONValue]) async throws -> Project { throw ControlClientError.unavailable }
    func duplicate(_ id: String) async throws -> Project { throw ControlClientError.unavailable }
    func makePlate(destinationId: String, items: [PlateLayoutItem]) async throws -> Project { throw ControlClientError.unavailable }
    func fusionAvailable() async -> Bool { false }
}

/// The control socket. A fresh client per call, so a missing socket fails that call, not the model.
struct SocketObjects: ObjectsCompanion {
    let path: String
    func makePlate(destinationId: String, items: [PlateLayoutItem]) async throws -> Project {
        try await ControlClient(socketPath: path, timeout: ControlClient.timeout(for: "objects.makePlate"))
            .makePlate(destinationId: destinationId, items: items)
    }
    /// `cad.status` starts the printer MCP to ask it, within the companion's 40 s.
    func codeEngine(_ action: CodeEngineStatus.Action) async throws -> CodeEngineStatus? { try await ControlClient(socketPath: path, timeout: 45).codeEngine(action) }
    func addStarter(_ starterId: String) async throws -> Project { try await ControlClient(socketPath: path).addStarter(starterId) }
    func selectPlate(_ id: String, fileIndex: Int, plateIndex: Int) async throws -> Project {
        try await ControlClient(socketPath: path, timeout: ControlClient.timeout(for: "objects.selectPlate"))
            .selectPlate(id, fileIndex: fileIndex, plateIndex: plateIndex)
    }
    func print(_ id: String, checked: Bool, settings: PrintSettings, expectedPlate: String?, expectedDestinationId: String?) async throws -> Project {
        try await ControlClient(socketPath: path, timeout: ControlClient.timeout(for: "objects.print"))
            .printObject(id, checked: checked, settings: settings, overrideDefaults: true, expectedPlate: expectedPlate,
                         expectedDestinationId: expectedDestinationId)
    }
    func passActivity(_ id: String, index: Int) async throws -> [Project.Activity] { try await ControlClient(socketPath:path).passActivity(id, index:index) }
    func printers() async throws -> PrinterCatalog { try await ControlClient(socketPath:path).printers() }
    func setDefaultPrinter(_ destinationId: String) async throws -> PrinterCatalog {
        try await ControlClient(socketPath: path, timeout: ControlClient.timeout(for: "printers.setDefault")).setDefaultPrinter(destinationId)
    }
    func filaments(_ id: String) async throws -> LoadedSpools {
        try await ControlClient(socketPath: path, timeout: ControlClient.timeout(for: "objects.filaments")).filaments(id)
    }
    func colourMapping(_ id: String) async throws -> ColourMapping {
        try await ControlClient(socketPath: path, timeout: ControlClient.timeout(for: "objects.colourMapping")).colourMapping(id)
    }
    func print(_ id: String, checked: Bool, filament: PrinterFilament) async throws -> Project {
        try await ControlClient(socketPath: path, timeout: ControlClient.timeout(for: "objects.print")).printObject(id, checked: checked, filament: filament)
    }
    func print(_ id: String, checked: Bool, settings: PrintSettings, filaments: [PrinterFilament], modelVersion: String?, expectedPlate: String?, expectedDestinationId: String?) async throws -> Project {
        try await ControlClient(socketPath: path, timeout: ControlClient.timeout(for: "objects.print"))
            .printObject(id, checked: checked, settings: settings, filaments: filaments, modelVersion: modelVersion, expectedPlate: expectedPlate, expectedDestinationId: expectedDestinationId)
    }
    func selectPrinter(_ id: String, destinationId: String) async throws -> Project { try await ControlClient(socketPath:path).selectPrinter(id, destinationId:destinationId) }
    func objects() async throws -> [Project] { try await ControlClient(socketPath:path).objects() }
    func objectsWithExtras() async throws -> (projects: [Project], extras: [String: PublishedExtras]) {
        try await ControlClient(socketPath:path).objectsAndExtras()
    }
    func answerPreference(_ id: String, askId: String, text: String) async throws -> Project {
        try await ControlClient(socketPath:path).answerPreference(id, askId:askId, text:text)
    }
    func answerAsk(_ id: String, askId: String, choices: [String]) async throws -> Project {
        try await ControlClient(socketPath:path).answerAsk(id, askId:askId, choices:choices)
    }
    func createPublished(url: String, instructions: String?, destinationId: String?) async throws -> Project {
        try await ControlClient(socketPath:path).createPublished(url:url, instructions:instructions, destinationId:destinationId)
    }
    func duplicate(_ id: String) async throws -> Project { try await ControlClient(socketPath: path).duplicateObject(id) }
    func refreshPlacement(_ id: String, versionId: String?) async throws -> Project {
        try await ControlClient(socketPath: path).locateObject(id, versionId: versionId, refresh: true)
    }
    func locate(_ id: String) async throws -> Project { try await ControlClient(socketPath: path).locateObject(id) }
    func locate(_ id: String, versionId: String) async throws -> Project {
        try await ControlClient(socketPath: path).locateObject(id, versionId: versionId)
    }
    func makeFromScan(_ id: String, kind: String, instructions: String, fit: ProjectFit?, destinationId: String?, photos: [URL]) async throws -> Project {
        try await makeFromScan(id, kind: kind, instructions: instructions, fit: fit, destinationId: destinationId, photos: photos, reasoningEffort: nil)
    }
    func makeFromScan(_ id: String, kind: String, instructions: String, fit: ProjectFit?, destinationId: String?, photos: [URL], reasoningEffort: String?) async throws -> Project {
        try await ControlClient(socketPath: path, timeout: ControlClient.timeout(for: "objects.makeFromScan"))
            .makeFromScanObject(id, kind: kind, instructions: instructions, fit: fit, destinationId: destinationId, photos: photos.map(\.path), reasoningEffort: reasoningEffort)
    }
    func fusionAvailable() async -> Bool {
        guard let state = try? await ControlClient(socketPath: path).companionSettings().fusion?.state else { return false }
        return ["connected", "not-running"].contains(state)
    }
    func setProjectSettings(_ id: String, _ patch: [String: JSONValue]) async throws -> Project {
        try await ControlClient(socketPath:path).setProjectSettings(id, patch)
    }
    func correct(_ id: String, note: String, photos: [String], photoNames: [String]) async throws -> Project {
        try await ControlClient(socketPath: path, timeout: ControlClient.timeout(for: "objects.correct")).correctObject(id, note: note, photos: photos, photoNames: photoNames)
    }
    func correct(_ id: String, note: String, photoNames: [String]) async throws -> Project {
        try await ControlClient(socketPath: path, timeout: ControlClient.timeout(for: "objects.correct")).correctObject(id, note: note, photoNames: photoNames)
    }
    func correct(_ id: String, note: String) async throws -> Project {
        try await ControlClient(socketPath: path, timeout: ControlClient.timeout(for: "objects.correct")).correctObject(id, note: note)
    }
    func correct(_ id: String, note: String, photos: [String], photoNames: [String]?, messageId: String) async throws -> Project {
        try await ControlClient(socketPath: path, timeout: ControlClient.timeout(for: "objects.correct")).correctObject(id, note: note, photos: photos, photoNames: photoNames, messageId: messageId)
    }
    func correct(_ id: String, note: String, photos: [String], photoNames: [String]?, messageId: String?, reasoningEffort: String?) async throws -> Project {
        try await ControlClient(socketPath: path, timeout: ControlClient.timeout(for: "objects.correct")).correctObject(id, note: note, photos: photos, photoNames: photoNames, messageId: messageId, reasoningEffort: reasoningEffort)
    }
    func answerCloseup(_ id: String, bestGuess: Bool) async throws -> Project { try await ControlClient(socketPath:path).answerCloseup(id, bestGuess:bestGuess) }
    func answerSizes(_ id: String, sizes: [AskSizesForm.Answer]) async throws -> Project { try await ControlClient(socketPath:path).answerSizes(id, sizes: sizes) }
    func print(_ id: String, checked: Bool) async throws -> Project {
        try await ControlClient(socketPath: path, timeout: ControlClient.timeout(for: "objects.print")).printObject(id, checked: checked)
    }
    func answerPrintConfirmation(_ id: String, confirmationId: String, answer: PrintConfirmationAnswer) async throws -> Project {
        try await ControlClient(socketPath:path).answerPrintConfirmation(id, confirmationId:confirmationId, answer:answer)
    }
    func startIncompleteCapture(_ id: String, capture: Project.IncompleteCapture) async throws -> Project {
        try await ControlClient(socketPath: path).startIncompleteCapture(id, capture: capture)
    }
    func start(_ id: String) async throws -> Project { try await ControlClient(socketPath:path).startObject(id) }
    func start(_ id: String, reasoningEffort: String?) async throws -> Project { try await ControlClient(socketPath:path).startObject(id, reasoningEffort: reasoningEffort) }
    func cancelPass(_ id: String) async throws -> Project { try await ControlClient(socketPath:path).cancelPass(id) }
    func delete(_ id: String) async throws { try await ControlClient(socketPath:path).deleteObject(id) }
    func spareFilaments() async throws -> [SpareFilament] { try await ControlClient(socketPath:path).spareFilaments() }
    func printerFilaments(destinationId: String) async throws -> LoadedSpools {
        try await ControlClient(socketPath: path, timeout: ControlClient.timeout(for: "printers.filaments")).printerFilaments(destinationId: destinationId)
    }
    func setPrinterSlot(destinationId: String, amsId: Int?, trayId: Int?, external: Bool, nozzle: String?, libraryFilamentId: String?, clear: Bool) async throws -> LoadedSpools? {
        try await ControlClient(socketPath: path, timeout: ControlClient.timeout(for: "printers.setSlot"))
            .setPrinterSlot(destinationId: destinationId, amsId: amsId, trayId: trayId, external: external, nozzle: nozzle, libraryFilamentId: libraryFilamentId, clear: clear)
    }
    func status() async throws -> ControlStatus { try await ControlClient(socketPath:path).status() }
    func devices() async throws -> [ControlDevice] { try await ControlClient(socketPath:path).devices() }
    func aiProvider() async -> String? {
        guard let snapshot = try? await ControlClient(socketPath:path).modelAccess() else { return nil }
        return snapshot.choice == .none ? "AI off" : snapshot.choice.providerName
    }
    func create(instructions: String?, kind: String?, destinationId: String?) async throws -> Project {
        try await ControlClient(socketPath:path).createObject(instructions:instructions, kind:kind, destinationId:destinationId)
    }
    func addPhotoFile(_ id: String, path file: String, forMessage: Bool) async throws -> String {
        try await ControlClient(socketPath: path, timeout: ControlClient.timeout(for: "objects.addFile")).addPhotoFile(id, path: file, forMessage: forMessage)
    }
    func addFile(_ id: String, kind: String, path file: String) async throws -> Project {
        try await ControlClient(socketPath:path, timeout:ControlClient.timeout(for:"objects.addFile")).addFile(id, kind:kind, path:file)
    }
    func correct(_ id: String, note: String, photos: [String]) async throws -> Project {
        try await ControlClient(socketPath: path, timeout: ControlClient.timeout(for: "objects.correct")).correctObject(id, note: note, photos: photos)
    }
    func print(_ id: String, checked: Bool, settings: PrintSettings) async throws -> Project {
        try await ControlClient(socketPath:path, timeout:ControlClient.timeout(for:"objects.print")).printObject(id, checked:checked, settings:settings, overrideDefaults:true)
    }
    func estimate(_ id: String, destinationId: String?, quality: PrintSettings.Quality, strength: PrintSettings.Strength, copies: Int?, filaments: [PrinterFilament], modelVersion: String?, colour: PrintSettings.Colour?, pauseBeforeLayers: [Int], libraryFilamentId: String? = nil, libraryFilamentIds: [String?]? = nil, clientId: String? = nil) async throws -> PrintEstimate {
        try await ControlClient(socketPath:path, timeout:ControlClient.timeout(for:"objects.estimate")).estimate(id, destinationId:destinationId, quality:quality, strength:strength, copies:copies, filaments:filaments, modelVersion:modelVersion, colour:colour, pauseBeforeLayers:pauseBeforeLayers, libraryFilamentId:libraryFilamentId, libraryFilamentIds:libraryFilamentIds, clientId:clientId)
    }
    func cachedEstimate(_ id: String, destinationId: String?, quality: PrintSettings.Quality, strength: PrintSettings.Strength, copies: Int?, filaments: [PrinterFilament], modelVersion: String?, colour: PrintSettings.Colour?, pauseBeforeLayers: [Int], libraryFilamentId: String? = nil, libraryFilamentIds: [String?]? = nil, clientId: String? = nil) async throws -> ControlClient.CachedEstimateResult {
        try await ControlClient(socketPath:path, timeout:ControlClient.timeout(for:"objects.cachedEstimate")).cachedEstimate(id, destinationId:destinationId, quality:quality, strength:strength, copies:copies, filaments:filaments, modelVersion:modelVersion, colour:colour, pauseBeforeLayers:pauseBeforeLayers, libraryFilamentId:libraryFilamentId, libraryFilamentIds:libraryFilamentIds, clientId:clientId)
    }
    func control(_ id: String, _ action: PrintControl) async throws -> Project {
        try await ControlClient(socketPath:path, timeout:ControlClient.timeout(for:action.method)).controlPrint(id, action)
    }
}

/// The objects window's list and the object it shows (spec §5.1, §5.6). It reads the list only while the
/// window is on screen: every 3 s while something is busy, and every 15 s otherwise so a new scan from
/// the phone still shows up. Opening or focusing the window reads it at once.
@MainActor final class ObjectsModel: ObservableObject {
    enum Availability: Equatable {
        case loading, ready
        /// The companion refused the list: objects aren't set up on this Mac (or it predates them).
        case notSetUp
        /// The companion hasn't answered for a while.
        case notRunning
    }
    /// One sentence about an action that didn't go through, shown on that object's page.
    struct Problem: Equatable { let id: String, text: String }

    enum DiscoveryState { case loading, ready, failed }
    @Published private(set) var printerDiscovery = DiscoveryState.loading
    @Published private(set) var phoneDiscovery = DiscoveryState.loading
    /// Connected-phone reads that failed in a row; the footer says so only from `phoneFailuresShown` (#851).
    private var phoneFailures = 0
    static let phoneFailuresShown = 3
    var missingPhoneText: String {
        if availability == .notRunning { return "Not running" }
        switch phoneDiscovery {
        case .loading: return "Checking connected phones…"
        case .ready: return "No phone connected yet"
        case .failed: return "Couldn't read connected phones."
        }
    }
    var missingPrinterText: String {
        if availability == .notRunning { return "Your companion isn't running." }
        switch printerDiscovery {
        case .loading: return "Reading your printer settings…"
        case .ready: return "No printer found in your printer MCP’s settings."
        case .failed: return "Couldn't read your printer settings."
        }
    }

    static let busyDelay: Double = 3, idleDelay: Double = 15

    @Published private(set) var objects: [Project] = []
    @Published private(set) var printerCatalog: PrinterCatalog?
    /// Settings → Printers → Default printer: the choice being saved, or why the last one wasn't (#913).
    @Published private(set) var defaultPrinterChange = DefaultPrinterChange()
    private var printerReads = PrinterReads()
    /// What this Mac's companion can do; nil until it answers. Features it lacks show why instead of failing.
    @Published private(set) var capabilities: ControlStatus.Capabilities?
    @Published private(set) var devices: [ControlDevice] = []
    /// By project id: the designer's credit, the files, and the Ask's type.
    @Published private(set) var extras: [String: PublishedExtras] = [:]
    @Published private(set) var aiProvider: String?
    @Published private(set) var availability = Availability.loading
    @Published var selection: String?
    @Published private var operations: Set<String> = []
    @Published private(set) var answeringPrintConfirmations: Set<String> = []
    var working: Set<String> { operations.union(answeringPrintConfirmations) }
    @Published private(set) var problem: Problem?
    @Published private(set) var corrections: CorrectionQueue {
        didSet { defaults.set(corrections.saved, forKey: "CounterpartQueuedNotes") }
    }
    private let defaults: UserDefaults
    private var correcting: Set<String> = []
    private let companion: any ObjectsCompanion
    private var loop: Task<Void, Never>?
    private var failures = 0
    /// Reads are numbered as they start; a reply older than one already applied is dropped, so a slow read can never
    /// put back a state the project has left (a "Ready to print" shown through a whole pass).
    private var readsStarted = 0
    private var readApplied = 0
    private let now: () -> Date
    private var extrasReadAt: Date?
    private var loadedOnce = false
    /// When the companion last answered with the list (board X100): while it isn't answering, a project's page stays
    /// and says what it shows is from then.
    private(set) var heardAt: Date?
    /// The one line over a project shown while the companion isn't answering; nil while it answers.
    var notAnsweringLine: String? {
        guard availability == .notRunning else { return nil }
        let when = heardAt.map { " This is what it showed \(KnownProjects.when($0, now: now()))." } ?? ""
        return "Counterpart’s background service isn’t answering, so Print waits." + when
    }
    /// New Project is open in the window: nothing is selected on purpose.
    var composing = false
    /// How often the footer's phone and AI, and the capability flags, are read again.
    static let extrasDelay: Double = 30

    init(companion: any ObjectsCompanion, defaults: UserDefaults = .standard, now: @escaping () -> Date = Date.init) {
        self.companion = companion; self.defaults = defaults; self.now = now
        self.corrections = CorrectionQueue(saved: defaults.dictionary(forKey: "CounterpartQueuedNotes"))
    }

    var selected: Project? { objects.first { $0.id == selection } }

    /// The sidebar: Now, Needs you, Ready, Printed, each newest first. Empty groups are left out.
    var groups: [(group: ProjectGroup, objects: [Project])] {
        // An archived project leaves its group for Archived, whatever its status (which Unarchive restores).
        let words = Dictionary(uniqueKeysWithValues:objects.map { ($0.id, extras[$0.id]?.archived == true ? .archived : $0.words.group) })
        return ProjectGroup.allCases.compactMap { group in
            let members = objects.filter { words[$0.id] == group }
            return members.isEmpty ? nil : (group, members)
        }
    }
    var printerProblems: Int {
        printerCatalog?.destinations.filter { $0.state == "offline" || $0.capabilities?.update != nil }.count ?? 0
    }

    func sidebarPrinterStatus(_ printer: PrinterDestination) -> String {
        if objects.contains(where: { object in
            object.words.stage == .printing && ([printer.id] + (printer.aliases ?? [])).contains(object.print?.destinationId ?? object.print?.destination?.id ?? object.printerDestinationId ?? "")
        }) { return "\(printer.name) printing" }
        return printer.state == "busy" ? "\(printer.name) busy" : printer.name
    }

    /// In sidebar order.
    var ordered: [Project] { groups.flatMap(\.objects) }

    /// The sidebar with a search applied, how many projects the search leaves out, and the starters. The sidebar says
    /// that number out loud: previously a search left in the field showed 1 of 10 projects and nothing said the rest
    /// were hidden. The starters are listed whenever no search is typed, projects or not: they once showed only with
    /// nothing selected, which the first-project selection made unreachable.
    func groups(matching query: String) -> (groups: [(group: ProjectGroup, objects: [Project])], hidden: Int, starters: [StarterProject]) {
        let shown = groups.compactMap { entry -> (group: ProjectGroup, objects: [Project])? in
            let matches = entry.objects.filter { $0.matchesSearch(query, additional: [printer(for: $0)?.name ?? ""]) }
            return matches.isEmpty ? nil : (entry.group, matches)
        }
        let starters = query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? StarterProject.all : []
        return (shown, objects.count - shown.reduce(0) { $0 + $1.objects.count }, starters)
    }

    /// Why a search found a project whose title doesn't say (first look U10): read from the same values `groups(matching:)`
    /// searches, so every result that needs a reason has one.
    func searchReason(_ object: Project, query: String) -> SearchSnippet? {
        query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : object.searchSnippet(query, additional: [printer(for: object)?.name ?? ""])
    }

    /// The phone people know, for the footer: the most recently seen paired device, one row per name.
    /// The phone heard from most recently; a pairing from before stable identity is never the one shown.
    var latestDevice: ControlDevice? { devices.filter { $0.legacy != true }.max { ($0.lastSeenAt ?? $0.pairedAt) < ($1.lastSeenAt ?? $1.pairedAt) } }
    var isPolling: Bool { loop != nil }

    func passActivity(_ id: String, index: Int) async throws -> [Project.Activity] {
        try await companion.passActivity(id, index:index)
    }

    func filaments(_ id: String) async throws -> LoadedSpools { try await companion.filaments(id) }

    func colourMapping(_ id: String) async throws -> ColourMapping { try await companion.colourMapping(id) }

    func spareFilaments() async throws -> [SpareFilament] { try await companion.spareFilaments() }

    func printerFilaments(destinationId: String) async throws -> LoadedSpools {
        try await companion.printerFilaments(destinationId: destinationId)
    }

    func setPrinterSlot(destinationId: String, address: MacSpoolSlotAddress, libraryFilamentId: String?) async throws -> LoadedSpools? {
        try await companion.setPrinterSlot(destinationId: destinationId, amsId: address.amsId, trayId: address.trayId,
                                           external: address.external, nozzle: address.nozzle,
                                           libraryFilamentId: libraryFilamentId, clear: libraryFilamentId == nil)
    }

    /// Cancels an active or queued design/cleanup pass (`objects.cancelPass`).
    @discardableResult func cancelPass(_ id: String) async -> Bool {
        await change(id) { try await self.companion.cancelPass(id) }
    }

    /// The previewed printer, for a companion that checks it before printing (`capabilities.defaultPrinter`); an older one
    /// refuses the field.
    private func expected(_ destinationId: String?) -> String? { capabilities?.defaultPrinter == true ? destinationId : nil }

    /// Prints a multi-part model with the spool chosen for each of its colours. `expectedDestinationId`: the printer the
    /// sheet's preview was made for.
    @discardableResult func print(_ id: String, checked: Bool, settings: PrintSettings, filaments: [PrinterFilament], modelVersion: String? = nil, expectedPlate: String? = nil,
                                  expectedDestinationId: String? = nil) async -> Bool {
        guard !working.contains(id) else { return false }
        operations.insert(id)
        defer { operations.remove(id) }
        problem = nil
        do {
            let updated = try await companion.print(id, checked:checked, settings:settings, filaments:filaments, modelVersion:modelVersion, expectedPlate:expectedPlate,
                                                    expectedDestinationId:expected(expectedDestinationId))
            applyReply(updated)
            wake()
            return true
        } catch {
            await refresh()
            problem = Problem(id:id, text:Self.sentence(for:error))
            return false
        }
    }

    @discardableResult func print(_ id: String, checked: Bool, filament: PrinterFilament) async -> Bool {
        guard !working.contains(id) else { return false }
        operations.insert(id)
        defer { operations.remove(id) }
        problem = nil
        do {
            let updated = try await companion.print(id, checked:checked, filament:filament)
            applyReply(updated)
            wake()
            return true
        } catch {
            await refresh()
            problem = Problem(id:id, text:Self.sentence(for:error))
            return false
        }
    }

    /// The project's chosen printer; the default one when it chose none or its choice is no longer configured.
    /// Prints with the sheet's settings when the companion takes them, else with the chosen filament as before.
    @discardableResult func print(_ id: String, checked: Bool, settings: PrintSettings, filament: PrinterFilament?, expectedPlate: String? = nil,
                                  expectedDestinationId: String? = nil) async -> Bool {
        guard !working.contains(id) else { return false }
        operations.insert(id)
        defer { operations.remove(id) }
        problem = nil
        do {
            let updated: Project
            if capabilities?.printSettings == true {
                updated = try await companion.print(id, checked:checked, settings:settings, expectedPlate: expectedPlate, expectedDestinationId: expected(expectedDestinationId))
            }
            else if let filament { updated = try await companion.print(id, checked:checked, filament:filament) }
            else { updated = try await companion.print(id, checked:checked) }
            applyReply(updated)
            wake()
            return true
        } catch {
            await refresh()
            problem = Problem(id:id, text:Self.sentence(for:error))
            return false
        }
    }

    /// The slice estimate for the sheet; nil when the companion can't give one (the sheet says so).
    func estimate(_ id: String, destinationId: String?, quality: PrintSettings.Quality, strength: PrintSettings.Strength, copies: Int?, filaments: [PrinterFilament] = [], modelVersion: String? = nil,
                  colour: PrintSettings.Colour? = nil, pauseBeforeLayers: [Int] = [],
                  libraryFilamentId: String? = nil, libraryFilamentIds: [String?]? = nil, clientId: String? = nil) async throws -> PrintEstimate {
        try await companion.estimate(id, destinationId:destinationId, quality:quality, strength:strength, copies:copies, filaments:filaments, modelVersion:modelVersion, colour:colour, pauseBeforeLayers:pauseBeforeLayers, libraryFilamentId:libraryFilamentId, libraryFilamentIds:libraryFilamentIds, clientId:clientId)
    }
    /// Verified cached estimate (or running status) for these exact settings, never invoking the slicer.
    func cachedEstimate(_ id: String, destinationId: String?, quality: PrintSettings.Quality, strength: PrintSettings.Strength, copies: Int?, filaments: [PrinterFilament] = [], modelVersion: String? = nil,
                        colour: PrintSettings.Colour? = nil, pauseBeforeLayers: [Int] = [],
                        libraryFilamentId: String? = nil, libraryFilamentIds: [String?]? = nil, clientId: String? = nil) async throws -> ControlClient.CachedEstimateResult {
        try await companion.cachedEstimate(id, destinationId:destinationId, quality:quality, strength:strength, copies:copies, filaments:filaments, modelVersion:modelVersion, colour:colour, pauseBeforeLayers:pauseBeforeLayers, libraryFilamentId:libraryFilamentId, libraryFilamentIds:libraryFilamentIds, clientId:clientId)
    }

    /// Pause, resume or stop a print (`capabilities.printControl`). The printer MCP may ask its own confirmation first.
    @discardableResult func control(_ id: String, _ action: PrintControl) async -> Bool {
        guard !working.contains(id) else { return false }
        operations.insert(id)
        defer { operations.remove(id) }
        if problem?.id == id { problem = nil }
        do {
            let updated = try await companion.control(id, action)
            applyReply(updated)
            wake()
            return true
        } catch {
            problem = Problem(id:id, text:Self.sentence(for:error))
            await refresh()
            return false
        }
    }

    /// Match the recorded print destination, not a project's next-print preference or the default printer.
    func projects(forPrinter id: String) -> [Project] {
        let printer = printerCatalog?.destination(for: id)
        let recordedIDs = Set([printer?.id ?? id] + (printer?.aliases ?? []))
        return ordered.filter { project in
            guard let recorded = project.print?.destination?.id else { return false }
            return recordedIDs.contains(recorded)
        }
    }

    /// The slot feeding an active print on this printer, if any (never declarable while printing).
    func activeFilamentSlot(forPrinter id: String) -> String? {
        let printer = printerCatalog?.destination(for: id)
        let canonical = printer?.id ?? id
        let recordedIDs = Set([canonical] + (printer?.aliases ?? []) + (printer?.mcps?.map(\.destinationId) ?? []))
        return ordered.first { project in
            guard project.state == .printing || project.words.printRunning else { return false }
            guard let recorded = project.print?.destinationId ?? project.print?.destination?.id else { return false }
            return recordedIDs.contains(recorded) || printerCatalog?.resolved(recorded)?.id == canonical
        }?.print?.live?.activeFilament?.slot
    }

    func printer(for object: Project) -> PrinterDestination? {
        guard let catalog = printerCatalog else { return nil }
        // A missing saved printer needs a new choice. A different route to the same printer is still that printer.
        return catalog.resolved(object.printerDestinationId ?? catalog.defaultDestinationId)
    }
    /// The same resolution for spool reads, previews and sending a print.
    func printDestination(for object: Project) -> PrinterDestination? {
        guard let destination = printer(for: object), destination.canPreparePrint else { return nil }
        return destination
    }

    func selectPrinter(_ id: String, destinationId: String) async {
        guard !working.contains(id) else { return }
        operations.insert(id)
        defer { operations.remove(id) }
        do {
            let updated = try await companion.selectPrinter(id, destinationId:destinationId)
            applyReply(updated)
            problem = nil
        } catch { problem = Problem(id:id, text:Self.sentence(for:error)) }
    }

    /// Reads the list once and returns the seconds until the next read.
    /// An action's reply is the newest word on its project: a read that started before it is dropped.
    private func applyReply(_ updated: Project) {
        readApplied = startRead()
        if let index = objects.firstIndex(where: { $0.id == updated.id }) { objects[index] = updated }
    }

    /// The number of a read about to start: `apply(read:…)` takes its reply.
    func startRead() -> Int { readsStarted += 1; return readsStarted }

    /// One read's projects, unless a newer read (or an action's reply) was applied first. Returns whether it was.
    @discardableResult func apply(read: Int, _ list: [Project], _ extras: [String: PublishedExtras]) -> Bool {
        guard read > readApplied else { return false }
        readApplied = read
        // Published only when something changed: an unchanged read redraws nothing.
        if objects != list { objects = list }
        if self.extras != extras { self.extras = extras }
        return true
    }

    /// The Design engine row's code design engine: its state, or Set Up, through the companion.
    func codeEngine(_ action: CodeEngineStatus.Action) async throws -> CodeEngineStatus? { try await companion.codeEngine(action) }

    @discardableResult func refresh() async -> Double {
        do {
            let read = startRead()
            let (fetched, extras) = try await companion.objectsWithExtras()
            failures = 0
            heardAt = now()
            // A newer read may already be shown (the event relay's): this one's list is dropped, the rest still runs.
            if apply(read: read, fetched, extras) {
                DownloadsWatcher.shared.follow(extras, projects: fetched)
            }
            for project in objects where corrections.messages[project.id] != nil { sendQueuedNote(project) }
            let list = objects
            await refreshPrinters()
            if availability != .ready { availability = .ready }
            // The first read shows the top project; later, only a project that went away moves the selection.
            // Nothing selected on purpose (New Project is open) stays that way.
            if let current = selection, !list.contains(where: { $0.id == current }) { selection = ordered.first?.id }
            else if selection == nil && !loadedOnce && !composing { selection = ordered.first?.id }
            loadedOnce = true
            await readExtrasIfDue()
            if let problem, !list.contains(where: { $0.id == problem.id }) { self.problem = nil }
            return list.contains(where: ObjectWords.isBusy) ? Self.busyDelay : Self.idleDelay
        } catch is ControlRemoteError {
            // The companion answered and refused: `unavailable` when objects aren't set up here, or
            // `invalid-request` from a companion that predates objects. Either way it is running.
            failures = 0
            if !objects.isEmpty { objects = [] }
            if availability != .notSetUp { availability = .notSetUp }
            return Self.idleDelay
        } catch {
            // The companion may be starting or restarting: keep what's shown for a few tries.
            failures += 1
            if failures >= 3 && availability != .notRunning { availability = .notRunning }
            return Self.busyDelay
        }
    }

    /// Reads the printers. A read that began before a newer answer (a default just saved) is dropped.
    func refreshPrinters() async {
        let read = printerReads.start()
        let catalog = try? await companion.printers()
        guard printerReads.accept(read) else { return }
        show(catalog)
    }

    private func show(_ catalog: PrinterCatalog?) {
        let discovery: DiscoveryState = catalog == nil ? .failed : .ready
        if printerDiscovery != discovery { printerDiscovery = discovery }
        if printerCatalog != catalog { printerCatalog = catalog }
        var change = defaultPrinterChange
        change.listed(savedDefaultPrinter)
        if defaultPrinterChange != change { defaultPrinterChange = change }
    }

    /// The default the companion has saved, as the printer it is listed as now.
    var savedDefaultPrinter: String? {
        printerCatalog.map { $0.resolved($0.defaultDestinationId)?.id ?? $0.defaultDestinationId }
    }

    /// Saves the printer for projects without their own (#913). Projects with their own keep it: nothing about any project
    /// is sent. What shows as the default afterwards is always what the companion says it is.
    func setDefaultPrinter(_ id: String) async {
        guard capabilities?.defaultPrinter == true, defaultPrinterChange.begin(id, saved: savedDefaultPrinter) else { return }
        do {
            let catalog = try await companion.setDefaultPrinter(id)
            // Its answer is the newest word on the printers: a read already under way can't put the old default back.
            printerReads.supersede()
            show(catalog)
            if savedDefaultPrinter == id { defaultPrinterChange.finish() }
            else { defaultPrinterChange.fail(DefaultPrinterChange.kept(catalog.resolved(catalog.defaultDestinationId)?.name), saved: savedDefaultPrinter) }
        } catch {
            // Refused, or no answer came: read what the companion has now before saying anything.
            let read = printerReads.start()
            if let catalog = try? await companion.printers(), printerReads.accept(read) { show(catalog) }
            defaultPrinterChange.fail(Self.sentence(for: error), saved: savedDefaultPrinter)
        }
    }

    private func readExtrasIfDue() async {
        if let extrasReadAt, now().timeIntervalSince(extrasReadAt) < Self.extrasDelay { return }
        extrasReadAt = now()
        if let status = try? await companion.status(), capabilities != status.capabilities { capabilities = status.capabilities }
        if let devices = try? await companion.devices() {
            if devices.map(\.id) != self.devices.map(\.id) || devices.map(\.seenAt) != self.devices.map(\.seenAt) || devices.map(\.lastSeenAt) != self.devices.map(\.lastSeenAt) { self.devices = devices }
            phoneFailures = 0
            if phoneDiscovery != .ready { phoneDiscovery = .ready }
        } else {
            // #851: one read that didn't answer (the companion starting, or busy) briefly said "Couldn't read connected
            // phones." on a Mac with no phone yet. What was shown stays until reads fail several times in a row.
            phoneFailures += 1
            if phoneFailures >= Self.phoneFailuresShown && phoneDiscovery != .failed { phoneDiscovery = .failed }
        }
        let provider = await companion.aiProvider()
        if aiProvider != provider { aiProvider = provider }
    }

    /// Starts a project on this Mac: the request, then each dropped file, then the pass. Photos (JPEG, HEIC, PNG) go
    /// in as photos; STL, 3MF and USDZ as the thing to copy. Returns one sentence when it didn't go through; the
    /// project is selected when it did. `kind` is only the person's own choice: with none, none is sent and the
    /// companion decides from the words and files (#867).
    func startProject(instructions: String, files: [URL], kind: String? = nil, url: String? = nil, destinationId: String? = nil, reasoningEffort: String? = nil) async -> String? {
        if url != nil && capabilities?.publishedModels != true { return "Update Counterpart’s companion to get the designer’s model file." }
        guard capabilities?.objectsCreate == true else { return Self.createUnavailable }
        let text = String(instructions.trimmingCharacters(in:.whitespacesAndNewlines).prefix(4000))
        guard !text.isEmpty || !files.isEmpty || url != nil else { return "Say what you need, or drop a photo or a model." }
        let requestedPrinter = destinationId?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty
        let resolvedPrinter = requestedPrinter.flatMap { printerCatalog?.resolved($0)?.id }
        let createDestinationId = capabilities?.targetPrinterOnCreate == true ? resolvedPrinter : nil
        do {
            // A model page's link: the companion reads the page and gets the designer's own file.
            var object = try await (url != nil && capabilities?.publishedModels == true
                ? companion.createPublished(url:url!, instructions:text.isEmpty ? nil : text, destinationId:createDestinationId)
                : companion.create(instructions:[url, text.isEmpty ? nil : text].compactMap { $0 }.joined(separator:" ").nilIfEmpty,
                                   kind:capabilities?.structuredPasses == true ? kind : nil,
                                   destinationId:createDestinationId))
            if createDestinationId == nil, let targetPrinter = resolvedPrinter, object.printerDestinationId != targetPrinter {
                object = try await companion.selectPrinter(object.id, destinationId: targetPrinter)
            }
            let published = url != nil && capabilities?.publishedModels == true
            for file in files {
                // Open (review of #582, finding 6): a path, read only now; a file since ejected or evicted fails here, after create.
                guard var kind = Self.fileKind(file) else { continue }
                // A published model's own file is the designer's model, never a scan to touch up.
                if published && ["stl", "3mf"].contains(file.pathExtension.lowercased()) { kind = "model" }
                object = try await companion.addFile(object.id, kind:kind, path:file.path)
            }
            object = try await companion.start(object.id, reasoningEffort: reasoningEffort)
            readApplied = startRead()
            if let index = objects.firstIndex(where:{ $0.id == object.id }) { objects[index] = object } else { objects.insert(object, at:0) }
            selection = object.id
            wake()
            return nil
        } catch {
            await refresh()
            return Self.sentence(for:error)
        }
    }

    static let createUnavailable = "Start new projects on your iPhone for now. This Mac can start them after Counterpart's next update."

    /// The one list of files New Project takes (H1–H3, Nov 11): the drop zone, the window, Choose Files…, File ▸ Open…,
    /// a file opened with Counterpart, and the document types in `Config/Info.plist` (which declares only the models,
    /// so Counterpart isn't offered for every photo; `ObjectsModelTests` checks the plist against this list).
    nonisolated static let photoExtensions = ["jpg", "jpeg", "heic", "heif", "png"]
    nonisolated static let modelExtensions = ["stl", "3mf", "usdz"]
    /// The same list as types, for the system file chooser.
    nonisolated static var acceptedContentTypes: [UTType] {
        (photoExtensions + modelExtensions).compactMap { UTType(filenameExtension: $0) }
    }

    /// `photos` or `scan`, from the file's type; nil for anything Counterpart can't use.
    nonisolated static func fileKind(_ url: URL) -> String? {
        let ext = url.pathExtension.lowercased()
        if photoExtensions.contains(ext) { return "photos" }
        if modelExtensions.contains(ext) { return "scan" }
        return nil
    }

    /// The files New Project keeps from `urls`: the ones it can use, once each, after those it already has.
    nonisolated static func usable(_ urls: [URL], besides existing: [URL] = []) -> [URL] {
        var kept: [URL] = []
        for url in urls where fileKind(url) != nil && !existing.contains(url) && !kept.contains(url) { kept.append(url) }
        return kept
    }

    /// The files in `urls` New Project can't use, once each.
    nonisolated static func unusable(_ urls: [URL]) -> [URL] {
        var refused: [URL] = []
        for url in urls where fileKind(url) == nil && !refused.contains(url) { refused.append(url) }
        return refused
    }

    /// What New Project takes, in words, from the one list: "photos (JPG, JPEG, HEIC, HEIF or PNG) or models (STL, 3MF or USDZ)".
    nonisolated static var acceptedWords: String {
        func either(_ items: [String]) -> String {
            let upper = items.map { $0.uppercased() }
            return upper.count < 2 ? upper.joined() : upper.dropLast().joined(separator: ", ") + " or " + upper.last!
        }
        return "photos (\(either(photoExtensions))) or models (\(either(modelExtensions)))"
    }

    /// The sentence for files New Project can't use, named, and what it takes; nil when there are none. One sentence for
    /// a drop on the drop zone, a drop on the window and a file opened with Counterpart.
    nonisolated static func refusal(for urls: [URL]) -> String? {
        let names = unusable(urls).map { "“\($0.lastPathComponent)”" }
        guard !names.isEmpty else { return nil }
        let list = names.count < 3 ? names.joined(separator: " and ") : names.dropLast().joined(separator: ", ") + " and " + names.last!
        return "\(list) can’t start a project, so \(names.count == 1 ? "it wasn’t" : "they weren’t") added. New Project takes \(acceptedWords)."
    }

    /// The project New Project starts as for these files: a model to copy makes it `copy`, anything else `fit`.
    nonisolated static func draftKind(for files: [URL]) -> String { files.contains { fileKind($0) == "scan" } ? "copy" : "fit" }

    /// The window is on screen (true) or closed, hidden or covered (false).
    func setVisible(_ visible: Bool) { setWatching(visible, by:"window") }

    private var watchers: Set<String> = []
    /// Reads keep going while anything shows the projects: the window, or the menu bar popover.
    func setWatching(_ watching: Bool, by watcher: String) {
        if watching { watchers.insert(watcher) } else { watchers.remove(watcher) }
        if watchers.isEmpty { loop?.cancel(); loop = nil; return }
        guard loop == nil else { return }
        loop = Task { [weak self] in
            while !Task.isCancelled {
                guard let delay = await self?.refresh() else { return }
                try? await Task.sleep(for:.seconds(delay))
            }
        }
    }

    /// Read now and restart the cadence, e.g. when the window becomes key or after an action.
    func wake() {
        guard loop != nil else { return }
        loop?.cancel(); loop = nil
        let watching = watchers
        watchers = []
        for watcher in watching { setWatching(true, by:watcher) }
    }

    /// Runs one action on one object. Returns whether it went through. Answers a published model's `file` Ask with
    /// the designer's file: the companion copies it and resumes.
    @discardableResult func useModelFile(_ file: URL, for id: String) async -> Bool {
        await change(id) { try await self.companion.addFile(id, kind:"model", path:file.path) }
    }

    /// Project Settings' Status: `not-printed`, `printed`, `works` (Done), `needs-changes`.
    @discardableResult func setStatus(_ status: String, for id: String, versionId: String? = nil) async -> Bool {
        guard capabilities?.projectSettings == true else { return false }
        let pending = objects.first(where: { $0.id == id })?.pendingFollowup
        var patch: [String: JSONValue] = ["status": .string(status)]
        if let versionId { patch["versionId"] = .string(versionId) }
        let sent = patch
        let done = await change(id) { try await self.companion.setProjectSettings(id, sent) }
        if done, status == "works", let pending { corrections.sent(pending, for: id) }
        if done { await refresh() } // the settings the sidebar and "Did it fit?" read
        return done
    }
    @discardableResult func rename(_ id: String, title: String) async -> Bool {
        guard capabilities?.projectRename == true else { return false }
        return await change(id) { try await self.companion.setProjectSettings(id, ["title": .string(title)]) }
    }
    func savePreferences(_ id: String, patch sharedPatch: [String: CounterpartKit.JSONValue]) async throws {
        let patch = try JSONDecoder().decode([String: JSONValue].self, from: JSONEncoder().encode(sharedPatch))
        guard capabilities?.projectPreferences == true else { throw ControlClientError.unavailable }
        let pending = objects.first(where: { $0.id == id })?.pendingFollowup
        guard await change(id, { try await self.companion.setProjectSettings(id, patch) }) else {
            throw CompanionError(code: "settings-failed", message: problem?.text ?? "Couldn't save Project Settings.")
        }
        if patch["status"] == .string("works"), let pending { corrections.sent(pending, for: id) }
    }

    /// "See it together": the Mac works out where the scanned object sits in the existing part, changing nothing.
    func locate(_ id: String, versionId: String? = nil, refresh: Bool = false) async {
        guard !working.contains(id) else { return }
        _ = await change(id, {
            if refresh { return try await self.companion.refreshPlacement(id, versionId: versionId) }
            if let versionId { return try await self.companion.locate(id, versionId: versionId) }
            return try await self.companion.locate(id)
        })
    }

    /// "Make something else from this scan" was chosen on a project's page: New opens holding that scan (MainWindow).
    @Published var makingFromScan: Project?

    /// Make something else from this scan (design §3.3): the new project appears at once, selected, saying its scan is
    /// being brought over. A fit sends how its exact size is settled (`fit`), as the iPhone does. Returns the problem in
    /// words, or nil.
    func makeFromScan(_ id: String, kind: String, instructions: String, fit: ProjectFit? = nil, destinationId: String? = nil, photos: [URL] = [], reasoningEffort: String? = nil) async -> String? {
        let requestedPrinter = destinationId?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty
        let resolvedPrinter = requestedPrinter.flatMap { printerCatalog?.resolved($0)?.id }
        if resolvedPrinter != nil && capabilities?.targetPrinterOnCreate != true {
            return TargetPrinterSelection.updateForMakeFromScanPrinter
        }
        if !photos.isEmpty && capabilities?.makeFromScanPhotos != true {
            return "Update Counterpart to attach extra photos when making something else from a scan."
        }
        do {
            let made = try await companion.makeFromScan(id, kind: kind, instructions: instructions, fit: kind == "fit" ? fit : nil, destinationId: resolvedPrinter, photos: photos, reasoningEffort: reasoningEffort)
            readApplied = startRead()
            objects.removeAll { $0.id == made.id }
            objects.insert(made, at: 0)
            selection = made.id
            wake()
            return nil
        } catch let error as ControlClientError where error == .unavailable {
            return "Update Counterpart to make something else from a scan you already have."
        } catch {
            return (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
        }
    }

    func makePlate(_ plan: PlatePlan) async throws -> Project {
        let items = plan.items
        let ids = Set(items.map(\.id))
        guard items.count >= 2, items.count <= PlatePlan.limit,
              working.isDisjoint(with: ids) else {
            throw ControlRemoteError(code: "conflict", message: "Choose at least two available models for the plate.")
        }
        guard let source = objects.first(where: { $0.id == plan.id }), let destination = printDestination(for: source),
              destination.id == plan.printer.id, destination.capabilities?.plateLayout == true else {
            throw ControlRemoteError(code: "conflict", message: "The printer changed. Reopen Print Together to choose a printer.")
        }
        for item in items {
            guard let project = objects.first(where: { $0.id == item.id }),
                  project.updatedAtMs == item.updatedAtMs, PlatePlan.canUse(project) else {
                throw ControlRemoteError(code: "conflict", message: "A selected project changed or is unavailable. Reopen Print Together to use the latest models.")
            }
        }
        operations.formUnion(ids)
        defer { operations.subtract(ids) }
        let plate = try await companion.makePlate(destinationId: destination.id, items: items)
        guard !ids.contains(plate.id) else { throw ControlClientError.invalidResponse }
        readApplied = startRead()
        objects.removeAll { $0.id == plate.id }
        objects.insert(plate, at: 0)
        selection = plate.id
        wake()
        return plate
    }

    func duplicate(_ id: String) async throws {
        guard capabilities?.projectPreferences == true, !working.contains(id) else { throw ControlClientError.unavailable }
        operations.insert(id)
        defer { operations.remove(id) }
        let copied = try await companion.duplicate(id)
        readApplied = startRead()
        objects.removeAll { $0.id == copied.id }
        objects.insert(copied, at: 0)
        selection = copied.id
        wake()
    }

    func projectSettingsContext(_ id: String) async throws -> ProjectSettingsForm.Context {
        let catalog = try await companion.printers()
        let fusion = await companion.fusionAvailable()
        var colours: [ProjectSettingsForm.Colour] = []
        var filamentProblem: String?
        do {
            let loaded = try await companion.filaments(id)
            // A blocked spool can't be a default; with nothing else loaded, say why there is no choice (#912).
            filamentProblem = loaded.nothingToChoose
            colours = loaded.filaments.map { spool in
                .init(id: String(spool.slot), name: spool.title,
                      value: .object(spool.external ? ["external": .bool(true)] : ["amsSlot": .number(Double(spool.slot))]))
            }
            if !colours.isEmpty { colours.insert(.init(id: "auto", name: "Suggested spool", value: .object(["auto": .bool(true)])), at: 0) }
        } catch { filamentProblem = Self.sentence(for: error) }
        return .init(printers: catalog.destinations.map { .init(id: $0.id, name: $0.name,
            quality: $0.capabilities?.quality ?? false, strength: $0.capabilities?.strength ?? false, copies: $0.capabilities?.copies == true, materialChoice: $0.capabilities?.materialChoice == true) },
            defaultPrinter: catalog.defaultDestinationId, colours: colours, fusionAvailable: fusion, filamentProblem: filamentProblem,
            checksPrinter: capabilities?.defaultPrinter == true)
    }

    /// Archive hides a project from the sidebar's groups and keeps everything; Unarchive brings its status back.
    @discardableResult func setArchived(_ archived: Bool, for id: String) async -> Bool {
        guard capabilities?.projectSettings == true else { return false }
        let done = await change(id) { try await self.companion.setProjectSettings(id, ["archived": .bool(archived)]) }
        if done { await refresh() }
        return done
    }

    func addStarter(_ starter: StarterProject) async throws {
        let project = try await companion.addStarter(starter.id)
        applyReply(project)
        selection = project.id
        wake()
    }

    @discardableResult func selectPlate(_ id: String, plate: ProjectPlate) async -> Bool {
        await change(id) { try await self.companion.selectPlate(id, fileIndex: plate.fileIndex, plateIndex: plate.plateIndex) }
    }

    @discardableResult func answerPreference(_ id: String, askId: String, text: String) async -> Bool {
        await change(id) { try await self.companion.answerPreference(id, askId:askId, text:text) }
    }

    /// Answers a `choice` Ask (plates, objects, colours) with the options picked.
    @discardableResult func answerAsk(_ id: String, askId: String, choices: [String]) async -> Bool {
        guard !choices.isEmpty else { return false }
        return await change(id) { try await self.companion.answerAsk(id, askId:askId, choices:choices) }
    }

    /// One change to one project, shown as working while it runs; a refusal reads the project again.
    private func change(_ id: String, _ body: @escaping () async throws -> Project) async -> Bool {
        guard !working.contains(id) else { return false }
        operations.insert(id)
        defer { operations.remove(id) }
        if problem?.id == id { problem = nil }
        do {
            let updated = try await body()
            applyReply(updated)
            wake()
            return true
        } catch {
            problem = Problem(id:id, text:Self.sentence(for:error))
            await refresh()
            return false
        }
    }

    /// Copy evidence to the companion now, so a queued correction survives closing either app.
    @discardableResult func requestChanges(_ id: String, note: String, photos: [URL] = [], reasoningEffort: String? = nil) async -> Bool {
        guard let project = objects.first(where: { $0.id == id }), project.canAskForChanges, !working.contains(id) else { return false }
        if !project.changesWait { return await perform(.correct, on: id, note: note, photos: photos, reasoningEffort: reasoningEffort) }
        operations.insert(id)
        defer {
            operations.remove(id)
            if let current = objects.first(where: { $0.id == id }) { sendQueuedNote(current) }
        }
        return await queueChanges(id, note: note, photos: photos, reasoningEffort: reasoningEffort)
    }

    private func queueChanges(_ id: String, note: String, photos: [URL], messageId: String? = nil, reasoningEffort: String? = nil) async -> Bool {
        do {
            var uploaded: [String] = []
            for photo in photos { uploaded.append(try await companion.addPhotoFile(id, path: photo.path, forMessage: true)) }
            let available = photos.isEmpty ? objects.first(where: { $0.id == id }).flatMap { corrections.availablePhotos($0) } : uploaded
            corrections.add(note.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "See the photos I added." : note, for: id, photos: available, messageId: messageId, reasoningEffort: reasoningEffort)
            attempts.settled(id)
            if let project = objects.first(where: { $0.id == id }) { sendQueuedNote(project) }
            return true
        } catch { problem = Problem(id: id, text: Self.sentence(for: error)); return false }
    }

    private var attempts = NoteAttempts()
    private func sendQueuedNote(_ project: Project) {
        guard let note = corrections.due(project), !correcting.contains(project.id), !working.contains(project.id), project.pendingFollowup == nil else { return }
        correcting.insert(project.id)
        Task {
            defer { correcting.remove(project.id) }
            do {
                let updated: Project
                let photos = capabilities?.messagePhotos == true ? corrections.messages[project.id]?.first?.photos : nil
                let effort = corrections.dueReasoningEffort(project.id)
                if effort != nil {
                    updated = try await companion.correct(project.id, note: note, photos: [], photoNames: photos, messageId: capabilities?.messageIds == true ? corrections.dueId(project.id) : nil, reasoningEffort: effort)
                } else if capabilities?.messageIds == true, let messageId = corrections.dueId(project.id) {
                    updated = try await companion.correct(project.id, note: note, photos: [], photoNames: photos, messageId: messageId)
                } else if let photos {
                    updated = try await companion.correct(project.id, note: note, photoNames: photos)
                } else { updated = try await companion.correct(project.id, note: note) }
                corrections.sent(note, for: project.id)
                applyReply(updated)
                correcting.remove(project.id)
                sendQueuedNote(updated)
                wake()
            } catch let failure as ControlRemoteError where failure.code == "conflict" && failure.message == "Wait until the current step finishes." {
                // Another device got there first. Keep the note for the next end of step.
            } catch {
                let message = Self.sentence(for: error)
                corrections.fail(project.id, message: message)
                problem = Problem(id: project.id, text: message)
            }
        }
    }

    func retryQueuedChange(_ project: Project) {
        corrections.retry(project.id)
        if problem?.id == project.id { problem = nil }
        sendQueuedNote(project)
    }
    func discardQueuedChange(_ project: Project) {
        if let note = corrections.entries[project.id]?.first { corrections.sent(note, for: project.id) }
        if problem?.id == project.id { problem = nil }
        sendQueuedNote(project)
    }

    /// Sends a size question's numbers. One at a time per project, like every other action on it.
    @discardableResult func answerSizes(_ sizes: [AskSizesForm.Answer], on id: String) async -> Bool {
        guard !working.contains(id), !sizes.isEmpty else { return false }
        operations.insert(id)
        defer { operations.remove(id) }
        if problem?.id == id { problem = nil }
        do {
            applyReply(try await companion.answerSizes(id, sizes: sizes))
            wake()
            return true
        } catch {
            problem = Problem(id:id, text:Self.sentence(for:error))
            // A refusal usually means the object moved on (another device, or a finished step): show where it is now.
            await refresh()
            return false
        }
    }

    func startIncompleteCapture(_ id: String, capture: Project.IncompleteCapture) async {
        guard capabilities?.allowIncompleteCapture == true, capture.enough, capture.canStart, !working.contains(id),
              let project = objects.first(where: { $0.id == id }), ObjectWords.isDraft(project),
              project.incompleteCapture == capture else { return }
        operations.insert(id)
        defer { operations.remove(id) }
        if problem?.id == id { problem = nil }
        do {
            applyReply(try await companion.startIncompleteCapture(id, capture: capture))
            wake()
        } catch {
            problem = Problem(id: id, text: Self.sentence(for: error))
            await refresh()
        }
    }

    @discardableResult func perform(_ action: ObjectAction, on id: String, note: String = "", photos: [URL] = [], reasoningEffort: String? = nil) async -> Bool {
        guard !working.contains(id) else { return false }
        operations.insert(id)
        defer { operations.remove(id) }
        if problem?.id == id { problem = nil }
        var messageId: String?
        do {
            let updated: Project
            switch action {
            case .print: updated = try await companion.print(id, checked:false)
            case .printChecked: updated = try await companion.print(id, checked:true)
            case .correct:
                let text = note.trimmingCharacters(in:.whitespacesAndNewlines)
                // One id for this note across every try, so the companion never records it twice.
                let held = objects.first(where: { $0.id == id })?.pendingFollowup == text
                let names = capabilities?.messagePhotos == true && !held ? objects.first(where: { $0.id == id }).map { corrections.availablePhotos($0) ?? [] } : nil
                // The id is the note's words and its attachments: two photo-only notes are two notes.
                messageId = capabilities?.messageIds == true ? attempts.id(for: text, photos: photos.map(\.path) + (names ?? []), in: id) : nil
                if let reasoningEffort, !reasoningEffort.isEmpty {
                    updated = try await companion.correct(id, note: text.isEmpty ? "See the photos I added." : text,
                        photos: photos.map(\.path), photoNames: names, messageId: messageId, reasoningEffort: reasoningEffort)
                } else if let messageId {
                    updated = try await companion.correct(id, note: text.isEmpty ? "See the photos I added." : text,
                        photos: photos.map(\.path), photoNames: names, messageId: messageId)
                } else
                // A held-message retry lets the companion retain its recorded evidence. Pending photos may belong to a later message.
                if capabilities?.messagePhotos == true, let project = objects.first(where: { $0.id == id }), project.pendingFollowup != text {
                    updated = try await companion.correct(id, note: text.isEmpty ? "See the photos I added." : text,
                        photos: photos.map(\.path), photoNames: corrections.availablePhotos(project) ?? [])
                } else {
                    updated = photos.isEmpty ? try await companion.correct(id, note:text)
                        : try await companion.correct(id, note:text.isEmpty ? "See the photos I added." : text, photos:photos.map(\.path))
                }
            case .bestGuess: updated = try await companion.answerCloseup(id, bestGuess:true)
            case .retry: updated = try await companion.start(id)
            }
            if action == .correct { corrections.sent(note.trimmingCharacters(in: .whitespacesAndNewlines), for: id); attempts.settled(id) }
            applyReply(updated)
            wake()
            return true
        } catch let failure as ControlRemoteError where action == .correct && failure.code == "conflict" && failure.message == "Wait until the current step finishes." {
            return await queueChanges(id, note: note, photos: photos, messageId: messageId, reasoningEffort: reasoningEffort)
        } catch {
            problem = Problem(id:id, text:Self.sentence(for:error))
            // A refusal usually means the object moved on (another device, or a finished step): show where it is now.
            await refresh()
            return false
        }
    }

    @discardableResult func answerPrintConfirmation(_ id: String, confirmationId: String, answer: PrintConfirmationAnswer) async -> Bool {
        guard !answeringPrintConfirmations.contains(id) else { return false }
        guard let question = objects.first(where:{ $0.id == id })?.printConfirmation, question.id == confirmationId else {
            problem = Problem(id:id, text:"That print confirmation has changed. Review the current request.")
            return false
        }
        // The shared checks, last before sending: never an accept that skips a required field, answers an expired
        // question, or one this Mac can't show.
        if answer.action == .accept, !question.canAccept(answer.content ?? [:], atMs: Date().timeIntervalSince1970 * 1000) {
            problem = Problem(id:id, text:"Complete the required checks before confirming this print. The request may have expired.")
            return false
        }
        answeringPrintConfirmations.insert(id)
        defer { answeringPrintConfirmations.remove(id) }
        if problem?.id == id { problem = nil }
        do {
            let updated = try await companion.answerPrintConfirmation(id, confirmationId:confirmationId, answer:answer)
            applyReply(updated)
            wake()
            return true
        } catch {
            problem = Problem(id:id, text:Self.sentence(for:error))
            await refresh()
            return false
        }
    }

    /// Deletes one object from this Mac. The page moves to the next object (or the one before the last).
    /// Returns whether it went through; if not, the object stays and its page says why.
    @discardableResult func delete(_ id: String) async -> Bool {
        guard !working.contains(id) else { return false }
        operations.insert(id)
        defer { operations.remove(id) }
        if problem?.id == id { problem = nil }
        do {
            try await companion.delete(id)
            corrections.remove(id)
            if let index = objects.firstIndex(where: { $0.id == id }) {
                objects.remove(at:index)
                if selection == id { selection = objects.isEmpty ? nil : objects[min(index, objects.count - 1)].id }
            }
            wake()
            return true
        } catch {
            problem = Problem(id:id, text:Self.sentence(for:error))
            return false
        }
    }

    /// One plain sentence for an action that didn't go through: the companion's own, whenever it sends one.
    /// `internal` never carries one.
    nonisolated static func sentence(for error: Error) -> String {
        if let remote = error as? ControlRemoteError {
            let message = remote.message.trimmingCharacters(in: .whitespacesAndNewlines)
            if remote.code != "internal", !message.isEmpty, !legacyDefaults.contains(message) { return message }
            switch remote.code {
            case "conflict": return "That can't be done right now."
            case "not-found": return "This one is no longer on your Mac."
            case "unavailable": return "That isn’t available on your Mac right now."
            case "invalid-request", "unsupported-version": return "Update Counterpart on this Mac, then try again."
            case "timed-out": return "Your Mac took too long to answer. It may still finish; this page updates when it does."
            case "busy": return "Your Mac is answering too many requests at once. Try again in a moment."
            default: return "Something went wrong on your Mac."
            }
        }
        switch error as? ControlClientError {
        case .timedOut?: return "That's taking longer than usual. This page will update when it's done."
        case .unavailable?: return "Counterpart couldn’t start in the background."
        // An older companion closed a request at its deadline without a word; the work may still have been done.
        case .invalidResponse?: return "Your Mac didn’t answer. It may still have done it: this page shows what it did."
        default: return "Something went wrong on your Mac."
        }
    }

    /// The words a companion from before Nov 6 sent with each code: written for developers, never shown.
    nonisolated private static let legacyDefaults: Set<String> = [
        "Invalid local control request", "Unsupported local control version", "The requested item is no longer available",
        "The requested operation conflicts with current state", "The requested capability is unavailable", "The local control operation failed",
    ]
}

private extension String {
    var nilIfEmpty: String? { isEmpty ? nil : self }
}

/// After printing, "Did it fit?" It works marks the project Done (`status: works`); Needs changes starts Ask for
/// changes with "After printing: " and keeps the print history. Asked once per print: an answer, or Not Now, ends it
/// until the next print finishes.
enum DidItFit {
    /// This project's last print.
    static func key(_ object: Project) -> String { "fit.dismissed.\(object.id).\(object.print?.printId ?? object.print?.bundleId ?? "")" }
    /// Whether to ask: not once it's answered (Needs changes is the answer the companion keeps) or set aside.
    static func asks(_ object: Project, _ extras: PublishedExtras?, defaults: UserDefaults = .standard) -> Bool {
        extras?.status != "needs-changes" && !defaults.bool(forKey: key(object))
    }
    static func dismiss(_ object: Project, defaults: UserDefaults = .standard) { defaults.set(true, forKey: key(object)) }
}

/// What a project's stage offers on the Mac: `ProjectDetail` renders these, and ObjectsModelTests asks them about the
/// projects the model holds.
enum ProjectStageOffer {
    /// The pictures the chooser over the stage offers: every gallery entry when there is more than one, none for one.
    static func pictureChoices(_ object: Project) -> [ProjectGallery.Entry] {
        let entries = ProjectGallery(project: object).entries
        return entries.count > 1 ? entries : []
    }

    /// See It Together sits on the stage while the part is shown, for a part the Mac can locate (`canLocate`).
    static func seeItTogether(_ object: Project, showing entry: ProjectGallery.Entry?) -> Bool {
        entry?.isPlacementSurface == true && object.canLocate
    }
}


/// What the Mac's stage still shows (`StageStill` in ProjectDetail; review S7 on #539): never a bare backdrop.
enum StageStillState: Equatable {
    case shown, loading(String), notAvailable(String, retry: Bool)

    /// `file`: the picture's file in the project's folder. `decoded`: nil while it is read, else whether it opened.
    static func shows(_ still: Project.Still, file: URL?, decoded: Bool?, label: String, unavailableLine: String,
                      renderingModel: Bool = false) -> StageStillState {
        let coming = "\(label): coming from this Mac"
        switch still {
        case .waiting: return .loading(coming)
        case .notAvailable: return .notAvailable(unavailableLine, retry: false)
        case .picture:
            guard file != nil else { return .notAvailable("This picture isn’t in the project’s folder.", retry: false) }
            switch decoded {
            case nil: return .loading(coming)
            case true?: return .shown
            case false?: return renderingModel ? .loading(coming) : .notAvailable("This picture couldn’t be opened.", retry: true)
            }
        }
    }
}

/// New Project's draft: the files it starts with, and the ones it couldn't take (named in the drop zone).
struct NewProjectDraft: Identifiable, Equatable {
    let id = UUID()
    var files: [URL] = []
    var refused: [URL] = []
    /// A project whose scan the new one is made from (design §3.3).
    var seed: Project? = nil
    /// What a drop on the window or an open makes: the files New Project can use, and the others to name. Nil when
    /// none can be used: the window shows `ObjectsModel.refusal` instead.
    static func from(_ urls: [URL]) -> NewProjectDraft? {
        let files = ObjectsModel.usable(urls)
        return files.isEmpty ? nil : NewProjectDraft(files: files, refused: ObjectsModel.unusable(urls))
    }
}

/// Files opened with Counterpart (Finder Open With, a double-click, the Dock icon, `open -a`) and File ▸ Open…, held
/// as they came until the window takes them into New Project exactly as a drop on it does (H1, H2, Nov 11). Files it
/// can't use are kept too, so the window comes forward and names them (review of #582: never refuse in silence).
@MainActor final class OpenedFiles {
    static let shared = OpenedFiles()
    // The window drains the queue synchronously. @Published sends from willSet, so it used to
    // read the previous selection and leave the Finder file waiting for the next open (#884).
    private let pending = CurrentValueSubject<[URL], Never>([])
    var waiting: [URL] { pending.value }
    var arrivals: AnyPublisher<[URL], Never> { pending.eraseToAnyPublisher() }

    @discardableResult func receive(_ urls: [URL]) -> Bool {
        var batch = waiting
        for url in urls where url.isFileURL && !batch.contains(url) { batch.append(url) }
        guard batch.count != waiting.count else { return false }
        pending.send(batch)
        return true
    }

    func take() -> [URL] {
        let batch = waiting
        if !batch.isEmpty { pending.send([]) }
        return batch
    }
}
