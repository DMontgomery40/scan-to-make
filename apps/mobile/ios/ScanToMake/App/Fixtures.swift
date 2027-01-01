#if DEBUG
import Foundation
import CounterpartKit

/// Debug builds only, for UI tests and visual screenshot checks:
/// launched with `-CounterpartFixtures <folder>`, the app talks to this canned Mac instead of a real one.
/// The folder holds fixture assets (mic.stl, thumb-mic.png, photo1–4.jpg, bed.jpg, …), which stay
/// out of Git. Release builds don't contain any of this.
enum Fixtures {
    static let mcpCopyState = FixtureMcpCopyState()
    static let ai = FixtureLogin()
    static var folder: URL? {
        guard let path = UserDefaults.standard.string(forKey: "CounterpartFixtures"), !path.isEmpty else { return nil }
        return URL(fileURLWithPath: path, isDirectory: true)
    }
    /// `-CounterpartFixtureKeepsLibrary YES`: the phone's library and its saved project list live in the fixture folder, so
    /// a relaunch with the Mac away finds them (the on-device library's UI tests). Off, both start empty every launch.
    static var keepsLibrary: Bool { UserDefaults.standard.bool(forKey: "CounterpartFixtureKeepsLibrary") }
    /// `-CounterpartFixtureSet empty` shows a Mac with no projects yet.
    static var set: String { UserDefaults.standard.string(forKey: "CounterpartFixtureSet") ?? "all" }
    /// The mic mount's printer: the print sheet's selection, and what `-CounterpartScreen print-noams` starts on.
    nonisolated(unsafe) static var printer = "current"
    /// The canned Mac's default printer, and the printers chosen for projects on this run (#913).
    nonisolated(unsafe) static var defaultPrinter = "current"
    nonisolated(unsafe) static var chosenPrinters: [String: String] = [:]
    nonisolated(unsafe) static var missedFilamentRead = false
    /// The `away-after-list` switch has let its one list through.
    nonisolated(unsafe) static var listedOnce = false
    /// `supported` or `unsupported`: the mic mount is waiting on its printer's own question.
    nonisolated(unsafe) static var confirmation: String?
    /// `-CounterpartScreen confirm-mac-answers`: the Mac answers any printer question.
    nonisolated(unsafe) static var macAnswers = false
    /// `-CounterpartScreen preparing`: the cable clip is on the printer, getting ready (layer 0).
    nonisolated(unsafe) static var preparing = false
    nonisolated(unsafe) static var finished = false
    /// `-CounterpartScreen live-activity`: the mic mount halfway through its print, its Live Activity started the way
    /// a real print starts it, and the halfway notification as the notification service composes it. Its render is
    /// `render-live.png` in the assets folder, if there.
    nonisolated(unsafe) static var liveActivity = false
    /// Statuses set on this run (`PATCH …/settings`), by project id.
    nonisolated(unsafe) static var statuses: [String: String] = [:]
    nonisolated(unsafe) static var titles: [String: String] = [:]
    nonisolated(unsafe) static var projectPreferences: [String: [String: Any]] = [:]
    nonisolated(unsafe) static var selectedPlate = 0
    nonisolated(unsafe) static var plateChanged = false
    nonisolated(unsafe) static var duplicates: [[String: Any]] = []

    static let ids = (mic: "6f1c1b6e-2d1e-4c3a-9a51-0e7a0b9e1a01", potato: "6f1c1b6e-2d1e-4c3a-9a51-0e7a0b9e1a02",
                      clip: "6f1c1b6e-2d1e-4c3a-9a51-0e7a0b9e1a03", plush: "6f1c1b6e-2d1e-4c3a-9a51-0e7a0b9e1a04",
                      first: "6f1c1b6e-2d1e-4c3a-9a51-0e7a0b9e1a05", v1: "6f1c1b6e-2d1e-4c3a-9a51-0e7a0b9e1a06",
                      failed: "6f1c1b6e-2d1e-4c3a-9a51-0e7a0b9e1a07", unicorn: "6f1c1b6e-2d1e-4c3a-9a51-0e7a0b9e1a0b")

    /// A paired record for the canned Mac.
    static func store() -> MemoryStore {
        let record: [String: Any] = [
            "baseUrl": "https://192.168.68.123:9077", "addresses": ["https://192.168.68.123:9077"],
            "publicKeySha256": String(repeating: "ab", count: 32), "deviceId": "0b6f0f43-7c35-4b8a-9a3c-8f0b4c4b2a99",
            "token": String(repeating: "t", count: 43), "protocolVersion": "0.1.0",
            "expiresAt": (Date().timeIntervalSince1970 + 25 * 86_400) * 1000,
            "scopes": ["generation:health", "projects:read", "projects:write", "captures:read", "captures:import", "printer-handoff:use"],
        ]
        let memory = MemoryStore()
        try? memory.write("current", JSONSerialization.data(withJSONObject: record))
        UserDefaults.standard.set("Mac mini", forKey: ProjectsStore.macNameKey)
        return memory
    }

    /// When this run started: the bottle set's times hold still, so its pictures' version (`mediaVersion`) does too and
    /// each picture is fetched once, as from a real Mac.
    static let launched = Date()

    static func objects(now: Date = Date()) -> [[String: Any]] {
        if set == "empty" { return [] }
        // `-CounterpartFixtureSet draft-design` (#788): packages/contracts/fixtures/project-draft.json's projects, as the
        // companion serves them: a draft with an engine-round-4 MCP's reasons, a draft from an older MCP (no reasons), and
        // a finished design beside them; and a pass with no valid run at all, which still fails as before.
        if set == "draft-design" {
            let data = Data(#"""
[
  {
    "id": "7a1c1b6e-2d1e-4c3a-9a51-0e7a0b9e1a01",
    "title": "Dash mount",
    "kind": "fit",
    "instructions": "A phone mount for my Forester's dash.",
    "state": "ready",
    "status": {
      "phase": "ready",
      "text": "Not finished: the design engine couldn't check everything",
      "symbol": "exclamationmark.triangle",
      "tint": "orange"
    },
    "createdAtMs": 1794500000000,
    "updatedAtMs": 1794510000000,
    "photos": [],
    "passes": [],
    "current": {
      "model": "current/model.stl",
      "renders": [
        "current/renders/1-contact.png",
        "current/renders/2-use.png"
      ],
      "summary": "A dash mount for the phone.",
      "sizeMm": [
        146.2,
        122.5,
        23.8
      ],
      "engine": "code",
      "draft": {
        "reasons": [
          "Model the dash as world:dash in use(): a solid slab where it really is, touching the part where it is taped, so the tape mount can be checked.",
          "Turn the phone toward the user: its face is 41 deg off the line to their eye (allowed 25). Aim it the way the bought products do, with a joint or an angled base, and show it aimed in use().",
          "Bring the phone within reach: it is 812 mm from the user (allowed 700)."
        ]
      }
    },
    "versions": [
      {
        "id": "20000000-0000-4000-8000-000000000001",
        "sealedAtMs": 1794510000000,
        "modelSha256": "1111111111111111111111111111111111111111111111111111111111111111",
        "result": {
          "model": "versions/20000000-0000-4000-8000-000000000001/model.stl",
          "renders": [
            "versions/20000000-0000-4000-8000-000000000001/renders/1-contact.png",
            "versions/20000000-0000-4000-8000-000000000001/renders/2-use.png"
          ],
          "summary": "A dash mount for the phone.",
          "sizeMm": [
            146.2,
            122.5,
            23.8
          ],
          "draft": {
            "reasons": [
              "Model the dash as world:dash in use(): a solid slab where it really is, touching the part where it is taped, so the tape mount can be checked.",
              "Turn the phone toward the user: its face is 41 deg off the line to their eye (allowed 25). Aim it the way the bought products do, with a joint or an angled base, and show it aimed in use().",
              "Bring the phone within reach: it is 812 mm from the user (allowed 700)."
            ]
          }
        },
        "picture": "versions/20000000-0000-4000-8000-000000000001/pictures/part.png"
      }
    ]
  },
  {
    "id": "7a1c1b6e-2d1e-4c3a-9a51-0e7a0b9e1a02",
    "title": "Bottle holder",
    "kind": "fit",
    "instructions": "A phone mount for my Forester's dash.",
    "state": "ready",
    "status": {
      "phase": "ready",
      "text": "Not finished: the design engine couldn't check everything",
      "symbol": "exclamationmark.triangle",
      "tint": "orange"
    },
    "createdAtMs": 1794500000000,
    "updatedAtMs": 1794510000000,
    "photos": [],
    "passes": [],
    "current": {
      "model": "current/model.stl",
      "renders": [
        "current/renders/1-contact.png",
        "current/renders/2-use.png"
      ],
      "summary": "A dash mount for the phone.",
      "sizeMm": [
        146.2,
        122.5,
        23.8
      ],
      "engine": "code",
      "draft": {}
    },
    "versions": [
      {
        "id": "20000000-0000-4000-8000-000000000002",
        "sealedAtMs": 1794510000000,
        "modelSha256": "2222222222222222222222222222222222222222222222222222222222222222",
        "result": {
          "model": "versions/20000000-0000-4000-8000-000000000002/model.stl",
          "renders": [
            "versions/20000000-0000-4000-8000-000000000002/renders/1-contact.png",
            "versions/20000000-0000-4000-8000-000000000002/renders/2-use.png"
          ],
          "summary": "A dash mount for the phone.",
          "sizeMm": [
            146.2,
            122.5,
            23.8
          ],
          "draft": {}
        },
        "picture": "versions/20000000-0000-4000-8000-000000000002/pictures/part.png"
      }
    ]
  },
  {
    "id": "7a1c1b6e-2d1e-4c3a-9a51-0e7a0b9e1a03",
    "title": "Desk hook",
    "kind": "fit",
    "instructions": "A phone mount for my Forester's dash.",
    "state": "ready",
    "status": {
      "phase": "ready",
      "text": "Ready to print · 146 × 123 × 24 mm",
      "detail": "146 × 123 × 24 mm",
      "symbol": "checkmark.seal",
      "tint": "accent"
    },
    "createdAtMs": 1794500000000,
    "updatedAtMs": 1794510000000,
    "photos": [],
    "passes": [],
    "current": {
      "model": "current/model.stl",
      "renders": [
        "current/renders/1-contact.png",
        "current/renders/2-use.png"
      ],
      "summary": "A dash mount for the phone.",
      "sizeMm": [
        146.2,
        122.5,
        23.8
      ],
      "engine": "code"
    },
    "versions": [
      {
        "id": "20000000-0000-4000-8000-000000000003",
        "sealedAtMs": 1794510000000,
        "modelSha256": "3333333333333333333333333333333333333333333333333333333333333333",
        "result": {
          "model": "versions/20000000-0000-4000-8000-000000000003/model.stl",
          "renders": [
            "versions/20000000-0000-4000-8000-000000000003/renders/1-contact.png",
            "versions/20000000-0000-4000-8000-000000000003/renders/2-use.png"
          ],
          "summary": "A dash mount for the phone.",
          "sizeMm": [
            146.2,
            122.5,
            23.8
          ]
        },
        "picture": "versions/20000000-0000-4000-8000-000000000003/pictures/part.png"
      }
    ]
  }
  ,{
    "id": "7a1c1b6e-2d1e-4c3a-9a51-0e7a0b9e1a04",
    "title": "Cable clip",
    "kind": "fit",
    "instructions": "A clip for the desk's cable tray.",
    "state": "failed",
    "failure": "no model was saved",
    "status": {"phase": "failed", "text": "no model was saved", "symbol": "exclamationmark.triangle", "tint": "red"},
    "createdAtMs": 1794500000000,
    "updatedAtMs": 1794510000000,
    "photos": [],
    "passes": [{"startedAtMs": 1794500000000, "endedAtMs": 1794510000000, "status": "failed", "trigger": "new", "engine": "code"}]
  }
]

"""#.utf8)
            return (try? JSONSerialization.jsonObject(with: data)) as? [[String: Any]] ?? []
        }
        if set == "design-history" {
            let data = Data(#"""
[
  {
    "id": "6f1c1b6e-2d1e-4c3a-9a51-0e7a0b9e1a02",
    "title": "Desk hanger",
    "kind": "fit",
    "instructions": "A desk hanger.",
    "state": "ready",
    "createdAtMs": 1793750400000,
    "updatedAtMs": 1793980800000,
    "photos": [],
    "passes": [],
    "current": {
      "model": "current/model.stl",
      "renders": [],
      "summary": "Grooved rails."
    },
    "versions": [
      {
        "id": "10000000-0000-4000-8000-000000000001",
        "sealedAtMs": 1793750400000,
        "modelSha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "result": {
          "model": "versions/10000000-0000-4000-8000-000000000001/touched.stl",
          "renders": [
            "versions/10000000-0000-4000-8000-000000000001/renders/front.png"
          ],
          "summary": "A rest for a 25 mm desk.",
          "sizeMm": [
            60,
            40,
            20
          ]
        },
        "picture": "versions/10000000-0000-4000-8000-000000000001/pictures/part.png",
        "outcome": "works"
      },
      {
        "id": "10000000-0000-4000-8000-000000000002",
        "sealedAtMs": 1793836800000,
        "modelSha256": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        "result": {
          "model": "versions/10000000-0000-4000-8000-000000000002/touched.3mf",
          "renders": [],
          "summary": "A wider rest."
        }
      },
      {
        "id": "10000000-0000-4000-8000-000000000003",
        "sealedAtMs": 1793980800000,
        "modelSha256": "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
        "result": {
          "model": "versions/10000000-0000-4000-8000-000000000003/model.stl",
          "renders": [],
          "summary": "Grooved rails."
        }
      }
    ],
    "prints": [
      {
        "id": "print-one",
        "printId": "print-one",
        "bundleId": "bundle",
        "versionId": "10000000-0000-4000-8000-000000000001",
        "startedAtMs": 1793808000000,
        "destination": {
          "id": "current",
          "name": "Workshop printer"
        },
        "monitor": {
          "phase": "ended",
          "endState": "done",
          "endedAt": "2026-11-04T23:32:00Z"
        }
      }
    ]
  },
  {
    "id": "6f1c1b6e-2d1e-4c3a-9a51-0e7a0b9e1a03",
    "title": "Mic mount",
    "kind": "fit",
    "instructions": "A mic mount.",
    "state": "confirmed",
    "outcome": "works",
    "createdAtMs": 1793750000000,
    "updatedAtMs": 1793750100000,
    "photos": [],
    "passes": [],
    "current": {"model": "current/model.stl", "renders": [], "summary": "A rounded cup."},
    "versions": [
      {
        "id": "20000000-0000-4000-8000-000000000001",
        "sealedAtMs": 1793750000000,
        "modelSha256": "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd",
        "result": {"model": "versions/20000000-0000-4000-8000-000000000001/model.stl", "renders": [], "summary": "A rounded cup."},
        "outcome": "works"
      }
    ],
    "prints": []
  },
  {
    "id": "6f1c1b6e-2d1e-4c3a-9a51-0e7a0b9e1a04",
    "title": "Phone stand",
    "kind": "fit",
    "instructions": "A phone stand.",
    "state": "printed",
    "createdAtMs": 1793750400000,
    "updatedAtMs": 1793980800000,
    "photos": [],
    "passes": [],
    "current": {"model": "current/model.stl", "renders": [], "summary": "A steeper lip."},
    "print": {
      "printId": "print-two",
      "bundleId": "bundle-two",
      "versionId": "30000000-0000-4000-8000-000000000002",
      "destination": {"id": "current", "name": "Workshop printer"},
      "monitor": {"phase": "ended", "endState": "done", "endedAt": "2026-11-06T18:00:00Z"}
    },
    "versions": [
      {
        "id": "30000000-0000-4000-8000-000000000001",
        "sealedAtMs": 1793750400000,
        "modelSha256": "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
        "result": {"model": "versions/30000000-0000-4000-8000-000000000001/touched.stl", "renders": [], "summary": "A flat lip."},
        "outcome": "works"
      },
      {
        "id": "30000000-0000-4000-8000-000000000002",
        "sealedAtMs": 1793980800000,
        "modelSha256": "ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff",
        "result": {"model": "versions/30000000-0000-4000-8000-000000000002/model.stl", "renders": [], "summary": "A steeper lip."}
      }
    ],
    "prints": [
      {
        "id": "print-one",
        "printId": "print-one",
        "bundleId": "bundle-one",
        "versionId": "30000000-0000-4000-8000-000000000001",
        "startedAtMs": 1793808000000,
        "destination": {"id": "current", "name": "Workshop printer"},
        "monitor": {"phase": "ended", "endState": "done", "endedAt": "2026-11-04T23:32:00Z"}
      },
      {
        "id": "print-two",
        "printId": "print-two",
        "bundleId": "bundle-two",
        "versionId": "30000000-0000-4000-8000-000000000002",
        "startedAtMs": 1794340000000,
        "destination": {"id": "current", "name": "Workshop printer"},
        "monitor": {"phase": "ended", "endState": "done", "endedAt": "2026-11-06T18:00:00Z"}
      }
    ]
  },
  {
    "id": "6f1c1b6e-2d1e-4c3a-9a51-0e7a0b9e1a05",
    "title": "Pink snap-lid box",
    "kind": "fit",
    "instructions": "A snap-lid box, pink, with letters on the lid.",
    "state": "confirmed",
    "outcome": "works",
    "createdAtMs": 1793750400000,
    "updatedAtMs": 1793980800000,
    "photos": [],
    "passes": [],
    "current": {"model": "current/model.3mf", "mergedMesh": "current/model.stl", "renders": [], "summary": "Letters on the lid."},
    "versions": [
      {
        "id": "40000000-0000-4000-8000-000000000001",
        "sealedAtMs": 1793750400000,
        "modelSha256": "1111111111111111111111111111111111111111111111111111111111111111",
        "result": {"model": "versions/40000000-0000-4000-8000-000000000001/touched.stl", "renders": [], "summary": "A plain box."},
        "printedAtMs": 1793808000000,
        "outcome": "works"
      },
      {
        "id": "40000000-0000-4000-8000-000000000002",
        "sealedAtMs": 1793980800000,
        "modelSha256": "2222222222222222222222222222222222222222222222222222222222222222",
        "result": {"model": "versions/40000000-0000-4000-8000-000000000002/touched.3mf", "mergedMesh": "versions/40000000-0000-4000-8000-000000000002/model.stl", "renders": [], "summary": "Letters on the lid."},
        "printedAtMs": 1794340000000,
        "outcome": "works"
      }
    ],
    "prints": []
  },
  {
    "id": "6f1c1b6e-2d1e-4c3a-9a51-0e7a0b9e1a06",
    "title": "Caliper card logo",
    "kind": "fit",
    "instructions": "A snap-lid box, pink, with letters on the lid.",
    "state": "confirmed",
    "outcome": "works",
    "createdAtMs": 1793750400000,
    "updatedAtMs": 1793980800000,
    "photos": [],
    "passes": [],
    "current": {"model": "current/model.3mf", "renders": ["current/renders/mic.png"], "summary": "Letters on the lid."},
    "versions": [
      {
        "id": "50000000-0000-4000-8000-000000000001",
        "sealedAtMs": 1793750400000,
        "modelSha256": "1111111111111111111111111111111111111111111111111111111111111111",
        "result": {"model": "versions/50000000-0000-4000-8000-000000000001/touched.stl", "renders": [], "summary": "A plain box."},
        "printedAtMs": 1793808000000,
        "outcome": "works"
      },
      {
        "id": "50000000-0000-4000-8000-000000000002",
        "sealedAtMs": 1793980800000,
        "modelSha256": "2222222222222222222222222222222222222222222222222222222222222222",
        "result": {"model": "versions/50000000-0000-4000-8000-000000000002/touched.3mf", "renders": [], "summary": "Letters on the lid."},
        "printedAtMs": 1794340000000,
        "outcome": "works"
      }
    ],
    "prints": []
  }
]
"""#.utf8)
            return (try? JSONSerialization.jsonObject(with: data)) as? [[String: Any]] ?? []
        }
        if set == "inherited-history" {
            let data = Data(#"""
[
  {
    "id": "6f1c1b6e-2d1e-4c3a-9a51-0e7a0b9e1a01",
    "title": "Forester phone mount",
    "state": "ready",
    "createdAtMs": 1794348000010,
    "updatedAtMs": 1794348000040,
    "photos": [],
    "passes": []
  },
  {
    "id": "6f1c1b6e-2d1e-4c3a-9a51-0e7a0b9e1a02",
    "title": "Swivel phone mount",
    "instructions": "Add a swivel.",
    "state": "new",
    "createdAtMs": 1794348000060,
    "updatedAtMs": 1794348000060,
    "photos": [],
    "passes": [],
    "inherited": {
      "from": {
        "id": "6f1c1b6e-2d1e-4c3a-9a51-0e7a0b9e1a01",
        "title": "Forester phone mount"
      },
      "items": [
        {
          "at": 1794348000010,
          "who": "you",
          "text": "A mount for my phone."
        },
        {
          "at": 1794348000020,
          "who": "app",
          "text": "Which case is on the phone?"
        },
        {
          "at": 1794348000030,
          "who": "you",
          "text": "The case is a JETech clear case."
        },
        {
          "at": 1794348000040,
          "who": "app",
          "text": "Made a holder for that case."
        }
      ]
    }
  }
]
"""#.utf8)
            return (try? JSONSerialization.jsonObject(with: data)) as? [[String: Any]] ?? []
        }
        // `-CounterpartFixtureSet real`: a throwaway copy of real projects, as the companion serves them, for screenshots
        // with real data (`objects.json` in the folder, each project's files under `objects/<id>/`). Never the Mac's own.
        if set == "real", let base = folder, let data = try? Data(contentsOf: base.appending(path: "objects.json")),
           let rows = (try? JSONSerialization.jsonObject(with: data)) as? [[String: Any]] { return rows }
        let now = ["ask-bottle", "ar-stage"].contains(set) ? launched : now
        if set == "limit-stops", let json = ProcessInfo.processInfo.environment["COUNTERPART_LIMIT_FIXTURES"],
           let rows = (try? JSONSerialization.jsonObject(with: Data(json.utf8))) as? [[String: Any]] {
            return rows.enumerated().compactMap { index, row in
                guard var project = row["expected"] as? [String: Any] else { return nil }
                project["id"] = "6f1c1b6e-2d1e-4c3a-9a51-0e7a0b9e1a0\(index + 1)"
                project["title"] = row["name"]
                return project
            }
        }
        // `-CounterpartFixtureSet photo-only`: photos sent, no scan model or result yet. The page shows the subject the
        // Mac cut out of the first photo (`pictures.photo`), as the project's card does (review of #451, item 7).
        if set == "photo-only" {
            let now = now.timeIntervalSince1970 * 1000
            return [["id": ids.mic, "createdAtMs": now - 120_000, "updatedAtMs": now, "state": "touching-up",
                "title": "Mic mount", "kind": "fit", "instructions": "Something that holds this mic on top of my monitor arm pole.",
                "photos": ["photo1.jpg", "photo2.jpg"], "messages": [], "passes": [["startedAtMs": now - 60_000, "trigger": "new"]],
                "picture": "pictures/photo-1.png", "pictures": ["photo": "pictures/photo-1.png"]]]
        }
        // `-CounterpartFixtureSet parts-sign` (#691): DAD's sign as a copy in two colours, each part its own mesh, as the
        // shared case in packages/contracts/fixtures/project-parts.json has it. The assets folder holds `dad-part-1.stl`,
        // `dad-part-2.stl` and `dad-part.png` (the Mac's picture of it).
        if set == "parts-sign" {
            let ms = now.timeIntervalSince1970 * 1000
            return [["id": ids.mic, "createdAtMs": ms - 600_000, "updatedAtMs": ms - 60_000, "state": "ready", "kind": "copy", "title": "DAD desk replica",
                     "instructions": "A replica of this DAD desk thing", "scan": "scan.usdz", "photos": [], "capture": ["0001.heic"], "messages": [],
                     "passes": [["startedAtMs": ms - 500_000, "endedAtMs": ms - 60_000, "status": "done", "trigger": "new"]],
                     "current": ["model": "current/model.3mf", "mergedMesh": "current/model.stl", "renders": [],
                                 "filaments": [["name": "Base", "colour": "#C9A26B"], ["name": "Letters and inscription", "colour": "#1A1A1A"]],
                                 "parts": [["id": "1/1", "name": "Base", "colour": "#C9A26B", "mesh": "current/parts/part-1.stl"],
                                           ["id": "1/2", "name": "Letters and inscription", "colour": "#1A1A1A", "mesh": "current/parts/part-2.stl"]],
                                 "sizeMm": [193.8, 20.4, 102],
                                 "seats": [["rotationDeg": [0, 0, 0], "translationMm": [0, 0, 0]]]],
                     "picture": "pictures/part-dad.png", "pictures": ["part": "pictures/part-dad.png", "together": "pictures/together-dad.png"]]]
        }
        // `-CounterpartFixtureSet scan-stage`: with projects present, a copy whose scan the Mac lists but can't send
        // (the canned Mac has no file: 404), and a copy whose only scan is a 192 MB rebuild (e9b21ab1's size), too
        // large for a phone. Each stage keeps the Mac's picture and says why.
        if set == "scan-stage" {
            let ms = now.timeIntervalSince1970 * 1000
            func copy(_ id: String, _ title: String, _ files: [[String: Any]], ago: Double) -> [String: Any] {
                ["id": id, "createdAtMs": ms - ago - 60_000, "updatedAtMs": ms - ago, "state": "ready", "kind": "copy", "title": title,
                 "scan": "scan.usdz", "photos": [], "capture": ["0001.heic"], "messages": [],
                 "passes": [["startedAtMs": ms - ago - 50_000, "endedAtMs": ms - ago, "status": "done", "trigger": "new"]],
                 "current": ["model": "current/model.stl", "renders": ["current/renders/potato.png"], "sizeMm": [68, 35, 150]],
                 "picture": "pictures/scan-0123456789abcdef.png", "pictures": ["scan": "pictures/scan-0123456789abcdef.png", "part": "pictures/part-0123456789abcdef.png"],
                 "scanFiles": files]
            }
            return [copy(ids.mic, "Bottle copy", [["name": "scan.usdz", "bytes": 16_581_653]], ago: 60_000),
                    copy(ids.potato, "DAD sign copy", [["name": "scan.usdz", "bytes": 191_981_699]], ago: 120_000),
                    ["id": ids.v1, "createdAtMs": ms - 9_000_000, "updatedAtMs": ms - 8_000_000, "state": "confirmed", "title": "Mic mount v1", "kind": "fit",
                     "photos": [], "passes": [["startedAtMs": ms - 8_900_000, "endedAtMs": ms - 8_000_000, "status": "done"]],
                     "current": ["model": "current/model.stl", "renders": ["current/renders/mic.png"], "sizeMm": [48, 50, 54]]]] + duplicates
        }
        // `-CounterpartFixtureSet picture-stage` (review B1/B2 on #539): three designer 3MFs, each a `.picture` stage. The
        // first has the Mac's picture (shown, slow, or refused by an empty folder); the second's is still being drawn; the
        // Mac couldn't draw the third's. None of them is ever a bare backdrop.
        if set == "picture-stage" {
            let ms = now.timeIntervalSince1970 * 1000
            func model(_ id: String, _ title: String, ago: Double, _ extra: [String: Any]) -> [String: Any] {
                ["id": id, "createdAtMs": ms - ago - 60_000, "updatedAtMs": ms - ago, "state": "ready", "kind": "published", "title": title,
                 "photos": [], "messages": [], "passes": [], "current": ["model": "original/abc-gridfinity.3mf", "renders": []]].merging(extra) { $1 }
            }
            return [model(ids.mic, "Gridfinity bins", ago: 60_000, ["picture": "pictures/part-0123456789abcdef.png", "pictures": ["part": "pictures/part-0123456789abcdef.png"]]),
                    model(ids.potato, "Cable clips", ago: 120_000, ["pictureStates": ["part": "drawing"]]),
                    model(ids.v1, "Lattice vase", ago: 180_000, ["pictureStates": ["part": "failed"]])]
        }
        // A copy of a designer's 3MF whose printer MCP says it prints with its own settings, saved at Fine/Strong:
        // the sheet must start at Standard and say it prints the designer's settings.
        if set == "designer" {
            let now = now.timeIntervalSince1970 * 1000
            return [["id": ids.mic, "createdAtMs": now - 120_000, "updatedAtMs": now, "state": "ready",
                "title": "Caliper card copy", "kind": "copy", "scan": "scan.3mf", "photos": [], "messages": [], "passes": [],
                "current": ["model": "current/model.3mf", "renders": [], "ownSettings": true, "ownSettingsFor": "current"],
                "settings": ["printDefaults": ["quality": "fine", "strength": "strong"]]]]
        }
        // "plates-unconfirmed" is The rig, from the shared fixture the companion's tests check
        // (packages/contracts/fixtures/six-plate-unconfirmed.json, passed in by the UI test): plate 1's start timed
        // out. Its doubt stays on plate 1; every plate stays choosable, here and in the Print sheet.
        if set == "plates-unconfirmed", let json = ProcessInfo.processInfo.environment["COUNTERPART_RIG_FIXTURE"],
           let rig = (try? JSONSerialization.jsonObject(with: Data(json.utf8))) as? [String: Any],
           var project = rig[plateChanged ? "switched" : "unconfirmed"] as? [String: Any] {
            project["id"] = ids.mic
            project["updatedAtMs"] = now.timeIntervalSince1970 * 1000
            project["publishedSelection"] = ["fileIndex": 0, "plateIndex": selectedPlate, "sliced": false]
            project["plates"] = (project["plates"] as? [[String: Any]] ?? []).map { plate in
                plate.merging(["selected": plate["plateIndex"] as? Int == selectedPlate]) { $1 }
            }
            return [project]
        }
        // `plates-earlier`: the same plates as a design marked Done, with an earlier design kept beside it, and a last send
        // the Mac still names for "I checked the printer".
        // `-CounterpartFixtureSet design-checks`: the six plates again, with a newest design whose checks cover the whole
        // assembly, an earlier one with its own checks on one part, and the first one, which has none.
        if set == "plates" || set == "plates-earlier" || set == "design-checks" {
            let now = now.timeIntervalSince1970 * 1000
            let sha = String(repeating: "ab", count: 32)
            let plates: [[String: Any]] = (0..<6).map { i in
                var plate: [String: Any] = ["id": "\(sha):\(i)", "fileIndex": 0, "plateIndex": i,
                    "name": "Plate \(i + 1)", "fileName": "platform.3mf", "selected": selectedPlate == i, "sliced": false,
                    "status": i == 0 ? "printed" : "not-printed", "thumbnail": "renders/plate-\(i + 1).png"]
                if i == 0 { plate["completedAtMs"] = now - 60_000 }
                return plate
            }
            if set == "plates-earlier" {
                let designs = [("50000000-0000-4000-8000-000000000001", "cd"), ("50000000-0000-4000-8000-000000000002", "ab")]
                return [["id": ids.mic, "createdAtMs": now - 120_000, "updatedAtMs": now, "state": "confirmed",
                    "title": "Six-plate design", "kind": "fit", "photos": [], "messages": [], "passes": [],
                    "settings": ["status": "works"], "outcome": "works", "printCheckId": String(repeating: "1", count: 64),
                    "current": ["designId": designs[1].0, "model": "current/model.3mf", "renders": []],
                    "versions": designs.enumerated().map { i, design in
                        ["id": design.0, "sealedAtMs": now - 110_000 + Double(i) * 10_000, "modelSha256": String(repeating: design.1, count: 32),
                         "printedAtMs": now - 60_000, "outcome": "works",
                         "result": ["model": "versions/\(design.0)/model.3mf", "renders": []]] as [String: Any]
                    }, "plates": plates]]
            }
            var project: [String: Any] = ["id": ids.mic, "createdAtMs": now - 120_000, "updatedAtMs": now, "state": "ready",
                "title": "Six-plate UI fixture", "kind": "published", "photos": [], "messages": [], "passes": [],
                "current": ["model": "original/platform.3mf", "renders": ["renders/plate-\(selectedPlate + 1).png"]],
                "publishedSelection": ["fileIndex": 0, "plateIndex": selectedPlate, "sliced": false], "plates": plates]
            if set == "design-checks" {
                let newest: [String: Any] = ["id": String(repeating: "a1", count: 32), "scope": "assembly",
                    "conditions": ["PLA at room temperature, with a 2 kg load on the platform."],
                    "findings": [
                        ["name": "Arm clearance", "status": "checked", "detail": "The arm clears the base by 0.4 mm through its whole travel."],
                        ["name": "Hinge pin", "status": "issue", "detail": "The pin overlaps its bore by 0.1 mm."],
                        ["name": "Clamp grip", "status": "unresolved", "detail": "The desk's thickness wasn't given."],
                    ],
                    "limitations": ["Layer adhesion wasn't modelled.", "Wear over time wasn't modelled."]]
                let earlier: [String: Any] = ["id": String(repeating: "b2", count: 32), "scope": "part", "conditions": [String](),
                    "findings": [["name": "Base thickness", "status": "checked", "detail": "The base is 4 mm thick everywhere."]],
                    "limitations": [String]()]
                func version(_ number: Int, _ summary: String, _ checks: [String: Any]?) -> [String: Any] {
                    var result: [String: Any] = ["model": "original/platform.3mf", "renders": [String](), "summary": summary]
                    if let checks { result["designChecks"] = checks }
                    return ["id": "60000000-0000-4000-8000-00000000000\(number)", "sealedAtMs": now - Double(4 - number) * 86_400_000,
                            "modelSha256": String(repeating: "\(number)", count: 64), "result": result]
                }
                project["current"] = ["model": "original/platform.3mf", "renders": ["renders/plate-\(selectedPlate + 1).png"],
                                      "summary": "A hinged arm.", "designChecks": newest] as [String: Any]
                project["versions"] = [version(1, "A flat platform.", nil), version(2, "A thicker base.", earlier), version(3, "A hinged arm.", newest)]
            }
            return [project]
        }
        let ms = now.timeIntervalSince1970 * 1000
        func ago(_ minutes: Double) -> Double { ms - minutes * 60_000 }
        let p1s: [String: Any] = ["id": "current", "name": "P1S"]
        let micRequest = "Something that holds this mic on top of my monitor arm pole. Both are in the photos."
        let potatoRequest = "Copy this. Close up the bottom and keep the stitches."
        let list: [[String: Any]] = [
            ["id": ids.mic, "createdAtMs": ago(30), "updatedAtMs": ago(2), "state": "ready", "title": "Mic mount", "kind": "fit",
             "instructions": micRequest, "photos": ["photo1.jpg", "photo2.jpg", "photo3.jpg", "photo4.jpg"],
             "passes": [["startedAtMs": ago(20), "endedAtMs": ago(2), "status": "done", "trigger": "new", "activityCount": 5],
                        ["startedAtMs": ago(10), "endedAtMs": ago(2), "status": "done", "note": "Make the clamp a bit tighter.", "trigger": "changes", "activityCount": 3]],
             "current": ["model": "current/model.stl", "renders": ["current/renders/mic.png"], "sizeMm": [48.2, 50.4, 53.9],
                         "changes": [["tag": "added", "text": "Built a cup that slides over the pole top, 24 mm deep"],
                                     ["tag": "added", "text": "Added a snap cradle that holds the mic level, ports left clear"],
                                     ["tag": "assumed", "text": "Used published size for the mic: 21 mm × 108 mm"],
                                     ["tag": "estimated", "text": "Pole diameter estimated from photos. Print a test ring first?", "toleranceMm": 0.5]]],
             "print": ["bundleId": "b0", "destination": p1s, "estimate": ["seconds": 4320, "grams": 22], "jobName": "mic-mount.3mf"],
             "printerDestinationId": printer]
                .merging(confirmation.map { kind in
                    ["state": "printing", "printConfirmation": ["id": "9c1f1c1e-2d1e-4c3a-9a51-0e7a0b9e1a09", "expiresAtMs": ms + 572_000, "supported": kind != "unsupported",
                        "message": "Start a checked print on P1S (01P00A451200123)? Nozzles: 0.4 mm. Materials: PLA. Peak targets: nozzle 220°C, bed 55°C, chamber 0°C. File SHA-256: 4f9c0b1e2d3a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f9012e21a.",
                        "fields": kind == "unsupported" ? [] as [[String: Any]] : (kind == "generic" ? [
                            ["name": "speed", "title": "Print speed", "type": "string", "required": true, "enum": ["silent", "standard", "sport"],
                             "enumNames": ["Silent", "Standard", "Sport"], "default": "standard"],
                            ["name": "bed", "title": "Bed temperature (°C)", "type": "number", "required": false, "minimum": 40, "maximum": 110],
                        ] : []) + [["name": "confirmed", "title": "I checked the printer and confirm this operation", "required": true]]]] as [String: Any]
                } ?? [:]) { _, new in new },
            ["id": ids.potato, "createdAtMs": ago(8), "updatedAtMs": ago(0.2), "state": "touching-up", "title": "Crochet potato", "kind": "copy",
             "instructions": potatoRequest, "scan": "scan.usdz", "photos": [], "capture": ["potato.jpg"],
             "passes": [["startedAtMs": ago(6), "trigger": "new", "activityCount": 5,
                         "stages": [["id": "preparing", "words": "Got your scan", "startedAtMs": ago(6), "endedAtMs": ago(5.5), "typicalSec": 30],
                                    ["id": "preparing", "words": "Filled the gaps", "startedAtMs": ago(5.5), "endedAtMs": ago(3), "typicalSec": 150],
                                    ["id": "working", "words": "Matching your photos: restoring stitches on the left side", "startedAtMs": ago(3), "typicalSec": 300]],
                         "estimate": ["remainingSec": 240, "endsAtMs": ms + 240_000]]]],
            ["id": ids.clip, "createdAtMs": ago(120), "updatedAtMs": ago(0.1), "state": "printing", "title": "Cable clip", "instructions": "Copy this clip, 20% bigger.",
             "scan": "scan.usdz", "photos": [], "passes": [["startedAtMs": ago(110), "endedAtMs": ago(90), "status": "done"]],
             "current": ["model": "current/model.stl", "renders": ["current/renders/clip.png"], "sizeMm": [30, 12, 8]],
             "print": ["bundleId": "b1", "destination": p1s, "printId": "2c1f1c1e-2d1e-4c3a-9a51-0e7a0b9e1a04", "destinationId": "current",
                       "estimate": ["seconds": 3960, "grams": 9],
                       "live": ["source": "counterpart", "observedAt": ISO8601DateFormatter().string(from: now), "state": "printing",
                                "job": ["name": "clip", "progress": 42, "remainingSec": 2280, "layer": 84, "totalLayers": 212, "stage": "Printing"],
                                "endsAt": ISO8601DateFormatter().string(from: now.addingTimeInterval(2280)),
                                "temps": ["nozzle": ["actual": 220, "target": 220], "bed": ["actual": 55, "target": 55]],
                                "activeFilament": Fixtures.set == "h3c-docks"
                                    ? ["slot": "34", "label": "AMS-3H 7", "material": "PLA", "color": "#2E6FBBFF", "name": "Blue PLA Basic", "nameSource": "rfid"]
                                    : ["slot": "0", "label": "A1", "material": "PETG", "color": "#F9C1BD", "name": "Translucent Pink PETG", "nameSource": "rfid"], "problems": []],
                       "monitor": ["phase": "watching", "milestonesSent": [], "firstLayerSent": true]]],
            ["id": ids.plush, "createdAtMs": ago(30), "updatedAtMs": ago(12), "state": "needs-closeup", "title": "Plush, underside",
             "instructions": "Copy this plush, including the bottom.", "scan": "scan.usdz", "photos": [], "capture": ["potato.jpg"],
             "passes": [["startedAtMs": ago(25), "endedAtMs": ago(12), "status": "needs_closeup", "words": "Asked you a question"]],
             // As the Mac sends it (`objectStatus`): `detail` is the row's line under a Needs you heading.
             "status": ["phase": "needs-you", "text": "Needs you · Can you send a close-up of the underside? The scan never saw the bottom.",
                        "detail": "Can you send a close-up of the underside? The scan never saw the bottom.", "symbol": "hand.raised", "tint": "orange"],
             "question": ["closeup": "the underside"],
             "ask": ["id": "1b6f1c1e-2d1e-4c3a-9a51-0e7a0b9e1a03", "question": "Can you send a close-up of the underside? The scan never saw the bottom.",
                     "photo": "asks/1b6f1c1e-2d1e-4c3a-9a51-0e7a0b9e1a03.jpg", "region": ["x": 0.15, "y": 0.55, "width": 0.7, "height": 0.4],
                     "answers": ["camera", "photos", "best-guess"], "status": "open", "askedAtMs": ago(12)]],
            ["id": ids.first, "createdAtMs": ago(1600), "updatedAtMs": ago(1500), "state": "printed", "title": "Potato, first try",
             "instructions": "Copy this, keep the stitches.", "scan": "scan.usdz", "photos": [],
             "passes": [["startedAtMs": ago(1590), "endedAtMs": ago(1560), "status": "done"]],
             "current": ["model": "current/model.stl", "renders": ["current/renders/potato.png"], "sizeMm": [92, 61, 58]],
             "print": ["bundleId": "b2", "destination": p1s, "monitor": ["phase": "ended", "endState": "done",
                                                                       "endedAt": ISO8601DateFormatter().string(from: now.addingTimeInterval(-1500 * 60))]]],
            ["id": ids.v1, "createdAtMs": ago(3000), "updatedAtMs": ago(2900), "state": "confirmed", "settings": ["status": "works"], "title": "Mic mount v1",
             "instructions": "Something that holds this mic on my monitor arm.", "photos": [],
             "passes": [["startedAtMs": ago(2990), "endedAtMs": ago(2950), "status": "done"]],
             "current": ["model": "current/model.stl", "renders": ["current/renders/mic.png"], "sizeMm": [48, 50, 54]],
             "print": ["bundleId": "b3", "destination": p1s, "monitor": ["phase": "ended", "endState": "done",
                                                                       "endedAt": ISO8601DateFormatter().string(from: now.addingTimeInterval(-2900 * 60))]]],
            ["id": ids.failed, "createdAtMs": ago(20), "updatedAtMs": ago(4), "state": "failed", "title": "Crochet potato", "instructions": potatoRequest,
             "scan": "scan.usdz", "photos": [], "capture": ["potato.jpg"],
             "failure": "The design engine stopped during the touch-up, before the stitches were restored. Try again. Your scan and photos are kept.",
             "passes": [["startedAtMs": ago(10), "endedAtMs": ago(4), "status": "failed", "summary": "cad_run · stopped", "activityCount": 3,
                         "stages": [["id": "preparing", "words": "Got your scan", "startedAtMs": ago(10), "endedAtMs": ago(9), "typicalSec": 30],
                                    ["id": "preparing", "words": "Filled the gaps", "startedAtMs": ago(9), "endedAtMs": ago(6), "typicalSec": 150],
                                    ["id": "working", "words": "Matching your photos", "startedAtMs": ago(6), "typicalSec": 300]]]]],
        ]
        // `COUNTERPART_STOPPED_SCAN=<id>:<photos>` or `COUNTERPART_READY_SCAN=<id>`: an untitled project whose scan
        // is still only on this phone (stopped after it kept photos, or finished but unsent; the Nov 9 unicorn,
        // 2581854b): never sent, so the Mac has it as a new project with nothing in it.
        let stopped = (ProcessInfo.processInfo.environment["COUNTERPART_STOPPED_SCAN"] ?? ProcessInfo.processInfo.environment["COUNTERPART_READY_SCAN"]).map { _ in
            [["id": ids.unicorn, "createdAtMs": ago(5), "updatedAtMs": ago(4), "state": "new", "kind": "copy", "photos": [String](), "passes": [[String: Any]]()]] as [[String: Any]]
        } ?? []
        // `-CounterpartFixtureSet grid`: only the projects Home shows as cards, so the grid is at the top.
        var shown = set == "grid" ? list.filter { ["ready", "printed", "confirmed", "failed"].contains($0["state"] as? String ?? "") } : list
        // `-CounterpartFixtureSet ask-bottle`: the plush is The fit project (Mac 30a2a33c): a size question whose
        // picture boxes the whole bottle, and a scan of 130 frames. The pictures are `ask-bottle.jpg` and
        // `bottle-capture/NNNN.heic` in the assets folder, never in Git. `COUNTERPART_ASK_NO_PHOTO` drops the ask's
        // picture.
        if set == "ask-bottle" { shown = shown.map { $0["id"] as? String == ids.plush ? bottle(ago) : $0 } }
        // `-CounterpartFixtureSet ask-stranded` (#825): the plush is David's DAD project, started from its words alone while
        // its 68-photo scan stopped on the phone: no scan, no model, and a question asking for photos.
        if set == "ask-stranded" {
            shown = shown.map { project in
                guard project["id"] as? String == ids.plush else { return project }
                var stranded = project
                for key in ["scan", "capture", "question"] { stranded[key] = nil }
                stranded["title"] = "DAD desk replica"
                stranded["instructions"] = "A replica of this DAD desk thing"
                let question = "No photo or scan came through. Can you photograph the DAD desk thing from the front, one side and the top?"
                stranded["status"] = ["phase": "needs-you", "text": "Needs you · \(question)", "detail": question, "symbol": "hand.raised", "tint": "orange"]
                stranded["ask"] = ["id": "5105ec68-0678-4676-a896-615f17a7ce16", "question": question, "kind": "closeup",
                                   "answers": ["camera", "photos", "best-guess", "text"], "status": "open", "askedAtMs": ago(12)]
                return stranded
            }
        }
        // `-CounterpartFixtureSet stale-printer` / `no-printers` (review F3): the mic mount, never sliced, with a printer
        // chosen that's no longer on the Mac, or with no printers set up at all.
        // `default-moves` (#913): the mic mount has no printer of its own, so it prints on the default.
        // `spools-…` (#912): it prints on the first printer, in two colours for `-colors`.
        if ["stale-printer", "no-printers", "printers-slow", "printers-refused", "default-moves"].contains(set) || spoolSet != nil {
            shown = shown.map { project in
                guard project["id"] as? String == ids.mic else { return project }
                var changed = project
                changed["print"] = nil
                changed["printerDestinationId"] = set == "stale-printer" ? "removed-printer" : nil
                if set.hasSuffix("-colors") { changed["current"] = ["model": "current/model.3mf", "renders": []] }
                return changed
            }
        }
        // `-CounterpartScreen printer-connection`: the P1S idle, so its Settings → Printers choices can be changed.
        if idlePrinter { shown = shown.filter { $0["state"] as? String != "printing" } }
        // A status set on this run applies last, so It Works on the finished print (Printing screen) makes it Done.
        return (stopped + shown + duplicates).map(withPreparing).map(withFinished).map(withLiveActivity).map(withStatus).map { original in
            guard let id = original["id"] as? String else { return original }
            var object = original
            if let title = titles[id] { object["title"] = title }
            if let printer = chosenPrinters[id] { object["printerDestinationId"] = printer }
            if let preferences = projectPreferences[id] {
                var settings = object["settings"] as? [String: Any] ?? ["status": "not-printed"]
                for key in ["printDefaults", "designEngine", "notifications"] { if let value = preferences[key] { settings[key] = value } }
                object["settings"] = settings
                if let destination = preferences["printerDestinationId"] { object["printerDestinationId"] = destination is NSNull ? nil : destination }
                if let archived = preferences["archived"] { object["archived"] = archived }
            }
            return object
        }
    }

    /// The clip's print, as the mic mount halfway through (`-CounterpartScreen live-activity`).
    private static func withLiveActivity(_ object: [String: Any]) -> [String: Any] {
        guard liveActivity, object["id"] as? String == ids.clip, var print = object["print"] as? [String: Any],
              var live = print["live"] as? [String: Any] else { return object }
        var object = object
        object["title"] = "Mic mount"
        object["current"] = ["model": "current/model.stl", "renders": ["current/renders/live.png"], "sizeMm": [48.2, 50.4, 53.9]]
        live["job"] = ["name": "mic-mount", "progress": 50, "remainingSec": 2280, "layer": 106, "totalLayers": 212, "stage": "Printing"]
        print["live"] = live
        object["print"] = print
        return object
    }

    private static func withFinished(_ object: [String: Any]) -> [String: Any] {
        guard finished, object["id"] as? String == ids.clip, var print = object["print"] as? [String: Any],
              var live = print["live"] as? [String: Any] else { return object }
        var object = object
        live["state"] = "finished"
        live["job"] = ["name": "clip", "progress": 100, "layer": 212, "totalLayers": 212]
        print["live"] = live
        print["monitor"] = ["phase": "ended", "endState": "done", "endedAt": ISO8601DateFormatter().string(from: Date())]
        object["print"] = print; object["state"] = "printed"
        object["status"] = ["phase": "printed", "text": "The print finished", "symbol": "shippingbox", "tint": "secondary"]
        return object
    }

    /// The clip's print getting ready on the printer, as the companion words it (KAN-214 #237).
    private static func withPreparing(_ object: [String: Any]) -> [String: Any] {
        guard preparing, object["id"] as? String == ids.clip, var print = object["print"] as? [String: Any],
              var live = print["live"] as? [String: Any] else { return object }
        var object = object
        live["state"] = "preparing"
        live["job"] = ["name": "clip", "progress": 0, "layer": 0, "totalLayers": 212, "stage": "Heating"]
        print["live"] = live
        print["monitor"] = ["phase": "starting", "milestonesSent": [], "firstLayerSent": false]
        print["dispatchedAt"] = ISO8601DateFormatter().string(from: Date().addingTimeInterval(-90))
        object["print"] = print
        object["status"] = ["phase": "preparing", "text": "Getting ready · Heating", "symbol": "printer", "tint": "accent"]
        return object
    }

    /// A status set on this run, as the companion's `setStatus` keeps it (KAN-214 #223): archived only hides;
    /// any other status shows it again, works confirms it, needs-changes un-confirms it.
    private static func withStatus(_ object: [String: Any]) -> [String: Any] {
        guard let id = object["id"] as? String, let status = statuses[id] else { return object }
        var object = object
        object["updatedAtMs"] = Date().timeIntervalSince1970 * 1000
        if status == "archived" {
            object["archived"] = true
        } else {
            object["archived"] = nil; object["outcome"] = nil
            switch status {
            case "works": object["state"] = "confirmed"; object["outcome"] = "works"; object["status"] = nil
            case "printed": object["state"] = "printed"
            case "not-printed": object["state"] = "ready"
            case "needs-changes": object["outcome"] = "needs-changes"; if object["state"] as? String == "confirmed" { object["state"] = "printed" }
            default: break
            }
        }
        let state = object["state"] as? String
        let derived = object["archived"] as? Bool == true ? "archived" : state == "confirmed" ? "works"
            : object["outcome"] as? String == "needs-changes" ? "needs-changes" : ["printed", "sent"].contains(state ?? "") ? "printed" : "not-printed"
        object["settings"] = ["status": derived]
        return object
    }

    /// The P1S's Printer MCP and connection, as Settings → Printers sets them on this run.
    nonisolated(unsafe) static var idlePrinter = false
    /// `-CounterpartScreen print-pauses`: the print sheet opens with these pauses, scrolled to them.
    nonisolated(unsafe) static var pauses: [Int] = []
    nonisolated(unsafe) static var p1sBackend = "bambu-printer-mcp"
    nonisolated(unsafe) static var p1sRoute = "lan"
    nonisolated(unsafe) static var p1sObnInstalled = false
    static var route: [String: Any] {
        let mode = p1sRoute == "open_bamboo_networking" ? "open_bamboo_networking" : (p1sRoute == "developer" ? "lan_mqtt_ftps" : "bambu_network")
        var obnOption: [String: Any] = ["id": "open_bamboo_networking", "label": "Open Bamboo Networking", "available": p1sObnInstalled,
                                        "controls": "Uses the open-source Open Bamboo Networking plug-in for Print, Pause, Resume and Stop over your local network."]
        if !p1sObnInstalled {
            obnOption["canSetUp"] = true
            obnOption["reason"] = "Not set up yet. Set up Open Bamboo Networking to use the open-source networking library."
        }
        return ["route": p1sRoute, "mode": mode, "type": p1sRoute == "cloud" ? "cloud" : "lan",
                "choices": p1sObnInstalled ? ["lan", "cloud", "open_bamboo_networking"] : ["lan", "cloud"], "savedTo": "/Users/david/bambu-printer-mcp/.env",
                "options": [["id": "lan", "label": "Local network", "available": true, "controls": "Prints, Pause, Resume and Stop go to the printer on your network through the Bambu plug-in."],
                            ["id": "cloud", "label": "Bambu Cloud", "available": true, "controls": "Prints, Pause, Resume and Stop go through your Bambu account."],
                            ["id": "developer", "label": "Local network, Developer Mode", "available": false, "reason": "Turn on LAN Only and Developer Mode on the printer first."],
                            obnOption]]
    }

    static var catalog: [String: Any] { Fixtures.set == "no-printers" ? ["defaultDestinationId": "current", "destinations": [[String: Any]]()] : [
        "defaultDestinationId": defaultPrinter,
        "destinations": [
            ["id": "current", "name": "P1S", "backend": p1sBackend, "model": "p1s", "source": "current", "state": "ready",
             "mcps": [["backend": p1sBackend, "destinationId": "current"], ["backend": p1sBackend == "bambu-printer-mcp" ? "mcp-3d-printer-server" : "bambu-printer-mcp", "destinationId": "current"]],
             "capabilities": ["progress": true, "layers": true, "camera": "bambu-tcp", "filaments": "ams", "pause": true, "resume": true, "cancel": true,
                              "quality": true, "strength": true, "multiColour": false, "copies": true, "layerPauses": true, "filamentPresets": true, "customFilaments": true, "missing": [],
                              "server": ["name": "bambu-printer-mcp", "version": "1.1.48"]]],
            ["id": "mcp-garage", "name": "Garage MK4", "backend": "mcp-3d-printer-server", "model": "Prusa MK4S", "source": "mcp-profile", "origin": "claude-code", "state": "ready",
             "capabilities": ["progress": true, "layers": false, "camera": "none", "filaments": "single", "pause": true, "resume": true, "cancel": true,
                              "quality": true, "strength": true, "multiColour": false, "missing": [],
                              "server": ["name": "mcp-3d-printer-server", "version": "1.2.22"]]],
            ["id": "mcp-ender", "mcpId": "mcp-3d", "name": "Ender", "backend": "mcp-3d-printer-server", "model": "Creality Ender-3 V3", "source": "mcp-profile", "origin": "claude-desktop", "state": "ready",
             "capabilities": ["progress": false, "layers": false, "camera": "none", "filaments": "none", "pause": false, "resume": false, "cancel": true,
                              "quality": false, "strength": false, "multiColour": false, "missing": ["progress", "camera", "pause"],
                              "update": ["message": "Update mcp-3D-printer-server to see progress and camera.", "package": "mcp-3d-printer-server",
                                         "command": ["npm", "install", "-g", "mcp-3d-printer-server@latest"], "latestVersion": "1.2.22"],
                              "server": ["name": "mcp-3d-printer-server", "version": "1.2.9"]]],
        ],
    ] }

    /// The printer list as this set's Mac answers it.
    static var printers: [String: Any] {
        if Fixtures.set == "monitoring-printer" {
            var catalog = Fixtures.catalog
            var rows = catalog["destinations"] as! [[String: Any]]
            rows[0]["name"] = "Workshop (status only)"
            rows[0]["state"] = "busy"
            rows[0]["capabilities"] = [
                "statusOnly": true, "progress": true, "layers": true, "camera": "none", "filaments": "none",
                "pause": false, "resume": false, "cancel": false, "quality": false, "strength": false,
                "multiColour": false, "copies": false, "layerPauses": false, "materialChoice": false, "missing": [],
                "server": ["name": Fixtures.p1sBackend, "version": "1.1.117"]
            ] as [String: Any]
            catalog["destinations"] = rows
            return catalog
        }
        if Fixtures.set == "offline-printer" {
            var catalog = Fixtures.catalog
            var rows = catalog["destinations"] as! [[String: Any]]
            rows[0]["state"] = "offline"
            catalog["destinations"] = rows
            return catalog
        }
        if ["h3c-docks", "plate-offline-default"].contains(Fixtures.set) {
            var catalog = Fixtures.catalog
            var rows = catalog["destinations"] as! [[String: Any]]
            if Fixtures.set == "h3c-docks" { rows[0]["name"] = "H3C" }
            else {
                // The default printer is off, and another one can lay out a plate.
                rows[0]["state"] = "offline"
                var caps = rows[1]["capabilities"] as! [String: Any]
                caps["plateLayout"] = true; caps["plateFilamentLimit"] = 9
                rows[1]["name"] = "H3C"; rows[1]["capabilities"] = caps
            }
            catalog["destinations"] = rows
            return catalog
        }
        if Fixtures.set == "plate-together" {
            var catalog = Fixtures.catalog
            var rows = catalog["destinations"] as! [[String: Any]]
            var caps = rows[0]["capabilities"] as! [String: Any]
            caps["plateLayout"] = true
            caps["plateFilamentLimit"] = 9
            rows[0]["name"] = "H3C"
            rows[0]["capabilities"] = caps
            catalog["destinations"] = rows
            return catalog
        }
        return catalog
    }

    /// Every Mac setting, as KAN-214's settings.md shows them.
    static let settings: [String: Any] = [
        "milestones": "50",
        "notifications": ["mac": ["pass.ready": true, "print.milestone": false], "devices": ["0b6f0f43-7c35-4b8a-9a3c-8f0b4c4b2a99": ["print.started": false]]],
        "general": ["openAtLogin": true, "showInDock": true, "keepAwake": true, "autoUpdateMcps": true],
        "ai": ["revision": "6f1c1b6e-2d1e-4c3a-9a51-0e7a0b9e1aa1", "choice": ["kind": "claude-code"], "check": ["state": "connected"]],
        "fusion": ["state": "not-set-up", "message": "Not set up. Set Up installs the Fusion add-in."],
        "cad": ["state": "not-set-up", "message": "Not set up yet.", "server": "bambu-printer-mcp", "canSetUp": true,
                "size": "Set Up downloads about 367 MB and uses about 1.6 GB on this computer."],
    ]
    static let devices: [[String: Any]] = [
        ["deviceId": "0b6f0f43-7c35-4b8a-9a3c-8f0b4c4b2a99", "deviceName": "David's iPhone", "current": true, "model": "iPhone18,2"],
        ["deviceId": "1b6f0f43-7c35-4b8a-9a3c-8f0b4c4b2a98", "deviceName": "David's iPad", "model": "iPad16,3", "lastSeenAt": "2026-10-31T09:00:00Z"],
        ["deviceId": "2b6f0f43-7c35-4b8a-9a3c-8f0b4c4b2a97", "deviceName": "iPhone", "legacy": true],
    ]

    /// Only the printer with selectable spools offers trays in the sheet.
    static func filaments(for destination: String) -> [[String: Any]] {
        switch destination {
        case "mcp-garage", "mcp-ender": []
        default: filaments
        }
    }

    /// `-CounterpartFixtureSet spools-nine|spools-blocked|spools-none|spools-back` (#912): the P1S's place taken by a printer
    /// with nine loaded docks. All usable; five not usable now, the last only sensed; none usable; none while a `blocked`
    /// file is in the folder, then all nine. With `-colors` the mic mount has two colours, each with a spool of its own.
    /// `spools-external`: the second is an external spool loaded by hand, and one print can use it beside the docks.
    static var spoolSet: String? { Fixtures.set.hasPrefix("spools-") ? Fixtures.set.split(separator: "-").dropFirst().first.map(String.init) : nil }

    /// What that printer has loaded, its choices under `key`.
    static func docks(_ key: String) -> [String: Any] {
        let held = folder.map { FileManager.default.fileExists(atPath: $0.appending(path: "blocked").path) } ?? false
        let free = switch spoolSet { case "blocked": 4; case "none": 0; case "back": held ? 0 : 9; default: 9 }
        let colours = ["#141414", "#FAC71A", "#BFEBDB", "#6B7385", "#C1272D", "#2E6FBB", "#F4F4F4", "#7C4F35", "#3E8E41"]
        let names = ["Black", "Sunflower Yellow", "Teal", "Blue Gray", "Red", "Blue", "White", "Brown", "Green"]
        let all: [[String: Any]] = (0..<9).map { dock in
            ["slot": dock, "colour": colours[dock], "material": "PLA", "name": "\(names[dock]) PLA Basic", "filamentId": "GFA00", "destinationId": "current",
             "label": "Dock \(dock + 1)", "feed": "ams"]
        }
        var usable = Array(all[..<free])
        if !usable.isEmpty { usable[0]["suggested"] = true }
        if spoolSet == "external" {
            usable[1].merge(["label": "External", "feed": "external", "manualFeedNote": "Load this spool by hand before you print."]) { $1 }
        }
        var blocked = all[free...].map { $0.merging(["reason": "The printer hasn’t verified this dock’s hotend."]) { $1 } }
        // Sensed, with no details: only what the companion always sends.
        if free == 4 { blocked[4] = ["slot": 8, "label": "Dock 9", "feed": "ams", "destinationId": "current", "reason": "The printer senses a spool here but can’t say what it is."] }
        var reply: [String: Any] = [key: usable, "unavailable": blocked]
        if free == 0 { reply["problem"] = "No loaded spool can print this now." }
        if spoolSet == "external", key == "trays" { reply["mixedFeeds"] = true }
        return reply
    }

    /// `-CounterpartFixtureSet h3c-docks`: nine AMS-3H docks with mixed nozzles, translucent and clear spools among them, one
    /// not usable now, and a separate external feed, in bambu-printer-mcp's words.
    static let h3cDocks: [String: Any] = {
        let spools: [(String, String, String)] = [
            ("#141414FF", "PLA", "Black PLA Basic"), ("#FAC71AFF", "PLA", "Sunflower Yellow PLA Basic"), ("#F48FB180", "PETG", "Translucent Pink PETG Translucent"),
            ("#BFEBDB80", "PETG", "Translucent Teal PETG Translucent"), ("#00000000", "PETG", "Clear PETG Translucent"), ("#C1272DFF", "PLA", "Red PLA Basic"),
            ("#2E6FBBFF", "PLA", "Blue PLA Basic"), ("#F4F4F4FF", "ASA", "White ASA"), ("#3E8E41FF", "PLA", "Green PLA Basic"),
        ]
        var usable: [[String: Any]] = spools.enumerated().map { index, spool in
            ["slot": 28 + index, "colour": spool.0, "material": spool.1, "name": spool.2, "filamentId": spool.1 == "PLA" ? "GFA00" : "GFG01", "destinationId": "current",
             "label": "AMS-3H \(index + 1) · \([2, 5].contains(index) ? "0.6 mm High Flow" : "0.4 mm Standard")", "feed": "ams"]
        }
        let blocked = usable.remove(at: 7).merging(["reason": "This dock’s hotend is unverified. Re-read it in Bambu Studio, then refresh the spools."]) { $1 }
        usable[0]["suggested"] = true
        usable.append(["slot": 248, "colour": "#7C4F35FF", "material": "TPU", "name": "Brown TPU 85A", "filamentId": "GFU00", "destinationId": "current", "label": "8-Ext", "feed": "external"])
        return ["filaments": usable, "unavailable": [blocked]]
    }()

    /// What a printer reports loaded, with the slots declared on this run in place of what was there.
    static func loaded(_ destination: String, declared: [Int: [String: Any]?]) -> [String: Any] {
        var reply: [String: Any] = Fixtures.set == "h3c-docks" && destination == "current" ? h3cDocks
            : spoolSet != nil && destination == "current" ? docks("filaments") : ["filaments": filaments(for: destination)]
        for (slot, spool) in declared {
            for key in ["filaments", "unavailable"] {
                reply[key] = (reply[key] as? [[String: Any]])?.compactMap { row -> [String: Any]? in
                    guard row["slot"] as? Int == slot else { return row }
                    guard let spool else { return nil }
                    return row.merging(["colour": spool["colour"] ?? "", "material": spool["material"] ?? "", "name": spool["name"] ?? spool["material"] ?? ""]) { $1 }
                }
            }
        }
        return reply
    }

    static let filaments: [[String: Any]] = [
        // The printer MCP's words for each spool (label, name) and its feeds, as bambu-printer-mcp 1.1.63 reports them.
        ["slot": 0, "colour": "#141414", "material": "PLA", "name": "Black PLA Basic", "filamentId": "GFA00", "destinationId": "current", "suggested": true, "suggestion": "Black PLA is feeding the printer now.", "label": "A1", "feed": "ams"],
        ["slot": 1, "colour": "#FAC71A", "material": "PLA", "name": "Sunflower Yellow PLA Basic", "filamentId": "GFA00", "destinationId": "current", "label": "A2", "feed": "ams"],
        ["slot": 2, "colour": "#BFEBDB", "material": "PETG", "name": "Translucent Teal PETG Translucent", "filamentId": "GFG00", "destinationId": "current", "label": "A3", "feed": "ams"],
        ["slot": 3, "colour": "#6B7385", "material": "PLA", "name": "Blue Gray PLA Basic", "filamentId": "GFA00", "destinationId": "current", "label": "A4", "feed": "ams"],
    ]

    static let bottleAsk = "1af638c1-ec63-46fc-aa2f-e74cd29df231"
    /// The bottle project's picture as the Mac sends it now (#451): its scan alone on the stage, `bottle-picture.png`
    /// in the assets folder.
    static let bottlePicture = "pictures/scan-7d141985baea4404.png"

    /// Appends `<path> <bytes>` to `served.log` in the assets folder.
    static func logServed(_ path: String, bytes: Int, in folder: URL) {
        let log = folder.appending(path: "served.log")
        let line = Data("\(path) \(bytes)\n".utf8)
        if let handle = try? FileHandle(forWritingTo: log) { _ = try? handle.seekToEnd(); try? handle.write(contentsOf: line); try? handle.close() }
        else { try? line.write(to: log) }
    }

    /// David's "Wall holder for three" while it asked for the bottle's size (object.json of Mac project 30a2a33c).
    static func bottle(_ ago: (Double) -> Double) -> [String: Any] {
        var ask: [String: Any] = ["id": bottleAsk,
            "question": "Kroger doesn't publish this bottle's size. The scan reads about 64 mm wide, 32 mm thick and 107 mm tall. Can you confirm, or send ruler or caliper readings of those three?",
            "photo": "asks/\(bottleAsk).jpg", "region": ["x": 0.42, "y": 0.3, "width": 0.28, "height": 0.34],
            "answers": ["camera", "photos", "best-guess", "text"], "status": "open", "askedAtMs": ago(4)]
        if ProcessInfo.processInfo.environment["COUNTERPART_ASK_NO_PHOTO"] != nil { ask["photo"] = nil; ask["region"] = nil }
        // The same question as its own kind: the sizes to confirm or correct, as the Mac sends them now. The bottle
        // is waisted, so there are more than three and none is "width".
        if ProcessInfo.processInfo.environment["COUNTERPART_ASK_SIZES"] != nil {
            ask["kind"] = "sizes"; ask["answers"] = ["sizes", "text", "camera"]
            ask["question"] = "Kroger doesn't publish this bottle's size. Can you confirm or correct what the scan reads?"
            ask["sizes"] = [["id": "size-1", "label": "width at the widest point", "mm": 64, "from": "scan"],
                            ["id": "size-2", "label": "width at the waist", "mm": 53.5, "from": "scan"],
                            // The scan can't see the back: the Mac's own estimate (#622), never "from your scan".
                            ["id": "size-3", "label": "thickness", "mm": 32, "from": "estimate"],
                            ["id": "size-4", "label": "height to the cap tip", "mm": 107, "from": "scan"]]
        }
        // A kind this build doesn't know (a later Mac's question): the card must offer no answer at all.
        if let kind = ProcessInfo.processInfo.environment["COUNTERPART_ASK_KIND"] { ask["kind"] = kind }
        return ["id": ids.plush, "createdAtMs": ago(25), "updatedAtMs": ago(4), "state": "needs-closeup", "kind": "fit",
                "title": "Wall holder for three", "scan": "scan.usdz", "photos": [], "requestPhotos": [], "messages": [],
                "picture": bottlePicture, "pictures": ["scan": bottlePicture],
                "instructions": "Make something that holds three of these, on a wall. I don’t care if it’s in front of each other or side to side whatever makes more sense just need three of them in a holder thing that I screwed to drywall\n\nFit brief:\n- The scanned object is the thing the printed part must fit, hold, mount or adapt to. Do not print a copy of the scanned object itself.\n- Dimensions: identify the exact product and variant from the scan and photos, look up the manufacturer's published dimensions, and ask me to confirm the product and size before designing anything that depends on them. If you cannot identify it exactly, ask for caliper measurements or a photo with calipers instead of silently using the scan's size.",
                "capture": (1...130).map { String(format: "%04d.heic", $0) },
                "passes": [["startedAtMs": ago(20), "endedAtMs": ago(4), "status": "needs_closeup",
                            "summary": "This is a Kroger Hydrate water enhancer, 3.11 fl oz (92 mL), but Kroger doesn't publish the bottle's size."]],
                "question": ["closeup": "the bottle's size"], "ask": ask]
    }

    /// The file a fixture path serves, from the assets folder.
    static func file(_ path: String) -> String? {
        if path.hasSuffix("/asks/\(bottleAsk).jpg") { return "ask-bottle.jpg" }
        if path.hasSuffix("/" + bottlePicture) { return "bottle-picture.png" }
        if let range = path.range(of: #"/capture/[0-9]{4}\.heic$"#, options: .regularExpression) { return "bottle-capture/" + path[range].dropFirst("/capture/".count) }
        // #691: the parts-sign fixture's part meshes and its Mac pictures.
        if Fixtures.set == "parts-sign" {
            if path.hasSuffix("/current/parts/part-1.stl") { return "dad-part-1.stl" }
            if path.hasSuffix("/current/parts/part-2.stl") { return "dad-part-2.stl" }
            if path.hasSuffix("/pictures/part-dad.png") || path.hasSuffix("/pictures/together-dad.png") { return "dad-part.png" }
        }
        // The meshes the Mac serves, as David's records name them (#769): a page's model.stl, a multi-part design's merged
        // current/model.stl and the model.stl sealed beside a touched.3mf, an earlier design's touched.stl. Never a 3MF as an STL.
        // A merged mesh only where the project lists it, as the companion serves it (review of #770).
        if let range = path.range(of: #"/(current|versions/[0-9a-f-]{36})/model\.stl$"#, options: .regularExpression) {
            let mesh = String(path[range].dropFirst())
            let listed = objects().contains { object in
                let results = [object["current"]] + ((object["versions"] as? [[String: Any]]) ?? []).map { $0["result"] }
                return results.contains { result in
                    let result = result as? [String: Any]
                    return result?["mergedMesh"] as? String == mesh || result?["model"] as? String == mesh
                }
            }
            return listed ? "mic.stl" : nil
        }
        if path.hasSuffix("/model.stl") || path.hasSuffix("/touched.stl") { return "mic.stl" }
        if Fixtures.set == "ar-stage", path.contains("/scan/") { return "scan.usdz" }
        if path.hasSuffix("/pictures/scan-0123456789abcdef.png") || path.hasSuffix("/pictures/part-0123456789abcdef.png") { return "thumb-potato.png" }
        if path.hasSuffix("/camera.jpg") { return "bed.jpg" }
        if path.contains("/renders/mic.png") { return "thumb-mic.png" }
        if path.contains("/renders/potato.png") || path.contains("/asks/") || path.hasSuffix("/capture/potato.jpg") { return "thumb-potato.png" }
        if path.contains("/renders/clip.png") { return "bed.jpg" }
        if path.contains("/renders/live.png") { return "render-live.png" }
        if let range = path.range(of: #"/photos/(photo[1-4]\.jpg)$"#, options: .regularExpression) { return String(path[range].dropFirst("/photos/".count)) }
        return nil
    }
}

/// The move fixture changes its catalog and emits completion under the original installation ID.
actor FixtureLogin {
    private var choice = "automatic"
    private var revision = "6f1c1b6e-2d1e-4c3a-9a51-0e7a0b9e1aa1"

    func selected(_ body: Data?) -> (String, String) {
        if let body, let json = try? JSONSerialization.jsonObject(with: body) as? [String: Any],
           let ai = json["ai"] as? [String: Any], ai["expectedRevision"] as? String == revision,
           let kind = (ai["choice"] as? [String: String])?["kind"] {
            choice = kind
            revision = UUID().uuidString
        }
        return (choice, revision)
    }
}

actor FixtureMcpCopyState {
    private(set) var moved = false
    func accept() { moved = true }
}

actor FixtureSpareState {
    private var spools: [[String: Any]] = [
        ["id": "11111111-1111-4111-8111-111111111111", "material": "PLA Wood", "colour": "#3F231C", "opacity": "opaque", "name": "Walnut", "source": "manual"],
        ["id": "22222222-2222-4222-8222-222222222222", "material": "PETG", "colour": "#F48FB180", "opacity": "translucent", "name": "Rose Glass", "vendor": "Bambu Lab",
         "finish": "Translucent", "settings": ["nozzleTemp": 248, "bedTempTextured": 72, "maxVolumetricSpeed": 6], "source": "slicer-import"] as [String: Any],
        ["id": "33333333-3333-4333-8333-333333333333", "material": "PETG", "colour": "#00000000", "opacity": "clear", "name": "Window Clear", "vendor": "Polymaker",
         "settings": ["nozzleTemp": 250, "bedTempTextured": 75, "maxVolumetricSpeed": 5.5], "source": "manual"] as [String: Any],
        ["id": "44444444-4444-4444-8444-444444444444", "material": "PLA", "colour": "#2E6FBB", "opacity": "opaque", "name": "Fast Blue", "vendor": "Elegoo",
         "settings": ["nozzleTemp": 225, "bedTempTextured": 60, "maxVolumetricSpeed": 21], "source": "preset"] as [String: Any],
    ]
    /// The slots declared on this run, by printer; nil for a cleared one.
    private var slots: [String: [Int: [String: Any]?]] = [:]

    func list() -> [[String: Any]] { spools }
    /// Keeps everything it is sent, as the companion does.
    func save(_ body: [String: Any]) -> [[String: Any]] {
        let id = (body["id"] as? String) ?? UUID().uuidString.lowercased()
        var entry = body
        entry["id"] = id
        entry["colour"] = (body["colour"] as? String ?? "#808080").uppercased()
        if let idx = spools.firstIndex(where: { ($0["id"] as? String) == id }) { spools[idx] = entry }
        else { spools.append(entry) }
        return spools
    }
    func remove(_ id: String) -> [[String: Any]] {
        spools.removeAll { ($0["id"] as? String)?.lowercased() == id.lowercased() }
        return spools
    }

    static let presets: [[String: Any]] = [
        ["id": "Bambu PLA Basic @BBL H3C", "displayName": "Bambu PLA Basic", "vendor": "Bambu Lab", "material": "PLA", "source": "system", "filamentId": "GFA00", "defaultOpacity": "opaque",
         "settings": ["nozzleTempInitial": 220, "nozzleTemp": 220, "nozzleTempMin": 190, "nozzleTempMax": 240, "bedTempTexturedInitial": 55, "bedTempTextured": 55, "maxVolumetricSpeed": 21, "flowRatio": 0.98, "fanMinSpeed": 100, "fanMaxSpeed": 100] as [String: Any]],
        ["id": "Bambu PETG Translucent @BBL H3C", "displayName": "Bambu PETG Translucent", "vendor": "Bambu Lab", "material": "PETG", "source": "system", "filamentId": "GFG01", "defaultOpacity": "translucent",
         "settings": ["nozzleTempInitial": 245, "nozzleTemp": 245, "nozzleTempMin": 230, "nozzleTempMax": 260, "bedTempTextured": 70, "maxVolumetricSpeed": 8, "flowRatio": 0.95] as [String: Any]],
        ["id": "My Teal PETG @H3C", "displayName": "My Teal PETG", "vendor": "Overture", "material": "PETG", "source": "user", "inherits": "Generic PETG", "filamentId": "P1a2b3c4", "defaultColour": "#2FB5A080", "defaultOpacity": "translucent",
         "settings": ["nozzleTempInitial": 250, "nozzleTemp": 248, "nozzleTempMin": 230, "nozzleTempMax": 270, "bedTempTexturedInitial": 75, "bedTempTextured": 72, "maxVolumetricSpeed": 6, "flowRatio": 0.95,
                      "fanMinSpeed": 20, "fanMaxSpeed": 40, "retractionLength": 0.8, "zHop": 0.4, "wipe": true, "dryingTemp": 65, "dryingHours": 8] as [String: Any]],
    ]
    static let fallbackDefaults: [String: [String: Any]] = [
        "PLA": ["nozzleTempInitial": 220, "nozzleTemp": 220, "nozzleTempMin": 190, "nozzleTempMax": 240, "bedTempTextured": 55, "maxVolumetricSpeed": 15],
        "PETG": ["nozzleTempInitial": 250, "nozzleTemp": 245, "nozzleTempMin": 230, "nozzleTempMax": 270, "bedTempTextured": 70, "maxVolumetricSpeed": 10],
        "PETG TRANSLUCENT": ["nozzleTempInitial": 250, "nozzleTemp": 248, "nozzleTempMin": 230, "nozzleTempMax": 270, "bedTempTextured": 72, "maxVolumetricSpeed": 6],
        "ABS": ["nozzleTempInitial": 260, "nozzleTemp": 260, "nozzleTempMin": 240, "nozzleTempMax": 280, "bedTempTextured": 90, "maxVolumetricSpeed": 15],
    ]

    /// Your own slicer presets that aren't in the library yet.
    func bringIn() -> (spools: [[String: Any]], imported: Int) {
        let known = Set(spools.compactMap { $0["basePreset"] as? String })
        let fresh = Self.presets.filter { $0["source"] as? String == "user" && !known.contains($0["id"] as? String ?? "") }
        for preset in fresh {
            _ = save(["material": preset["material"] ?? "PLA", "colour": preset["defaultColour"] ?? "#808080", "opacity": preset["defaultOpacity"] ?? "opaque", "name": preset["displayName"] ?? "",
                      "vendor": preset["vendor"] ?? "", "basePreset": preset["id"] ?? "", "settings": preset["settings"] ?? [:], "source": "slicer-import"])
        }
        return (spools, fresh.count)
    }

    func declared(_ destination: String) -> [Int: [String: Any]?] { slots[destination] ?? [:] }
    /// Sets or clears a slot; the MCP's words when it won't.
    func declare(_ destination: String, _ body: [String: Any]) -> String? {
        if body["external"] as? Bool == true { return "This printer takes no declaration for an external spool." }
        guard let unit = body["amsId"] as? Int, let tray = body["trayId"] as? Int else { return "Choose a slot." }
        let slot = unit == 32 ? 28 + tray : unit * 4 + tray
        if slot == (Fixtures.set == "h3c-docks" ? 28 : 0) { return "This slot holds a Bambu spool with a tag. The printer keeps what it read from it." }
        if body["clear"] as? Bool == true { slots[destination, default: [:]][slot] = .some(nil); return nil }
        guard let spool = spools.first(where: { $0["id"] as? String == body["libraryFilamentId"] as? String }) else { return "Choose a filament from your Filament Library first." }
        slots[destination, default: [:]][slot] = .some(spool)
        return nil
    }
}

private let fixtureSpares = FixtureSpareState()

/// The canned Mac.
struct FixtureTransport: HTTPTransport {
    let folder: URL

    func send(_ request: URLRequest, trust: TrustPolicy, limit: Int, resourceTimeout: TimeInterval) async throws -> HTTPReply {
        // An `offline` file in the folder: the Mac isn't answering. A UI test deletes it to bring the Mac back (Try Again).
        if FileManager.default.fileExists(atPath: folder.appending(path: "offline").path) { throw TransportError("network") }
        let path = request.url?.path ?? ""
        let method = request.httpMethod ?? "GET"
        // An `away-after-list` file (X100, the screenshot tool's `away`): the list answers once, then the Mac stops
        // answering. /healthz still answers, so the Mac's capabilities are known. Each other request fails after a beat,
        // so a page opened at launch reads its project after the list has landed. Deleting the file brings the Mac back.
        if FileManager.default.fileExists(atPath: folder.appending(path: "away-after-list").path), path != "/healthz" {
            let list = method == "GET" && path == "/v1/objects"
            if !(list && !Fixtures.listedOnce) {
                try await Task.sleep(for: .seconds(1.5))
                if FileManager.default.fileExists(atPath: folder.appending(path: "away-after-list").path) { throw TransportError("network") }
            }
            if list { Fixtures.listedOnce = true }
        }
        // `-CounterpartSlowScan <seconds>`: a scan file takes that long to come (a busy Mac over Wi-Fi), for pictures.
        let slow = UserDefaults.standard.double(forKey: "CounterpartSlowScan")
        if path.contains("/scan/"), slow > 0 { try await Task.sleep(for: .seconds(slow)) }
        // `-CounterpartSlowModel <seconds>`: the part's model takes that long to come (#606: the AR chip says it is coming).
        let slowModel = UserDefaults.standard.double(forKey: "CounterpartSlowModel")
        if path.hasSuffix("/model.stl"), slowModel > 0 { try await Task.sleep(for: .seconds(slowModel)) }
        // `-CounterpartSlowPictures <seconds>`: the Mac's pictures take that long too (review F4 on #525).
        let slowPictures = UserDefaults.standard.double(forKey: "CounterpartSlowPictures")
        // Renders too (a stage's still can be either): the stage stays "loading" for as long as a test looks, then the
        // picture comes (gate at 412ede2f: a render path skipped the wait and the stage was already "not available").
        if path.contains("/pictures/") || path.contains("/renders/"), slowPictures > 0 { try await Task.sleep(for: .seconds(slowPictures)) }
        func json(_ value: Any, _ status: Int = 200) -> HTTPReply { HTTPReply(status: status, body: (try? JSONSerialization.data(withJSONObject: value)) ?? Data()) }
        let objects = Fixtures.objects()
        func object(_ id: String) -> [String: Any]? { objects.first { $0["id"] as? String == id } }
        // The printer a project prints on, as the companion resolves it: its own, else the default.
        func printer(of id: String) -> String { object(id)?["printerDestinationId"] as? String ?? Fixtures.defaultPrinter }
        let parts = path.split(separator: "/").map(String.init)
        if path == "/healthz" { return json(["status": "ok", "protocolVersion": "0.1.0", "capabilities": ["genericConfirmations": Fixtures.macAnswers, "fitFields": true, "mcpUpdates": true, "mcpCopies": ["mcp-profile-copies.json", "mcp-printer-software.json"].contains { FileManager.default.fileExists(atPath: folder.appending(path: $0).path) }, "projectSettings": true, "projectRename": true, "makeFromScan": true, "makeFromScanPhotos": true, "makePlate": true, "filamentLibrary": true, "filamentPresets": true, "filamentProfiles": true, "printerFilaments": true, "printerSlotDeclare": true, "projectPreferences": true, "printCopies": true, "printLayerPauses": true, "printerChoices": true, "defaultPrinter": Fixtures.set != "default-older", "targetPrinterOnCreate": true, "objectCaptureImages": true, "captureForget": true, "captureOnAsk": true, "printerAdd": FileManager.default.fileExists(atPath: folder.appending(path: "printer-setup-phone.json").path)]]) }
        if path == "/v1/filaments" {
            if method == "GET" { return json(["spools": await fixtureSpares.list()]) }
            if method == "POST" || method == "PUT", let body = request.httpBody.flatMap({ try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }) {
                return json(["spools": await fixtureSpares.save(body)])
            }
            return json(["error": ["code": "invalid-request"]], 400)
        }
        if path == "/v1/filaments/presets", method == "GET" {
            return json(["slicer": "bambu-studio", "model": "h3c", "nozzleDiameter": "0.4", "presets": FixtureSpareState.presets, "fallbackDefaults": FixtureSpareState.fallbackDefaults])
        }
        if path == "/v1/filaments/import", method == "POST" {
            let result = await fixtureSpares.bringIn()
            return json(["spools": result.spools, "imported": result.imported])
        }
        if path.hasPrefix("/v1/objects/printers/"), parts.count == 5, parts[4] == "filaments" || parts[4] == "slot" {
            if parts[4] == "slot" {
                let body = request.httpBody.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] } ?? [:]
                if let refusal = await fixtureSpares.declare(parts[3], body) { return json(["error": ["code": "conflict", "message": refusal]], 409) }
            }
            let spools = Fixtures.loaded(parts[3], declared: await fixtureSpares.declared(parts[3]))
            return json(parts[4] == "slot" ? ["ok": true, "spools": spools] : spools)
        }
        if path.hasPrefix("/v1/filaments/"), method == "DELETE" {
            let id = String(path.dropFirst("/v1/filaments/".count))
            return json(["spools": await fixtureSpares.remove(id)])
        }
        if path == "/v1/objects/plate", method == "POST" {
            let plateId = "99999999-9999-4999-8999-999999999999"
            let now = Date().timeIntervalSince1970 * 1000
            let plate: [String: Any] = [
                "id": plateId, "title": "Combined plate", "kind": "fit", "state": "ready",
                "createdAtMs": now, "updatedAtMs": now, "photos": [], "passes": [],
                "printerDestinationId": "current",
                "current": ["model": "current/plate.3mf", "renders": [], "summary": "Combined plate",
                            "arrangedPlate": true,
                            "filaments": [["name": "Part 1"], ["name": "Part 2"]]],
            ]
            return json(["object": plate], 201)
        }
        let completingMove = FileManager.default.fileExists(atPath: folder.appending(path: "mcp-profile-copies-moved.json").path)
        if path == "/v1/printers/mcps" {
            if request.url?.query == "retry=1", method == "GET",
               let data = try? Data(contentsOf: folder.appending(path: "mcp-printer-software-retry.json")) {
                return HTTPReply(status: 200, body: data)
            }
            // #775: a whole `printers.mcps` answer (both packages), as the companion writes `mcp-printer-software-*.json`.
            if let data = try? Data(contentsOf: folder.appending(path: "mcp-printer-software.json")) { return HTTPReply(status: 200, body: data) }
            let moved = await Fixtures.mcpCopyState.moved
            let name = completingMove && moved ? "mcp-profile-copies-moved.json" : "mcp-profile-copies.json"
            return json(["packages": [try JSONSerialization.jsonObject(with: Data(contentsOf: folder.appending(path: name)))]])
        }
        // Add Printer: the companion's answers the companion and Android tests also read (printer-setup-phone.json).
        if path.hasPrefix("/v1/printers/setup/"), method == "POST",
           let data = try? Data(contentsOf: folder.appending(path: "printer-setup-phone.json")),
           let answers = try JSONSerialization.jsonObject(with: data) as? [String: Any] {
            let body = request.httpBody.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] } ?? [:]
            // As the companion does (PrinterFormSchema against the MCP's fields): a form carries a value only for a field its
            // kind declares, and every required one, so these fixtures catch a phone sending another kind's values.
            if ["check", "add"].contains(String(path.dropFirst("/v1/printers/setup/".count))), let printer = body["printer"] as? [String: Any], printer["folder"] == nil {
                if let expected = answers["expectedPrinter"] as? [String: String],
                   !expected.allSatisfy({ (printer[$0.key] as? String) == $0.value }) {
                    return json(["error": ["code": "invalid-request", "message": "The selected printer changed."]], 400)
                }
                let types = ((answers["discover"] as? [String: Any])?["options"] as? [String: Any])?["types"] as? [[String: Any]] ?? []
                let fields = (types.first { $0["printerType"] as? String == printer["printerType"] as? String }?["fields"] as? [[String: Any]]) ?? []
                let declared = Set(fields.compactMap { $0["name"] as? String })
                let stray = ["port", "serial", "model"].filter { printer[$0] != nil && !declared.contains($0) }
                let lacking = fields.filter { $0["required"] as? Bool == true && $0["name"] as? String != "secret" && ($0["name"] as? String).map { (printer[$0] as? String ?? "").isEmpty } == true }
                guard stray.isEmpty, lacking.isEmpty else {
                    return json(["error": ["code": "invalid-request", "message": "form fields", "sentence": "The form sent \(stray) and lacks \(lacking.compactMap { $0["label"] as? String })."]], 400)
                }
            }
            switch path.dropFirst("/v1/printers/setup/".count) {
            case "discover": return json(answers["discover"] ?? [:])
            case "check":
                // Check answers "Connected" only for the form the sheet filled in: discovery's address and the typed code.
                let printer = body["printer"] as? [String: Any] ?? [:]
                guard printer["folder"] != nil || (!(printer["host"] as? String ?? "").isEmpty && !(printer["secret"] as? String ?? "").isEmpty) else {
                    return json(["error": ["code": "invalid-request", "message": "incomplete form", "sentence": "Enter the access code."]], 400)
                }
                return json(answers["check"] ?? [:])
            case "obtain": return json(answers[body["session"] == nil ? "obtainPending" : "obtainApproved"] ?? [:])
            case "add":
                // The companion refuses a form without the key its MCP requires; so does this fixture.
                let printer = body["printer"] as? [String: Any] ?? [:]
                guard printer["folder"] != nil || !(printer["secret"] as? String ?? "").isEmpty else {
                    return json(["error": ["code": "invalid-request", "message": "missing secret", "sentence": "Enter the access code."]], 400)
                }
                return json(answers["add"] ?? [:])
            default: return json(["error": ["code": "not-found"]], 404)
            }
        }
        if path == "/v1/objects/printers" {
            // Review F3: `printers-slow` keeps the printer list waiting; `printers-refused` is a Mac that won't give it.
            if Fixtures.set == "printers-slow" { try await Task.sleep(for: .seconds(60)) }
            if Fixtures.set == "printers-refused" { return json(["error": ["code": "unavailable", "message": "refused"]], 503) }
            return json(Fixtures.printers)
        }
        // The default printer (#913), as the companion answers: the printers again, or its own sentence.
        if path.hasPrefix("/v1/objects/printers/"), path.hasSuffix("/default"), method == "POST" {
            let id = parts[3]
            guard (Fixtures.catalog["destinations"] as? [[String: Any]] ?? []).contains(where: { $0["id"] as? String == id }) else {
                return json(["error": ["code": "not-found", "message": "The requested item is no longer available"]], 404)
            }
            if Fixtures.set == "default-refused" {
                return json(["error": ["code": "conflict", "message": "Counterpart couldn’t save the default printer. Try again."]], 409)
            }
            Fixtures.defaultPrinter = id
            return json(Fixtures.printers)
        }
        if path.hasPrefix("/v1/objects/printers/"), path.hasSuffix("/route") {
            guard path.contains("/current/") else { return json(["route": NSNull()]) }
            if method == "PUT", let body = request.httpBody.flatMap({ try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }), let route = body["route"] as? String {
                if body["setup"] as? Bool == true, route == "open_bamboo_networking" { Fixtures.p1sObnInstalled = true }
                Fixtures.p1sRoute = route
            }
            return json(["route": Fixtures.route])
        }
        if path.hasPrefix("/v1/objects/printers/"), path.hasSuffix("/mcp"), method == "PUT" {
            if let body = request.httpBody.flatMap({ try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }), let backend = body["backend"] as? String { Fixtures.p1sBackend = backend }
            return json(["destinationId": "current"])
        }
        if path.hasPrefix("/v1/objects/printers/"), path.hasSuffix("/camera.jpg") {
            guard path.contains("/current/") else { return json(["error": ["code": "not-found", "message": "This printer has no camera"]], 404) }
            var reply = HTTPReply(status: 200, body: try Data(contentsOf: folder.appending(path: "bed.jpg")))
            reply.headers["X-Captured-At"] = ISO8601DateFormatter().string(from: Date().addingTimeInterval(-3))
            return reply
        }
        if path == "/v1/settings" {
            let (selection, revision) = await Fixtures.ai.selected(method == "PATCH" ? request.httpBody : nil)
            let logins = [
                ["kind": "codex-cli", "provider": "Codex", "label": "GPT-6.3 Astra"],
                ["kind": "antigravity-cli", "provider": "Antigravity", "label": "Gemini 4 Neon"],
                ["kind": "claude-code", "provider": "Claude Code", "label": "Opus 5.5"]
            ]
            let kind = selection == "automatic" ? "codex-cli" : selection
            var reply = Fixtures.settings
            reply["ai"] = ["revision": revision, "choice": ["kind": kind], "logins": logins, "automatic": selection == "automatic",
                           "modelLabel": logins.first { $0["kind"] == kind }?["label"] ?? ""] as [String: Any]
            return json(["settings": reply])
        }
        if path == "/v1/devices" && method == "GET" { return json(["devices": Fixtures.devices]) }
        if path.hasPrefix("/v1/devices/") && method == "DELETE" { return json(["removed": true]) }
        if path == "/v1/settings/cad" {
            // As it is once the computer has set the engine up by itself: ready, with Take Out.
            if ProcessInfo.processInfo.environment["COUNTERPART_CODE_ENGINE"] == "ready" {
                return json(["cad": ["state": "ready", "message": "Ready. New designs and scan cleanups use it.", "server": "bambu-printer-mcp",
                                     "canSetUp": true, "canTakeOut": true, "size": "Uses 518 MB on this computer."] as [String: Any]])
            }
            return json(["cad": Fixtures.settings["cad"]!])
        }
        // The code design engine's Set Up: the computer starts it and the row follows its progress.
        if path == "/v1/settings/cad/setup" && method == "POST" {
            var settings = Fixtures.settings
            let body = request.httpBody.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] } ?? [:]
            if body["remove"] as? Bool == true {
                settings["cad"] = ["state": "not-set-up", "message": "Taken out. Set it up to design parts and clean up scans again.", "server": "bambu-printer-mcp",
                                   "canSetUp": true, "size": "Set Up downloads about 280 MB and uses about 550 MB on this computer."] as [String: Any]
                return json(["settings": settings])
            }
            settings["cad"] = ["state": "setting-up", "message": "Setting up… 0 s so far.", "seconds": 0, "server": "bambu-printer-mcp", "canSetUp": false]
            return json(["settings": settings])
        }
        if path.hasPrefix("/v1/settings/") && method == "POST" { return json(["check": ["state": "checking"]]) }
        if path.hasPrefix("/v1/printers/mcp/"), method == "POST" {
            // What the companion was asked, for UI tests to check (one line per request).
            let log = folder.appending(path: "mcp-update-requests.log")
            if !FileManager.default.fileExists(atPath: log.path) { FileManager.default.createFile(atPath: log.path, contents: nil) }
            if let handle = try? FileHandle(forWritingTo: log) {
                defer { try? handle.close() }
                let line = path + " " + (String(data: request.httpBody ?? Data(), encoding: .utf8) ?? "") + "\n"
                _ = try? handle.seekToEnd()
                try? handle.write(contentsOf: Data(line.utf8))
            }
        }
        if completingMove, path.hasPrefix("/v1/printers/mcp/"), method == "POST" { await Fixtures.mcpCopyState.accept() }
        if path.hasPrefix("/v1/printers/mcp/"), method == "POST", FileManager.default.fileExists(atPath: folder.appending(path: "mcp-update-waiting.json").path) { return HTTPReply(status: 200, body: try Data(contentsOf: folder.appending(path: "mcp-update-waiting.json"))) }
        if path.hasPrefix("/v1/printers/mcp/") && method == "POST" { return json(["update": ["mcpId": "mcp-3d", "state": "waiting", "fromVersion": "1.2.9", "toVersion": "1.2.22"]]) }
        if path == "/v1/events", completingMove {
            try await Task.sleep(for: .milliseconds(200))
            let moved = await Fixtures.mcpCopyState.moved
            let after = URLComponents(url: request.url!, resolvingAgainstBaseURL: false)?.queryItems?.first { $0.name == "after" }?.value.flatMap(Int.init) ?? 0
            let recorded = try JSONSerialization.jsonObject(with: Data(contentsOf: folder.appending(path: "mcp-copy-update-events.json"))) as! [[String: Any]]
            let events = moved ? recorded.filter { $0["type"] as? String == "mcp.update.done" && ($0["seq"] as? Int ?? 0) > after } : []
            return json(["events": events, "next": moved ? 2 : 0, "latest": moved ? 2 : 0, "truncated": false, "reset": false])
        }
        if path == "/v1/events" { return json(["error": ["code": "not-found", "message": "Not found"]], 404) }
        if path == "/v1/objects" && method == "GET" { return json(["objects": objects]) }
        if parts.count >= 3, parts[0] == "v1", parts[1] == "objects" {
            if parts.count == 4 && parts[2] == "printers" { return json(["error": ["code": "not-found"]], 404) }
            let id = parts[2]
            if parts.count == 3 {
                if method == "DELETE" { return json(["deleted": true]) }
                return object(id).map { json(["object": $0]) } ?? json(["error": ["code": "not-found"]], 404)
            }
            if parts[3] == "cancel-pass", method == "POST", var cancelled = object(id) {
                let now = Date().timeIntervalSince1970 * 1000
                cancelled["state"] = "failed"
                cancelled["failure"] = "Cancelled."
                cancelled["passes"] = [["startedAtMs": now - 60_000, "endedAtMs": now, "status": "cancelled", "words": "Cancelled"]]
                cancelled["status"] = ["phase": "failed", "text": "Cancelled", "symbol": "xmark.circle", "tint": "red"]
                return json(["object": cancelled])
            }
            if parts[3] == "plate-selection", method == "POST",
               let body = request.httpBody.flatMap({ try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }),
               let index = body["plateIndex"] as? Int, (0..<6).contains(index) {
                Fixtures.plateChanged = Fixtures.plateChanged || index != Fixtures.selectedPlate
                Fixtures.selectedPlate = index
                return json(["object": Fixtures.objects()[0]])
            }
            if parts[3] == "settings", method == "PATCH",
               let body = request.httpBody.flatMap({ try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }) {
                if let status = body["status"] as? String { Fixtures.statuses[id] = status }
                if let title = body["title"] as? String { Fixtures.titles[id] = title }
                Fixtures.projectPreferences[id, default: [:]].merge(body) { $1 }
                return Fixtures.objects().first { $0["id"] as? String == id }.map { json(["object": $0]) } ?? json(["error": ["code": "not-found"]], 404)
            }
            if parts[3] == "duplicate", method == "POST", var copied = object(id) {
                let copyId = UUID().uuidString.lowercased()
                copied["id"] = copyId; copied["title"] = String((copied["title"] as? String ?? "Project").prefix(114)) + " copy"
                copied["state"] = "ready"; copied["passes"] = [] as [Any]
                for key in ["print", "ask", "outcome", "archived", "pendingFollowup", "pendingPhotos", "messages"] { copied[key] = nil }
                var settings = copied["settings"] as? [String: Any] ?? [:]
                settings["status"] = "not-printed"; settings["archived"] = false; copied["settings"] = settings
                Fixtures.duplicates.append(copied)
                return json(["object": copied], 201)
            }
            // Make something else from this scan (design §3.3): a new project of the chosen kind holding a copy of this one's
            // scan, as the companion answers once the copy is in and its pass has started.
            if parts[3] == "make-from-scan", method == "POST", let source = object(id), source["scan"] != nil,
               let body = request.httpBody.flatMap({ try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }),
               let kind = body["kind"] as? String, ["fit", "copy"].contains(kind) {
                let ms = Date().timeIntervalSince1970 * 1000, words = body["instructions"] as? String ?? ""
                let sourceTitle = source["title"] as? String ?? "Project"
                var made: [String: Any] = ["id": UUID().uuidString.lowercased(), "createdAtMs": ms, "updatedAtMs": ms, "state": "touching-up", "kind": kind,
                                           "title": words.isEmpty ? "\(sourceTitle) copy" : String(words.prefix(1).uppercased() + words.dropFirst()),
                                           "messages": [Any](), "photos": source["photos"] ?? [Any](), "scanFrom": ["id": id, "title": sourceTitle],
                                           "passes": [["startedAtMs": ms, "trigger": "new", "stages": [["id": "working", "words": "Designing it", "startedAtMs": ms, "typicalSec": 600]]]],
                                           "status": ["phase": "working", "text": "Your Mac is working · Designing it", "symbol": "wand.and.sparkles", "tint": "blue"]]
                if !words.isEmpty { made["instructions"] = words }
                if let fit = body["fit"] { made["fit"] = fit }
                if let destinationId = body["destinationId"] as? String, !destinationId.isEmpty {
                    made["printerDestinationId"] = destinationId
                }
                for key in ["scan", "scanFiles", "scanSource", "capture", "picture", "pictures"] { made[key] = source[key] }
                Fixtures.duplicates.append(made)
                return json(["object": made], 201)
            }
            if parts[3] == "make-from-scan" { return json(["error": ["code": "invalid-state", "message": "This project has no scan to make something from."]], 409) }
            if parts[3] == "filaments" {
                if Fixtures.set == "retry-spools", !Fixtures.missedFilamentRead {
                    Fixtures.missedFilamentRead = true
                    return json(["error": ["code": "invalid-state", "message": "Couldn't read the loaded spools."]], 409)
                }
                if Fixtures.spoolSet != nil, printer(of: id) == "current" { return json(Fixtures.docks("filaments")) }
                return json(Fixtures.loaded(printer(of: id), declared: await fixtureSpares.declared(printer(of: id))))
            }
            if parts[3] == "colour-mapping" {
                if Fixtures.set == "parts-sign" {
                    return json(["filaments": [
                        ["index": 1, "name": "Base", "colour": "#C9A26B", "slot": 2, "distance": 0, "verdict": "same-colour"],
                        ["index": 2, "name": "Letters and inscription", "colour": "#1A1A1A", "slot": 0, "distance": 0, "verdict": "same-colour"]
                    ], "trays": [
                        ["slot": 0, "colour": "#1A1A1A", "material": "PLA", "name": "Matte Charcoal Black PLA Basic", "filamentId": "GFA00", "label": "A1", "destinationId": "current", "feed": "ams"],
                        ["slot": 2, "colour": "#C9A26B", "material": "PLA", "name": "PLA Basic", "filamentId": "GFA00", "label": "A3", "destinationId": "current", "feed": "ams"]
                    ], "modelVersion": "fixture-sign-v1"])
                }
                // Its letters are proposed on dock 7, which `spools-blocked-colors` blocks (#912).
                if Fixtures.spoolSet != nil, printer(of: id) == "current" {
                    return json(Fixtures.docks("trays").merging(["filaments": [["index": 1, "name": "body", "colour": "#141414", "material": "PLA", "slot": 0, "distance": 0, "verdict": "same-colour"],
                                                                               ["index": 2, "name": "letters", "colour": "#F4F4F4", "material": "PLA", "slot": 6, "distance": 0, "verdict": "same-colour"]],
                                                                 "modelVersion": "fixture-docks-v1"]) { $1 })
                }
                // A two-colour pick, as the printer MCP proposes it: body on the black spool, letters on the closest yellow.
                return json(["filaments": [["index": 1, "name": "body", "colour": "#111111", "material": "PLA", "slot": 0, "distance": 0.04, "verdict": "same-colour"],
                                           ["index": 2, "name": "letters", "colour": "#FFD200", "material": "PLA", "slot": 1, "distance": 0.12, "verdict": "closest",
                                            "note": "#FFD200 isn’t loaded. Closest loaded: A2 Sunflower Yellow PLA Basic."]],
                             "trays": Fixtures.filaments, "modelVersion": "fixture-3mf-v1"])
            }
            if parts[3] == "printer", method == "POST",
               let body = request.httpBody.flatMap({ try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }), let destination = body["destinationId"] as? String {
                Fixtures.chosenPrinters[id] = destination
                return json(["object": Fixtures.objects().first { $0["id"] as? String == id } ?? [:]])
            }
            // `default-moves` (#913): the default changed on the Mac just before Print. The companion refuses a print whose
            // preview was for another printer, in its own words, and prints once the two agree.
            if parts.count == 4, parts[3] == "print", method == "POST", Fixtures.set == "default-moves" {
                Fixtures.defaultPrinter = "mcp-garage"
                let asked = request.httpBody.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
                guard asked?["expectedDestinationId"] as? String == printer(of: id) else {
                    return json(["error": ["code": "conflict", "message": "The printer changed after the preview. Check the new preview, then print."]], 409)
                }
            }
            // `spools-external`: as the companion does, a preview or print whose spools don't come back with the loading note
            // they were listed with is refused.
            if Fixtures.spoolSet == "external", ["estimate", "print"].contains(parts[3]), method == "POST" {
                let asked = request.httpBody.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
                var sent = asked?["filaments"] as? [[String: Any]] ?? []
                if let one = asked?["filament"] as? [String: Any] { sent.append(one) }
                let listed = Fixtures.docks("trays")["trays"] as? [[String: Any]] ?? []
                for spool in sent {
                    let tray = listed.first { $0["slot"] as? Int == spool["slot"] as? Int }
                    guard spool["manualFeedNote"] as? String == tray?["manualFeedNote"] as? String else {
                        return json(["error": ["code": "invalid-state", "message": "How a chosen spool loads changed. Check the preview again."]], 409)
                    }
                }
            }
            if parts.count == 5, parts[3] == "estimate", parts[4] == "cached", method == "POST" {
                return json(["status": "miss"])
            }
            if parts.count == 4, parts[3] == "estimate", method == "POST" {
                Fixtures.logServed("POST \(path)", bytes: request.httpBody?.count ?? 0, in: folder)
                let asked = request.httpBody.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
                let destination = asked?["destinationId"] as? String ?? printer(of: id)
                let seconds: Double = destination == "mcp-garage" ? 3900 : destination == "mcp-ender" ? 6480 : 4320
                // As the real companion answers since #321: the sliced file's SHA-256 and the MCP's two pictures of it,
                // drawn from that same file. Print sends only a slice whose pictures the sheet showed.
                let sha = "f1c7e5a0b2d4c6e8f0a1b3c5d7e9f1a3b5c7d9e1f3a5b7c9d1e3f5a7b9c1d3e5"
                let png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
                var answer: [String: Any] = ["destinationId": destination, "quality": "standard", "strength": "standard", "seconds": seconds, "grams": 22, "layers": 212,
                             "layerHeightMm": 0.2, "infillPercent": 15, "wallLoops": 2, "slicedAt": ISO8601DateFormatter().string(from: Date()),
                             "sliceSha256": sha,
                             "preview": ["sha256": sha, "views": [
                                ["name": "top", "label": "Top, as it sits on the bed", "png": png, "width": 1, "height": 1],
                                ["name": "bed_side", "label": "Bed side, turned over toward you", "png": png, "width": 1, "height": 1]]]]
                if let body = request.httpBody.flatMap({ try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }),
                   let spool = body["filament"] as? [String: Any], body["colour"] == nil,
                   spool["slot"] as? Int == 2, spool["material"] as? String == "PETG",
                   spool["colour"] as? String == "#BFEBDB", spool["filamentId"] as? String == "GFG00",
                   spool["destinationId"] as? String == destination {
                    answer["spoolNote"] = "Printing from A3."
                }
                if destination == "mcp-garage" {
                    answer["spoolNote"] = "Check the loaded spool against the preset."
                    answer["slicerWarning"] = "Review the overhang."
                }
                return json(answer)
            }
            if parts[3] == "passes" {
                return json(["activity": [
                    ["atMs": Date().timeIntervalSince1970 * 1000 - 60_000, "kind": "message", "text": "Photo 3 shows stitches on the left side the scan smoothed over. Restoring them there only."],
                    ["atMs": Date().timeIntervalSince1970 * 1000 - 50_000, "kind": "tool", "text": "look  photo-3.jpg  left side, stitch rows"],
                    ["atMs": Date().timeIntervalSince1970 * 1000 - 40_000, "kind": "tool", "text": "cad_run  select left side  (1,412 faces)"],
                    ["atMs": Date().timeIntervalSince1970 * 1000 - 30_000, "kind": "tool", "text": "cad_run  restore stitches  0.8 mm deep"],
                    ["atMs": Date().timeIntervalSince1970 * 1000 - 20_000, "kind": "tool", "text": "render  front, left  → compare with photo 3"],
                ]])
            }
            if method == "GET", Fixtures.set == "real", parts.count >= 4, let project = object(id) {
                // The companion's own paths: the model, renders by name, the scan, photos, capture frames, pictures.
                let rest = parts[3...].joined(separator: "/").removingPercentEncoding ?? ""
                let current = project["current"] as? [String: Any]
                let relative = rest == "model.stl" ? (current?["model"] as? String ?? "current/model.stl")
                    : rest.hasPrefix("renders/") ? ((current?["renders"] as? [String])?.first { $0.hasSuffix("/" + rest.dropFirst(8)) } ?? rest)
                    : rest
                if let data = try? Data(contentsOf: folder.appending(path: "objects/\(id)/\(relative)")) { return HTTPReply(status: 200, body: data) }
            }
            if method == "GET", let name = Fixtures.file(path) {
                let data = try Data(contentsOf: folder.appending(path: name))
                // Each picture served, one line with its size, so a UI test can count what a screen fetched.
                Fixtures.logServed(path, bytes: data.count, in: folder)
                var reply = HTTPReply(status: 200, body: data)
                if path.hasSuffix("camera.jpg") { reply.headers["X-Captured-At"] = ISO8601DateFormatter().string(from: Date().addingTimeInterval(-3)) }
                return reply
            }
            if method == "POST", let current = object(id) { return json(["object": current]) }
        }
        return json(["error": ["code": "not-found", "message": "Not found"]], 404)
    }
}
#endif
