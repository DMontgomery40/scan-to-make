import XCTest
import CounterpartKit
@testable import ScanToMake

/// The Filament Library with real slicer settings, a printer's slots, Print Together from Home, and What's New.
@MainActor final class FilamentAndPlateTests: XCTestCase {
    private func spool(_ slot: Int, _ label: String, feed: String = "ams", material: String = "PLA") -> PrinterFilament {
        .init(slot: slot, colour: "#102030", material: material, name: "\(material) \(slot)", filamentId: "GFA00", destinationId: "h3c", label: label, feed: feed)
    }
    private func places(_ spools: PrinterFilament...) -> SpoolPlaces { SpoolPlaces(.init(filaments: spools)) }

    // MARK: Slots

    func testASlotIsAddressedAsThePrinterMCPNumbersIt() throws {
        let ams = places(spool(0, "A1"), spool(5, "B2"))
        XCTAssertEqual(SpoolSlotAddress(slot: 5, in: ams).map { [$0.amsId, $0.trayId] }, [1, 1])
        let rack = places(spool(28, "AMS-3H 1"), spool(36, "AMS-3H 9"), spool(248, "8-Ext", feed: "external"))
        XCTAssertEqual(SpoolSlotAddress(slot: 28, in: rack).map { [$0.amsId, $0.trayId] }, [32, 0])
        XCTAssertEqual(SpoolSlotAddress(slot: 36, in: rack).map { [$0.amsId, $0.trayId] }, [32, 8])
        XCTAssertNil(SpoolSlotAddress(slot: 248, in: rack), "the MCP takes no declaration for a feed beside the rack")
        XCTAssertNil(SpoolSlotAddress(slot: 254, in: rack))
        XCTAssertEqual(SpoolSlotAddress(slot: 129, in: ams).map { [$0.amsId, $0.trayId] }, [129, 0])

        let one = try XCTUnwrap(SpoolSlotAddress(slot: 254, in: places(spool(254, "External", feed: "external"))))
        XCTAssertTrue(one.external); XCTAssertNil(one.nozzle, "a one-nozzle printer refuses a nozzle")
        let two = places(spool(254, "Left", feed: "external"), spool(255, "Right", feed: "external"))
        XCTAssertEqual(SpoolSlotAddress(slot: 254, in: two)?.nozzle, "deputy")
        XCTAssertEqual(SpoolSlotAddress(slot: 255, in: two)?.nozzle, "main")
    }

    private func store(_ mac: SpoolMac) async -> ProjectsStore {
        let pairing = PairingClient(store: PairingStore(store: Fixtures.store()), transport: mac)
        let store = ProjectsStore(mac: MacConnection(client: CompanionClient(pairing: pairing, transport: mac)), pairing: pairing)
        await store.loadPrinters()
        return store
    }

    func testSpoolsAreReadFromThePrinterWithoutAnyProjectAndNeverFromOneThatIsOff() async throws {
        let mac = SpoolMac(), store = await store(mac)
        store.macCapabilities = ["printerFilaments", "printerSlotDeclare"]
        XCTAssertTrue(store.projects.isEmpty)
        await store.loadSpools()
        XCTAssertEqual(store.spools["h3c"]?.filaments.map(\.slot), [28])
        let asked = await mac.requested
        XCTAssertTrue(asked.contains("GET /v1/objects/printers/h3c/filaments"))
        XCTAssertFalse(asked.contains { $0.contains("printers/off/filaments") }, "an offline printer isn't asked")
        XCTAssertNil(store.spools["off"])

        await mac.stopAnswering()
        await store.loadSpools(only: "h3c")
        XCTAssertEqual(store.spools["h3c"]?.filaments.map(\.slot), [28], "a failed read keeps what was known")
        XCTAssertNotNil(store.spoolProblems["h3c"])
    }

    func testAnOlderMacIsAskedThroughAProjectOnly() async throws {
        let mac = SpoolMac(), store = await store(mac)
        await store.loadSpools()
        let asked = await mac.requested
        XCTAssertFalse(asked.contains { $0.hasSuffix("/filaments") }, "it has no printer route, and there is no project")
    }

    func testSettingAndClearingASlotSendsItsAddressAndShowsTheAnswer() async throws {
        let mac = SpoolMac(), store = await store(mac)
        store.macCapabilities = ["printerFilaments", "printerSlotDeclare"]
        await store.loadSpools()
        let address = try XCTUnwrap(SpoolSlotAddress(slot: 28, in: SpoolPlaces(try XCTUnwrap(store.spools["h3c"]))))
        try await store.declareSlot(address, on: "h3c", library: "22222222-2222-4222-8222-222222222222")
        XCTAssertEqual(store.spools["h3c"]?.filaments.first?.name, "Rose Glass")
        var body = await mac.lastBody
        XCTAssertEqual(body?["amsId"] as? Int, 32); XCTAssertEqual(body?["trayId"] as? Int, 0)
        XCTAssertEqual(body?["libraryFilamentId"] as? String, "22222222-2222-4222-8222-222222222222"); XCTAssertNil(body?["clear"])
        try await store.declareSlot(address, on: "h3c", library: nil)
        body = await mac.lastBody
        XCTAssertEqual(body?["clear"] as? Bool, true); XCTAssertNil(body?["libraryFilamentId"])
        await mac.refuse()
        do { try await store.declareSlot(address, on: "h3c", library: nil); XCTFail("refused") }
        catch let failure as CompanionError { XCTAssertEqual(failure.message, SpoolMac.refusal, "in the printer MCP's words") }
    }

    // MARK: Library

    func testMaterialsCompareByPolymerAsTheMacDoes() {
        for (material, family) in ["PLA Wood": "PLA", "pla+": "PLA", "PLA-CF": "PLA-CF", "PLA CF": "PLA-CF", "PETG Translucent": "PETG", "PET-G": "PETG", "PET-G Translucent": "PETG", "PET-G+": "PETG", "PET-G CF": "PETG-CF", "PETG-GF": "PETG-CF", "PET-GF": "PET-GF", "PA6-CF": "PA-CF",
                                   "Nylon": "PA", "PAHT": "PA", "PC": "PC", "PCTG": "PCTG", "TPU 85A": "TPU", "ASA": "ASA", " hips ": "HIPS"] {
            XCTAssertEqual(FilamentWords.family(material), family, material)
        }
        let library = [SpareFilament(id: "a", material: "PLA Wood", colour: "#111111"), .init(id: "b", material: "PETG", colour: "#111111"), .init(id: "c", material: "PLA-CF", colour: "#111111")]
        XCTAssertTrue(FilamentWords.compatible(library, with: "PLA", approved: []).isEmpty)
        let nylon = SpareFilament(id: "n", material: "PA612-CF", colour: "#101010")
        XCTAssertEqual(FilamentWords.compatible(library + [nylon], with: "PA-CF", approved: ["n"]).map(\.id), ["n"])
        XCTAssertEqual(FilamentWords.compatible(library, with: "PLA").map(\.id), ["a"], "never a carbon blend's or another polymer's temperatures")
        XCTAssertEqual(FilamentWords.compatible(library, with: nil).map(\.id), ["a", "b", "c"], "a printer that doesn't say what is loaded")
    }

    func testSearchAndSummaryNameWhatAFilamentIs() {
        let rose = SpareFilament(id: "a", material: "PETG", colour: "#F48FB180", name: "Rose Glass", vendor: "Bambu Lab", settings: .init(nozzleTemp: 248, bedTempTextured: 72, maxVolumetricSpeed: 6))
        for query in ["", "rose", "bambu petg", "translucent"] { XCTAssertTrue(FilamentWords.matches(rose, query), query) }
        XCTAssertFalse(FilamentWords.matches(rose, "rose pla"))
        XCTAssertEqual(FilamentWords.detail(rose), "Bambu Lab · PETG")
        XCTAssertEqual(FilamentWords.detail(.init(id: "a", material: "PETG", colour: "#F48FB180", name: "Rose", finish: "Translucent")), "PETG", "the badge says it")
        XCTAssertEqual(rose.settingsSummary, "248°C / 72°C · 6 mm³/s")
        XCTAssertEqual(FilamentWords.detail(.init(id: "b", material: "PETG", colour: "#00000000")), "No color", "never a black hex")
    }

    private let teal = FilamentPreset(id: "My Teal @H3C", displayName: "My Teal", vendor: "Overture", material: "PETG", source: "user", filamentId: "P1", defaultColour: "#2FB5A080",
                                      defaultOpacity: .translucent, settings: .init(nozzleTempInitial: 250, nozzleTemp: 248, flowRatio: 0.95, retractionLength: 0.8, wipe: true, dryingHours: 8))

    func testAPresetFillsEverythingAndASecondOneReplacesIt() {
        var draft = FilamentDraft(.init())
        XCTAssertNotNil(draft.problem, "a material is needed")
        draft.apply(teal)
        XCTAssertNil(draft.problem)
        var saved = draft.saved
        XCTAssertEqual(saved.settings, teal.settings, "every slicer setting, unchanged")
        XCTAssertEqual([saved.material, saved.vendor, saved.name, saved.basePreset], ["PETG", "Overture", "My Teal", "My Teal @H3C"])
        XCTAssertEqual(saved.opacity, .translucent); XCTAssertEqual(saved.hex, "#2FB5A080")
        draft.apply(.init(id: "Basic", displayName: "Bambu PLA Basic", vendor: "Bambu Lab", material: "PLA", source: "system", settings: .init(nozzleTemp: 220)))
        saved = draft.saved
        XCTAssertEqual(saved.name, "Bambu PLA Basic", "the first preset's name went with it")
        XCTAssertEqual(saved.settings, .init(nozzleTemp: 220)); XCTAssertEqual(saved.hex, "#2FB5A0")
        draft.form.name = "Mine"
        draft.apply(teal)
        XCTAssertEqual(draft.saved.name, "Mine", "a name you typed stays")
    }

    func testLibraryInventorySeparatesDuplicatePhysicalSlotsLabelsUniqueMatchesAndHandlesOlderCompanions() throws {
        let json = """
        {
          "filaments": [
            {"slot": 2, "label": "A3", "feed": "ams", "destinationId": "h3c", "name": "Charcoal PLA Matte", "material": "PLA Matte", "colour": "#112233", "filamentId": "GFA01", "libraryFilamentId": "lib-charcoal"},
            {"slot": 4, "label": "B1", "feed": "ams", "destinationId": "h3c", "name": "Terracotta PLA Matte", "material": "PLA Matte", "colour": "#EE5500", "filamentId": "GFA01"}
          ],
          "unavailable": [
            {"slot": 5, "label": "B2", "feed": "ams", "destinationId": "h3c", "reason": "Nozzle 0.2 mm cannot print CF", "name": "PLA-CF", "material": "PLA-CF", "colour": "#222222"}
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

        // Older companion without libraryFilamentId produces no false loaded badges.
        let olderJson = """
        {"filaments": [{"slot": 2, "label": "A3", "feed": "ams", "destinationId": "h3c", "name": "Charcoal PLA Matte", "material": "PLA Matte", "colour": "#112233", "filamentId": "GFA01"}]}
        """
        let older = try JSONDecoder().decode(LoadedSpools.self, from: Data(olderJson.utf8))
        XCTAssertTrue(FilamentLibraryInventory.loadedSlotLabelsByLibraryId(in: older, saved: saved).isEmpty)

        // Search filters loaded slots (including slot labels and filamentId) and blocked reasons.
        XCTAssertTrue(FilamentLibraryInventory.matchesLoaded(report.filaments[0], "A3 charcoal"))
        XCTAssertTrue(FilamentLibraryInventory.matchesLoaded(report.filaments[1], "GFA01 terracotta"))
        XCTAssertFalse(FilamentLibraryInventory.matchesLoaded(report.filaments[0], "terracotta"))
        XCTAssertTrue(FilamentLibraryInventory.matchesUnavailable(report.unavailable[0], "0.2 mm"))
    }

    func testLiveSpoolsStateDropsOutOfOrderRepliesAndTracksStaleOfflineAndPrinterSwitch() {
        var state = LiveSpoolsState()
        let first = state.beginLoad(for: "h3c")
        let second = state.beginLoad(for: "p1s")
        let h3cReport = LoadedSpools(filaments: [spool(2, "A3")])
        let p1sReport = LoadedSpools(filaments: [spool(0, "A1")])

        // Out-of-order reply from previous printer is ignored.
        state.finishLoad(generation: first, printerId: "h3c", result: .success(h3cReport))
        XCTAssertNil(state.report)
        XCTAssertTrue(state.loading)

        // Current printer reply applies cleanly.
        state.finishLoad(generation: second, printerId: "p1s", result: .success(p1sReport))
        XCTAssertEqual(state.report?.filaments.map(\.slot), [0])
        XCTAssertFalse(state.loading)
        XCTAssertFalse(state.isStale)

        // Failed refresh keeps last known slots and marks stale.
        let refresh = state.beginLoad(for: "p1s")
        state.finishLoad(generation: refresh, printerId: "p1s", result: .failure("Printer timed out"))
        XCTAssertEqual(state.report?.filaments.map(\.slot), [0])
        XCTAssertTrue(state.isStale)
        XCTAssertEqual(state.error, "Printer timed out")

        // Going offline invalidates in-flight loads and marks prior read stale; switching clears report.
        state.markOffline(for: "p1s")
        XCTAssertTrue(state.isStale)
        XCTAssertFalse(state.loading)
        _ = state.beginLoad(for: "h3c")
        XCTAssertNil(state.report)
        XCTAssertFalse(state.isStale)
    }

    func testScopedPrinterPrefersSelectedThenDefaultThenOnlineWithoutWakingOffline() throws {
        let raw = """
        [
          {"id": "off", "name": "Offline P1S", "backend": "bambu", "source": "current", "state": "offline"},
          {"id": "h3c", "name": "H3C", "backend": "bambu", "source": "mcp-profile", "state": "ready"}
        ]
        """
        let printers = try JSONDecoder().decode([PrinterDestination].self, from: Data(raw.utf8))
        XCTAssertEqual(FilamentLibraryInventory.scopedPrinter(from: printers)?.id, "h3c")
        XCTAssertEqual(FilamentLibraryInventory.scopedPrinter(from: printers, savedDefault: "off")?.id, "off")
        XCTAssertEqual(FilamentLibraryInventory.scopedPrinter(from: printers, preferred: "h3c", savedDefault: "off")?.id, "h3c")
    }

    func testClearHasNoColorAndTurningItOffBringsTheColorBack() {
        var draft = FilamentDraft(.init())
        draft.form.material = "PETG"; draft.form.colour = "#C1272D"
        draft.setOpacity(.clear)
        XCTAssertEqual(draft.saved.hex, "#00000000")
        draft.setOpacity(.translucent)
        XCTAssertEqual(draft.saved.hex, "#C1272D80")
        draft.setOpacity(.opaque)
        XCTAssertEqual(draft.saved.hex, "#C1272D")
        var clear = FilamentDraft(.init(.init(id: "a", material: "PETG", colour: "#00000000", opacity: .clear)))
        clear.setOpacity(.opaque)
        XCTAssertEqual(clear.saved.hex, "#808080", "not black")
    }

    func testTypicalSettingsFollowTheMaterialUntilOneIsYours() {
        let defaults: [String: FilamentSlicerSettings] = ["PLA": .init(nozzleTemp: 220), "PETG": .init(nozzleTemp: 245), "PETG TRANSLUCENT": .init(nozzleTemp: 248)]
        var draft = FilamentDraft(.init())
        draft.form.material = "PLA"; draft.fillTypical(defaults)
        XCTAssertEqual(draft.saved.settings.nozzleTemp, 220); XCTAssertTrue(draft.usesTypicalSettings)
        draft.form.material = "PETG"; draft.fillTypical(defaults)
        XCTAssertEqual(draft.saved.settings.nozzleTemp, 245)
        draft.setOpacity(.translucent); draft.fillTypical(defaults)
        XCTAssertEqual(draft.saved.settings.nozzleTemp, 248)
        draft.form.material = "Unobtainium"; draft.fillTypical(defaults)
        XCTAssertTrue(draft.saved.settings.isEmpty, "no other material's temperatures stay behind")
        draft.form.material = "PLA"; draft.fillTypical(defaults)
        draft.slicer.texts["nozzleTemp"] = "231"
        draft.form.material = "PETG"; draft.fillTypical(defaults)
        XCTAssertEqual(draft.saved.settings.nozzleTemp, 231, "your own setting is never replaced")
        var existing = FilamentDraft(.init(.init(id: "a", material: "PLA", colour: "#111111")))
        existing.fillTypical(defaults)
        XCTAssertTrue(existing.saved.settings.isEmpty, "opening a saved filament changes nothing")
    }

    func testEverySettingKeepsItsValueAndOneTheMacWouldRefuseSaysSo() throws {
        XCTAssertEqual(Set(SlicerField.all.map(\.id)).count, 39)
        XCTAssertEqual(SlicerField.groups.map(\.fields.count).reduce(0, +), SlicerField.all.count)
        // Each field at the top of its range comes back exactly.
        var draft = SlicerSettingsDraft()
        for field in SlicerField.all { draft[field] = SlicerField.plain(field.range.upperBound) }
        draft.wipe = false
        XCTAssertNil(draft.problem)
        XCTAssertEqual(draft.settings.jsonDictionary.count, 40, "with Wipe, every setting the library has")
        XCTAssertEqual(SlicerSettingsDraft(draft.settings), draft)

        let nozzle = try XCTUnwrap(SlicerField.all.first { $0.id == "nozzleTemp" }), flow = try XCTUnwrap(SlicerField.all.first { $0.id == "flowRatio" })
        var typed = SlicerSettingsDraft()
        typed[flow] = "0,98"
        XCTAssertEqual(typed.settings.flowRatio, 0.98, "a decimal comma")
        typed[nozzle] = "351"
        XCTAssertEqual(typed.problem, "Nozzle, other layers: use 1 to 350°C.")
        typed[nozzle] = "22o"
        XCTAssertEqual(typed.problem, "Nozzle, other layers: enter a number from 1 to 350°C.")
        typed[nozzle] = "220.5"
        XCTAssertEqual(typed.problem, "Nozzle, other layers: enter a whole number from 1 to 350°C.")
        typed[nozzle] = ""
        XCTAssertNil(typed.problem)
        XCTAssertNil(typed.settings.nozzleTemp, "blank is the slicer's choice")
    }

    func testAFilamentIsSavedWithAllItsSettings() async throws {
        let mac = FixtureTransport(folder: FileManager.default.temporaryDirectory.appending(path: UUID().uuidString))
        let client = CompanionClient(pairing: PairingClient(store: PairingStore(store: Fixtures.store()), transport: mac), transport: mac)
        let connection = MacConnection(client: client)
        var draft = FilamentDraft(.init())
        draft.apply(teal)
        draft.form.notes = "Dry first"
        let spools = try await connection.saveSpareFilament(draft.saved)
        let saved = try XCTUnwrap(spools.first { $0.basePreset == teal.id })
        XCTAssertEqual(saved.settings, teal.settings); XCTAssertEqual(saved.notes, "Dry first"); XCTAssertEqual(saved.vendor, "Overture"); XCTAssertEqual(saved.opacity, .translucent)
        let reopened = try await connection.spareFilaments().first { $0.id == saved.id }
        XCTAssertEqual(FilamentDraft(.init(reopened)).saved.settings, teal.settings)
        _ = try await connection.removeSpareFilament(saved.id)
    }

    func testYourPresetsComeBeforeTheSlicersOwn() {
        let basic = FilamentPreset(id: "b", displayName: "Bambu PLA Basic", vendor: "Bambu Lab", material: "PLA", source: "system")
        var shown = FilamentPresetPicker.shown([basic, teal], query: "", material: "")
        XCTAssertEqual(shown.user.map(\.id), [teal.id]); XCTAssertEqual(shown.system.map(\.id), ["b"])
        shown = FilamentPresetPicker.shown([basic, teal], query: "basic bambu", material: "")
        XCTAssertTrue(shown.user.isEmpty); XCTAssertEqual(shown.system.count, 1)
        shown = FilamentPresetPicker.shown([basic, teal], query: "", material: "PETG")
        XCTAssertEqual(shown.user.count, 1); XCTAssertTrue(shown.system.isEmpty)
        XCTAssertEqual(FilamentWords.imported(1), "Imported 1 filament from your slicer.")
        XCTAssertTrue(FilamentWords.imported(0).hasPrefix("Nothing new"))
    }

    // MARK: Print with a library filament

    func testThePreviewIsSlicedForExactlyWhatPrintSends() throws {
        let one = PrintChoice(colour: .tray(spool(28, "AMS-3H 1")), quality: .fine, checked: true, copies: 2, pauseBeforeLayers: [12], sliceSha256: "abc", libraryFilamentId: "lib")
        var estimate = MacConnection.estimateBody(destinationId: "h3c", choice: one, overrideDefaults: true)
        XCTAssertEqual(estimate.removeValue(forKey: "destinationId") as? String, "h3c")
        XCTAssertEqual(estimate.removeValue(forKey: "strength") as? String, "standard", "a saved default is replaced")
        XCTAssertNil(estimate["checked"]); XCTAssertNil(estimate["sliceSha256"])
        XCTAssertEqual(estimate["libraryFilamentId"] as? String, "lib")
        let print = one.body.filter { !["checked", "sliceSha256"].contains($0.key) }
        XCTAssertEqual(estimate as NSDictionary, print as NSDictionary)

        // A part without a library filament keeps its place in the list.
        let parts = PrintChoice(colour: nil, filaments: [spool(28, "AMS-3H 1"), spool(29, "AMS-3H 2")], filamentsModelVersion: "v1", libraryFilamentIds: [nil, "lib"])
        let sent = MacConnection.estimateBody(destinationId: nil, choice: parts, overrideDefaults: false)
        XCTAssertTrue(JSONSerialization.isValidJSONObject(sent))
        let text = String(decoding: try JSONSerialization.data(withJSONObject: sent), as: UTF8.self)
        XCTAssertTrue(text.contains(#""libraryFilamentIds":[null,"lib"]"#), text)
    }

    // MARK: Print Together

    private func printer(_ id: String, _ state: String, plates: Bool) -> PrinterDestination {
        var capabilities = PrinterDestination.Capabilities()
        capabilities.plateLayout = plates; capabilities.plateFilamentLimit = plates ? 9 : nil
        return .init(id: id, name: id, backend: "bambu-printer-mcp", state: state, capabilities: capabilities)
    }
    private func project(_ id: String, archived: Bool = false) throws -> Project {
        var project = Project(id: id, createdAtMs: 1, updatedAtMs: 100, state: .ready)
        project.current = Project.Result(model: "current/\(id).stl", renders: [], summary: id)
        project.archived = archived
        return project
    }

    func testPrintTogetherIsOfferedWhileTheDefaultPrinterIsOffline() throws {
        var catalog = PrinterCatalog(destinations: [printer("p1s", "offline", plates: true), printer("mk4", "ready", plates: false), printer("h3c", "ready", plates: true)],
                                     defaultDestinationId: "p1s")
        let two = [try project("a"), try project("b")]
        func offered(_ projects: [Project], _ capabilities: Set<String> = ["makePlate"]) -> Bool {
            MobilePlatePlan.isOffered(capabilities: capabilities, projects: projects, catalog: catalog)
        }
        XCTAssertTrue(offered(two))
        XCTAssertEqual(MobilePlatePlan.startingPrinter(catalog, preferred: "p1s")?.id, "h3c", "one that can take a plate now")
        XCTAssertEqual(MobilePlatePlan.printers(catalog).map(\.id), ["p1s", "h3c"], "the offline one is listed, so it's clear why it can't be used")
        XCTAssertFalse(offered([two[0]])); XCTAssertFalse(offered(two, []))
        XCTAssertFalse(offered([two[0], try project("c", archived: true)]))

        var plan = MobilePlatePlan(printer: try XCTUnwrap(MobilePlatePlan.startingPrinter(catalog, preferred: "p1s")), library: two)
        XCTAssertTrue(plan.items.isEmpty, "nothing is chosen for you")
        plan.toggle(two[1]); plan.toggle(two[0])
        XCTAssertEqual(plan.items.map(\.id), ["b", "a"])
        plan.toggle(two[1])
        XCTAssertEqual(plan.items.map(\.id), ["a"], "no project is fixed on the plate")

        catalog.destinations.removeAll { $0.id != "mk4" }
        XCTAssertFalse(offered(two), "no printer can lay out a plate")
        XCTAssertNil(MobilePlatePlan.startingPrinter(catalog, preferred: "mk4"))
    }

    func testPrintTogetherAllows3MFAndRepeatedCopiesOfTheSameProject() throws {
        var multi = Project(id: "m", createdAtMs: 1, updatedAtMs: 100, state: .ready)
        multi.current = Project.Result(model: "current/model.3mf", renders: [], summary: "multi")
        XCTAssertTrue(MobilePlatePlan.canUse(multi), "finished 3MF models can join a plate")

        let p = printer("h3c", "ready", plates: true)
        var plan = MobilePlatePlan(starting: multi, printer: p, library: [multi])
        XCTAssertEqual(plan.count(of: "m"), 1)
        plan.addCopy(multi)
        XCTAssertEqual(plan.count(of: "m"), 2)
        XCTAssertEqual(plan.items.map(\.id), ["m", "m"])
        XCTAssertEqual(plan.items.map(\.filament), [1, 2])
        let entries = plan.entries(for: "m")
        plan.useColour(forEntry: entries[1].id, matching: entries[0].id)
        XCTAssertEqual(plan.items.map(\.filament), [1, 1])
        plan.removeCopy(multi)
        XCTAssertEqual(plan.count(of: "m"), 1)
        plan.removeCopy(multi)
        XCTAssertEqual(plan.count(of: "m"), 1, "pinned project keeps at least one copy")

        let loaded = [
            spool(28, "AMS-3H 1 · 0.4 mm Standard", material: "PLA"),
            spool(29, "AMS-3H 2 · 0.4 mm Standard", material: "PETG"),
        ]
        XCTAssertEqual(PrintPreviewPresentation.plateGroupDisplay(group: 1, loaded: loaded).spool?.slot, 28)
        XCTAssertEqual(PrintPreviewPresentation.plateGroupDisplay(group: 2, loaded: loaded).spool?.slot, 29)
    }

    func testVerifiedCachedEstimateRestoresAnIdleSheetAndCannotReplaceANewerReadOrSlice() throws {
        var state = EstimateState()
        let saved = try JSONDecoder().decode(SliceEstimate.self, from: Data(#"{"destinationId":"workshop","quality":"standard","strength":"standard","seconds":3180,"grams":28,"layers":222}"#.utf8))
        let key = "new-revision|lighter-spool"
        let previous = key + "|read1", current = key + "|read2"
        state.restore(saved, for: key, request: previous, currentRequest: current)
        XCTAssertEqual(state.shown(for: key, fallback: nil), .idle)
        state.restore(saved, for: key, request: current, currentRequest: current)
        XCTAssertEqual(state.shown(for: key, fallback: nil), .ready(seconds: 3180, grams: 28, layers: 222))
        XCTAssertNil(state.estimate(for: "other-revision|lighter-spool"))
        state.forget()
        state.start(key, request: current)
        state.restore(saved, for: key, request: current, currentRequest: current)
        XCTAssertEqual(state.shown(for: key, fallback: nil), .pending)
    }

    func testReconnectingReplacesTheFailedReadButNotANewSliceWithTheSameChoices() throws {
        var state = EstimateState()
        let saved = try JSONDecoder().decode(SliceEstimate.self, from: Data(#"{"destinationId":"studio","quality":"standard","strength":"standard","seconds":610,"grams":9,"layers":22}"#.utf8))
        let key = "revised-design|new-spool", request = key + "|read2"
        state.start(key, request: request)
        state.fail(key, "unreachable")
        state.restore(saved, for: key, request: key + "|read1", currentRequest: request)
        XCTAssertEqual(state.shown(for: key, fallback: nil), .failed("unreachable"))
        // The Mac completed the job while the phone lost its connection.
        state.restore(saved, for: key, request: request, currentRequest: request)
        XCTAssertEqual(state.shown(for: key, fallback: nil), .ready(seconds: 610, grams: 9, layers: 22))

        state.forget()
        state.start(key, request: request)
        state.fail(key, "unreachable")
        state.start(key, request: request)
        XCTAssertEqual(state.shown(for: key, fallback: nil), .pending)
        state.restore(saved, for: key, request: request, currentRequest: request)
        XCTAssertEqual(state.shown(for: key, fallback: nil), .pending)
        state.cancelPending(for: request)
        XCTAssertEqual(state.shown(for: key, fallback: nil), .idle)
    }

    func testEstimateStateStartsIdleWithoutAutoSlicingAndResetsWhenSettingsChange() throws {
        var state = EstimateState()
        XCTAssertEqual(state.shown(for: "spool-1", fallback: nil), .idle, "opening print sheet never enters Slicing… automatically")

        // Changing spools without slicing stays idle.
        XCTAssertEqual(state.shown(for: "spool-2", fallback: nil), .idle)
        XCTAssertEqual(state.shown(for: "spool-3", fallback: nil), .idle)

        // Explicit slice transitions idle -> pending -> ready.
        state.start("spool-3")
        XCTAssertEqual(state.shown(for: "spool-3", fallback: nil), .pending)
        let estimate = try JSONDecoder().decode(SliceEstimate.self, from: Data(#"{"destinationId":"h3c","quality":"standard","strength":"standard","seconds":3600,"grams":24,"layers":180,"sliceSha256":"abc"}"#.utf8))
        state.finish("spool-3", estimate)
        XCTAssertEqual(state.shown(for: "spool-3", fallback: nil), .ready(seconds: 3600, grams: 24, layers: 180))

        // Changing spool invalidates back to idle (zero auto-slice).
        XCTAssertEqual(state.shown(for: "spool-4", fallback: nil), .idle)
        state.forget()
        XCTAssertEqual(state.shown(for: "spool-3", fallback: nil), .idle)
    }

    func testEstimateStateClearsStalePendingRequestWhenSpoolReadFinishesWithIdenticalSpools() throws {
        var state = EstimateState()
        let key = "plate#1#design#h3c#true#standard#standard#1"
        let firstLoadKey = "\(key)|true|1"
        let secondLoadKey = "\(key)|true|2"

        state.start(key, request: firstLoadKey)
        XCTAssertEqual(state.shown(for: key, fallback: nil), .pending)

        // Spool read finishes with identical spools: estimateLoadKey advances while estimateKey stays the same.
        // When the obsolete slice exits early, cancelPending clears the stuck pending state back to idle.
        state.cancelPending(for: firstLoadKey)
        XCTAssertEqual(state.shown(for: key, fallback: nil), .idle, "obsolete request must clear pending so Slicing… never sticks")

        // Cancelling an older request must never clobber a newer pending slice or a finished estimate.
        state.start(key, request: secondLoadKey)
        state.cancelPending(for: firstLoadKey)
        XCTAssertEqual(state.shown(for: key, fallback: nil), .pending)

        let estimate = try JSONDecoder().decode(SliceEstimate.self, from: Data(#"{"destinationId":"h3c","quality":"standard","strength":"standard","seconds":1800,"grams":12,"layers":90,"sliceSha256":"def"}"#.utf8))
        state.finish(key, estimate)
        state.cancelPending(for: secondLoadKey)
        XCTAssertEqual(state.shown(for: key, fallback: nil), .ready(seconds: 1800, grams: 12, layers: 90))
    }

    func testReopenUsesThePairedCachedRouteAndAdoptsTheReviewedDesignWithoutASlice() async throws {
        let project = "11111111-1111-4111-8111-111111111111"
        let transport = RecordingCopiesTransport()
        let pairing = PairingClient(store: PairingStore(store: Fixtures.store()), transport: transport)
        let mac = MacConnection(client: CompanionClient(pairing: pairing, transport: transport))
        let choice = PrintChoice(filament: spool(5, "Bay 2"), copies: 1)
        var state = EstimateState()
        for read in ["initial", "refreshed"] {
            state.forget()
            let lookup = try await mac.cachedEstimate(project, destinationId: "h3c", choice: choice, overrideDefaults: true)
            guard case .hit(let saved) = lookup else { return XCTFail("A matching preview should reopen") }
            state.restore(saved, for: "profile", request: read, currentRequest: read)
            XCTAssertEqual(state.estimate(for: "profile")?.designId, "revision-two")
            XCTAssertEqual(state.estimate(for: "profile")?.sliceSha256, String(repeating: "b", count: 64))
        }
        let paths = await transport.paths
        XCTAssertEqual(paths, Array(repeating: "/v1/objects/\(project)/estimate/cached", count: 2))
        let requests = await transport.bodies
        for body in requests {
            XCTAssertEqual((body["filament"] as? [String: Any])?["slot"] as? Int, 5)
            XCTAssertEqual(body["destinationId"] as? String, "h3c")
        }
    }

    func testExplicitOneCopyIsSentOnBothEstimateAndPrintWhenPrinterOffersCopies() async throws {
        let copies = PrintPreviewPresentation.resolvedCopies(
            slicedOriginal: false,
            offersCopies: true,
            copies: nil,
            hasSavedDefaultCopies: false
        )
        XCTAssertEqual(copies, 1)

        let projectId = "11111111-1111-4111-8111-111111111111"
        let transport = RecordingCopiesTransport()
        let pairing = PairingClient(store: PairingStore(store: Fixtures.store()), transport: transport)
        let client = CompanionClient(pairing: pairing, transport: transport)
        _ = try await client.estimate(projectId, destinationId: "h3c", quality: .standard, strength: .standard, copies: copies, overrideDefaults: true)
        _ = try await client.print(projectId, choice: PrintChoice(colour: nil, copies: copies), overrideDefaults: true)

        let bodies = await transport.bodies
        XCTAssertEqual(bodies.count, 2)
        XCTAssertEqual(bodies[0]["copies"] as? Int, 1, "estimate must explicitly send copies == 1")
        XCTAssertEqual(bodies[1]["copies"] as? Int, 1, "print must explicitly send copies == 1")
    }

    func testCopiesAndSpoolChipFormattingAreReadable() {
        XCTAssertEqual(PrintPreviewPresentation.copiesDisplay(nil), "1")
        XCTAssertFalse(PrintPreviewPresentation.copiesDisplay(nil).contains("profile"))

        let dock = PrinterFilament(slot: 28, colour: "#6B7385FF", material: "PLA", name: "Blue Gray PLA Basic",
                                   filamentId: "GFA00", destinationId: "h3c", label: "AMS-3H 1 · 0.4 mm Standard", feed: "ams")
        XCTAssertEqual(dock.chipSlotMaterial, "1 · PLA")
        XCTAssertEqual(dock.chipColorName, "Blue Gray")
        XCTAssertFalse(dock.chipSlotMaterial.contains("0.4 mm"))

        let first = PrintPreviewPresentation.singleTint(chosenColour: dock.colour, chosenOpacity: dock.resolvedOpacity)
        let second = PrintPreviewPresentation.singleTint(chosenColour: "#FAC71AFF", chosenOpacity: .opaque)
        XCTAssertEqual(first?.hex, "#6B7385")
        XCTAssertEqual(second?.hex, "#FAC71A")
        XCTAssertNotEqual(first?.token, second?.token)
    }

    // MARK: What's New

    func testWhatsNewOpensOnceAfterAnUpdateAndNeverOnAFirstInstall() throws {
        XCTAssertEqual(WhatsNew.launch(lastSeen: nil, usedBefore: false), .record)
        XCTAssertEqual(WhatsNew.launch(lastSeen: nil, usedBefore: true), .present)
        XCTAssertEqual(WhatsNew.launch(lastSeen: "2026.10", usedBefore: true), .present)
        XCTAssertEqual(WhatsNew.launch(lastSeen: "2026.12", usedBefore: true), .present)
        XCTAssertEqual(WhatsNew.launch(lastSeen: WhatsNew.version, usedBefore: true), .nothing)

        func defaults() throws -> UserDefaults { try XCTUnwrap(UserDefaults(suiteName: "whats-new-\(UUID().uuidString)")) }
        let fresh = try defaults()
        XCTAssertFalse(WhatsNew.isDue(fresh))
        XCTAssertEqual(fresh.string(forKey: WhatsNew.seenKey), WhatsNew.version, "recorded without showing")
        fresh.set(true, forKey: FirstRun.welcomedKey); fresh.set("Mac mini", forKey: ProjectsStore.macNameKey)
        XCTAssertFalse(WhatsNew.isDue(fresh), "nor on the next launch, after onboarding")

        let updated = try defaults()
        updated.set("Mac mini", forKey: ProjectsStore.macNameKey)
        XCTAssertTrue(WhatsNew.isDue(updated))
        XCTAssertTrue(WhatsNew.isDue(updated), "still due until it has been on screen")
        WhatsNew.markSeen(updated)
        XCTAssertFalse(WhatsNew.isDue(updated))
    }
}

/// A Mac with one printer that is on, one that is off, and a slot that can be set.
private actor SpoolMac: HTTPTransport {
    static let refusal = "The printer keeps what it read from this spool’s tag."
    private(set) var requested: [String] = []
    private(set) var lastBody: [String: Any]?
    private var answers = true, refuses = false
    func stopAnswering() { answers = false }
    func refuse() { refuses = true }

    func send(_ request: URLRequest, trust: TrustPolicy, limit: Int, resourceTimeout: TimeInterval) async throws -> HTTPReply {
        let path = request.url?.path ?? ""
        requested.append("\(request.httpMethod ?? "GET") \(path)")
        guard answers else { throw TransportError("network") }
        func json(_ value: Any, _ status: Int = 200) throws -> HTTPReply { HTTPReply(status: status, body: try JSONSerialization.data(withJSONObject: value)) }
        func spools(_ name: String) -> [String: Any] {
            ["filaments": [["slot": 28, "label": "AMS-3H 1 · 0.4 mm Standard", "feed": "ams", "destinationId": "h3c", "name": name, "material": "PETG", "colour": "#F48FB180", "filamentId": "GFG01"]]]
        }
        if path == "/v1/objects/printers" {
            return try json(["defaultDestinationId": "off", "destinations": [["id": "off", "name": "P1S", "backend": "test", "source": "current", "state": "offline"],
                                                                             ["id": "h3c", "name": "H3C", "backend": "test", "source": "mcp-profile", "state": "ready"]]])
        }
        if path.hasSuffix("/filaments") { return try json(spools("Generic PETG")) }
        if path.hasSuffix("/slot") {
            if refuses { return try json(["error": ["code": "conflict", "message": Self.refusal]], 409) }
            lastBody = request.httpBody.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
            return try json(["ok": true, "spools": spools("Rose Glass")])
        }
        return try json(["error": ["code": "not-found", "message": "Not found"]], 404)
    }
}

private actor RecordingCopiesTransport: HTTPTransport {
    private(set) var bodies: [[String: Any]] = []
    private(set) var paths: [String] = []

    func send(_ request: URLRequest, trust: TrustPolicy, limit: Int, resourceTimeout: TimeInterval) async throws -> HTTPReply {
        let body = request.httpBody.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] } ?? [:]
        bodies.append(body)
        let path = request.url?.path ?? ""
        paths.append(path)
        if path.hasSuffix("/estimate/cached") {
            let saved: [String: Any] = [
                "destinationId": "h3c", "quality": "standard", "strength": "standard",
                "seconds": 600, "grams": 10, "layers": 40, "designId": "revision-two",
                "sliceSha256": String(repeating: "b", count: 64)
            ]
            let reply = try JSONSerialization.data(withJSONObject: ["status": "hit", "estimate": saved])
            return HTTPReply(status: 200, body: reply)
        }
        if path.hasSuffix("/estimate") {
            let reply = try JSONSerialization.data(withJSONObject: [
                "destinationId": "h3c", "quality": "standard", "strength": "standard", "seconds": 600, "grams": 10, "layers": 40
            ])
            return HTTPReply(status: 200, body: reply)
        }
        let reply = try JSONSerialization.data(withJSONObject: [
            "object": ["id": "11111111-1111-4111-8111-111111111111", "createdAtMs": 1, "updatedAtMs": 2, "state": "ready", "photos": [], "passes": []]
        ])
        return HTTPReply(status: 200, body: reply)
    }
}
