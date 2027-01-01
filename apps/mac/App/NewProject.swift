import SwiftUI
import AppKit
import UniformTypeIdentifiers
import LinkPresentation
import CounterpartKit
#if canImport(ControlKit)
import ControlKit
#endif

/// New Project on the Mac: the detail becomes the drop target. Drop photos, an STL, 3MF or USDZ, or just say what you
/// need. It shows on the phone too, because the phone reads the same projects.
struct NewProjectPane: View {
    @ObservedObject var model: ObjectsModel
    let close: () -> Void
    private let opened = OpenedFiles.shared
    @State private var request = ""
    @State private var files: [URL]
    /// The kind the person chose, or nil: then none is sent and the companion decides from the words and files (#867:
    /// "A replica of this DAD desk thing" ran as a fit because the picker's default went with it).
    @State private var kind: String?
    @State private var targeted = false
    @State private var starting = false
    @State private var problem: String?
    /// The kept scan this project is made from: the page's, or one chosen under "Use a scan you already have".
    @State private var seed: Project?
    /// Asked first for a kept scan: nothing is chosen for the person.
    @State private var scanUse: String?
    /// The files from the last drop or open that New Project can't use, named (`ObjectsModel.refusal`).
    @State private var refusal: String?
    /// A fit's exact size, as the iPhone's seeded sheet asks it: starts on "Use scan", the thing it must fit.
    @State private var fitChoice = FitChoice()
    @State private var explicitPrinterId: String?
    @State private var reasoningEffort = ""

    init(model: ObjectsModel, draft: NewProjectDraft, close: @escaping () -> Void) {
        self.model = model
        self.close = close
        _seed = State(initialValue: draft.seed)
        _files = State(initialValue: draft.files)
        _refusal = State(initialValue: ObjectsModel.refusal(for: draft.refused))
    }

    private var available: Bool { model.capabilities?.objectsCreate == true }
    private var empty: Bool { request.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && files.isEmpty }
    /// A model page's link in the request. The project prints what the designer published.
    private var link: URL? { ModelLink.find(in: request) }
    private var configuredPrinters: [PrinterDestination] { model.printerCatalog?.destinations ?? [] }
    private func targetPrinterPlan(isMakeFromScan: Bool) -> TargetPrinterSelection.Plan {
        let catalog = model.printerCatalog
        let defaultId = catalog.flatMap { cat in cat.resolved(cat.defaultDestinationId)?.id }
        let seedId = seed?.printerDestinationId.flatMap { catalog?.resolved($0)?.id }
        let explicitId = explicitPrinterId.flatMap { catalog?.resolved($0)?.id }
        return TargetPrinterSelection.resolve(
            destinationIds: configuredPrinters.map(\.id),
            resolvedDefaultId: defaultId,
            resolvedSeedOrDraftId: seedId,
            resolvedExplicitId: explicitId,
            supportsTargetPrinterOnCreate: model.capabilities?.targetPrinterOnCreate == true,
            isMakeFromScan: isMakeFromScan
        )
    }

    var body: some View {
        ZStack {
            StageBackground().ignoresSafeArea()
            ScrollView {
                VStack(alignment: .leading, spacing: 18) {
                    if let seed {
                        seeded(seed)
                    } else {
                        Picker("", selection: $kind) {
                            Text("Make something that fits").tag(Optional("fit"))
                            Text("Copy something").tag(Optional("copy"))
                        }
                        .accessibilityIdentifier("new-project-kind")
                        .pickerStyle(.segmented).labelsHidden().frame(width: 380)
                        dropZone
                        if files.isEmpty { existingScans }
                    }
                    VStack(alignment: .leading, spacing: 8) {
                        Text("What do you need?").font(.headline)
                        TextField(kind == "fit" ? "A hook for my stroller handle…" : kind == "copy" ? "Copy this, and close up the bottom…"
                                  : "A hook for my stroller handle, or a copy of this…", text: $request, axis: .vertical)
                            .textFieldStyle(.plain).lineLimit(3...5)
                            .padding(14).glassEffect(.regular.interactive(), in: .rect(cornerRadius: 16))
                    }
                    if let link { LinkCard(url: link) }
                    targetPrinterSection
                    reasoningEffortSection
                    if !available {
                        Label(ObjectsModel.createUnavailable, systemImage: "iphone").font(.callout).foregroundStyle(.secondary)
                    }
                    if let problem { Label(problem, systemImage: "exclamationmark.circle.fill").font(.callout).foregroundStyle(.red) }
                    HStack {
                        Label(model.latestDevice.map { "It shows up on \($0.deviceName) too." } ?? "It shows up on your iPhone too.", systemImage: "iphone")
                            .font(.callout).foregroundStyle(.secondary)
                        Spacer()
                        if starting { ProgressView().controlSize(.small) }
                        Button("Cancel", action: close).controlSize(.extraLarge).keyboardShortcut(.cancelAction)
                        Button { start() } label: { Text(sendLabel).padding(.horizontal, 6) }
                            .buttonStyle(.glassProminent).controlSize(.extraLarge).keyboardShortcut(.defaultAction)
                            .disabled(!available || starting || (seed == nil ? empty : scanUse == nil || (scanUse == "fit" && (wordless || fitChoice.missing != nil))))
                    }
                    // Or start from a starter: New Project is where a Mac with projects goes to start something.
                    // Adding one opens it, which closes this pane.
                    Divider().padding(.vertical, 6)
                    StarterProjectsView { try await model.addStarter($0) }
                }
                .frame(maxWidth: 640)
                .padding(32)
                .frame(maxWidth: .infinity)
            }
            .defaultScrollAnchor(.center, for: .alignment)
        }
        .environment(\.colorScheme, .dark)
        // Another scan is another thing to fit: its size starts from the scan again.
        .onChange(of: seed?.id) {
            fitChoice = FitChoice()
            explicitPrinterId = nil
        }
        .task {
            if model.printerCatalog == nil { await model.refreshPrinters() }
        }
        .navigationTitle("New Project")
        .navigationSubtitle("Your Mac starts as soon as you create it")
        // A file opened with Counterpart while New Project is open joins it, as dropping it on the drop zone does. On
        // the pane, not the drop zone: a held scan hides the drop zone, and the file opened is what the person chose
        // now, so it lets go of the scan as Remove does and shows the drop zone with the file (or names it).
        .onReceive(opened.arrivals) { waiting in
            guard !waiting.isEmpty else { return }
            let files = opened.take()
            guard !files.isEmpty else { return }
            if seed != nil { seed = nil; scanUse = nil }
            add(files)
        }
    }

    private var wordless: Bool { request.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
    private var sendLabel: String {
        guard seed != nil else { return link == nil ? "Create Project" : "Get This Model" }
        switch scanUse {
        case nil: return "Choose What This Scan Becomes"
        case "fit": return wordless ? "Say What It Should Fit" : "Create Project"
        default: return ScanLineage.copyChoice
        }
    }

    /// New holding a scan this Mac already has (design §3.3): the question first, the scan named by its project.
    @ViewBuilder private func seeded(_ seed: Project) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 14) {
                ProjectThumbnail(object: seed).frame(width: 72, height: 72).clipShape(.rect(cornerRadius: 16))
                VStack(alignment: .leading, spacing: 2) {
                    Text("What should this scan become?").font(.title2.bold())
                    Text("\(ProjectWords.title(seed)) · \(ScanLineage.scannedLine(seed))").font(.callout).foregroundStyle(.secondary)
                }
                Spacer()
                Button("Remove") { self.seed = nil; scanUse = nil }.disabled(starting)
            }
            HStack(spacing: 10) {
                ForEach([("copy", ScanLineage.copyChoice, "doc.on.doc"), ("fit", ScanLineage.fitChoice, "ruler")], id: \.0) { value, title, symbol in
                    Button { scanUse = value } label: {
                        Label(title, systemImage: scanUse == value ? "checkmark.circle.fill" : symbol).frame(maxWidth: .infinity).padding(.vertical, 6)
                    }
                    .buttonStyle(.glass).controlSize(.large)
                    .overlay { if scanUse == value { RoundedRectangle(cornerRadius: 14).strokeBorder(Color.filament, lineWidth: 2) } }
                    .accessibilityAddTraits(scanUse == value ? .isSelected : [])
                }
            }
            Text("Your Mac copies this scan, its photos and its checked sizes into a new project. The project it came from stays as it is.")
                .font(.callout).foregroundStyle(.secondary)
            if scanUse == "fit" { exactSize }
            VStack(alignment: .leading, spacing: 8) {
                HStack {
                    Button("Add Photos…", systemImage: "photo.badge.plus", action: chooseSeedPhotos)
                        .buttonStyle(.glass)
                        .disabled(starting || seedPhotos.count >= 24)
                        .accessibilityIdentifier("make-from-scan-add-photos")
                    if !seedPhotos.isEmpty {
                        Text(seedPhotos.count == 1 ? "1 extra photo" : "\(seedPhotos.count) extra photos")
                            .font(.callout).foregroundStyle(.secondary)
                    }
                }
                if !seedPhotos.isEmpty {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 10) {
                            ForEach(seedPhotos, id: \.self) { url in
                                DroppedChip(url: url) { if !starting { files.removeAll { $0 == url } } }
                                    .disabled(starting)
                            }
                        }
                    }
                }
            }
        }
        .padding(20).glassEffect(.regular, in: .rect(cornerRadius: 24))
        .dropDestination(for: URL.self) { urls, _ in addSeedPhotos(urls) }
    }

    private var seedPhotos: [URL] { files.filter { ObjectsModel.fileKind($0) == "photos" } }

    @discardableResult private func addSeedPhotos(_ urls: [URL]) -> Bool {
        guard !starting else { return false }
        let images = urls.filter { ObjectsModel.fileKind($0) == "photos" }
        let usable = images.filter { !files.contains($0) }
        guard !usable.isEmpty else { return false }
        let remaining = max(0, 24 - seedPhotos.count)
        files += usable.prefix(remaining)
        return remaining > 0
    }

    private func chooseSeedPhotos() {
        guard !starting else { return }
        let panel = NSOpenPanel()
        panel.allowsMultipleSelection = true
        panel.allowedContentTypes = [.jpeg, .png, .heic]
        panel.prompt = "Add"
        if panel.runModal() == .OK { addSeedPhotos(panel.urls) }
    }

    /// How a fit made from this scan gets its exact size: the iPhone's choice, in its words.
    @ViewBuilder private var exactSize: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("Exact size").font(.headline)
            Picker("Exact size", selection: $fitChoice.source) {
                ForEach(ProjectFit.SizeSource.allCases, id: \.self) { source in Text(source.label).tag(source) }
            }
            .pickerStyle(.segmented).labelsHidden().frame(width: 380)
            .accessibilityIdentifier("fit-dimension-source")
            Text(fitChoice.source.detail()).font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            if fitChoice.source == .measured {
                HStack(spacing: 10) {
                    side("Longest", $fitChoice.longest)
                    side("Middle", $fitChoice.middle)
                    side("Shortest", $fitChoice.shortest)
                }
                if let missing = fitChoice.missing {
                    Text(missing).font(.callout).foregroundStyle(.orange)
                }
            }
        }
        .padding(.top, 4)
    }

    private func side(_ label: String, _ text: Binding<String>) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(label).font(.caption).foregroundStyle(.secondary)
            HStack(spacing: 4) {
                TextField("0", text: text).textFieldStyle(.plain).multilineTextAlignment(.trailing)
                Text("mm").font(.caption).foregroundStyle(.secondary)
            }
            .padding(9).glassEffect(.regular.interactive(), in: .rect(cornerRadius: 12))
        }
        .frame(width: 120)
        .accessibilityIdentifier("fit-size-\(label.lowercased())")
    }

    /// "Use a scan you already have": the scans this Mac keeps on other projects, by picture and name.
    @ViewBuilder private var existingScans: some View {
        let scans = ScanLineage.scans(in: model.objects)
        if !scans.isEmpty {
            VStack(alignment: .leading, spacing: 8) {
                Text(ScanLineage.useExisting).font(.headline)
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 12) {
                        ForEach(scans) { project in
                            Button { seed = project; scanUse = nil } label: {
                                VStack(alignment: .leading, spacing: 4) {
                                    ProjectThumbnail(object: project).frame(width: 140, height: 100).clipShape(.rect(cornerRadius: 14))
                                    Text(ProjectWords.title(project)).font(.callout.weight(.semibold)).lineLimit(2)
                                    Text(ScanLineage.scannedLine(project)).font(.caption).foregroundStyle(.secondary)
                                }
                                .frame(width: 140, alignment: .topLeading)
                            }
                            .buttonStyle(.plain)
                            .accessibilityIdentifier("existing-scan-\(project.id)")
                        }
                    }
                }
            }
        }
    }

    private var dropZone: some View {
        VStack(spacing: 14) {
            HStack(spacing: 18) {
                Image(systemName: "photo.on.rectangle.angled"); Image(systemName: "cube"); Image(systemName: "rotate.3d")
            }
            .font(.system(size: 30, weight: .light)).foregroundStyle(Color.filament)
            Text("Drop photos, STL, 3MF or USDZ files").font(.title3.weight(.semibold))
            // A real button (H3, Nov 11): the inline "choose them" link had no accessibility action.
            Button("Choose Files…", systemImage: "folder", action: choose)
                .buttonStyle(.glass).controlSize(.large)
                .accessibilityLabel("Choose Files")
                .accessibilityHint("Photos, STL, 3MF or USDZ files")
                .accessibilityIdentifier(Self.chooseFilesIdentifier)
            Text("or just describe it below").font(.callout).foregroundStyle(.secondary)
            if !files.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 10) { ForEach(files, id: \.self) { url in DroppedChip(url: url) { files.removeAll { $0 == url } } } }
                        .padding(.horizontal, 12)
                }
                .padding(.top, 6)
            }
            if let refusal {
                Label(refusal, systemImage: "exclamationmark.circle").font(.callout).foregroundStyle(.secondary)
                    .multilineTextAlignment(.center).padding(.horizontal, 24)
                    .accessibilityIdentifier("new-project-refused-files")
            }
        }
        .frame(maxWidth: .infinity).frame(minHeight: 300)
        .glassEffect(.regular.tint(Color.filament.opacity(targeted ? 0.22 : 0.10)), in: .rect(cornerRadius: 28))
        .overlay { RoundedRectangle(cornerRadius: 28).strokeBorder(Color.filament, style: .init(lineWidth: 2, dash: [8, 6])) }
        .dropDestination(for: URL.self) { urls, _ in add(urls) } isTargeted: { targeted = $0 }
    }

    /// The Choose Files… button, for a UI test to find (the pane can't be rendered in `ObjectsModelTests`).
    static let chooseFilesIdentifier = "new-project-choose-files"

    @discardableResult private func add(_ urls: [URL]) -> Bool {
        refusal = ObjectsModel.refusal(for: urls)
        let usable = ObjectsModel.usable(urls, besides: files)
        files += usable
        return !usable.isEmpty
    }

    private func choose() {
        let panel = NSOpenPanel()
        panel.allowsMultipleSelection = true
        panel.allowedContentTypes = ObjectsModel.acceptedContentTypes
        panel.prompt = "Add"
        if panel.runModal() == .OK { add(panel.urls) }
    }

    /// Shown only when more than one printer is configured; a single printer is silently assumed by default.
    @ViewBuilder private var targetPrinterSection: some View {
        let plan = targetPrinterPlan(isMakeFromScan: seed != nil)
        if plan.showsPicker {
            let selectedPrinter = plan.displayedId.flatMap { id in configuredPrinters.first { $0.id == id } }
            HStack(spacing: 12) {
                Label("Target Printer", systemImage: "printer.fill")
                    .font(.headline)
                Spacer()
                Menu {
                    ForEach(configuredPrinters) { destination in
                        Button {
                            explicitPrinterId = destination.id
                        } label: {
                            let label = PrintPreviewPresentation.targetPrinterLabel(name: destination.name, model: destination.model)
                            if destination.id == selectedPrinter?.id {
                                Label(label, systemImage: "checkmark")
                            } else {
                                Text(label)
                            }
                        }
                    }
                } label: {
                    HStack(spacing: 6) {
                        Text(selectedPrinter.map { PrintPreviewPresentation.targetPrinterLabel(name: $0.name, model: $0.model) } ?? "Default printer")
                            .font(.callout.weight(.semibold))
                            .lineLimit(1)
                        Image(systemName: "chevron.up.chevron.down")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(.secondary)
                    }
                    .padding(.horizontal, 12).padding(.vertical, 7)
                    .glassEffect(.regular.interactive(), in: .capsule)
                }
                .menuStyle(.button).buttonStyle(.plain).menuIndicator(.hidden).fixedSize()
                .disabled(starting)
                .accessibilityIdentifier("new-project-target-printer")
                .accessibilityLabel("Target printer")
                .accessibilityValue(selectedPrinter?.name ?? "Default printer")
            }
            .padding(.horizontal, 16).padding(.vertical, 10)
            .glassEffect(.regular, in: .rect(cornerRadius: 16))
        }
    }

    private var reasoningEffortSection: some View {
        HStack {
            Label("Reasoning level", systemImage: "slider.horizontal.3").font(.callout.weight(.medium))
            Spacer()
            Picker("Reasoning level", selection: $reasoningEffort) {
                ForEach(SettingsSchema.reasoningEfforts, id: \.value) { Text($0.label).tag($0.value) }
            }
            .pickerStyle(.menu).labelsHidden().fixedSize()
            .disabled(starting)
            .accessibilityIdentifier("new-project-reasoning-effort")
        }
        .padding(.horizontal, 16).padding(.vertical, 10)
        .glassEffect(.regular, in: .rect(cornerRadius: 16))
    }

    private func start() {
        starting = true
        problem = nil
        let isMakeFromScan = seed != nil && scanUse != nil
        let plan = targetPrinterPlan(isMakeFromScan: isMakeFromScan)
        if isMakeFromScan, let unsupported = plan.makeFromScanUnsupportedMessage {
            problem = unsupported
            starting = false
            return
        }
        let targetPrinter = plan.createDestinationId ?? plan.fallbackSelectPrinterId
        let effort = reasoningEffort.isEmpty ? nil : reasoningEffort
        Task {
            if let seed, let scanUse {
                problem = await model.makeFromScan(seed.id, kind: scanUse, instructions: request, fit: fitChoice.fit, destinationId: plan.createDestinationId, photos: seedPhotos, reasoningEffort: effort)
            } else if let link {
                problem = await model.startProject(instructions: ModelLink.words(in: request, without: link), files: files, kind: "published",
                                                   url: link.absoluteString, destinationId: targetPrinter, reasoningEffort: effort)
            } else {
                problem = await model.startProject(instructions: request, files: files, kind: kind, destinationId: targetPrinter, reasoningEffort: effort)
            }
            starting = false
            if problem == nil { close() }
        }
    }
}

/// A dropped file, in a glass capsule, with its own remove button.
private struct DroppedChip: View {
    let url: URL
    let remove: () -> Void
    var body: some View {
        HStack(spacing: 8) {
            Group {
                if ObjectsModel.fileKind(url) == "photos" { FillImage(url: url, version: 0) }
                else { ZStack { Color.stageBottom; Image(systemName: "cube").font(.caption).foregroundStyle(.white) } }
            }
            .frame(width: 30, height: 30).clipShape(.rect(cornerRadius: 6))
            Text(url.lastPathComponent).font(.callout).lineLimit(1)
            Button(action: remove) { Image(systemName: "xmark.circle.fill").foregroundStyle(.secondary) }
                .buttonStyle(.plain).accessibilityLabel("Remove \(url.lastPathComponent)")
        }
        .padding(.horizontal, 10).padding(.vertical, 6)
        .glassEffect(.regular, in: .capsule)
    }
}

/// The link as a card with the page's own title and picture, from Apple's LinkPresentation. Only the answer for the
/// link shown now fills it: an answer for an earlier link is dropped.
private struct LinkCard: NSViewRepresentable {
    let url: URL

    func makeCoordinator() -> ModelLinkPreview { ModelLinkPreview() }
    func makeNSView(context: Context) -> LPLinkView { LPLinkView(url: url) }

    func updateNSView(_ view: LPLinkView, context: Context) {
        let loader = context.coordinator
        if let old = loader.address, old != url { view.metadata = LPLinkMetadata() }
        loader.load(url) { [weak view] metadata in view?.metadata = metadata }
    }

    static func dismantleNSView(_ view: LPLinkView, coordinator: ModelLinkPreview) {
        coordinator.stop()
    }
}
