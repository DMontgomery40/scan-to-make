import Foundation
import Compression
import simd

/// A 3MF model, read from the open 3MF standard only: the core specification (objects, meshes, components, build items,
/// transforms, units), the materials and properties extension (`basematerials`, `colorgroup`) and the production
/// extension (components kept in other model parts, `p:path`). Never a slicer's own files under `Metadata/`: which part
/// prints on which filament and which objects sit on which plate are the printer MCP's to report (AGENTS.md, "The app
/// staples onto the MCPs"). Nov 10: a 3MF with four objects had no picture, and David couldn't tell what it was.
public struct ThreeMF {
    /// One placed mesh, in the build's frame, in millimetres (Z up, as the file has it).
    public struct Mesh {
        public var name: String?
        public var positions: [SIMD3<Float>]
        public var triangles: [SIMD3<UInt32>]
        /// Each triangle's colour from the file (sRGB, 0...1), or nil where the file gives none.
        public var colours: [SIMD4<Float>?]
    }
    public var meshes: [Mesh]

    /// Every object the build places, with its components, as it sits in the build.
    public static func read(_ url: URL) throws -> ThreeMF {
        try read(url, limits: ThreeMFLimits())
    }

    static func read(_ url: URL, limits: ThreeMFLimits) throws -> ThreeMF {
        let archive = try ZipEntries(url, limits: limits)
        let root = try archive.rootModel()
        var reader = Reader(archive: archive)
        try reader.load(root)
        guard !(reader.parts[root]?.build.isEmpty ?? true) else { throw ThreeMFError.unsupported("build has no items") }
        var meshes: [Mesh] = []
        for item in reader.parts[root]?.build ?? [] {
            try reader.place(part: item.path ?? root, object: item.objectId, transform: threeMFMillimetreTransform(item.transform, unit: reader.parts[root]?.scale ?? 1), depth: 0, into: &meshes)
        }
        guard !meshes.isEmpty else { throw ThreeMFError.unsupported("no supported mesh triangles in the build" + (reader.skipped.isEmpty ? "" : ": " + reader.skipped.joined(separator: "; "))) }
        return ThreeMF(meshes: meshes)
    }
}

/// The entries of a 3MF (a ZIP), read in-process from the central directory and inflated on demand.
final class ZipEntries {
    struct Entry {
        let method: UInt16
        let compressedSize: Int
        let uncompressedSize: Int
        let localHeaderOffset: Int
    }

    let url: URL
    let sizes: [String: Int]
    let limits: ThreeMFLimits
    private let archiveData: Data
    private let entries: [String: Entry]
    private var readBytes = 0

    init(_ url: URL, limits: ThreeMFLimits = ThreeMFLimits()) throws {
        self.url = url
        self.limits = limits
        let data: Data
        do {
            data = try Data(contentsOf: url, options: .mappedIfSafe)
        } catch {
            throw ThreeMFError.unreadable("unzip: cannot open \(url.lastPathComponent)")
        }
        self.archiveData = data

        var sizes: [String: Int] = [:]
        var entries: [String: Entry] = [:]

        try data.withUnsafeBytes { raw in
            let buf = raw.bindMemory(to: UInt8.self)
            let count = buf.count
            guard count >= 22 else { throw ThreeMFError.unreadable("\(url.lastPathComponent) is not a 3MF") }

            // Find End of Central Directory (0x06054b50) scanning backwards.
            let minPos = max(0, count - 22 - 65535)
            var eocdPos = -1
            var pos = count - 22
            while pos >= minPos {
                if buf[pos] == 0x50 && buf[pos + 1] == 0x4b && buf[pos + 2] == 0x05 && buf[pos + 3] == 0x06 {
                    let commentLen = Int(Self.u16(buf, pos + 20))
                    if pos + 22 + commentLen == count {
                        eocdPos = pos
                        break
                    }
                }
                pos -= 1
            }
            guard eocdPos >= 0 else { throw ThreeMFError.unreadable("\(url.lastPathComponent) is not a 3MF") }

            var cdSize = UInt64(Self.u32(buf, eocdPos + 12))
            var cdOffset = UInt64(Self.u32(buf, eocdPos + 16))
            let cdCount16 = Self.u16(buf, eocdPos + 10)

            // Handle ZIP64 End of Central Directory if needed.
            if cdSize == 0xFFFF_FFFF || cdOffset == 0xFFFF_FFFF || cdCount16 == 0xFFFF {
                let locPos = eocdPos - 20
                if locPos >= 0, Self.u32(buf, locPos) == 0x0706_4b50 {
                    let z64Offset = Self.u64(buf, locPos + 8)
                    if z64Offset <= UInt64(count), Int(z64Offset) + 56 <= count,
                       Self.u32(buf, Int(z64Offset)) == 0x0606_4b50 {
                        cdSize = Self.u64(buf, Int(z64Offset) + 40)
                        cdOffset = Self.u64(buf, Int(z64Offset) + 48)
                    }
                }
            }

            guard cdSize <= UInt64(limits.listingBytes) else { throw ThreeMFError.budget("ZIP listing bytes") }
            guard cdOffset <= UInt64(count), cdSize <= UInt64(count) - cdOffset else {
                throw ThreeMFError.unreadable("ZIP directory has an invalid size or entry")
            }

            let cdStart = Int(cdOffset)
            let cdEnd = cdStart + Int(cdSize)
            var cursor = cdStart
            var total = 0

            while cursor < cdEnd {
                guard cursor + 46 <= cdEnd, Self.u32(buf, cursor) == 0x0201_4b50 else {
                    throw ThreeMFError.unreadable("ZIP directory has an invalid size or entry")
                }
                let flags = Self.u16(buf, cursor + 8)
                guard (flags & 1) == 0 else { throw ThreeMFError.unreadable("encrypted ZIP entry") }
                let method = Self.u16(buf, cursor + 10)
                var compSize = UInt64(Self.u32(buf, cursor + 20))
                var uncompSize = UInt64(Self.u32(buf, cursor + 24))
                let nameLen = Int(Self.u16(buf, cursor + 28))
                let extraLen = Int(Self.u16(buf, cursor + 30))
                let commentLen = Int(Self.u16(buf, cursor + 32))
                var localOffset = UInt64(Self.u32(buf, cursor + 42))

                let nextCursor = cursor + 46 + nameLen + extraLen + commentLen
                guard nextCursor <= cdEnd else {
                    throw ThreeMFError.unreadable("ZIP directory has an invalid size or entry")
                }

                // Parse ZIP64 extra field (0x0001) if any 32-bit field is saturated.
                if uncompSize == 0xFFFF_FFFF || compSize == 0xFFFF_FFFF || localOffset == 0xFFFF_FFFF {
                    var ex = cursor + 46 + nameLen
                    let exEnd = ex + extraLen
                    while ex + 4 <= exEnd {
                        let headerId = Self.u16(buf, ex)
                        let fieldSize = Int(Self.u16(buf, ex + 2))
                        ex += 4
                        guard ex + fieldSize <= exEnd else { break }
                        if headerId == 0x0001 {
                            var f = ex
                            let fEnd = ex + fieldSize
                            if uncompSize == 0xFFFF_FFFF, f + 8 <= fEnd { uncompSize = Self.u64(buf, f); f += 8 }
                            if compSize == 0xFFFF_FFFF, f + 8 <= fEnd { compSize = Self.u64(buf, f); f += 8 }
                            if localOffset == 0xFFFF_FFFF, f + 8 <= fEnd { localOffset = Self.u64(buf, f); f += 8 }
                            break
                        }
                        ex += fieldSize
                    }
                }

                let name = String(decoding: UnsafeBufferPointer(rebasing: buf[(cursor + 46)..<(cursor + 46 + nameLen)]), as: UTF8.self)
                guard sizes.count < limits.archiveEntries else { throw ThreeMFError.budget("archive entries") }
                guard sizes[name] == nil else { throw ThreeMFError.unreadable("duplicate ZIP entry \(name)") }
                guard uncompSize <= UInt64(limits.partBytes) else { throw ThreeMFError.budget("part bytes (\(name))") }
                let bytes = Int(uncompSize)
                guard bytes <= limits.totalBytes - total else { throw ThreeMFError.budget("total bytes") }
                guard compSize <= UInt64(count), localOffset <= UInt64(count) else {
                    throw ThreeMFError.unreadable("ZIP directory has an invalid size or entry")
                }

                total += bytes
                sizes[name] = bytes
                entries[name] = Entry(method: method, compressedSize: Int(compSize), uncompressedSize: bytes, localHeaderOffset: Int(localOffset))
                cursor = nextCursor
            }
        }

        guard !sizes.isEmpty else { throw ThreeMFError.unreadable("\(url.lastPathComponent) is not a 3MF") }
        self.sizes = sizes
        self.entries = entries
    }

    /// The model part the package's relationships name as the 3D model (core spec §2.1), else the usual place.
    func rootModel() throws -> String {
        if sizes["_rels/.rels"] != nil {
            let rels = try data("_rels/.rels")
            if let text = String(data: rels, encoding: .utf8),
               let tags = try? NSRegularExpression(pattern: "<Relationship\\b[^>]*>"), let targets = try? NSRegularExpression(pattern: "Target=\"([^\"]+)\"") {
                for match in tags.matches(in: text, range: NSRange(text.startIndex..., in: text)) {
                    guard let range = Range(match.range, in: text) else { continue }
                    let tag = String(text[range])
                    guard tag.contains("/3dmodel\""), let found = targets.firstMatch(in: tag, range: NSRange(tag.startIndex..., in: tag)),
                          let value = Range(found.range(at: 1), in: tag) else { continue }
                    let target = String(tag[value])
                    let path = target.hasPrefix("/") ? String(target.dropFirst()) : target
                    if sizes[path] != nil { return path }
                }
            }
        }
        return "3D/3dmodel.model"
    }

    func data(_ name: String) throws -> Data {
        guard !name.lowercased().hasPrefix("metadata/") else { throw ThreeMFError.unsupported("private metadata is not model geometry") }
        guard let entry = entries[name] else { throw ThreeMFError.unreadable("\(url.lastPathComponent) has no \(name)") }
        guard access(url.path, R_OK) == 0 else { throw ThreeMFError.unreadable("unzip: \(url.lastPathComponent) is no longer accessible") }
        let bytes = entry.uncompressedSize
        guard bytes <= limits.totalBytes - readBytes else { throw ThreeMFError.budget("total inflated bytes") }

        let (dataStart, dataEnd): (Int, Int) = try archiveData.withUnsafeBytes { raw in
            let buf = raw.bindMemory(to: UInt8.self)
            let lo = entry.localHeaderOffset
            guard lo >= 0, lo + 30 <= buf.count, Self.u32(buf, lo) == 0x0403_4b50 else {
                throw ThreeMFError.unreadable("unzip: invalid local header (\(name))")
            }
            let lhNameLen = Int(Self.u16(buf, lo + 26))
            let lhExtraLen = Int(Self.u16(buf, lo + 28))
            let start = lo + 30 + lhNameLen + lhExtraLen
            let end = start + entry.compressedSize
            guard start >= lo + 30, end <= buf.count else {
                throw ThreeMFError.unreadable("unzip: truncated entry (\(name))")
            }
            return (start, end)
        }

        let result: Data
        switch entry.method {
        case 0:
            guard entry.compressedSize <= bytes else { throw ThreeMFError.budget("inflated bytes (\(name))") }
            result = Data(archiveData[dataStart..<dataEnd])
        case 8:
            result = try Self.inflateRaw(archiveData, range: dataStart..<dataEnd, maxBytes: bytes, name: name)
        default:
            throw ThreeMFError.unreadable("unzip: unsupported compression method \(entry.method)")
        }
        readBytes += result.count
        return result
    }

    private static func inflateRaw(_ archive: Data, range: Range<Int>, maxBytes: Int, name: String) throws -> Data {
        if range.isEmpty { return Data() }
        var out = Data()
        out.reserveCapacity(min(maxBytes, max(range.count * 4, 4096)))

        try archive.withUnsafeBytes { raw in
            guard let base = raw.baseAddress?.assumingMemoryBound(to: UInt8.self) else {
                throw ThreeMFError.unreadable("unzip: empty archive buffer")
            }
            let dummy = UnsafeMutablePointer<UInt8>(bitPattern: 1)!
            var stream = compression_stream(dst_ptr: dummy, dst_size: 0, src_ptr: base, src_size: 0, state: nil)
            guard compression_stream_init(&stream, COMPRESSION_STREAM_DECODE, COMPRESSION_ZLIB) == COMPRESSION_STATUS_OK else {
                throw ThreeMFError.unreadable("unzip: failed to initialize decoder")
            }
            defer { compression_stream_destroy(&stream) }
            stream.src_ptr = base.advanced(by: range.lowerBound)
            stream.src_size = range.count

            let chunkSize = 64 * 1024
            let chunk = UnsafeMutablePointer<UInt8>.allocate(capacity: chunkSize)
            defer { chunk.deallocate() }

            while true {
                let remaining = maxBytes - out.count
                let cap = remaining < chunkSize ? remaining + 1 : chunkSize
                stream.dst_ptr = chunk
                stream.dst_size = cap
                let status = compression_stream_process(&stream, Int32(COMPRESSION_STREAM_FINALIZE.rawValue))
                let produced = cap - stream.dst_size
                if produced > remaining {
                    throw ThreeMFError.budget("inflated bytes (\(name))")
                }
                if produced > 0 {
                    out.append(chunk, count: produced)
                }
                if status == COMPRESSION_STATUS_END {
                    break
                }
                if status == COMPRESSION_STATUS_ERROR {
                    throw ThreeMFError.unreadable("unzip: corrupt deflate stream (\(name))")
                }
                if produced == 0 && stream.src_size == 0 {
                    throw ThreeMFError.unreadable("unzip: truncated deflate stream (\(name))")
                }
            }
        }
        return out
    }

    @inline(__always)
    private static func u16(_ buf: UnsafeBufferPointer<UInt8>, _ offset: Int) -> UInt16 {
        UInt16(buf[offset]) | (UInt16(buf[offset + 1]) << 8)
    }

    @inline(__always)
    private static func u32(_ buf: UnsafeBufferPointer<UInt8>, _ offset: Int) -> UInt32 {
        UInt32(buf[offset])
            | (UInt32(buf[offset + 1]) << 8)
            | (UInt32(buf[offset + 2]) << 16)
            | (UInt32(buf[offset + 3]) << 24)
    }

    @inline(__always)
    private static func u64(_ buf: UnsafeBufferPointer<UInt8>, _ offset: Int) -> UInt64 {
        UInt64(u32(buf, offset)) | (UInt64(u32(buf, offset + 4)) << 32)
    }
}

/// A 3MF transform (core spec §3.3): the row-vector 3×4 matrix "m00 m01 m02 m10 … m32", as a 4×4 acting on columns.
func threeMFTransform(_ text: String?) throws -> simd_float4x4 {
    guard let text else { return matrix_identity_float4x4 }
    let v = text.split(whereSeparator: \.isWhitespace).compactMap { Float($0) }
    guard v.count == 12, text.split(whereSeparator: \.isWhitespace).count == 12, v.allSatisfy(\.isFinite) else { throw ThreeMFError.unreadable("malformed transform") }
    return simd_float4x4(rows: [SIMD4(v[0], v[3], v[6], v[9]), SIMD4(v[1], v[4], v[7], v[10]),
                                SIMD4(v[2], v[5], v[8], v[11]), SIMD4(0, 0, 0, 1)])
}

/// Placements act on millimetre geometry. Their linear coefficients are dimensionless; their translation belongs
/// to the part containing the build item/component, including at a boundary to a differently-unitized part.
private func threeMFMillimetreTransform(_ transform: simd_float4x4, unit: Float) -> simd_float4x4 {
    var result = transform
    result.columns.3 = SIMD4(transform.columns.3.x * unit, transform.columns.3.y * unit, transform.columns.3.z * unit, 1)
    return result
}

/// Hex `#RRGGBB` or `#RRGGBBAA` (materials extension) to sRGB 0...1.
func threeMFColour(_ text: String?) -> SIMD4<Float>? {
    guard let text, text.hasPrefix("#") else { return nil }
    let hex = text.dropFirst()
    guard hex.count == 6 || hex.count == 8, let value = UInt64(hex, radix: 16) else { return nil }
    let rgba = hex.count == 6 ? (value << 8) | 0xFF : value
    return SIMD4(Float((rgba >> 24) & 255) / 255, Float((rgba >> 16) & 255) / 255, Float((rgba >> 8) & 255) / 255, Float(rgba & 255) / 255)
}

private struct Reader {
    let archive: ZipEntries
    var parts: [String: Part] = [:]
    var failed: [String: ThreeMFError] = [:]
    var skipped: [String] = []

    mutating func skip(_ reason: String) { if skipped.count < 8 { skipped.append(String(reason.prefix(256))) } }
    let limits: ThreeMFLimits
    var vertices = 0, triangles = 0, colours = 0, placements = 0
    var placed: ThreeMFPlacementBudget

    struct Item { var objectId: String; var transform: simd_float4x4; var path: String? }
    struct Component { var objectId: String; var transform: simd_float4x4; var path: String? }
    struct Object {
        var name: String?
        var pid: String?, pindex: Int?
        var positions: [SIMD3<Float>] = []
        var triangles: [SIMD3<UInt32>] = []
        /// Per-face overrides start only when a face specifies one. An object with a
        /// single material needs no parallel array of identical (pid, p1) pairs.
        var properties: [(String, Int)?] = []
        var components: [Component] = []

        mutating func append(_ triangle: SIMD3<UInt32>, pid: String?, index: Int?) {
            if let group = pid ?? self.pid, let index {
                if properties.isEmpty, !triangles.isEmpty {
                    properties = Array(repeating: nil, count: triangles.count)
                }
                properties.append((group, index))
            } else if !properties.isEmpty {
                properties.append(nil)
            }
            triangles.append(triangle)
        }
    }
    struct Part {
        var scale: Float = 1
        var objects: [String: Object] = [:]
        var colours: [String: [SIMD4<Float>?]] = [:]
        var build: [Item] = []
    }

    init(archive: ZipEntries) {
        self.archive = archive
        limits = archive.limits
        placed = ThreeMFPlacementBudget(limits: archive.limits)
    }

    mutating func load(_ path: String) throws {
        guard parts[path] == nil else { return }
        if let error = failed[path] { throw error }
        do {
            var remaining = limits
            remaining.vertices -= vertices; remaining.triangles -= triangles; remaining.colours -= colours
            let parser = try ModelParser(data: archive.data(path), limits: remaining)
            let parsed = parser.parse()
            vertices += parser.vertices; triangles += parser.triangles; colours += parser.colours
            guard parsed else { throw parser.failure ?? ThreeMFError.unreadable("\(path): XML error") }
            parts[path] = parser.part
        } catch let error as ThreeMFError {
            if case .budget = error { throw error }
            failed[path] = error
            throw error
        }
    }

    mutating func place(part path: String, object id: String, transform: simd_float4x4, depth: Int, into meshes: inout [ThreeMF.Mesh]) throws {
        guard depth < limits.depth else { throw ThreeMFError.budget("component depth") }
        guard placements < limits.placements else { throw ThreeMFError.budget("component placements") }
        placements += 1
        let clean = path.hasPrefix("/") ? String(path.dropFirst()) : path
        do { try load(clean) }
        catch let error as ThreeMFError {
            if case .unreadable = error { skip(error.description); return }
            throw error
        }
        guard let part = parts[clean], let object = part.objects[id] else { skip("missing object \(id) in \(clean)"); return }
        // Millimetres in the build's frame: the part's unit, then the placement.
        let scale = simd_float4x4(diagonal: SIMD4(part.scale, part.scale, part.scale, 1))
        if !object.positions.isEmpty && object.triangles.isEmpty {
            throw ThreeMFError.unsupported("object \(id) has no supported mesh triangles")
        }
        if !object.positions.isEmpty {
            try placed.consume(vertices: object.positions.count, triangles: object.triangles.count)
            let m = transform * scale
            let positions: [SIMD3<Float>]
            if simd_equal(m, matrix_identity_float4x4) {
                positions = object.positions // already checked for finiteness while parsing
            } else {
                positions = try object.positions.map { p in
                    let q = m * SIMD4(p, 1)
                    guard q.x.isFinite, q.y.isFinite, q.z.isFinite else { throw ThreeMFError.unsupported("non-finite placed geometry") }
                    return SIMD3(q.x, q.y, q.z)
                }
            }
            let fallback = object.pid.flatMap { pid in object.pindex.flatMap { part.colours[pid]?[safe: $0] ?? nil } }
            let colours = object.properties.isEmpty ? Array(repeating: fallback, count: object.triangles.count) : object.properties.map { property -> SIMD4<Float>? in
                guard let (pid, index) = property else { return fallback }
                return part.colours[pid]?[safe: index] ?? fallback
            }
            meshes.append(ThreeMF.Mesh(name: object.name, positions: positions, triangles: object.triangles, colours: colours))
        }
        for component in object.components {
            try place(part: component.path ?? clean, object: component.objectId, transform: transform * threeMFMillimetreTransform(component.transform, unit: part.scale), depth: depth + 1, into: &meshes)
        }
    }
}


/// One model part's XML, streamed directly over UTF-8 bytes with zero per-vertex/triangle heap allocations.
private final class ModelParser {
    private let data: Data
    var part = Reader.Part()
    var failure: ThreeMFError?
    var vertices = 0, triangles = 0, colours = 0
    private let limits: ThreeMFLimits
    private var xmlDepth = 0
    private var currentObjectId: String?
    private var currentObject = Reader.Object()
    private var group: (id: String, colours: [SIMD4<Float>?])?
    private var inBuild = false

    private enum ElementKind {
        case model, object, vertex, triangle, component, basematerials, colorgroup, base, color, build, item, other
    }

    init(data: Data, limits: ThreeMFLimits) throws {
        guard Self.isValidUTF8WithoutNUL(data) else { throw ThreeMFError.unreadable("model XML must be UTF-8") }
        guard data.range(of: Data("<!DOCTYPE".utf8)) == nil else { throw ThreeMFError.unsupported("DTD content is not allowed") }
        self.data = data
        self.limits = limits
    }

    func parse() -> Bool {
        data.withUnsafeBytes { raw in
            let buf = raw.bindMemory(to: UInt8.self)
            parseBuffer(buf)
        }
        return failure == nil
    }

    private func fail(_ error: ThreeMFError) {
        if failure == nil { failure = error }
    }

    private func parseBuffer(_ buf: UnsafeBufferPointer<UInt8>) {
        let n = buf.count
        guard let baseAddr = buf.baseAddress else {
            fail(.unreadable("empty model XML"))
            return
        }
        var i = 0
        // Skip optional UTF-8 BOM.
        if n >= 3 && buf[0] == 0xEF && buf[1] == 0xBB && buf[2] == 0xBF { i = 3 }

        var tagStack: [(start: Int, len: Int)] = []
        tagStack.reserveCapacity(16)
        var sawRoot = false

        while i < n && failure == nil {
            // Fast SIMD scan to next '<' (0x3C).
            guard let ltPtr = memchr(baseAddr.advanced(by: i), 0x3C, n - i) else { break }
            i = baseAddr.distance(to: ltPtr.assumingMemoryBound(to: UInt8.self)) + 1
            guard i < n else { fail(.unreadable("unexpected end of XML")); return }

            let b = buf[i]
            if b == 0x3F { // '?' processing instruction <?...?>
                i += 1
                var closed = false
                while i + 1 < n {
                    if buf[i] == 0x3F && buf[i + 1] == 0x3E { i += 2; closed = true; break }
                    i += 1
                }
                if !closed { fail(.unreadable("unterminated processing instruction")); return }
                continue
            }
            if b == 0x21 { // '!' comment or CDATA
                if i + 3 < n && buf[i + 1] == 0x2D && buf[i + 2] == 0x2D { // <!--
                    i += 3
                    var closed = false
                    while i + 2 < n {
                        if buf[i] == 0x2D && buf[i + 1] == 0x2D && buf[i + 2] == 0x3E { i += 3; closed = true; break }
                        i += 1
                    }
                    if !closed { fail(.unreadable("unterminated comment")); return }
                    continue
                }
                if i + 8 < n && Self.matches(buf, i + 1, "[CDATA[") {
                    i += 8
                    var closed = false
                    while i + 2 < n {
                        if buf[i] == 0x5D && buf[i + 1] == 0x5D && buf[i + 2] == 0x3E { i += 3; closed = true; break }
                        i += 1
                    }
                    if !closed { fail(.unreadable("unterminated CDATA")); return }
                    continue
                }
                fail(.unreadable("unsupported XML declaration"))
                return
            }
            if b == 0x2F { // '/' end tag </name>
                i += 1
                let nameStart = i
                while i < n && !Self.isWhitespace(buf[i]) && buf[i] != 0x3E { i += 1 }
                let nameLen = i - nameStart
                while i < n && Self.isWhitespace(buf[i]) { i += 1 }
                guard i < n && buf[i] == 0x3E && nameLen > 0 else {
                    fail(.unreadable("malformed closing tag"))
                    return
                }
                i += 1
                guard let open = tagStack.popLast(), open.len == nameLen,
                      memcmp(baseAddr.advanced(by: open.start), baseAddr.advanced(by: nameStart), nameLen) == 0 else {
                    fail(.unreadable("mismatched closing tag"))
                    return
                }
                xmlDepth -= 1
                let (localStart, localEnd) = Self.localSlice(buf, nameStart, nameStart + nameLen)
                handleEnd(classify(buf, localStart, localEnd))
                continue
            }

            // Start tag <name ...> or <name .../>
            let nameStart = i
            while i < n && !Self.isWhitespace(buf[i]) && buf[i] != 0x2F && buf[i] != 0x3E { i += 1 }
            let nameLen = i - nameStart
            guard nameLen > 0 else { fail(.unreadable("empty tag name")); return }
            guard xmlDepth < limits.xmlDepth else { fail(.budget("XML depth")); return }
            sawRoot = true

            let (localStart, localEnd) = Self.localSlice(buf, nameStart, nameStart + nameLen)
            let kind = classify(buf, localStart, localEnd)

            // Parse attributes for this start tag.
            var selfClosing = false
            switch kind {
            case .vertex:
                var x: Float?, y: Float?, z: Float?
                guard parseAttributes(buf, i: &i, selfClosing: &selfClosing, onAttribute: { kStart, kEnd, vStart, vEnd in
                    let kLen = kEnd - kStart
                    if kLen == 1 {
                        switch buf[kStart] {
                        case 0x78: x = Self.parseFloat(buf, vStart, vEnd) // 'x'
                        case 0x79: y = Self.parseFloat(buf, vStart, vEnd) // 'y'
                        case 0x7A: z = Self.parseFloat(buf, vStart, vEnd) // 'z'
                        default: break
                        }
                    }
                }) else { return }
                xmlDepth += 1
                if currentObjectId != nil, let x, let y, let z {
                    guard x.isFinite && y.isFinite && z.isFinite else { fail(.unreadable("non-finite vertex")); return }
                    guard vertices < limits.vertices else { fail(.budget("parsed vertices")); return }
                    vertices += 1
                    currentObject.positions.append(SIMD3(x, y, z))
                }

            case .triangle:
                var v1: UInt32?, v2: UInt32?, v3: UInt32?
                var pid: String?
                var p1: Int?
                guard parseAttributes(buf, i: &i, selfClosing: &selfClosing, onAttribute: { kStart, kEnd, vStart, vEnd in
                    let kLen = kEnd - kStart
                    if kLen == 2 {
                        let c0 = buf[kStart], c1 = buf[kStart + 1]
                        if c0 == 0x76 { // 'v'
                            if c1 == 0x31 { v1 = Self.parseUInt32(buf, vStart, vEnd) }
                            else if c1 == 0x32 { v2 = Self.parseUInt32(buf, vStart, vEnd) }
                            else if c1 == 0x33 { v3 = Self.parseUInt32(buf, vStart, vEnd) }
                        } else if c0 == 0x70 && c1 == 0x31 { // "p1"
                            p1 = Self.parseInt(buf, vStart, vEnd)
                        }
                    } else if kLen == 3 && buf[kStart] == 0x70 && buf[kStart + 1] == 0x69 && buf[kStart + 2] == 0x64 { // "pid"
                        pid = Self.decodeString(buf, vStart, vEnd)
                    }
                }) else { return }
                xmlDepth += 1
                if currentObjectId != nil, let a = v1, let b = v2, let c = v3 {
                    guard triangles < limits.triangles else { fail(.budget("parsed triangles")); return }
                    triangles += 1
                    let count = currentObject.positions.count
                    if Int(a) < count && Int(b) < count && Int(c) < count {
                        currentObject.append(SIMD3(a, b, c), pid: pid, index: p1)
                    }
                }

            case .other:
                guard parseAttributes(buf, i: &i, selfClosing: &selfClosing, onAttribute: { _, _, _, _ in }) else { return }
                xmlDepth += 1

            case .model:
                var unit: String?
                guard parseAttributes(buf, i: &i, selfClosing: &selfClosing, onAttribute: { kStart, kEnd, vStart, vEnd in
                    if kEnd - kStart == 4 && Self.matches(buf, kStart, "unit") {
                        unit = Self.decodeString(buf, vStart, vEnd)
                    }
                }) else { return }
                xmlDepth += 1
                let u = unit ?? "millimeter"
                let scale: Float
                switch u {
                case "micron": scale = 0.001
                case "millimeter": scale = 1
                case "centimeter": scale = 10
                case "inch": scale = 25.4
                case "foot": scale = 304.8
                case "meter": scale = 1000
                default: fail(.unsupported("unknown unit \(u)")); return
                }
                part.scale = scale

            case .object:
                var id: String?, name: String?, pid: String?, pindex: Int?
                guard parseAttributes(buf, i: &i, selfClosing: &selfClosing, onAttribute: { kStart, kEnd, vStart, vEnd in
                    let kLen = kEnd - kStart
                    if kLen == 2 && Self.matches(buf, kStart, "id") { id = Self.decodeString(buf, vStart, vEnd) }
                    else if kLen == 4 && Self.matches(buf, kStart, "name") { name = Self.decodeString(buf, vStart, vEnd) }
                    else if kLen == 3 && Self.matches(buf, kStart, "pid") { pid = Self.decodeString(buf, vStart, vEnd) }
                    else if kLen == 6 && Self.matches(buf, kStart, "pindex") { pindex = Self.parseInt(buf, vStart, vEnd) }
                }) else { return }
                xmlDepth += 1
                if let id {
                    var value = Reader.Object()
                    value.name = name
                    value.pid = pid
                    value.pindex = pindex
                    currentObjectId = id
                    currentObject = value
                }

            case .component:
                var objectId: String?, transformText: String?, path: String?
                guard parseAttributes(buf, i: &i, selfClosing: &selfClosing, onAttribute: { kStart, kEnd, vStart, vEnd in
                    let kLen = kEnd - kStart
                    if kLen == 8 && Self.matches(buf, kStart, "objectid") {
                        objectId = Self.decodeString(buf, vStart, vEnd)
                    } else if kLen == 9 && Self.matches(buf, kStart, "transform") {
                        transformText = Self.decodeString(buf, vStart, vEnd)
                    } else if path == nil && kLen > 5 {
                        let (ls, le) = Self.localSlice(buf, kStart, kEnd)
                        if ls > kStart && le - ls == 4 && Self.matches(buf, ls, "path") {
                            path = Self.decodeString(buf, vStart, vEnd)
                        }
                    }
                }) else { return }
                xmlDepth += 1
                if currentObjectId != nil, let objectId {
                    guard let transform = try? threeMFTransform(transformText) else { fail(.unreadable("malformed component transform")); return }
                    currentObject.components.append(.init(objectId: objectId, transform: transform, path: path))
                }

            case .basematerials, .colorgroup:
                var id: String?
                guard parseAttributes(buf, i: &i, selfClosing: &selfClosing, onAttribute: { kStart, kEnd, vStart, vEnd in
                    if kEnd - kStart == 2 && Self.matches(buf, kStart, "id") {
                        id = Self.decodeString(buf, vStart, vEnd)
                    }
                }) else { return }
                xmlDepth += 1
                if let id { group = (id, []) }

            case .base:
                var displayColor: String?
                guard parseAttributes(buf, i: &i, selfClosing: &selfClosing, onAttribute: { kStart, kEnd, vStart, vEnd in
                    if kEnd - kStart == 12 && Self.matches(buf, kStart, "displaycolor") {
                        displayColor = Self.decodeString(buf, vStart, vEnd)
                    }
                }) else { return }
                xmlDepth += 1
                guard colours < limits.colours else { fail(.budget("colours")); return }
                colours += 1
                group?.colours.append(threeMFColour(displayColor))

            case .color:
                var color: String?
                guard parseAttributes(buf, i: &i, selfClosing: &selfClosing, onAttribute: { kStart, kEnd, vStart, vEnd in
                    if kEnd - kStart == 5 && Self.matches(buf, kStart, "color") {
                        color = Self.decodeString(buf, vStart, vEnd)
                    }
                }) else { return }
                xmlDepth += 1
                guard colours < limits.colours else { fail(.budget("colours")); return }
                colours += 1
                group?.colours.append(threeMFColour(color))

            case .build:
                guard parseAttributes(buf, i: &i, selfClosing: &selfClosing, onAttribute: { _, _, _, _ in }) else { return }
                xmlDepth += 1
                inBuild = true

            case .item:
                var objectId: String?, transformText: String?, path: String?
                guard parseAttributes(buf, i: &i, selfClosing: &selfClosing, onAttribute: { kStart, kEnd, vStart, vEnd in
                    let kLen = kEnd - kStart
                    if kLen == 8 && Self.matches(buf, kStart, "objectid") {
                        objectId = Self.decodeString(buf, vStart, vEnd)
                    } else if kLen == 9 && Self.matches(buf, kStart, "transform") {
                        transformText = Self.decodeString(buf, vStart, vEnd)
                    } else if path == nil && kLen > 5 {
                        let (ls, le) = Self.localSlice(buf, kStart, kEnd)
                        if ls > kStart && le - ls == 4 && Self.matches(buf, ls, "path") {
                            path = Self.decodeString(buf, vStart, vEnd)
                        }
                    }
                }) else { return }
                xmlDepth += 1
                if inBuild, let objectId {
                    guard let transform = try? threeMFTransform(transformText) else { fail(.unreadable("malformed build transform")); return }
                    part.build.append(.init(objectId: objectId, transform: transform, path: path))
                }
            }

            if selfClosing {
                xmlDepth -= 1
                if failure == nil { handleEnd(kind) }
            } else {
                tagStack.append((nameStart, nameLen))
            }
        }

        if failure == nil && (!sawRoot || !tagStack.isEmpty) {
            fail(.unreadable("unclosed XML element"))
        }
    }

    @inline(__always)
    private func handleEnd(_ kind: ElementKind) {
        switch kind {
        case .object:
            if let id = currentObjectId {
                part.objects[id] = currentObject
                currentObjectId = nil
                currentObject = Reader.Object()
            }
        case .basematerials, .colorgroup:
            if let group { part.colours[group.id] = group.colours }
            group = nil
        case .build:
            inBuild = false
        default:
            break
        }
    }

    @inline(__always)
    private func parseAttributes(_ buf: UnsafeBufferPointer<UInt8>, i: inout Int, selfClosing: inout Bool,
                                 onAttribute: (Int, Int, Int, Int) -> Void) -> Bool {
        let n = buf.count
        while i < n {
            while i < n && Self.isWhitespace(buf[i]) { i += 1 }
            guard i < n else { fail(.unreadable("unterminated start tag")); return false }
            let b = buf[i]
            if b == 0x3E { // '>'
                i += 1
                selfClosing = false
                return true
            }
            if b == 0x2F { // '/'
                guard i + 1 < n && buf[i + 1] == 0x3E else { fail(.unreadable("malformed self-closing tag")); return false }
                i += 2
                selfClosing = true
                return true
            }
            let kStart = i
            while i < n && !Self.isWhitespace(buf[i]) && buf[i] != 0x3D && buf[i] != 0x3E && buf[i] != 0x2F { i += 1 }
            let kEnd = i
            guard kEnd > kStart else { fail(.unreadable("malformed attribute")); return false }
            while i < n && Self.isWhitespace(buf[i]) { i += 1 }
            guard i < n && buf[i] == 0x3D else { fail(.unreadable("expected '=' in attribute")); return false }
            i += 1
            while i < n && Self.isWhitespace(buf[i]) { i += 1 }
            guard i < n && (buf[i] == 0x22 || buf[i] == 0x27) else { fail(.unreadable("expected quote in attribute")); return false }
            let quote = buf[i]
            i += 1
            let vStart = i
            while i < n && buf[i] != quote { i += 1 }
            guard i < n else { fail(.unreadable("unterminated attribute value")); return false }
            let vEnd = i
            i += 1
            onAttribute(kStart, kEnd, vStart, vEnd)
        }
        fail(.unreadable("unterminated start tag"))
        return false
    }

    @inline(__always)
    private func classify(_ buf: UnsafeBufferPointer<UInt8>, _ start: Int, _ end: Int) -> ElementKind {
        switch end - start {
        case 4:
            if Self.matches(buf, start, "item") { return .item }
            if Self.matches(buf, start, "base") { return .base }
        case 5:
            if Self.matches(buf, start, "model") { return .model }
            if Self.matches(buf, start, "build") { return .build }
            if Self.matches(buf, start, "color") { return .color }
        case 6:
            if Self.matches(buf, start, "vertex") { return .vertex }
            if Self.matches(buf, start, "object") { return .object }
        case 8:
            if Self.matches(buf, start, "triangle") { return .triangle }
        case 9:
            if Self.matches(buf, start, "component") { return .component }
        case 10:
            if Self.matches(buf, start, "colorgroup") { return .colorgroup }
        case 13:
            if Self.matches(buf, start, "basematerials") { return .basematerials }
        default:
            break
        }
        return .other
    }

    @inline(__always)
    private static func isWhitespace(_ b: UInt8) -> Bool {
        b == 0x20 || b == 0x09 || b == 0x0A || b == 0x0D
    }

    @inline(__always)
    private static func localSlice(_ buf: UnsafeBufferPointer<UInt8>, _ start: Int, _ end: Int) -> (Int, Int) {
        var j = end - 1
        while j >= start {
            if buf[j] == 0x3A { return (j + 1, end) } // ':'
            j -= 1
        }
        return (start, end)
    }

    @inline(__always)
    private static func matches(_ buf: UnsafeBufferPointer<UInt8>, _ offset: Int, _ ascii: StaticString) -> Bool {
        let len = ascii.utf8CodeUnitCount
        guard offset + len <= buf.count else { return false }
        return ascii.withUTF8Buffer { lit in
            for k in 0..<len {
                if buf[offset + k] != lit[k] { return false }
            }
            return true
        }
    }

    @inline(__always)
    private static func containsAmpersand(_ buf: UnsafeBufferPointer<UInt8>, _ start: Int, _ end: Int) -> Bool {
        var i = start
        while i < end {
            if buf[i] == 0x26 { return true }
            i += 1
        }
        return false
    }

    private static func decodeString(_ buf: UnsafeBufferPointer<UInt8>, _ start: Int, _ end: Int) -> String {
        let raw = String(decoding: UnsafeBufferPointer(rebasing: buf[start..<end]), as: UTF8.self)
        guard containsAmpersand(buf, start, end) else { return raw }
        var out = ""
        out.reserveCapacity(raw.utf8.count)
        var idx = raw.startIndex
        while idx < raw.endIndex {
            if raw[idx] == "&", let semi = raw[idx...].firstIndex(of: ";") {
                let entity = raw[raw.index(after: idx)..<semi]
                if entity == "amp" { out.append("&"); idx = raw.index(after: semi); continue }
                if entity == "lt" { out.append("<"); idx = raw.index(after: semi); continue }
                if entity == "gt" { out.append(">"); idx = raw.index(after: semi); continue }
                if entity == "quot" { out.append("\""); idx = raw.index(after: semi); continue }
                if entity == "apos" { out.append("'"); idx = raw.index(after: semi); continue }
                if entity.hasPrefix("#") {
                    let num = entity.dropFirst()
                    let code: UInt32? = num.hasPrefix("x") || num.hasPrefix("X")
                        ? UInt32(num.dropFirst(), radix: 16)
                        : UInt32(num, radix: 10)
                    if let code, let scalar = UnicodeScalar(code) {
                        out.append(Character(scalar))
                        idx = raw.index(after: semi)
                        continue
                    }
                }
            }
            out.append(raw[idx])
            idx = raw.index(after: idx)
        }
        return out
    }

    private static let pow10: [Double] = [
        1e0, 1e1, 1e2, 1e3, 1e4, 1e5, 1e6, 1e7, 1e8, 1e9, 1e10, 1e11,
        1e12, 1e13, 1e14, 1e15, 1e16, 1e17, 1e18, 1e19, 1e20, 1e21, 1e22
    ]

    @inline(__always)
    private static func parseFloat(_ buf: UnsafeBufferPointer<UInt8>, _ start: Int, _ end: Int) -> Float? {
        guard start < end else { return nil }
        if containsAmpersand(buf, start, end) { return Float(decodeString(buf, start, end)) }
        var i = start
        var negative = false
        let first = buf[i]
        if first == 0x2D { negative = true; i += 1 }      // '-'
        else if first == 0x2B { i += 1 }                  // '+'
        guard i < end else { return nil }

        var mantissa: UInt64 = 0
        var digits = 0
        var sigDigits = 0
        var fracDigits = 0
        var seenDot = false

        while i < end {
            let c = buf[i]
            if c >= 0x30 && c <= 0x39 {
                let d = UInt64(c - 0x30)
                digits += 1
                if mantissa != 0 || d != 0 {
                    sigDigits += 1
                    if sigDigits <= 15 {
                        mantissa = mantissa &* 10 &+ d
                        if seenDot { fracDigits += 1 }
                    } else {
                        return Float(String(decoding: UnsafeBufferPointer(rebasing: buf[start..<end]), as: UTF8.self))
                    }
                } else if seenDot {
                    fracDigits += 1
                }
                i += 1
            } else if c == 0x2E && !seenDot { // '.'
                seenDot = true
                i += 1
            } else {
                break
            }
        }
        if digits == 0 {
            return Float(String(decoding: UnsafeBufferPointer(rebasing: buf[start..<end]), as: UTF8.self))
        }
        var exp = -fracDigits
        if i < end && (buf[i] == 0x65 || buf[i] == 0x45) { // 'e' / 'E'
            i += 1
            var expNeg = false
            if i < end && buf[i] == 0x2D { expNeg = true; i += 1 }
            else if i < end && buf[i] == 0x2B { i += 1 }
            var expVal = 0
            var expDigits = 0
            while i < end && buf[i] >= 0x30 && buf[i] <= 0x39 {
                if expVal < 10000 { expVal = expVal * 10 + Int(buf[i] - 0x30) }
                expDigits += 1
                i += 1
            }
            guard expDigits > 0 else { return nil }
            exp += expNeg ? -expVal : expVal
        }
        guard i == end else {
            return Float(String(decoding: UnsafeBufferPointer(rebasing: buf[start..<end]), as: UTF8.self))
        }
        if mantissa == 0 { return negative ? -0.0 : 0.0 }
        if exp >= -22 && exp <= 22 {
            let scaled = exp >= 0 ? Double(mantissa) * pow10[exp] : Double(mantissa) / pow10[-exp]
            return Float(negative ? -scaled : scaled)
        }
        return Float(String(decoding: UnsafeBufferPointer(rebasing: buf[start..<end]), as: UTF8.self))
    }

    @inline(__always)
    private static func parseUInt32(_ buf: UnsafeBufferPointer<UInt8>, _ start: Int, _ end: Int) -> UInt32? {
        guard start < end else { return nil }
        if containsAmpersand(buf, start, end) { return UInt32(decodeString(buf, start, end)) }
        var val: UInt32 = 0
        var i = start
        while i < end {
            let c = buf[i]
            guard c >= 0x30 && c <= 0x39 else { return nil }
            let d = UInt32(c - 0x30)
            guard val <= (UInt32.max - d) / 10 else { return nil }
            val = val * 10 + d
            i += 1
        }
        return val
    }

    @inline(__always)
    private static func parseInt(_ buf: UnsafeBufferPointer<UInt8>, _ start: Int, _ end: Int) -> Int? {
        guard start < end else { return nil }
        if containsAmpersand(buf, start, end) { return Int(decodeString(buf, start, end)) }
        var i = start
        var negative = false
        if buf[i] == 0x2D { negative = true; i += 1 }
        else if buf[i] == 0x2B { i += 1 }
        guard i < end else { return nil }
        var val = 0
        while i < end {
            let c = buf[i]
            guard c >= 0x30 && c <= 0x39 else { return nil }
            let d = Int(c - 0x30)
            let (mul, overflow1) = val.multipliedReportingOverflow(by: 10)
            let (next, overflow2) = negative ? mul.subtractingReportingOverflow(d) : mul.addingReportingOverflow(d)
            guard !overflow1 && !overflow2 else { return nil }
            val = next
            i += 1
        }
        return val
    }

    private static func isValidUTF8WithoutNUL(_ data: Data) -> Bool {
        data.withUnsafeBytes { raw in
            let buf = raw.bindMemory(to: UInt8.self)
            let n = buf.count
            var i = 0
            while i < n {
                let b = buf[i]
                if b < 0x80 {
                    if b == 0 { return false }
                    i += 1
                } else if b >= 0xC2 && b <= 0xDF {
                    guard i + 1 < n && (buf[i + 1] & 0xC0) == 0x80 else { return false }
                    i += 2
                } else if b == 0xE0 {
                    guard i + 2 < n && buf[i + 1] >= 0xA0 && buf[i + 1] <= 0xBF && (buf[i + 2] & 0xC0) == 0x80 else { return false }
                    i += 3
                } else if b == 0xED {
                    guard i + 2 < n && buf[i + 1] >= 0x80 && buf[i + 1] <= 0x9F && (buf[i + 2] & 0xC0) == 0x80 else { return false }
                    i += 3
                } else if (b >= 0xE1 && b <= 0xEC) || (b >= 0xEE && b <= 0xEF) {
                    guard i + 2 < n && (buf[i + 1] & 0xC0) == 0x80 && (buf[i + 2] & 0xC0) == 0x80 else { return false }
                    i += 3
                } else if b == 0xF0 {
                    guard i + 3 < n && buf[i + 1] >= 0x90 && buf[i + 1] <= 0xBF && (buf[i + 2] & 0xC0) == 0x80 && (buf[i + 3] & 0xC0) == 0x80 else { return false }
                    i += 4
                } else if b >= 0xF1 && b <= 0xF3 {
                    guard i + 3 < n && (buf[i + 1] & 0xC0) == 0x80 && (buf[i + 2] & 0xC0) == 0x80 && (buf[i + 3] & 0xC0) == 0x80 else { return false }
                    i += 4
                } else if b == 0xF4 {
                    guard i + 3 < n && buf[i + 1] >= 0x80 && buf[i + 1] <= 0x8F && (buf[i + 2] & 0xC0) == 0x80 && (buf[i + 3] & 0xC0) == 0x80 else { return false }
                    i += 4
                } else {
                    return false
                }
            }
            return true
        }
    }
}

extension Array {
    subscript(safe index: Int) -> Element? { indices.contains(index) ? self[index] : nil }
}
