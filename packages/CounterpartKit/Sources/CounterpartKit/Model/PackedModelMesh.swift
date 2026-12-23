#if canImport(RealityKit)
import Foundation
import simd
import RealityKit

/// STL is Z-up millimetres. The stage is Y-up metres. Keep exactly the corners and flat face normals
/// the GPU consumes, without also holding separate SIMD arrays and repacking them before upload.
public struct PackedModelMesh: Sendable, Equatable {
    private struct Vertex: Sendable, Equatable {
        let x, y, z, nx, ny, nz: Float
        init(_ p: SIMD3<Float>, _ n: SIMD3<Float>) {
            (x, y, z, nx, ny, nz) = (p.x, p.y, p.z, n.x, n.y, n.z)
        }
    }
    private var vertices: [Vertex] = []
    private var low = SIMD3<Float>(repeating: .infinity)
    private var high = SIMD3<Float>(repeating: -.infinity)
    public var triangleCount: Int { vertices.count / 3 }
    public var bounds: (min: SIMD3<Float>, max: SIMD3<Float>) { vertices.isEmpty ? (.zero, .zero) : (low, high) }

    // Inspection and comparison against a MeshDescriptor in the native-preview tests.
    public var positions: [SIMD3<Float>] { vertices.map { SIMD3($0.x, $0.y, $0.z) } }
    public init(positions: [SIMD3<Float>], normals: [SIMD3<Float>]) {
        guard positions.count == normals.count else { return }
        vertices.reserveCapacity(positions.count)
        for i in positions.indices {
            let p = positions[i]
            low = simd_min(low, p); high = simd_max(high, p)
            vertices.append(Vertex(p, normals[i]))
        }
    }
    private init() {}

    public static func stl(_ data: Data, recover: Bool = false) -> PackedModelMesh? {
        guard !Task.isCancelled else { return nil }
        if data.count >= 84 {
            let count = Int(data.withUnsafeBytes { $0.loadUnaligned(fromByteOffset: 80, as: UInt32.self).littleEndian })
            // An ASCII file can also start with "solid". A binary record is exactly 50 bytes.
            if count > 0, data.count == 84 + count * 50 { return binary(data, count: count) }
        }
        // The phone and AR can salvage a known partial file (#840). A
        // Mac import still requires every record in its binary header.
        if recover {
            var mesh = PackedModelMesh()
            for (i, face) in STLMesh.triangles(data).enumerated() {
                if i.isMultiple(of: 1024), Task.isCancelled { return nil }
                mesh.add(face.0, face.1, face.2)
            }
            return mesh.vertices.isEmpty ? nil : mesh
        }
        return ascii(data)
    }

    public static func read(_ url: URL, recover: Bool = false) -> PackedModelMesh? {
        guard !Task.isCancelled, let data = try? Data(contentsOf: url, options: .mappedIfSafe) else { return nil }
        return stl(data, recover: recover)
    }

    /// One cancellable decoding job for all files, one allocation per GPU buffer. Every part must succeed.
    public static func readAll(_ urls: [URL], recover: Bool = false) async -> [PackedModelMesh]? {
        await readAll(urls, recover: recover, maxWorkers: ProcessInfo.processInfo.activeProcessorCount)
    }

    static func readAll(_ urls: [URL], recover: Bool, maxWorkers: Int) async -> [PackedModelMesh]? {
        guard !Task.isCancelled else { return nil }
        if urls.isEmpty { return [] }
        let worker = Task.detached(priority: .userInitiated) { () -> [PackedModelMesh]? in
            let limit = min(urls.count, max(1, min(maxWorkers, 8)))
            if urls.count == 1 {
                guard let mesh = read(urls[0], recover: recover) else { return nil }
                return [mesh]
            }
            return await withTaskGroup(of: (Int, PackedModelMesh?).self) { group in
                var results = [PackedModelMesh?](repeating: nil, count: urls.count)
                var nextIndex = 0
                while nextIndex < limit {
                    let i = nextIndex
                    let url = urls[i]
                    nextIndex += 1
                    group.addTask { (i, read(url, recover: recover)) }
                }
                while let (index, mesh) = await group.next() {
                    guard let mesh else {
                        group.cancelAll()
                        return nil
                    }
                    results[index] = mesh
                    if nextIndex < urls.count {
                        let i = nextIndex
                        let url = urls[i]
                        nextIndex += 1
                        group.addTask { (i, read(url, recover: recover)) }
                    }
                }
                guard !Task.isCancelled else { return nil }
                var ordered: [PackedModelMesh] = []
                ordered.reserveCapacity(urls.count)
                for mesh in results {
                    guard let mesh else { return nil }
                    ordered.append(mesh)
                }
                return ordered
            }
        }
        let result = await withTaskCancellationHandler { await worker.value } onCancel: { worker.cancel() }
        return Task.isCancelled ? nil : result
    }

    @available(iOS 18, macOS 15, *)
    @MainActor public func resource() async -> MeshResource? { await Self.resource([self], materialIndices: [0]) }

    /// All the STLs in a design share one coordinate system. Use LowLevelMesh parts for distinct materials
    /// instead of paying for a separate mesh resource and entity hierarchy per STL on every frame.
    @available(iOS 18, macOS 15, *)
    @MainActor public static func resource(_ meshes: [PackedModelMesh], materialIndices: [Int]) async -> MeshResource? {
        guard meshes.count == materialIndices.count, !meshes.isEmpty, !Task.isCancelled else { return nil }
        var count = 0
        var parts: [LowLevelMesh.Part] = []
        for (mesh, material) in zip(meshes, materialIndices) {
            let length = mesh.vertices.count
            guard length > 0, length.isMultiple(of: 3), length <= Int(UInt32.max) - count else { return nil }
            parts.append(.init(indexOffset: count * MemoryLayout<UInt32>.stride, indexCount: length,
                               materialIndex: material, bounds: .init(min: mesh.low, max: mesh.high)))
            count += length
        }
        let descriptor = LowLevelMesh.Descriptor(vertexCapacity: count,
            vertexAttributes: [.init(semantic: .position, format: .float3, offset: 0),
                               .init(semantic: .normal, format: .float3, offset: MemoryLayout<Vertex>.offset(of: \.nx)!)],
            vertexLayouts: [.init(bufferIndex: 0, bufferStride: MemoryLayout<Vertex>.stride)], indexCapacity: count, indexType: .uint32)
        guard let mesh = try? LowLevelMesh(descriptor: descriptor) else { return nil }
        mesh.withUnsafeMutableBytes(bufferIndex: 0) { destination in
            var offset = 0
            for part in meshes {
                part.vertices.withUnsafeBytes { bytes in
                    destination.baseAddress!.advanced(by: offset).copyMemory(from: bytes.baseAddress!, byteCount: bytes.count)
                    offset += bytes.count
                }
            }
        }
        mesh.withUnsafeMutableIndices { bytes in
            let indices = bytes.bindMemory(to: UInt32.self)
            for i in 0..<count { indices[i] = UInt32(i) }
        }
        mesh.parts.replaceAll(parts)
        return try? await MeshResource(from: mesh)
    }

    private static func upright(_ p: SIMD3<Float>) -> SIMD3<Float> { SIMD3(p.x, p.z, -p.y) * 0.001 }

    private mutating func add(_ a: SIMD3<Float>, _ b: SIMD3<Float>, _ c: SIMD3<Float>) {
        let pa = Self.upright(a), pb = Self.upright(b), pc = Self.upright(c)
        guard let n = STLMesh.faceNormal(pa, pb, pc) else { return }
        low = simd_min(low, simd_min(pa, simd_min(pb, pc)))
        high = simd_max(high, simd_max(pa, simd_max(pb, pc)))
        vertices.append(Vertex(pa, n)); vertices.append(Vertex(pb, n)); vertices.append(Vertex(pc, n))
    }

    private static func binary(_ data: Data, count: Int) -> PackedModelMesh? {
        guard count <= Int(UInt32.max) / 3 else { return nil }
        var mesh = PackedModelMesh()
        mesh.vertices.reserveCapacity(count * 3)
        guard STLMesh.forEachBinary(data, count: count, visit: { a,b,c in mesh.add(a,b,c) }) else { return nil }
        return mesh.vertices.isEmpty ? nil : mesh
    }

    /// The two-colour sample in the welcome screen uses the same height
    /// threshold as before, without re-uploading a full mesh per material.
    public func splitByHeight() -> [PackedModelMesh] {
        let cut = (low.y + high.y) * 0.5 + (high.y - low.y) * 0.08
        var groups = [PackedModelMesh(), PackedModelMesh()]
        for index in stride(from: 0, to: vertices.count - 2, by: 3) {
            if index.isMultiple(of: 3072), Task.isCancelled { return [] }
            let y = (vertices[index].y + vertices[index+1].y + vertices[index+2].y) / 3
            let i = y > cut ? 1 : 0
            for v in vertices[index...index+2] {
                let p = SIMD3(v.x, v.y, v.z)
                groups[i].low = simd_min(groups[i].low, p)
                groups[i].high = simd_max(groups[i].high, p)
                groups[i].vertices.append(v)
            }
        }
        return groups
    }

    private static func ascii(_ data: Data) -> PackedModelMesh? {
        guard let text = String(data: data, encoding: .utf8) ?? String(data: data, encoding: .isoLatin1),
              text.drop(while: { $0.isWhitespace }).prefix(5).lowercased() == "solid" else { return nil }
        var mesh = PackedModelMesh()
        var corner: [SIMD3<Float>] = []
        text.enumerateLines { line, stop in
            guard !Task.isCancelled else { stop = true; return }
            let words = line.split(whereSeparator: { $0 == " " || $0 == "\t" })
            guard words.first?.lowercased() == "vertex", words.count >= 4,
                  let x = Float(words[1]), let y = Float(words[2]), let z = Float(words[3]) else { return }
            corner.append(SIMD3(x, y, z))
            if corner.count == 3 { mesh.add(corner[0], corner[1], corner[2]); corner.removeAll(keepingCapacity: true) }
        }
        return Task.isCancelled || mesh.vertices.isEmpty ? nil : mesh
    }
}
#endif
