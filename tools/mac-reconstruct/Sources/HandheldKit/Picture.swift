import Foundation
import AppKit
import CoreImage
import Metal
import ModelIO
import SceneKit
import SceneKit.ModelIO
import Vision

/// A project's picture: the object alone on the apps' dark stage, the way the mockups draw it. Drawn once on the Mac
/// so every client, notification and Live Activity shows the same picture.
public struct PictureSpec {
    /// A model: a project STL (millimetres, Z up) or a scan (USDZ, Y up, its own textures).
    public var model: URL?
    public var zUp = false
    /// The spool a one-colour STL prints in; nil draws the stage's neutral material.
    public var tint: NSColor?
    /// A scan placed in the model at each seat (row-major 4×4, the part's millimetre frame; docs/protocols/seats.md).
    public var object: URL?
    public var seats: [[Double]] = []
    /// A photo, when there is no model yet: its subject cut out of the room by Vision, alone on the stage.
    public var photo: URL?
    /// #691: a multi-part design drawn part by part, each STL (millimetres, Z up, all in the 3MF's build frame, so they line
    /// up) in its own colour (nil: neutral), in place of `model`.
    public var parts: [(url: URL, tint: NSColor?)] = []
    public var pixels = 900
    public init() {}
}

/// The stage the apps draw: a vertical gradient (top 0.13/0.14/0.17 to 0.05/0.05/0.07) with a soft light below centre;
/// the same dark backdrop for every filament colour.
func stage(_ size: Int) -> CGContext? {
    guard let context = CGContext(data: nil, width: size, height: size, bitsPerComponent: 8, bytesPerRow: 0,
                                  space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return nil }
    let space = CGColorSpace(name: CGColorSpace.sRGB)!
    let top = CGColor(red: 0.13, green: 0.14, blue: 0.17, alpha: 1)
    let bottom = CGColor(red: 0.05, green: 0.05, blue: 0.07, alpha: 1)
    let linear = CGGradient(colorsSpace: space, colors: [top, bottom] as CFArray, locations: [0, 1])!
    context.drawLinearGradient(linear, start: CGPoint(x: 0, y: size), end: CGPoint(x: 0, y: 0), options: [])
    let glow = CGGradient(colorsSpace: space, colors: [CGColor(gray: 1, alpha: 0.10), CGColor(gray: 1, alpha: 0)] as CFArray, locations: [0, 1])!
    let centre = CGPoint(x: Double(size) * 0.5, y: Double(size) * 0.38)
    context.drawRadialGradient(glow, startCenter: centre, startRadius: 4, endCenter: centre, endRadius: Double(size) * 0.55, options: [])
    return context
}

private func neutral() -> NSColor { NSColor(red: 0.58, green: 0.58, blue: 0.60, alpha: 1) }

/// Allocate all sources on the same Metal device as the picture renderer.
struct PictureBuffers {
    let facing = PictureFacing()
    let device = MTLCreateSystemDefaultDevice()

    func make(_ length: Int) throws -> MTLBuffer {
        guard let device, length > 0, length <= device.maxBufferLength,
              let buffer = device.makeBuffer(length: length, options: .storageModeShared) else {
            throw HandheldError.io("couldn't allocate the picture mesh")
        }
        return buffer
    }
}

/// A 3MF's objects as they sit in its build (millimetres, Z up), each triangle in the colour the file gives it (the 3MF
/// materials extension), else the spool's colour or neutral. Flat-shaded, as a printed part's facets read.
func threeMFNode(_ model: ThreeMF, tint: NSColor?, limits: ThreeMFLimits = ThreeMFLimits(),
                 buffers: PictureBuffers = PictureBuffers()) throws -> SCNNode {
    // Refuse the entire scene before allocating any expanded geometry or SceneKit-owned copies.
    var budget = ThreeMFPlacementBudget(limits: limits)
    var materials = 0
    for mesh in model.meshes {
        try budget.consume(vertices: mesh.positions.count, triangles: mesh.triangles.count)
        var colours = Set<SIMD4<Float>?>()
        for (index, colour) in mesh.colours.enumerated() where index == 0 || colour != mesh.colours[index - 1] {
            colours.insert(colour)
            guard colours.count <= limits.materials - materials else { throw ThreeMFError.budget("rendered materials") }
        }
        if mesh.colours.count < mesh.triangles.count { colours.insert(nil) }
        let count = max(1, colours.count)
        guard count <= limits.materials - materials else { throw ThreeMFError.budget("rendered materials") }
        materials += count
    }
    let holder = SCNNode()
    for mesh in model.meshes where !mesh.triangles.isEmpty {
        let node = try flatNode(name: mesh.name, count: mesh.triangles.count, tint: tint, buffers: buffers) { i in
            let t = mesh.triangles[i]
            guard Int(t.x) < mesh.positions.count, Int(t.y) < mesh.positions.count, Int(t.z) < mesh.positions.count else { return nil }
            return (mesh.positions[Int(t.x)], mesh.positions[Int(t.y)], mesh.positions[Int(t.z)], mesh.colours[safe: i] ?? nil, nil)
        }
        holder.addChildNode(node)
    }
    return holder
}

private typealias Facet = (SIMD3<Float>, SIMD3<Float>, SIMD3<Float>, SIMD4<Float>?, SIMD3<Float>?)

/// Write position and face normal straight into one interleaved Float buffer. The input order
/// fixes both winding and first appearance of each colour, including the nil (spool) material.
private func flatNode(name: String?, count: Int, tint: NSColor?, buffers: PictureBuffers,
                      facet: (Int) -> Facet?) throws -> SCNNode {
    let stride = 6 * MemoryLayout<Float>.stride
    // Giving the same Data to two sources uploads it twice. Both attributes must share
    // the actual Metal allocation. SceneKit also needs explicit bounds for buffer-backed sources.
    let length = count * 3 * stride
    let buffer = try buffers.make(length)
    var low = SIMD3<Float>(repeating: .infinity), high = SIMD3<Float>(repeating: -.infinity)
    var groups: [SIMD4<Float>?: Int] = [:]
    var colours: [SIMD4<Float>?] = []
    var indices: [[UInt32]] = []
    var corners = 0
    let vertices = buffer.contents().bindMemory(to: Float.self, capacity: length / MemoryLayout<Float>.stride)
    var group = 0
    for i in 0..<count {
        guard let (a, b, c, colour, authored) = facet(i) else { continue }
        let normal = authored ?? simd_normalize(simd_cross(b - a, c - a))
        let face = (normal.x.isFinite && normal.y.isFinite && normal.z.isFinite) ? normal : SIMD3<Float>(0, 0, 1)
        if colours.isEmpty {
            colours.append(colour)
        } else if colour != colours[group] {
            if indices.isEmpty {
                // Allocate per-colour indices only once a second material actually occurs.
                groups[colours[0]] = 0
                indices = [Array(0..<UInt32(corners))]
            }
            if let found = groups[colour] {
                group = found
            } else {
                group = colours.count
                groups[colour] = group
                colours.append(colour)
                indices.append([])
            }
        }
        if !indices.isEmpty {
            let base = UInt32(corners)
            indices[group].append(base)
            indices[group].append(base + 1)
            indices[group].append(base + 2)
        }
        for k in 0..<3 {
            let p = k == 0 ? a : k == 1 ? b : c
            guard p.x.isFinite, p.y.isFinite, p.z.isFinite else {
                throw HandheldError.io("non-finite picture vertex")
            }
            low = simd_min(low, p); high = simd_max(high, p)
            let v = corners * 6
            vertices[v] = p.x; vertices[v + 1] = p.y; vertices[v + 2] = p.z
            vertices[v + 3] = face.x; vertices[v + 4] = face.y; vertices[v + 5] = face.z
            corners += 1
        }
    }
    guard corners > 0 else { throw HandheldError.io("no valid picture triangles") }
    buffers.facing.observe(buffer, corners: corners)
    func source(_ semantic: SCNGeometrySource.Semantic, _ offset: Int) -> SCNGeometrySource {
        SCNGeometrySource(buffer: buffer, vertexFormat: .float3, semantic: semantic, vertexCount: corners,
                          dataOffset: offset, dataStride: stride)
    }
    // A single material already uses every corner in order. SceneKit accepts nil index
    // data for that implicit ordering, so no sequential array or GPU index buffer is needed.
    let elements = indices.isEmpty
        ? [SCNGeometryElement(data: nil, primitiveType: .triangles, primitiveCount: corners / 3, bytesPerIndex: 0)]
        : indices.map { SCNGeometryElement(indices: $0, primitiveType: .triangles) }
    let geometry = SCNGeometry(sources: [source(.vertex, 0), source(.normal, 3 * MemoryLayout<Float>.stride)],
                               elements: elements)
    geometry.boundingBox = (SCNVector3(low.x, low.y, low.z), SCNVector3(high.x, high.y, high.z))
    geometry.materials = colours.map { colour in
        let m = SCNMaterial()
        let plastic = colour.map { NSColor(srgbRed: CGFloat($0.x), green: CGFloat($0.y), blue: CGFloat($0.z), alpha: 1) }
        shadePlastic(m, colour: plastic ?? tint ?? neutral())
        m.isDoubleSided = true
        return m
    }
    let node = SCNNode(geometry: geometry)
    node.name = name
    return node
}

/// The model's nodes, turned Y up, with one material for an STL (its spool, or neutral) and a scan's own textures.
private func loadNode(_ url: URL, zUp: Bool, tint: NSColor?, own: Bool, buffers: PictureBuffers) throws -> SCNNode {
    if url.pathExtension.lowercased() == "3mf" {
        let node = try threeMFNode(ThreeMF.read(url), tint: tint, buffers: buffers)
        if zUp { node.eulerAngles.x = -.pi / 2 }
        return node
    }
    // An STL whose facet normals are all zero (exporters needn't write them) drew black: it is drawn flat from its faces'
    // winding, as a 3MF's meshes are. A file's own normals are kept.
    if url.pathExtension.lowercased() == "stl", let node = try packedSTL(url, tint: tint, buffers: buffers, allowAuthored: !own) {
        if zUp { node.eulerAngles.x = -.pi / 2 }
        return node
    }
    let asset = MDLAsset(url: url)
    asset.loadTextures()
    let scene = SCNScene(mdlAsset: asset)
    let holder = SCNNode()
    for child in scene.rootNode.childNodes { child.removeFromParentNode(); holder.addChildNode(child) }
    holder.enumerateHierarchy { node, _ in
        for material in node.geometry?.materials ?? [] {
            material.isDoubleSided = true
            if own, node.parent?.name == "Together", node.name?.hasPrefix("Part") == true,
               let c = (material.diffuse.contents as? NSColor)?.usingColorSpace(.sRGB) {
                // The packed scene contains both a photographed surface and
                // plastic. Model I/O hands us the linear USD components here.
                func encode(_ x: CGFloat) -> CGFloat {
                    let v = min(max(x, 0), 1)
                    return v <= 0.0031308 ? 12.92 * v : 1.055 * pow(v, 1.0 / 2.4) - 0.055
                }
                shadePlastic(material, colour: NSColor(srgbRed: encode(c.redComponent), green: encode(c.greenComponent),
                                                      blue: encode(c.blueComponent), alpha: 1))
            } else if own {
                // A scan's texture already carries the light it was photographed in: shown as photographed.
                material.lightingModel = .constant
            } else {
                shadePlastic(material, colour: tint ?? neutral())
            }
        }
    }
    if !own {
        let (low, high) = holder.boundingBox
        buffers.facing.observeBounds([Double(low.x), Double(low.y), Double(low.z)],
                                     [Double(high.x), Double(high.y), Double(high.z)])
    }
    if zUp { holder.eulerAngles.x = -.pi / 2 }
    return holder
}

/// Keep the file's own normals on a conventional binary STL. Files with all-zero normals
/// use the geometric face normal. Mixed normals on visible faces still go through Model I/O.
func packedSTL(_ url: URL, tint: NSColor?, limits: ThreeMFLimits = ThreeMFLimits(),
               buffers: PictureBuffers = PictureBuffers(), allowAuthored: Bool = true) throws -> SCNNode? {
    guard let data = try? Data(contentsOf: url, options: .mappedIfSafe), data.count >= 84 else { return nil }
    let count = Int(data.withUnsafeBytes { $0.loadUnaligned(fromByteOffset: 80, as: UInt32.self).littleEndian })
    guard count > 0, data.count >= 84 + count * 50 else { return nil }
    return try data.withUnsafeBytes { raw in
        func float(_ at: Int) -> Float { Float(bitPattern: raw.loadUnaligned(fromByteOffset: at, as: UInt32.self).littleEndian) }
        func point(_ at: Int) -> SIMD3<Float> { SIMD3(float(at), float(at + 4), float(at + 8)) }
        func isZero(_ n: SIMD3<Float>) -> Bool { abs(n.x) + abs(n.y) + abs(n.z) <= 1e-6 }
        func checkBudget() throws {
            var budget = ThreeMFPlacementBudget(limits: limits)
            try budget.consume(vertices: count * 3, triangles: count)
            guard limits.materials > 0 else { throw ThreeMFError.budget("rendered materials") }
        }
        // The scan exporter emits a zero normal for a zero-area triangle. Keep its corners
        // and bounds, but do not give up the direct path for the rest of the scan.
        func degenerate(_ at: Int) -> Bool {
            guard point(at) == .zero, raw[at + 48] == 0, raw[at + 49] == 0 else { return false }
            let a = point(at + 12)
            return simd_cross(point(at + 24) - a, point(at + 36) - a) == .zero
        }
        var authored = false
        for i in 0..<count {
            let at = 84 + i * 50
            let n = point(at)
            if isZero(n) {
                if authored && !degenerate(at) { return nil }
                continue
            }
            if !authored {
                // Let Model I/O handle oversized authored meshes at the first authored face.
                guard allowAuthored, raw.count == 84 + count * 50, (try? checkBudget()) != nil else { return nil }
                for earlier in 0..<i where !degenerate(84 + earlier * 50) { return nil }
                authored = true
            }
            guard abs(simd_length_squared(n) - 1) < 0.0001, raw[at + 48] == 0, raw[at + 49] == 0 else { return nil }
        }
        if !authored { try checkBudget() }
        return try flatNode(name: url.deletingPathExtension().lastPathComponent, count: count, tint: tint, buffers: buffers) { i in
            let at = 84 + i * 50
            return (point(at + 12), point(at + 24), point(at + 36), nil, authored ? point(at) : nil)
        }
    }
}

/// Scene lights for a printed part: a key from above and in front, a fill, a rim, and enough ambient that black PLA
/// still reads on the dark stage.
private func addLights(_ root: SCNNode, dark: Bool, bright: Bool = false) {
    // A white or pale part keeps its shading instead of washing out.
    let scale: CGFloat = bright ? 0.72 : 1
    func light(_ type: SCNLight.LightType, _ intensity: CGFloat, _ euler: SCNVector3 = SCNVector3Zero) {
        let node = SCNNode(); node.light = SCNLight(); node.light!.type = type; node.light!.intensity = intensity * scale
        node.eulerAngles = euler; root.addChildNode(node)
    }
    light(.ambient, dark ? 420 : 260)
    light(.directional, dark ? 1100 : 750, SCNVector3(-0.75, -0.45, 0))
    light(.directional, dark ? 420 : 260, SCNVector3(-0.2, 1.4, 0))
    light(.directional, dark ? 900 : 450, SCNVector3(0.6, 2.9, 0))
}

private func luminance(_ colour: NSColor?) -> CGFloat {
    guard let rgb = colour?.usingColorSpace(.sRGB) else { return 0.5 }
    return 0.2126 * rgb.redComponent + 0.7152 * rgb.greenComponent + 0.0722 * rgb.blueComponent
}

/// The stage never changes mode for a filament colour. Lift the material instead.
public func wantsLightStage(_ colour: NSColor?) -> Bool { false }

/// The same sRGB brightness floor as CounterpartKit StageMaterial, applied only to drawn plastic.
private func drawnPlastic(_ colour: NSColor) -> NSColor {
    guard let rgb = colour.usingColorSpace(.sRGB) else { return colour }
    var c = [rgb.redComponent, rgb.greenComponent, rgb.blueComponent]
    let brightness = 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]
    let floor: CGFloat = 0.20
    if brightness < floor {
        let lift = (floor - brightness) / floor
        for i in c.indices { c[i] += lift * floor * [1.0, 1.01, 1.04][i] }
    }
    return NSColor(srgbRed: min(1, c[0]), green: min(1, c[1]), blue: min(1, c[2]), alpha: 1)
}

/// Match the shadow fill in CounterpartKit's StageMaterial.plastic. Work per
/// material so a white stand doesn't hide the black lettering on it.
private func shadePlastic(_ material: SCNMaterial, colour: NSColor) {
    let plastic = drawnPlastic(colour)
    material.lightingModel = .physicallyBased
    material.diffuse.contents = plastic
    material.roughness.contents = 0.55
    material.metalness.contents = 0.0
    guard let rgb = plastic.usingColorSpace(.sRGB) else { return }
    let peak = max(rgb.redComponent, rgb.greenComponent, rgb.blueComponent)
    if peak < 0.32 {
        material.emission.contents = NSColor.white
        material.emission.intensity = 0.055 * min(1, (0.32 - peak) / 0.11)
    }
}

public func renderPicture(_ spec: PictureSpec, to output: URL) throws {
    let size = spec.pixels
    guard let context = stage(size) else { throw HandheldError.io("no drawing context") }
    if let model = spec.parts.first?.url ?? spec.model {
        let buffers = PictureBuffers()
        let scene = SCNScene()
        scene.background.contents = NSColor.clear
        let own = spec.parts.isEmpty && !spec.zUp && spec.tint == nil
        let root = SCNNode()
        let part: SCNNode
        if spec.parts.isEmpty {
            part = try loadNode(model, zUp: false, tint: spec.tint, own: own, buffers: buffers)
        } else {
            // #691: each part in its own colour, where it sits in the build.
            part = SCNNode()
            for each in spec.parts { part.addChildNode(try loadNode(each.url, zUp: false, tint: each.tint, own: false, buffers: buffers)) }
        }
        let frame = SCNNode()
        frame.addChildNode(part)
        if let object = spec.object, !spec.seats.isEmpty {
            // The scan's frame (metres, Y up) into the part's frame (millimetres, Z up), then each seat.
            let toSeatFrame = simd_float4x4(rows: [SIMD4(1000, 0, 0, 0), SIMD4(0, 0, -1000, 0), SIMD4(0, 1000, 0, 0), SIMD4(0, 0, 0, 1)])
            let scan = try loadNode(object, zUp: false, tint: nil, own: true, buffers: buffers)
            for seat in spec.seats where seat.count == 16 {
                let m = simd_float4x4(rows: (0..<4).map { r in SIMD4<Float>((0..<4).map { Float(seat[r * 4 + $0]) }) })
                let placed = scan.clone()
                placed.simdTransform = m * toSeatFrame
                frame.addChildNode(placed)
            }
        }
        if spec.zUp { frame.eulerAngles.x = -.pi / 2 }
        root.addChildNode(frame)
        scene.rootNode.addChildNode(root)
        let lit = spec.parts.isEmpty ? spec.tint : spec.parts.map(\.tint).max { luminance($0) < luminance($1) } ?? nil
        if !own { addLights(scene.rootNode, dark: luminance(lit) < 0.2, bright: luminance(lit) > 0.8) }
        let (low, high) = root.boundingBox
        let lowW = root.convertPosition(low, to: nil), highW = root.convertPosition(high, to: nil)
        let centre = SIMD3<Double>(Double(lowW.x + highW.x) / 2, Double(lowW.y + highW.y) / 2, Double(lowW.z + highW.z) / 2)
        let radius = simd_length(SIMD3<Double>(Double(highW.x - lowW.x), Double(highW.y - lowW.y), Double(highW.z - lowW.z))) / 2
        guard radius.isFinite, radius > 0 else { throw HandheldError.io("\(model.lastPathComponent) has nothing to draw") }
        guard let device = buffers.device else { throw HandheldError.unsupported("no Metal device to draw with") }
        let renderer = SCNRenderer(device: device, options: nil)
        renderer.scene = scene
        renderer.autoenablesDefaultLighting = own
        let camera = SCNNode()
        camera.camera = SCNCamera()
        camera.camera!.fieldOfView = 30
        camera.camera!.zNear = radius / 100
        camera.camera!.zFar = radius * 20
        scene.rootNode.addChildNode(camera)
        renderer.pointOfView = camera
        // Favour the broad face of a thin print. Preserve the usual view for a scan or assembly.
        let direction = buffers.facing.direction(zUp: spec.zUp, preservingPose: spec.object != nil || own)
        let eye = centre + direction * (radius / sin(15 * .pi / 180) * 1.02)
        camera.position = SCNVector3(CGFloat(eye.x), CGFloat(eye.y), CGFloat(eye.z))
        camera.look(at: SCNVector3(CGFloat(centre.x), CGFloat(centre.y), CGFloat(centre.z)))
        let image = renderer.snapshot(atTime: 0, with: CGSize(width: size, height: size), antialiasingMode: .multisampling4X)
        guard let cg = image.cgImage(forProposedRect: nil, context: nil, hints: nil) else { throw HandheldError.io("couldn't draw \(model.lastPathComponent)") }
        if !own, let placement = PicturePlacement(cg, size: size) {
            placement.drawShadow(in: context)
            context.draw(cg, in: placement.frame)
        } else {
            context.draw(cg, in: CGRect(x: 0, y: 0, width: size, height: size))
        }
    } else if let photo = spec.photo {
        try drawCutOut(photo, into: context, size: size)
    } else {
        throw HandheldError.io("nothing to draw")
    }
    guard let picture = context.makeImage() else { throw HandheldError.io("couldn't draw the picture") }
    guard let png = NSBitmapImageRep(cgImage: picture).representation(using: .png, properties: [:]) else {
        throw HandheldError.io("couldn't encode the picture")
    }
    try png.write(to: output, options: .atomic)
}

/// The photo's subject, cut out of its background by Vision's foreground mask, scaled to sit on the stage like a model.
private func drawCutOut(_ photo: URL, into context: CGContext, size: Int) throws {
    guard let source = CGImageSourceCreateWithURL(photo as CFURL, nil),
          let image = CGImageSourceCreateImageAtIndex(source, 0, [kCGImageSourceShouldCache: false] as CFDictionary) else { throw HandheldError.io("can't read \(photo.lastPathComponent)") }
    let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any]
    let orientation = (properties?[kCGImagePropertyOrientation] as? UInt32).flatMap(CGImagePropertyOrientation.init(rawValue:)) ?? .up
    let request = VNGenerateForegroundInstanceMaskRequest()
    let handler = VNImageRequestHandler(cgImage: image, orientation: orientation)
    try handler.perform([request])
    guard let observation = request.results?.first, !observation.allInstances.isEmpty else { throw HandheldError.io("no subject in \(photo.lastPathComponent)") }
    let buffer = try observation.generateMaskedImage(ofInstances: observation.allInstances, from: handler, croppedToInstancesExtent: true)
    let ci = CIImage(cvPixelBuffer: buffer)
    guard let cut = CIContext().createCGImage(ci, from: ci.extent) else { throw HandheldError.io("couldn't cut out \(photo.lastPathComponent)") }
    // A cut-out that is most of the frame is the room, not an object: refuse it rather than show the room.
    let frameArea = Double(image.width * image.height), cutArea = Double(cut.width * cut.height)
    if cutArea > frameArea * 0.85 { throw HandheldError.io("the subject of \(photo.lastPathComponent) is the whole frame") }
    let scale = min(Double(size) * 0.78 / Double(cut.width), Double(size) * 0.78 / Double(cut.height))
    let width = Double(cut.width) * scale, height = Double(cut.height) * scale
    context.draw(cut, in: CGRect(x: (Double(size) - width) / 2, y: (Double(size) - height) / 2, width: width, height: height))
}
