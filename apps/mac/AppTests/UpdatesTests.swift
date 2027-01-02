import XCTest
import Foundation
import struct CounterpartKit.Project
#if canImport(ControlKit)
import ControlKit
#endif

private func project(_ fields: [String: Any]) -> Project {
    var json: [String: Any] = ["id": "0b6f0f43-7c35-4b8a-9a3c-8f0b4c4b2a11", "createdAtMs": 1, "updatedAtMs": 1,
                               "state": "new", "photos": [], "passes": [], "directory": "/tmp/object"]
    json.merge(fields) { $1 }
    return try! JSONDecoder().decode(Project.self, from: JSONSerialization.data(withJSONObject: json))
}
private let readyFields: [String: Any] = [
    "scan": "scan.usdz", "state": "ready",
    "passes": [["startedAtMs": 1, "endedAtMs": 2, "status": "done"]],
    "current": ["model": "current/model.stl", "renders": ["current/renders/front.png"], "sizeMm": [48.2, 50.4, 53.6]],
]
private func ready(_ fields: [String: Any] = [:]) -> Project { project(readyFields.merging(fields) { $1 }) }

/// #828: an update installs (stopping the companion agent) only when that cuts nothing short.
final class UpdateGateTests: XCTestCase {
    func testAConfirmedProjectlessOperationNeverTimesOutIntoAnInstall() {
        var waiter = UpdateGate.Waiter()
        let start = Date()
        XCTAssertEqual(waiter.next(.failure(CompanionWorkInProgress()), now: start), .wait)
        XCTAssertEqual(waiter.next(.failure(CompanionWorkInProgress()), now: start.addingTimeInterval(900)), .wait)
        XCTAssertEqual(waiter.next(.success([])), .install)
    }

    func testAnIdleCompanionLetsTheUpdateInstall() {
        XCTAssertEqual(UpdateGate.decide(.success([])), .install)
        XCTAssertEqual(UpdateGate.decide(.success([ready(), ready(["state": "printed"]), ready(["state": "needs-closeup", "question": ["closeup": "the underside"]])])), .install)
        XCTAssertEqual(UpdateGate.decide(.success([project([:])])), .install, "a phone's draft with nothing sent isn't work in progress")
    }

    func testARunningPassHoldsTheInstall() {
        let touchingUp = project(["scan": "scan.usdz", "state": "touching-up"])
        XCTAssertTrue(UpdateGate.interrupts(touchingUp))
        XCTAssertEqual(UpdateGate.decide(.success([ready(), touchingUp])), .wait)
        XCTAssertEqual(UpdateGate.decide(.success([project(["scan": "scan.usdz", "state": "touching-up", "progress": "Smoothing the base"])])), .wait)
    }

    func testAPrintBeingSentHoldsTheInstallButAPrintOnThePrinterDoesNot() {
        let sending = ready(["state": "printing", "print": ["bundleId": "b", "printId": "p1", "destination": ["id": "p", "name": "P1S"]]])
        XCTAssertTrue(UpdateGate.interrupts(sending), "sliced and sent by the companion: stopping it would lose the print")
        let confirming = ready(["state": "printing", "print": ["bundleId": "b", "destination": ["id": "p", "name": "P1S"]],
                                "printConfirmation": ["id": "q", "message": "Check.", "expiresAtMs": 2000, "fields": [], "supported": true]])
        XCTAssertTrue(UpdateGate.interrupts(confirming), "the companion holds the printer's question")
        let printing = ready(["state": "printing", "print": ["bundleId": "b", "printId": "p1", "destination": ["id": "p", "name": "P1S"],
                              "monitor": ["phase": "watching"],
                              "live": ["source": "counterpart", "observedAt": "2026-11-01T10:00:00Z", "state": "printing",
                                       "job": ["name": "mic", "progress": 61.4, "remainingSec": 1500], "problems": []]]])
        XCTAssertFalse(UpdateGate.interrupts(printing), "the printer prints on; the monitor resumes after a restart")
        XCTAssertEqual(UpdateGate.decide(.success([printing])), .install)
    }

    func testFilesArrivingFromThePhoneHoldTheInstall() {
        XCTAssertEqual(UpdateGate.decide(.success([project(["progress": "Receiving 3 of 12 photos"])])), .wait)
    }

    func testACompanionThatIsntThereHasNothingToProtect() {
        var waiter = UpdateGate.Waiter()
        XCTAssertEqual(waiter.next(.failure(ControlClientError.unavailable)), .install)
        XCTAssertEqual(waiter.next(.failure(ControlClientError.invalidEndpoint)), .install)
        // #850: beta 6's companion with no printer refuses objects.list as `unavailable`: it has no projects to protect.
        XCTAssertEqual(waiter.next(.failure(ControlRemoteError(code: "unavailable", message: "That isn’t available on your Mac right now."))), .install)
    }

    /// Review F5: a companion that answers badly, busy or not in time may be working, so it holds the install, but
    /// for 10 minutes of wall-clock time at most, however long each ask takes.
    func testACompanionThatAnswersBadlyHoldsTheInstallForTenMinutesAtMost() {
        let start = Date(timeIntervalSince1970: 1_794_700_800)
        let unanswered: [Error] = [ControlClientError.timedOut, ControlClientError.invalidResponse,
                                   ControlRemoteError(code: "busy", message: "Your Mac is answering too many requests at once.")]
        for error in unanswered {
            var waiter = UpdateGate.Waiter()
            XCTAssertEqual(waiter.next(.failure(error), now: start), .wait, "\(error): it answered, or may still")
            XCTAssertEqual(waiter.next(.failure(error), now: start.addingTimeInterval(9 * 60 + 59)), .wait, "\(error)")
            XCTAssertEqual(waiter.next(.failure(error), now: start.addingTimeInterval(10 * 60)), .install, "\(error): never held off for good")
        }
        // 24 asks of 25 s each (a 10 s timeout, then 15 s asleep) is 10 minutes, not 40 asks.
        var waiter = UpdateGate.Waiter()
        var now = start
        for _ in 0..<24 { XCTAssertEqual(waiter.next(.failure(ControlClientError.timedOut), now: now), .wait); now += 25 }
        XCTAssertEqual(waiter.next(.failure(ControlClientError.timedOut), now: now), .install)
    }

    func testAnAnswerRestartsTheClock() {
        let start = Date(timeIntervalSince1970: 1_794_700_800)
        var waiter = UpdateGate.Waiter()
        XCTAssertEqual(waiter.next(.failure(ControlClientError.timedOut), now: start), .wait)
        let working = project(["scan": "scan.usdz", "state": "touching-up"])
        XCTAssertEqual(waiter.next(.success([working]), now: start.addingTimeInterval(300)), .wait)
        XCTAssertEqual(waiter.next(.failure(ControlClientError.timedOut), now: start.addingTimeInterval(9 * 60)), .wait,
                       "a real answer in between: the 10 minutes count from the next unanswered ask")
        XCTAssertEqual(waiter.next(.failure(ControlClientError.timedOut), now: start.addingTimeInterval(19 * 60)), .install)
        XCTAssertEqual(UpdateGate.Waiter.limit, 600)
    }
}

/// #828: whether a quit would install an update (Sparkle's installer waits for the app to quit), from Sparkle's callbacks.
final class UpdateStagingTests: XCTestCase {
    func testAnUpdateWaitsToInstallOnQuitOnceItsInstallerStarted() {
        var staging = UpdateGate.Staging()
        XCTAssertFalse(staging.staged)
        staging.apply(.choice(skip: false, installerStarted: false))
        XCTAssertFalse(staging.staged, "downloaded, installer not started: nothing installs on quit")
        staging.apply(.extracted)
        XCTAssertTrue(staging.staged)
        staging.apply(.choice(skip: true, installerStarted: true))
        XCTAssertFalse(staging.staged, "Skip cancels an install that began")
        staging.apply(.choice(skip: false, installerStarted: true))
        XCTAssertTrue(staging.staged, "a dismissed Ready to Install still installs on quit")
    }

    /// Review F6: an aborted update installs nothing, so the next quit must leave the agent alone.
    func testAnAbortedUpdateIsNoLongerWaiting() {
        var staging = UpdateGate.Staging()
        staging.apply(.installing)
        staging.apply(.aborted(noUpdateFound: true))
        XCTAssertTrue(staging.staged, "a check finding nothing says nothing about the update already waiting")
        staging.apply(.aborted(noUpdateFound: false))
        XCTAssertFalse(staging.staged)
    }
}

/// #828, review R1/R2: quitting with an update waiting, its effects faked.
@MainActor final class UpdateQuitTests: XCTestCase {
    final class Fake {
        var decision = UpdateGate.Decision.install
        var unregister = UpdateQuit.Unregister.done
        var asks = 0, terminations = 0, windows = 0, closes = 0
        var recorded: [String] = []
        var cancel: (() -> Void)?
        var idle: CheckedContinuation<Void, Never>?
        var idleAtOnce = true
    }
    private func quit(_ fake: Fake) -> UpdateQuit {
        UpdateQuit(effects: .init(
            ask: { fake.asks += 1; return fake.decision },
            unregister: { fake.unregister },
            waitForJobGone: {},
            record: { fake.recorded.append($0) },
            waitUntilIdle: {
                if fake.idleAtOnce { return }
                await withCheckedContinuation { fake.idle = $0 }
            },
            showWaiting: { cancel in fake.windows += 1; fake.cancel = cancel },
            closeWaiting: { fake.closes += 1 },
            terminate: { fake.terminations += 1 }))
    }

    func testAnIdleCompanionIsStoppedAndTheAppQuits() async {
        let fake = Fake()
        let shouldQuit = await quit(fake).shouldTerminate()
        XCTAssertTrue(shouldQuit)
        XCTAssertEqual(fake.recorded, ["stopped"])
        XCTAssertEqual(fake.terminations, 0)
    }

    /// R1: launchd refusing the unregister quits anyway, once, the companion idle; the next launch restarts it.
    func testARefusedUnregisterQuitsOnceWithoutALoop() async {
        let fake = Fake()
        fake.unregister = .refused
        let shouldQuit = await quit(fake).shouldTerminate()
        XCTAssertTrue(shouldQuit, "the companion is idle: quit, never refuse and re-quit")
        XCTAssertEqual(fake.recorded, ["outdated"], "the next launch restarts the agent from the new app")
        XCTAssertEqual(fake.terminations, 0, "no quit of its own")
        XCTAssertEqual(fake.windows, 0)
    }

    /// F1, R1: a busy quit is refused once and quits by itself once idle; that quit doesn't ask again (no loop).
    func testABusyQuitIsRefusedThenQuitsOnceWhenIdle() async {
        let fake = Fake()
        fake.decision = .wait
        let quit = quit(fake)
        let first = await quit.shouldTerminate()
        XCTAssertFalse(first)
        XCTAssertEqual(fake.windows, 1)
        await quit.lastAutoQuit?.value
        XCTAssertEqual(fake.terminations, 1, "quits by itself once the work is done")
        let second = await quit.shouldTerminate()
        XCTAssertTrue(second, "its own quit isn't asked about again")
        XCTAssertEqual(fake.asks, 1)
        XCTAssertEqual(fake.terminations, 1)
    }

    /// R2: Don't Quit calls off the pending quit; a second refusal closes the first window before showing one.
    func testDontQuitCallsOffThePendingQuit() async {
        let fake = Fake()
        fake.decision = .wait
        fake.idleAtOnce = false
        let quit = quit(fake)
        _ = await quit.shouldTerminate()
        _ = await quit.shouldTerminate()
        XCTAssertEqual(fake.windows, 2)
        XCTAssertGreaterThanOrEqual(fake.closes, 1, "the old window goes before a new one")
        // The auto-quit is waiting for the companion before it is called off.
        for _ in 0..<1000 where fake.idle == nil { await Task.yield() }
        XCTAssertNotNil(fake.idle)
        fake.cancel?()
        fake.idle?.resume()
        await quit.lastAutoQuit?.value
        XCTAssertEqual(fake.terminations, 0, "called off")
    }
}

/// #850: a companion left running by an app replaced by hand is restarted at launch, unless it is working.
@MainActor final class CompanionBuildCheckTests: XCTestCase {
    static let ours = "/Applications/Counterpart.app/Contents/Resources/Payload"
    final class Fake {
        /// What status.get answers, in order; the last repeats. A nil build: no `appBuild` (every companion before #850).
        var answers: [Result<CompanionBuildCheck.Reported, Error>] = [.success(.init(build: nil, payload: nil))]
        var decision = UpdateGate.Decision.install
        /// Successive gate answers, when a test needs them to change; the last repeats.
        var decisions: [UpdateGate.Decision] = []
        func nextDecision() -> UpdateGate.Decision { decisions.isEmpty ? decision : decisions.count > 1 ? decisions.removeFirst() : decisions[0] }
        var events: [String] = [], said: [String] = [], notes: [String] = []
        var pauses = 0
        /// What launchctl says for each restart; nil: it worked.
        var kickstart: String? = nil, terminate: String? = nil, reregister: String? = nil
        var restarts: Int { events.filter { $0.hasPrefix("restart") }.count }
        func next() -> Result<CompanionBuildCheck.Reported, Error> { answers.count > 1 ? answers.removeFirst() : answers[0] }
        /// What the LaunchAgent's process looks like, in order; the last repeats. nil: launchd runs none.
        var agents: [CompanionBuildCheck.Agent?] = [nil]
        func nextAgent() -> CompanionBuildCheck.Agent? { agents.count > 1 ? agents.removeFirst() : agents[0] }
        /// What launchd's SMAppService registration looks like, in order; the last repeats.
        var registrations: [CompanionBuildCheck.Registration?] = [nil]
        func nextRegistration() -> CompanionBuildCheck.Registration? { registrations.count > 1 ? registrations.removeFirst() : registrations[0] }
    }
    /// This app's bundle was put on disk at `installed` (its ctime).
    static let installed = Date(timeIntervalSince1970: 1_794_700_800)
    static let exe = "/Applications/Counterpart.app/Contents/MacOS/Counterpart"
    /// beta 6's agent: started before the replace, running the replaced (now gone) file at this bundle's path.
    static let staleAgent = CompanionBuildCheck.Agent(pid: 757, started: installed.addingTimeInterval(-60), executable: exe, executableExists: false)
    /// The agent launchd started after the replace (or this build's own).
    static let newAgent = CompanionBuildCheck.Agent(pid: 1239, started: installed.addingTimeInterval(300), executable: exe, executableExists: true)
    static let refused = ControlRemoteError(code: "unavailable", message: "That isn’t available on your Mac right now.")
    private static func running(_ build: String?, _ payload: String? = ours) -> Result<CompanionBuildCheck.Reported, Error> {
        .success(.init(build: build, payload: payload))
    }
    private func check(_ fake: Fake) -> CompanionBuildCheck {
        CompanionBuildCheck(appBuild: "202611151700", appPayload: Self.ours, appBundle: "/Applications/Counterpart.app",
                            installedAt: Self.installed, effects: .init(
            status: { fake.events.append("status"); return fake.next() },
            agent: { fake.nextAgent() },
            registration: { fake.nextRegistration() },
            ask: { fake.nextDecision() },
            waitUntilIdle: { fake.events.append("wait") },
            restart: { method in
                fake.events.append("restart \(method)")
                switch method {
                case .kickstart: return fake.kickstart
                case .terminate: return fake.terminate
                case .reregister: return fake.reregister
                }
            },
            pause: { fake.pauses += 1 },
            say: { fake.said.append($0) },
            note: { fake.notes.append($0) }))
    }

    func testACompanionWithoutABuildIsRestartedAndComesBackCurrent() async {
        let fake = Fake()
        fake.answers = [Self.running(nil, nil), Self.running("202611151700")]
        let outcome = await check(fake).run()
        XCTAssertEqual(outcome, .restarted)
        XCTAssertEqual(fake.restarts, 1)
        XCTAssertEqual(fake.said, [])
    }

    func testAStaleBuildIsRestarted() async {
        let fake = Fake()
        fake.answers = [Self.running("202611061933"), .failure(ControlClientError.unavailable), Self.running("202611151700")]
        let outcome = await check(fake).run()
        XCTAssertEqual(outcome, .restarted, "it waits for the restarted companion to answer")
        XCTAssertEqual(fake.restarts, 1)
    }

    func testTheCurrentBuildIsLeftAlone() async {
        let fake = Fake()
        fake.answers = [Self.running("202611151700")]
        let outcome = await check(fake).run()
        XCTAssertEqual(outcome, .current)
        XCTAssertEqual(fake.restarts, 0)
    }

    /// Review F5: the wait comes before the restart, never after.
    func testABusyCompanionIsRestartedOnlyOnceIdle() async {
        let fake = Fake()
        fake.answers = [Self.running("202611061933"), Self.running("202611151700")]
        fake.decision = .wait
        let outcome = await check(fake).run()
        XCTAssertEqual(fake.events.filter { $0 != "status" }, ["wait", "restart kickstart"], "waits (saying so) for the pass or print first")
        XCTAssertEqual(outcome, .restarted)
    }

    /// Review F3: about two minutes for a restarted companion to answer under load, then it is said plainly.
    func testACompanionThatDoesntComeBackIsSaidPlainly() async {
        let fake = Fake()
        fake.answers = [Self.running("202611061933"), .failure(ControlClientError.unavailable)]
        let outcome = await check(fake).run()
        XCTAssertEqual(outcome, .didNotComeBack)
        XCTAssertEqual(fake.said, [CompanionBuildCheck.didNotComeBack])
        XCTAssertGreaterThanOrEqual(Double(fake.pauses) * CompanionBuildCheck.pauseSeconds, 120)
        let stillOld = Fake()
        stillOld.answers = [Self.running("202611061933")]
        let again = await check(stillOld).run()
        XCTAssertEqual(again, .didNotComeBack, "restarted but still the old build")
    }

    /// Review F2: one slow first answer is asked again before it is left alone.
    func testTheFirstAskIsTriedTwice() async {
        let fake = Fake()
        fake.answers = [.failure(ControlClientError.timedOut), Self.running(nil, nil), Self.running("202611151700")]
        let outcome = await check(fake).run()
        XCTAssertEqual(outcome, .restarted)
        let silent = Fake()
        silent.answers = [.failure(ControlClientError.unavailable)]
        let left = await check(silent).run()
        XCTAssertEqual(left, .notRunning)
        XCTAssertEqual(silent.events, ["status", "status"], "two tries, then the usual start deals with it")
        XCTAssertEqual(silent.restarts, 0)
    }

    /// #850, the cause on the clones: beta 6's companion answers the first status.get calls after the new app opens with a
    /// refusal (`unavailable`, from its auth store, while the app mints a pairing code). That is a companion answering, not
    /// none: it is asked for longer, and one that keeps refusing is taken as a build from before #850 and restarted.
    func testACompanionRefusingStatusIsStillRestarted() async {
        let refused = ControlRemoteError(code: "unavailable", message: "That isn’t available on your Mac right now.")
        let fake = Fake()
        fake.answers = [.failure(refused), .failure(refused), .failure(refused), Self.running(nil, nil), Self.running("202611151700")]
        let outcome = await check(fake).run()
        XCTAssertEqual(outcome, .restarted, "refused three times, then answered: restarted")
        let stubborn = Fake()
        stubborn.answers = Array(repeating: .failure(refused), count: CompanionBuildCheck.refusedAttempts) + [Self.running("202611151700")]
        stubborn.agents = [Self.staleAgent]
        let restarted = await check(stubborn).run()
        XCTAssertEqual(restarted, .restarted, "never answers status.get, and its process predates this app: restarted")
        XCTAssertEqual(stubborn.restarts, 1)
        XCTAssertTrue(stubborn.notes.contains { $0.contains("before this app's bundle ctime") }, stubborn.notes.joined(separator: "\n"))
    }

    /// Review of #854, F1a: before a fallback SIGTERM the gate is asked again; work that started since waits.
    func testTheGateIsAskedAgainBeforeASIGTERM() async {
        let fake = Fake()
        fake.kickstart = "exit 1: Operation not permitted"
        fake.decisions = [.install, .wait]
        fake.answers = [Self.running(nil, nil), Self.running(nil, nil), Self.running(nil, nil), Self.running("202611151700")]
        _ = await check(fake).run()
        XCTAssertEqual(fake.events.filter { $0 != "status" }, ["restart kickstart", "wait", "restart terminate"])
    }

    /// Review of #854, F1b: a new companion still starting after a good kickstart (no answer yet) is never sent SIGTERM.
    func testNoSIGTERMOnAFailureAnswerAfterAGoodKickstart() async {
        let fake = Fake()
        fake.answers = [Self.running(nil, nil)] + Array(repeating: .failure(ControlClientError.unavailable), count: CompanionBuildCheck.kickstartAttempts + 5)
            + [Self.running("202611151700")]
        fake.agents = [Self.staleAgent, Self.newAgent]
        let outcome = await check(fake).run()
        XCTAssertEqual(outcome, .restarted)
        XCTAssertEqual(fake.events.filter { $0 != "status" }, ["restart kickstart"], "only the kickstart")
    }

    /// Review of #854, F3: a refusing companion run by another installed copy is named, never restarted.
    func testARefusingCompanionFromAnotherCopyIsNotRestarted() async {
        let fake = Fake()
        fake.answers = [.failure(Self.refused)]
        let theirs = NSHomeDirectory() + "/Applications/Counterpart.app/Contents/MacOS/Counterpart"
        fake.agents = [.init(pid: 900, started: Self.installed.addingTimeInterval(-3600), executable: theirs, executableExists: true)]
        let outcome = await check(fake).run()
        XCTAssertEqual(outcome, .otherCopy)
        XCTAssertEqual(fake.restarts, 0)
        XCTAssertEqual(fake.said, ["Another copy of Counterpart, in ~/Applications, runs in the background. Open that one, or remove the extra copy."])
    }

    /// Re-check of #854, R1: another copy's companion from before #850 that answers (no build, no payload) is named, never
    /// restarted: its executable is another installed copy's, whatever appBuild says.
    func testAnAnsweringCompanionFromAnotherCopyIsNotRestarted() async {
        let fake = Fake()
        fake.answers = [Self.running(nil, nil)]
        let theirs = NSHomeDirectory() + "/Applications/Counterpart.app/Contents/MacOS/Counterpart"
        fake.agents = [.init(pid: 900, started: Self.installed.addingTimeInterval(-3600), executable: theirs, executableExists: true)]
        let outcome = await check(fake).run()
        XCTAssertEqual(outcome, .otherCopy)
        XCTAssertEqual(fake.restarts, 0)
        XCTAssertEqual(fake.said, ["Another copy of Counterpart, in ~/Applications, runs in the background. Open that one, or remove the extra copy."])
    }

    /// Review of #854, F2: a refusal alone is no evidence. A current companion refusing under load (its process started after
    /// this app was put on disk), or one that is busy or slow, is left alone.
    func testARefusalAloneIsNoEvidence() async {
        let loaded = Fake()
        loaded.answers = [.failure(Self.refused)]
        loaded.agents = [Self.newAgent]
        let left = await check(loaded).run()
        XCTAssertEqual(left, .notRunning)
        XCTAssertEqual(loaded.restarts, 0)
        let busy = Fake()
        busy.answers = [.failure(ControlRemoteError(code: "busy", message: "Your Mac is answering too many requests at once."))]
        busy.agents = [Self.newAgent]
        let busyOutcome = await check(busy).run()
        XCTAssertEqual(busyOutcome, .notRunning)
        XCTAssertEqual(busy.events, ["status", "status"], "busy ends after two asks, like no answer")
        let elsewhere = Fake()
        elsewhere.answers = [.failure(Self.refused)]
        elsewhere.agents = [.init(pid: 757, started: Self.installed.addingTimeInterval(-60), executable: nil, executableExists: false)]
        let unknown = await check(elsewhere).run()
        XCTAssertEqual(unknown, .notRunning, "older, but not known to run from this bundle's path: left alone")
    }

    /// The replaced copy may have been moved to the Trash: still this app's old copy, so a stale refusing one restarts.
    func testAStaleProcessFromTheReplacedCopyInTheTrashIsRestarted() async {
        let fake = Fake()
        fake.answers = [.failure(Self.refused)] + Array(repeating: .failure(Self.refused), count: CompanionBuildCheck.refusedAttempts) + [Self.running("202611151700")]
        fake.agents = [.init(pid: 757, started: Self.installed.addingTimeInterval(-60), executable: NSHomeDirectory() + "/.Trash/Counterpart.app/Contents/MacOS/Counterpart", executableExists: true)]
        let outcome = await check(fake).run()
        XCTAssertEqual(outcome, .restarted)
    }

    /// The regression watcher's trap: the bundle keeps the build's modification time (ditto, Archive Utility, Finder), the
    /// old companion was restarted after that build time but before the install. Only ctime says it was installed later.
    func testInstalledAtIsTheCtimeNotThePreservedModificationTime() throws {
        let fm = FileManager.default
        let bundle = fm.temporaryDirectory.appendingPathComponent("ctime-\(UUID().uuidString)/Counterpart.app")
        defer { try? fm.removeItem(at: bundle.deletingLastPathComponent()) }
        try fm.createDirectory(at: bundle.appendingPathComponent("Contents/MacOS"), withIntermediateDirectories: true)
        let plist = bundle.appendingPathComponent("Contents/Info.plist"), exe = bundle.appendingPathComponent("Contents/MacOS/Counterpart")
        try Data("<plist/>".utf8).write(to: plist); try Data("x".utf8).write(to: exe)
        let built = Date().addingTimeInterval(-7200)
        for file in [plist, exe] { try fm.setAttributes([.modificationDate: built, .creationDate: built], ofItemAtPath: file.path) }
        let installed = try XCTUnwrap(CompanionBuildCheck.installedAt(bundle: bundle.path, executable: exe.path))
        XCTAssertGreaterThan(installed, Date().addingTimeInterval(-60), "ctime is now, whatever the kept modification time says")
        // The old companion was restarted after the build but before this install: stale by ctime, not by mtime.
        let restartedAfterBuild = built.addingTimeInterval(1800)
        XCTAssertLessThan(restartedAfterBuild, installed)
        XCTAssertGreaterThan(restartedAfterBuild, built)
    }

    /// #850, clean-Mac re-verify of B: launchctl refusing kickstart ends the agent instead; launchd's KeepAlive starts it
    /// again from the bundle on disk (what ending it by hand did on the clones).
    func testAKickstartThatFailsEndsTheAgentInstead() async {
        let fake = Fake()
        fake.kickstart = "exit 1: Operation not permitted"
        fake.answers = [Self.running(nil, nil), Self.running(nil, nil), Self.running(nil, nil), Self.running("202611151700")]
        let outcome = await check(fake).run()
        XCTAssertEqual(outcome, .restarted)
        XCTAssertEqual(fake.events.filter { $0 != "status" }, ["restart kickstart", "restart terminate"])
        XCTAssertTrue(fake.notes.contains("restart kickstart: failed: exit 1: Operation not permitted"), fake.notes.joined(separator: "\n"))
    }

    /// A kickstart that "works" but leaves the old build answering: after a while the agent is ended instead.
    func testAKickstartThatChangesNothingEndsTheAgentInstead() async {
        let fake = Fake()
        // Still the old build answering at the tenth ask and just before the SIGTERM.
        var answers = [Self.running(nil, nil)]
        answers += Array(repeating: Self.running(nil, nil), count: CompanionBuildCheck.kickstartAttempts + 2)
        answers.append(Self.running("202611151700"))
        fake.answers = answers
        let outcome = await check(fake).run()
        XCTAssertEqual(outcome, .restarted)
        XCTAssertEqual(fake.events.filter { $0 != "status" }, ["restart kickstart", "restart terminate"])
    }

    /// #850: every decision is in the log, so the next failure explains itself.
    func testEveryDecisionIsLogged() async {
        let fake = Fake()
        fake.answers = [Self.running(nil, nil), Self.running("202611151700")]
        fake.decision = .wait
        _ = await check(fake).run()
        let joined = fake.notes.joined(separator: "\n")
        for expected in ["started: app build 202611151700", "status.get: appBuild=none appPayload=none", "agent: none running",
                         "evidence: it answers with build none, not 202611151700",
                         "update gate: wait", "busy: waiting", "idle", "restart kickstart: ok", "result: restarted"] {
            XCTAssertTrue(joined.contains(expected), "missing \(expected) in:\n\(joined)")
        }
    }

    /// Review F1 (P2): the agent belongs to another installed copy; restarting it would relaunch that copy, not this one.
    func testAnotherInstalledCopysCompanionIsNamedNotRestarted() async {
        let fake = Fake()
        let theirs = NSHomeDirectory() + "/Applications/Counterpart.app/Contents/Resources/Payload"
        fake.answers = [Self.running("202611061933", theirs)]
        let outcome = await check(fake).run()
        XCTAssertEqual(outcome, .otherCopy)
        XCTAssertEqual(fake.restarts, 0)
        XCTAssertEqual(fake.said, ["Another copy of Counterpart, in ~/Applications, runs in the background. Open that one, or remove the extra copy."])
        // Ours, reported through a symlinked or unnormalised path, is still ours.
        let same = Fake()
        same.answers = [Self.running("202611151700", "/Applications/./Counterpart.app/Contents/Resources/Payload/")]
        let current = await check(same).run()
        XCTAssertEqual(current, .current)
    }

    func testParseRegistrationExtractsStaleVersionAndExConfigExitCode() {
        let sample = """
        gui/501/com.scantomake.mac.companion = {
            active count = 0
            state = spawn scheduled
            parent bundle identifier = com.scantomake.mac
            parent bundle version = 202701011648
            last exit code = 78: EX_CONFIG
            resource coalition = {
                ID = 672705
                state = active
                active count = 1
            }
            jetsam coalition = {
                ID = 672706
                state = active
                active count = 1
            }
            job state = spawn failed
            properties = partial import | keepalive | runatload | resolve program | needs LWCR update | has LWCR
        }
        """
        let reg = CompanionBuildCheck.parseRegistration(sample, configured: true)
        XCTAssertTrue(reg.present)
        XCTAssertFalse(reg.active, "nested coalition active count = 1 must not mark the top-level job active")
        XCTAssertEqual(reg.parentBundleVersion, "202701011648")
        XCTAssertEqual(reg.lastExitCode, 78)
        XCTAssertTrue(reg.spawnFailed)
        XCTAssertTrue(reg.needsLWCRUpdate)
        XCTAssertNotNil(reg.reregisterReason(for: "202701011955"))
        XCTAssertNotNil(reg.reregisterReason(for: "202701011648"), "EX_CONFIG 78 with active count 0 triggers re-register even on same build")

        let healthy = CompanionBuildCheck.parseRegistration("""
        gui/501/com.scantomake.mac.companion = {
            active count = 1
            pid = 4242
            parent bundle version = 202701011955
            last exit code = 0
        }
        """)
        XCTAssertTrue(healthy.present)
        XCTAssertTrue(healthy.active)
        XCTAssertFalse(healthy.spawnFailed)
        XCTAssertFalse(healthy.needsLWCRUpdate)
        XCTAssertNil(healthy.reregisterReason(for: "202701011955"))

        let missing = CompanionBuildCheck.parseRegistration(nil, configured: true, requiresApproval: false)
        XCTAssertNotNil(missing.reregisterReason(for: "202701011955"))
        let blocked = CompanionBuildCheck.parseRegistration(nil, configured: true, requiresApproval: true)
        XCTAssertNil(blocked.reregisterReason(for: "202701011955"), "never fights Login Items approval")
    }

    func testExConfigStaleRegistrationWithNoRunningProcessSelfHealsViaReregister() async {
        let fake = Fake()
        fake.answers = [.failure(ControlClientError.unavailable), .failure(ControlClientError.unavailable), Self.running("202611151700")]
        fake.agents = [nil]
        fake.registrations = [.init(present: true, active: false, parentBundleVersion: "202611061933", lastExitCode: 78, configured: true)]
        let outcome = await check(fake).run()
        XCTAssertEqual(outcome, .restarted)
        XCTAssertEqual(fake.events.filter { $0 != "status" }, ["restart reregister"])
        XCTAssertEqual(fake.said, [])
    }

    func testUnregisteredAgentOnConfiguredMacSelfHealsViaReregister() async {
        let fake = Fake()
        fake.answers = [.failure(ControlClientError.unavailable), .failure(ControlClientError.unavailable), Self.running("202611151700")]
        fake.agents = [nil]
        fake.registrations = [.init(present: false, active: false, parentBundleVersion: nil, lastExitCode: nil, configured: true)]
        let outcome = await check(fake).run()
        XCTAssertEqual(outcome, .restarted)
        XCTAssertEqual(fake.events.filter { $0 != "status" }, ["restart reregister"])
    }

    func testRunningOldBuildWithStaleParentBundleVersionUsesReregisterDirectlyAfterIdle() async {
        let fake = Fake()
        fake.answers = [Self.running("202611061933"), Self.running("202611151700")]
        fake.decision = .wait
        fake.registrations = [.init(present: true, active: true, parentBundleVersion: "202611061933", lastExitCode: 0, configured: true)]
        let outcome = await check(fake).run()
        XCTAssertEqual(outcome, .restarted)
        XCTAssertEqual(fake.events.filter { $0 != "status" }, ["wait", "restart reregister"])
    }

    func testKickstartTriggeringExConfigMidRestartRecoversViaReregister() async {
        let fake = Fake()
        fake.answers = [Self.running("202611061933"),
                        .failure(ControlClientError.unavailable),
                        .failure(ControlClientError.unavailable),
                        .failure(ControlClientError.unavailable),
                        Self.running("202611151700")]
        fake.registrations = [
            .init(present: true, active: true, parentBundleVersion: "202611151700", lastExitCode: 0, configured: true),
            .init(present: true, active: false, parentBundleVersion: "202611151700", lastExitCode: 78, configured: true),
        ]
        let outcome = await check(fake).run()
        XCTAssertEqual(outcome, .restarted)
        XCTAssertEqual(fake.events.filter { $0 != "status" }, ["restart kickstart", "restart reregister"])
    }
}

/// #829: a copy run from App Translocation is recognised, and only that one.
final class TranslocationTests: XCTestCase {
    func testATranslocatedCopyIsDetected() {
        XCTAssertTrue(Translocation.isTranslocated(URL(fileURLWithPath: "/private/var/folders/x8/abc123/T/AppTranslocation/4F2E1C3A-0000-4000-8000-000000000001/d/Counterpart.app")))
        XCTAssertFalse(Translocation.isTranslocated(URL(fileURLWithPath: "/Applications/Counterpart.app")))
        XCTAssertFalse(Translocation.isTranslocated(URL(fileURLWithPath: NSHomeDirectory() + "/Applications/Counterpart.app")))
        XCTAssertFalse(Translocation.isTranslocated(URL(fileURLWithPath: NSHomeDirectory() + "/Downloads/Counterpart.app")))
        XCTAssertNil(Translocation.originalURL(of: URL(fileURLWithPath: "/Applications/Counterpart.app")), "only a translocated copy has an original elsewhere")
        XCTAssertEqual(Translocation.sentence, "Move Counterpart to Applications, then open it again.")
    }
}

/// #829: Export Diagnostics' ZIP has no AppleDouble files and its folder is named by date.
final class DiagnosticsZipTests: XCTestCase {
    private func entries(_ zip: URL) throws -> [String] {
        let list = Process()
        let out = Pipe()
        list.executableURL = URL(fileURLWithPath: "/usr/bin/zipinfo")
        list.arguments = ["-1", zip.path]
        list.standardOutput = out
        try list.run()
        let data = out.fileHandleForReading.readDataToEndOfFile()
        list.waitUntilExit()
        XCTAssertEqual(list.terminationStatus, 0)
        return String(decoding: data, as: UTF8.self).split(separator: "\n").map(String.init)
    }

    func testFilesWithExtendedAttributesZipWithoutAppleDoubleEntries() throws {
        let fm = FileManager.default
        let parent = fm.temporaryDirectory.appendingPathComponent("diag-xattr-\(UUID().uuidString)")
        defer { try? fm.removeItem(at: parent) }
        let folder = parent.appendingPathComponent(Diagnostics.folderName(Date(timeIntervalSince1970: 1_794_700_800)))
        try fm.createDirectory(at: folder.appendingPathComponent("logs"), withIntermediateDirectories: true)
        let log = folder.appendingPathComponent("logs/companion.log")
        try "hello\n".write(to: log, atomically: true, encoding: .utf8)
        // What a downloaded app's own files carry (the clean-Mac run's ZIP had `._` twins of them).
        for (url, name) in [(log, "com.apple.quarantine"), (folder.appendingPathComponent("logs"), "com.example.counterpart-test")] {
            let value = Array("0083;00000000;Safari;".utf8)
            XCTAssertEqual(setxattr(url.path, name, value, value.count, 0, 0), 0, "fixture xattr \(name)")
        }
        let zip = parent.appendingPathComponent("out.zip")
        XCTAssertTrue(try Diagnostics.zip(folder, to: zip))
        let names = try entries(zip)
        XCTAssertTrue(names.contains("Counterpart Diagnostics 2026-11-15/logs/companion.log"), names.joined(separator: "\n"))
        XCTAssertFalse(names.contains { $0.hasPrefix("__MACOSX") || $0.split(separator: "/").contains { $0.hasPrefix("._") } }, names.joined(separator: "\n"))
    }

    func testTheExportsFolderIsNamedByDate() async throws {
        let fm = FileManager.default
        let state = fm.temporaryDirectory.appendingPathComponent("diag-state-\(UUID().uuidString)")
        try fm.createDirectory(at: state.appendingPathComponent("logs"), withIntermediateDirectories: true)
        defer { try? fm.removeItem(at: state) }
        try "start\n".write(to: state.appendingPathComponent("logs/companion.log"), atomically: true, encoding: .utf8)
        let zip = fm.temporaryDirectory.appendingPathComponent("diag-\(UUID().uuidString).zip")
        defer { try? fm.removeItem(at: zip) }
        let ok = await Diagnostics.export(state: state, to: zip, now: Date(timeIntervalSince1970: 1_794_700_800)) { CompanionDiagnostics(files: [], notes: []) }
        XCTAssertTrue(ok)
        let names = try entries(zip)
        XCTAssertEqual(Set(names.map { String($0.split(separator: "/")[0]) }), ["Counterpart Diagnostics 2026-11-15"], names.joined(separator: "\n"))
        XCTAssertTrue(names.contains("Counterpart Diagnostics 2026-11-15/about.txt"))
        XCTAssertFalse(names.contains { $0.contains("._") })
    }
}
