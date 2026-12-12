import SwiftUI

/// Two caliper jaws follow the hinge. The difference between the reported angle and the animated
/// position gives direction and brightness without sampling a clock. A stationary hinge draws nothing,
/// including when someone stops halfway. All angle changes stay in this noninteractive leaf.
struct FoldLight: View {
    @Environment(AppModel.self) private var app
    @Environment(\.scenePhase) private var phase
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.powerBudget) private var budget
    @State private var travel: Double?
    var rulerOnly = false

    static func position(degrees: Double?) -> Double? {
        guard let degrees, degrees.isFinite else { return nil }
        return min(1, max(0, degrees / 180))
    }

    var body: some View {
        if #available(iOS 27.1, *) {
            let enabled = phase == .active && budget == .normal && !reduceMotion && !app.sheetUp
            Color.clear
                .overlay {
                    if enabled, let travel {
                        Caliper(target: travel, position: travel, rulerOnly: rulerOnly)
                    }
                }
                .accessibilityHidden(true)
                .allowsHitTesting(false)
                .onChange(of: enabled) { _, enabled in if !enabled { travel = nil } }
                .onHingeChange(isEnabled: enabled) { previous, current in
                    let position = Self.position(degrees: current.hinge?.angle.degrees)
                    guard position != travel else { return }
                    // The initial report, an interrupted session and waking up at a different angle
                    // are all places to start from. None of them is a fold the person can see.
                    guard previous.hinge != nil, enabled, travel != nil, let position else {
                        var transaction = Transaction()
                        transaction.disablesAnimations = true
                        withTransaction(transaction) { travel = position }
                        return
                    }
                    withAnimation(.smooth(duration: 0.32)) { travel = position }
                }
        }
    }
}

struct Caliper: View, Animatable {
    let target: Double
    var position: Double
    let rulerOnly: Bool

    var animatableData: Double {
        get { position }
        set { position = newValue }
    }

    var intensity: Double { min(1, abs(target - position) * 15) }

    /// The model is fit to a square inside the stage. Follow its edges even when the stage is
    /// much wider than it is tall, so the leading jaw doesn't disappear into the fold.
    func reach(in size: CGSize) -> CGFloat {
        let span = rulerOnly ? size.width : min(size.width, size.height)
        return 14 + max(0, span / 2 - 22) * min(max(position, 0), 1)
    }

    var body: some View {
        Canvas { context, size in
            let gap = target - position
            guard intensity > 0.01, size.width > 50 else { return }
            let center = size.width / 2
            let distance = reach(in: size)
            let middle = size.height / 2
            let height = min(110, size.height * 0.27)
            let ink = Color.filament
            context.opacity = intensity
            for side: CGFloat in [-1, 1] {
                let x = center + side * distance
                let dx = side * (gap > 0 ? -1 : 1)
                let width = min(50, max(8, abs(gap) * size.width))
                if !rulerOnly {
                    // A narrow, soft reflection, confined to the stage. The surface and controls
                    // never move under a person's finger. No blur, snapshot or second renderer.
                    let start = CGPoint(x: x, y: middle)
                    let end = CGPoint(x: x + dx * width, y: middle)
                    let band = CGRect(x: min(x, end.x), y: middle - height, width: width, height: height * 2)
                    context.fill(Path(band), with: .linearGradient(Gradient(colors: [ink.opacity(0.18), .clear]),
                                                                  startPoint: start, endPoint: end))
                    var jaw = Path()
                    for sign: CGFloat in [-1, 1] {
                        let y = middle + sign * height
                        jaw.move(to: CGPoint(x: x - side * 14, y: y))
                        jaw.addLine(to: CGPoint(x: x, y: y))
                        jaw.addLine(to: CGPoint(x: x, y: y - sign * 23))
                    }
                    context.stroke(jaw, with: .color(ink), style: StrokeStyle(lineWidth: 2, lineCap: .round, lineJoin: .round))
                }
                for index in 0..<10 {
                    let offset = CGFloat(index) * 6
                    let tick = x + dx * offset
                    guard (tick - center) * side >= 2 else { continue }
                    let length: CGFloat = index.isMultiple(of: 5) ? 8 : 4
                    let baseline = rulerOnly ? size.height - 1 : middle + height + 6
                    let bar = CGRect(x: tick, y: baseline - (rulerOnly ? length : 0), width: 1.25, height: length)
                    context.fill(Path(bar), with: .color(ink.opacity(1 - Double(index) / 10)))
                }
            }
        }
    }
}
