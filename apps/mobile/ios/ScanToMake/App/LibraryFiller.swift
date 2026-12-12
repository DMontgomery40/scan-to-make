import SwiftUI
import Network
import CounterpartKit

/// Fills the phone's own library (`OnDeviceLibrary`, docs/design/overhaul/on-device-library.md) without being asked: when
/// the project list loads or changes, every project's picture comes in the background, a few at a time, on any link; the
/// models of opened and recent projects come on an unmetered link (and on a metered one only when known to be small); a
/// scan only when the person keeps everything. A page's own request still fetches anything it needs, on any link.
/// David, Nov 11: "Just keep the latest versions on the phone? ... Or ... just let them ... choose? Doesn't seem hard."
@MainActor @Observable final class LibraryFiller {
    private let client: CompanionClient
    var library: OnDeviceLibrary { client.library }
    /// What the person keeps (Settings → Keep on this iPhone). Changing it lets go of what is no longer kept at once.
    var keep: OnDeviceLibrary.Keep = OnDeviceLibrary.Keep.chosen {
        didSet {
            guard keep != oldValue else { return }
            stop()
            OnDeviceLibrary.Keep.chosen = keep
            library.evict(keep: keep, ceiling: Self.ceiling)
            refreshUsage()
            if let last { fill(last.projects, fromMac: last.fromMac) }
        }
    }
    /// The bytes the library holds, for Settings' line.
    private(set) var usage: Int64 = 0
    /// The link now: cellular or a personal hotspot (`isExpensive`), Low Data Mode (`isConstrained`). Apple's NWPath; a
    /// tunnel (David's WireGuard) reports the path under it as far as the system knows it.
    private(set) var expensive = false
    private(set) var constrained = false
    @ObservationIgnored private let monitor = NWPathMonitor()
    @ObservationIgnored private var transfers: [String: Task<Void, Never>] = [:]
    @ObservationIgnored private var active = true
    @ObservationIgnored private var lastCheck: ContinuousClock.Instant?
    @ObservationIgnored private var pairedMac: String?
    @ObservationIgnored private var queue: [LibraryPlan.Want] = []
    @ObservationIgnored private var last: (projects: [Project], fromMac: Bool)?
    @ObservationIgnored private var opened: Set<String> = []
    /// The ceiling: the choice's own, or (debug builds) `-CounterpartLibraryCeiling <bytes>` for the eviction UI test.
    nonisolated static var ceiling: Int64? {
        #if DEBUG
        let bytes = UserDefaults.standard.integer(forKey: "CounterpartLibraryCeiling")
        if bytes > 0 { return Int64(bytes) }
        #endif
        return nil
    }
    /// At most this many files at once, so a list of 40 projects never floods a slow link.
    static let width = 3

    /// `watchesLink` false (tests): the link is only what `linkChanged` says.
    init(client: CompanionClient, watchesLink: Bool = true) {
        self.client = client
        defer { refreshUsage() }
        guard watchesLink else { return }
        monitor.pathUpdateHandler = { [weak self] path in
            Task { @MainActor in
                guard let self else { return }
                self.linkChanged(expensive: path.isExpensive, constrained: path.isConstrained)
            }
        }
        monitor.start(queue: DispatchQueue(label: "counterpart.library.path"))
    }

    /// The link changed (NWPathMonitor; tests call it directly). Back on Wi-Fi, what waited for it comes now; on cellular
    /// or Low Data Mode, what is still queued is checked again before it starts (`drain`).
    func linkChanged(expensive: Bool, constrained: Bool) {
        let changed = self.expensive != expensive || self.constrained != constrained
        self.expensive = expensive; self.constrained = constrained
        if changed { reconsider() }
    }

    /// Files queued or in flight, by `project#name#version` (tests).
    var pending: Set<String> { Set(transfers.keys).union(queue.map(Self.key)) }
    /// Whether a fill is fetching now (tests).
    var isFilling: Bool { !transfers.isEmpty || !queue.isEmpty }

    /// Which Mac's library is in use, from a pairing that was read: another Mac's is cleared. Nothing else clears it here:
    /// a failed or locked read, or a Mac that wants pairing again, is not the person forgetting the Mac (board X96).
    /// The Mac is who it is by its pin (`KnownProjects.key`, the saved list's key too), not by an address, and an expired
    /// credential is still the same Mac: its library stays readable while it wants pairing again.
    func paired(_ status: PairingStatus?, fixture: Bool) {
        guard let status else { return }
        guard let mac = fixture ? "fixture" : KnownProjects.key(for: status), pairedMac != mac else { return }
        stop()
        opened = []
        last = nil
        pairedMac = mac
        library.use(mac: mac)
        refreshUsage()
    }

    /// Forget This Mac: everything kept goes.
    func forgot() {
        stop()
        pairedMac = nil
        library.unpair(); opened = []; last = nil
        refreshUsage()
    }

    /// The person opened a project's page: it is the last to be evicted, and its plates, question photo and (when kept)
    /// scan join the fill.
    func opened(_ id: String) {
        library.opened(id)
        if opened.insert(id).inserted { reconsider() }
    }

    isolated deinit {
        monitor.cancel()
        for task in transfers.values { task.cancel() }
    }

    /// The foreground page owns its own transfer. Only the speculative library fill stops here.
    func setActive(_ value: Bool) {
        guard active != value else { return }
        active = value
        if value { reconsider() } else { stop() }
    }

    private func stop() {
        for task in transfers.values { task.cancel() }
        transfers.removeAll()
        queue.removeAll()
        lastCheck = nil
    }

    private func reconsider() {
        lastCheck = nil
        if let last { fill(last.projects, fromMac: last.fromMac) }
    }

    /// Compare the inputs to LibraryPlan, never progress, elapsed time or the rest of a print record.
    /// Recheck periodically on incoming changes so missing files and failed downloads can recover.
    private static func sameMedia(_ lhs: Project, _ rhs: Project) -> Bool {
        lhs.id == rhs.id && lhs.mediaVersion == rhs.mediaVersion
            && lhs.current?.model == rhs.current?.model && lhs.picturePath == rhs.picturePath
            && lhs.pictures == rhs.pictures && lhs.plates == rhs.plates
            && lhs.openAsk?.id == rhs.openAsk?.id && lhs.openAsk?.photo == rhs.openAsk?.photo
            && lhs.scan == rhs.scan && lhs.scanFiles == rhs.scanFiles
    }

    func fill(_ projects: [Project], fromMac: Bool) {
        guard library.isActive else { return }
        let previous = last
        last = (projects, fromMac)
        guard active else { return }
        if let previous, let lastCheck, lastCheck.duration(to: .now) < .seconds(60),
           fromMac == previous.fromMac, projects.elementsEqual(previous.projects, by: Self.sameMedia) { return }
        lastCheck = .now
        if fromMac {
            // Only an authoritative list can delete a project. Stop its transfers before pruning.
            let ids = Set(projects.map(\.id))
            opened.formIntersection(ids)
            for key in Array(transfers.keys) where !ids.contains(String(key.prefix(while: { $0 != "#" }))) {
                transfers.removeValue(forKey: key)?.cancel()
            }
            library.prune(keeping: ids)
        }
        let seen = opened.union(projects.compactMap { library.lastOpened($0.id) != nil ? $0.id : nil })
        let wants = LibraryPlan.wants(projects, opened: seen, keep: keep)
        // Rebuild only what has not started, in priority order. Preserve active downloads on slow links.
        var queued = Set(transfers.keys)
        queue = wants.filter {
            LibraryPlan.fetches($0, keep: keep, expensive: expensive, constrained: constrained)
                && queued.insert(Self.key($0)).inserted
                && library.file(project: $0.project.id, name: $0.name, version: $0.project.mediaVersionNumber) == nil
                && !library.isTooLarge(project: $0.project.id, name: $0.name, version: $0.project.mediaVersionNumber)
        }.reversed()
        if !queue.isEmpty { MediaTrace.record("library.fill", ["files": String(queue.count)]) }
        drain()
    }

    nonisolated private static func key(_ want: LibraryPlan.Want) -> String { "\(want.project.id)#\(want.name)#\(want.project.mediaVersionNumber)" }

    private func drain() {
        while transfers.count < Self.width, let want = queue.popLast() {
            let key = Self.key(want)
            transfers[key] = Task { [weak self, client] in
                guard !Task.isCancelled else { return }
                // A link transition can happen between scheduling this task and its first instruction.
                if let keep = self?.keep, LibraryPlan.fetches(want, keep: keep, expensive: self?.expensive ?? true,
                                                            constrained: self?.constrained ?? true) {
                    _ = try? await client.download(want.project, want.name)
                }
                guard !Task.isCancelled, let self else { return }
                self.transfers[key] = nil
                if self.transfers.isEmpty && self.queue.isEmpty {
                    self.library.evict(keep: self.keep, ceiling: Self.ceiling)
                    self.refreshUsage()
                } else { self.drain() }
            }
        }
    }

    /// Settings → Clear: this Mac's files go; the next list fills it again.
    func clear() {
        stop()
        library.clear()
        refreshUsage()
    }

    func refreshUsage() { usage = library.usage }
}
