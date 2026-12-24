import SwiftUI
import CounterpartKit

/// When What's New opens by itself: once after an update that brings something new, never on a first install.
enum WhatsNew {
    /// The newest notes. Change it together with `WhatsNewView`'s words: builds ship far more often than news, so
    /// neither the build number nor the marketing version says that there is any.
    static let version = "2026.12"
    static let seenKey = "lastSeenWhatsNewVersion"

    enum Launch: Equatable {
        /// Already seen.
        case nothing
        /// A first install: these notes describe the app as it came, so they count as seen.
        case record
        case present
    }

    static func launch(lastSeen: String?, usedBefore: Bool) -> Launch {
        if lastSeen == version { return .nothing }
        return lastSeen != nil || usedBefore ? .present : .record
    }

    /// Read once as the app starts, before the first-run screens write anything. The pairing itself is no sign of an
    /// earlier install: the Keychain keeps it after the app is deleted.
    static func isDue(_ defaults: UserDefaults = .standard) -> Bool {
        let usedBefore = defaults.bool(forKey: FirstRun.welcomedKey) || defaults.string(forKey: ProjectsStore.macNameKey)?.isEmpty == false
        switch launch(lastSeen: defaults.string(forKey: seenKey), usedBefore: usedBefore) {
        case .nothing: return false
        case .record: markSeen(defaults); return false
        case .present: return true
        }
    }

    static func markSeen(_ defaults: UserDefaults = .standard) { defaults.set(version, forKey: seenKey) }
}

/// A screen that opens from What's New, wherever that was opened.
enum AppJump: Equatable { case filamentLibrary, printTogether, printers }

/// What's New: what an update brought, where each thing is, and a button to it. A sheet after an update; a page in
/// Settings → About after that.
struct WhatsNewView: View {
    @Environment(AppModel.self) private var app
    let store: ProjectsStore
    /// Shown as a sheet of its own, with Continue; a Settings page has Back.
    var close: (() -> Void)?

    private var offersTogether: Bool { MobilePlatePlan.isOffered(capabilities: store.macCapabilities, projects: store.projects, catalog: store.catalog) }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 30) {
                Text("What’s New").font(.largeTitle.bold()).accessibilityAddTraits(.isHeader).accessibilityIdentifier("whats-new")
                item("cpu.fill", "Engineered for your printer",
                     "Designs target your printer’s exact bed, nozzles, and Filament Library — factoring in compliant flexural strain, clip and release forces in Newtons, dimensional tolerances, thermal ceilings, and Shore-grade TPU mechanics. Pick your target printer right when starting a project.",
                     place: "New Project, or any project’s header", button: nil)
                item("swatchpalette.fill", "Filament Library",
                     "Start from a Bambu Studio or OrcaSlicer preset, then change its temperatures, flow, cooling and retraction. Translucent and clear filaments look the way they print, and a printer’s slot can be set to one of yours.",
                     place: "Settings → Printers, or Printers",
                     button: store.macCapabilities.contains("filamentLibrary") ? ("Open Filament Library", .filamentLibrary) : nil)
                item("square.stack.3d.up.fill", "Print Together",
                     "Put several finished models on one plate, each with its own spool or all sharing one.",
                     place: offersTogether ? "Projects, or any project’s Print sheet" : "Projects, once you have two finished models and a printer that can do it",
                     button: offersTogether ? ("Print Together", .printTogether) : nil)
                item("circle.grid.3x3.fill", "Every spool, in its place",
                     "All nine AMS-3H docks show in their own order with the nozzle at each one, and an external spool has its own row. Mixed nozzle sizes and flows are supported.",
                     place: "Printers, on a printer’s page", button: ("Open Printers", .printers))
                item("printer.fill", "Default printer",
                     "Choose the printer that new projects use. It applies on your Mac, iPhone and iPad.",
                     place: "Settings → Printers", button: nil)
            }
            .padding(.horizontal, 24).padding(.top, close == nil ? 8 : 40).padding(.bottom, 24)
            .frame(maxWidth: 620, alignment: .leading)
            .frame(maxWidth: .infinity)
        }
        .background(Color.black)
        .safeAreaInset(edge: .bottom) {
            if let close {
                Button { close() } label: { Text("Continue").fontWeight(.semibold).frame(maxWidth: .infinity).frame(height: 36) }
                    .buttonStyle(.glassProminent).controlSize(.large)
                    .frame(maxWidth: 620).padding(.horizontal, 24).padding(.vertical, 12)
                    .accessibilityIdentifier("whats-new-continue")
            }
        }
        .preferredColorScheme(.dark)
    }

    private func item(_ symbol: String, _ title: String, _ words: String, place: String, button: (title: String, jump: AppJump)?) -> some View {
        HStack(alignment: .top, spacing: 16) {
            Image(systemName: symbol).font(.title2).foregroundStyle(Color.filament).frame(width: 36).accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 6) {
                Text(title).font(.headline).accessibilityAddTraits(.isHeader)
                Text(words).font(.subheadline).foregroundStyle(.secondary)
                Label(place, systemImage: "location").font(.footnote).foregroundStyle(.secondary).accessibilityLabel("Where: \(place)")
                if let button {
                    Button(button.title) { app.jump = button.jump }
                        .buttonStyle(.glass).controlSize(.small).font(.subheadline.weight(.semibold)).padding(.top, 4)
                        .accessibilityIdentifier("whats-new-\(button.jump)")
                }
            }
            .fixedSize(horizontal: false, vertical: true)
        }
    }
}
