#if canImport(SwiftUI)
import SwiftUI

/// A draft can still finish sending normally. Only the second button in the alert skips missing frames.
public struct IncompleteCapturePrompt: View {
    private let capture: Project.IncompleteCapture
    private let supported: Bool
    private let loaded: Bool
    private let start: () -> Void
    @State private var confirming = false

    public init(capture: Project.IncompleteCapture, supported: Bool, loaded: Bool, start: @escaping () -> Void) {
        self.capture = capture
        self.supported = supported
        self.loaded = loaded
        self.start = start
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(capture.summary).font(.subheadline.weight(.semibold))
            if !capture.enough {
                Text("At least 20 photos are needed to skip missing photos. Retry the upload from the phone that recorded the scan.")
                    .font(.footnote)
            } else if supported && !capture.canStart {
                Text("Finish sending from the phone that recorded the scan. You can start with the received photos on that phone or your Mac.")
                    .font(.footnote).foregroundStyle(.secondary)
            } else if supported {
                Text("Finish sending from the phone that recorded the scan to include all photos.")
                    .font(.footnote).foregroundStyle(.secondary)
                Button(capture.action) { confirming = true }
                    .accessibilityIdentifier("draft.start-partial")
                    .alert(capture.action + "?", isPresented: $confirming) {
                        Button("Cancel", role: .cancel) {}
                        Button("Skip remaining photos and start", role: .destructive, action: start)
                    } message: {
                        Text(capture.confirmation)
                    }
            } else if loaded {
                Text("Update Counterpart on your Mac to start with the photos that arrived.")
                    .font(.footnote)
            }
        }
    }
}
#endif
