#if canImport(ModelIO)
import Foundation
import ModelIO
import simd

/// A part as a real USDZ for AR Quick Look (board: Nov 11, a designed part never appeared in AR).
///
/// RealityKit's `Entity.write(to:)` writes a Reality file (`assets/*.compiledmesh`, `header.json`), not USD, and the app
/// had named that `model.usdz`. This writes one USD layer by hand, in the frame Object Capture's scans use (metres, Y up,
/// `metersPerUnit = 1`), and packages it with Model I/O's `MDLUtility.convert(toUSDZ:writeTo:)`, which writes the
/// layer as binary USD in an uncompressed, aligned zip. The part rests on y = 0 with its footprint centred, so AR Quick
/// Look sets it on the surface the person points at, the way it prints (STL Z up becomes Y up).
@available(iOS 18, macOS 15, *)
public enum PartUSDZ {
    public typealias Triangle = (SIMD3<Float>, SIMD3<Float>, SIMD3<Float>)

    public enum Failure: Error, Equatable { case empty, notUSDZ, cancelled }

    /// Writes `triangles` (STL frame: millimetres, Z up) in `srgb` (0…1, the spool's colour) to `target`, through a
    /// scratch file beside it so a half-written file is never there to be reused. Call it off the main actor.
    public static func write(_ triangles: [Triangle], srgb: SIMD3<Float>, to target: URL) throws {
        try write(parts: [(triangles, srgb)], to: target)
    }

    /// #691, #845: several parts in one file, each mesh with its own colour, in the frame they share (the 3MF's build frame:
    /// they line up as they print). The whole rests on y = 0 with its footprint centred.
    public static func write(parts: [([Triangle], SIMD3<Float>)], to target: URL) throws {
        let folder = target.deletingLastPathComponent()
        let scratch = folder.appendingPathComponent(scratchPrefix + UUID().uuidString)
        let layer = scratch.appendingPathExtension("usda"), packed = scratch.appendingPathExtension("usdz")
        defer { try? FileManager.default.removeItem(at: layer); try? FileManager.default.removeItem(at: packed) }
        guard try usda(parts, to: layer) > 0 else { throw Failure.empty }
        guard !Task.isCancelled else { throw Failure.cancelled }
        MDLUtility.convert(toUSDZ: layer, writeTo: packed)
        guard isUSDZ(packed) else { throw Failure.notUSDZ }
        try? FileManager.default.removeItem(at: target)
        try FileManager.default.moveItem(at: packed, to: target)
    }

    /// The writer's scratch files beside the target: `ar-scratch-1-<UUID>.usda` and `.usdz` (the 1 is this naming's
    /// version), so a cleanup can tell them from anything else in the folder.
    public static let scratchPrefix = "ar-scratch-1-"

    /// Whether `name` is one of this writer's scratch files: its exact prefix and a whole UUID, or the bare `ar-<UUID>` that
    /// builds before #840 left beside a part each time the write trapped. Nothing else matches (review R4 on #843).
    public static func isScratch(_ name: String) -> Bool {
        let ext = (name as NSString).pathExtension, stem = (name as NSString).deletingPathExtension
        guard ext == "usda" || ext == "usdz" else { return false }
        for prefix in [scratchPrefix, "ar-"] where stem.hasPrefix(prefix) {
            let id = String(stem.dropFirst(prefix.count))
            if id.count == 36, UUID(uuidString: id) != nil { return true }
        }
        return false
    }

    /// Whether the file is a USDZ package: a zip whose first entry is a USD layer (`.usdc` or `.usda`, by its bytes too).
    /// A Reality file is also a zip, but its first entry is `assets/…compiledscene`, so it is not one.
    public static func isUSDZ(_ url: URL) -> Bool {
        guard let handle = try? FileHandle(forReadingFrom: url) else { return false }
        defer { try? handle.close() }
        guard let head = try? handle.read(upToCount: 1024), head.count >= 30 else { return false }
        let bytes = [UInt8](head)
        guard bytes[0] == 0x50, bytes[1] == 0x4B, bytes[2] == 0x03, bytes[3] == 0x04 else { return false }
        let nameLength = Int(bytes[26]) | Int(bytes[27]) << 8, extraLength = Int(bytes[28]) | Int(bytes[29]) << 8
        guard 30 + nameLength <= bytes.count, let name = String(bytes: bytes[30..<(30 + nameLength)], encoding: .utf8) else { return false }
        let ext = (name as NSString).pathExtension.lowercased()
        guard ext == "usdc" || ext == "usda" else { return false }
        let start = 30 + nameLength + extraLength
        guard start + 8 <= bytes.count else { return false }
        let magic = String(decoding: bytes[start..<(start + 8)], as: UTF8.self)
        return ext == "usdc" ? magic == "PXR-USDC" : magic.hasPrefix("#usda")
    }

    /// sRGB-encoded to linear: UsdPreviewSurface's `diffuseColor` is linear, so the hex the printer reports is decoded.
    /// A value outside 0…1 (or not a number) is held to it: a colour never stops the writer (#840).
    public static func linear(_ c: Float) -> Float {
        let c = c.isFinite ? min(1, max(0, c)) : 0
        return c <= 0.04045 ? c / 12.92 : powf((c + 0.055) / 1.055, 2.4)
    }

    /// The farthest a corner may sit from the origin, in metres, for the part to be written: a printable part is well
    /// inside it, and every number the layer writes stays far inside `Int64` (#840: a number that wasn't trapped the app).
    static let reach: Float = 100_000

    /// The USD layer, streamed to `url` in chunks (a part can be half a million triangles). Returns the triangle count.
    /// Nothing in a triangle can stop it (#840): a triangle with a corner that isn't a finite number within `reach`, or
    /// with no normal (`STLMesh.faceNormal`), is left out, and every number is written by `number`, which can't trap.
    static func usda(_ triangles: [Triangle], srgb: SIMD3<Float>, to url: URL) throws -> Int { try usda([(triangles, srgb)], to: url) }

    /// The layer for several parts: one Mesh and one Material per part (`Mesh`, `Filament` for a single part, as before;
    /// `Mesh1`…, `Filament1`… for several). Returns the triangle count of them all, or 0 (nothing written) when any part
    /// has no triangle that can be drawn.
    static func usda(_ parts: [([Triangle], SIMD3<Float>)], to url: URL) throws -> Int {
        func stage(_ p: SIMD3<Float>) -> SIMD3<Float> { SIMD3(p.x, p.z, -p.y) * 0.001 }
        func near(_ p: SIMD3<Float>) -> Bool { p.x.isFinite && p.y.isFinite && p.z.isFinite && simd_reduce_max(simd_abs(p)) <= reach }
        var groups: [(kept: [Triangle], normals: [SIMD3<Float>], srgb: SIMD3<Float>, low: SIMD3<Float>, high: SIMD3<Float>)] = []
        var low = SIMD3<Float>(repeating: .infinity), high = SIMD3<Float>(repeating: -.infinity)
        for (triangles, srgb) in parts {
            var kept: [Triangle] = [], normals: [SIMD3<Float>] = []
            kept.reserveCapacity(triangles.count); normals.reserveCapacity(triangles.count)
            var gLow = SIMD3<Float>(repeating: .infinity), gHigh = SIMD3<Float>(repeating: -.infinity)
            for t in triangles {
                let a = stage(t.0), b = stage(t.1), c = stage(t.2)
                guard near(a), near(b), near(c), let n = STLMesh.faceNormal(a, b, c) else { continue }
                gLow = simd_min(gLow, simd_min(a, simd_min(b, c))); gHigh = simd_max(gHigh, simd_max(a, simd_max(b, c)))
                kept.append((a, b, c)); normals.append(n)
            }
            // A part with nothing that can be drawn fails the file (review of #872): AR is then not offered, never a design
            // with a piece missing.
            guard !kept.isEmpty else { return 0 }
            low = simd_min(low, gLow); high = simd_max(high, gHigh)
            groups.append((kept, normals, srgb, gLow, gHigh))
        }
        guard !groups.isEmpty else { return 0 }
        // Resting on y = 0, its footprint centred on the origin.
        let shift = SIMD3<Float>(-(low.x + high.x) / 2, -low.y, -(low.z + high.z) / 2)
        FileManager.default.createFile(atPath: url.path, contents: nil)
        let out = try FileHandle(forWritingTo: url)
        defer { try? out.close() }
        var buffer = [UInt8](); buffer.reserveCapacity(1 << 22)
        var digitScratch = [UInt8](repeating: 0, count: 24)
        func text(_ s: String) { buffer.append(contentsOf: s.utf8) }
        func flush(force: Bool = false) throws {
            guard force || buffer.count > 1 << 22 else { return }
            try out.write(contentsOf: buffer); buffer.removeAll(keepingCapacity: true)
        }
        func appendNonNegative(_ value: Int64) {
            if value == 0 { buffer.append(48); return }
            var v = value
            var pos = 24
            while v > 0 {
                pos -= 1
                digitScratch[pos] = 48 &+ UInt8(v % 10)
                v /= 10
            }
            buffer.append(contentsOf: digitScratch[pos..<24])
        }
        func appendFixedDigits(_ value: Int64, places: Int) {
            var v = value
            let start = 24 - places
            var pos = 24
            while pos > start {
                pos -= 1
                digitScratch[pos] = 48 &+ UInt8(v % 10)
                v /= 10
            }
            buffer.append(contentsOf: digitScratch[start..<24])
        }
        /// A number with `places` decimals, without Foundation's formatter or String allocations (millions of them).
        /// Total (#840): a value that isn't a finite number within `Int64` is written as 0 rather than converted, which trapped.
        func number(_ v: Float, places: Int, scale: Float) {
            let scaled = (Double(v) * Double(scale)).rounded()
            // Every value is checked before it becomes an Int64, the scale too (review R3 on #843).
            guard scaled.isFinite, abs(scaled) < 1e15, Double(scale) >= 1, Double(scale) < 1e15 else { buffer.append(48); return }
            let unit = Int64(Double(scale).rounded())
            var n = Int64(scaled)
            if n < 0 { buffer.append(45); n = -n }
            let whole = n / unit, fraction = n % unit
            appendNonNegative(whole)
            buffer.append(46)
            appendFixedDigits(fraction, places: places)
        }
        func vector(_ v: SIMD3<Float>, places: Int, scale: Float) {
            buffer.append(40)
            number(v.x, places: places, scale: scale)
            buffer.append(44); buffer.append(32)
            number(v.y, places: places, scale: scale)
            buffer.append(44); buffer.append(32)
            number(v.z, places: places, scale: scale)
            buffer.append(41)
        }
        let single = groups.count == 1
        text("""
        #usda 1.0
        (
            defaultPrim = "Part"
            metersPerUnit = 1
            upAxis = "Y"
        )

        def Xform "Part" (
            assetInfo = {
                string name = "Part"
            }
            kind = "component"
        )
        {

        """)
        for (index, group) in groups.enumerated() {
            let mesh = single ? "Mesh" : "Mesh\(index + 1)", material = single ? "Filament" : "Filament\(index + 1)"
            let kept = group.kept, normals = group.normals
            let lo = group.low + shift, hi = group.high + shift
            text("    def Mesh \"\(mesh)\" (\n        prepend apiSchemas = [\"MaterialBindingAPI\"]\n    )\n    {\n        float3[] extent = [")
            vector(lo, places: 6, scale: 1e6); buffer.append(44); buffer.append(32); vector(hi, places: 6, scale: 1e6)
            text("]\n        int[] faceVertexCounts = [")
            for i in 0..<kept.count {
                if i > 0 { buffer.append(44); buffer.append(32) }
                buffer.append(51)
                if i % 65_536 == 0 { try flush() }
            }
            text("]\n        int[] faceVertexIndices = [")
            for i in 0..<(kept.count * 3) {
                if i > 0 { buffer.append(44); buffer.append(32) }
                appendNonNegative(Int64(i))
                if i % 65_536 == 0 { try flush() }
            }
            text("]\n        rel material:binding = </Part/Materials/\(material)>\n        normal3f[] normals = [")
            // Flat, per face (`uniform`), as the stage draws it (`ModelStage.geometry`): a printed part's edges stay sharp.
            for (i, n) in normals.enumerated() {
                if i > 0 { buffer.append(44); buffer.append(32) }
                vector(n, places: 4, scale: 1e4)
                if i % 16_384 == 0 { guard !Task.isCancelled else { throw Failure.cancelled }; try flush() }
            }
            text("] (\n            interpolation = \"uniform\"\n        )\n        uniform token orientation = \"rightHanded\"\n        point3f[] points = [")
            for (i, t) in kept.enumerated() {
                if i > 0 { buffer.append(44); buffer.append(32) }
                vector(t.0 + shift, places: 6, scale: 1e6)
                buffer.append(44); buffer.append(32)
                vector(t.1 + shift, places: 6, scale: 1e6)
                buffer.append(44); buffer.append(32)
                vector(t.2 + shift, places: 6, scale: 1e6)
                if i % 16_384 == 0 { guard !Task.isCancelled else { throw Failure.cancelled }; try flush() }
            }
            text("]\n        uniform token subdivisionScheme = \"none\"\n    }\n\n")
        }
        text("    def Scope \"Materials\"\n    {\n")
        for (index, group) in groups.enumerated() {
            let material = single ? "Filament" : "Filament\(index + 1)"
            let linear = SIMD3(Self.linear(group.srgb.x), Self.linear(group.srgb.y), Self.linear(group.srgb.z))
            text("        def Material \"\(material)\"\n        {\n")
            text("            token outputs:surface.connect = </Part/Materials/\(material)/Surface.outputs:surface>\n\n")
            text("            def Shader \"Surface\"\n            {\n                uniform token info:id = \"UsdPreviewSurface\"\n")
            text("                color3f inputs:diffuseColor = "); vector(linear, places: 4, scale: 1e4)
            text("\n                float inputs:metallic = 0\n                float inputs:roughness = 0.55\n                token outputs:surface\n")
            text("            }\n        }\n")
        }
        text("    }\n}\n")
        try flush(force: true)
        return groups.reduce(0) { $0 + $1.kept.count }
    }
}
#endif
