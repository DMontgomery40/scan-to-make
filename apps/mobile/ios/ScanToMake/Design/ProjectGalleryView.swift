import SwiftUI
import CounterpartKit

/// The pictures at the top of a project's page: every entry of the project's `ProjectGallery`, one at a time, on the
/// dark stage. A row of labels under the stage moves between them: none for one entry, a few labels for the common
/// two or three, a scrolling row for a designer's dozen plates. The labels sit below the stage, never over it, so a
/// drag always turns the model (HIG, Page controls: a scrolling row for an arbitrary number of pages; Segmented
/// controls: short noun labels, no introductory text).
struct ProjectGalleryView: View {
    let store: ProjectsStore
    let project: Project
    let words: ProjectWords
    let height: CGFloat
    /// The part's AR file once the AR chip has prepared it, with the model and colour it was written from (the page's
    /// Share offers it too). Only the file for the model on the stage now is shown: never the newest design's on an earlier one.
    @Binding var arFile: PreparedAR?
    /// The scan while it is still only on this phone (before the Mac has it).
    let localScan: URL?
    var working = false
    /// "See it together": asks the Mac where the scanned object sits in a part made before passes said.
    var locate: (() -> Void)? = nil
    /// External selection request (e.g. jumping to "inside" from the Showcase card).
    @Binding var requestedEntry: String?
    @State private var selected: String?
    /// Entries whose model is here but can't be drawn (review F7 on #525): their picture stays, and the line says so.
    @State private var undrawable: Set<String> = []
    /// Entries whose stage picture didn't come either: then the stage's own line says both and its Try Again tries both.
    @State private var pictureFailed: Set<String> = []
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.projectBarEdge) private var barEdge
    @Environment(\.dynamicTypeSize) private var typeSize
    @State private var measured: [String: [Double]] = [:]
    @State private var showingPhotos = false
    @State private var showingSize = false
    /// The part's AR file is being written (`ARModel.usdz`), or couldn't be.
    @State private var arPreparing = false
    @State private var arFailed = false
    @State private var arTask: Task<Void, Never>?
    /// This gallery's own tag in the media trace (`gallery.url`), passed to its stage (`stage.url`).
    @State private var instance = String(UUID().uuidString.prefix(8))
    /// The downloads the stage needs start from `body` too, and `gallery.url` is logged from it (#769, `BodyKick`).
    @State private var wants = BodyKick()
    @State private var urlTrace = BodyKick()

    /// The part's own mesh when it isn't the page's `model.stl` (`Project.partMesh`, #769): a sealed design's file
    /// (`versions/<id>/touched.stl`, #616), or a multi-part design's merged `current/model.stl`. Fetched like any project file.
    private var ownMesh: String? { project.partMesh.flatMap { $0 == "model.stl" ? nil : $0 } }
    private var effectiveModelURL: URL? { Self.stageModel(store: store, project: project) }
    /// The colour the part's AR file is written in (`Project.arTint`).
    private var arTint: String? { project.arTint }
    /// The AR file for the model and colour on the stage now, if one was written (`PreparedAR`, as Share asks it).
    private var arURL: URL? { Self.arUSDZ(arFile, store: store, project: project) }

    /// The part's mesh file on the stage: its own mesh when it has one (an earlier design's, a multi-part design's merged
    /// mesh), else the page's model (the newest design's `model.stl`). Read from the store here, where the stage draws it,
    /// never handed down from the page (#769): the merged mesh and earlier designs always were, and reached the stage on
    /// David's phone.
    static func stageModel(store: ProjectsStore, project: Project) -> URL? {
        if let own = project.partMesh, own != "model.stl" { return store.models.file(project, own) }
        return store.models.file(project, "model.stl")
    }

    /// The USDZ the AR chip and the page's Share offer: only one written from the model and colour on the stage now.
    static func arUSDZ(_ file: PreparedAR?, store: ProjectsStore, project: Project) -> URL? {
        file?.usdz(for: stageModel(store: store, project: project), tint: project.arTint)
    }
    private var gallery: ProjectGallery { ProjectGallery(project: project, scanOnThisDevice: localScan != nil) }
    private var entry: ProjectGallery.Entry? {
        let entries = gallery.entries
        return entries.first { $0.id == selected } ?? entries.first
    }

    /// What the stage's downloads depend on.
    private var wantKey: String { "\(project.id)#\(ownMesh ?? "")#\(project.scan ?? "")#\(project.mediaVersionTag)#\(String(describing: project.scanFiles))#\(scenePhase)#\(entry?.id ?? "")#\(Self.partMeshes(entry).map { project.assemblyDigest(for: $0) ?? $0 }.joined(separator: ","))" }

    /// #691: the part meshes the shown entry draws. They can arrive after the project is ready (a `project.updated` whose
    /// `keys` include `current`), with the same entry and media version, so they are part of what the stage wants: their
    /// arrival starts their downloads and the stage redraws without leaving the page.
    static func partMeshes(_ entry: ProjectGallery.Entry?) -> [String] {
        if let entry, case .parts(let drawn) = entry.drawing { return drawn.map(\.mesh) }
        if let entry, entry.kind == .together {
            switch entry.drawing {
            case .model(let path) where path.hasSuffix("/together.usdz"): return [path]
            case .assembly(let path, _, _) where path.hasSuffix("/use.stl"): return [path]
            default: break
            }
        }
        return []
    }

    var body: some View {
        // #769: a pushed page's instance can draw without running its `.task`s (`BodyKick`): the downloads start from here too.
        let _ = traceURL()
        let _ = wants.on(wantKey) { [self] in want() }
        let corners = cornerTools
        VStack(spacing: barEdge == nil ? 10 : 4) {
            stage
                .frame(height: height)
                .clipped()
                .modifier(DuoStage(project: project, entries: gallery.entries, selected: $selected,
                                   measured: measured, instance: instance, poster: referencePoster))
                .overlay(alignment: .bottom) {
                    if barEdge == nil || corners { controls.padding(.bottom, corners ? 10 : 0) }
                }
            // On a short stage even one row across the bottom can obscure the part being edited.
            if barEdge != nil && !corners { controls }
            if typeSize.isAccessibilitySize, let entry { pictureControls(entry) }
            if let entry { unavailable(entry) }
            if !typeSize.isAccessibilitySize && gallery.entries.count > 1 { labels }
        }
        .sheet(isPresented: $showingPhotos) {
            if let entry { ScanPhotos(project: project, photos: entry.photos) }
        }
        .onChange(of: "\(effectiveModelURL?.path ?? "")#\(project.spoolColour ?? "")") { cancelAR(); arFailed = false }
        .onChange(of: scenePhase) { _, phase in if phase != .active { cancelAR() } }
        .onChange(of: selected) { cancelAR(); arFailed = false }
        .onChange(of: requestedEntry) { _, target in
            if let target {
                selected = target
                requestedEntry = nil
            }
        }
        .onDisappear { cancelAR() }
        // On every appear too, not only a new key: coming back to the page starts again a download that failed meanwhile
        // (`want` does nothing for one running or here).
        .task(id: wantKey) { _ = wants.claim(wantKey); want() }
    }

    /// The store fetches them, so leaving the page never stops a download. Coming back to the page or to the app
    /// starts again one that failed meanwhile (a suspended app's transfer drops).
    private func want() {
        guard scenePhase == .active else { return }
        if let ownMesh { store.models.want(project, ownMesh) }
        if case .file(let path) = scanModel { store.models.want(project, path) }
        // Only a Together drawn with the scan in its seats needs the scan; a copy's is the part alone (#691).
        if gallery.entries.contains(where: { if case .assembly = $0.drawing { return true }; return false }), case .file(let path) = togetherModel { store.models.want(project, path) }
        // #691: the shown design's part meshes, each fetched like any project file.
        for mesh in Self.partMeshes(entry) { store.models.want(project, mesh) }
    }

    /// #691: the shown entry's parts on this device, each with its stage colour; nil until every part's mesh is here.
    private func stageParts(_ drawn: [ProjectGallery.DrawnPart]) -> [StagePart]? {
        let parts = drawn.compactMap { part in store.models.file(project, part.mesh).map { StagePart(url: $0, tint: tint(part.colour)) } }
        return parts.count == drawn.count && !parts.isEmpty ? parts : nil
    }

    /// `gallery.url`, from `body` (#769): this gallery's part model, logged when it changes, with the stage it tags.
    private func traceURL() {
        let url = effectiveModelURL
        guard urlTrace.claim(url?.path ?? "") else { return }
        MediaTrace.record("gallery.url", ["gallery": instance, "url": String(url != nil), "mesh": ownMesh ?? "model.stl", "entry": entry?.id ?? "none"],
                          context: MediaTrace.Context(project: project.id, version: project.mediaVersionTag))
    }

    // MARK: The models the stage draws

    private var limit: Double { Double(CompanionClient.scanLimit) }
    /// What you scanned: the scan model the Mac offers that this phone takes (the phone's own beside a Mac rebuild).
    private var scanModel: Project.ScanModel { project.scanModel(limit: limit) }
    /// Together: the scan whose frame the seats are in.
    private var togetherModel: Project.ScanModel { project.scanModel(together: true, limit: limit) }
    /// The scan to draw: the Mac's once it is here; this phone's own (before the Mac has one, or while it comes).
    private var scanURL: URL? {
        if case .file(let path) = scanModel, let file = store.models.file(project, path) { return file }
        return localScan
    }
    private var togetherScanURL: URL? {
        if case .file(let path) = togetherModel { return store.models.file(project, path) }
        return nil
    }

    /// The still for an entry (`StagePicture`, the stage's one still picture): its Mac picture until its model is drawn,
    /// and if it can't be; that one is coming; or that none can be had.
    private func still(_ entry: ProjectGallery.Entry) -> StagePicture {
        let problem = modelProblem(entry)
        // The model can't be had either: the stage's one line says both; its Try Again also retries the model when that can help.
        // When the Mac couldn't draw a picture at all, that is what the line says beside the model's reason (review S4).
        let still = project.still(for: entry)
        let neverDrawn = still == .notAvailable
        let missing: (line: String, retry: (() -> Void)?)? = problem.map { problem in
            let retry: (() -> Void)? = problem.reason.retryable ? problem.path.map { path in { store.models.retry(project, path) } } : nil
            return (problem.reason.line(entry.kind, pictureToo: true, neverDrawn: neverDrawn, device: Self.device), retry)
        }
        return StagePicture(project: project, still: still, label: entry.label,
                            unavailableLine: entry.kind == .plate ? "No picture of this plate came with the file." : "Your Mac couldn’t draw a picture of this.",
                            modelMissing: missing, modelFailed: problem != nil,
                            failedChanged: { failed in if failed { pictureFailed.insert(entry.id) } else { pictureFailed.remove(entry.id) } },
                            controlsInset: barEdge == nil ? Self.controlsHeight : 0)
    }

    /// Why an entry's 3D model isn't drawn, from how its fetch actually ended (board X100: a refused part was called "too
    /// detailed", a scan's words for a size it never had): its line, the file to try again, and whether trying can help.
    private struct ModelProblem { var reason: ModelUnavailable; var path: String? }
    private func modelProblem(_ entry: ProjectGallery.Entry) -> ModelProblem? {
        let (path, model): (String?, Project.ScanModel?) = switch entry.drawing {
        case .model(let drawn) where entry.kind == .part || entry.kind == .together || drawn == "model.stl": (drawn, nil)
        case .model: (nil, scanURL == nil ? scanModel : nil)
        // Together needs both: the scan, and the part (review S4: with the scan here and the part missing it said nothing).
        case .assembly(let part, _, _): togetherScanURL == nil ? (nil, togetherModel) : (part, nil)
        case .picture: (nil, nil)
        // #691: the first part whose mesh isn't here yet; its fetch says why.
        case .parts(let drawn): (drawn.first { store.models.file(project, $0.mesh) == nil }?.mesh, nil)
        }
        let fetch: ModelFiles.Fetch? = if let path { store.models.file(project, path) == nil ? store.models.fetch(project, path) : nil }
            else if case .file(let file)? = model { store.models.fetch(project, file) }
            else if case .tooLarge? = model { .tooLarge } else { nil }
        let retryPath: String? = path ?? { if case .file(let file)? = model { return file }; return nil }()
        switch fetch {
        case .failed?: return ModelProblem(reason: store.reachable == false ? .notAnswering : .didntCome, path: retryPath)
        case .refused?: return ModelProblem(reason: .refused, path: retryPath)
        case .tooLarge?: return ModelProblem(reason: .tooLarge, path: nil)
        default: return undrawable.contains(entry.id) ? ModelProblem(reason: .undrawable, path: nil) : nil
        }
    }

    /// One plain line under the stage when an entry's model can't be had: its picture stays above it. A picture's own
    /// state is the stage's (`StagePicture`), never a second line here.
    @ViewBuilder private func unavailable(_ entry: ProjectGallery.Entry) -> some View {
        // The picture failed too: the stage already says both in one line, with one Try Again for both.
        if let problem = modelProblem(entry), !pictureFailed.contains(entry.id), project.still(for: entry) != .notAvailable {
            if problem.reason.retryable {
                HStack(spacing: 8) {
                    Text(problem.reason.line(entry.kind, device: Self.device)).font(.footnote).foregroundStyle(.secondary)
                    if let path = problem.path {
                        Button("Try Again") { store.models.retry(project, path) }.font(.footnote.weight(.semibold))
                            .accessibilityIdentifier("gallery-model-retry")
                    }
                }
                .padding(.horizontal, 16)
                .accessibilityElement(children: .contain).accessibilityIdentifier("gallery-model-unavailable")
            } else {
                Text(problem.reason.line(entry.kind, device: Self.device)).font(.footnote).foregroundStyle(.secondary)
                    .multilineTextAlignment(.center).padding(.horizontal, 16).accessibilityIdentifier("gallery-model-unavailable")
            }
        }
    }

    // MARK: Stage

    /// The main stage may show the last local file while waiting for a replacement. A comparison
    /// must never suggest it is the new one. Require every file in this version before looking up
    /// a cached pose, including both sides of an assembly. No fallback to a prior download.
    private func referencePoster(_ entry: ProjectGallery.Entry) -> ModelStage.PosterKey? {
        let paths: [String]
        switch entry.drawing {
        case .model where entry.kind == .scan:
            guard case .file(let path) = scanModel else { return nil }
            paths = [path]
        case .model(let path): paths = [path]
        case .assembly(let part, _, _):
            guard case .file(let scan) = togetherModel else { return nil }
            paths = [part, scan]
        case .parts(let parts): paths = parts.map(\.mesh)
        case .picture: return nil
        }
        guard ProjectReference.isCurrent(paths, project: project, files: store.models) else { return nil }
        return model(for: entry)?.posterKey
    }

    /// Both the stage and a reference to its cached still use the same pose, materials and files.
    /// Only the visible entry installs drawing callbacks or starts any work.
    private func model(for entry: ProjectGallery.Entry) -> ModelStage? {
        switch entry.drawing {
        case .model(let path):
            let part = entry.kind == .part || entry.kind == .together || path == "model.stl"
            return ModelStage(url: part ? store.models.file(project, path) : scanURL, tint: tint(entry.colour))
        case .assembly(let part, _, let seats):
            // Both models or neither: a part with no scan at its seats would not be Together.
            return ModelStage(url: togetherScanURL == nil ? nil : store.models.file(project, part), tint: tint(entry.colour),
                              object: togetherScanURL, seats: seats.map(\.matrix))
        case .parts(let meshes):
            let parts = stageParts(meshes)
            return ModelStage(url: parts?.first?.url, parts: parts ?? [])
        case .picture:
            return nil
        }
    }

    private func showing(_ model: ModelStage, entry: ProjectGallery.Entry) -> ModelStage {
        var stage = model
        stage.measured = { drawn(entry, $0) }
        stage.placeholder = AnyView(still(entry))
        stage.undrawable = { undrawable.insert(entry.id) }
        stage.drawn = { undrawable.remove(entry.id) }
        stage.traceOwner = instance
        return stage
    }

    @ViewBuilder private var stage: some View {
        if let entry {
            if let model = model(for: entry) {
                showing(model, entry: entry).id(entry.id)
            } else {
                // A different picture gets a new stage, never one holding the last entry's picture (#741).
                still(entry).id(entry.id)
            }
        } else if let photo = project.photoPicture {
            // Photos sent, no scan model or result yet: the subject the Mac cut out, as the project's card shows it.
            StagePicture(project: project, still: .picture(photo), label: "Your photo")
        } else {
            // Nothing to show yet: coming while the Mac works, else said plainly.
            let empty = Self.emptyStage(project, busy: words.busy)
            StagePicture(project: project, still: empty.still, label: project.title ?? "Your project", unavailableLine: empty.line)
        }
    }

    /// The stage of a project with nothing to draw (no scan, no model, no photo): while the Mac works, that it's coming;
    /// otherwise one calm line that names no failure and offers no Try Again (review of #831). Kept as a stage rather
    /// than dropped: the page's toolbar floats over it on every layout, and it is where the scan appears once it comes.
    /// No gallery entry and no photo: the stage only says "Nothing to show yet." (#842, `ProjectView.emptyStage`).
    static func nothingToShow(_ project: Project, localScan: URL?) -> Bool {
        ProjectGallery(project: project, scanOnThisDevice: localScan != nil).entries.isEmpty && project.photoPicture == nil
    }

    static func emptyStage(_ project: Project, busy: Bool) -> (still: Project.Still, line: String) {
        (busy ? .waiting : .notAvailable, "Nothing to show yet.")
    }

    /// The device the stage's lines name ("this iPad", "this phone").
    static var device: String { UIDevice.current.userInterfaceIdiom == .pad ? "iPad" : "phone" }

    /// The model drew (`ModelStage` measured it): its size for the chip, and any earlier "couldn't be shown" line goes
    /// (review S5 on #539). ModelStage measures before it draws its poster, so a poster that then fails still says so.
    private func drawn(_ entry: ProjectGallery.Entry, _ size: [Double]) {
        measured[entry.id] = size
        undrawable.remove(entry.id)
    }

    /// The stage's material colour for a spool: floored so a dark filament reads on the dark stage
    /// (CounterpartKit `StageMaterial`); swatches and names elsewhere keep the spool's real colour.
    private func tint(_ colour: ProjectGallery.Colour) -> UIColor? {
        guard let hex = StageMaterial.drawnHex(for: colour), let value = Int(hex.dropFirst().prefix(6), radix: 16) else { return nil }
        return UIColor(red: CGFloat((value >> 16) & 255) / 255, green: CGFloat((value >> 8) & 255) / 255, blue: CGFloat(value & 255) / 255, alpha: 1)
    }

    // MARK: Controls on the stage: AR, the scan's photos, Together, and the size of what is shown

    /// What the row of controls takes at the stage's bottom: its padding and one glass button or chip. The stage's words lay
    /// out above it (`StagePicture.controlsInset`).
    static let controlsHeight: CGFloat = 14 + 44

    /// On the taller, idle accessibility stage, use the clear lower corners for symbols. Keeping
    /// an entire row for just AR pushed Print off a short page. Explanations and errors get their
    /// own room below, as do controls when the keyboard makes the stage shallow.
    private var cornerTools: Bool {
        guard barEdge != nil, typeSize.isAccessibilitySize, height >= 200, let entry,
              !undrawable.contains(entry.id), let chip = arChip(entry) else { return false }
        switch chip {
        case .show, .prepare: return true
        default: return false
        }
    }

    @ViewBuilder private var controls: some View {
        if let entry {
            GlassEffectContainer(spacing: 10) {
                // #844: at accessibility sizes the AR chip beside "Part · 166.2 × 157.4 × 48.4 mm" was wider than the
                // phone. The row is used when it fits the stage; otherwise each control takes a line of its own.
                ViewThatFits(in: .horizontal) {
                    controlRow(entry, stacked: false)
                    controlRow(entry, stacked: true)
                }
                // #848: at accessibility sizes each chip was two lines tall over the model: there they are their symbols,
                // named as before for VoiceOver. A chip that says something went wrong keeps its words.
                .labelStyle(typeSize.isAccessibilitySize || barEdge != nil ? AnyLabelStyle(.iconOnly) : AnyLabelStyle(.titleAndIcon))
                .font(barEdge != nil && !typeSize.isAccessibilitySize ? .body : .caption.weight(.semibold))
                .controlSize(barEdge != nil && !typeSize.isAccessibilitySize ? .large : .regular)
            }
            .padding(.horizontal, 14).padding(.vertical, barEdge != nil ? 0 : 14)
        }
    }

    /// The stage's controls in a row, or (`stacked`) one per line, leading, for accessibility text sizes (#844).
    @ViewBuilder private func controlRow(_ entry: ProjectGallery.Entry, stacked: Bool) -> some View {
        (stacked ? AnyLayout(VStackLayout(alignment: .leading, spacing: 8)) : AnyLayout(HStackLayout(spacing: barEdge != nil ? 6 : 10))) {
            if let ar = arChip(entry), !(typeSize.isAccessibilitySize && ar.hasMessage) {
                arButton(ar).buttonBorderShape(barEdge != nil && ar.isSymbol ? .circle : .automatic)
            }
            if barEdge != nil && typeSize.isAccessibilitySize && !stacked { Spacer(minLength: 0) }
            if entry.kind == .scan, !entry.photos.isEmpty {
                Button { showingPhotos = true } label: { Label(entry.photos.count == 1 ? "1 photo" : "\(entry.photos.count) photos", systemImage: "photo.on.rectangle") }
                    .stageButton().buttonBorderShape(barEdge != nil ? .circle : .automatic).accessibilityIdentifier("gallery-photos")
            }
            if entry.isPlacementSurface, let text = project.current?.togetherNotice {
                Text(text).font(.caption).fixedSize(horizontal: false, vertical: true)
                    .padding(.horizontal, 10).padding(.vertical, 6).stageChip().accessibilityIdentifier("gallery-availability")
            }
            if entry.isPlacementSurface, let locate, project.canLocate {
                Button(action: locate) { Label("See it together", systemImage: "cube.transparent") }
                    .stageButton().buttonBorderShape(barEdge != nil ? .circle : .automatic).disabled(working).accessibilityIdentifier("gallery-locate")
                    .accessibilityHint("Your Mac works out where the scanned object sits in this part, without changing it")
            }
            if !stacked && !(barEdge != nil && typeSize.isAccessibilitySize) { Spacer(minLength: 0) }
            if !typeSize.isAccessibilitySize { sizeChip(entry, stacked: stacked) }
        }
    }

    @ViewBuilder private func sizeChip(_ entry: ProjectGallery.Entry, stacked: Bool) -> some View {
        if let size = entry.sizeText(measured[entry.id]) {
            Text(size).font(.caption.monospacedDigit().weight(.semibold)).lineLimit(stacked ? nil : 1)
                .minimumScaleFactor(barEdge == nil ? 0.8 : 1)
                .fixedSize(horizontal: barEdge != nil && !stacked, vertical: stacked)
                .padding(.horizontal, 12).padding(.vertical, 8).stageChip()
                .accessibilityLabel(size).accessibilityIdentifier("gallery-size")
        }
    }

    /// A full-size selector instead of a strip of partly visible buttons. No range of sizes
    /// can split a measurement between two lines. The ruler always names the selected view.
    @ViewBuilder private func pictureControls(_ entry: ProjectGallery.Entry) -> some View {
        let choices = gallery.entries
        let axes = Format.dimensions(measured[entry.id] ?? entry.sizeMm)
        // Put an AR message below the model. When there is no view picker it
        // takes that spot beside the ruler, so retrying doesn't displace Print.
        let message = arChip(entry).flatMap { $0.hasMessage ? $0 : nil }
        let compactRuler = choices.count > 1 || message != nil
        if compactRuler || axes != nil {
            VStack(alignment: .leading, spacing: 12) {
                if choices.count > 1, let message { arMessage(message) }
                HStack(spacing: 12) {
                    if choices.count > 1 {
                        Menu {
                            ForEach(choices) { item in
                                Button {
                                    selected = item.id
                                    showingSize = false
                                } label: {
                                    if item.id == entry.id { Label(item.label, systemImage: "checkmark") }
                                    else { Text(item.label) }
                                }
                                .accessibilityIdentifier("gallery-\(item.id)")
                            }
                        } label: {
                            HStack(spacing: 8) {
                                // Keep named plates and numbered scans distinct. The menu and VoiceOver
                                // always give the complete name, including on the narrowest displays.
                                ViewThatFits(in: .horizontal) {
                                    Text(entry.label).fixedSize()
                                    Text(entry.kind == .part ? entry.measures : entry.label)
                                        .multilineTextAlignment(.leading).fixedSize(horizontal: false, vertical: true)
                                }
                                Spacer(minLength: 0)
                                Image(systemName: "chevron.up.chevron.down").font(.caption2)
                            }
                            .frame(maxWidth: .infinity, minHeight: 44)
                        }
                        .buttonStyle(.glass).buttonBorderShape(.roundedRectangle(radius: 20))
                        .accessibilityLabel("View").accessibilityValue(entry.label)
                        .accessibilityIdentifier("gallery-views")
                    } else if let message {
                        arMessage(message)
                    }
                    if let size = entry.sizeText(measured[entry.id]) {
                        Button {
                            showingSize.toggle()
                        } label: {
                            if compactRuler {
                                Image(systemName: "ruler").frame(minWidth: 44, minHeight: 44)
                            } else {
                                Label("Size", systemImage: "ruler").frame(maxWidth: .infinity, minHeight: 44)
                            }
                        }
                        .buttonStyle(.glass)
                        .buttonBorderShape(compactRuler ? .circle : .roundedRectangle(radius: 20))
                        .fixedSize(horizontal: compactRuler, vertical: true)
                        .accessibilityLabel(showingSize ? "Hide dimensions" : "Show dimensions")
                        .accessibilityValue(size)
                        .accessibilityIdentifier("gallery-size")
                    }
                }
                .font(.footnote.weight(.semibold))
                if showingSize, let axes {
                    ForEach(Array(zip(["X", "Y", "Z"], axes)), id: \.0) { axis, value in
                        LabeledContent(axis) {
                            Text("\(value) mm").monospacedDigit().foregroundStyle(.primary)
                        }
                        .accessibilityElement(children: .combine)
                        .accessibilityIdentifier("gallery-size-\(axis)")
                    }
                    .font(.callout)
                }
            }
            .padding(.horizontal, 20)
        }
    }

    private func arMessage(_ chip: ARChip) -> some View {
        arButton(chip)
            .font(.footnote.weight(.semibold))
            .buttonBorderShape(.roundedRectangle(radius: 20))
            .fixedSize(horizontal: false, vertical: true)
    }

    @ViewBuilder private var retryARLabel: some View {
        if typeSize.isAccessibilitySize {
            Text("Retry AR").frame(maxWidth: .infinity, minHeight: 44)
                .accessibilityLabel("AR didn’t open. Try Again")
        } else {
            Label("AR didn’t open. Try Again", systemImage: "arkit")
        }
    }

    // MARK: AR: one control, for what the stage shows

    /// What the stage's AR chip can do for an entry. A part is prepared on tap from the mesh its stage turns
    /// (`Entry.arMesh`, #769: an earlier design's own file, a multi-part design's merged mesh); the scan is Object
    /// Capture's own USDZ. Together, a plate and a designer's 3MF picture have no AR file the phone can make, so they
    /// offer none. While the model comes the chip is there and says so; when it didn't come, the chip waits, dimmed,
    /// for the stage's Try Again (#606).
    enum ARChip: Equatable {
        case show(URL), prepare(URL), preparing, failed(URL), failedScan(URL), needsMac, coming, didntCome(String)

        var hasMessage: Bool {
            switch self {
            case .failed, .failedScan, .needsMac: true
            case .show, .prepare, .preparing, .coming, .didntCome: false
            }
        }

        var isSymbol: Bool {
            switch self {
            case .show, .prepare, .didntCome: true
            default: false
            }
        }
    }

    /// The chip while the model a chip needs isn't on this phone yet: coming, or didn't come (the stage's Try Again asks again).
    private func waiting(for path: String) -> ARChip? {
        switch store.models.fetch(project, path) {
        case .failed?, .refused?: return .didntCome(path)
        case .tooLarge?: return nil
        default: return .coming
        }
    }

    /// Whether the chip is there at all, and what it opens, is `Entry.ar` (#840): the one rule every client derives from the
    /// project's own state. What follows only says how far along that file is on this phone.
    private func arChip(_ entry: ProjectGallery.Entry) -> ARChip? {
        guard let path = entry.ar else { return nil }
        // #691, #845: a design drawn part by part goes to AR as one file of its parts, each in its colour.
        if case .parts(let drawn) = entry.drawing {
            if arPreparing { return .preparing }
            guard let parts = stageParts(drawn) else { return store.away ? .needsMac : waiting(for: drawn.first { store.models.file(project, $0.mesh) == nil }?.mesh ?? path) }
            let target = ARModel.target(forParts: parts.map(\.url), tints: drawn.map(\.colour.hex))
            if PartUSDZ.isUSDZ(target) { return arFailed ? .failedScan(target) : .show(target) }
            return arFailed ? .failed(parts[0].url) : .prepare(parts[0].url)
        }
        switch entry.kind {
        case .part:
            if arPreparing { return .preparing }
            if let arURL { return .show(arURL) }
            if let effectiveModelURL { return arFailed ? .failed(effectiveModelURL) : .prepare(effectiveModelURL) }
            // While the model a design draws from is coming, the chip says so (#606); an earlier design's is its own file (#616).
            return store.away ? .needsMac : waiting(for: ownMesh ?? path)
        case .scan:
            // `path` is the file the rule chose: the scan's USDZ, or the phone's preview beside a large rebuild (review R2
            // on #843). Here, only whether it is on this phone yet; a scan still only on this phone is its own file.
            if let url = store.models.file(project, path) ?? localScan, url.pathExtension.lowercased() == "usdz" {
                return arFailed ? .failedScan(url) : .show(url)
            }
            return store.away ? .needsMac : waiting(for: path)
        case .together, .plate, .inside:
            return nil
        }
    }

    @ViewBuilder private func arButton(_ chip: ARChip) -> some View {
        switch chip {
        case .show(let url):
            Button {
                // A file that went away meanwhile (the cache was cleared) is made again rather than showing nothing.
                if !ARModel.show(url) {
                    arFailed = true
                    if let effectiveModelURL, url == arURL { arFile = nil; prepareAR(effectiveModelURL) }
                }
            } label: { Label("AR", systemImage: "arkit") }
                .stageButton().accessibilityValue("ready")
                .accessibilityHint("Places it at true size in your room").accessibilityIdentifier("gallery-ar")
        case .prepare(let stl):
            Button { prepareAR(stl) } label: { Label("AR", systemImage: "arkit") }
                .stageButton().accessibilityValue("ready")
                .accessibilityHint("Places it at true size in your room").accessibilityIdentifier("gallery-ar")
        case .preparing:
            Button {} label: {
                HStack(spacing: 6) {
                    ProgressView().controlSize(.small)
                    if !typeSize.isAccessibilitySize { Text("Preparing AR…") }
                }
                .frame(minWidth: 28, minHeight: 28)
            }
            .stageButton().disabled(true).accessibilityLabel("Preparing AR…")
            .accessibilityValue("preparing").accessibilityIdentifier("gallery-ar")
        case .failed(let stl):
            Button { prepareAR(stl) } label: { retryARLabel }
                .labelStyle(.titleAndIcon).stageButton().accessibilityValue("failed").accessibilityIdentifier("gallery-ar")
        case .failedScan(let url):
            Button { arFailed = !ARModel.show(url) } label: { retryARLabel }
                .labelStyle(.titleAndIcon).stageButton().accessibilityValue("failed").accessibilityIdentifier("gallery-ar")
        case .coming:
            Button {} label: { HStack(spacing: 6) { ProgressView().controlSize(.small); Text("AR") } }
                .stageButton().disabled(true).accessibilityLabel("AR").accessibilityValue("loading")
                .accessibilityHint("The model is coming from your Mac").accessibilityIdentifier("gallery-ar")
        case .didntCome:
            // One Try Again (board X100): the stage's line already asks for the model again, so the chip only says why AR waits.
            Button {} label: { Label("AR", systemImage: "arkit") }
                .stageButton().disabled(true).accessibilityValue("failed")
                .accessibilityHint("The model didn’t come from your Mac; Try Again on the stage asks for it again").accessibilityIdentifier("gallery-ar")
        case .needsMac:
            Button {} label: { Label("AR needs your Mac", systemImage: "arkit") }
                .labelStyle(.titleAndIcon).stageButton().disabled(true).accessibilityValue("needs-mac")
                .accessibilityHint("Your Mac isn’t answering and the model isn’t on this iPhone yet").accessibilityIdentifier("gallery-ar")
        }
    }

    /// Writes the part's USDZ (seconds for a large part), then opens AR Quick Look on it.
    private func prepareAR(_ stl: URL) {
        arTask?.cancel()
        arPreparing = true; arFailed = false
        let tint = arTint, scene = String(describing: scenePhase)
        if let entry, case .parts(let drawn) = entry.drawing, let parts = stageParts(drawn) {
            let urls = parts.map(\.url), tints = drawn.map(\.colour.hex)
            arTask = Task {
                let prepared = await MediaTrace.$context.withValue(MediaTrace.Context(file: stl, scene: scene)) {
                    await ARModel.usdz(fromParts: urls, tints: tints)
                }
                guard !Task.isCancelled else { return }
                arPreparing = false
                if let prepared, ARModel.show(prepared) {} else { arFailed = true }
            }
            return
        }
        arTask = Task {
            let prepared = await MediaTrace.$context.withValue(MediaTrace.Context(file: stl, scene: scene)) {
                await ARModel.usdz(fromSTL: stl, tint: tint)
            }
            guard !Task.isCancelled else { return }
            arPreparing = false
            if let prepared, ARModel.show(prepared) { arFile = PreparedAR(from: stl, tint: tint, usdz: prepared) } else { arFailed = true }
        }
    }

    private func cancelAR() { arTask?.cancel(); arTask = nil; arPreparing = false }

    // MARK: Labels

    private var labels: some View {
        ScrollViewReader { reader in
            ScrollView(.horizontal) {
                HStack(spacing: barEdge != nil ? 6 : 8) {
                    ForEach(gallery.entries) { item in
                        let chosen = item.id == entry?.id
                        Button { withAnimation(.snappy) { selected = item.id } } label: {
                            Text(item.label).font(.subheadline.weight(.semibold)).lineLimit(1)
                                .padding(.horizontal, barEdge != nil ? 9 : 14).padding(.vertical, 8)
                                .foregroundStyle(chosen ? Color.black : Color.primary)
                                .background(chosen ? Color.white : Color.white.opacity(0.10), in: .capsule)
                                .frame(minHeight: barEdge != nil ? 44 : nil).contentShape(.rect)
                        }
                        .buttonStyle(.plain).id(item.id)
                        .accessibilityAddTraits(chosen ? .isSelected : [])
                        .accessibilityIdentifier("gallery-\(item.id)")
                    }
                }
                .padding(.horizontal, barEdge != nil ? 14 : 20)
            }
            .scrollIndicators(.hidden)
            .clipped()
            .onChange(of: selected) { _, id in withAnimation { reader.scrollTo(id, anchor: .center) } }
        }
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Pictures")
    }
}

/// The scan's photos, one tap in from "What you scanned": where raw photos belong. The first one, large, and how many
/// there are; the whole set is under "What you sent".
private struct ScanPhotos: View {
    let project: Project
    let photos: [String]
    @Environment(\.dismiss) private var dismiss
    var body: some View {
        NavigationStack {
            VStack(spacing: 12) {
                ProjectImage(project: project, path: photos.first, maxPixelSize: 1600, contentMode: .fit)
                    .clipShape(.rect(cornerRadius: 16))
                Text(photos.count == 1 ? "The photo your scan was made from." : "1 of the \(photos.count) photos your scan was made from. All of them are under What you sent.")
                    .font(.footnote).foregroundStyle(.secondary).multilineTextAlignment(.center)
            }
            .padding(16)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(Color.black)
            .navigationTitle("What you scanned").navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
        }
    }
}

/// A label style chosen at run time (#848: symbols alone at accessibility sizes).
struct AnyLabelStyle: LabelStyle {
    private let make: (Configuration) -> AnyView
    init<S: LabelStyle>(_ style: S) { make = { AnyView(style.makeBody(configuration: $0)) } }
    func makeBody(configuration: Configuration) -> some View { make(configuration) }
}
