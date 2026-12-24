import Foundation
import simd
import Metal
import RealityKit
import AppKit
import CounterpartKit

/// STL is Z-up millimetres. The stage is Y-up metres. Keep exactly the corners and flat face normals
/// the GPU consumes, without also holding separate SIMD arrays and repacking them before upload.
struct ModelMesh: Sendable {
    private struct Vertex: Sendable {
        let position, normal: MTLPackedFloat3
        init(_ p: SIMD3<Float>, _ n: SIMD3<Float>) {
            position = MTLPackedFloat3Make(p.x, p.y, p.z)
            normal = MTLPackedFloat3Make(n.x, n.y, n.z)
        }
    }
    private var vertices: [Vertex] = []
    private var low = SIMD3<Float>(repeating: .infinity)
    private var high = SIMD3<Float>(repeating: -.infinity)
    var triangleCount: Int { vertices.count / 3 }
    var bounds: (min: SIMD3<Float>, max: SIMD3<Float>) { vertices.isEmpty ? (.zero, .zero) : (low, high) }

    // Inspection and comparison against a MeshDescriptor in the native-preview tests.
    var positions: [SIMD3<Float>] { vertices.map { SIMD3($0.position.x, $0.position.y, $0.position.z) } }
    init(positions: [SIMD3<Float>], normals: [SIMD3<Float>]) {
        guard positions.count == normals.count else { return }
        vertices.reserveCapacity(positions.count)
        for i in positions.indices {
            let p = positions[i]
            low = simd_min(low, p); high = simd_max(high, p)
            vertices.append(Vertex(p, normals[i]))
        }
    }
    private init() {}

    static func stl(_ data: Data) -> ModelMesh? {
        guard !Task.isCancelled else { return nil }
        if data.count >= 84 {
            let count = Int(data.withUnsafeBytes { $0.loadUnaligned(fromByteOffset: 80, as: UInt32.self).littleEndian })
            // An ASCII file can also start with "solid". A binary record is exactly 50 bytes.
            if count > 0, data.count == 84 + count * 50 { return binary(data, count: count) }
        }
        return ascii(data)
    }

    static func read(_ url: URL) -> ModelMesh? {
        guard !Task.isCancelled, let data = try? Data(contentsOf: url, options: .mappedIfSafe) else { return nil }
        return stl(data)
    }

    typealias Piece = (mesh: ModelMesh, material: Int)

    /// A plate of separate objects can draw all its red pieces, then all the blue ones, etc.
    /// Different materials must not be reordered across touching or overlapping boxes. Swift's
    /// stable sort keeps the original triangle order among pieces that share a material.
    private static func separated(_ pieces: [Piece]) -> Bool {
        let sorted = pieces.sorted { $0.mesh.low.x < $1.mesh.low.x }
        for (index, piece) in sorted.enumerated() {
            if Task.isCancelled { return false }
            let a = piece.mesh
            for next in sorted[(index + 1)...] {
                let b = next.mesh
                if b.low.x > a.high.x { break }
                if piece.material == next.material { continue }
                if b.low.y <= a.high.y, b.high.y >= a.low.y, b.low.z <= a.high.z, b.high.z >= a.low.z { return false }
            }
        }
        return true
    }

    static func arrange(_ meshes: [ModelMesh], materials: [Int], opaque: Bool) -> [Piece] {
        var pieces: [Piece] = zip(meshes, materials).map { (mesh: $0, material: $1) }
        if opaque, !materials.isEmpty, !materials.allSatisfy({ $0 == materials[0] }),
           Set(materials).count < materials.count, separated(pieces) {
            pieces.sort { $0.material < $1.material }
        }
        return pieces
    }

    static func readMeshes(_ urls: [URL], maxWorkers: Int = ProcessInfo.processInfo.activeProcessorCount) async -> [ModelMesh]? {
        guard !Task.isCancelled else { return nil }
        if urls.isEmpty { return [] }
        let worker = Task.detached(priority: .userInitiated) { () -> [ModelMesh]? in
            let limit = min(urls.count, max(1, min(maxWorkers, 8)))
            if urls.count == 1 {
                guard let mesh = read(urls[0]) else { return nil }
                return [mesh]
            }
            return await withTaskGroup(of: (Int, ModelMesh?).self, returning: [ModelMesh]?.self, body: { group in
                var results = [ModelMesh?](repeating: nil, count: urls.count)
                var nextIndex = 0
                while nextIndex < limit {
                    let i = nextIndex
                    let url = urls[i]
                    nextIndex += 1
                    group.addTask { (i, read(url)) }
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
                        group.addTask { (i, read(url)) }
                    }
                }
                guard !Task.isCancelled else { return nil }
                var ordered: [ModelMesh] = []
                ordered.reserveCapacity(urls.count)
                for mesh in results {
                    guard let mesh else { return nil }
                    ordered.append(mesh)
                }
                return ordered
            })
        }
        let result = await withTaskCancellationHandler { await worker.value } onCancel: { worker.cancel() }
        return Task.isCancelled ? nil : result
    }

    /// One cancellable decoding job for all files, one allocation per GPU buffer. Every part must succeed.
    static func readAll(_ urls: [URL], materials: [Int], opaque: Bool,
                        maxWorkers: Int = ProcessInfo.processInfo.activeProcessorCount) async -> [Piece]? {
        guard !Task.isCancelled, urls.count == materials.count else { return nil }
        guard let meshes = await readMeshes(urls, maxWorkers: maxWorkers), !Task.isCancelled else { return nil }
        return arrange(meshes, materials: materials, opaque: opaque)
    }

    @MainActor func resource() async -> MeshResource? { await Self.resource([(self, 0)]) }

    /// All the STLs in a design share one coordinate system. Use LowLevelMesh parts for distinct materials
    /// instead of paying for a separate mesh resource and entity hierarchy per STL on every frame.
    @MainActor static func resource(_ pieces: [Piece]) async -> MeshResource? {
        guard !pieces.isEmpty, !Task.isCancelled else { return nil }
        var count = 0
        var parts: [LowLevelMesh.Part] = []
        for (mesh, material) in pieces {
            let length = mesh.vertices.count
            guard length > 0, length.isMultiple(of: 3), length <= Int(UInt32.max) - count else { return nil }
            if var last = parts.last, last.materialIndex == material {
                last.indexCount += length
                last.bounds = .init(min: simd_min(last.bounds.min, mesh.low), max: simd_max(last.bounds.max, mesh.high))
                parts[parts.count - 1] = last
            } else {
                parts.append(.init(indexOffset: count * MemoryLayout<UInt32>.stride, indexCount: length,
                                   materialIndex: material, bounds: .init(min: mesh.low, max: mesh.high)))
            }
            count += length
        }
        guard let position = MemoryLayout<Vertex>.offset(of: \.position),
              let normal = MemoryLayout<Vertex>.offset(of: \.normal) else { return nil }
        let descriptor = LowLevelMesh.Descriptor(vertexCapacity: count,
            vertexAttributes: [.init(semantic: .position, format: .float3, offset: position),
                               .init(semantic: .normal, format: .float3, offset: normal)],
            vertexLayouts: [.init(bufferIndex: 0, bufferStride: MemoryLayout<Vertex>.stride)], indexCapacity: count, indexType: .uint32)
        guard let mesh = try? LowLevelMesh(descriptor: descriptor) else { return nil }
        mesh.withUnsafeMutableBytes(bufferIndex: 0) { destination in
            var offset = 0
            for (part, _) in pieces {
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
        let cross = simd_cross(pb - pa, pc - pa)
        let length = simd_length(cross)
        guard length.isFinite, length > 0 else { return }
        let n = cross / length
        low = simd_min(low, simd_min(pa, simd_min(pb, pc)))
        high = simd_max(high, simd_max(pa, simd_max(pb, pc)))
        vertices.append(Vertex(pa, n)); vertices.append(Vertex(pb, n)); vertices.append(Vertex(pc, n))
    }

    private static func binary(_ data: Data, count: Int) -> ModelMesh? {
        guard count <= Int(UInt32.max) / 3 else { return nil }
        var mesh = ModelMesh()
        mesh.vertices.reserveCapacity(count * 3)
        return data.withUnsafeBytes { raw in
            func v(_ offset: Int) -> SIMD3<Float> {
                SIMD3(Float(bitPattern: raw.loadUnaligned(fromByteOffset: offset, as: UInt32.self).littleEndian),
                      Float(bitPattern: raw.loadUnaligned(fromByteOffset: offset + 4, as: UInt32.self).littleEndian),
                      Float(bitPattern: raw.loadUnaligned(fromByteOffset: offset + 8, as: UInt32.self).littleEndian))
            }
            for i in 0..<count {
                if i.isMultiple(of: 1024), Task.isCancelled { return nil }
                let base = 84 + i * 50
                mesh.add(v(base + 12), v(base + 24), v(base + 36))
            }
            return mesh.vertices.isEmpty ? nil : mesh
        }
    }

    private static func ascii(_ data: Data) -> ModelMesh? {
        guard let text = String(data: data, encoding: .utf8) ?? String(data: data, encoding: .isoLatin1),
              text.drop(while: { $0.isWhitespace }).prefix(5).lowercased() == "solid" else { return nil }
        var mesh = ModelMesh()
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

/// SwiftUI may coalesce a hide and a show into one view update. Window cleanup cancels the
/// underlying work immediately, so the old request must neither publish a failure nor prevent a retry.
struct StageVisibility {
    private(set) var visible = true
    private(set) var revision = 0

    mutating func set(_ shown: Bool) {
        guard visible != shown else { return }
        visible = shown
        revision &+= 1
    }

    func accepts(_ request: Int) -> Bool { visible && revision == request }
}

/// One version of a complete gallery drawing. Pose is separate so turning the same model can share a mesh.
@MainActor struct StageModel {
    struct Part {
        let url: URL
        let version: Double
        let tint: NSColor?
    }
    let url: URL
    let version: Double
    let tint: NSColor?
    let object: URL?
    let seats: [[Double]]
    let parts: [Part]
    let modelKey: String

    /// The same versioned identity drives the still, dimensions, mesh and live view. A changed seat
    /// or non-first part must invalidate all four, even when the first STL keeps its timestamp.
    init(url: URL, version: Double, tint: NSColor? = nil, object: URL? = nil, objectVersion: Double? = nil,
         seats: [[Double]] = [], parts: [Part] = []) {
        self.url = url; self.version = version; self.tint = tint
        self.object = object; self.seats = seats; self.parts = parts
        var key = "\(url.absoluteString)#\(version)#\(tint?.description ?? "neutral")"
        if let object {
            key += "#\(object.absoluteString)#\(objectVersion ?? version)#\(seats)"
        }
        for part in parts {
            key += "#\(part.url.absoluteString)#\(part.version)#\(part.tint?.description ?? "neutral")"
        }
        modelKey = key
    }

    private static let cache = ModelEntityCache(limit: 3)
    private static let parsedMeshes = ParsedMacMeshCache(limit: 6)
    private static let dimensions: NSCache<NSString, NSArray> = {
        let cache = NSCache<NSString, NSArray>()
        cache.countLimit = 16
        return cache
    }()

    /// Only the main window owns a Mac stage. Let it drop GPU resources and outstanding demand
    /// when hidden. Completed CGImages and their small measurements can still serve a reopen.
    static func releaseCachedModels() {
        cache.removeAll()
        parsedMeshes.removeAll()
        ModelPoster.deferPending()
    }

    func prepareStill(yaw: Float, pitch: Float, fit: Float, measured: (([Double]) -> Void)?) async -> CGImage? {
        guard !Task.isCancelled else { return nil }
        let key = modelKey
        if let image = ModelPoster.cached(key: key, yaw: yaw, pitch: pitch, fit: fit),
           let size = Self.dimensions.object(forKey: key as NSString) as? [Double] {
            measured?(size)
            return image
        }
        guard let model = await cached(), !Task.isCancelled else { return nil }
        let e = model.visualBounds(relativeTo: nil).extents
        let size = [Double(e.x), Double(e.z), Double(e.y)].map { ($0 * 10_000).rounded() / 10 }
        Self.dimensions.setObject(size as NSArray, forKey: key as NSString)
        measured?(size)
        return await ModelPoster.image(key: key, model: model, yaw: yaw, pitch: pitch, fit: fit)
    }

    func cached() async -> Entity? {
        await Self.cache.load(key: modelKey) {
            let model: Entity?
            if !parts.isEmpty {
                model = await Self.loadSTLs(parts, useCache: true)
            } else if url.pathExtension.lowercased() == "stl" {
                model = await Self.loadSTLs([Part(url: url, version: version, tint: tint)], useCache: true)
            } else { model = try? await Entity(contentsOf: url) }
            return await ModelEntityCache.assembled(model, object: object, seats: seats)
        }
    }

    static func loadSTLs(_ parts: [Part]) async -> Entity? {
        await loadSTLs(parts, useCache: false)
    }

    static func loadSTLs(_ parts: [Part], useCache: Bool) async -> Entity? {
        guard !Task.isCancelled else { return nil }
        var palette: [NSColor: Int] = [:]
        var materials: [PhysicallyBasedMaterial] = []
        let indices = parts.map { part in
            let color = part.tint ?? NSColor(red: 0.58, green: 0.58, blue: 0.60, alpha: 1)
            if let index = palette[color] { return index }
            var material = StageMaterial.plastic(.init(tint: color))
            material.faceCulling = .none // scans aren't always closed
            let index = materials.count
            materials.append(material)
            palette[color] = index
            return index
        }
        let opaque = palette.keys.allSatisfy { $0.usingColorSpace(.sRGB)?.alphaComponent == 1 }
        if !useCache {
            guard let pieces = await ModelMesh.readAll(parts.map(\.url), materials: indices, opaque: opaque),
                  let resource = await ModelMesh.resource(pieces), !Task.isCancelled else { return nil }
            return ModelEntity(mesh: resource, materials: materials)
        }
        let urls = parts.map(\.url)
        let meshKey = parts.map { "\($0.url.absoluteString)#\($0.version)" }.joined(separator: "|")
        let meshes: [ModelMesh]
        var cachedSingleResource: MeshResource?
        if let hit = parsedMeshes.lookup(key: meshKey, urls: urls) {
            meshes = hit.meshes
            cachedSingleResource = hit.singleResource
        } else {
            guard let read = await ModelMesh.readMeshes(urls), !read.isEmpty, !Task.isCancelled else { return nil }
            meshes = read
            parsedMeshes.store(key: meshKey, urls: urls, meshes: meshes, singleResource: nil)
        }
        if meshes.count == 1, let reusable = cachedSingleResource {
            return ModelEntity(mesh: reusable, materials: materials)
        }
        let pieces = ModelMesh.arrange(meshes, materials: indices, opaque: opaque)
        guard let resource = await ModelMesh.resource(pieces), !Task.isCancelled else { return nil }
        if meshes.count == 1 {
            parsedMeshes.setSingleResource(resource, for: meshKey)
        }
        return ModelEntity(mesh: resource, materials: materials)
    }
}

private struct MacStageFileStamp: Equatable {
    let inode: UInt64?
    let size: UInt64?
    let modified: Date?

    static func of(_ url: URL) -> MacStageFileStamp? {
        guard let attrs = try? FileManager.default.attributesOfItem(atPath: url.path) else { return nil }
        return MacStageFileStamp(
            inode: (attrs[.systemFileNumber] as? NSNumber)?.uint64Value,
            size: (attrs[.size] as? NSNumber)?.uint64Value,
            modified: attrs[.modificationDate] as? Date
        )
    }
}

@MainActor private final class ParsedMacMeshCache {
    struct Entry {
        let stamps: [MacStageFileStamp]
        let meshes: [ModelMesh]
        var singleResource: MeshResource?
    }
    private let limit: Int
    private var entries: [String: Entry] = [:]
    private var order: [String] = []

    init(limit: Int = 6) { self.limit = max(1, limit) }

    func removeAll() { entries.removeAll(); order.removeAll() }

    func lookup(key: String, urls: [URL]) -> Entry? {
        guard let entry = entries[key] else { return nil }
        let current = urls.map(MacStageFileStamp.of)
        if current.allSatisfy({ $0 != nil }) {
            guard current.compactMap({ $0 }) == entry.stamps else { return nil }
        }
        order.removeAll { $0 == key }; order.append(key)
        return entry
    }

    func store(key: String, urls: [URL], meshes: [ModelMesh], singleResource: MeshResource?) {
        entries[key] = Entry(stamps: urls.compactMap(MacStageFileStamp.of), meshes: meshes, singleResource: singleResource)
        order.removeAll { $0 == key }; order.append(key)
        while order.count > limit { entries[order.removeFirst()] = nil }
    }

    func setSingleResource(_ resource: MeshResource, for key: String) {
        entries[key]?.singleResource = resource
    }
}
