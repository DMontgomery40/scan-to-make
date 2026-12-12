import SwiftUI
import CounterpartKit

extension EnvironmentValues {
    @Entry var projectReference: ProjectReference?
}

/// Fit a complete view of the part above its controls and picture selector. The viewport
/// is the scroll view's usable height, after the keyboard, editable note and system insets.
/// Keeping this independent of the hinge lets a hardware keyboard use the extra space, too.
enum DuoPage {
    static func stageHeight(viewport: CGFloat, limit: CGFloat) -> CGFloat {
        let ceiling = min(limit, 224)
        guard viewport > 0 else { return ceiling }
        let controls: CGFloat = 44 + 44 + 32
        return min(ceiling, max(124, viewport - controls))
    }
}

/// A small, window-local bridge between siblings in NavigationSplitView. The gallery owns its selection;
/// the list can ask that gallery to swap views, but never owns a second stage or an escaping view callback.
@MainActor @Observable final class ProjectReference {
    struct Item: Equatable {
        let projectID: String
        let version: String
        let instance: String
        let active: String
        let target: String
        let label: String
        let compactLabel: String
        let picture: String?
        let poster: ModelStage.PosterKey?
        let size: String?
        let scan: Bool

        init?(project: Project, entries: [ProjectGallery.Entry], selected: String?, returnTo: String?,
              measured: [String: [Double]], instance: String,
              poster: (ProjectGallery.Entry) -> ModelStage.PosterKey? = { _ in nil }) {
            guard let current = entries.first(where: { $0.id == selected }) ?? entries.first else { return nil }
            // Pair the chosen result with its source. Swapping back from the scan returns to the very
            // plate or assembly you were looking at. Never guess between unrelated plates or scans.
            let targets = entries.filter { ($0.kind == .scan) != (current.kind == .scan) }
            guard let other = targets.first(where: { $0.id == returnTo }) ?? targets.first else { return nil }
            projectID = project.id
            version = project.mediaVersionTag
            self.instance = instance
            active = current.id
            target = other.id
            label = other.label
            // The widest text setting leaves a single column for the name beside the swap symbol.
            // Only an unambiguous scan can drop its longer name. Keep numbers and named plates.
            compactLabel = other.kind == .scan && targets.count == 1 ? other.measures : other.label
            let path = project.picture(for: other)
            picture = path == project.picture(for: current) ? nil : path
            // A copy may use exactly the original illustration. Never pretend the same view is
            // a second picture. The target name and dimensions still make a useful return control.
            let candidate = poster(other)
            self.poster = candidate != nil && candidate == poster(current) ? nil : candidate
            size = Format.size(measured[other.id] ?? other.sizeMm ?? [])
            scan = other.kind == .scan
        }
    }

    private(set) var item: Item?
    private(set) var request: Item?

    static func isCurrent(_ paths: [String], project: Project, files: ModelFiles) -> Bool {
        !paths.isEmpty && paths.allSatisfy {
            if case .ready = files.fetch(project, $0) { return true }
            return false
        }
    }

    func show(_ value: Item) {
        guard item != value else { return }
        item = value
        request = nil
    }

    func swap(_ value: Item) {
        guard item == value else { return }
        request = value
    }

    func take(_ value: Item) -> Bool {
        guard request == value, item == value else { return false }
        request = nil
        return true
    }

    func remove(instance: String) {
        if item?.instance == instance { item = nil }
        if request?.instance == instance { request = nil }
    }
}

struct DuoStage: ViewModifier {
    let project: Project
    let entries: [ProjectGallery.Entry]
    @Binding var selected: String?
    let measured: [String: [Double]]
    let instance: String
    let poster: (ProjectGallery.Entry) -> ModelStage.PosterKey?
    @State private var returnTo: String?
    @Environment(\.projectReference) private var reference

    func body(content: Content) -> some View {
        let item = reference.flatMap { _ in
            ProjectReference.Item(project: project, entries: entries, selected: selected, returnTo: returnTo,
                                  measured: measured, instance: instance, poster: poster)
        }
        content
            .overlay { FoldLight() }
            .onChange(of: item, initial: true) { _, value in
                if let value { reference?.show(value) }
                else { reference?.remove(instance: instance) }
            }
            .onChange(of: reference?.request) { _, request in
                guard let item, request == item, reference?.take(item) == true else { return }
                returnTo = item.active
                selected = item.target
            }
            .onDisappear { reference?.remove(instance: instance) }
    }
}

/// A still beside the model, within the scrolling projects column. Only already-kept artwork is eligible:
/// unfolding doesn't start a new transfer, load another mesh or open a camera.
struct ProjectReferenceRow: View {
    let project: Project
    let item: ProjectReference.Item
    let reference: ProjectReference
    @Environment(AppModel.self) private var app
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.scenePhase) private var phase
    @Environment(\.powerBudget) private var budget
    // Keep a lookup, never a second strong reference to a decoded bitmap. A memory warning
    // removes the visible SwiftUI Image too, leaving the swap usable without artwork.
    @State private var decoded: (key: String, lookup: String)?
    @State private var suspended = false
    private var key: String { ImageMemory.key(project, item.picture, 300) }
    private var picture: Image? {
        guard !suspended, phase == .active, budget != .hot, !typeSize.isAccessibilitySize else { return nil }
        if let image = item.poster?.image { return Image(decorative: image, scale: 1) }
        if let decoded, decoded.key == key, let image = ImageMemory.shared.image(decoded.lookup) {
            return Image(uiImage: image)
        }
        return nil
    }

    var body: some View {
        let picture = self.picture
        Button {
            reference.swap(item)
        } label: {
            HStack(spacing: 8) {
                if !typeSize.isAccessibilitySize {
                    if let picture {
                        picture.resizable().scaledToFit()
                            .frame(width: 88, height: 88)
                            .accessibilityHidden(true)
                    } else {
                        Image(systemName: item.scan ? "viewfinder" : "cube").font(.title2).frame(width: 44)
                    }
                }
                VStack(alignment: .leading, spacing: 3) {
                    Text(typeSize.isAccessibilitySize ? item.compactLabel : item.label)
                        .font(.subheadline.weight(.semibold)).foregroundStyle(.primary)
                    if !typeSize.isAccessibilitySize, let size = item.size {
                        Text(size).font(.caption.monospacedDigit()).foregroundStyle(.secondary)
                    }
                }
                .fixedSize(horizontal: false, vertical: true).padding(.vertical, 8)
                Spacer(minLength: 0)
                Image(systemName: "arrow.left.arrow.right")
                    .font(.subheadline.weight(.semibold)).foregroundStyle(Color.filament)
            }
            .padding(.leading, picture == nil ? 12 : 0).padding(.trailing, 12)
            .frame(maxWidth: .infinity, minHeight: 56)
            .background(.linearGradient(colors: [.stageTop, .stageBottom], startPoint: .topLeading, endPoint: .bottomTrailing),
                        in: .rect(cornerRadius: 16))
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("duo-reference")
        .accessibilityLabel(item.label)
        .accessibilityValue(item.size ?? "")
        .accessibilityHint("Switches views with the project gallery.")
        .onReceive(NotificationCenter.default.publisher(for: UIApplication.didReceiveMemoryWarningNotification)) { _ in suspended = true }
        .onChange(of: item.projectID) { suspended = false }
        .onChange(of: phase) { _, now in if now == .active { suspended = false } }
        .task(id: "\(key)#\(phase)#\(budget)#\(typeSize.isAccessibilitySize)#\(suspended)") {
            guard !suspended, phase != .background, !typeSize.isAccessibilitySize, budget != .hot,
                  let path = item.picture else { decoded = nil; return }
            guard phase == .active, self.picture == nil else { return }
            let memory = ImageMemory.shared
            for size in [300, 500, 160, 600, 1200] {
                let lookup = ImageMemory.key(project, path, size)
                if memory.image(lookup) != nil { decoded = (key, lookup); return }
            }
            guard budget == .normal,
                  let kept = await ImageMemory.kept(app, project, path, maxPixelSize: 300),
                  kept.current, !suspended, !Task.isCancelled else { return }
            memory.store(kept.image, key)
            decoded = (key, key)
        }
    }
}
