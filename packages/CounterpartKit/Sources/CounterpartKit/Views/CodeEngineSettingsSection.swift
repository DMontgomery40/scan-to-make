#if canImport(SwiftUI)
import SwiftUI

/// The code design engine's row, the same on the Mac, iPhone and iPad: its state from the printer MCP's `cad_status`,
/// and Set Up or Take Out, which the computer runs (`cad_setup`) while this row shows its progress. The computer sets the
/// engine up by itself; Set Up repairs it or puts it back.
public struct CodeEngineSettingsSection: View {
    private let request: @MainActor @Sendable (CodeEngineStatus.Action) async throws -> CodeEngineStatus?
    @State private var status: CodeEngineStatus?
    @State private var problem: String?
    @State private var action = CodeEngineStatus.Action.status
    @State private var revision = 0
    @State private var loaded = false
    public init(request: @escaping @MainActor @Sendable (CodeEngineStatus.Action) async throws -> CodeEngineStatus?) { self.request = request }
    public var body: some View {
        // A computer whose companion predates the engine has nothing to show.
        if !loaded || status != nil {
            Section {
                HStack(alignment: .center, spacing: 12) {
                    Image(systemName: status?.state == "ready" ? "checkmark.seal.fill" : "chevron.left.forwardslash.chevron.right")
                        .font(.title3).foregroundStyle(status?.state == "ready" ? Color.green : Color.secondary)
                        .frame(width: 36, height: 36).modifier(GlassTile())
                    VStack(alignment: .leading, spacing: 2) {
                        Text("Code design engine").font(.body.weight(.semibold))
                        Text(status?.message ?? "Checking…").font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                            .accessibilityIdentifier("codeEngine.message")
                    }
                    Spacer()
                    if status?.isWorking == true { ProgressView().controlSize(.small) }
                    if status?.canSetUp == true {
                        let title = status?.state == "ready" ? "Set Up Again" : "Set Up"
                        Button(title) { setUp() }
                            .modifier(GlassProminent()).modifier(MacAccessibleName(name: title, action: setUp))
                            .accessibilityIdentifier("codeEngine.setUp")
                    }
                }
                if status?.size != nil || status?.canTakeOut == true {
                    HStack(spacing: 12) {
                        if let size = status?.size {
                            Label(size, systemImage: "internaldrive").font(.caption).foregroundStyle(.secondary)
                                .accessibilityIdentifier("codeEngine.size")
                        }
                        Spacer()
                        if status?.canTakeOut == true {
                            Button("Take Out", role: .destructive) { takeOut() }
                                .buttonStyle(.bordered).controlSize(.small)
                                .accessibilityHint("Frees its space on your computer. Your designs stay.")
                                .accessibilityIdentifier("codeEngine.takeOut")
                        }
                    }
                }
                if let result = status?.result {
                    Label(result.message, systemImage: result.ok ? "checkmark.circle.fill" : "exclamationmark.circle")
                        .font(.caption).foregroundStyle(result.ok ? Color.green : Color.orange)
                    if let suggestion = result.suggestion { Text(suggestion).font(.caption).foregroundStyle(.secondary) }
                }
                if let problem { Text(problem).font(.caption).foregroundStyle(.red) }
            } header: { Text("Code design engine") } footer: {
                Text(footer)
            }
            .task(id: revision) { await run() }
        }
    }
    private var footer: String {
        let server = status?.server ?? "your printer MCP"
        return "Designs new parts and cleans up scans as a script, and a later change starts from that script. It runs inside \(server) on your computer, which sets it up by itself. Take Out frees its space: your designs stay, and it stays out until you press Set Up. Printing an existing model or reprinting never needs it."
    }
    private func setUp() { action = .setup; revision += 1 }
    private func takeOut() { action = .remove; revision += 1 }
    @MainActor private func run() async {
        let requested = action
        action = .status // A view reappearance only reads; an explicit button consumes one Set Up or Take Out.
        problem = nil
        do {
            status = try await request(requested)
            loaded = true
            // Setting up can take minutes: follow it, then show the outcome.
            for _ in 0..<1200 where status?.isWorking == true && !Task.isCancelled {
                try await Task.sleep(for: .seconds(2))
                status = try await request(.status)
            }
        } catch is CancellationError {} catch {
            loaded = true
            if !Task.isCancelled { problem = error.localizedDescription }
        }
    }
}
/// Liquid Glass where the system has it (iOS and macOS 26 and later); the package still builds for older systems.
private struct GlassTile: ViewModifier {
    func body(content: Content) -> some View {
        if #available(iOS 26, macOS 26, *) { content.glassEffect(.regular, in: .rect(cornerRadius: 10)) } else { content }
    }
}
/// #740: on the Mac, Set Up in its glass style reached accessibility clients as a bare "button". There the accessibility
/// element is a plain button named as on screen, pressing the same action; iOS keeps the button as it is.
private struct MacAccessibleName: ViewModifier {
    let name: String
    let action: () -> Void
    func body(content: Content) -> some View {
        #if os(macOS)
        content.accessibilityRepresentation { Button(name, action: action) }
        #else
        content
        #endif
    }
}
private struct GlassProminent: ViewModifier {
    func body(content: Content) -> some View {
        if #available(iOS 26, macOS 26, *) { content.buttonStyle(.glassProminent) } else { content.buttonStyle(.borderedProminent) }
    }
}
#endif
