import XCTest
@testable import CounterpartKit
#if canImport(AppKit)
import AppKit
import SwiftUI
#endif

/// The checks a design carries: read in full or not at all, each design's own, and always for what they cover, whichever
/// plate is selected.
final class DesignChecksTests: XCTestCase {
    private let assembly: [String: Any] = [
        "id": String(repeating: "0a", count: 32), "scope": "assembly", "conditions": ["2 kg on the platform."],
        "findings": [["name": "Arm clearance", "status": "checked", "detail": "0.4 mm clear."],
                     ["name": "Hinge pin", "status": "issue", "detail": "Overlaps by 0.1 mm."],
                     ["name": "Clamp grip", "status": "unresolved", "detail": "The desk's thickness wasn't given."]],
        "limitations": ["Layer adhesion wasn't modelled."],
    ]
    private let part: [String: Any] = ["id": String(repeating: "b1", count: 32), "scope": "part", "conditions": [String](),
                                       "findings": [["name": "Wall thickness", "status": "checked", "detail": "4 mm everywhere."]],
                                       "limitations": [String]()]
    private func result(_ checks: Any?, _ more: [String: Any] = [:]) -> [String: Any] {
        var result: [String: Any] = ["model": "current/model.stl", "renders": [String]()]
        if let checks { result["designChecks"] = checks }
        return result.merging(more) { $1 }
    }
    private func version(_ id: String, _ checks: Any?) -> [String: Any] {
        ["id": id, "sealedAtMs": 1, "modelSha256": "aa", "result": result(checks)]
    }

    func testSharedChecksAndAnOlderRevision() throws {
        let wire = try XCTUnwrap(JSONSerialization.jsonObject(with: fixture("project-design-checks.json")) as? [String: Any])
        let data = try JSONSerialization.data(withJSONObject: XCTUnwrap(wire["project"]))
        let read = try JSONDecoder().decode(Project.self, from: data)
        XCTAssertNil(read.showingDesign("first").current?.designChecks)
        XCTAssertEqual(read.showingDesign("second").current?.designChecks?.scope, .part)
        XCTAssertEqual(read.current?.designChecks?.findings.map(\.status), [.issue, .unresolved, .checked])
        XCTAssertEqual(read.showingDesign("third").current?.designChecks, read.current?.designChecks)
        XCTAssertNotNil(read.current?.draft)
    }

    func testTheReportIsKeptAsSentInOrderAndSurvivesTheCache() throws {
        let read = project(["state": "ready", "current": result(assembly)])
        let checks = try XCTUnwrap(read.current?.designChecks)
        XCTAssertEqual(checks, Project.DesignChecks(
            id: String(repeating: "0a", count: 32), scope: .assembly, conditions: ["2 kg on the platform."],
            findings: [.init(name: "Arm clearance", status: .checked, detail: "0.4 mm clear."),
                       .init(name: "Hinge pin", status: .issue, detail: "Overlaps by 0.1 mm."),
                       .init(name: "Clamp grip", status: .unresolved, detail: "The desk's thickness wasn't given.")],
            limitations: ["Layer adhesion wasn't modelled."]))
        XCTAssertEqual(try JSONDecoder().decode(Project.self, from: JSONEncoder().encode(read)).current?.designChecks, checks)
        let minimal = try XCTUnwrap(project(["current": result(part)]).current?.designChecks, "empty conditions and limitations are still a report")
        XCTAssertEqual(minimal.scope, .part)
        XCTAssertEqual(minimal.findings, [.init(name: "Wall thickness", status: .checked, detail: "4 mm everywhere.")])
    }

    func testTheWordsOnScreen() {
        XCTAssertEqual(Project.DesignChecks.title, "Design checks")
        XCTAssertEqual(Project.DesignChecks.physicalTesting, "Physical testing needed")
        XCTAssertEqual(Project.DesignChecks.conditionsTitle, "Conditions")
        XCTAssertEqual(Project.DesignChecks.limitationsTitle, "Limitations")
        XCTAssertEqual([Project.DesignChecks.Scope.assembly, .part].map(\.label), ["Whole assembly", "Part"])
        XCTAssertEqual([Project.DesignChecks.Finding.Status.checked, .issue, .unresolved].map(\.label), ["Checked", "Issue", "Unresolved"])
    }

    /// Dropping only the finding that can't be read could hide an issue. The design itself always stays.
    func testAReportThatCantBeReadInFullIsLeftOutAndTheDesignStays() {
        func changed(_ key: String, _ value: Any?) -> [String: Any] { var copy = assembly; copy[key] = nil; if let value { copy[key] = value }; return copy }
        var bad: [(String, Any)] = [
            ("null", NSNull()), ("not an object", "checked"),
            ("a short id", changed("id", "0a")), ("an uppercase id", changed("id", String(repeating: "0A", count: 32))),
            ("a full-width id", changed("id", String(repeating: "\u{FF10}", count: 64))), ("a non-hex id", changed("id", String(repeating: "g", count: 64))),
            ("an unknown scope", changed("scope", "plate")),
            ("a condition that isn't words", changed("conditions", ["Dry.", 3] as [Any])),
            ("an unknown status", changed("findings", [["name": "Pin", "status": "checked", "detail": "Clear."], ["name": "Arm", "status": "passed", "detail": "Clear."]])),
            ("a finding without its detail", changed("findings", [["name": "Pin", "status": "issue"]])),
            ("empty findings", changed("findings", [[String: Any]]())),
            ("too many findings", changed("findings", Array(repeating: ["name": "Pin", "status": "checked", "detail": "Clear."], count: 49))),
            ("too many conditions", changed("conditions", Array(repeating: "Dry.", count: 17))),
            ("too many limitations", changed("limitations", Array(repeating: "No heat.", count: 17))),
            ("empty finding name", changed("findings", [["name": "", "status": "checked", "detail": "Clear."]])),
            ("empty finding detail", changed("findings", [["name": "Pin", "status": "checked", "detail": ""]])),
            ("untrimmed finding detail", changed("findings", [["name": "Pin", "status": "checked", "detail": " Clear."]])),
            ("oversized finding name", changed("findings", [["name": String(repeating: "a", count: 121), "status": "checked", "detail": "Clear."]])),
            ("oversized finding detail", changed("findings", [["name": "Pin", "status": "checked", "detail": String(repeating: "a", count: 513)]])),
            ("control char in detail", changed("findings", [["name": "Pin", "status": "checked", "detail": "a\nb"]])),
            ("del char in condition", changed("conditions", ["a\u{007f}b"])),
            ("bidi format char in limitation", changed("limitations", ["a\u{202e}b"])),
        ]
        for key in ["id", "scope", "conditions", "findings", "limitations"] { bad.append(("no \(key)", changed(key, nil))) }
        for (name, checks) in bad {
            let read = project(["current": result(checks)])
            XCTAssertEqual(read.current?.model, "current/model.stl", name)
            XCTAssertNil(read.current?.designChecks, name)
        }
        XCTAssertNil(project(["current": result(nil)]).current?.designChecks, "an older companion sends none")
    }

    func testEachDesignShowsItsOwnChecksOrNone() {
        let read = project(["state": "ready", "current": result(assembly),
                            "versions": [version("first", nil), version("second", part), version("newest", assembly)]])
        XCTAssertEqual(read.showingDesign(nil).current?.designChecks?.scope, .assembly)
        XCTAssertEqual(read.showingDesign("newest").current?.designChecks, read.current?.designChecks)
        XCTAssertEqual(read.showingDesign("second").current?.designChecks?.scope, .part)
        XCTAssertNil(read.showingDesign("first").current?.designChecks, "never the newest design's checks on an earlier one")
    }

    func testADraftKeepsItsWarningBesideItsChecks() throws {
        let draft = project(["state": "ready", "current": result(assembly, ["draft": ["reasons": ["Model the desk."]]])])
        XCTAssertEqual(draft.current?.draft?.reasons, ["Model the desk."])
        XCTAssertNotNil(draft.current?.designChecks)
        XCTAssertEqual(ProjectWords(draft).line, Project.DesignDraft.line)
        let finished = project(["state": "ready", "current": result(assembly)])
        XCTAssertNil(finished.current?.draft, "an issue in the checks makes no draft of its own")
    }

    func testSelectingAPlateLeavesTheChecksOnTheWholeAssembly() {
        func plates(_ selected: Int) -> Project {
            project(["state": "ready", "kind": "published", "current": result(assembly),
                     "publishedSelection": ["fileIndex": 0, "plateIndex": selected, "sliced": false],
                     "plates": (0..<2).map { ["id": "p\($0)", "fileIndex": 0, "plateIndex": $0, "name": "Plate \($0 + 1)", "fileName": "rig.3mf",
                                              "selected": $0 == selected, "sliced": false, "status": "not-printed"] as [String: Any] }])
        }
        XCTAssertEqual(plates(1).selectedPlate?.name, "Plate 2")
        XCTAssertEqual(plates(1).current?.designChecks?.scope.label, "Whole assembly")
        XCTAssertEqual(plates(1).current?.designChecks, plates(0).current?.designChecks)
    }

    #if canImport(AppKit)
    /// The Mac's project page doesn't scroll: a long report stays inside its height there, and the iPhone's page takes it all.
    @MainActor func testALongReportScrollsInsideItsHeightOnlyWhereThePageDoesnt() throws {
        guard #available(macOS 26.0, *) else { throw XCTSkip("the view needs macOS 26") }
        let long = Project.DesignChecks(
            id: String(repeating: "0a", count: 32), scope: .assembly, conditions: ["2 kg on the platform."],
            findings: (0..<20).map { .init(name: "Joint \($0)", status: .unresolved, detail: String(repeating: "Its material wasn't given. ", count: 8)) },
            limitations: ["Layer adhesion wasn't modelled."])
        func height(_ limit: CGFloat?, expanded: Bool) -> CGFloat {
            NSHostingView(rootView: DesignChecksView(checks: long, maxContentHeight: limit, expanded: expanded).frame(width: 600)).fittingSize.height
        }
        let closed = height(220, expanded: false)
        XCTAssertGreaterThan(closed, 50, "the title, what it covers and Physical testing needed")
        XCTAssertGreaterThan(height(nil, expanded: true), 800, "every finding takes up room")
        let bounded = height(220, expanded: true)
        XCTAssertGreaterThan(bounded, closed + 100)
        XCTAssertLessThan(bounded, closed + 220 + 40)
    }
    #endif
}
