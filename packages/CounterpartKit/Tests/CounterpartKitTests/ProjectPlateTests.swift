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
    func testPlateSelectionUsesCaptureImportPermission() {
        XCTAssertEqual(CompanionClient.scope("POST", "/v1/objects/00000000-0000-4000-8000-000000000001/plate-selection"), "captures:import")
    }
    func testOlderCompanionDoesNotInventPlates() throws {
        let project = try JSONDecoder().decode(Project.self, from: Data(#"{"id":"p","createdAtMs":1,"updatedAtMs":2,"state":"ready"}"#.utf8))
        XCTAssertNil(project.plates)
        XCTAssertFalse(project.canSelectPlate)
    }
}
