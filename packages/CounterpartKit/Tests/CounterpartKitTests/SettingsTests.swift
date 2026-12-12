import XCTest
@testable import CounterpartKit

/// Every Mac setting on the phone (PRD §5.9, docs/protocols/settings.md), the Mac's printer MCP updates
/// (PRD §8.10) and the phone's name on requests.
final class SettingsTests: XCTestCase {
    let full = #"""
    {"settings":{"milestones":"25-50-75",
      "notifications":{"mac":{"pass.ready":true,"print.milestone":false,"print.teleported":true},"devices":{"dev-1":{"print.started":false}}},
      "general":{"openAtLogin":true,"showInDock":false,"keepAwake":true},
      "ai":{"revision":"r1","choice":{"kind":"claude-code"},"check":{"id":"c","revision":"r1","state":"failed","outcome":"needs-gui-session"}},
      "fusion":{"state":"not-set-up","message":"Not set up. Set Up installs the Fusion add-in."},
      "cad":{"state":"ready","message":"Ready. New designs and scan cleanups use it.","server":"bambu-printer-mcp","canSetUp":true,"size":"Uses 1.4 GB on this computer.","result":{"ok":false,"message":"The MCP's sentence.","suggestion":"The MCP's suggestion.","refusal":{"status":"error","code":"cad-uv-missing","message":"The MCP's sentence."}}},
      "somethingNew":{"x":1}}}
    """#

    func testEverySettingDecodesAndAnOlderMacStillReads() throws {
        struct Reply: Decodable { var settings: CompanionSettings }
        let s = try JSONDecoder().decode(Reply.self, from: Data(full.utf8)).settings
        XCTAssertTrue(s.isFull)
        XCTAssertEqual(s.milestones, "25-50-75")
        XCTAssertFalse(s.phoneNotifies("print.started", deviceId: "dev-1"))
        XCTAssertTrue(s.phoneNotifies("pass.ready", deviceId: "dev-1"), "not stored: the phone default (on)")
        XCTAssertFalse(s.macNotifies("print.milestone"))
        XCTAssertFalse(s.macNotifies("print.cancelled"), "not stored: the Mac default (off)")
        XCTAssertEqual(s.general?["showInDock"], false)
        XCTAssertEqual(s.ai?.check?.outcome, "needs-gui-session")
        XCTAssertEqual(s.fusion?.state, "not-set-up")
        XCTAssertEqual(s.cad?.state, "ready")
        XCTAssertEqual(s.cad?.result, CodeEngineStatus.Result(ok: false, message: "The MCP's sentence.", suggestion: "The MCP's suggestion."), "the refusal's structured result travels without being read")
        XCTAssertEqual(s.cad?.size, "Uses 1.4 GB on this computer.")
        XCTAssertEqual(s.cad?.server, "bambu-printer-mcp")
        let older = try JSONDecoder().decode(Reply.self, from: Data(#"{"settings":{"milestones":"50"}}"#.utf8)).settings
        XCTAssertFalse(older.isFull, "an older Mac serves only milestones")
        XCTAssertTrue(SettingsSchema.defaultValue("print.new-thing", mac: false), "an unknown type is on for the phone")
        XCTAssertFalse(SettingsSchema.defaultValue("print.new-thing", mac: true), "and off for the Mac")
    }

    /// Q9: the companion always sends `general.autoUpdateMcps`, so a settings file whose General has only that key
    /// (`notification-settings.json`) still asks the person to open Counterpart on the Mac for the General switches,
    /// and the automatic-update switch has its own place beside the printer MCPs instead of a second row in General.
    func testAutoUpdateMcpsDecodesWithoutCountingAsAGeneralSetting() throws {
        struct Reply: Decodable { var settings: CompanionSettings }
        let url = try XCTUnwrap(Bundle.module.url(forResource: "notification-settings", withExtension: "json", subdirectory: "Fixtures"))
        let general = try XCTUnwrap(try JSONDecoder().decode(Reply.self, from: Data(contentsOf: url)).settings.general)
        XCTAssertEqual(general.autoUpdateMcps, true)
        XCTAssertEqual(general[SettingsSchema.autoUpdateMcps.key], true)
        XCTAssertTrue(SettingsSchema.general.allSatisfy { general[$0.key] == nil }, "General still says to open Counterpart on the Mac")
        XCTAssertFalse(SettingsSchema.general.contains { $0.key == SettingsSchema.autoUpdateMcps.key }, "one switch, not a second one in General")
        let off = try JSONDecoder().decode(Reply.self, from: Data(#"{"settings":{"milestones":"50","general":{"autoUpdateMcps":false}}}"#.utf8)).settings
        XCTAssertEqual(off.general?.autoUpdateMcps, false, "off stays off")
        let older = try JSONDecoder().decode(Reply.self, from: Data(full.utf8)).settings
        XCTAssertNil(older.general?.autoUpdateMcps, "a companion without automatic updates: no switch")
        XCTAssertEqual(try String(data: JSONSerialization.data(withJSONObject: SettingsPatch.general(SettingsSchema.autoUpdateMcps.key, false)), encoding: .utf8),
                       #"{"general":{"autoUpdateMcps":false}}"#)
        XCTAssertEqual(SettingsSchema.autoUpdateMcps.label, "Keep printer software up to date", "Linux's words")
    }

    func testPatchesNameOnlyWhatChanges() throws {
        func json(_ patch: [String: Any]) throws -> String {
            String(data: try JSONSerialization.data(withJSONObject: patch, options: .sortedKeys), encoding: .utf8)!
        }
        XCTAssertEqual(try json(SettingsPatch.phoneNotification("print.done", false, deviceId: "dev-1")), #"{"notifications":{"devices":{"dev-1":{"print.done":false}}}}"#)
        XCTAssertEqual(try json(SettingsPatch.macNotification("pass.ready", true)), #"{"notifications":{"mac":{"pass.ready":true}}}"#)
        XCTAssertEqual(try json(SettingsPatch.general("keepAwake", false)), #"{"general":{"keepAwake":false}}"#)
        XCTAssertEqual(try json(SettingsPatch.ai(kind: "codex-cli", expectedRevision: "r1")), #"{"ai":{"choice":{"kind":"codex-cli"},"expectedRevision":"r1"}}"#)
        XCTAssertEqual(try json(SettingsPatch.ai(kind: "automatic", expectedRevision: "r1")), #"{"ai":{"choice":{"kind":"automatic"},"expectedRevision":"r1"}}"#)
        XCTAssertEqual(SettingsSchema.notificationTypes.count, 17)
        // #630: nothing coming out of the nozzle is on by default on the phone and the Mac.
        XCTAssertTrue(SettingsSchema.defaultValue("print.check", mac: true))
        XCTAssertTrue(SettingsSchema.defaultValue("print.check", mac: false))
        XCTAssertFalse(SettingsSchema.notificationTypes.contains { $0.id == "plate.blocked" })
    }

    func testPhoneUsesTheCompanionsLoginOrderAndKeepsAutomaticDistinctFromPinning() throws {
        struct Reply: Decodable { var settings: CompanionSettings }
        let url = try XCTUnwrap(Bundle.module.url(forResource: "runtime-settings", withExtension: "json", subdirectory: "Fixtures"))
        var ai = try XCTUnwrap(try JSONDecoder().decode(Reply.self, from: Data(contentsOf: url)).settings.ai)
        ai.automatic = true
        ai.modelLabel = "GPT-6.3 Astra"
        ai.choice?.kind = "codex-cli"
        XCTAssertEqual(ai.menu.map(\.kind), ["automatic", "codex-cli", "antigravity-cli", "claude-code", "none"])
        XCTAssertEqual(ai.menu.first?.label, "Automatic · GPT-6.3 Astra")
        XCTAssertEqual(ai.selection, "automatic")
        ai.automatic = nil
        ai.logins?.reverse()
        XCTAssertEqual(ai.menu[1].kind, "claude-code")
        XCTAssertEqual(ai.selection, "codex-cli")
        let old = try JSONDecoder().decode(Reply.self, from: Data(full.utf8)).settings
        XCTAssertEqual(old.ai?.menu.map(\.kind), ["claude-code", "codex-cli", "none"])
    }

    func testDevicesAndMCPUpdates() throws {
        struct Devices: Decodable { var devices: [CompanionDevice] }
        let devices = try JSONDecoder().decode(Devices.self, from: Data(#"{"devices":[{"deviceId":"a","deviceName":"David's iPhone","current":true,"scopes":["projects:read"]},{"deviceId":"b","legacy":true}]}"#.utf8)).devices
        XCTAssertEqual(devices.map(\.deviceId), ["a", "b"])
        XCTAssertEqual(devices[1].legacy, true)
        let destination = try JSONDecoder().decode(PrinterDestination.self, from: Data(#"{"id":"current","name":"P1S","backend":"bambu-printer-mcp","source":"current","mcpId":"m1","capabilities":{"progress":true,"layers":true,"camera":"bambu-tcp","filaments":"ams","pause":true,"resume":true,"cancel":true,"quality":true,"strength":true,"server":{"name":"bambu-printer-mcp","version":"1.4.2"},"update":{"message":"Update bambu-printer-mcp.","latestVersion":"1.5.0"}}}"#.utf8))
        XCTAssertEqual(destination.mcpId, "m1")
        XCTAssertEqual(destination.updateWords, "1.4.2 → 1.5.0")
        XCTAssertTrue(PrinterDestination.isOlder("1.4.9", than: "1.4.10"))
        XCTAssertFalse(PrinterDestination.isOlder("1.5.0", than: "1.5"))
        var current = destination
        current.capabilities?.update?.latestVersion = "1.4.2"
        XCTAssertNil(current.updateWords, "Update shows only when the installed version is behind")
        let update = try JSONDecoder().decode(MCPUpdate.self, from: Data(#"{"mcpId":"m1","state":"unresolved","found":"a git checkout"}"#.utf8))
        XCTAssertEqual(update.found, "a git checkout")
    }

    func testTheRoutesNeedTheirScopes() {
        XCTAssertEqual(CompanionClient.scope("GET", "/v1/devices"), "projects:read")
        XCTAssertEqual(CompanionClient.scope("DELETE", "/v1/devices/6f1c1b6e-2d1e-4c3a-9a51-0e7a0b9e1a01"), "projects:write")
        XCTAssertEqual(CompanionClient.scope("POST", "/v1/settings/ai/test"), "projects:write")
        XCTAssertEqual(CompanionClient.scope("POST", "/v1/settings/fusion/setup"), "projects:write")
        XCTAssertEqual(CompanionClient.scope("POST", "/v1/settings/cad/setup"), "projects:write")
        XCTAssertEqual(CompanionClient.scope("GET", "/v1/settings/cad"), "projects:read")
        XCTAssertEqual(CompanionClient.scope("POST", "/v1/printers/mcp/m1/update"), "projects:write")
        XCTAssertEqual(CompanionClient.scope("GET", "/v1/objects/printers/current/route"), "printer-handoff:use")
        XCTAssertEqual(CompanionClient.scope("PUT", "/v1/objects/printers/current/route"), "projects:write")
        XCTAssertEqual(CompanionClient.scope("PUT", "/v1/objects/printers/mcp-1a2b/mcp"), "projects:write")
        XCTAssertNil(CompanionClient.scope("GET", "/v1/objects/printers/current/mcp"))
    }

    func testTheDeviceNameIsEncodedAsEncodeURIComponentDoes() {
        XCTAssertEqual(CompanionClient.encodeURIComponent("David’s iPhone"), "David%E2%80%99s%20iPhone")
        XCTAssertEqual(CompanionClient.encodeURIComponent("Kid's iPad (2)"), "Kid's%20iPad%20(2)")
    }
}
