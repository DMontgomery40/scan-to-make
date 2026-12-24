import Foundation

/// The companion's retained plates and printer-confirmed progress, independent of the selected plate.
public struct ProjectPlate: Codable, Equatable, Identifiable, Sendable {
    public var id: String
    public var fileIndex: Int
    public var plateIndex: Int
    public var name: String
    public var fileName: String
    public var thumbnail: String?
    public var selected: Bool
    public var sliced: Bool
    public var status: String
    public var printId: String?
    public var completedAtMs: Double?
    /// Its last send may have reached the printer: printing it again asks "I checked the printer". A cancelled or
    /// refused send can read "unknown" too, but it was never sent, so it doesn't ask.
    public var uncertain: Bool?

    public var statusText: String {
        switch status {
        case "printed": "Printed"
        case "preparing": "Getting ready"
        case "printing": "Printing"
        case "paused": "Paused"
        case "cancelled": completedAtMs == nil ? "Cancelled" : "Reprint cancelled · printed before"
        case "failed": completedAtMs == nil ? "Print failed" : "Reprint failed · printed before"
        case "sent": "Sent to printer"
        case "unknown": "Check print result"
        default: completedAtMs == nil ? "Not printed" : "Printed"
        }
    }
}

extension Project {
    public var selectedPlate: ProjectPlate? { plates?.first(where: \.selected) }
    public var completedPlateCount: Int { plates?.filter { $0.completedAtMs != nil }.count ?? 0 }
    /// Any plate can be chosen except while a step runs. A send Counterpart couldn't confirm stays on its own plate
    /// ("Check print result") and never locks the others (David, Nov 6: "i can see them but i can't click on them").
    public var canSelectPlate: Bool {
        !(plates ?? []).isEmpty && state != .printing && state != .touchingUp
    }
    /// Print asks "I checked the printer" first: the last send of this project, or of the chosen plate, may have reached
    /// it. The companion refuses that print without the check on the same rule, and names the send in `printCheckId`: while
    /// it does, Print asks whatever the project's state (a Done one too).
    public var printNeedsCheck: Bool {
        printCheckId != nil || print?.uncertain == true || selectedPlate?.uncertain == true
    }
    /// What Print asks to be checked now, on a sheet showing `design`. Nil when it asks nothing.
    public func printerCheck(design: String?) -> PrinterCheck? {
        guard printNeedsCheck else { return nil }
        let send = print?.uncertain == true ? print?.printId ?? print?.bundleId : selectedPlate?.printId
        return PrinterCheck(id: printCheckId, send: printCheckId == nil ? send : nil, plate: selectedPlate?.id, design: design)
    }
    /// The Plates section says what printed, and chooses and prints, for the design on the page. With another design on the
    /// stage (`chosen`) there is none: those plates aren't that design's.
    public func showsPlates(viewing chosen: String?) -> Bool {
        otherDesign(chosen) == nil && (plates?.count ?? 0) > 1
    }
}

/// The one send "I checked the printer" is about. A sheet keeps the check that was ticked, and it counts only while it equals
/// the one Print asks for: another send, plate or design needs a new answer.
public struct PrinterCheck: Equatable, Sendable {
    /// `Project.printCheckId`: Print sends this one back, never the project's at that moment. Nil from an older Mac.
    public let id: String?
    /// The send in doubt, where an older Mac names no check.
    let send: String?
    let plate: String?
    let design: String?
}

/// The design an open print sheet is on: the last one the Mac named. A project that comes back without a name says nothing
/// about its design, so the sheet stays on the one it knows, and a preview of another is refused, until the Mac names it.
/// An older Mac names none, ever.
public struct PrintSheetDesign: Equatable, Sendable {
    /// Said when the preview is of another design and the project doesn't say so.
    public static let changed = "This project’s design changed. Close Print and open it again to see what will print."
    private var known: String?
    public init(_ project: Project? = nil) { known = project?.current?.designId }
    public mutating func see(_ project: Project?) { known = id(project) }
    public func id(_ project: Project?) -> String? { project?.current?.designId ?? known }
    /// Whether an estimate that names `design` can be shown for `project` here.
    public func accepts(_ design: String?, for project: Project?) -> Bool { Project.sameDesign(design, id(project)) != false }
}
