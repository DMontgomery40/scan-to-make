#if canImport(SwiftUI)
import SwiftUI

/// Guidance for the selected printer, independent of any refusal or print failure.
@available(iOS 26.0, macOS 26.0, *)
public struct PrintAdvisoryBanner: View {
    let advisory: PrintAdvisory

    public init(_ advisory: PrintAdvisory) {
        self.advisory = advisory
    }

    public var body: some View {
        Label(advisory.displayText, systemImage: "info.circle")
            .font(.callout)
            .fixedSize(horizontal: false, vertical: true)
            .padding(12)
            .frame(maxWidth: .infinity, alignment: .leading)
            .glassEffect(.regular.tint(.blue.opacity(0.08)), in: .rect(cornerRadius: 16))
            .accessibilityIdentifier("print-advisory")
    }
}
#endif
