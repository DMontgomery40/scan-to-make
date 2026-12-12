import Foundation
import ModelIO
import simd

/// What `writeSTL` wrote: the triangle count and the size of the model's box in millimetres.
public struct STLSummary: Equatable {
    public var triangles: Int
    public var vertices: Int
    public var sizeMm: SIMD3<Double>
    /// The surface it stood on, when `removeSupport` was asked for and found one (see `removeSupport(_:)`).
    public var support: SupportCut? = nil
}

/// A triangle list's indices three at a time. A triangle with any index outside the mesh is skipped whole, so one
/// bad index can never shift the corners of every triangle after it.
public func wholeTriangles(_ indices: [Int], vertexCount: Int) -> [[Int]] {
    var result: [[Int]] = []
    forEachTriangle(count: indices.count, vertexCount: vertexCount, index: { indices[$0] }) { a, b, c in
        result.append([a, b, c])
    }
    return result
}

// Visit a face directly in Model I/O's index buffer. An incomplete or bad
// face contributes no vertices and cannot shift the following faces.
private func forEachTriangle(count: Int, vertexCount: Int, index: (Int) -> Int, visit: (Int, Int, Int) -> Void) {
    let valid = 0..<vertexCount
    for face in 0..<(count / 3) {
        let start = face * 3
        let a = index(start), b = index(start + 1), c = index(start + 2)
        if valid.contains(a), valid.contains(b), valid.contains(c) { visit(a, b, c) }
    }
}

/// Writes every triangle of a model (USDZ, USD, OBJ) as a binary STL the way a project's models are kept: millimetres,
/// Z up, centred on the origin and resting on z = 0, as the touch-up's Blender export leaves them.
///
/// PhotogrammetrySession writes its models in metres (`metersPerUnit = 1`) with Y up, and an STL has no units:
/// slicers and the printer MCPs read millimetres with Z up. Y-up becomes Z-up by turning (x, y, z) into (x, −z, y), a
/// rotation, so faces keep their winding. Each mesh is placed with its full composed transform first, so the STL is
/// what the model shows. Textures are dropped; a printer only needs the shape.
///
/// With `removeSupport`, the surface the object stood on (a rig's plate, a patch of table) is cut away first and the
/// object stands on where it stood (`removeSupport(_:)`); when there is no such surface the model is kept as it is.
@discardableResult
public func writeSTL(model: URL, to output: URL, metresPerUnit: Double = 1, removeSupport cutSupport: Bool = false) throws -> STLSummary {
    let asset = MDLAsset(url: model)
    var corners: [SIMD3<Float>] = []
    var vertices = 0
    func visit(_ object: MDLObject) {
        if let mesh = object as? MDLMesh {
            let world = MDLTransform.globalTransform(with: object, atTime: 0)
            if let positions = mesh.vertexAttributeData(forAttributeNamed: MDLVertexAttributePosition, as: .float3) {
                let vertexCount = mesh.vertexCount
                vertices += vertexCount
                let base = positions.dataStart, stride = positions.stride
                func position(_ index: Int) -> SIMD3<Float> {
                    let p = base.advanced(by: index * stride).assumingMemoryBound(to: Float.self)
                    let v = world * SIMD4<Float>(p[0], p[1], p[2], 1)
                    return SIMD3(v.x, v.y, v.z)
                }
                defer { withExtendedLifetime(positions) {} }
                for case let submesh as MDLSubmesh in mesh.submeshes ?? [] where submesh.geometryType == .triangles {
                    let buffer = submesh.indexBuffer, map = buffer.map(), count = submesh.indexCount
                    let type = submesh.indexType
                    let width = type == .uInt8 ? 1 : type == .uInt16 ? 2 : 4
                    guard count <= buffer.length / width else { continue }
                    if corners.isEmpty { corners.reserveCapacity(count) }
                    let bytes = map.bytes
                    withExtendedLifetime(map) {
                        forEachTriangle(count: count, vertexCount: vertexCount, index: { i in
                            switch type {
                            case .uInt8: return Int(bytes.load(fromByteOffset: i, as: UInt8.self))
                            case .uInt16: return Int(bytes.loadUnaligned(fromByteOffset: i * 2, as: UInt16.self))
                            default: return Int(bytes.loadUnaligned(fromByteOffset: i * 4, as: UInt32.self))
                            }
                        }) { a, b, c in
                            corners.append(position(a))
                            corners.append(position(b))
                            corners.append(position(c))
                        }
                    }
                }
            }
        }
        for child in object.children.objects { visit(child) }
    }
    for index in 0..<asset.count { visit(asset.object(at: index)) }
    guard corners.count / 3 > 0 else { throw HandheldError.io("\(model.lastPathComponent) has no triangles") }

    let scale = Float(metresPerUnit * 1000)
    // Only an asset that says Z is up stays as it is; Apple's USDZ (and a file with no up axis) is Y up.
    let yUp = abs(asset.upAxis.z) < 0.5
    for i in corners.indices {
        let p = corners[i] * scale
        corners[i] = yUp ? SIMD3(p.x, -p.z, p.y) : p
    }
    var support: SupportCut?
    if cutSupport, let cut = removeSupport(corners) { corners = cut.corners; support = cut.cut }
    let triangles = corners.count / 3
    var low = SIMD3<Float>(repeating: .infinity), high = SIMD3<Float>(repeating: -.infinity)
    for corner in corners { low = simd_min(low, corner); high = simd_max(high, corner) }
    let offset = SIMD3<Float>(-(low.x + high.x) / 2, -(low.y + high.y) / 2, -low.z)
    guard let count = UInt32(exactly: triangles) else { throw HandheldError.io("too many triangles for STL") }
    // The 80-byte header and two attribute bytes per facet stay zero.
    // Store packed floats directly, including odd records at 2-byte offsets.
    var data = Data(count: 84 + triangles * 50)
    data.withUnsafeMutableBytes { (bytes: UnsafeMutableRawBufferPointer) in
        bytes.storeBytes(of: count.littleEndian, toByteOffset: 80, as: UInt32.self)
        func write(_ p: SIMD3<Float>, at offset: Int) {
            bytes.storeBytes(of: p.x.bitPattern.littleEndian, toByteOffset: offset, as: UInt32.self)
            bytes.storeBytes(of: p.y.bitPattern.littleEndian, toByteOffset: offset + 4, as: UInt32.self)
            bytes.storeBytes(of: p.z.bitPattern.littleEndian, toByteOffset: offset + 8, as: UInt32.self)
        }
        for t in 0..<triangles {
            let a = corners[t * 3] + offset, b = corners[t * 3 + 1] + offset, c = corners[t * 3 + 2] + offset
            let cross = simd_cross(b - a, c - a), length = simd_length(cross)
            let normal = length > 0 ? cross / length : SIMD3<Float>(0, 0, 0)
            let record = 84 + t * 50
            write(normal, at: record)
            write(a, at: record + 12)
            write(b, at: record + 24)
            write(c, at: record + 36)
        }
    }
    try data.write(to: output, options: .atomic)
    let size = high - low
    return STLSummary(triangles: triangles, vertices: vertices, sizeMm: SIMD3(Double(size.x), Double(size.y), Double(size.z)), support: support)
}
