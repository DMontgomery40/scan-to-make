import Foundation
import XCTest
@testable import CounterpartKit

/// Pictures: the gallery is derived from the project's data, the same on every client
/// (packages/contracts/fixtures/project-gallery.json, also read by Android and Linux).
final class ProjectGalleryTests: XCTestCase {
    func testEveryClientDerivesTheSamePicturesFromTheSharedCases() throws {
        let data = try Data(contentsOf: repoRoot.appending(path: "packages/contracts/fixtures/project-gallery.json"))
        let doc = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        let cases = try XCTUnwrap(doc["cases"] as? [[String: Any]])
        XCTAssertGreaterThanOrEqual(cases.count, 8)
        // `designs`: a sealed design shown from its history has its own pictures, never the newest design's.
        var shown: [(name: String, project: Project, item: [String: Any])] = []
        for item in cases {
            let name = item["name"] as! String
            let project = try JSONDecoder().decode(Project.self, from: JSONSerialization.data(withJSONObject: item["project"]!))
            shown.append((name, project, item))
            for (id, entries) in (item["designs"] as? [String: Any]) ?? [:] {
                shown.append(("\(name), design \(id)", project.showingDesign(id), ["entries": entries]))
            }
        }
        XCTAssertGreaterThan(shown.count, cases.count)
        for (name, project, item) in shown {
            let expected = item["entries"] as! [[String: Any]]
            let gallery = ProjectGallery(project: project)
            XCTAssertEqual(gallery.entries.map(\.id), expected.map { $0["id"] as! String }, name)
            if let photo = item["photoPicture"] as? String { XCTAssertEqual(project.photoPicture, photo, name) }
            if let locate = item["canLocate"] as? Bool { XCTAssertEqual(project.canLocate, locate, name) }
            for (entry, want) in zip(gallery.entries, expected) {
                XCTAssertEqual(entry.kind.rawValue, want["kind"] as? String, name)
                if let surface = want["placementSurface"] as? Bool { XCTAssertEqual(entry.isPlacementSurface, surface, name) }
                XCTAssertEqual(entry.label, want["label"] as? String, name)
                XCTAssertEqual(entry.measures, want["measures"] as? String, name)
                XCTAssertEqual(entry.sizeMm, want["sizeMm"] as? [Double], name)
                XCTAssertEqual(entry.photos, (want["photos"] as? [String]) ?? [], name)
                switch entry.colour {
                case .neutral: XCTAssertEqual(want["colour"] as? String, "neutral", name)
                case .own: XCTAssertEqual(want["colour"] as? String, "own", name)
                case .spool(let hex): XCTAssertEqual(want["colour"] as? String, hex, name)
                }
                if let still = want["still"] as? String {
                    let got: String = switch project.still(for: entry) {
                    case .picture(let path): path
                    case .waiting: "waiting"
                    case .notAvailable: "not available"
                    }
                    XCTAssertEqual(got, still, "\(name): \(entry.id)'s stage")
                }
                // #840: what the stage's AR opens, the one rule every client derives (null: none).
                XCTAssertTrue(want.keys.contains("ar"), "\(name): \(entry.id) says what its AR opens")
                XCTAssertEqual(entry.ar, want["ar"] as? String, "\(name): \(entry.id)'s AR")
                let drawing = want["drawing"] as! [String: Any]
                switch entry.drawing {
                case .model(let path): XCTAssertEqual(drawing["model"] as? String, path, name)
                case .picture(let path): XCTAssertEqual(drawing["picture"] as? String, path, name)
                case .assembly(let part, let object, let seats):
                    XCTAssertEqual(seats.first?.sizeReference?.measuredMm, want["measuredSpanMm"] as? Double, name)
                    let want = drawing["assembly"] as! [String: Any]
                    XCTAssertEqual(want["part"] as? String, part, name)
                    XCTAssertEqual(want["object"] as? String, object, name)
                    XCTAssertEqual(want["seats"] as? Int, seats.count, name)
                // #691, #858: a design drawn part by part, each mesh with its colour ("neutral" without one), as Android compares it.
                case .parts(let parts):
                    XCTAssertEqual(parts.map { ["mesh": $0.mesh, "colour": $0.colour.hex ?? "neutral"] }, drawing["parts"] as? [[String: String]], name)
                }
            }
        }
    }

    func testAnEarlierDesignNeverCarriesTheNewestDesignsPlatesOrPlateChoice() throws {
        let data = try Data(contentsOf: repoRoot.appending(path: "packages/contracts/fixtures/project-gallery.json"))
        let doc = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        let cases = try XCTUnwrap(doc["cases"] as? [[String: Any]])
        let item = try XCTUnwrap(cases.first { ($0["name"] as? String)?.hasPrefix("a fit laid out on two plates") == true })
        let project = try JSONDecoder().decode(Project.self, from: JSONSerialization.data(withJSONObject: item["project"]!))
        let views = try XCTUnwrap(project.versions).map { project.showingDesign($0.id) }
        XCTAssertEqual(views.count, 3)
        let onePiece = views[0], threePlates = views[1], newest = views[2]
        XCTAssertNil(onePiece.plates)
        XCTAssertNil(onePiece.publishedSelection)
        XCTAssertEqual(threePlates.plates?.map(\.plateIndex), [0, 1, 2])
        XCTAssertEqual(threePlates.plates?.map(\.name), ["Cradle", "Feet", "Clips"])
        XCTAssertNil(threePlates.selectedPlate)
        XCTAssertNil(threePlates.publishedSelection)
        XCTAssertEqual(newest.plates, project.plates, "the same file: its plates as they are, with what printed and which is chosen")
        XCTAssertEqual(newest.publishedSelection, project.publishedSelection)
        // The copy this device keeps for when the Mac is away still knows each design's plates.
        let kept = try JSONDecoder().decode(Project.self, from: JSONEncoder().encode(project))
        XCTAssertEqual(kept.showingDesign(project.versions?[1].id).plates, threePlates.plates)
    }

    /// #840: the AR rule as a table. Each row is a project as the companion keeps it, and what its first entry's AR opens.
    func testWhetherARIsOfferedAndWhatItOpensIsOneRule() {
        let rows: [(String, [String: Any], String?)] = [
            ("Mic mount: a one-colour STL design", ["state": "confirmed", "current": ["model": "current/model.stl", "renders": []]], "model.stl"),
            ("Pink snap-lid box: a pass's 3MF with its merged mesh listed",
             ["state": "confirmed", "kind": "fit", "current": ["model": "current/model.3mf", "renders": [], "mergedMesh": "current/model.stl"]], "current/model.stl"),
            ("the same 3MF when the Mac lists no merged mesh", ["state": "confirmed", "kind": "fit", "current": ["model": "current/model.3mf", "renders": ["current/renders/1.png"]]], nil),
            ("a merged mesh listed beside another file", ["state": "confirmed", "kind": "fit", "current": ["model": "current/model.3mf", "renders": [], "mergedMesh": "elsewhere/model.stl"]], nil),
            ("Bike-oil bottle holder: a designer's published 3MF plate",
             ["state": "confirmed", "kind": "published", "current": ["model": "original/6c1f-first-plate.3mf", "renders": []]], nil),
            ("a designer's published 3MF that claims a merged mesh", ["state": "confirmed", "kind": "published", "current": ["model": "current/model.3mf", "renders": [], "mergedMesh": "current/model.stl"]], nil),
            ("bag clip: a designer's published STL", ["state": "confirmed", "kind": "published", "current": ["model": "original/111c-BAG CLIP.stl", "renders": []]], "model.stl"),
            ("an earlier design sealed as touched.stl", ["state": "confirmed", "current": ["model": "versions/31cc/touched.stl", "renders": []]], "versions/31cc/touched.stl"),
            ("a result in another format", ["state": "ready", "current": ["model": "current/model.obj", "renders": []]], nil),
            ("a scan alone, Object Capture's USDZ", ["state": "ready", "kind": "fit", "scan": "scan.usdz"], "scan/scan.usdz"),
            ("a scan alone, a handheld STL", ["state": "ready", "kind": "fit", "scan": "scan.stl"], nil),
            ("no result and no scan", ["state": "new"], nil),
            // Review R2 on #843: the scan's AR is the file this phone may fetch, chosen here, never again by the chip.
            ("a 192 MB Mac rebuild with the phone's 9 MB preview beside it: the preview",
             ["state": "ready", "kind": "fit", "scan": "scan.usdz", "scanFiles": [["name": "scan.usdz", "bytes": 191_981_699], ["name": "phone-preview.usdz", "bytes": 9_201_716]]],
             "scan/phone-preview.usdz"),
            ("a 192 MB Mac rebuild alone: none (too large for a phone; its picture says so)",
             ["state": "ready", "kind": "fit", "scan": "scan.usdz", "scanFiles": [["name": "scan.usdz", "bytes": 191_981_699]]], nil),
            ("a 15 MB scan the Mac lists: the scan", ["state": "ready", "kind": "fit", "scan": "scan.usdz", "scanFiles": [["name": "scan.usdz", "bytes": 15_961_620]]], "scan/scan.usdz"),
            ("a listed handheld STL scan: none", ["state": "ready", "kind": "fit", "scan": "scan.stl", "scanFiles": [["name": "scan.stl", "bytes": 1_000]]], nil),
        ]
        for (name, json, want) in rows {
            XCTAssertEqual(ProjectGallery(project: project(json)).first?.ar, want, name)
        }
        let onlyHere = project(["state": "new"])
        XCTAssertEqual(ProjectGallery(project: onlyHere, scanOnThisDevice: true).first?.ar, "scan/scan.usdz", "a scan still only on this phone opens its own file")
    }

    /// #840, the sweep: every combination of missing, extra and odd model, merged mesh, scan, print and plates. The gallery
    /// never stops the app, and the rule holds for each entry: a part offers only an STL it turns, a scan only its own USDZ,
    /// Together and a plate nothing.
    func testEveryCombinationOfProjectMediaDerivesWithoutCrashingAndKeepsTheRule() {
        let models: [String?] = [nil, "current/model.stl", "current/model.3mf", "versions/a/touched.stl", "versions/a/touched.3mf",
                                 "original/x.3mf", "original/x.stl", "current/model.obj", "", "model.STL", "current/"]
        let merged: [String?] = [nil, "current/model.stl", "versions/a/model.stl", "", "../model.stl"]
        let scans: [String?] = [nil, "scan.usdz", "scan.stl", "scan.usdc", "scan.3mf", "", "SCAN.USDZ"]
        let kinds: [String?] = [nil, "fit", "copy", "published", "describe"]
        let prints: [[String: Any]?] = [nil, ["bundleId": "b"], ["bundleId": "b", "spools": [["colour": "#F5547C", "material": "PLA", "name": "Pink"]]],
                                       ["bundleId": "b", "spools": [["colour": "#F5547C"], ["colour": "#000000"]]]]
        let plates: [[[String: Any]]?] = [nil, [], [["id": "p:0", "name": "", "thumbnail": "renders/p0.png"], ["id": "p:1", "name": "Lid"]]]
        // Review R2 on #843: what the Mac lists of the scan, by size: nothing, a small scan, a 192 MB rebuild with and
        // without the phone's preview, the preview alone.
        let listings: [((String) -> [[String: Any]])?] = [nil, { _ in [] }, { [["name": $0, "bytes": 15_961_620]] },
                                                         { [["name": $0, "bytes": 191_981_699]] },
                                                         { [["name": $0, "bytes": 191_981_699], ["name": "phone-preview.usdz", "bytes": 9_201_716]] },
                                                         { _ in [["name": "phone-preview.usdz", "bytes": 9_201_716]] }]
        var checked = 0
        for model in models { for mesh in merged { for scan in scans { for kind in kinds { for print in prints { for plate in plates { for listing in listings {
            var json: [String: Any] = ["state": model == nil ? "new" : "confirmed"]
            if let model {
                var current: [String: Any] = ["model": model, "renders": [], "seats": [["name": "s", "rotationDeg": [0, 0, 0], "translationMm": [0, 0, 0]]]]
                if let mesh { current["mergedMesh"] = mesh }
                json["current"] = current
            }
            if let scan { json["scan"] = scan }
            if let kind { json["kind"] = kind }
            if let print { json["print"] = print }
            if let plate { json["plates"] = plate }
            if let listing, let scan { json["scanFiles"] = listing(scan) }
            let p = project(json)
            for onDevice in [false, true] {
                for entry in ProjectGallery(project: p, scanOnThisDevice: onDevice).entries {
                    switch entry.kind {
                    case .part: if let ar = entry.ar { XCTAssertTrue(ar.lowercased().hasSuffix(".stl"), "\(json): \(ar)"); XCTAssertEqual(entry.drawing, .model(ar)) }
                    case .scan:
                        if let ar = entry.ar {
                            XCTAssertTrue(ar.lowercased().hasSuffix(".usdz"), "\(json): \(ar)")
                            // The file opened is one this phone may fetch, never one over its limit.
                            let listed = p.scanFiles?.first { "scan/\($0.name)" == ar }
                            XCTAssertLessThanOrEqual(listed?.bytes ?? 0, Double(CompanionClient.scanLimit), "\(json): \(ar)")
                        }
                        if p.scanModel(limit: Double(CompanionClient.scanLimit)) == .tooLarge { XCTAssertNil(entry.ar, "\(json): too large, no AR") }
                    case .together, .plate, .inside: XCTAssertNil(entry.ar, "\(json)")
                    }
                    XCTAssertEqual(entry.arMesh, entry.kind == .part ? entry.ar : nil)
                }
            }
            _ = p.arTint; _ = p.partMesh; _ = p.mediaVersion
            checked += 1
        } } } } } } }
        XCTAssertEqual(checked, models.count * merged.count * scans.count * kinds.count * prints.count * plates.count * listings.count)
    }

    func testOneEntryShowsAloneAndTheResultShowsFirst() {
        let described = project(["state": "ready", "kind": "fit", "current": ["model": "current/model.stl", "renders": []]])
        XCTAssertEqual(ProjectGallery(project: described).entries.count, 1)
        let scanned = project(["state": "ready", "kind": "fit", "scan": "scan.usdz", "current": ["model": "current/model.stl", "renders": []]])
        XCTAssertEqual(ProjectGallery(project: scanned).first?.kind, .part, "the result first once there is one")
        let waiting = project(["state": "touching-up", "kind": "fit", "scan": "scan.usdz"])
        XCTAssertEqual(ProjectGallery(project: waiting).first?.kind, .scan, "the scan before that")
    }

    func testAScanOnlyThisPhoneHoldsIsStillShown() {
        let draft = project(["state": "new", "kind": "fit"])
        XCTAssertEqual(ProjectGallery(project: draft).entries.count, 0)
        XCTAssertEqual(ProjectGallery(project: draft, scanOnThisDevice: true).entries.map(\.label), ["What you scanned"])
    }

    func testAPartListFeedsTheGalleryThroughItsSeam() {
        // The separate part-list design (a box and its lid, one part changed) feeds `parts`; nothing else changes.
        let box = project(["state": "ready", "kind": "fit", "scan": "scan.usdz", "current": ["model": "current/model.stl", "renders": []]])
        let parts = [PrintablePart(id: "box", label: "Box", drawing: .model("parts/box.stl"), colour: .spool("#FFFFFF")),
                     PrintablePart(id: "lid", label: "Lid", drawing: .model("parts/lid.stl"), colour: .neutral)]
        let gallery = ProjectGallery(project: box, parts: parts)
        XCTAssertEqual(gallery.entries.map(\.label), ["Box", "Lid", "What you scanned"])
        XCTAssertEqual(gallery.entries[0].colour, .spool("#FFFFFF"), "each printable part wears its own spool")
    }

    func testTheSizeChipNamesWhatItMeasures() {
        let entry = ProjectGallery(project: project(["state": "ready", "kind": "fit", "current": ["model": "current/model.stl", "renders": [], "sizeMm": [213, 43, 82]]])).entries[0]
        XCTAssertEqual(entry.sizeText(), "Part · 213 × 43 × 82 mm")
        XCTAssertEqual(entry.sizeText([66.2, 30.6, 150]), "Part · 66.2 × 30.6 × 150 mm")
    }

    /// #691: a multi-part design is drawn part by part, each mesh in its own colour, on every client: the five shared cases
    /// in packages/contracts/fixtures/project-parts.json (also read by Android and Linux). `draw` is what the part's stage
    /// turns for the design shown; `drawVersion` the same for a sealed design shown from its history.
    func testEveryClientDrawsEachPartInItsOwnColourFromTheSharedCases() throws {
        let data = try Data(contentsOf: repoRoot.appending(path: "packages/contracts/fixtures/project-parts.json"))
        let doc = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        let cases = try XCTUnwrap(doc["cases"] as? [[String: Any]])
        XCTAssertEqual(cases.count, 5)
        func drawn(_ project: Project) -> [[String: String]] {
            guard let entry = ProjectGallery(project: project).entries.first(where: { $0.kind == .part }) else { return [] }
            func name(_ colour: ProjectGallery.Colour) -> String { if case .spool(let hex) = colour { return hex }; return "neutral" }
            return switch entry.drawing {
            case .parts(let parts): parts.map { ["mesh": $0.mesh, "colour": name($0.colour)] }
            case .model(let mesh): [["mesh": mesh, "colour": name(entry.colour)]]
            case .picture, .assembly: []
            }
        }
        for item in cases {
            let name = item["name"] as! String
            var object = item["object"] as! [String: Any]
            for (key, value) in ["id": "6f1c1b6e-2d1e-4c3a-9a51-0e7a0b9e1a99", "createdAtMs": 1.0, "updatedAtMs": 2.0, "state": "ready", "photos": [String]()] as [String: Any]
            where object[key] == nil { object[key] = value }
            let project = try JSONDecoder().decode(Project.self, from: JSONSerialization.data(withJSONObject: object))
            XCTAssertEqual(drawn(project), item["draw"] as? [[String: String]], name)
            for (version, want) in (item["drawVersion"] as? [String: [[String: String]]]) ?? [:] {
                XCTAssertEqual(drawn(project.showingDesign(version)), want, "\(name), version \(version)")
            }
            // A design drawn part by part opens AR too (#845), written from its parts.
            if case .parts(let parts)? = ProjectGallery(project: project).entries.first(where: { $0.kind == .part })?.drawing {
                XCTAssertEqual(ProjectGallery(project: project).entries.first { $0.kind == .part }?.ar, parts.first?.mesh, name)
            }
        }
        func decode(_ block: [String: Any]) throws -> Project {
            var object = try XCTUnwrap(block["object"] as? [String: Any])
            for (key, value) in ["id": "6f1c1b6e-2d1e-4c3a-9a51-0e7a0b9e1a95", "createdAtMs": 1.0, "updatedAtMs": 2.0, "state": "ready", "photos": [String]()] as [String: Any]
            where object[key] == nil { object[key] = value }
            return try JSONDecoder().decode(Project.self, from: JSONSerialization.data(withJSONObject: object))
        }
        // `unreadable` (review of #869/#872, P2-4): one entry a client can't read and there are no parts at all.
        let unreadable = try XCTUnwrap(doc["unreadable"] as? [String: Any])
        XCTAssertEqual(drawn(try decode(unreadable)), unreadable["draw"] as? [[String: String]], "unreadable: all or nothing")
        // `plates`: a kit's plates each turn their own parts (and any part with no plate); a plate with none keeps its
        // picture. Its AR is its first part's mesh, none for a picture.
        let plates = try XCTUnwrap(doc["plates"] as? [String: Any])
        let want = try XCTUnwrap(plates["drawPlates"] as? [String: Any])
        let entries = ProjectGallery(project: try decode(plates)).entries.filter { $0.kind == .plate }
        XCTAssertEqual(Set(entries.map(\.id)), Set(want.keys), "one entry per plate")
        func name(_ colour: ProjectGallery.Colour) -> String { colour.hex ?? "neutral" }
        for entry in entries {
            switch entry.drawing {
            case .parts(let parts):
                XCTAssertEqual(parts.map { ["mesh": $0.mesh, "colour": name($0.colour)] }, want[entry.id] as? [[String: String]], entry.id)
                XCTAssertEqual(entry.ar, parts.first?.mesh, "\(entry.id)'s AR")
            case .picture(let path):
                XCTAssertEqual(path, (want[entry.id] as? [String: String])?["picture"], entry.id)
                XCTAssertNil(entry.ar, "\(entry.id): a picture offers no AR")
            default: XCTFail("\(entry.id): \(entry.drawing)")
            }
        }
    }

    /// Review of #872 (P2-4): `parts` is all or nothing. One malformed entry and the design is drawn as if it had none (the
    /// merged mesh, neutral), never its other parts with one missing; Android and Linux read it the same way.
    func testOneMalformedPartDrawsTheDesignWithoutParts() throws {
        let data = try Data(contentsOf: repoRoot.appending(path: "packages/contracts/fixtures/project-parts.json"))
        let doc = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        var object = try XCTUnwrap((doc["cases"] as? [[String: Any]])?.first?["object"] as? [String: Any])
        for (key, value) in ["id": "6f1c1b6e-2d1e-4c3a-9a51-0e7a0b9e1a97", "createdAtMs": 1.0, "updatedAtMs": 2.0, "state": "ready",
                             "photos": [String]()] as [String: Any] { object[key] = value }
        var current = try XCTUnwrap(object["current"] as? [String: Any])
        var parts = try XCTUnwrap(current["parts"] as? [[String: Any]])
        parts[1]["mesh"] = 7 // not a path
        current["parts"] = parts
        object["current"] = current
        let project = try JSONDecoder().decode(Project.self, from: JSONSerialization.data(withJSONObject: object))
        XCTAssertNil(project.current?.parts, "one malformed part: no parts at all")
        let part = try XCTUnwrap(ProjectGallery(project: project).entries.first { $0.kind == .part })
        XCTAssertEqual(part.drawing, .model("current/model.stl"), "the merged mesh")
        XCTAssertEqual(part.colour, .neutral)
    }

    /// #691: a copy's Together is the part in the scan's place, drawn as the part is (each part in its colour), never the
    /// part inside the scan (DAD, b8158144: they z-fought, with the turntable and a loose chunk of the scan). A fit's
    /// Together is still the part with the scanned object in each seat.
    func testACopysTogetherIsThePartInTheScansPlaceNotInsideTheScan() throws {
        let data = try Data(contentsOf: repoRoot.appending(path: "packages/contracts/fixtures/project-parts.json"))
        let doc = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        var object = try XCTUnwrap((doc["cases"] as? [[String: Any]])?.first?["object"] as? [String: Any])
        var current = try XCTUnwrap(object["current"] as? [String: Any])
        current["seats"] = [["rotationDeg": [0, 0, 0], "translationMm": [0, -19.5, 3]]]
        object["current"] = current
        for (key, value) in ["id": "6f1c1b6e-2d1e-4c3a-9a51-0e7a0b9e1a98", "createdAtMs": 1.0, "updatedAtMs": 2.0, "state": "ready",
                             "photos": [String](), "scan": "scan.usdz"] as [String: Any] { object[key] = value }
        let copy = try JSONDecoder().decode(Project.self, from: JSONSerialization.data(withJSONObject: object))
        let entries = ProjectGallery(project: copy).entries
        let part = try XCTUnwrap(entries.first { $0.kind == .part }), together = try XCTUnwrap(entries.first { $0.kind == .together })
        XCTAssertEqual(together.drawing, part.drawing, "the part as it is drawn, part by part in its colours")
        if case .assembly = together.drawing { XCTFail("no scan drawn over the copy") }
        XCTAssertNil(together.ar)
        object["kind"] = "fit"
        let fit = try JSONDecoder().decode(Project.self, from: JSONSerialization.data(withJSONObject: object))
        let fitTogether = try XCTUnwrap(ProjectGallery(project: fit).entries.first { $0.kind == .together }, "a fit keeps its Together")
        guard case .assembly(let mesh, let scan, let fitSeats) = fitTogether.drawing else { return XCTFail("a fit's Together is the part with the object in its seats") }
        XCTAssertEqual(mesh, "current/model.stl", "the merged mesh"); XCTAssertEqual(scan, "scan/scan.usdz"); XCTAssertEqual(fitSeats.count, 1)
    }

    /// #858, #691 (the companion's `copyLeadsWithScan`): a copy leads with its scan only while no spool is chosen and none
    /// of its parts has a colour; a part list that can't be read is no parts, so it still leads with its scan.
    func testACopyLeadsWithItsScanUntilItsResultIsShownInItsColours() throws {
        func copy(_ parts: [[String: Any]]?) throws -> Project {
            var current: [String: Any] = ["model": "current/model.3mf", "mergedMesh": "current/model.stl", "renders": []]
            if let parts { current["parts"] = parts }
            let object: [String: Any] = ["id": "6f1c1b6e-2d1e-4c3a-9a51-0e7a0b9e1a94", "createdAtMs": 1.0, "updatedAtMs": 2.0, "state": "ready",
                                         "kind": "copy", "scan": "scan.usdz", "photos": [String](), "current": current]
            return try JSONDecoder().decode(Project.self, from: JSONSerialization.data(withJSONObject: object))
        }
        let coloured = [["id": "1/1", "colour": "#C9A26B", "mesh": "current/parts/part-1.stl"], ["id": "1/2", "mesh": "current/parts/part-2.stl"]]
        XCTAssertEqual(ProjectGallery(project: try copy(coloured)).first?.kind, .part, "one part with a colour: the copy leads")
        let plain = [["id": "1/1", "mesh": "current/parts/part-1.stl"], ["id": "1/2", "mesh": "current/parts/part-2.stl"]]
        XCTAssertEqual(ProjectGallery(project: try copy(plain)).first?.kind, .scan, "parts with no colour: the scan leads")
        XCTAssertEqual(ProjectGallery(project: try copy(nil)).first?.kind, .scan, "no parts: the scan leads")
        for mesh in ["", "/tmp/b.stl", "current/../b.stl"] {
            let unsafe = try copy([coloured[0], ["id": "1/2", "mesh": mesh]])
            XCTAssertNil(unsafe.current?.parts)
            XCTAssertEqual(ProjectGallery(project: unsafe).first?.kind, .scan)
        }
        let unreadable = [["id": "1/1", "colour": "#C9A26B", "mesh": "current/parts/part-1.stl"], ["id": "1/2", "colour": "#1A1A1A"]]
        XCTAssertEqual(ProjectGallery(project: try copy(unreadable)).first?.kind, .scan, "a part list that can't be read: the scan leads")
    }

    /// The stage stays dark for every colour: a dark part is made readable in its material, not by changing the
    /// backdrop. Its drawn colour is lifted to the floor the Mac's still pictures use; colours already above it are
    /// drawn as they are.
    func testEveryFilamentColourStaysReadableOnTheDarkStage() throws {
        let data = try Data(contentsOf: repoRoot.appending(path: "packages/contracts/fixtures/project-gallery.json"))
        let doc = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        let drawn = try XCTUnwrap((doc["stage"] as? [String: Any])?["drawnColours"] as? [String: String])
        XCTAssertEqual(StageMaterial.stage, "#22242B", "the one stage, dark")
        for (spool, want) in drawn where spool.hasPrefix("#") {
            XCTAssertEqual(StageMaterial.drawnHex(hex: spool), want, spool)
            let brightness = try XCTUnwrap(StageMaterial.brightness(hex: want), want)
            XCTAssertGreaterThanOrEqual(brightness, StageMaterial.minimumBrightness - 0.01, "\(spool) drawn as \(want) is above the floor")
        }
        XCTAssertEqual(StageMaterial.drawnHex(hex: "#000000"), "#333435", "a true black filament is drawn as charcoal, not a silhouette")
        XCTAssertEqual(StageMaterial.drawnHex(hex: "#5B6579"), "#5B6579", "blue grey is already above the floor")
        XCTAssertNil(StageMaterial.drawnHex(for: .neutral))
        XCTAssertNil(StageMaterial.drawnHex(for: .own), "a scan's own colours are drawn as they are")
    }

    /// Review of #451, finding 5: a locate pass changes no file, so the phone doesn't download the model and scan again.
    func testALocatePassNeverRollsTheMediaVersionOver() {
        let made = project(["state": "ready", "kind": "fit", "passes": [["startedAtMs": 10, "endedAtMs": 20, "status": "done", "trigger": "new"],
                                                                         ["startedAtMs": 30, "endedAtMs": 40, "status": "done", "trigger": "locate"]]])
        XCTAssertEqual(made.mediaVersion, 20)
    }

    /// Finding 8: the same colour written two ways is one spool, as on Android and Linux.
    func testOneColourWrittenTwoWaysIsOneSpool() {
        let p = project(["state": "printed", "kind": "fit", "current": ["model": "current/model.stl", "renders": []],
                         "print": ["bundleId": "b", "spools": [["index": 1, "colour": "#fec600"], ["index": 2, "colour": "FEC600"]]]])
        XCTAssertEqual(p.spoolColour, "#FEC600")
    }

    /// Finding 7: a project with only photos shows the subject the Mac cut out, on its page as on its card.
    func testAPhotoOnlyProjectHasThePhotoPicture() {
        let p = project(["state": "new", "kind": "fit", "photos": ["clip.jpg"], "picture": "pictures/photo-1.png", "pictures": ["photo": "pictures/photo-1.png"]])
        XCTAssertTrue(ProjectGallery(project: p).entries.isEmpty)
        XCTAssertEqual(p.photoPicture, "pictures/photo-1.png")
        XCTAssertEqual(p.picturePath, "pictures/photo-1.png")
    }

    func testScanReferenceTravelsWithTheSeatAndLeavesTranslationInMillimetres() throws {
        let json = #"{"translationMm":[-6,4,30],"rotationDeg":[0,0,90],"sizeReference":{"label":"spindle","scanMm":50,"measuredMm":48}}"#
        let seat = try JSONDecoder().decode(Project.Seat.self, from: Data(json.utf8))
        let m = seat.matrix
        XCTAssertEqual(m[1], -0.96, accuracy: 1e-10)
        XCTAssertEqual(m[4], 0.96, accuracy: 1e-10)
        XCTAssertEqual(m[10], 0.96, accuracy: 1e-10)
        XCTAssertEqual([m[3], m[7], m[11]], [-6, 4, 30])
        XCTAssertEqual(try JSONDecoder().decode(Project.Seat.self, from: JSONEncoder().encode(seat)), seat)
    }

    func testASeatIsTheTransformTheFitCheckTakes() {
        let seat = Project.Seat(translationMm: [10, 20, 30], rotationDeg: [90, 0, 90])
        let m = seat.matrix
        func apply(_ p: [Double]) -> [Double] { (0..<3).map { r in m[r * 4] * p[0] + m[r * 4 + 1] * p[1] + m[r * 4 + 2] * p[2] + m[r * 4 + 3] } }
        let y = apply([0, 1, 0]), x = apply([1, 0, 0])
        XCTAssertEqual(y[0], 10, accuracy: 1e-9); XCTAssertEqual(y[1], 20, accuracy: 1e-9); XCTAssertEqual(y[2], 31, accuracy: 1e-9)
        XCTAssertEqual(x[0], 10, accuracy: 1e-9); XCTAssertEqual(x[1], 21, accuracy: 1e-9); XCTAssertEqual(x[2], 30, accuracy: 1e-9)
    }

    /// What each stage fetches: What you scanned draws the phone's own model beside a Mac rebuild; Together draws the
    /// scan (the seats' frame); nothing over the phone's limit is asked for.
    func testEachStageFetchesAScanThePhoneCanTake() {
        let limit = Double(64 * 1024 * 1024)
        func scanned(_ files: [Project.ScanFile]?) -> Project {
            var p = Project(id: "p", createdAtMs: 1, updatedAtMs: 2, state: .ready, scan: "scan.usdz")
            p.scanFiles = files
            return p
        }
        let sign = scanned([.init(name: "scan.usdz", bytes: 191_981_699), .init(name: "phone-preview.usdz", bytes: 9_201_716)])
        XCTAssertEqual(sign.scanModel(limit: limit), .file("scan/phone-preview.usdz"), "the 192 MB rebuild: the phone's own model")
        XCTAssertEqual(sign.scanModel(together: true, limit: limit), .tooLarge, "Together needs the rebuild's frame: its picture instead")
        let holder = scanned([.init(name: "scan.usdz", bytes: 15_961_620), .init(name: "phone-preview.usdz", bytes: 7_125_785)])
        XCTAssertEqual(holder.scanModel(limit: limit), .file("scan/phone-preview.usdz"))
        XCTAssertEqual(holder.scanModel(together: true, limit: limit), .file("scan/scan.usdz"))
        let potato = scanned([.init(name: "scan.usdz", bytes: 7_088_924)])
        XCTAssertEqual(potato.scanModel(limit: limit), .file("scan/scan.usdz"), "sent from the phone as it was: the scan is the phone's model")
        XCTAssertEqual(scanned([.init(name: "scan.usdz", bytes: 70_000_000)]).scanModel(limit: limit), .tooLarge)
        XCTAssertEqual(scanned(nil).scanModel(limit: limit), .file("scan/scan.usdz"), "a Mac that doesn't list them: asked as before")
        XCTAssertEqual(scanned([]).scanModel(limit: limit), .none, "listed, and no file there")
        var designer = scanned(nil); designer.scan = "scan.3mf"
        XCTAssertEqual(designer.scanModel(limit: limit), .none, "a designer's 3MF is not a scanned object")
    }

    /// Board X100: the line under the stage comes from why the model can't be had and names the right thing. A refused
    /// part is never "too detailed", never "a scan"; too large is said only for size; picture and model both missing is
    /// one line.
    func testTheLineUnderTheStageSaysTheActualReasonAndNamesTheRightThing() {
        XCTAssertEqual(ModelUnavailable.refused.line(.part), "Your Mac didn’t send this part’s 3D model.")
        XCTAssertEqual(ModelUnavailable.notAnswering.line(.part), "Your Mac isn’t answering, so this part’s 3D model can’t come yet.")
        XCTAssertEqual(ModelUnavailable.didntCome.line(.scan), "Your scan’s 3D model didn’t come from your Mac.")
        XCTAssertEqual(ModelUnavailable.tooLarge.line(.scan), "Your scan’s 3D model is too large a file to show on a phone. Open it on your Mac to see it from every side.")
        XCTAssertEqual(ModelUnavailable.tooLarge.line(.part), "This part’s 3D model is too large a file to show on a phone. Open it on your Mac to see it from every side.")
        XCTAssertEqual(ModelUnavailable.refused.line(.together), "Your Mac didn’t send the part and your scan in 3D.")
        XCTAssertEqual(ModelUnavailable.refused.line(.part, pictureToo: true), "Your Mac didn’t send the picture or 3D model of this part.")
        XCTAssertEqual(ModelUnavailable.notAnswering.line(.plate, pictureToo: true), "Your Mac isn’t answering, so the picture and 3D model of this plate can’t come yet.")
        XCTAssertEqual(ModelUnavailable.tooLarge.line(.scan, pictureToo: true), "The picture didn’t come from your Mac, and your scan’s 3D model is too large a file to show on a phone.")
        // Review of #527 part 4, S4: a picture the Mac never drew is said as that, in the same one line.
        XCTAssertEqual(ModelUnavailable.refused.line(.part, pictureToo: true, neverDrawn: true), "Your Mac couldn’t draw a picture of this part, and it didn’t send this part’s 3D model.")
        XCTAssertEqual(ModelUnavailable.didntCome.line(.together, pictureToo: true, neverDrawn: true), "Your Mac couldn’t draw a picture of the part and your scan, and the part and your scan in 3D didn’t come.")
        for reason in [ModelUnavailable.notAnswering, .didntCome, .refused, .undrawable] {
            for kind in [ProjectGallery.Entry.Kind.part, .plate, .together] {
                let line = reason.line(kind)
                XCTAssertFalse(line.contains("scan") && kind != .together, "a \(kind) is not a scan: \(line)")
                XCTAssertFalse(line.contains("too"), "only size is too large: \(line)")
            }
        }
        XCTAssertTrue(ModelUnavailable.refused.retryable && ModelUnavailable.notAnswering.retryable && ModelUnavailable.didntCome.retryable)
        XCTAssertFalse(ModelUnavailable.tooLarge.retryable || ModelUnavailable.undrawable.retryable)
    }

    /// Lead, review of #831: a line about the device names the one it's on. "This phone" on an iPad reads as a bug.
    func testTheLineNamesTheDeviceItIsOn() {
        XCTAssertEqual(ModelUnavailable.undrawable.line(.scan, device: "iPad"), "Your scan’s 3D model couldn’t be shown on this iPad. Open it on your Mac.")
        XCTAssertEqual(ModelUnavailable.undrawable.line(.scan), "Your scan’s 3D model couldn’t be shown on this phone. Open it on your Mac.", "a phone by default")
        XCTAssertEqual(ModelUnavailable.tooLarge.line(.part, device: "iPad"),
                       "This part’s 3D model is too large a file to show on an iPad. Open it on your Mac to see it from every side.")
        XCTAssertEqual(ModelUnavailable.tooLarge.line(.scan, pictureToo: true, device: "iPhone"),
                       "The picture didn’t come from your Mac, and your scan’s 3D model is too large a file to show on an iPhone.")
        XCTAssertEqual(ModelUnavailable.undrawable.line(.part, pictureToo: true, neverDrawn: true, device: "iPad"),
                       "Your Mac couldn’t draw a picture of this part, and this part’s 3D model couldn’t be shown on this iPad.")
    }

    func testShowcaseAddsInsideGalleryEntryAndPrefersStudioHeroPicture() throws {
        let p = project([
            "state": "ready",
            "kind": "fit",
            "picture": "pictures/part.png",
            "current": [
                "model": "current/model.stl",
                "renders": ["current/renders/0-hero.png", "current/renders/exploded.png"],
                "showcase": [
                    "partCount": 3,
                    "parts": [
                        ["name": "Sun Gear", "color": "#E0653B", "material": "PLA", "sizeMm": [24.0, 24.0, 8.0]],
                        ["name": "Ring Frame", "color": "#2C4975", "material": "PLA", "sizeMm": [64.0, 64.0, 10.0]],
                    ],
                    "estimatedGrams": 42.5,
                    "hardware": ["2x M3x8 screws"],
                    "mechanisms": ["rotary"],
                    "tagline": "Three-gear fidget spinner with snap-in hub.",
                    "howItWorks": ["Turn the rim to spin the planet gears."],
                    "highlight": ["value": "3x", "label": "gear ratio"],
                    "heroRender": "current/renders/0-hero.png",
                    "explodedRender": "current/renders/exploded.png",
                ],
            ],
        ])
        XCTAssertEqual(p.picturePath, "renders/0-hero.png")
        let gallery = ProjectGallery(project: p)
        XCTAssertEqual(gallery.entries.map(\.kind), [.part, .inside])
        let inside = try XCTUnwrap(gallery.entries.first { $0.kind == .inside })
        XCTAssertEqual(inside.label, "Inside")
        XCTAssertEqual(inside.drawing, .picture("renders/exploded.png"))
        XCTAssertNil(inside.ar)
        XCTAssertEqual(p.picture(for: inside), "renders/exploded.png")
        XCTAssertEqual(p.still(for: inside), .picture("renders/exploded.png"))
        XCTAssertEqual(p.current?.showcase?.highlight, .init(value: "3x", label: "gear ratio"))

        // Unsafe explodedRender path is ignored
        let unsafe = project([
            "state": "ready",
            "kind": "fit",
            "current": [
                "model": "current/model.stl",
                "renders": [],
                "showcase": ["partCount": 1, "parts": [], "explodedRender": "../secret.png", "heroRender": "/etc/passwd"],
            ],
        ])
        XCTAssertEqual(ProjectGallery(project: unsafe).entries.map(\.kind), [.part])
        XCTAssertNil(unsafe.picturePath)
    }
}
