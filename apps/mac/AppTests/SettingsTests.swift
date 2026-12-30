import XCTest
#if canImport(ControlKit)
import ControlKit
#endif

final class FusionSetupTests: XCTestCase {
    /// fusion_mcp_setup's structured result, as the printer MCP sends it in its text content.
    func testTheMCPsSetupAnswerIsRead() throws {
        let text = #"{"platform":"darwin","supported":true,"fusion":{"installed":true,"path":"/Applications/Autodesk Fusion.app"},"ready":true,"installed":{"addin":"already-current","port_agent":"installed","env":"written"}}"#
        let setup = try FusionSetup.Setup.from(MCPCall.Reply(isError: false, text: text, server: "bambu-printer-mcp"))
        XCTAssertEqual(setup, FusionSetup.Setup(fusionInstalled: true, fusionPath: "/Applications/Autodesk Fusion.app", ready: true, env: "written", server: "bambu-printer-mcp"))
        let missing = try FusionSetup.Setup.from(MCPCall.Reply(isError: false, text: #"{"fusion":{"installed":false,"path":null},"ready":false}"#))
        XCTAssertFalse(missing.fusionInstalled)
        XCTAssertNil(missing.fusionPath)
        XCTAssertThrowsError(try FusionSetup.Setup.from(MCPCall.Reply(isError: true, text: "The downloaded add-in didn't match the pinned version, so nothing was installed."))) {
            XCTAssertEqual(($0 as? FusionSetup.Failure)?.errorDescription, "Fusion setup didn't finish: The downloaded add-in didn't match the pinned version, so nothing was installed.")
        }
        XCTAssertThrowsError(try FusionSetup.Setup.from(MCPCall.Reply(isError: false, text: "not json")))
    }

    /// The companion runs fusion_mcp_setup on the printer MCP as it runs it (its Update override included).
    func testTheCompanionsAnswerBecomesTheMCPsReply() throws {
        let answer = FusionSetupReply(setup: .object(["fusion": .object(["installed": .bool(true), "path": .string("/A.app")]), "ready": .bool(true)]), server: "bambu-printer-mcp")
        let reply = try FusionSetup.Steps.reply(from: answer)
        XCTAssertEqual(try FusionSetup.Setup.from(reply), FusionSetup.Setup(fusionInstalled: true, fusionPath: "/A.app", ready: true, env: nil, server: "bambu-printer-mcp"))
        XCTAssertEqual(try FusionSetup.Steps.reply(from: FusionSetupReply(setup: nil, server: "bambu-printer-mcp", error: "macOS only")),
                       MCPCall.Reply(isError: true, text: "macOS only", server: "bambu-printer-mcp"))
        for name in ["bambu-printer-mcp", "mcp-3D-printer-server"] {
            XCTAssertThrowsError(try FusionSetup.Steps.reply(from: FusionSetupReply(setup: nil, server: name))) {
                XCTAssertEqual(($0 as? FusionSetup.Failure)?.errorDescription, "Update \(name) in Settings → Printers so it can set up Fusion, then press Set Up again.")
            }
        }
    }
}

final class DiagnosticsTests: XCTestCase {
    func testSecretsNeverLeaveInAnExport() {
        let env = "SCAN_TO_MAKE_PORT=9077\nBAMBU_ACCESS_CODE=12345678\nANTHROPIC_API_KEY=sk-ant\n# TOKEN=commented\nMCP_TRANSPORT=stdio"
        XCTAssertEqual(Diagnostics.redact(env:env),
                       "SCAN_TO_MAKE_PORT=9077\nBAMBU_ACCESS_CODE=<removed>\nANTHROPIC_API_KEY=<removed>\n# TOKEN=<removed>\nMCP_TRANSPORT=stdio")
        let json: [String: Any] = ["process": ["command": "/usr/bin/ssh", "env": ["BAMBU_TOKEN": "t", "MCP_TRANSPORT": "stdio"]], "selection": ["model": "p1s"]]
        let redacted = Diagnostics.redact(json:json) as! [String: Any]
        let env2 = (redacted["process"] as! [String: Any])["env"] as! [String: Any]
        XCTAssertEqual(env2["BAMBU_TOKEN"] as? String, "<removed>")
        XCTAssertEqual(env2["MCP_TRANSPORT"] as? String, "stdio")
        let log = "12:00 start BAMBU_TOKEN=synthetic-review-secret host=192.168.1.20\n{\"accessCode\": \"1234\", \"model\": \"p1s\"}\nAuthorization: Bearer abc.def-ghi\n"
        let clean = Diagnostics.redact(log:log)
        for secret in ["synthetic-review-secret", "1234", "abc.def-ghi"] { XCTAssertFalse(clean.contains(secret), secret) }
        XCTAssertTrue(clean.contains("host=192.168.1.20") && clean.contains("p1s"), "everything else stays readable")
        let url = "PRINTER_HOST=https://octo:hunter2@printer.example:5000/api"
        XCTAssertEqual(Diagnostics.redact(env:url), "PRINTER_HOST=https://<removed>@printer.example:5000/api")
        XCTAssertFalse(Diagnostics.redact(log:"connecting to http://user:pw@10.0.0.2").contains("pw"))
        XCTAssertEqual((Diagnostics.redact(json:["host": "http://a:b@h"]) as? [String: Any])?["host"] as? String, "http://<removed>@h")
    }

    // #799: the companion's part goes in as `companion/`, redacted again; a name that could leave the folder is left out.
    func testCompanionNamesStayInsideTheirFolder() {
        XCTAssertEqual(Diagnostics.safeRelativePath("mcp/P1S-bambu-printer-mcp/fulu/control-trace.log"), "mcp/P1S-bambu-printer-mcp/fulu/control-trace.log")
        for bad in ["", "/etc/passwd", "../escape.txt", "mcp/../../x", "a//b", "./a", "a\\b", "line\nbreak"] { XCTAssertNil(Diagnostics.safeRelativePath(bad), bad) }
    }

    private func unzip(_ zip: URL) throws -> URL {
        let out = FileManager.default.temporaryDirectory.appendingPathComponent("diag-out-\(UUID().uuidString)")
        let process = Process()
        process.executableURL = URL(fileURLWithPath:"/usr/bin/ditto")
        process.arguments = ["-x", "-k", zip.path, out.path]
        try process.run(); process.waitUntilExit()
        XCTAssertEqual(process.terminationStatus, 0)
        return out
    }

    private func everything(in folder: URL) -> [String: String] {
        var files: [String: String] = [:]
        let enumerator = FileManager.default.enumerator(at:folder, includingPropertiesForKeys:[.isRegularFileKey])
        while let url = enumerator?.nextObject() as? URL {
            guard (try? url.resourceValues(forKeys:[.isRegularFileKey]))?.isRegularFile == true else { continue }
            files[String(url.path.dropFirst(folder.path.count + 1))] = (try? String(contentsOf:url, encoding:.utf8)) ?? ""
        }
        return files
    }

    func testExportAddsTheCompanionPartTheBuildAndNotes() async throws {
        let fm = FileManager.default
        let state = fm.temporaryDirectory.appendingPathComponent("diag-state-\(UUID().uuidString)")
        try fm.createDirectory(at:state.appendingPathComponent("logs"), withIntermediateDirectories:true)
        defer { try? fm.removeItem(at:state) }
        try "start BAMBU_TOKEN=synthetic-mac-secret login tester@example.com\n".write(to:state.appendingPathComponent("logs/companion.log"), atomically:true, encoding:.utf8)
        let zip = fm.temporaryDirectory.appendingPathComponent("diag-\(UUID().uuidString).zip")
        defer { try? fm.removeItem(at:zip) }
        let part = CompanionDiagnostics(files:[
            // As the companion sends it (already redacted); the Mac still removes value-shaped secrets it missed.
            .init(name:"events-tail.ndjson", content:"{\"seq\":1,\"token\":\"[redacted]\",\"by\":\"owner@example.com\"}\n", truncated:true),
            .init(name:"mcp/P1S-bambu-printer-mcp/fulu/control-trace.log", content:"serial=01P00A123456789 Authorization: Bearer synthetic-event-token mqtts://bblp:31415926@192.0.2.7\nkey sk-ant-api03-macplantedsecretabcdef jwt eyJhbGciOiJIUzI1NiJ9.eyJtYWMiOiJwbGFudGVkIn0.c2lnbWFjcGxhbnRlZA\n", truncated:false),
            .init(name:"../escape.txt", content:"outside", truncated:false),
        ], notes:["mcp-3D-printer-server 1.2.26 is too old to add its own diagnostics; update it in Settings → Printers."])
        let ok = await Diagnostics.export(state:state, to:zip) { part }
        XCTAssertTrue(ok)
        let out = try unzip(zip)
        defer { try? fm.removeItem(at:out) }
        let files = everything(in:out)
        let root = files.keys.first { $0.hasSuffix("/about.txt") }.map { String($0.dropLast("about.txt".count)) } ?? ""
        XCTAssertNotNil(files[root + "companion/events-tail.ndjson"])
        XCTAssertTrue(files[root + "companion/mcp/P1S-bambu-printer-mcp/fulu/control-trace.log"]?.contains("01P00A123456789") == true, "serials stay")
        XCTAssertFalse(files.keys.contains { $0.contains("escape") }, "a name with .. never lands anywhere")
        let notes = try XCTUnwrap(files[root + "notes.txt"])
        XCTAssertTrue(notes.contains("mcp-3D-printer-server 1.2.26 is too old to add its own diagnostics; update it in Settings → Printers."))
        XCTAssertTrue(notes.contains("left out"))
        XCTAssertTrue(notes.contains("companion/events-tail.ndjson holds only its newest part."))
        XCTAssertTrue(try XCTUnwrap(files[root + "about.txt"]).contains("(build "), "the build number, not only 2.0")
        let all = files.values.joined(separator:"\n")
        for secret in ["synthetic-mac-secret", "synthetic-event-token", "31415926", "tester@example.com", "owner@example.com", "sk-ant-api03-macplanted", "eyJtYWMiOiJwbGFudGVkIn0"] { XCTAssertFalse(all.contains(secret), secret) }
    }

    /// The companion's part arrives redacted: the Mac removes only value-shaped secrets again, so its JSON stays JSON
    /// and its words and `[set]` markers stay (#799 review).
    func testTheCompanionPartKeepsItsShape() {
        let event = "{\"seq\":1,\"passIndex\":2,\"words\":\"Failed to authenticate: Claude login\",\"BAMBU_ACCESS_CODE\": \"[set]\"}"
        XCTAssertEqual(Diagnostics.redact(companion:event), event)
        let leaky = "connect http://bblp:pw@192.0.2.7 Authorization: Bearer abc.def-ghi by tester@example.com scantomake://pair?c=secret"
        let clean = Diagnostics.redact(companion:leaky)
        for secret in ["pw@", "abc.def-ghi", "tester@example.com", "c=secret"] { XCTAssertFalse(clean.contains(secret), secret) }
        XCTAssertTrue(clean.contains("192.0.2.7"))
    }

    /// #813 review F1, F6: authorization schemes in any case; the Mac's own env and JSON lose commented secrets, emails
    /// and other people's home folders.
    func testValueShapedSecretsGoInAnyCaseAndTheMacsOwnFilesGetThemToo() {
        for line in ["authorization: basic dXNlcjpwYXNzd29yZA==", "authorization: digest abcdef0123456789", "Proxy-Authorization: BEARER abcDEF123456", "-----BEGIN CERTIFICATE-----\nMIIBszCCAVmgAwIBAgIUZZZ\n-----END CERTIFICATE-----", "cloned with ghp_A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6"] {
            for secret in ["dXNlcjpwYXNzd29yZA==", "abcdef0123456789", "abcDEF123456", "MIIBszCCAVmgAwIBAgIUZZZ", "ghp_A1b2"] { XCTAssertFalse(Diagnostics.redact(companion:line).contains(secret), line) }
        }
        let env = Diagnostics.redact(env:"#BAMBU_TOKEN=live-commented-secret\n# OWNER_EMAIL=someone@example.com\nNOTE=mail a.b+tag@example.co.uk\nPAIRING_PIN=482910")
        for secret in ["live-commented-secret", "someone@example.com", "a.b+tag@example.co.uk", "482910"] { XCTAssertFalse(env.contains(secret), secret) }
        let json = Diagnostics.redact(json:["process": ["command": "/Users/someoneelse/bin/node", "args": ["--owner", "x@example.com"]]]) as! [String: Any]
        let text = String(describing:json)
        XCTAssertFalse(text.contains("someoneelse") || text.contains("x@example.com"), text)
    }

    /// #813 review F3: a file that can't be written (a name that is also a folder, a part over 255 bytes) is a note; the
    /// export still saves, with the Mac's own logs.
    func testOneAwkwardFileNeverFailsTheWholeExport() async throws {
        let fm = FileManager.default
        let state = fm.temporaryDirectory.appendingPathComponent("diag-state-\(UUID().uuidString)")
        try fm.createDirectory(at:state.appendingPathComponent("logs"), withIntermediateDirectories:true)
        defer { try? fm.removeItem(at:state) }
        try "started\n".write(to:state.appendingPathComponent("logs/companion.log"), atomically:true, encoding:.utf8)
        let zip = fm.temporaryDirectory.appendingPathComponent("diag-\(UUID().uuidString).zip")
        defer { try? fm.removeItem(at:zip) }
        let part = CompanionDiagnostics(files:[
            .init(name:"mcp/x", content:"a file", truncated:false),
            .init(name:"mcp/x/y", content:"under a file", truncated:false),
            .init(name:"mcp/" + String(repeating:"n", count:300), content:"long", truncated:false),
            .init(name:"events-tail.ndjson", content:"{}", truncated:false),
        ], notes:[])
        let ok = await Diagnostics.export(state:state, to:zip) { part }
        XCTAssertTrue(ok)
        let out = try unzip(zip)
        defer { try? fm.removeItem(at:out) }
        let files = everything(in:out)
        XCTAssertTrue(files.keys.contains { $0.hasSuffix("/logs/companion.log") })
        XCTAssertTrue(files.keys.contains { $0.hasSuffix("/companion/events-tail.ndjson") })
        let notes = try XCTUnwrap(files.first { $0.key.hasSuffix("notes.txt") }?.value)
        XCTAssertTrue(notes.contains("companion/mcp/x/y couldn’t be written"), notes)
        XCTAssertTrue(notes.contains("named a file this export can’t use"), notes)
    }

    /// #813 re-review N3, N6, N10, N11: header lines go whole, Negotiate and %40 emails go, `pass` is a word of its own.
    func testHeaderLinesNegotiateEncodedEmailAndAWordBoundPass() {
        let header = Diagnostics.redact(companion:"Authorization: Digest username=\"taylorperson\", response=\"6629fae49393a05397450978507c4ef1\"\nnext line")
        XCTAssertFalse(header.contains("taylorperson") || header.contains("6629fae4"), header)
        XCTAssertTrue(header.contains("next line"))
        let pemAfterHeader = Diagnostics.redact(companion:"Authorization: Basic dXNlcjpw -----BEGIN CERTIFICATE-----\nMIIBszCCAVmg\n-----END CERTIFICATE-----")
        XCTAssertFalse(pemAfterHeader.contains("MIIBszCCAVmg"), pemAfterHeader)
        let other = Diagnostics.redact(companion:"negotiate TlRMTVNTUAABAAA12345 to=someone%40example.com")
        XCTAssertFalse(other.contains("TlRMTVNTUAABAAA12345") || other.contains("someone%40example.com"), other)
        let log = Diagnostics.redact(log:"{\"seq\":1,\"passIndex\":2} DB_PASS=hunter22 pass: hunter33")
        XCTAssertTrue(log.contains("\"passIndex\":2"), log)
        XCTAssertFalse(log.contains("hunter22") || log.contains("hunter33"), log)
    }

    func testLogTailPreservesAWholeBoundaryAndDiscardsUnlabelledValues() throws {
        let fm = FileManager.default
        let folder = fm.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try fm.createDirectory(at: folder, withIntermediateDirectories: true)
        defer { try? fm.removeItem(at: folder) }
        let log = folder.appendingPathComponent("agent.log")
        func tail(_ content: String, _ limit: Int) throws -> String {
            try Data(content.utf8).write(to: log)
            return try Diagnostics.logTail(log, limit: limit)
        }
        XCTAssertEqual(try tail("", 8), "")
        XCTAssertEqual(try tail("ok", 2), "ok")
        XCTAssertEqual(try tail("label token=do-not-share", 8), "")
        XCTAssertEqual(try tail("label token=do-not-share\nhealthy\n", 8), "healthy\n")
        XCTAssertEqual(try tail("old value\nhealthy\n", 10), "healthy\n")
        XCTAssertThrowsError(try Diagnostics.logTail(folder))
        let alias = folder.appendingPathComponent("foreign.log")
        try fm.createSymbolicLink(at: alias, withDestinationURL: log)
        XCTAssertThrowsError(try Diagnostics.logTail(alias))
        let logs = folder.appendingPathComponent("logs")
        try fm.createSymbolicLink(at: logs, withDestinationURL: folder)
        XCTAssertThrowsError(try Diagnostics.logTail(logs.appendingPathComponent("agent.log")))
    }

    func testLongUnbrokenLogTextDoesNotHideTheNextCredential() {
        let text = String(repeating: ".", count: 96 * 1024)
        let cleaned = Diagnostics.redact(log: text + "\nBAMBU_TOKEN=hidden\nmail person%40example.com")
        XCTAssertTrue(cleaned.hasPrefix(text))
        XCTAssertFalse(cleaned.contains("hidden") || cleaned.contains("person"))
    }

    /// #813 re-review N10: the Mac's own log, cut to its last 4 MB, starts at a whole line.
    func testATruncatedLogStartsAtAWholeLine() async throws {
        let fm = FileManager.default
        let state = fm.temporaryDirectory.appendingPathComponent("diag-state-\(UUID().uuidString)")
        try fm.createDirectory(at:state.appendingPathComponent("logs"), withIntermediateDirectories:true)
        defer { try? fm.removeItem(at:state) }
        let big = "label token=" + String(repeating:"q", count:4 * 1024 * 1024) + "\nkept-last-line\n"
        try big.write(to:state.appendingPathComponent("logs/companion.log"), atomically:true, encoding:.utf8)
        let zip = fm.temporaryDirectory.appendingPathComponent("diag-\(UUID().uuidString).zip")
        defer { try? fm.removeItem(at:zip) }
        let ok = await Diagnostics.export(state:state, to:zip) { CompanionDiagnostics(files:[], notes:[]) }
        XCTAssertTrue(ok)
        let out = try unzip(zip)
        defer { try? fm.removeItem(at:out) }
        XCTAssertEqual(everything(in:out).first { $0.key.hasSuffix("logs/companion.log") }?.value, "kept-last-line\n")
    }

    func testExportStillSucceedsWhenTheCompanionDoesNotAnswer() async throws {
        let fm = FileManager.default
        let state = fm.temporaryDirectory.appendingPathComponent("diag-state-\(UUID().uuidString)")
        try fm.createDirectory(at:state, withIntermediateDirectories:true)
        defer { try? fm.removeItem(at:state) }
        let zip = fm.temporaryDirectory.appendingPathComponent("diag-\(UUID().uuidString).zip")
        defer { try? fm.removeItem(at:zip) }
        struct Down: Error {}
        let ok = await Diagnostics.export(state:state, to:zip) { throw Down() }
        XCTAssertTrue(ok)
        let out = try unzip(zip)
        defer { try? fm.removeItem(at:out) }
        let files = everything(in:out)
        let notes = try XCTUnwrap(files.first { $0.key.hasSuffix("notes.txt") }?.value)
        XCTAssertTrue(notes.contains("couldn’t read the companion’s part"), notes)
        XCTAssertFalse(files.keys.contains { $0.contains("/companion/") })
    }
}

/// #827: the three states a fresh Mac can be in, each saying only what's missing, with its next step.
final class SetupNeedsTests: XCTestCase {
    func testEachStateSaysOnlyWhatIsMissing() {
        let none = SetupNeeds.lines(printers: 0, aiChosen: false)
        XCTAssertEqual(none.map(\.place), [.printers, .ai])
        XCTAssertEqual(none.first?.text, "In Settings › Printers, add your printer. Counterpart installs the printer software it needs.")
        XCTAssertEqual(none.first?.action, "Add a Printer…")
        // A printer and no AI is the beta's main path: printing an existing file needs no AI, so nothing says it does.
        let printerOnly = SetupNeeds.lines(printers: 1, aiChosen: false)
        XCTAssertEqual(printerOnly.map(\.place), [.ai])
        XCTAssertTrue(printerOnly[0].text.contains("Printing published models needs none of this."), printerOnly[0].text)
        XCTAssertEqual(SetupNeeds.lines(printers: 0, aiChosen: true).map(\.place), [.printers])
        XCTAssertEqual(SetupNeeds.lines(printers: 2, aiChosen: true), [])
        // Not known yet (the companion hasn't answered): nothing is claimed missing.
        XCTAssertEqual(SetupNeeds.lines(printers: nil, aiChosen: nil), [])
        for line in none + printerOnly { XCTAssertFalse(line.text.contains("Claude Code"), line.text) }
    }

    /// Settings → AI with no printer: Fusion's row says why in plain words, never "ControlRemoteError error 1".
    func testFusionWithNoPrinterSaysSoPlainly() {
        let refusal = ControlRemoteError(code: "unavailable", message: "Counterpart checks Fusion through your printer software. Add a printer in Settings › Printers, then check again.")
        let (state, words) = FusionSetup.Row.afterCheck(failed: refusal)
        XCTAssertEqual(state, .unavailable)
        XCTAssertEqual(words, refusal.message)
        let (other, plain) = FusionSetup.Row.afterCheck(failed: ControlRemoteError(code: "unavailable", message: ""))
        XCTAssertEqual(other, .unavailable)
        XCTAssertFalse(plain.contains("ControlRemoteError"), plain)
        XCTAssertEqual(FusionSetup.Row.afterCheck(failed: FusionSetup.Failure.busy).0, .unchecked)
        XCTAssertEqual(SetupNeeds.designGuide.absoluteString, "https://counterpart.dtmont.com/beta.html#cleanup")
    }
}

final class MacWhatsNewTests: XCTestCase {
    @MainActor func testAutoPresentsOnlyOnUpgradeAndRecordsFirstInstallBeforeSetup() {
        XCTAssertEqual(MacWhatsNew.launch(lastSeen: nil, usedBefore: false), .record)
        XCTAssertEqual(MacWhatsNew.launch(lastSeen: nil, usedBefore: true), .present)
        XCTAssertEqual(MacWhatsNew.launch(lastSeen: "2026.12", usedBefore: true), .present)
        XCTAssertEqual(MacWhatsNew.launch(lastSeen: MacWhatsNew.version, usedBefore: true), .nothing)

        let suite = "MacWhatsNewTests-\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer {
            defaults.removePersistentDomain(forName: suite)
            MacWhatsNew.pendingOpen = false
            MacWhatsNew.dueAtLaunch = false
        }

        // Fresh install: captureAtLaunch runs before onboarding writes setupFinished = true.
        // When setup finishes and MainWindow opens, What's New must NOT present.
        MacWhatsNew.captureAtLaunch(defaults)
        XCTAssertFalse(MacWhatsNew.dueAtLaunch)
        XCTAssertEqual(defaults.string(forKey: MacWhatsNew.seenKey), MacWhatsNew.version)
        defaults.set(true, forKey: "setupFinished")
        XCTAssertFalse(MacWhatsNew.consumeForMainWindow(defaults))
        XCTAssertFalse(MacWhatsNew.isDue(defaults))

        // Returning user upgrading from an older beta with setupFinished = true sees What's New once.
        defaults.removeObject(forKey: MacWhatsNew.seenKey)
        MacWhatsNew.captureAtLaunch(defaults)
        XCTAssertTrue(MacWhatsNew.dueAtLaunch)
        XCTAssertTrue(MacWhatsNew.consumeForMainWindow(defaults))
        XCTAssertEqual(defaults.string(forKey: MacWhatsNew.seenKey), MacWhatsNew.version)
        XCTAssertFalse(MacWhatsNew.consumeForMainWindow(defaults))

        // Login launch followed by reading What's New manually from Settings clears pending auto-presentation.
        defaults.set("2026.12", forKey: MacWhatsNew.seenKey)
        MacWhatsNew.captureAtLaunch(defaults)
        XCTAssertTrue(MacWhatsNew.dueAtLaunch)
        MacWhatsNew.markSeen(defaults)
        XCTAssertFalse(MacWhatsNew.dueAtLaunch)
        XCTAssertFalse(MacWhatsNew.consumeForMainWindow(defaults))
    }
}
