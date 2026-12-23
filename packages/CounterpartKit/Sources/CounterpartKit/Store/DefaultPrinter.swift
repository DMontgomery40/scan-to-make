import Foundation

/// The printer list, in order (#913). A list read that began before a newer answer was shown never replaces it, so a
/// slow read can't put back the default printer someone just changed. Both apps number their reads with it.
public struct PrinterReads: Sendable {
    private var issued = 0
    private var shown = 0
    public init() {}
    public mutating func start() -> Int { issued += 1; return issued }
    /// Nothing newer has been shown since this read began.
    public func isCurrent(_ ticket: Int) -> Bool { ticket > shown }
    /// Takes one read's answer, unless a newer one is already shown.
    public mutating func accept(_ ticket: Int) -> Bool {
        guard isCurrent(ticket) else { return false }
        shown = ticket
        return true
    }
    /// A change's own answer, or a new Mac: the newest word, so every read already under way is dropped.
    public mutating func supersede() { shown = start() }
}

/// Choosing the default printer (#913): what is being saved, and why the last choice wasn't. The saved default itself is
/// always the companion's (`PrinterCatalog.defaultDestinationId`); this never stands in for it.
public struct DefaultPrinterChange: Equatable, Sendable {
    /// The printer being saved: the control shows it, with "Saving…", until the companion answers.
    public private(set) var saving: String?
    /// Why the last choice wasn't saved, in the companion's words when it gave them.
    public private(set) var problem: String?
    /// The choice `problem` is about.
    private var wanted: String?
    public init() {}

    /// One change at a time, and none for the printer that is already the default.
    public mutating func begin(_ id: String, saved: String?) -> Bool {
        guard saving == nil, !id.isEmpty else { return false }
        problem = nil; wanted = nil
        guard id != saved else { return false }
        saving = id
        return true
    }

    /// The companion took it.
    public mutating func finish() { self = .init() }

    /// It didn't go through, or no answer came. `saved` is the default read again afterwards: when that is the printer
    /// asked for, only the answer was lost and nothing is wrong.
    public mutating func fail(_ message: String, saved: String?) {
        wanted = saving; saving = nil; problem = message
        listed(saved)
    }

    /// Every printer list that arrives: a choice that turns out to be saved is no longer a problem.
    public mutating func listed(_ saved: String?) {
        guard problem != nil, let wanted, wanted == saved else { return }
        problem = nil; self.wanted = nil
    }

    /// What the companion saved isn't what was asked for, and it gave no reason.
    public static func kept(_ name: String?) -> String {
        name.map { "\($0) is still the default printer. Try again." } ?? "The default printer didn’t change. Try again."
    }
}

public extension PrinterCatalog {
    /// The printer a project prints on now: its own, or the default when it has none. A project's own printer that went
    /// away stays its choice (nothing here moves it to the default). `saved` is the project's `printerDestinationId`.
    func printerId(for saved: String?) -> String {
        let id = saved ?? defaultDestinationId
        return listed(id) ?? id
    }
}
