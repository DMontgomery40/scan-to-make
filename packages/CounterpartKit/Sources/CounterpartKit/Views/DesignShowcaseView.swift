#if canImport(SwiftUI)
import SwiftUI

/// Structured studio showcase card for a CAD design: highlight callout, tagline, parts/grams/mechanism spec strip,
/// color-coded parts breakdown, hardware BOM, numbered "How it works" steps, and a quick button to jump to the
/// exploded "Inside" diagram on the stage. Shared across iPhone, iPad, and Mac.
@available(iOS 26.0, macOS 26.0, *)
public struct DesignShowcaseView: View {
    let showcase: Project.Showcase
    let maxContentHeight: CGFloat?
    let onShowInside: (() -> Void)?
    @State private var showAllParts = false
    @State private var contentHeight: CGFloat?

    public init(showcase: Project.Showcase, maxContentHeight: CGFloat? = nil, onShowInside: (() -> Void)? = nil) {
        self.showcase = showcase
        self.maxContentHeight = maxContentHeight
        self.onShowInside = onShowInside
    }

    public var body: some View {
        Group {
            if let maxContentHeight {
                ScrollView {
                    content.onGeometryChange(for: CGFloat.self) { $0.size.height } action: { contentHeight = $0 }
                }
                .scrollBounceBehavior(.basedOnSize)
                .scrollIndicatorsFlash(onAppear: true)
                .frame(height: min(contentHeight ?? maxContentHeight, maxContentHeight))
            } else {
                content
            }
        }
        .padding(16)
        .frame(maxWidth: .infinity, alignment: .leading)
        .glassEffect(.regular, in: .rect(cornerRadius: 22))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("design-showcase")
    }

    private var content: some View {
        VStack(alignment: .leading, spacing: 14) {
            header
            specStrip
            if showcase.parts.count > 1 || showcase.parts.contains(where: { $0.sizeMm != nil || $0.material != nil }) {
                partsSection
            }
            if let hardware = showcase.hardware, !hardware.isEmpty {
                hardwareSection(hardware)
            }
            if let steps = showcase.howItWorks, !steps.isEmpty {
                howItWorksSection(steps)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    @ViewBuilder private var header: some View {
        if showcase.highlight != nil || showcase.tagline?.isEmpty == false {
            HStack(alignment: .top, spacing: 12) {
                if let highlight = showcase.highlight {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(verbatim: highlight.value)
                            .font(.title2.weight(.bold).monospacedDigit())
                            .foregroundStyle(.orange)
                        Text(verbatim: highlight.label)
                            .font(.caption.weight(.medium))
                            .foregroundStyle(.secondary)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    .padding(.horizontal, 10)
                    .padding(.vertical, 6)
                    .background(.orange.opacity(0.14), in: .rect(cornerRadius: 12))
                }
                if let tagline = showcase.tagline, !tagline.isEmpty {
                    Text(verbatim: tagline)
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(.primary)
                        .fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
        }
    }

    private var specStrip: some View {
        HStack(spacing: 8) {
            if showcase.partCount > 0 {
                pill(
                    showcase.partCount == 1 ? "1 part" : "\(showcase.partCount) parts",
                    symbol: "square.stack.3d.up.fill"
                )
            }
            if let grams = showcase.estimatedGrams, grams > 0 {
                let formatted = grams >= 10 ? "\(Int(grams.rounded())) g" : String(format: "%.1f g", grams)
                pill("~\(formatted)", symbol: "scalemass.fill")
            }
            if let mechanisms = showcase.mechanisms, let first = mechanisms.first, !first.isEmpty {
                let label = mechanisms.prefix(2).map { $0.capitalized }.joined(separator: " · ")
                pill(label, symbol: "gearshape.2.fill")
            }
            Spacer(minLength: 0)
            if showcase.explodedRender?.isEmpty == false, let onShowInside {
                Button(action: onShowInside) {
                    Label("Inside", systemImage: "square.3.layers.3d.top.filled")
                        .font(.caption.weight(.semibold))
                }
                .buttonStyle(.glass)
                .controlSize(.small)
                .accessibilityIdentifier("showcase-show-inside")
            }
        }
    }

    private func pill(_ text: String, symbol: String) -> some View {
        Label(text, systemImage: symbol)
            .font(.caption.weight(.semibold))
            .foregroundStyle(.secondary)
            .padding(.horizontal, 9)
            .padding(.vertical, 5)
            .background(.primary.opacity(0.06), in: .capsule)
    }

    private var partsSection: some View {
        let limit = 6
        let visible = showAllParts ? showcase.parts : Array(showcase.parts.prefix(limit))
        return VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text("Parts")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.secondary)
                    .textCase(.uppercase)
                    .accessibilityAddTraits(.isHeader)
                Spacer()
                if showcase.parts.count > limit {
                    Button(showAllParts ? "Show fewer" : "Show all \(showcase.parts.count)") {
                        showAllParts.toggle()
                    }
                    .font(.caption.weight(.semibold))
                    .buttonStyle(.plain)
                    .foregroundStyle(.orange)
                }
            }
            VStack(alignment: .leading, spacing: 6) {
                ForEach(Array(visible.enumerated()), id: \.offset) { _, part in
                    HStack(spacing: 8) {
                        Circle()
                            .fill(Self.swatchColor(part.color))
                            .frame(width: 10, height: 10)
                            .overlay(Circle().strokeBorder(.primary.opacity(0.18), lineWidth: 0.75))
                        Text(verbatim: part.name)
                            .font(.footnote.weight(.medium))
                            .lineLimit(1)
                        Spacer(minLength: 4)
                        if let dims = Self.formatDims(part.sizeMm) {
                            Text(verbatim: dims)
                                .font(.caption2.monospacedDigit())
                                .foregroundStyle(.secondary)
                        }
                        if let material = part.material, !material.isEmpty {
                            Text(verbatim: material)
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(.secondary)
                                .padding(.horizontal, 6)
                                .padding(.vertical, 2)
                                .background(.primary.opacity(0.06), in: .capsule)
                        }
                    }
                }
            }
        }
    }

    private func hardwareSection(_ items: [String]) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Label("Hardware", systemImage: "wrench.and.screwdriver")
                .font(.caption.weight(.semibold))
                .foregroundStyle(.secondary)
                .textCase(.uppercase)
                .accessibilityAddTraits(.isHeader)
            Text(verbatim: items.joined(separator: " · "))
                .font(.footnote)
                .foregroundStyle(.primary)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    private func howItWorksSection(_ steps: [String]) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("How it works")
                .font(.caption.weight(.semibold))
                .foregroundStyle(.secondary)
                .textCase(.uppercase)
                .accessibilityAddTraits(.isHeader)
            VStack(alignment: .leading, spacing: 7) {
                ForEach(Array(steps.enumerated()), id: \.offset) { idx, step in
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Text("\(idx + 1)")
                            .font(.caption2.weight(.bold).monospacedDigit())
                            .foregroundStyle(.white)
                            .frame(width: 18, height: 18)
                            .background(.orange, in: .circle)
                        Text(verbatim: step)
                            .font(.footnote)
                            .foregroundStyle(.primary)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
            }
        }
    }

    private static func formatDims(_ mm: [Double]?) -> String? {
        guard let mm, mm.count == 3, mm.allSatisfy({ $0.isFinite && $0 > 0 }) else { return nil }
        return mm.map { $0 >= 10 ? "\(Int($0.rounded()))" : String(format: "%.1f", $0) }.joined(separator: "×") + " mm"
    }

    private static func swatchColor(_ hex: String?) -> Color {
        guard let raw = hex?.trimmingCharacters(in: .whitespacesAndNewlines) else { return .secondary.opacity(0.5) }
        let digits = raw.hasPrefix("#") ? String(raw.dropFirst()) : raw
        guard digits.count >= 6, let value = Int(digits.prefix(6), radix: 16) else { return .secondary.opacity(0.5) }
        return Color(
            red: Double((value >> 16) & 255) / 255.0,
            green: Double((value >> 8) & 255) / 255.0,
            blue: Double(value & 255) / 255.0
        )
    }
}
#endif
