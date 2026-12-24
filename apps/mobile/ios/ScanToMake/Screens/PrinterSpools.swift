import SwiftUI
import CounterpartKit

/// How the slot API names a place (`POST /v1/objects/printers/<id>/slot`), from the slot number the printer MCP reports.
struct SpoolSlotAddress: Equatable, Sendable {
    var amsId: Int?, trayId: Int?
    var external = false
    /// Which nozzle an external spool feeds, on a printer that reports one for each.
    var nozzle: String?

    /// Nil when the MCP takes no declaration for that place, such as an external feed beside an AMS-3H rack.
    init?(slot: Int, in places: SpoolPlaces) {
        switch slot {
        case 0...15: amsId = slot / 4; trayId = slot % 4
        case 28...36: amsId = 32; trayId = slot - 28
        case 128...135: amsId = slot; trayId = 0
        case 254, 255:
            guard !places.rack.contains(where: { (28...36).contains($0.slot) }) else { return nil }
            external = true
            // Only a printer with two nozzles reports 255: the main one's spool, with 254 the deputy's.
            if places.external.contains(where: { $0.slot == 255 }) { nozzle = slot == 255 ? "main" : "deputy" }
        default: return nil
        }
    }
}

/// What a printer has loaded, on its page: the rack as it sits in the printer, the external spool apart from it, and why
/// any of them can't be used now.
struct PrinterFilamentCard: View {
    let store: ProjectsStore
    let printer: PrinterDestination
    /// The spool the progress report says is feeding the print: a slot number ("1") or its label ("A1").
    let inUse: String?
    @State private var choosing: SpoolPlaces.Place?
    @State private var cardWidth: CGFloat = 0
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        let loaded = store.spools[printer.id] ?? .init()
        let places = SpoolPlaces(loaded)
        let active = places.inUse(inUse)
        VStack(alignment: .leading, spacing: 12) {
            if printer.capabilities?.filaments == "none" {
                HStack(alignment: .top, spacing: 12) {
                    Image(systemName: "questionmark.circle").font(.title3).foregroundStyle(.secondary)
                    Text("\(printer.name) doesn't report its filament. You'll pick what's loaded when you print.")
                        .font(.subheadline).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                    Spacer(minLength: 0)
                }
                .padding(16).glassEffect(.regular, in: .rect(cornerRadius: 24))
            } else if places.isEmpty {
                if !loaded.hasBlocked { empty }
            } else {
                if !places.rack.isEmpty { rack(places, count: loaded.slotCount, active: active) }
                if !places.external.isEmpty { external(places, active: active) }
            }
            if loaded.hasBlocked {
                UnavailableSpools(loaded.unavailable, problem: loaded.problem)
                    .padding(16).glassEffect(.regular, in: .rect(cornerRadius: 24))
            }
            if places.rack.contains(where: { address($0, in: places, active: active) != nil })
                || places.external.contains(where: { address($0, in: places, active: active) != nil }) {
                Text("Tap a spool to set it from your Filament Library, for spools \(printer.name) can’t identify itself.")
                    .font(.footnote).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true).padding(.horizontal, 4)
            }
        }
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { cardWidth = $0 }
        .sheet(item: $choosing) { place in
            if let address = SpoolSlotAddress(slot: place.slot, in: places) {
                SlotFilamentSheet(store: store, printer: printer, place: place, address: address)
            }
        }
    }

    /// Where a filament may be set now: never the spool the print is using, nor on a printer that can't be asked.
    private func address(_ place: SpoolPlaces.Place, in places: SpoolPlaces, active: SpoolPlaces.Place?) -> SpoolSlotAddress? {
        guard store.macCapabilities.contains("printerSlotDeclare"), !store.away, !printer.isOffline, !printer.isMonitoring, place != active else { return nil }
        return SpoolSlotAddress(slot: place.slot, in: places)
    }

    private var empty: some View {
        let direct = store.macCapabilities.contains("printerFilaments")
        let words = if printer.isOffline { "\(printer.name) is offline. Its filament shows here when it’s back." }
            else if let problem = store.spoolProblems[printer.id] { problem }
            else if !direct { "Its filament shows here once you open Print for a project on \(printer.name)." }
            else if store.spools[printer.id] == nil { "Reading \(printer.name)’s spools…" }
            else { "\(printer.name) reports no loaded filament." }
        return Text(words)
            .font(.subheadline).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(16).glassEffect(.regular, in: .rect(cornerRadius: 24))
            .accessibilityIdentifier("printer-filament-empty")
    }

    private func rack(_ places: SpoolPlaces, count: String?, active: SpoolPlaces.Place?) -> some View {
        // One column at the accessibility text sizes: a label is never cut there.
        let columns = typeSize.isAccessibilitySize ? 1 : places.columns
        let across = columns == 1 || (columns == 3 && cardWidth > 560)
        return VStack(alignment: .leading, spacing: 16) {
            // The spool in use is named in a row of its own, never over the spools.
            HStack(spacing: 8) {
                if places.rack.count > 1, let count { Text(count).font(.caption).foregroundStyle(.secondary).accessibilityIdentifier("printer-slot-count") }
                Spacer(minLength: 0)
                if let active { InUsePill(label: active.label) }
            }
            LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 8, alignment: .top), count: columns), alignment: .leading, spacing: 18) {
                ForEach(places.rack) { place in
                    cell(place, address: address(place, in: places, active: active), inUse: place == active, across: across)
                }
            }
        }
        .padding(16)
        .glassEffect(.regular, in: .rect(cornerRadius: 24))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("printer-rack")
    }

    private func external(_ places: SpoolPlaces, active: SpoolPlaces.Place?) -> some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack {
                Text(places.external.count == 1 ? "External spool" : "External spools").font(.subheadline.weight(.semibold)).foregroundStyle(.secondary)
                    .accessibilityAddTraits(.isHeader)
                Spacer(minLength: 0)
                if places.rack.isEmpty, let active { InUsePill(label: active.label) }
            }
            ForEach(places.external) { place in
                cell(place, address: address(place, in: places, active: active), inUse: place == active, across: true)
            }
        }
        .padding(16)
        .glassEffect(.regular, in: .rect(cornerRadius: 24))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("printer-external")
    }

    @ViewBuilder private func cell(_ place: SpoolPlaces.Place, address: SpoolSlotAddress?, inUse: Bool, across: Bool) -> some View {
        let content = SpoolCell(place: place, inUse: inUse, across: across)
        if address != nil {
            Button { choosing = place } label: { content.contentShape(.rect) }
                .buttonStyle(.plain)
                .accessibilityLabel(SpoolCell.spoken(place, inUse: inUse))
                .accessibilityHint("Sets this slot’s filament")
                .accessibilityIdentifier("spool-place-\(place.slot)")
        } else {
            content
                .accessibilityElement(children: .ignore)
                .accessibilityLabel(SpoolCell.spoken(place, inUse: inUse))
                .accessibilityIdentifier("spool-place-\(place.slot)")
        }
    }
}

private struct InUsePill: View {
    let label: String
    var body: some View {
        Text("In use: \(label)").font(.caption.weight(.semibold)).foregroundStyle(Color.filament)
            .padding(.horizontal, 10).padding(.vertical, 5)
            .background(Color.filament.opacity(0.16), in: .capsule)
            .fixedSize()
            .accessibilityIdentifier("spool-in-use")
    }
}

/// One place: its spool, its label and the hotend beside it, and what the spool is.
struct SpoolCell: View {
    let place: SpoolPlaces.Place
    let inUse: Bool
    /// The words beside the spool, where a place is wide enough; under it on a phone.
    let across: Bool

    static func spoken(_ place: SpoolPlaces.Place, inUse: Bool) -> String {
        [place.fullLabel, place.name ?? "unknown spool", place.opacity == .opaque ? nil : place.opacity.title.lowercased(),
         place.blocked == nil ? nil : "not available", inUse ? "in use" : nil].compactMap { $0 }.joined(separator: ", ")
    }

    var body: some View {
        let layout = across ? AnyLayout(HStackLayout(alignment: .center, spacing: 14)) : AnyLayout(VStackLayout(spacing: 6))
        layout {
            // The ring around the spool in use has room of its own.
            PlaceDot(place: place, size: 40, selected: inUse).padding(5)
            VStack(alignment: across ? .leading : .center, spacing: 2) {
                Text(place.label).font(.caption.weight(.semibold)).foregroundStyle(inUse ? Color.filament : .primary)
                    .lineLimit(across ? nil : 1).minimumScaleFactor(0.8)
                if let nozzle = place.nozzle { Text(nozzle).font(.caption2.monospacedDigit()).foregroundStyle(.secondary).lineLimit(1) }
                Text(place.name ?? "Unknown spool").font(.caption2).foregroundStyle(.secondary)
                    .lineLimit(across ? 3 : 2, reservesSpace: !across).multilineTextAlignment(across ? .leading : .center)
            }
            if across { Spacer(minLength: 0) }
        }
        .frame(maxWidth: .infinity, alignment: across ? .leading : .center)
    }
}

/// Sets what is in a slot whose spool the printer can't read: a Filament Library filament, or nothing.
struct SlotFilamentSheet: View {
    let store: ProjectsStore
    let printer: PrinterDestination
    let place: SpoolPlaces.Place
    let address: SpoolSlotAddress
    @Environment(\.dismiss) private var dismiss
    @State private var library: [SpareFilament]?
    @State private var problem: String?
    /// The filament being set; "" while the slot is being cleared.
    @State private var saving: String?
    @State private var scanning = false
    @State private var scan: FilamentPhotoScan?
    @State private var catalog: FilamentPresetsCatalog?
    @State private var saveProblem: String?
    @State private var query = ""

    var body: some View {
        NavigationStack {
            List {
                Section {
                    HStack(spacing: 14) {
                        PlaceDot(place: place, size: 34)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(place.name ?? "Unknown spool").font(.headline)
                            Text(place.fullLabel).font(.subheadline).foregroundStyle(.secondary)
                        }
                    }
                    .accessibilityElement(children: .combine)
                } footer: {
                    Text("This tells \(printer.name) what you loaded; it doesn’t move any filament. A Bambu spool with a tag keeps what the printer reads from it.")
                }
                if let problem {
                    Label(problem, systemImage: "exclamationmark.triangle.fill").foregroundStyle(.red)
                        .fixedSize(horizontal: false, vertical: true).accessibilityIdentifier("slot-problem")
                }
                Section("Filament Library") {
                    if store.macCapabilities.contains("filamentPhotoScan"), let library, library.count < 256 {
                        SpoolPhotoMenu(store: store, printer: printer.id, title: "Scan New Spool Photo…",
                                       scanning: $scanning, problem: $problem) { result in
                            saveProblem = nil
                            scan = result
                        }
                    }
                    if let library {
                        let shown = library.filter { FilamentWords.matches($0, query) }
                        if library.isEmpty { Text("Add a filament in Filament Library first.").foregroundStyle(.secondary) }
                        else if shown.isEmpty { Text("No filament matches “\(query)”.").foregroundStyle(.secondary) }
                        ForEach(shown) { spool in
                            Button { set(spool.id) } label: {
                                HStack { FilamentSummaryRow(spool: spool); if saving == spool.id { ProgressView() } }.contentShape(.rect)
                            }
                            .buttonStyle(.plain)
                            .accessibilityIdentifier("slot-filament-\(spool.id)")
                        }
                    } else if problem == nil { ProgressView() }
                    else { Button("Try Again") { Task { await load() } } }
                }
                Section {
                    Button(role: .destructive) { set(nil) } label: {
                        HStack { Text("Clear This Slot"); Spacer(); if saving == "" { ProgressView() } }
                    }
                    .accessibilityIdentifier("slot-clear")
                }
            }
            .disabled(saving != nil || scanning)
            .searchable(text: $query, prompt: "Name, brand or material")
            .navigationTitle(place.label).navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() }.disabled(saving != nil || scanning) } }
            .interactiveDismissDisabled(saving != nil || scanning)
            .sheet(isPresented: Binding(get: { scan != nil }, set: { if !$0 { scan = nil } })) {
                if let scan {
                    FilamentEditorSheet(store: store, initial: scan.draft, offersPresets: store.macCapabilities.contains("filamentPresets"),
                                        printer: printer.id, catalog: $catalog, busy: saving != nil, problem: saveProblem,
                                        warnings: scan.warnings, saveTitle: "Save and Assign") { form in
                        Task { await saveAndAssign(form) }
                    }
                }
            }
        }
        .preferredColorScheme(.dark)
        .task { await load() }
    }

    private func load() async {
        problem = nil
        do { library = try await store.mac.spareFilaments() }
        catch { if !Task.isCancelled { problem = (error as? CompanionError ?? .unreachable).message } }
    }

    private func saveAndAssign(_ form: SpareFilamentForm) async {
        guard saving == nil else { return }
        saving = "new"
        do {
            let updated = try await store.mac.saveSpareFilament(form)
            guard let added = updated.last else { throw CompanionError.unreachable }
            library = updated
            scan = nil
            set(added.id)
        } catch {
            saving = nil
            let failure = error as? CompanionError ?? .unreachable
            if failure.isUnreachable {
                scan = nil
                library = nil
                problem = "Couldn’t confirm the save. Reload the library before assigning."
            } else { saveProblem = failure.message }
        }
    }

    private func set(_ filament: String?) {
        saving = filament ?? ""; problem = nil
        Task {
            defer { saving = nil }
            do { try await store.declareSlot(address, on: printer.id, library: filament); dismiss() }
            catch { problem = (error as? CompanionError ?? .unreachable).message }
        }
    }
}
