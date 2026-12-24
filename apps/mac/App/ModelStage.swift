import SwiftUI
import AppKit
import RealityKit
import CounterpartKit

/// The dark "stage" behind every model (PRD §2.1, §10): the object is the hero, glass floats over it. Dark for
/// every part, however dark its filament (a dark part is floored in its material, CounterpartKit `StageMaterial`).
struct StageBackground: View {
    var body: some View {
        ZStack {
            LinearGradient(colors: [.stageTop, .stageBottom], startPoint: .top, endPoint: .bottom)
            RadialGradient(colors: [Color.white.opacity(0.10), .clear], center: .init(x: 0.5, y: 0.62), startRadius: 4, endRadius: 220)
        }
    }
}

/// The project's model on the dark stage (PRD §2.1, §10, §9.6). A still of it (the companion's render) shows by
/// default; RealityKit renders only while the person turns or zooms it, and goes back to the still about 3 s after the
/// last touch, or at once when the window is hidden, minimised or covered. One live view per window at most: the
/// print sheet's stage is always the still.
struct ModelStage: View {
    let url: URL
    /// Changes when the file is rewritten, so a new pass reloads the model.
    let version: Double
    var yaw = ModelPoster.initialYaw
    var pitch = ModelPoster.initialPitch
    var interactive = true
    /// The model's largest side, in metres, as framed by the camera.
    var fit: Float = 0.15
    var backdrop: Color? = nil
    var accessibilityText = "The model. Drag to turn it, scroll or pinch to zoom."
    /// Optional companion still while the local model poster loads.
    var poster: URL? = nil
    var posterVersion: Double? = nil
    var posterLabel = "Preview"
    @State private var retry = 0
    /// The spool an STL prints in (PRD §5.4); nil draws the neutral material.
    var tint: NSColor? = nil
    /// Together (docs/protocols/seats.md): the scan in its own colours at each seat (row-major 4×4, the part's millimetres).
    var object: URL? = nil
    var objectVersion: Double? = nil
    var seats: [[Double]] = []
    /// #691: a multi-part design, each part's STL (one frame, so they line up) in its own colour (nil: neutral). When set,
    /// `url` is the first part's file and the stage draws them all.
    var parts: [StageModel.Part] = []
    /// The size of what is drawn, in millimetres, once it is loaded.
    var measured: (([Double]) -> Void)? = nil
    @State private var still: CGImage?
    @State private var stillIdentity: String?
    @State private var stillGeometryIdentity: String?
    @State private var live = false
    /// A drag updates the deadline, without invalidating the view or restarting a task for every event.
    private final class Activity { var deadline = ContinuousClock.now }
    @State private var activity = Activity()
    @State private var visibility = StageVisibility()
    @State private var hovering = false
    @State private var scrollMonitor: Any?
    @State private var failedStill: String?
    @State private var failedLive = false

    private var showsLive: Bool { visibility.visible && interactive && live }
    var source: StageModel {
        StageModel(url: url, version: version, tint: tint, object: object, objectVersion: objectVersion, seats: seats, parts: parts)
    }

    var body: some View {
        let source = source
        let imageIdentity = "\(source.modelKey)#\(yaw)#\(pitch)#\(fit)"
        let geometryIdentity = "\(url.absoluteString)#\(version)#\(object?.absoluteString ?? "")#\(objectVersion ?? version)#\(seats)#\(parts.map { "\($0.url.absoluteString)#\($0.version)" }.joined(separator: "|"))#\(yaw)#\(pitch)#\(fit)"
        let request = visibility.revision
        let cached = ModelPoster.cached(key: source.modelKey, yaw: yaw, pitch: pitch, fit: fit)
        // Prefer an exact cache hit immediately, otherwise keep the last tinted still for the same geometry visible
        // while the new colour renders so tapping spools never flashes a spinner.
        let current = cached ?? ((stillIdentity == imageIdentity || stillGeometryIdentity == geometryIdentity) ? still : nil)
        let modelFailed = failedStill == imageIdentity
        let showingPoster = !showsLive && current == nil && poster != nil
        let failed = showsLive ? failedLive : (modelFailed && poster == nil)
        return ZStack {
            if let backdrop { backdrop } else { StageBackground() }
            if showsLive {
                realityView(source: source, request: request)
                    .simultaneousGesture(DragGesture(minimumDistance: 0).onChanged { _ in touch() })
                    .simultaneousGesture(MagnifyGesture().onChanged { _ in touch() })
            } else if let still = current {
                Image(decorative: still, scale: 1).resizable().scaledToFit()
                    .contentShape(Rectangle())
                    .gesture(DragGesture(minimumDistance: 2).onChanged { _ in wake() })
                    .simultaneousGesture(MagnifyGesture().onChanged { _ in wake() })
            } else if let poster {
                StageStill(still: .picture(poster.lastPathComponent), file: poster, version: posterVersion ?? version,
                           label: posterLabel, unavailableLine: "This preview couldn’t be shown.",
                           renderingModel: !modelFailed, retryModel: { retry += 1 })
                    .contentShape(Rectangle())
                    .gesture(DragGesture(minimumDistance: 2).onChanged { _ in wake() })
                    .simultaneousGesture(MagnifyGesture().onChanged { _ in wake() })
            } else if !failed { ProgressView() }
            if interactive && !showsLive {
                VStack {
                    HStack {
                        Spacer()
                        Button { wake() } label: { Label("Explore in 3D", systemImage: "rotate.3d") }
                            .buttonStyle(.glass).padding(.top, 108).padding(.trailing, 24)
                            .environment(\.colorScheme, .dark)
                    }
                    Spacer()
                }
            }
            if failed {
                Text("This model couldn't be shown.").font(.callout).foregroundStyle(.secondary)
            }
        }
        .task(id: "\(imageIdentity)#\(request)#\(retry)") {
            guard visibility.accepts(request) else { return }
            let requestedIdentity = imageIdentity
            // Uncovering a window does not need a GPU model when its still is
            // already current. File-version/framing changes must still reload.
            failedStill = nil
            if stillIdentity == requestedIdentity, still != nil { return }
            let image = await source.prepareStill(yaw: yaw, pitch: pitch, fit: fit, measured: measured)
            guard !Task.isCancelled, visibility.accepts(request) else { return }
            still = image; stillIdentity = requestedIdentity; stillGeometryIdentity = geometryIdentity
            if image == nil { failedStill = requestedIdentity }
        }
        .onChange(of: imageIdentity) { _, _ in live = false }
        .onHover { hovering = $0 }
        .onWindowVisibilityChange { shown in
            visibility.set(shown)
            if !shown { live = false }
        }
        .onAppear { watchScrolling() }
        .onDisappear { live = false; if let scrollMonitor { NSEvent.removeMonitor(scrollMonitor) }; scrollMonitor = nil }
        // Back to the still about 3 s after the last touch.
        .task(id: live) {
            guard live else { return }
            while !Task.isCancelled {
                let deadline = activity.deadline
                do { try await Task.sleep(until: deadline, clock: .continuous) } catch { return }
                guard !Task.isCancelled else { return }
                if activity.deadline <= .now { live = false; return }
            }
        }
        .accessibilityElement(children: showingPoster ? .contain : .ignore)
        .accessibilityLabel(accessibilityText)
        .accessibilityAction(named: "Explore in 3D") { wake() }
    }

    private func wake() {
        guard interactive, visibility.visible else { return }
        // A failed live import must neither cover a valid still nor survive a fresh attempt.
        if !live { failedLive = false }
        live = true
        touch()
    }

    private func touch() { activity.deadline = .now + .seconds(3) }

    /// Scroll-to-zoom has no SwiftUI gesture: a scroll over the stage wakes it, and keeps it awake while it goes on.
    private func watchScrolling() {
        guard interactive, scrollMonitor == nil else { return }
        scrollMonitor = NSEvent.addLocalMonitorForEvents(matching: .scrollWheel) { event in
            if hovering { if live { touch() } else { wake() } }
            return event
        }
    }

    private func realityView(source: StageModel, request: Int) -> some View {
        RealityView { content in
            guard visibility.accepts(request) else { return }
            content.camera = .virtual
            let loaded = await source.cached()
            guard !Task.isCancelled, showsLive, visibility.accepts(request) else { return }
            failedLive = loaded == nil
            if let model = loaded {
                content.add(ModelPoster.scene(model: model, yaw: yaw, pitch: pitch, fit: fit).root)
            }
        }
        .realityViewCameraControls(interactive ? .orbit : .none)
        .allowsHitTesting(interactive)
        .id("\(source.modelKey)#\(request)")
    }

    static func releaseCachedModels() { StageModel.releaseCachedModels() }
}
