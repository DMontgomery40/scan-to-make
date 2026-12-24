import SwiftUI
import RealityKit
import Metal
import simd
import CounterpartKit

/// A real model on the dark stage (PRD §2.1): the project's `model.stl` (or a USDZ scan), rendered by
/// RealityKit and turned by dragging. Ported from the mockups' ModelStage.
struct ModelStage: View {
    /// A local STL or USDZ file; nil shows the empty stage.
    var url: URL?
    var yaw = ModelPoster.initialYaw
    var pitch = ModelPoster.initialPitch
    var interactive = true
    /// The model's longest side, in metres on the stage.
    var fit: Float = 0.24
    /// One filament colour for the whole model; nil for the default printed look.
    var tint: UIColor? = nil
    var backdrop: Color? = nil
    /// Two-tone like a two-colour AMS print: the upper part in a warm tone (the mic-mount mockup).
    var twoTone = false
    /// Together (docs/protocols/seats.md): a scan drawn in its own colours at each seat (row-major 4×4, the part's
    /// millimetre frame), turned and framed with the part as one.
    var object: URL? = nil
    var seats: [[Double]] = []
    /// #691: a multi-part design, each part's STL (all in the 3MF's build frame, so they line up) in its own colour. When
    /// set, `url` is the first part's file and the stage draws them all.
    var parts: [StagePart] = []
    /// The size of what is drawn, in millimetres (width, depth, height), once it is loaded: the size chip's numbers.
    var measured: (([Double]) -> Void)? = nil
    /// What the stage shows until the model is drawn, and if it can't be: the Mac's picture of it, never an empty stage.
    var placeholder: AnyView? = nil
    /// Told when the file is here but can't be drawn (review F7 on #525), so the page can say so under its picture.
    var undrawable: (() -> Void)? = nil
    /// Lets a gallery clear a previous failure after a retry succeeds.
    var drawn: (() -> Void)? = nil
    /// The view that owns this stage in the media trace (the gallery's own tag), so `stage.url` says whose URL it drew.
    var traceOwner: String? = nil

    @State private var liveSession: PivotHolder?
    @State private var lastTurn: TurnSurface?
    @State private var motion = StageMotion()
    @Environment(\.displayScale) private var displayScale
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.projectBarEdge) private var barEdge
    @State private var poster: CGImage?
    private var live: Bool { liveSession != nil }
    @Environment(\.powerBudget) private var budget
    @State private var failed = false
    #if DEBUG
    @State private var simulatedLiveFailure = false
    #endif
    @State private var posterIdentity: String?
    @State private var posterGeometryIdentity: String?
    @State private var retryGeneration = 0
    /// The model for this identity loaded with geometry (the stage's state for VoiceOver and UI tests).
    @State private var meshReady = false
    /// The model this stage wants drawn now, and its load (#720: the load outlives a cancelled task, never a newer model).
    @State private var wantedIdentity: String?
    /// This stage's own tag in the media trace (which instance began, published, appeared).
    @State private var instance = String(UUID().uuidString.prefix(8))
    @State private var loadJob: Task<Void, Never>?
    /// The load starts from `body` when the model changes, not only from `.task` (#769, `BodyKick`).
    @State private var starts = BodyKick()
    @State private var urlTrace = BodyKick()

    private var geometryIdentity: String { "\(url?.absoluteString ?? "empty")#\(twoTone)#\(yaw)#\(pitch)#\(fit)#\(object?.absoluteString ?? "")#\(seats)#\(parts.map(\.url.absoluteString).joined(separator: "|"))" }
    private var identity: String { "\(url?.absoluteString ?? "empty")#\(tint?.description ?? "default")#\(twoTone)#\(yaw)#\(pitch)#\(fit)#\(object?.absoluteString ?? "")#\(seats)#\(StagePart.key(parts))" }
    /// One load per model, scene and Try Again.
    private var startKey: String { "\(identity)#\(scenePhase)#\(retryGeneration)" }
    private func tag(_ identity: String) -> String { String(String(UInt(bitPattern: identity.hashValue), radix: 16).prefix(8)) }

    var body: some View {
        // #769: an instance SwiftUI has already sent `onDisappear` still draws, but runs no `.task`; on David's phone the
        // model reached such a stage and it never began (no still, no size). `body` starts the load as well, once per key.
        let identity = self.identity
        let _ = traceURL()
        let _ = starts.on(startKey) { [self] in start() }
        ZStack {
            if let backdrop { backdrop } else { StageBackground() }
            Color.clear.allowsHitTesting(false)
                .accessibilityElement().accessibilityLabel(url == nil ? "No model yet" : "3D model. Drag to turn it, pinch to zoom.")
                .accessibilityValue(stageState).accessibilityIdentifier("model-stage")
            // Live 3D needs the model, not this phone's own still of it (#606: 6e976504 had made it wait on that still,
            // so a model whose still failed never turned).
            if let lastTurn, wantedIdentity == identity, scenePhase == .active && interactive {
                TurnDisplay(surface: lastTurn)
                    .id(ObjectIdentifier(lastTurn))
                    .allowsHitTesting(false)
            }
            if let liveSession, wantedIdentity == identity, scenePhase == .active && interactive && liveSession.fallback {
                realityView(liveSession)
            }
            if !interactive || wantedIdentity != identity || (lastTurn?.ready != true && liveSession?.drawn != true) { still }
            if failed, interactive, url != nil {
                VStack {
                    Spacer()
                    Button("Try 3D Again") {
                        failed = false
                        if meshReady { touch(identity) } else { retryGeneration += 1 }
                    }.stageButton()
                }.padding(16)
            }
            if interactive && url != nil && !live && !failed {
                // #848: at accessibility sizes its symbol alone, named "Explore in 3D" for VoiceOver, not two lines over the model.
                VStack { HStack { Spacer(); Button("Explore in 3D", systemImage: "rotate.3d") { touch(identity) }
                    .labelStyle(typeSize.isAccessibilitySize || barEdge != nil ? AnyLabelStyle(.iconOnly) : AnyLabelStyle(.titleAndIcon))
                    .stageButton().controlSize(barEdge != nil && !typeSize.isAccessibilitySize ? .large : .regular)
                    .buttonBorderShape(barEdge != nil ? .circle : .automatic)
                }; Spacer() }.padding(barEdge != nil ? 10 : 16)
            }
        }
        .contentShape(Rectangle())
        .onGeometryChange(for: CGFloat.self) { min($0.size.width, $0.size.height) } action: { motion.shortEdge = $0 }
        .gesture(DragGesture(minimumDistance: 4)
            .onChanged { value in
                touch(identity) {
                    motion.turn = CGSize(width: motion.settled.width + value.translation.width,
                                         height: motion.settled.height + value.translation.height)
                }
            }
            .onEnded { _ in touch(identity) { motion.settled = motion.turn } }, isEnabled: interactive)
        .simultaneousGesture(MagnifyGesture()
            .onChanged { value in
                touch(identity) {
                    motion.zoom = min(3, max(0.5, motion.settledZoom * Float(value.magnification)))
                }
            }
            .onEnded { _ in touch(identity) { motion.settledZoom = motion.zoom } }, isEnabled: interactive)
        .task(id: startKey) { if starts.claimOnAppear(startKey) { start() } }
        .onChange(of: interactive) { _, enabled in
            if !enabled { resetTurn() }
        }
        .onReceive(NotificationCenter.default.publisher(for: UIApplication.didReceiveMemoryWarningNotification)) { _ in
            resetTurn()
        }
        .onChange(of: scenePhase) { _, phase in
            if phase != .active {
                resetTurn()
                loadJob?.cancel()
                wantedIdentity = nil
                Self.releaseCachedModels()
                ModelPoster.deferPending()
            }
        }
        .onDisappear {
            resetTurn()
            MediaTrace.record("stage.disappear", ["stage": instance])
        }
        .onAppear { MediaTrace.record("stage.appear", ["stage": instance, "identity": tag(identity), "url": String(url != nil)]) }
        .accessibilityElement(children: .contain)
    }

    /// `stage.url`, from `body` (#769): which stage drew which model, whether its load is running, for whom. Logged when
    /// its model changes, so a stage whose `.task` never runs still says what it had.
    private func traceURL() {
        guard urlTrace.claim("\(url != nil)#\(identity)") else { return }
        // Before this pass's start (deferred to the next main-actor turn): the previous state. `stage.begin` is the load.
        var fields = ["stage": instance, "identity": tag(identity), "url": String(url != nil), "jobBefore": String(loadJob != nil),
                      "wantedBefore": String(wantedIdentity == identity)]
        if let traceOwner { fields["gallery"] = traceOwner }
        MediaTrace.record("stage.url", fields)
    }

    /// Loads the model and draws its still. Called from `body` and from `.task`, once per `startKey` (`BodyKick`).
    private func start() {
        guard scenePhase == .active else { return }
        let wanted = identity
        let wantedGeometry = geometryIdentity
        wantedIdentity = wanted
        resetTurn()
        failed = false; meshReady = false
        // Keep the previous tinted still on screen while a new colour renders for the exact same mesh, so tapping
        // spools in PrintSheet never flashes blank.
        if posterGeometryIdentity != wantedGeometry { poster = nil; posterIdentity = nil }
        // The still this phone already drew of this model: on the stage at once on a revisit (#720).
        if let hit = ModelPoster.cached(key: wanted, yaw: yaw, pitch: pitch, fit: fit) {
            poster = hit; posterIdentity = wanted; posterGeometryIdentity = wantedGeometry
            MediaTrace.record("poster.hit", ["at": "stage-start"])
        }
        loadJob?.cancel()
        loadJob = nil
        guard let url, scenePhase == .active else { return }
        if posterIdentity == wanted, poster != nil, measured == nil {
            // A revisit can display its exact still without parsing and
            // uploading the full model. Live interaction still loads it.
            meshReady = true
            drawn?()
            return
        }
        // The load belongs to the stage, not to this task. A page pushed onto a NavigationStack can have its tasks
        // cancelled as it appears and not run again: #720, the iPhone's revisited model sat at "loading" (trace:
        // stage.begin, then mesh.cancelled and stage.cancelled 20 ms later, nothing after). It runs to the end and
        // publishes while this stage still wants the same model; a newer model's load replaces it.
        let key = startKey, starts = starts
        let (tint, twoTone, object, seats, yaw, pitch, fit, interactive, hasPlaceholder) = (self.tint, self.twoTone, self.object, self.seats, self.yaw, self.pitch, self.fit, self.interactive, self.placeholder != nil)
        let parts = self.parts
        let stillWanted = { [self] in wantedIdentity == wanted }
        let job = Task { @MainActor in
            await MediaTrace.$context.withValue(MediaTrace.Context(file: url, scene: "active")) {
                MediaTrace.record("stage.begin", ["scene": "active", "stage": instance, "identity": tag(wanted)])
                defer { MediaTrace.record(stillWanted() && !Task.isCancelled ? "stage.end" : "stage.superseded", ["scene": "active"]) }
                let loaded = await Self.load(url, tint: tint, twoTone: twoTone, object: object, seats: seats, parts: parts)
                // Only a newer start (or the scene leaving) cancels this job, and its load then returns nil: superseded, not
                // failed (#805). At launch `body` claims the inactive and the active scene's keys, both deferred starts run
                // once the scene is active, and the first one's nil used to leave the stage "failed" after the second loaded.
                guard stillWanted(), !Task.isCancelled else { return }
                guard let entity = loaded else { failed = true; starts.failed(key); undrawable?(); return }
                meshReady = true
                let e = entity.visualBounds(relativeTo: nil).extents
                measured?([Double(e.x), Double(e.z), Double(e.y)].map { ($0 * 10_000).rounded() / 10 })
                var image = await ModelPoster.image(key: wanted, model: entity, yaw: yaw, pitch: pitch, fit: fit)
                #if DEBUG
                // `-CounterpartFailPoster YES` (UI tests, #606): the off-screen still fails, as it can on a phone.
                if UserDefaults.standard.bool(forKey: "CounterpartFailPoster") { image = nil }
                #endif
                guard stillWanted(), !Task.isCancelled else { return }
                if let image { poster = image; posterIdentity = wanted; posterGeometryIdentity = wantedGeometry; drawn?() }
                // The model loaded, so it turns live; the Mac's picture stays until then (#606). Only a stage with no other
                // picture that never turns (the starters') says it couldn't be shown.
                if image == nil, !hasPlaceholder, !interactive { failed = true; starts.failed(key); undrawable?() }
                MediaTrace.record("stage.published", ["picture": String(image != nil), "stage": instance])
            }
        }
        loadJob = job
    }

    /// The stage's state for VoiceOver and UI tests (`model-stage`): loading, still, opening (3D asked for, not drawn
    /// yet), live (3D drawn), failed.
    private var stageState: String {
        if url == nil { return "empty" }
        if let liveSession, scenePhase == .active && interactive { return liveSession.drawn ? "live" : "opening" }
        if failed { return "failed" }
        return meshReady || cachedPoster != nil ? "still" : "loading"
    }

    /// The still this process already drew for this model (ModelPoster's cache), whatever this instance's own load did:
    /// a page pushed again can be drawn by a stage whose task never ran (#720, the iPhone's revisit).
    struct PosterKey: Equatable {
        let identity: String
        let yaw, pitch, fit: Float
        @MainActor var image: CGImage? { ModelPoster.cached(key: identity, yaw: yaw, pitch: pitch, fit: fit) }
    }

    /// A still lookup for another pane. No scene, model, image or callback escapes the stage, and
    /// a cache miss never schedules rendering. Recompute from the same configuration as the main view.
    var posterKey: PosterKey? {
        guard url != nil else { return nil }
        return PosterKey(identity: identity, yaw: yaw, pitch: pitch, fit: fit)
    }

    private var cachedPoster: CGImage? { posterKey?.image }

    /// Seconds after the last touch before releasing the renderer and scene.
    private static var idle: Double {
        #if DEBUG
        // `-CounterpartStageIdle <seconds>` (UI tests): long enough for a test to read the live state after its drag.
        let seconds = UserDefaults.standard.double(forKey: "CounterpartStageIdle")
        if seconds > 0 { return seconds }
        #endif
        return 3
    }

    @ViewBuilder private var still: some View {
        if let poster = cachedPoster ?? poster {
            Image(decorative: poster, scale: 1).resizable().scaledToFit()
        } else if let placeholder {
            placeholder
        } else if failed {
            Text("This model couldn't be shown.").font(.footnote).foregroundStyle(.secondary)
        } else if url != nil { ProgressView() }
    }

    // #769. The visible instance can still receive taps and gestures after SwiftUI stopped
    // running its view tasks. Start both jobs here and retire them together in endLive().
    private func touch(_ identity: String, change: () -> Void = {}) {
        guard interactive, scenePhase == .active, url != nil, !failed, wantedIdentity == identity else { return }
        change()
        let session = liveSession ?? PivotHolder()
        session.touched(idle: .seconds(budget.stageIdle(Self.idle)))
        if !live {
            liveSession = session
            session.awaitFirstFrame(expire: expire)
            session.drawing = Task { await drawTurns(session) }
        }
        if session.fallback {
            session.pivot?.orientation = orientation
            session.pivot?.scale = SIMD3(repeating: motion.zoom)
        } else {
            let pixels = budget.turnPixels(shortEdge: motion.shortEdge, scale: displayScale)
            session.changes.continuation.yield(pixels)
        }
    }

    private func drawTurns(_ session: PivotHolder) async {
        guard !Task.isCancelled, liveSession === session, let url, scenePhase == .active, interactive else { return }
        let current = identity
        let model: Entity? = await MediaTrace.$context.withValue(MediaTrace.Context(file: url, scene: "active")) {
            MediaTrace.record("stage.live", ["stage": instance])
            #if DEBUG
            if UserDefaults.standard.bool(forKey: "CounterpartColdTurn") {
                do { try await Task.sleep(for: .seconds(3)) } catch { return nil }
            }
            if !simulatedLiveFailure && UserDefaults.standard.bool(forKey: "CounterpartFailFirstLive") {
                simulatedLiveFailure = true
                return nil
            }
            #endif
            return await Self.load(url, tint: tint, twoTone: twoTone, object: object, seats: seats, parts: parts)
        }
        func currentSession() -> Bool {
            !Task.isCancelled && liveSession === session && wantedIdentity == current && scenePhase == .active
        }
        guard currentSession() else { return }
        guard let model else {
            endLive()
            failed = true
            return
        }
        func useLiveView() {
            // Keep the still visible until RealityView has presented its own first frame.
            session.awaitFirstFrame(expire: expire)
            lastTurn = nil
            session.model = model
            session.fallback = true
        }
        #if DEBUG
        if UserDefaults.standard.bool(forKey: "CounterpartFailMetal") { useLiveView(); return }
        #endif
        // nextDrawable can outlast cancellation. A new turn may reuse the resting image,
        // but must never resize or acquire from a layer whose previous draw is unfinished.
        let reusable = lastTurn?.drawing == false ? lastTurn : nil
        guard let renderer = ModelPoster.TurnRenderer(model: model, yaw: yaw, pitch: pitch, fit: fit),
              let surface = reusable ?? TurnSurface() else { useLiveView(); return }
        if lastTurn !== surface { lastTurn = surface }
        var previous: (SIMD4<Float>, Float)?
        for await pixels in session.changes.stream {
            guard currentSession() else { return }
            if let previous, previous == (orientation.vector, motion.zoom) { continue }
            // Resize only on the next requested frame. Keep the last image while
            // the window moves, a keyboard opens or Low Power Mode changes.
            surface.drawing = true
            defer { surface.drawing = false }
            surface.prepare(pixels)
            let next = await Self.acquireDrawable(surface.layer)
            guard currentSession() else { return }
            guard let next else { useLiveView(); return }
            let pose = orientation, turn = motion.turn, scale = motion.zoom
            let shown = await renderer.draw(next, rotation: pose, scale: scale)
            guard currentSession() else { return }
            guard shown else { useLiveView(); return }
            previous = (pose.vector, scale)
            surface.lastPose = (turn, scale)
            if !surface.ready { surface.ready = true }
            session.presented(expire: expire)
        }
    }

    // The drawable pool can take up to a second to free a texture. Never
    // block touches or the keyboard while the compositor catches up.
    @concurrent private static func acquireDrawable(_ layer: CAMetalLayer) async -> CAMetalDrawable? {
        guard !Task.isCancelled else { return nil }
        return layer.nextDrawable()
    }

    private func resetTurn() {
        endLive()
        lastTurn = nil
        clearPose()
    }

    private func clearPose() {
        motion.turn = .zero
        motion.settled = .zero
        motion.zoom = 1
        motion.settledZoom = 1
    }

    private func expire(_ session: PivotHolder) {
        guard liveSession === session else { session.stop(); return }
        if !session.drawn { failed = true }
        endLive()
    }

    private func endLive() {
        guard let session = liveSession else { return }
        session.stop()
        // Resume from the exact frame on display, even when a load failed or the last
        // requested frame was still in flight. A fallback returns to the original poster.
        if let (turn, zoom) = lastTurn?.lastPose {
            motion.turn = turn
            motion.settled = turn
            motion.zoom = zoom
            motion.settledZoom = zoom
        } else {
            clearPose()
        }
        liveSession = nil
    }

    private func realityView(_ holder: PivotHolder) -> some View {
        RealityView { [weak holder] content in
            content.camera = .virtual
            if let session = holder, let model = session.model {
                let scene = ModelPoster.scene(model: model, yaw: yaw, pitch: pitch, fit: fit)
                session.pivot = scene.pivot
                scene.pivot.orientation = orientation
                scene.pivot.scale = SIMD3(repeating: motion.zoom)
                content.add(scene.root)
                session.firstFrame = content.subscribe(to: SceneEvents.Update.self) { [weak holder = session] _ in
                    Task { @MainActor [weak holder] in
                        guard let holder, holder.firstFrame != nil, holder.pivot != nil else { return }
                        holder.firstFrame?.cancel()
                        holder.firstFrame = nil
                        holder.presented(expire: self.expire)
                    }
                }
            }
        }
        .id(ObjectIdentifier(holder))
        .onDisappear { [weak holder] in holder?.releaseScene() }
    }

    private var orientation: simd_quatf {
        let y = yaw + Float(motion.turn.width) * 0.01
        let p = max(-1.4, min(1.0, pitch + Float(motion.turn.height) * 0.008))
        return simd_quatf(angle: p, axis: [1, 0, 0]) * simd_quatf(angle: y, axis: [0, 1, 0])
    }

    /// The gallery turns between a part, its scan and the two together: keep those three loaded, not one.
    @MainActor private static let cache = ModelEntityCache(limit: 3)
    /// Parsed STLs (and single-part GPU mesh resources) stay warm across spool-color swaps so re-tinting
    /// never re-reads or re-parses disk files, and survives disk cache rotation while PrintSheet is open.
    @MainActor private static let parsedMeshes = ParsedMeshCache(limit: 6)
    @MainActor static func releaseCachedModels() {
        cache.removeAll()
        parsedMeshes.removeAll()
    }

    @MainActor static func load(_ url: URL, tint: UIColor?, twoTone: Bool, object: URL? = nil, seats: [[Double]] = [], parts: [StagePart] = []) async -> Entity? {
        let key = "\(url.absoluteString)#\(tint?.description ?? "default")#\(twoTone)#\(object?.absoluteString ?? "")#\(seats.map { $0.map { String($0) }.joined(separator: ",") }.joined(separator: ";"))#\(StagePart.key(parts))"
        return await cache.load(key: key) {
            let model: Entity?
            // #691: each part in its own colour, together in the frame they share; one that can't be drawn leaves the stage
            // to say so rather than show a design with a part missing.
            if !parts.isEmpty {
                model = await stls(parts, twoTone: false)
            } else {
                switch url.pathExtension.lowercased() {
                case "usdz", "usd", "usdc", "reality": model = try? await Entity(contentsOf: url)
                case "stl": model = await stls([StagePart(url: url, tint: tint)], twoTone: twoTone && tint == nil)
                default: model = nil
                }
            }
            return await ModelEntityCache.assembled(model, object: object, seats: seats)
        }
    }

    /// The material every layout draws a model in before a spool is chosen (the Mac's and the companion's pictures').
    static let neutral = UIColor(red: 0.58, green: 0.58, blue: 0.60, alpha: 1)

    /// One packed mesh keeps every part's colour, winding and original position.
    @MainActor private static func stls(_ parts: [StagePart], twoTone: Bool) async -> Entity? {
        let urls = parts.map(\.url)
        let meshKey = urls.map(\.absoluteString).joined(separator: "|")
        var meshes: [PackedModelMesh]
        var cachedSingleResource: MeshResource?
        if let hit = parsedMeshes.lookup(key: meshKey, urls: urls) {
            meshes = hit.meshes
            cachedSingleResource = hit.singleResource
            MediaTrace.record("mesh.parsed-hit", ["triangles": String(meshes.reduce(0) { $0 + $1.triangleCount })])
        } else {
            guard let read = await PackedModelMesh.readAll(urls, recover: true),
                  !read.isEmpty, !Task.isCancelled else { return nil }
            meshes = read
            MediaTrace.record("mesh.parse-end", ["triangles": String(meshes.reduce(0) { $0 + $1.triangleCount })])
            parsedMeshes.store(key: meshKey, urls: urls, meshes: meshes, singleResource: nil)
        }
        var colours = parts.map { $0.tint ?? neutral }
        if twoTone {
            let sample = meshes[0]
            let job = Task.detached(priority: .userInitiated) { sample.splitByHeight() }
            let groups = await withTaskCancellationHandler { await job.value } onCancel: { job.cancel() }
            guard !Task.isCancelled else { return nil }
            let tones = [UIColor(white: 0.16, alpha: 1), UIColor(red: 0.80, green: 0.62, blue: 0.36, alpha: 1)]
            let filled = groups.indices.filter { groups[$0].triangleCount > 0 }
            meshes = filled.map { groups[$0] }
            colours = filled.map { tones[$0] }
        }
        var materials: [PhysicallyBasedMaterial] = []
        var palette: [UIColor: Int] = [:]
        let indices = colours.map { colour in
            if let index = palette[colour] { return index }
            let index = materials.count
            let material = StageMaterial.plastic(.init(tint: colour))
            materials.append(material)
            palette[colour] = index
            return index
        }
        if !twoTone, meshes.count == 1, let reusable = cachedSingleResource {
            return ModelEntity(mesh: reusable, materials: materials)
        }
        MediaTrace.record("mesh.resource-start")
        guard let resource = await PackedModelMesh.resource(meshes, materialIndices: indices), !Task.isCancelled else {
            MediaTrace.record("mesh.resource-error")
            return nil
        }
        MediaTrace.record("mesh.resource-end")
        if !twoTone, meshes.count == 1 {
            parsedMeshes.setSingleResource(resource, for: meshKey)
        }
        return ModelEntity(mesh: resource, materials: materials)
    }

}

private struct StageFileStamp: Equatable {
    let inode: UInt64?
    let size: UInt64?
    let modified: Date?

    static func of(_ url: URL) -> StageFileStamp? {
        guard let attrs = try? FileManager.default.attributesOfItem(atPath: url.path) else { return nil }
        return StageFileStamp(
            inode: (attrs[.systemFileNumber] as? NSNumber)?.uint64Value,
            size: (attrs[.size] as? NSNumber)?.uint64Value,
            modified: attrs[.modificationDate] as? Date
        )
    }
}

@MainActor private final class ParsedMeshCache {
    struct Entry {
        let stamps: [StageFileStamp]
        let meshes: [PackedModelMesh]
        var singleResource: MeshResource?
    }
    private let limit: Int
    private var entries: [String: Entry] = [:]
    private var order: [String] = []

    init(limit: Int = 6) { self.limit = max(1, limit) }

    func removeAll() { entries.removeAll(); order.removeAll() }

    func lookup(key: String, urls: [URL]) -> Entry? {
        guard let entry = entries[key] else { return nil }
        let current = urls.map(StageFileStamp.of)
        // If all files still exist on disk, verify none was rewritten in place.
        // If a file rotated out of disk cache while PrintSheet was open, keep serving the parsed meshes.
        if current.allSatisfy({ $0 != nil }) {
            guard current.compactMap({ $0 }) == entry.stamps else { return nil }
        }
        order.removeAll { $0 == key }; order.append(key)
        return entry
    }

    func store(key: String, urls: [URL], meshes: [PackedModelMesh], singleResource: MeshResource?) {
        entries[key] = Entry(stamps: urls.compactMap(StageFileStamp.of), meshes: meshes, singleResource: singleResource)
        order.removeAll { $0 == key }; order.append(key)
        while order.count > limit { entries[order.removeFirst()] = nil }
    }

    func setSingleResource(_ resource: MeshResource, for key: String) {
        entries[key]?.singleResource = resource
    }
}

/// What floats on the stage: clear glass, as on the dark stage everywhere.
extension View {
    func stageButton() -> some View { self.buttonStyle(.glass) }
    func stageChip() -> some View {
        self.foregroundStyle(Color.primary).glassEffect(.regular, in: .capsule)
    }
}

/// One part of a multi-part design on the stage (#691): its STL, and its colour (nil: the neutral material).
struct StagePart: Equatable {
    var url: URL
    var tint: UIColor?
    static func key(_ parts: [StagePart]) -> String { parts.map { "\($0.url.absoluteString)@\($0.tint?.description ?? "neutral")" }.joined(separator: "|") }
}

/// Gesture samples drive the renderer directly. Observing them in SwiftUI would
/// lay out the stage controls again for each small movement.
@MainActor private final class StageMotion {
    var turn: CGSize = .zero
    var settled: CGSize = .zero
    var zoom: Float = 1
    var settledZoom: Float = 1
    var shortEdge: CGFloat = 0
}

/// One visible interaction. The fallback keeps the pivot between gesture updates.
@MainActor @Observable final class PivotHolder {
    @ObservationIgnored var drawing: Task<Void, Never>?
    @ObservationIgnored private var expiry: Task<Void, Never>?
    @ObservationIgnored private var deadline = ContinuousClock.now
    @ObservationIgnored private var idle = Duration.zero
    @ObservationIgnored var pivot: Entity?
    @ObservationIgnored var firstFrame: EventSubscription?
    private(set) var drawn = false
    @ObservationIgnored var model: Entity?
    let changes = AsyncStream<Int>.makeStream(bufferingPolicy: .bufferingNewest(1))
    var fallback = false

    func touched(idle: Duration) {
        self.idle = idle
        if drawn { deadline = .now + idle }
    }

    // Loading a cold model is not idle time. Bound a stalled load separately so
    // even a view with no more lifecycle callbacks releases its scene and jobs.
    func awaitFirstFrame(expire: @escaping @MainActor (PivotHolder) -> Void) {
        drawn = false
        schedule(after: .seconds(40), expire: expire)
    }

    func presented(expire: @escaping @MainActor (PivotHolder) -> Void) {
        guard !drawn else { return }
        drawn = true
        schedule(after: idle, expire: expire)
    }

    private func schedule(after delay: Duration, expire: @escaping @MainActor (PivotHolder) -> Void) {
        expiry?.cancel()
        deadline = .now + delay
        expiry = Task { [weak self, start = deadline] in
            var next = start
            while !Task.isCancelled {
                do { try await Task.sleep(until: next, clock: .continuous) } catch { return }
                guard let self, !Task.isCancelled else { return }
                if self.deadline <= .now { expire(self); return }
                next = self.deadline
            }
        }
    }

    func stop() {
        expiry?.cancel()
        expiry = nil
        drawing?.cancel()
        drawing = nil
        changes.continuation.finish()
        releaseScene()
    }

    func releaseScene() {
        firstFrame?.cancel()
        firstFrame = nil
        pivot = nil
        model = nil
    }
}

@MainActor @Observable private final class TurnSurface {
    let layer = CAMetalLayer()
    var ready = false
    @ObservationIgnored var drawing = false
    @ObservationIgnored var lastPose: (CGSize, Float)?
    init?() {
        guard let device = MTLCreateSystemDefaultDevice() else { return nil }
        layer.device = device
        layer.isOpaque = false
        layer.pixelFormat = .bgra8Unorm_srgb
        // RealityRenderer uses the camera texture for more than a render attachment.
        layer.framebufferOnly = false
        // One drawable on display and one in flight. Gesture updates coalesce.
        layer.maximumDrawableCount = 2
        layer.contentsGravity = .resizeAspect
    }

    func prepare(_ pixels: Int) {
        let size = CGSize(width: pixels, height: pixels)
        if layer.drawableSize != size { layer.drawableSize = size }
    }
}

private struct TurnDisplay: UIViewRepresentable {
    let surface: TurnSurface
    func makeUIView(context: Context) -> Host {
        let view = Host()
        view.isOpaque = false
        view.backgroundColor = .clear
        view.canvas = surface.layer
        view.layer.addSublayer(surface.layer)
        return view
    }
    func updateUIView(_ view: Host, context: Context) {}
    final class Host: UIView {
        weak var canvas: CAMetalLayer?
        override func layoutSubviews() {
            super.layoutSubviews()
            CATransaction.begin()
            CATransaction.setDisableActions(true)
            canvas?.frame = bounds
            CATransaction.commit()
        }
    }
}
