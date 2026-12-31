import SwiftUI
import AgentKit
#if canImport(ControlKit)
import ControlKit
#endif

/// Settings presents the same order and model names as first run.
struct ModelLoginPicker: View {
    @ObservedObject var model: ModelAccessModel
    @Binding var other: Bool
    private var choice: ModelAccessChoice { model.snapshot?.choice ?? .none }

    var selection: Binding<String> {
        Binding(get: { provider }, set: { pick($0) })
    }

    var body: some View {
        Picker("AI provider", selection: selection) {
            ForEach(model.loginMenu, id:\.kind) { option in
                Text(option.label).tag(option.kind)
            }
            if choice.isAPIKey || choice.isEndpoint { Text(choice.displayName + " · your key").tag("other") }
            Text("Other…").tag("pick-other")
            Divider()
            Text("Off").tag("none")
        }
        .disabled(model.saving || model.unavailable)
    }

    private var provider: String {
        if let selected = model.loginSelection { return selected }
        switch choice.kind {
        case .none: return "none"
        default: return "other"
        }
    }

    private func pick(_ tag: String) {
        if let login = model.loginMenu.first(where: { $0.kind == tag }) {
            Task { await model.choose(login.choice.withReasoningEffort(model.reasoningEffort)) }
            return
        }
        switch tag {
        case "none": Task { await model.choose(.none) }
        case "pick-other": other = true
        default: break
        }
    }
}
