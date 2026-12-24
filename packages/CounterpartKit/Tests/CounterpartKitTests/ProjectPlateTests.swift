import XCTest
@testable import CounterpartKit

final class ProjectPlateTests: XCTestCase {
    func testPlatesDecodeAndKeepCompletionSeparateFromLastAttempt() throws {
        let json = #"{"id":"p","createdAtMs":1,"updatedAtMs":2,"state":"ready","plates":[{"id":"hash:0","fileIndex":0,"plateIndex":0,"name":"Base","fileName":"rig.3mf","selected":false,"sliced":false,"status":"failed","completedAtMs":10},{"id":"hash:1","fileIndex":0,"plateIndex":1,"name":"Arm","fileName":"rig.3mf","selected":true,"sliced":false,"status":"not-printed"}]}"#
        let project = try JSONDecoder().decode(Project.self, from: Data(json.utf8))
        XCTAssertEqual(project.plates?.count, 2)
        XCTAssertEqual(project.completedPlateCount, 1)
        XCTAssertEqual(project.selectedPlate?.name, "Arm")
        XCTAssertEqual(project.plates?.first?.statusText, "Reprint failed · printed before")
        XCTAssertTrue(project.canSelectPlate)
        var busy = project; busy.state = .printing
        XCTAssertFalse(busy.canSelectPlate)
    }
    /// David, Nov 6: "i can't select which plate to print in the app i can see them but i can't click on them". Plate 1's
    /// start timed out (print.uncertain), and that locked all six plates. The doubt stays on plate 1 alone. The projects
    /// are the shared fixture the companion's own tests check (packages/contracts/fixtures/six-plate-unconfirmed.json).
    func testAnUnconfirmedSendLeavesEveryPlateChoosableAndOnlyItsPlateAsksForACheck() throws {
        struct Rig: Decodable { let unconfirmed, switched, back, cancelled: Project }
        let rig = try JSONDecoder().decode(Rig.self, from: Data(contentsOf: repoRoot.appending(path: "packages/contracts/fixtures/six-plate-unconfirmed.json")))
        XCTAssertTrue(rig.unconfirmed.canSelectPlate)
        XCTAssertTrue(rig.unconfirmed.printNeedsCheck)
        XCTAssertEqual(rig.unconfirmed.plates?.first?.statusText, "Check print result")
        XCTAssertTrue(ProjectWords(rig.unconfirmed).actions.contains(.printChecked))
        // Plate 4 chosen: it prints without the check, and every plate stays choosable.
        XCTAssertTrue(rig.switched.canSelectPlate)
        XCTAssertEqual(rig.switched.selectedPlate?.name, "Background Board")
        XCTAssertFalse(rig.switched.printNeedsCheck)
        XCTAssertFalse(ProjectWords(rig.switched).actions.contains(.printChecked))
        // Back on Screws: Print asks again, in words about that plate.
        XCTAssertTrue(rig.back.printNeedsCheck)
        XCTAssertTrue(ProjectWords(rig.back).actions.contains(.printChecked))
        XCTAssertTrue(rig.back.uncertainPrintWords.contains("Screws"))
        // A send cancelled before anything went out reads "unknown" too, but never asks (Codex on #380).
        XCTAssertEqual(rig.cancelled.plates?.first?.status, "unknown")
        XCTAssertFalse(rig.cancelled.printNeedsCheck)
        // A running print still locks the plates.
        var printing = rig.switched; printing.state = .printing
        XCTAssertFalse(printing.canSelectPlate)
    }
    /// Two designs can be the very same file. What printed, what is in doubt and which plate is chosen belong to the one on
    /// the page; the other shows only that file's plates.
    func testAnotherDesignOfTheSameFileNeverShowsThisOnesPlateProgress() throws {
        let sha = String(repeating: "a", count: 64)
        func decode(design: String?) throws -> Project {
            var current: [String: Any] = ["model": "current/model.3mf", "renders": []]
            current["designId"] = design
            let versions: [[String: Any]] = ["one", "two"].enumerated().map { index, id in
                ["id": id, "sealedAtMs": index + 1, "modelSha256": sha, "result": ["model": "versions/\(id)/touched.3mf", "renders": []] as [String: Any]]
            }
            let plates: [[String: Any]] = [
                ["id": "\(sha):0", "fileIndex": 0, "plateIndex": 0, "name": "Base", "fileName": "rig.3mf", "thumbnail": "base.png",
                 "selected": true, "sliced": true, "status": "unknown", "printId": "print", "completedAtMs": 10, "uncertain": true],
                ["id": "\(sha):1", "fileIndex": 0, "plateIndex": 1, "name": "Arm", "fileName": "rig.3mf", "selected": false, "sliced": false, "status": "printed", "completedAtMs": 12],
            ]
            let fields: [String: Any] = ["id": "p", "createdAtMs": 1, "updatedAtMs": 2, "state": "ready", "current": current, "versions": versions, "plates": plates]
            return try JSONDecoder().decode(Project.self, from: JSONSerialization.data(withJSONObject: fields))
        }
        let project = try decode(design: "two")
        let other = project.showingDesign("one")
        XCTAssertEqual(other.plates?.map(\.id), project.plates?.map(\.id))
        XCTAssertEqual(other.plates?.map(\.name), ["Base", "Arm"])
        XCTAssertEqual(other.plates?.first?.thumbnail, "base.png")
        XCTAssertEqual(other.plates?.first?.sliced, true)
        XCTAssertEqual(other.plates?.map(\.statusText), ["Not printed", "Not printed"])
        XCTAssertEqual(other.completedPlateCount, 0)
        XCTAssertNil(other.selectedPlate)
        XCTAssertFalse(other.printNeedsCheck)
        // The design on the page keeps its own, and an older Mac's page reads as before.
        XCTAssertEqual(project.showingDesign("two").plates, project.plates)
        let older = try decode(design: nil)
        XCTAssertEqual(older.showingDesign("one").plates, older.plates)
    }
    /// Astra's review: with another design on the stage, the page's Plates section still showed this design's progress and
    /// its Print buttons.
    func testThePlatesSectionIsOnlyForTheDesignOnThePage() {
        func rig(_ design: String?, plates: Int = 2) -> Project {
            var current: [String: Any] = ["model": "current/model.3mf", "renders": []]
            current["designId"] = design
            return project(["state": "ready", "current": current, "plates": (0..<plates).map { i in
                ["id": "sha:\(i)", "fileIndex": 0, "plateIndex": i, "name": "Plate \(i)", "fileName": "rig.3mf", "selected": i == 0, "sliced": false,
                 "status": "printed", "completedAtMs": 10] as [String: Any]
            }])
        }
        XCTAssertTrue(rig("two").showsPlates(viewing: nil))
        XCTAssertTrue(rig("two").showsPlates(viewing: "two"), "its own row shows the page itself")
        XCTAssertFalse(rig("two").showsPlates(viewing: "one"))
        XCTAssertFalse(rig("two", plates: 1).showsPlates(viewing: nil), "one plate is no choice")
        XCTAssertTrue(rig(nil).showsPlates(viewing: nil), "an older Mac")
        XCTAssertFalse(rig(nil).showsPlates(viewing: "one"))
    }

    private let first = String(repeating: "1", count: 64), second = String(repeating: "2", count: 64)
    private func doubted(_ check: String?, state: String = "ready", print: [String: Any]? = nil, plate: Int = 0, plates: [[String: Any]] = [[:], [:]]) -> Project {
        var fields: [String: Any] = ["state": state, "current": ["model": "current/model.3mf", "renders": []]]
        fields["printCheckId"] = check
        fields["print"] = print
        fields["plates"] = plates.enumerated().map { i, extra in
            ["id": "sha:\(i)", "fileIndex": 0, "plateIndex": i, "name": "Plate \(i)", "fileName": "rig.3mf", "selected": i == plate, "sliced": false,
             "status": "not-printed"].merging(extra) { $1 }
        }
        return project(fields)
    }

    /// The Mac names the send in doubt. While it does, Print asks in every state, a Done project's too (the iPhone skipped
    /// that one), and also when nothing else in the project says so.
    func testANamedCheckIsAskedForInEveryState() throws {
        for state in ["ready", "printed", "confirmed", "sent", "failed"] {
            let named = doubted(first, state: state)
            XCTAssertTrue(named.printNeedsCheck, state)
            XCTAssertEqual(named.printerCheck(design: "a")?.id, first, state)
            XCTAssertTrue(ProjectWords(named).actions.contains(.printChecked), state)
            XCTAssertNil(doubted(nil, state: state).printerCheck(design: "a"), state)
        }
        XCTAssertTrue(doubted(first).uncertainPrintWords.contains("the last print reached"), "never blamed on a plate that isn't in doubt")
        // It is kept with the project on this device, and an odd value is left out like any other.
        XCTAssertEqual(try JSONDecoder().decode(Project.self, from: JSONEncoder().encode(doubted(first))).printCheckId, first)
        XCTAssertNil(project(["printCheckId": 7]).printCheckId)
        // Another design on the stage has no doubt of its own.
        var page = doubted(first)
        page.versions = [try JSONDecoder().decode(Project.DesignVersion.self, from: Data(#"{"id":"one","sealedAtMs":1,"modelSha256":"x","result":{"model":"versions/one/model.stl","renders":[]}}"#.utf8))]
        XCTAssertNil(page.showingDesign("one").printCheckId)
        XCTAssertFalse(page.showingDesign("one").printNeedsCheck)
    }

    /// What was ticked counts for that send, on that plate and design, and for nothing else.
    func testACheckAnswersOnlyTheSendPlateAndDesignItWasTickedFor() {
        let ticked = doubted(first).printerCheck(design: "a")
        XCTAssertEqual(doubted(first).printerCheck(design: "a"), ticked, "read again: the same send")
        XCTAssertNotEqual(doubted(second).printerCheck(design: "a"), ticked, "another send")
        XCTAssertNotEqual(doubted(nil).printerCheck(design: "a"), ticked, "settled: nothing is asked, so nothing is answered")
        XCTAssertNotEqual(doubted(first, plate: 1).printerCheck(design: "a"), ticked)
        XCTAssertNotEqual(doubted(first).printerCheck(design: "b"), ticked)
        XCTAssertEqual(ticked?.id, first, "it keeps the id it was ticked for")
    }

    /// An older Mac names no check: its send's own id tells one attempt from the next, and no id is ever made up to send.
    func testAnOlderMacsCheckIsBoundToItsOwnSend() {
        func sent(_ id: String) -> Project { doubted(nil, print: ["bundleId": "b", "printId": id, "uncertain": true]) }
        let ticked = sent("one").printerCheck(design: nil)
        XCTAssertNotNil(ticked)
        XCTAssertNil(ticked?.id)
        XCTAssertEqual(sent("one").printerCheck(design: nil), ticked)
        XCTAssertNotEqual(sent("two").printerCheck(design: nil), ticked)
        XCTAssertNotEqual(doubted(nil, print: ["bundleId": "b", "uncertain": true]).printerCheck(design: nil),
                          doubted(nil, print: ["bundleId": "c", "uncertain": true]).printerCheck(design: nil), "one from before print ids")
        func plate(_ id: String) -> Project { doubted(nil, plates: [["uncertain": true, "status": "unknown", "printId": id], [:]]) }
        XCTAssertNotNil(plate("one").printerCheck(design: nil))
        XCTAssertNotEqual(plate("one").printerCheck(design: nil), plate("two").printerCheck(design: nil))
        XCTAssertNotEqual(sent("one").printerCheck(design: nil), doubted(first, print: ["bundleId": "b", "printId": "one", "uncertain": true]).printerCheck(design: nil),
                          "the Mac was updated: the check it names is answered itself")
    }

    /// A project that comes back without its design's name leaves an open sheet on the design it knew: a preview of another
    /// one is refused, and that other one counts as a change when the Mac names it.
    func testAnUnnamedPageNeverMovesAnOpenSheetToAnotherDesign() {
        func page(_ design: String?) -> Project {
            var current: [String: Any] = ["model": "current/model.stl", "renders": []]
            current["designId"] = design
            return project(["state": "ready", "current": current, "printCheckId": first])
        }
        var sheet = PrintSheetDesign(page("a"))
        let ticked = page("a").printerCheck(design: sheet.id(page("a")))
        XCTAssertTrue(sheet.accepts("a", for: page("a")))
        XCTAssertFalse(sheet.accepts("b", for: page("a")))
        sheet.see(page(nil))
        XCTAssertEqual(sheet.id(page(nil)), "a")
        XCTAssertFalse(sheet.accepts("b", for: page(nil)), "not this sheet's design, though its page doesn't say")
        XCTAssertTrue(sheet.accepts("a", for: page(nil)))
        XCTAssertTrue(sheet.accepts(nil, for: page(nil)), "a preview that names none is as before")
        XCTAssertEqual(page(nil).printerCheck(design: sheet.id(page(nil))), ticked)
        // Named: another design from its first redraw, before the sheet has noted it, and after.
        XCTAssertEqual(sheet.id(page("b")), "b")
        XCTAssertNotEqual(page("b").printerCheck(design: sheet.id(page("b"))), ticked)
        sheet.see(page("b"))
        XCTAssertEqual(sheet.id(page(nil)), "b")
        XCTAssertFalse(sheet.accepts("a", for: page("b")))
        // An older Mac names none: any preview is of its page.
        var older = PrintSheetDesign()
        older.see(nil); older.see(page(nil))
        XCTAssertNil(older.id(page(nil)))
        XCTAssertTrue(older.accepts(nil, for: page(nil)))
        XCTAssertTrue(older.accepts("a", for: page(nil)))
    }

    func testPlateSelectionUsesCaptureImportPermission() {
        XCTAssertEqual(CompanionClient.scope("POST", "/v1/objects/00000000-0000-4000-8000-000000000001/plate-selection"), "captures:import")
    }
    func testOlderCompanionDoesNotInventPlates() throws {
        let project = try JSONDecoder().decode(Project.self, from: Data(#"{"id":"p","createdAtMs":1,"updatedAtMs":2,"state":"ready"}"#.utf8))
        XCTAssertNil(project.plates)
        XCTAssertFalse(project.canSelectPlate)
    }
}
