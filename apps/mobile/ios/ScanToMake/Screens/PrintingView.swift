import SwiftUI
import CounterpartKit

/// A print in progress (screens/phone-printing.jpg): the printer camera as a still refreshed every 10 s (3 s
/// full-screen) with when it was taken, progress, time left, layer, filament and temperatures, and Pause / Stop when
/// the printer's MCP has them. Stop asks first. Never called video.
///
/// Guards: one control at a time (`working`); the camera loop and polling are tied to the screen.
struct PrintingView: View {
    @Environment(AppModel.self) private var app
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.powerBudget) private var budget
    let store: ProjectsStore
    let id: String
    /// Opens the project page (Home's stack or the iPad's selection): where a finished print goes next.
    var openProject: (String) -> Void = { _ in }
    @State private var feed = CameraFeed()
    @State private var working = false
    @State private var answering = false
    @State private var problem: String?
    @State private var confirmStop = false
    @State private var fullScreen = false
    @State private var confirming: IdentifiedProject?

    private var project: Project? { store.project(id) }
    /// By id or alias (review S6): a print dispatched under an alias still gets its Pause and Stop.
    private var printer: PrinterDestination? { store.catalog?.resolved(project?.print?.destinationId ?? project?.printerDestinationId) }
    /// What this screen shows is the phone's last copy (X100): it says so once, nothing counts on, and nothing is pressable.
    private var away: Bool { store.away }
    private var asOf: String { store.heardAt(id).map { KnownProjects.when($0) } ?? "earlier" }
    private var printerName: String { project?.print?.destination?.name ?? printer?.name ?? "Your printer" }
    private var live: PrintLive? { project?.print?.live }
    private var printEnded: Bool {
        if ["finished", "failed", "cancelled"].contains(live?.state ?? "") { return true }
        guard let project else { return false }
        return [.printed, .confirmed, .failed].contains(store.words(project).phase)
    }

    var body: some View {
        ScrollView {
            if let project {
                VStack(alignment: .leading, spacing: 18) {
                    if away {
                        Label(store.awayLine(id), systemImage: "wifi.exclamationmark").font(.subheadline).foregroundStyle(.secondary)
                            .padding(.horizontal, 20).accessibilityIdentifier("printing-away")
                    }
                    camera
                    summary(project)
                    // The note is part of the page, under what it's about; nothing but glass controls sits in the bar
                    // over the content (it scrolls under them, inset by the bar).
                    Text(footer(project)).font(.footnote).foregroundStyle(.secondary).multilineTextAlignment(.center)
                        .frame(maxWidth: .infinity).padding(.horizontal, 20)
                    // A finished print's temperatures are history, not news: what's next is "Did it fit?" and the project.
                    if let plan = project.print?.insertPlan {
                        PrintAssemblyGuide(plan, paused: live?.state == "paused", layer: live?.job?.layer)
                            .padding(.horizontal, 16)
                    }
                    if printEnded { ended(project).padding(.horizontal, 16) } else { tiles(project).padding(.horizontal, 16) }
                    if let problems = live?.problems, !problems.isEmpty { problemsCard(problems).padding(.horizontal, 16) }
                    if let problem { Label(problem, systemImage: "exclamationmark.triangle.fill").font(.subheadline).foregroundStyle(.red).padding(.horizontal, 20).accessibilityIdentifier("printing-problem") }
                }
                .padding(.bottom, 16)
            }
        }
        .scrollEdgeEffectStyle(.soft, for: .bottom)
        .safeAreaBar(edge: .bottom) { controls }
        .background(Color.black)
        .navigationBarTitleDisplayMode(.inline)
        .confirmationDialog("Stop the print?", isPresented: $confirmStop, titleVisibility: .visible) {
            Button("Stop Print", role: .destructive) { act(.cancel) }
        } message: { Text("\(printerName) stops \(project.map { ProjectWords.title($0) } ?? "the print") and can't pick it up again.") }
        .fullScreenCover(isPresented: $fullScreen) { CameraFullScreen(feed: feed, printer: printerName) }
        // Pause, Resume and Stop can bring the printer's own question; it's answered here too.
        .modifier(PrinterQuestion(store: store, project: project, confirming: $confirming))
        .task(id: "\(id)#\(scenePhase)#\(fullScreen)#\(printEnded)#\(budget)") {
            guard scenePhase == .active, !printEnded else { return }
            // Snapshot fallback: cards refresh slowly; full-screen retains the shared 3 s cadence.
            await feed.run(app.companion, project: id, every: fullScreen ? 3 : 10, budget: budget)
        }
        .task(id: id) {
            // Project updates already come from ProjectsRoot's one event/fallback consumer.
            await store.loadPrinters()
        }
        .onAppear { app.showing(id, true) }
        .onDisappear { app.showing(id, false) }
    }

    // MARK: Finished

    /// After the print: "Did it fit?" when the Mac keeps the answer (the project page's own card and condition),
    /// and the way to the project, where Print Again, changes and the files are.
    private func ended(_ project: Project) -> some View {
        let words = store.words(project)
        return VStack(spacing: 14) {
            if words.phase == .printed && words.actions.contains(.itWorks) && store.projectSettings {
                DidItFitCard(project: project, macName: store.macName, working: answering,
                             itWorks: { Task { await answer(.works) } },
                             needsChanges: {
                                 Task {
                                     if await answer(.needsChanges) {
                                         store.askAfterPrinting = id
                                         openProject(id)
                                     }
                                 }
                             })
            }
            Button { openProject(id) } label: {
                Label("Open Project", systemImage: "cube").fontWeight(.semibold).frame(maxWidth: .infinity).frame(height: 36)
            }
            .buttonStyle(.glass).controlSize(.large)
            .accessibilityIdentifier("open-project")
        }
    }

    @discardableResult
    private func answer(_ status: ProjectStatus) async -> Bool {
        guard !answering else { return false }
        answering = true; problem = nil
        defer { answering = false }
        do {
            let ticket = store.startRequest()
            if let next = try await store.mac.client.setStatus(id, status) { store.replace(next, ticket: ticket) }
            return true
        } catch let failure as CompanionError {
            if failure.needsPairing { store.onPair(); return false }
            problem = failure.message
            return false
        } catch {
            problem = CompanionError.unreachable.message
            return false
        }
    }

    // MARK: Camera

    private var camera: some View {
        Color.clear
            .frame(height: 280)
            .background {
                Group {
                    if let image = feed.image {
                        Color.well
                            .overlay { Image(uiImage: image).resizable().scaledToFill() }
                            .clipped()
                    } else {
                        StageBackground()
                    }
                }
                .ignoresSafeArea(edges: .top)
            }
            .overlay {
                if feed.image == nil {
                    VStack(spacing: 10) {
                        Image(systemName: feed.unsupported ? "video.slash.fill" : "camera").font(.system(size: 34)).foregroundStyle(.secondary)
                        Text(printEnded ? "No camera photo saved for this print" : feed.unsupported ? (feed.problem ?? "No camera Counterpart can use") : feed.problem ?? "Getting a photo from \(printerName)…")
                            .font(.headline).foregroundStyle(.secondary).multilineTextAlignment(.center)
                    }
                    .padding(.horizontal, 30)
                }
            }
            .overlay(alignment: .topLeading) {
                if let captured = feed.capturedAt {
                    TimelineView(.periodic(from: .now, by: 1)) { context in
                        HStack(spacing: 6) { Image(systemName: "camera.fill"); Text("\(printEnded ? "Last camera photo" : printerName) · \(Format.ago(captured, now: context.date))").font(.caption.weight(.bold)) }
                            .padding(.horizontal, 10).padding(.vertical, 6).glassEffect(.regular, in: .capsule)
                            .accessibilityLabel("Camera photo from \(printerName), \(Format.ago(captured, now: context.date))")
                    }
                    .padding(.top, 12).padding(.leading, 16)
                }
            }
            .overlay(alignment: .bottomTrailing) {
                if feed.image != nil {
                    Button { fullScreen = true } label: { Image(systemName: "arrow.up.left.and.arrow.down.right") }
                        .buttonStyle(.glass).padding(14).accessibilityLabel("Show the camera full screen")
                }
            }
    }

    // MARK: Progress

    private func summary(_ project: Project) -> some View {
        let job = live?.job
        // No progress while the printer gets ready; a finished print keeps its final progress.
        let printing = store.words(project).phase != .preparing
        let fraction = printing ? (job?.progress ?? 0) / 100 : 0
        return HStack(alignment: .center, spacing: 20) {
            ZStack {
                Circle().stroke(.quaternary, lineWidth: 10)
                Circle().trim(from: 0, to: fraction).stroke(Color.okGreen, style: .init(lineWidth: 10, lineCap: .round)).rotationEffect(.degrees(-90))
                VStack(spacing: 0) {
                    Text(printing ? Format.percent(job?.progress) ?? "–" : "–").font(.title.bold().monospacedDigit())
                    Text(away ? asOf : stateWord).font(.caption).foregroundStyle(.secondary)
                }
            }
            .frame(width: 118, height: 118)
            .accessibilityElement(children: .combine)
            VStack(alignment: .leading, spacing: 6) {
                Text(ProjectWords.title(project)).font(.title2.bold()).fixedSize(horizontal: false, vertical: true)
                if let left = timeLeft { Text(left).foregroundStyle(.secondary) }
                if let layer = job?.layer {
                    Text(job?.totalLayers.map { "Layer \(layer) of \($0)" } ?? "Layer \(layer)").font(.subheadline.monospacedDigit()).foregroundStyle(.secondary)
                }
                if let filament = live?.activeFilament, !filament.displayText.isEmpty {
                    HStack(spacing: 6) {
                        if hexColor(filament.color) != nil { SpoolDot(hex: filament.color, name: filament.spoolName ?? filament.material, size: 14) }
                        Text(filament.displayText).font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                    }
                }
            }
        }
        .padding(.horizontal, 20)
    }

    private var stateWord: String {
        switch live?.state {
        case "paused": "paused"
        case "preparing": "preparing"
        case "printing": "printing"
        default: live == nil ? "getting ready" : (live?.state ?? "")
        }
    }

    /// "38 min left · done 12:51 PM"
    private var timeLeft: String? {
        guard !printEnded, let remaining = live?.job?.remainingSec, let words = Format.duration(remaining) else { return nil }
        // The last value the phone had, with its time: never a countdown from a copy.
        if away { return "\(words) left \(asOf)" }
        let end = live?.endsAtDate ?? Date().addingTimeInterval(remaining)
        return "\(words) left · done \(end.formatted(date: .omitted, time: .shortened))"
    }

    private func tiles(_ project: Project) -> some View {
        HStack(spacing: 12) {
            InfoTile(title: away ? "Nozzle \(asOf)" : "Nozzle", value: Format.temperature(live?.temps?.nozzle?.actual) ?? "–", symbol: "flame")
            InfoTile(title: away ? "Bed \(asOf)" : "Bed", value: Format.temperature(live?.temps?.bed?.actual) ?? "–", symbol: "square.fill")
        }
    }

    private func problemsCard(_ problems: [PrintLive.Problem]) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            // Each problem in the printer MCP's own words; no code is special-cased here (handoff item 10).
            ForEach(problems, id: \.code) { problem in
                Label(problem.message, systemImage: problem.severity == "fatal" || problem.severity == "serious" ? "exclamationmark.octagon.fill" : "exclamationmark.triangle.fill")
                    .foregroundStyle(problem.severity == "fatal" || problem.severity == "serious" ? .red : .orange)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .font(.subheadline)
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(16)
        .glassEffect(.regular.tint(.orange.opacity(0.12)), in: .rect(cornerRadius: 24))
    }

    private func footer(_ project: Project) -> String {
        if printEnded { return store.words(project).line }
        if project.print?.monitor?.unreachableSince != nil { return "Lost contact with \(printerName). Still trying." }
        return "You'll get a notification when it's done, or if the printer stops."
    }

    // MARK: Controls

    @ViewBuilder private var controls: some View {
        let paused = live?.state == "paused"
        let canPause = printer?.canPause ?? false, canResume = printer?.canResume ?? false, canStop = printer?.canCancel ?? false
        if !printEnded && ((paused ? canResume : canPause) || canStop) {
            GlassEffectContainer(spacing: 10) {
                HStack(spacing: 10) {
                    if paused && canResume {
                        Button { act(.resume) } label: { Label("Resume", systemImage: "play.fill").frame(maxWidth: .infinity).frame(height: 36) }.buttonStyle(.glass)
                    } else if !paused && canPause {
                        Button { act(.pause) } label: { Label("Pause", systemImage: "pause.fill").frame(maxWidth: .infinity).frame(height: 36) }.buttonStyle(.glass)
                    }
                    if canStop {
                        Button(role: .destructive) { confirmStop = true } label: { Label("Stop", systemImage: "stop.fill").frame(maxWidth: .infinity).frame(height: 36) }
                            .buttonStyle(.glass).tint(.red)
                    }
                }
                .controlSize(.large).fontWeight(.semibold)
                .disabled(working || live == nil || away)
            }
            .padding(.horizontal, 16)
        }
    }

    private func act(_ action: CompanionClient.PrintControl) {
        guard !working, !printEnded, !away else { return }
        working = true; problem = nil
        Task {
            defer { working = false }
            do { let ticket = store.startRequest(); store.replace(try await store.mac.client.control(id, action), ticket: ticket) }
            catch let failure as CompanionError {
                if failure.needsPairing { store.onPair(); return }
                problem = failure.isUnsupported ? "Update Counterpart on your Mac to \(action == .cancel ? "stop" : action.rawValue) prints from here." : failure.message
            } catch { problem = CompanionError.unreachable.message }
        }
    }
}

/// The camera photo filling the screen, still refreshing.
struct CameraFullScreen: View {
    let feed: CameraFeed
    let printer: String
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        ZStack(alignment: .topTrailing) {
            Color.black.ignoresSafeArea()
            if let image = feed.image { Image(uiImage: image).resizable().scaledToFit().frame(maxWidth: .infinity, maxHeight: .infinity) }
            Button(role: .close) { dismiss() }.buttonStyle(.glass).padding(20)
        }
        .overlay(alignment: .bottomLeading) {
            if let captured = feed.capturedAt {
                TimelineView(.periodic(from: .now, by: 1)) { context in
                    Text("\(printer) · \(Format.updated(captured, now: context.date))").font(.caption.weight(.bold))
                        .padding(.horizontal, 10).padding(.vertical, 6).glassEffect(.regular, in: .capsule).padding(20)
                }
            }
        }
    }
}
