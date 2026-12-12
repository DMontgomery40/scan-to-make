#if canImport(RealityKit)
import RealityKit
import Foundation
import simd

/// Shares parsing and GPU mesh creation between a poster and interaction. (AR writes its own USDZ: `PartUSDZ`.)
/// Callers receive separate entity hierarchies; mesh resources remain shared.
@MainActor public final class ModelEntityCache {
    private let limit: Int
    @MainActor private final class Storage {
        var entities: [String: Entity] = [:]
        var order: [String] = []
        let work: MediaWork<Entity>
        init(timeout: Duration) { work = MediaWork(label: "mesh", timeout: timeout) }
    }
    private var storage: Storage
    private let timeout: Duration

    public init(limit: Int, timeout: Duration = .seconds(20)) {
        self.limit = max(1, limit); self.timeout = timeout; storage = Storage(timeout: timeout)
    }

    /// Let hidden windows release their GPU resources. An in-flight load retains
    /// only its old storage, so it cannot refill the reopened window's cache.
    public func removeAll() { storage.work.cancelAll(); storage = Storage(timeout: timeout) }

    public func load(key: String, operation: @escaping @MainActor () async -> Entity?) async -> Entity? {
        guard !Task.isCancelled else { return nil }
        let storage = storage
        if let entity = storage.entities[key] {
            MediaTrace.record("mesh.hit")
            return entity.clone(recursive: true)
        }
        let entity = await storage.work.run(key: key) {
            guard let entity = await operation(), !Task.isCancelled, Self.hasGeometry(entity) else {
                MediaTrace.record("mesh.invalid")
                return nil
            }
            MediaTrace.record("mesh.entity", ["children": String(entity.children.count)])
            return entity
        }
        guard !Task.isCancelled, self.storage === storage else { return nil }
        if let entity {
            storage.entities[key] = entity
            storage.order.removeAll { $0 == key }; storage.order.append(key)
            while storage.order.count > limit { storage.entities[storage.order.removeFirst()] = nil }
        }
        guard !Task.isCancelled else { return nil }
        return entity?.clone(recursive: true)
    }

    /// Build the same complete, cacheable assembly for the Mac and mobile stages.
    @available(iOS 18, macOS 15, *)
    public static func assembled(_ model: Entity?, object: URL?, seats: [[Double]]) async -> Entity? {
        guard let model, !Task.isCancelled else { return nil }
        guard let object, !seats.isEmpty else { return model }
        // Never publish a part-only image under the full assembly's key.
        guard seats.allSatisfy({ $0.count == 16 && $0.allSatisfy { Float($0).isFinite } }),
              let scan = try? await Entity(contentsOf: object), !Task.isCancelled,
              hasGeometry(scan) else { return nil }
        // The scan (metres, Y up) into the seat frame (millimetres, Z up), placed by each seat in the part's frame,
        // then to the stage (metres, Y up) where the part's STL already is (docs/protocols/seats.md).
        let toSeat = simd_float4x4(rows: [SIMD4(1000, 0, 0, 0), SIMD4(0, 0, -1000, 0), SIMD4(0, 1000, 0, 0), SIMD4(0, 0, 0, 1)])
        let toStage = simd_float4x4(rows: [SIMD4(0.001, 0, 0, 0), SIMD4(0, 0, 0.001, 0), SIMD4(0, -0.001, 0, 0), SIMD4(0, 0, 0, 1)])
        let together = Entity()
        together.addChild(model)
        for seat in seats {
            guard !Task.isCancelled else { return nil }
            let m = simd_float4x4(rows: (0..<4).map { r in SIMD4<Float>((0..<4).map { Float(seat[r * 4 + $0]) }) })
            let placed = scan.clone(recursive: true)
            let placement = toStage * m * toSeat
            guard (0..<4).allSatisfy({ r in (0..<4).allSatisfy { c in placement[c][r].isFinite } }) else { return nil }
            placed.transform = Transform(matrix: placement)
            together.addChild(placed)
        }
        return together
    }

    /// Loads waiting for a slot (tests).
    var queuedLoads: Int { storage.work.queuedCount }
    public static func hasGeometry(_ entity: Entity) -> Bool {
        if let model = entity.components[ModelComponent.self] {
            // The stage's flat meshes already describe each draw in their part table. Asking for
            // mesh.contents here and again when posting can materialise every vertex and index.
            if #available(iOS 18, macOS 15, *), let mesh = model.mesh.lowLevelMesh {
                if mesh.parts.contains(where: { ($0.topology == .triangle || $0.topology == .triangleStrip) && $0.indexCount >= 3 }) { return true }
            } else if model.mesh.contents.models.contains(where: { $0.parts.contains(where: { ($0.triangleIndices?.count ?? 0) > 0 }) }) {
                return true
            }
        }
        return entity.children.contains { hasGeometry($0) }
    }
}
#endif
