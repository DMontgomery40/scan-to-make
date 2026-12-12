import AppKit
import SceneKit
import XCTest
@testable import HandheldKit

final class PictureGeometryTests: XCTestCase {
    private func read(_ source: SCNGeometrySource, _ i: Int) -> SIMD3<Float> {
        source.data.withUnsafeBytes { bytes in
            let at = source.dataOffset + i * source.dataStride
            return SIMD3(bytes.loadUnaligned(fromByteOffset: at, as: Float.self),
                         bytes.loadUnaligned(fromByteOffset: at + 4, as: Float.self),
                         bytes.loadUnaligned(fromByteOffset: at + 8, as: Float.self))
        }
    }

    func testSingleMaterialMeshesUseImplicitCornerOrderAndTheirOwnTriangleCount() throws {
        let counts = [3, 1, 4, 2]
        let meshes = counts.map { count in
            ThreeMF.Mesh(name: nil, positions: [.zero, [1, 0, 0], [0, 1, 0]],
                         triangles: Array(repeating: [0, 1, 2], count: count), colours: [])
        }
        let node = try threeMFNode(ThreeMF(meshes: meshes), tint: .blue)
        XCTAssertEqual(node.childNodes.count, counts.count)
        for (child, count) in zip(node.childNodes, counts) {
            let geometry = try XCTUnwrap(child.geometry)
            XCTAssertEqual(geometry.materials.count, 1)
            XCTAssertEqual(geometry.elements.count, 1)
            let element = try XCTUnwrap(geometry.elements.first)
            XCTAssertEqual(element.primitiveCount, count)
            XCTAssertEqual(element.bytesPerIndex, 0)
            XCTAssertEqual(geometry.sources(for: .vertex).first?.vectorCount, count * 3)
        }
    }

    func testPackedGeometryKeepsWindingNormalsAndNonconsecutiveColours() throws {
        let red: SIMD4<Float> = [1, 0, 0, 1], blue: SIMD4<Float> = [0, 0, 1, 1]
        let mesh = ThreeMF.Mesh(name: "corner", positions: [.zero, [1, 0, 0], [0, 1, 0], [0, 0, 1]],
                                triangles: [[0, 1, 2], [0, 2, 3], [0, 3, 1], [0, 0, 0]],
                                colours: [red, blue, red, nil])
        let node = try threeMFNode(ThreeMF(meshes: [mesh]), tint: .gray)
        let geometry = try XCTUnwrap(node.childNodes.first?.geometry)
        XCTAssertEqual(geometry.materials.count, 3)
        XCTAssertEqual(geometry.elements.map(\.primitiveCount), [2, 1, 1])
        let elements = geometry.elements.map { element in
            (0..<(element.primitiveCount * 3)).map { index in
                element.data.withUnsafeBytes { $0.loadUnaligned(fromByteOffset: index * 4, as: UInt32.self) }
            }
        }
        XCTAssertEqual(elements, [[0,1,2,6,7,8], [3,4,5], [9,10,11]])
        let positions = try XCTUnwrap(geometry.sources(for: .vertex).first)
        let normals = try XCTUnwrap(geometry.sources(for: .normal).first)
        XCTAssertEqual(positions.vectorCount, 12)
        XCTAssertEqual(positions.dataStride, 24)
        XCTAssertEqual(normals.dataOffset, 12)
        let expected: [SIMD3<Float>] = [[0,0,1], [1,0,0], [0,1,0], [0,0,1]]
        for i in 0..<12 {
            XCTAssertEqual(read(positions, i), mesh.positions[Int(mesh.triangles[i / 3][i % 3])])
            XCTAssertEqual(read(normals, i), expected[i / 3])
        }
        var limits = ThreeMFLimits()
        limits.materials = 2
        XCTAssertThrowsError(try threeMFNode(ThreeMF(meshes: [mesh]), tint: nil, limits: limits))
    }

    func testPackedSTLKeepsAuthoredDirectionsAndFallsBackForNonstandardFacets() throws {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("\(UUID().uuidString).stl")
        defer { try? FileManager.default.removeItem(at: url) }
        var data = Data(count: 84 + 2 * 50)
        data[80] = 2
        func put(_ value: Float, at offset: Int) {
            withUnsafeBytes(of: value.bitPattern.littleEndian) { data.replaceSubrange(offset..<offset + 4, with: $0) }
        }
        // Both faces have +Z winding. The file deliberately supplies two other directions.
        for offset in [84, 134] {
            put(1, at: offset + 24)
            put(1, at: offset + 40)
        }
        put(-1, at: 84 + 8)
        put(1, at: 134 + 4)
        try data.write(to: url)
        let node = try XCTUnwrap(packedSTL(url, tint: .blue))
        let normals = try XCTUnwrap(node.geometry?.sources(for: .normal).first)
        XCTAssertEqual(normals.vectorCount, 6)
        for i in 0..<6 {
            XCTAssertEqual(read(normals, i), i < 3 ? [0, 0, -1] : [0, 1, 0])
        }
        XCTAssertNil(try packedSTL(url, tint: nil, allowAuthored: false))
        var limits = ThreeMFLimits()
        limits.renderedVertices = 5
        XCTAssertNil(try packedSTL(url, tint: nil, limits: limits))
        try (data + Data([1])).write(to: url)
        XCTAssertNil(try packedSTL(url, tint: nil))
        data[134 + 49] = 0x80
        try data.write(to: url)
        XCTAssertNil(try packedSTL(url, tint: nil))
        data[134 + 49] = 0
        for value in [Float.zero, 0.1, 2, .nan, .infinity] {
            put(value, at: 134 + 4)
            try data.write(to: url)
            XCTAssertNil(try packedSTL(url, tint: nil))
        }
    }

    func testAuthoredSTLKeepsZeroAreaExportFacetsAndRejectsMissingNormalsOnVisibleFaces() throws {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("\(UUID().uuidString).stl")
        defer { try? FileManager.default.removeItem(at: url) }
        var data = Data(count: 84 + 5 * 50)
        data[80] = 5
        func put(_ value: Float, face: Int, offset: Int) {
            let at = 84 + face * 50 + offset
            withUnsafeBytes(of: value.bitPattern.littleEndian) { data.replaceSubrange(at..<at + 4, with: $0) }
        }
        for i in [1, 3] {
            put(-1, face: i, offset: 8)
            put(1, face: i, offset: 24)
            put(1, face: i, offset: 40)
        }
        // Three collinear corners, including one outside the visible triangle.
        put(2, face: 2, offset: 24)
        put(3, face: 2, offset: 36)
        try data.write(to: url)
        let geometry = try XCTUnwrap(packedSTL(url, tint: .gray)?.geometry)
        XCTAssertEqual(geometry.elements.first?.primitiveCount, 5)
        XCTAssertEqual(geometry.boundingBox.max.x, 3)
        let normals = try XCTUnwrap(geometry.sources(for: .normal).first)
        for i in 0..<15 {
            XCTAssertEqual(read(normals, i), (i / 3).isMultiple(of: 2) ? .zero : [0, 0, -1])
        }
        data[84 + 48] = 1
        try data.write(to: url)
        XCTAssertNil(try packedSTL(url, tint: nil))
        data[84 + 48] = 0
        put(1, face: 2, offset: 40)
        try data.write(to: url)
        XCTAssertNil(try packedSTL(url, tint: nil))
    }

    func testSTLLateNormalAndTruncationTakeTheNativePathAndBudgetIsCheckedBeforeDrawing() throws {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("\(UUID().uuidString).stl")
        defer { try? FileManager.default.removeItem(at: url) }
        var data = Data(count: 84 + 2 * 50)
        data[80] = 2
        func put(_ value: Float, at offset: Int) {
            withUnsafeBytes(of: value.bitPattern.littleEndian) { data.replaceSubrange(offset..<offset + 4, with: $0) }
        }
        for offset in [84, 134] {
            put(1, at: offset + 24)
            put(1, at: offset + 40)
        }
        try data.write(to: url)
        var limits = ThreeMFLimits()
        limits.placedVertices = 6
        limits.renderedVertices = 6
        let node = try XCTUnwrap(packedSTL(url, tint: .blue, limits: limits))
        XCTAssertEqual(node.geometry?.elements.first?.primitiveCount, 2)
        limits.placedVertices = 5
        XCTAssertThrowsError(try packedSTL(url, tint: nil, limits: limits))
        put(1, at: 134 + 8)
        try data.write(to: url)
        XCTAssertNil(try packedSTL(url, tint: nil, limits: limits))
        put(0, at: 134 + 8)
        put(.nan, at: 134 + 12)
        try data.write(to: url)
        XCTAssertThrowsError(try packedSTL(url, tint: nil))
        try data.dropLast().write(to: url)
        XCTAssertNil(try packedSTL(url, tint: nil))
    }
}
