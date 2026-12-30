import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import feeds from "../../../packages/contracts/fixtures/filament-profile-ids.json";
import { estimateRequest, printRequest, sliceSettingsText, type PrintChoices } from "../src/domain";

const id = "5e205402-96f2-4492-89b8-aa05603b5912";
const profile = feeds[0].compatibleLibraryIds![0];
const spools = feeds.map(tray => ({
  ...tray, suggested: false, suggestion: "Suggested by service", manualFeedNote: "Check this feed",
  futureDisplayMetadata: true,
}));
const base = { destinationId: feeds[0].destinationId, quality: "standard", strength: "standard", pauseBeforeLayers: [] };
const choices: PrintChoices[] = [
  ...spools.map(filament => ({ ...base, filament })),
  { ...base, filament: spools[0], libraryFilamentId: profile },
  { ...base, spools, modelVersion: "v2", libraryFilamentIds: [profile, null, null] },
];
const wire = (choice: PrintChoices) => [
  ["objects.estimate", estimateRequest(id, choice)],
  ["objects.print", printRequest(id, choice, "a".repeat(64))],
] as const;

test("spool display metadata never leaks into a preview or print", () => {
  for (const choice of choices) for (const [, body] of wire(choice)) {
    const trays = "filaments" in body ? body.filaments : "filament" in body ? [body.filament] : [];
    const sent = choice.spools ?? [choice.filament!];
    assert.deepEqual(trays, sent.map(({ compatibleLibraryIds: _ids, ...tray }) => {
      const { futureDisplayMetadata: _display, ...identity } = tray as typeof tray & { futureDisplayMetadata: boolean };
      return identity;
    }));
    assert.equal(body.libraryFilamentId, choice.libraryFilamentId);
    assert.deepEqual(body.libraryFilamentIds, choice.libraryFilamentIds);
  }
});

const protocol = new URL("../../../services/companion/dist/local-control-protocol.js",import.meta.url);
test("companion strict schema accepts Linux preview and print with live compatibility results",
  { skip: !existsSync(protocol) && "Linux-only build without the companion" }, async () => {
    const { parameters } = await import(protocol.href);
    for (const choice of choices) for (const [method, body] of wire(choice)) {
      parameters[method].parse(JSON.parse(JSON.stringify(body)));
    }
  });

test("plate defaults are distinct from local settings in the printer's report", () => {
  assert.equal(sliceSettingsText({}), "");
  assert.equal(sliceSettingsText({ infillPercent: 0 }), "0% default infill");
  assert.equal(sliceSettingsText({ layerHeightMm: 0.2, wallLoops: 2, infillPercent: 15 }),
    "0.20 mm layers · 2 walls · 15% default infill");
});
