import SwiftUI
import CounterpartKit

/// The projects and printers the paired Mac has, kept current while they're on screen: the event long poll when the
/// Mac serves it, and a refresh every few seconds while anything runs otherwise.
@MainActor @Observable final class ProjectsStore {
    let mac: MacConnection
    let pairingClient: PairingClient
    var projects: [Project] = []
    var loaded = false
    /// The Mac's whole list arrived in this session (not the saved copy, not one project read on its own): only then may a
    /// project missing from `projects` be taken as deleted (#720: a launch into one project's page read that project alone,
    /// and the library let every other project's files go).
    private(set) var listedFromMac = false
    var error: CompanionError?
    var catalog: PrinterCatalog?
    var printerProblem: String?
    /// Settings → Printers → Default printer: the choice being saved, or why the last one wasn't (#913). Kept here because
    /// Settings and the Printers sheet both show it.
    private(set) var defaultPrinterChange = DefaultPrinterChange()
    @ObservationIgnored private var printerReads = PrinterReads()
    /// Whether the Mac is answering: the one value Home, the sidebar and Settings all read (`MacLink`).
    var link = MacLink.checking
    /// The Mac answered the last request (nil until one has).
    var reachable: Bool? { link.reachable }
    /// The one fact every screen reads (board X100): what is shown is what this phone already had, because the Mac isn't
    /// answering, or because it was restored and the Mac hasn't answered yet. Nothing that needs the Mac can be pressed
    /// then (it says why, or queues), and nothing restored counts on as if it were live.
    var away: Bool { link == .notAnswering || (restoredUnconfirmed && link == .checking) }
    /// Restored from the saved copy and not yet confirmed by an answer.
    private(set) var restoredUnconfirmed = false
    /// When what is shown is from: one project's time, or the newest the phone has.
    func heardAt(_ id: String? = nil) -> Date? { id.flatMap { heard[$0] } ?? heard.values.max() }
    /// The one line every screen shows while `away`.
    func awayLine(_ id: String? = nil) -> String {
        KnownProjects.awayLine(heard: heardAt(id), checking: link == .checking)
    }

    /// The Mac replied, so nothing is wrong with the connection any more.
    private func answered() {
        let recovered = link.reachable != true
        link.answered()
        restoredUnconfirmed = false
        if recovered { models.recover() }
        if let shown = error, shown.isUnreachable || shown.needsPairing { error = nil }
    }

    /// A request failed. A connection failure (the Mac didn't answer, or wants pairing again) is the whole app's
    /// problem and shows in the banner; any other refusal is that request's own and proves the Mac answered.
    func requestFailed(_ failure: CompanionError) {
        if failure.isUnreachable || failure.needsPairing { link.failed(failure); error = failure } else { answered() }
    }
    var canScan = false
    /// Scans stopped after keeping photos, by project: still on this phone, shown as "Scan stopped · 9 photos kept".
    var stoppedScans: [String: MacConnection.StoppedScan] = [:]
    /// Finished scans still only on this phone: their projects offer Send even though the Mac has no scan yet.
    var readyScans: Set<String> = []
    func refreshStoppedScans() { stoppedScans = stoppedSource?() ?? mac.stoppedScans(); readyScans = mac.readyScanProjects() }
    /// Tests: the stopped scans this phone keeps, in place of the capture store.
    @ObservationIgnored var stoppedSource: (() -> [String: MacConnection.StoppedScan])?
    /// What the last list started with the Mac (declares, forgets, a stranded scan's turn), so a test can wait for it.
    @ObservationIgnored private(set) var macWork: Task<Void, Never>?
    /// Projects this phone is sending a stranded stopped scan to by itself (#825), with its photo count, for the card.
    var recoveringScans: [String: Int] = [:]
    /// The photos of a stranded scan this phone is sending to the project now (#825), for its card.
    func recovering(_ id: String) -> Int? {
        #if DEBUG
        // `-CounterpartRecoveringScan 68` (scripts/ux_screens.py): the asking plush shows a stranded scan being sent.
        if Fixtures.folder != nil, id == Fixtures.ids.plush, let photos = Int(UserDefaults.standard.string(forKey: "CounterpartRecoveringScan") ?? "") {
            return photos
        }
        #endif
        return recoveringScans[id]
    }
    /// "Scan stopped · 9 photos kept", while the project hasn't been sent.
    func stoppedScanWords(_ project: Project) -> String? {
        guard project.state == .new, let stopped = stoppedScans[project.id] else { return nil }
        return "Scan stopped · \(stopped.photos) photo\(stopped.photos == 1 ? "" : "s") kept"
    }
    /// A scan kept on this phone (stopped or finished but unsent), in the words its card and row show.
    func localScanWords(_ project: Project) -> String? {
        if let stopped = stoppedScanWords(project) { return stopped }
        guard project.state == .new, !project.hasScan, readyScans.contains(project.id) else { return nil }
        return "Scan saved · send to your Mac"
    }
    /// Projects this phone is still sending files to: they show "Sending to your Mac".
    var sending: Set<String> = [] {
        didSet {
            sendProgress = sendProgress.filter { sending.contains($0.key) }
            sendCounts = sendCounts.filter { sending.contains($0.key) }
        }
    }
    /// How much of a send has reached the Mac (0…1): a walk-around's every photo can take a while.
    var sendProgress: [String: Double] = [:]
    /// How many files of an active send have reached the Mac (`arrived` of `total`).
    var sendCounts: [String: (arrived: Int, total: Int)] = [:]
    /// A project whose page should open Ask for changes with "After printing: " started: Needs Changes was
    /// pressed on its finished Printing screen. The page takes it once.
    var askAfterPrinting: String?
    /// Why a send stopped, until it's tried again.
    var sendFailures: [String: String] = [:]
    /// Changes asked for while the Mac was working, sent when its pass ends (kept across launches).
    var corrections = CorrectionQueue(saved: UserDefaults.standard.dictionary(forKey: "CounterpartQueuedNotes")) {
        didSet { UserDefaults.standard.set(corrections.saved, forKey: "CounterpartQueuedNotes") }
    }
    /// The companion's capability flags (`genericConfirmations` means the Mac can answer any printer question).
    var macCapabilities: Set<String> = []
    /// Whether `macCapabilities` came from a live `/health` reply this session (false when the Mac hasn't answered yet).
    var capabilitiesLoaded = false
    /// Bumped by `settings.changed`: Settings reads again.
    var settingsChanges = 0
    var mcpCopies: [MCPPackageCopies]?
    var mcpCopiesProblem: String?
    /// What each printer MCP's update is doing, from `mcp.update.*` events and the Update reply. Set through `recordMCPUpdate`.
    private(set) var mcpUpdates: [String: MCPUpdateProgress] = [:]
    /// A wait (120 s) or an update under way (35 min) that hears nothing more says so and offers Update again (the Mac's clock, CounterpartKit).
    @ObservationIgnored let mcpWaits = MCPUpdateWaits()
    /// Each Use Counterpart’s pressed this session, by install, with its package: how it ended stays on that MCP's row (#775).
    var attemptedMcpMoves: [String: String] = [:]
    /// What each printer last reported loaded.
    var spools: [String: LoadedSpools] = [:]
    /// The Mac serves `/v1/events`; false after it answered "not supported".
    var events: Bool?
    var onPair: () -> Void = {}

    /// The 3D models project pages draw, fetched here rather than by the page (`ModelFiles`).
    let models: ModelFiles

    init(mac: MacConnection, pairing: PairingClient) {
        self.mac = mac; self.pairingClient = pairing
        models = ModelFiles(stored: { [client = mac.client] project, path in client.stored(project, path) }) { project, path in
            guard let file = try await mac.download(project, path) else { throw CompanionError(code: "download-failed", message: "That file couldn't be saved on this phone.") }
            return file
        }
        mac.onSendProgress = { [weak self] id, share in
            guard let self, self.sending.contains(id) else { return }
            self.sendProgress[id] = share
        }
        mac.onSendCounts = { [weak self] id, arrived, total in
            guard let self, self.sending.contains(id) else { return }
            self.sendCounts[id] = (arrived, total)
        }
        #if DEBUG
        // UI tests: a wait that never hears from the canned Mac expires within the test.
        if Fixtures.folder != nil, let seconds = ProcessInfo.processInfo.environment["COUNTERPART_MCP_WAIT_SECONDS"].flatMap(Double.init) {
            mcpWaits.waitingLimit = .milliseconds(Int(saturating: seconds * 1000))
        }
        #endif
    }

    /// Every change of an MCP update's state, from an event or an Update reply. A wait or an update under way that
    /// hears nothing more becomes a sentence and Update and Move are offered again (nothing in an update waits
    /// forever).
    func recordMCPUpdate(_ mcpId: String, _ progress: MCPUpdateProgress?) {
        mcpUpdates[mcpId] = progress
        let phase: MCPUpdateWaits.Phase? = progress?.state == "waiting" ? .waiting : progress?.state == "started" ? .started : nil
        mcpWaits.note(mcpId, phase) { [weak self] in
            guard let self, self.mcpUpdates[mcpId]?.isRunning == true else { return }
            self.recordMCPUpdate(mcpId, .unheard)
        }
    }

    func project(_ id: String) -> Project? { projects.first { $0.id == id } }

    func words(_ project: Project) -> ProjectWords {
        ProjectWords(project, sending: sending.contains(project.id), localScan: readyScans.contains(project.id), printerName: printerName(project),
                     projectSettings: projectSettings)
    }

    /// Why a printer's spools couldn't be read, in the Mac's words, until a read works.
    private(set) var spoolProblems: [String: String] = [:]
    /// The newest spool read started for each printer: an older one that ends later is dropped.
    @ObservationIgnored private var spoolReads: [String: Int] = [:]

    /// Spools for the printers (or one of them), read fresh each time: spools get swapped. A Mac with `printerFilaments`
    /// reads the printer itself, with no project needed. An older one reports them for a project's printer, so this asks
    /// through a project that uses each one. A printer that is off answers nothing, so it isn't asked.
    func loadSpools(only id: String? = nil) async {
        let direct = macCapabilities.contains("printerFilaments")
        for destination in catalog?.destinations ?? [] where destination.capabilities?.filaments != "none" && !destination.isOffline {
            guard id == nil || destination.id == id else { continue }
            let project = direct ? nil : projects.first { catalog?.printerId(for: $0.printerDestinationId) == destination.id }
            guard direct || project != nil else { continue }
            let read = (spoolReads[destination.id] ?? 0) + 1
            spoolReads[destination.id] = read
            do {
                let reported = if let project { try await mac.filaments(project.id) } else { try await mac.printerFilaments(destination.id) }
                guard !Task.isCancelled else { return }
                // The default may have changed while this read ran: another printer's spools are never this one's. What this
                // printer reports now replaces what it reported before, also when nothing can be chosen (#912).
                guard spoolReads[destination.id] == read, let loaded = try? reported.checked(for: destination.id) else { continue }
                spools[destination.id] = loaded; spoolProblems[destination.id] = nil
            } catch {
                guard !Task.isCancelled else { return }
                if spoolReads[destination.id] == read { spoolProblems[destination.id] = (error as? CompanionError ?? .unreachable).message }
            }
        }
    }

    /// Tells a printer what is in a slot it can't read by itself: a Filament Library filament, or nothing (`nil`).
    func declareSlot(_ address: SpoolSlotAddress, on printer: String, library: String?) async throws {
        let reported = try await mac.setPrinterSlot(printer, address, library: library)
        spoolReads[printer, default: 0] += 1
        if let loaded = try? reported?.checked(for: printer) { spools[printer] = loaded; spoolProblems[printer] = nil }
        else { await loadSpools(only: printer) }
    }

    /// The project printing (or getting ready) on this printer, if any.
    func printing(on destinationId: String) -> Project? {
        projects.first { ($0.print?.destinationId ?? $0.print?.destination?.id ?? $0.printerDestinationId) == destinationId
            && [.printing, .preparing].contains(words($0).phase) }
    }

    func printerName(_ project: Project) -> String? {
        project.print?.destination?.name ?? catalog?.resolved(project.printerDestinationId)?.name
    }

    /// "Mac mini connected · 2 printers ready"
    var homeSubtitle: String {
        let mac = macName ?? "Your Mac"
        let connection = reachable == false ? "\(mac) isn't answering" : reachable == true ? "\(mac) connected" : mac
        guard let catalog = catalog, !catalog.destinations.isEmpty else { return connection }
        // What the printers are doing: printing first ("Bambu Lab P1S printing"), then how many are ready.
        // Printing, not getting ready: a print the printer is still preparing isn't "printing" yet.
        let printing = catalog.destinations.filter { destination in
            destination.state == "printing" || (self.printing(on: destination.id).map { words($0).phase == .printing } ?? false)
        }
        // The listed name (the person's, else what the MCP calls it), as the Mac says it: `model` is a config code (#766).
        if printing.count == 1 { return "\(connection) · \(printing[0].name) printing" }
        if printing.count > 1 { return "\(connection) · \(printing.count) printers printing" }
        let count = catalog.destinations.count
        let ready = catalog.destinations.filter { $0.isReady == true }.count
        if ready == 0 { return "\(connection) · \(count) \(count == 1 ? "printer" : "printers")" }
        return "\(connection) · \(ready) \(ready == 1 ? "printer" : "printers") ready"
    }

    /// Said beside a starter's Add button before any tap, when the store already knows the Mac isn't answering (F6).
    var starterUnavailableMessage: String? {
        reachable == false ? "Your Mac isn't answering. Check it's on and awake, then try again." : nil
    }

    /// Printers that are offline or need an MCP update.
    var printerProblems: Int {
        catalog?.destinations.filter { $0.isOffline || $0.capabilities?.update != nil }.count ?? 0
    }

    var printersLabel: String {
        printerProblems == 0 ? "Printers" : "Printers, \(printerProblems) \(printerProblems == 1 ? "needs" : "need") attention"
    }

    var anyRunning: Bool { projects.contains { words($0).busy } || !sending.isEmpty }

    private var reads = ProjectReads()

    // MARK: What this phone already has (board X100)

    /// When the Mac last answered with each project (`KnownProjects`): a page shown while the Mac isn't answering says it.
    var heard: [String: Date] = [:]
    @ObservationIgnored private var known: KnownProjects?
    nonisolated static var knownFile: URL {
        #if DEBUG
        if Fixtures.keepsLibrary, let folder = Fixtures.folder { return folder.appending(path: "known-projects.json") }
        #endif
        return URL.applicationSupportDirectory.appending(path: "Counterpart/known-projects.json")
    }
    /// The paired Mac, so one Mac's copy is never shown as another's. The canned Mac of the UI tests
    /// (`-CounterpartFixtures`) keeps it in memory only, so one test's projects never reach the next.
    private var knownMac: String? {
        #if DEBUG
        if Fixtures.folder != nil { return Fixtures.keepsLibrary ? "fixture" : nil }
        #endif
        // Who the Mac is, not whether its credential works today: an expired pairing is still this Mac (audit row 6,
        // X115), so its saved list stays until Forget or another Mac.
        return KnownProjects.key(for: connection)
    }

    /// Before the first list arrives: the projects this phone last heard from this Mac, so Home and a project page open
    /// at once from them on a slow or dropped link (a relaunch included). The list replaces them when it comes.
    func restoreKnown() {
        forgetOtherMacsCopy()
        guard projects.isEmpty, let mac = knownMac, let saved = KnownProjects.load(from: Self.knownFile, mac: mac) else { return }
        known = saved
        projects = saved.projects
        heard = saved.heard
        restoredUnconfirmed = !saved.projects.isEmpty
    }

    private func remember(listed: [Project]? = nil, one: Project? = nil, forget: String? = nil) {
        let now = Date()
        if let listed { for project in listed { heard[project.id] = now } }
        if let one { heard[one.id] = now }
        if let forget { heard[forget] = nil }
        guard let mac = knownMac else { return }
        var copy = known?.mac == mac ? known! : KnownProjects(mac: mac)
        if let listed { copy.heard(listed, at: now) }
        if let one { copy.heard(one, at: now) }
        if let forget { copy.forget(forget) }
        known = copy
        saveKnownSoon()
    }

    /// The copy is written off the main actor, at most every few seconds: the latest one wins (review S2).
    @ObservationIgnored private var pendingSave: Task<Void, Never>?
    private func saveKnownSoon() {
        pendingSave?.cancel()
        pendingSave = Task { [weak self] in
            try? await Task.sleep(for: .seconds(2))
            guard !Task.isCancelled, let copy = self?.known else { return }
            await Task.detached(priority: .utility) { copy.save(to: ProjectsStore.knownFile) }.value
        }
    }

    /// Nothing paired, or another Mac paired now: the saved copy is not this Mac's, so it goes (unpair, a new pairing).
    /// Only a pairing that was read says so: a Keychain read that failed (a locked phone) is not Forget (board X96).
    private func forgetOtherMacsCopy() {
        #if DEBUG
        if Fixtures.folder != nil { return }
        #endif
        guard let owner = KnownProjects.owner(of: Self.knownFile), let status = try? pairingClient.store.status(),
              owner != KnownProjects.key(for: status) else { return }
        pendingSave?.cancel(); known = nil
        try? FileManager.default.removeItem(at: Self.knownFile)
    }

    // MARK: Reading

    func load() async {
        if !loaded { restoreKnown() }
        let ticket = reads.start()
        do {
            let latest = try await mac.list()
            guard !Task.isCancelled, reads.isCurrent(ticket) else { return }
            projects = reads.merge(latest, ticket: ticket, current: projects); error = nil; answered()
            listedFromMac = true
            remember(listed: latest)
            refreshStoppedScans()
            for project in projects where corrections.pending(project.id) != nil { sendQueuedNote(project) }
            // A stranded scan goes only to a Mac that says it takes one (review of #831, F3): learn that first.
            if !stoppedScans.isEmpty, macCapabilities.isEmpty { await loadCapabilities() }
            let stranded = strandedScans(latest)
            // The Mac answered: any Remove it hasn't heard, then any stopped scan it hasn't acknowledged, goes now (#801, #819),
            // only onto a project still a draft (review of #831, F2), then a scan stranded before the fix to the project
            // asking for it (#825).
            if MacConnection.hasPendingWithMac || !stranded.isEmpty {
                let mac = mac, stopped = stoppedScans
                let kept: (String) -> MacConnection.KeptScan? = { id in stopped[id].map { .stopped(run: $0.run, photos: $0.photos) } }
                macWork = Task {
                    if MacConnection.hasPendingWithMac { await mac.retryPendingDeclares(listed: latest, kept: kept) }
                    for scan in stranded { await sendStranded(scan) }
                }
            }
        } catch let failure as CompanionError {
            guard !Task.isCancelled, reads.isCurrent(ticket), failure.code != "cancelled" else { return }
            // The list couldn't be read: the banner says why, whatever the reason.
            link.failed(failure); error = failure
        } catch { if !Task.isCancelled, reads.isCurrent(ticket) { requestFailed(.unreachable) } }
        guard !Task.isCancelled, reads.isCurrent(ticket) else { return }
        loaded = true
    }

    @discardableResult func reload(_ id: String) async -> CompanionError? {
        let ticket = reads.start()
        do {
            let latest = try await mac.get(id)
            guard !Task.isCancelled, reads.isCurrent(ticket) else { return .cancelled }
            answered()
            if reads.accept(id, ticket: ticket) { show(latest); remember(one: latest) }
            return nil
        } catch {
            guard !Task.isCancelled, reads.isCurrent(ticket) else { return .cancelled }
            let failure = error as? CompanionError ?? .unreachable
            // Every failure says something about the link: the Mac didn't answer, wants pairing again, or answered
            // with a refusal (which ends a stale "isn't answering").
            if failure.code != "cancelled" { requestFailed(failure) }
            if failure.code == "not-found" {
                guard reads.accept(id, ticket: ticket) else { return .cancelled }
                answered()
                remove(id)
            }
            return failure
        }
    }

    /// A deletion has no project left to fetch. Tombstone it so an older reply cannot restore it.
    func receive(_ event: CounterpartEvent) async {
        if let project = event.projectId {
            if event.type == "project.deleted" { remove(project) }
            else { await reload(project) }
        } else if event.type.hasPrefix("mcp.update.") {
            if let id = event.data?.mcpId { recordMCPUpdate(id, MCPUpdateProgress(event)) }
            await loadPrinters()
        } else if event.type == "settings.changed" {
            settingsChanges += 1
            // The default printer comes with the printers, not with the settings (#913).
            if event.changesDefaultPrinter { await readPrinters() }
        }
    }

    /// The Mac keeps Project Settings: status, Did it fit?, Done.
    var projectSettings: Bool { macCapabilities.contains("projectSettings") }
    var projectRename: Bool { macCapabilities.contains("projectRename") }
    var targetPrinterOnCreate: Bool { macCapabilities.contains("targetPrinterOnCreate") }
    var makeFromScanPhotos: Bool { macCapabilities.contains("makeFromScanPhotos") }

    /// Hide from Home, or show again. A Mac whose settings carry `archived` keeps the status exactly; an older one
    /// gets back the status that was under it.
    func archive(_ project: Project, _ archived: Bool) async throws -> Project? {
        if project.settings?.archived != nil { return try await mac.client.setArchived(project.id, archived) }
        return try await mac.client.setStatus(project.id, archived ? .archived : project.statusUnderneath)
    }

    func loadCapabilities() async {
        guard let health = try? await mac.client.health() else { return }
        macCapabilities = health.capabilities
        capabilitiesLoaded = true
        // The Mac's real name ("Mac mini"), when it says so: a pairing link doesn't always carry it.
        if let name = health.name, name != macName { UserDefaults.standard.set(name, forKey: Self.macNameKey); macNameChanges += 1 }
    }
    /// Bumped when the Mac's name is learned, so views reading `macName` refresh.
    var macNameChanges = 0

    /// Reads the printers. A read that began before a newer answer (a default just saved), or before this phone was
    /// paired with another Mac, is dropped. Returns whether the Mac answered.
    @discardableResult private func readPrinters() async -> Bool {
        let read = printerReads.start()
        do {
            let latest = try await mac.printers()
            guard !Task.isCancelled, printerReads.accept(read) else { return true }
            let previous = savedDefaultPrinter
            show(latest)
            await refreshProjectDefaults(after: previous)
            return true
        } catch {
            guard !Task.isCancelled, printerReads.isCurrent(read) else { return false }
            if catalog == nil { printerProblem = "Couldn't read the printers configured on your Mac." }
            return false
        }
    }

    private func refreshProjectDefaults(after previous: String?) async {
        // An unpinned project's saved spool is projected by the Mac for the current printer.
        guard previous != savedDefaultPrinter, projects.contains(where: {
            $0.printerDestinationId == nil && $0.settings?.printDefaults != nil
        }) else { return }
        await load()
    }

    private func show(_ latest: PrinterCatalog) {
        catalog = latest; printerProblem = nil
        defaultPrinterChange.listed(savedDefaultPrinter)
    }

    /// The default the Mac has saved, as the printer it is listed as now.
    var savedDefaultPrinter: String? { catalog.map { $0.printerId(for: nil) } }

    /// Saves the printer for projects without their own (#913). Projects with their own keep it: nothing about any project
    /// is sent. What shows as the default afterwards is always what the Mac says it is.
    func setDefaultPrinter(_ id: String) async {
        guard macCapabilities.contains("defaultPrinter"), defaultPrinterChange.begin(id, saved: savedDefaultPrinter) else { return }
        let connection = startRequest()
        do {
            let latest = try await mac.setDefaultPrinter(id)
            guard reads.isCurrent(connection) else { return }
            answered()
            // Its answer is the newest word on the printers: a read already under way can't put the old default back.
            printerReads.supersede()
            let previous = savedDefaultPrinter
            show(latest)
            if savedDefaultPrinter == id { defaultPrinterChange.finish() }
            else { defaultPrinterChange.fail(DefaultPrinterChange.kept(latest.destination(savedDefaultPrinter)?.name), saved: savedDefaultPrinter) }
            await refreshProjectDefaults(after: previous)
        } catch {
            guard reads.isCurrent(connection) else { return }
            let failure = error as? CompanionError ?? .unreachable
            // Refused, or no answer came: read what the Mac has now before saying anything.
            let answers = await readPrinters()
            guard reads.isCurrent(connection) else { return }
            if answers { answered() } else if failure.code != "cancelled" { requestFailed(failure) }
            defaultPrinterChange.fail(failure.message, saved: savedDefaultPrinter)
        }
    }

    func loadPrinters() async {
        await readPrinters()
        // One copy refresh, even if the printer list failed. An MCP change can move the canonical printer ID.
        await loadMCPCopies()
    }

    func loadMCPCopies(retry: Bool = false) async {
        guard macCapabilities.contains("mcpCopies") else { mcpCopies = nil; return }
        let ticket = startRequest()
        do {
            let copies = try await mac.client.mcpCopies(retry: retry)
            guard requestIsCurrent(ticket) else { return }
            mcpCopies = copies; mcpCopiesProblem = nil
        } catch {
            guard requestIsCurrent(ticket) else { return }
            mcpCopiesProblem = "Couldn’t refresh the printer software copies."
        }
    }

    func startRequest() -> Int { reads.start() }

    /// Resetting the connection invalidates commands; accepting a newer display snapshot does not.
    func requestIsCurrent(_ ticket: Int) -> Bool { !Task.isCancelled && reads.isCurrent(ticket) }

    /// A refresh can overtake draft creation. Keep its newer state without dropping the requested Send.
    func prepareDraftSend(_ returned: Project, ticket: Int) -> Project? {
        guard requestIsCurrent(ticket) else { return nil }
        replace(returned, ticket: ticket)
        // Either reply can establish that Start already succeeded; never upload that draft again.
        if returned.state != .new { return returned }
        return project(returned.id) ?? returned
    }

    @discardableResult func replace(_ project: Project, ticket: Int) -> Bool {
        guard reads.accept(project.id, ticket: ticket) else { return false }
        show(project); remember(one: project)
        return true
    }

    private func show(_ project: Project) {
        if let index = projects.firstIndex(where: { $0.id == project.id }) { projects[index] = project } else { projects.insert(project, at: 0) }
        sendQueuedNote(project)
    }

    func queue(note: String, for id: String, messageId: String? = nil, reasoningEffort: String? = nil) {
        let photos = projects.first(where: { $0.id == id }).flatMap { corrections.availablePhotos($0) }
        corrections.add(note, for: id, photos: photos, messageId: messageId, reasoningEffort: reasoningEffort)
    }

    /// A change asked for during a pass goes in as soon as the Mac can take it.
    private func sendQueuedNote(_ project: Project) {
        guard let note = corrections.due(project), !correcting.contains(project.id), project.pendingFollowup == nil else { return }
        correcting.insert(project.id)
        Task {
            defer { correcting.remove(project.id) }
            do {
                let ticket = startRequest()
                let next = try await mac.correct(project.id, note, photoNames: corrections.messages[project.id]?.first?.photos, messageId: corrections.dueId(project.id), reasoningEffort: corrections.dueReasoningEffort(project.id))
                corrections.sent(note, for: project.id)
                sendFailures[project.id] = nil
                guard replace(next, ticket: ticket) else { return }
                correcting.remove(project.id)
                sendQueuedNote(next)
            } catch let failure as CompanionError where CorrectionQueue.waits(failure) {
                // Another device started a step; keep the saved note until that step ends.
            } catch let failure as CompanionError {
                corrections.fail(project.id, message: failure.message)
                sendFailures[project.id] = failure.message
            } catch {
                corrections.fail(project.id, message: CompanionError.unreachable.message)
                sendFailures[project.id] = CompanionError.unreachable.message
            }
        }
    }
    func retryQueuedChange(_ project: Project) {
        corrections.retry(project.id); sendFailures[project.id] = nil
        sendQueuedNote(project)
    }
    func discardQueuedChange(_ project: Project) {
        if let note = corrections.entries[project.id]?.first { corrections.sent(note, for: project.id) }
        sendFailures[project.id] = nil
        sendQueuedNote(project)
    }
    private var correcting: Set<String> = []
    func remove(_ id: String) { reads.remove(id); corrections.remove(id); projects.removeAll { $0.id == id }; remember(forget: id) }

    /// Clears everything read from the previous Mac.
    func reset() {
        reads.reset()
        printerReads.supersede(); defaultPrinterChange = .init()
        models.reset()
        known = nil; heard = [:]
        projects = []; loaded = false; listedFromMac = false; error = nil; catalog = nil; printerProblem = nil; link = .checking; events = nil; spools = [:]; spoolProblems = [:]; for id in spoolReads.keys { spoolReads[id, default: 0] += 1 }; macCapabilities = []; capabilitiesLoaded = false; mcpUpdates = [:]; mcpWaits.forget(); attemptedMcpMoves = [:]; mcpCopies = nil; mcpCopiesProblem = nil
        stoppedScans = [:]; readyScans = []; sendFailures = [:]; recoveringScans = [:]
        restoredUnconfirmed = false
        // A pairing reset shows nothing from before it. The next load restores this Mac's own copy, if it has one, and
        // removes one that belongs to another Mac or to no pairing at all.
        forgetOtherMacsCopy()
    }

    /// One consumer for the visible app: events when served, otherwise a refresh every 30 s.
    /// Detail screens read this store rather than starting their own polling loops.
    func follow() async {
        if events != false {
            do {
                let client = mac.client
                for try await update in EventStream(feed: LongPollEventFeed(client: client), healthy: { await client.answers() }).projectUpdates {
                    guard !Task.isCancelled else { return }
                    events = true
                    switch update {
                    case .resync: await load(); await loadPrinters()
                    case .event(let event):
                        answered()
                        await receive(event)
                    }
                }
            } catch let failure as CompanionError {
                if failure.isUnsupported { events = false }
                if failure.needsPairing { requestFailed(failure); return }
            } catch {}
        }
        while !Task.isCancelled {
            try? await Task.sleep(for: .seconds(30))
            guard !Task.isCancelled else { return }
            if UIApplication.shared.applicationState != .background { await load() }
        }
    }

    // MARK: Sending

    /// The project page awaits the reply for its own errors and navigation. Its claim is shared
    /// with New, recovery and any other window showing this draft (#666).
    func sendFromProject(_ id: String) async throws -> Project? {
        if let latest = project(id), latest.state != .new { return latest }
        guard sending.insert(id).inserted else { return nil }
        defer { sending.remove(id) }
        sendFailures[id] = nil
        return try await mac.sendProject(id, photos: MacConnection.pendingPhotos(id))
    }

    func startIncompleteCapture(_ id: String, capture: Project.IncompleteCapture) async throws -> Project? {
        guard macCapabilities.contains("allowIncompleteCapture"), capture.enough, capture.canStart,
              project(id)?.incompleteCapture == capture, sending.insert(id).inserted else { return nil }
        defer { sending.remove(id) }
        sendFailures[id] = nil
        return try await mac.startIncompleteCapture(id, capture: capture)
    }

    /// A finished scan uploading while its use is still being chosen. It starts no pass.
    private var uploadTasks: [String: Task<Void, Never>] = [:]
    func beginUpload(_ id: String, _ body: @escaping @MainActor () async throws -> Void) {
        guard uploadTasks[id] == nil, !sending.contains(id) else { return }
        sending.insert(id)
        sendFailures[id] = nil
        uploadTasks[id] = Task { @MainActor in
            defer { sending.remove(id); uploadTasks[id] = nil }
            do { try await body(); await reload(id) }
            catch let failure as CompanionError {
                if failure.code != "cancelled" { sendFailures[id] = failure.message }
                if failure.needsPairing { onPair() }
                await reload(id)
            } catch {
                sendFailures[id] = CompanionError.unreachable.message
                await reload(id)
            }
        }
    }

    /// Send once an upload already under way settles; a cut-short upload is simply resumed by the send.
    func sendAfterUpload(_ id: String, _ body: @escaping @MainActor () async throws -> Void) async {
        if let task = uploadTasks[id] {
            Task { @MainActor in
                await task.value
                await sendInBackground(id, body)
            }
        } else {
            await sendInBackground(id, body)
        }
    }

    /// Sends a new project's files after its sheet has closed. The project shows Sending until they land,
    /// then the Mac starts. A send cut short is finished from the project page, or when it's next opened.
    func sendInBackground(_ id: String, _ body: @escaping @MainActor () async throws -> Void) async {
        guard !sending.contains(id) else { return }
        sending.insert(id)
        sendFailures[id] = nil
        Task { @MainActor in
            defer { sending.remove(id) }
            do { try await body() }
            catch let failure as CompanionError {
                if failure.code != "cancelled" { sendFailures[id] = failure.message }
                if failure.needsPairing { onPair() }
                await reload(id)
            } catch {
                sendFailures[id] = CompanionError.unreachable.message
                await reload(id)
            }
        }
    }

    // MARK: A stop stranded by the build before #795 (#825)

    /// From the projects the Mac just listed: a draft's stranded run is recorded to declare (never uploaded or started);
    /// the runs to send are returned. A refusal kept from an earlier send shows on its project while the scan is still
    /// here and the project still asks for it.
    private func strandedScans(_ listed: [Project]) -> [MacConnection.StrandedScan] {
        #if DEBUG
        if Fixtures.folder != nil { return [] }
        #endif
        for (id, message) in MacConnection.recoveryRefusals() {
            guard let project = listed.first(where: { $0.id == id }), MacConnection.asksForScan(project), stoppedScans[id] != nil else {
                MacConnection.setRecoveryRefusal(project: id, message: nil); continue
            }
            if sendFailures[id] == nil { sendFailures[id] = message }
        }
        let stranded = MacConnection.strandedScans(listed, capabilities: macCapabilities, kept: { [stoppedScans] id in
            stoppedScans[id].map { MacConnection.KeptScan.stopped(run: $0.run, photos: $0.photos) }
        }, requested: MacConnection.sendRequested)
        for scan in stranded where scan.action == .declare { MacConnection.declareStranded(scan) }
        return stranded.filter { $0.action == .send }
    }

    /// Sends one stranded scan through the same path as its Send (`sendStoppedScan`): the card says it's sending the photos
    /// it kept, and a refusal shows in the Mac's words.
    private func sendStranded(_ scan: MacConnection.StrandedScan) async {
        guard !sending.contains(scan.project) else { return }
        await sendInBackground(scan.project) { [self] in
            recoveringScans[scan.project] = scan.photos
            defer { recoveringScans[scan.project] = nil }
            try await MacConnection.sendStranded(scan, send: { [mac] id, run in _ = try await mac.sendStoppedScan(id, run: run) })
            await reload(scan.project)
        }
    }

    // MARK: Connection

    var connection: PairingStatus? { try? pairingClient.store.status() }

    /// "Mac mini", from the pairing (the Mac's name, saved when it paired), else "your Mac".
    var macName: String? { _ = macNameChanges; return UserDefaults.standard.string(forKey: Self.macNameKey).flatMap { $0.isEmpty ? nil : $0 } }
    nonisolated static let macNameKey = "CounterpartMacName"
}

/// A printer MCP's update, in words.
struct MCPUpdateProgress: Equatable {
    /// started, waiting, done, failed, current, unresolved, and unheard (a wait that heard nothing more)
    var state: String
    var fromVersion: String?
    var toVersion: String?
    var found: String?
    var log: String?

    init(_ event: CounterpartEvent) {
        state = String(event.type.dropFirst("mcp.update.".count))
        fromVersion = event.data?.fromVersion; toVersion = event.data?.toVersion; log = event.data?.log
    }
    init(_ update: MCPUpdate) { state = update.state; fromVersion = update.fromVersion; toVersion = update.toVersion; found = update.found }
    private init(state: String) { self.state = state }
    /// A wait the companion never ended: its event went missing (MCPUpdateWaits).
    static let unheard = MCPUpdateProgress(state: "unheard")

    var words: String {
        let versions = [fromVersion, toVersion].compactMap { $0 }.joined(separator: " → ")
        switch state {
        case "started": return "Updating" + (versions.isEmpty ? "…" : " \(versions)…")
        case "waiting": return "Updates as soon as Counterpart finishes its work on this printer"
        case "done": return "Updated" + (toVersion.map { " to \($0)" } ?? "")
        case "current": return "Already the latest version"
        case "unresolved": return "Counterpart couldn't tell how this is installed" + (found.map { " (found \($0))" } ?? "") + "."
        case "failed": return "The update didn't finish."
        case "unheard": return MCPUpdateWaits.unheard
        default: return state
        }
    }
    var isRunning: Bool { state == "started" || state == "waiting" }
    /// Work under way now, shown with a spinner. Waiting for a print can take hours: that is the sentence alone.
    var isWorking: Bool { state == "started" }
}

/// The 3D models a project page draws (its result, its scan), fetched by the store rather than the page.
/// A download outlives the page that asked for it, runs once per file and project version (the files are cached per
/// version), retries after a dropped link, and reports how it ended so the page keeps the Mac's picture and says why.
@MainActor @Observable final class ModelFiles {
    /// `failed`: it didn't come (a dropped link, a timeout), tried again by itself when the link returns. `refused`: the Mac
    /// answered and would not give it (not found, not allowed, any refusal but size). `tooLarge`: too large for a phone.
    enum Fetch: Equatable { case loading, ready(URL), failed, refused, tooLarge }
    private(set) var fetches: [String: Fetch] = [:]
    @ObservationIgnored private var running: [String: Task<Void, Never>] = [:]
    @ObservationIgnored private var generations: [String: UUID] = [:]
    @ObservationIgnored private var contexts: [String: MediaTrace.Context] = [:]
    @ObservationIgnored private var demands: [String: (Project, String)] = [:]
    @ObservationIgnored private var active = true
    @ObservationIgnored private let download: (Project, String) async throws -> URL
    /// The waits before each new try after a dropped link or a timeout.
    @ObservationIgnored var pauses: [Duration] = [.seconds(2), .seconds(8)]

    /// The newest copy this phone keeps of a file (`CompanionClient.stored`), drawn while this version comes or when it can't.
    @ObservationIgnored private let stored: (Project, String) -> URL?

    init(stored: @escaping (Project, String) -> URL? = { _, _ in nil }, download: @escaping (Project, String) async throws -> URL) {
        self.stored = stored; self.download = download
    }

    static func key(_ project: Project, _ path: String) -> String {
        "\(project.id)#\(project.mediaVersionNumber)#\(path)#\(path == "model.stl" ? project.current?.model ?? "" : project.assemblyDigest(for: path) ?? "")"
    }
    func traceContext(_ project: Project, _ path: String) -> MediaTrace.Context? { contexts[Self.key(project, path)] }
    func fetch(_ project: Project, _ path: String) -> Fetch? { fetches[Self.key(project, path)] }
    /// This version's file once it has come; until then (or if it can't), the copy this phone keeps of an earlier one.
    func file(_ project: Project, _ path: String) -> URL? {
        if case .ready(let url) = fetch(project, path) { return url }
        return stored(project, path)
    }

    /// Starts the file's download unless it is running, done or refused as too large, and returns at once: the page
    /// reads `fetch`. Nothing the page does cancels it.
    func want(_ project: Project, _ path: String) {
        let key = Self.key(project, path)
        demands = demands.filter { $0.key == key || $0.value.0.id != project.id || $0.value.1 != path }
        demands[key] = (project, path)
        guard active, running[key] == nil else { return }
        switch fetches[key] {
        case .ready(let url) where FileManager.default.fileExists(atPath: url.path): return
        case .tooLarge: return
        default: break
        }
        fetches[key] = .loading
        let download = download, pauses = pauses, generation = UUID()
        generations[key] = generation
        let context = MediaTrace.Context(project: project.id, version: project.mediaVersionTag, generation: generation.uuidString, scene: "active")
        contexts[key] = context
        running[key] = Task { [weak self] in
            await MediaTrace.$context.withValue(context) { [weak self] in
                MediaTrace.record("model.begin", ["key": path])
                var outcome = Fetch.failed
                for attempt in 0...pauses.count {
                    if attempt > 0 { do { try await Task.sleep(for: pauses[attempt - 1]) } catch { break } }
                    guard !Task.isCancelled else { break }
                    do { outcome = .ready(try await download(project, path)); break }
                    catch let error as CompanionError where error.isLocked {
                        MediaTrace.record("model.deferred", ["reason": "device-locked"])
                        break
                    }
                    catch let error as CompanionError where Self.final.contains(error.code) {
                        // The Mac's refusal for size, or this phone's own limit met mid-transfer (review F5 on #525).
                        // Mid-transfer over the phone's limit arrives as `payload-too-large` (review S3): too large, not retried.
                        outcome = ModelFiles.tooLargeCodes.contains(error.code) ? .tooLarge
                            : ["pairing-required", "pairing-changed"].contains(error.code) ? .failed : .refused
                        break
                    } catch let error as CompanionError where error.code.hasPrefix("http-4") {
                        outcome = .refused  // the Mac answered and would not send it; Try Again asks once more
                        break
                    } catch { outcome = .failed }
                }
                guard !Task.isCancelled, let self, self.generations[key] == generation else {
                    MediaTrace.record("model.cancelled"); return
                }
                self.fetches[key] = outcome
                self.running[key] = nil
                self.generations[key] = nil
                if self.fetches.count > 256 { self.trim() }
                MediaTrace.record("model.published", ["ready": String(self.file(project, path) != nil)])
            }
        }
    }

    isolated deinit {
        for task in running.values { task.cancel() }
    }

    /// Don't keep a trace, URL and outcome for every revision a project has ever had.
    /// The library still owns the files. Never evict a requested or in-flight model.
    func trim() {
        let idle = fetches.keys.filter { running[$0] == nil && demands[$0] == nil }
        for key in idle {
            fetches[key] = nil
            contexts[key] = nil
        }
    }

    /// A scene reset abandons pending generations without disturbing completed files.
    func setActive(_ value: Bool) {
        active = value
        if value { recover() }
        else {
            for (key, task) in running {
                task.cancel(); generations[key] = nil
                MediaTrace.record("model.deferred", ["scene": "inactive"], context: contexts[key])
                if fetches[key] == .loading { fetches[key] = .failed }
            }
            running = [:]
        }
    }

    /// A transfer may finish after its page closes; only visible demand is retried on recovery.
    func releaseDemand(_ project: String) { demands = demands.filter { $0.value.0.id != project } }

    func reset() {
        for task in running.values { task.cancel() }
        running = [:]; generations = [:]; contexts = [:]; demands = [:]; fetches = [:]
    }

    /// Foreground/unlock and a recovered Mac link start unstarted demand and retry known failures.
    func recover() {
        guard active else { return }
        for (project, path) in Array(demands.values) where fetch(project, path) == nil || fetch(project, path) == .failed { want(project, path) }
    }

    /// Try Again: a download that failed starts over.
    func retry(_ project: Project, _ path: String) {
        let key = Self.key(project, path)
        guard running[key] == nil, fetches[key] == .failed || fetches[key] == .refused else { return }
        fetches[key] = nil
        want(project, path)
    }

    /// Answers that another try won't change: the Mac refused the file, or this phone may not ask for it.
    static let tooLargeCodes: Set<String> = ["file-too-large", "too-large", "payload-too-large"]
    private static let final: Set<String> = ["file-too-large", "too-large", "payload-too-large", "not-found", "invalid-request", "scope-denied", "pairing-required", "pairing-changed"]
}

