#if canImport(SwiftUI)
import SwiftUI

/// `.task(id:)` whose last id always runs. SwiftUI starts `.task(id:)` from a change action, and drops that action once an
/// id has changed a few times in one frame ("action tried to update multiple times per frame"). When the dropped change is
/// the last one, nothing starts the work again: a print sheet whose printer had just changed said "Slicing" and never did.
/// This one starts from `body`, which always sees the last value.
@available(iOS 26.0, macOS 26.0, *)
struct LatestTask<ID: Equatable>: ViewModifier {
    let id: ID
    let action: @MainActor () async -> Void
    @State private var run = LatestRun<ID>()

    func body(content: Content) -> some View {
        let _ = run.changed(to: id, action)
        content
            .onAppear { run.appear(id, action) }
            .onDisappear { run.stop() }
    }
}

/// The one run a `latestTask` has. Kept in `@State`, not observed, so starting work never redraws anything.
@MainActor final class LatestRun<ID: Equatable> {
    private var id: ID?
    private var shown = false
    private var task: Task<Void, Never>?

    func appear(_ id: ID, _ action: @escaping @MainActor () async -> Void) {
        shown = true
        start(id, action)
    }
    /// From `body`: only a new id, and only while the view is on screen.
    func changed(to id: ID, _ action: @escaping @MainActor () async -> Void) {
        if shown { start(id, action) }
    }
    func stop() {
        shown = false; id = nil
        task?.cancel(); task = nil
    }
    private func start(_ id: ID, _ action: @escaping @MainActor () async -> Void) {
        guard id != self.id else { return }
        self.id = id
        task?.cancel()
        // On the next main-actor turn, never inside `body`; a run already replaced by then does nothing.
        task = Task { @MainActor in
            guard !Task.isCancelled else { return }
            await action()
        }
    }
}

@available(iOS 26.0, macOS 26.0, *)
extension View {
    /// Runs `action` when this view appears and again for each new `id`, cancelling the run before it, as `.task(id:)`
    /// does. Use it where missing the last id would leave the view waiting forever.
    public func latestTask<ID: Equatable>(id: ID, _ action: @escaping @MainActor () async -> Void) -> some View {
        modifier(LatestTask(id: id, action: action))
    }
}
#endif
