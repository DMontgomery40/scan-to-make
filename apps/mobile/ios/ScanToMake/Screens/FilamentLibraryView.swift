import SwiftUI
import UIKit
import CounterpartKit

/// Spare spools stored on the companion for design guidance across all layouts.
/// Never carries printer slot or live filament identity; printing still requires a fresh printer check.
struct FilamentLibraryView: View {
    let store: ProjectsStore
    @State private var spools: [SpareFilament]?
    @State private var search = ""
    @State private var editing: SpareFilamentForm?
    @State private var removing: SpareFilament?
    @State private var busy = false
    @State private var problem: String?
    @State private var pendingReload = false

    private enum Operation { case read, save(SpareFilamentForm), remove(String) }

    var body: some View {
        List {
            Section {
                if let spools {
                    let filtered = spools.filter { spool in
                        search.isEmpty || [spool.material, spool.colour, spool.name ?? ""].contains { $0.localizedCaseInsensitiveContains(search) }
                    }
                    if spools.isEmpty {
                        ContentUnavailableView("No spare spools yet", systemImage: "swatchpalette",
                                               description: Text("Add the material and color from a spool’s label."))
                            .listRowBackground(Color.clear)
                    } else if filtered.isEmpty {
                        Text("No matching spools.").foregroundStyle(.secondary)
                    } else {
                        ForEach(filtered) { spool in
                            Button { openEditor(spool) } label: {
                                HStack(spacing: 12) {
                                    SpoolDot(color: Color(red: spool.rgb.red, green: spool.rgb.green, blue: spool.rgb.blue), size: 28)
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text(spool.name ?? spool.material).font(.headline).foregroundStyle(.primary).lineLimit(2)
                                        Text(spool.name == nil ? spool.colour : "\(spool.material) · \(spool.colour)")
                                            .font(.caption).foregroundStyle(.secondary)
                                    }
                                    Spacer()
                                    Image(systemName: "chevron.right").font(.caption.weight(.semibold)).foregroundStyle(.tertiary)
                                }
                                .padding(.vertical, 2)
                            }
                            .accessibilityIdentifier("spare-filament-\(spool.id)")
                            .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                                Button("Remove", role: .destructive) { removing = spool }
                            }
                            .contextMenu {
                                Button("Edit…", systemImage: "pencil") { openEditor(spool) }
                                Button("Remove", systemImage: "trash", role: .destructive) { removing = spool }
                            }
                        }
                    }
                    if spools.count >= 256 {
                        Text("The library holds 256 spools. Remove a spare to add another.").font(.caption).foregroundStyle(.secondary)
                    }
                } else if busy {
                    HStack(spacing: 10) { ProgressView(); Text("Reading filament library…").foregroundStyle(.secondary) }
                } else {
                    Button("Reload Library") { Task { await perform(.read) } }
                        .accessibilityIdentifier("reload-spare-filaments")
                }
            } footer: {
                Text("Counterpart can suggest these spares when designing a project. To print with one, load it into your printer first.")
            }
            if let problem {
                Section {
                    Label(problem, systemImage: "exclamationmark.triangle.fill")
                        .foregroundStyle(.orange).font(.subheadline)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
        }
        .navigationTitle("Filament Library")
        .navigationBarTitleDisplayMode(.inline)
        .searchable(text: $search, prompt: "Find a material, color or name")
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button("Add Spool", systemImage: "plus") { openEditor(nil) }
                    .disabled(busy || spools == nil || (spools?.count ?? 0) >= 256)
                    .accessibilityIdentifier("add-spare-filament")
            }
        }
        .sheet(isPresented: Binding(get: { editing != nil }, set: { if !$0 { editing = nil } })) {
            if let draft = editing {
                SpareFilamentEditorSheet(initial: draft, busy: busy, problem: problem) { saved in
                    Task { await perform(.save(saved)) }
                }
            }
        }
        .confirmationDialog("Remove this spare?", isPresented: Binding(get: { removing != nil }, set: { if !$0 { removing = nil } }),
                            titleVisibility: .visible, presenting: removing) { spool in
            Button("Remove", role: .destructive) { Task { await perform(.remove(spool.id)) } }
            Button("Cancel", role: .cancel) {}
        } message: { spool in
            Text("\(spool.name ?? spool.material) (\(spool.colour)) will be removed from the library. Your printer settings stay the same.")
        }
        .disabled(busy)
        .task { await perform(.read) }
        .onChange(of: store.settingsChanges) {
            if busy || editing != nil || removing != nil { pendingReload = true; return }
            pendingReload = false
            Task { await perform(.read) }
        }
        .onChange(of: editing != nil) { reloadIfPending() }
        .onChange(of: removing != nil) { reloadIfPending() }
        .onChange(of: busy) { reloadIfPending() }
        .refreshable { await perform(.read) }
    }

    private func reloadIfPending() {
        guard pendingReload, !busy, editing == nil, removing == nil else { return }
        pendingReload = false
        Task { await perform(.read) }
    }

    private func openEditor(_ spool: SpareFilament?) {
        problem = nil
        editing = SpareFilamentForm(spool)
    }

    private func perform(_ operation: Operation) async {
        guard !busy else { return }
        busy = true
        problem = nil
        defer { busy = false }
        do {
            switch operation {
            case .read: spools = try await store.mac.spareFilaments()
            case .save(let draft): spools = try await store.mac.saveSpareFilament(draft); search = ""; editing = nil
            case .remove(let id): spools = try await store.mac.removeSpareFilament(id)
            }
        } catch let failure as CompanionError {
            if case .read = operation { problem = failure.message }
            else if failure.isUnreachable {
                // A lost reply can follow a successful add. Read the library before offering another save.
                editing = nil
                spools = nil
                problem = "Counterpart couldn’t confirm the change. Reload the library to check your spares."
            } else { problem = failure.message }
        } catch {
            if case .read = operation { problem = CompanionError.unreachable.message }
            else {
                editing = nil
                spools = nil
                problem = "Counterpart couldn’t confirm the change. Reload the library to check your spares."
            }
        }
    }
}

private struct SpareFilamentEditorSheet: View {
    @State var form: SpareFilamentForm
    let busy: Bool
    let problem: String?
    let onSave: (SpareFilamentForm) -> Void
    @Environment(\.dismiss) private var dismiss

    init(initial: SpareFilamentForm, busy: Bool, problem: String? = nil, onSave: @escaping (SpareFilamentForm) -> Void) {
        _form = State(initialValue: initial)
        self.busy = busy
        self.problem = problem
        self.onSave = onSave
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("PLA Wood", text: $form.material)
                        .accessibilityLabel("Material")
                        .accessibilityIdentifier("spare-material")
                    HStack {
                        ColorPicker("Color", selection: Binding(get: {
                            hexColor(form.hex) ?? Color(white: 0.5)
                        }, set: { color in
                            var r: CGFloat = 0, g: CGFloat = 0, b: CGFloat = 0, a: CGFloat = 0
                            guard UIColor(color).getRed(&r, green: &g, blue: &b, alpha: &a) else { return }
                            let bytes = [r, g, b].map { UInt8(clamping: Int(($0 * 255).rounded())) }
                            form.colour = String(format: "#%02X%02X%02X", bytes[0], bytes[1], bytes[2])
                        }), supportsOpacity: false)
                        TextField("#RRGGBB", text: $form.colour)
                            .multilineTextAlignment(.trailing)
                            .monospaced()
                            .textInputAutocapitalization(.characters)
                            .autocorrectionDisabled()
                            .frame(maxWidth: 110)
                            .accessibilityLabel("Hex color")
                            .accessibilityIdentifier("spare-hex")
                    }
                    TextField("Optional, such as Walnut", text: $form.name)
                        .accessibilityLabel("Spool name")
                        .accessibilityIdentifier("spare-name")
                } footer: {
                    if let issue = form.problem {
                        Text(issue)
                    } else {
                        Text("Spares guide designs without changing what is loaded in your printer.")
                    }
                }
                if let problem {
                    Section {
                        Label(problem, systemImage: "exclamationmark.triangle.fill")
                            .foregroundStyle(.orange).font(.subheadline)
                            .fixedSize(horizontal: false, vertical: true)
                            .accessibilityIdentifier("spare-editor-problem")
                    }
                }
            }
            .navigationTitle(form.id == nil ? "Add Spare Spool" : "Edit Spare Spool")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }.disabled(busy)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Save") { onSave(form) }
                        .disabled(form.problem != nil || busy)
                        .accessibilityIdentifier("save-spare-filament")
                }
            }
            .interactiveDismissDisabled(busy)
        }
    }
}
