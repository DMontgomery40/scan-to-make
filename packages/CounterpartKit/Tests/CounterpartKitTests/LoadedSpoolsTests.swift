import XCTest
@testable import CounterpartKit
#if canImport(AppKit)
import AppKit
import SwiftUI
#endif

/// #912, David: "it only listed 4 slots of ams for the h3c even though it USED to list them all". Nine loaded docks, of which
/// the companion may say some can't be used now: every one is listed, and only the usable ones can be chosen or sent.
final class LoadedSpoolsTests: XCTestCase {
    private let id = "0b6f0f43-7c35-4b8a-9a3c-8f0b4c4b2a11"
    private let reason = "Its hotend hasn’t been verified."
    private func spool(_ slot: Int, suggested: Bool = false) -> [String: Any] {
        ["slot": slot, "colour": "#1020\(slot + 10)", "material": "PLA", "name": "PLA \(slot)", "filamentId": "GFA00", "destinationId": "h3c",
         "label": "Dock \(slot + 1)", "feed": "ams", "suggested": suggested]
    }
    private func blocked(_ slot: Int) -> [String: Any] { spool(slot).filter { $0.key != "suggested" }.merging(["reason": reason]) { $1 } }
    /// What the printer senses without knowing what it is: only the fields the companion always sends.
    private func sensed(_ slot: Int) -> [String: Any] { ["slot": slot, "label": "Dock \(slot + 1)", "feed": "ams", "destinationId": "h3c", "reason": reason] }

    private func client(_ reply: [String: Any]) throws -> (CompanionClient, FakeTransport) {
        let store = PairingStore(store: MemoryStore(), defaults: UserDefaults(suiteName: UUID().uuidString)!)
        try store.save(v2Record(), notify: false)
        let transport = FakeTransport { _, _ in json(200, reply) }
        return (CompanionClient(pairing: PairingClient(store: store, transport: transport), transport: transport), transport)
    }
    private func loaded(_ available: [[String: Any]], _ unavailable: [[String: Any]]? = nil, problem: String? = nil) async throws -> LoadedSpools {
        var reply: [String: Any] = ["filaments": available]
        reply["unavailable"] = unavailable; reply["problem"] = problem
        return try await client(reply).0.filaments(id)
    }
    /// A two-colour model whose parts are suggested `body` and `letters`.
    private func mapping(_ trays: [[String: Any]], _ unavailable: [[String: Any]]? = nil, problem: String? = nil, body: Int? = 0, letters: Int? = 6,
                         parts: Bool = true, version: String = "v1") async throws -> ColourMapping {
        var rows: [[String: Any]] = [["index": 1, "name": "body"], ["index": 2, "name": "letters"]]
        rows[0]["slot"] = body; rows[1]["slot"] = letters
        var reply: [String: Any] = ["filaments": parts ? rows : [], "trays": trays, "modelVersion": version]
        reply["unavailable"] = unavailable; reply["problem"] = problem
        return try await client(reply).0.colourMapping(id)
    }

    func testAllNineSpoolsCanBeChosen() async throws {
        for list in [nil, []] as [[[String: Any]]?] {
            let nine = try await loaded((0..<9).map { spool($0) }, list)
            XCTAssertEqual(nine.filaments.map(\.slot), Array(0..<9))
            XCTAssertFalse(nine.hasBlocked, "an older companion sends no list, a newer one may send an empty one")
            XCTAssertNil(nine.nothingToChoose)
            XCTAssertEqual(nine.slotCount, "AMS · 9 slots")
            let map = try await mapping((0..<9).map { spool($0) }, list)
            XCTAssertEqual(map.trays.count, 9)
            XCTAssertEqual(map.suggestedSlots, [1: 0, 2: 6])
            XCTAssertTrue(map.ready(slots: map.suggestedSlots))
        }
    }

    func testFiveBlockedSpoolsAreListedWithTheirReasonAndNeverChosen() async throws {
        let list = try await loaded((0..<4).map { spool($0) }, (4..<9).map { blocked($0) })
        XCTAssertEqual(list.filaments.map(\.slot), [0, 1, 2, 3])
        XCTAssertEqual(list.unavailable.map(\.slot), [4, 5, 6, 7, 8], "none is dropped")
        XCTAssertEqual(list.unavailable.map(\.reason), Array(repeating: reason, count: 5))
        XCTAssertEqual(list.unavailable[0].title, "Dock 5 · PLA 4")
        XCTAssertEqual(list.slotCount, "AMS · 4 of 9 available")
        XCTAssertNil(list.nothingToChoose)

        let map = try await mapping((0..<4).map { spool($0) }, (4..<9).map { blocked($0) })
        XCTAssertEqual(map.unavailable.count, 5)
        XCTAssertEqual(map.suggestedSlots, [1: 0], "dock 7 is blocked, so letters has no suggestion")
        XCTAssertNil(map.spools(slots: [1: 0, 2: 6]), "and can't be sent")
        XCTAssertFalse(map.ready(slots: map.suggestedSlots))
        XCTAssertTrue(map.ready(slots: [1: 0, 2: 3]), "a usable spool for every part")
    }

    func testABlockedSpoolIsNeverAChoiceEvenWhenItIsListedAsBoth() async throws {
        let list = try await loaded([spool(0), spool(1, suggested: true)], [blocked(1), blocked(1)])
        XCTAssertEqual(list.filaments.map(\.slot), [0])
        XCTAssertEqual(list.unavailable.map(\.slot), [1], "once")
        let map = try await mapping([spool(0), spool(6)], [blocked(6)])
        XCTAssertEqual(map.trays.map(\.slot), [0])
        XCTAssertEqual(map.suggestedSlots, [1: 0])
    }

    func testAllBlockedIsNotAnEmptyPrinterAndNothingIsReady() async throws {
        let said = "No loaded spool can print this now."
        for problem in [nil, said] {
            let list = try await loaded([], (0..<9).map { blocked($0) }, problem: problem)
            XCTAssertEqual(list.unavailable.count, 9)
            XCTAssertFalse(list.isEmpty)
            XCTAssertEqual(list.nothingToChoose, problem ?? "None of the loaded spools can be used now.")
            XCTAssertEqual(list.slotCount, "AMS · 0 of 9 available")
            let map = try await mapping([], (0..<9).map { blocked($0) }, problem: problem)
            XCTAssertEqual(map.suggestedSlots, [:])
            XCTAssertFalse(map.ready(slots: [1: 0, 2: 6]))
            // A model that doesn't name its parts has no rows to resolve: it waits too.
            let whole = try await mapping([], (0..<9).map { blocked($0) }, problem: problem, parts: false)
            XCTAssertFalse(whole.ready(slots: [:]))
            XCTAssertEqual(whole.stuck, problem ?? "None of the loaded spools can be used now.")
        }
        let empty = try await loaded([])
        XCTAssertTrue(empty.isEmpty)
        XCTAssertNil(empty.nothingToChoose, "nothing loaded is a different thing to say")
    }

    func testAProblemHoldsThePrintWhateverIsChosenUntilTheSpoolsAreReadAgain() async throws {
        // A one-colour model's list keeps the same rule: the reason holds beside spools that could be chosen.
        let list = try await loaded([spool(0), spool(1)], [blocked(6)], problem: "No loaded spool suits this model.")
        XCTAssertEqual(list.stuck, "No loaded spool suits this model.")
        let recovered = try await loaded([spool(0), spool(1)], [blocked(6)])
        XCTAssertNil(recovered.stuck, "a blocked spool alone doesn't hold the others")
        let map = try await mapping([spool(0), spool(1)], [blocked(6)], problem: "No loaded spool suits the letters.")
        XCTAssertEqual(map.problem, "No loaded spool suits the letters.")
        XCTAssertFalse(map.ready(slots: map.suggestedSlots))
        XCTAssertFalse(map.ready(slots: [1: 0, 2: 1]), "the companion refuses it whatever is chosen")
        XCTAssertEqual(map.stuck, "No loaded spool suits the letters.")
        let again = try await mapping([spool(0), spool(1)], [blocked(6)])
        XCTAssertTrue(again.ready(slots: again.slots(keeping: map, chosen: [1: 0, 2: 1])), "read again without the problem")
        XCTAssertNil(again.stuck)
        let whole = try await mapping([spool(0)], problem: "No loaded spool suits this model.", parts: false)
        XCTAssertFalse(whole.ready(slots: [:]))
        XCTAssertEqual(whole.stuck, "No loaded spool suits this model.")
        let older = try await mapping([spool(0)], parts: false)
        XCTAssertTrue(older.ready(slots: [:]), "the companion matches it, as before")
    }

    func testARereadKeepsAChoiceOnlyWhileThatSpoolIsStillAvailable() async throws {
        let before = try await loaded((0..<9).map { spool($0, suggested: $0 == 0) })
        let chosen = before.filaments[6]
        XCTAssertEqual(LoadedSpools.slot(keeping: chosen, in: before.filaments, suggested: 0), 6)
        let after = try await loaded((0..<4).map { spool($0) }, (4..<9).map { blocked($0) })
        XCTAssertNil(LoadedSpools.slot(keeping: chosen, in: after.filaments, suggested: 0), "blocked now: a fresh choice, not another spool")
        var swapped = spool(6); swapped["colour"] = "#FFFFFF"
        let replaced = try await loaded([swapped])
        XCTAssertNil(LoadedSpools.slot(keeping: chosen, in: replaced.filaments, suggested: 6), "another spool in its slot")
        // Recovered: with no choice left, the suggestion.
        XCTAssertEqual(LoadedSpools.slot(keeping: nil, in: before.filaments, suggested: 0), 0)
        XCTAssertNil(LoadedSpools.slot(keeping: nil, in: after.filaments, suggested: 6), "a suggestion that isn't a choice is none")

        let nine = try await mapping((0..<9).map { spool($0) }), four = try await mapping((0..<4).map { spool($0) }, (4..<9).map { blocked($0) })
        XCTAssertEqual(four.slots(keeping: nine, chosen: [1: 2, 2: 6]), [1: 2], "body keeps dock 3; dock 7 is blocked")
        XCTAssertEqual(nine.slots(keeping: four, chosen: [1: 2]), [1: 2, 2: 6], "recovered: letters gets its suggestion back")
        let corrected = try await mapping((0..<9).map { spool($0) }, version: "v2")
        XCTAssertEqual(corrected.slots(keeping: nine, chosen: [1: 2, 2: 3]), [1: 0, 2: 6], "another version of the model starts over")
    }

    func testASensedSpoolWithoutDetailsIsListedAsItIsAndAChoiceStaysStrict() async throws {
        let list = try await loaded([spool(0)], [sensed(4)])
        let dock = try XCTUnwrap(list.unavailable.first)
        XCTAssertEqual(dock.title, "Dock 5", "its place alone: nothing is made up")
        XCTAssertNil(dock.name); XCTAssertNil(dock.material); XCTAssertNil(dock.colour); XCTAssertNil(dock.filamentId); XCTAssertNil(dock.rgb)
        XCTAssertEqual(dock.reason, reason)
        let mapped = try await mapping([spool(0)], [sensed(4)])
        XCTAssertEqual(mapped.unavailable, [dock])
        for field in ["name", "material", "colour", "filamentId", "destinationId"] {
            do { _ = try await loaded([spool(0).filter { $0.key != field }]); XCTFail("a choice needs its \(field)") } catch {}
        }
        for field in ["slot", "label", "feed", "destinationId", "reason"] {
            do { _ = try await loaded([spool(0)], [sensed(4).filter { $0.key != field }]); XCTFail("a blocked spool needs its \(field)") } catch {}
        }
    }

    func testOnlyThisPrintersSpoolsCount() async throws {
        let mixed = try await loaded([spool(0), spool(1).merging(["destinationId": "p1s"]) { $1 }], [blocked(4), blocked(5).merging(["destinationId": "p1s"]) { $1 }])
        let mine = try mixed.checked(for: "h3c")
        XCTAssertEqual(mine.filaments.map(\.slot), [0]); XCTAssertEqual(mine.unavailable.map(\.slot), [4])
        XCTAssertThrowsError(try mixed.checked(for: "garage")) { XCTAssertEqual($0 as? SpoolReportError, .otherPrinter) }
        let twice = try await loaded([spool(0), spool(0)])
        XCTAssertThrowsError(try twice.checked(for: "h3c")) { XCTAssertEqual($0 as? SpoolReportError, .changed) }
        XCTAssertNoThrow(try LoadedSpools().checked(for: "h3c"))
        let onlyBlocked = try await loaded([], [blocked(4)]).checked(for: "h3c")
        XCTAssertEqual(onlyBlocked.unavailable.count, 1)
        let map = try await mapping([spool(0)], [blocked(4)])
        XCTAssertNoThrow(try map.check(for: "h3c"))
        XCTAssertThrowsError(try map.check(for: "p1s"))
    }

    /// The companion's replies for a printer whose external spool is loaded by hand, shared with Mac, Android and Linux.
    private func mixedFeeds(_ reply: String) throws -> [String: Any] {
        let all = try JSONSerialization.jsonObject(with: Data(contentsOf: repoRoot.appending(path: "packages/contracts/fixtures/mixed-feeds.json")))
        return try XCTUnwrap((all as? [String: Any])?[reply] as? [String: Any])
    }

    func testTwoFeedsPrintTogetherOnlyWhenTheCompanionSaysSo() async throws {
        let reply = try mixedFeeds("colours")
        let both = try await client(reply).0.colourMapping(id)
        XCTAssertEqual(both.suggestedSlots, [1: 0, 2: 254])
        XCTAssertFalse(both.mixesFeeds(slots: both.suggestedSlots))
        XCTAssertTrue(both.ready(slots: both.suggestedSlots))
        XCTAssertEqual(both.spools(slots: both.suggestedSlots)?.map(\.slot), [0, 254])
        XCTAssertFalse(both.ready(slots: [1: 0]), "every part still needs a spool")
        var refused = reply; refused["problem"] = "No loaded spool suits the letters."
        let held = try await client(refused).0.colourMapping(id)
        XCTAssertFalse(held.ready(slots: held.suggestedSlots), "and the companion's refusal still holds it")

        // An older companion doesn't say. A note about loading by hand says nothing about mixing.
        var silent = reply; silent["mixedFeeds"] = nil
        for older in [silent, reply.merging(["mixedFeeds": false]) { $1 }] {
            let one = try await client(older).0.colourMapping(id)
            XCTAssertTrue(one.mixesFeeds(slots: one.suggestedSlots))
            XCTAssertFalse(one.ready(slots: one.suggestedSlots))
            XCTAssertTrue(one.ready(slots: [1: 0, 2: 1]))
            XCTAssertTrue(one.ready(slots: [1: 254, 2: 254]))
            XCTAssertEqual(one.loadingNotes(slots: one.suggestedSlots).map(\.slot), [254])
        }
    }

    func testTheLoadingNoteFollowsTheChosenSpool() async throws {
        let said = "Load this spool by hand before you print."
        let external = SpoolLoadingNote(slot: 254, spool: "External · Red PLA Basic", note: said)
        let map = try await client(mixedFeeds("colours")).0.colourMapping(id)
        XCTAssertEqual(map.loadingNotes(slots: map.suggestedSlots), [external])
        XCTAssertNotNil(map.note(map.filaments[1], slots: map.suggestedSlots), "beside the printer MCP's own note, not instead of it")
        XCTAssertEqual(map.loadingNotes(slots: [1: 254]), [external], "chosen by the person, before every part has a spool")
        XCTAssertEqual(map.loadingNotes(slots: [1: 254, 2: 254]), [external], "one spool to load, said once")
        XCTAssertEqual(map.loadingNotes(slots: [1: 0, 2: 1]), [], "not for a spool that is only loaded")

        let list = try await client(mixedFeeds("spools")).0.filaments(id)
        XCTAssertNil(list.filaments[0].loadingNote)
        let chosen = list.filaments[1]
        XCTAssertEqual(chosen.loadingNote, external)
        // The same spool with other words, or none, is still the same spool.
        var quiet = chosen; quiet.manualFeedNote = " "
        XCTAssertNil(quiet.loadingNote)
        XCTAssertEqual(LoadedSpools.slot(keeping: chosen, in: [quiet], suggested: nil), 254)
    }

    /// The bodies of Estimate and then Print for these choices.
    private func sent(_ colour: PrintColour?, _ spools: [PrinterFilament] = []) async throws -> [[String: Any]] {
        let object: [String: Any] = ["id": id, "createdAtMs": 1, "updatedAtMs": 2, "state": "printing", "kind": "fit", "photos": [Any](), "title": "Clip", "instructions": "Clip"]
        let (mac, transport) = try client(["object": object, "destinationId": "p1s", "quality": "standard", "strength": "standard", "seconds": 40])
        let version = spools.isEmpty ? nil : "fixture-sign-v1"
        _ = try await mac.estimate(id, destinationId: "p1s", quality: .standard, strength: .standard, filaments: spools, filamentsModelVersion: version, colour: colour)
        _ = try await mac.print(id, choice: PrintChoice(colour: colour, filaments: spools, filamentsModelVersion: version))
        XCTAssertEqual(transport.calls.map { $0.request.url?.lastPathComponent }, ["estimate", "print"])
        return try transport.calls.map { try XCTUnwrap(JSONSerialization.jsonObject(with: $0.request.httpBody!) as? [String: Any]) }
    }

    /// The companion checks that the loading step a print needs is the one its sheet said: every chosen spool goes back with
    /// its own note, word for word, in the preview and in the print. An ordinary spool sends no key, as before.
    func testEstimateAndPrintReturnEachChosenSpoolsOwnLoadingNote() async throws {
        let ordinary: Set<String> = ["slot", "colour", "material", "name", "filamentId", "destinationId"]
        let map = try await client(mixedFeeds("colours")).0.colourMapping(id)
        let chosen = try XCTUnwrap(map.spools(slots: map.suggestedSlots))
        for body in try await sent(nil, chosen) {
            let spools = try XCTUnwrap(body["filaments"] as? [[String: Any]])
            XCTAssertEqual(spools.map { $0["slot"] as? Int }, [0, 254])
            XCTAssertEqual(Set(spools[0].keys), ordinary)
            XCTAssertEqual(Set(spools[1].keys), ordinary.union(["manualFeedNote"]))
            XCTAssertEqual(spools[1]["manualFeedNote"] as? String, "Load this spool by hand before you print.")
        }

        // One spool for the whole model, proposed by the printer and never touched. Its words go back as they came.
        var reply = try mixedFeeds("spools")
        let listed = try XCTUnwrap(reply["filaments"] as? [[String: Any]])
        let words = " Feed it until it stops.\nThen close the lid. "
        reply["filaments"] = [listed[1].merging(["suggested": true, "manualFeedNote": words]) { $1 }]
        let only = try await client(reply).0.filaments(id).filaments
        let slot = LoadedSpools.slot(keeping: nil, in: only, suggested: only.first { $0.suggested == true }?.slot)
        let proposed = try XCTUnwrap(only.first { $0.slot == slot })
        for body in try await sent(.tray(proposed)) {
            XCTAssertEqual((body["filament"] as? [String: Any])?["manualFeedNote"] as? String, words)
        }
        let black = try await client(mixedFeeds("spools")).0.filaments(id).filaments[0]
        for body in try await sent(.tray(black)) {
            XCTAssertEqual((body["filament"] as? [String: Any]).map { Set($0.keys) }, ordinary)
        }
    }

    /// The spools were read again and one of them now loads another way: it stays chosen, but the slice on screen isn't of it.
    func testAnotherLoadingNoteIsAnotherPreview() async throws {
        let reply = try mixedFeeds("colours")
        let before = try await client(reply).0.colourMapping(id)
        var trays = try XCTUnwrap(reply["trays"] as? [[String: Any]])
        trays[2]["manualFeedNote"] = "Load it into the right nozzle."
        let after = try await client(reply.merging(["trays": trays]) { $1 }).0.colourMapping(id)
        trays[2]["manualFeedNote"] = nil
        let ordinary = try await client(reply.merging(["trays": trays]) { $1 }).0.colourMapping(id)

        let slots = after.slots(keeping: before, chosen: before.suggestedSlots)
        XCTAssertEqual(slots, [1: 0, 2: 254], "still the spools that were chosen")
        XCTAssertEqual(after.spools(slots: slots)?.last?.manualFeedNote, "Load it into the right nozzle.", "with the note it has now")
        XCTAssertEqual(Set([before, after, ordinary].map { $0.signature(slots: slots) }).count, 3, "gained, lost or reworded")
        XCTAssertEqual(before.signature(slots: [1: 0, 2: 1]), after.signature(slots: [1: 0, 2: 1]), "a spool that isn't chosen changes nothing")
        XCTAssertNotEqual(before.signature(slots: [1: 0, 2: 1]), before.signature(slots: [1: 1, 2: 0]))

        // One spool: the sheets compare the choice itself, the iPhone's as text.
        let (said, unsaid) = try (PrintColour.tray(XCTUnwrap(before.trays.last)), PrintColour.tray(XCTUnwrap(ordinary.trays.last)))
        XCTAssertNotEqual(said, unsaid)
        XCTAssertNotEqual(String(describing: said), String(describing: unsaid))
    }

    // MARK: - Where the spools sit, and how their colours are drawn

    private func dock(_ n: Int, _ flow: String = "Standard") -> PrinterFilament {
        .init(slot: 27 + n, colour: "#102030", material: "PLA", name: "PLA Basic \(n)", filamentId: "GFA00", destinationId: "h3c",
              label: "AMS-3H \(n) · 0.4 mm \(flow)", feed: "ams")
    }
    private let outside = PrinterFilament(slot: 248, colour: "#00000000", material: "TPU", name: "Clear TPU", filamentId: "GFU00", destinationId: "h3c",
                                          label: "8-Ext", feed: "external")

    func testNineDocksKeepTheirPlacesAndTheExternalSpoolStaysApart() {
        // Reported out of order, with two docks blocked.
        let blocked = [3, 8].map { UnavailableSpool(slot: 27 + $0, label: "AMS-3H \($0) · 0.6 mm High Flow", feed: "ams", destinationId: "h3c", reason: reason) }
        let places = SpoolPlaces(.init(filaments: [outside] + [9, 1, 2, 4, 5, 6, 7].map { dock($0) }, unavailable: blocked))
        XCTAssertEqual(places.rack.map(\.label), (1...9).map { "AMS-3H \($0)" }, "every dock, in the rack's own order")
        XCTAssertEqual(places.rack.filter { $0.blocked != nil }.map(\.slot), [30, 35])
        XCTAssertEqual(places.rack[0].nozzle, "0.4 Std")
        XCTAssertEqual(places.rack[2].nozzle, "0.6 HF")
        XCTAssertNil(places.rack[2].name, "nothing is made up for a spool the printer can't name")
        XCTAssertEqual(places.columns, 3)
        XCTAssertEqual(places.external.map(\.label), ["8-Ext"], "neither dropped nor among the docks")
        XCTAssertEqual(places.external.first?.opacity, .clear)
    }

    func testABlockedOrOnlyExternalSpoolIsStillShown() {
        let blocked = UnavailableSpool(slot: 254, label: "External", feed: "external", destinationId: "p1s", reason: reason)
        let places = SpoolPlaces(.init(unavailable: [blocked]))
        XCTAssertTrue(places.rack.isEmpty); XCTAssertEqual(places.external.map(\.slot), [254])
        XCTAssertFalse(places.isEmpty)
        XCTAssertTrue(SpoolPlaces(.init()).isEmpty)
        let four = (0..<4).map { PrinterFilament(slot: $0, colour: "#ffffff", material: "PLA", name: "PLA", filamentId: "", destinationId: "p1s", label: "A\($0 + 1)", feed: "ams") }
        XCTAssertEqual(SpoolPlaces(.init(filaments: four)).columns, 4, "an ordinary AMS stays one row")
    }

    func testTheSpoolInUseIsFoundByNumberOrLabel() {
        let places = SpoolPlaces(.init(filaments: (1...9).map { dock($0) } + [outside]))
        for said in ["34", "AMS-3H 7", "AMS-3H 7 · 0.4 mm Standard"] { XCTAssertEqual(places.inUse(said)?.slot, 34, said) }
        XCTAssertEqual(places.inUse("8-Ext")?.slot, 248)
        XCTAssertNil(places.inUse(nil)); XCTAssertNil(places.inUse("")); XCTAssertNil(places.inUse("99"))
    }

    func testOnlyANozzleIsSplitFromALabel() {
        XCTAssertEqual(SpoolPlaces.split("AMS-3H 2 · 0.4 mm High Flow").nozzle, "0.4 HF")
        XCTAssertEqual(SpoolPlaces.split("Dock 1 · 0.6 mm").nozzle, "0.6")
        XCTAssertEqual(SpoolPlaces.split("Dock 1 · 0.4 mm TPU 2.85").nozzle, "0.4 TPU 2.85", "an unknown kind is kept in full")
        for whole in ["A1", "8-Ext", "Left · AMS"] {
            XCTAssertEqual(SpoolPlaces.split(whole).label, whole); XCTAssertNil(SpoolPlaces.split(whole).nozzle)
        }
    }

    func testEachOpacityIsDrawnItsOwnWay() {
        let opaque = FilamentSwatchStyle(.opaque), translucent = FilamentSwatchStyle(.translucent), clear = FilamentSwatchStyle(.clear)
        XCTAssertEqual(opaque.tint, 1); XCTAssertFalse(opaque.showsBackdrop)
        XCTAssertEqual(translucent.tint, 0.55); XCTAssertTrue(translucent.showsBackdrop && translucent.glossyRim)
        XCTAssertEqual(clear.tint, 0, "#00000000 never paints black"); XCTAssertTrue(clear.showsBackdrop && clear.glossyRim)
    }

    #if canImport(AppKit)
    @MainActor func testEveryLoadingNoteTakesUpRoom() {
        func height(_ notes: [SpoolLoadingNote]) -> CGFloat {
            NSHostingView(rootView: SpoolLoadingNotes(notes).frame(width: 320)).fittingSize.height
        }
        let short = SpoolLoadingNote(slot: 254, spool: "External", note: "Load it by hand.")
        let long = SpoolLoadingNote(slot: 255, spool: "External 2", note: String(repeating: "Feed this spool by hand until it reaches the nozzle. ", count: 4))
        XCTAssertGreaterThan(height([short]), 20)
        XCTAssertGreaterThan(height([long]), height([short]) + 20, "a long one wraps, never cut off")
        XCTAssertGreaterThan(height([short, long]), height([long]) + 20)
    }

    @MainActor func testAClearSpoolIsNeverDrawnBlack() throws {
        /// The disc's average red, green and blue, 0…1.
        func average(_ opacity: FilamentOpacity, _ red: Double, _ green: Double, _ blue: Double) throws -> [Double] {
            let renderer = ImageRenderer(content: FilamentSwatch(red: red, green: green, blue: blue, opacity: opacity, size: 48))
            let image = NSBitmapImageRep(cgImage: try XCTUnwrap(renderer.cgImage))
            var sums = [0.0, 0, 0], count = 0.0
            for x in 14..<34 { for y in 14..<34 {
                let colour = try XCTUnwrap(image.colorAt(x: x, y: y)?.usingColorSpace(.sRGB))
                sums[0] += colour.redComponent; sums[1] += colour.greenComponent; sums[2] += colour.blueComponent; count += 1
            } }
            return sums.map { $0 / count }
        }
        XCTAssertLessThan(try average(.opaque, 0, 0, 0)[0], 0.05)
        XCTAssertGreaterThan(try average(.clear, 0, 0, 0)[0], 0.5)
        let pink = try average(.translucent, 1, 0.3, 0.6), solid = try average(.opaque, 1, 0.3, 0.6)
        XCTAssertGreaterThan(pink[0], pink[1] + 0.2, "still reads pink")
        XCTAssertGreaterThan(pink[1], solid[1] + 0.08, "and lighter than the solid colour")
    }

    @MainActor func testEveryBlockedSpoolAndItsReasonTakesUpRoom() async throws {
        func height(_ spools: [UnavailableSpool], _ problem: String? = nil) -> CGFloat {
            NSHostingView(rootView: UnavailableSpools(spools, problem: problem).frame(width: 320)).fittingSize.height
        }
        let nine = try await loaded([], (0..<8).map { blocked($0) } + [sensed(8)]).unavailable
        XCTAssertGreaterThan(height(nine), height(Array(nine.prefix(4))) + 100, "no cap at four")
        XCTAssertGreaterThan(height(nine, "No loaded spool can print this now."), height(nine))
        let quiet = UnavailableSpool(slot: 0, label: "Dock 1", feed: "ams", destinationId: "h3c", reason: "")
        XCTAssertGreaterThan(height([nine[0]]), height([quiet]) - 1)
    }
    #endif

    func testFilamentMenuDecodesOptionalNoticeAndPreservesItAcrossChecked() async throws {
        let notice = "Camera case needs TPU 90A, which isn't loaded."
        let withNotice = try await client(["filaments": [spool(0)], "notice": notice]).0.filaments(id)
        XCTAssertEqual(withNotice.notice, notice)
        XCTAssertFalse(withNotice.isEmpty)
        let checked = try withNotice.checked(for: "h3c")
        XCTAssertEqual(checked.notice, notice)

        let blankNotice = try await client(["filaments": [spool(0)], "notice": "   "]).0.filaments(id)
        XCTAssertNil(blankNotice.notice)

        let withoutNotice = try await client(["filaments": [spool(0)]]).0.filaments(id)
        XCTAssertNil(withoutNotice.notice)

        let mapped = try await client([
            "filaments": [["index": 1, "name": "body", "slot": 0]],
            "trays": [spool(0)],
            "notice": notice,
        ]).0.colourMapping(id)
        XCTAssertEqual(mapped.notice, notice)
        XCTAssertEqual(mapped.report.notice, notice)
    }

    func testResumeDecodesOnFilamentMenuAndColourMappingPreservesCheckedAndGuardsUserEditsAndCapabilities() async throws {
        let single = try await client([
            "filaments": [spool(3).merging(["colour": "#EE5500", "suggested": true]) { $1 }],
            "resume": [
                "quality": "fine",
                "strength": "strong",
                "copies": 3,
                "pauseBeforeLayers": [155, 42, 155, 1],
                "libraryFilamentId": "lib-matte-orange",
            ],
        ]).0.filaments(id)
        let resume = try XCTUnwrap(single.resume)
        XCTAssertEqual(resume.quality, .fine)
        XCTAssertEqual(resume.strength, .strong)
        XCTAssertEqual(resume.copies, 3)
        XCTAssertEqual(resume.pauseBeforeLayers, [42, 155], "deduped, sorted, layers < 2 dropped")
        XCTAssertEqual(resume.libraryFilamentId, "lib-matte-orange")
        XCTAssertEqual(try single.checked(for: "h3c").resume, resume)

        // Older companion without `resume` decodes cleanly with nil.
        let older = try await client(["filaments": [spool(0)]]).0.filaments(id)
        XCTAssertNil(older.resume)

        // Out-of-range copies or unknown enum values degrade field-by-field instead of failing the whole menu.
        let malformed = try await client([
            "filaments": [spool(0)],
            "resume": ["quality": "ultra", "strength": "max", "copies": 999, "libraryFilamentId": "   "],
        ]).0.filaments(id)
        XCTAssertNil(malformed.resume?.quality)
        XCTAssertEqual(malformed.resume?.strength, .max)
        XCTAssertNil(malformed.resume?.copies)
        XCTAssertNil(malformed.resume?.libraryFilamentId)

        // Multi-part ColourMapping preserves positional libraryFilamentIds (including nil gaps).
        let mapped = try await client([
            "filaments": [["index": 1, "name": "shell", "slot": 0], ["index": 2, "name": "pad", "slot": 1]],
            "trays": [spool(0), spool(1)],
            "resume": [
                "quality": "draft",
                "strength": "standard",
                "copies": 2,
                "libraryFilamentIds": [NSNull(), "lib-tpu-90a"],
            ],
        ]).0.colourMapping(id)
        XCTAssertEqual(mapped.resume?.libraryFilamentIds, [nil, "lib-tpu-90a"])
        XCTAssertEqual(mapped.report.resume, mapped.resume)

        // Initial apply wins over stale defaults when user hasn't edited and capabilities allow it.
        let applied = try XCTUnwrap(PrintPreviewPresentation.resumeUpdate(
            from: resume,
            slicedOriginal: false,
            offersQuality: true, offersStrength: true, offersCopies: true, offersPauses: true, offersCustomFilaments: true,
            qualityPicked: false, strengthPicked: false, userEditedCopies: false, userEditedPauses: false, userEditedProfile: false
        ))
        XCTAssertEqual(applied.quality, .fine)
        XCTAssertEqual(applied.strength, .strong)
        XCTAssertEqual(applied.copies, 3)
        XCTAssertEqual(applied.pauseBeforeLayers, [42, 155])
        XCTAssertEqual(applied.libraryFilamentId, .some("lib-matte-orange"))

        // User edits and capability restrictions are never clobbered.
        let guarded = try XCTUnwrap(PrintPreviewPresentation.resumeUpdate(
            from: resume,
            slicedOriginal: false,
            offersQuality: true, offersStrength: false, offersCopies: false, offersPauses: true, offersCustomFilaments: true,
            qualityPicked: true, strengthPicked: false, userEditedCopies: false, userEditedPauses: true, userEditedProfile: true
        ))
        XCTAssertNil(guarded.quality, "user picked quality")
        XCTAssertNil(guarded.strength, "printer does not offer strength")
        XCTAssertNil(guarded.copies, "printer does not offer copies")
        XCTAssertNil(guarded.pauseBeforeLayers, "user edited pauses")
        XCTAssertTrue(guarded.libraryFilamentId == nil, "user picked profile")

        // Already-sliced original ignores resume completely.
        XCTAssertNil(PrintPreviewPresentation.resumeUpdate(
            from: resume, slicedOriginal: true,
            offersQuality: true, offersStrength: true, offersCopies: true, offersPauses: true, offersCustomFilaments: true,
            qualityPicked: false, strengthPicked: false, userEditedCopies: false, userEditedPauses: false, userEditedProfile: false
        ))

        // Positional multi-part libraryFilamentIds maps by filament index and skips user-edited parts.
        let multiUpdate = try XCTUnwrap(PrintPreviewPresentation.resumeUpdate(
            from: mapped.resume, slicedOriginal: false,
            offersQuality: true, offersStrength: true, offersCopies: true, offersPauses: true, offersCustomFilaments: true,
            qualityPicked: false, strengthPicked: false, userEditedCopies: false, userEditedPauses: false, userEditedProfile: false,
            userEditedPartProfiles: [1], filamentIndices: [1, 2]
        ))
        XCTAssertTrue(multiUpdate.partLibraryFilamentIds?[1] == nil, "part 1 was edited by user")
        XCTAssertEqual(multiUpdate.partLibraryFilamentIds?[2], .some("lib-tpu-90a"))
        // Resumed preview without manual stops (omitted or explicit `[]`) must clear stale last-print stops,
        // unless the user edited stops or the printer doesn't offer layer pauses.
        XCTAssertEqual(multiUpdate.pauseBeforeLayers, [], "omitted pauseBeforeLayers on resume clears old manual stops")
        let explicitEmpty = try XCTUnwrap(PrintPreviewPresentation.resumeUpdate(
            from: PrintResumeSettings(quality: .standard, strength: .standard, copies: 1, pauseBeforeLayers: []),
            slicedOriginal: false,
            offersQuality: true, offersStrength: true, offersCopies: true, offersPauses: true, offersCustomFilaments: true,
            qualityPicked: false, strengthPicked: false, userEditedCopies: false, userEditedPauses: false, userEditedProfile: false
        ))
        XCTAssertEqual(explicitEmpty.pauseBeforeLayers, [], "empty pauseBeforeLayers on resume clears old manual stops")
        let noPauseCap = try XCTUnwrap(PrintPreviewPresentation.resumeUpdate(
            from: PrintResumeSettings(quality: .standard, strength: .standard, copies: 1, pauseBeforeLayers: [5]),
            slicedOriginal: false,
            offersQuality: true, offersStrength: true, offersCopies: true, offersPauses: false, offersCustomFilaments: true,
            qualityPicked: false, strengthPicked: false, userEditedCopies: false, userEditedPauses: false, userEditedProfile: false
        ))
        XCTAssertNil(noPauseCap.pauseBeforeLayers, "must not restore manual stops when printer does not offer them")
    }

    func testDesignRevisionSpoolReplacementNoticeClearMultiFeedAliasesAndUnrelatedBlockedExternal() async throws {
        // 1. Two PLA Matte spools with identical filamentId GFA01 in slots 2 & 4 (different colours),
        //    plus an unrelated blocked 8-Ext spool (slot 248) and another printer/alias spool mixed in.
        let ams2: [String: Any] = ["slot": 2, "label": "AMS-3H 3", "feed": "ams", "destinationId": "h3c",
                                   "name": "Charcoal PLA Matte", "material": "PLA Matte", "colour": "#112233", "filamentId": "GFA01"]
        let ams4: [String: Any] = ["slot": 4, "label": "AMS-3H 5", "feed": "ams", "destinationId": "h3c",
                                   "name": "Terracotta PLA Matte", "material": "PLA Matte", "colour": "#EE5500", "filamentId": "GFA01", "suggested": true]
        let otherAlias: [String: Any] = ["slot": 0, "label": "A1", "feed": "ams", "destinationId": "h3c-lan",
                                         "name": "Other Alias Spool", "material": "PLA", "colour": "#FFFFFF", "filamentId": "GFA00"]
        let blocked8Ext: [String: Any] = ["slot": 248, "label": "8-Ext", "feed": "external", "destinationId": "h3c",
                                          "reason": "TPU 90A requires 0.6 mm or TPU285 dock", "name": "TPU 90A", "material": "TPU 90A", "colour": "#66C7FF"]
        let initialMenu = try await client([
            "filaments": [ams2, ams4, otherAlias],
            "unavailable": [blocked8Ext],
            "resume": ["quality": "fine", "strength": "strong", "copies": 2, "libraryFilamentId": "lib-terracotta"],
        ]).0.filaments(id)

        // Filtering for canonical "h3c" excludes alias "h3c-lan", keeps AMS 2 & 4 and unrelated blocked 8-Ext,
        // preserves resume, and is NOT stuck because usable AMS spools exist.
        let checked = try initialMenu.checked(for: "h3c")
        XCTAssertEqual(checked.filaments.map(\.slot), [2, 4])
        XCTAssertEqual(checked.unavailable.map(\.slot), [248])
        XCTAssertNil(checked.stuck, "unrelated blocked 8-Ext must not block usable AMS slots")
        XCTAssertEqual(checked.resume?.libraryFilamentId, "lib-terracotta")
        XCTAssertThrowsError(try initialMenu.checked(for: "p1s")) { XCTAssertEqual($0 as? SpoolReportError, .otherPrinter) }

        // Initial suggestion picks AMS 4 (not AMS 2).
        let pickedSlot = PrintPreviewPresentation.initialSingleSpoolSlot(menu: checked, for: "h3c")
        XCTAssertEqual(pickedSlot, 4)
        let pickedSpool = try XCTUnwrap(checked.filaments.first { $0.slot == 4 })

        // 2. Spool replaced in slot 4 with a different colour: keeping previous returns nil (never silently reuses slot 4).
        let ams4Replaced: [String: Any] = ["slot": 4, "label": "AMS-3H 5", "feed": "ams", "destinationId": "h3c",
                                           "name": "Black PLA Matte", "material": "PLA Matte", "colour": "#000000", "filamentId": "GFA01"]
        let afterReplace = try await client(["filaments": [ams2, ams4Replaced], "unavailable": [blocked8Ext]]).0.filaments(id).checked(for: "h3c")
        XCTAssertNil(PrintPreviewPresentation.initialSingleSpoolSlot(menu: afterReplace, for: "h3c", keeping: pickedSpool, userPicked: true))

        // 3. Design revision introduces a notice with no suggestion: drops both automatic and earlier manual choice.
        let notice = "This design calls for PETG Translucent, which isn't loaded."
        let withNotice = try await client([
            "filaments": [ams2, ams4.merging(["suggested": false]) { $1 }],
            "unavailable": [blocked8Ext],
            "notice": notice,
        ]).0.filaments(id).checked(for: "h3c")
        XCTAssertNil(PrintPreviewPresentation.initialSingleSpoolSlot(menu: withNotice, for: "h3c", keeping: pickedSpool, userPicked: false))
        XCTAssertNil(PrintPreviewPresentation.initialSingleSpoolSlot(menu: withNotice, for: "h3c", keeping: pickedSpool, userPicked: true, previousNotice: nil))
        // Manual override chosen *under* that notice survives Read Again with the same notice.
        XCTAssertEqual(PrintPreviewPresentation.initialSingleSpoolSlot(menu: withNotice, for: "h3c", keeping: pickedSpool, userPicked: true, previousNotice: notice), 4)
        // Once user loads PETG and refreshes (notice clears, new suggested slot 7), stale notice clears and slot 7 wins.
        let petg7: [String: Any] = ["slot": 7, "label": "AMS-3H 8", "feed": "ams", "destinationId": "h3c",
                                    "name": "Teal PETG Translucent", "material": "PETG Translucent", "colour": "#77EDD780", "filamentId": "GFG01", "suggested": true]
        let refreshed = try await client(["filaments": [ams2, ams4.merging(["suggested": false]) { $1 }, petg7], "unavailable": [blocked8Ext]]).0.filaments(id).checked(for: "h3c")
        XCTAssertNil(refreshed.notice)
        XCTAssertEqual(PrintPreviewPresentation.initialSingleSpoolSlot(menu: refreshed, for: "h3c", keeping: pickedSpool, userPicked: true, previousNotice: notice), 7)

        // 4. Multi-feed ColourMapping: mixedFeeds=true allows AMS + External even with unrelated blocked 8-Ext;
        //    mixedFeeds=false blocks mixing feeds; signature changes on spool replacement so stale sliceSha256 cannot stick.
        let extTpu: [String: Any] = ["slot": 254, "label": "TPU Dock", "feed": "external", "destinationId": "h3c",
                                     "name": "TPU 90A", "material": "TPU 90A", "colour": "#66C7FF", "filamentId": "GFU03"]
        let mixedMap = try await client([
            "filaments": [["index": 1, "name": "shell", "slot": 4], ["index": 2, "name": "pad", "slot": 254]],
            "trays": [ams2, ams4, extTpu],
            "unavailable": [blocked8Ext],
            "modelVersion": "v2",
            "mixedFeeds": true,
        ]).0.colourMapping(id)
        try mixedMap.check(for: "h3c")
        let slotsV2 = mixedMap.suggestedSlots
        XCTAssertEqual(slotsV2, [1: 4, 2: 254])
        XCTAssertFalse(mixedMap.mixesFeeds(slots: slotsV2))
        XCTAssertTrue(mixedMap.ready(slots: slotsV2))

        // Same spools on a printer with mixedFeeds=false refuses mixing AMS + External.
        let singleFeedMap = ColourMapping(filaments: mixedMap.filaments, trays: mixedMap.trays, modelVersion: "v2",
                                          unavailable: mixedMap.unavailable, mixedFeeds: false)
        XCTAssertTrue(singleFeedMap.mixesFeeds(slots: slotsV2))
        XCTAssertFalse(singleFeedMap.ready(slots: slotsV2))

        // Design revision (modelVersion v2 -> v3) resets prior mapping choices and signature changes when slot changes.
        let sigV2 = mixedMap.signature(slots: slotsV2)
        let sigAlt = mixedMap.signature(slots: [1: 2, 2: 254])
        XCTAssertNotEqual(sigV2, sigAlt, "changing spool must change preview signature so stale sliceSha256 cannot be reused")
        let v3Map = ColourMapping(
            filaments: [ModelColourFilament(index: 1, name: "shell", slot: 2), ModelColourFilament(index: 2, name: "pad", slot: 254)],
            trays: mixedMap.trays, modelVersion: "v3", unavailable: mixedMap.unavailable, mixedFeeds: true
        )
        XCTAssertEqual(v3Map.slots(keeping: mixedMap, chosen: [1: 4, 2: 254]), [1: 2, 2: 254], "new modelVersion adopts new suggested slots")
    }
}
