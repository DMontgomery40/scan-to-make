import XCTest
import AppKit
import RealityKit
import CounterpartKit
import ImageIO
import UniformTypeIdentifiers

/// Block only the test's synchronous decode closures, and release all their slots together.
private final class DecodeGate: @unchecked Sendable {
    private let condition = NSCondition()
    private var open = false

    func wait() {
        let deadline = Date().addingTimeInterval(5)
        condition.lock()
        defer { condition.unlock() }
        while !open {
            guard condition.wait(until: deadline) else { XCTFail("decoder was never released"); return }
        }
    }

    func release() {
        condition.lock()
        open = true
        condition.broadcast()
        condition.unlock()
    }
}

/// PRD §9.6: pictures are decoded at the size they are shown, upright, and the cache is limited by bytes.
final class FileImagesTests: XCTestCase {
    @MainActor func testFixedStageShowsCachedPixelsAtOnceAndOnlyRetriesTheCurrentRevision() throws {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("\(UUID().uuidString).png")
        defer { try? FileManager.default.removeItem(at: url) }
        try Data([1]).write(to: url)
        try FileManager.default.setAttributes([.modificationDate: Date(timeIntervalSince1970: 10)], ofItemAtPath: url.path)
        let first = FileImages.stage(url, version: 1, loaded: nil)
        XCTAssertNil(first.decoded)
        let picture = NSImage(size: NSSize(width: 128, height: 64))
        FileImages.store(picture, first.key, bytes: 32_768)
        let cached = FileImages.stage(url, version: 1, loaded: nil)
        XCTAssertTrue(cached.image === picture)
        XCTAssertEqual(cached.decoded, true)
        try FileManager.default.setAttributes([.modificationDate: Date(timeIntervalSince1970: 20)], ofItemAtPath: url.path)
        let next = FileImages.stage(url, version: 2, loaded: (first.key, picture))
        XCTAssertNotEqual(next.key, first.key)
        XCTAssertNil(next.image)
        XCTAssertNil(next.decoded)
        XCTAssertEqual(FileImages.stage(url, version: 2, loaded: (next.key, nil)).decoded, false)
        XCTAssertNil(FileImages.stage(nil, version: 2, loaded: (first.key, picture)).image)
    }

    @MainActor func testCorruptModelPosterWaitsForTheMeshThenOffersRetryAndRecovers() async throws {
        let file = FileManager.default.temporaryDirectory.appendingPathComponent("\(UUID().uuidString).png")
        defer { try? FileManager.default.removeItem(at: file) }
        try Data([0, 1]).write(to: file)
        let key = FileImages.stage(file, version: 1, loaded: nil).key
        func state(_ decoded: Bool?, rendering: Bool) -> StageStillState {
            StageStillState.shows(.picture(file.lastPathComponent), file: file, decoded: decoded, label: "Plate",
                                  unavailableLine: "Unavailable", renderingModel: rendering)
        }
        let loading = StageStillState.loading("Plate: coming from this Mac")
        XCTAssertEqual(state(nil, rendering: false), loading)
        let bad = await FileImages.load(key) { FileImages.decode(file, maxPixels: 2400, scale: 1) }
        XCTAssertNil(bad)
        let failed = FileImages.stage(file, version: 1, loaded: (key, bad))
        XCTAssertEqual(state(failed.decoded, rendering: true), loading)
        XCTAssertEqual(state(failed.decoded, rendering: false), .notAvailable("This picture couldn’t be opened.", retry: true))

        let bitmap = try XCTUnwrap(CGContext(data: nil, width: 12, height: 8, bitsPerComponent: 8, bytesPerRow: 0,
                                             space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue))
        let destination = try XCTUnwrap(CGImageDestinationCreateWithURL(file as CFURL, UTType.png.identifier as CFString, 1, nil))
        CGImageDestinationAddImage(destination, try XCTUnwrap(bitmap.makeImage()), nil)
        XCTAssertTrue(CGImageDestinationFinalize(destination))
        // A retry must work even if the file timestamp has not changed.
        let retry = await FileImages.load(key) { FileImages.decode(file, maxPixels: 2400, scale: 1) }
        XCTAssertNotNil(retry)
        XCTAssertEqual(state(retry != nil, rendering: true), .shown)
    }

    @MainActor func testResizeKeepsOnlyTheSameFileVersionUntilTheNewPixelsAreReady() {
        let source = "\(UUID().uuidString)#1"
        let small = NSImage(size: NSSize(width: 16, height: 16))
        let large = NSImage(size: NSSize(width: 32, height: 32))
        let shown = FileImages.Loaded(source: source, key: source + "@128x1", image: small)
        let resized = source + "@256x2"
        XCTAssertTrue(FileImages.displayed(shown, source: source, key: resized) === small)
        XCTAssertNil(FileImages.displayed(shown, source: source + "2", key: source + "2@256x2"))
        XCTAssertNil(FileImages.displayed(shown, source: "different", key: "different@256x2"))
        FileImages.store(large, resized, bytes: 4096)
        XCTAssertTrue(FileImages.displayed(shown, source: source, key: resized) === large)
    }

    func testTheDecodeSizeRoundsUpToAStep() {
        XCTAssertEqual(FileImages.step(0), 0, "not measured yet: nothing is decoded")
        XCTAssertEqual(FileImages.step(52), 128, "a 26 pt thumbnail at 2x")
        XCTAssertEqual(FileImages.step(600), 1024)
        XCTAssertEqual(FileImages.step(9000), 4096)
    }

    func testAPhotoIsDecodedSmallAndUpright() throws {
        // A 2000 × 1000 JPEG whose EXIF says "rotate 90°", as an iPhone portrait photo does.
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("photo-\(UUID().uuidString).jpg")
        defer { try? FileManager.default.removeItem(at: url) }
        let context = try XCTUnwrap(CGContext(data: nil, width: 2000, height: 1000, bitsPerComponent: 8, bytesPerRow: 0,
                                              space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue))
        context.setFillColor(CGColor(red: 0.9, green: 0.5, blue: 0.2, alpha: 1)); context.fill(CGRect(x: 0, y: 0, width: 2000, height: 1000))
        let image = try XCTUnwrap(context.makeImage())
        let destination = try XCTUnwrap(CGImageDestinationCreateWithURL(url as CFURL, UTType.jpeg.identifier as CFString, 1, nil))
        CGImageDestinationAddImage(destination, image, [kCGImagePropertyOrientation: 6] as CFDictionary)
        XCTAssertTrue(CGImageDestinationFinalize(destination))

        let decoded = try XCTUnwrap(FileImages.decode(url, maxPixels: 256, scale: 2))
        let cg = try XCTUnwrap(decoded.image.cgImage(forProposedRect: nil, context: nil, hints: nil))
        XCTAssertEqual(max(cg.width, cg.height), 256, "the shown size, not the camera's")
        XCTAssertLessThan(cg.width, cg.height, "turned upright")
        XCTAssertEqual(decoded.image.size.height, 128, "points at 2x")
        XCTAssertLessThanOrEqual(decoded.bytes, 256 * 256 * 4, "a few hundred KB, where the full photo is tens of MB")
    }

    /// A pass that rewrites a file within the second still shows: a new project version reads the date again.
    @MainActor func testANewProjectVersionReadsTheFileDateAgain() throws {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("model-\(UUID().uuidString).stl")
        defer { try? FileManager.default.removeItem(at: url) }
        XCTAssertNil(FileVersion.existing(url, projectVersion: 1))
        try Data("a".utf8).write(to: url)
        try FileManager.default.setAttributes([.modificationDate: Date(timeIntervalSince1970: 1_000)], ofItemAtPath: url.path)
        XCTAssertEqual(FileVersion.of(url, else: 1), 1_000)
        try FileManager.default.setAttributes([.modificationDate: Date(timeIntervalSince1970: 2_000)], ofItemAtPath: url.path)
        XCTAssertEqual(FileVersion.of(url, else: 1), 1_000, "within the second, the same project version reads the cache")
        XCTAssertEqual(FileVersion.of(url, else: 2), 2_000, "a new project version reads the file again")
    }
    @MainActor func testViewsShareDecodeAndOneCancelledViewDoesNotInvalidateTheOther() async {
        let key = UUID().uuidString
        let item = SendableImage(image: NSImage(size: NSSize(width: 12, height: 12)), bytes: 576)
        let start = expectation(description: "reading")
        let gate = DecodeGate()
        let owner = Task { await FileImages.load(key) {
            start.fulfill()
            gate.wait()
            return item
        } }
        await fulfillment(of: [start], timeout: 3)
        let joined = Task { await FileImages.load(key) { XCTFail("duplicate decode"); return nil } }
        let end = ContinuousClock.now.advanced(by: .seconds(2))
        while FileImages.waiterCount(key) < 2, .now < end { await Task.yield() }
        XCTAssertEqual(FileImages.waiterCount(key), 2)
        owner.cancel()
        let abandoned = await owner.value
        XCTAssertNil(abandoned)
        XCTAssertEqual(FileImages.waiterCount(key), 1)
        gate.release()
        let loaded = await joined.value
        XCTAssertTrue(loaded === item.image)
        XCTAssertTrue(FileImages.cached(key) === item.image)
        XCTAssertEqual(FileImages.waiterCount(key), 0)
    }

    @MainActor func testLastCancellationDetachesTheOldDecodeAndFailureCanBeRetried() async {
        let key = UUID().uuidString
        let start = expectation(description: "reading cancelled picture")
        let end = expectation(description: "late answer released")
        let gate = DecodeGate()
        let old = SendableImage(image: NSImage(size: NSSize(width: 12, height: 12)), bytes: 576)
        let new = SendableImage(image: NSImage(size: NSSize(width: 16, height: 16)), bytes: 1024)
        let owner = Task { await FileImages.load(key) {
            start.fulfill()
            gate.wait()
            end.fulfill()
            return old
        } }
        await fulfillment(of: [start], timeout: 3)
        owner.cancel()
        let abandoned = await owner.value
        XCTAssertNil(abandoned)
        XCTAssertNil(FileImages.cached(key))
        XCTAssertEqual(FileImages.waiterCount(key), 0)
        let failed = await FileImages.load(key) { nil }
        XCTAssertNil(failed)
        let retried = await FileImages.load(key) { new }
        XCTAssertTrue(retried === new.image)
        gate.release()
        await fulfillment(of: [end], timeout: 3)
        let another = await FileImages.load(UUID().uuidString) { old }
        XCTAssertTrue(another === old.image)
        XCTAssertTrue(FileImages.cached(key) === new.image)
    }

    @MainActor func testClosingAQueuedThumbnailSkipsItsDecoder() async {
        let running = expectation(description: "ImageIO slots in use")
        running.expectedFulfillmentCount = 2
        let gate = DecodeGate()
        let owners = (0..<2).map { _ in
            Task { await FileImages.load(UUID().uuidString) {
                running.fulfill()
                gate.wait()
                return nil
            } }
        }
        await fulfillment(of: [running], timeout: 3)
        let key = UUID().uuidString
        let queued = Task { await FileImages.load(key) { XCTFail("discarded thumbnail ran"); return nil } }
        let deadline = ContinuousClock.now.advanced(by: .seconds(2))
        while FileImages.waiterCount(key) == 0, .now < deadline { await Task.yield() }
        XCTAssertEqual(FileImages.waiterCount(key), 1)
        queued.cancel()
        let image = await queued.value
        XCTAssertNil(image)
        XCTAssertEqual(FileImages.waiterCount(key), 0)
        gate.release()
        for owner in owners { _ = await owner.value }
        _ = await FileImages.load(UUID().uuidString) { nil }
    }

}

@MainActor final class StageModelTests: XCTestCase {
    func testHideAndShowBeforeTheNextFrameRejectsOldCompletionsAndRestartsTheStill() {
        var state = StageVisibility()
        let old = state.revision
        state.set(false)
        XCTAssertFalse(state.accepts(old))
        XCTAssertFalse(state.accepts(state.revision))
        state.set(true)
        XCTAssertNotEqual(state.revision, old)
        XCTAssertFalse(state.accepts(old))
        let reopened = state.revision
        state.set(true)
        XCTAssertTrue(state.accepts(reopened), "Repeated visible notifications must not restart the work")
    }

    private func fixture() throws -> URL {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        addTeardownBlock { try FileManager.default.removeItem(at: folder) }
        return folder
    }

    private func triangle(_ file: URL, x: Int) throws {
        try """
        solid test
        facet normal 0 -1 0
        outer loop
        vertex \(x) 0 0
        vertex \(x + 10) 0 0
        vertex \(x) 0 10
        endloop
        endfacet
        endsolid test
        """.write(to: file, atomically: true, encoding: .utf8)
    }

    func testBatchCombinesSeparatedOpaquePartsAndRejectsAnIncompleteSet() async throws {
        let folder = try fixture()
        let colors: [NSColor] = [.orange, .blue, .orange]
        let parts = try colors.enumerated().map { i, tint -> StageModel.Part in
            let url = folder.appendingPathComponent("part-\(i).stl")
            try triangle(url, x: 20 * i)
            return StageModel.Part(url: url, version: 1, tint: tint)
        }
        let result = await StageModel.loadSTLs(parts)
        let entity = try XCTUnwrap(result as? ModelEntity)
        let model = try XCTUnwrap(entity.model)
        let mesh = try XCTUnwrap(model.mesh.lowLevelMesh)
        XCTAssertTrue(ModelEntityCache.hasGeometry(entity))
        XCTAssertEqual(model.materials.count, 2)
        XCTAssertEqual(mesh.parts.map(\.materialIndex), [0, 1])
        XCTAssertEqual(mesh.parts.map(\.indexOffset), [0, 24])
        XCTAssertEqual(mesh.parts.map(\.indexCount), [6, 3])
        XCTAssertEqual(mesh.parts[0].bounds.min.x, 0, accuracy: 1e-6)
        XCTAssertEqual(mesh.parts[0].bounds.max.x, 0.05, accuracy: 1e-6)
        XCTAssertEqual(mesh.parts[1].bounds.min.x, 0.02, accuracy: 1e-6)
        XCTAssertEqual(mesh.parts[1].bounds.max.x, 0.03, accuracy: 1e-6)
        XCTAssertEqual(entity.visualBounds(relativeTo: nil).extents.x, 0.05, accuracy: 1e-6)
        mesh.withUnsafeIndices { bytes in
            XCTAssertEqual(Array(bytes.bindMemory(to: UInt32.self).prefix(9)), Array(0..<UInt32(9)))
        }
        let serial = await ModelMesh.readAll(parts.map(\.url), materials: [0, 1, 0], opaque: false, maxWorkers: 1)
        XCTAssertEqual(serial?.map(\.material), [0, 1, 0], "A single decoder must still load all three parts")
        try FileManager.default.removeItem(at: parts[1].url)
        let serialMissing = await ModelMesh.readAll(parts.map(\.url), materials: [0, 1, 0], opaque: false, maxWorkers: 1)
        XCTAssertNil(serialMissing)
        let incomplete = await StageModel.loadSTLs(parts)
        XCTAssertNil(incomplete, "One missing part must never turn into a successful partial drawing")
        let cancelled = Task { await ModelMesh.readAll([parts[0].url], materials: [0], opaque: true) }
        cancelled.cancel()
        let read = await cancelled.value
        XCTAssertNil(read)
    }

    func testTouchingOverlappingAndTranslucentPartsRetainDrawOrder() async throws {
        let folder = try fixture()
        let urls = (0..<3).map { folder.appendingPathComponent("\($0).stl") }
        try triangle(urls[0], x: 0)
        try triangle(urls[1], x: 20)
        for (x, alpha) in [(30, 1.0), (24, 1.0), (20, 1.0), (40, 0.5)] {
            try triangle(urls[2], x: x)
            let result = await StageModel.loadSTLs([
                .init(url: urls[0], version: 1, tint: .orange),
                .init(url: urls[1], version: 1, tint: .blue.withAlphaComponent(alpha)),
                .init(url: urls[2], version: 1, tint: .orange)
            ])
            let mesh = try XCTUnwrap((result as? ModelEntity)?.model?.mesh.lowLevelMesh)
            XCTAssertEqual(mesh.parts.map(\.materialIndex), [0, 1, 0])
            XCTAssertEqual(mesh.parts.map(\.indexOffset), [0, 12, 24])
            XCTAssertEqual(mesh.parts.map(\.indexCount), [3, 3, 3])
        }
    }

    func testTouchingPiecesOfTheSameMaterialKeepTheirOriginalTriangleOrderWhenGrouped() async throws {
        let folder = try fixture()
        let parts = try [10, 40, 0].enumerated().map { index, x -> StageModel.Part in
            let url = folder.appendingPathComponent("\(index).stl")
            try triangle(url, x: x)
            return .init(url: url, version: 1, tint: index == 1 ? .blue : .systemOrange)
        }
        let result = await StageModel.loadSTLs(parts)
        let mesh = try XCTUnwrap((result as? ModelEntity)?.model?.mesh.lowLevelMesh)
        XCTAssertEqual(mesh.parts.map(\.indexCount), [6, 3])
        mesh.withUnsafeBytes(bufferIndex: 0) { bytes in
            let v = bytes.bindMemory(to: Float.self)
            XCTAssertEqual(v[0], 0.01, accuracy: 1e-6)
            XCTAssertEqual(v[3 * 6], 0, accuracy: 1e-6)
            XCTAssertEqual(v[6 * 6], 0.04, accuracy: 1e-6)
        }
    }

    func testReopenRetainsDimensionsButNoMeshAndChangingAnotherFileInvalidatesThePoster() async throws {
        let folder = try fixture()
        let a = folder.appendingPathComponent("a.stl"), b = folder.appendingPathComponent("b.stl")
        try triangle(a, x: 0); try triangle(b, x: 20)
        let trace = MediaTrace(url: folder.appendingPathComponent("trace"))
        defer { StageModel.releaseCachedModels() }
        func drawing(_ version: Double) -> StageModel {
            StageModel(url: a, version: 1, parts: [.init(url: a, version: 1, tint: .blue), .init(url: b, version: version, tint: .orange)])
        }
        var sizes: [[Double]] = []
        func still(_ drawing: StageModel) async -> CGImage? {
            await drawing.prepareStill(yaw: 0.6, pitch: -0.35, fit: 0.15, measured: { sizes.append($0) })
        }
        try await MediaTrace.$destination.withValue(trace) {
            let first = await still(drawing(1))
            XCTAssertNotNil(first)
            StageModel.releaseCachedModels()
            let reopened = await still(drawing(1))
            XCTAssertTrue(first === reopened)
            XCTAssertEqual(sizes, [[30, 0, 10], [30, 0, 10]])
            let text = try String(contentsOf: trace.url, encoding: .utf8)
            XCTAssertEqual(text.components(separatedBy: "mesh.new").count - 1, 1)
            XCTAssertEqual(text.components(separatedBy: "poster.submitted").count - 1, 1)
            let live = await drawing(1).cached()
            XCTAssertNotNil(live)
            let afterInteraction = try String(contentsOf: trace.url, encoding: .utf8)
            XCTAssertEqual(afterInteraction.components(separatedBy: "mesh.new").count - 1, 2,
                           "Interaction after hiding must reload the released prototype")
            StageModel.releaseCachedModels()
            try triangle(b, x: 45)
            let updated = await still(drawing(2))
            XCTAssertNotNil(updated)
            XCTAssertNotEqual(first?.dataProvider?.data as Data?, updated?.dataProvider?.data as Data?)
            XCTAssertEqual(sizes.last, [55, 0, 10])
        }
    }

    func testEqualSeatCountsStillDependOnTransformAndScanVersion() throws {
        let folder = try fixture()
        func key(_ x: Double, _ version: Double) -> String {
            let matrix = [1.0, 0, 0, x, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]
            return StageModel(url: folder.appendingPathComponent("a.stl"), version: 1, object: folder.appendingPathComponent("b.usdz"),
                              objectVersion: version, seats: [matrix]).modelKey
        }
        XCTAssertNotEqual(key(0, 3), key(1, 3))
        XCTAssertNotEqual(key(1, 3), key(1, 4))
    }

    func testIncompleteAssemblyNeverGetsCachedAsOnlyThePart() async throws {
        let folder = try fixture()
        let url = folder.appendingPathComponent("part.stl")
        try triangle(url, x: 0)
        let scan = folder.appendingPathComponent("missing.usdz")
        let matrix: [Double] = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]
        let source = StageModel(url: url, version: 1, object: scan, objectVersion: 2, seats: [matrix])
        defer { StageModel.releaseCachedModels() }
        let image = await MediaTrace.$destination.withValue(MediaTrace(url: folder.appendingPathComponent("trace"))) {
            await source.prepareStill(yaw: 0.6, pitch: -0.35, fit: 0.15, measured: nil)
        }
        XCTAssertNil(image)
        XCTAssertNil(ModelPoster.cached(key: source.modelKey, yaw: 0.6, pitch: -0.35, fit: 0.15))

        let other = folder.appendingPathComponent("other.stl")
        try triangle(other, x: 40)
        let multipart = StageModel(url: url, version: 1, object: scan, objectVersion: 2, seats: [matrix, matrix],
                                   parts: [.init(url: url, version: 1, tint: .blue), .init(url: other, version: 1, tint: .red)])
        let partial = await multipart.cached()
        XCTAssertNil(partial, "A packed mesh is only the part of this assembly")
        try await Task.detached {
            try PartUSDZ.write([(.zero, SIMD3(2, 0, 0), SIMD3(0, 3, 0))], srgb: .one, to: scan)
        }.value
        let retry = await multipart.cached()
        XCTAssertEqual(retry?.children.count, 3, "Recover the two placements without changing the cache key")
    }

    func testStageModelColorSwapReusesParsedMeshEvenAfterDiskFileRotates() async throws {
        let folder = try fixture()
        let url = folder.appendingPathComponent("model.stl")
        try triangle(url, x: 0)
        defer { StageModel.releaseCachedModels() }
        StageModel.releaseCachedModels()

        let firstEntity = await StageModel(url: url, version: 1, tint: .red).cached()
        let first = try XCTUnwrap(firstEntity as? ModelEntity)
        // Simulate file rotation while PrintSheet is open.
        try FileManager.default.removeItem(at: url)

        let secondEntity = await StageModel(url: url, version: 1, tint: .blue).cached()
        let thirdEntity = await StageModel(url: url, version: 1, tint: .green).cached()
        let second = try XCTUnwrap(secondEntity as? ModelEntity)
        let third = try XCTUnwrap(thirdEntity as? ModelEntity)

        func tintRGB(_ entity: ModelEntity) -> (CGFloat, CGFloat, CGFloat) {
            let color = ((entity.model?.materials.first as? PhysicallyBasedMaterial)?.baseColor.tint ?? .clear).usingColorSpace(.sRGB) ?? .clear
            return (color.redComponent, color.greenComponent, color.blueComponent)
        }
        let c1 = tintRGB(first), c2 = tintRGB(second), c3 = tintRGB(third)
        XCTAssertGreaterThan(c1.0, c1.2, "first tint is red")
        XCTAssertGreaterThan(c2.2, c2.0, "second tint is blue")
        XCTAssertGreaterThan(c3.1, c3.0, "third tint is green")

        StageModel.releaseCachedModels()
        let afterRelease = await StageModel(url: url, version: 1, tint: .yellow).cached()
        XCTAssertNil(afterRelease)
    }
}
