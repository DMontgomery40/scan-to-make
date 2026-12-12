import XCTest
import SwiftUI
import CounterpartKit
@testable import ScanToMake

@MainActor final class DuoWorkspaceTests: XCTestCase {
    func testStageLeavesRoomForControlsAndReturnsToTheSameFraming() {
        let heights: [CGFloat] = [538, 288, 252, 266, 252, 538]
        XCTAssertEqual(heights.map { DuoPage.stageHeight(viewport: $0, limit: 380) },
                       [224, 168, 132, 146, 132, 224])
        XCTAssertEqual(DuoPage.stageHeight(viewport: 0, limit: 380), 224, "no giant first frame")
        XCTAssertEqual(DuoPage.stageHeight(viewport: 518, limit: 160), 160, "keep a shorter stage for an answer card")
        XCTAssertEqual(DuoPage.stageHeight(viewport: 140, limit: 380), 124)
    }

    private func sample(id: String = "fixture", version: Double = 1) -> Project {
        let seat = Project.Seat(translationMm: [0, 0, 0], rotationDeg: [0, 0, 0])
        let part = Project.Result(model: "current/model.stl", renders: [], sizeMm: [30, 40, 50], seats: [seat])
        var project = Project(id: id, createdAtMs: version, updatedAtMs: version, state: .ready,
                              scan: "scan.usdz", photos: ["private-room.jpg"], current: part, kind: "fit")
        project.pictures = ["part": "pictures/part.png", "scan": "pictures/scan.png", "together": "pictures/both.png"]
        return project
    }

    private func item(_ project: Project, _ selected: String? = nil, returnTo: String? = nil,
                      instance: String = "A") -> ProjectReference.Item? {
        ProjectReference.Item(project: project, entries: ProjectGallery(project: project).entries, selected: selected,
                              returnTo: returnTo, measured: ["scan-0": [10, 20, 30]], instance: instance)
    }

    func testScanAndResultAreEachOthersReferenceIncludingTogether() throws {
        let project = sample()
        let source = try XCTUnwrap(item(project))
        XCTAssertTrue(source.scan)
        XCTAssertEqual(source.active, "result")
        XCTAssertEqual(source.target, "scan-0")
        XCTAssertEqual(source.compactLabel, "Scan")
        XCTAssertEqual(source.label, "What you scanned")
        XCTAssertEqual(source.picture, "pictures/scan.png")
        XCTAssertEqual(source.size, "10 × 20 × 30 mm")
        let result = try XCTUnwrap(item(project, source.target))
        XCTAssertFalse(result.scan)
        XCTAssertEqual(result.picture, "pictures/part.png")
        XCTAssertEqual(result.size, "30 × 40 × 50 mm")
        let assembly = try XCTUnwrap(item(project, "together"))
        XCTAssertEqual(assembly.active, "together")
        let back = try XCTUnwrap(item(project, assembly.target, returnTo: assembly.active))
        XCTAssertEqual(back.target, "together")
        XCTAssertEqual(back.picture, "pictures/both.png")
        XCTAssertNil(back.size, "an assembly doesn't inherit the part's size")

        var entries = ProjectGallery(project: project).entries
        let index = try XCTUnwrap(entries.firstIndex(where: { $0.kind == .scan }))
        entries[index].label = "Scan 1"
        var second = entries[index]
        second.id = "scan-1"
        second.label = "Scan 2"
        entries.append(second)
        let numbered = try XCTUnwrap(ProjectReference.Item(project: project, entries: entries, selected: "result",
            returnTo: second.id, measured: [:], instance: "numbered"))
        XCTAssertEqual(numbered.compactLabel, "Scan 2", "larger type must keep the identity of a specific scan")
    }

    func testNoReferenceWithoutBothSidesAndNoSubstitutingAnotherPicture() throws {
        var project = sample()
        project.pictures?["scan"] = "pictures/part.png"
        let shared = try XCTUnwrap(ModelStage(url: URL(fileURLWithPath: "/tmp/same.stl")).posterKey)
        let duplicate = try XCTUnwrap(ProjectReference.Item(project: project, entries: ProjectGallery(project: project).entries,
            selected: nil, returnTo: nil, measured: [:], instance: "same", poster: { _ in shared }))
        XCTAssertNil(duplicate.picture)
        XCTAssertNil(duplicate.poster)
        XCTAssertEqual(duplicate.target, "scan-0", "the actual scan and photo controls remain reachable")
        project.pictures?["scan"] = nil
        let source = try XCTUnwrap(item(project))
        XCTAssertNil(source.picture, "no room photo, part or assembly in the scan's place")
        project.scan = nil
        XCTAssertNil(item(project))
        var scanOnly = sample()
        scanOnly.current = nil
        XCTAssertNil(item(scanOnly))
        let plates = ["Latch", "Body"].map {
            PrintablePart(id: $0, label: $0, drawing: .picture($0 + ".png"), colour: .own, isPlate: true)
        }
        let entries = ProjectGallery(project: project, parts: plates).entries
        XCTAssertNil(ProjectReference.Item(project: project, entries: entries, selected: "Body",
                                           returnTo: nil, measured: [:], instance: "a"))
    }

    func testDelayedTapAndDisappearanceCannotReachANewerGalleryOrProject() throws {
        let bridge = ProjectReference()
        let original = try XCTUnwrap(item(sample()))
        for next in [item(sample(), instance: "B"), item(sample(version: 2)), item(sample(id: "other")), item(sample(), "scan-0")] {
            let replacement = try XCTUnwrap(next)
            bridge.show(original)
            bridge.swap(original)
            bridge.show(replacement)
            bridge.swap(original)
            XCTAssertFalse(bridge.take(original))
            XCTAssertNil(bridge.request)
            bridge.swap(replacement)
            XCTAssertTrue(bridge.take(replacement))
            XCTAssertFalse(bridge.take(replacement), "one tap switches exactly once")
        }
        let current = try XCTUnwrap(item(sample(), instance: "B"))
        bridge.show(current)
        bridge.swap(current)
        bridge.remove(instance: "A")
        XCTAssertEqual(bridge.item, current)
        bridge.remove(instance: "B")
        XCTAssertNil(bridge.item)
        XCTAssertNil(bridge.request)
    }

    func testReferenceLooksUpOnlyTheExactModelPoseAndReleasesTheStage() throws {
        final class Token {}
        weak var sentinel: Token?
        let file = URL(fileURLWithPath: "/tmp/\(UUID().uuidString).stl")
        let project = sample()
        let items = ProjectGallery(project: project).entries
        let ref: ProjectReference.Item
        do {
            let token = Token()
            sentinel = token
            var stage = ModelStage(url: file, tint: .blue, drawn: { _ = token })
            let key = try XCTUnwrap(stage.posterKey)
            ref = try XCTUnwrap(ProjectReference.Item(project: project, entries: items, selected: "scan-0",
                returnTo: nil, measured: [:], instance: "gallery", poster: { entry in
                    entry.kind == .part ? key : nil
                }))
            XCTAssertEqual(ref.poster, key)
            XCTAssertNil(key.image, "a cache miss never creates a poster")
            for changed in [ModelStage(url: file, yaw: 0), ModelStage(url: file, pitch: 0),
                            ModelStage(url: file, fit: 1), ModelStage(url: file, tint: .red),
                            ModelStage(url: file, tint: .blue, object: file, seats: [[1, 0, 1]]),
                            ModelStage(url: file, tint: .blue, parts: [StagePart(url: file, tint: .red)])] {
                XCTAssertNotEqual(changed.posterKey, key)
            }
            stage.url = file.deletingLastPathComponent().appendingPathComponent("replacement.stl")
            XCTAssertNotEqual(stage.posterKey, key)
            stage.url = nil
            XCTAssertNil(stage.posterKey)
        }
        XCTAssertNil(sentinel, "a reference must not hold the stage or a rendering callback")
        XCTAssertNil(ref.poster?.image)
    }

    func testReferenceRequiresEveryCurrentFileAndStopsUsingItAfterEviction() async throws {
        let current = sample()
        let updated = sample(version: 2)
        let old = URL(fileURLWithPath: "/tmp/\(UUID().uuidString).stl")
        let file = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        try Data([1]).write(to: file)
        defer { try? FileManager.default.removeItem(at: file) }
        let files = ModelFiles(stored: { _, _ in old }) { _, _ in file }
        let paths = ["model.stl", "scan/source.usdz"]
        XCTAssertEqual(files.file(current, paths[0]), old, "the primary stage can show the last local file")
        XCTAssertFalse(ProjectReference.isCurrent(paths, project: current, files: files))
        for path in paths {
            XCTAssertFalse(ProjectReference.isCurrent(paths, project: current, files: files))
            files.want(current, path)
            for _ in 0..<100 where files.fetch(current, path) != .ready(file) {
                try await Task.sleep(for: .milliseconds(10))
            }
        }
        XCTAssertTrue(ProjectReference.isCurrent(paths, project: current, files: files))
        XCTAssertFalse(ProjectReference.isCurrent(paths, project: updated, files: files))
        XCTAssertFalse(ProjectReference.isCurrent(paths, project: sample(id: "next"), files: files))
        files.releaseDemand(current.id)
        files.trim()
        XCTAssertFalse(ProjectReference.isCurrent(paths, project: current, files: files))
    }

    func testFoldLightIsBoundedReversibleAndDarkAtEveryRestingAngle() throws {
        XCTAssertNil(FoldLight.position(degrees: nil))
        XCTAssertNil(FoldLight.position(degrees: .infinity))
        XCTAssertNil(FoldLight.position(degrees: .nan))
        XCTAssertEqual(FoldLight.position(degrees: -1), 0)
        XCTAssertEqual(FoldLight.position(degrees: 181), 1)
        let sequence = [0.0, 12, 65, 149, 82, 151, 180, 90, 0]
        var last = 0.0
        for degrees in sequence {
            let target = try XCTUnwrap(FoldLight.position(degrees: degrees))
            XCTAssertEqual(target, degrees / 180)
            var light = Caliper(target: target, position: last, rulerOnly: false)
            XCTAssertEqual(light.intensity > 0, last != target)
            XCTAssertLessThanOrEqual(light.intensity, 1)
            light.animatableData = target
            XCTAssertEqual(light.intensity, 0, "no glow or continuing motion at \(degrees)°")
            last = target
        }
    }

    func testJawsFollowTheStageSquareOnBothSidesOfTheFold() {
        let jaws = Caliper(target: 0.3, position: 1, rulerOnly: false)
        let wide = CGSize(width: 547, height: 224)
        let narrow = CGSize(width: 371, height: 224)
        XCTAssertEqual(jaws.reach(in: wide), jaws.reach(in: narrow))
        XCTAssertLessThan(jaws.reach(in: wide), wide.height / 2)
        XCTAssertLessThan(jaws.reach(in: CGSize(width: 371, height: 138)), 69)
        XCTAssertGreaterThan(Caliper(target: 1, position: 1, rulerOnly: true).reach(in: narrow), 150)
    }
}
