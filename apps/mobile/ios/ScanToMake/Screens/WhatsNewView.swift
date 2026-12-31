import SwiftUI
import CounterpartKit

/// When What's New opens by itself: once after an update that brings something new, never on a first install.
enum WhatsNew {
    /// The newest notes. Change it together with `WhatsNewView`'s words: builds ship far more often than news, so
    /// neither the build number nor the marketing version says that there is any.
    static let version = "2026.12.3"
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

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 30) {
                Text("What’s New").font(.largeTitle.bold()).accessibilityAddTraits(.isHeader).accessibilityIdentifier("whats-new")
                item("slider.horizontal.3", "Reasoning level & OpenRouter API keys",
                     "Choose the reasoning level (Default, Low, Medium, High, or Extra high) for model jobs right from your phone or Mac, and connect OpenRouter models with an API key on your Mac.",
                     place: "Settings → AI model jobs", button: nil)
                item("network", "Open Bamboo Networking",
                     "Select the open-source, LAN-only Open Bamboo Networking print route for supported Bambu Lab printers without relying on Bambu’s closed networking plug-in or cloud.",
                     place: "Settings → Printers → Connection", button: nil)
                item("cpu.fill", "Built-in design & scan-cleanup engine",
                     "Designs, scan cleanup, and engineering checks run on Counterpart’s built-in engine on your Mac. Autodesk Fusion remains optional.",
                     place: "New Project, or Settings → Code design engine", button: nil)
                item("ruler", "Material Lab & Engineering Q&A",
                     "Ask engineering questions about your printer, loaded spools, and recorded nozzles or toolheads without starting a project, or enable optional bench measurements for tighter fits and stiffness.",
                     place: "Settings → Printers → Filament Library → Material Lab",
                     button: store.macCapabilities.contains("filamentLibrary") ? ("Open Filament Library", .filamentLibrary) : nil)
                item("pause.circle.fill", "Automatic assembly guides & layer stops",
                     "Designs with enclosed magnets can include verified mid-print layer stops and an automatic assembly guide when your printer pauses. Other magnets may be fitted after printing. Optional manual stops live under Advanced in Print.",
                     place: "Any project’s Print sheet, and while printing", button: nil)
                item("bolt.fill", "Faster previews & cached slices",
                     "Returning to the same printer, material, and settings reuses your verified preview and slice instead of slicing from scratch.",
                     place: "Any project’s Print sheet", button: ("Open Printers", .printers))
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
