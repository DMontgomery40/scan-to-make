import SwiftUI
import Darwin
import RealityKit
import Metal
import CryptoKit
import ImageIO
import CounterpartKit
import HandheldKit

// Only the offscreen renderer runs. The App's Style.swift also requires the rest of the window.
extension Color {
    static let stageTop = Color(red: 0.13, green: 0.14, blue: 0.17)
    static let stageBottom = Color(red: 0.05, green: 0.05, blue: 0.07)
}

#if ORIGINAL_STAGE
extension ModelStage {
    /// The still task at 03ecd411, for a new view with no @State. Keep the mesh, size and cache checks in order.
    func prepareStill() async -> CGImage? {
        let variant = "\(tint?.description ?? "neutral")#\(object?.path ?? "")#\(seats.count)#\(Self.partsKey(parts))"
        let key = "\(url.path)#\(version)#\(yaw)#\(pitch)#\(fit)#\(variant)"
        guard let model = await Self.cached(url, version: version, tint: tint, object: object, seats: seats, parts: parts) else { return nil }
        let e = model.visualBounds(relativeTo: nil).extents
        measured?([Double(e.x), Double(e.z), Double(e.y)].map { ($0 * 10_000).rounded() / 10 })
        return await ModelPoster.image(key: key, model: model, yaw: yaw, pitch: pitch, fit: fit)
    }
}
#else
extension ModelStage {
    func prepareStill() async -> CGImage? {
        let model = source
        return await model.prepareStill(yaw: yaw, pitch: pitch, fit: fit, measured: measured)
    }
}
#endif

private struct Sample {
    var time = DispatchTime.now().uptimeNanoseconds
    var usage = rusage()
    var children = rusage()
    var vm = task_vm_info_data_t()
    var cpu: Double {
        func ms(_ t: timeval) -> Double { Double(t.tv_sec) * 1000.0 + Double(t.tv_usec) / 1000.0 }
        let own = ms(usage.ru_utime) + ms(usage.ru_stime)
        let child = ms(children.ru_utime) + ms(children.ru_stime)
        return own + child
    }
    init() {
        precondition(getrusage(RUSAGE_SELF, &usage) == 0)
        precondition(getrusage(RUSAGE_CHILDREN, &children) == 0)
        let words = MemoryLayout.size(ofValue: vm) / MemoryLayout<integer_t>.size
        var count = mach_msg_type_number_t(words)
        let result = withUnsafeMutablePointer(to: &vm) { pointer in
            pointer.withMemoryRebound(to: integer_t.self, capacity: words) {
                task_info(mach_task_self_, task_flavor_t(TASK_VM_INFO), $0, &count)
            }
        }
        precondition(result == KERN_SUCCESS)
    }
}

@main @MainActor private struct GPU {
    static let device = MTLCreateSystemDefaultDevice()!
    static let fixture = URL(fileURLWithPath: CommandLine.arguments[1])
    static let job = CommandLine.arguments[2]
    static let output = URL(fileURLWithPath: CommandLine.arguments[3])
    static let trace = MediaTrace(url: output.appendingPathComponent("media.ndjson"))
    static let frames = Int(CommandLine.arguments[4])!
    static let iterations = Int(CommandLine.arguments[5])!
    static weak var loadedEntity: Entity?
    static weak var meshOwner: Entity?
    static let parts: [(url: URL, tint: NSColor?)] = (0..<93).map { i in
        (fixture.appendingPathComponent(job == "touching" ? "touch-\(i).stl" : "\(i).stl"),
         [NSColor.orange, .cyan, .purple, .yellow, .blue, .green][i % 6])
    }

    static func record(_ phase: String, _ start: Sample, count: Int = 1, gpu: Double? = nil) throws {
        let end = Sample()
        let row: [String: Any] = [
            "job": job, "phase": phase, "count": count, "device": device.name,
            "wall_ms": Double(end.time - start.time) / 1e6, "cpu_ms": end.cpu - start.cpu,
            "gpu_ms": gpu.map { String($0 * 1000) } ?? "", "rss_peak": end.usage.ru_maxrss, "metal_bytes": device.currentAllocatedSize,
            "footprint": end.vm.phys_footprint, "footprint_peak": end.vm.ledger_phys_footprint_peak,
            "fds": try FileManager.default.contentsOfDirectory(atPath: "/dev/fd").count
        ]
        print(String(decoding: try JSONSerialization.data(withJSONObject: row, options: [.sortedKeys]), as: UTF8.self))
    }

    static func check(_ label: String, _ image: CGImage, transparent: Bool, framed: Bool = true) throws {
        let n = image.width
        precondition(n == image.height && n == (transparent ? 768 : job == "overview" ? 900 : 720))
        var bytes = Data(count: n * n * 4)
        bytes.withUnsafeMutableBytes { raw in
            let ctx = CGContext(data: raw.baseAddress!, width: n, height: n, bitsPerComponent: 8, bytesPerRow: n * 4,
                                space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
            ctx.draw(image, in: CGRect(x: 0, y: 0, width: n, height: n))
            var visible = 0
            for y in 0..<n {
                for x in 0..<n {
                    let i = (y * n + x) * 4
                    if transparent {
                        if framed, x < 4 || y < 4 || x >= n - 4 || y >= n - 4 { precondition(raw[i + 3] == 0) }
                        if raw[i + 3] > 240 { visible += 1 }
                    } else if max(raw[i], raw[i + 1], raw[i + 2]) > 80 { visible += 1 }
                }
            }
            precondition(visible > 1000, "empty render")
        }
        let digest = SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined()
        try bytes.write(to: output.appendingPathComponent(label + ".rgba"))
        print("{\"image\":\"\(label)\",\"sha256\":\"\(digest)\"}")
    }

    static func picture() throws {
        let png = output.appendingPathComponent("picture.png")
        var spec = PictureSpec()
        spec.pixels = 720
        spec.zUp = true
        if job == "gallery" { spec.parts = parts }
        else { spec.model = fixture.appendingPathComponent(job == "3mf" ? "part.3mf" : "large.stl") }
        let start = Sample()
        if job == "overview" { try renderOverview(model: fixture.appendingPathComponent("scan.usda"), to: png) }
        else { try renderPicture(spec, to: png) }
        try record("picture", start)
        let source = CGImageSourceCreateWithURL(png as CFURL, nil)!
        try check(job, CGImageSourceCreateImageAtIndex(source, 0, nil)!, transparent: false)
    }

    /// Two views open the same 24 gallery items together. Keep the raw output independent of
    /// arguments and timing by creating the PNGs in the fixture folder before launching either run.
    static func thumbnails() async throws {
        for copies in [1, 2] {
            let start = Sample()
            let requests = (0..<(24 * copies)).map { index in
                Task { @MainActor in
                    let url = fixture.appendingPathComponent("image-\(index % 24).png")
                    let key = "\(url.path)#\(copies)@256x2"
                    #if ORIGINAL_STAGE
                    if let image = FileImages.cached(key) { return image }
                    let read = await Task.detached(priority: .userInitiated) { FileImages.decode(url, maxPixels: 256, scale: 2) }.value!
                    FileImages.store(read.image, key, bytes: read.bytes)
                    return read.image
                    #else
                    return await FileImages.load(key, maxPixels: 256) { FileImages.decode(url, maxPixels: 256, scale: 2) }!
                    #endif
                }
            }
            var objects = Set<ObjectIdentifier>()
            for request in requests {
                let image = await request.value
                precondition(image.size == NSSize(width: 128, height: 128))
                objects.insert(ObjectIdentifier(image))
            }
            try record(copies == 1 ? "individual" : "duplicate", start, count: requests.count)
            print("{\"images\":\(objects.count)}")
        }
    }

    static func orbit(_ model: Entity) async throws {
        let descriptor = MTLTextureDescriptor.texture2DDescriptor(pixelFormat: .bgra8Unorm_srgb, width: 768, height: 768, mipmapped: false)
        descriptor.usage = [.renderTarget, .shaderRead, .shaderWrite]
        descriptor.storageMode = .shared
        let texture = device.makeTexture(descriptor: descriptor)!
        let target = try RealityRenderer.CameraOutput(.singleProjection(colorTexture: texture))
        let renderer = try RealityRenderer()
        renderer.cameraSettings.colorBackground = .color(CGColor(red: 0, green: 0, blue: 0, alpha: 0))
        let scene = ModelPoster.scene(model: model, yaw: 0.6, pitch: -0.35, fit: 0.15)
        renderer.entities.append(scene.root)
        renderer.activeCamera = scene.camera
        func setPose(_ i: Int) {
            let yaw = Float(i) * 2 * .pi / Float(frames)
            scene.pivot.orientation = simd_quatf(angle: -0.35, axis: [1, 0, 0]) * simd_quatf(angle: yaw, axis: [0, 1, 0])
        }
        func frame(_ i: Int) async throws {
            setPose(i)
            try await withCheckedThrowingContinuation { (done: CheckedContinuation<Void, Error>) in
                do {
                    try renderer.updateAndRender(deltaTime: 1.0 / 60, cameraOutput: target, onComplete: { _ in done.resume() })
                } catch { done.resume(throwing: error) }
            }
        }
        try await frame(0)
        let start = Sample()
        for i in 1...frames { try await frame(i) }
        try record("orbit", start, count: frames)
        func frameImage() -> CGImage {
            var bytes = [UInt8](repeating: 0, count: 768 * 768 * 4)
            texture.getBytes(&bytes, bytesPerRow: 768 * 4, from: MTLRegionMake2D(0, 0, 768, 768), mipmapLevel: 0)
            return CGImage(width: 768, height: 768, bitsPerComponent: 8, bitsPerPixel: 32, bytesPerRow: 768 * 4,
                           space: CGColorSpace(name: CGColorSpace.sRGB)!,
                           bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.premultipliedFirst.rawValue).union(.byteOrder32Little),
                           provider: CGDataProvider(data: Data(bytes) as CFData)!, decode: nil, shouldInterpolate: true, intent: .defaultIntent)!
        }
        try check("orbit", frameImage(), transparent: true)

        // The OS task GPU counter reads zero even while this Mac renders. Use an independent
        // Metal queue and a second turn. GPU marker -> RealityKit -> GPU marker is enforced by
        // Metal events, with a one-word blit at each end. This interval includes queue handoffs
        // and can include any remaining CPU submission latency. It is not GPU utilization.
        let queue = device.makeCommandQueue()!
        let before = device.makeEvent()!, after = device.makeEvent()!
        let marker = device.makeBuffer(length: 4)!
        var sequence = UInt64(0)
        func timedFrame(_ i: Int, drawing: Bool) async throws -> Double {
            setPose(i)
            let command = queue.makeCommandBuffer()!
            func mark(_ value: UInt8) {
                let blit = command.makeBlitCommandEncoder()!
                blit.fill(buffer: marker, range: 0..<4, value: value)
                blit.endEncoding()
            }
            mark(1)
            if drawing {
                sequence += 1
                let value = sequence
                command.encodeSignalEvent(before, value: value)
                command.encodeWaitForEvent(after, value: value)
                try renderer.updateAndRender(deltaTime: 1.0 / 60, cameraOutput: target,
                    actionsBeforeRender: [.wait(for: before, value: value)],
                    actionsAfterRender: [.signal(after, value: value)])
            }
            mark(2)
            return try await withCheckedThrowingContinuation { done in
                command.addCompletedHandler { completed in
                    if let error = completed.error { done.resume(throwing: error); return }
                    precondition(completed.gpuEndTime > completed.gpuStartTime && completed.gpuStartTime > 0)
                    done.resume(returning: completed.gpuEndTime - completed.gpuStartTime)
                }
                command.commit()
            }
        }
        for phase in ["markers", "metal-orbit", "metal-zoom"] {
            if phase == "metal-zoom" { scene.camera.position *= 0.35 }
            let start = Sample()
            var interval = 0.0
            for i in 1...frames { interval += try await timedFrame(i, drawing: phase != "markers") }
            try record(phase, start, count: frames, gpu: interval)
        }
        try check("zoom", frameImage(), transparent: true, framed: false)
    }

    static func app() async throws {
        let multipart = job == "parts" || job == "touching"
        #if ORIGINAL_STAGE
        let assembly = multipart ? parts : []
        #else
        let assembly = multipart ? parts.map { StageModel.Part(url: $0.url, version: 1, tint: $0.tint) } : []
        #endif
        let scan = fixture.appendingPathComponent("scan.usdz")
        let url = assembly.first?.url ?? (job == "scan" ? scan : fixture.appendingPathComponent("large.stl"))
        let object = job == "together" ? scan : nil
        let seats: [[Double]] = object == nil ? [] : [0.0, 90.0].map { x in [1, 0, 0, x, 0, 1, 0, 60, 0, 0, 1, 30, 0, 0, 0, 1] }
        var sizes: [[Double]] = []
        // Hold the benchmark pose fixed across changes to the app's opening angle.
        func stage(_ yaw: Float = 0.6) -> ModelStage {
            ModelStage(url: url, version: 1, yaw: yaw, pitch: -0.35, object: object, seats: seats, parts: assembly, measured: { sizes.append($0) })
        }
        var start = Sample()
        let first = await stage().prepareStill()!
        try record("first", start)
        try check("first", first, transparent: true)
        start = Sample()
        for _ in 0..<iterations {
            ModelStage.releaseCachedModels()
            let hit = await stage().prepareStill()
            precondition(hit === first)
        }
        try record("reopen", start, count: iterations)
        precondition(sizes.count == iterations + 1 && sizes.first?.count == 3 && sizes.allSatisfy { $0 == sizes.first })
        ModelStage.releaseCachedModels()
        start = Sample()
        #if ORIGINAL_STAGE
        let entity = await ModelStage.cached(url, version: 1, object: object, seats: seats, parts: assembly)!
        #else
        let model = stage().source
        let entity = await model.cached()!
        #endif
        if job == "together" { precondition(entity.children.count == seats.count + 1) }
        try record("mesh", start)
        loadedEntity = entity
        // A MeshResource getter can return a temporary Swift wrapper even when the GPU buffer
        // remains in use. Track the entity that owns the component and report Metal bytes separately.
        func owner(_ e: Entity) -> Entity? {
            if e.components[ModelComponent.self] != nil { return e }
            for child in e.children { if let mesh = owner(child) { return mesh } }
            return nil
        }
        meshOwner = owner(entity)
        precondition(meshOwner != nil)
        start = Sample()
        var last: CGImage?
        for i in 1...iterations {
            last = await stage(0.6 + Float(i) * 0.125).prepareStill()
            precondition(last != nil)
            if iterations > 12 && i.isMultiple(of: 12) { try record("through-\(i)", start, count: i) }
        }
        try record("poses", start, count: iterations)
        try check("turned", last!, transparent: true)
        try await orbit(entity)
    }

    /// Hide immediately after each draw, before the renderer can expire on its own. All requests
    /// share a single model version. Each new angle must load a fresh prototype and renderer.
    static func hideAfterEachDraw() async throws {
        let url = fixture.appendingPathComponent("large.stl")
        var last: CGImage?
        let start = Sample()
        for i in 0..<iterations {
            let stage = ModelStage(url: url, version: 1, yaw: 0.6 + Float(i) * 0.125, pitch: -0.35)
            last = await stage.prepareStill()
            precondition(last != nil)
            ModelStage.releaseCachedModels()
        }
        try record("draw-and-hide", start, count: iterations)
        try check("lifetime", last!, transparent: true)
    }

    static func main() async throws {
        try await MediaTrace.$destination.withValue(trace) {
            if ["stage", "parts", "touching", "scan", "together", "lifetime"].contains(job) {
                if job == "lifetime" { try await hideAfterEachDraw() }
                else { try await app() }
                let start = Sample()
                ModelStage.releaseCachedModels()
                await Task.yield()
                try record("release", start)
                let idle = Sample()
                try await Task.sleep(for: .seconds(1))
                try record("hidden", idle)
                if iterations > 12 {
                    try await Task.sleep(for: .seconds(9))
                    try record("hidden-10s", idle)
                }
                if job != "lifetime" {
                    print("{\"entity_alive\":\(loadedEntity != nil),\"mesh_owner_alive\":\(meshOwner != nil)}")
                }
            } else if job.hasPrefix("cli-") {
                let png = output.appendingPathComponent("picture.png")
                let source = CGImageSourceCreateWithURL(png as CFURL, nil)!
                try check(job, CGImageSourceCreateImageAtIndex(source, 0, nil)!, transparent: false)
            } else if job == "thumbnails" {
                try await thumbnails()
            } else { try picture() }
        }
    }
}
