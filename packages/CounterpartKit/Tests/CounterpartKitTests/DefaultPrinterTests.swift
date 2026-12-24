import XCTest
@testable import CounterpartKit
#if canImport(AppKit)
import AppKit
import SwiftUI
#endif

/// #913, David: "it won't let me change default printer". The contract, the order answers apply in, and the control both apps show.
final class DefaultPrinterTests: XCTestCase {
    private func client(_ transport: FakeTransport) throws -> CompanionClient {
        let store = PairingStore(store: MemoryStore(), defaults: UserDefaults(suiteName: UUID().uuidString)!)
        try store.save(v2Record(), notify: false)
        return CompanionClient(pairing: PairingClient(store: store, transport: transport), transport: transport)
    }
    private func catalog(_ saved: String) -> [String: Any] {
        ["defaultDestinationId": saved, "destinations": [["id": "current", "name": "P1S", "backend": "bambu-printer-mcp", "source": "current"],
                                                          ["id": "h3c", "name": "H3C", "backend": "bambu-printer-mcp", "source": "mcp-profile", "state": "offline"]]]
    }

    func testAdvisoryFollowsTheListedPrinterAndKeepsItsReadyState() throws {
        let data = try Data(contentsOf: repoRoot.appending(path: "packages/contracts/fixtures/print-advisory.json"))
        let printers = try JSONDecoder().decode(PrinterCatalog.self, from: data)
        let printer = try XCTUnwrap(printers.resolved("previous"))
        XCTAssertEqual(printer.isReady, true)
        XCTAssertTrue(printer.canPreparePrint)
        XCTAssertNil(printers.resolved("other")?.printAdvisory)
        let advisory = try XCTUnwrap(printer.printAdvisory)
        XCTAssertEqual(advisory.code, "authorization-control-active")
        let wire = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        let destinations = try XCTUnwrap(wire["destinations"] as? [[String: Any]])
        let guidance = try XCTUnwrap(destinations.first?["printAdvisory"] as? [String: String])
        XCTAssertEqual(advisory.message, guidance["message"])
        let future = PrintAdvisory(code: "future", message: "Printer guidance")
        let destination = PrinterDestination(id: "new", name: "New printer", backend: "test", printAdvisory: future)
        XCTAssertEqual(destination.printAdvisory?.message, "Printer guidance")
    }

    func testSavingSendsOnlyThePrinterAndReturnsThePrinters() async throws {
        let fake = FakeTransport { [self] _, _ in json(200, catalog("h3c")) }
        let saved = try await client(fake).setDefaultPrinter("h3c")
        XCTAssertEqual(saved.defaultDestinationId, "h3c")
        XCTAssertEqual(saved.destinations.map(\.id), ["current", "h3c"], "the same list as GET /v1/objects/printers")
        let call = try XCTUnwrap(fake.calls.first?.request)
        XCTAssertEqual(call.httpMethod, "POST")
        XCTAssertEqual(call.url?.path, "/v1/objects/printers/h3c/default")
        XCTAssertEqual(try JSONSerialization.jsonObject(with: XCTUnwrap(call.httpBody)) as? [String: String], [:], "no project and no pin is sent")
        XCTAssertEqual(CompanionClient.scope("POST", "/v1/objects/printers/h3c/default"), "projects:write")
        XCTAssertNil(CompanionClient.scope("GET", "/v1/objects/printers/h3c/default"))
        XCTAssertNil(CompanionClient.scope("POST", "/v1/objects/printers/a/b/default"))
    }

    func testARefusalKeepsTheMacsWordsAndAnUnsafeIdIsNeverSent() async throws {
        let refused = try client(FakeTransport { _, _ in json(409, ["error": ["code": "conflict", "message": "That printer can’t be the default."]]) })
        do { _ = try await refused.setDefaultPrinter("h3c"); XCTFail() }
        catch let error as CompanionError { XCTAssertEqual(error.message, "That printer can’t be the default.") }
        let gone = try client(FakeTransport { _, _ in json(404, ["error": ["code": "not-found", "message": "Not found"]]) })
        do { _ = try await gone.setDefaultPrinter("h3c"); XCTFail() }
        catch let error as CompanionError {
            XCTAssertEqual(error.message, "That printer is no longer set up on your Mac.")
            XCTAssertFalse(error.isUnsupported, "offered only with the capability: a 404 is about the printer")
        }
        let quiet = FakeTransport { _, _ in json(200, [:]) }
        do { _ = try await client(quiet).setDefaultPrinter("../h3c"); XCTFail() } catch {}
        XCTAssertTrue(quiet.calls.isEmpty)
    }

    func testPrintNamesThePreviewedPrinterOnlyWhenAsked() async throws {
        let id = "0b6f0f43-7c35-4b8a-9a3c-8f0b4c4b2a11"
        let object: [String: Any] = ["id": id, "createdAtMs": 1, "updatedAtMs": 2, "state": "printing", "photos": [], "passes": []]
        let fake = FakeTransport { _, _ in json(200, ["object": object]) }
        let mac = try client(fake)
        _ = try await mac.print(id, choice: .init(colour: nil), expectedDestinationId: "h3c")
        _ = try await mac.print(id, choice: .init(colour: nil))
        let bodies = try fake.calls.map { try XCTUnwrap(JSONSerialization.jsonObject(with: XCTUnwrap($0.request.httpBody)) as? [String: Any]) }
        XCTAssertEqual(bodies[0]["expectedDestinationId"] as? String, "h3c")
        XCTAssertNil(bodies[1]["expectedDestinationId"], "an older companion refuses a field it doesn't know")
    }

    func testTheSettingsEventSaysWhenTheDefaultPrinterChanged() throws {
        func event(_ type: String, _ data: String) throws -> CounterpartEvent {
            try JSONDecoder().decode(CounterpartEvent.self, from: Data("""
            {"v":1,"seq":4,"id":"e4","at":"2026-12-23T10:00:00Z","type":"\(type)","title":"Settings changed","body":"","notify":"none","data":\(data)}
            """.utf8))
        }
        XCTAssertTrue(try event("settings.changed", #"{"keys":["defaultPrinter"],"by":"mac"}"#).changesDefaultPrinter)
        XCTAssertFalse(try event("settings.changed", #"{"keys":["general"]}"#).changesDefaultPrinter)
        XCTAssertFalse(try event("settings.changed", "{}").changesDefaultPrinter, "an older companion names no keys")
        XCTAssertFalse(try event("print.started", #"{"keys":["defaultPrinter"]}"#).changesDefaultPrinter)
    }

    func testAnOlderReadNeverReplacesANewerAnswer() {
        var reads = PrinterReads()
        let slow = reads.start(), quick = reads.start()
        XCTAssertTrue(reads.accept(quick))
        XCTAssertFalse(reads.accept(slow), "the slow read's list is older")
        let before = reads.start()
        reads.supersede() // a default was saved
        XCTAssertFalse(reads.accept(before), "a read from before the save would put the old default back")
        XCTAssertTrue(reads.accept(reads.start()))
    }

    func testOneChangeAtATimeAndALostAnswerThatWasSavedIsNoProblem() {
        var change = DefaultPrinterChange()
        XCTAssertFalse(change.begin("current", saved: "current"), "already the default")
        XCTAssertTrue(change.begin("h3c", saved: "current"))
        XCTAssertEqual(change.saving, "h3c")
        XCTAssertFalse(change.begin("ender", saved: "current"), "one at a time")
        change.fail("Your Mac isn’t answering.", saved: "current")
        XCTAssertNil(change.saving)
        XCTAssertEqual(change.problem, "Your Mac isn’t answering.")
        change.listed("current")
        XCTAssertNotNil(change.problem, "still the old default")
        change.listed("h3c")
        XCTAssertNil(change.problem, "a later list shows it was saved")
        XCTAssertTrue(change.begin("current", saved: "h3c"))
        change.fail("Your Mac isn’t answering.", saved: "current")
        XCTAssertNil(change.problem, "only the answer was lost")
        XCTAssertTrue(change.begin("h3c", saved: "current"))
        change.finish()
        XCTAssertEqual(change, .init())
    }

    func testAProjectKeepsItsOwnPrinterAndTheRestFollowTheDefault() throws {
        var printers = try JSONDecoder().decode(PrinterCatalog.self, from: JSONSerialization.data(withJSONObject: catalog("current")))
        XCTAssertEqual(printers.printerId(for: nil), "current")
        XCTAssertEqual(printers.printerId(for: "current"), "current")
        printers.defaultDestinationId = "h3c"
        XCTAssertEqual(printers.printerId(for: nil), "h3c", "no printer of its own: the new default")
        XCTAssertEqual(printers.printerId(for: "current"), "current", "its own printer stays")
        XCTAssertEqual(printers.printerId(for: "gone"), "gone", "a missing printer needs a choice, never a silent move to the default")
        printers.destinations[1].aliases = ["old-h3c"]
        printers.defaultDestinationId = "old-h3c"
        XCTAssertEqual(printers.printerId(for: nil), "h3c")
    }

    #if canImport(AppKit)
    private let two: [DefaultPrinterPicker.Printer] = [.init(id: "current", name: "P1S"), .init(id: "h3c", name: "H3C")]

    @MainActor func testTheControlShowsTheSavedPrinterTheOneBeingSavedAndWhyItWasNot() {
        var chosen: [String] = []
        func picker(_ change: DefaultPrinterChange, saved: String? = "current", canChange: Bool = true) -> DefaultPrinterPicker {
            DefaultPrinterPicker(printers: two, saved: saved, change: change, canChange: canChange) { chosen.append($0) }
        }
        var change = DefaultPrinterChange()
        XCTAssertEqual(picker(change).selection.wrappedValue, "current")
        XCTAssertEqual(picker(change).words, "Projects without their own printer print on P1S. Projects with their own printer keep it.")
        picker(change).selection.wrappedValue = "h3c"
        XCTAssertEqual(chosen, ["h3c"])
        XCTAssertTrue(change.begin("h3c", saved: "current"))
        XCTAssertEqual(picker(change).selection.wrappedValue, "h3c")
        XCTAssertTrue(picker(change).words.contains("print on P1S"), "the words change only once it is saved")
        change.fail("Not saved.", saved: "current")
        XCTAssertEqual(picker(change).selection.wrappedValue, "current", "back to the saved printer")
        XCTAssertTrue(picker(.init(), saved: "h3c").words.contains("print on H3C"))
        XCTAssertTrue(picker(.init(), saved: "gone").words.contains("isn’t set up any more"))
        picker(.init(), canChange: false).selection.wrappedValue = "h3c"
        picker(.init()).selection.wrappedValue = "gone"
        XCTAssertEqual(chosen, ["h3c"], "nothing is sent to an older companion, or for a printer that isn't listed")
    }

    /// The companion refuses a printer that only shows its status, so the control lists it and never sends it.
    @MainActor func testAStatusOnlyPrinterIsListedButNeverChosen() {
        let watched = DefaultPrinterPicker.Printer(id: "watched", name: "Farm printer", statusOnly: true)
        var chosen: [String] = []
        func picker(_ saved: String?) -> DefaultPrinterPicker { .init(printers: two + [watched], saved: saved, change: .init()) { chosen.append($0) } }
        picker("current").selection.wrappedValue = "watched"
        XCTAssertEqual(chosen, [])
        picker("watched").selection.wrappedValue = "h3c"
        XCTAssertEqual(chosen, ["h3c"])
        XCTAssertTrue(picker("watched").words.hasPrefix("Farm printer shows its status only"))
        XCTAssertFalse(DefaultPrinterPicker.isUseful(printers: [two[0], watched], saved: "current"), "nothing else to choose")
        XCTAssertTrue(DefaultPrinterPicker.isUseful(printers: [two[0], watched], saved: "watched"))
    }

    @MainActor func testTheRowsAreVisibleInEveryState() async {
        func height(_ picker: DefaultPrinterPicker) -> CGFloat {
            NSHostingView(rootView: VStack(alignment: .leading) { picker }.frame(width: 360)).fittingSize.height
        }
        func picker(_ change: DefaultPrinterChange) -> DefaultPrinterPicker {
            DefaultPrinterPicker(printers: two, saved: "current", change: change) { _ in }
        }
        var change = DefaultPrinterChange()
        let idle = height(picker(change))
        XCTAssertGreaterThan(idle, 30)
        _ = change.begin("h3c", saved: "current")
        XCTAssertGreaterThan(height(picker(change)), idle, "Saving… is on screen")
        change.fail("Counterpart couldn’t save the default printer.", saved: "current")
        XCTAssertGreaterThan(height(picker(change)), idle, "why it wasn't saved is on screen")
    }

    /// The menu is the whole row, not only the printer's name at its end: its control is as wide as the row.
    @MainActor func testTheWholeRowIsTheMenuAndSaysTheDefault() {
        func picker(_ change: DefaultPrinterChange = .init(), saved: String? = "current") -> DefaultPrinterPicker {
            DefaultPrinterPicker(printers: two, saved: saved, change: change) { _ in }
        }
        XCTAssertEqual(picker().shown, "P1S")
        XCTAssertEqual(picker(saved: "gone").shown, "Choose a printer")
        var change = DefaultPrinterChange()
        _ = change.begin("h3c", saved: "current")
        XCTAssertEqual(picker(change).shown, "H3C", "the row shows the choice being saved")

        let host = NSHostingView(rootView: VStack(alignment: .leading) { picker() })
        XCTAssertGreaterThan(host.sizeThatFitsWidth(900), 890, "the row takes the width it is given")
    }

    @MainActor func testItIsOfferedOnlyWhenThereIsAChoiceAndTellsTwinsApart() {
        XCTAssertFalse(DefaultPrinterPicker.isUseful(printers: [], saved: "current"))
        XCTAssertFalse(DefaultPrinterPicker.isUseful(printers: [two[0]], saved: "current"))
        XCTAssertTrue(DefaultPrinterPicker.isUseful(printers: [two[0]], saved: "gone"))
        XCTAssertTrue(DefaultPrinterPicker.isUseful(printers: two, saved: "current"))
        XCTAssertTrue(DefaultPrinterPicker.isUseful(printers: two, saved: nil))
        let twins = [DefaultPrinterPicker.Printer(id: "a", name: "P1S", detail: "192.0.2.4"), .init(id: "b", name: "P1S", detail: "192.0.2.5"), .init(id: "c", name: "H3C", detail: "192.0.2.6")]
        let picker = DefaultPrinterPicker(printers: twins, saved: "a", change: .init()) { _ in }
        XCTAssertEqual(twins.map(picker.title), ["P1S · 192.0.2.4", "P1S · 192.0.2.5", "H3C"])
    }
    #endif
}

#if canImport(AppKit)
private extension NSHostingView {
    /// The width this view takes when offered `width`.
    func sizeThatFitsWidth(_ width: CGFloat) -> CGFloat {
        NSHostingController(rootView: rootView).sizeThatFits(in: CGSize(width: width, height: 400)).width
    }
}
#endif
