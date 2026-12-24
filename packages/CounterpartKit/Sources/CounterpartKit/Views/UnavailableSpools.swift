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
            if let rgb = spool.rgb {
                FilamentSwatch(red: rgb.red, green: rgb.green, blue: rgb.blue, opacity: spool.resolvedOpacity, size: size).opacity(0.35)
            }
            Circle().strokeBorder(.secondary, lineWidth: 1)
            Capsule().fill(.secondary).frame(width: size, height: max(1, size * 0.08)).rotationEffect(.degrees(-45))
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }
}

/// How a filament's colour is drawn. A clear one reports `#00000000`: drawn as its colour it would look jet black.
public struct FilamentSwatchStyle: Equatable, Sendable {
    /// How much of the filament's colour covers what is behind it.
    public let tint: Double
    /// Squares behind the colour, the usual sign of something you can see through.
    public let showsBackdrop: Bool
    /// A bright rim, as light catches the edge of glass.
    public let glossyRim: Bool

    public init(_ opacity: FilamentOpacity) {
        switch opacity {
        case .opaque: tint = 1; showsBackdrop = false; glossyRim = false
        case .translucent: tint = 0.55; showsBackdrop = true; glossyRim = true
        case .clear: tint = 0; showsBackdrop = true; glossyRim = true
        }
    }
}

/// A filament's colour as a disc: solid, tinted glass over squares when translucent, or a ring of clear glass.
public struct FilamentSwatch: View {
    let colour: Color
    let style: FilamentSwatchStyle
    let size: CGFloat

    public init(red: Double, green: Double, blue: Double, opacity: FilamentOpacity, size: CGFloat) {
        self.init(Color(red: red, green: green, blue: blue), opacity: opacity, size: size)
    }
    public init(_ colour: Color, opacity: FilamentOpacity, size: CGFloat) {
        self.colour = colour; self.style = .init(opacity); self.size = size
    }

    public var body: some View {
        ZStack {
            if style.showsBackdrop { SwatchBackdrop(square: max(2, size / 6)).clipShape(Circle()) }
            Circle().fill(colour.opacity(style.tint))
            if style.glossyRim {
                Circle().fill(LinearGradient(colors: [.white.opacity(0.45), .white.opacity(0)], startPoint: .topLeading, endPoint: .center))
                Circle().strokeBorder(LinearGradient(colors: [.white.opacity(0.95), .white.opacity(0.4)], startPoint: .topLeading, endPoint: .bottomTrailing),
                                      lineWidth: max(1, size * 0.05))
            }
            // Keeps a white, black or clear disc apart from any page.
            Circle().strokeBorder(.gray.opacity(0.45), lineWidth: 0.5)
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }
}

private struct SwatchBackdrop: View {
    let square: CGFloat
    var body: some View {
        Canvas { context, size in
            context.fill(Path(CGRect(origin: .zero, size: size)), with: .color(Color(white: 0.82)))
            var dark = Path()
            for row in 0..<Int((size.height / square).rounded(.up)) {
                for column in 0..<Int((size.width / square).rounded(.up)) where (row + column).isMultiple(of: 2) {
                    dark.addRect(CGRect(x: CGFloat(column) * square, y: CGFloat(row) * square, width: square, height: square))
                }
            }
            context.fill(dark, with: .color(Color(white: 0.5)))
        }
    }
}
#endif

/// Every place a printer reports a spool in, as its page draws them: the rack in slot order, blocked spools among the
/// rest where they really sit, and an external spool apart from the rack.
public struct SpoolPlaces: Equatable, Sendable {
    public struct Place: Identifiable, Equatable, Sendable {
        public let slot: Int
        /// "AMS-3H 1", from the MCP's "AMS-3H 1 · 0.4 mm Standard".
        public let label: String
        /// "0.4 Std", when the label names the hotend that sits there.
        public let nozzle: String?
        /// The MCP's own words for the place.
        public let fullLabel: String
        /// The spool as a person reads it; nil when the printer senses one it can't name.
        public let name: String?
        public let colour: String?
        public let opacity: FilamentOpacity
        public let isExternal: Bool
        /// Why it can't be used now; nil for a usable spool.
        public let blocked: UnavailableSpool?
        public var id: Int { slot }
    }

    public let rack: [Place]
    public let external: [Place]
    public var isEmpty: Bool { rack.isEmpty && external.isEmpty }
    /// Rack labels need the width of a third of a phone; "A1" fits in a quarter.
    public var columns: Int {
        rack.contains { $0.nozzle != nil || $0.label.count > 4 } ? min(3, max(1, rack.count)) : min(4, max(1, rack.count))
    }

    public init(_ loaded: LoadedSpools) {
        let usable = loaded.filaments.map { spool in
            let parts = Self.split(spool.slotLabel)
            return Place(slot: spool.slot, label: parts.label, nozzle: parts.nozzle, fullLabel: spool.slotLabel, name: spool.spoolName,
                         colour: spool.colour, opacity: spool.resolvedOpacity, isExternal: spool.isExternal, blocked: nil)
        }
        let blocked = loaded.unavailable.map { spool in
            let parts = Self.split(spool.label)
            let name = [spool.name, spool.material].compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }.first { !$0.isEmpty }
            return Place(slot: spool.slot, label: parts.label, nozzle: parts.nozzle, fullLabel: spool.label, name: name,
                         colour: spool.colour, opacity: spool.resolvedOpacity, isExternal: spool.isExternal, blocked: spool)
        }
        let all = (usable + blocked).sorted { $0.slot < $1.slot }
        rack = all.filter { !$0.isExternal }
        external = all.filter(\.isExternal)
    }

    /// The place feeding the print now. A progress report names it by slot number or by its label, whole or short.
    public func inUse(_ reported: String?) -> Place? {
        guard let reported = reported?.trimmingCharacters(in: .whitespacesAndNewlines), !reported.isEmpty else { return nil }
        let all = rack + external
        return all.first { String($0.slot) == reported } ?? all.first { $0.fullLabel == reported } ?? all.first { $0.label == reported }
    }

    /// "AMS-3H 1 · 0.4 mm Standard" as "AMS-3H 1" and "0.4 Std". Anything that isn't a nozzle stays in the label.
    static func split(_ full: String) -> (label: String, nozzle: String?) {
        let parts = full.components(separatedBy: " · ")
        guard parts.count > 1, let last = parts.last,
              let match = last.wholeMatch(of: #/(\d+(?:\.\d+)?) ?mm(?: (.+))?/#) else { return (full, nil) }
        let flow = match.2.map(String.init)
        let short = flow.map { $0.lowercased() == "standard" ? "Std" : $0.lowercased() == "high flow" ? "HF" : $0 }
        return (parts.dropLast().joined(separator: " · "), [String(match.1), short].compactMap { $0 }.joined(separator: " "))
    }
}
