#if canImport(SwiftUI)
import SwiftUI

/// The loaded spools that can't be chosen now, under the ones that can (#912): each one with the companion's reason, on
/// iPhone, iPad and Mac. They are text, never buttons, so none of them can be picked.
public struct UnavailableSpools: View {
    let spools: [UnavailableSpool]
    /// The companion's words when none of the loaded spools suits the model.
    let problem: String?

    public init(_ spools: [UnavailableSpool], problem: String? = nil) { self.spools = spools; self.problem = problem }

    public var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            if let problem {
                Label(problem, systemImage: "exclamationmark.triangle.fill").font(.subheadline).foregroundStyle(.orange)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("spools-problem")
            }
            if !spools.isEmpty {
                Text("Loaded, not available now").font(.subheadline.weight(.semibold)).foregroundStyle(.secondary)
                    .accessibilityAddTraits(.isHeader)
                ForEach(spools) { spool in
                    HStack(alignment: .firstTextBaseline, spacing: 10) {
                        UnavailableSpoolDot(spool, size: 18).alignmentGuide(.firstTextBaseline) { $0[VerticalAlignment.center] + 5 }
                        VStack(alignment: .leading, spacing: 1) {
                            Text(spool.title).font(.subheadline)
                            Text(spool.reason).font(.caption)
                        }
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                    }
                    .accessibilityElement(children: .ignore)
                    .accessibilityLabel("\(spool.title), not available. \(spool.reason)")
                    .accessibilityIdentifier("unavailable-spool-\(spool.slot)")
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

/// A blocked spool among a printer's dots: its colour, faded, with a line through it; an outline when the colour isn't known.
public struct UnavailableSpoolDot: View {
    let spool: UnavailableSpool
    let size: CGFloat
    public init(_ spool: UnavailableSpool, size: CGFloat) { self.spool = spool; self.size = size }

    public var body: some View {
        ZStack {
            if let rgb = spool.rgb { Circle().fill(Color(red: rgb.red, green: rgb.green, blue: rgb.blue)).opacity(0.35) }
            Circle().strokeBorder(.secondary, lineWidth: 1)
            Capsule().fill(.secondary).frame(width: size, height: max(1, size * 0.08)).rotationEffect(.degrees(-45))
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }
}
#endif
