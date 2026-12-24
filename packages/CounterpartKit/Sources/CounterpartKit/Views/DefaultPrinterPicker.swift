#if canImport(SwiftUI)
import SwiftUI

/// Settings → Printers: which printer projects use when they have none of their own (#913). The same rows on iPhone,
/// iPad and Mac, for a List or Form section; each app supplies its printers and how to save.
public struct DefaultPrinterPicker: View {
    public struct Printer: Identifiable, Equatable, Sendable {
        public var id: String, name: String
        /// Tells two printers with one name apart: their MCP or address.
        public var detail: String?
        /// The companion only shows this printer's status and refuses it as the default: listed, never choosable. An
        /// offline printer can still be the default, for when it's back.
        public var statusOnly: Bool
        public init(id: String, name: String, detail: String? = nil, statusOnly: Bool = false) {
            self.id = id; self.name = name; self.detail = detail; self.statusOnly = statusOnly
        }
    }

    let printers: [Printer]
    let saved: String?
    let change: DefaultPrinterChange
    /// False: the companion shows its default but can't change it yet.
    let canChange: Bool
    let choose: (String) -> Void

    public init(printers: [Printer], saved: String?, change: DefaultPrinterChange, canChange: Bool = true, choose: @escaping (String) -> Void) {
        self.printers = printers; self.saved = saved; self.change = change; self.canChange = canChange; self.choose = choose
    }

    /// With no printer to choose but the one that is already the default, there is nothing to offer.
    public static func isUseful(printers: [Printer], saved: String?) -> Bool {
        printers.contains { $0.id != saved && !$0.statusOnly }
    }

    /// The control's value: the choice being saved, else the companion's default.
    public var selection: Binding<String> {
        Binding(get: { change.saving ?? saved ?? "" }, set: { id in
            guard canChange, printers.contains(where: { $0.id == id && !$0.statusOnly }) else { return }
            choose(id)
        })
    }

    public func title(_ printer: Printer) -> String {
        guard printers.filter({ $0.name == printer.name }).count > 1, let detail = printer.detail, !detail.isEmpty else { return printer.name }
        return "\(printer.name) · \(detail)"
    }

    /// The row's value: the printer being saved, else the default; words when that printer isn't set up any more.
    public var shown: String {
        printers.first { $0.id == selection.wrappedValue }.map(title) ?? "Choose a printer"
    }

    /// What the saved default does now. It changes only when the companion has saved a new one.
    public var words: String {
        guard let printer = printers.first(where: { $0.id == saved }) else {
            return "The default printer isn’t set up any more. Choose another for projects that don’t have their own printer."
        }
        guard !printer.statusOnly else {
            return "\(title(printer)) shows its status only, so nothing prints there. Choose another for projects that don’t have their own printer."
        }
        return "Projects without their own printer print on \(title(printer)). Projects with their own printer keep it."
    }

    public var body: some View {
        if canChange {
            // The whole row opens the menu, not only the printer's name at its end.
            Menu {
                Picker("Default printer", selection: selection) {
                    ForEach(printers) { printer in
                        Text(printer.statusOnly ? "\(title(printer)) · Status only" : title(printer)).tag(printer.id)
                            .selectionDisabled(printer.statusOnly)
                    }
                    if !printers.contains(where: { $0.id == saved }) { Text("Choose a printer").tag(saved ?? "") }
                }
                .pickerStyle(.inline)
                .labelsHidden()
            } label: {
                HStack(spacing: 8) {
                    Text("Default printer").foregroundStyle(.primary)
                    Spacer(minLength: 12)
                    Text(shown).foregroundStyle(.secondary).multilineTextAlignment(.trailing)
                    Image(systemName: "chevron.up.chevron.down").font(.footnote.weight(.semibold)).foregroundStyle(.secondary)
                        .accessibilityHidden(true)
                }
                .modifier(WholeRow())
                .contentShape(Rectangle())
            }
            .menuStyle(.button)
            .buttonStyle(.plain)
            .menuIndicator(.hidden)
            .frame(maxWidth: .infinity)
            #if os(iOS)
            // The label brings the row's margins (`WholeRow`). Left to the list, they are dead ground around the menu.
            .listRowInsets(EdgeInsets())
            .alignmentGuide(.listRowSeparatorLeading) { _ in WholeRow.margin }
            .alignmentGuide(.listRowSeparatorTrailing) { $0.width - WholeRow.margin }
            #endif
            .disabled(change.saving != nil)
            .accessibilityLabel("Default printer")
            .accessibilityValue(shown)
            .accessibilityIdentifier("default-printer")
        } else {
            LabeledContent("Default printer", value: printers.first { $0.id == saved }.map(title) ?? "Not set")
                .accessibilityIdentifier("default-printer")
        }
        if change.saving != nil {
            HStack(spacing: 8) {
                ProgressView().controlSize(.small)
                Text("Saving…").font(.footnote).foregroundStyle(.secondary)
            }
            .accessibilityElement(children: .combine)
            .accessibilityIdentifier("default-printer-saving")
        } else if let problem = change.problem {
            Label(problem, systemImage: "exclamationmark.triangle.fill").font(.footnote).foregroundStyle(.red)
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityIdentifier("default-printer-problem")
        }
        Text(canChange ? words : words + " Update Counterpart on your computer to change the default here.")
            .font(.footnote).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            .accessibilityIdentifier("default-printer-words")
    }
}

/// Marks the default printer's own row in Settings → Printers.
public struct DefaultPrinterTag: View {
    public init() {}
    public var body: some View {
        Text("Default").font(.caption2.weight(.semibold)).foregroundStyle(.secondary)
            .padding(.horizontal, 7).padding(.vertical, 2)
            .background(.quaternary, in: .capsule)
            .fixedSize()
            .accessibilityLabel("Default printer")
            .accessibilityIdentifier("default-printer-tag")
    }
}

/// The menu's label out to the edges of its list row on iPhone and iPad, with a list row's usual margins inside it. A Mac
/// form's row has none to take.
private struct WholeRow: ViewModifier {
    static let margin: CGFloat = 20
    func body(content: Content) -> some View {
        #if os(iOS)
        content.padding(.horizontal, Self.margin).padding(.vertical, 11).frame(maxWidth: .infinity, minHeight: 52)
        #else
        content.frame(maxWidth: .infinity)
        #endif
    }
}
#endif
