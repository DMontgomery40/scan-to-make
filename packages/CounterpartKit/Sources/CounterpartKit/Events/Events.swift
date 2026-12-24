import Foundation
import os

/// One user-visible change (PRD §8.7, docs/protocols/events.md). The companion writes every event's words,
/// so the phone, the Mac, the Lock Screen and the menu bar say the same thing. Show `title` and `body` as is.
public struct CounterpartEvent: Codable, Equatable, Identifiable, Sendable {
    public enum Notify: String, Codable, Sendable {
        case none, passive, active, timeSensitive
        public init(from decoder: Decoder) throws {
            self = Notify(rawValue: try decoder.singleValueContainer().decode(String.self)) ?? .none
        }
    }
    /// The event's facts. Every field is optional, and one that doesn't decode is left out.
    public struct Payload: Codable, Equatable, Sendable {
        public var progress: Double?
        public var remainingSec: Double?
        public var endsAt: String?
        public var layer: Int?
        public var totalLayers: Int?
        public var state: String?
        public var stage: String?
        public var problems: [Problem]?
        public var estimateSec: Double?
        public var grams: Double?
        public var askId: String?
        public var confirmationId: String?
        public var expiresAt: String?
        /// `mcp.update.*` (PRD §8.10): which printer MCP, from and to which version, and its install log.
        public var mcpId: String?
        public var fromVersion: String?
        public var toVersion: String?
        public var log: String?
        /// `settings.changed`: which settings.
        public var keys: [String]?

        private enum CodingKeys: String, CodingKey {
            case progress, remainingSec, endsAt, layer, totalLayers, state, stage, problems, estimateSec, grams, askId, confirmationId, expiresAt
            case mcpId, fromVersion, toVersion, log, keys
        }
        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            func optional<T: Decodable>(_ key: CodingKeys) -> T? { (try? c.decodeIfPresent(T.self, forKey: key)) ?? nil }
            progress = optional(.progress); remainingSec = optional(.remainingSec); endsAt = optional(.endsAt)
            layer = optional(.layer); totalLayers = optional(.totalLayers); state = optional(.state); stage = optional(.stage)
            problems = optional(.problems); estimateSec = optional(.estimateSec); grams = optional(.grams); askId = optional(.askId)
            confirmationId = optional(.confirmationId); expiresAt = optional(.expiresAt)
            mcpId = optional(.mcpId); fromVersion = optional(.fromVersion); toVersion = optional(.toVersion); log = optional(.log)
            keys = optional(.keys)
        }
    }
    public struct Problem: Codable, Equatable, Sendable { public var code: String; public var message: String }

    public var v: Int
    public var seq: Int
    public var id: String
    public var at: String
    /// `pass.*`, `print.*` or `mcp.update.*`; an unknown type from a newer Mac is kept as its string.
    public var type: String
    /// Absent on events about the Mac rather than a project (`mcp.update.*`).
    public var projectId: String?
    public var printId: String?
    public var destinationId: String?
    public var printerName: String?
    public var title: String
    public var body: String
    public var notify: Notify
    public var data: Payload?
    /// `prints/<printId>/frames/<eventId>.jpg`, relative to the project.
    public var frame: String?

    /// The default printer changed, here or on another device (#913): the printer list is read again.
    public var changesDefaultPrinter: Bool { type == "settings.changed" && data?.keys?.contains("defaultPrinter") == true }
}

/// One page of the event log (`EventsPage`). An event this version can't read is skipped and logged; it
/// never costs the page.
public struct EventsPage: Codable, Equatable, Sendable {
    public var events: [CounterpartEvent]
    public var next: Int
    public var latest: Int
    /// Older events were pruned, or the log was recreated: reload the projects, then carry on from `next`.
    public var truncated: Bool?
    public var reset: Bool?
    public var needsResync: Bool { truncated == true || reset == true }

    public init(events: [CounterpartEvent], next: Int, latest: Int, truncated: Bool? = nil, reset: Bool? = nil) {
        self.events = events; self.next = next; self.latest = latest; self.truncated = truncated; self.reset = reset
    }

    private enum CodingKeys: String, CodingKey { case events, next, latest, truncated, reset }
    private struct Lossy: Decodable {
        var event: CounterpartEvent?
        init(from decoder: Decoder) throws {
            do { event = try CounterpartEvent(from: decoder) }
            catch { event = nil; EventsPage.log.notice("Skipped an event this version can't read: \(String(describing: error), privacy: .public)") }
        }
    }
    static let log = Logger(subsystem: "com.scantomake.counterpart", category: "events")

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        events = (try c.decodeIfPresent([Lossy].self, forKey: .events) ?? []).compactMap(\.event)
        next = try c.decode(Int.self, forKey: .next)
        latest = try c.decodeIfPresent(Int.self, forKey: .latest) ?? next
        truncated = try? c.decodeIfPresent(Bool.self, forKey: .truncated)
        reset = try? c.decodeIfPresent(Bool.self, forKey: .reset)
    }
}

/// Where events come from. The LAN long poll today; CloudKit (a later milestone) plugs in beside it.
public protocol EventFeed: Sendable {
    /// Waits up to about 25 s for events after `cursor`.
    func page(after cursor: Int, wait: Int, limit: Int) async throws -> EventsPage
}

/// `GET /v1/events?after=<seq>&wait=25` (PR 3). An older Mac answers `not-supported`; the app then keeps
/// refreshing projects the way it always has.
public struct LongPollEventFeed: EventFeed {
    let client: CompanionClient
    public init(client: CompanionClient) { self.client = client }
    public func page(after cursor: Int, wait: Int, limit: Int) async throws -> EventsPage {
        try await client.request("GET", "/v1/events?after=\(max(0, cursor))&wait=\(min(max(wait, 0), 25))&limit=\(min(max(limit, 0), 500))",
                                 as: EventsPage.self, timeout: 40)
    }
}

/// What following the log gives: an event, or "reload everything" after a gap.
public enum EventUpdate: Equatable, Sendable {
    case event(CounterpartEvent)
    case resync
}

/// Follows an `EventFeed` for as long as the caller's task runs. The first read starts from now (no
/// history); later reads carry on from the cursor. Finishes with `not-supported` from an older Mac, so the
/// caller can fall back to polling, and with a pairing error when the phone has to pair again.
///
/// A long poll is silent for up to 25 s by design, so iOS may flag it as a data stall, and a poll that ends
/// early (cut off, timed out, cancelled underneath us) says nothing about the Mac. When one fails, `healthy`
/// asks the Mac a quick question; if it answers, the poll simply starts again and nothing is reported.
public struct EventStream: Sendable {
    let feed: EventFeed
    let healthy: @Sendable () async -> Bool
    public init(feed: EventFeed, healthy: @escaping @Sendable () async -> Bool = { false }) { self.feed = feed; self.healthy = healthy }

    /// Only request the next page once the reader has consumed this one. There is no producer task to
    /// retain the connection after a screen goes away or queue an unlimited backlog on a slow link.
    public var updates: AsyncThrowingStream<EventUpdate, Error> { stream(projectsOnly: false) }

    /// For a reader that uses project events solely to reload the latest snapshot. One read per changed
    /// project per page is enough. Keep deletions, the relative order and all other events intact.
    public var projectUpdates: AsyncThrowingStream<EventUpdate, Error> { stream(projectsOnly: true) }

    private func stream(projectsOnly: Bool) -> AsyncThrowingStream<EventUpdate, Error> {
        let cursor = Cursor(source: self, projectsOnly: projectsOnly)
        return AsyncThrowingStream(unfolding: { try await cursor.next() })
    }

    private actor Cursor {
        let source: EventStream
        let projectsOnly: Bool
        var position: Int?
        var pending: ArraySlice<EventUpdate> = []
        var failures = 0
        var earlyEnds = 0

        init(source: EventStream, projectsOnly: Bool) {
            self.source = source
            self.projectsOnly = projectsOnly
        }

        func next() async throws -> EventUpdate? {
            while !Task.isCancelled {
                if let update = pending.popFirst() { return update }
                let started = ContinuousClock.now
                do {
                    let page = try await source.feed.page(after: position ?? 0, wait: position == nil ? 0 : 25,
                                                         limit: position == nil ? 0 : 100)
                    guard !Task.isCancelled else { return nil }
                    let before = position
                    position = page.next
                    let resync = failures > 0 || (before != nil && page.needsResync)
                    failures = 0
                    if before != nil {
                        if projectsOnly {
                            var seen = Set<String>()
                            let changes = page.events.reversed().filter { event in
                                guard let project = event.projectId else { return true }
                                return seen.insert(project).inserted
                            }
                            pending = changes.reversed().map(EventUpdate.event)[...]
                        } else {
                            pending = page.events.map(EventUpdate.event)[...]
                        }
                    }
                    if !resync, before == position, pending.isEmpty, started.duration(to: .now) < .seconds(1) {
                        // Some proxies return an empty page immediately instead of holding the long poll.
                        await backOff()
                    } else {
                        earlyEnds = 0
                    }
                    if resync { return .resync }
                } catch let error as CompanionError where error.isUnsupported || error.needsPairing {
                    throw error
                } catch is CancellationError {
                    return nil
                } catch {
                    guard !Task.isCancelled else { return nil }
                    let recovered = await source.healthy()
                    guard !Task.isCancelled else { return nil }
                    let reload = recovered ? failures > 0 : failures == 0
                    failures = recovered ? 0 : failures + 1
                    if started.duration(to: .now) >= .seconds(20) { earlyEnds = 0 }
                    await backOff()
                    if reload && !Task.isCancelled { return .resync }
                }
            }
            return nil
        }

        private func backOff() async {
            let delays = [1, 2, 5, 15, 30]
            let seconds = delays[earlyEnds]
            earlyEnds = min(earlyEnds + 1, delays.count - 1)
            try? await Task.sleep(for: .seconds(seconds))
        }
    }
}
