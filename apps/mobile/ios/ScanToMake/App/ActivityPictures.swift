import Foundation
import CounterpartKit

/// The widget reads the project's own picture from the App Group. Keep optional artwork off the
/// activity update's critical path and limit concurrency, including after a cold launch with many projects.
@MainActor final class ActivityPictures {
    private let store: PrintActivityThumbnails?
    private var active = true
    private var worker: Task<Void, Never>?
    private var queued: [Project] = []
    private var checked: [String: (source: String, at: ContinuousClock.Instant)] = [:]
    private var current: (id: String, source: String)?

    init(store: PrintActivityThumbnails? = .shared()) { self.store = store }
    isolated deinit { worker?.cancel() }

    func setActive(_ value: Bool) {
        active = value
        if !value {
            worker?.cancel()
            worker = nil
            current = nil
            queued.removeAll()
            checked.removeAll()
        }
    }

    private static func source(_ project: Project) -> String? {
        project.thumbnailPath.map { "\($0)#\(project.mediaVersionNumber)" }
    }

    func refresh(_ projects: [Project], mac: MacConnection) async {
        guard let store, active else { return }
        let ids = Set(projects.map(\.id))
        checked = checked.filter { ids.contains($0.key) }
        // Keep the newest plan. Live prints go first. The private cache can be purged, so recheck
        // periodically and after every return to the foreground, even when the source didn't change.
        queued = projects.filter { project in
            guard let source = Self.source(project) else { return false }
            if current?.id == project.id && current?.source == source { return false }
            if let entry = checked[project.id], entry.source == source, entry.at.duration(to: .now) < .seconds(60) { return false }
            return true
        }.sorted { $0.state != .printing && $1.state == .printing }
        guard worker == nil, !queued.isEmpty else { return }
        worker = Task(priority: .utility) { [weak self] in
            while !Task.isCancelled, let project = self?.queued.popLast() {
                guard let path = project.thumbnailPath, let source = Self.source(project) else { continue }
                let id = project.id
                self?.current = (id, source)
                let exists = await Task.detached(priority: .utility) {
                    if store.entry(for: id)?.source == source, case .thumbnail = store.artwork(for: id) { return true }
                    return false
                }.value
                guard !Task.isCancelled else { return }
                if !exists, let url = try? await mac.download(project, path), !Task.isCancelled {
                    _ = await Task.detached(priority: .utility) {
                        store.store(imageAt: url, projectId: id, version: project.updatedAtMs, source: source)
                    }.value
                    guard !Task.isCancelled else { return }
                }
                guard !Task.isCancelled else { return }
                // An offline Mac or a failed decode must not start a new transfer on every tick.
                self?.checked[id] = (source, .now)
                self?.current = nil
            }
            if !Task.isCancelled { self?.worker = nil }
        }
    }
}
