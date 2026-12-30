import XCTest
import Foundation
import struct CounterpartKit.Project
import struct CounterpartKit.PrintConfirmationResponse
@testable import ControlKit
import struct CounterpartKit.CodeEngineStatus
import struct CounterpartKit.FitChoice
import struct CounterpartKit.ProjectFit

private let id = "0b6f0f43-7c35-4b8a-9a3c-8f0b4c4b2a11"
private let folder = "/Users/someone/Library/Application Support/Scan to Make/capture/objects/\(id)"
private let ready: [String: Any] = [
    "id": id, "createdAtMs": 1_800_000_000_000, "updatedAtMs": 1_800_000_000_500, "state": "ready",
    "scan": "scan.usdz", "photos": ["one.heic", "two.heic"],
    "passes": [["startedAtMs": 1, "endedAtMs": 2, "status": "done", "summary": "Added the clip.", "seconds": 140]],
    "current": ["model": "current/model.stl", "renders": ["current/renders/front.png", "current/renders/side.png"],
                "sizeMm": [61.6, 75.2, 49.4], "summary": "Added the clip."],
    "directory": folder,
    // A newer companion may add fields; they must not break the app.
    "printSettings": ["layer": 0.2],
]
private func objectReply(_ request: [String: Any], _ object: [String: Any] = ready) throws -> Data {
    try reply(request, result: ["object": object])
}
private func failure(_ request: [String: Any], _ code: String) throws -> Data {
    var data = try JSONSerialization.data(withJSONObject: ["v": 1, "id": request["id"]!, "error": ["code": code, "message": "fixture"]])
    data.append(10); return data
}

final class ObjectsClientTests: XCTestCase {
    func testStartWithReceivedPhotosUsesConfirmedDraftAndOptInCapability() async throws {
        var capabilities: [String: Bool] = ["capture": true, "cleanup": true, "printerHandoff": true]
        func decoded() throws -> ControlStatus.Capabilities {
            try JSONDecoder().decode(ControlStatus.Capabilities.self, from: JSONSerialization.data(withJSONObject: capabilities))
        }
        XCTAssertFalse(try decoded().allowIncompleteCapture)
        capabilities["allowIncompleteCapture"] = true
        XCTAssertTrue(try decoded().allowIncompleteCapture)

        let names = (0..<24).map { String(format: "%04d.heic", $0) }
        let run = "6b1f5a52-6a8f-4d43-9a4e-0f6f6f2a1c01"
        let draft: [String: Any] = [
            "id": id, "state": "new", "createdAtMs": 1, "updatedAtMs": 2, "capture": Array(names.prefix(20)),
            "captureDeclared": ["source": "object-capture", "images": names, "run": run, "canStartIncomplete": true]
        ]
        let project = try JSONDecoder().decode(Project.self, from: JSONSerialization.data(withJSONObject: draft))
        XCTAssertTrue(ObjectWords.isDraft(project))
        XCTAssertEqual(ObjectWords(project).status, "20 of 24 scan photos arrived.")
        var uploading = project
        uploading.progress = "Receiving files from your iPhone"
        XCTAssertFalse(ObjectWords.isDraft(uploading))
        XCTAssertEqual(ObjectWords(uploading).stage, .sending)
        uploading.progress = " "
        XCTAssertEqual(ObjectWords(uploading).stage, .draft)
        let capture = try XCTUnwrap(project.incompleteCapture)
        XCTAssertTrue(capture.canStart)
        let server = try UnixFixture { request in
            XCTAssertEqual(request["method"] as? String, "objects.start")
            let params = try XCTUnwrap(request["params"] as? [String: Any])
            XCTAssertEqual(params["id"] as? String, id)
            XCTAssertEqual(params["allowIncompleteCapture"] as? Bool, true)
            let expected = try XCTUnwrap(params["expectedCapture"] as? [String: Any])
            XCTAssertEqual(expected["received"] as? Int, 20)
            XCTAssertEqual(expected["total"] as? Int, 24)
            XCTAssertEqual(expected["run"] as? String, run)
            return [try objectReply(request)]
        }
        _ = try await ControlClient(socketPath: server.path).startIncompleteCapture(id, capture: capture)
        withExtendedLifetime(server) {}
    }

    func testFilamentLibraryReadsAddsEditsAndRemovesWithoutAProjectOrPrinter() async throws {
        let spool: [String: Any] = ["id": id, "material": "PLA Wood", "name": "Walnut", "colour": "#7C4F35", "opacity": "opaque",
                                    "vendor": "Bambu Lab", "settings": ["nozzleTemp": 220, "maxVolumetricSpeed": 18]]
        let updated: [String: Any] = ["id": id, "material": "Custom blend", "colour": "#33445580", "opacity": "translucent"]
        func server(_ method: String, _ check: @escaping ([String: Any]) -> Void, _ result: [[String: Any]]) throws -> UnixFixture {
            try UnixFixture { request in
                XCTAssertEqual(request["method"] as? String, method)
                check((request["params"] as? [String: Any]) ?? [:])
                return [try reply(request, result: ["spools": result])]
            }
        }
        let list = try server("filaments.list", { XCTAssertTrue($0.isEmpty) }, [])
        let initial = try await ControlClient(socketPath: list.path).spareFilaments()
        XCTAssertTrue(initial.isEmpty)
        let add = try server("filaments.save", { params in
            XCTAssertNil(params["id"])
            XCTAssertEqual(params["material"] as? String, "PLA Wood")
            XCTAssertEqual(params["colour"] as? String, "#7C4F35")
            XCTAssertEqual(params["opacity"] as? String, "opaque")
            XCTAssertEqual(params["name"] as? String, "Walnut")
            XCTAssertEqual(params["vendor"] as? String, "Bambu Lab")
            let settings = params["settings"] as? [String: Any]
            XCTAssertEqual(settings?["nozzleTemp"] as? Int, 220)
            XCTAssertEqual(settings?["maxVolumetricSpeed"] as? Double, 18)
        }, [spool])
        var draft = SpareFilamentForm()
        draft.material = " PLA Wood "
        draft.colour = "7c4f35"
        draft.name = " Walnut "
        draft.vendor = " Bambu Lab "
        draft.settings.nozzleTemp = 220
        draft.settings.maxVolumetricSpeed = 18
        let added = try await ControlClient(socketPath: add.path).saveSpareFilament(draft)
        let saved = try XCTUnwrap(added.first)
        XCTAssertEqual(saved.name, "Walnut")
        XCTAssertEqual(saved.colour, "#7C4F35")
        XCTAssertEqual(saved.vendor, "Bambu Lab")
        XCTAssertEqual(saved.settings?.nozzleTemp, 220)
        let edit = try server("filaments.save", { params in
            XCTAssertEqual(params["id"] as? String, id)
            XCTAssertEqual(params["material"] as? String, "Custom blend")
            XCTAssertEqual(params["colour"] as? String, "#33445580")
            XCTAssertEqual(params["opacity"] as? String, "translucent")
            XCTAssertNil(params["name"])
        }, [updated])
        draft = SpareFilamentForm(saved)
        draft.name = "  "
        draft.vendor = ""
        draft.settings = .init()
        draft.material = "Custom blend"
        draft.opacity = .translucent
        draft.colour = "#334455"
        let edited = try await ControlClient(socketPath: edit.path).saveSpareFilament(draft)
        XCTAssertEqual(edited.first?.id, id)
        XCTAssertEqual(edited.first?.opacity, .translucent)
        XCTAssertNil(edited.first?.name)
        let remove = try server("filaments.remove", { XCTAssertEqual($0["id"] as? String, id) }, [])
        let final = try await ControlClient(socketPath: remove.path).removeSpareFilament(id)
        XCTAssertEqual(final, [])
        withExtendedLifetime([list, add, edit, remove]) {}
    }

    func testIdentifyFilamentIsLocalAndReturnsANewDraft() async throws {
        let server = try UnixFixture { request in
            XCTAssertEqual(request["method"] as? String, "filaments.identify")
            let params = try XCTUnwrap(request["params"] as? [String: Any])
            XCTAssertEqual(params["destinationId"] as? String, "h3c")
            XCTAssertEqual(params["path"] as? String, "/tmp/spool.png")
            return [try reply(request, result: [
                "draft": ["material": "PLA", "colour": "#FF439C", "finish": "Silk", "settings": ["flowRatio": 0.97]],
                "confidence": "high", "warnings": [],
            ])]
        }
        let result = try await ControlClient(socketPath: server.path).identifyFilament(path: "/tmp/spool.png", destinationId: "h3c")
        XCTAssertEqual(result.draft.finish, "Silk")
        XCTAssertEqual(result.draft.settings.flowRatio, 0.97)
        XCTAssertNil(result.draft.id)
        XCTAssertGreaterThan(ControlClient.timeout(for: "filaments.identify"), 120)
        withExtendedLifetime(server) {}
    }

    func testFilamentPresetsImportPrinterSpoolsSlotAndCancelPassRPCs() async throws {
        let presetsServer = try UnixFixture { request in
            XCTAssertEqual(request["method"] as? String, "filaments.presets")
            let params = try XCTUnwrap(request["params"] as? [String: Any])
            XCTAssertEqual(params["destinationId"] as? String, "h3c")
            XCTAssertEqual(params["material"] as? String, "PETG")
            return [try reply(request, result: [
                "slicer": "bambu-studio",
                "presets": [[
                    "id": "p1", "displayName": "Rose Glass", "vendor": "Bambu Lab", "material": "PETG",
                    "source": "user", "defaultColour": "#F48FB180", "defaultOpacity": "translucent",
                    "settings": ["nozzleTemp": 248],
                ]],
                "fallbackDefaults": ["PLA": ["nozzleTemp": 220]],
            ])]
        }
        let catalog = try await ControlClient(socketPath: presetsServer.path).filamentPresets(destinationId: "h3c", material: "PETG")
        XCTAssertEqual(catalog.slicer, "bambu-studio")
        XCTAssertEqual(catalog.presets.first?.defaultOpacity, .translucent)
        XCTAssertEqual(catalog.fallbackDefaults["PLA"]?.nozzleTemp, 220)

        let importServer = try UnixFixture { request in
            XCTAssertEqual(request["method"] as? String, "filaments.import")
            let params = try XCTUnwrap(request["params"] as? [String: Any])
            XCTAssertEqual(params["destinationId"] as? String, "h3c")
            return [try reply(request, result: [
                "imported": 1,
                "spools": [["id": id, "material": "PETG", "colour": "#F48FB180", "opacity": "translucent", "name": "Rose Glass"]],
            ])]
        }
        let imported = try await ControlClient(socketPath: importServer.path).importFilamentPresets(destinationId: "h3c")
        XCTAssertEqual(imported.imported, 1)
        XCTAssertEqual(imported.spools.first?.opacity, .translucent)

        let filamentsServer = try UnixFixture { request in
            XCTAssertEqual(request["method"] as? String, "printers.filaments")
            XCTAssertEqual((request["params"] as? [String: String])?["destinationId"], "h3c")
            return [try reply(request, result: [
                "filaments": [[
                    "slot": 28, "colour": "#F48FB180", "opacity": "translucent", "material": "PETG",
                    "name": "Rose Glass", "filamentId": "GFG01", "destinationId": "h3c", "label": "AMS-3H 1", "feed": "ams",
                ]],
            ])]
        }
        let loaded = try await ControlClient(socketPath: filamentsServer.path).printerFilaments(destinationId: "h3c")
        XCTAssertEqual(loaded.filaments.first?.opacity, .translucent)
        XCTAssertEqual(loaded.filaments.first?.resolvedOpacity, .translucent)

        let slotServer = try UnixFixture { request in
            XCTAssertEqual(request["method"] as? String, "printers.setSlot")
            let params = try XCTUnwrap(request["params"] as? [String: Any])
            XCTAssertEqual(params["destinationId"] as? String, "h3c")
            XCTAssertEqual(params["amsId"] as? Int, 32)
            XCTAssertEqual(params["trayId"] as? Int, 0)
            XCTAssertEqual(params["libraryFilamentId"] as? String, id)
            return [try reply(request, result: ["ok": true, "spools": ["filaments": []]])]
        }
        let afterSlot = try await ControlClient(socketPath: slotServer.path).setPrinterSlot(destinationId: "h3c", amsId: 32, trayId: 0, libraryFilamentId: id)
        XCTAssertNotNil(afterSlot)

        let cancelServer = try UnixFixture { request in
            XCTAssertEqual(request["method"] as? String, "objects.cancelPass")
            XCTAssertEqual((request["params"] as? [String: String])?["id"], id)
            return [try objectReply(request, ready.merging(["state": "failed", "passes": [["startedAtMs": 1, "endedAtMs": 2, "status": "cancelled"]]]) { $1 })]
        }
        let cancelled = try await ControlClient(socketPath: cancelServer.path).cancelPass(id)
        XCTAssertEqual(cancelled.passes.first?.status, "cancelled")

        let librarySettings = PrintSettings(libraryFilamentId: id)
        XCTAssertEqual(librarySettings.params["libraryFilamentId"], .string(id))
        let multiSettings = PrintSettings(libraryFilamentIds: [nil, id])
        XCTAssertEqual(multiSettings.params["libraryFilamentIds"], .array([.null, .string(id)]))

        withExtendedLifetime([presetsServer, importServer, filamentsServer, slotServer, cancelServer]) {}
    }

    func testSpareFilamentNeedsAMaterialAndSixOrEightColorDigitsAndBoundsItsOptionalLabel() {
        var draft = SpareFilamentForm()
        XCTAssertNotNil(draft.problem)
        draft.material = "Custom PLA"
        for entry in ["#fff", "#11xxxx", "#１２３４５６", "   "] {
            draft.colour = entry
            XCTAssertNotNil(draft.problem, entry)
        }
        draft.opacity = .translucent
        draft.colour = "#ff11aa80"
        XCTAssertNil(draft.problem)
        XCTAssertEqual(draft.hex, "#FF11AA80")
        draft.opacity = .clear
        XCTAssertEqual(draft.hex, "#00000000")
        draft.opacity = .opaque
        draft.colour = "#C0FFEE"
        draft.name = String(repeating: "a", count: 80)
        XCTAssertNil(draft.problem)
        draft.name += "a"
        XCTAssertNotNil(draft.problem)
        draft.name = ""
        draft.material = String(repeating: "a", count: 49)
        XCTAssertNotNil(draft.problem)
        draft.material = "PLA\nWood"
        XCTAssertNotNil(draft.problem)
    }

    func testDesignNotesDateFollowsTheSealedDesignOrMatchingPassAndNeverTheLastPrint() throws {
        func decode(_ fields: [String: Any]) throws -> Project {
            try JSONDecoder().decode(Project.self, from: JSONSerialization.data(withJSONObject: ready.merging(fields) { $1 }))
        }
        let stamp = 1_700_000_000_000.0
        let version: [String: Any] = ["id": "v1", "sealedAtMs": stamp, "modelSha256": "fixture", "result": ready["current"]!]
        XCTAssertEqual(try decode(["versions": [version]]).designNotesDate, Date(timeIntervalSince1970: stamp / 1_000))
        XCTAssertEqual(try decode([:]).designNotesDate, Date(timeIntervalSince1970: 0.002))
        XCTAssertNil(try decode(["passes": []]).designNotesDate)
        XCTAssertNil(try decode(["versions": [version], "current": ["model": "other.stl", "renders": [], "summary": "New note."]]).designNotesDate)
        // Two designs with the same notes: the date is that of the one on the page, or of the newest when an older Mac doesn't say.
        let later = version.merging(["id": "v2", "sealedAtMs": stamp + 60_000]) { $1 }
        func page(_ design: String?) throws -> Project {
            var current = try XCTUnwrap(ready["current"] as? [String: Any])
            current["designId"] = design
            return try decode(["versions": [version, later], "current": current])
        }
        XCTAssertEqual(try page("v1").designNotesDate, Date(timeIntervalSince1970: stamp / 1_000))
        XCTAssertEqual(try page("v2").designNotesDate, Date(timeIntervalSince1970: stamp / 1_000 + 60))
        XCTAssertEqual(try page(nil).designNotesDate, Date(timeIntervalSince1970: stamp / 1_000 + 60))
        XCTAssertEqual(try page("not-kept").designNotesDate, Date(timeIntervalSince1970: 0.002), "its own pass, never a kept design's date")
    }

    func testMakePlateSendsOnlyTheSelectedVersionsAndLogicalFilamentsToTheChosenPrinter() async throws {
        let other = UUID().uuidString.lowercased()
        let server = try UnixFixture { request in
            XCTAssertEqual(request["method"] as? String, "objects.makePlate")
            let params = try XCTUnwrap(request["params"] as? [String: Any])
            XCTAssertEqual(Set(params.keys), ["destinationId", "items"])
            XCTAssertEqual(params["destinationId"] as? String, "office")
            let items = try XCTUnwrap(params["items"] as? [[String: Any]])
            XCTAssertEqual(items.compactMap { $0["id"] as? String }, [id, other])
            XCTAssertEqual(items.compactMap { $0["updatedAtMs"] as? Double }, [1_800_000_000_500, 12])
            XCTAssertEqual(items.compactMap { $0["filament"] as? Int }, [1, 2])
            for item in items { XCTAssertEqual(Set(item.keys), ["id", "updatedAtMs", "filament"]) }
            return [try objectReply(request, ready.merging(["id": "new-plate"]) { $1 })]
        }
        let made = try await ControlClient(socketPath: server.path).makePlate(destinationId: "office", items: [
            PlateLayoutItem(id: id, updatedAtMs: 1_800_000_000_500, filament: 1),
            PlateLayoutItem(id: other, updatedAtMs: 12, filament: 2),
        ])
        XCTAssertEqual(made.id, "new-plate")
        XCTAssertGreaterThan(ControlClient.timeout(for: "objects.makePlate"), 180)
        withExtendedLifetime(server) {}
    }

    func testPlateLayoutRequiresAnExplicitCapability() throws {
        let base: [String: Any] = ["progress": true, "camera": "none", "filaments": "ams", "pause": false,
                                  "resume": false, "cancel": false, "quality": true, "strength": true]
        for value in [nil, false, true] as [Bool?] {
            var fields = base
            fields["plateLayout"] = value
            let capabilities = try JSONDecoder().decode(PrinterCapabilities.self, from: JSONSerialization.data(withJSONObject: fields))
            XCTAssertEqual(capabilities.plateLayout, value)
        }
    }

    func testTheCodeDesignEngineRowReadsAndSetsUpThroughTheCompanion() async throws {
        for (action, expected) in [(CodeEngineStatus.Action.status, "not-set-up"), (.setup, "setting-up"), (.remove, "setting-up")] {
            let server = try UnixFixture { request in
                XCTAssertEqual(request["method"] as? String, action == .status ? "cad.status" : "cad.setup")
                XCTAssertEqual((request["params"] as? [String: Any])?["remove"] as? Bool, action == .remove ? true : nil)
                return [try reply(request, result: ["cad": action != .status
                    ? ["state": "setting-up", "message": "Setting up… 0 s so far.", "seconds": 0, "canSetUp": false]
                    : ["state": "not-set-up", "message": "Not set up yet.", "server": "bambu-printer-mcp", "canSetUp": true]])]
            }
            let status = try await ControlClient(socketPath: server.path).codeEngine(action)
            XCTAssertEqual(status?.state, expected)
            XCTAssertEqual(status?.canSetUp, Optional(action == .status))
            withExtendedLifetime(server) {}
        }
    }

    func testInitialFileUploadDoesNotClaimMessageOwnership() async throws {
        let server = try UnixFixture { request in
            XCTAssertNil((request["params"] as? [String: Any])?["forMessage"])
            return [try objectReply(request)]
        }
        _ = try await ControlClient(socketPath: server.path).addFile(id, kind: "photos", path: "/tmp/retry.jpg")
        withExtendedLifetime(server) {}
    }

    func testPhotoUploadUsesItsReceiptInsteadOfOtherPendingProjectPhotos() async throws {
        let server = try UnixFixture { request in
            XCTAssertEqual(request["method"] as? String, "objects.addFile")
            XCTAssertEqual((request["params"] as? [String: Any])?["path"] as? String, "/tmp/answer.jpg")
            XCTAssertEqual((request["params"] as? [String: Any])?["forMessage"] as? Bool, true)
            return [try reply(request, result: ["object": ready.merging(["photos": ["queued.jpg", "answer-2.jpg", "later.jpg"]]) { $1 }, "photoName": "answer-2.jpg"])]
        }
        let name = try await ControlClient(socketPath: server.path).addPhotoFile(id, path: "/tmp/answer.jpg", forMessage: true)
        XCTAssertEqual(name, "answer-2.jpg")
        let old = try UnixFixture { request in [try objectReply(request)] }
        do { _ = try await ControlClient(socketPath: old.path).addPhotoFile(id, path: "/tmp/answer.jpg"); XCTFail("No guessing from the project's photos") }
        catch let error as ControlRemoteError { XCTAssertEqual(error.code, "not-supported") }
        withExtendedLifetime((server, old)) {}
    }

    func testDuplicateAndExplicitPrintDefaultsReachTheControlSocket() async throws {
        let duplicate = try UnixFixture { request in
            XCTAssertEqual(request["method"] as? String, "objects.duplicate")
            XCTAssertEqual((request["params"] as? [String: String])?["id"], id)
            return [try objectReply(request)]
        }
        _ = try await ControlClient(socketPath: duplicate.path).duplicateObject(id)
        let printer = try UnixFixture { request in
            let params = request["params"] as! [String: Any]
            XCTAssertEqual(params["quality"] as? String, "standard")
            XCTAssertEqual(params["strength"] as? String, "standard")
            return [try objectReply(request)]
        }
        _ = try await ControlClient(socketPath: printer.path).printObject(id, checked: false, settings: .init(), overrideDefaults: true)
        withExtendedLifetime((duplicate, printer)) {}
    }

    /// Review of #570 (P1): the Mac's "Make something that fits this" sent no `fit`, so its size source was lost. New's
    /// choice starts on "Use scan" and reaches the socket as the iPhone's body has it; "I measured" carries its sides.
    func testMakeFromScanCarriesTheFitsSizeSourceToTheControlSocket() async throws {
        /// One socket per request (the fixture answers one connection): the parameters the companion received.
        func sent(_ kind: String, _ words: String, _ fit: ProjectFit?) async throws -> [String: Any] {
            var params: [String: Any] = [:]
            let socket = try UnixFixture { request in
                XCTAssertEqual(request["method"] as? String, "objects.makeFromScan")
                params = request["params"] as! [String: Any]
                return [try objectReply(request)]
            }
            _ = try await ControlClient(socketPath: socket.path).makeFromScanObject(id, kind: kind, instructions: words, fit: fit)
            withExtendedLifetime(socket) {}
            return params
        }
        let byScan = try await sent("fit", " A belt case for it ", FitChoice().fit)
        XCTAssertEqual(byScan["instructions"] as? String, "A belt case for it")
        XCTAssertEqual(byScan["fit"] as? [String: String], ["sizeSource": "scan"], "the scan is what it must fit")
        var measured = FitChoice(); measured.source = .measured; measured.longest = "115,5"
        let byHand = try await sent("fit", "A sheath", measured.fit)
        let sides = (byHand["fit"] as? [String: Any])?["measured"] as? [[String: Any]]
        XCTAssertEqual((byHand["fit"] as? [String: Any])?["sizeSource"] as? String, "measured")
        XCTAssertEqual(sides?.first?["id"] as? String, "longest")
        XCTAssertEqual(sides?.first?["mm"] as? Double, 115.5)
        let copy = try await sent("copy", "", FitChoice().fit)
        XCTAssertEqual(copy["kind"] as? String, "copy")
        XCTAssertNil(copy["fit"], "a copy has no fit")
        XCTAssertNil(copy["instructions"])
    }

    func testFilamentChoiceRoundTripsToThePrintRequest() async throws {
        let choice: [String: Any] = ["slot":1, "colour":"#FEC600", "material":"PLA", "name":"Yellow PLA", "filamentId":"GFA00", "destinationId":"p1s"]
        let inventory = try UnixFixture { request in
            XCTAssertEqual(request["method"] as? String, "objects.filaments")
            return [try reply(request, result:["filaments":[choice]])]
        }
        let filament = try await ControlClient(socketPath:inventory.path).filaments(id).filaments[0]
        XCTAssertEqual(filament.colour, "#FEC600")
        let print = try UnixFixture { request in
            XCTAssertEqual(request["method"] as? String, "objects.print")
            let params = request["params"] as! [String: Any]
            XCTAssertEqual(params["checked"] as? Bool, true)
            XCTAssertEqual((params["filament"] as? [String: Any])?.mapValues { $0 as! AnyHashable }, choice.mapValues { $0 as! AnyHashable })
            return [try objectReply(request)]
        }
        _ = try await ControlClient(socketPath:print.path).printObject(id, checked:true, filament:filament)
        withExtendedLifetime((inventory, print)) {}
    }

    func testColourMappingDecodesAndChosenSpoolsReachThePrintRequestInOrder() async throws {
        let black: [String: Any] = ["slot":0, "colour":"#000000", "material":"PETG", "name":"Black PETG", "filamentId":"GFG00", "destinationId":"p1s"]
        let yellow: [String: Any] = ["slot":1, "colour":"#FEC600", "material":"PLA", "name":"Yellow PLA", "filamentId":"GFA00", "destinationId":"p1s"]
        let server = try UnixFixture { request in
            XCTAssertEqual(request["method"] as? String, "objects.colourMapping")
            return [try reply(request, result:[
                "filaments":[["index":1, "name":"body", "colour":"#111111", "slot":0, "distance":0.04],
                             ["index":2, "name":"letters", "colour":"#FFD200", "material":"PLA", "slot":1, "distance":0.02]],
                "trays":[black, yellow]])]
        }
        let mapping = try await ControlClient(socketPath:server.path).colourMapping(id)
        XCTAssertEqual(mapping.filaments.map(\.slot), [0, 1])
        XCTAssertEqual(mapping.filaments[1].material, "PLA")
        XCTAssertEqual(mapping.trays.map(\.slot), [0, 1])
        let print = try UnixFixture { request in
            XCTAssertEqual(request["method"] as? String, "objects.print")
            let params = request["params"] as! [String: Any]
            XCTAssertEqual(params["expectedPlate"] as? String, "0:2")
            let spools = params["filaments"] as! [[String: Any]]
            XCTAssertEqual(spools.map { $0["slot"] as! Int }, [1, 0], "the person's order, not the suggestion's")
            XCTAssertEqual(spools[0].mapValues { $0 as! AnyHashable }, yellow.mapValues { $0 as! AnyHashable })
            return [try objectReply(request)]
        }
        _ = try await ControlClient(socketPath:print.path).printObject(id, checked:false, settings:PrintSettings(), filaments:[mapping.trays[1], mapping.trays[0]], expectedPlate:"0:2")
        withExtendedLifetime((server, print)) {}
    }

    /// #913: the default printer is saved by its id alone, and the answer is the same list as `objects.printers`.
    func testSettingTheDefaultPrinterSendsOnlyItsIdAndReturnsThePrinters() async throws {
        let server = try UnixFixture { request in
            XCTAssertEqual(request["method"] as? String, "printers.setDefault")
            XCTAssertEqual(request["params"] as? [String: String], ["destinationId": "h3c"], "no project and no pin is sent")
            return [try reply(request, result: ["defaultDestinationId": "h3c", "destinations": [
                ["id": "p1s", "name": "P1S", "backend": "test"], ["id": "h3c", "name": "H3C", "backend": "test", "state": "offline"]]])]
        }
        let printers = try await ControlClient(socketPath: server.path).setDefaultPrinter("h3c")
        XCTAssertEqual(printers.defaultDestinationId, "h3c")
        XCTAssertEqual(printers.destinations.map(\.id), ["p1s", "h3c"])
        withExtendedLifetime(server) {}
        let decode = { (text: String) in try JSONDecoder().decode(ControlStatus.Capabilities.self, from: Data(text.utf8)) }
        XCTAssertTrue(try decode(#"{"capture":true,"cleanup":true,"printerHandoff":true,"defaultPrinter":true}"#).defaultPrinter)
        XCTAssertFalse(try decode(#"{"capture":true,"cleanup":true,"printerHandoff":true}"#).defaultPrinter, "an older companion")
    }

    /// Both forms of Print name the previewed printer, and only when there is one to name: an older companion refuses the field.
    func testEveryPrintNamesThePreviewedPrinter() async throws {
        let spool = try JSONDecoder().decode(PrinterFilament.self, from: JSONSerialization.data(withJSONObject:
            ["slot": 0, "colour": "#000000", "material": "PLA", "name": "Black", "filamentId": "GFA00", "destinationId": "h3c"]))
        for expected in ["h3c", nil] {
            for filaments in [[spool], []] {
                let server = try UnixFixture { request in
                    XCTAssertEqual(request["method"] as? String, "objects.print")
                    let params = request["params"] as! [String: Any]
                    XCTAssertEqual(params["expectedDestinationId"] as? String, expected)
                    XCTAssertEqual(params["filaments"] != nil, !filaments.isEmpty)
                    return [try objectReply(request)]
                }
                let client = try ControlClient(socketPath: server.path)
                if filaments.isEmpty { _ = try await client.printObject(id, checked: false, settings: .init(), expectedDestinationId: expected) }
                else { _ = try await client.printObject(id, checked: false, settings: .init(), filaments: filaments, expectedDestinationId: expected) }
                withExtendedLifetime(server) {}
            }
        }
    }

    /// Both forms of Print return the answered check with `checked`, and only then. An older companion names none and refuses
    /// the key.
    func testEveryPrintReturnsTheAnsweredCheckOnlyWithItsAnswer() async throws {
        let spool = try JSONDecoder().decode(PrinterFilament.self, from: JSONSerialization.data(withJSONObject:
            ["slot": 0, "colour": "#000000", "material": "PLA", "name": "Black", "filamentId": "GFA00", "destinationId": "h3c"]))
        let check = String(repeating: "1", count: 64)
        for (checked, named) in [(true, check), (true, nil), (false, check)] as [(Bool, String?)] {
            let settings = PrintSettings(printCheckId: named)
            XCTAssertNil(settings.params["printCheckId"], "an estimate has no check to answer")
            for filaments in [[spool], []] {
                let server = try UnixFixture { request in
                    let params = request["params"] as! [String: Any]
                    XCTAssertEqual(params["checked"] as? Bool, checked ? true : nil)
                    XCTAssertEqual(params["printCheckId"] as? String, checked ? named : nil)
                    XCTAssertEqual(params.keys.contains("printCheckId"), checked && named != nil)
                    return [try objectReply(request)]
                }
                let client = try ControlClient(socketPath: server.path)
                if filaments.isEmpty { _ = try await client.printObject(id, checked: checked, settings: settings, overrideDefaults: true) }
                else { _ = try await client.printObject(id, checked: checked, settings: settings, filaments: filaments) }
                withExtendedLifetime(server) {}
            }
        }
    }

    func testTheSettingsEventSaysWhenTheDefaultPrinterChanged() throws {
        func event(_ type: String, _ data: String) throws -> CounterpartEvent {
            try JSONDecoder().decode(CounterpartEvent.self, from: Data(#"{"v":1,"seq":4,"id":"e4","at":"2026-12-23T10:00:00Z","type":"\#(type)","title":"Settings changed","body":"","notify":"none","data":\#(data)}"#.utf8))
        }
        XCTAssertTrue(try event("settings.changed", #"{"keys":["defaultPrinter"],"by":"phone"}"#).changesDefaultPrinter)
        XCTAssertFalse(try event("settings.changed", #"{"keys":["general"]}"#).changesDefaultPrinter)
        XCTAssertFalse(try event("settings.changed", "{}").changesDefaultPrinter)
        XCTAssertFalse(try event("print.started", #"{"keys":["defaultPrinter"]}"#).changesDefaultPrinter)
    }

    /// #912: both lists carry the spools that can't be used now beside the choices, and an older companion sends neither.
    /// The rules for them are the shared kit's (`LoadedSpoolsTests`).
    func testBlockedSpoolsArriveBesideTheChoicesInBothLists() async throws {
        let free: [String: Any] = ["slot": 0, "colour": "#000000", "material": "PLA", "name": "Black", "filamentId": "GFA00", "destinationId": "h3c", "label": "Dock 1", "feed": "ams"]
        let blocked: [String: Any] = free.merging(["slot": 6, "label": "Dock 7", "reason": "Its hotend hasn’t been verified."]) { $1 }
        let sensed: [String: Any] = ["slot": 8, "label": "Dock 9", "feed": "ams", "destinationId": "h3c", "reason": "The printer can’t say what this is."]
        for older in [false, true] {
            let extra: [String: Any] = older ? [:] : ["unavailable": [blocked, sensed], "problem": "No loaded spool suits the letters."]
            let list = try UnixFixture { [try reply($0, result: ["filaments": [free]].merging(extra) { $1 })] }
            let loaded = try await ControlClient(socketPath: list.path).filaments(id)
            XCTAssertEqual(loaded.filaments.map(\.slot), [0])
            XCTAssertEqual(loaded.unavailable.map(\.title), older ? [] : ["Dock 7 · Black", "Dock 9"])
            XCTAssertEqual(loaded.problem, older ? nil : "No loaded spool suits the letters.")
            let map = try UnixFixture { [try reply($0, result: ["filaments": [["index": 1, "slot": 0], ["index": 2, "slot": 6]], "trays": [free]].merging(extra) { $1 })] }
            let mapping = try await ControlClient(socketPath: map.path).colourMapping(id)
            XCTAssertEqual(mapping.unavailable, loaded.unavailable)
            XCTAssertEqual(mapping.suggestedSlots, [1: 0], "never a blocked spool")
            XCTAssertFalse(mapping.ready(slots: mapping.suggestedSlots))
            XCTAssertEqual(mapping.ready(slots: [1: 0, 2: 0]), older, "with a problem, no choice makes it ready")
            withExtendedLifetime((list, map)) {}
        }
    }

    /// Both lists carry the note for a spool loaded by hand, and the mapping whether one print can mix feeds. An older
    /// companion sends neither. The rules are the shared kit's (`LoadedSpoolsTests`), from the same replies.
    func testMixedFeedsAndLoadingNotesArrive() async throws {
        var root = URL(fileURLWithPath: #filePath)
        for _ in 0..<6 { root.deleteLastPathComponent() }
        let replies = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: root.appendingPathComponent("packages/contracts/fixtures/mixed-feeds.json"))) as? [String: Any])
        let colours = try XCTUnwrap(replies["colours"] as? [String: Any]), spools = try XCTUnwrap(replies["spools"] as? [String: Any])
        for older in [false, true] {
            let map = try UnixFixture { [try reply($0, result: older ? colours.filter { $0.key != "mixedFeeds" } : colours)] }
            let mapping = try await ControlClient(socketPath: map.path).colourMapping(id)
            XCTAssertEqual(mapping.mixedFeeds, !older)
            XCTAssertEqual(mapping.ready(slots: [1: 0, 2: 254]), !older)
            XCTAssertEqual(mapping.mixesFeeds(slots: [1: 0, 2: 254]), older)
            XCTAssertTrue(mapping.ready(slots: [1: 0, 2: 1]))
            XCTAssertEqual(mapping.loadingNotes(slots: [1: 0, 2: 254]).map(\.note), ["Load this spool by hand before you print."])
            withExtendedLifetime(map) {}
        }
        let list = try UnixFixture { [try reply($0, result: spools)] }
        let loaded = try await ControlClient(socketPath: list.path).filaments(id).filaments
        XCTAssertNil(loaded[0].loadingNote)
        XCTAssertEqual(loaded[1].loadingNote, .init(slot: 254, spool: "External · Red PLA Basic", note: "Load this spool by hand before you print."))
        withExtendedLifetime(list) {}
    }

    /// The companion checks that the loading step a print needs is the one its sheet said: every chosen spool goes back with
    /// its own note, word for word, in the preview and in the print. An ordinary spool sends no key, as before.
    func testEstimateAndPrintReturnEachChosenSpoolsOwnLoadingNote() async throws {
        let words = " Load this spool by hand before you print.\nThen close the lid. "
        let ordinary: Set<String> = ["slot", "colour", "material", "name", "filamentId", "destinationId"]
        func spool(_ slot: Int, _ note: String?) throws -> PrinterFilament {
            var listed: [String: Any] = ["slot": slot, "colour": "#C12E1F", "material": "PLA", "name": "Red PLA Basic", "filamentId": "GFA00", "destinationId": "p1s",
                                         "label": "Spool \(slot)", "feed": note == nil ? "ams" : "external", "suggested": true]
            if let note { listed["manualFeedNote"] = note }
            return try JSONDecoder().decode(PrinterFilament.self, from: JSONSerialization.data(withJSONObject: listed))
        }
        func sent(_ method: String, _ send: (ControlClient) async throws -> Void) async throws -> [String: Any] {
            var params: [String: Any] = [:]
            let estimate = ["destinationId": "p1s", "quality": "standard", "strength": "standard"]
            let socket = try UnixFixture { request in
                XCTAssertEqual(request["method"] as? String, method)
                params = request["params"] as! [String: Any]
                if method == "objects.estimate" { return [try reply(request, result: estimate)] }
                return [try objectReply(request)]
            }
            try await send(ControlClient(socketPath: socket.path))
            withExtendedLifetime(socket) {}
            return params
        }
        let parts = [try spool(0, nil), try spool(254, words)]
        let both = [
            try await sent("objects.estimate") { _ = try await $0.estimate(id, destinationId: "p1s", quality: .standard, strength: .standard, filaments: parts, modelVersion: "v1") },
            try await sent("objects.print") { _ = try await $0.printObject(id, checked: false, settings: PrintSettings(), filaments: parts, modelVersion: "v1") }]
        for params in both {
            let spools = try XCTUnwrap(params["filaments"] as? [[String: Any]])
            XCTAssertEqual(spools.map { $0["slot"] as? Int }, [0, 254])
            XCTAssertEqual(Set(spools[0].keys), ordinary)
            XCTAssertEqual(Set(spools[1].keys), ordinary.union(["manualFeedNote"]))
            XCTAssertEqual(spools[1]["manualFeedNote"] as? String, words)
        }
        for chosen in parts {
            let settings = PrintSettings(colour: .tray(chosen))
            let one = [
                try await sent("objects.estimate") { _ = try await $0.estimate(id, destinationId: "p1s", quality: .standard, strength: .standard, colour: settings.colour) },
                try await sent("objects.print") { _ = try await $0.printObject(id, checked: false, settings: settings) },
                try await sent("objects.print") { _ = try await $0.printObject(id, checked: false, filament: chosen) }]
            for params in one {
                let spool = try XCTUnwrap(params["filament"] as? [String: Any])
                XCTAssertEqual(spool["manualFeedNote"] as? String, chosen.manualFeedNote)
                XCTAssertEqual(Set(spool.keys), chosen.manualFeedNote == nil ? ordinary : ordinary.union(["manualFeedNote"]))
            }
            let encoded = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(chosen)) as? [String: Any])
            XCTAssertEqual(encoded["manualFeedNote"] as? String, chosen.manualFeedNote, "encoded as it is sent")
        }
        // The sheet's preview is for these settings and spools: another note on the same spool isn't the same preview.
        let quiet = try spool(254, nil), other = try spool(254, "Load it into the right nozzle.")
        XCTAssertNotEqual(PrintSettings(colour: .tray(parts[1])), PrintSettings(colour: .tray(other)))
        XCTAssertNotEqual(PrintSettings(colour: .tray(parts[1])), PrintSettings(colour: .tray(quiet)))
        XCTAssertNotEqual(parts, [parts[0], other])
    }

    /// Regression: a multi-colour 3MF keeps one spool row per part on the Mac print sheet, each starting on its
    /// nearest loaded spool, and Print stays off until every part has one.
    func testMultiColourModelKeepsOneSpoolRowPerPartOnTheMacPrintSheet() throws {
        let tray = { (slot: Int, colour: String) in try JSONDecoder().decode(PrinterFilament.self, from: JSONSerialization.data(withJSONObject:
            ["slot":slot, "colour":colour, "material":"PLA", "name":"PLA \(colour)", "filamentId":"GFA00", "destinationId":"p1s"])) }
        let trays = [try tray(0, "#000000"), try tray(1, "#FEC600"), try tray(254, "#FFFFFF")]
        let mapping = ColourMapping(filaments: [ModelColourFilament(index: 1, name: "body", colour: "#111111", slot: 0, distance: 0.04),
                                                ModelColourFilament(index: 2, name: "letters", colour: "#FFD200", slot: 1, distance: 0.12)],
                                    trays: trays, modelVersion: "pick-3mf-v7")
        XCTAssertEqual(mapping.filaments.map(\.name), ["body", "letters"], "one row per part, in the model's order")
        XCTAssertEqual(mapping.suggestedSlots, [1: 0, 2: 1], "each part starts on its nearest loaded spool")
        XCTAssertEqual(mapping.spools(slots: mapping.suggestedSlots)?.map(\.slot), [0, 1])
        XCTAssertNil(mapping.spools(slots: [1: 0]), "a part without a spool keeps Print off")
        XCTAssertEqual(mapping.spools(slots: [1: 1, 2: 0])?.map(\.slot), [1, 0], "the person's swap, not the suggestion")
        XCTAssertNil(ColourMapping(filaments: [], trays: trays).spools(slots: [:]), "a one-colour model has no per-part rows")
    }

    /// Item 7: the printer MCP proposes each colour's spool and names it; the sheet shows its words.
    func testTheSheetShowsTheMCPsSpoolNamesFeedsAndNotes() throws {
        let tray = { (slot: Int, label: String, name: String, feed: String) in try JSONDecoder().decode(PrinterFilament.self, from: JSONSerialization.data(withJSONObject:
            ["slot":slot, "colour":"#FFFFFF", "material":"PLA", "name":name, "filamentId":"GFA00", "destinationId":"p1s", "label":label, "feed":feed])) }
        let trays = [try tray(0, "A1", "Black PLA Basic", "ams"), try tray(1, "A2", "Sunflower Yellow PLA Basic", "ams"), try tray(254, "External", "Jade White PLA Basic", "external")]
        XCTAssertEqual(trays[1].title, "A2 · Sunflower Yellow PLA Basic", "the MCP's label and name, never \"A2 · PLA PLA Basic PLA #FEC600\"")
        let mapping = ColourMapping(filaments: [ModelColourFilament(index: 1, name: "body", colour: "#000000", slot: 0, verdict: "same-colour"),
                                                ModelColourFilament(index: 2, name: "markings", colour: "#FFFFFF", slot: 1, verdict: "closest",
                                                                    note: "White is loaded on External, but one print feeds from one source. Closest here: A2 Sunflower Yellow PLA Basic.")],
                                    trays: trays)
        XCTAssertEqual(mapping.note(mapping.filaments[1], slots: [1: 0, 2: 1]), mapping.filaments[1].note, "the MCP's note while its proposal stands")
        XCTAssertNil(mapping.note(mapping.filaments[1], slots: [1: 0, 2: 254]), "the person's own choice is no longer the MCP's proposal")
        XCTAssertTrue(mapping.mixesFeeds(slots: [1: 0, 2: 254]), "the MCP's feeds, not slot numbers")
        XCTAssertFalse(mapping.mixesFeeds(slots: [1: 0, 2: 1]))
        let encoded = try JSONSerialization.jsonObject(with: JSONEncoder().encode(trays[1])) as! [String: Any]
        XCTAssertEqual(Set(encoded.keys), ["slot", "colour", "material", "name", "filamentId", "destinationId"], "Print sends back only the identity the companion checks")
    }
    private func confirmation(_ overrides: [String: Any] = [:]) throws -> Project.PrintConfirmation {
        let fields: [String: Any] = ["id":"q1", "message":"Check the actual printer.\nKeep all checks.", "expiresAtMs":2000,
            "supported":true, "fields":[["name":"spool_loaded", "title":"The spool is loaded", "description":"Check the AMS slot.", "required":true],
                                        ["name":"optional_check", "title":"Optional check", "required":false]]]
        return try JSONDecoder().decode(Project.PrintConfirmation.self, from:JSONSerialization.data(withJSONObject:fields.merging(overrides) { $1 }))
    }

    func testConfirmationDecodesOriginalMessageAndDraftRequiresActualChecks() throws {
        let question = try confirmation()
        let decoded = try JSONDecoder().decode(Project.self, from:JSONSerialization.data(withJSONObject:ready.merging([
            "printConfirmation": ["id":"q1", "message":question.message, "expiresAtMs":2000, "fields":[], "supported":false]
        ]) { $1 }))
        XCTAssertEqual(decoded.printConfirmation?.message, "Check the actual printer.\nKeep all checks.")
        XCTAssertEqual(question.fields[0].description, "Check the AMS slot.")
        var draft = PrintConfirmationDraft(question)
        XCTAssertEqual(draft.values, ["spool_loaded":.bool(false), "optional_check":.bool(false)], "every check starts unticked")
        XCTAssertNil(draft.answer(question, at:1000))
        draft.values["spool_loaded"] = .bool(true)
        draft.values["not_in_schema"] = .bool(true)
        XCTAssertEqual(draft.answer(question, at:1000)?.content, ["spool_loaded":.bool(true), "optional_check":.bool(false)])
        XCTAssertNil(draft.answer(question, at:2000), "Expired questions cannot be accepted")
        let next = try confirmation(["id":"q2"])
        XCTAssertNil(draft.answer(next, at:1000), "Answers cannot transfer to a replacement question")
        XCTAssertNil(PrintConfirmationDraft(next).answer(next, at:1000), "A new question starts unchecked")
        XCTAssertNil(draft.answer(try confirmation(["supported":false]), at:1000))
    }

    func testEveryElicitationFieldTypeIsShownAndChecked() throws {
        let question = try confirmation(["id":"q9", "fields":[
            ["name":"ok", "title":"The spool is loaded", "required":true],
            ["name":"nozzle", "title":"Nozzle", "type":"string", "enum":["0.4", "0.6"], "enumNames":["0.4 mm", "0.6 mm"], "required":true],
            ["name":"note", "title":"Note", "type":"string", "maxLength":10],
            ["name":"temp", "title":"Bed temperature", "type":"integer", "minimum":40, "maximum":110, "default":60, "required":true],
            ["name":"flow", "title":"Flow", "type":"number", "minimum":0.5, "maximum":1.5],
            ["name":"mail", "title":"Email me", "type":"string", "format":"email"]]])
        XCTAssertTrue(question.isRenderable)
        XCTAssertEqual(question.fields[1].displayName(of:"0.6"), "0.6 mm")
        var draft = PrintConfirmationDraft(question)
        XCTAssertEqual(draft.text["temp"], "60", "the printer's own default fills a number")
        XCTAssertNil(draft.answer(question, at:1000), "a required check and a required choice are still empty")
        draft.values["ok"] = .bool(true)
        draft.values["nozzle"] = .string("0.6")
        draft.text["temp"] = "60.5"
        XCTAssertEqual(draft.problem(question.fields[3]), "A whole number.")
        draft.text["temp"] = "120"
        XCTAssertEqual(draft.problem(question.fields[3]), "At most 110.")
        XCTAssertNil(draft.answer(question, at:1000))
        draft.text["temp"] = "oops"
        XCTAssertNil(draft.answer(question, at:1000), "an unreadable entry never lets the default go in its place")
        draft.text["temp"] = ""
        XCTAssertNil(draft.answer(question, at:1000), "an emptied required field isn't answered by its default")
        draft.text["temp"] = "65"
        draft.text["flow"] = "abc"
        XCTAssertEqual(draft.problem(question.fields[4]), "A number.")
        draft.text["flow"] = "0.95"
        draft.text["note"] = "far too long a note"
        XCTAssertEqual(draft.problem(question.fields[2]), "At most 10 characters.")
        draft.text["note"] = ""
        draft.text["mail"] = "nobody"
        XCTAssertEqual(draft.problem(question.fields[5]), "An email address.")
        draft.text["mail"] = "me@example.com"
        XCTAssertEqual(draft.answer(question, at:1000)?.content,
                       ["ok":.bool(true), "nozzle":.string("0.6"), "temp":.number(65), "flow":.number(0.95), "mail":.string("me@example.com")],
                       "typed as asked; an empty optional field is left out")

        let unknown = try confirmation(["fields":[["name":"f", "title":"F", "type":"array", "required":false]]])
        XCTAssertFalse(unknown.isRenderable, "a type this Mac can't show is never guessed at")
        XCTAssertNil(PrintConfirmationDraft(unknown).answer(unknown, at:1000))
    }

    func testConfirmationTransportPreservesExactQuestionAndBooleanAnswers() async throws {
        for action in [PrintConfirmationResponse.Action.accept, .decline, .cancel] {
            let answer = PrintConfirmationAnswer(action:action, content:action == .accept ? ["spool_loaded":.bool(true), "temp":.number(60), "nozzle":.string("0.6")] : nil)
            let server = try UnixFixture { request in
                XCTAssertEqual(request["method"] as? String, "objects.answerPrintConfirmation")
                let params = request["params"] as! [String: Any]
                XCTAssertEqual(Set(params.keys), ["id", "confirmationId", "answer"])
                XCTAssertEqual(params["id"] as? String, id)
                XCTAssertEqual(params["confirmationId"] as? String, "exact-pending-question")
                let sent = params["answer"] as! [String: Any]
                XCTAssertEqual(sent["action"] as? String, action.rawValue)
                XCTAssertEqual(sent["content"] as? [String: AnyHashable], action == .accept ? ["spool_loaded":true, "temp":60.0, "nozzle":"0.6"] : nil)
                XCTAssertEqual(sent.count, action == .accept ? 2 : 1)
                return [try objectReply(request)]
            }
            _ = try await ControlClient(socketPath:server.path).answerPrintConfirmation(id, confirmationId:"exact-pending-question", answer:answer)
            withExtendedLifetime(server) {}
        }
    }

    func testPassActivityLoadsSeparatelyByObjectAndIndex() async throws {
        let server = try UnixFixture { request in
            XCTAssertEqual(request["method"] as? String, "objects.passActivity")
            let params = request["params"] as! [String: Any]
            XCTAssertEqual(params["id"] as? String, id)
            XCTAssertEqual(params["index"] as? Int, 7)
            XCTAssertEqual(params.count, 2)
            return [try reply(request, result: ["activity": [["atMs": 120, "kind": "message", "text": "Checking the reference."]]])]
        }
        let activity = try await ControlClient(socketPath: server.path).passActivity(id, index: 7)
        XCTAssertEqual(activity.count, 1)
        XCTAssertEqual(activity[0].atMs, 120)
        XCTAssertEqual(activity[0].kind, "message")
        XCTAssertEqual(activity[0].text, "Checking the reference.")
        withExtendedLifetime(server) {}
    }

    func testPassActivityCountsDecodeWithoutInlineMessagesAndRemainOptionalForOlderCompanions() throws {
        let legacy = try JSONDecoder().decode(Project.self, from: JSONSerialization.data(withJSONObject: ready))
        XCTAssertNil(legacy.passes[0].activityCount)
        var object = ready
        object["passes"] = [["startedAtMs": 1, "status": "done", "activityCount": 200], ["startedAtMs": 2, "activityCount": 0]]
        let metadata = try JSONDecoder().decode(Project.self, from: JSONSerialization.data(withJSONObject: object))
        XCTAssertEqual(metadata.passes[0].activityCount, 200)
        XCTAssertEqual(metadata.passes[1].activityCount, 0)
        XCTAssertNil(metadata.passes[0].activity)
    }

    func testUpdateUnderstandsAnOlderCompanionAndProtectsWorkWithoutAProject() async throws {
        for busy in [nil, false, true] as [Bool?] {
            let server = try UnixFixture { request in
                XCTAssertEqual(request["method"] as? String, "objects.list")
                var result: [String: Any] = ["objects": []]
                if let busy { result["updateBusy"] = busy }
                return [try reply(request, result: result)]
            }
            let state = try await ControlClient(socketPath: server.path).workBeforeUpdate()
            XCTAssertEqual(state.busy, busy)
            XCTAssertTrue(state.projects.isEmpty)
        }
        let server = try UnixFixture { request in
            XCTAssertEqual(request["method"] as? String, "app.prepareUpdate")
            return [try reply(request, result: ["ready": false])]
        }
        let ready = try await ControlClient(socketPath: server.path).prepareUpdate()
        XCTAssertFalse(ready)
    }

    func testUpdateCanSeeWorkWithoutTurningAMissingProjectStoreIntoAnEmptyList() async throws {
        func offline() throws -> UnixFixture {
            try UnixFixture { request in
                [try reply(request, result: ["objects": [], "objectsAvailable": false, "updateBusy": true])]
            }
        }
        let delta = try offline()
        do {
            _ = try await ControlClient(socketPath: delta.path).objectsAndExtras()
            XCTFail("A window and the event relay need the same setup notice as a full read")
        } catch let error as ControlRemoteError { XCTAssertEqual(error.code, "unavailable") }
        let state = try offline()
        let work = try await ControlClient(socketPath: state.path).workBeforeUpdate()
        XCTAssertEqual(work.busy, true)
        let list = try offline()
        do {
            _ = try await ControlClient(socketPath: list.path).objects()
            XCTFail("The project list should still need setup")
        } catch let error as ControlRemoteError { XCTAssertEqual(error.code, "unavailable") }
    }

    func testProjectListDeltasRespectOrderDeletionAndMetadataWithoutARecencyBump() throws {
        func decode(_ json: [String: Any], _ prior: ProjectList? = nil) throws -> ProjectList {
            let reply = try JSONDecoder().decode(ProjectList.Reply.self, from: JSONSerialization.data(withJSONObject: json))
            return try ProjectList(reply, against: prior)
        }
        let other = ready.merging(["id":"other", "settings":["archived":true]]) { $1 }
        let first = try decode(["objects":[ready, other], "snapshot":"first"])
        XCTAssertEqual(first.extras["other"]?.archived, true)
        let changed = ready.merging(["id":"other", "picture":"pictures/part-new.png"]) { $1 }
        let next = try decode(["objects":[changed], "order":["other",id], "base":"first", "snapshot":"second"], first)
        XCTAssertEqual(next.projects.map(\.id), ["other",id])
        XCTAssertEqual(next.projects.first?.picture, "pictures/part-new.png")
        XCTAssertNil(next.extras["other"])
        let deleted = try decode(["objects":[], "order":[id], "base":"second", "snapshot":"third"], next)
        XCTAssertEqual(deleted.projects.map(\.id), [id])
        XCTAssertThrowsError(try decode(["objects":[], "order":[id], "base":"first", "snapshot":"bad"], next))
        XCTAssertThrowsError(try decode(["objects":[], "order":["lost"], "base":"second", "snapshot":"bad"], next))
        XCTAssertThrowsError(try decode(["objects":[other, other], "order":["other"], "base":"second", "snapshot":"bad"], next))
        let full = try decode(["objects":[other]], deleted)
        XCTAssertNil(full.snapshot)
        XCTAssertEqual(full.projects.map(\.id), ["other"])
    }

    func testListSendsNoParamsAndReadsEveryObject() async throws {
        let server = try UnixFixture { request in
            XCTAssertEqual(request["method"] as? String, "objects.list")
            XCTAssertEqual((request["params"] as? [String: Any])?.count, 0, "the server's params are a strict empty object")
            let fresh: [String: Any] = ["id": UUID().uuidString.lowercased(), "createdAtMs": 2, "updatedAtMs": 2, "state": "new",
                                        "instructions": "A hook", "photos": [], "passes": [], "directory": "/tmp/x"]
            let future: [String: Any] = ["id": UUID().uuidString.lowercased(), "createdAtMs": 1, "updatedAtMs": 1, "state": "archived",
                                         "photos": [], "passes": [], "directory": "/tmp/y"]
            let broken: [String: Any] = ["id": UUID().uuidString.lowercased(), "state": "ready", "current": ["model": 7]]
            return [try reply(request, result: ["objects": [fresh, broken, ready, future]])]
        }
        let objects = try await ControlClient(socketPath: server.path).objects()
        XCTAssertEqual(objects.count, 3, "an object this app can't read, or one in a state it doesn't know, never hides the others")
        XCTAssertEqual(objects[0].state, .new)
        XCTAssertEqual(objects[0].instructions, "A hook")
        XCTAssertEqual(objects[1].state, .ready)
        XCTAssertEqual(objects[1].current?.sizeMm, [61.6, 75.2, 49.4])
        XCTAssertEqual(objects[1].passes.first?.summary, "Added the clip.")
        XCTAssertEqual(objects[1].directory, folder)
        XCTAssertEqual(objects[2].state, .unknown)
        withExtendedLifetime(server) {}
    }

    func testAMultiColour3MFOffersItsMergedMesh() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("controlkit-merged-\(UUID().uuidString)", isDirectory: true)
        let current = root.appendingPathComponent("current", isDirectory: true)
        try FileManager.default.createDirectory(at: current, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        try Data("3mf".utf8).write(to: current.appendingPathComponent("model.3mf"))
        func project(model: String) throws -> Project {
            var object = ready
            object["directory"] = root.path
            object["current"] = ["model": model, "renders": []]
            return try JSONDecoder().decode(Project.self, from: JSONSerialization.data(withJSONObject: object))
        }
        let designed = try project(model: "current/model.3mf")
        XCTAssertEqual(designed.modelURL?.path, current.appendingPathComponent("model.3mf").path, "printing keeps the 3MF")
        XCTAssertNil(designed.mergedMeshURL, "no merged mesh saved yet")
        try Data("stl".utf8).write(to: current.appendingPathComponent("model.stl"))
        XCTAssertEqual(designed.mergedMeshURL?.path, current.appendingPathComponent("model.stl").path, "the merged STL beside the 3MF")
        let plain = try project(model: "current/model.stl")
        XCTAssertEqual(plain.mergedMeshURL?.path, current.appendingPathComponent("model.stl").path, "an STL model is its own mesh")
    }

    /// The picture is the object alone as the Mac drew it, else the design's render; never a photo or a scan frame.
    func testThePictureIsTheObjectAloneNeverAPhotoOfTheRoom() throws {
        var object = ready
        object["photos"] = ["bottle.jpg"]
        object["capture"] = ["0001.heic"]
        object["current"] = ["model": "current/model.stl", "renders": ["current/renders/overview.png"]]
        var decoded = try JSONDecoder().decode(Project.self, from: JSONSerialization.data(withJSONObject: object))
        XCTAssertEqual(decoded.thumbnailURL?.path, folder + "/current/renders/overview.png", "until the Mac draws it: the render")
        decoded.picture = "pictures/part-0123456789abcdef.png"
        XCTAssertEqual(decoded.thumbnailURL?.path, folder + "/pictures/part-0123456789abcdef.png")
        decoded.picture = nil; decoded.current = nil
        XCTAssertNil(decoded.thumbnailURL, "the placeholder, never the room")
    }

    func testFilesResolveInsideTheObjectFolderOnly() throws {
        var object = ready
        object["current"] = ["model": "current/model.stl", "renders": ["current/renders/front.png", "../../elsewhere.png", "/etc/hosts", ""]]
        let decoded = try JSONDecoder().decode(Project.self, from: JSONSerialization.data(withJSONObject: object))
        XCTAssertEqual(decoded.modelURL?.path, folder + "/current/model.stl")
        XCTAssertEqual(decoded.renderURLs.map(\.path), [folder + "/current/renders/front.png"])
    }

    func testEachActionSendsExactlyItsParams() async throws {
        typealias Call = (method: String, params: [String: AnyHashable], run: (ControlClient) async throws -> Project)
        let calls: [Call] = [
            ("objects.get", ["id": id], { try await $0.object(id) }),
            ("objects.start", ["id": id], { try await $0.startObject(id) }),
            ("objects.correct", ["id": id, "note": "the clip is 3 mm thicker"], { try await $0.correctObject(id, note: "the clip is 3 mm thicker") }),
            ("objects.answerCloseup", ["id": id, "bestGuess": true, "photoNames": [String]()], { try await $0.answerCloseup(id, bestGuess: true) }),
            ("objects.print", ["id": id], { try await $0.printObject(id) }),
            ("objects.print", ["id": id, "checked": true], { try await $0.printObject(id, checked: true) }),
        ]
        for call in calls {
            let server = try UnixFixture { request in
                XCTAssertEqual(request["method"] as? String, call.method)
                let params = request["params"] as! [String: Any]
                XCTAssertEqual(params.mapValues { $0 as! AnyHashable }, call.params, call.method)
                return [try objectReply(request)]
            }
            let object = try await call.run(ControlClient(socketPath: server.path))
            XCTAssertEqual(object.id, id, call.method)
            XCTAssertEqual(object.current?.renders.count, 2)
            withExtendedLifetime(server) {}
        }
    }

    func testDeleteSendsOnlyTheIdAndNeedsTheCompanionToSayDeleted() async throws {
        let server = try UnixFixture { request in
            XCTAssertEqual(request["method"] as? String, "objects.delete")
            XCTAssertEqual((request["params"] as! [String: Any]).mapValues { $0 as! AnyHashable }, ["id": id])
            return [try reply(request, result: ["deleted": true])]
        }
        try await ControlClient(socketPath: server.path).deleteObject(id)
        withExtendedLifetime(server) {}

        let refused = try UnixFixture { request in [try failure(request, "not-found")] }
        do { try await ControlClient(socketPath: refused.path).deleteObject(id); XCTFail("No refusal") }
        catch { XCTAssertEqual((error as? ControlRemoteError)?.code, "not-found") }
        withExtendedLifetime(refused) {}
    }

    func testRefusalsKeepTheirCodes() async throws {
        for code in ["unavailable", "conflict", "not-found"] {
            let server = try UnixFixture { request in [try failure(request, code)] }
            do { _ = try await ControlClient(socketPath: server.path).printObject(id); XCTFail("No refusal for \(code)") }
            catch { XCTAssertEqual((error as? ControlRemoteError)?.code, code) }
            withExtendedLifetime(server) {}
        }
    }

    func testRepliesAreAwaitedAsLongAsTheCompanionMayTake() {
        XCTAssertEqual(ControlClient.timeout(for: "objects.estimate"), 640, "the companion slices for up to 630 s")
        XCTAssertEqual(ControlClient.timeout(for: "objects.addFile"), 130, "the companion keeps a model file for up to 120 s")
        for action in [PrintControl.pause, .resume, .cancel] {
            XCTAssertEqual(ControlClient.timeout(for: action.method), 740, "\(action.method) waits up to 730 s on the companion (the printer's question)")
        }
        XCTAssertEqual(ControlClient.timeout(for: "objects.cachedEstimate"), 140, "receipt verification + MCP cold start: 135 s on the companion")
        XCTAssertEqual(ControlClient.timeout(for: "objects.print"), 140, "receipt verification + print submission: 135 s on the companion")
        for method in ["printers.filaments", "printers.setSlot", "filaments.presets", "filaments.import"] {
            XCTAssertEqual(ControlClient.timeout(for: method), 130, "\(method) waits up to 120 s on the companion")
        }
        XCTAssertEqual(ControlClient.timeout(for: "objects.filaments"), 100)
        XCTAssertEqual(ControlClient.timeout(for: "objects.colourMapping"), 100)
        XCTAssertEqual(ControlClient.timeout(for: "objects.selectPlate"), 85)
        XCTAssertEqual(ControlClient.timeout(for: "objects.makeFromScan"), 70)
        XCTAssertEqual(ControlClient.timeout(for: "objects.camera"), 30)
        XCTAssertEqual(ControlClient.timeout(for: "printers.camera"), 30)
        XCTAssertEqual(ControlClient.timeout(for: "printers.updateMcp"), 25)
        XCTAssertEqual(ControlClient.timeout(for: "printers.setDefault"), 35)
        XCTAssertEqual(ControlClient.timeout(for: "objects.correct"), 35)
    }

    /// Both MCPs word each connection since Nov 3 (lan, cloud, developer); an older MCP sends only choices.
    func testPrintRouteDecodesTheMCPsOwnOptionsAndOlderReplies() throws {
        let current: [String: Any] = ["route": "developer", "mode": "lan_mqtt_ftps", "type": "lan", "choices": ["lan", "cloud", "developer"], "savedTo": NSNull(),
            "options": [["id": "lan", "label": "Local network", "available": true, "controls": "Refused on firmware with authorization control."],
                        ["id": "cloud", "label": "Bambu Cloud", "available": false, "reason": "Needs FULU's BambuNetwork bridge."],
                        ["id": "developer", "label": "Local network, Developer Mode", "available": true, "controls": "Pause, Resume and Stop go straight to the printer."]]]
        let route = try JSONDecoder().decode(PrintRoute.self, from: JSONSerialization.data(withJSONObject: current))
        XCTAssertEqual(route.route, "developer")
        XCTAssertEqual(route.options?.map(\.label), ["Local network", "Bambu Cloud", "Local network, Developer Mode"])
        XCTAssertEqual(route.options?[1].reason, "Needs FULU's BambuNetwork bridge.")
        XCTAssertEqual(route.options?[2].controls, "Pause, Resume and Stop go straight to the printer.")
        let older = try JSONDecoder().decode(PrintRoute.self, from: JSONSerialization.data(withJSONObject:
            ["route": "lan", "mode": "bambu_network", "type": "lan", "choices": ["lan", "cloud"], "savedTo": "/Users/x/.env"]))
        XCTAssertNil(older.options)
        XCTAssertEqual(older.choices, ["lan", "cloud"])
    }

    func testCreatePublishedAndMakeFromScanForwardOptionalDestinationIdAndOmitEmpty() async throws {
        let createSocket = try UnixFixture { request in
            XCTAssertEqual(request["method"] as? String, "objects.create")
            let params = try XCTUnwrap(request["params"] as? [String: Any])
            XCTAssertEqual(params["instructions"] as? String, "Camera case")
            XCTAssertEqual(params["kind"] as? String, "fit")
            XCTAssertEqual(params["destinationId"] as? String, "h3c")
            return [try objectReply(request)]
        }
        _ = try await ControlClient(socketPath: createSocket.path).createObject(instructions: "Camera case", kind: "fit", destinationId: " h3c ")

        let createOmitSocket = try UnixFixture { request in
            XCTAssertEqual(request["method"] as? String, "objects.create")
            let params = try XCTUnwrap(request["params"] as? [String: Any])
            XCTAssertNil(params["destinationId"])
            return [try objectReply(request)]
        }
        _ = try await ControlClient(socketPath: createOmitSocket.path).createObject(instructions: "Camera case", kind: "fit", destinationId: "  ")

        let publishedSocket = try UnixFixture { request in
            XCTAssertEqual(request["method"] as? String, "objects.create")
            let params = try XCTUnwrap(request["params"] as? [String: Any])
            XCTAssertEqual(params["kind"] as? String, "published")
            XCTAssertEqual(params["destinationId"] as? String, "p1s")
            return [try objectReply(request)]
        }
        _ = try await ControlClient(socketPath: publishedSocket.path).createPublished(url: "https://example.com/model", instructions: nil, destinationId: "p1s")

        let scanSocket = try UnixFixture { request in
            XCTAssertEqual(request["method"] as? String, "objects.makeFromScan")
            let params = try XCTUnwrap(request["params"] as? [String: Any])
            XCTAssertEqual(params["destinationId"] as? String, "h3c")
            XCTAssertEqual(params["photos"] as? [String], ["/tmp/caliper.jpg"])
            return [try objectReply(request)]
        }
        _ = try await ControlClient(socketPath: scanSocket.path).makeFromScanObject(id, kind: "fit", instructions: "A case", fit: FitChoice().fit, destinationId: "h3c", photos: ["/tmp/caliper.jpg"])

        let scanOmitSocket = try UnixFixture { request in
            XCTAssertEqual(request["method"] as? String, "objects.makeFromScan")
            let params = try XCTUnwrap(request["params"] as? [String: Any])
            XCTAssertNil(params["destinationId"])
            XCTAssertNil(params["photos"])
            return [try objectReply(request)]
        }
        _ = try await ControlClient(socketPath: scanOmitSocket.path).makeFromScanObject(id, kind: "copy", instructions: "", fit: nil, destinationId: "")

        withExtendedLifetime((createSocket, createOmitSocket, publishedSocket, scanSocket, scanOmitSocket)) {}
    }

    func testFilamentMenuDecodesOptionalNoticeAndForwardsThroughCounterpartReport() async throws {
        let tray: [String: Any] = ["slot": 0, "colour": "#141414", "material": "PLA", "name": "Black PLA Basic", "filamentId": "GFA00", "destinationId": "h3c", "label": "Dock 1", "feed": "ams"]
        let notice = "This design calls for TPU 90A, which isn't loaded."
        let socket = try UnixFixture { request in
            XCTAssertEqual(request["method"] as? String, "objects.filaments")
            return [try reply(request, result: ["filaments": [tray], "notice": notice])]
        }
        let menu: FilamentMenu = try await ControlClient(socketPath: socket.path).filaments(id)
        XCTAssertEqual(menu.notice, notice)
        XCTAssertEqual(try menu.checked(for: "h3c").notice, notice)
        XCTAssertEqual(menu.counterpartReport.notice, notice)
        withExtendedLifetime(socket) {}

        let decode = { (text: String) in try JSONDecoder().decode(ControlStatus.Capabilities.self, from: Data(text.utf8)) }
        XCTAssertTrue(try decode(#"{"capture":true,"cleanup":true,"printerHandoff":true,"targetPrinterOnCreate":true,"makeFromScanPhotos":true}"#).targetPrinterOnCreate)
        XCTAssertTrue(try decode(#"{"capture":true,"cleanup":true,"printerHandoff":true,"makeFromScanPhotos":true}"#).makeFromScanPhotos)
        XCTAssertFalse(try decode(#"{"capture":true,"cleanup":true,"printerHandoff":true}"#).targetPrinterOnCreate)
        XCTAssertFalse(try decode(#"{"capture":true,"cleanup":true,"printerHandoff":true}"#).makeFromScanPhotos)
    }

    func testFilamentMenuAndColourMappingDecodeOptionalResumeAndPreserveAcrossConversion() async throws {
        let tray: [String: Any] = ["slot": 3, "colour": "#EE5500", "material": "PLA Matte", "name": "PLA Matte Orange", "filamentId": "GFA01", "destinationId": "h3c", "suggested": true]
        let resume: [String: Any] = ["quality": "fine", "strength": "strong", "copies": 2, "pauseBeforeLayers": [155], "libraryFilamentId": "lib-1"]
        let menuSocket = try UnixFixture { request in
            XCTAssertEqual(request["method"] as? String, "objects.filaments")
            return [try reply(request, result: ["filaments": [tray], "resume": resume])]
        }
        let mappingSocket = try UnixFixture { request in
            XCTAssertEqual(request["method"] as? String, "objects.colourMapping")
            return [try reply(request, result: [
                "filaments": [["index": 1, "name": "shell", "slot": 3]],
                "trays": [tray],
                "resume": ["quality": "draft", "strength": "standard", "copies": 1, "libraryFilamentIds": ["lib-1"]],
            ])]
        }
        let menu = try await ControlClient(socketPath: menuSocket.path).filaments(id)
        XCTAssertEqual(menu.resume?.quality, .fine)
        XCTAssertEqual(menu.resume?.strength, .strong)
        XCTAssertEqual(menu.resume?.copies, 2)
        XCTAssertEqual(menu.resume?.pauseBeforeLayers, [155])
        XCTAssertEqual(menu.resume?.libraryFilamentId, "lib-1")
        XCTAssertEqual(try menu.checked(for: "h3c").resume, menu.resume)
        XCTAssertEqual(menu.counterpartReport.resume, menu.resume)

        let mapping = try await ControlClient(socketPath: mappingSocket.path).colourMapping(id)
        XCTAssertEqual(mapping.resume?.quality, .draft)
        XCTAssertEqual(mapping.resume?.libraryFilamentIds, ["lib-1"])
        XCTAssertEqual(mapping.report.resume, mapping.resume)
        withExtendedLifetime([menuSocket, mappingSocket]) {}
    }
}
