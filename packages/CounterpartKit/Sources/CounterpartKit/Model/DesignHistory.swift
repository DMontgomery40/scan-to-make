import Foundation

/// The designs a person has, and those they have not printed (#616).
public struct DesignHistory: Equatable, Sendable {
    public var project: Project
    /// The design on the page (`current.designId`), which can be an earlier one. Nil for one not kept yet: that is never the
    /// newest kept one, whatever its bytes. An older Mac doesn't say, and shows its newest.
    public var shown: Project.DesignVersion? {
        guard let id = project.current?.designId else { return project.versions?.last }
        return project.versions?.first { $0.id == id }
    }
    /// A stopped pass can return to a saved version even when a later version exists.
    public var hasNewerVersion: Bool {
        guard let shown else { return false }
        return shown.id != project.versions?.last?.id
    }
    public var returnTitle: String { hasNewerVersion ? "Show current design" : "Show the newest" }
    public var otherDesignsTitle: String { hasNewerVersion ? "Other designs" : "Earlier designs" }
    public func viewingLine(_ version: Project.DesignVersion) -> String {
        let label = hasNewerVersion ? "Saved design" : "Earlier design"
        return "\(label) · \(printedLine(version))"
    }
    /// Every kept design but the one on the page, oldest first.
    private var others: [Project.DesignVersion] {
        let page = shown?.id
        return (project.versions ?? []).filter { $0.id != page }
    }
    /// Every design that was printed or answered It works, newest first (the one on the page included: it is printed too).
    public var have: [Project.DesignVersion] { (project.versions ?? []).reversed().filter { printedAt($0) != nil || $0.outcome == "works" } }
    /// Sealed designs never printed, newest first, without the one on the page (its hero).
    public var earlier: [Project.DesignVersion] { others.reversed().filter { printedAt($0) == nil && $0.outcome != "works" } }
    /// A project with one design reads exactly as before: no sections. One kept beside a page not kept yet makes two.
    public var showsSections: Bool { !others.isEmpty }
    public init(_ project: Project) { self.project = project }
    public func attempts(_ version: Project.DesignVersion) -> [Project.PrintAttempt] { (project.prints ?? []).filter { $0.versionId == version.id } }
    public func printedAt(_ version: Project.DesignVersion) -> Double? {
        if let at = version.printedAtMs { return at }
        // A "done" the camera check had flagged (#630) is only the printer's word: not a print of this design.
        return attempts(version).filter { $0.monitor?.printedOut == true }.map { attempt in
            attempt.monitor?.endedAt.flatMap(ISO.date)
                .map { $0.timeIntervalSince1970 * 1000 } ?? attempt.startedAtMs
        }.max()
    }
    /// Attempts on this design whose end was never kept (made before attempts were recorded; their frames survive).
    public func unknownEnds(_ version: Project.DesignVersion) -> Int {
        attempts(version).filter { $0.monitor?.endState == nil }.count
    }
    public func printedLine(_ version: Project.DesignVersion) -> String {
        guard let at = printedAt(version) else {
            if version.outcome == "works" { return "Printed" }
            // Never "not printed" for a design that went to the printer: say what is known (#616, the hanger's Nov 4 design).
            let tries = attempts(version).count, unknown = unknownEnds(version)
            if unknown > 0 { return "Sent to the printer \(tries == 1 ? "once" : "\(tries) times") · how \(tries == 1 ? "it" : "they") ended wasn’t kept" }
            // The printer said it finished after the camera saw nothing coming out: keep the MCP's warning (#630).
            if let flagged = attempts(version).last(where: { $0.monitor?.endState == "done" && $0.monitor?.checkSent == true }) {
                return ["The printer says it finished", flagged.monitor?.checkMessage].compactMap { $0 }.joined(separator: " · ")
            }
            if tries > 0 { return "Not printed · \(tries == 1 ? "1 try" : "\(tries) tries") didn’t finish" }
            return "Not printed yet"
        }
        let printer = attempts(version).last(where: { $0.monitor?.printedOut == true })?.destination?.name
        return ["Printed \(Self.date(at))", printer].compactMap { $0 }.joined(separator: " · ")
    }
    public func outcomeLine(_ version: Project.DesignVersion) -> String {
        switch version.outcome { case "works": return "It works"; case "needs-changes": return "Needs changes"; default: return printedAt(version) == nil ? "Ready to print" : "Did it fit?" }
    }
    /// The one case the list line changes (DESIGN.md §3.1): the design on the page is unprinted and unanswered while
    /// another one was printed. Every other project keeps today's phase and words; Done stays Done.
    var twoTruths: Double? {
        let page = shown
        guard page?.outcome == nil, page.flatMap(printedAt) == nil,
              ![.new, .touchingUp, .needsCloseup, .printing, .failed, .sent, .confirmed, .printed].contains(project.state) else { return nil }
        return others.compactMap { printedAt($0) }.max()
    }
    public var phase: ProjectPhase? { twoTruths == nil ? nil : .ready }
    public var line: String? {
        twoTruths.map { hasNewerVersion ? "Ready · another design printed \(Self.date($0))" : "New one ready · printed \(Self.date($0))" }
    }
    /// Activity's mark on the pass that sealed a design: "This became the Nov 4 design".
    public func sealedLine(passStartedAtMs: Double) -> String? {
        guard showsSections, let version = project.versions?.first(where: { $0.passStartedAtMs == passStartedAtMs }) else { return nil }
        return "This became the \(Self.date(version.sealedAtMs)) design"
    }
    /// "Nov 4", in this device's time zone, as the Mac's words write it.
    public static func date(_ at: Double) -> String {
        let formatter = DateFormatter(); formatter.locale = Locale(identifier: "en_US"); formatter.timeZone = .current
        formatter.dateFormat = "MMM d"
        return formatter.string(from: Date(timeIntervalSince1970: at / 1000))
    }
}

extension Project {
    /// Whether two design ids are the same design. Nil when either is missing: an older Mac, or a published file, says nothing.
    public static func sameDesign(_ one: String?, _ other: String?) -> Bool? {
        guard let one, let other else { return nil }
        return one == other
    }

    /// The design a page shows in place of its own: `id`, chosen from its history, or none when that is the design already on
    /// the page. A pass stopped at a limit can leave an earlier one there, and it is the project's own, never "earlier".
    public func otherDesign(_ id: String?) -> String? { Project.sameDesign(id, current?.designId) == true ? nil : id }

    /// A view of one sealed design in the existing stage. This value never goes back to the store.
    public func showingDesign(_ id: String?) -> Project {
        guard let id, let version = versions?.first(where: { $0.id == id }) else { return self }
        var view = self
        let history = DesignHistory(self)
        view.current = version.result; view.current?.designId = version.id; view.picture = version.picture; view.pictures = version.pictures; view.pictureStates = version.pictureStates
        view.outcome = version.outcome; view.status = nil; view.versions = [version]
        view.plates = sealedPlates(version)
        if view.selectedPlate == nil { view.publishedSelection = nil }
        view.prints = history.attempts(version)
        // What may have reached the printer is the project's own last send, never this design's.
        view.print = nil; view.printCheckId = nil
        if let attempt = history.attempts(version).last {
            view.print = Print(bundleId: attempt.bundleId, destination: attempt.destination)
            view.print?.monitor = attempt.monitor; view.print?.spools = attempt.spools
        }
        view.state = history.printedAt(version) != nil ? (version.outcome == "works" ? .confirmed : .printed)
            : version.outcome == "works" ? .confirmed : history.unknownEnds(version) > 0 ? .sent : .ready
        view.updatedAtMs = version.sealedAtMs
        return view
    }

    /// A sealed design's own plates, by the bytes it was sealed from, never another design's: the project's rows for that
    /// same file, else the plates sealed with the design, else those of the imported original it is. Nil for one with none.
    /// The project's rows say what printed and which is chosen for the design on the page: another design of the very same
    /// file takes only their names and pictures. Choosing, printing and progress read the project's own.
    private func sealedPlates(_ version: DesignVersion) -> [ProjectPlate]? {
        let sha = version.modelSha256
        let listed = (plates ?? []).filter { $0.id.hasPrefix("\(sha):") }
        if !listed.isEmpty {
            guard Project.sameDesign(version.id, current?.designId) == false else { return listed }
            return listed.map { plate in
                ProjectPlate(id: plate.id, fileIndex: plate.fileIndex, plateIndex: plate.plateIndex, name: plate.name, fileName: plate.fileName,
                             thumbnail: plate.thumbnail, selected: false, sliced: plate.sliced, status: "not-printed")
            }
        }
        var file = version.result.plateFile, fileIndex = 0
        if file?.sha256 != sha {
            let receipts = files?.object?["receipts"]?.array ?? []
            guard let index = receipts.firstIndex(where: { $0.object?["sha256"]?.string == sha }),
                  let data = try? JSONEncoder().encode(receipts[index]) else { return nil }
            file = try? JSONDecoder().decode(PlateFile.self, from: data)
            fileIndex = index
        }
        guard let file, !file.plates.isEmpty else { return nil }
        let fileName = file.name ?? version.result.model.split(separator: "/").last.map(String.init) ?? ""
        return file.plates.map { plate in
            ProjectPlate(id: "\(sha):\(plate.index)", fileIndex: fileIndex, plateIndex: plate.index, name: plate.name, fileName: fileName,
                         thumbnail: plate.thumbnail, selected: false, sliced: plate.sliced ?? false, status: "not-printed")
        }
    }
}
