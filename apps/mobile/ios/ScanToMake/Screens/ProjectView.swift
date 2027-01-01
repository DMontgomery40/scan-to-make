import SwiftUI
import QuickLook
import UniformTypeIdentifiers
import RealityKit
import ARKit
import CounterpartKit

enum ProjectSection: String, CaseIterable { case result = "Result", inputs = "What you sent", activity = "Activity" }

/// A project (screens/phone-ready.jpg, phone-working.jpg, phone-ask.jpg, phone-inputs.jpg, phone-failed.jpg): the
/// model on its stage, what's happening in words, and what you sent.
///
/// Guards: actions run through `act`, single flight (`working`), released when they settle. A saved capture
/// is resumed once per page (`resumed`). Polling is tied to the page and stops when it closes.
struct ProjectView: View {
    @Environment(AppModel.self) private var app
    let store: ProjectsStore
    let id: String
    let close: () -> Void
    var openPrint: (String) -> Void = { _ in }
    var openPrinting: (String) -> Void = { _ in }
    /// "Make something else from this scan": New, holding this project's scan (design §3.3).
    var makeFromScan: (String) -> Void = { _ in }
    /// Another project, from a line that names it (where this scan came from, what else was made from it).
    var openProject: (String) -> Void = { _ in }
    /// The design chosen from the history.
    @State private var chosenDesign: String?
    /// That design, unless it is the one on the page.
    private var viewingDesign: String? { object?.otherDesign(chosenDesign) ?? nil }
    /// An earlier design is on the stage: what acts on the project (its cards, Status, the bar) waits for the newest (#616).
    private var earlierShown: Bool { viewingDesign != nil }
    @State private var section = ProjectSection.result
    @State private var note = ""
    @State private var changeReasoningEffort = ""
    @State private var attempts = NoteAttempts()
    @State private var showingSettings = false
    @State private var choosingModelFiles = false
    @State private var renaming = false
    @State private var projectName = ""
    @State private var working = false
    @State private var problem: String?
    @State private var fetchFailure: CompanionError?
    @State private var loading = true
    @State private var resumed = false
    @State private var confirmDelete = false
    @State private var confirmCancelPass = false
    @Environment(\.scenePhase) private var scenePhase
    /// The part's AR file once the stage's AR chip has prepared it, with the model it was written from (Share offers it too).
    @State private var arFile: PreparedAR?
    @State private var requestedGalleryEntry: String?
    @State private var scanURL: URL?
    /// Work this page starts from `body` as well as from `.task` (#769, `BodyKick`): the page's model download, the
    /// scan still on this phone, and the trace that says which model the page drew.
    @State private var modelDemand = BodyKick()
    @State private var scanKick = BodyKick()
    @State private var modelTrace = BodyKick()
    /// This page's own tag in the media trace (`page.model-published`).
    @State private var instance = String(UUID().uuidString.prefix(8))
    @State private var captureWarning: String?
    @State private var askWorking = false
    @State private var askProblem: String?
    @State private var askText = ""
    @Environment(\.projectBarEdge) private var barEdge
    @Environment(\.horizontalSizeClass) private var widthClass
    @Environment(\.dynamicTypeSize) private var typeSize
    /// The size card's fields as they stand (`AskSizesFields` reports them), for the card's other answers.
    @State private var askSizes: AskSizesForm?
    @State private var notice: String?
    /// The ask field's width, so its placeholder fits whole.
    @State private var fieldWidth: CGFloat = 0
    /// The printer's own question, shown as a sheet once when it arrives and again from Review.
    @State private var confirming: IdentifiedProject?
    /// What the page measured, for sizing the stage when a card has to be answered (board X80).
    @State private var answerRoom = AnswerRoom()
    @State private var answerPlacement: AnswerPlacement?
    @FocusState private var writing: Bool
    /// Keep the insertion point with the note when the split editor becomes a compact page.
    @State private var noteSelection: TextSelection?
    private var object: Project? { store.project(id) }
    /// The Mac isn't answering: the page shows what this phone already had and says so, and Print and Send wait (X100).
    private var away: Bool { store.away }

    var body: some View {
        Group {
            if let object { page(object) }
            else if loading { ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity).background(Color.black) }
            else {
                ContentUnavailableView {
                    Label(fetchFailure == nil || fetchFailure?.code == "not-found" ? "Project unavailable" : "Couldn't load project", systemImage: "cube")
                } description: {
                    Text(fetchFailure?.code == "not-found" ? "This project is no longer available on your Mac."
                         : fetchFailure?.message ?? "This project is no longer available on your Mac.")
                } actions: {
                    Button("Back to Projects", action: close)
                    if let fetchFailure, fetchFailure.code != "not-found" {
                        Button("Try Again") { Task { await reload() } }
                    }
                }
                .background(Color.black)
            }
        }
        .task(id: id) {
            await reload()
            if store.catalog == nil { await store.loadPrinters() }
            store.refreshStoppedScans()
            captureWarning = store.mac.localScanWarning(id)
            if let object { section = defaultSection(object) }
            #if DEBUG
            if let debug = app.debugSection, let chosen = ProjectSection.allCases.first(where: { "\($0)" == debug }) { section = chosen; app.debugSection = nil }
            #endif
            await resumeSavedCapture()
        }
        .modifier(PrinterQuestion(store: store, project: object, confirming: $confirming))
        // Needs Changes pressed on the finished Printing screen: the change starts here, as it does from this page's card.
        .onChange(of: store.askAfterPrinting, initial: true) { _, asked in
            guard asked == id else { return }
            store.askAfterPrinting = nil
            if !note.hasPrefix(Self.afterPrinting) { note = Self.afterPrinting + note }
            writing = true
        }
        // The link came back (the store's own recovery, #539): the page reads the project again by itself.
        .onChange(of: store.reachable) { _, now in
            if now == true, fetchFailure != nil { Task { await reload() } }
        }
        .onAppear { app.showing(id, true) }
        .onDisappear { app.showing(id, false) }
        // Photos dropped from Files or Safari join the project; the Mac uses them in its next pass.
        .dropDestination(for: Data.self) { items, _ in
            // One action at a time: a drop while something runs is refused, not quietly lost.
            guard let object, !working, !away else { return false }
            let forMessage = object.current != nil || object.changesWait || object.openAsk != nil
            Task { await addDropped(items, to: object.id, forMessage: forMessage) }
            return !items.isEmpty
        }
    }

    private func defaultSection(_ object: Project) -> ProjectSection {
        object.current != nil ? .result : store.words(object).phase == .working || store.words(object).phase == .failed ? .activity : .inputs
    }

    private func reload() async {
        loading = true
        defer { loading = false }
        let failure = await store.reload(id)
        if failure?.code != "cancelled" { fetchFailure = failure }
    }

    private func addDropped(_ items: [Data], to id: String, forMessage: Bool) async {
        let photos = items.prefix(NewObjectView.photoLimit).compactMap { data -> ChosenPhoto? in
            let png = data.starts(with: [0x89, 0x50, 0x4E, 0x47])
            guard let image = UIImage(data: data) else { return nil }
            return MacConnection.keep(PickedPhoto(data: png ? data : (image.jpegData(compressionQuality: 0.9) ?? data), ext: png ? "png" : "jpg"))
        }
        guard !photos.isEmpty else { return }
        act {
            try await store.mac.sendChosen(id, photos, forMessage: forMessage)
            notice = photos.count == 1 ? "Added a photo. Your Mac uses it in the next change." : "Added \(photos.count) photos. Your Mac uses them in the next change."
            return try await store.mac.get(id)
        }
    }

    // MARK: Sending and resuming (the same paths New uses; see MacConnection.sendProject)

    /// Resume a send cut short (after relaunch too), even when the model or some photos already reached the
    /// Mac. Only a send you asked for: a draft whose scan is attached but never sent waits for Send.
    private func resumeSavedCapture() async {
        guard !resumed, !away, let object, object.state == .new, !store.sending.contains(object.id), MacConnection.sendRequested(object.id) else { return }
        resumed = true
        // A stopped scan's send resumes too (#791): Send sent it as its photos, so a send cut short finishes the same way.
        if MacConnection.resumesSend(handheldFinished: HandheldCapture.finished(object.id), kept: store.mac.keptScan(object.id)) {
            act { try await finishSending(object) }
        }
    }

    private func finishSending(_ object: Project) async throws -> Project? {
        try await store.sendFromProject(object.id)
    }

    private func scan(_ object: Project, handheld: Bool) async throws -> Project? {
        let saved = HandheldCapture.finished(object.id) ? true : await store.mac.finishedScan(object.id) != nil
        if saved { return try await finishSending(object) }
        guard object.scan == nil, (object.capture ?? []).isEmpty else {
            throw CompanionError(code: "missing-capture", message: "This project's saved scan is no longer on this phone. Start a new project to scan it again.")
        }
        if handheld { return await HandheldCapture.run(objectId: object.id) ? try await finishSending(object) : nil }
        let before = store.mac.keptScan(object.id)
        guard try await store.mac.scan(object.id) != nil else {
            // Stop after enough photos means done: they're sent, as Done's would be (#791). Fewer stay on the page's
            // "Scan stopped · N photos kept" card, with Send to your Mac. Only the run just stopped: one that kept no
            // photos never sends an older stopped scan again.
            if let photos = MacConnection.justStopped(before: before, after: store.mac.keptScan(object.id)),
               MacConnection.isEnough(stoppedPhotos: photos) {
                return try await finishSending(object)
            }
            return nil
        }
        captureWarning = store.mac.localScanWarning(object.id)
        return try await finishSending(object)
    }

    private func act(_ body: @escaping () async throws -> Project?) {
        // Nothing that needs the Mac runs while it isn't answering (X100): its control is disabled and the page says why.
        guard !working, !away else { return }
        working = true; problem = nil
        Task {
            // A scan started, stopped or sent here changes what this phone still holds for the project.
            defer { working = false; store.refreshStoppedScans() }
            do { let ticket = store.startRequest(); if let next = try await body() { store.replace(next, ticket: ticket) } else { await reload() } }
            catch let failure as CompanionError {
                if failure.code == "cancelled" { return }
                if failure.needsPairing { store.onPair(); return }
                problem = failure.message
            } catch { problem = CompanionError.unreachable.message }
            // A failed retry can still have delivered more frames. Confirm only the Mac's latest count.
            if problem != nil, object?.state == .new { await reload() }
        }
    }

    private func selectAndPrint(_ plate: ProjectPlate, object: Project) {
        guard !working else { return }
        working = true; problem = nil
        Task {
            defer { working = false }
            do {
                let ticket = store.startRequest()
                let next = try await store.mac.client.selectPlate(object.id, fileIndex: plate.fileIndex, plateIndex: plate.plateIndex)
                store.replace(next, ticket: ticket)
                openPrint(next.id)
            } catch let failure as CompanionError { problem = failure.message }
            catch { problem = CompanionError.unreachable.message }
        }
    }

    // MARK: Page

    /// Compact target-printer pill shown when >1 printer is configured, or when the project's saved printer
    /// is no longer listed and at least 1 replacement printer exists so the user can repair it.
    @ViewBuilder private func targetPrinterPill(_ object: Project) -> some View {
        let destinations = store.catalog?.destinations ?? []
        let savedPrinterId = object.printerDestinationId?.trimmingCharacters(in: .whitespacesAndNewlines)
        let active = store.catalog?.resolved(savedPrinterId?.isEmpty == false ? savedPrinterId : nil)
        let pill = TargetPrinterSelection.projectPill(
            savedPrinterId: savedPrinterId,
            destinationCount: destinations.count,
            resolvedActiveName: active?.name
        )
        if pill.showsPill {
            let canSwitch = !working && !away && !earlierShown && object.state != .touchingUp && object.state != .printing
            let label = pill.label
            if canSwitch {
                Menu {
                    ForEach(destinations) { destination in
                        Button {
                            guard destination.id != active?.id else { return }
                            act { try await store.mac.selectPrinter(object.id, destinationId: destination.id) }
                        } label: {
                            let title = PrintPreviewPresentation.targetPrinterLabel(name: destination.name, model: destination.model)
                            if destination.id == active?.id {
                                Label(title, systemImage: "checkmark")
                            } else {
                                Text(title)
                            }
                        }
                    }
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: pill.isUnavailable ? "exclamationmark.triangle.fill" : "printer.fill")
                            .font(.caption2)
                            .foregroundStyle(pill.isUnavailable ? .orange : .primary)
                        Text(label).font(.caption.weight(.semibold)).lineLimit(1)
                        Image(systemName: "chevron.up.chevron.down").font(.caption2.weight(.bold)).foregroundStyle(.secondary)
                    }
                    .foregroundStyle(pill.isUnavailable ? .orange : .primary)
                    .padding(.horizontal, 9).padding(.vertical, 5)
                    .glassEffect(.regular.interactive(), in: .capsule)
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("project-target-printer")
                .accessibilityLabel("Target printer, \(label)")
                .accessibilityHint("Changes the target printer for this project")
            } else {
                HStack(spacing: 4) {
                    Image(systemName: pill.isUnavailable ? "exclamationmark.triangle.fill" : "printer.fill")
                        .font(.caption2)
                        .foregroundStyle(pill.isUnavailable ? .orange : .secondary)
                    Text(label).font(.caption.weight(.semibold)).lineLimit(1)
                }
                .foregroundStyle(pill.isUnavailable ? .orange : .secondary)
                .padding(.horizontal, 9).padding(.vertical, 5)
                .glassEffect(.regular, in: .capsule)
                .accessibilityIdentifier("project-target-printer")
                .accessibilityLabel("Target printer, \(label)")
            }
        }
    }

    private func projectTitle(_ words: ProjectWords) -> some View {
        let editing = barEdge != nil && writing && !typeSize.isAccessibilitySize
        return Button { projectName = words.title; renaming = true } label: {
            Text(words.title)
                .font(typeSize.isAccessibilitySize || editing ? .headline : barEdge != nil ? .title2.bold() : .largeTitle.bold())
                .multilineTextAlignment(.leading).fixedSize(horizontal: false, vertical: true)
                .frame(minHeight: editing ? 44 : nil).contentShape(.rect)
        }
        .buttonStyle(.plain).disabled(working || away || !store.projectRename)
        .accessibilityIdentifier("project-title")
        .accessibilityLabel(words.title).accessibilityHint("Rename project")
    }

    @ViewBuilder private func page(_ object: Project) -> some View {
        let words = store.words(object)
        let key = answerKey(words)
        let fit = answerFit(words)
        let needsAnswer = words.phase == .failed || words.actions.contains(.itWorks)
        let mustScroll = needsAnswer && answerPlacement?.requiresScroll(key: key, fit: fit, viewport: answerRoom.viewport) == true
        let design = object.showingDesign(viewingDesign)
        let shownWords = viewingDesign == nil ? words : ProjectWords(design)
        // The Duo's short windows should open on the work that needs an answer. Keep the form itself
        // in the same structural position across resizes, including a change back to horizontal bars.
        let sizesFirst = barEdge != nil && words.phase == .needsYou && object.printConfirmation == nil &&
            store.recovering(object.id) == nil && sizesForm(object) != nil
        let draftFirst = barEdge != nil && Project.DesignDraft.capsule(design, phase: shownWords.phase) != nil
        let stageAfter = sizesFirst || (draftFirst && typeSize.isAccessibilitySize)
        let editing = barEdge != nil && writing && !typeSize.isAccessibilitySize
        let model = hero(design, shownWords, stage: fit.stage)
            .id(viewingDesign ?? "newest")
        let leadWithPrint = typeSize.isAccessibilitySize && showsBar(object, words) &&
            words.page.printInBar && words.page.printIsMain && !earlierShown
        // #769: an instance of this page can draw without running its `.task`s again; the model's download and its trace
        // start from `body` too, once per key.
        let _ = modelDemand.on(demandKey(object)) { [self] in demandModel(object) }
        let _ = traceModel(object)
        // The page's content ends where the bottom bar begins (lead, Nov 10, as New and first run): Activity's lines never
        // read through or around "Ask for changes…" and Print, on any tab, with the keyboard up too.
        VStack(spacing: 0) {
        ScrollViewReader { reader in
        ScrollView {
            VStack(alignment: .leading, spacing: barEdge != nil ? 10 : 18) {
                if !stageAfter { model }
                // At large sizes the next action belongs to the model, before its history, request
                // and secondary controls. Keep it in the scroll so the keyboard never traps the page.
                if typeSize.isAccessibilitySize {
                    projectTitle(words).padding(.horizontal, 20)
                    if leadWithPrint && !writing && !draftFirst {
                        printAction(object, words, stacked: true).padding(.horizontal, 20)
                    }
                }
                VStack(alignment: .leading, spacing: editing ? 24 : 6) {
                    (typeSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading, spacing: 6)) : AnyLayout(HStackLayout())) {
                        if editing { projectTitle(words); Spacer(minLength: 4) }
                        // The status is one tap away: the capsule opens the same choices as ••• → Status.
                        // An earlier design on the stage shows its own state; the project's status menu waits for the newest (#616).
                        if viewingDesign != nil {
                            let shownPhase = ProjectWords(object.showingDesign(viewingDesign)).phase
                            let draftWords = Project.DesignDraft.capsule(object.showingDesign(viewingDesign), phase: shownPhase)
                            StatusCapsule(phase: shownPhase, text: draftWords, symbol: draftWords == nil ? nil : Project.DesignDraft.symbol)
                        } else if store.projectSettings {
                            Menu { statusChoices(object, words, inline: true) } label: {
                                HStack(spacing: 4) { StatusCapsule(phase: words.phase, text: Project.DesignDraft.capsule(object, phase: words.phase),
                                              symbol: Project.DesignDraft.capsule(object, phase: words.phase) == nil ? nil : Project.DesignDraft.symbol); Image(systemName: "chevron.down").font(.caption2.weight(.bold)).foregroundStyle(.secondary) }
                                    .frame(minHeight: editing ? 44 : nil).contentShape(.rect)
                            }
                            .disabled(away)
                            .accessibilityIdentifier("status-menu")
                            .accessibilityLabel("Status, \(Project.DesignDraft.capsule(object, phase: words.phase) ?? words.phase.label)")
                            .accessibilityHint("Changes the project's status")
                        } else {
                            StatusCapsule(phase: words.phase, text: Project.DesignDraft.capsule(object, phase: words.phase),
                                              symbol: Project.DesignDraft.capsule(object, phase: words.phase) == nil ? nil : Project.DesignDraft.symbol)
                        }
                        if !editing {
                            targetPrinterPill(object)
                            if !typeSize.isAccessibilitySize { Spacer() }
                            Text(Format.when(object.updatedAt)).font(.caption).foregroundStyle(.secondary)
                        }
                    }
                    if !typeSize.isAccessibilitySize && !editing { projectTitle(words) }
                    if let credit = object.credit?.object, let raw = credit["url"]?.string, let url = URL(string: raw), ["http", "https"].contains(url.scheme ?? "") {
                        Link("by \(credit["designer"]?.string ?? "the designer") on \(credit["site"]?.string ?? url.host ?? "the model page")", destination: url)
                            .font(.subheadline)
                        if let licence = credit["licence"]?.string { Text(licence).font(.caption).foregroundStyle(.secondary) }
                    }
                    if !fit.cardFirst && !sizesFirst && !draftFirst { requestText(object, words) }
                }
                .padding(.horizontal, 20)

                draftNote(design, followsCapsule: draftFirst)
                if draftFirst && leadWithPrint && !writing {
                    printAction(object, words, stacked: true).padding(.horizontal, 20)
                }
                // The design on the stage's own checks, never the newest one's for an earlier design.
                if let checks = design.current?.designChecks {
                    DesignChecksView(checks: checks).id(checks.id).padding(.horizontal, 20)
                }
                if let showcase = design.current?.showcase, showcase.hasDetailContent {
                    DesignShowcaseView(
                        showcase: showcase,
                        onShowInside: showcase.explodedRender?.isEmpty == false ? { requestedGalleryEntry = "inside" } : nil
                    )
                    .padding(.horizontal, 20)
                }

                if object.showsPlates(viewing: chosenDesign) {
                    ProjectPlatesView(project: object, busy: working || away, thumbnail: { plate in
                        ProjectImage(project: object, path: plate.thumbnail, maxPixelSize: 400, contentMode: .fit)
                    }, select: { plate in
                        act { try await store.mac.client.selectPlate(object.id, fileIndex: plate.fileIndex, plateIndex: plate.plateIndex) }
                    }, printPlate: { plate in
                        selectAndPrint(plate, object: object)
                    }).padding(.horizontal, 20)
                }
                if object.kind == "published" {
                    Button("Add Model Files", systemImage: "doc.badge.plus") { choosingModelFiles = true }
                        .buttonStyle(.glass).padding(.horizontal, 20)
                        .disabled(working || away || object.state == .printing || object.state == .touchingUp || object.print?.uncertain == true)
                }
                if object.current == nil, let captureWarning {
                    Label(captureWarning, systemImage: "exclamationmark.triangle").font(.subheadline).foregroundStyle(.orange).padding(.horizontal, 20)
                }
                if away {
                    HStack(alignment: .firstTextBaseline, spacing: 10) {
                        Label(store.awayLine(object.id), systemImage: "wifi.exclamationmark")
                            .font(.subheadline).foregroundStyle(.secondary)
                        Spacer(minLength: 0)
                        Button("Try Again") { Task { await reload() } }.font(.subheadline.weight(.semibold)).disabled(loading)
                            .accessibilityIdentifier("project-away-retry")
                    }
                    .padding(.horizontal, 20)
                    .accessibilityElement(children: .contain).accessibilityIdentifier("project-away")
                }
                if let message = problem ?? (away ? nil : fetchFailure?.message) ?? store.sendFailures[object.id] {
                    Label(message, systemImage: "exclamationmark.triangle.fill").font(.subheadline).foregroundStyle(.orange).padding(.horizontal, 20)
                        .accessibilityIdentifier("project-problem")
                }
                if let notice, problem == nil {
                    Label(notice, systemImage: "photo.badge.checkmark").font(.subheadline).foregroundStyle(.secondary).padding(.horizontal, 20)
                }
                if store.corrections.failures[object.id] != nil, object.pendingFollowup == nil {
                    VStack(alignment: .leading, spacing: 8) {
                        Text("Your change is saved. Check the result before trying again.").font(.subheadline)
                        HStack {
                            Button("Try Again") { store.retryQueuedChange(object) }.disabled(object.changesWait)
                            Button("Discard Saved Change") { store.discardQueuedChange(object) }
                        }.disabled(working || away || earlierShown)
                    }.padding(.horizontal, 20)
                }
                if let pending = object.pendingFollowup {
                    VStack(alignment: .leading, spacing: 8) {
                        Text("Message saved").font(.headline)
                        Text(pending).font(.subheadline).textSelection(.enabled)
                        HStack {
                            Button("Try Again") { act {
                                let next = try await store.mac.correct(object.id, pending)
                                store.corrections.sent(pending, for: object.id)
                                return next
                            } }
                            Button("Mark Done") { act {
                                let next = try await store.mac.client.setStatus(object.id, .works)
                                store.corrections.sent(pending, for: object.id)
                                return next
                            } }
                        }.disabled(working || away || earlierShown)
                    }.padding(.horizontal, 20)
                }
                if let previous = object.completionUndoStatus {
                    HStack {
                        Label("Marked Done", systemImage: "checkmark.circle.fill")
                        Spacer()
                        Button("Undo") { act { try await store.mac.client.setStatus(object.id, previous) } }
                            .disabled(working || away || earlierShown)
                    }.font(.subheadline).padding(.horizontal, 20)
                }
                // Every card's actions need the Mac (Try Again, Did it fit?, an answer, Send, Scan): they wait while it
                // isn't answering. A print's card handles its own, so Watch the Print still opens (X100).
                // They act on the newest design: with an earlier one on the stage they wait for Show the newest, as the
                // Mac's and Android's do (#616).
                stateCard(object, words).padding(.horizontal, 16)
                    .disabled(earlierShown || (away && !(words.phase == .preparing || words.phase == .printing || object.printConfirmation != nil)))
                    .id(Self.answerCard)
                    .onGeometryChange(for: AnswerPlacement.self) {
                        AnswerPlacement(key: key, fit: fit, bottom: $0.frame(in: .named(Self.pageSpace)).maxY.rounded())
                    } action: { placement in
                        answerPlacement = placement
                        _ = answerRoom.measure(placement)
                    }
                if stageAfter { model }
                if fit.cardFirst || sizesFirst || draftFirst { requestText(object, words).padding(.horizontal, 20) }
                // #848: at accessibility sizes a pinned bar (the field over a two-line Print Another) took a third of the
                // screen and left a sliver of page between it and the stage. There it scrolls with the page, after the card.
                if typeSize.isAccessibilitySize, showsBar(object, words) {
                    bottomBar(object, words, separatePrint: leadWithPrint).disabled(earlierShown)
                }
                if typeSize.isAccessibilitySize || barEdge != nil { scanLineage(design) }

                if let viewingDesign, let version = object.versions?.first(where: { $0.id == viewingDesign }) {
                    HStack {
                        VStack(alignment: .leading) {
                            Text(DesignHistory(object).viewingLine(version)).font(.caption).foregroundStyle(.secondary)
                            Text(version.label).font(.callout)
                        }
                        Spacer()
                        Button(DesignHistory(object).returnTitle) { chosenDesign = nil; arFile = nil }
                    }.padding(.horizontal, 20).accessibilityElement(children: .contain).accessibilityIdentifier("viewing-earlier-design")
                }
                DesignHistoryView(project: object, select: { chosenDesign = object.otherDesign($0); arFile = nil }, answer: { versionId, status in
                    act { try await store.mac.client.setStatus(object.id, status == "works" ? .works : .needsChanges, versionId: versionId) }
                }, thumbnail: { version in
                    if let path = version.picture ?? version.result.renders.first {
                        ProjectImage(project: object, path: path, maxPixelSize: 240).scaledToFit()
                    } else { Image(systemName: "cube").font(.largeTitle).foregroundStyle(.secondary) }
                }).padding(.horizontal, 16)

                Picker("Section", selection: $section) {
                    ForEach(ProjectSection.allCases, id: \.self) { Text($0.rawValue) }
                }
                .projectSectionPicker(largeText: typeSize.isAccessibilitySize)
                .padding(.horizontal, 16)

                Group {
                    switch section {
                    case .result: ResultSection(store: store, project: object)
                    case .inputs: InputsSection(project: object, projects: store.projects, openProject: openProject, queued: store.corrections.messages[object.id] ?? [], queueFailed: store.corrections.failures[object.id] != nil)
                    case .activity: ActivitySection(store: store, project: object)
                    }
                }
                .padding(.horizontal, 16)
            }
            .padding(.top, stageAfter ? 6 : 0)
            .coordinateSpace(.named(Self.pageSpace))
            // At large text sizes even the shortest stage can leave the card under the bar: the page opens scrolled to it.
            .onChange(of: mustScroll, initial: true) { _, below in
                if below { withAnimation { reader.scrollTo(Self.answerCard, anchor: .bottom) } }
            }
            }
            // The bar is below the scroll now, not over it: only a little room after the last line.
            .padding(.bottom, barEdge != nil ? 6 : 24)
            .frame(maxWidth: 820)
            .frame(maxWidth: .infinity)
        }
        .background(Color.black)
        // The page's height between the bars, where the content's top sits at rest.
        .onScrollGeometryChange(for: CGFloat.self) { ($0.containerSize.height - $0.contentInsets.top - $0.contentInsets.bottom).rounded() } action: { _, height in
            // A docked keyboard can take over half the Duo's height, leaving only part of the
            // object on screen. Other phones keep the original stable answer layout (review S5).
            if barEdge != nil || !writing || answerRoom.viewport == 0 { answerRoom.viewport = height }
        }
        // The card, viewport and request can report in any order. Save a complete
        // measurement for the next page, and never its keyboard-reduced height.
        .onChange(of: answerRoom) { _, room in
            if !writing, room.viewport > 0, room.measuredFor == key { Self.lastRoom[key] = room }
        }
        .scrollEdgeEffectStyle(.soft, for: .all)
        .scrollDismissesKeyboard(.interactively)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if writing {
                if barEdge != nil {
                    ToolbarItem(placement: .topBarPinnedTrailing) {
                        Button("Done", systemImage: "keyboard.chevron.compact.down") { writing = false }
                    }
                    .visibilityPriority(.high)
                } else {
                    ToolbarItem(placement: .confirmationAction) { Button("Done") { writing = false } }
                }
            }
            // The page's model file is the newest design's: while an earlier design is on the stage it isn't offered, so
            // Share never sends a different model from the one shown (train 11-12b review; the Mac blocks the same way).
            if let modelURL = viewingDesign == nil ? modelURL(object) : nil {
                ToolbarItem(placement: .topBarTrailing) {
                    ShareLink(item: modelURL, preview: SharePreview("\(words.title).\(object.preservesPublishedFilaments ? "3mf" : "stl")")) { Label("Share", systemImage: "square.and.arrow.up") }
                }
            } else if let scanURL {
                ToolbarItem(placement: .topBarTrailing) {
                    ShareLink(item: scanURL, preview: SharePreview("\(words.title).usdz")) { Label("Share", systemImage: "square.and.arrow.up") }
                }
            }
            if barEdge != nil {
                // The system folds lower-priority items into this same menu on a short vertical bar.
                ToolbarOverflowMenu { projectCommands(object, words) }
            } else {
                ToolbarItem(placement: .topBarTrailing) {
                    Menu { projectCommands(object, words) } label: { Image(systemName: "ellipsis") }
                        .accessibilityLabel("More")
                }
            }
        }
            // At accessibility sizes the bar is in the page instead (#848).
            if !typeSize.isAccessibilitySize, showsBar(object, words) {
                bottomBar(object, words).disabled(earlierShown).padding(.top, 8)
            }
        }
        .background(Color.black)
        .fileImporter(isPresented: $choosingModelFiles, allowedContentTypes: [UTType(filenameExtension: "3mf") ?? .data, UTType(filenameExtension: "stl") ?? .data], allowsMultipleSelection: true) { result in
            switch result {
            case .success(let files): act {
                var updated: Project?
                for file in files { updated = try await store.mac.client.addModelFile(object.id, file: file) }
                return updated
            }
            case .failure(let error): problem = error.localizedDescription
            }
        }
        .sheet(isPresented: $showingSettings) {
            PhoneProjectSettings(store: store, id: id, close: close)
        }
        .alert("Rename Project", isPresented: $renaming) {
            TextField("Project name", text: $projectName)
            Button("Cancel", role: .cancel) {}
            Button("Save") {
                let title = projectName.trimmingCharacters(in: .whitespacesAndNewlines)
                act { try await store.mac.client.rename(object.id, title: title) }
            }.disabled(!Project.validName(projectName))
        }
        .confirmationDialog("Delete this project from your Mac?", isPresented: $confirmDelete, titleVisibility: .visible) {
            Button("Delete Project", role: .destructive) {
                Task {
                    do { try await store.mac.delete(object.id); store.remove(object.id); close() }
                    catch let failure as CompanionError { problem = failure.message }
                    catch { problem = CompanionError.unreachable.message }
                }
            }
        } message: {
            Text(object.state == .touchingUp
                 ? "Its active pass will be stopped, and its model, photos and activity are removed from your Mac."
                 : "Its model, photos and activity are removed from your Mac.")
        }
        .confirmationDialog("Cancel this pass?", isPresented: $confirmCancelPass, titleVisibility: .visible) {
            Button("Cancel Pass", role: .destructive) {
                act { try await store.mac.cancelPass(object.id) }
            }
            .accessibilityIdentifier("confirm-cancel-pass")
            Button("Keep Working", role: .cancel) {}
        } message: {
            Text("Your Mac stops the current pass. Your scan, photos and earlier designs are kept.")
        }
        .onDisappear { store.models.releaseDemand(object.id) }
        .onReceive(NotificationCenter.default.publisher(for: UIApplication.protectedDataDidBecomeAvailableNotification)) { _ in
            if scenePhase == .active { store.models.recover() }
        }
        // On every appear too: back on the page, a download that failed meanwhile starts again (`want` is idempotent).
        .task(id: demandKey(object)) { _ = modelDemand.claim(demandKey(object)); demandModel(object) }
    }

    private func demandKey(_ object: Project) -> String { "\(object.id)#\(object.mediaVersion)#\(object.current?.model ?? "")#\(scenePhase)" }

    /// The store fetches the page's model, so leaving the page never stops the download; back in the app, one that
    /// failed meanwhile starts again.
    private func demandModel(_ object: Project) {
        store.models.setActive(scenePhase == .active)
        if object.current != nil, scenePhase == .active { store.models.want(object, "model.stl") }
        let context = store.models.traceContext(object, "model.stl") ?? MediaTrace.Context(project: object.id, version: object.mediaVersionTag)
        MediaTrace.record("page.model-begin", ["key": object.current?.model ?? "none", "scene": String(describing: scenePhase), "page": instance], context: context)
        MediaTrace.record(Task.isCancelled ? "page.model-cancelled" : "page.model-demanded", ["scene": String(describing: scenePhase)], context: context)
    }

    /// `page.model-published`, from `body` (#769): the model this page instance drew, each time it changes. It was a
    /// `.task(id:)`, which on David's phone never ran again on the page on screen, though its `body` had the new model.
    private func traceModel(_ object: Project) {
        let url = modelURL(object)
        guard modelTrace.claim("\(url?.path ?? "")#\(object.spoolColour ?? "")") else { return }
        MediaTrace.record("page.model-published", ["file": String(url != nil), "scene": String(describing: scenePhase), "page": instance],
                          context: store.models.traceContext(object, "model.stl") ?? MediaTrace.Context(project: object.id, version: object.mediaVersionTag))
    }

    // MARK: Answering a card

    @ViewBuilder private func projectCommands(_ object: Project, _ words: ProjectWords) -> some View {
        if object.showingDesign(viewingDesign).canRefreshPlacement, object.state != .printing, object.state != .touchingUp {
            Button("Recheck Placement", systemImage: "arrow.clockwise") {
                let version = viewingDesign
                act { try await store.mac.client.locate(object.id, versionId: version, refresh: true) }
            }.disabled(away || working).accessibilityIdentifier("gallery-relocate")
                .accessibilityHint("Ask the design model to check this view again. Your printable file stays the same.")
        }
        if store.macCapabilities.contains("projectPreferences") {
            Button("Project Settings", systemImage: "slider.horizontal.3") { showingSettings = true }.disabled(away)
        }
        if store.projectRename {
            Button("Rename Project", systemImage: "pencil") { projectName = words.title; renaming = true }.disabled(away)
        }
        if store.projectSettings {
            statusChoices(object, words, disabled: away || earlierShown)
            Divider()
        }
        if object.canMakeFromScan {
            Button(ScanLineage.action, systemImage: "plus.square.on.square") { makeFromScan(object.id) }.disabled(away)
                .accessibilityIdentifier("more-make-from-scan")
            Divider()
        }
        if let modelURL = viewingDesign == nil ? modelURL(object) : nil { ShareLink(object.preservesPublishedFilaments ? "Share 3MF" : "Share STL", item: modelURL) }
        // Only the AR file of the model and colour on the stage now (review of #770), the AR chip's own test.
        if let arURL = ProjectGalleryView.arUSDZ(arFile, store: store, project: object.showingDesign(viewingDesign)) { ShareLink("Share USDZ", item: arURL) } else if let scanURL { ShareLink("Share Your Scan (USDZ)", item: scanURL) }
        Divider()
        Button("Delete Project", systemImage: "trash", role: .destructive) { confirmDelete = true }.disabled(away || object.state == .printing)
    }

    /// The request under the title: what the person asked for, in their own words.
    /// #788: the design on the stage is a draft: one plain line and the printer MCP's reasons as given, never as a
    /// finished design. Print and Ask for changes stay where they are.
    @ViewBuilder private func draftNote(_ design: Project, followsCapsule: Bool) -> some View {
        if let draft = design.current?.draft {
            DraftDesignNote(draft: draft, followsCapsule: followsCapsule).padding(.horizontal, 20)
        }
    }

    @ViewBuilder private func requestText(_ object: Project, _ words: ProjectWords) -> some View {
        if let request = object.instructions, !request.isEmpty, request != words.title {
            Text(request).font(.body).foregroundStyle(.secondary).textSelection(.enabled)
                .onGeometryChange(for: CGFloat.self) { $0.size.height.rounded() } action: { answerRoom.request = $0 + 6 }
        }
    }

    static let pageSpace = "project-page"
    static let answerCard = "answer-card"
    static let fullStage: CGFloat = 380
    /// The stage with nothing to draw (#842): the toolbar over it and "Nothing to show yet." under it.
    static let emptyStage: CGFloat = 120
    /// The stage never gets shorter than this, so the model stays a picture of the part.
    static let stageFloor: CGFloat = 160
    /// Below this a real picture stops reading as the part (chosen by looking at real parts on the smallest iPhone,
    /// review S5), so the card moves above the request text before the stage shrinks under it.
    static let recognisable: CGFloat = 240
    /// The last settled measurement for each state and text size, so the next page opens at it (no 300-point first frame).
    @MainActor static var lastRoom: [String: AnswerRoom] = [:]
    /// Air between the card's last line and the bottom bar.
    static let answerMargin: CGFloat = 12

    /// Board X80: when a card has to be answered (a failed pass, Did it fit?), the page opens with the whole card,
    /// buttons included, above the bottom bar. The stage takes what the page has left: the page's height between the
    /// bars, less everything from the stage's bottom to the card's bottom, never less than `stageFloor`. If even that
    /// can't fit the card, the card goes above the request text (the question comes before a repeat of the person's own
    /// words). At large text sizes the card may still be lower than the bar: the page scrolls to it.
    struct AnswerRoom: Equatable {
        /// The scroll view's height inside its insets.
        var viewport: CGFloat = 0
        /// From the stage's bottom to the card's bottom, with the request text above the card.
        var belowStage: CGFloat?
        /// The request text's height with its spacing; 0 without one.
        var request: CGFloat = 0
        /// The state and text size `belowStage` was measured for.
        var measuredFor: String?

        // Content coordinates stay put when the user scrolls. A row arriving
        // below the picture can still push the answers out. Make room once
        // for that extra height, without bouncing when a row disappears.
        @MainActor mutating func measure(_ placement: AnswerPlacement) -> Bool {
            let needed = placement.bottom - placement.fit.stage + (placement.fit.cardFirst ? request : 0)
            if measuredFor == placement.key, let belowStage {
                guard needed > belowStage + 1, placement.bottom > viewport else { return false }
            }
            belowStage = needed
            measuredFor = placement.key
            return true
        }
    }

    private func answerKey(_ words: ProjectWords) -> String { "\(words.phase)#\(typeSize)#\(String(describing: widthClass))#\(barEdge != nil)" }

    struct AnswerFit: Equatable {
        var stage: CGFloat
        var cardFirst = false
    }

    struct AnswerPlacement: Equatable {
        let key: String
        let fit: AnswerFit
        let bottom: CGFloat

        // #901: the first measurement is often for a taller picture or another card order.
        // Scrolling on that frame hides Explore in 3D even though the next layout fits.
        @MainActor func requiresScroll(key: String, fit: AnswerFit, viewport: CGFloat) -> Bool {
            self.key == key && self.fit == fit && fit.stage <= ProjectView.stageFloor && viewport > 0 && bottom > viewport
        }
    }

    private func answerFit(_ words: ProjectWords) -> AnswerFit {
        var fit = cardFit(words)
        if barEdge != nil { fit.stage = DuoPage.stageHeight(viewport: answerRoom.viewport, limit: fit.stage) }
        return fit
    }

    private func cardFit(_ words: ProjectWords) -> AnswerFit {
        guard words.phase == .failed || words.actions.contains(.itWorks) else {
            let compact = typeSize.isAccessibilitySize && widthClass == .compact
            return AnswerFit(stage: compact ? 280 : Self.fullStage)
        }
        #if DEBUG
        // `-CounterpartStageHeight <points>`: a fixed stage, for choosing `recognisable` from real pictures.
        let forced = CGFloat(UserDefaults.standard.double(forKey: "CounterpartStageHeight"))
        if forced > 0 { return AnswerFit(stage: forced) }
        #endif
        let key = answerKey(words)
        let room = answerRoom.measuredFor == key ? answerRoom : Self.lastRoom[key]
        guard let room, let below = room.belowStage, room.viewport > 0 else { return AnswerFit(stage: 300) }
        let available = room.viewport - Self.answerMargin - below
        // Put the answer above the request before shrinking a recognisable picture.
        let first = available < Self.recognisable && room.request > 0
        let height = available + (first ? room.request : 0)
        return AnswerFit(stage: min(Self.fullStage, max(Self.stageFloor, height)), cardFirst: first)
    }

    // MARK: Hero

    /// The project's pictures: what will print, the two together, what was scanned (`ProjectGalleryView`). Under What
    /// you scanned (design §3.3): the way to make something else from this scan, on any project the Mac has a scan
    /// for, whatever its kind (a "copy" of a Leatherman whose scan was really meant for a case); where this one's
    /// scan came from; and what else was made from it. Each line that names a project opens it.
    @ViewBuilder private func scanLineage(_ object: Project) -> some View {
        let lineage = ScanLineage(object, in: store.projects)
        if object.canMakeFromScan || lineage.from != nil || !lineage.made.isEmpty {
            VStack(spacing: 6) {
                if object.canMakeFromScan {
                    Button { makeFromScan(object.id) } label: {
                        Label(typeSize.isAccessibilitySize ? "Reuse scan" : ScanLineage.action, systemImage: "plus.square.on.square").font(.subheadline.weight(.semibold))
                            .frame(maxWidth: .infinity).frame(minHeight: 32)
                    }
                    .buttonStyle(.glass)
                    .disabled(working || away)
                    .accessibilityHint("A case, a holder or another copy, from this scan. No new scan; this project stays as it is.")
                    .accessibilityLabel(ScanLineage.action)
                    .accessibilityIdentifier("make-from-scan")
                    if away {
                        Text(store.awayLine(object.id)).font(.footnote).foregroundStyle(.secondary)
                            .accessibilityIdentifier("make-from-scan-away")
                    }
                }
                if let from = lineage.from, let line = lineage.fromLine {
                    if from.exists {
                        Button { openProject(from.id) } label: { Label(line, systemImage: "arrow.turn.up.left").font(.footnote) }
                            .buttonStyle(.plain).foregroundStyle(Color.accentColor)
                            .accessibilityHint("Opens that project").accessibilityIdentifier("scan-from")
                    } else {
                        Label(line, systemImage: "arrow.turn.up.left").font(.footnote).foregroundStyle(.secondary)
                            .accessibilityIdentifier("scan-from")
                    }
                }
                if let line = lineage.madeLine {
                    if lineage.made.count == 1, let only = lineage.made.first {
                        Button { openProject(only.id) } label: { Label(line, systemImage: "arrow.turn.down.right").font(.footnote) }
                            .buttonStyle(.plain).foregroundStyle(Color.accentColor)
                            .accessibilityHint("Opens that project").accessibilityIdentifier("scan-made")
                    } else {
                        Menu {
                            ForEach(lineage.made) { link in Button(link.title) { openProject(link.id) } }
                        } label: { Label(line, systemImage: "arrow.turn.down.right").font(.footnote) }
                        .accessibilityIdentifier("scan-made")
                    }
                }
            }
            .multilineTextAlignment(.center)
            .padding(.horizontal, 20)
        }
    }

    /// The page's model (the file that prints, the newest design's), read from the store wherever the page shows it (#769):
    /// Share here, and the stage, which reads it itself (`ProjectGalleryView.stageModel`). It was `@State` that a one-shot
    /// `.task(id:)` set: on David's phone the pushed page's tasks are cancelled 4 ms after it appears and the instance on
    /// screen never runs them again (`BodyKick`). `ModelFiles.fetches` is observed, so `body` follows the store.
    private func modelURL(_ object: Project) -> URL? { store.models.file(object, "model.stl") }

    @ViewBuilder private func hero(_ object: Project, _ words: ProjectWords, stage: CGFloat) -> some View {
        // The scan while it's only on this phone, for Share until the Mac has it; from `body` too (#769, `BodyKick`).
        let scanKey = "\(object.id)#\(object.scan ?? "")"
        let _ = scanKick.on(scanKey) { [self] in scanURL = object.current == nil ? store.mac.localScan(object.id) : nil }
        VStack(spacing: 8) {
            // #842: with nothing to draw the stage is only as tall as the toolbar floating over it and its one line, so a
            // question's card and its answer are on the first screen. It grows to the full stage when the scan comes.
            ProjectGalleryView(store: store, project: object, words: words,
                               height: ProjectGalleryView.nothingToShow(object, localScan: scanURL) ? Self.emptyStage : stage,
                               arFile: $arFile, localScan: scanURL, working: working || away,
                               locate: { let version = viewingDesign
                                   act { try await store.mac.client.locate(object.id, versionId: version) }
                               },
                               requestedEntry: $requestedGalleryEntry)
            .task(id: scanKey) {
                _ = scanKick.claim(scanKey); scanURL = object.current == nil ? store.mac.localScan(object.id) : nil
            }
            .ignoresSafeArea(edges: .top)
            if !typeSize.isAccessibilitySize && barEdge == nil { scanLineage(object) }
        }
    }

    // MARK: State cards

    @ViewBuilder private func stateCard(_ object: Project, _ words: ProjectWords) -> some View {
        if let plan = object.print?.insertPlan, words.phase == .printed || words.phase == .sent || words.phase == .printing {
            PrintAssemblyGuide(plan, paused: object.print?.live?.state == "paused", layer: object.print?.live?.job?.layer)
        }
        switch words.phase {
        // A scan stopped before the fix, sent by itself to the project asking for it (#825): said before the question.
        case _ where store.recovering(object.id) != nil: workingCard(object, words)
        case .working, .sending: workingCard(object, words)
        // A printer question needs you too (an older Mac sends no status); it's answered in its sheet, not with photos.
        case .needsYou where object.printConfirmation != nil:
            PrintStatusCard(store: store, project: object, working: $working, openPrinting: { openPrinting(object.id) },
                            openConfirmation: { confirming = object.printConfirmation.map { IdentifiedProject(id: $0.id) } })
        case .needsYou: askCard(object)
        case .failed: failedCard(object, words)
        case .draft:
            if object.captureDeclared?.canStartIncomplete == false, let partial = object.incompleteCapture {
                incompleteCapturePrompt(object, partial)
                    .padding(16).glassEffect(.regular, in: .rect(cornerRadius: 24))
            } else if store.stoppedScanWords(object) != nil {
                stoppedScanCard(object)
            } else {
                draftCard(object, words)
            }
        case .sent: sentCard(words)
        // After a finished print, on a Mac that keeps the answer.
        case .printed where words.actions.contains(.itWorks) && store.projectSettings: didItFitCard(object)
        case .preparing, .printing: PrintStatusCard(store: store, project: object, working: $working, openPrinting: { openPrinting(object.id) },
                                                    openConfirmation: { confirming = object.printConfirmation.map { IdentifiedProject(id: $0.id) } })
        default: EmptyView()
        }
    }

    /// "Did it fit?": It works moves it to Done; Needs changes opens Ask for changes, started for you.
    private func didItFitCard(_ object: Project) -> some View {
        DidItFitCard(project: object, macName: store.macName, working: working,
                     itWorks: { act { try await store.mac.client.setStatus(object.id, .works) } },
                     needsChanges: { needsChanges(object) })
    }

    /// Says so on the Mac, then starts the change in Ask for changes.
    private func needsChanges(_ object: Project) {
        guard !away else { return }
        act { try await store.mac.client.setStatus(object.id, .needsChanges) }
        if !note.hasPrefix(Self.afterPrinting) { note = Self.afterPrinting + note }
        writing = true
    }
    static let afterPrinting = NotificationActions.afterPrinting

    /// Status (Not printed, Printed, Done, Needs changes), then Hide from Home apart from it: in ••• and on the capsule.
    @ViewBuilder private func statusChoices(_ object: Project, _ words: ProjectWords, inline: Bool = false, disabled: Bool = false) -> some View {
        let picker = Picker(selection: Binding(get: { shownStatus(object, words) }, set: { status in
            act { try await store.mac.client.setStatus(object.id, status) }
        })) {
            ForEach(ProjectStatus.choices, id: \.self) { Label($0.label, systemImage: $0.symbol).tag($0) }
        } label: { Label("Status", systemImage: "flag") }
        // On the capsule the choices are right there, one tap; in ••• they're a Status submenu. While the status can't be
        // set (an earlier design on the stage, the Mac away) it is a plain dimmed Status row instead: inside a Menu, iOS 27
        // keeps a menu-style Picker's submenu enabled whatever `.disabled` says, on the group or on the picker (train 12c).
        if disabled { Button {} label: { Label("Status", systemImage: "flag") }.disabled(true) }
        else if inline { picker.pickerStyle(.inline) } else { picker.pickerStyle(.menu) }
        // Apart from the status: a Done project hidden from Home is still Done.
        Section {
            if object.isArchived {
                Button("Show on Home", systemImage: "tray.and.arrow.up") { act { try await store.archive(object, false) } }
            } else {
                Button("Hide from Home", systemImage: "archivebox") { act { try await store.archive(object, true) } }
            }
        }
        .disabled(disabled)
    }

    /// The status in Project Settings; archived shows what's under it, and none set shows what the state says.
    private func shownStatus(_ object: Project, _ words: ProjectWords) -> ProjectStatus {
        if object.isArchived { return object.statusUnderneath }
        if let status = object.projectStatus { return status }
        switch words.phase {
        case .confirmed: return .works
        case .printed, .sent: return .printed
        default: return .notPrinted
        }
    }

    /// The printer has it but Counterpart can't follow it; with Bambu Connect, you still press Print on the Mac.
    private func sentCard(_ words: ProjectWords) -> some View {
        Label { Text(words.status).fixedSize(horizontal: false, vertical: true) } icon: { Image(systemName: words.phase.symbol) }
            .font(.subheadline.weight(.medium))
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(16)
            .glassEffect(.regular, in: .rect(cornerRadius: 24))
    }

    private func workingCard(_ object: Project, _ words: ProjectWords) -> some View {
        TimelineView(.periodic(from: .now, by: 10)) { context in
            // While the Mac isn't answering, time left stays as it was when the phone last heard (the line above says when),
            // never counting down as if it were live.
            let work = WorkProgress(object, now: away ? (store.heard[object.id] ?? context.date) : context.date)
            let recovering = store.recovering(object.id)
            let sending = words.phase == .sending || recovering != nil
            VStack(alignment: .leading, spacing: 12) {
                HStack {
                    Image(systemName: sending ? ProjectPhase.sending.symbol : words.phase.symbol).foregroundStyle(.blue).symbolEffect(.pulse)
                    Text(recovering.map(MacConnection.recoveringWords) ?? (sending ? "Sending to your Mac" : "Your Mac is working on it")).font(.headline)
                        .accessibilityIdentifier(recovering != nil ? "stranded-scan-sending" : "working-title")
                    Spacer()
                    if sending, let counts = store.sendCounts[object.id] {
                        Text("\(counts.arrived) of \(counts.total)").font(.subheadline.monospacedDigit()).foregroundStyle(.secondary)
                    } else if let left = work.remainingSec, let about = Format.about(max(60, left)) {
                        Text(about).font(.subheadline.monospacedDigit()).foregroundStyle(.secondary)
                    }
                }
                if let fraction = sending ? store.sendProgress[object.id] : work.fraction { ProgressView(value: fraction).tint(.blue) }
                else { ProgressView().progressViewStyle(.linear).tint(.blue) }
                Text(sending ? "Keep the app open until your files are sent." : ProjectWords.putDown)
                    .font(.footnote).foregroundStyle(.secondary)
                if !sending && object.state == .touchingUp {
                    Button(role: .destructive) { confirmCancelPass = true } label: {
                        Label("Cancel Pass", systemImage: "xmark.circle").frame(maxWidth: .infinity).frame(minHeight: 30)
                    }
                    .buttonStyle(.glass).controlSize(.regular)
                    .disabled(working || away)
                    .accessibilityIdentifier("cancel-pass")
                }
            }
            .padding(16)
            .glassEffect(.regular.tint(.blue.opacity(0.15)), in: .rect(cornerRadius: 24))
        }
    }

    @ViewBuilder private func questionPhoto(_ object: Project) -> some View {
        // No picture at all (a described project asked without one): nothing, rather than an empty box whose caption
        // would name a picture that isn't there.
        if !["file", "choice"].contains(object.openAsk?.type ?? ""),
           let path = object.openAsk.flatMap({ $0.photo != nil ? "asks/\($0.id).jpg" : nil }) ?? object.thumbnailPath {
            let ask = object.openAsk
            AskPhoto(project: object, path: path, region: ask?.photo != nil ? ask?.region : nil, caption: AskPicture.caption(ask))
        }
    }

    private func askCard(_ object: Project) -> some View {
        let numbersFirst = barEdge != nil && sizesForm(object) != nil
        return VStack(alignment: .leading, spacing: numbersFirst ? 8 : 12) {
            if !numbersFirst {
                Label("Your Mac has a question", systemImage: "questionmark.bubble.fill").font(.headline).foregroundStyle(.orange)
            }
            Text(ProjectWords.question(object)).fixedSize(horizontal: false, vertical: true)
            if !numbersFirst { questionPhoto(object) }
            // A size question: its numbers, prefilled, with Confirm as the one obvious action. Words and a caliper
            // photo stay below for whatever the numbers don't say.
            let answerable = object.openAsk?.answerable ?? true
            if let ask = object.openAsk, let form = AskSizesForm(ask) {
                AskSizesFields(form: form, working: askWorking, changed: { askSizes = $0 }) { sizes in answerWithSizes(object, sizes) }
                    .id(ask.id)
            } else if !answerable {
                // A kind this build doesn't know: the question and this sentence, and no answer control at all.
                Text("Update Counterpart on this \(UIDevice.current.userInterfaceIdiom == .pad ? "iPad" : "iPhone") to answer this kind of question here.")
                    .font(.footnote).foregroundStyle(.secondary).accessibilityIdentifier("ask-update")
            }
            // Keep the photo large, with its region and full-screen zoom. Only its place changes.
            if numbersFirst { questionPhoto(object) }
            // The photos it asks for may already be on this phone: a scan stopped before it was sent (#825). Sending it is a
            // tap; so is taking it off. The way out, too, when the phone's own send of it was refused.
            let kept = MacConnection.asksForScan(object) ? store.stoppedScans[object.id] : nil
            if let kept { keptScanAnswer(object, kept) }
            if answerable { AskButtons(store: store, project: object, sizes: sizesForm(object), keptScan: kept != nil && store.macCapabilities.contains("captureOnAsk"),
                                       working: $askWorking, problem: $askProblem) }
            // The Mac takes a typed answer when it says so (KAN-214 #204, `answers` includes "text").
            if answerable, object.openAsk?.answers.contains("text") == true {
                let trimmedAsk = askText.trimmingCharacters(in: .whitespacesAndNewlines)
                let askTooLong = trimmedAsk.utf16.count > Self.maxAskUTF16
                HStack(spacing: 8) {
                    TextField(numbersFirst ? "Add a note" : object.openAsk?.kind == "sizes" ? "Anything the numbers don't say…" : "Or answer in words…", text: $askText, axis: .vertical)
                        .lineLimit(1...4).padding(10).glassEffect(.regular, in: .rect(cornerRadius: 16))
                        .accessibilityIdentifier("ask-text")
                    Button { answerInWords(object) } label: { Image(systemName: "arrow.up").fontWeight(.semibold).frame(width: 36, height: 36) }
                        .buttonStyle(.glassProminent).buttonBorderShape(.circle)
                        .disabled(askWorking || trimmedAsk.isEmpty || askTooLong)
                        .accessibilityLabel("Send answer")
                }
                if askTooLong {
                    Text(Self.askTooLongWords).font(.footnote).foregroundStyle(.red)
                        .accessibilityIdentifier("ask-text-too-long")
                }
            }
            if let askProblem, !(askProblem == Self.askTooLongWords && askText.trimmingCharacters(in: .whitespacesAndNewlines).utf16.count > Self.maxAskUTF16) {
                Text(askProblem).font(.footnote).foregroundStyle(.red)
            }
        }
        .onChange(of: askText) { _, _ in
            if askProblem == Self.askTooLongWords && askText.trimmingCharacters(in: .whitespacesAndNewlines).utf16.count <= Self.maxAskUTF16 {
                askProblem = nil
            }
        }
        .padding(16)
        .glassEffect(.regular.tint(.orange.opacity(0.15)), in: .rect(cornerRadius: 24))
    }

    /// A stopped scan on this phone, on the card that asks for photos (#825): Send, or Remove. A Mac that can't take a scan
    /// here yet says to update it; Remove still works.
    private func keptScanAnswer(_ object: Project, _ stopped: MacConnection.StoppedScan) -> some View {
        let device = UIDevice.current.userInterfaceIdiom == .pad ? "iPad" : "iPhone"
        let takes = store.macCapabilities.contains("captureOnAsk")
        return VStack(alignment: .leading, spacing: 10) {
            Label("Your stopped scan's \(stopped.photos) photos are on this \(device).", systemImage: "photo.stack")
                .font(.subheadline.weight(.semibold))
                .accessibilityIdentifier("ask-kept-scan")
            if !takes {
                Text("Update Counterpart on your Mac to send them here.").font(.footnote).foregroundStyle(.secondary)
            }
            GlassEffectContainer(spacing: 8) {
                // At accessibility sizes two side by side break their names letter by letter: they stack, full width.
                let row = typeSize.isAccessibilitySize ? AnyLayout(VStackLayout(spacing: 8)) : AnyLayout(HStackLayout(spacing: 8))
                row {
                    if takes {
                        Button {
                            act {
                                let next = try await store.mac.sendStoppedScan(object.id, run: stopped.run)
                                MacConnection.setRecoveryRefusal(project: object.id, message: nil)
                                return next
                            }
                        } label: {
                            Label("Send Them", systemImage: "arrow.up.circle").frame(maxWidth: .infinity).frame(minHeight: 30)
                        }
                        .buttonStyle(.glassProminent)
                        .accessibilityIdentifier("ask-kept-scan.send")
                    }
                    Button(role: .destructive) {
                        act {
                            try await store.mac.removeStoppedScan(object.id, run: stopped.run)
                            MacConnection.setRecoveryRefusal(project: object.id, message: nil)
                            store.sendFailures[object.id] = nil
                            return nil
                        }
                    } label: {
                        Label("Remove", systemImage: "trash").frame(maxWidth: takes && !typeSize.isAccessibilitySize ? nil : .infinity).frame(minHeight: 30)
                    }
                    .buttonStyle(.glass)
                    .accessibilityIdentifier("ask-kept-scan.remove")
                }
                .controlSize(.large).font(.subheadline)
                .disabled(working || away)
            }
        }
    }

    /// The size card's numbers as they stand now, for whichever button is pressed; nil when the open question isn't
    /// a size question. Before the fields report their first state, the Mac's own numbers.
    private func sizesForm(_ object: Project) -> AskSizesForm? {
        guard let ask = object.openAsk, let asked = AskSizesForm(ask) else { return nil }
        if let askSizes, askSizes.fields.map(\.id) == asked.fields.map(\.id) { return askSizes }
        return asked
    }

    private static let maxAskUTF16 = 2000
    private static let askTooLongWords = "Keep your answer under 2,000 characters."

    /// A size question's numbers, with whatever is typed in the words box beside them.
    private func answerWithSizes(_ object: Project, _ sizes: [AskSizesForm.Answer]) {
        guard !sizes.isEmpty, !askWorking else { return }
        let text = askText.trimmingCharacters(in: .whitespacesAndNewlines)
        if text.utf16.count > Self.maxAskUTF16 { askProblem = Self.askTooLongWords; return }
        askWorking = true; askProblem = nil
        Task {
            defer { askWorking = false }
            do {
                let ticket = store.startRequest()
                store.replace(try await store.mac.client.answerAsk(object.id, text: text.isEmpty ? nil : text, sizes: sizes), ticket: ticket)
                askText = ""
            }
            catch let failure as CompanionError { askProblem = failure.message }
            catch { askProblem = CompanionError.unreachable.message }
        }
    }

    private func answerInWords(_ object: Project) {
        let text = askText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty, !askWorking else { return }
        if text.utf16.count > Self.maxAskUTF16 { askProblem = Self.askTooLongWords; return }
        // One answer carries everything the card holds: the words go with the numbers as they stand.
        var sizes: [AskSizesForm.Answer] = []
        switch sizesForm(object)?.carried {
        case .sizes(let carried): sizes = carried
        case .invalid: askProblem = AskSizesForm.invalidWords; return
        case .some(.none), nil: break
        }
        askWorking = true; askProblem = nil
        Task {
            defer { askWorking = false }
            do {
                let ticket = store.startRequest()
                if let ask = object.openAsk, ask.type == "choice" {
                    store.replace(try await store.mac.client.answerPreference(object.id, askId: ask.id, text: text), ticket: ticket)
                } else {
                    store.replace(try await store.mac.client.answerAsk(object.id, text: text, sizes: sizes), ticket: ticket)
                }
                askText = ""
            }
            catch let failure as CompanionError { askProblem = failure.message }
            catch { askProblem = CompanionError.unreachable.message }
        }
    }

    /// What happened and what to do, in plain words; the raw record stays under Details.
    private func failedCard(_ object: Project, _ words: ProjectWords) -> some View {
        let (happened, todo) = Self.split(object.failure)
        return VStack(alignment: .leading, spacing: 12) {
            Label(object.state == .failed && object.print != nil && object.current != nil ? "The print didn't finish" : "Your Mac couldn't finish",
                  systemImage: "exclamationmark.triangle.fill").font(.headline).foregroundStyle(.red)
            Text(happened)
            if let todo {
                HStack(alignment: .top, spacing: 10) {
                    Image(systemName: "lightbulb.fill").foregroundStyle(.yellow).frame(width: 20)
                    Text(todo).font(.subheadline).foregroundStyle(.secondary)
                }
            }
            if let note = words.page.printNote {
                Text(note).font(.subheadline).foregroundStyle(.secondary).accessibilityIdentifier("failed-print-note")
            }
            GlassEffectContainer(spacing: 8) {
                // On a phone's width two buttons side by side cut the second one's name ("Print the last v…", seen
                // with a real project): there they stack, each with the card's whole width.
                let stacked = widthClass == .compact && words.actions.contains(.retry) && words.page.printPlace == .card
                let row = stacked ? AnyLayout(VStackLayout(spacing: 8)) : AnyLayout(HStackLayout(spacing: 8))
                row {
                    // One filled control, the page's main action (`PageActions`): Try Again when a pass stopped, or
                    // printing again when the print failed. Printing is offered here under its true name, and then
                    // not in the bar.
                    if words.actions.contains(.retry) {
                        Button { act { try await store.mac.start(object.id) } } label: {
                            Label("Try Again", systemImage: "arrow.clockwise").fontWeight(.semibold).lineLimit(1).minimumScaleFactor(0.8).frame(maxWidth: .infinity).frame(height: 30)
                        }
                        .mainAction(words.page.main == .retry)
                        .accessibilityIdentifier("failed-retry")
                    }
                    if words.page.printPlace == .card, let print = words.page.printWords {
                        Button { openPrint(object.id) } label: {
                            Label(print, systemImage: "printer").fontWeight(words.page.printIsMain ? .semibold : .regular).lineLimit(1).minimumScaleFactor(0.8).frame(maxWidth: .infinity).frame(height: 30)
                        }
                        .mainAction(words.page.printIsMain)
                        .disabled(away)
                        .accessibilityIdentifier("failed-print")
                    }
                }
                .controlSize(.large).font(.subheadline)
                .disabled(working || away)
            }
            if let pass = object.passes.last {
                DisclosureGroup("Details") {
                    Text([pass.endingWords, pass.summary, Format.clock(Date(timeIntervalSince1970: (pass.endedAtMs ?? pass.startedAtMs) / 1000))]
                        .compactMap { $0 }.joined(separator: " · "))
                        .font(.caption2.monospaced()).foregroundStyle(.secondary).frame(maxWidth: .infinity, alignment: .leading).padding(.top, 4)
                        .textSelection(.enabled)
                }
                .font(.footnote).foregroundStyle(.secondary)
            }
        }
        .padding(16)
        .glassEffect(.regular.tint(.red.opacity(0.14)), in: .rect(cornerRadius: 24))
    }

    /// The Mac's failure sentence and, after it, what to do.
    static func split(_ failure: String?) -> (String, String?) {
        let text = (failure ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return ("Something went wrong on your Mac.", "Try again. Your scan and photos are kept.") }
        if let end = text.range(of: #"[.!?]\s+"#, options: .regularExpression) {
            let first = String(text[..<end.lowerBound]) + String(text[end.lowerBound])
            let rest = text[end.upperBound...].trimmingCharacters(in: .whitespaces)
            return (first, rest.isEmpty ? nil : rest)
        }
        return (text, nil)
    }

    /// A project that hasn't been sent: finish sending it, or add what it needs.
    /// A scan stopped after it kept photos: send what's there (the Mac rebuilds it and says plainly if it's too few), or
    /// scan it again. The same card on iPhone and iPad.
    private func stoppedScanCard(_ object: Project) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            Label(store.stoppedScanWords(object) ?? "", systemImage: "photo.stack").font(.headline)
                .accessibilityIdentifier("stopped-scan")
            if let partial = object.incompleteCapture { incompleteCapturePrompt(object, partial) }
            GlassEffectContainer(spacing: 8) {
                HStack(spacing: 8) {
                    Button {
                        act {
                            guard let stopped = store.stoppedScans[object.id] else { return nil }
                            return try await store.mac.sendStoppedScan(object.id, run: stopped.run)
                        }
                    } label: {
                        Label("Send to your Mac", systemImage: "arrow.up.circle").frame(maxWidth: .infinity).frame(height: 30)
                    }
                    .buttonStyle(.glassProminent)
                    .disabled(away)
                    .accessibilityIdentifier("stopped-scan.send")
                    if store.canScan {
                        Button { act { try await scan(object, handheld: false) } } label: {
                            Label("Scan again", systemImage: "cube.transparent").frame(maxWidth: .infinity).frame(height: 30)
                        }
                        .buttonStyle(.glass)
                        .accessibilityIdentifier("stopped-scan.again")
                    }
                }
                .controlSize(.large).font(.subheadline)
                .disabled(working || away)
            }
        }
        .padding(16)
        .glassEffect(.regular, in: .rect(cornerRadius: 24))
    }

    private func incompleteCapturePrompt(_ object: Project, _ partial: Project.IncompleteCapture) -> some View {
        IncompleteCapturePrompt(capture: partial, supported: store.macCapabilities.contains("allowIncompleteCapture"),
                                loaded: store.capabilitiesLoaded) {
            act { try await store.startIncompleteCapture(object.id, capture: partial) }
        }
        .id(partial)
        .disabled(working || away || store.sending.contains(object.id))
    }

    private func draftCard(_ object: Project, _ words: ProjectWords) -> some View {
        let uploadedPhotos = object.capture?.count ?? 0
        return VStack(alignment: .leading, spacing: 12) {
            Label(words.status, systemImage: "square.and.pencil").font(.headline)
            if let partial = object.incompleteCapture {
                incompleteCapturePrompt(object, partial)
            } else if uploadedPhotos > 0 {
                Text("\(uploadedPhotos) \(uploadedPhotos == 1 ? "photo" : "photos") already on your Mac. Send finishes the rest without re-scanning.")
                    .font(.footnote).foregroundStyle(.secondary)
            }
            GlassEffectContainer(spacing: 8) {
                HStack(spacing: 8) {
                    if words.actions.contains(.finishSending) || words.actions.contains(.makeIt) {
                        Button { act { try await finishSending(object) } } label: {
                            Label("Send to your Mac", systemImage: "arrow.up.circle").frame(maxWidth: .infinity).frame(height: 30)
                        }
                        .buttonStyle(.glassProminent)
                        .disabled(away)
                        .accessibilityIdentifier("draft.send")
                    }
                    if words.actions.contains(.scan) && store.canScan {
                        Button { act { try await scan(object, handheld: false) } } label: { Label("Scan", systemImage: "cube.transparent").frame(maxWidth: .infinity).frame(height: 30) }
                            .buttonStyle(.glass)
                    }
                    if words.actions.contains(.attachPhotos) {
                        Button { act { _ = try await store.mac.addCloseups(object.id, camera: false); return nil } } label: {
                            Label("Photos", systemImage: "photo").frame(maxWidth: .infinity).frame(height: 30)
                        }
                        .buttonStyle(.glass)
                    }
                }
                .controlSize(.large).font(.subheadline)
                .disabled(working || away)
            }
            if away {
                Text("Waiting for your Mac to answer before sending can continue.")
                    .font(.footnote).foregroundStyle(.secondary)
            }
        }
        .padding(16)
        .glassEffect(.regular, in: .rect(cornerRadius: 24))
    }

    // MARK: Bottom bar

    /// A failed pass that left an earlier model still offers changes and Print; with no model, the failed card's Try Again is the way on.
    private func showsBar(_ object: Project, _ words: ProjectWords) -> Bool {
        object.canAskForChanges || (words.phase != .needsYou && !(words.phase == .failed && object.current == nil))
    }

    @ViewBuilder private func printAction(_ object: Project, _ words: ProjectWords, stacked: Bool) -> some View {
        // The page's main action never truncates ("Print Ano…", lead review Nov 10): it keeps its whole
        // label and the ask field gives way.
        // On a phone's width a plain Print Another was as large as the card's own answer and read as
        // the first thing to press (captures, Nov 10). There, when Print is not the page's main
        // action, it is the printer symbol alone, named for VoiceOver by what it would print.
        let quiet = widthClass == .compact && !words.page.printIsMain
        let name = words.page.printWords ?? "Print"
        Button { openPrint(object.id) } label: {
            if quiet {
                Image(systemName: "printer.fill").frame(width: 36, height: 36)
            } else if stacked {
                // On a narrow screen, keep the action name together before spending a second line on the icon.
                ViewThatFits(in: .horizontal) {
                    Label(name, systemImage: "printer.fill").fixedSize()
                    Text(name).fixedSize()
                    Text(name).font(.callout).multilineTextAlignment(.center).fixedSize(horizontal: false, vertical: true)
                }
                .fontWeight(.semibold)
                .frame(maxWidth: .infinity, minHeight: 44)
            } else {
                Label(name, systemImage: "printer.fill").fontWeight(.semibold).lineLimit(1)
                    .fixedSize().padding(.horizontal, 8).frame(height: 36)
            }
        }
        .mainAction(words.page.printIsMain)
        .disabled(away)
        .buttonBorderShape(quiet ? .circle : (stacked ? .roundedRectangle(radius: 22) : .capsule))
        .controlSize(stacked ? .regular : .large)
        .fixedSize(horizontal: !stacked, vertical: true)
        .layoutPriority(1)
        .keyboardShortcut("p", modifiers: .command)
        .accessibilityLabel(name)
        .accessibilityIdentifier("print")
    }

    @ViewBuilder private func bottomBar(_ object: Project, _ words: ProjectWords, separatePrint: Bool = false) -> some View {
        // While the Mac works, a change waits and goes in when this pass finishes.
        let canCorrect = object.canAskForChanges
        // Print is in the bar only where the page's one decision puts it there, and filled only when it leads
        // (`PageActions`): never beside a card that already offers it.
        let canPrint = words.page.printInBar && !separatePrint
        if canCorrect || canPrint {
            // #844: at accessibility sizes Print Another's whole name beside the field was wider than the phone, and the
            // bar took the page with it (614 pt on a 402 pt iPhone). There the field and Print each take a row.
            let stacked = typeSize.isAccessibilitySize
            let pendingPhotos = canCorrect ? (store.corrections.availablePhotos(object) ?? []) : []
            let remainingPhotos = max(0, NewObjectView.photoLimit - pendingPhotos.count)
            VStack(spacing: 8) {
                if !pendingPhotos.isEmpty {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 8) {
                            ForEach(pendingPhotos, id: \.self) { name in
                                ProjectImage(project: object, path: "photos/\(name)", maxPixelSize: 200)
                                    .frame(width: 38, height: 38)
                                    .clipShape(.rect(cornerRadius: 10))
                            }
                            Text(pendingPhotos.count == 1 ? "1 photo attached" : "\(pendingPhotos.count) photos attached")
                                .font(.caption.weight(.medium))
                                .foregroundStyle(.secondary)
                                .padding(.trailing, 4)
                        }
                        .padding(.horizontal, 10).padding(.vertical, 6)
                    }
                    .glassEffect(.regular, in: .capsule)
                    .accessibilityIdentifier("attached-change-photos")
                }
                GlassEffectContainer(spacing: 10) {
                    (stacked ? AnyLayout(VStackLayout(spacing: 10)) : AnyLayout(HStackLayout(spacing: 10))) {
                        if canCorrect {
                            HStack(spacing: barEdge != nil ? 2 : 8) {
                                // A narrow field (beside Print Another) gets a placeholder that fits whole, never cut words.
                                TextField(fieldPlaceholder(pending: store.corrections.pending(object.id) != nil),
                                          text: $note, selection: $noteSelection, axis: .vertical)
                                    .lineLimit(1...4)
                                    .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { fieldWidth = $0 }
                                    .accessibilityLabel("Ask for changes")
                                    .focused($writing)
                                    .submitLabel(.send)
                                    .onSubmit { sendNote(object) }
                                    .accessibilityIdentifier("ask-for-changes")
                                // Per-send reasoning level override for this change request.
                                Menu {
                                    Picker("Reasoning level", selection: $changeReasoningEffort) {
                                        ForEach(SettingsSchema.reasoningEfforts, id: \.value) { Text($0.label).tag($0.value) }
                                    }
                                } label: {
                                    HStack(spacing: 3) {
                                        Image(systemName: "slider.horizontal.3")
                                        if !changeReasoningEffort.isEmpty {
                                            Text(SettingsSchema.reasoningEffortLabel(changeReasoningEffort))
                                                .font(.caption2.weight(.semibold))
                                        }
                                    }
                                    .foregroundStyle(changeReasoningEffort.isEmpty ? Color.secondary : Color.accentColor)
                                    .frame(minWidth: barEdge != nil ? 44 : nil, minHeight: barEdge != nil ? 44 : nil)
                                    .contentShape(.rect)
                                }
                                .disabled(working || away)
                                .accessibilityLabel("Reasoning level")
                                .accessibilityValue(SettingsSchema.reasoningEffortLabel(changeReasoningEffort))
                                .accessibilityIdentifier("change-reasoning-effort")
                                // Photos of the part or caliper measurements go with the next change (library or camera).
                                Menu {
                                    Button("Choose Photos", systemImage: "photo.on.rectangle") { attach(object, camera: false) }
                                    Button("Take Photo", systemImage: "camera") { attach(object, camera: true) }
                                } label: {
                                    Image(systemName: "photo.badge.plus").foregroundStyle(.secondary)
                                        .frame(minWidth: barEdge != nil ? 44 : nil, minHeight: barEdge != nil ? 44 : nil)
                                        .contentShape(.rect)
                                }
                                .disabled(working || away || remainingPhotos == 0)
                                .accessibilityLabel("Add photos")
                                .accessibilityIdentifier("attach-photos")
                                // Dictation is the keyboard's own; nothing here that doesn't do something.
                                if !note.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                                    Button { sendNote(object) } label: {
                                        Image(systemName: "arrow.up.circle.fill").font(.title2)
                                            .frame(minWidth: barEdge != nil ? 44 : nil, minHeight: barEdge != nil ? 44 : nil)
                                            .contentShape(.rect)
                                    }
                                        .disabled(working || away)
                                        .accessibilityLabel("Send changes")
                                }
                            }
                            .padding(.leading, 16).padding(.trailing, barEdge != nil ? 4 : 16).frame(minHeight: 50)
                            .frame(maxWidth: stacked ? .infinity : nil)
                            .glassEffect(.regular.interactive(), in: .capsule)
                        }
                        if canPrint && !writing {
                            printAction(object, words, stacked: stacked)
                        }
                    }
                }
            }
            .padding(.horizontal, 16)
            .padding(.bottom, 4)
        }
    }

    /// The longest placeholder that fits the field whole, in the reader's text size: the full sentence, a shorter one, or
    /// none (the field and its camera, with its accessibility label).
    private func fieldPlaceholder(pending: Bool) -> String {
        let choices = pending ? ["Will send when this step finishes", "Sends after this step", "Waiting…"] : ["Ask for changes…", "Changes…"]
        let font = UIFont.preferredFont(forTextStyle: .body)
        guard fieldWidth > 0 else { return choices[0] }
        return choices.first { ($0 as NSString).size(withAttributes: [.font: font]).width <= fieldWidth - 4 } ?? ""
    }

    /// Photos for the next change: the Mac keeps them with the project and uses them in its next pass.
    private func attach(_ object: Project, camera: Bool) {
        act {
            let remaining = max(0, NewObjectView.photoLimit - (store.corrections.availablePhotos(object)?.count ?? 0))
            guard remaining > 0 else { return object }
            let photos: [ChosenPhoto] = camera
                ? (try await PhotoSources.takePhoto()).flatMap(MacConnection.keep).map { [$0] } ?? []
                : try await store.mac.choosePhotos(limit: remaining)
            guard !photos.isEmpty else { return object }
            try await store.mac.sendChosen(object.id, photos, forMessage: true)
            notice = photos.count == 1 ? "Added a photo. Your Mac uses it in the next change." : "Added \(photos.count) photos. Your Mac uses them in the next change."
            return try await store.mac.get(object.id)
        }
    }

    private func sendNote(_ object: Project) {
        let text = note.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        writing = false
        // One id for this note across every try, so the Mac never records it twice.
        let photoNames = store.corrections.availablePhotos(object)
        let effort = changeReasoningEffort.isEmpty ? nil : changeReasoningEffort
        let messageId = attempts.id(for: text, photos: photoNames ?? [], in: object.id)
        if away {
            // The change is kept on this phone and sent, once, when the Mac answers (the same queue as a busy pass).
            store.queue(note: text, for: object.id, messageId: messageId, reasoningEffort: effort)
            attempts.settled(object.id)
            note = ""; changeReasoningEffort = ""
            notice = "Your change is saved on this phone. It goes to your Mac when it answers."
            return
        }
        if object.changesWait {
            // The Mac takes changes between passes; this one is sent the moment the pass ends.
            store.queue(note: text, for: object.id, messageId: messageId, reasoningEffort: effort)
            attempts.settled(object.id)
            note = ""; changeReasoningEffort = ""
            return
        }
        act {
            do {
                let next = try await store.mac.correct(object.id, text, photoNames: photoNames, messageId: messageId, reasoningEffort: effort)
                store.corrections.sent(text, for: object.id)
                attempts.settled(object.id)
                note = ""; changeReasoningEffort = ""; section = .activity
                return next
            } catch let failure as CompanionError where CorrectionQueue.waits(failure) {
                store.queue(note: text, for: object.id, messageId: messageId, reasoningEffort: effort)
                attempts.settled(object.id)
                note = ""; changeReasoningEffort = ""
                return nil
            }
        }
    }
}

// MARK: Sections

/// What changed, and the print's time, filament and printer. No card says nothing (first look U9): before slicing
/// there are no numbers, so the printer's row says when they come; with no printer, it says so and offers one.
struct ResultSection: View {
    let store: ProjectsStore
    let project: Project
    @Environment(AppModel.self) private var app
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            if let changes = project.current?.changes, !changes.isEmpty {
                Text("What changed").font(.headline)
                VStack(alignment: .leading, spacing: 10) {
                    ForEach(Array(changes.enumerated()), id: \.offset) { _, change in ChangeRow(change: change) }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(16)
                .background(Color.card, in: .rect(cornerRadius: 22))
            } else if let summary = project.current?.summary, !summary.isEmpty {
                Text("From your Mac").font(.headline)
                Text((try? AttributedString(markdown: summary, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace))) ?? AttributedString(summary))
                    .font(.subheadline).textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(16)
                    .background(Color.card, in: .rect(cornerRadius: 22))
            } else if project.current == nil {
                Text(store.words(project).busy ? "The model shows here when your Mac has made it." : "No model yet.")
                    .font(.subheadline).foregroundStyle(.secondary)
            }
            if project.current != nil {
                let time = Format.duration(project.print?.estimate?.seconds), grams = Format.grams(project.print?.estimate?.grams)
                let printer = store.printerName(project)
                if time != nil || grams != nil {
                    // #844: three tiles side by side at accessibility sizes were wider than the phone: there they stack.
                    (typeSize.isAccessibilitySize ? AnyLayout(VStackLayout(spacing: 12)) : AnyLayout(HStackLayout(spacing: 12))) {
                        if let time { InfoTile(title: "Print time", value: time, symbol: "clock") }
                        if let grams { InfoTile(title: "Filament", value: grams, symbol: "scalemass") }
                        if let printer { InfoTile(title: "Printer", value: printer, symbol: "printer") }
                    }
                    if printer == nil { noPrinter }
                } else if let printer {
                    printerRow(printer)
                } else {
                    noPrinter
                }
            }
        }
    }

    /// Before it's sliced: the printer it goes to, and when the numbers come. One row, nothing empty.
    private func printerRow(_ name: String) -> some View {
        HStack(spacing: 12) {
            Image(systemName: "printer").font(.title3).foregroundStyle(.secondary).frame(width: 28)
            VStack(alignment: .leading, spacing: 2) {
                Text(name).font(.headline)
                Text("Print time and filament show here once it’s sliced for printing.")
                    .font(.subheadline).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 0)
        }
        .padding(14)
        .background(Color.card, in: .rect(cornerRadius: 20))
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("result-printer")
    }

    /// No printer to print on: say so, with the way to choose one. Nothing while the Mac's printers are still loading.
    /// Review F3: a printer chosen for this project that's no longer on the Mac says so, and Choose a Printer opens this
    /// project's print sheet, whose picker sets its printer. With no printers at all, Add a Printer opens Printers.
    @ViewBuilder private var noPrinter: some View {
        if let catalog = store.catalog {
            let none = catalog.destinations.isEmpty
            HStack(spacing: 12) {
                Image(systemName: "printer").font(.title3).foregroundStyle(.secondary).frame(width: 28)
                Text(none ? "No printer set up yet." : "The printer chosen for this project isn’t on your Mac anymore.")
                    .font(.headline).fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("result-no-printer")
                Spacer(minLength: 8)
                Button(none ? "Add a Printer" : "Choose a Printer") { app.route = none ? .printers : .print(project.id) }.disabled(store.away)
                    .buttonStyle(.glass)
                    .accessibilityIdentifier("result-choose-printer")
            }
            .padding(14)
            .background(Color.card, in: .rect(cornerRadius: 20))
        } else if let problem = store.printerProblem {
            // Review F3: the printer list can't be had: say so, with the way to try again; never an empty row.
            HStack(spacing: 12) {
                Image(systemName: "printer").font(.title3).foregroundStyle(.secondary).frame(width: 28)
                Text(problem).font(.subheadline).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("result-printers-problem")
                Spacer(minLength: 8)
                Button("Try Again") { Task { await store.loadPrinters() } }.buttonStyle(.glass)
                    .accessibilityIdentifier("result-printers-retry")
            }
            .padding(14)
            .background(Color.card, in: .rect(cornerRadius: 20))
        } else {
            // While the printer list is on its way: one plain line that says so.
            HStack(spacing: 12) {
                ProgressView().frame(width: 28)
                Text("Asking your Mac about its printers…").font(.subheadline).foregroundStyle(.secondary)
                    .accessibilityIdentifier("result-printers-loading")
                Spacer(minLength: 0)
            }
            .padding(14)
            .background(Color.card, in: .rect(cornerRadius: 20))
        }
    }
}

struct ChangeRow: View {
    let change: Project.Change
    var body: some View {
        HStack(alignment: .top, spacing: 10) {
            Image(systemName: symbol).foregroundStyle(tint).frame(width: 20)
            Text(text).font(.subheadline)
        }
        .accessibilityElement(children: .combine)
    }
    private var symbol: String {
        switch change.tag {
        case "added": "plus.circle.fill"
        case "changed": "pencil.circle.fill"
        case "assumed": "ruler"
        default: "exclamationmark.triangle.fill"
        }
    }
    private var tint: Color {
        switch change.tag {
        case "added": .green
        case "changed", "assumed": .blue
        default: .yellow
        }
    }
    private var text: String {
        guard let tolerance = change.toleranceMm else { return change.text }
        return change.text + String(format: " (±%.1f mm)", tolerance)
    }
}

/// Your request, the photos you added, your scan as one strip, and your follow-ups.
struct InputsSection: View {
    let project: Project
    var projects: [Project] = []
    var openProject: (String) -> Void = { _ in }
    var queued: [CorrectionQueue.Message] = []
    var queueFailed = false
    @State private var viewing: String?

    var body: some View {
        let conversation = ProjectConversation(project: project, projects: projects, queued: queued, queueFailed: queueFailed)
        LazyVStack(alignment: .leading, spacing: 16) {
            if let line = conversation.inheritedLine, let from = conversation.inheritedFrom {
                if from.exists {
                    Button(line) { openProject(from.id) }.buttonStyle(.plain).font(.subheadline).foregroundStyle(.secondary)
                } else {
                    Text(line).font(.subheadline).foregroundStyle(.secondary)
                }
                ForEach(conversation.inheritedEntries) { entry in
                    ConversationBubble(entry: entry) { EmptyView() }.opacity(0.72)
                }
                Divider()
            }
            ForEach(conversation.entries) { entry in
                ConversationBubble(entry: entry) {
                    pictures(entry.photos)
                    if let scan = entry.scan { ScanStrip(project: project, scan: scan) }
                }
            }
            if conversation.entries.isEmpty { Text("No request was saved with this project.").foregroundStyle(.secondary) }
            // A scan with its photos is the strip above; this line is for a scan that came as a model file only.
            if project.scan != nil, project.capture?.isEmpty ?? true {
                Label("Walk-around scan, saved on your Mac", systemImage: "cube.transparent").font(.subheadline).foregroundStyle(.secondary)
            }
            if !conversation.otherPhotos.isEmpty {
                Text("Other project photos").font(.headline)
                Text("These photos aren't linked to a message.").font(.caption).foregroundStyle(.secondary)
                pictures(conversation.otherPhotos)
            }
        }
        .sheet(item: Binding(get: { viewing.map(IdentifiedPath.init) }, set: { viewing = $0?.id })) { item in
            NavigationStack {
                ProjectImage(project: project, path: item.id, maxPixelSize: 2400)
                    .scaledToFit()
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .background(Color.black)
                    .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { viewing = nil } } }
            }
        }
    }

    @ViewBuilder private func pictures(_ paths: [String]) -> some View {
        if !paths.isEmpty {
            LazyVGrid(columns: [GridItem(.adaptive(minimum: 90), spacing: 8)], spacing: 8) {
                ForEach(paths, id: \.self) { path in
                    Button { viewing = path } label: {
                        ProjectImage(project: project, path: path, maxPixelSize: 400).frame(height: 110).clipShape(.rect(cornerRadius: 12))
                    }
                    .buttonStyle(.plain).accessibilityLabel(path.hasPrefix("photos/") ? "Photo" : "Scan image")
                }
            }
        }
    }
}

private struct IdentifiedPath: Identifiable { let id: String }

/// The passes as a stage timeline: the current stage pulses, and each step shows the worker's own words.
struct ActivitySection: View {
    let store: ProjectsStore
    let project: Project

    var body: some View {
        VStack(alignment: .leading, spacing: 18) {
            if project.passes.isEmpty {
                Text("Work shows here once your Mac starts.").font(.subheadline).foregroundStyle(.secondary)
            }
            ForEach(Array(project.passes.enumerated().reversed()), id: \.offset) { index, pass in
                PassTimeline(store: store, project: project, index: index, pass: pass, latest: index == project.passes.count - 1)
            }
        }
    }
}

struct PassTimeline: View {
    let store: ProjectsStore
    let project: Project
    let index: Int
    let pass: Project.Pass
    let latest: Bool
    @State private var lines: [Project.Activity] = []
    @State private var expanded = false

    private var running: Bool { pass.endedAtMs == nil && project.state == .touchingUp }

    private var steps: [(title: String, detail: String?, state: StepState)] {
        if let stages = pass.stages, !stages.isEmpty {
            // The last stage carries how the pass ended: one that stopped to ask or stopped short is never a green tick.
            let ended: StepState? = pass.ending.map { $0 == .finished ? .done : $0 == .asked ? .asked : .failed }
            return stages.enumerated().map { offset, stage in
                let last = offset == stages.count - 1
                let state: StepState = last && ended != nil ? ended! : stage.endedAtMs != nil ? .done : (pass.failed ? .failed : running ? .current : .done)
                return (stage.words, nil, state)
            }
        }
        let title = pass.note.map { "Your change: “\($0)”" } ?? (index == 0 ? "Your Mac made it" : "Another pass")
        return [(title, pass.summary, running ? .current : pass.failed ? .failed : .done)]
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            // Each pass says when it ran and how it ended, in the Mac's words, and what it was asked to change.
            Text([index == 0 ? "First pass" : "Pass \(index + 1)", Format.clock(Date(timeIntervalSince1970: pass.startedAtMs / 1000)), pass.endingWords]
                    .compactMap { $0 }.joined(separator: " · "))
                .font(.caption.weight(.semibold)).foregroundStyle(pass.ending == .stopped ? Color.red : pass.ending == .asked ? .orange : .secondary)
                .padding(.bottom, pass.requestedChange == nil ? 8 : 2)
                .accessibilityIdentifier("pass-\(index + 1)-header")
            if let change = pass.requestedChange {
                Text("Your change: “\(change)”").font(.footnote).foregroundStyle(.secondary).lineLimit(3).padding(.bottom, 8)
            }
            // #616: the pass that sealed a design says which one, so Activity and the design sections name the same thing.
            if let sealed = DesignHistory(project).sealedLine(passStartedAtMs: pass.startedAtMs) {
                Label(sealed, systemImage: "seal").font(.footnote).foregroundStyle(.secondary).padding(.bottom, 8)
                    .accessibilityIdentifier("pass-\(index + 1)-sealed")
            }
            ForEach(Array(steps.enumerated()), id: \.offset) { i, step in
                HStack(alignment: .top, spacing: 12) {
                    VStack(spacing: 0) {
                        Image(systemName: step.state.symbol).foregroundStyle(step.state.color)
                            .symbolEffect(.pulse, isActive: step.state == .current)
                        if i < steps.count - 1 { Rectangle().fill(.quaternary).frame(width: 2).frame(minHeight: 22) }
                    }
                    VStack(alignment: .leading, spacing: 3) {
                        Text(step.title).font(.body.weight(.semibold)).foregroundStyle(step.state == .pending ? .secondary : .primary)
                        if let detail = step.detail, !detail.isEmpty { Text(detail).font(.subheadline).foregroundStyle(.secondary).lineLimit(expanded ? nil : 4) }
                        if (step.state == .current || step.state == .failed || i == steps.count - 1) && pass.count > 0 {
                            DisclosureGroup(isExpanded: $expanded) {
                                VStack(alignment: .leading, spacing: 4) {
                                    ForEach(Array(lines.enumerated()), id: \.offset) { _, line in
                                        Text("\(Format.clock(Date(timeIntervalSince1970: line.atMs / 1000)))  \(line.text)")
                                            .font(line.kind == "tool" ? .caption2.monospaced() : .caption)
                                            .foregroundStyle(.secondary).textSelection(.enabled)
                                    }
                                    if lines.isEmpty { ProgressView() }
                                }
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .padding(10).background(Color.well, in: .rect(cornerRadius: 12)).padding(.top, 6)
                            } label: {
                                Text("What your Mac did (\(pass.count))").font(.footnote).foregroundStyle(.secondary)
                            }
                        }
                    }
                    .padding(.bottom, 14)
                }
            }
        }
        .task(id: expanded ? "\(project.updatedAtMs)" : "closed") {
            guard expanded else { return }
            if let activity = try? await store.mac.passActivity(project.id, index: index) { lines = activity }
        }
        .onAppear { if latest && running { expanded = true } }
    }
}

enum StepState: Equatable {
    case done, current, failed, pending
    /// The pass stopped here to ask the person something.
    case asked
    var symbol: String {
        switch self { case .done: "checkmark.circle.fill"; case .current: "circle.dotted.circle"; case .failed: "xmark.circle.fill"; case .pending: "circle"; case .asked: "questionmark.circle.fill" }
    }
    var color: Color {
        switch self { case .done: .green; case .current: .blue; case .failed: .red; case .pending: .secondary; case .asked: .orange }
    }
}

// MARK: AR

/// Quick Look AR for the model at true size: the STL (millimetres, Z up) as a real USDZ (metres, Y up), resting on the
/// surface the person points at (`PartUSDZ`). AR Quick Look opens USDZ and Reality files by what they are; until Nov 11
/// the app wrote a Reality file (`Entity.write(to:)`) and named it `.usdz`, so a designed part never appeared.
enum ARModel {
    /// The part's AR file beside its STL, named for what it wears: `model.<rrggbb>.ar.usdz`, or `model.neutral.ar.usdz`
    /// before a spool is chosen. The `.ar` keeps it apart from the files the app wrote before, which are cleared away.
    static func target(forSTL url: URL, tint hex: String?) -> URL {
        let colour = hex.map { String($0.drop(while: { $0 == "#" }).prefix(6)).lowercased() } ?? "neutral"
        return url.deletingPathExtension().appendingPathExtension("\(colour).ar.usdz")
    }

    /// The spool's colour as sRGB 0…1, or the stage's neutral material before one is chosen (AR wears what the stage wears).
    static func srgb(_ hex: String?) -> SIMD3<Float> {
        if let value = hex.flatMap({ Int($0.drop(while: { $0 == "#" }).prefix(6), radix: 16) }) {
            return SIMD3(Float((value >> 16) & 255), Float((value >> 8) & 255), Float(value & 255)) / 255
        }
        var r: CGFloat = 0, g: CGFloat = 0, b: CGFloat = 0, a: CGFloat = 0
        ModelStage.neutral.getRed(&r, green: &g, blue: &b, alpha: &a)
        return SIMD3(Float(r), Float(g), Float(b))
    }

    /// How long writing a part's USDZ may take before the chip offers Try Again (#606: it had no deadline, so a conversion
    /// that never returned left "Preparing AR…" up for good). A large part takes seconds.
    static let exportDeadline: Duration = .seconds(60)

    /// The STL as USDZ for AR Quick Look, written once beside it, off the main actor. Nil when it can't be made in time.
    @MainActor static func usdz(fromSTL url: URL, tint hex: String? = nil, deadline: Duration = exportDeadline) async -> URL? {
        let target = target(forSTL: url, tint: hex)
        removeStale(beside: url)
        if PartUSDZ.isUSDZ(target) { return target }
        MediaTrace.record("ar.export-start", ["format": "usdz"])
        let colour = srgb(hex)
        let work = Task.detached(priority: .userInitiated) { () throws -> Int in
            guard let data = try? Data(contentsOf: url, options: .mappedIfSafe), data.count > 84 else { throw PartUSDZ.Failure.empty }
            let triangles = STLMesh.triangles(data)
            try PartUSDZ.write(triangles, srgb: colour, to: target)
            return triangles.count
        }
        do {
            let triangles = try await bounded(work, deadline: deadline)
            let bytes = (try? FileManager.default.attributesOfItem(atPath: target.path)[.size] as? Int) ?? 0
            MediaTrace.record("ar.export-end", ["success": "true", "format": "usdz", "triangles": String(triangles), "bytes": String(bytes),
                                                "preview": String(QLPreviewController.canPreview(target as NSURL))])
            return target
        } catch {
            let code = switch error as? PartUSDZ.Failure {
            case .empty?: "empty-export"
            case .notUSDZ?: "not-usdz"
            case .cancelled?: "cancelled"
            case nil: error is Deadline ? "deadline" : String((error as NSError).code)
            }
            MediaTrace.record("ar.export-end", ["success": "false", "format": "usdz", "code": code])
            return nil
        }
    }

    /// #691, #845: where a design's parts are written as one AR file: beside the first part, named by every part's file and
    /// colour, so a change to either writes a new one.
    static func target(forParts urls: [URL], tints: [String?]) -> URL {
        let key = zip(urls, tints).map { "\($0.lastPathComponent)@\($1 ?? "neutral")" }.joined(separator: "|")
        var hash: UInt64 = 0xcbf29ce484222325
        for byte in key.utf8 { hash = (hash ^ UInt64(byte)) &* 0x100000001b3 }
        return urls[0].deletingLastPathComponent().appendingPathComponent("parts-\(String(hash, radix: 16)).ar.usdz")
    }

    /// A design's parts as one USDZ for AR Quick Look, each part in its colour (the stage's neutral without one), written
    /// once, off the main actor. Nil when it can't be made in time.
    @MainActor static func usdz(fromParts urls: [URL], tints: [String?], deadline: Duration = exportDeadline) async -> URL? {
        guard !urls.isEmpty, urls.count == tints.count else { return nil }
        let target = target(forParts: urls, tints: tints)
        if PartUSDZ.isUSDZ(target) { return target }
        MediaTrace.record("ar.export-start", ["format": "usdz", "parts": String(urls.count)])
        let colours = tints.map(srgb)
        let work = Task.detached(priority: .userInitiated) { () throws -> Int in
            var parts: [([PartUSDZ.Triangle], SIMD3<Float>)] = []
            for (url, colour) in zip(urls, colours) {
                guard let data = try? Data(contentsOf: url, options: .mappedIfSafe), data.count > 84 else { throw PartUSDZ.Failure.empty }
                parts.append((STLMesh.triangles(data), colour))
            }
            try PartUSDZ.write(parts: parts, to: target)
            return parts.reduce(0) { $0 + $1.0.count }
        }
        do {
            let triangles = try await bounded(work, deadline: deadline)
            MediaTrace.record("ar.export-end", ["success": "true", "format": "usdz", "parts": String(urls.count), "triangles": String(triangles)])
            return target
        } catch {
            MediaTrace.record("ar.export-end", ["success": "false", "format": "usdz", "parts": String(urls.count)])
            return nil
        }
    }

    struct Deadline: Error {}

    /// `work`'s result, or `Deadline` once `deadline` passes, or `CancellationError` when the caller is cancelled: whichever
    /// comes first. It never waits for work that ignores cancellation (Model I/O's conversion can't be stopped): that work
    /// is cancelled and left to finish on its own, and `PartUSDZ.write` moves its file into place only once it is whole.
    static func bounded<T: Sendable>(_ work: Task<T, Error>, deadline: Duration) async throws -> T {
        let once = Once<T>()
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                once.install(continuation)
                let timer = Task {
                    do { try await Task.sleep(for: deadline) } catch { return }
                    once.finish(.failure(Deadline())) { work.cancel() }
                }
                Task {
                    let result: Result<T, Error>
                    do { result = .success(try await work.value) } catch { result = .failure(error) }
                    timer.cancel(); once.finish(result)
                }
            }
        } onCancel: {
            work.cancel(); once.finish(.failure(CancellationError()))
        }
    }

    /// The first result wins, including one that arrives before the continuation is installed.
    private final class Once<T: Sendable>: @unchecked Sendable {
        private let lock = NSLock()
        private var result: Result<T, Error>?
        private var continuation: CheckedContinuation<T, Error>?
        func install(_ continuation: CheckedContinuation<T, Error>) {
            lock.lock()
            if let result { lock.unlock(); continuation.resume(with: result) } else { self.continuation = continuation; lock.unlock() }
        }
        func finish(_ value: Result<T, Error>, beforeResuming: () -> Void = {}) {
            lock.lock()
            guard result == nil else { lock.unlock(); return }
            result = value
            let continuation = continuation; self.continuation = nil
            lock.unlock()
            // Claim the timeout before cancelling. Cancellation handlers may reenter and must run
            // outside the lock, but the caller must already see cancellation when it gets Deadline.
            beforeResuming()
            continuation?.resume(with: value)
        }
    }

    /// The AR files the app wrote before Nov 11 beside this STL (`model.usdz`, `model.<rrggbb>.usdz`) are Reality files:
    /// never handed to AR Quick Look again, and their space comes back. So do the scratch files a write left when the app
    /// stopped partway (`ar-<uuid>.usda`/`.usdz`, #840: every crashed tap left one), once no write could still own them.
    static func removeStale(beside url: URL, now: Date = Date()) {
        let folder = url.deletingLastPathComponent(), base = url.deletingPathExtension().lastPathComponent + "."
        guard let names = try? FileManager.default.contentsOfDirectory(atPath: folder.path) else { return }
        for name in names where name.hasPrefix(base) && name.lowercased().hasSuffix(".usdz") {
            let file = folder.appendingPathComponent(name)
            if !PartUSDZ.isUSDZ(file) {
                try? FileManager.default.removeItem(at: file)
                MediaTrace.record("ar.stale-removed", ["name": name])
            }
        }
        let abandoned = now.addingTimeInterval(-2 * Double(exportDeadline.components.seconds))
        // Only the writer's own scratch names (`PartUSDZ.isScratch`), and only when the file's date can be read and is old
        // enough that no write could still own it (review R4 on #843).
        for name in names where PartUSDZ.isScratch(name) {
            let file = folder.appendingPathComponent(name)
            guard let modified = (try? file.resourceValues(forKeys: [.contentModificationDateKey]))?.contentModificationDate else { continue }
            if modified < abandoned {
                try? FileManager.default.removeItem(at: file)
                MediaTrace.record("ar.scratch-removed", ["name": String(name.suffix(5))])
            }
        }
    }

    /// Presents AR Quick Look; false when the file isn't one it can open (then nothing is presented).
    @discardableResult @MainActor static func show(_ url: URL) -> Bool {
        guard QLPreviewController.canPreview(url as NSURL), let presenter = PhotoSources.topViewController() else { return false }
        let controller = QLPreviewController()
        let source = ARSource(url: url)
        controller.dataSource = source
        objc_setAssociatedObject(controller, &ARSource.key, source, .OBJC_ASSOCIATION_RETAIN_NONATOMIC)
        presenter.present(controller, animated: true)
        return true
    }

    private final class ARSource: NSObject, QLPreviewControllerDataSource {
        nonisolated(unsafe) static var key = 0
        let url: URL
        init(url: URL) { self.url = url }
        func numberOfPreviewItems(in controller: QLPreviewController) -> Int { 1 }
        func previewController(_ controller: QLPreviewController, previewItemAt index: Int) -> QLPreviewItem {
            let item = ARQuickLookPreviewItem(fileAt: url)
            item.allowsContentScaling = false
            return item
        }
    }
}

private struct PhoneProjectSettings: View {
    @Environment(AppModel.self) private var app
    let store: ProjectsStore
    let id: String
    let close: () -> Void
    var body: some View {
        if let project = store.project(id) {
            ProjectSettingsForm(project: project, files: project.settingsFiles,
                load: { try await context() },
                save: { patch in
                    let ticket = store.startRequest()
                    let saved = try await store.mac.client.setProjectSettings(id, patch)
                    guard store.requestIsCurrent(ticket) else { throw CancellationError() }
                    store.replace(saved, ticket: ticket)
                    if patch["status"] == .string("works"), let pending = project.pendingFollowup { store.corrections.sent(pending, for: id) }
                }, duplicate: {
                    let ticket = store.startRequest()
                    let copied = try await store.mac.client.duplicate(id)
                    guard store.requestIsCurrent(ticket) else { throw CancellationError() }
                    store.replace(copied, ticket: ticket)
                    app.route = .project(copied.id)
                }, delete: {
                    try await store.mac.delete(id)
                    store.remove(id); close()
                }, download: { try await store.mac.client.download(project, $0.id) })
        }
    }
    private func context() async throws -> ProjectSettingsForm.Context {
        let catalog = try await store.mac.printers()
        let fusion = try? await store.mac.client.settings().fusion?.state
        var colours: [ProjectSettingsForm.Colour] = []
        var filamentProblem: String?
        do {
            let loaded = try await store.mac.filaments(id)
            // A blocked spool can't be a default; with nothing else loaded, say why there is no choice (#912).
            filamentProblem = loaded.nothingToChoose
            colours = loaded.filaments.map { spool in
                .init(id: String(spool.slot), name: spool.title,
                    value: .object(spool.isExternal ? ["external": .bool(true)] : ["amsSlot": .number(Double(spool.slot))]))
            }
            if !colours.isEmpty { colours.insert(.init(id: "auto", name: "Suggested spool", value: .object(["auto": .bool(true)])), at: 0) }
        } catch { filamentProblem = (error as? CompanionError)?.message ?? "Couldn't read the printer's filament." }
        return .init(printers: catalog.destinations.map { .init(id: $0.id, name: $0.name,
            quality: $0.offersQuality, strength: $0.offersStrength, copies: $0.capabilities?.copies == true, materialChoice: $0.capabilities?.materialChoice == true) },
            defaultPrinter: catalog.defaultDestinationId, colours: colours, fusionAvailable: ["connected", "not-running"].contains(fusion ?? ""), filamentProblem: filamentProblem,
            checksPrinter: store.macCapabilities.contains("defaultPrinter"))
    }
}

/// "Did it fit?" after a finished print, on the project page and the finished Printing screen alike.
struct DidItFitCard: View {
    @Environment(\.dynamicTypeSize) private var typeSize
    let project: Project
    let macName: String?
    let working: Bool
    let itWorks: () -> Void
    let needsChanges: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Label(ProjectWords.outcomeQuestion(project), systemImage: "ruler").font(.headline)
            Text("Try it where it goes. Your answer stays with the project on \(macName ?? "your Mac").")
                .font(.subheadline).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            GlassEffectContainer(spacing: 10) {
                let layout = typeSize >= .xxLarge ? AnyLayout(VStackLayout(spacing: 10)) : AnyLayout(HStackLayout(spacing: 10))
                layout {
                    Button(action: itWorks) {
                        Label("It Works", systemImage: "checkmark").font(.subheadline.weight(.semibold))
                            .lineLimit(nil).fixedSize(horizontal: false, vertical: true)
                            .frame(maxWidth: .infinity, minHeight: 36)
                    }
                    .buttonStyle(.glassProminent).tint(.okGreen)
                    .accessibilityIdentifier("it-works")
                    Button(action: needsChanges) {
                        Label("Needs Changes", systemImage: "pencil").font(.subheadline.weight(.semibold))
                            .lineLimit(nil).fixedSize(horizontal: false, vertical: true)
                            .frame(maxWidth: .infinity, minHeight: 36)
                    }
                    .buttonStyle(.glass)
                    .accessibilityIdentifier("needs-changes")
                }
                .disabled(working)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(16)
        .glassEffect(.regular, in: .rect(cornerRadius: 24))
    }
}

extension View {
    /// The page's one filled control when `main`, a plain glass button otherwise. Views never choose the fill
    /// themselves: it comes from `PageActions.main`.
    @ViewBuilder func mainAction(_ main: Bool) -> some View {
        if main { buttonStyle(.glassProminent) } else { buttonStyle(.glass) }
    }
}

/// A size question's fields: one row per size the Mac asked about, in its words, prefilled with its number, and one
/// button. The rules for what is sent are `AskSizesForm`'s (CounterpartKit).
struct AskSizesFields: View {
    @Environment(\.dynamicTypeSize) private var typeSize
    @State var form: AskSizesForm
    let working: Bool
    /// The fields as they stand, so the card's other answers (words, a caliper photo) carry the same numbers.
    var changed: (AskSizesForm) -> Void = { _ in }
    let send: ([AskSizesForm.Answer]) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            ForEach($form.fields) { $field in
                let layout = typeSize.isAccessibilitySize
                    ? AnyLayout(VStackLayout(alignment: .leading, spacing: 6))
                    : AnyLayout(HStackLayout(alignment: .firstTextBaseline, spacing: 10))
                layout {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(field.label.prefix(1).uppercased() + field.label.dropFirst()).font(.subheadline.weight(.medium))
                            .fixedSize(horizontal: false, vertical: true)
                        // Where the number came from (#622): a published one names its product and source, so it can run to two lines.
                        Text(AskSizesForm.source(field)).font(.caption).foregroundStyle(Color(uiColor: .secondaryLabel))
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    HStack(spacing: 4) {
                        AskSizeNumber(text: $field.text, label: field.label, id: field.id)
                        Text("mm").font(.subheadline).foregroundStyle(.secondary)
                    }
                    .padding(.horizontal, 12).padding(.vertical, 8)
                    .glassEffect(.regular, in: .rect(cornerRadius: 14))
                }
            }
            Button { if let answer = form.answer { send(answer) } } label: {
                Label(form.unchanged ? "Confirm These Sizes" : "Send These Sizes", systemImage: "checkmark")
                    .fontWeight(.semibold).multilineTextAlignment(.center)
                    .fixedSize(horizontal: false, vertical: true).frame(maxWidth: .infinity, minHeight: 30)
            }
            .buttonStyle(.glassProminent).controlSize(.large)
            .disabled(working || form.answer == nil)
            .accessibilityIdentifier("ask-sizes-confirm")
            if form.answer == nil {
                Text(AskSizesForm.invalidWords).font(.footnote).foregroundStyle(.secondary)
            }
        }
        .onAppear { changed(form) }
        .onChange(of: form) { _, now in changed(now) }
    }
}

/// One size's number. Tapping it selects the whole number, so typing replaces the Mac's figure instead of landing
/// in front of it.
private struct AskSizeNumber: View {
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.projectBarEdge) private var barEdge
    @Binding var text: String
    let label: String
    let id: String
    @State private var selection: TextSelection?
    @FocusState private var focused: Bool

    var body: some View {
        TextField("", text: $text, selection: $selection)
            .focused($focused)
            .keyboardType(.decimalPad).multilineTextAlignment(.trailing)
            .font(.title3.monospacedDigit().weight(.semibold))
            .frame(minWidth: 84, maxWidth: typeSize.isAccessibilitySize ? .infinity : 84)
            .accessibilityLabel("\(label), millimetres")
            .accessibilityIdentifier("ask-size-\(id)")
            .onChange(of: focused) { _, now in
                if now, !text.isEmpty { selection = TextSelection(range: text.startIndex..<text.endIndex) }
            }
            .toolbar {
                if barEdge != nil && focused {
                    ToolbarItem(placement: .topBarPinnedTrailing) {
                        Button("Done", systemImage: "keyboard.chevron.compact.down") { focused = false }
                    }
                    .visibilityPriority(.high)
                }
            }
    }
}


private extension View {
    @ViewBuilder func projectSectionPicker(largeText: Bool) -> some View {
        if largeText { pickerStyle(.menu).buttonStyle(.glass) }
        else { pickerStyle(.segmented) }
    }
}
