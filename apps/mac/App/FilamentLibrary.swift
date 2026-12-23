import SwiftUI
import AppKit
#if canImport(ControlKit)
import ControlKit
#endif

/// Spares are a design reference for the whole library, independent of each printer’s live inventory.
struct SpareFilamentLibrary: View {
    static let settingsChangedNotification = Notification.Name("com.scantomake.mac.settingsChanged")
    @Environment(\.dismiss) private var dismiss
    private let socketPath: String
    @State private var spools: [SpareFilament]?
    @State private var form = SpareFilamentForm()
    @State private var editing = false
    @State private var removing: SpareFilament?
    @State private var busy = false
    @State private var problem: String?
    @State private var search = ""
    @State private var pendingReload = false

    private enum Operation { case read, save(SpareFilamentForm), remove(String) }

    init(socketPath: String) {
        self.socketPath = socketPath
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            Text(editing ? (form.id == nil ? "Add Spare Spool" : "Edit Spare Spool") : "Filament Library")
                .font(.title2.bold())
            Text("Counterpart can suggest these spares when designing a project. To print with one, load it into your printer first.")
                .foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            if editing { editor }
            else if let spools { library(spools) }
            if let problem {
                Label(problem, systemImage: "exclamationmark.triangle.fill")
                    .foregroundStyle(.orange).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
            }
            HStack {
                if busy { ProgressView().controlSize(.small) }
                Spacer()
                if editing {
                    Button("Cancel") { editing = false; problem = nil }.keyboardShortcut(.cancelAction)
                    Button("Save") { Task { await perform(.save(form)) } }
                        .keyboardShortcut(.defaultAction).disabled(form.problem != nil)
                        .accessibilityIdentifier("save-spare-filament")
                } else {
                    if spools == nil && !busy {
                        Button("Reload Library") { Task { await perform(.read) } }
                    }
                    Button("Done") { dismiss() }.keyboardShortcut(.cancelAction)
                    if let spools {
                        Button("Add Spool…", systemImage: "plus") { edit(nil) }
                            .buttonStyle(.glassProminent).disabled(spools.count >= 256)
                            .accessibilityIdentifier("add-spare-filament")
                    }
                }
            }
            .controlSize(.large)
        }
        .padding(24).frame(width: 530).tint(.filament)
        .disabled(busy).interactiveDismissDisabled(busy || editing)
        .task { await perform(.read) }
        .onReceive(NotificationCenter.default.publisher(for: Self.settingsChangedNotification)) { _ in
            if busy || editing || removing != nil { pendingReload = true; return }
            pendingReload = false
            Task { await perform(.read) }
        }
        .onChange(of: editing) { reloadIfPending() }
        .onChange(of: removing) { reloadIfPending() }
        .onChange(of: busy) { reloadIfPending() }
        .confirmationDialog("Remove this spare?", isPresented: Binding(get: { removing != nil }, set: { if !$0 { removing = nil } }),
                            titleVisibility: .visible, presenting: removing) { spool in
            Button("Remove", role: .destructive) { Task { await perform(.remove(spool.id)) } }
            Button("Cancel", role: .cancel) {}
        } message: { spool in
            Text("\(spool.name ?? spool.material) (\(spool.colour)) will be removed from the library. Your printer settings stay the same.")
        }
    }

    @ViewBuilder private func library(_ spools: [SpareFilament]) -> some View {
        if spools.isEmpty {
            ContentUnavailableView("No spare spools yet", systemImage: "swatchpalette",
                                   description: Text("Add the material and color from a spool’s label."))
                .frame(height: 180)
        } else {
            let filtered = spools.filter { spool in
                search.isEmpty || [spool.material, spool.colour, spool.name ?? ""].contains { $0.localizedCaseInsensitiveContains(search) }
            }
            TextField("Find a material, color or name", text: $search).textFieldStyle(.roundedBorder)
            ScrollView {
                LazyVStack(spacing: 0) {
                    if filtered.isEmpty { Text("No matching spools.").foregroundStyle(.secondary).padding() }
                    ForEach(filtered) { spool in
                        HStack(spacing: 12) {
                            SpoolDot(hex: spool.colour)
                            VStack(alignment: .leading, spacing: 3) {
                                Text(spool.name ?? spool.material).font(.headline).lineLimit(2)
                                Text(spool.name == nil ? spool.colour : "\(spool.material) · \(spool.colour)")
                                    .font(.caption).foregroundStyle(.secondary)
                            }
                            Spacer()
                            Button("Edit…") { edit(spool) }.accessibilityLabel("Edit \(spool.name ?? spool.material)")
                            Button("Remove", systemImage: "trash", role: .destructive) { removing = spool }
                                .labelStyle(.iconOnly).accessibilityLabel("Remove \(spool.name ?? spool.material)").help("Remove spare spool")
                        }
                        .padding(.vertical, 9).padding(.horizontal, 5)
                        Divider()
                    }
                }
            }
            .frame(height: 250)
            if spools.count >= 256 { Text("The library holds 256 spools. Remove a spare to add another.").font(.caption) }
        }
    }

    private var editor: some View {
        Grid(alignment: .leading, horizontalSpacing: 14, verticalSpacing: 12) {
            GridRow {
                Text("Material")
                TextField("PLA Wood", text: $form.material).accessibilityLabel("Material")
            }
            GridRow {
                Text("Color")
                HStack {
                    ColorPicker("Color", selection: Binding(get: { Color(hex: form.hex ?? "#808080") }, set: { color in
                        guard let rgb = NSColor(color).usingColorSpace(.sRGB) else { return }
                        let bytes = [rgb.redComponent, rgb.greenComponent, rgb.blueComponent].map { UInt8(clamping: Int(($0 * 255).rounded())) }
                        form.colour = String(format: "#%02X%02X%02X", bytes[0], bytes[1], bytes[2])
                    }), supportsOpacity: false).labelsHidden()
                    TextField("#RRGGBB", text: $form.colour).accessibilityLabel("Hex color").frame(width: 116).monospaced()
                }
            }
            GridRow {
                Text("Name")
                TextField("Optional, such as Walnut", text: $form.name).accessibilityLabel("Spool name")
            }
            if let issue = form.problem { Text(issue).font(.caption).foregroundStyle(.secondary).gridCellColumns(2) }
        }
        .textFieldStyle(.roundedBorder)
    }

    private func reloadIfPending() {
        guard pendingReload, !busy, !editing, removing == nil else { return }
        pendingReload = false
        Task { await perform(.read) }
    }

    private func edit(_ spool: SpareFilament?) {
        problem = nil
        form = SpareFilamentForm(spool)
        editing = true
    }

    private func perform(_ operation: Operation) async {
        guard !busy else { return }
        busy = true
        problem = nil
        defer { busy = false }
        do {
            let client = try ControlClient(socketPath: socketPath)
            switch operation {
            case .read: spools = try await client.spareFilaments()
            case .save(let draft): spools = try await client.saveSpareFilament(draft); search = ""
            case .remove(let id): spools = try await client.removeSpareFilament(id)
            }
            editing = false
        } catch {
            if case .read = operation { problem = error.localizedDescription }
            else if error is ControlClientError || (error as? ControlRemoteError)?.code == "timed-out" {
                // A lost reply can follow a successful add. Read the library before offering another save.
                editing = false
                spools = nil
                problem = "Counterpart couldn’t confirm the change. Reload the library to check your spares."
            } else { problem = error.localizedDescription }
        }
    }
}
