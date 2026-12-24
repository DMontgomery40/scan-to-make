#if canImport(SwiftUI)
import SwiftUI

/// What was checked about the design on the stage, and what wasn't, in the companion's words. Closed, it still says what
/// the checks cover and that the part needs trying for real; a selected plate never narrows it.
@available(iOS 26.0, macOS 26.0, *)
public struct DesignChecksView: View {
    let checks: Project.DesignChecks
    /// For a page that doesn't scroll (the Mac's): a longer report scrolls inside this height.
    let maxContentHeight: CGFloat?
    @State private var expanded: Bool
    @State private var contentHeight: CGFloat?
    public init(checks: Project.DesignChecks, maxContentHeight: CGFloat? = nil, expanded: Bool = false) {
        self.checks = checks
        self.maxContentHeight = maxContentHeight
        _expanded = State(initialValue: expanded)
    }

    public var body: some View {
        DisclosureGroup(isExpanded: $expanded) {
            if let maxContentHeight {
                ScrollView {
                    report.onGeometryChange(for: CGFloat.self) { $0.size.height } action: { contentHeight = $0 }
                }
                .scrollBounceBehavior(.basedOnSize)
                .scrollIndicatorsFlash(onAppear: true)
                .frame(height: min(contentHeight ?? maxContentHeight, maxContentHeight))
            } else {
                report
            }
        } label: {
            VStack(alignment: .leading, spacing: 2) {
                Text(Project.DesignChecks.title).font(.subheadline.weight(.semibold))
                Text(checks.scope.label).font(.footnote)
                Text(Project.DesignChecks.physicalTesting).font(.footnote)
            }
            .foregroundStyle(Color.primary)
            .multilineTextAlignment(.leading)
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .glassEffect(.regular, in: .rect(cornerRadius: 20))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("design-checks")
    }

    private var report: some View {
        VStack(alignment: .leading, spacing: 14) {
            list(Project.DesignChecks.conditionsTitle, checks.conditions, identifier: "design-checks-condition")
            // Stacked, not in columns, so each line has the card's whole width at accessibility sizes.
            ForEach(Array(checks.findings.enumerated()), id: \.offset) { _, finding in
                VStack(alignment: .leading, spacing: 2) {
                    Text(verbatim: finding.name).font(.subheadline.weight(.semibold))
                    Text(finding.status.label).font(.footnote.weight(.semibold))
                    Text(verbatim: finding.detail).font(.footnote).textSelection(.enabled)
                }
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityElement(children: .combine)
                .accessibilityIdentifier("design-checks-finding")
            }
            list(Project.DesignChecks.limitationsTitle, checks.limitations, identifier: "design-checks-limitation")
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.top, 10)
    }

    @ViewBuilder private func list(_ title: String, _ lines: [String], identifier: String) -> some View {
        if !lines.isEmpty {
            VStack(alignment: .leading, spacing: 4) {
                Text(title).font(.subheadline.weight(.semibold)).accessibilityAddTraits(.isHeader)
                ForEach(Array(lines.enumerated()), id: \.offset) { _, line in
                    Text(verbatim: line).font(.footnote).textSelection(.enabled)
                        .fixedSize(horizontal: false, vertical: true)
                        .accessibilityElement(children: .combine)
                        .accessibilityIdentifier(identifier)
                }
            }
        }
    }
}
#endif
