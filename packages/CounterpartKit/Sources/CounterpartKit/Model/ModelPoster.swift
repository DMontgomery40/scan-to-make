#if canImport(RealityKit) && canImport(Metal)
import Foundation
import CoreGraphics
import Metal
import RealityKit
import simd
#if os(macOS)
import AppKit
#else
import UIKit
#endif

@available(iOS 18, macOS 15, *)
extension StageMaterial {
    /// A dark base colour alone can disappear on the unlit side of a part.
    /// Fill just those shadows in the preview. Keep the plastic's hue, highlights
    /// and response to turning, without lighting up bright or saturated colours.
    @MainActor public static func plastic(_ base: PhysicallyBasedMaterial.BaseColor) -> PhysicallyBasedMaterial {
        var material = PhysicallyBasedMaterial()
        material.baseColor = base
        material.roughness = 0.55
        material.metallic = 0.0
        #if os(macOS)
        guard let rgb = base.tint.usingColorSpace(.sRGB) else { return material }
        let peak = max(rgb.redComponent, rgb.greenComponent, rgb.blueComponent)
        let alpha = rgb.alphaComponent
        #else
        var r: CGFloat = 0, g: CGFloat = 0, b: CGFloat = 0, alpha: CGFloat = 1
        guard base.tint.getRed(&r, green: &g, blue: &b, alpha: &alpha) else { return material }
        let peak = max(r, g, b)
        #endif
        if alpha < 0.99 {
            material.blending = .transparent(opacity: .init(scale: Float(max(0.18, alpha))))
            material.roughness = 0.22
        } else if peak < 0.32 {
            material.emissiveColor = .init(color: .white)
            material.emissiveIntensity = 0.055 * Float(min(1, (0.32 - peak) / 0.11))
        }
        return material
    }
}

/// A bounded still of a model, without a camera session or a persistent render loop.
@available(iOS 18, macOS 15, *)
@MainActor public enum ModelPoster {
    // The pivot rotates the model. A positive pitch shows the top of the
    // part, including the inside of a box or a tray, on both Apple stages.
    public nonisolated static let initialYaw: Float = 0.50
    public nonisolated static let initialPitch: Float = 0.28

    private static let images: NSCache<NSString, CGImage> = {
        let cache = NSCache<NSString, CGImage>()
        cache.countLimit = 24
        cache.totalCostLimit = 64 * 1024 * 1024
        return cache
    }()
    private static let work = MediaWork<CGImage>(label: "poster", timeout: .seconds(15))

    public static func image(key: String, model: Entity, yaw: Float, pitch: Float, fit: Float) async -> CGImage? {
        guard !Task.isCancelled else { return nil }
        let key = "\(key)#\(yaw)#\(pitch)#\(fit)"
        if let image = images.object(forKey: key as NSString) { MediaTrace.record("poster.hit"); return image }
        let image = await work.run(key: key) {
            guard !Task.isCancelled, ModelEntityCache.hasGeometry(model) else { return nil }
            do { return try await render(model: model, yaw: yaw, pitch: pitch, fit: fit) }
            catch { MediaTrace.record("poster.render-error", ["code": String((error as NSError).code)]); return nil }
        }
        guard !Task.isCancelled else { return nil }
        if let image { images.setObject(image, forKey: key as NSString, cost: image.bytesPerRow * image.height) }
        return image
    }

    /// The still already drawn for this model and pose, if this process has it: a stage shows it at once on a revisit,
    /// before its mesh is loaded again (#720, audit row 3: the stage loaded the mesh before asking for the still).
    public static func cached(key: String, yaw: Float, pitch: Float, fit: Float) -> CGImage? {
        images.object(forKey: "\(key)#\(yaw)#\(pitch)#\(fit)" as NSString)
    }

    /// End pending demand when its scene deactivates; completed pictures remain usable.
    public static func deferPending() {
        work.cancelAll()
        #if os(macOS)
        discardIdleRenderer()
        #endif
    }

    #if os(macOS)
    // A gallery burst can submit multiple poses in succession. Lend at most one completed
    // renderer to the next request. Never share an active scene or park a cancelled submission.
    private static var idleRenderer: RealityRenderer?
    private static var expiry: Task<Void, Never>?
    static var hasIdleRenderer: Bool { idleRenderer != nil }

    private static func discardIdleRenderer() {
        expiry?.cancel()
        expiry = nil
        idleRenderer = nil
    }

    private static func park(_ renderer: RealityRenderer) {
        guard idleRenderer == nil else { return }
        renderer.activeCamera = nil
        renderer.entities.removeAll()
        idleRenderer = renderer
        expiry = Task {
            do { try await Task.sleep(for: .seconds(1)) } catch { return }
            guard !Task.isCancelled else { return }
            idleRenderer = nil
            expiry = nil
        }
    }
    #endif

    private static func makeRenderer() throws -> RealityRenderer {
        #if os(macOS)
        if let renderer = idleRenderer {
            discardIdleRenderer()
            MediaTrace.record("poster.renderer-reused")
            return renderer
        }
        #endif
        let renderer = try RealityRenderer()
        MediaTrace.record("poster.renderer-made")
        renderer.cameraSettings.colorBackground = .color(CGColor(red: 0, green: 0, blue: 0, alpha: 0))
        return renderer
    }

    static func visiblePixels(_ bytes: [UInt8]) -> Int {
        bytes.withUnsafeBytes { visiblePixels($0) }
    }

    private static func visiblePixels(_ bytes: UnsafeRawBufferPointer) -> Int {
        var count = 0
        for i in 0..<(bytes.count / 4) { count += bytes[4 * i + 3] == 0 ? 0 : 1 }
        return count
    }

    static func sheetPose(_ size: SIMD3<Float>) -> simd_quatf? {
        if size.y < min(size.x, size.z) * 0.12 {
            return simd_quatf(angle: .pi / 2, axis: [1, 0, 0])
        }
        if size.x < min(size.y, size.z) * 0.12 {
            return simd_quatf(angle: .pi / 6, axis: [0, 1, 0])
        }
        return nil
    }

    /// Shared framing makes the idle still and the interactive model agree.
    public static func scene(model: Entity, yaw: Float, pitch: Float, fit: Float) -> (root: Entity, pivot: Entity, camera: PerspectiveCamera) {
        let root = Entity(), pivot = Entity(), object = model.clone(recursive: true)
        let bounds = object.visualBounds(relativeTo: nil)
        let size = max(bounds.extents.x, max(bounds.extents.y, bounds.extents.z))
        let scale = fit / max(size, 0.0001)
        object.scale = SIMD3(repeating: scale)
        object.position = -bounds.center * scale
        // Face a thin print toward the viewer instead of showing its edge.
        // This is a pose of the clone, so the still and the interactive pivot
        // agree and measurements, seats, textured scans and AR are untouched.
        // One packed model may contain multiple 3MF colours. Turn them
        // together, keeping their offsets in the shared build frame.
        if (model as? ModelEntity)?.model?.mesh.lowLevelMesh != nil,
           let pose = sheetPose(bounds.extents) {
            object.orientation = pose * object.orientation
            object.position = pose.act(object.position)
        }
        pivot.addChild(object)
        pivot.orientation = simd_quatf(angle: pitch, axis: [1, 0, 0]) * simd_quatf(angle: yaw, axis: [0, 1, 0])
        root.addChild(pivot)
        for (intensity, from) in [(Float(4200), SIMD3<Float>(0.4, 0.6, 0.5)), (1600, [-0.5, 0.1, 0.3]), (2200, [0, 0.3, -0.6]), (900, [0, -0.5, 0.3])] {
            let light = DirectionalLight()
            light.light.intensity = intensity
            light.look(at: .zero, from: from, relativeTo: nil)
            root.addChild(light)
        }
        let camera = PerspectiveCamera()
        camera.camera.fieldOfViewInDegrees = 34
        // A rotated cube's diagonal is larger than any one side. Frame its
        // bounding sphere so even the largest allowed preview cannot clip.
        let distance = max(Float(0.58), simd_length(bounds.extents * scale) * 0.5 / sin(Float.pi * 17 / 180) * 1.15)
        camera.look(at: .zero, from: [0, distance * 0.08, distance], relativeTo: nil)
        root.addChild(camera)
        return (root, pivot, camera)
    }

    #if os(iOS)
    /// Draw only when the person moves the model. A completed layer keeps the
    /// last pose after the client discards this renderer, scene and mesh.
    @MainActor public final class TurnRenderer {
        private let renderer: RealityRenderer
        private let pivot: Entity

        public init?(model: Entity, yaw: Float, pitch: Float, fit: Float) {
            guard let renderer = try? ModelPoster.makeRenderer() else { return nil }
            let scene = ModelPoster.scene(model: model, yaw: yaw, pitch: pitch, fit: fit)
            renderer.entities.append(scene.root)
            renderer.activeCamera = scene.camera
            self.renderer = renderer
            pivot = scene.pivot
        }

        public func draw(_ drawable: CAMetalDrawable, rotation: simd_quatf, scale: Float) async -> Bool {
            guard !Task.isCancelled else { return false }
            let completion = MediaCallback()
            pivot.orientation = rotation
            pivot.scale = SIMD3(repeating: scale)
            do {
                let target = try RealityRenderer.CameraOutput(.singleProjection(colorTexture: drawable.texture))
                try renderer.updateAndRender(deltaTime: 0, cameraOutput: target,
                    onComplete: { _ in completion.finish(true) })
            } catch { return false }
            guard await completion.wait(timeout: .seconds(2)), !Task.isCancelled else { return false }
            drawable.present()
            return true
        }
    }
    #endif

    private static func render(model: Entity, yaw: Float, pitch: Float, fit: Float) async throws -> CGImage? {
        guard !Task.isCancelled else { return nil }
        guard let device = MTLCreateSystemDefaultDevice() else { return nil }
        let descriptor = MTLTextureDescriptor.texture2DDescriptor(pixelFormat: .bgra8Unorm_srgb, width: 768, height: 768, mipmapped: false)
        descriptor.usage = [.renderTarget, .shaderRead, .shaderWrite]
        descriptor.storageMode = .shared
        guard let texture = device.makeTexture(descriptor: descriptor) else { return nil }
        let renderer = try makeRenderer()
        let (root, _, camera) = scene(model: model, yaw: yaw, pitch: pitch, fit: fit)
        renderer.entities.append(root)
        renderer.activeCamera = camera
        let output = try RealityRenderer.CameraOutput(.singleProjection(colorTexture: texture))
        guard !Task.isCancelled else { return nil }
        let completion = MediaCallback(), context = MediaTrace.context, trace = MediaTrace.destination ?? .shared
        MediaTrace.record("poster.submitted")
        do {
            try renderer.updateAndRender(deltaTime: 0, cameraOutput: output,
                whenScheduled: { _ in trace.record("poster.whenScheduled", [:], context: context) },
                onComplete: { _ in
                    trace.record("poster.onComplete", [:], context: context)
                    completion.finish(true)
                })
        } catch {
            completion.finish(false)
            MediaTrace.record("poster.submit-error", ["code": String((error as NSError).code)])
        }
        guard await completion.wait(timeout: .seconds(12)), !Task.isCancelled else { return nil }
        // Read Metal into the image provider's own storage. It is never mutated after publication.
        let length = texture.width * texture.height * 4
        guard let bytes = CFDataCreateMutable(nil, length) else { return nil }
        CFDataSetLength(bytes, length)
        guard let pixels = CFDataGetMutableBytePtr(bytes) else { return nil }
        texture.getBytes(pixels, bytesPerRow: texture.width * 4, from: MTLRegionMake2D(0, 0, texture.width, texture.height), mipmapLevel: 0)
        let visible = visiblePixels(UnsafeRawBufferPointer(start: pixels, count: length))
        MediaTrace.record("poster.readback", ["visiblePixels": String(visible)])
        guard visible > 0, !Task.isCancelled else { return nil }
        #if os(macOS)
        park(renderer)
        #endif
        guard let provider = CGDataProvider(data: bytes), let space = CGColorSpace(name: CGColorSpace.sRGB) else { return nil }
        return CGImage(width: 768, height: 768, bitsPerComponent: 8, bitsPerPixel: 32, bytesPerRow: 768 * 4,
                       space: space, bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.premultipliedFirst.rawValue).union(.byteOrder32Little),
                       provider: provider, decode: nil, shouldInterpolate: true, intent: .defaultIntent)
    }
}
#endif
