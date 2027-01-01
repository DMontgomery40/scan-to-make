import XCTest
import SwiftUI
import Combine
import UniformTypeIdentifiers
import CounterpartKit
import RealityKit

/// One companion's objects, as the control socket serves them.
private actor FakeObjects: ObjectsCompanion {
    var items: [[String: Any]] = []
    var listError: Error?
    var actionError: Error?
    private(set) var calls: [String] = []
    /// Each makeFromScan's `fit`, in order.
    private(set) var madeFits: [ProjectFit?] = []
    /// Target printers forwarded on create / createPublished / makeFromScan, in order.
    private(set) var createdDestinations: [String?] = []
    private(set) var correctionPhotoNames: [[String]?] = []
    private(set) var messageUploadFlags: [Bool] = []
    private var beforeDuplicateReply: (@Sendable () async -> Void)?
    func beforeDuplicateReturns(_ action: @escaping @Sendable () async -> Void) { beforeDuplicateReply = action }
    private var discoveryAvailable = false
    func enableDiscovery() { discoveryAvailable = true }
    private var listedPrinters: [PrinterDestination] = []
    func setPrinters(_ value: [PrinterDestination]) { listedPrinters = value }

    private(set) var plateRequests: [[PlateLayoutItem]] = []
    func makePlate(destinationId: String, items: [PlateLayoutItem]) async throws -> Project {
        plateRequests.append(items)
        let made = item("new-plate", "ready", ["printerDestinationId": destinationId,
                                                 "current": ["model": "plate.3mf", "renders": []]])
        self.items.append(made)
        return try project(made)
    }

    // The hosted Print sheet uses the real control client, against one-response local fixtures.
    /// How many prints the sheet asked for.
    private(set) var sends = 0
    private(set) var previewReady = false
    private(set) var sliceRequests = 0
    enum Cache { case miss, hit, lateRunning }
    private var cache: Cache = .miss
    private(set) var cacheWaiting = false
    func cacheResponse(_ response: Cache) { cache = response }
    func releaseLookup() { cacheWaiting = false }
    func cachedEstimate(_ id: String, destinationId: String?, quality: PrintSettings.Quality, strength: PrintSettings.Strength,
                        copies: Int?, filaments: [PrinterFilament], modelVersion: String?, colour: PrintSettings.Colour?,
                        pauseBeforeLayers: [Int], libraryFilamentId: String?, libraryFilamentIds: [String?]?,
                        clientId: String?) async throws -> ControlClient.CachedEstimateResult {
        guard let printPaths else { return .miss }
        switch cache {
        case .miss: return .miss
        case .lateRunning:
            cacheWaiting = true
            while cacheWaiting { try await Task.sleep(for: .milliseconds(10)) }
            return .running
        case .hit:
            defer { previewReady = true }
            return try await SocketObjects(path: printPaths.preview).cachedEstimate(id, destinationId: destinationId,
                quality: quality, strength: strength, copies: copies, filaments: filaments, modelVersion: modelVersion,
                colour: colour, pauseBeforeLayers: pauseBeforeLayers, libraryFilamentId: libraryFilamentId,
                libraryFilamentIds: libraryFilamentIds, clientId: clientId)
        }
    }
    private(set) var inventoryReady = false
    private var delayInventory = false
    private var pendingInventory: CheckedContinuation<Void, Never>?
    func delayFirstInventory() { delayInventory = true }
    var inventoryWaiting: Bool { pendingInventory != nil }
    func finishInventory() { pendingInventory?.resume(); pendingInventory = nil }
    private var printPaths: (inventory:String, preview:String, send:String)?
    func spoolReplies(inventory: String, preview: String, send: String) { printPaths = (inventory, preview, send) }
    func colourMapping(_ id: String) async throws -> ColourMapping {
        if delayInventory {
            delayInventory = false
            await withCheckedContinuation { pendingInventory = $0 }
            return .init(filaments: [.init(index: 1)], trays: [], modelVersion: "old")
        }
        guard let printPaths else { throw ControlClientError.unavailable }
        defer { inventoryReady = true }
        return try await SocketObjects(path: printPaths.inventory).colourMapping(id)
    }
    func print(_ id: String, checked: Bool, settings: PrintSettings, filaments: [PrinterFilament], modelVersion: String?, expectedPlate: String?, expectedDestinationId: String?) async throws -> Project {
        sends += 1
        guard let printPaths else { throw ControlClientError.unavailable }
        return try await SocketObjects(path: printPaths.send).print(id, checked: checked, settings: settings,
            filaments: filaments, modelVersion: modelVersion, expectedPlate: expectedPlate, expectedDestinationId: expectedDestinationId)
    }
    func filaments(_ id: String) async throws -> LoadedSpools {
        if delayInventory {
            delayInventory = false
            await withCheckedContinuation { pendingInventory = $0 }
            throw ControlRemoteError(code: "unavailable", message: "Old printer is offline")
        }
        guard let printPaths else { throw ControlClientError.unavailable }
        defer { inventoryReady = true }
        return try await SocketObjects(path: printPaths.inventory).filaments(id)
    }
    func estimate(_ id: String, destinationId: String?, quality: PrintSettings.Quality, strength: PrintSettings.Strength,
                  copies: Int?, filaments: [PrinterFilament], modelVersion: String?, colour: PrintSettings.Colour?, pauseBeforeLayers: [Int],
                  libraryFilamentId: String?, libraryFilamentIds: [String?]?, clientId: String?) async throws -> PrintEstimate {
        guard let printPaths else { throw ControlClientError.unavailable }
        sliceRequests += 1
        guard cache != .hit, sliceRequests == 1 else { throw ControlClientError.unavailable }
        defer { previewReady = true }
        return try await SocketObjects(path: printPaths.preview).estimate(id, destinationId:destinationId, quality:quality, strength:strength,
            copies:copies, filaments:filaments, modelVersion:modelVersion, colour:colour, pauseBeforeLayers:pauseBeforeLayers,
            libraryFilamentId:libraryFilamentId, libraryFilamentIds:libraryFilamentIds, clientId:clientId)
    }
    func cancelPass(_ id: String) async throws -> Project {
        calls.append("cancelPass:\(id)")
        if let actionError { throw actionError }
        guard let index = items.firstIndex(where: { $0["id"] as? String == id }) else { throw ControlRemoteError(code: "not-found", message: "") }
        items[index]["state"] = "failed"
        items[index]["failure"] = "Cancelled."
        items[index]["passes"] = [["startedAtMs": 1, "endedAtMs": 2, "status": "cancelled", "words": "Cancelled"]]
        return try project(items[index])
    }
    func print(_ id: String, checked: Bool, settings: PrintSettings, expectedPlate: String?, expectedDestinationId: String?) async throws -> Project {
        sends += 1
        guard let printPaths else { throw ControlClientError.unavailable }
        return try await SocketObjects(path: printPaths.send).print(id, checked:checked, settings:settings, expectedPlate:expectedPlate, expectedDestinationId:expectedDestinationId)
    }
    func selectPrinter(_ id: String, destinationId: String) async throws -> Project {
        try change(id, "selectPrinter:\(destinationId)", ["printerDestinationId":destinationId])
    }
    func printers() async throws -> PrinterCatalog {
        guard discoveryAvailable else { throw ControlClientError.unavailable }
        let answer = PrinterCatalog(destinations: listedPrinters, defaultDestinationId: defaultPrinter)
        if holdPrinters {
            holdPrinters = false
            await withCheckedContinuation { heldPrinters = $0 }
        }
        return answer
    }
    private(set) var defaultPrinter = "current"
    private(set) var defaultRequests: [String] = []
    private var holdPrinters = false
    private var heldPrinters: CheckedContinuation<Void, Never>?
    /// The next list is read now and answered later, as a slow companion does.
    func holdNextPrinters() { holdPrinters = true }
    var printersHeld: Bool { heldPrinters != nil }
    func releasePrinters() { heldPrinters?.resume(); heldPrinters = nil }
    private var defaultError: Error?
    private var defaultSavedAnyway = false
    /// The next saves fail; `saved`: the companion saved it and only its answer was lost.
    func failDefault(with error: Error?, saved: Bool = false) { defaultError = error; defaultSavedAnyway = saved }
    func setDefault(_ id: String) { defaultPrinter = id }
    func setDefaultPrinter(_ destinationId: String) async throws -> PrinterCatalog {
        defaultRequests.append(destinationId)
        if let defaultError {
            if defaultSavedAnyway { defaultPrinter = destinationId }
            throw defaultError
        }
        defaultPrinter = destinationId
        return PrinterCatalog(destinations: listedPrinters, defaultDestinationId: defaultPrinter)
    }
    private var listedDevices: [ControlDevice] = []
    func setDevices(_ value: [ControlDevice]) { listedDevices = value }
    func devices() async throws -> [ControlDevice] {
        guard discoveryAvailable else { throw ControlClientError.unavailable }
        return listedDevices
    }

    private var controlWaiter: CheckedContinuation<Void, Never>?
    func control(_ id: String, _ action: PrintControl) async throws -> Project {
        calls.append("control-waiting")
        await withCheckedContinuation { controlWaiter = $0 }
        return try change(id, "control-finished", [:])
    }
    func finishControl() { controlWaiter?.resume(); controlWaiter = nil }
    private(set) var confirmationAnswer: PrintConfirmationAnswer?
    func set(_ items: [[String: Any]]) { self.items = items }
    private(set) var settingsPatches: [String: [String: JSONValue]] = [:]
    private var capabilities: ControlStatus.Capabilities?
    func setCapabilities(_ capabilities: ControlStatus.Capabilities) { self.capabilities = capabilities }
    private(set) var codeEngineCalls: [String] = []
    func codeEngine(_ action: CodeEngineStatus.Action) async throws -> CodeEngineStatus? {
        codeEngineCalls.append("cad." + action.rawValue)
        return action == .setup
            ? CodeEngineStatus(state: "setting-up", message: "Setting up… 0 s so far.", server: "bambu-printer-mcp", seconds: 0,
                               size: "Set Up downloads about 367 MB and uses about 1.6 GB on this computer.", canSetUp: false)
            : CodeEngineStatus(state: "not-set-up", message: "Not set up yet.", server: "bambu-printer-mcp",
                               size: "Set Up downloads about 367 MB and uses about 1.6 GB on this computer.", canSetUp: true)
    }
    func status() async throws -> ControlStatus {
        guard let capabilities else { throw ControlClientError.unavailable }
        return ControlStatus(companionVersion: "test", pairedDeviceCount: 1, capabilities: capabilities)
    }
    func objectsWithExtras() async throws -> (projects: [Project], extras: [String: PublishedExtras]) {
        let list = try await objects()
        var extras: [String: PublishedExtras] = [:]
        for item in items {
            if let id = item["id"] as? String, let data = try? JSONSerialization.data(withJSONObject: item),
               let found = try? JSONDecoder().decode(PublishedExtras.self, from: data), found != PublishedExtras() { extras[id] = found }
        }
        return (list, extras)
    }
    func setProjectSettings(_ id: String, _ patch: [String: JSONValue]) async throws -> Project {
        settingsPatches[id, default: [:]].merge(patch) { $1 }
        let item = items.first { $0["id"] as? String == id }
        var settings = item?["settings"] as? [String: Any] ?? ["status": "printed", "archived": false]
        var fields: [String: Any] = [:]
        if case .string(let title)? = patch["title"] { fields["title"] = title }
        if case .string(let status)? = patch["status"] {
            if status == "archived" { settings["archived"] = true } else { settings["status"] = status }
            if status == "works" { fields["state"] = "confirmed"; fields["status"] = ["phase": "confirmed", "text": "It works", "symbol": "checkmark.circle.fill", "tint": "green"] }
        }
        if case .bool(let archived)? = patch["archived"] { settings["archived"] = archived }
        for key in ["printDefaults", "designEngine", "notifications"] {
            if let value = patch[key] { settings[key] = try JSONSerialization.jsonObject(with: JSONEncoder().encode(value), options: .fragmentsAllowed) }
        }
        fields["settings"] = settings
        return try change(id, "settings", fields)
    }
    func duplicate(_ id: String) async throws -> Project {
        if let actionError { throw actionError }
        var copied = items.first { $0["id"] as? String == id }!
        copied["id"] = "copied"; copied["state"] = "ready"
        items.append(copied)
        calls.append("duplicate")
        await beforeDuplicateReply?()
        return try decode(copied)
    }
    func makeFromScan(_ id: String, kind: String, instructions: String, fit: ProjectFit?, destinationId: String?, photos: [URL] = []) async throws -> Project {
        if let actionError { throw actionError }
        madeFits.append(fit)
        createdDestinations.append(destinationId)
        let source = items.first { $0["id"] as? String == id }!
        var made: [String: Any] = ["id": "made", "createdAtMs": 9_000_000, "updatedAtMs": 9_000_000, "state": "touching-up", "kind": kind,
                                   "title": instructions, "instructions": instructions, "photos": [], "passes": [],
                                   "progress": "Bringing over the scan from “\(source["title"] as? String ?? "")”.",
                                   "scanFrom": ["id": id, "title": source["title"] as? String ?? ""]]
        if let destinationId { made["printerDestinationId"] = destinationId }
        items.append(made)
        calls.append("makeFromScan \(kind)")
        return try decode(made)
    }
    func locate(_ id: String) async throws -> Project {
        if let actionError { throw actionError }
        calls.append("locate")
        return try change(id, "touching-up", [:])
    }
    func failList(with error: Error?) { listError = error }
    func failActions(with error: Error?) { actionError = error }

    private func decode(_ item: [String: Any]) throws -> Project {
        try JSONDecoder().decode(Project.self, from:JSONSerialization.data(withJSONObject:item))
    }
    private func change(_ id: String, _ call: String, _ fields: [String: Any]) throws -> Project {
        calls.append(call)
        if let actionError { throw actionError }
        guard let index = items.firstIndex(where: { $0["id"] as? String == id }) else { throw ControlRemoteError(code:"not-found", message:"gone") }
        items[index].merge(fields) { $1 }
        return try decode(items[index])
    }
    func objects() async throws -> [Project] {
        calls.append("list")
        if let listError { throw listError }
        return try items.map(decode)
    }
    func correct(_ id: String, note: String) async throws -> Project {
        correctionPhotoNames.append(nil)
        return try change(id, "correct:\(note)", ["state": "touching-up"])
    }
    func correct(_ id: String, note: String, photos: [String], photoNames: [String]) async throws -> Project {
        correctionPhotoNames.append(photoNames)
        return try change(id, "correct:\(note)", ["state": "touching-up"])
    }
    private(set) var messageIds: [String] = []
    private var correctionFailures: [Error] = []
    func failNextCorrections(_ errors: [Error]) { correctionFailures = errors }
    func correct(_ id: String, note: String, photos: [String], photoNames: [String]?, messageId: String) async throws -> Project {
        messageIds.append(messageId)
        correctionPhotoNames.append(photoNames)
        if !correctionFailures.isEmpty { calls.append("correct:\(note)"); throw correctionFailures.removeFirst() }
        return try change(id, "correct:\(note)", ["state": "touching-up"])
    }
    func addPhotoFile(_ id: String, path: String, forMessage: Bool) async throws -> String {
        messageUploadFlags.append(forMessage)
        // The initial worker fails while this queued upload is in flight; another message's photo also arrives.
        _ = try change(id, "upload", ["state": "failed", "current": NSNull(), "photos": ["other.jpg", "renamed-evidence.jpg"], "pendingPhotos": ["other.jpg", "renamed-evidence.jpg"]])
        return "renamed-evidence.jpg"
    }
    func answerCloseup(_ id: String, bestGuess: Bool) async throws -> Project { try change(id, "closeup:\(bestGuess)", ["state": "touching-up"]) }
    func answerSizes(_ id: String, sizes: [AskSizesForm.Answer]) async throws -> Project {
        try change(id, "sizes:" + sizes.map { "\($0.id)=\(AskSizesForm.text($0.mm))" }.joined(separator: ","), ["state": "touching-up"])
    }
    func print(_ id: String, checked: Bool) async throws -> Project { try change(id, "print:\(checked)", ["state": "printing"]) }
    func answerPrintConfirmation(_ id: String, confirmationId: String, answer: PrintConfirmationAnswer) async throws -> Project {
        confirmationAnswer = answer
        return try change(id, "confirmation:\(confirmationId):\(answer.action.rawValue)", ["printConfirmation":NSNull()])
    }
    func start(_ id: String) async throws -> Project { try change(id, "start", ["state": "touching-up"]) }
    /// New Project as the companion takes it: the project, then each file with its kind, recorded in `calls`.
    func create(instructions: String?, kind: String?, destinationId: String?) async throws -> Project {
        createdDestinations.append(destinationId)
        let id = "new\(items.count)"
        var fields: [String: Any] = kind.map { ["kind": $0] } ?? [:]
        if let destinationId { fields["printerDestinationId"] = destinationId }
        items.insert(item(id, "new", fields), at: 0)
        calls.append("create \(kind ?? "-")")
        return try decode(items[0])
    }
    func createPublished(url: String, instructions: String?, destinationId: String?) async throws -> Project {
        createdDestinations.append(destinationId)
        let id = "pub\(items.count)"
        var fields: [String: Any] = ["kind": "published"]
        if let destinationId { fields["printerDestinationId"] = destinationId }
        items.insert(item(id, "new", fields), at: 0)
        calls.append("createPublished")
        return try decode(items[0])
    }
    func addFile(_ id: String, kind: String, path: String) async throws -> Project {
        try change(id, "addFile \(kind) \((path as NSString).lastPathComponent)", [:])
    }
    /// As the companion does: the chosen plate is selected, and a send it couldn't confirm stays on its own plate.
    func selectPlate(_ id: String, fileIndex: Int, plateIndex: Int) async throws -> Project {
        guard let index = items.firstIndex(where: { $0["id"] as? String == id }) else { throw ControlRemoteError(code:"not-found", message:"gone") }
        let plates = (items[index]["plates"] as? [[String: Any]] ?? []).map { plate in
            plate.merging(["selected": plate["fileIndex"] as? Int == fileIndex && plate["plateIndex"] as? Int == plateIndex]) { $1 }
        }
        return try change(id, "plate:\(fileIndex):\(plateIndex)", ["plates": plates, "print": NSNull(), "failure": NSNull(), "state": "ready"])
    }
    func delete(_ id: String) async throws {
        calls.append("delete:\(id)")
        if let actionError { throw actionError }
        guard let index = items.firstIndex(where: { $0["id"] as? String == id }) else { throw ControlRemoteError(code:"not-found", message:"gone") }
        items.remove(at:index)
    }
}

private func item(_ id: String, _ state: String, _ fields: [String: Any] = [:]) -> [String: Any] {
    ["id": id, "createdAtMs": 1, "updatedAtMs": 1, "state": state, "photos": [], "passes": [], "directory": "/tmp/\(id)",
     "current": ["model": "current/model.stl", "renders": []]].merging(fields) { $1 }
}

private func project(_ item: [String: Any]) throws -> Project {
    try JSONDecoder().decode(Project.self, from: JSONSerialization.data(withJSONObject: item))
}

@MainActor final class ObjectsModelTests: XCTestCase {
    func testPrintTogetherKeepsTheOriginalsAndPicksModelsAndColorsInOrder() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        try Data("solid fixture\nendsolid fixture".utf8).write(to: directory.appendingPathComponent("hook.STL"))
        let fields: [String: Any] = ["directory": directory.path, "current": ["model": "hook.STL", "renders": []]]
        let originals = [item("a", "ready", fields), item("b", "printed", fields), item("c", "confirmed", fields)]
        let companion = FakeObjects()
        await companion.set(originals)
        var cap = PrinterCapabilities()
        cap.plateLayout = true
        cap.plateFilamentLimit = 2
        let printer = PrinterDestination(id: "current", name: "Workshop", backend: "test", capabilities: cap)
        await companion.enableDiscovery()
        await companion.setPrinters([printer])
        let model = ObjectsModel(companion: companion)
        await model.refresh()
        let before = model.objects
        let first = try XCTUnwrap(before.first)
        let candidates = try [
            item("busy", "ready", fields),
            item("active", "printing", fields),
            item("designing", "touching-up", fields),
            item("uncertain", "failed", fields.merging(["print": ["bundleId": "x", "uncertain": true]]) { $1 }),
            item("draft", "ready", ["directory": directory.path, "current": ["model": "hook.STL", "renders": [], "draft": ["reasons": ["Not checked"]]]]),
            item("3mf", "ready", ["directory": directory.path, "current": ["model": "plate.3mf", "renders": []]]),
            item("missing", "ready", ["directory": directory.path])
        ].map(project)
        for state in ["failed", "sent"] {
            XCTAssertTrue(PlatePlan.canUse(try project(item(state, state, fields))))
        }
        var plan = PlatePlan(starting: first, printer: printer, library: before + candidates, busy: ["busy"])
        XCTAssertEqual(plan.projects.map(\.id), ["a", "b", "c"])
        plan.toggle(first)
        plan.toggle(before[2])
        plan.toggle(before[1])
        XCTAssertEqual(plan.items.map(\.id), ["a", "c", "b"])
        XCTAssertEqual(plan.items.map(\.filament), [1, 2, 3])
        XCTAssertEqual(plan.exceededSpoolLimit, 2)
        plan.shared = true
        XCTAssertNil(plan.exceededSpoolLimit)
        XCTAssertEqual(plan.items.map(\.filament), [1, 1, 1])
        plan.shared = false
        plan.useColour(for: "b", matching: "a")
        XCTAssertEqual(plan.items.map(\.filament), [1, 2, 1])
        XCTAssertNil(plan.exceededSpoolLimit)
        let plate = try await model.makePlate(plan)
        XCTAssertEqual(model.selection, plate.id)
        XCTAssertEqual(plate.printerDestinationId, printer.id)
        XCTAssertEqual(model.objects.filter { $0.id != plate.id }, before)
        var changed = originals
        changed[1]["updatedAtMs"] = 99
        await companion.set(changed)
        await model.refresh()
        do {
            _ = try await model.makePlate(plan)
            XCTFail("A stale selection must not create another plate.")
        } catch let error as ControlRemoteError { XCTAssertEqual(error.code, "conflict") }
        let requests = await companion.plateRequests
        XCTAssertEqual(requests, [plan.items])
    }

    func testPrintTogetherAccepts3MFAndRepeatedCopiesOfTheSameProject() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        try Data("3mf-fixture".utf8).write(to: directory.appendingPathComponent("part.3mf"))
        let fields: [String: Any] = ["directory": directory.path, "current": ["model": "part.3mf", "renders": []]]
        let companion = FakeObjects()
        await companion.set([item("a", "ready", fields)])
        var cap = PrinterCapabilities()
        cap.plateLayout = true
        cap.plateFilamentLimit = 4
        let printer = PrinterDestination(id: "current", name: "Workshop", backend: "test", capabilities: cap)
        await companion.enableDiscovery()
        await companion.setPrinters([printer])
        let model = ObjectsModel(companion: companion)
        await model.refresh()
        let only = try XCTUnwrap(model.objects.first)
        XCTAssertTrue(PlatePlan.canUse(only), "finished 3MF models can be placed on a shared plate")

        var plan = PlatePlan(starting: only, printer: printer, library: [only], busy: [])
        XCTAssertEqual(plan.items.count, 1)
        plan.addCopy(only)
        XCTAssertEqual(plan.count(of: only.id), 2)
        XCTAssertEqual(plan.items.map(\.id), ["a", "a"])
        XCTAssertEqual(plan.items.map(\.filament), [1, 2])
        let entries = plan.entries(for: only.id)
        plan.useColour(forEntry: entries[1].id, matching: entries[0].id)
        XCTAssertEqual(plan.items.map(\.filament), [1, 1])
        let plate = try await model.makePlate(plan)
        XCTAssertEqual(model.selection, plate.id)
        let requests = await companion.plateRequests
        XCTAssertEqual(requests, [plan.items])
        plan.removeCopy(only)
        XCTAssertEqual(plan.count(of: only.id), 1)
        plan.removeCopy(only)
        XCTAssertEqual(plan.count(of: only.id), 1, "starting project stays on the plate")
    }

    func testCancelPassAndDeleteWhileRunning() async throws {
        let companion = FakeObjects()
        await companion.set([
            item("running", "touching-up", ["passes": [["startedAtMs": 1]]]),
            item("other", "touching-up", ["passes": [["startedAtMs": 1]]]),
        ])
        let model = ObjectsModel(companion: companion)
        await model.refresh()
        let cancelled = await model.cancelPass("running")
        XCTAssertTrue(cancelled)
        XCTAssertEqual(model.objects.first(where: { $0.id == "running" })?.passes.first?.status, "cancelled")
        let deleted = await model.delete("other")
        XCTAssertTrue(deleted)
        XCTAssertNil(model.objects.first(where: { $0.id == "other" }))
        let calls = await companion.calls
        XCTAssertTrue(calls.contains("cancelPass:running"))
        XCTAssertTrue(calls.contains("delete:other"))
    }

    func testMacFilamentWordsDraftAndSlotAddress() throws {
        XCTAssertEqual(FilamentWords.family("PLA Wood"), "PLA")
        XCTAssertEqual(FilamentWords.family("PLA-CF"), "PLA-CF")
        XCTAssertEqual(FilamentWords.family("PET-G Translucent"), "PETG")
        XCTAssertEqual(FilamentWords.family("PET-G CF"), "PETG-CF")
        XCTAssertEqual(FilamentWords.family("PET-GF"), "PET-GF")
        var draft = FilamentDraft(.init())
        draft.form.material = "PETG"
        draft.form.colour = "#F48FB1"
        draft.setOpacity(.translucent)
        XCTAssertEqual(draft.saved.hex, "#F48FB180")
        draft.setOpacity(.clear)
        XCTAssertEqual(draft.saved.hex, "#00000000")
        let preset = FilamentPreset(id: "p1", displayName: "Rose Glass", vendor: "Bambu Lab", material: "PETG", source: "user",
                                    defaultColour: "#F48FB180", defaultOpacity: .translucent, settings: .init(nozzleTemp: 248))
        draft.apply(preset)
        XCTAssertEqual(draft.saved.settings.nozzleTemp, 248)
        XCTAssertEqual(draft.saved.vendor, "Bambu Lab")
        let rack = SpoolPlaces(.init(filaments: [
            .init(slot: 28, colour: "#F48FB180", material: "PETG", name: "Rose", filamentId: "G1", destinationId: "h3c", label: "AMS-3H 1 · 0.4 mm Standard", feed: "ams"),
            .init(slot: 248, colour: "#FFFFFF", material: "PLA", name: "White", filamentId: "G2", destinationId: "h3c", label: "8-Ext", feed: "external"),
        ]))
        let addr = try XCTUnwrap(MacSpoolSlotAddress(slot: 28, in: rack))
        XCTAssertEqual(addr.amsId, 32)
        XCTAssertEqual(addr.trayId, 0)
        XCTAssertFalse(addr.external)
        XCTAssertNil(addr.nozzle)
        XCTAssertNil(MacSpoolSlotAddress(slot: 248, in: rack))
    }

    func testMacPrintSheetChipLabelsCopiesAndInstantPreviewColorPresentation() {
        let dock = PrinterFilament(slot: 28, colour: "#6B7385FF", material: "PLA", name: "Blue Gray PLA Basic",
                                   filamentId: "GFA00", destinationId: "h3c", label: "AMS-3H 1 · 0.4 mm Standard", feed: "ams")
        let ext = PrinterFilament(slot: 248, colour: "#7C4F35FF", material: "TPU", name: "Brown TPU 85A",
                                  filamentId: "GFU00", destinationId: "h3c", label: "8-Ext", feed: "external")
        XCTAssertEqual(dock.chipSlotMaterial, "1 · PLA")
        XCTAssertEqual(dock.chipColorName, "Blue Gray")
        XCTAssertEqual(ext.chipSlotMaterial, "8-Ext · TPU")
        XCTAssertEqual(ext.chipColorName, "Brown")
        XCTAssertFalse(dock.chipSlotMaterial.contains("0.4 mm"))

        XCTAssertEqual(PrintPreviewPresentation.copiesDisplay(nil), "1")
        XCTAssertFalse(PrintPreviewPresentation.copiesDisplay(nil).localizedCaseInsensitiveContains("profile"))
        let explicitCopies = PrintPreviewPresentation.resolvedCopies(
            slicedOriginal: false,
            offersCopies: true,
            copies: 1,
            hasSavedDefaultCopies: false
        )
        XCTAssertEqual(explicitCopies, 1)
        XCTAssertEqual(PrintSettings(copies: explicitCopies).params["copies"], .number(1))

        let blueTint = PrintPreviewPresentation.singleTint(chosenColour: dock.colour, chosenOpacity: dock.resolvedOpacity)
        let yellowTint = PrintPreviewPresentation.singleTint(chosenColour: "#FAC71AFF", chosenOpacity: .opaque)
        XCTAssertEqual(blueTint?.hex, "#6B7385")
        XCTAssertEqual(yellowTint?.hex, "#FAC71A")
        XCTAssertNotEqual(blueTint?.token, yellowTint?.token)

        let group1 = PrintPreviewPresentation.plateGroupDisplay(group: 1, loaded: [dock.counterpartFilament, ext.counterpartFilament])
        XCTAssertEqual(group1.title, "1 · Blue Gray")
        XCTAssertEqual(group1.spool?.slot, 28)
    }

    func testMissingSavedDestinationNeedsAnExplicitSelection() async throws {
        let companion = FakeObjects()
        await companion.enableDiscovery()
        await companion.set([item("old", "ready", ["printerDestinationId": "gone"]), item("new", "ready")])
        await companion.setPrinters([.init(id: "current", name: "Workshop", backend: "test")])
        let model = ObjectsModel(companion: companion)
        await model.refresh()
        XCTAssertNil(model.printer(for: model.objects[0]))
        XCTAssertNil(model.printDestination(for: model.objects[0]))
        XCTAssertEqual(model.printDestination(for: model.objects[1])?.id, "current")
        await model.selectPrinter("old", destinationId: "current")
        XCTAssertEqual(model.objects[0].printerDestinationId, "current")
        XCTAssertEqual(model.printDestination(for: model.objects[0])?.id, "current")
    }

    func testSpoolRereadKeepsOnlyTheMatchingLoadedSpoolAndDestination() throws {
        let request = PrintInventoryRequest(source: .init(project: "hook", destination: "one", plate: nil,
                                                         file: nil, version: 1, published: false, filamentMode: "ams"), retry: 1)
        func tray(_ id: String = "one", _ colour: String = "#7B6341", _ suggested: Bool = false) -> PrinterFilament {
            .init(slot: 8, colour: colour, material: "PLA", name: "Wood", filamentId: "wood", destinationId: id, suggested: suggested)
        }
        XCTAssertThrowsError(try request.validate(.init(filaments: [], trays: [tray("other")])))
        XCTAssertThrowsError(try request.choices(in: .init(filaments: [tray("other")])))
        XCTAssertEqual(try request.choices(in: .init(filaments: [tray("other"), tray()])).filaments, [tray()])
        XCTAssertThrowsError(try request.validate(.init(filaments: [], trays: [tray(), tray()])))
        XCTAssertNil(LoadedSpools.slot(keeping: tray(), in: [tray("one", "#ffffff")], suggested: 8))
        XCTAssertEqual(LoadedSpools.slot(keeping: tray(), in: [tray("one", "#7B6341", true)], suggested: 0), 8)
    }

    /// Even a one-spool design can change just the material or process. A reread of that same
    /// revision preserves its choice, while switching revisions loads that revision's selection.
    func testSpoolChoicesFollowTheDesignAndNotOnlyItsFile() {
        func source(_ design: String?, version: Double = 1, published: Bool = true, destination: String = "one", plate: String = "a:0") -> PrintInventoryRequest.Source {
            .init(project: "hook", destination: destination, plate: plate, file: URL(fileURLWithPath: "/tmp/hook/current/model.3mf"), version: version,
                  published: published, filamentMode: "ams", design: design)
        }
        XCTAssertNotEqual(source("a"), source("b"), "the same file as another design is read and previewed again")
        XCTAssertFalse(source("b").keepsChoices(of: source("a")))
        XCTAssertTrue(source("a", version: 2).keepsChoices(of: source("a")), "another pass left the same design")
        XCTAssertTrue(source("a").keepsChoices(of: source(nil)), "the Mac was updated: the same file, now named")
        XCTAssertFalse(source("a", version: 2).keepsChoices(of: source(nil)))
        XCTAssertFalse(source(nil, version: 2).keepsChoices(of: source(nil)))
        let single = source("a", published: false)
        XCTAssertTrue(source("a", published: false).keepsChoices(of: single), "rereading the same single-spool revision")
        XCTAssertTrue(source("a", version: 2, published: false).keepsChoices(of: single), "re-export of that revision")
        XCTAssertFalse(source("b", published: false).keepsChoices(of: single), "same file, new single-spool design")
        XCTAssertTrue(source(nil, published: false).keepsChoices(of: source(nil, published: false)), "legacy resume")
        XCTAssertFalse(source("b", version: 2, published: false).keepsChoices(of: source("a", published: false)))
        XCTAssertFalse(source("a", destination: "two").keepsChoices(of: source("a")))
        XCTAssertFalse(source("a", plate: "a:1").keepsChoices(of: source("a")))
        XCTAssertFalse(source("a", published: false).keepsChoices(of: source("a")))
    }

    private func previewViews() throws -> [[String: Any]] {
        let bitmap = try XCTUnwrap(NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: 2, pixelsHigh: 2,
            bitsPerSample: 8, samplesPerPixel: 3, hasAlpha: false, isPlanar: false, colorSpaceName: .deviceRGB,
            bytesPerRow: 0, bitsPerPixel: 0))
        let png = try XCTUnwrap(bitmap.representation(using: .png, properties: [:])).base64EncodedString()
        return ["top", "bed_side"].map { ["name": $0, "label": $0, "width": 2, "height": 2, "png": png] }
    }

    func testPrintRequiresBothReadableViewsOfTheCurrentSlice() throws {
        let digest = String(repeating: "a", count: 64)
        func receipt(_ views: [[String: Any]]) throws -> PrintPreview {
            let bytes = try JSONSerialization.data(withJSONObject: ["sha256": digest, "views": views])
            return try JSONDecoder().decode(PrintPreview.self, from: bytes)
        }
        var views = try previewViews()
        XCTAssertTrue(PlatePreviewCache.canDisplay(try receipt(views), for: digest))
        XCTAssertFalse(PlatePreviewCache.canDisplay(try receipt(views), for: "other"))
        XCTAssertFalse(PlatePreviewCache.canDisplay(try receipt([]), for: digest))
        XCTAssertFalse(PlatePreviewCache.canDisplay(try receipt([views[0], views[0]]), for: digest))
        views[0]["png"] = Data("invalid".utf8).base64EncodedString()
        XCTAssertFalse(PlatePreviewCache.canDisplay(try receipt(views), for: digest))
    }

    func testPreviewCacheSeparatesEqualLengthPicturesOfDifferentPlates() throws {
        func picture(channel: Int) throws -> PrintPreview.Picture {
            let bitmap = try XCTUnwrap(NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: 1, pixelsHigh: 1,
                bitsPerSample: 8, samplesPerPixel: 3, hasAlpha: false, isPlanar: false, colorSpaceName: .deviceRGB,
                bytesPerRow: 0, bitsPerPixel: 0))
            let bytes = try XCTUnwrap(bitmap.bitmapData)
            for i in 0..<3 { bytes[i] = i == channel ? 255 : 0 }
            let png = try XCTUnwrap(bitmap.representation(using: .png, properties: [:])).base64EncodedString()
            let data = try JSONSerialization.data(withJSONObject: ["name": "top", "label": "Top", "width": 1, "height": 1, "png": png])
            return try JSONDecoder().decode(PrintPreview.Picture.self, from: data)
        }
        let red = try picture(channel: 0), blue = try picture(channel: 2)
        XCTAssertEqual(red.png.count, blue.png.count)
        XCTAssertNotEqual(red.png, blue.png)
        let first = try XCTUnwrap(PlatePreviewCache.image(red))
        let second = try XCTUnwrap(PlatePreviewCache.image(blue))
        XCTAssertFalse(first === second)
        XCTAssertTrue(first === PlatePreviewCache.image(red))
    }

    func testPresenceRefreshIsNotMaskedByNewerCredentialTimestamp() async {
        let companion = FakeObjects()
        await companion.enableDiscovery()
        let now = Date(timeIntervalSince1970: 1_800_000_000)
        func device(_ seen: Double) -> ControlDevice {
            ControlDevice(deviceId: "phone", deviceName: "Phone", pairedAt: 1,
                          lastRefreshedAt: now.timeIntervalSince1970 * 1000, expiresAt: 0,
                          lastSeenAt: seen)
        }
        await companion.setDevices([device((now.timeIntervalSince1970 - 900) * 1000)])
        var clock = now
        let model = ObjectsModel(companion: companion, now: { clock })
        await model.refresh()
        XCTAssertEqual(model.latestDevice?.connectedNow(at: now), false)
        await companion.setDevices([device((now.timeIntervalSince1970 - 1) * 1000)])
        clock = clock.addingTimeInterval(ObjectsModel.extrasDelay)
        await model.refresh()
        XCTAssertEqual(model.latestDevice?.connectedNow(at: now), true)
    }

    func testPrinterHistoryFollowsCompanionAliasesWithoutRewritingHistory() async throws {
        let companion = FakeObjects()
        await companion.enableDiscovery()
        let winner = try JSONDecoder().decode(PrinterDestination.self, from: Data(#"{"id":"winner","name":"Printer","backend":"test","aliases":["old-duplicate","other-mcp"]}"#.utf8))
        await companion.setPrinters([winner])
        await companion.set([
            item("same-backend", "printed", ["print": ["bundleId": "a", "destination": ["id": "old-duplicate", "name": "Old"]]]),
            item("switched-mcp", "printed", ["print": ["bundleId": "b", "destination": ["id": "other-mcp", "name": "Old"]]]),
            item("unrelated", "printed", ["printerDestinationId": "winner", "print": ["bundleId": "c", "destination": ["id": "elsewhere", "name": "Other"]]])
        ])
        var clock = Date()
        let model = ObjectsModel(companion: companion, now: { clock })
        await model.refresh()
        XCTAssertEqual(Set(model.projects(forPrinter: "winner").map(\.id)), ["same-backend", "switched-mcp"])
        XCTAssertEqual(model.objects.first { $0.id == "same-backend" }?.print?.destination?.id, "old-duplicate")
        await companion.setPrinters([.init(id: "new-winner", name: "Printer", backend: "test", aliases: ["old-duplicate", "other-mcp", "winner"])])
        clock = clock.addingTimeInterval(ObjectsModel.extrasDelay)
        await model.refresh()
        XCTAssertEqual(model.projects(forPrinter: "new-winner").count, 2)
        XCTAssertEqual(model.projects(forPrinter: "winner").count, 2)
        XCTAssertEqual(model.printerCatalog?.destination(for: "winner")?.id, "new-winner")
        XCTAssertTrue(model.projects(forPrinter: "unknown").isEmpty)
    }

    func testPrinterProjectsUseRecordedDestinationAndRefreshWhenItChanges() async {
        let companion = FakeObjects()
        await companion.set([
            item("printed-here", "printed", ["printerDestinationId": "other", "print": ["bundleId": "b", "destination": ["id": "here", "name": "Here"]]]),
            item("printed-elsewhere", "printed", ["printerDestinationId": "here", "print": ["bundleId": "c", "destination": ["id": "other", "name": "Other"]]]),
            item("never-printed", "ready", ["printerDestinationId": "here"])
        ])
        let model = ObjectsModel(companion: companion)
        await model.refresh()
        XCTAssertEqual(model.projects(forPrinter: "here").map(\.id), ["printed-here"])
        XCTAssertEqual(model.projects(forPrinter: "other").map(\.id), ["printed-elsewhere"])
        XCTAssertTrue(model.projects(forPrinter: "removed").isEmpty)
        await companion.set([])
        await model.refresh()
        XCTAssertTrue(model.projects(forPrinter: "here").isEmpty)
    }

    /// Plate 1's start couldn't be confirmed (`print.uncertain`), which disabled every plate on the Mac. Every plate
    /// stays choosable with projects present, and only the plate that may have started asks for the printer check.
    func testEveryPlateStaysChoosableAfterAnUnconfirmedStartWithProjectsPresent() async throws {
        let companion = FakeObjects()
        // The shared fixture the companion's own tests check: David's rig after plate 1's start timed out.
        var root = URL(fileURLWithPath: #filePath)
        for _ in 0..<4 { root.deleteLastPathComponent() }
        let fixture = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: root.appendingPathComponent("packages/contracts/fixtures/six-plate-unconfirmed.json"))) as? [String: Any])
        let unconfirmed = try XCTUnwrap(fixture["unconfirmed"] as? [String: Any])
        let id = try XCTUnwrap(unconfirmed["id"] as? String)
        let names = try XCTUnwrap(unconfirmed["plates"] as? [[String: Any]]).compactMap { $0["name"] as? String }
        XCTAssertEqual(names.count, 6)
        await companion.set([item("caliper", "ready"), unconfirmed.merging(["directory": "/tmp/rig"]) { $1 }])
        let model = ObjectsModel(companion: companion)
        await model.refresh()
        var rig = try XCTUnwrap(model.objects.first { $0.id == id })
        XCTAssertTrue(rig.canSelectPlate, "the plates stay buttons you can press")
        XCTAssertTrue(rig.printNeedsCheck)
        for (i, name) in names.enumerated().reversed() {
            let plate = try XCTUnwrap(rig.plates?[i])
            let chose = await model.selectPlate(id, plate: plate)
            XCTAssertTrue(chose)
            rig = try XCTUnwrap(model.objects.first { $0.id == id })
            XCTAssertEqual(rig.selectedPlate?.name, name)
            XCTAssertTrue(rig.canSelectPlate)
            XCTAssertEqual(rig.printNeedsCheck, i == 0, "only Screws, which may have started, asks for the check")
        }
        let calls = await companion.calls
        XCTAssertEqual(calls.filter { $0.hasPrefix("plate:") }, ["plate:0:5", "plate:0:4", "plate:0:3", "plate:0:2", "plate:0:1", "plate:0:0"])
    }

    /// The bottle project: with other projects present, its question's picture resolves to the ask's own file in the
    /// project folder with a caption true for any question, and Request shows the scan as five frames and the count,
    /// each a file in the project, never all 130.
    func testTheQuestionsPictureAndTheScanStripAreReachableWithProjectsPresent() async throws {
        let companion = FakeObjects()
        let ask: [String: Any] = ["id": "1af638c1-ec63-46fc-aa2f-e74cd29df231", "question": "Kroger doesn't publish this bottle's size. Can you confirm?",
                                  "photo": "asks/1af638c1-ec63-46fc-aa2f-e74cd29df231.jpg", "region": ["x": 0.42, "y": 0.3, "width": 0.28, "height": 0.34],
                                  "answers": ["camera", "photos", "best-guess", "text"], "status": "open"]
        await companion.set([item("caliper", "ready"),
                             item("bottle", "needs-closeup", ["current": NSNull(), "instructions": "Make something that holds three of these",
                                                              "capture": (1...130).map { String(format: "%04d.heic", $0) }, "ask": ask])])
        let model = ObjectsModel(companion: companion)
        await model.refresh()
        let bottle = try XCTUnwrap(model.objects.first { $0.id == "bottle" })
        XCTAssertEqual(bottle.words.stage, .needsYou)
        XCTAssertEqual(bottle.askPhotoURL?.path, "/tmp/bottle/asks/1af638c1-ec63-46fc-aa2f-e74cd29df231.jpg")
        XCTAssertEqual(AskPicture.caption(bottle.openAsk), "The outlined part is what this question is about.")
        let scan = try XCTUnwrap(ProjectConversation(project: bottle).entries.first?.scan)
        XCTAssertEqual(scan.words, "130 photos")
        XCTAssertEqual(scan.preview.compactMap(bottle.file).map(\.lastPathComponent), ["0001.heic", "0033.heic", "0066.heic", "0098.heic", "0130.heic"])
        XCTAssertEqual(ProjectConversation(project: bottle).entries.first?.photos, [], "frames never come back as single photos")
    }

    /// A size question reaches the Mac as numbers to confirm, with projects present, and its answer goes back as
    /// numbers: the fields are the companion's own labels, a correction is sent as typed, and Best Guess is not offered.
    func testASizeQuestionIsAnsweredWithNumbersOnTheMacWithProjectsPresent() async throws {
        let ask: [String: Any] = ["id": "1af638c1-ec63-46fc-aa2f-e74cd29df231", "question": "Can you confirm or correct what the scan reads?",
                                  "answers": ["sizes", "text", "camera"], "status": "open", "kind": "sizes",
                                  "sizes": [["id": "size-1", "label": "width at the widest point", "mm": 64, "from": "scan"],
                                            ["id": "size-2", "label": "width at the waist", "mm": 53.5, "from": "scan"]]]
        let companion = FakeObjects()
        await companion.set([item("other", "ready"), item("bottle", "needs-closeup", ["kind": "fit", "current": NSNull(), "ask": ask])])
        let model = ObjectsModel(companion: companion)
        await model.refresh()
        let bottle = try XCTUnwrap(model.objects.first { $0.id == "bottle" })
        XCTAssertEqual(bottle.words.stage, .needsYou)
        var form = try XCTUnwrap(bottle.openAsk.flatMap(AskSizesForm.init))
        XCTAssertEqual(form.fields.map(\.label), ["width at the widest point", "width at the waist"])
        XCTAssertEqual(form.fields.map(\.text), ["64", "53.5"])
        form.fields[1].text = "53"
        let answer = try XCTUnwrap(form.answer)
        let sent = await model.answerSizes(answer, on: "bottle")
        XCTAssertTrue(sent)
        let calls = await companion.calls
        XCTAssertEqual(calls.last, "sizes:size-1=64,size-2=53")
        XCTAssertEqual(ControlClient.sizesParams("bottle", answer)["sizes"],
                       .array([.object(["id": .string("size-1"), "mm": .number(64)]), .object(["id": .string("size-2"), "mm": .number(53)])]))
        // #622: the waist was typed, so it goes as measured; the untouched width goes as accepted, never as measured.
        XCTAssertEqual(ControlClient.sizesParams("bottle", answer)["measured"], .array([.string("size-2")]))
        XCTAssertEqual(ControlClient.sizesParams("bottle", try XCTUnwrap(AskSizesForm(try XCTUnwrap(bottle.openAsk))?.answer))["measured"], .array([]),
                       "Confirm with nothing typed sends no measurement")
        XCTAssertEqual(form.fields.map(AskSizesForm.source), ["Read from your scan", "Read from your scan"])
    }

    /// Add printer…'s Slicer section stays reachable with projects present: the chosen MCP's own slicer choice and
    /// paths (mcp-3d-printer-server 1.2.50's `counterpart_setup_fields`), and only a changed slicer is sent (Codex
    /// review on #346). Settings → AI → Design engine: the code design engine's row reads the companion and Set Up
    /// asks it to set the engine up, with projects present. Pictures on the Mac, with projects present: a fit with
    /// its seats shows the part, Together and what was scanned, chosen over the stage (ProjectDetail's segmented
    /// control); one without seats offers See It Together.
    func testTheProjectPicturesAndSeeItTogetherAreReachableWithProjectsPresent() async throws {
        let companion = FakeObjects()
        var holder = item("holder", "printed")
        holder["kind"] = "fit"; holder["scan"] = "scan.usdz"
        holder["current"] = ["model": "current/model.stl", "renders": [], "sizeMm": [213, 43, 82],
                             "seats": [["name": "left", "rotationDeg": [0, 0, 0], "translationMm": [-71, -26, 2]]]]
        var older = item("older", "ready")
        older["kind"] = "fit"; older["scan"] = "scan.usdz"; older["current"] = ["model": "current/model.stl", "renders": []]
        await companion.set([holder, older, item("caliper", "ready")])
        let model = ObjectsModel(companion: companion)
        await model.refresh()
        let seated = try XCTUnwrap(model.objects.first { $0.id == "holder" })
        XCTAssertEqual(ProjectGallery(project: seated).entries.map(\.label), ["Your part", "Together", "What you scanned"])
        let unseated = try XCTUnwrap(model.objects.first { $0.id == "older" })
        XCTAssertEqual(ProjectGallery(project: unseated).entries.map(\.label), ["Your part", "What you scanned"])
        // What the project's stage offers, from the projects the model holds (ProjectDetail renders exactly these).
        XCTAssertEqual(ProjectStageOffer.pictureChoices(seated).map(\.label), ["Your part", "Together", "What you scanned"], "the chooser offers each picture")
        XCTAssertEqual(ProjectStageOffer.pictureChoices(try XCTUnwrap(model.objects.first { $0.id == "caliper" })).count, 0, "no chooser for one picture")
        let part = ProjectGallery(project: unseated).first
        XCTAssertTrue(ProjectStageOffer.seeItTogether(unseated, showing: part), "See It Together on a part made before seats")
        XCTAssertFalse(ProjectStageOffer.seeItTogether(unseated, showing: ProjectGallery(project: unseated).entries.last), "not over the scan")
        XCTAssertFalse(ProjectStageOffer.seeItTogether(seated, showing: ProjectGallery(project: seated).first), "not once the seats are known")
        var handheld = item("handheld", "ready")
        handheld["kind"] = "fit"; handheld["scan"] = "scan.stl"; handheld["current"] = ["model": "current/model.stl", "renders": []]
        await companion.set([holder, older, handheld])
        await model.refresh()
        let stl = try XCTUnwrap(model.objects.first { $0.id == "handheld" })
        XCTAssertFalse(ProjectStageOffer.seeItTogether(stl, showing: ProjectGallery(project: stl).first), "a handheld STL scan: USDZ only, for now")
        await model.locate("older")
        let calls = await companion.calls
        XCTAssertTrue(calls.contains("locate"), "See It Together asks the companion (objects.locate)")
    }

    func testTheDesignEngineRowReadsTheCodeEngineAndSetsItUpWithProjectsPresent() async throws {
        let companion = FakeObjects()
        await companion.set([item("caliper", "ready"), item("holder", "ready")])
        let model = ObjectsModel(companion: companion)
        await model.refresh()
        XCTAssertFalse(model.objects.isEmpty, "projects are present")
        let row = try await model.codeEngine(.status)
        XCTAssertEqual(row?.state, "not-set-up")
        XCTAssertEqual(row?.message, "Not set up yet.")
        XCTAssertEqual(row?.canSetUp, true, "Set Up is offered")
        XCTAssertEqual(row?.size, "Set Up downloads about 367 MB and uses about 1.6 GB on this computer.", "what Set Up takes, before it runs")
        let setUp = try await model.codeEngine(.setup)
        XCTAssertEqual(setUp?.isWorking, true)
        XCTAssertEqual(setUp?.canSetUp, false, "no second Set Up while it runs")
        let calls = await companion.codeEngineCalls
        XCTAssertEqual(calls, ["cad.status", "cad.setup"])
        // The row is on screen: the AI tab's settings render the code engine's section through this model (review F4).
        let source = try String(contentsOf: URL(fileURLWithPath: #filePath).deletingLastPathComponent()
            .deletingLastPathComponent().appendingPathComponent("App/SettingsViews.swift"), encoding: .utf8)
        XCTAssertTrue(source.contains(#"Tab("AI & Design", systemImage:"sparkles", value:.ai) { AISettings(model:cleanup, objects:objects) }"#), "the AI & Design tab shows AISettings with the projects model")
        let ai = try XCTUnwrap(source.range(of: "struct AISettings: View {"), "AISettings exists")
        let body = source[ai.upperBound...]
        let end = body.range(of: "\n}\n")?.lowerBound ?? body.endIndex
        XCTAssertTrue(body[..<end].contains("CodeEngineSettingsSection { [objects] action in try await objects.codeEngine(action) }"),
                      "AISettings renders the code design engine's section, wired to ObjectsModel")
    }

    func testFilamentLibraryIsAvailableWithProjectsAndDoesNotBecomeALoadedSpool() async throws {
        let companion = FakeObjects()
        await companion.set([item("hook", "ready")])
        let model = ObjectsModel(companion: companion)
        await model.refresh()
        XCTAssertFalse(model.objects.isEmpty)
        let settings = try String(contentsOf: URL(fileURLWithPath: #filePath).deletingLastPathComponent()
            .deletingLastPathComponent().appendingPathComponent("App/SettingsViews.swift"), encoding: .utf8)
        let printers = try XCTUnwrap(settings.range(of: "struct PrintersSettings: View {"))
        let view = settings[printers.upperBound...].components(separatedBy: "\n}\n").first ?? ""
        XCTAssertTrue(view.contains(#"Button("Filament Library…") { showingFilaments = true }"#))
        XCTAssertTrue(view.contains(#".sheet(isPresented: $showingFilaments)"#))
        XCTAssertTrue(view.contains("SpareFilamentLibrary(socketPath:"))
        let spare = ["id": UUID().uuidString, "material": "PLA Wood", "name": "Walnut", "colour": "#754A30"]
        let socket = try OneRequestSocket(reply: ["spools": [spare]])
        let library = try await ControlClient(socketPath: socket.path).spareFilaments()
        XCTAssertEqual(library.first?.name, "Walnut")
        XCTAssertThrowsError(try JSONDecoder().decode(PrinterFilament.self, from: JSONSerialization.data(withJSONObject: spare)))
        XCTAssertEqual(model.selected?.id, "hook")
    }

    // MARK: - #913, David: "it won't let me change default printer"

    private func modelWithPrinters(_ companion: FakeObjects, capable: Bool = true) async -> ObjectsModel {
        await companion.set([item("pinned", "ready", ["printerDestinationId": "current"]), item("hook", "ready")])
        await companion.enableDiscovery()
        await companion.setCapabilities(.init(printSettings: true, defaultPrinter: capable))
        await companion.setPrinters([.init(id: "current", name: "P1S", backend: "test", state: "ready"),
                                     .init(id: "h3c", name: "H3C", backend: "test", state: "offline")])
        let model = ObjectsModel(companion: companion)
        await model.refresh()
        return model
    }

    func testChangingTheDefaultPrinterMovesOnlyProjectsWithoutTheirOwn() async throws {
        let companion = FakeObjects()
        let model = await modelWithPrinters(companion)
        let pinned = try XCTUnwrap(model.objects.first { $0.id == "pinned" }), hook = try XCTUnwrap(model.objects.first { $0.id == "hook" })
        XCTAssertEqual(model.savedDefaultPrinter, "current")
        XCTAssertEqual(model.printer(for: hook)?.id, "current")
        await model.setDefaultPrinter("h3c")
        XCTAssertEqual(model.savedDefaultPrinter, "h3c", "an offline printer can be the default")
        XCTAssertEqual(model.defaultPrinterChange, .init())
        XCTAssertEqual(model.printer(for: hook)?.id, "h3c")
        XCTAssertEqual(model.printer(for: pinned)?.id, "current", "its own printer stays")
        await model.refresh()
        XCTAssertEqual(model.savedDefaultPrinter, "h3c")
        let calls = await companion.calls, requests = await companion.defaultRequests
        XCTAssertEqual(requests, ["h3c"])
        XCTAssertFalse(calls.contains { $0.hasPrefix("selectPrinter") || $0 == "settings" }, "no project was changed: \(calls)")
    }

    func testARefusedDefaultPrinterSaysWhyAndKeepsTheSavedOne() async throws {
        let companion = FakeObjects()
        let model = await modelWithPrinters(companion)
        await companion.failDefault(with: ControlRemoteError(code: "conflict", message: "Counterpart couldn’t save the default printer."))
        await model.setDefaultPrinter("h3c")
        XCTAssertEqual(model.savedDefaultPrinter, "current")
        XCTAssertNil(model.defaultPrinterChange.saving)
        XCTAssertEqual(model.defaultPrinterChange.problem, "Counterpart couldn’t save the default printer.")
        XCTAssertEqual(model.availability, .ready, "the companion is still there")
        await model.refresh()
        XCTAssertNotNil(model.defaultPrinterChange.problem, "a refresh doesn't take the reason away")
        await companion.failDefault(with: nil)
        await model.setDefaultPrinter("h3c")
        XCTAssertEqual(model.savedDefaultPrinter, "h3c")
        XCTAssertNil(model.defaultPrinterChange.problem)
    }

    func testALostAnswerIsReadAgainBeforeAnythingIsSaid() async throws {
        let companion = FakeObjects()
        let model = await modelWithPrinters(companion)
        await companion.failDefault(with: ControlClientError.unavailable, saved: true)
        await model.setDefaultPrinter("h3c")
        XCTAssertEqual(model.savedDefaultPrinter, "h3c", "it was saved; only the answer was lost")
        XCTAssertEqual(model.defaultPrinterChange, .init())
    }

    func testASlowReadFromBeforeTheSaveNeverPutsTheOldDefaultBack() async throws {
        let companion = FakeObjects()
        let model = await modelWithPrinters(companion)
        await companion.holdNextPrinters()
        let slow = Task { await model.refreshPrinters() }
        for _ in 0..<200 {
            if await companion.printersHeld { break }
            try await Task.sleep(for: .milliseconds(5))
        }
        let held = await companion.printersHeld
        XCTAssertTrue(held)
        await model.setDefaultPrinter("h3c")
        await companion.releasePrinters()
        await slow.value
        XCTAssertEqual(model.savedDefaultPrinter, "h3c")
        // Changed on the phone: the event reads the printers again.
        await companion.setDefault("current")
        await model.refreshPrinters()
        XCTAssertEqual(model.savedDefaultPrinter, "current")
    }

    /// On screen in Settings → Printers with projects present, choosable, and showing what is saved.
    func testTheDefaultPrinterControlIsReachableWithProjectsAndShowsWhatIsSaved() async throws {
        let companion = FakeObjects()
        let model = await modelWithPrinters(companion)
        XCTAssertFalse(model.objects.isEmpty)
        func height() -> CGFloat { NSHostingView(rootView: Form { DefaultPrinterSettings(objects: model) }.formStyle(.columns).frame(width: 480)).fittingSize.height }
        let shown = height()
        XCTAssertGreaterThan(shown, 30)
        let picker = try XCTUnwrap(DefaultPrinterSettings(objects: model).picker)
        XCTAssertEqual(picker.selection.wrappedValue, "current")
        XCTAssertTrue(picker.words.contains("print on P1S"))
        await companion.failDefault(with: ControlRemoteError(code: "conflict", message: "Counterpart couldn’t save the default printer."))
        picker.selection.wrappedValue = "h3c"
        for _ in 0..<200 {
            if model.defaultPrinterChange.problem != nil { break }
            try await Task.sleep(for: .milliseconds(5))
        }
        XCTAssertGreaterThan(height(), shown, "why it wasn't saved is on screen")
        XCTAssertEqual(DefaultPrinterSettings(objects: model).picker?.selection.wrappedValue, "current")
        await companion.failDefault(with: nil)
        DefaultPrinterSettings(objects: model).picker?.selection.wrappedValue = "h3c"
        for _ in 0..<200 {
            if model.savedDefaultPrinter == "h3c" { break }
            try await Task.sleep(for: .milliseconds(5))
        }
        let saved = try XCTUnwrap(DefaultPrinterSettings(objects: model).picker)
        XCTAssertEqual(saved.selection.wrappedValue, "h3c")
        XCTAssertTrue(saved.words.contains("print on H3C"))
        // The real Printers settings show it straight after the printers, never behind a condition of their own.
        let settings = try String(contentsOf: URL(fileURLWithPath: #filePath).deletingLastPathComponent()
            .deletingLastPathComponent().appendingPathComponent("App/SettingsViews.swift"), encoding: .utf8)
        let printers = try XCTUnwrap(settings.range(of: "struct PrintersSettings: View {"))
        let view = settings[printers.upperBound...].components(separatedBy: "\n}\n").first ?? ""
        let control = try XCTUnwrap(view.range(of: "\n            DefaultPrinterSettings(objects:objects)\n"), "at the form's own level")
        XCTAssertLessThan(control.lowerBound, try XCTUnwrap(view.range(of: "Filament Library")).lowerBound)
    }

    func testAPrinterThatOnlyShowsItsStatusIsNeverSentAsTheDefault() async throws {
        let companion = FakeObjects()
        let model = await modelWithPrinters(companion)
        let current = PrinterDestination(id: "current", name: "P1S", backend: "test", state: "ready")
        let watched = PrinterDestination(id: "watched", name: "Farm printer", backend: "test", state: "monitoring")
        await companion.setPrinters([current, watched, .init(id: "h3c", name: "H3C", backend: "test", state: "offline")])
        await model.refreshPrinters()
        let picker = try XCTUnwrap(DefaultPrinterSettings(objects: model).picker)
        picker.selection.wrappedValue = "watched"
        await Task.yield()
        XCTAssertNil(model.defaultPrinterChange.saving)
        picker.selection.wrappedValue = "h3c"
        for _ in 0..<200 {
            if model.savedDefaultPrinter == "h3c" { break }
            try await Task.sleep(for: .milliseconds(5))
        }
        let requests = await companion.defaultRequests
        XCTAssertEqual(requests, ["h3c"], "an offline printer can be the default; a status-only one can't")
        await companion.setDefault("current")
        await companion.setPrinters([current, watched])
        await model.refreshPrinters()
        XCTAssertNil(DefaultPrinterSettings(objects: model).picker, "nothing else to choose")
    }

    func testTheDefaultPrinterIsOnlyOfferedWhereItCanBeSaved() async throws {
        let companion = FakeObjects()
        let older = await modelWithPrinters(companion, capable: false)
        XCTAssertNil(DefaultPrinterSettings(objects: older).picker)
        await older.setDefaultPrinter("h3c")
        let requests = await companion.defaultRequests
        XCTAssertTrue(requests.isEmpty)
    }

    func testMacLibraryScrollsTwentySparesAndOpensTheSpoolEditor() async throws {
        let spares = (1...20).map { number in
            ["id": UUID().uuidString, "material": "TPU", "name": "Spare \(number)", "colour": "#5544CC"]
        }
        let socket = try OneRequestSocket(reply: ["spools": spares])
        let host = NSHostingView(rootView: SpareFilamentLibrary(socketPath: socket.path))
        let window = NSPanel(contentRect: NSRect(x: -20000, y: -20000, width: 530, height: 508),
                             styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.ignoresMouseEvents = true
        window.alphaValue = 0
        window.hidesOnDeactivate = false
        window.contentView = host
        window.orderBack(nil)
        defer { window.contentView = nil; window.close() }
        func scrollView(_ view: NSView) -> NSScrollView? {
            if let scroll = view as? NSScrollView { return scroll }
            for item in view.subviews {
                if let scroll = scrollView(item) { return scroll }
            }
            return nil
        }
        for _ in 0..<60 {
            host.layoutSubtreeIfNeeded()
            if let scroll = scrollView(host), let rows = scroll.documentView,
               scroll.contentSize.height >= 200, rows.frame.height > scroll.contentSize.height { break }
            try await Task.sleep(for: .milliseconds(30))
        }
        let scroll = try XCTUnwrap(scrollView(host))
        let rows = try XCTUnwrap(scroll.documentView)
        XCTAssertGreaterThan(rows.frame.height, scroll.contentSize.height)
        // SwiftUI refines the estimated list height as the lazy rows appear.
        func lastRow() -> NSRect {
            NSRect(x: rows.bounds.midX, y: rows.isFlipped ? rows.bounds.maxY - 12 : rows.bounds.minY + 12, width: 1, height: 1)
        }
        for _ in 0..<20 {
            rows.scrollToVisible(lastRow())
            try await Task.sleep(for: .milliseconds(30))
            host.layoutSubtreeIfNeeded()
            if scroll.documentVisibleRect.intersects(lastRow()) { break }
        }
        XCTAssertTrue(scroll.documentVisibleRect.intersects(lastRow()), "\(scroll.documentVisibleRect) in \(rows.bounds)")
        // Exercise the trailing Add Spool button in the Mac sheet, confined to this test panel.
        let size = host.fittingSize
        window.setContentSize(size)
        host.layoutSubtreeIfNeeded()
        let point = host.convert(NSPoint(x: host.bounds.maxX - 88, y: host.isFlipped ? host.bounds.maxY - 42 : 42), to: nil)
        for kind in [NSEvent.EventType.leftMouseDown,.leftMouseUp] {
            let event = try XCTUnwrap(NSEvent.mouseEvent(with: kind, location: point, modifierFlags: [],
                timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber,
                context: nil, eventNumber: 1, clickCount: 1, pressure: 1))
            window.sendEvent(event)
            await Task.yield()
        }
        func hasEditableField(_ view: NSView) -> Bool {
            if let field = view as? NSTextField, field.isEditable { return true }
            return view.subviews.contains(where: hasEditableField)
        }
        for _ in 0..<60 {
            host.layoutSubtreeIfNeeded()
            if host.fittingSize.height > size.height && hasEditableField(host) { break }
            try await Task.sleep(for: .milliseconds(30))
        }
        XCTAssertTrue(hasEditableField(host), "The slicer-backed editor replaces the spare list")
        XCTAssertGreaterThan(host.fittingSize.height, size.height)
        XCTAssertEqual(socket.request?["method"] as? String, "filaments.list")
    }

    func testMacLibraryReloadsOnSettingsChangedWhenIdle() async throws {
        final class MultiReplySocket: @unchecked Sendable {
            let path = "/tmp/stm-fl-\(UUID().uuidString.prefix(8)).sock"
            private let fd: Int32
            private let lock = NSLock()
            private var count = 0
            var requests: Int { lock.withLock { count } }
            init(replies: [[String: Any]]) throws {
                fd = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
                var addr = sockaddr_un()
                addr.sun_family = sa_family_t(AF_UNIX)
                addr.sun_len = UInt8(MemoryLayout<sockaddr_un>.size)
                let bytes = path.utf8CString
                withUnsafeMutablePointer(to: &addr.sun_path) { target in
                    target.withMemoryRebound(to: CChar.self, capacity: 104) { ptr in
                        bytes.withUnsafeBufferPointer { ptr.update(from: $0.baseAddress!, count: $0.count) }
                    }
                }
                let bound = withUnsafePointer(to: &addr) { $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { Darwin.bind(fd, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) } }
                guard fd >= 0, bound == 0, Darwin.listen(fd, 4) == 0 else { throw NSError(domain: "MultiReplySocket", code: 1) }
                let descriptor = fd
                DispatchQueue.global().async { [self] in
                    for reply in replies {
                        let client = Darwin.accept(descriptor, nil, nil)
                        guard client >= 0 else { return }
                        var one: Int32 = 1
                        Darwin.setsockopt(client, SOL_SOCKET, SO_NOSIGPIPE, &one, socklen_t(MemoryLayout<Int32>.size))
                        var data = Data(), buffer = [UInt8](repeating: 0, count: 4096)
                        while !data.contains(10) {
                            let n = Darwin.read(client, &buffer, buffer.count)
                            if n <= 0 { Darwin.close(client); return }
                            data.append(contentsOf: buffer.prefix(n))
                        }
                        let req = (try? JSONSerialization.jsonObject(with: data) as? [String: Any]) ?? [:]
                        lock.withLock { count += 1 }
                        if var answer = try? JSONSerialization.data(withJSONObject: ["v": 1, "id": req["id"] ?? NSNull(), "result": reply]) {
                            answer.append(10)
                            _ = answer.withUnsafeBytes { Darwin.write(client, $0.baseAddress!, $0.count) }
                        }
                        Darwin.shutdown(client, SHUT_WR)
                        while Darwin.read(client, &buffer, buffer.count) > 0 {}
                        Darwin.close(client)
                    }
                }
            }
            deinit { Darwin.shutdown(fd, SHUT_RDWR); Darwin.close(fd); Darwin.unlink(path) }
        }

        let first = ["id": UUID().uuidString, "material": "PLA", "name": "Initial", "colour": "#112233"]
        let second = ["id": UUID().uuidString, "material": "PETG", "name": "From Phone", "colour": "#445566"]
        let server = try MultiReplySocket(replies: [["spools": [first]], ["spools": [first, second]]])
        let host = NSHostingView(rootView: SpareFilamentLibrary(socketPath: server.path))
        let window = NSPanel(contentRect: NSRect(x: -20000, y: -20000, width: 530, height: 508),
                             styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.ignoresMouseEvents = true
        window.alphaValue = 0
        window.hidesOnDeactivate = false
        window.contentView = host
        window.orderBack(nil)
        defer { window.contentView = nil; window.close() }

        for _ in 0..<80 {
            host.layoutSubtreeIfNeeded()
            if server.requests >= 1 { break }
            try await Task.sleep(for: .milliseconds(25))
        }
        XCTAssertEqual(server.requests, 1)
        // Wait for initial read to settle so busy == false before triggering settings.changed.
        try await Task.sleep(for: .milliseconds(100))
        NotificationCenter.default.post(name: SpareFilamentLibrary.settingsChangedNotification, object: nil)
        for _ in 0..<80 {
            host.layoutSubtreeIfNeeded()
            if server.requests >= 2 { break }
            try await Task.sleep(for: .milliseconds(25))
        }
        XCTAssertEqual(server.requests, 2, "SpareFilamentLibrary should reload when settings.changed arrives while idle")
    }

    /// Q9, Settings → Printers has "Keep printer software up to date" in Printer MCPs, beside the MCPs and their
    /// Update buttons, with projects present; it shows the companion's value and changes `general.autoUpdateMcps`.
    func testKeepPrinterSoftwareUpToDateIsInPrintersSettingsWithProjectsPresent() async throws {
        let companion = FakeObjects()
        await companion.set([item("caliper", "ready")])
        let model = ObjectsModel(companion: companion)
        await model.refresh()
        XCTAssertFalse(model.objects.isEmpty, "projects are present")
        func general(_ json: String) throws -> CompanionSettings.General? {
            try JSONDecoder().decode(CompanionSettings.self, from: Data(json.utf8)).general
        }
        XCTAssertEqual(try general(#"{"milestones":"50","general":{"autoUpdateMcps":true}}"#)?.autoUpdateMcps, true, "on, as the companion sends it")
        XCTAssertEqual(try general(#"{"milestones":"50","general":{"autoUpdateMcps":false}}"#)?.autoUpdateMcps, false, "off stays off")
        XCTAssertNil(try general(#"{"milestones":"50","general":{"keepAwake":true}}"#)?.autoUpdateMcps, "an older companion: no switch")
        XCTAssertEqual(SettingsSchema.autoUpdateMcps.label, "Keep printer software up to date", "Linux's words")
        let source = try String(contentsOf: URL(fileURLWithPath: #filePath).deletingLastPathComponent()
            .deletingLastPathComponent().appendingPathComponent("App/SettingsViews.swift"), encoding: .utf8)
        XCTAssertTrue(source.contains(#"Tab("Printer Software", systemImage:"shippingbox", value:.printers) { PrintersSettings(objects:objects) }"#), "the Printer Software tab shows PrintersSettings")
        let printers = try XCTUnwrap(source.range(of: "struct PrintersSettings: View {"), "PrintersSettings exists")
        let body = source[printers.upperBound...]
        let end = body.range(of: "\n}\n")?.lowerBound ?? body.endIndex
        let view = String(body[..<end])
        let toggle = try XCTUnwrap(view.range(of: "if let on = companion.settings?.general?.autoUpdateMcps {"), "shown only when the companion sends it")
        XCTAssertTrue(view.contains("companion.setGeneral(CounterpartKit.SettingsSchema.autoUpdateMcps.key, value)"), "changes general.autoUpdateMcps")
        XCTAssertTrue(view.contains("Text(CounterpartKit.SettingsSchema.autoUpdateMcps.footer)"), "says what it does")
        let section = try XCTUnwrap(view.range(of: #"header: { Text("Printer software") }"#), "#775: the same section name as the iPhone and iPad")
        let rows = try XCTUnwrap(view.range(of: "McpPackageRow(package:package"))
        XCTAssertTrue(toggle.lowerBound < rows.lowerBound && rows.lowerBound < section.lowerBound, "in Printer software, above the MCPs it updates")
    }

    func testAddPrinterSlicerControlsComeFromTheChosenMCPWithProjectsPresent() async throws {
        let companion = FakeObjects()
        await companion.set([item("caliper", "ready")])
        let model = ObjectsModel(companion: companion)
        await model.refresh()
        XCTAssertFalse(model.objects.isEmpty, "projects are present")
        let options = try JSONDecoder().decode(PrinterSetupOptions.self, from: Data("""
        {"types":[],"models":{},"slicer":{"mcp-3d-printer-server":{"type":"prusaslicer","path":"/opt/nowhere/bambu-studio","found":false,"fields":[
          {"name":"slicer","env":"SLICER_TYPE","label":"Slicer","required":false,"choices":[{"value":"prusaslicer","label":"PrusaSlicer"},{"value":"orcaslicer","label":"OrcaSlicer"},{"value":"bambustudio","label":"Bambu Studio"}]},
          {"name":"slicer-path","env":"SLICER_PATH","label":"PrusaSlicer app","input":"path","required":true,"hint":"PrusaSlicer isn't at /opt/nowhere/bambu-studio. Install it, or choose where it is."}]}}}
        """.utf8))
        var form = PrinterForm()
        form.backend = "mcp-3d-printer-server"
        let controls = try XCTUnwrap(SlicerControls(options: options, backend: form.backend))
        XCTAssertEqual(controls.choice?.choices?.map(\.value), ["prusaslicer", "orcaslicer", "bambustudio"])
        XCTAssertEqual(controls.path?.env, "SLICER_PATH")
        XCTAssertNil(controls.profiles, "no profiles folder unless the MCP asks for one")
        XCTAssertEqual(controls.selected(in: form), "prusaslicer", "the MCP's own slicer shows as chosen")
        controls.choose("orcaslicer", in: &form)
        XCTAssertEqual(form.slicer, "orcaslicer", "another slicer is sent with its app")
        controls.choose("prusaslicer", in: &form)
        XCTAssertNil(form.slicer, "the MCP's own slicer sends nothing")
        XCTAssertNil(SlicerControls(options: options, backend: "bambu-printer-mcp"), "an MCP that declares no slicer settings shows none")
        XCTAssertNil(SlicerControls(options: nil, backend: "mcp-3d-printer-server"))
    }

    /// Add printer…'s "Approve in OctoPrint" stays reachable with projects present: the button is the chosen MCP's own
    /// (`obtain` on OctoPrint's key, mcp-3d-printer-server 1.2.53's `counterpart_setup_fields`), and none elsewhere.
    func testAddPrinterApprovalButtonComesFromTheChosenMCPWithProjectsPresent() async throws {
        let companion = FakeObjects()
        await companion.set([item("caliper", "ready")])
        let model = ObjectsModel(companion: companion)
        await model.refresh()
        XCTAssertFalse(model.objects.isEmpty, "projects are present")
        let options = try JSONDecoder().decode(PrinterSetupOptions.self, from: Data("""
        {"types":[
          {"printerType":"bambu","label":"Bambu Lab","backends":["bambu-printer-mcp"],"serial":true,"secret":{"label":"Access code","required":true}},
          {"printerType":"octoprint","label":"OctoPrint","backends":["mcp-3d-printer-server"],"serial":false,
           "secret":{"label":"API key","hint":"Approve this app in OctoPrint, or copy a key from OctoPrint: Settings → Application Keys","required":true,
             "obtain":{"label":"Approve in OctoPrint","hint":"OctoPrint asks you to allow this app in its web page","backends":["mcp-3d-printer-server"]}}}],
         "models":{}}
        """.utf8))
        var form = PrinterForm()
        form.backend = "mcp-3d-printer-server"; form.printerType = "octoprint"; form.host = "octopi.local"
        let control = try XCTUnwrap(ObtainControl(options: options, form: form))
        XCTAssertEqual(control.label, "Approve in OctoPrint")
        XCTAssertEqual(control.hint, "OctoPrint asks you to allow this app in its web page")
        var bambu = PrinterForm()
        bambu.host = "192.168.1.40"
        XCTAssertNil(ObtainControl(options: options, form: bambu), "a field the MCP doesn't fetch shows no button")
        XCTAssertNil(ObtainControl(options: options, form: PrinterForm(folder: "/Users/someone/mcp-3D-printer-server")), "a found folder has its own .env")
        XCTAssertEqual(ControlClient.timeout(for: "printers.obtain"), 70)
    }

    func testCheckPrinterSoftwareAgainWithProjectsPresent() async throws {
        let companion = FakeObjects()
        await companion.set([item("caliper", "ready")])
        let projects = ObjectsModel(companion: companion)
        await projects.refresh()
        XCTAssertFalse(projects.objects.isEmpty)
        var root = URL(fileURLWithPath: #filePath)
        for _ in 0..<4 { root.deleteLastPathComponent() }
        for retry in [false, true] {
            let name = retry ? "update" : "offline"
            let bytes = try Data(contentsOf: root.appendingPathComponent("packages/contracts/fixtures/mcp-printer-software-\(name).json"))
            let socket = try OneRequestSocket(reply: XCTUnwrap(JSONSerialization.jsonObject(with: bytes) as? [String: Any]))
            let client = try ControlClient(socketPath: socket.path)
            let state = try await client.printerSetupState(retry: retry)
            let first = try XCTUnwrap(state.packages.first)
            XCTAssertEqual(first.canCheck == true, !retry)
            XCTAssertEqual(first.available != nil, retry)
            let request = try XCTUnwrap(socket.request)
            XCTAssertEqual(request["method"] as? String, "printers.mcps")
            let params = request["params"] as? [String: Any]
            XCTAssertEqual(params?["retry"] as? Bool, retry ? true : nil)
        }
    }

    func testStatusOnlySetupSendsTheSelectedModelWithProjectsPresent() async throws {
        let companion = FakeObjects()
        await companion.set([item("caliper", "ready")])
        let projects = ObjectsModel(companion: companion)
        await projects.refresh()
        XCTAssertFalse(projects.objects.isEmpty)

        var root = URL(fileURLWithPath: #filePath)
        for _ in 0..<4 { root.deleteLastPathComponent() }
        let bytes = try Data(contentsOf: root.appendingPathComponent("packages/contracts/fixtures/printer-setup-status.json"))
        let fixture = try XCTUnwrap(JSONSerialization.jsonObject(with: bytes) as? [String: Any])
        let discover = try XCTUnwrap(fixture["discover"])
        let discovery = try JSONDecoder().decode(PrinterDiscovery.self, from: JSONSerialization.data(withJSONObject: discover))
        let candidate = try XCTUnwrap(discovery.found.first)
        var form = PrinterForm()
        form.backend = candidate.backend
        form.printerType = candidate.printerType
        form.host = try XCTUnwrap(candidate.host)
        form.secret = "12345678"
        XCTAssertTrue(form.setSerial("01PTEST", options: discovery.options, inferred: false))
        XCTAssertEqual(form.model, "p1s")
        XCTAssertTrue(form.setSerial(try XCTUnwrap(candidate.serial), options: discovery.options, inferred: true))
        let label = discovery.options.models[form.backend]?.first { $0.value == form.model }?.label
        XCTAssertEqual(label, "H3C (status only)")
        XCTAssertEqual(PrinterReadiness.label("monitoring"), "Monitoring")
        var capabilities = PrinterCapabilities()
        capabilities.statusOnly = true
        for state in ["offline", "busy", "unknown", "ready"] {
            let destination = PrinterDestination(id: "monitor", name: "Studio", backend: candidate.backend, state: state, capabilities: capabilities)
            XCTAssertTrue(destination.isMonitoring)
            XCTAssertEqual(destination.displayState, state == "ready" ? "monitoring" : state)
        }
        for action in ["check", "add"] {
            let socket = try OneRequestSocket(reply: XCTUnwrap(fixture[action] as? [String: Any]))
            let client = try ControlClient(socketPath: socket.path)
            if action == "check" {
                let result = try await client.checkPrinter(form)
                XCTAssertTrue(result.reached)
                XCTAssertEqual(result.camera, "not-supported")
            } else {
                let added = try await client.addPrinter(form)
                XCTAssertNotNil(added.destinationId)
            }
            let request = try XCTUnwrap(socket.request)
            XCTAssertEqual(request["method"] as? String, "printers." + action)
            let params = try XCTUnwrap(request["params"] as? [String: Any])
            let sent = try XCTUnwrap(params["printer"] as? [String: Any])
            XCTAssertEqual(sent["model"] as? String, "h3c")
            XCTAssertEqual(sent["serial"] as? String, candidate.serial)
        }
    }

    /// Add printer…'s fields, its camera line and its Other Brand… come from the MCPs' own setup fields with projects present
    /// (the phones' shared fixture: setupOptions() over bambu-printer-mcp 1.1.82's and mcp-3d-printer-server 1.2.63's
    /// counterpart_setup_fields). Nothing keys on a kind called "bambu" or on BAMBU_MODEL (handoff item 4).
    func testAddPrinterFieldsAndCameraLineComeFromTheMCPsWithProjectsPresent() async throws {
        let companion = FakeObjects()
        await companion.set([item("caliper", "ready")])
        let model = ObjectsModel(companion: companion)
        await model.refresh()
        XCTAssertFalse(model.objects.isEmpty, "projects are present")
        var root = URL(fileURLWithPath: #filePath)
        for _ in 0..<4 { root.deleteLastPathComponent() }
        let fixture = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: root.appendingPathComponent("packages/contracts/fixtures/printer-setup-phone.json"))) as? [String: Any])
        let discovery = try JSONDecoder().decode(PrinterDiscovery.self, from: JSONSerialization.data(withJSONObject: try XCTUnwrap(fixture["discover"])))
        let options = discovery.options
        // Enter Address… opens on the first kind the MCPs list; Other Brand… on the next.
        XCTAssertEqual(options.types.prefix(2).map(\.printerType), ["bambu", "octoprint"])
        let bambu = try XCTUnwrap(options.types.first), octoprint = try XCTUnwrap(options.types.dropFirst().first)
        // The P1S on bambu-printer-mcp: a serial and model, no port, and Check says it asks for a camera picture.
        XCTAssertNotNil(bambu.field("serial")); XCTAssertNotNil(bambu.field("model")); XCTAssertNil(bambu.field("port"))
        XCTAssertTrue(bambu.checksCamera("bambu-printer-mcp"))
        XCTAssertFalse(bambu.checksCamera("mcp-3d-printer-server"), "mcp-3D-printer-server says it can't read a Bambu camera")
        // OctoPrint on mcp-3D-printer-server: a port, no serial or model, and status only, as before.
        XCTAssertNotNil(octoprint.field("port")); XCTAssertNil(octoprint.field("serial")); XCTAssertNil(octoprint.field("model"))
        XCTAssertFalse(octoprint.checksCamera("mcp-3d-printer-server"))
        // Choosing OctoPrint after typing a Bambu serial and model sends neither.
        var form = PrinterForm()
        form.printerType = "bambu"; form.backend = "bambu-printer-mcp"; form.host = "192.168.1.42"; form.serial = "01P00A451601106"; form.model = "p1s"
        XCTAssertEqual(form.lacks(bambu).map(\.name), [])
        form.printerType = "octoprint"; form.backend = "mcp-3d-printer-server"; form.model = nil; form.keepFields(of: octoprint)
        XCTAssertEqual(form.json, .object(["backend": .string("mcp-3d-printer-server"), "printerType": .string("octoprint"), "host": .string("192.168.1.42")]))
        // A found folder asks for the model by its MCP's own model variable.
        let folder = try JSONDecoder().decode(PrinterCandidate.self, from: Data("""
        {"id":"folder:/x","source":"folder","name":"P","backend":"mcp-3d-printer-server","printerType":"bambu","folder":"/x","added":false,"missing":["BAMBU_MODEL"],"fill":{}}
        """.utf8))
        XCTAssertEqual(folder.modelSetting(options), bambu.field("model")?.env)
        XCTAssertTrue(folder.needsModel(options))
    }

    /// Add printer…'s address offers a web address only where the MCP's own host field takes one (mcp-3d-printer-server
    /// 1.2.55's `input: "url"` on OctoPrint), with projects present.
    func testAddPrinterAddressOffersAWebAddressOnlyWhereTheMCPTakesOneWithProjectsPresent() async throws {
        let companion = FakeObjects()
        await companion.set([item("caliper", "ready")])
        let model = ObjectsModel(companion: companion)
        await model.refresh()
        XCTAssertFalse(model.objects.isEmpty, "projects are present")
        let options = try JSONDecoder().decode(PrinterSetupOptions.self, from: Data("""
        {"types":[
          {"printerType":"octoprint","label":"OctoPrint","backends":["mcp-3d-printer-server"],"serial":false,
           "address":{"hint":"OctoPrint's address (octopi.local or an IP address), or its full URL for HTTPS or a sub-path","url":true}},
          {"printerType":"klipper","label":"Klipper (Moonraker)","backends":["mcp-3d-printer-server"],"serial":false,"address":{"hint":"The printer's IP address or host name"}}],
         "models":{}}
        """.utf8))
        let octoprint = AddressField(options: options, printerType: "octoprint")
        XCTAssertTrue(octoprint.prompt.contains("https://"))
        XCTAssertEqual(octoprint.hint?.contains("sub-path"), true)
        let klipper = AddressField(options: options, printerType: "klipper")
        XCTAssertFalse(klipper.prompt.contains("https://"))
        XCTAssertEqual(klipper.hint, "The printer's IP address or host name")
        XCTAssertFalse(AddressField(options: nil, printerType: "octoprint").prompt.contains("https://"))
        var form = PrinterForm()
        form.backend = "mcp-3d-printer-server"; form.printerType = "octoprint"; form.host = " https://pi.example.com/octoprint "
        XCTAssertEqual(form.json, .object(["backend": .string("mcp-3d-printer-server"), "printerType": .string("octoprint"), "host": .string("https://pi.example.com/octoprint")]),
                       "sent as typed; the companion checks it against the MCP's field")
    }

    func testDiscoveryDoesNotClaimEmptyPhonesOrPrintersBeforeSuccessfulReads() async {
        var clock = Date(timeIntervalSince1970: 1_000_000)
        let failed = ObjectsModel(companion: FakeObjects(), now: { clock })
        XCTAssertEqual(failed.missingPhoneText, "Checking connected phones…")
        XCTAssertEqual(failed.missingPrinterText, "Reading your printer settings…")
        await failed.refresh()
        XCTAssertEqual(failed.missingPrinterText, "Couldn't read your printer settings.")
        // #851: one unanswered read on a Mac with no phone yet said "Couldn't read connected phones." Only reads failing
        // several times in a row (each extras read is 30 s apart) say so.
        XCTAssertEqual(failed.missingPhoneText, "Checking connected phones…", "one failed read keeps what was shown")
        for _ in 1..<ObjectsModel.phoneFailuresShown {
            clock += ObjectsModel.extrasDelay + 1
            await failed.refresh()
        }
        XCTAssertEqual(failed.missingPhoneText, "Couldn't read connected phones.")
        let companion = FakeObjects()
        await companion.enableDiscovery()
        let empty = ObjectsModel(companion: companion)
        await empty.refresh()
        XCTAssertEqual(empty.missingPhoneText, "No phone connected yet")
        XCTAssertEqual(empty.missingPrinterText, "No printer found in your printer MCP’s settings.")
    }

    /// Design §3.3 on the Mac, with projects present (AGENTS.md "Every layout"): a copy whose scan should become a case.
    /// Its page offers Make something else from this scan; New opens holding the scan; the new fit project is selected,
    /// says where its scan came from, and the source is still listed and says what was made from it.
    func testMadeFromAnotherProjectShowsItsSourceConversationWithProjectsPresent() async throws {
        let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        let data = try Data(contentsOf: root.appending(path: "packages/contracts/fixtures/inherited-history.json"))
        let rows = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [[String: Any]])
        let companion = FakeObjects()
        await companion.set(rows)
        let model = ObjectsModel(companion: companion)
        await model.refresh()
        let copy = try XCTUnwrap(model.objects.first { $0.title == "Swivel phone mount" })
        model.selection = copy.id
        let conversation = ProjectConversation(project: try XCTUnwrap(model.selected), projects: model.objects)
        XCTAssertEqual(conversation.inheritedLine, "From “Forester phone mount”")
        XCTAssertEqual(conversation.inheritedEntries.first?.text, "A mount for my phone.")
        XCTAssertEqual(conversation.inheritedEntries.count, 4)
        XCTAssertEqual(conversation.entries.first?.text, "Add a swivel.")
    }

    /// #616 on the Mac, from the shared fixture every client reads: a changed-but-printed project lists its printed design
    /// under What you have, the sidebar line says both truths, the printed design opens on the stage from its own files,
    /// and its Did it fit? answer goes to that design only.
    func testAChangedButPrintedProjectKeepsItsPrintedDesignWithProjectsPresent() async throws {
        let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        let data = try Data(contentsOf: root.appending(path: "packages/contracts/fixtures/project-versions.json"))
        let fixture = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        var hanger = try XCTUnwrap(fixture["project"] as? [String: Any]); hanger["directory"] = "/tmp/hanger"
        let expected = try XCTUnwrap(fixture["expected"] as? [String: Any])
        let companion = FakeObjects()
        await companion.set([hanger, item("other", "confirmed", ["kind": "fit", "title": "Mic mount", "outcome": "works"])])
        await companion.setCapabilities(.init(objectsCreate: true, projectSettings: true))
        let model = ObjectsModel(companion: companion)
        await model.refresh()
        let project = try XCTUnwrap(model.objects.first { $0.title == "Desk hanger" })
        XCTAssertEqual(project.words.status, expected["line"] as? String)
        XCTAssertEqual(project.words.stage.rawValue, expected["phase"] as? String)
        XCTAssertFalse(DesignHistory(try XCTUnwrap(model.objects.first { $0.id == "other" })).showsSections, "one design: today's page")
        model.selection = project.id
        let history = DesignHistory(try XCTUnwrap(model.selected))
        XCTAssertEqual(history.have.map(\.id), expected["have"] as? [String])
        XCTAssertEqual(history.earlier.map(\.id), expected["earlier"] as? [String])
        let printed = try XCTUnwrap(history.have.first)
        let shown = project.showingDesign(printed.id)
        XCTAssertEqual(shown.current?.model, printed.result.model, "the stage draws the printed design's own file")
        XCTAssertEqual(shown.projectFile(printed.result.model)?.path, "/tmp/hanger/\(printed.result.model)")
        let answered = await model.setStatus("works", for: project.id, versionId: printed.id)
        XCTAssertTrue(answered)
        let patches = await companion.settingsPatches
        XCTAssertEqual(patches[project.id], ["status": .string("works"), "versionId": .string(printed.id)])
    }

    /// #788 on the Mac, from the shared fixture every client reads: a draft design (the design engine's last valid run of
    /// a pass with no final run) is ready to print but its line says it isn't finished, with the printer MCP's reasons
    /// word for word on the design (also on its sealed design); an older MCP's draft has no reasons; a finished one is none.
    func testADraftDesignIsNeverPresentedAsFinishedWithProjectsPresent() async throws {
        let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        let data = try Data(contentsOf: root.appending(path: "packages/contracts/fixtures/project-draft.json"))
        let fixture = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        let entries = try XCTUnwrap(fixture["projects"] as? [String: [String: Any]])
        let companion = FakeObjects()
        await companion.set(try ["round4", "older", "finished"].map { name in
            var project = try XCTUnwrap(entries[name]?["project"] as? [String: Any]); project["directory"] = "/tmp/\(name)"; return project
        })
        await companion.setCapabilities(.init(objectsCreate: true, projectSettings: true))
        let model = ObjectsModel(companion: companion)
        await model.refresh()
        XCTAssertEqual(Project.DesignDraft.line, fixture["line"] as? String)
        XCTAssertEqual(Project.DesignDraft.printNote, fixture["printNote"] as? String)
        for name in ["round4", "older", "finished"] {
            let entry = try XCTUnwrap(entries[name]), id = try XCTUnwrap((entry["project"] as? [String: Any])?["id"] as? String)
            let project = try XCTUnwrap(model.objects.first { $0.id == id })
            let draft = entry["draft"] as? Bool == true
            XCTAssertEqual(project.words.stage, .ready, "\(name): Print and Ask for changes stay")
            XCTAssertEqual(project.words.status == Project.DesignDraft.line, draft, "\(name): \(project.words.status)")
            XCTAssertEqual(project.current?.draft?.reasons, draft ? entry["reasons"] as? [String] : nil, name)
            XCTAssertEqual(project.showingDesign(project.versions?.last?.id).current?.draft, project.current?.draft, "\(name): the sealed design too")
            XCTAssertEqual(CapsuleWords(project).text, draft ? Project.DesignDraft.capsule : project.words.capsule, name)
            XCTAssertEqual(CapsuleWords(project).symbol, draft ? Project.DesignDraft.symbol : nil, name)
        }
    }

    /// Review of #790 (P2): the Mac's capsule describes the design on the stage. An earlier finished design selected
    /// under a newest draft says it is ready; an earlier draft selected under a newest finished design says Not finished.
    func testTheCapsuleDescribesTheDesignOnTheStageWithProjectsPresent() async throws {
        let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        let data = try Data(contentsOf: root.appending(path: "packages/contracts/fixtures/project-draft.json"))
        let fixture = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        let entries = try XCTUnwrap(fixture["projects"] as? [String: [String: Any]])
        let draftProject = try XCTUnwrap(entries["round4"]?["project"] as? [String: Any])
        let finishedProject = try XCTUnwrap(entries["finished"]?["project"] as? [String: Any])
        let draftVersion = try XCTUnwrap((draftProject["versions"] as? [[String: Any]])?.last)
        let finishedVersion = try XCTUnwrap((finishedProject["versions"] as? [[String: Any]])?.last)
        // Each project gets the other's design as an earlier one, sealed a minute before its own.
        func earlier(_ version: [String: Any], id: String, before project: [String: Any]) throws -> [String: Any] {
            var copy = version; copy["id"] = id
            let newest = try XCTUnwrap((project["versions"] as? [[String: Any]])?.last?["sealedAtMs"] as? Double)
            copy["sealedAtMs"] = newest - 60_000
            var withEarlier = project; withEarlier["versions"] = [copy] + ((project["versions"] as? [[String: Any]]) ?? [])
            withEarlier["directory"] = "/tmp/\(id)"
            return withEarlier
        }
        let companion = FakeObjects()
        await companion.set([try earlier(finishedVersion, id: "earlier-finished", before: draftProject),
                             try earlier(draftVersion, id: "earlier-draft", before: finishedProject)])
        await companion.setCapabilities(.init(objectsCreate: true, projectSettings: true))
        let model = ObjectsModel(companion: companion)
        await model.refresh()
        let newestDraft = try XCTUnwrap(model.objects.first { $0.id == draftProject["id"] as? String })
        let newestFinished = try XCTUnwrap(model.objects.first { $0.id == finishedProject["id"] as? String })
        XCTAssertEqual(newestDraft.versions?.count, 2)
        XCTAssertEqual(CapsuleWords(newestDraft).text, Project.DesignDraft.capsule, "the newest design is the draft")
        let shownFinished = CapsuleWords(newestDraft.showingDesign("earlier-finished"))
        XCTAssertEqual(shownFinished.stage, .ready)
        XCTAssertNotEqual(shownFinished.text, Project.DesignDraft.capsule, "an earlier finished design is never Not finished")
        XCTAssertNil(shownFinished.symbol)
        XCTAssertNil(CapsuleWords(newestFinished).symbol, "the newest design is finished")
        let shownDraft = CapsuleWords(newestFinished.showingDesign("earlier-draft"))
        XCTAssertEqual(shownDraft.text, Project.DesignDraft.capsule, "an earlier draft says it isn't finished")
        XCTAssertEqual(shownDraft.symbol, Project.DesignDraft.symbol)
    }

    func testMakeSomethingElseFromACopysScanWithProjectsPresent() async throws {
        let companion = FakeObjects()
        await companion.set([item("source", "ready", ["kind": "copy", "title": "Leatherman Wave+ replica", "scan": "scan.usdz"]),
                             item("other", "ready", ["kind": "fit", "title": "Mic mount"])])
        let model = ObjectsModel(companion: companion)
        await model.refresh()
        let source = try XCTUnwrap(model.objects.first { $0.id == "source" })
        XCTAssertTrue(source.canMakeFromScan, "a copy's scan is offered, whatever its kind")
        XCTAssertFalse(try XCTUnwrap(model.objects.first { $0.id == "other" }).canMakeFromScan)
        XCTAssertEqual(ScanLineage.scans(in: model.objects).map(\.id), ["source"], "New's Use a scan you already have")

        model.makingFromScan = source
        // New Project's seeded pane holds a FitChoice: it starts on "Use scan", since the scan is what the part must fit.
        let problem = await model.makeFromScan("source", kind: "fit", instructions: "A belt case for it", fit: FitChoice().fit)
        XCTAssertNil(problem)
        XCTAssertEqual(model.selection, "made")
        let calls = await companion.calls
        XCTAssertTrue(calls.contains("makeFromScan fit"))
        let fits = await companion.madeFits
        XCTAssertEqual(fits, [ProjectFit(sizeSource: .scan)], "the Mac's fit carries its size source, as the iPhone's does")
        let made = try XCTUnwrap(model.selected)
        XCTAssertEqual(ScanLineage(made, in: model.objects).fromLine, "Uses the scan from “Leatherman Wave+ replica”")
        XCTAssertTrue(model.objects.contains { $0.id == "source" }, "the source stays")
        XCTAssertEqual(ScanLineage(source, in: model.objects).madeLine, "Also made from this scan: “A belt case for it”")
    }

    func testDuplicateReplyDoesNotInsertASecondIdentityAfterBackgroundRefresh() async throws {
        let companion = FakeObjects()
        await companion.set([item("source", "ready")])
        await companion.setCapabilities(.init(projectPreferences: true))
        let model = ObjectsModel(companion: companion)
        await model.refresh()
        await companion.beforeDuplicateReturns { _ = await model.refresh() }
        try await model.duplicate("source")
        let ids = model.objects.map(\.id)
        guard Set(ids).count == ids.count else { return XCTFail("Duplicate reply inserted an already observed project twice") }
        XCTAssertEqual(ids.filter { $0 == "copied" }.count, 1)
        XCTAssertEqual(model.selection, "copied")
        await model.refresh() // building the next identity dictionary must remain safe
        XCTAssertEqual(model.objects.count, 2)
    }

    func testQueuedPhotoKeepsItsIntentAndExactReceiptWhenInitialPassFailsDuringUpload() async throws {
        let companion = FakeObjects()
        await companion.set([item("queued", "touching-up", ["current": NSNull(), "pendingPhotos": ["other.jpg"]])])
        let model = ObjectsModel(companion: companion, defaults: UserDefaults(suiteName: UUID().uuidString)!)
        await model.refresh()
        let accepted = await model.requestChanges("queued", note: "Widen this", photos: [URL(fileURLWithPath: "/tmp/evidence.jpg")])
        XCTAssertTrue(accepted)
        let flags = await companion.messageUploadFlags
        XCTAssertEqual(flags, [true])
        await model.refresh()
        XCTAssertEqual(model.objects.first?.state, .failed)
        XCTAssertEqual(model.corrections.messages["queued"]?.first?.photos, ["renamed-evidence.jpg"], "never claim unrelated pending photos")
        XCTAssertEqual(model.corrections.pending("queued"), "Widen this", "a failed initial pass cannot consume the queued correction")
    }

    func testSavedPreferencesAndDuplicateUpdateTheOpenProjectWithoutStartingAPass() async throws {
        let companion = FakeObjects()
        await companion.set([item("source", "ready")])
        await companion.setCapabilities(.init(projectPreferences: true))
        let model = ObjectsModel(companion: companion)
        await model.refresh()
        try await model.savePreferences("source", patch: ["printDefaults": .object(["copies": .number(1), "quality": .string("fine")]), "notifications": .string("problems")])
        XCTAssertEqual(model.selected?.settings?.printDefaults?.copies, 1)
        XCTAssertEqual(model.selected?.settings?.notifications, "problems")
        try await model.duplicate("source")
        XCTAssertEqual(model.selection, "copied")
        XCTAssertEqual(model.objects.count, 2)
        XCTAssertEqual(model.selected?.settings?.printDefaults?.quality, "fine")
        XCTAssertEqual(model.selected?.state, .ready)
        let calls = await companion.calls
        XCTAssertFalse(calls.contains(where: { $0.hasPrefix("correct:") || $0 == "start" }))
        await companion.failActions(with: ControlRemoteError(code: "unavailable", message: "Couldn't copy the model."))
        do { try await model.duplicate("source"); XCTFail("The failure must reach the sheet") } catch {}
        XCTAssertEqual(model.objects.count, 2)
        XCTAssertEqual(model.selection, "copied")
    }

    func testChangesWrittenDuringAPassAreSavedAndSentOnceWhenItEnds() async throws {
        let defaults = UserDefaults(suiteName: "counterpart-queue-\(UUID().uuidString)")!
        let companion = FakeObjects()
        await companion.set([item("queued", "touching-up")])
        let model = ObjectsModel(companion: companion, defaults: defaults)
        await model.refresh()
        let accepted = await model.requestChanges("queued", note: "Widen the flange")
        XCTAssertTrue(accepted)
        XCTAssertEqual(model.corrections.pending("queued"), "Widen the flange")
        let before = await companion.calls
        XCTAssertFalse(before.contains("correct:Widen the flange"))
        XCTAssertEqual(CorrectionQueue(saved: defaults.dictionary(forKey: "CounterpartQueuedNotes")).pending("queued"), "Widen the flange")
        await companion.set([item("queued", "ready")])
        await model.refresh()
        for _ in 0..<100 where model.corrections.pending("queued") != nil { await Task.yield() }
        XCTAssertNil(model.corrections.pending("queued"))
        XCTAssertEqual(model.objects.first?.state, .touchingUp)
        let after = await companion.calls
        XCTAssertEqual(after.filter { $0 == "correct:Widen the flange" }.count, 1)
    }

    // Nov 10, "Guitar pick": the reply to a send was lost, the words were sent again, and the project got the note
    // twice and a design pass for each.
    func testEveryTryAtOneNoteCarriesTheSameIdIncludingTheQueuedOne() async throws {
        let suite = "counterpart-note-once-\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let companion = FakeObjects()
        await companion.set([item("hook", "ready")])
        await companion.setCapabilities(.init(messagePhotos: true, messageIds: true))
        let model = ObjectsModel(companion: companion, defaults: defaults)
        await model.refresh()
        // The first try's reply never arrives; the second finds a step running, so the note is saved for later.
        await companion.failNextCorrections([ControlClientError.unavailable,
            ControlRemoteError(code: "conflict", message: "Wait until the current step finishes.")])
        let lost = await model.perform(.correct, on: "hook", note: "Thicker walls")
        XCTAssertFalse(lost)
        let saved = await model.perform(.correct, on: "hook", note: "Thicker walls")
        XCTAssertTrue(saved)
        // The saved note goes out at the next look at the project, as it does when its step ends.
        await model.refresh()
        for _ in 0..<200 where await companion.messageIds.count < 3 { try await Task.sleep(for: .milliseconds(10)) }
        let ids = await companion.messageIds
        XCTAssertEqual(ids.count, 3, "the lost try, the refused try and the saved note's own send")
        XCTAssertEqual(Set(ids).count, 1, "one note, one id")
        // The same words written again after that are a new note.
        await companion.set([item("hook", "ready")])
        await model.refresh()
        let again = await model.perform(.correct, on: "hook", note: "Thicker walls")
        XCTAssertTrue(again)
        let later = await companion.messageIds
        XCTAssertEqual(later.count, 4)
        XCTAssertNotEqual(later[3], ids[0])
    }

    /// Train #499 review, F8: the id was made from the words alone, before "See the photos I added." stood in for
    /// none, so two photo-only notes shared an id and the second one's photos would never attach.
    func testTwoPhotoOnlyNotesAreTwoNotes() async throws {
        let suite = "counterpart-note-photos-\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let companion = FakeObjects()
        await companion.set([item("hook", "ready")])
        await companion.setCapabilities(.init(messagePhotos: true, messageIds: true))
        let model = ObjectsModel(companion: companion, defaults: defaults)
        await model.refresh()
        // Neither reply arrives, so neither attempt is settled.
        await companion.failNextCorrections([ControlClientError.unavailable, ControlClientError.unavailable, ControlClientError.unavailable])
        _ = await model.perform(.correct, on: "hook", photos: [URL(fileURLWithPath: "/tmp/side.jpg")])
        _ = await model.perform(.correct, on: "hook", photos: [URL(fileURLWithPath: "/tmp/side.jpg")])
        _ = await model.perform(.correct, on: "hook", photos: [URL(fileURLWithPath: "/tmp/underside.jpg")])
        let ids = await companion.messageIds
        XCTAssertEqual(ids.count, 3)
        XCTAssertEqual(ids[0], ids[1], "the same photo again is the same note")
        XCTAssertNotEqual(ids[1], ids[2], "another photo is another note")
    }

    func testACompanionFromBeforeNoteIdsIsSentWhatItAlwaysWas() async throws {
        let suite = "counterpart-note-old-\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let companion = FakeObjects()
        await companion.set([item("hook", "ready")])
        await companion.setCapabilities(.init(messagePhotos: true))
        let model = ObjectsModel(companion: companion, defaults: defaults)
        await model.refresh()
        let sent = await model.perform(.correct, on: "hook", note: "A chamfer")
        XCTAssertTrue(sent)
        let ids = await companion.messageIds
        XCTAssertEqual(ids, [])
        let calls = await companion.calls
        XCTAssertEqual(calls.filter { $0 == "correct:A chamfer" }.count, 1)
    }

    func testRetryOfASavedMessageDoesNotSelectLaterUploadedPhotos() async throws {
        let suite = "counterpart-saved-retry-\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let companion = FakeObjects()
        let held = item("saved", "ready", [
            "photos": ["a.jpg", "b.jpg"], "pendingPhotos": ["b.jpg"],
            "pendingFollowup": "DONE", "pendingMessageId": "message-a",
            "messages": [["id": "message-a", "text": "DONE", "atMs": 1, "photos": ["a.jpg"]]]
        ])
        await companion.set([held])
        await companion.setCapabilities(.init(messagePhotos: true))
        let model = ObjectsModel(companion: companion, defaults: defaults)
        await model.refresh()
        let retried = await model.perform(.correct, on: "saved", note: " DONE ")
        XCTAssertTrue(retried)
        let retryRequests = await companion.correctionPhotoNames
        XCTAssertEqual(retryRequests.count, 1)
        XCTAssertNil(retryRequests[0], "Omit photoNames so the companion retains A's own evidence instead of claiming pending B")
        // A genuinely new message still explicitly claims the pending photo.
        await companion.set([held])
        await model.refresh()
        let changed = await model.perform(.correct, on: "saved", note: "Use the new photo for this change")
        XCTAssertTrue(changed)
        let allRequests = await companion.correctionPhotoNames
        XCTAssertEqual(allRequests.last!, ["b.jpg"])
    }

    func testRenameUsesItsOwnCapabilityAndKeepsTheRequest() async {
        let companion = FakeObjects()
        await companion.set([item("rename", "ready", ["instructions": "A mount for the pole"])])
        await companion.setCapabilities(.init(projectSettings: true, projectRename: true))
        let model = ObjectsModel(companion: companion)
        await model.refresh()
        let renamed = await model.rename("rename", title: "Studio mic mount")
        XCTAssertTrue(renamed)
        XCTAssertEqual(model.objects.first?.title, "Studio mic mount")
        XCTAssertEqual(model.objects.first?.instructions, "A mount for the pole")
        XCTAssertEqual(model.objects.first?.state, .ready)
        let older = ObjectsModel(companion: companion)
        let refused = await older.rename("rename", title: "Should wait for capability")
        XCTAssertFalse(refused)
    }

    func testResumeConfirmationCanBeAnsweredWhileControlWaits() async {
        let companion = FakeObjects()
        let question: [String: Any] = ["id":"q1", "message":"Resume this job?", "expiresAtMs":Date().timeIntervalSince1970 * 1000 + 60_000,
            "supported":true, "fields":[["name":"confirmed", "title":"Confirm", "required":true]]]
        await companion.set([item("a", "printing", ["printConfirmation":question])])
        let model = ObjectsModel(companion:companion)
        await model.refresh()
        let control = Task { await model.control("a", .resume) }
        for _ in 0..<100 {
            if await companion.calls.contains("control-waiting") { break }
            try? await Task.sleep(nanoseconds: 1_000_000)
        }
        XCTAssertTrue(model.working.contains("a"))
        let accepted = await model.answerPrintConfirmation("a", confirmationId:"q1", answer:.init(action:.accept, content:["confirmed":.bool(true)]))
        XCTAssertTrue(accepted, "the confirmation must not deadlock behind the control awaiting it")
        XCTAssertTrue(model.working.contains("a"), "answering must not release the original control's busy state")
        await companion.finishControl()
        let resumed = await control.value
        XCTAssertTrue(resumed)
        XCTAssertFalse(model.working.contains("a"))
    }

    func testConfirmationRejectsStaleAndIncompleteAnswers() async {
        let companion = FakeObjects()
        var question: [String: Any] = ["id":"q1", "message":"Check the actual printer.", "expiresAtMs":Date().timeIntervalSince1970 * 1000 + 60_000,
            "supported":true, "fields":[["name":"spool_loaded", "title":"The spool is loaded", "required":true]]]
        await companion.set([item("a", "printing", ["printConfirmation":question])])
        let model = ObjectsModel(companion:companion)
        await model.refresh()
        let incomplete = await model.answerPrintConfirmation("a", confirmationId:"q1", answer:.init(action:.accept))
        XCTAssertFalse(incomplete)
        question["id"] = "q2"
        await companion.set([item("a", "printing", ["printConfirmation":question])])
        await model.refresh()
        let stale = await model.answerPrintConfirmation("a", confirmationId:"q1", answer:.init(action:.accept, content:["spool_loaded":.bool(true)]))
        XCTAssertFalse(stale)
        let before = await companion.calls
        XCTAssertFalse(before.contains { $0.hasPrefix("confirmation:") })
        let accepted = await model.answerPrintConfirmation("a", confirmationId:"q2", answer:.init(action:.accept, content:["spool_loaded":.bool(true)]))
        XCTAssertTrue(accepted)
        let calls = await companion.calls
        XCTAssertEqual(calls.last, "confirmation:q2:accept")
        let answer = await companion.confirmationAnswer
        XCTAssertEqual(answer?.content, ["spool_loaded":.bool(true)])
        XCTAssertNil(model.selected?.printConfirmation)
    }

    func testATypedAnswerGoesThroughTheSharedChecks() async {
        let companion = FakeObjects()
        let question: [String: Any] = ["id":"q1", "message":"Set the bed temperature.", "expiresAtMs":Date().timeIntervalSince1970 * 1000 + 60_000,
                                       "supported":true, "fields":[["name":"temp", "title":"Bed temperature", "type":"integer", "minimum":40, "maximum":110, "required":true]]]
        await companion.set([item("a", "printing", ["printConfirmation":question])])
        let model = ObjectsModel(companion:companion)
        await model.refresh()
        let outOfRange = await model.answerPrintConfirmation("a", confirmationId:"q1", answer:.init(action:.accept, content:["temp":.number(120)]))
        XCTAssertFalse(outOfRange)
        let accepted = await model.answerPrintConfirmation("a", confirmationId:"q1", answer:.init(action:.accept, content:["temp":.number(60)]))
        XCTAssertTrue(accepted)
        let answer = await companion.confirmationAnswer
        XCTAssertEqual(answer?.content, ["temp":.number(60)])
    }

    func testUnsupportedAndExpiredConfirmationCanBeCanceledButNotAccepted() async {
        let companion = FakeObjects()
        await companion.set([item("a", "printing", ["printConfirmation":["id":"q", "message":"Unknown form", "expiresAtMs":1, "supported":false, "fields":[]]])])
        let model = ObjectsModel(companion:companion)
        await model.refresh()
        let accepted = await model.answerPrintConfirmation("a", confirmationId:"q", answer:.init(action:.accept, content:[:]))
        XCTAssertFalse(accepted)
        let canceled = await model.answerPrintConfirmation("a", confirmationId:"q", answer:.init(action:.cancel))
        XCTAssertTrue(canceled)
        let calls = await companion.calls
        XCTAssertEqual(calls.last, "confirmation:q:cancel")
    }

    func testUnchangedReadsKeepFreshnessWithoutRepublishingTheWindow() async {
        let companion = FakeObjects()
        await companion.enableDiscovery()
        await companion.set([item("a","ready")])
        var now = Date()
        let model = ObjectsModel(companion: companion, now: { now })
        await model.refresh()
        var changes = 0
        let subscription = model.objectWillChange.sink { changes += 1 }
        defer { subscription.cancel() }
        now.addTimeInterval(31)
        await model.refresh()
        XCTAssertEqual(changes, 0)
        XCTAssertEqual(model.heardAt, now)
        await companion.set([item("a","printing")])
        await model.refresh()
        XCTAssertEqual(changes, 1)
    }

    func testReadsQuicklyOnlyWhileSomethingIsBusy() async {
        let companion = FakeObjects()
        await companion.set([item("a", "ready"), item("b", "printed")])
        let model = ObjectsModel(companion:companion)
        let idle = await model.refresh()
        XCTAssertEqual(idle, ObjectsModel.idleDelay)
        XCTAssertEqual(model.availability, .ready)
        XCTAssertEqual(model.selection, "a", "the newest object is shown first")
        await companion.set([item("c", "touching-up"), item("a", "ready")])
        let busy = await model.refresh()
        XCTAssertEqual(busy, 3)
        XCTAssertEqual(model.selection, "a", "a new object doesn't take over the page")
    }

    func testObjectsNotSetUpReadsAsOneStateNotAnError() async {
        let companion = FakeObjects()
        await companion.failList(with:ControlRemoteError(code:"unavailable", message:"The requested capability is unavailable"))
        let model = ObjectsModel(companion:companion)
        await model.refresh()
        XCTAssertEqual(model.availability, .notSetUp)
        // A companion from before objects refuses the method itself; it answered, so it is running.
        await companion.failList(with:ControlRemoteError(code:"invalid-request", message:"Invalid local control request"))
        for _ in 0..<3 { await model.refresh() }
        XCTAssertEqual(model.availability, .notSetUp)
    }

    func testAMissingCompanionIsReportedOnlyAfterAFewTries() async {
        let companion = FakeObjects()
        await companion.set([item("a", "ready")])
        let model = ObjectsModel(companion:companion)
        await model.refresh()
        await companion.failList(with:ControlClientError.unavailable)
        await model.refresh(); await model.refresh()
        XCTAssertEqual(model.availability, .ready, "a restart shouldn't flash an error")
        XCTAssertEqual(model.objects.count, 1)
        await model.refresh()
        XCTAssertEqual(model.availability, .notRunning)
        // Board X100: what was shown stays, with one line saying the companion isn't answering and since when.
        XCTAssertEqual(model.objects.map(\.id), ["a"], "the project already shown is kept")
        XCTAssertNotNil(model.heardAt)
        XCTAssertTrue(model.notAnsweringLine?.hasPrefix("Counterpart’s background service isn’t answering, so Print waits. This is what it showed at") == true,
                      model.notAnsweringLine ?? "no line")
        await companion.failList(with: nil)
        await model.refresh()
        XCTAssertEqual(model.availability, .ready)
        XCTAssertNil(model.notAnsweringLine, "it answered, so the line goes")
    }

    func testAnUncertainPrintIsSentWithCheckedAndTheResultShowsAtOnce() async {
        let companion = FakeObjects()
        await companion.set([item("a", "failed", ["print": ["bundleId": "b", "uncertain": true]])])
        let model = ObjectsModel(companion:companion)
        await model.refresh()
        XCTAssertEqual(model.selected?.words.actions.first, .printChecked)
        let sent = await model.perform(.printChecked, on:"a")
        XCTAssertTrue(sent)
        XCTAssertEqual(model.selected?.state, .printing)
        XCTAssertTrue(model.working.isEmpty)
        let calls = await companion.calls
        XCTAssertEqual(calls.last, "print:true")
    }

    func testCorrectionsAreTrimmedAndRefusalsSayOneSentence() async {
        let companion = FakeObjects()
        await companion.set([item("a", "ready")])
        let model = ObjectsModel(companion:companion)
        await model.refresh()
        await model.perform(.correct, on:"a", note:"  the clip is missing \n")
        let calls = await companion.calls
        XCTAssertEqual(calls.last, "correct:the clip is missing")
        await companion.failActions(with:ControlRemoteError(code:"conflict", message:"The requested operation conflicts with current state"))
        let refused = await model.perform(.print, on:"a")
        XCTAssertFalse(refused)
        XCTAssertEqual(model.problem, .init(id:"a", text:"That can't be done right now."), "an older Mac's generic refusal")
        await companion.failActions(with:ControlRemoteError(code:"conflict", message:"There is no model to print yet."))
        _ = await model.perform(.print, on:"a")
        XCTAssertEqual(model.problem, .init(id:"a", text:"There is no model to print yet."), "the Mac's own plain sentence")
        let after = await companion.calls
        XCTAssertEqual(after.last, "list", "a refusal reads the object again to show where it is now")
    }

    func testLimitStopsKeepTheirWordsAndRetryWithProjectsPresent() async throws {
        var root = URL(fileURLWithPath: #filePath)
        for _ in 0..<4 { root.deleteLastPathComponent() }
        let data = try Data(contentsOf: root.appendingPathComponent("packages/CounterpartKit/Tests/CounterpartKitTests/Fixtures/capped-projects.json"))
        let rows = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [[String: Any]])
        let companion = FakeObjects()
        for row in rows where (row["name"] as? String)?.hasPrefix("limit-") == true {
            let stopped = try XCTUnwrap(row["expected"] as? [String: Any])
            await companion.set([item("other", "ready"), stopped])
            let model = ObjectsModel(companion: companion)
            await model.refresh()
            let project = try XCTUnwrap(model.objects.first { $0.id == (stopped["id"] as? String) })
            XCTAssertEqual(ProjectWords(project).status, project.failure)
            XCTAssertTrue(ProjectWords(project).actions.contains(.retry))
            let retried = await model.perform(.retry, on: project.id)
            XCTAssertTrue(retried)
            let calls = await companion.calls
            XCTAssertEqual(calls.last, "start")
        }
    }

    func testAFailedTouchUpStartsAgain() async {
        let companion = FakeObjects()
        await companion.set([item("b", "failed", ["failure": "The design engine stopped. Try again.", "current": NSNull()])])
        let model = ObjectsModel(companion:companion)
        await model.refresh()
        let started = await model.perform(.retry, on:"b")
        XCTAssertTrue(started)
        let calls = await companion.calls
        XCTAssertEqual(calls.last, "start")
    }

    func testPollingFollowsTheWindow() async {
        let model = ObjectsModel(companion:FakeObjects())
        model.setVisible(true)
        XCTAssertTrue(model.isPolling)
        model.setVisible(false)
        XCTAssertFalse(model.isPolling)
        model.wake()
        XCTAssertFalse(model.isPolling, "focusing a closed window doesn't start reading")
    }

    func testAnASCIIOrBinarySTLStandsUprightInMetres() throws {
        // A 100 mm box, Z-up in millimetres as slicers write it.
        let s: Float = 50, v: [SIMD3<Float>] = [[-s,-s,-s],[s,-s,-s],[s,s,-s],[-s,s,-s],[-s,-s,s],[s,-s,s],[s,s,s],[-s,s,s]]
        let faces = [(0,2,1),(0,3,2),(4,5,6),(4,6,7),(0,1,5),(0,5,4),(2,3,7),(2,7,6),(1,2,6),(1,6,5),(0,4,7),(0,7,3)]
        var ascii = "solid cube\n"
        for (a, b, c) in faces {
            ascii += "facet normal 0 0 0\nouter loop\n"
            for i in [a, b, c] { ascii += "vertex \(v[i].x) \(v[i].y) \(v[i].z + 50)\n" }
            ascii += "endloop\nendfacet\n"
        }
        let fromText = try XCTUnwrap(ModelMesh.stl(Data((ascii + "endsolid cube\n").utf8)))
        XCTAssertEqual(fromText.triangleCount, 12)
        XCTAssertEqual(fromText.bounds.min.y, 0, accuracy: 1e-6, "Z-up 0…100 mm becomes Y-up 0…0.1 m")
        XCTAssertEqual(fromText.bounds.max.y, 0.1, accuracy: 1e-6)
        var binary = Data(count: 80)
        binary.append(contentsOf: withUnsafeBytes(of: UInt32(faces.count).littleEndian, Array.init))
        for (a, b, c) in faces {
            let values: [Float] = [0, 0, 0] + [v[a], v[b], v[c]].flatMap { [$0.x, $0.y, $0.z + 50] }
            for value in values {
                binary.append(contentsOf: withUnsafeBytes(of: value.bitPattern.littleEndian, Array.init))
            }
            binary.append(contentsOf: [0, 0])
        }
        let fromBinary = try XCTUnwrap(ModelMesh.stl(binary))
        XCTAssertEqual(fromBinary.positions, fromText.positions, "both encodings read the same triangles")
        XCTAssertNil(ModelMesh.stl(Data("not a model".utf8)))
        XCTAssertNil(ModelMesh.stl(binary.dropLast(10)), "a truncated binary file is refused, not half drawn")
    }

    func testNativePreviewKeepsEveryVertexNormalAndRenderedPixel() async throws {
        // A non-coplanar corner makes incorrect strides, normals or index winding visible.
        let positions: [SIMD3<Float>] = [[0,0,0],[0.1,0,0],[0,0.1,0], [0,0,0],[0,0.1,0],[0,0,0.1]]
        let normals: [SIMD3<Float>] = [[0,0,1],[0,0,1],[0,0,1], [1,0,0],[1,0,0],[1,0,0]]
        let mesh = ModelMesh(positions: positions, normals: normals)
        let loaded = await mesh.resource()
        let resource = try XCTUnwrap(loaded)
        let buffers = try XCTUnwrap(resource.lowLevelMesh)
        buffers.withUnsafeBytes(bufferIndex: 0) { bytes in
            let values = bytes.bindMemory(to: Float.self)
            for i in positions.indices {
                XCTAssertEqual(Array(values[(i * 6)..<(i * 6 + 6)]), [positions[i].x, positions[i].y, positions[i].z, normals[i].x, normals[i].y, normals[i].z])
            }
        }
        buffers.withUnsafeIndices { bytes in
            XCTAssertEqual(Array(bytes.bindMemory(to: UInt32.self).prefix(positions.count)), Array(0..<UInt32(positions.count)))
        }
        var descriptor = MeshDescriptor()
        descriptor.positions = MeshBuffers.Positions(positions)
        descriptor.normals = MeshBuffers.Normals(normals)
        descriptor.primitives = .triangles(Array(0..<UInt32(positions.count)))
        let previous = try await MeshResource(from: [descriptor])
        var material = PhysicallyBasedMaterial()
        material.baseColor = .init(tint: .gray)
        material.faceCulling = .none
        let expected = await ModelPoster.image(key: "preview-descriptor", model: ModelEntity(mesh: previous, materials: [material]), yaw: 0.6, pitch: -0.35, fit: 0.15)
        let actual = await ModelPoster.image(key: "preview-native", model: ModelEntity(mesh: resource, materials: [material]), yaw: 0.6, pitch: -0.35, fit: 0.15)
        let oldBytes = try XCTUnwrap(expected?.dataProvider?.data) as Data
        let newBytes = try XCTUnwrap(actual?.dataProvider?.data) as Data
        XCTAssertEqual(oldBytes.count, newBytes.count)
        XCTAssertGreaterThan(stride(from: 3, to: newBytes.count, by: 4).filter { newBytes[$0] > 240 }.count, 100)
        XCTAssertLessThanOrEqual(zip(oldBytes, newBytes).map { abs(Int($0) - Int($1)) }.max() ?? 0, 1, "Only GPU channel rounding may differ; keep geometry, lighting and transparency")
    }

    func testSingleSpoolCarriesItsIdentityFromPreviewToPrintWithProjectsPresent() async throws {
        let companion = FakeObjects()
        await companion.set([item("clip", "ready"), item("other", "ready")])
        let model = ObjectsModel(companion:companion)
        await model.refresh()
        let clip = try XCTUnwrap(model.objects.first { $0.id == "clip" })
        var root = URL(fileURLWithPath: #filePath)
        for _ in 0..<4 { root.deleteLastPathComponent() }
        let file = try Data(contentsOf: root.appendingPathComponent("packages/contracts/fixtures/single-spool-print.json"))
        let source = try OneRequestSocket(reply: XCTUnwrap(JSONSerialization.jsonObject(with:file) as? [String:Any]))
        let trays = try await ControlClient(socketPath:source.path).filaments(clip.id).filaments
        XCTAssertEqual(trays.first { $0.suggested == true }?.suggestion, "A1 · Black PLA is feeding the printer now.")
        let teal = try XCTUnwrap(trays.first { $0.slot == 2 })
        let preview = try OneRequestSocket(reply:["destinationId":"p1s","quality":"standard","strength":"standard","seconds":48,"spoolNote":"Printing from A3."])
        let estimate = try await ControlClient(socketPath:preview.path).estimate(clip.id, destinationId:"p1s", quality:.standard, strength:.standard, colour:.tray(teal))
        XCTAssertEqual(estimate.spoolNote, "Printing from A3.")
        let send = try OneRequestSocket(reply:["object":item(clip.id,"printing")])
        _ = try await ControlClient(socketPath:send.path).printObject(clip.id, checked:false, settings:PrintSettings(colour:.tray(teal)))
        for socket in [preview,send] {
            let parameters = try XCTUnwrap(socket.request?["params"] as? [String:Any])
            let spool = try XCTUnwrap(parameters["filament"] as? [String:Any])
            XCTAssertEqual(spool["slot"] as? Int, 2)
            XCTAssertEqual(spool["filamentId"] as? String, "GFG01")
            XCTAssertNil(parameters["colour"])
        }
    }

    func testChooseModelWithProjectsPresent() async throws {
        let projects = FakeObjects()
        await projects.set([item("clip", "ready"), item("other", "ready")])
        let objects = ObjectsModel(companion: projects)
        await objects.refresh()
        let companion = FakeCompanion()
        let model = ModelAccessModel(companion: companion)
        await model.refresh()
        let picker = ModelLoginPicker(model: model, other: .constant(false))
        let view = NSHostingView(rootView: VStack {
            ForEach(objects.objects, id: \.id) { Text($0.id) }
            picker
        })
        let panel = NSPanel(contentRect: NSRect(x: -20000, y: -20000, width: 540, height: 300),
                            styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        panel.ignoresMouseEvents = true
        panel.alphaValue = 0
        panel.isReleasedWhenClosed = false
        panel.contentView = view
        panel.orderBack(nil)
        defer { panel.contentView = nil; panel.close() }
        XCTAssertEqual(objects.objects.count, 2)
        XCTAssertEqual(model.loginMenu.map(\.label), ["Automatic", "Codex · GPT-6.3 Astra",
            "Antigravity · Gemini 4 Neon", "Claude Code · Opus 5.5"])
        // SwiftUI draws the picker directly. Exercise the same binding as Settings
        // without opening a system menu or moving focus to the test window.
        for (selection, label) in [("antigravity-cli", "Antigravity · Gemini 4 Neon"),
                                   ("automatic", "Automatic · GPT-6.3 Astra")] {
            picker.selection.wrappedValue = selection
            for _ in 0..<50 where model.loginSelection != selection { try await Task.sleep(for: .milliseconds(20)) }
            XCTAssertEqual(picker.selection.wrappedValue, selection)
            XCTAssertEqual(model.loginMenu.first { $0.kind == picker.selection.wrappedValue }?.label, label)
            await Task.yield()
            view.layoutSubtreeIfNeeded()
            XCTAssertGreaterThan(view.fittingSize.height, 0)
        }
        let submitted = await companion.submitted
        XCTAssertEqual(submitted, [.antigravityCLI, .automatic])
        XCTAssertEqual(model.loginMenu.first?.label, "Automatic · GPT-6.3 Astra")
    }

    func testMacPrintButtonSendsThePreviewedSpoolWithProjectsPresent() async throws {
        var root = URL(fileURLWithPath: #filePath)
        for _ in 0..<4 { root.deleteLastPathComponent() }
        let file = try Data(contentsOf: root.appendingPathComponent("packages/contracts/fixtures/single-spool-print.json"))
        var result = try XCTUnwrap(JSONSerialization.jsonObject(with:file) as? [String:Any])
        var trays = try XCTUnwrap(result["filaments"] as? [[String:Any]])
        var foreign = trays[0]
        foreign["destinationId"] = "another"
        foreign["filamentId"] = "OTHER"
        trays.insert(foreign, at: 0)
        result["filaments"] = trays
        try await checkPreviewAndPrint(result: result, multi: false)
    }

    func testMacReopensTheSavedSliceAndIgnoresALateRunningReplyAfterManualSlice() async throws {
        var root = URL(fileURLWithPath: #filePath)
        for _ in 0..<4 { root.deleteLastPathComponent() }
        let file = try Data(contentsOf: root.appendingPathComponent("packages/contracts/fixtures/single-spool-print.json"))
        let result = try XCTUnwrap(JSONSerialization.jsonObject(with: file) as? [String: Any])
        for reply in [FakeObjects.Cache.hit, .lateRunning] {
            try await checkPreviewAndPrint(result: result, multi: false, design: "current", estimated: "current", cache: reply)
        }
    }

    func testMacPrintButtonSendsBothColoursInModelOrderWithProjectsPresent() async throws {
        let result: [String: Any] = [
            "filaments": [
                ["index": 1, "name": "Base", "colour": "#C9A26B", "slot": 2, "verdict": "same-colour"],
                ["index": 2, "name": "Letters and inscription", "colour": "#1A1A1A", "slot": 0, "verdict": "same-colour"]
            ],
            "trays": [
                ["destinationId": "p1s", "slot": 0, "label": "A1", "feed": "ams", "filamentId": "GFA00", "name": "Matte Charcoal Black PLA Basic", "material": "PLA", "colour": "#1A1A1A"],
                ["destinationId": "p1s", "slot": 2, "label": "A3", "feed": "ams", "filamentId": "GFA00", "name": "PLA Basic", "material": "PLA", "colour": "#C9A26B"]
            ],
            "modelVersion": "fixture-sign-v1"
        ]
        try await checkPreviewAndPrint(result: result, multi: true)
    }

    /// The companion's reply for a printer that can use an AMS spool and an external one in one print.
    private func mixedFeeds() throws -> [String: Any] {
        var root = URL(fileURLWithPath: #filePath)
        for _ in 0..<4 { root.deleteLastPathComponent() }
        let file = try Data(contentsOf: root.appendingPathComponent("packages/contracts/fixtures/mixed-feeds.json"))
        return try XCTUnwrap((JSONSerialization.jsonObject(with: file) as? [String: Any])?["colours"] as? [String: Any])
    }

    /// The loading note stands between the options and Print here, which still takes the click.
    func testMacPrintSendsSpoolsFromTwoFeedsWhenTheCompanionSaysItCan() async throws {
        try await checkPreviewAndPrint(result: mixedFeeds(), multi: true, expectedSlots: [0, 254])
    }

    /// The printer's one proposal is a spool loaded by hand: it is chosen already, and goes back with its note.
    func testMacPrintReturnsTheLoadingNoteOfTheOneProposedSpool() async throws {
        let spool: [String: Any] = ["destinationId": "p1s", "slot": 0, "label": "External", "feed": "external", "filamentId": "GFA00", "name": "Black PLA Basic",
                                    "material": "PLA", "colour": "#1A1A1A", "suggested": true, "manualFeedNote": "Load this spool by hand before you print."]
        try await checkPreviewAndPrint(result: ["filaments": [spool]], multi: false)
    }

    /// The same slice can be two designs': Print names the one its preview was of, also for a project whose page names none.
    func testMacPrintNamesTheDesignItsPreviewWasOf() async throws {
        let spool: [String: Any] = ["destinationId": "p1s", "slot": 0, "filamentId": "GFA00", "name": "Black PLA",
                                    "material": "PLA", "colour": "#1A1A1A", "suggested": true]
        try await checkPreviewAndPrint(result: ["filaments": [spool]], multi: false, design: "one", estimated: "one")
        try await checkPreviewAndPrint(result: ["filaments": [spool]], multi: false, estimated: "one")
    }

    /// A preview of another design than the page's is never shown as this one's, though its file is the same.
    func testMacPrintRefusesAnotherDesignsPreview() async throws {
        let spool: [String: Any] = ["destinationId": "p1s", "slot": 0, "filamentId": "GFA00", "name": "Black PLA",
                                    "material": "PLA", "colour": "#1A1A1A", "suggested": true]
        try await checkPreviewAndPrint(result: ["filaments": [spool]], multi: false, design: "one", estimated: "two")
        // Nor when the project comes back without its design's name: the open sheet stays on the one it knew.
        try await checkPreviewAndPrint(result: ["filaments": [spool]], multi: false, design: "one", estimated: "two", losesName: true)
        try await checkPreviewAndPrint(result: ["filaments": [spool]], multi: false, design: "one", estimated: "one", losesName: true)
    }

    /// A Done project whose last send the companion still names: Print does nothing until that is answered. Settled at the
    /// printer, the same click prints, and no answer is made up for it.
    func testMacPrintWaitsForTheNamedCheckOnADoneProject() async throws {
        let spool: [String: Any] = ["destinationId": "p1s", "slot": 0, "filamentId": "GFA00", "name": "Black PLA",
                                    "material": "PLA", "colour": "#1A1A1A", "suggested": true]
        try await checkPreviewAndPrint(result: ["filaments": [spool]], multi: false, check: String(repeating: "1", count: 64))
    }

    /// One answered check goes with its own Print, by the id the sheet showed, whatever the project names by then.
    func testTheAnsweredCheckIsSentAsItWasShown() async throws {
        let shown = String(repeating: "1", count: 64), next = String(repeating: "2", count: 64)
        let companion = FakeObjects()
        await companion.enableDiscovery()
        await companion.setCapabilities(.init(printSettings: true, defaultPrinter: true))
        await companion.set([item("clip", "confirmed", ["printCheckId": next])])
        let model = ObjectsModel(companion: companion)
        await model.refresh()
        XCTAssertEqual(model.objects.first?.printCheckId, next)
        let send = try OneRequestSocket(reply: ["object": item("clip", "printing")])
        await companion.spoolReplies(inventory: "", preview: "", send: send.path)
        let sent = await model.print("clip", checked: true, settings: PrintSettings(printCheckId: shown), filament: nil)
        XCTAssertTrue(sent)
        let parameters = try XCTUnwrap(send.request?["params"] as? [String: Any])
        XCTAssertEqual(parameters["checked"] as? Bool, true)
        XCTAssertEqual(parameters["printCheckId"] as? String, shown)
    }

    func testMacPrintWaitsForLateSettingsAndIgnoresPriorPrinterInventoryFailure() async throws {
        let spool: [String: Any] = ["destinationId": "p1s", "slot": 0, "filamentId": "GFA00", "name": "Black PLA",
                                    "material": "PLA", "colour": "#1A1A1A", "suggested": true]
        try await checkPreviewAndPrint(result: ["filaments": [spool]], multi: false, delayed: true)
    }

    func testMacPrintWaitsForLateSettingsAndIgnoresPriorPrinterMapping() async throws {
        let trays = [0, 2].map { ["destinationId": "p1s", "slot": $0, "filamentId": "id\($0)", "name": "PLA",
                                  "material": "PLA", "colour": "#123456"] as [String: Any] }
        let result: [String: Any] = ["trays": trays, "modelVersion": "fixture-sign-v1",
                                    "filaments": [["index": 1, "slot": 2], ["index": 2, "slot": 0]]]
        try await checkPreviewAndPrint(result: result, multi: true, delayed: true)
    }

    func testAllNineH3CDocksAreReachableAndKeepTheirOrderFromPreviewThroughPrint() async throws {
        let slots = Array((28...36).reversed())
        let trays: [[String: Any]] = slots.reversed().map { slot in
            ["destinationId": "h3c", "slot": slot,
             "label": "AMS-3H \(slot - 27) · " + (slot.isMultiple(of: 2) ? "0.6 mm High Flow" : "0.2 mm Standard"), "feed": "ams",
             "filamentId": "GFA00", "name": "PLA Basic", "material": "PLA", "colour": String(format: "#%06X", slot * 0x022211)]
        }
        let parts: [[String: Any]] = slots.enumerated().map { i, slot in
            ["index": i + 1, "name": "Independent project \(i + 1)", "colour": String(format: "#%06X", slot * 0x022211),
             "slot": slot, "verdict": "same-colour"]
        }
        try await checkPreviewAndPrint(result: ["trays": trays, "filaments": parts, "modelVersion": "fixture-sign-v1"],
                                       multi: true, destination: "h3c", expectedSlots: slots)
    }

    // MARK: - #912, David: "it only listed 4 slots of ams for the h3c even though it USED to list them all"

    /// Nine loaded docks, `free` of them usable, as the companion lists them; the last blocked one is only sensed.
    private func docks(free: Int, key: String) -> [String: Any] {
        let docks: [[String: Any]] = (0..<9).map { slot in
            ["destinationId": "h3c", "slot": slot, "label": "AMS-3H \(slot + 1)", "feed": "ams", "filamentId": "GFA00",
             "name": "PLA \(slot)", "material": "PLA", "colour": String(format: "#%06X", (slot + 1) * 0x0A1B1C)]
        }
        var blocked = docks[free...].map { $0.merging(["reason": "Its hotend hasn’t been verified."]) { $1 } }
        if !blocked.isEmpty { blocked[blocked.count - 1] = blocked[blocked.count - 1].filter { !["name", "material", "colour", "filamentId"].contains($0.key) } }
        return [key: Array(docks[..<free]), "unavailable": blocked]
    }

    func testFiveBlockedDocksAreListedAndTheChosenOneStillPrints() async throws {
        var single = docks(free: 4, key: "filaments")
        var spools = single["filaments"] as! [[String: Any]]
        spools[0]["suggested"] = true
        single["filaments"] = spools
        try await checkPreviewAndPrint(result: single, multi: false, destination: "h3c")
        let parts = docks(free: 4, key: "trays").merging(["modelVersion": "fixture-sign-v1", "filaments": [["index": 1, "slot": 2], ["index": 2, "slot": 0]]]) { $1 }
        try await checkPreviewAndPrint(result: parts, multi: true, destination: "h3c")
    }

    /// All blocked, a part whose suggested spool is blocked, a mapping the companion refuses, or two feeds it doesn't say
    /// can mix: the sheet asks for no preview, and Print does nothing.
    func testNothingIsPreviewedOrPrintedWhileASpoolIsUnresolved() async throws {
        let rows: [String: Any] = ["modelVersion": "v1", "filaments": [["index": 1, "slot": 0], ["index": 2, "slot": 6]]]
        // A companion that doesn't say `mixedFeeds`: one print feeds from one source, as before.
        var twoFeeds = docks(free: 9, key: "trays").merging(rows) { $1 }
        var trays = try XCTUnwrap(twoFeeds["trays"] as? [[String: Any]])
        trays[6]["feed"] = "external"
        twoFeeds["trays"] = trays
        let cases: [(String, [String: Any], Bool)] = [
            ("one color, all blocked", docks(free: 0, key: "filaments").merging(["problem": "No loaded spool can print this now."]) { $1 }, false),
            ("parts, all blocked", docks(free: 0, key: "trays").merging(rows) { $1 }, true),
            ("parts, one blocked", docks(free: 4, key: "trays").merging(rows) { $1 }, true),
            ("parts, each with a spool, refused", docks(free: 4, key: "trays").merging(["modelVersion": "v1", "problem": "No loaded spool suits the letters.",
                "filaments": [["index": 1, "slot": 0], ["index": 2, "slot": 2]]]) { $1 }, true),
            ("no named parts, all blocked", docks(free: 0, key: "trays").merging(["filaments": [[String: Any]]()]) { $1 }, true),
            ("parts, two feeds", twoFeeds, true)]
        // Every sheet at once, so they share the one wait below.
        var sheets: [(name: String, companion: FakeObjects, model: ObjectsModel, window: NSPanel, source: OneRequestSocket)] = []
        defer { for sheet in sheets { sheet.window.contentView = nil; sheet.window.close() } }
        for (name, result, multi) in cases {
            let companion = FakeObjects()
            await companion.set([item("clip", "ready", ["printerDestinationId": "h3c", "current": ["model": multi ? "current/model.3mf" : "current/model.stl", "renders": []]]),
                                 item("other", "ready")])
            await companion.enableDiscovery()
            await companion.setCapabilities(.init(printSettings: true, defaultPrinter: true))
            await companion.setPrinters([.init(id: "h3c", name: "Workshop", backend: "test", state: "ready", capabilities: .init(filaments: multi ? "ams" : "single"))])
            let model = ObjectsModel(companion: companion)
            await model.refresh()
            let clip = try XCTUnwrap(model.objects.first { $0.id == "clip" })
            let source = try OneRequestSocket(reply: result)
            await companion.spoolReplies(inventory: source.path, preview: "", send: "")
            let window = NSPanel(contentRect: NSRect(x: -20000, y: -20000, width: 720, height: 800), styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
            window.hidesOnDeactivate = false
            window.ignoresMouseEvents = true
            window.alphaValue = 0
            window.isReleasedWhenClosed = false
            window.contentView = NSHostingView(rootView: PrintSheet(opened: clip, model: model))
            window.orderBack(nil)
            sheets.append((name, companion, model, window, source))
        }
        for sheet in sheets {
            for _ in 0..<100 {
                if await sheet.companion.inventoryReady { break }
                try await Task.sleep(for: .milliseconds(20))
            }
            let read = await sheet.companion.inventoryReady
            XCTAssertTrue(read, sheet.name)
        }
        // Past the wait before a preview is asked for.
        try await Task.sleep(for: .milliseconds(900))
        for sheet in sheets {
            let host = try XCTUnwrap(sheet.window.contentView)
            host.layoutSubtreeIfNeeded()
            let point = host.convert(NSPoint(x: host.bounds.maxX - 96, y: host.isFlipped ? host.bounds.maxY - 44 : 44), to: nil)
            for kind in [NSEvent.EventType.leftMouseDown, .leftMouseUp] {
                sheet.window.sendEvent(try XCTUnwrap(NSEvent.mouseEvent(with: kind, location: point, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
                                                                        windowNumber: sheet.window.windowNumber, context: nil, eventNumber: 1, clickCount: 1, pressure: 1)))
                await Task.yield()
            }
        }
        try await Task.sleep(for: .milliseconds(200))
        for sheet in sheets {
            let previewed = await sheet.companion.previewReady, sends = await sheet.companion.sends
            XCTAssertFalse(previewed, sheet.name)
            XCTAssertEqual(sends, 0, sheet.name)
            XCTAssertEqual(sheet.model.objects.first { $0.id == "clip" }?.state, .ready, sheet.name)
        }
    }

    func testProjectSettingsOfferOnlyUsableSpoolsAndSayWhenThereAreNone() async throws {
        for free in [4, 0] {
            let companion = FakeObjects()
            await companion.set([item("hook", "ready", ["printerDestinationId": "h3c"])])
            await companion.enableDiscovery()
            await companion.setPrinters([.init(id: "h3c", name: "Workshop", backend: "test", state: "ready")])
            let source = try OneRequestSocket(reply: docks(free: free, key: "filaments"))
            await companion.spoolReplies(inventory: source.path, preview: "", send: "")
            let context = try await ObjectsModel(companion: companion).projectSettingsContext("hook")
            XCTAssertEqual(context.colours.count, free == 0 ? 0 : free + 1, "the suggested spool, and each usable one")
            XCTAssertEqual(context.filamentProblem, free == 0 ? "None of the loaded spools can be used now." : nil)
        }
    }

    private func checkPreviewAndPrint(result: [String: Any], multi: Bool, delayed: Bool = false,
                                      destination: String = "p1s", expectedSlots: [Int] = [2, 0],
                                      design: String? = nil, estimated: String? = nil, losesName: Bool = false, check: String? = nil,
                                      cache: FakeObjects.Cache = .miss) async throws {
        let companion = FakeObjects()
        // `design` is the page's (`current.designId`), `estimated` the preview's; an older companion says neither.
        let refused = design != nil && estimated != nil && design != estimated
        var current: [String: Any] = ["model": multi ? "current/model.3mf" : "current/model.stl", "renders": [] as [String]]
        current["designId"] = design
        let state = check == nil ? "ready" : "confirmed"
        func page(_ current: [String: Any], check: String? = nil) -> [[String: Any]] {
            var fields: [String: Any] = ["printerDestinationId": delayed ? "prior" : destination, "current": current]
            fields["printCheckId"] = check
            return [item("clip", state, fields), item("other", "ready")]
        }
        await companion.set(page(current, check: check))
        await companion.enableDiscovery()
        var capabilities = PrinterCapabilities(filaments: "ams")
        if destination == "h3c" { capabilities.plateLayout = true; capabilities.plateFilamentLimit = 9 }
        var printers = [PrinterDestination(id:destination, name:"Workshop", backend:"test", state:"ready", capabilities: capabilities)]
        if delayed {
            printers.append(.init(id:"prior", name:"Old", backend:"test", state:"ready"))
            await companion.delayFirstInventory()
        } else { await companion.setCapabilities(.init(printSettings:true, defaultPrinter:true)) }
        await companion.setPrinters(printers)
        var clock = Date()
        let model = ObjectsModel(companion:companion, now: { clock })
        await model.refresh()
        let clip = try XCTUnwrap(model.objects.first { $0.id == "clip" })
        if losesName {
            await companion.set(page(current.filter { $0.key != "designId" }))
            await model.refresh()
            XCTAssertEqual(clip.current?.designId, design)
            XCTAssertNil(model.objects.first { $0.id == clip.id }?.current?.designId)
        }
        let source = try OneRequestSocket(reply: result)
        let digest = String(repeating:"a", count:64)
        let pictures: [String: Any] = ["sha256":digest, "views":try previewViews()]
        var slice: [String: Any] = ["destinationId":destination,"quality":"standard","strength":"standard","seconds":48,
            "sliceSha256":digest, "preview":pictures]
        slice["designId"] = estimated
        await companion.cacheResponse(cache)
        let preview = try OneRequestSocket(reply: cache == .hit ? ["status": "hit", "estimate": slice] : slice)
        // One that is never asked would wait for its request for good.
        let send: OneRequestSocket? = refused ? nil : try OneRequestSocket(reply:["object":item(clip.id,"printing")])
        await companion.spoolReplies(inventory:source.path, preview:preview.path, send:send?.path ?? "")
        let host = NSHostingView(rootView: PrintSheet(opened:clip, model:model))
        let window = NSPanel(contentRect:NSRect(x:-20000,y:-20000,width:720,height:800), styleMask:[.borderless,.nonactivatingPanel], backing:.buffered, defer:false)
        window.hidesOnDeactivate = false
        // Host the real sheet without stealing focus or ever delivering an event to another window.
        window.ignoresMouseEvents = true
        window.alphaValue = 0
        window.isReleasedWhenClosed = false
        window.contentView = host
        window.orderBack(nil)
        defer { window.contentView = nil; window.close() }
        if delayed {
            for _ in 0..<60 {
                if await companion.inventoryWaiting { break }
                try await Task.sleep(for: .milliseconds(20))
            }
            let waiting = await companion.inventoryWaiting
            XCTAssertTrue(waiting)
            await model.selectPrinter(clip.id, destinationId: destination)
            for _ in 0..<60 {
                if await companion.inventoryReady { break }
                try await Task.sleep(for: .milliseconds(20))
            }
            let inventory = await companion.inventoryReady
            XCTAssertTrue(inventory)
            try await Task.sleep(for: .milliseconds(80))
            let early = await companion.previewReady
            XCTAssertFalse(early)
            clock.addTimeInterval(ObjectsModel.extrasDelay)
            await companion.setCapabilities(.init(printSettings: true))
            await model.refresh()
        }
        for _ in 0..<60 {
            if await companion.inventoryReady { break }
            try await Task.sleep(for: .milliseconds(20))
        }
        let inventoryLoaded = await companion.inventoryReady
        XCTAssertTrue(inventoryLoaded)
        // Opening the Print sheet MUST NOT auto-slice (zero objects.estimate requests until user clicks Slice to Print).
        try await Task.sleep(for: .milliseconds(120))
        let autoSliced = await companion.sliceRequests
        XCTAssertEqual(autoSliced, 0, "opening the Print sheet never auto-slices")
        host.layoutSubtreeIfNeeded()
        // The sheet is a fixed 720 points wide. Press its trailing button in this test window only.
        func pressPrimary() async throws {
            // "Checking…" is narrower than "Print on Workshop".
            let point = host.convert(NSPoint(x:host.bounds.maxX - 67, y:host.isFlipped ? host.bounds.maxY - 44 : 44), to:nil)
            for kind in [NSEvent.EventType.leftMouseDown,.leftMouseUp] {
                let event = try XCTUnwrap(NSEvent.mouseEvent(with:kind,location:point,modifierFlags:[],timestamp:ProcessInfo.processInfo.systemUptime,windowNumber:window.windowNumber,context:nil,eventNumber:1,clickCount:1,pressure:1))
                window.sendEvent(event)
                await Task.yield()
            }
        }
        // A verified hit needs no first click. A slow lookup can overlap a manual slice.
        if cache == .lateRunning {
            let waiting = await companion.cacheWaiting
            XCTAssertTrue(waiting)
        }
        if cache != .hit { try await pressPrimary() }
        for _ in 0..<100 {
            if await companion.previewReady { break }
            try await Task.sleep(for:.milliseconds(50))
        }
        let asked = await companion.previewReady
        XCTAssertTrue(asked)
        if delayed {
            await companion.finishInventory()
            try await Task.sleep(for: .milliseconds(100))
        }
        // Let the slice response settle and switch the primary button to "Print on ...".
        try await Task.sleep(for: .milliseconds(120))
        await Task.yield()
        host.layoutSubtreeIfNeeded()
        let blocked = !(result["unavailable"] as? [Any] ?? []).isEmpty
        if multi || blocked {
            // Wait for the preview and the measured height of the choices to settle.
            // A working Print button alone didn't catch a clipped second spool.
            func choices(in view: NSView) -> NSScrollView? {
                var matches: [NSScrollView] = []
                func collect(_ current: NSView) {
                    if let scroll = current as? NSScrollView,
                       scroll.convert(scroll.bounds, to: host).midX > host.bounds.midX {
                        matches.append(scroll)
                    }
                    for child in current.subviews { collect(child) }
                }
                collect(view)
                // Ignore the horizontal spool strip (short single-row height) when looking for the vertical list.
                return matches.last(where: { $0.contentSize.height >= 90 }) ?? matches.last
            }
            func choicesReachable() -> Bool {
                host.layoutSubtreeIfNeeded()
                guard let scroll = choices(in: host), let rows = scroll.documentView else { return false }
                if expectedSlots.count > 2 || blocked {
                    // Blocked docks may just fit; whatever is listed last can be reached either way.
                    guard scroll.contentSize.height >= 100, blocked || rows.frame.height > scroll.contentSize.height else { return false }
                    if blocked { XCTAssertGreaterThan(rows.frame.height, 5 * 24, "all five blocked docks are listed") }
                    let end = NSRect(x: rows.bounds.midX, y: rows.isFlipped ? rows.bounds.maxY - 1 : rows.bounds.minY,
                                     width: 1, height: 1)
                    rows.scrollToVisible(end)
                    return rows.visibleRect.intersects(end)
                }
                return rows.frame.height > 0 && rows.frame.height <= scroll.contentSize.height + 1
            }
            for _ in 0..<40 {
                if choicesReachable() { break }
                try await Task.sleep(for: .milliseconds(50))
            }
            XCTAssertTrue(choicesReachable(), "Two spools should fit without scrolling, and all nine should be reachable")
        }
        // Time for a preview that should have been refused to be shown.
        if refused { try await Task.sleep(for: .milliseconds(300)); host.layoutSubtreeIfNeeded() }
        if cache == .lateRunning {
            await companion.releaseLookup()
            try await Task.sleep(for: .milliseconds(100))
        }
        let requests = await companion.sliceRequests
        XCTAssertEqual(requests, cache == .hit ? 0 : 1)
        guard requests <= 1 else { return }
        // Stage 2: click "Print on Workshop" to send the verified slice.
        try await pressPrimary()
        if check != nil {
            try await Task.sleep(for: .milliseconds(200))
            let sends = await companion.sends
            XCTAssertEqual(sends, 0, "nothing is sent before the check is answered")
            await companion.set(page(current))
            await model.refresh()
            try await Task.sleep(for: .milliseconds(200))
            host.layoutSubtreeIfNeeded()
            try await pressPrimary()
        }
        if refused {
            try await Task.sleep(for: .milliseconds(200))
            let sends = await companion.sends
            XCTAssertEqual(sends, 0)
            XCTAssertEqual(model.objects.first(where: { $0.id == clip.id })?.state, .ready)
            return
        }
        for _ in 0..<60 {
            if model.objects.first(where: { $0.id == clip.id })?.state == .printing { break }
            try await Task.sleep(for:.milliseconds(50))
        }
        XCTAssertEqual(model.objects.first(where: { $0.id == clip.id })?.state, .printing)
        // Each spool goes back with the loading note it was listed with, and none when it had none.
        let listed = (result["trays"] ?? result["filaments"]) as? [[String: Any]] ?? []
        func note(_ slot: Int) -> String? {
            listed.first { $0["slot"] as? Int == slot && $0["destinationId"] as? String == destination }?["manualFeedNote"] as? String
        }
        let sent = try XCTUnwrap(send)
        for socket in [preview,sent] {
            let parameters = try XCTUnwrap(socket.request?["params"] as? [String:Any])
            if multi {
                XCTAssertNil(parameters["filament"])
                let spools = try XCTUnwrap(parameters["filaments"] as? [[String:Any]])
                XCTAssertEqual(spools.compactMap { $0["slot"] as? Int }, expectedSlots)
                XCTAssertEqual(spools.compactMap { $0["destinationId"] as? String }, Array(repeating: destination, count: expectedSlots.count))
                XCTAssertEqual(spools.map { $0["manualFeedNote"] as? String }, expectedSlots.map { note($0) })
                XCTAssertEqual(parameters["filamentsModelVersion"] as? String, "fixture-sign-v1")
            } else {
                let spool = try XCTUnwrap(parameters["filament"] as? [String:Any])
                XCTAssertEqual(spool["slot"] as? Int, 0)
                XCTAssertEqual(spool["filamentId"] as? String, "GFA00")
                XCTAssertEqual(spool["manualFeedNote"] as? String, note(0))
            }
            XCTAssertNil(parameters["colour"])
            XCTAssertEqual(parameters["designId"] as? String, socket === sent ? estimated : nil)
            if socket === sent {
                XCTAssertNil(parameters["checked"])
                XCTAssertNil(parameters["printCheckId"])
                XCTAssertEqual(parameters["sliceSha256"] as? String, digest)
                // #913: the previewed printer, for a companion that checks it. `delayed` runs against one that doesn't.
                XCTAssertEqual(parameters["expectedDestinationId"] as? String, delayed ? nil : destination)
            }
        }
    }

    func testOfflinePrinterKeepsItsSelectionAndWaitsForReconnectOrAnotherChoice() async throws {
        let companion = FakeObjects()
        await companion.enableDiscovery()
        await companion.set([item("clip", "ready", ["printerDestinationId":"p1s"]), item("other", "ready")])
        let model = ObjectsModel(companion: companion)
        let offline = PrinterDestination(id:"p1s", name:"Desk", backend:"test", state:"offline")
        let ready = PrinterDestination(id:"h3c", name:"Workshop", backend:"test", state:"ready")
        await companion.setPrinters([offline, ready])
        await model.refresh()
        let clip = try XCTUnwrap(model.objects.first { $0.id == "clip" })
        XCTAssertEqual(model.printer(for: clip)?.id, offline.id)
        XCTAssertNil(model.printDestination(for: clip), "No spool read, slice or print on an offline destination")
        await companion.setPrinters([.init(id:"p1s", name:"Desk", backend:"test", state:"ready"), ready])
        await model.refresh()
        XCTAssertEqual(model.printDestination(for: clip)?.id, "p1s")
        await companion.setPrinters([offline, ready])
        await model.refresh()
        await model.selectPrinter(clip.id, destinationId: ready.id)
        let updated = try XCTUnwrap(model.objects.first { $0.id == clip.id })
        XCTAssertEqual(model.printDestination(for: updated)?.id, ready.id)
        let calls = await companion.calls
        XCTAssertEqual(calls.filter { $0.hasPrefix("selectPrinter:") }, ["selectPrinter:h3c"])
    }

    func testPrintSheetOnlyPreparesAfterSwitchingFromABusyMonitorWithProjectsPresent() async throws {
        let companion = FakeObjects()
        await companion.enableDiscovery()
        await companion.set([item("clip", "ready", ["printerDestinationId":"monitor"]), item("other", "ready")])
        let model = ObjectsModel(companion: companion)
        var caps = PrinterCapabilities()
        caps.statusOnly = true
        let monitor = PrinterDestination(id:"monitor", name:"Workshop", backend:"test", state:"busy", capabilities:caps)
        let office = PrinterDestination(id:"office", name:"Office", backend:"test", state:"ready")
        await companion.setPrinters([monitor, office])
        await model.refresh()
        let clip = try XCTUnwrap(model.objects.first { $0.id == "clip" })
        XCTAssertTrue(model.printer(for: clip)?.isMonitoring == true)
        XCTAssertNil(model.printDestination(for: clip))
        await model.selectPrinter(clip.id, destinationId:office.id)
        let next = try XCTUnwrap(model.objects.first { $0.id == clip.id })
        XCTAssertEqual(model.printDestination(for: next)?.id, office.id)
        let calls = await companion.calls
        XCTAssertEqual(calls.filter { $0.hasPrefix("selectPrinter:") }, ["selectPrinter:office"])
    }

    func testSidebarPrinterAttentionAndPrintingRemainVisibleWithProjects() async throws {
        let companion = FakeObjects()
        await companion.enableDiscovery()
        let printer = try JSONDecoder().decode(PrinterDestination.self, from: Data(#"{"id":"p1","name":"P1S","backend":"test","state":"ready","aliases":["old"]}"#.utf8))
        let offline = try JSONDecoder().decode(PrinterDestination.self, from: Data(#"{"id":"p2","name":"Desk","backend":"test","state":"offline"}"#.utf8))
        await companion.setPrinters([printer, offline])
        await companion.set([item("clip", "printing", ["print": ["bundleId": "clip", "monitor": ["phase": "watching"], "destination": ["id": "old", "name": "P1S"]]])])
        let model = ObjectsModel(companion: companion)
        await model.refresh()
        XCTAssertEqual(model.printerProblems, 1)
        XCTAssertEqual(model.sidebarPrinterStatus(printer), "P1S printing")
        XCTAssertEqual(model.sidebarPrinterStatus(offline), "Desk")
    }

    func testTheSidebarGroupsEveryProjectAndStartsAtTheTop() async {
        let companion = FakeObjects()
        await companion.set([item("p", "printed"), item("r", "ready"), item("n", "needs-closeup"), item("w", "touching-up"),
                             item("f", "failed"), item("x", "archived")])
        let model = ObjectsModel(companion:companion)
        await model.refresh()
        XCTAssertEqual(model.groups.map(\.group), [.now, .needsYou, .ready, .printed])
        XCTAssertEqual(model.groups.map { $0.objects.map(\.id) }, [["w", "x"], ["n", "f"], ["r"], ["p"]])
        XCTAssertEqual(model.ordered.count, 6, "no project falls out of the sidebar")
        XCTAssertEqual(model.selection, "w", "the first row in the sidebar is shown first")
    }

    /// Nov 5, caliper card 1f1c5515: "It shouldn't have changed a single thing about the physical print". The Mac's
    /// print sheet starts a designer's file at Standard and says so, from the project the companion serves.
    func testADesignersFilePrintsWithItsOwnSettings() async throws {
        let companion = FakeObjects()
        let designer: [String: Any] = ["model": "current/model.3mf", "renders": [], "ownSettings": true, "ownSettingsFor": "current"]
        await companion.set([item("d", "ready", ["title": "Caliper card copy", "kind": "copy", "current": designer,
                                                 "settings": ["printDefaults": ["quality": "fine", "strength": "strong"]]]),
                             item("m", "ready", ["title": "Mic mount", "settings": ["printDefaults": ["quality": "fine", "strength": "strong"]]])])
        let model = ObjectsModel(companion: companion)
        await model.refresh()
        let copy = try XCTUnwrap(model.objects.first { $0.id == "d" })
        let start = PrintSettings(saved: copy.printSheetStart(destinationId: "current"))
        XCTAssertEqual(start.quality, .standard, "never the saved Fine")
        XCTAssertEqual(start.strength, .standard, "never the saved Strong")
        XCTAssertEqual(copy.designerSettingsWords(quality: start.quality.rawValue, strength: start.strength.rawValue),
                       "Prints with the designer’s settings saved in this file.")
        let other = try XCTUnwrap(model.objects.first { $0.id == "m" })
        XCTAssertEqual(PrintSettings(saved: copy.resolvedPrintDefaults(destinationId: "current")).strength, .strong, "Project Settings keeps the saved defaults")
        XCTAssertEqual(PrintSettings(saved: other.printSheetStart(destinationId: "current")).strength, .strong, "any other file keeps its saved defaults")
        XCTAssertNil(other.designerSettingsWords(quality: "standard", strength: "standard"))
    }

    /// Nov 5: "caliper card" left in the search showed 1 of 10 projects and nothing said the rest were hidden.
    func testASearchSaysHowManyProjectsItHides() async {
        let companion = FakeObjects()
        await companion.set([item("c", "confirmed", ["title": "Caliper card logo", "outcome": "works"]),
                             item("v", "confirmed", ["title": "Vernier caliper print", "outcome": "works"]),
                             item("s", "ready", ["title": "Stove gap filler"]), item("a", "printed", ["title": "Old pick"])])
        await companion.setCapabilities(.init(objectsCreate: true, projectSettings: true))
        let model = ObjectsModel(companion: companion)
        await model.refresh()
        let archived = await model.setArchived(true, for: "a")
        XCTAssertTrue(archived)
        XCTAssertEqual(model.groups.last?.group, .archived)
        let narrowed = model.groups(matching: "caliper card")
        XCTAssertEqual(narrowed.groups.flatMap { $0.objects.map(\.id) }, ["c"])
        XCTAssertEqual(narrowed.hidden, 3, "every project the search leaves out is counted, archived ones too")
        XCTAssertEqual(model.groups(matching: "caliper").hidden, 2)
        let none = model.groups(matching: "zzz")
        XCTAssertTrue(none.groups.isEmpty)
        XCTAssertEqual(none.hidden, 4)
        for query in ["", "  "] {
            let all = model.groups(matching: query)
            XCTAssertEqual(all.hidden, 0, "no search hides nothing")
            XCTAssertEqual(all.groups.map(\.group), model.groups.map(\.group))
        }
    }

    /// First look U10: "holder" listed projects with nothing to show why. Every result whose title lacks the word
    /// carries the line it matched in, with projects present; one whose title has it carries none.
    func testEverySearchResultWhoseTitleLacksTheWordSaysWhereItMatched() async throws {
        let companion = FakeObjects()
        await companion.set([item("h", "ready", ["title": "AirPods Max desk hanger", "instructions": "The main holder hooks over the desk edge."]),
                             item("w", "ready", ["title": "Wall holder for three"]), item("s", "ready", ["title": "Stove gap filler"])])
        await companion.setCapabilities(.init(objectsCreate: true, projectSettings: true))
        let model = ObjectsModel(companion: companion)
        await model.refresh()
        let found = model.groups(matching: "holder").groups.flatMap(\.objects)
        XCTAssertEqual(Set(found.map(\.id)), ["h", "w"])
        let hanger = try XCTUnwrap(found.first { $0.id == "h" })
        XCTAssertEqual(model.searchReason(hanger, query: "holder")?.text, "The main holder hooks over the desk edge.")
        XCTAssertNil(model.searchReason(try XCTUnwrap(found.first { $0.id == "w" }), query: "holder"), "the title says it")
        XCTAssertNil(model.searchReason(hanger, query: " "))
    }

    /// The Mac showed the starters only with no project selected, and it selects the first project on launch.
    func testTheSidebarListsTheStartersWhileProjectsExist() async {
        let companion = FakeObjects()
        await companion.set([item("r", "ready"), item("p", "printed")])
        let model = ObjectsModel(companion: companion)
        await model.refresh()
        XCTAssertNotNil(model.selection, "a project is open, so a no-selection screen can't be the only way in")
        let sidebar = model.groups(matching: "")
        XCTAssertEqual(sidebar.starters.map(\.id), StarterProject.all.map(\.id))
        XCTAssertTrue(sidebar.starters.contains { $0.id == "scan-platform" }, "the scan rig")
        XCTAssertTrue(sidebar.starters.contains { $0.id == "long-vernier-caliper" }, "the caliper")
        XCTAssertTrue(model.groups(matching: "  ").starters.count == StarterProject.all.count)
        XCTAssertTrue(model.groups(matching: "stove").starters.isEmpty, "a search shows only what it matches")
        await companion.set([])
        await model.refresh()
        XCTAssertEqual(model.groups(matching: "").starters.count, StarterProject.all.count, "and with no projects")
    }

    /// #867: "A replica of this DAD desk thing" (b8158144) ran as a fit: New Project's picker sent its default kind though
    /// nobody chose one. Words alone, nothing chosen: no kind is sent and the companion decides (it reads a copy from the
    /// scan when one comes). A choice the person made is still sent.
    func testANewProjectSendsAKindOnlyWhenThePersonChoseOne() async {
        let companion = FakeObjects()
        await companion.setCapabilities(.init(objectsCreate: true, structuredPasses: true))
        let model = ObjectsModel(companion: companion)
        await model.refresh()
        let words = await model.startProject(instructions: "A replica of this DAD desk thing", files: [])
        let copy = await model.startProject(instructions: "Copy this", files: [], kind: "copy")
        let fit = await model.startProject(instructions: "A hook for my stroller", files: [], kind: "fit")
        XCTAssertNil(words); XCTAssertNil(copy); XCTAssertNil(fit)
        let creates = await companion.calls.filter { $0.hasPrefix("create") }
        XCTAssertEqual(creates, ["create -", "create copy", "create fit"])
    }

    func testANewProjectWaitsForACompanionThatCanStartOne() async {
        let model = ObjectsModel(companion:FakeObjects())
        await model.refresh()
        let refused = await model.startProject(instructions:"A hook", files:[])
        XCTAssertEqual(refused, ObjectsModel.createUnavailable, "an older companion: say so, never fail silently")
        XCTAssertEqual(ObjectsModel.fileKind(URL(fileURLWithPath:"/a/b.HEIC")), "photos")
        XCTAssertEqual(ObjectsModel.fileKind(URL(fileURLWithPath:"/a/b.3mf")), "scan")
        XCTAssertNil(ObjectsModel.fileKind(URL(fileURLWithPath:"/a/b.pdf")))
    }

    /// H1–H3: the drop zone, the window, Choose Files…, File ▸ Open… and the document types a Finder Open With offers
    /// Counterpart for read one list. The plist declares only its models, so Counterpart isn't offered for photos.
    func testNewProjectTakesOneListOfFiles() throws {
        let plist = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("Config/Info.plist")
        let info = try XCTUnwrap(PropertyListSerialization.propertyList(from: Data(contentsOf: plist), format: nil) as? [String: Any])
        let types = try XCTUnwrap(info["CFBundleDocumentTypes"] as? [[String: Any]])
        var declared: [String] = []
        for type in types {
            XCTAssertEqual(type["CFBundleTypeRole"] as? String, "Viewer", "never an editor of someone's slicer file")
            XCTAssertEqual(type["LSHandlerRank"] as? String, "Alternate", "never the default app for STL or 3MF")
            declared += type["CFBundleTypeExtensions"] as? [String] ?? []
            for identifier in type["LSItemContentTypes"] as? [String] ?? [] {
                declared += try XCTUnwrap(UTType(identifier), identifier).tags[.filenameExtension] ?? []
            }
        }
        XCTAssertEqual(Set(declared.map { $0.lowercased() }), Set(ObjectsModel.modelExtensions),
                       "the plist declares New Project's models and nothing else (no photos, no OBJ)")
        for ext in ObjectsModel.photoExtensions + ObjectsModel.modelExtensions {
            let url = URL(fileURLWithPath: "/a/b.\(ext.uppercased())")
            XCTAssertNotNil(ObjectsModel.fileKind(url), ext)
            XCTAssertTrue(ObjectsModel.acceptedContentTypes.contains { UTType(filenameExtension: ext)?.conforms(to: $0) == true },
                          "the file chooser offers .\(ext)")
        }
        XCTAssertNil(ObjectsModel.fileKind(URL(fileURLWithPath: "/a/b.obj")), "OBJ isn't one New Project takes")
    }

    /// A Finder event reaches a running window while the inbox is publishing. The subscriber must
    /// get the new batch, in order, once, even when it drains the inbox immediately (#884).
    func testOpeningModelsWithProjectsPresentDeliversTheWholeDraftOnce() async throws {
        let companion = FakeObjects()
        await companion.set([item("existing", "ready")])
        let model = ObjectsModel(companion: companion)
        await model.refresh()
        XCTAssertEqual(model.objects.first?.id, "existing")
        let first = URL(fileURLWithPath:"/tmp/first.3mf")
        let second = URL(fileURLWithPath:"/tmp/second.3mf")
        for launch in [false, true] {
            let inbox = OpenedFiles()
            let files = [first, second, first]
            if launch { XCTAssertTrue(inbox.receive(files)) }
            var received: [[URL]] = []
            let subscription = inbox.arrivals.sink { waiting in
                guard !waiting.isEmpty else { return }
                received.append(inbox.take())
            }
            defer { subscription.cancel() }
            if !launch { XCTAssertTrue(inbox.receive(files)) }
            XCTAssertEqual(received, [[first, second]])
            XCTAssertEqual(NewProjectDraft.from(try XCTUnwrap(received.first))?.files, [first, second])
            XCTAssertTrue(inbox.waiting.isEmpty)
            XCTAssertTrue(inbox.receive([second]))
            XCTAssertEqual(received, [[first, second], [second]])
            XCTAssertTrue(inbox.waiting.isEmpty)
        }
    }

    /// H1, H2: a file opened with Counterpart (Open With, a double-click, the Dock icon, `open -a`) or from File ▸
    /// Open… starts the same New Project a drop on the window does, and becomes the same project.
    func testAnOpenedFileStartsTheProjectADropDoes() async throws {
        for ext in ObjectsModel.photoExtensions + ObjectsModel.modelExtensions {
            let file = URL(fileURLWithPath: "/tmp/holder.\(ext)")
            let dropped = try XCTUnwrap(NewProjectDraft.from([file]))
            let inbox = OpenedFiles()
            XCTAssertTrue(inbox.receive([file, file]))
            XCTAssertEqual(inbox.waiting, [file], "once each")
            let opened = try XCTUnwrap(NewProjectDraft.from(inbox.take()))
            XCTAssertTrue(inbox.waiting.isEmpty, "taken once")
            XCTAssertEqual(opened.files, dropped.files)
            XCTAssertEqual(ObjectsModel.draftKind(for: opened.files), ObjectsModel.draftKind(for: dropped.files))

            var made: [[String]] = []
            for draft in [dropped, opened] {
                let companion = FakeObjects()
                await companion.setCapabilities(.init(objectsCreate: true, structuredPasses: true))
                let model = ObjectsModel(companion: companion)
                await model.refresh()
                // Nothing chosen in New Project: no kind goes with it (#867); the companion makes a model a copy.
                let refused = await model.startProject(instructions: "", files: draft.files)
                XCTAssertNil(refused, ext)
                made.append(await companion.calls.filter { $0.hasPrefix("create") || $0.hasPrefix("addFile") })
            }
            let kind = ObjectsModel.modelExtensions.contains(ext) ? "scan" : "photos"
            XCTAssertEqual(made[0], ["create -", "addFile \(kind) holder.\(ext)"], ext)
            XCTAssertEqual(made[1], made[0], "an opened .\(ext) makes the project a dropped one does")
        }
    }

    /// Review of #582: a file New Project can't use, opened or dropped, is named with what New Project takes (from the one
    /// list), never refused in silence. A mixed set keeps the usable files and names the rest.
    func testAFileNewProjectCantUseIsNamedNotIgnored() throws {
        let words = ObjectsModel.acceptedWords
        XCTAssertEqual(words, "photos (JPG, JPEG, HEIC, HEIF or PNG) or models (STL, 3MF or USDZ)")
        for ext in ObjectsModel.photoExtensions + ObjectsModel.modelExtensions { XCTAssertTrue(words.contains(ext.uppercased()), ext) }

        let inbox = OpenedFiles()
        let gcode = URL(fileURLWithPath: "/tmp/plate.gcode")
        XCTAssertTrue(inbox.receive([gcode]), "an open of anything brings the window forward")
        let alone = inbox.take()
        XCTAssertNil(NewProjectDraft.from(alone), "nothing to start New Project with")
        XCTAssertEqual(ObjectsModel.refusal(for: alone),
                       "“plate.gcode” can’t start a project, so it wasn’t added. New Project takes \(words).")

        let mixed = [URL(fileURLWithPath: "/tmp/notes.pdf"), URL(fileURLWithPath: "/tmp/holder.3mf"), URL(fileURLWithPath: "/tmp/part.obj"),
                     URL(fileURLWithPath: "/tmp/folder")]
        XCTAssertTrue(inbox.receive(mixed + mixed))
        let draft = try XCTUnwrap(NewProjectDraft.from(inbox.take()))
        XCTAssertEqual(draft.files.map(\.lastPathComponent), ["holder.3mf"], "the usable file still goes in")
        XCTAssertEqual(draft.refused.map(\.lastPathComponent), ["notes.pdf", "part.obj", "folder"], "once each")
        XCTAssertEqual(ObjectsModel.refusal(for: draft.refused),
                       "“notes.pdf”, “part.obj” and “folder” can’t start a project, so they weren’t added. New Project takes \(words).")
        XCTAssertEqual(ObjectsModel.refusal(for: mixed), ObjectsModel.refusal(for: draft.refused),
                       "a drop of the same files on the drop zone says the same")
        XCTAssertNil(ObjectsModel.refusal(for: [URL(fileURLWithPath: "/tmp/a.STL"), URL(fileURLWithPath: "/tmp/b.heic")]), "nothing to say")
        XCTAssertFalse(inbox.receive([URL(string: "https://example.com/a.stl")!]), "only files")
    }

    func testErrorSentencesNeverDumpTheError() {
        for error: Error in [ControlRemoteError(code:"internal", message:"stack trace"), ControlClientError.invalidResponse,
                             ControlClientError.timedOut, ControlClientError.unavailable,
                             ControlRemoteError(code:"not-found", message:"The requested item is no longer available")] {
            let text = ObjectsModel.sentence(for:error)
            XCTAssertFalse(text.contains("stack") || text.contains("Error") || text.contains("companion"), text)
            XCTAssertTrue(text.hasSuffix("."), text)
        }
    }

    /// When the companion refuses a request or closes it without an answer, the Mac shows the companion's own sentence
    /// rather than a generic fallback.
    func testARefusalSaysTheCompanionsOwnSentence() async {
        for (code, message) in [("unavailable", "Update bambu-printer-mcp in Settings → Printers."), ("invalid-request", "Choose a whole number of copies."),
                                ("timed-out", "Your Mac took too long to answer. It may still finish; this page updates when it does."),
                                ("busy", "Your Mac is answering too many requests at once. Try again in a moment."),
                                ("slicer-error", "Bambu Studio couldn’t slice this model: a part is off the plate."), ("not-found", "That file is no longer in Downloads.")] {
            XCTAssertEqual(ObjectsModel.sentence(for: ControlRemoteError(code: code, message: message)), message, code)
        }
        // An older companion's words for developers still read as plain sentences, and `internal` never shows its text.
        XCTAssertEqual(ObjectsModel.sentence(for: ControlRemoteError(code: "unavailable", message: "The requested capability is unavailable")), "That isn’t available on your Mac right now.")
        XCTAssertEqual(ObjectsModel.sentence(for: ControlRemoteError(code: "internal", message: "stack trace")), "Something went wrong on your Mac.")
        // No answer at all: the work may still have happened (e.g., the file was added and the page later shows it Ready).
        XCTAssertEqual(ObjectsModel.sentence(for: ControlClientError.invalidResponse), "Your Mac didn’t answer. It may still have done it: this page shows what it did.")
        let companion = FakeObjects()
        await companion.set([item("a", "ready")])
        let model = ObjectsModel(companion: companion)
        await model.refresh()
        await companion.failActions(with: ControlRemoteError(code: "unavailable", message: "Update bambu-printer-mcp in Settings → Printers."))
        _ = await model.perform(.print, on: "a")
        XCTAssertEqual(model.problem, .init(id: "a", text: "Update bambu-printer-mcp in Settings → Printers."))
    }

    func testDeleteRemovesTheObjectAndShowsTheNextOne() async {
        let companion = FakeObjects()
        await companion.set([item("a", "ready"), item("b", "printed"), item("c", "failed")])
        let model = ObjectsModel(companion:companion)
        await model.refresh()
        model.selection = "b"
        let deleted = await model.delete("b")
        XCTAssertTrue(deleted)
        XCTAssertEqual(model.objects.map(\.id), ["a", "c"])
        XCTAssertEqual(model.selection, "c", "the page moves to the next object, not back to the top")
        let calls = await companion.calls
        XCTAssertTrue(calls.contains("delete:b"))
        await model.refresh()
        XCTAssertEqual(model.objects.map(\.id), ["a", "c"], "it stays gone after the next read")
    }

    func testDeletingTheLastObjectSelectsTheOneBefore() async {
        let companion = FakeObjects()
        await companion.set([item("a", "ready"), item("b", "printed")])
        let model = ObjectsModel(companion:companion)
        await model.refresh()
        model.selection = "b"
        _ = await model.delete("b")
        XCTAssertEqual(model.selection, "a")
        _ = await model.delete("a")
        XCTAssertNil(model.selection)
        XCTAssertTrue(model.objects.isEmpty)
    }

    func testADeleteThatFailsKeepsTheObjectAndSaysWhy() async {
        let companion = FakeObjects()
        await companion.set([item("a", "ready"), item("b", "printing")])
        let model = ObjectsModel(companion:companion)
        await model.refresh()
        model.selection = "b"
        await companion.failActions(with:ControlRemoteError(code:"conflict", message:"This is printing. Delete it once the print is done."))
        let deleted = await model.delete("b")
        XCTAssertFalse(deleted)
        XCTAssertEqual(model.objects.map(\.id), ["a", "b"])
        XCTAssertEqual(model.selection, "b")
        XCTAssertEqual(model.problem, ObjectsModel.Problem(id:"b", text:"This is printing. Delete it once the print is done."))
    }

    func testDoneIsAStatusTheSidebarShowsAndArchiveIsSeparate() async {
        let companion = FakeObjects()
        await companion.set([item("m", "printed", ["current": ["model": "current/model.stl", "renders": []],
                                                    "print": ["bundleId": "b", "monitor": ["phase": "ended", "endState": "done"]]])])
        await companion.setCapabilities(.init(objectsCreate: true, projectSettings: true))
        let model = ObjectsModel(companion: companion)
        await model.refresh()
        XCTAssertEqual(model.groups.map(\.group), [.printed])
        let done = await model.setStatus("works", for: "m")
        XCTAssertTrue(done)
        let patches = await companion.settingsPatches
        XCTAssertEqual(patches["m"], ["status": .string("works")], "Done is the `works` status, set through Project Settings")
        await model.refresh()
        XCTAssertEqual(model.groups.map(\.group), [.done], "It works moves it to Done")
        XCTAssertTrue(model.objects[0].words.actions.contains(.print), "Done stays printable: Print Another…")
        _ = await model.setArchived(true, for: "m")
        XCTAssertEqual(model.groups.map(\.group), [.archived], "Archive hides it in Archived, separate from Done")
        let archive = await companion.settingsPatches
        XCTAssertEqual(archive["m"]?["archived"], .bool(true), "a flag, not a status")
        XCTAssertEqual(archive["m"]?["status"], .string("works"), "Archive never changes the status")
        _ = await model.setArchived(false, for: "m")
        XCTAssertEqual(model.groups.map(\.group), [.done], "Unarchive brings Done back")
    }

    /// "Did it fit?" is asked once per print: answering Needs Changes (or Not Now) ends it until the next print.
    func testDidItFitIsAskedOncePerPrint() throws {
        let defaults = try XCTUnwrap(UserDefaults(suiteName: "fit-\(UUID().uuidString)"))
        let first = try project(item("m", "printed", ["print": ["bundleId": "b1", "printId": "p1"]]))
        XCTAssertTrue(DidItFit.asks(first, nil, defaults: defaults))
        let answered = try JSONDecoder().decode(PublishedExtras.self, from: Data(#"{"settings":{"status":"needs-changes","archived":false}}"#.utf8))
        XCTAssertFalse(DidItFit.asks(first, answered, defaults: defaults), "Needs Changes is an answer")
        DidItFit.dismiss(first, defaults: defaults)
        XCTAssertFalse(DidItFit.asks(first, nil, defaults: defaults), "Not Now sets this print aside")
        let next = try project(item("m", "printed", ["print": ["bundleId": "b2", "printId": "p2"]]))
        XCTAssertTrue(DidItFit.asks(next, nil, defaults: defaults), "the next print asks again")
    }

    /// P1: a follow-up pass showed "Ready to print" throughout. pass.ready, then pass.started 182 ms later: the read
    /// for the first can answer after the read for the second, and must not put Ready back.
    func testAnOlderReadNeverPutsBackAStateTheProjectLeft() throws {
        let model = ObjectsModel(companion: FakeObjects())
        let ready = try project(item("s", "ready")), touchingUp = try project(item("s", "touching-up"))
        let afterReady = model.startRead(), afterStarted = model.startRead()
        XCTAssertTrue(model.apply(read: afterStarted, [touchingUp], [:]))
        XCTAssertFalse(model.apply(read: afterReady, [ready], [:]), "the older reply is dropped")
        XCTAssertEqual(model.objects.first?.state.rawValue, "touching-up")
        XCTAssertNotEqual(model.objects.first?.words.capsule, "Ready to print")
    }

    /// An action's reply is newer than a read that started before it.
    func testAReadFromBeforeAnActionDoesNotUndoIt() async throws {
        let companion = FakeObjects()
        await companion.set([item("s", "ready")])
        let model = ObjectsModel(companion: companion)
        await model.refresh()
        let stale = model.startRead()
        let corrected = await model.perform(.correct, on: "s", note: "Wider lip")
        XCTAssertTrue(corrected)
        XCTAssertFalse(model.apply(read: stale, [try project(item("s", "ready"))], [:]))
        XCTAssertEqual(model.objects.first?.state.rawValue, "touching-up")
    }

    /// A poll whose list loses to a newer read still reads the printers and recovers the availability.
    func testARefreshThatLosesToANewerReadStillDoesTheRest() async throws {
        let companion = FakeObjects()
        await companion.set([item("s", "ready")])
        let model = ObjectsModel(companion: companion)
        XCTAssertTrue(model.apply(read: model.startRead() + 100, [try project(item("s", "touching-up"))], [:]))
        await model.refresh()
        XCTAssertEqual(model.objects.first?.state.rawValue, "touching-up", "the newer read stays")
        XCTAssertEqual(model.availability, .ready)
        XCTAssertEqual(model.selection, "s", "the first read still picks the top project")
    }

    /// Review S7 on #539: the Mac's stage was a bare backdrop while a picture loaded or when it couldn't be opened, and
    /// said nothing when none was coming. Every still state shows something and, where it can't, says so.
    func testTheStageStillIsShownLoadingOrSaysItIsNotAvailable() {
        let file = URL(fileURLWithPath: "/tmp/part.png")
        func shows(_ still: Project.Still, _ file: URL?, _ decoded: Bool?) -> StageStillState {
            StageStillState.shows(still, file: file, decoded: decoded, label: "Model", unavailableLine: "This Mac couldn’t draw a picture of this.")
        }
        XCTAssertEqual(shows(.picture("pictures/part.png"), file, true), .shown)
        XCTAssertEqual(shows(.picture("pictures/part.png"), file, nil), .loading("Model: coming from this Mac"), "while it is read: what is coming")
        XCTAssertEqual(shows(.picture("pictures/part.png"), file, false), .notAvailable("This picture couldn’t be opened.", retry: true))
        XCTAssertEqual(shows(.picture("pictures/part.png"), nil, nil), .notAvailable("This picture isn’t in the project’s folder.", retry: false))
        XCTAssertEqual(shows(.waiting, nil, nil), .loading("Model: coming from this Mac"), "a 3MF the Mac is drawing")
        XCTAssertEqual(shows(.notAvailable, nil, nil), .notAvailable("This Mac couldn’t draw a picture of this.", retry: false), "one it couldn't draw")
    }

    func testStartProjectAndMakeFromScanForwardTargetPrinterDestinationId() async throws {
        let companion = FakeObjects()
        await companion.set([item("source", "ready", ["title": "Camera", "scan": "scan.usdz"])])
        await companion.enableDiscovery()
        await companion.setPrinters([
            PrinterDestination(id: "p1s", name: "P1S", backend: "bambu-printer-mcp"),
            PrinterDestination(id: "h3c", name: "H3C", backend: "bambu-printer-mcp"),
        ])
        await companion.setCapabilities(.init(objectsCreate: true, structuredPasses: true, publishedModels: true, targetPrinterOnCreate: true))
        let model = ObjectsModel(companion: companion)
        await model.refresh()

        let createProblem = await model.startProject(instructions: "Camera case", files: [], kind: "fit", destinationId: " h3c ")
        XCTAssertNil(createProblem)
        let publishedProblem = await model.startProject(instructions: "", files: [], kind: "published", url: "https://example.com/case", destinationId: "p1s")
        XCTAssertNil(publishedProblem)
        let scanProblem = await model.makeFromScan("source", kind: "fit", instructions: "Belt case", fit: FitChoice().fit, destinationId: "h3c")
        XCTAssertNil(scanProblem)
        let emptyTargetProblem = await model.startProject(instructions: "Bracket", files: [], kind: "fit", destinationId: "   ")
        XCTAssertNil(emptyTargetProblem)
        let removedTargetProblem = await model.startProject(instructions: "Adapter", files: [], kind: "fit", destinationId: "removed-printer")
        XCTAssertNil(removedTargetProblem)

        let destinations = await companion.createdDestinations
        XCTAssertEqual(destinations, ["h3c", "p1s", "h3c", nil, nil])

        // Older companion without targetPrinterOnCreate: create omits destinationId and falls back to selectPrinter before start;
        // makeFromScan with an explicit printer returns an update message without calling makeFromScan.
        let older = FakeObjects()
        await older.set([item("source", "ready", ["title": "Camera", "scan": "scan.usdz"])])
        await older.enableDiscovery()
        await older.setPrinters([
            PrinterDestination(id: "p1s", name: "P1S", backend: "bambu-printer-mcp"),
            PrinterDestination(id: "h3c", name: "H3C", backend: "bambu-printer-mcp"),
        ])
        await older.setCapabilities(.init(objectsCreate: true, structuredPasses: true, publishedModels: true, targetPrinterOnCreate: false))
        let olderModel = ObjectsModel(companion: older)
        await olderModel.refresh()

        let olderCreate = await olderModel.startProject(instructions: "Mount", files: [], kind: "fit", destinationId: "h3c")
        XCTAssertNil(olderCreate)
        let olderDestinations = await older.createdDestinations
        XCTAssertEqual(olderDestinations, [nil])
        let olderCalls = await older.calls
        let selectIndex = try XCTUnwrap(olderCalls.firstIndex(of: "selectPrinter:h3c"))
        let startIndex = try XCTUnwrap(olderCalls.lastIndex(of: "start"))
        XCTAssertLessThan(selectIndex, startIndex, "selectPrinter must run before start on older companions")

        let olderScanError = await olderModel.makeFromScan("source", kind: "fit", instructions: "Case", fit: FitChoice().fit, destinationId: "h3c")
        XCTAssertEqual(olderScanError, TargetPrinterSelection.updateForMakeFromScanPrinter)
        let afterRefusedScan = await older.calls
        XCTAssertFalse(afterRefusedScan.contains { $0.hasPrefix("makeFromScan") })
    }

    func testAutoSelectedPlaSpoolClearsAfterRedesignRequiresUnloadedTpu() {
        let plaSuggested = PrinterFilament(slot: 0, colour: "#141414", material: "PLA", name: "Black PLA Basic",
                                           filamentId: "GFA00", destinationId: "h3c", suggested: true, label: "Dock 1", feed: "ams")
        let pla = PrinterFilament(slot: 0, colour: "#141414", material: "PLA", name: "Black PLA Basic",
                                  filamentId: "GFA00", destinationId: "h3c", label: "Dock 1", feed: "ams")
        let tpuSuggested = PrinterFilament(slot: 5, colour: "#7C4F35", material: "TPU", name: "Brown TPU 90A",
                                           filamentId: "GFU00", destinationId: "h3c", suggested: true, label: "Dock 6", feed: "ams")
        let notice = "Camera case needs TPU 90A, which isn't loaded."

        // Step 1: initial PLA design auto-selects slot 0 (userPicked == false).
        let autoSlot = PrintPreviewPresentation.initialSingleSpoolSlot(
            menu: FilamentMenu(filaments: [plaSuggested]),
            for: "h3c"
        )
        XCTAssertEqual(autoSlot, 0)

        // Step 2: redesign requires unloaded TPU (notice != nil, no suggested) -> clears to nil so Slice to Print stays disabled.
        let afterRedesign = PrintPreviewPresentation.initialSingleSpoolSlot(
            menu: FilamentMenu(filaments: [pla], notice: notice),
            for: "h3c",
            keeping: plaSuggested,
            userPicked: false,
            previousNotice: nil
        )
        XCTAssertNil(afterRedesign)

        // Step 3: explicit manual tap under this notice overrides to slot 0 and survives refresh with the same notice.
        let manualOverride = PrintPreviewPresentation.initialSingleSpoolSlot(
            menu: FilamentMenu(filaments: [pla], notice: notice),
            for: "h3c",
            keeping: pla,
            userPicked: true,
            previousNotice: notice
        )
        XCTAssertEqual(manualOverride, 0)

        // Step 4: once TPU is loaded and notice clears, suggested TPU is selected automatically.
        let afterLoadingTpu = PrintPreviewPresentation.initialSingleSpoolSlot(
            menu: FilamentMenu(filaments: [pla, tpuSuggested]),
            for: "h3c",
            keeping: pla,
            userPicked: true,
            previousNotice: notice
        )
        XCTAssertEqual(afterLoadingTpu, 5)

        // Step 5: if a previously selected spool disappears or changes identity in its slot, require a fresh choice
        // instead of falling through to a suggested spool.
        let replacedPla = PrinterFilament(slot: 0, colour: "#FFFFFF", material: "PLA", name: "White PLA Basic",
                                          filamentId: "GFA01", destinationId: "h3c", suggested: true, label: "Dock 1", feed: "ams")
        XCTAssertNil(
            PrintPreviewPresentation.initialSingleSpoolSlot(
                menu: FilamentMenu(filaments: [replacedPla]),
                for: "h3c",
                keeping: pla,
                userPicked: true,
                previousNotice: nil
            )
        )
        XCTAssertNil(
            PrintPreviewPresentation.initialSingleSpoolSlot(
                menu: FilamentMenu(filaments: [tpuSuggested]),
                for: "h3c",
                keeping: pla,
                userPicked: true,
                previousNotice: nil
            )
        )
    }

    func testUntouchedMakeFromScanOmitsDestinationAndUnavailableProjectPrinterShowsRepairPill() async throws {
        // Untouched makeFromScan omits destinationId even when the source scan targeted a non-default printer.
        let untouchedScan = TargetPrinterSelection.resolve(
            destinationIds: ["p1s", "h3c"],
            resolvedDefaultId: "p1s",
            resolvedSeedOrDraftId: "h3c",
            resolvedExplicitId: nil,
            supportsTargetPrinterOnCreate: true,
            isMakeFromScan: true
        )
        XCTAssertEqual(untouchedScan.displayedId, "p1s")
        XCTAssertNil(untouchedScan.createDestinationId)

        // Draft explicitly switched from non-default back to default honors explicit default on older companions too.
        let draftBackToDefault = TargetPrinterSelection.resolve(
            destinationIds: ["p1s", "h3c"],
            resolvedDefaultId: "p1s",
            resolvedSeedOrDraftId: "h3c",
            resolvedExplicitId: "p1s",
            supportsTargetPrinterOnCreate: false,
            isMakeFromScan: false
        )
        XCTAssertEqual(draftBackToDefault.displayedId, "p1s")
        XCTAssertEqual(draftBackToDefault.fallbackSelectPrinterId, "p1s")

        // Project whose saved printer was removed shows "Unavailable printer" even with only 1 replacement printer.
        let companion = FakeObjects()
        await companion.set([item("orphan", "ready", ["title": "Stand", "printerDestinationId": "removed-h3c"])])
        await companion.enableDiscovery()
        await companion.setPrinters([PrinterDestination(id: "p1s", name: "P1S", backend: "bambu-printer-mcp")])
        let model = ObjectsModel(companion: companion)
        await model.refresh()

        let orphan = try XCTUnwrap(model.objects.first { $0.id == "orphan" })
        let active = model.printer(for: orphan)
        XCTAssertNil(active)
        let pill = TargetPrinterSelection.projectPill(
            savedPrinterId: orphan.printerDestinationId,
            destinationCount: model.printerCatalog?.destinations.count ?? 0,
            resolvedActiveName: active?.name
        )
        XCTAssertTrue(pill.showsPill)
        XCTAssertTrue(pill.isUnavailable)
        XCTAssertEqual(pill.label, "Unavailable printer")
    }

    func testMacFilamentLibraryInventoryKeepsDuplicateSlotsLabelsUniqueMatchesAndDropsOutOfOrderReplies() throws {
        let json = """
        {
          "filaments": [
            {"slot": 2, "label": "A3", "feed": "ams", "destinationId": "h3c", "name": "Charcoal PLA Matte", "material": "PLA Matte", "colour": "#112233", "filamentId": "GFA01", "libraryFilamentId": "lib-charcoal"},
            {"slot": 4, "label": "B1", "feed": "ams", "destinationId": "h3c", "name": "Terracotta PLA Matte", "material": "PLA Matte", "colour": "#EE5500", "filamentId": "GFA01"}
          ],
          "unavailable": [
            {"slot": 5, "label": "B2", "feed": "ams", "destinationId": "h3c", "reason": "Blocked by nozzle size", "name": "PLA-CF", "material": "PLA-CF", "colour": "#222222"}
          ]
        }
        """
        let report = try JSONDecoder().decode(LoadedSpools.self, from: Data(json.utf8))
        XCTAssertEqual(report.filaments.map(\.slot), [2, 4])
        XCTAssertEqual(report.filaments.map(\.colour), ["#112233", "#EE5500"])
        XCTAssertEqual(report.unavailable.map(\.slot), [5])

        let saved = [
            SpareFilament(id: "lib-charcoal", material: "PLA Matte", colour: "#112233", name: "Charcoal"),
            SpareFilament(id: "lib-unloaded", material: "PETG", colour: "#77EDD780", name: "Teal"),
        ]
        let matches = FilamentLibraryInventory.loadedSlotLabelsByLibraryId(in: report, saved: saved)
        XCTAssertEqual(FilamentLibraryInventory.loadedBadge(for: "lib-charcoal", matches: matches), "Loaded · A3")
        XCTAssertNil(FilamentLibraryInventory.loadedBadge(for: "lib-unloaded", matches: matches))

        // Older companion without libraryFilamentId produces no false badges.
        let olderJson = """
        {"filaments": [{"slot": 2, "label": "A3", "feed": "ams", "destinationId": "h3c", "name": "Charcoal PLA Matte", "material": "PLA Matte", "colour": "#112233", "filamentId": "GFA01"}]}
        """
        let older = try JSONDecoder().decode(LoadedSpools.self, from: Data(olderJson.utf8))
        XCTAssertTrue(FilamentLibraryInventory.loadedSlotLabelsByLibraryId(in: older, saved: saved).isEmpty)

        // Search filters loaded and blocked slots.
        XCTAssertTrue(FilamentLibraryInventory.matchesLoaded(report.filaments[0], "A3 charcoal"))
        XCTAssertTrue(FilamentLibraryInventory.matchesLoaded(report.filaments[1], "GFA01 terracotta"))
        XCTAssertTrue(FilamentLibraryInventory.matchesUnavailable(report.unavailable[0], "nozzle size"))

        // Out-of-order and stale state machine.
        var state = LiveSpoolsState()
        let g1 = state.beginLoad(for: "h3c")
        let g2 = state.beginLoad(for: "p1s")
        state.finishLoad(generation: g1, printerId: "h3c", result: .success(report))
        XCTAssertNil(state.report)
        XCTAssertTrue(state.loading)
        state.finishLoad(generation: g2, printerId: "p1s", result: .success(older))
        XCTAssertEqual(state.report?.filaments.map(\.slot), [2])
        XCTAssertFalse(state.isStale)
        let g3 = state.beginLoad(for: "p1s")
        state.finishLoad(generation: g3, printerId: "p1s", result: .failure("Offline"))
        XCTAssertEqual(state.report?.filaments.map(\.slot), [2])
        XCTAssertTrue(state.isStale)
        state.markOffline(for: "p1s")
        XCTAssertTrue(state.isStale)
        XCTAssertFalse(state.loading)
    }
}
