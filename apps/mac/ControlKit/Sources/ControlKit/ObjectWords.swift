import Foundation
import CounterpartKit

// The words for a project (PRD §4) come from CounterpartKit's `ProjectWords`, the one source the phone, the Lock
// Screen and this Mac share; the companion's own `status` wins inside it. This file only adds what is the Mac's
// alone: the sidebar's sections, the capsule, the window subtitle, live print progress and the actions this Mac
// offers.

/// PRD §4's stages, shared with the phone (`needs-you` on the wire and in CloudKit).
public typealias ProjectStage = ProjectPhase

/// What the user can do with a project on this Mac.
public enum ObjectAction: Sendable, Equatable {
    case print
    /// Print again after an uncertain print, once the user has checked the printer (`checked: true`).
    case printChecked
    case correct
    case bestGuess
    /// Start the pass again after it failed without a model (`objects.start`).
    case retry

    /// The shared actions this Mac offers; the phone's own (camera, attach, finish sending) have no Mac button.
    init?(_ action: ProjectAction) {
        switch action {
        case .print: self = .print
        case .printChecked: self = .printChecked
        case .correct: self = .correct
        case .bestGuess: self = .bestGuess
        case .retry: self = .retry
        default: return nil
        }
    }
}

/// The sidebar's sections (PRD §7.2), in order. Every stage belongs to exactly one.
public enum ProjectGroup: Int, Sendable, Equatable, CaseIterable, Comparable {
    /// Done: the person said it works (PRD §5.4). Drafts: started on the phone or this Mac, nothing added yet.
    /// Archived: hidden from the others, collapsed, everything kept.
    case now, needsYou, ready, done, printed, drafts, archived
    public var title: String {
        switch self {
        case .now: return "Now"
        case .needsYou: return "Needs you"
        case .ready: return "Ready"
        case .done: return "Done"
        case .printed: return "Printed"
        case .drafts: return "Drafts"
        case .archived: return "Archived"
        }
    }
    public static func < (a: Self, b: Self) -> Bool { a.rawValue < b.rawValue }
}

/// A project in plain words, for this Mac.
public struct ObjectWords: Sendable, Equatable {
    public let title: String
    public let stage: ProjectStage
    /// The capsule's words: the stage alone.
    public let capsule: String
    public let group: ProjectGroup
    /// The whole status line, for the project's own header and the menu bar: "Ready to print · 48 × 50 × 54 mm".
    public let status: String
    /// The line under the title in the sidebar, which groups rows by phase: the Mac's own detail for the row
    /// ("48 × 50 × 54 mm" under Ready, the question under Needs you), never the section's heading again. The whole
    /// status line when the companion sends no detail.
    public let row: String
    /// The question, when the Mac needs something ("Can you send me a close-up of the underside? …").
    public let question: String?
    /// Working or printing: keep reading while it changes.
    public let busy: Bool
    /// "48 × 50 × 54 mm".
    public let size: String?
    /// Printing progress, 0…1, when the printer reports it.
    public let progress: Double?
    public let actions: [ObjectAction]
    /// The page's one main action and where printing goes (CounterpartKit `PageActions`): the detail view draws its
    /// one filled control from this and decides nothing itself.
    public let page: PageActions
    /// The person said it works (`confirmed`, PRD §5.4): it shows under Done with the ✓, and can be printed again.
    public let done: Bool
    /// A print the printer has: printing, or dispatched and still getting ready (`preparing`, with `print.dispatchedAt`
    /// and the monitor `starting` or `watching`; a `printId` alone is set at the tap, while it still slices and sends).
    /// Pause and Stop work the same in both; only the words differ.
    public let printRunning: Bool

    /// "38 min", "1 h 12 min".
    public static func formatMinutes(_ minutes: Double) -> String { Format.duration(max(0, minutes) * 60) ?? "0 min" }

    /// The window's subtitle: the state, then the first sentence of what was asked for (PRD §7.2).
    public func subtitle(request: String?) -> String {
        var asked = (request ?? "").trimmingCharacters(in: .whitespacesAndNewlines).components(separatedBy: "\n")[0]
        if let end = asked.range(of: #"[.!?](\s|$)"#, options: .regularExpression) { asked = String(asked[..<end.lowerBound]) }
        let head: String
        switch stage {
        case .needsYou: head = question.map { "Needs you · \($0)" } ?? stage.label
        case .working, .printing, .failed: head = status
        default: head = capsule
        }
        guard !asked.isEmpty, asked != title else { return head }
        let short = asked.count > 80 ? String(asked.prefix(79)) + "…" : asked
        return head + " · " + short.prefix(1).lowercased() + short.dropFirst()
    }

    /// "Draft · add photos or a model". A draft is started on the phone or on this Mac, and the project keeps no record
    /// of which, so the line names neither (#851: a Mac draft said "Draft from your iPhone"); like the phone's "Add photos
    /// or a scan", it says what comes next, and this Mac also takes a model file.
    public static let draftLine = "Draft · add photos or a model"

    /// A project started on the phone or this Mac with nothing sent: new, no scan, photos or capture on this Mac, and nothing
    /// arriving. The companion says when the first files are arriving (`progress`, control socket only); it keeps no
    /// other trace of an upload in progress, so this never guesses from how old the project is.
    public static func isDraft(_ object: Project) -> Bool {
        object.state == .new && object.scan == nil && object.photos.isEmpty && (object.capture ?? []).isEmpty
            && (object.captureDepth ?? []).isEmpty
            && (object.progress ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    /// The poll and sleep decision needs only the phase and the two busy
    /// states. Keep it identical to the row without formatting every row.
    public static func isBusy(_ object: Project) -> Bool {
        guard object.state != .new else { return false }
        let phase = ProjectWords.phase(object)
        return phase.isRunning || (phase != .confirmed && (object.state == .touchingUp || object.state == .printing))
    }

    public init(_ object: Project, now: Date = Date()) {
        let project = object
        let printer = object.print?.destination?.name
        // This Mac never sends a project's files itself. A new project is being sent once its files arrive; before
        // that it is the phone's draft, not "Sending to your Mac".
        let draft = Self.isDraft(object)
        let words = ProjectWords(project, sending: object.state == .new && !draft, printerName: printer, now: now)
        title = words.title
        done = object.status?.phase == "confirmed" || object.state.rawValue == "confirmed"
        // The printer asking for a yes needs the person, also from a companion that doesn't write its own phase yet.
        stage = object.printConfirmation != nil && object.status == nil ? .needsYou : done ? .confirmed : words.phase
        let dispatched = object.print?.dispatchedAt != nil && ["starting", "watching"].contains(object.print?.monitor?.phase ?? "")
        printRunning = stage == .printing || (stage == .preparing && dispatched)
        // The companion's own words when it sends them ("Getting ready · Heating", "The printer stopped: …"): never a
        // percent built here from the printer's raw progress, which can read 3% before printing has begun.
        let said = object.status?.text.trimmingCharacters(in: .whitespacesAndNewlines)
        status = draft ? Self.draftLine : said?.isEmpty == false ? said! : done ? "It works" : words.line
        // The sidebar groups rows by phase, so a row never repeats its section's heading.
        row = draft || done ? status : ProjectWords.row(object, line: status)
        // A new project waits on the phone; the Mac can't tell an upload from an abandoned draft, so it isn't busy
        // (it would keep the Mac awake and polling for good).
        busy = object.state == .new ? false : words.busy || words.phase.isRunning
        size = words.size
        page = words.page
        // Done stays printable ("Print Another…") and changeable, as a printed project is.
        // A question of a kind this build doesn't know is shown with the update sentence and no answer at all:
        // any answer offered (a guess, a photo) could consume it wrongly.
        actions = done && object.current != nil ? [object.print?.uncertain == true ? .printChecked : .print, .correct]
            : object.openAsk?.answerable == false ? []
            : words.actions.compactMap(ObjectAction.init)
        capsule = done ? "Done" : stage.label
        group = done ? .done : Self.group(stage)
        if object.printConfirmation != nil {
            question = "\(printer ?? "Your printer") needs a yes before printing"
        } else if stage == .needsYou || object.state == .needsCloseup {
            question = ProjectWords.question(project)
        } else {
            question = nil
        }
        // The bar only while the companion says it is printing (not preparing, not failed).
        if stage == .printing, object.status.map({ $0.phase == "printing" }) ?? true,
           let percent = object.print?.live?.job?.progress ?? object.print?.printerStatus?.percent {
            progress = min(1, max(0, percent / 100))
        } else {
            progress = nil
        }
    }

    /// Which sidebar section a stage belongs to. Failures need the person, so they sit with Needs you.
    public static func group(_ stage: ProjectStage) -> ProjectGroup {
        switch stage {
        case .draft: return .drafts
        case .sending, .working, .preparing, .printing, .unknown: return .now
        case .needsYou, .failed: return .needsYou
        case .ready: return .ready
        case .confirmed: return .done
        case .printed, .sent: return .printed
        }
    }
}

public extension Project {
    var words: ObjectWords { ObjectWords(self) }
}

/// The status capsule of the design on a project's stage (`showingDesign`): an earlier design selected shows its own
/// state, as on the iPhone and iPad (#616), and a ready draft says "Not finished" with the warning symbol (#788). Made
/// from the stage's project, never the newest design's (review of #790: the Mac's capsule read the newest design).
public struct CapsuleWords: Equatable, Sendable {
    public let stage: ProjectStage
    public let text: String
    /// Done (PRD §5.4): the green ✓.
    public let done: Bool
    /// A symbol in place of the stage's: a ready draft's warning triangle.
    public let symbol: String?

    public init(_ shown: Project) {
        let words = shown.words
        let draft = words.stage == .ready && shown.current?.draft != nil
        stage = words.stage; done = words.done
        text = draft ? Project.DesignDraft.capsule : words.capsule
        symbol = draft ? Project.DesignDraft.symbol : nil
    }
}
