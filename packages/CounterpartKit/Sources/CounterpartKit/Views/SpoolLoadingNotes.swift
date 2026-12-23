#if canImport(SwiftUI)
import SwiftUI

/// How to load the chosen spools by hand, in the companion's words: beside Print on iPhone, iPad and Mac, so it is read
/// before anything is sent.
public struct SpoolLoadingNotes: View {
    let notes: [SpoolLoadingNote]

    public init(_ notes: [SpoolLoadingNote]) { self.notes = notes }

    public var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            ForEach(notes) { loading in
                Label {
                    VStack(alignment: .leading, spacing: 1) {
                        Text(loading.spool).font(.subheadline.weight(.semibold))
                        Text(loading.note).font(.subheadline)
                    }
                    .fixedSize(horizontal: false, vertical: true)
                } icon: { Image(systemName: "hand.raised.fill").foregroundStyle(.orange) }
                .accessibilityElement(children: .ignore)
                .accessibilityLabel("\(loading.spool). \(loading.note)")
                .accessibilityIdentifier("spool-loading-\(loading.slot)")
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}
#endif
