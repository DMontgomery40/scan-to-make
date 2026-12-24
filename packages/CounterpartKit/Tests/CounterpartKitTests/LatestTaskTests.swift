#if canImport(SwiftUI)
import XCTest
@testable import CounterpartKit

/// `latestTask` keeps `.task(id:)`'s rules: one run at a time, nothing off screen, and a fresh start on coming back.
@MainActor final class LatestTaskTests: XCTestCase {
    private var log: [String] = []

    private func work(_ name: String) -> @MainActor () async -> Void {
        { self.log.append(name); try? await Task.sleep(for: .seconds(30)); self.log.append("\(name) \(Task.isCancelled ? "cancelled" : "finished")") }
    }
    private func settle() async throws { try await Task.sleep(for: .milliseconds(50)) }

    func testANewIdReplacesTheRunBeforeItAndTheSameIdNeverStartsTwice() async throws {
        let run = LatestRun<String>()
        run.appear("a", work("a")); try await settle()
        run.changed(to: "a", work("a again")); try await settle()
        XCTAssertEqual(log, ["a"])
        run.changed(to: "b", work("b")); try await settle()
        XCTAssertEqual(log.sorted(), ["a", "a cancelled", "b"])
        run.stop(); try await settle()
        XCTAssertEqual(log.last, "b cancelled")
    }

    func testARunReplacedBeforeItStartsDoesNothing() async throws {
        let run = LatestRun<String>()
        run.appear("a", work("a")); run.changed(to: "b", work("b")); run.changed(to: "c", work("c")); try await settle()
        XCTAssertEqual(log, ["c"], "several changes in one turn run the last one")
        run.stop()
    }

    func testNothingRunsOffScreenAndComingBackStartsAgain() async throws {
        let run = LatestRun<String>()
        run.changed(to: "a", work("a")); try await settle()
        XCTAssertEqual(log, [], "not on screen yet")
        run.appear("a", work("a")); try await settle()
        run.stop(); try await settle()
        run.changed(to: "b", work("b")); try await settle()
        XCTAssertEqual(log, ["a", "a cancelled"], "gone from the screen")
        run.appear("b", work("b")); try await settle()
        XCTAssertEqual(log.last, "b")
        run.stop()
    }
}
#endif
