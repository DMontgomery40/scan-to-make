#if canImport(SwiftUI)
import SwiftUI
import ImageIO

/// The printer server supplies each instruction with the slice. Show every
/// step even when the live printer reports no layer or pauses for another reason.
@available(iOS 26.0, macOS 26.0, *)
public struct PrintAssemblyGuide: View {
    public let plan: PrintInsertPlan
    public let paused: Bool
    public let layer: Int?
    @State private var expanded = false

    public init(_ plan: PrintInsertPlan, paused: Bool = false, layer: Int? = nil) {
        self.plan = plan
        self.paused = paused
        self.layer = layer
    }

    public var body: some View {
        DisclosureGroup(isExpanded: $expanded) {
            VStack(alignment: .leading, spacing: 12) {
                ForEach(Array(plan.steps.enumerated()), id: \.offset) { offset, step in
                    if offset > 0 { Divider() }
                    VStack(alignment: .leading, spacing: 5) {
                        Label(step.title, systemImage: step.layer == nil ? "wrench.and.screwdriver" : "pause.circle")
                            .font(.subheadline.weight(.semibold))
                        if let png = step.mapPng, let bytes = Data(base64Encoded: png),
                           let source = CGImageSourceCreateWithData(bytes as CFData, nil),
                           let bitmap = CGImageSourceCreateImageAtIndex(source, 0, nil) {
                            Image(decorative: bitmap, scale: 2)
                                .resizable().aspectRatio(contentMode: .fit)
                                .frame(maxWidth: 360, maxHeight: 300).clipShape(.rect(cornerRadius: 12))
                            Text("From above · +Y at top · N or S faces up").font(.caption).foregroundStyle(.secondary)
                        }
                        Text(step.detail).font(.callout).monospacedDigit()
                            .fixedSize(horizontal: false, vertical: true)
                            .textSelection(.enabled)
                    }
                    .accessibilityElement(children: .combine)
                }
            }
            .padding(.top, 10)
            .frame(maxWidth: .infinity, alignment: .leading)
        } label: {
            VStack(alignment: .leading, spacing: 4) {
                Text(plan.title).font(.headline)
                if !expanded {
                    let stops = plan.steps.filter { $0.layer != nil }
                    if let next = stops.first(where: { ($0.layer ?? 0) >= (layer ?? 0) }) {
                        Text(next.title).font(.subheadline).foregroundStyle(.secondary)
                    } else {
                        Text("Assembly instructions").font(.subheadline).foregroundStyle(.secondary)
                    }
                }
            }
            .fixedSize(horizontal: false, vertical: true)
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .glassEffect(.regular.tint(.orange.opacity(0.09)), in: .rect(cornerRadius: 18))
        .accessibilityIdentifier("insert-plan")
        .onChange(of: paused, initial: true) { _, value in
            if value { expanded = true }
        }
    }
}
#endif
