import feedExamples from "../../../packages/contracts/fixtures/filament-profile-ids.json";
import { expect, test, vi } from "vitest";
import { act } from "react";
import {
  withDesktop,
  desktopButton,
  press,
  fillInput,
  chooseOption,
  sliceNow,
  waitForSlice,
} from "./desktop";
import { App } from "../src/App";
import { Library } from "../src/FilamentLibrary";
import { MaterialLab } from "../src/MaterialLab";
import { topLevelPlan } from "../src/PlatePlanner";
import { PrintSheet, compatibleProfiles } from "../src/PrintSheet";
import { ProjectView } from "../src/ProjectView";
import { Settings } from "../src/Settings";
import { shouldShowRelease } from "../src/WhatsNew";
import {
  fromPreset,
  makeFromScanParams,
  newFitChoice,
  newProjectParams,
  spareProblem,
  tintedColour,
  opacityFor,
  shortSpoolCaption,
  slicerSummary,
} from "../src/domain";
import advisoryCatalog from "../../../packages/contracts/fixtures/print-advisory.json";
import fields from "../src/filament-fields.json";
import type { FilamentPreset, Project } from "../src/types";

const settings = {
  nozzleTemp: 248,
  nozzleTempMax: 260,
  bedTempTextured: 72,
  maxVolumetricSpeed: 6,
  pressureAdvance: null,
  fanMinSpeed: 10,
  fanMaxSpeed: 45,
  wipe: false,
  dryingTemp: 55,
};
const preset: FilamentPreset = {
  id: "teal",
  displayName: "Sea glass",
  source: "user",
  vendor: "Studio",
  material: "PETG Translucent",
  defaultColour: "#1188CC77",
  defaultOpacity: "translucent",
  filamentId: "PETG_1",
  settings,
};
const profile = {
  ...fromPreset(preset),
  id: "b30336b0-0000-4000-a000-000000000001",
};
const other = {
  ...profile,
  id: "b30336b0-0000-4000-a000-000000000002",
  material: "PLA",
};
const printer = {
  id: "p",
  name: "H3C",
  backend: "test",
  state: "ready",
  capabilities: { plateLayout: true, customFilaments: true, filaments: "ams" },
};
const stl = {
  id: "a",
  title: "Stand",
  state: "ready",
  passes: [],
  photos: [],
  instructions: "",
  printerDestinationId: "p",
  updatedAtMs: 1,
  createdAtMs: 1,
  current: { model: "part.stl", renders: [] },
} as unknown as Project;
const rack = Array.from({ length: 9 }, (_, i) => ({
  destinationId: "p",
  slot: 28 + i,
  label: "AMS-3H " + (i + 1) + " · 0.4 mm Standard",
  name: "Teal",
  filamentId: "PETG",
  material: "PETG",
  colour: "#1188CC77",
  feed: "ams",
  suggested: i === 0,
}));
const external = {
  ...rack[0],
  slot: 248,
  feed: "external",
  label: "8-Ext",
  suggested: false,
  colour: "#00000000",
};
const loaded = { filaments: [external, ...rack] };
const input = (page: HTMLElement, name: string) =>
  page.querySelector<HTMLInputElement>(`[aria-label="${name}"]`)!;

test("all numeric editor ranges, linked limits and metadata match the companion", () => {
  for (const [key, rule] of Object.entries(fields)) {
    for (const value of [rule.min, rule.max])
      expect(
        spareProblem({ ...profile, settings: { [key]: value } }),
      ).toBeUndefined();
    for (const value of [rule.min - 1, rule.max + 1, NaN])
      expect(
        spareProblem({ ...profile, settings: { [key]: value } }),
      ).toBeTruthy();
  }
  for (const bad of [
    { nozzleTempMin: 220, nozzleTempMax: 210 },
    { nozzleTempInitial: 251, nozzleTempMax: 250 },
    { fanMinSpeed: 60, fanMaxSpeed: 30 },
    { fanMinSpeed: 1.2 },
  ])
    expect(spareProblem({ ...profile, settings: bad })).toBeTruthy();
  for (const bad of [
    { notes: "x".repeat(241) },
    { vendor: "x".repeat(65) },
    { filamentId: "bad id" },
    { basePreset: "bad\nlabel" },
    { finish: "x".repeat(49) },
  ])
    expect(spareProblem({ ...profile, ...bad })).toBeTruthy();
  expect(spareProblem(profile)).toBeUndefined();
  expect(slicerSummary(settings)).toBe("248°C / 72°C · 6 mm³/s");
  expect(opacityFor("#abc12380")).toBe("translucent");
  expect(tintedColour("#abc123", "clear")).toBe("#00000000");
});

test("search, prefill, edit and save all slicer settings, then import with count feedback", async () => {
  const writes: unknown[] = [];
  await withDesktop(
    (method, params) => {
      if (method === "filaments.list") return { spools: [] };
      if (method === "filaments.presets")
        return {
          presets: [
            { ...preset, source: "system", id: "plain", displayName: "Plain" },
            preset,
          ],
          fallbackDefaults: {},
        };
      writes.push([method, params]);
      return {
        spools: [profile],
        imported: method === "filaments.import" ? 1 : undefined,
      };
    },
    async (page, show) => {
      await show(<Library settingsVersion={0} onClose={() => {}} />);
      await press(page, "Add Spool…");
      expect(
        [...page.querySelectorAll("optgroup")].map((g) =>
          g.getAttribute("label"),
        ),
      ).toEqual(["User Presets", "System Presets"]);
      await fillInput(page, 'input[type="search"]', "sea");
      expect(page.querySelectorAll("optgroup")).toHaveLength(1);
      await chooseOption(
        page,
        '[aria-label="Start from Slicer Preset"]',
        "preset:teal",
      );
      expect(input(page, "Vendor").value).toBe("Studio");
      expect(input(page, "Nozzle other layers").value).toBe("248");
      expect(
        page.querySelectorAll('details input[type="number"]'),
      ).toHaveLength(Object.keys(fields).length);
      await fillInput(page, '[aria-label="Minimum fan (%)"]', "80");
      expect(desktopButton(page, "Save").disabled).toBe(true);
      expect(page.querySelector('[role="alert"]')?.textContent).toContain(
        "fan speed",
      );
      await fillInput(page, '[aria-label="Minimum fan (%)"]', "20");
      await press(page, "Save");
      expect(writes[0]).toEqual([
        "filaments.save",
        { ...fromPreset(preset), settings: { ...settings, fanMinSpeed: 20 } },
      ]);
      expect(page.querySelector(".swatch.translucent")).toBeTruthy();
      expect(page.textContent).toContain("248°C / 72°C · 6 mm³/s");
      await press(page, "Import from Slicer");
      expect(writes[1]).toEqual(["filaments.import", {}]);
      expect(page.textContent).toContain("Imported 1 user preset.");
    },
  );
});

test("offline defaults come from the companion and clear removes the tint", async () => {
  await withDesktop(
    (method) =>
      method === "filaments.list"
        ? { spools: [] }
        : { presets: [], fallbackDefaults: { PETG: settings } },
    async (page, show) => {
      await show(<Library settingsVersion={0} onClose={() => {}} />);
      await press(page, "Add Spool…");
      await chooseOption(
        page,
        '[aria-label="Start from Slicer Preset"]',
        "default:PETG",
      );
      expect(input(page, "Nozzle other layers").value).toBe("248");
      await chooseOption(page, '[aria-label="Opacity"]', "clear");
      expect(input(page, "Hex color").value).toBe("#00000000");
      expect(page.querySelector(".swatch.clear")).toBeTruthy();
    },
  );
});

test("nine docks and 8-Ext have separate groups and non-RFID assignment sends the chosen address", async () => {
  const writes: unknown[] = [];
  await withDesktop(
    (method, params) => {
      if (method === "printers.mcps") return { packages: [] };
      if (method === "printers.filaments") return loaded;
      if (method === "filaments.list") return { spools: [profile] };
      if (method === "printers.setSlot") {
        writes.push(params);
        return { spools: loaded };
      }
      return { route: null };
    },
    async (page, show) => {
      await show(
        <Settings
          printers={[printer]}
          onClose={() => {}}
          onRefresh={async () => {}}
          onPair={async () => {}}
          mcpNotices={{}}
          recordMcpNotice={() => {}}
        />,
      );
      await press(page, "Loaded filaments…");
      expect(
        page.querySelectorAll(
          '[aria-label="Loaded spools"] .swatch.translucent',
        ),
      ).toHaveLength(9);
      const ext = page.querySelector('[aria-label="External spool"]')!;
      expect(ext.textContent).toContain("8-Ext");
      expect(ext.querySelector(".swatch.clear")).toBeTruthy();
      await fillInput(page, '.slot-editor input[max="135"]', "32");
      await fillInput(page, '.slot-editor input[max="8"]', "8");
      await chooseOption(page, '[aria-label="Loaded profile"]', profile.id);
      await press(page, "Assign to slot");
      await chooseOption(page, ".slot-editor select", "deputy");
      await chooseOption(page, '[aria-label="Loaded profile"]', profile.id);
      await press(page, "Assign to slot");
      expect(writes).toEqual([
        {
          destinationId: "p",
          amsId: 32,
          trayId: 8,
          libraryFilamentId: profile.id,
        },
        {
          destinationId: "p",
          external: true,
          nozzle: "deputy",
          libraryFilamentId: profile.id,
        },
      ]);
    },
  );
});

test("live AMS filters by polymer family, fixed and unknown feeds accept all profiles", () => {
  const hyphenPetg = { ...profile, id: "petg-hyphen", material: "PET-G Translucent" };
  const profiles = [profile, hyphenPetg, other, { ...profile, material: "PETG-CF" }, { ...profile, material: "PET-G CF" }, { ...profile, material: "PET-GF" }];
  expect(compatibleProfiles(profiles, "ams", rack[0])).toEqual([profile, hyphenPetg]);
  const nylon = { ...profile, material: "PA612-CF", id: "6e205402-96f2-4492-89b8-aa05603b5913" };
  expect(compatibleProfiles([nylon], "ams", feedExamples[0])).toEqual([nylon]);
  expect(compatibleProfiles([{ ...nylon, material: "PP-CF" }], "ams", feedExamples[1])).toEqual([]);
  expect(compatibleProfiles([{ ...nylon, material: "PLA" }], "ams", feedExamples[2])).toHaveLength(1);
  for (const feed of ["single", "none", undefined])
    expect(compatibleProfiles(profiles, feed)).toEqual(profiles);
});

for (const multiple of [false, true])
  test(
    "re-estimate and print use the same " +
      (multiple ? "ordered profiles" : "single profile"),
    async () => {
      const project = multiple
        ? { ...stl, current: { model: "parts.3mf", renders: [] } }
        : stl;
      const calls: Record<string, unknown>[] = [];
      const sha = "f".repeat(64);
      await withDesktop(
        (method, params) => {
          if (method === "filaments.list") return { spools: [profile, other] };
          if (method === "objects.filaments") return loaded;
          if (method === "objects.colourMapping")
            return multiple
              ? {
                  modelVersion: "one",
                  trays: rack,
                  filaments: [
                    { index: 1, name: "Base", slot: 28 },
                    { index: 2, name: "Lid", slot: 29 },
                  ],
                }
              : { trays: [], filaments: [] };
          if (method === "objects.estimate" || method === "objects.print")
            calls.push(params);
          if (method === "objects.estimate")
            return {
              destinationId: "p",
              sliceSha256: sha,
              preview: {
                sha256: sha,
                views: [
                  { name: "top", label: "Top", png: "", width: 1, height: 1 },
                ],
              },
            };
          return { object: project };
        },
        async (page, show) => {
          await show(
            <PrintSheet
              project={project}
              printers={[printer]}
              apply={() => {}}
              onClose={() => {}}
            />,
          );
          expect(calls).toHaveLength(0);
          await sliceNow(page);
          expect(calls).toHaveLength(1);
          const picker = multiple
            ? '[aria-label="Profile for Lid"]'
            : '[aria-label="Filament Library profile"]';
          expect(page.querySelectorAll(picker + " option")).toHaveLength(2);
          await chooseOption(page, picker, profile.id);
          expect(calls).toHaveLength(1);
          expect(desktopButton(page, "Slice to Print").disabled).toBe(false);
          await sliceNow(page);
          await press(page, "Print on H3C");
          expect(calls).toHaveLength(3);
          const key = multiple ? "libraryFilamentIds" : "libraryFilamentId";
          expect(calls[0][key]).toBeUndefined();
          expect(calls[1][key]).toEqual(
            multiple ? [null, profile.id] : profile.id,
          );
          expect(calls[2][key]).toEqual(calls[1][key]);
          expect(calls[2].sliceSha256).toBe(sha);
        },
      );
    },
  );

test("PrintSheet refreshes printers on open and every ten seconds until closed", async () => {
  const reloadPrinters = vi.fn(async () => {}).mockRejectedValueOnce(new Error("offline"));
  await withDesktop(
    () => ({ filaments: [], trays: [], spools: [] }),
    async (_, show) => {
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
      try {
        await show(<PrintSheet project={stl} printers={[printer]} reloadPrinters={reloadPrinters}
          apply={() => {}} onClose={() => {}} />);
        expect(reloadPrinters).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(9_999);
        expect(reloadPrinters).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(1);
        expect(reloadPrinters).toHaveBeenCalledTimes(2);
        await vi.advanceTimersByTimeAsync(10_000);
        expect(reloadPrinters).toHaveBeenCalledTimes(3);
        await show(<div />);
        await vi.advanceTimersByTimeAsync(10_000);
        expect(reloadPrinters).toHaveBeenCalledTimes(3);
      } finally {
        vi.useRealTimers();
      }
    },
  );
});

test("the selected printer’s advisory is a note and a rejected command still shows its own alert", async () => {
  const project = { ...stl, printerDestinationId: "previous" };
  const sha = "a".repeat(64);
  const refusal = "printer-command-rejected: native_print result=-26";
  await withDesktop(
    (method) => {
      if (method === "objects.filaments") return { filaments: [] };
      if (method === "objects.colourMapping") return { trays: [], filaments: [] };
      if (method === "objects.estimate")
        return { destinationId: "current", sliceSha256: sha, preview: { sha256: sha,
          views: [{ name: "top", label: "Top", png: "", width: 1, height: 1 }] } };
      if (method === "objects.print") throw new Error(refusal);
      return { object: project };
    },
    async (page, show) => {
      const render = (selected: Project) => show(
        <PrintSheet project={selected} printers={advisoryCatalog.destinations} apply={() => {}} onClose={() => {}} />,
      );
      await render(project);
      const note = () => page.querySelector('[role="note"]');
      const message = advisoryCatalog.destinations[0].printAdvisory!.message;
      expect(note()?.textContent).toBe(message);
      expect(page.querySelector('[role="alert"]')).toBeNull();
      await sliceNow(page);
      await press(page, "Print on Workshop");
      expect(page.querySelector('[role="alert"]')?.textContent).toContain(refusal);
      expect(note()?.textContent).toBe(message);
      await render({ ...project, printerDestinationId: "other" });
      expect(note()).toBeNull();
    },
  );
});

test("PrintSheet never auto-slices, shows concise spool chip captions with full header, keeps preview on color swap, and sends explicit copies = 1 on estimate and print", async () => {
  const estimates: Record<string, unknown>[] = [];
  const prints: Record<string, unknown>[] = [];
  const sha1 = "a".repeat(64);
  const sha2 = "b".repeat(64);
  const printerWithChoices = {
    ...printer,
    capabilities: {
      ...printer.capabilities,
      quality: true,
      strength: true,
      copies: true,
    },
  };
  await withDesktop(
    (method, params) => {
      if (method === "filaments.list") return { spools: [] };
      if (method === "objects.filaments") return loaded;
      if (method === "objects.colourMapping") return { trays: [], filaments: [] };
      if (method === "objects.estimate") {
        estimates.push(params);
        const sha = estimates.length === 1 ? sha1 : sha2;
        return {
          destinationId: "p",
          seconds: 900,
          grams: 18.5,
          layers: 90,
          sliceSha256: sha,
          preview: {
            sha256: sha,
            views: [{ name: "top", label: "Top", png: "", width: 1, height: 1 }],
          },
        };
      }
      if (method === "objects.print") {
        prints.push(params);
        return { object: stl };
      }
      return { object: stl };
    },
    async (page, show) => {
      await show(
        <PrintSheet
          project={stl}
          printers={[printerWithChoices]}
          apply={() => {}}
          onClose={() => {}}
        />,
      );
      await waitForSlice();
      expect(estimates).toHaveLength(0);
      // Copies displays 1 by default, never "From printer profile".
      const copiesInput = page.querySelector<HTMLInputElement>('input[type="number"]')!;
      expect(copiesInput.value).toBe("1");
      expect(page.textContent).not.toContain("From printer profile");

      // Compact spool chips show concise "1 · PETG" / "8-Ext · PETG" captions; wide header shows full nozzle details.
      const captions = [...page.querySelectorAll(".spool-chip-caption")].map((e) => e.textContent);
      expect(captions).toContain("1 · PETG");
      expect(captions).toContain("9 · PETG");
      expect(captions).toContain("8-Ext · PETG");
      expect(captions.every((c) => !c!.includes("0.4 mm"))).toBe(true);
      expect(page.querySelector('[data-testid="selected-spool-header"]')?.textContent).toContain("AMS-3H 1 · 0.4 mm Standard");
      expect(shortSpoolCaption({ label: "AMS-3H 7 · 0.4 mm High Flow", material: "PETG" })).toBe("7 · PETG");

      // Tapping through multiple spool chips and settings triggers 0 estimates while updating live preview immediately.
      const chips = [...page.querySelectorAll<HTMLButtonElement>("button.spool-chip")];
      await act(async () => { chips[2]!.click(); });
      expect(page.querySelector('[data-testid="selected-spool-header"]')?.textContent).toContain("AMS-3H 3 · 0.4 mm Standard");
      await act(async () => { chips[chips.length - 1]!.click(); });
      expect(page.querySelector('[data-testid="live-preview-colours"]')?.getAttribute("data-preview-opacities")).toBe("clear");
      await waitForSlice();
      expect(estimates).toHaveLength(0);

      // Explicit Slice to Print triggers exactly 1 estimate with copies = 1 and switches primary button to Print on H3C.
      await press(page, "Slice to Print");
      expect(estimates).toHaveLength(1);
      expect(estimates[0]!.copies).toBe(1);
      expect(page.querySelector('img[alt="Top"]')).toBeTruthy();
      expect(desktopButton(page, "Print on H3C").disabled).toBe(false);

      // Printing with Copies untouched at 1 sends copies = 1 explicitly on objects.print too.
      await press(page, "Print on H3C");
      expect(prints).toHaveLength(1);
      expect(prints[0]!.copies).toBe(1);

      // Tapping another spool afterwards keeps the preview visible (never blanks out), applies live tint, and does NOT auto-slice.
      await act(async () => { chips[0]!.click(); });
      expect(estimates).toHaveLength(1);
      expect(page.querySelector('img[alt="Top"]')).toBeTruthy();
      expect(page.querySelector('[data-testid="live-preview-tint"]')).toBeTruthy();
      expect(page.querySelector('[data-testid="live-preview-colours"]')?.getAttribute("data-preview-opacities")).toBe("translucent");
      expect(desktopButton(page, "Slice to Print").disabled).toBe(false);
    },
  );
});

test("PrintSheet Color Preview loads local multi-part 3MF meshes and matches part.filament index before name/color with 0 slices", async () => {
  const estimates: unknown[] = [];
  const multiPart = {
    ...stl,
    current: {
      model: "current/sign.3mf",
      renders: [],
      parts: [
        // Explicit filament: 2 MUST win over name "Letters" & colour "#FF0000" (which belong to filament 1)
        { id: "p1", name: "Letters", colour: "#FF0000", filament: 2, mesh: "current/parts/p1.stl" },
        { id: "p2", name: "Base", colour: "#22AA44", filament: 1, mesh: "current/parts/p2.stl" },
      ],
    },
  } as unknown as Project;
  const fakeStl = new TextEncoder().encode(
    "solid t\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 1 0 0\nvertex 0 1 0\nendloop\nendfacet\nendsolid t\n",
  ).buffer;
  const loadedPaths: string[] = [];
  await withDesktop(
    (method, params) => {
      if (method === "filaments.list") return { spools: [] };
      if (method === "objects.colourMapping")
        return {
          modelVersion: "v1",
          trays: [external, ...rack],
          filaments: [
            { index: 1, name: "Letters", colour: "#FF0000", slot: 28 },
            { index: 2, name: "Accent", colour: "#222222", slot: 248 },
          ],
        };
      if (method === "objects.estimate") {
        estimates.push(params);
        return {};
      }
      return { object: multiPart };
    },
    async (page, show) => {
      await show(
        <PrintSheet
          project={multiPart}
          printers={[printer]}
          apply={() => {}}
          onClose={() => {}}
        />,
      );
      await act(async () => {
        await new Promise((r) => setTimeout(r, 20));
      });
      expect(estimates).toHaveLength(0);
      expect(loadedPaths).toEqual(["current/parts/p1.stl", "current/parts/p2.stl"]);
      // Preview mode toggle shows Color Preview selected by default.
      const modeToggle = page.querySelector('[data-testid="print-preview-mode"]');
      expect(modeToggle?.textContent).toContain("Color Preview");
      expect(modeToggle?.textContent).toContain("Sliced Preview");
      // Before Three.js fails in linkedom (no WebGL), or if stage is still mounted, verify zero auto-slices.
      expect(estimates).toHaveLength(0);
    },
    {
      readArtifact: (_id, path) => {
        loadedPaths.push(path);
        return fakeStl;
      },
    },
  );
});

test("PrinterInventory surfaces mismatch, unconfirmed, and thrown companion errors instead of claiming Slot updated", async () => {
  let slotBehavior: () => unknown = () => ({
    result: { status: "mismatch", message: "Printer reported PLA instead of PETG in dock 2." },
    spools: loaded,
  });
  await withDesktop(
    (method) => {
      if (method === "printers.mcps") return { packages: [] };
      if (method === "printers.filaments") return loaded;
      if (method === "filaments.list") return { spools: [profile] };
      if (method === "printers.setSlot") return slotBehavior();
      return { route: null };
    },
    async (page, show) => {
      await show(
        <Settings
          printers={[printer]}
          onClose={() => {}}
          onRefresh={async () => {}}
          onPair={async () => {}}
          mcpNotices={{}}
          recordMcpNotice={() => {}}
        />,
      );
      await press(page, "Loaded filaments…");
      await chooseOption(page, ".slot-editor select", "external");
      await chooseOption(page, '[aria-label="Loaded profile"]', profile.id);

      // Mismatch status -> surfaced as error alert, never "Slot updated."
      await press(page, "Assign to slot");
      expect(page.querySelector('[role="alert"]')?.textContent).toContain(
        "Printer reported PLA instead of PETG in dock 2.",
      );
      expect(page.querySelector('[role="status"]')).toBeNull();

      // Unconfirmed status -> surfaced as error alert, never "Slot updated."
      slotBehavior = () => ({
        result: { status: "unconfirmed", message: "Printer did not confirm the slot declaration." },
      });
      await press(page, "Assign to slot");
      expect(page.querySelector('[role="alert"]')?.textContent).toContain(
        "Printer did not confirm the slot declaration.",
      );
      expect(page.querySelector('[role="status"]')).toBeNull();

      // Thrown companion refusal -> surfaced as error alert, never swallowed or replaced with "Slot updated."
      slotBehavior = () => {
        throw { refused: true, message: "Companion refused unconfirmed slot write." };
      };
      await press(page, "Assign to slot");
      expect(page.querySelector('[role="alert"]')?.textContent).toContain(
        "Companion refused unconfirmed slot write.",
      );
      expect(page.querySelector('[role="status"]')).toBeNull();

      // Applied status -> shows "Slot updated." and clears error alert.
      slotBehavior = () => ({
        result: { status: "applied" },
        spools: loaded,
      });
      await press(page, "Assign to slot");
      expect(page.querySelector('[role="alert"]')).toBeNull();
      expect(page.querySelector('[role="status"]')?.textContent).toBe("Slot updated.");
    },
  );
});

test("sidebar Print Together bypasses an offline default and allows another target", async () => {
  const printers = [
    { ...printer, id: "old", state: "offline" },
    printer,
    { ...printer, id: "second", name: "Second" },
  ];
  const projects = [stl, { ...stl, id: "b", title: "Hook" }];
  const plate = {
    ...stl,
    id: "new",
    title: "Stand and hook",
    printerDestinationId: "second",
    current: { model: "plate.3mf", renders: [] },
  };
  let sent: unknown;
  expect(topLevelPlan(printers, [stl])?.projects).toEqual([stl]);
  expect(topLevelPlan(printers, [])).toBeUndefined();
  expect(topLevelPlan([], projects)).toBeUndefined();
  await withDesktop(
    (method, params) => {
      if (method === "objects.makePlate") {
        sent = params;
        return { object: plate };
      }
      if (method === "objects.colourMapping")
        return { filaments: [], trays: [] };
      if (method === "filaments.list") return { spools: [] };
      if (method === "objects.list") return { objects: projects };
      if (method === "objects.printers")
        return { destinations: printers, defaultDestinationId: "old" };
      if (method === "printers.mcps") return { packages: [] };
      return { items: [] };
    },
    async (page, show) => {
      await show(<App />);
      await press(page, "Print Together…");
      expect(input(page, "Print Together printer").value).toBe("p");
      await chooseOption(
        page,
        '[aria-label="Print Together printer"]',
        "second",
      );
      expect(input(page, "Print Together printer").value).toBe("second");
      expect(page.querySelectorAll(".library-row input:disabled")).toHaveLength(
        0,
      );
      for (const checkbox of page.querySelectorAll<HTMLInputElement>(
        ".library-row input",
      )) {
        await act(async () => {
          checkbox.checked = true;
          checkbox.click();
        });
      }
      await press(page, "Create Plate");
      expect(sent).toMatchObject({
        destinationId: "second",
        items: [{ id: "a" }, { id: "b" }],
      });
      expect(page.textContent).toContain("Plate created.");
      await press(page, "Cancel");
      await press(page, "⚙ Settings");
      await press(page, "About");
      await press(page, "What’s New");
      await press(page, "Open Filament Library");
      expect(page.querySelector("dialog h2")?.textContent).toBe(
        "Filament Library",
      );
    },
  );
});

test("release notes skip first launch and downgrades, defer busy upgrades and appear once", () => {
  let version: string | null = null;
  const storage = {
    getItem: () => version,
    setItem: (_: string, v: string) => {
      version = v;
    },
  };
  expect(shouldShowRelease(storage, "1.9.0", true)).toBe(false);
  expect(shouldShowRelease(storage, "1.10.0", false)).toBe(false);
  expect(shouldShowRelease(storage, "1.10.0", true)).toBe(true);
  expect(shouldShowRelease(storage, "1.10.0", true)).toBe(false);
  expect(shouldShowRelease(storage, "1.9.0", true)).toBe(false);
  expect(shouldShowRelease(storage, "1.10.0", true)).toBe(false);
});

test("Linux prereleases sharing a package version use each build once", () => {
  const values = new Map<string, string>();
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, v: string) => {
      values.set(key, v);
    },
  };
  const check = (buildId: string, idle = true, appliedBuildId?: string) =>
    shouldShowRelease(storage, "0.1.0", idle, { buildId, appliedBuildId });
  expect(check("first")).toBe(false);
  expect(check("first")).toBe(false);
  expect(check("next", false)).toBe(false);
  expect(check("next")).toBe(true);
  expect(check("first")).toBe(false);
  expect(check("next")).toBe(false);
  values.clear();
  expect(check("next", false, "first")).toBe(false);
  expect(check("next", true, "first")).toBe(true);
});

test("an active print or open Settings sheet defers upgrade notes until the workspace is free", async () => {
  let printing = true;
  let notify!: (event: unknown) => void;
  const events = () =>
    new Promise((resolve) => {
      notify = resolve;
    });
  const values = new Map([["counterpart.linux.lastRelease", "0.9.0"]]);
  await withDesktop(
    (method) => {
      if (method === "objects.list")
        return {
          objects: [{ ...stl, state: printing ? "printing" : "ready" }],
        };
      if (method === "objects.printers") return { destinations: [] };
      if (method === "printers.mcps") return { packages: [] };
      return { items: [] };
    },
    async (page, show) => {
      Object.defineProperty(window, "localStorage", {
        configurable: true,
        value: {
          getItem: (key: string) => values.get(key) ?? null,
          setItem: (key: string, v: string) => values.set(key, v),
        },
      });
      try {
        await show(<App />);
        expect(page.querySelector("dialog")).toBeNull();
        await press(page, "⚙ Settings");
        printing = false;
        await act(async () => {
          notify({ events: [], reset: true, next: 1 });
        });
        expect(page.querySelectorAll("dialog")).toHaveLength(1);
        expect(values.get("counterpart.linux.lastRelease")).toBe("0.9.0");
        await act(async () => {
          page
            .querySelector<HTMLButtonElement>('[aria-label="Close Settings"]')!
            .click();
        });
        expect(page.querySelector("dialog h2")?.textContent).toBe("What’s New");
        await press(page, "Done");
        expect(page.querySelector("dialog")).toBeNull();
      } finally {
        Reflect.deleteProperty(window, "localStorage");
      }
    },
    { events },
  );
});

test("newProjectParams and makeFromScanParams forward optional destinationId", () => {
  expect(newProjectParams("A hook", "fit", "")).toEqual({
    instructions: "A hook",
    kind: "fit",
  });
  expect(newProjectParams("A hook", "fit", "", "h3c")).toEqual({
    instructions: "A hook",
    kind: "fit",
    destinationId: "h3c",
  });
  expect(
    makeFromScanParams("src-1", "fit", "A sleeve", newFitChoice()),
  ).toEqual({
    id: "src-1",
    kind: "fit",
    instructions: "A sleeve",
    fit: { sizeSource: "scan" },
  });
  expect(
    makeFromScanParams("src-1", "fit", "A sleeve", newFitChoice(), "h3c"),
  ).toEqual({
    id: "src-1",
    kind: "fit",
    instructions: "A sleeve",
    fit: { sizeSource: "scan" },
    destinationId: "h3c",
  });
});

test("New Project hides Target printer for 0 or 1 printers, omits destinationId on untouched default, and gates explicit destinationId by targetPrinterOnCreate", async () => {
  const p1s = {
    id: "p1s",
    name: "Bambu Lab P1S",
    backend: "bambu-printer-mcp",
    model: "P1S",
    state: "ready",
  };
  const h3c = {
    id: "h3c",
    name: "Bambu Lab H3C",
    backend: "bambu-printer-mcp",
    model: "H3C",
    state: "ready",
  };
  const createdCalls: Record<string, unknown>[] = [];
  const selectCalls: Record<string, unknown>[] = [];
  const makeFromScanCalls: Record<string, unknown>[] = [];
  const scannedProject = {
    ...stl,
    id: "scan-1",
    title: "Camera body",
    scan: "scan.usdz",
  } as unknown as Project;

  const runCase = async (
    destinations: typeof p1s[],
    capabilities: Record<string, unknown>,
    exercise: (page: HTMLElement) => Promise<void>,
  ) => {
    await withDesktop(
      (method, params) => {
        if (method === "objects.list") return { objects: [scannedProject] };
        if (method === "objects.printers")
          return { defaultDestinationId: destinations[0]?.id, destinations };
        if (method === "printers.mcps") return { packages: [] };
        if (method === "objects.create") {
          createdCalls.push(params);
          return {
            object: {
              ...stl,
              id: "created-1",
              state: "new",
              printerDestinationId: params.destinationId,
            },
          };
        }
        if (method === "objects.selectPrinter") {
          selectCalls.push(params);
          return {
            object: {
              ...stl,
              id: params.id,
              state: "new",
              printerDestinationId: params.destinationId,
            },
          };
        }
        if (method === "objects.start") {
          return {
            object: {
              ...stl,
              id: params.id,
              state: "touching-up",
            },
          };
        }
        if (method === "objects.makeFromScan") {
          makeFromScanCalls.push(params);
          return {
            object: {
              ...stl,
              id: "made-from-scan-1",
              state: "touching-up",
              printerDestinationId: params.destinationId,
            },
          };
        }
        return { items: [] };
      },
      async (page, show) => {
        await show(<App />);
        await exercise(page);
      },
      { capabilities },
    );
  };

  const setTextarea = async (page: HTMLElement, value: string) => {
    const textarea = page.querySelector<HTMLTextAreaElement>("dialog textarea")!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        Object.getPrototypeOf(textarea),
        "value",
      )?.set;
      if (setter) setter.call(textarea, value);
      else textarea.value = value;
      textarea.dispatchEvent(new window.Event("input", { bubbles: true }));
    });
  };

  // 0 printers: hidden.
  await runCase([], { targetPrinterOnCreate: true }, async (page) => {
    await press(page, "+ New project");
    expect(page.querySelector('[data-testid="new-project-target-printer"]')).toBeNull();
  });

  // 1 printer: hidden, omits destinationId so companion handles offline-printer recovery.
  await runCase([p1s], { targetPrinterOnCreate: true }, async (page) => {
    await press(page, "+ New project");
    expect(page.querySelector('[data-testid="new-project-target-printer"]')).toBeNull();
    await setTextarea(page, "A phone dock");
    await press(page, "Make it");
    expect(createdCalls.length).toBeGreaterThan(0);
    expect(createdCalls.at(-1)?.destinationId).toBeUndefined();
  });

  // >1 printers untouched default: omits destinationId.
  await runCase([p1s, h3c], { targetPrinterOnCreate: true }, async (page) => {
    await press(page, "+ New project");
    const select = page.querySelector<HTMLSelectElement>(
      '[data-testid="new-project-target-printer"]',
    )!;
    expect(select.value).toBe("p1s");
    await setTextarea(page, "Default target hook");
    await press(page, "Make it");
    expect(createdCalls.at(-1)?.destinationId).toBeUndefined();
  });

  // >1 printers explicit pick with capability: sends destinationId on create & makeFromScan.
  await runCase([p1s, h3c], { targetPrinterOnCreate: true }, async (page) => {
    await press(page, "+ New project");
    await chooseOption(page, '[data-testid="new-project-target-printer"]', "h3c");
    await setTextarea(page, "A flexible TPU case");
    await press(page, "Make it");
    expect(createdCalls.at(-1)?.destinationId).toBe("h3c");
  });

  await runCase([p1s, h3c], { targetPrinterOnCreate: true }, async (page) => {
    await press(page, "+ New project");
    const reuse = page.querySelector<HTMLButtonElement>("button.reuse-scan")!;
    await act(async () => {
      reuse.click();
    });
    await chooseOption(page, '[data-testid="new-project-target-printer"]', "h3c");
    await press(page, "Make something that fits this");
    await setTextarea(page, "A rugged sleeve");
    await press(page, "Make it");
    expect(makeFromScanCalls.at(-1)?.destinationId).toBe("h3c");
  });

  // Older companion without targetPrinterOnCreate: create omits destinationId then calls selectPrinter;
  // if selectPrinter fails once, retrying reuses the retained draft instead of creating a duplicate.
  const beforeCreates = createdCalls.length;
  const beforeSelects = selectCalls.length;
  let failSelectOnce = true;
  await withDesktop(
    (method, params) => {
      if (method === "objects.list") return { objects: [scannedProject] };
      if (method === "objects.printers")
        return { defaultDestinationId: p1s.id, destinations: [p1s, h3c] };
      if (method === "printers.mcps") return { packages: [] };
      if (method === "objects.create") {
        createdCalls.push(params);
        return {
          object: { ...stl, id: "created-retry-1", state: "new", printerDestinationId: "p1s" },
        };
      }
      if (method === "objects.selectPrinter") {
        selectCalls.push(params);
        if (failSelectOnce) {
          failSelectOnce = false;
          throw new Error("Temporary printer busy");
        }
        return {
          object: { ...stl, id: params.id, state: "new", printerDestinationId: params.destinationId },
        };
      }
      if (method === "objects.start") {
        return { object: { ...stl, id: params.id, state: "touching-up", printerDestinationId: "h3c" } };
      }
      return { items: [] };
    },
    async (page, show) => {
      await show(<App />);
      await press(page, "+ New project");
      await chooseOption(page, '[data-testid="new-project-target-printer"]', "h3c");
      await setTextarea(page, "Legacy companion part");
      await press(page, "Make it");
      // First attempt created once and failed selectPrinter; draft is retained.
      expect(createdCalls.length).toBe(beforeCreates + 1);
      expect(createdCalls.at(-1)?.destinationId).toBeUndefined();
      expect(selectCalls.length).toBe(beforeSelects + 1);
      expect(page.querySelector("dialog .error")?.textContent).toContain("Temporary printer busy");

      // Retry reuses created-retry-1 and retries selectPrinter without creating a duplicate draft.
      await press(page, "Make it");
      expect(createdCalls.length).toBe(beforeCreates + 1);
      expect(selectCalls.length).toBe(beforeSelects + 2);
      expect(selectCalls.at(-1)).toEqual({ id: "created-retry-1", destinationId: "h3c" });
    },
    { capabilities: {} },
  );

  const beforeScanCalls = makeFromScanCalls.length;
  await runCase([p1s, h3c], {}, async (page) => {
    await press(page, "+ New project");
    const reuse = page.querySelector<HTMLButtonElement>("button.reuse-scan")!;
    await act(async () => {
      reuse.click();
    });
    await chooseOption(page, '[data-testid="new-project-target-printer"]', "h3c");
    await press(page, "Make something that fits this");
    await setTextarea(page, "Legacy scan sleeve");
    await press(page, "Make it");
    expect(makeFromScanCalls.length).toBe(beforeScanCalls);
    expect(page.querySelector("dialog .error")?.textContent).toContain("Update Counterpart");
  });
});

test("ProjectView hides target printer for <=1 printer, shows unavailable placeholder for removed printer, switches via selectPrinter, and disables while busy", async () => {
  const p1s = {
    id: "p1s",
    name: "Bambu Lab P1S",
    backend: "bambu-printer-mcp",
    model: "P1S",
    state: "ready",
  };
  const h3c = {
    id: "h3c",
    name: "Bambu Lab H3C",
    backend: "bambu-printer-mcp",
    model: "H3C",
    state: "ready",
  };
  const mutations: { method: string; params: unknown }[] = [];
  const changesStub = {
    queue: [],
    error: "",
    loaded: true,
    enqueue: async () => {},
    discard: async () => {},
    retry: async () => {},
  };

  await withDesktop(
    () => ({}),
    async (page, show) => {
      const renderView = (project: Project, printers: typeof p1s[]) =>
        show(
          <ProjectView
            project={project}
            printers={printers}
            defaultDestinationId="p1s"
            apply={() => {}}
            mutate={async (method, params) => {
              mutations.push({ method, params });
              return { object: { ...project, printerDestinationId: (params as { destinationId?: string })?.destinationId } };
            }}
            onBack={() => {}}
            changes={changesStub}
          />,
        );

      const ready = { ...stl, state: "ready", printerDestinationId: "p1s" } as unknown as Project;
      await renderView(ready, []);
      expect(page.querySelector('[data-testid="project-target-printer"]')).toBeNull();

      await renderView(ready, [p1s]);
      expect(page.querySelector('[data-testid="project-target-printer"]')).toBeNull();

      // Removed printer shows explicit placeholder and allows selecting the first listed printer (p1s) to repair it.
      const removed = { ...stl, state: "ready", printerDestinationId: "deleted-printer" } as unknown as Project;
      await renderView(removed, [p1s, h3c]);
      const repairPicker = page.querySelector<HTMLSelectElement>(
        '[data-testid="project-target-printer"]',
      )!;
      expect(repairPicker.value).toBe("");
      expect(repairPicker.textContent).toContain("Unavailable printer");
      await chooseOption(page, '[data-testid="project-target-printer"]', "p1s");
      expect(mutations.at(-1)).toEqual({
        method: "objects.selectPrinter",
        params: { id: removed.id, destinationId: "p1s" },
      });

      await renderView(ready, [p1s, h3c]);
      const picker = page.querySelector<HTMLSelectElement>(
        '[data-testid="project-target-printer"]',
      )!;
      expect(picker).not.toBeNull();
      expect(picker.disabled).toBe(false);
      expect(picker.value).toBe("p1s");
      await chooseOption(page, '[data-testid="project-target-printer"]', "h3c");
      expect(mutations.at(-1)).toEqual({
        method: "objects.selectPrinter",
        params: { id: ready.id, destinationId: "h3c" },
      });

      await renderView({ ...ready, state: "touching-up" } as unknown as Project, [p1s, h3c]);
      expect(
        page.querySelector<HTMLSelectElement>('[data-testid="project-target-printer"]')!.disabled,
      ).toBe(true);

      await renderView({ ...ready, state: "printing" } as unknown as Project, [p1s, h3c]);
      expect(
        page.querySelector<HTMLSelectElement>('[data-testid="project-target-printer"]')!.disabled,
      ).toBe(true);
    },
  );
});

test("PrintSheet clears prior automatic selection on redesign to material-not-loaded notice, and allows explicit override or refresh", async () => {
  const noticeText =
    "The printer does not report a tpu 90a spool on this feed. Load one or choose another material.";
  const plaPetg = [
    {
      destinationId: "p",
      slot: 0,
      label: "A1",
      name: "White PLA Basic",
      filamentId: "GFA00",
      material: "PLA",
      colour: "#FFFFFF",
      feed: "ams",
    },
    {
      destinationId: "p",
      slot: 1,
      label: "A2",
      name: "Blue PETG HF",
      filamentId: "GFG02",
      material: "PETG",
      colour: "#1188CC",
      feed: "ams",
    },
  ];
  let menuReply: { filaments: ((typeof plaPetg)[number] & { suggested?: boolean })[]; notice?: string } = {
    filaments: [{ ...plaPetg[0], suggested: true }, plaPetg[1]],
  };

  await withDesktop(
    (method) => {
      if (method === "objects.colourMapping") return { filaments: [], trays: [] };
      if (method === "objects.filaments") return menuReply;
      if (method === "filaments.list") return { spools: [] };
      return {};
    },
    async (page, show) => {
      // Initial PLA design auto-selects PLA slot 0.
      await show(
        <PrintSheet
          project={{ ...stl, updatedAtMs: 1 } as unknown as Project}
          printers={[printer]}
          defaultDestinationId="p"
          apply={() => {}}
          onClose={() => {}}
        />,
      );
      expect(page.querySelector('[data-testid="selected-spool-header"]')?.textContent).toContain(
        "White PLA Basic",
      );
      expect(desktopButton(page, "Slice to Print").disabled).toBe(false);

      // Redesign updates project to require TPU 90A (not loaded): prior automatic PLA selection is cleared!
      menuReply = { filaments: plaPetg, notice: noticeText };
      await show(
        <PrintSheet
          project={{ ...stl, updatedAtMs: 2 } as unknown as Project}
          printers={[printer]}
          defaultDestinationId="p"
          apply={() => {}}
          onClose={() => {}}
        />,
      );
      const banner = page.querySelector('[data-testid="spool-notice"]');
      expect(banner?.textContent).toContain(noticeText);
      expect(page.querySelector('[data-testid="selected-spool-header"]')).toBeNull();
      expect(desktopButton(page, "Slice to Print").disabled).toBe(true);

      // Explicitly selecting a PLA spool overrides and enables Slice to Print.
      const firstChip = page.querySelector<HTMLButtonElement>("button.spool-chip")!;
      await act(async () => {
        firstChip.click();
      });
      expect(page.querySelector('[data-testid="selected-spool-header"]')?.textContent).toContain(
        "White PLA Basic",
      );
      expect(desktopButton(page, "Slice to Print").disabled).toBe(false);

      // Refreshing when slot 0 still holds the exact same White PLA Basic keeps the manual override.
      await press(page, "Read Again");
      expect(page.querySelector('[data-testid="selected-spool-header"]')?.textContent).toContain(
        "White PLA Basic",
      );
      expect(desktopButton(page, "Slice to Print").disabled).toBe(false);

      // Refreshing when slot 0 was swapped from White PLA Basic to Green PETG clears the manual selection!
      menuReply = {
        filaments: [
          {
            destinationId: "p",
            slot: 0,
            label: "A1",
            name: "Green PETG HF",
            filamentId: "GFG05",
            material: "PETG",
            colour: "#22AA44",
            feed: "ams",
          },
          plaPetg[1],
        ],
        notice: noticeText,
      };
      await press(page, "Read Again");
      expect(page.querySelector('[data-testid="spool-notice"]')?.textContent).toContain(noticeText);
      expect(page.querySelector('[data-testid="selected-spool-header"]')).toBeNull();
      expect(desktopButton(page, "Slice to Print").disabled).toBe(true);

      // Refreshing after loading TPU clears the notice and auto-selects the matching TPU spool.
      menuReply = {
        filaments: [
          ...plaPetg,
          {
            destinationId: "p",
            slot: 2,
            label: "External",
            name: "Black TPU 90A",
            filamentId: "GFU01",
            material: "TPU 90A",
            colour: "#111111",
            feed: "external",
            suggested: true,
          },
        ],
      };
      await press(page, "Read Again");
      expect(page.querySelector('[data-testid="spool-notice"]')).toBeNull();
      expect(page.querySelector('[data-testid="selected-spool-header"]')?.textContent).toContain(
        "Black TPU 90A",
      );
      expect(desktopButton(page, "Slice to Print").disabled).toBe(false);
    },
  );
});

test("spool photo is reviewed before save and assignment uses the new id at the selected address", async () => {
  const writes: unknown[] = [];
  const draft = { ...fromPreset(preset), finish: "Silk", notes: "1 kg" };
  await withDesktop(
    (method, params) => {
      if (method === "printers.mcps") return { packages: [] };
      if (method === "printers.filaments") return loaded;
      if (method === "filaments.list") return { spools: [] };
      if (method === "filaments.presets") return { presets: [], fallbackDefaults: {} };
      if (method === "identify_filament_photo") {
        expect(params).toEqual({ destinationId: "p" });
        return { draft: { ...draft, id: "untrusted" }, confidence: "medium", warnings: ["Check the plate."] };
      }
      if (method === "filaments.save") {
        writes.push(params);
        return { spools: [profile] };
      }
      if (method === "printers.setSlot") {
        writes.push(params);
        return { spools: loaded };
      }
      return {};
    },
    async (page, show) => {
      await show(<Settings printers={[printer]} onClose={() => {}} onRefresh={async () => {}}
        onPair={async () => {}} mcpNotices={{}} recordMcpNotice={() => {}} />);
      await press(page, "Loaded filaments…");
      await fillInput(page, '.slot-editor input[max="135"]', "32");
      await fillInput(page, '.slot-editor input[max="8"]', "8");
      await press(page, "Scan New Spool Photo…");
      expect(input(page, "Nozzle other layers").value).toBe("248");
      expect(page.textContent).toContain("Check the plate.");
      expect(writes).toEqual([]);
      await press(page, "Save and Assign");
      expect(writes).toEqual([draft, { destinationId: "p", amsId: 32, trayId: 8, libraryFilamentId: profile.id }]);
    },
    { capabilities: { filamentPhotoScan: true } },
  );
});

test("library scan prefills a new editor and cancelling a second picker preserves edits", async () => {
  const draft = { ...fromPreset(preset), finish: "Silk", notes: "1 kg" };
  const writes: unknown[] = [];
  let first = true;
  await withDesktop(
    (method, params) => {
      if (method === "filaments.list") return { spools: [] };
      if (method === "filaments.presets") return { presets: [], fallbackDefaults: {} };
      if (method === "identify_filament_photo") {
        if (!first) return null;
        first = false;
        return { draft: { ...draft, id: "untrusted" }, confidence: "high", warnings: [] };
      }
      writes.push([method, params]);
      return { spools: [profile] };
    },
    async (page, show) => {
      await show(<Library settingsVersion={0} onClose={() => {}} />);
      await press(page, "Choose Spool Photo…");
      expect(input(page, "Vendor").value).toBe("Studio");
      await fillInput(page, '[aria-label="Vendor"]', "Inland");
      await press(page, "Choose Spool Photo…");
      expect(input(page, "Vendor").value).toBe("Inland");
      expect(writes).toEqual([]);
      await press(page, "Save");
      expect(writes).toEqual([["filaments.save", { ...draft, vendor: "Inland" }]]);
    },
    { capabilities: { filamentPhotoScan: true } },
  );
});

test("partial capture needs capability, 20 photos, and a fresh confirmation", async () => {
  const images = Array.from({ length: 24 }, (_, i) => String(i).padStart(4, "0") + ".heic");
  const calls: unknown[] = [];
  const changes = { queue: [], error: "", loaded: true, enqueue: async () => {}, discard: async () => {}, retry: async () => {} };
  await withDesktop(() => ({}), async (page, show) => {
    const render = (count: number, supported: boolean | undefined, overrides: Partial<Project> = {}) => show(
      <ProjectView
        project={{ ...stl, current: undefined, state: "new", capture: images.slice(0, count),
          captureDeclared: { source: "object-capture", images, run: "scan-1", canStartIncomplete: true }, ...overrides }}
        printers={[]} capabilities={supported === undefined ? undefined : { allowIncompleteCapture: supported }} changes={changes}
        apply={() => {}} onBack={() => {}} mutate={async (method, params) => { calls.push({ method, params }); return {}; }}
      />,
    );
    await render(0, true);
    expect(page.textContent).not.toContain("scan photos arrived");
    expect(page.textContent).toContain("Start making");
    await render(20, true, { progress: "Receiving files from your iPhone" });
    expect(page.textContent).not.toContain("Start with 20 photos");
    expect(page.textContent).not.toContain("scan photos arrived");
    expect(desktopButton(page, "Start making").disabled).toBe(true);
    await render(20, true, { capture: Array(20).fill(images[0]) });
    expect(page.textContent).toContain("Start making");
    expect(page.textContent).not.toContain("scan photos arrived");
    await render(20, undefined);
    expect(page.textContent).toContain("20 of 24 scan photos arrived");
    expect(page.textContent).not.toContain("update Counterpart");
    expect(page.textContent).not.toContain("Start making");
    expect(page.textContent).not.toContain("Start with 20 photos");
    await render(20, true, { captureDeclared: { source: "object-capture", images, canStartIncomplete: false } });
    expect(page.textContent).not.toContain("Start with 20 photos");
    expect(page.textContent).toContain("or on your Mac");
    await render(19, true);
    expect(page.textContent).toContain("At least 20 photos");
    expect(page.textContent).not.toContain("Start with 19 photos");
    await render(20, false);
    expect(page.textContent).toContain("update Counterpart");
    expect(page.textContent).not.toContain("Start with 20 photos");
    await render(20, true, { progress: "  " });
    expect(page.textContent).not.toContain("Start making");
    await press(page, "Start with 20 photos");
    expect(page.querySelector("dialog")?.textContent).toContain("20 of 24 scan photos arrived. The remaining 4 will be skipped");
    await press(page, "Cancel");
    await press(page, "Start with 20 photos");
    await render(21, true);
    expect(page.querySelector("dialog")).toBeNull();
    expect(calls).toEqual([]);
    await press(page, "Start with 21 photos");
    await press(page, "Skip remaining photos and start");
    expect(calls).toEqual([{ method: "objects.start", params: {
      id: stl.id, allowIncompleteCapture: true, expectedCapture: { received: 21, total: 24, run: "scan-1" },
    } }]);
    await render(24, true);
    expect(page.textContent).not.toContain("Start with 24 photos");
    await render(20, true, { state: "failed" });
    expect(page.textContent).not.toContain("Start with 20 photos");
  });
});

test("PrintSheet locks settings on sliced plates and Copies handles empty input without snapping to 0", async () => {
  const fullPrinter = {
    ...printer,
    capabilities: { ...printer.capabilities, quality: true, strength: true, copies: true },
  };
  const slicedPlateProject = {
    ...stl,
    current: {
      model: "plate-1.3mf",
      renders: [],
    },
    plates: [{ id: "p1", name: "Plate 1", fileIndex: 0, plateIndex: 0, selected: true, sliced: true }],
  } as unknown as Project;
  await withDesktop(
    (method) => {
      if (method === "filaments.list") return { spools: [] };
      if (method === "objects.filaments") return loaded;
      if (method === "objects.colourMapping") return { trays: [], filaments: [] };
      return {};
    },
    async (page, show) => {
      await show(
        <PrintSheet project={slicedPlateProject} printers={[fullPrinter]} apply={() => {}} onClose={() => {}} />,
      );
      expect(page.querySelector('[data-testid="sliced-file-settings-note"]')?.textContent).toContain(
        "Uses the settings saved in this sliced file.",
      );
      const selects = [...page.querySelectorAll("dialog select")].filter((s) =>
        ["Quality", "Strength"].some((label) => s.closest("label")?.textContent?.includes(label)),
      ) as HTMLSelectElement[];
      expect(selects).toHaveLength(2);
      for (const s of selects) expect(s.disabled).toBe(true);
      const copies = [...page.querySelectorAll<HTMLInputElement>("dialog input[type='number']")].find((i) =>
        i.closest("label")?.textContent?.includes("Copies"),
      )!;
      expect(copies.disabled).toBe(true);

      // Now test unsliced project Copies input backspace & blur recovery.
      await show(
        <PrintSheet project={stl} printers={[fullPrinter]} apply={() => {}} onClose={() => {}} />,
      );
      const editableCopies = [...page.querySelectorAll<HTMLInputElement>("dialog input[type='number']")].find((i) =>
        i.closest("label")?.textContent?.includes("Copies"),
      )!;
      expect(editableCopies.disabled).toBe(false);
      expect(editableCopies.value).toBe("1");
      await fillInput(page, 'dialog input[type="number"]', "");
      expect(editableCopies.value).toBe("");
      await act(async () => {
        editableCopies.dispatchEvent(new window.Event("focusout", { bubbles: true }));
      });
      expect(editableCopies.value).toBe("1");
    },
  );
});

test("FilamentLibrary keeps basePreset and filamentId read-only and hides opacity pill on opaque spools", async () => {
  const opaqueSpool = {
    ...profile,
    id: "opaque-1",
    name: "Matte Black",
    colour: "#222222",
    opacity: "opaque" as const,
  };
  await withDesktop(
    (method) => {
      if (method === "filaments.list") return { spools: [opaqueSpool, profile] };
      if (method === "filaments.presets") return { presets: [preset], fallbackDefaults: {} };
      return {};
    },
    async (page, show) => {
      await show(<Library settingsVersion={0} onClose={() => {}} />);
      const badges = [...page.querySelectorAll(".opacity-badge")].map((el) => el.textContent);
      expect(badges).toEqual(["translucent"]);
      await act(async () => {
        page.querySelector<HTMLButtonElement>('[aria-label="Edit Sea glass"]')!.click();
      });
      const meta = page.querySelector('[data-testid="preset-metadata"]');
      expect(meta?.textContent).toContain("Base preset:");
      expect(meta?.textContent).toContain("Filament ID: PETG_1");
      expect(page.querySelector('[aria-label="Base preset"]')).toBeNull();
      expect(page.querySelector('[aria-label="Filament ID"]')).toBeNull();
    },
  );
});

test("MaterialLab renders setup fields, exact specimen picker, record metadata, feed linking and renew without stale leakage", async () => {
  const printerA = "a".repeat(64);
  const printerB = "d".repeat(64);
  const spool1 = "1".repeat(64);
  const spool2 = "2".repeat(64);
  const feed1 = "f".repeat(64);
  const projMatch = "11111111-1111-4111-8111-111111111111";
  const projOtherSpool = "22222222-2222-4222-8222-222222222222";
  const projOtherTest = "33333333-3333-4333-8333-333333333333";
  const calls: Record<string, unknown>[] = [];
  let feedsReply: { feedToken: string; label: string }[] = [];
  let linkedFeed: string | undefined;

  const makeReply = (destId = "p1") => ({
    enabled: true,
    destinationId: destId,
    printerToken: destId === "p1" ? printerA : printerB,
    destinations: [
      { id: "p1", name: "Workshop" },
      { id: "p2", name: "Studio" },
    ],
    spools: [
      { token: spool1, label: "Matte PLA", linkedFeed: destId === "p1" ? linkedFeed : undefined },
      { token: spool2, label: "Clear PETG" },
    ],
    tests: [
      {
        id: "clearance",
        title: "Fit clearance",
        instrument: "Calipers",
        instructions: "Measure each gap.",
        columns: ["nominal", "measured"],
        minRows: 1,
        paired: false,
        precision: false,
        setupFields: [
          { id: "nozzle", label: "Nozzle size", numeric: true, preset: "0.4", example: "0.4" },
          { id: "orientation", label: "Orientation", options: ["flat", "upright"], preset: "flat" },
          { id: "chamber", label: "Chamber temp", numeric: true, example: "45" },
        ],
      },
      {
        id: "seam",
        title: "Multi material bond",
        instrument: "Pull gauge",
        instructions: "Pull to separation.",
        columns: ["force"],
        minRows: 1,
        paired: true,
        precision: true,
      },
    ],
    specimens: [
      {
        projectId: projMatch,
        title: "Clearance coupon",
        token: spool1,
        test: "clearance",
        createdAt: "2026-12-20T10:00:00Z",
        setup: { nozzle: "0.6", orientation: "upright" },
      },
      {
        projectId: projOtherSpool,
        title: "Wrong spool coupon",
        token: spool2,
        test: "clearance",
        createdAt: "2026-12-20T10:00:00Z",
      },
      {
        projectId: projOtherTest,
        title: "Wrong test coupon",
        token: spool1,
        test: "seam",
        partnerToken: spool2,
        createdAt: "2026-12-20T10:00:00Z",
      },
    ],
    records: [
      {
        id: "rec-1",
        test: "clearance",
        title: "Fit clearance",
        printer: "Workshop",
        spool: "Matte PLA",
        source: "Calipers",
        conditions: "Dry",
        readings: "0.2, 0.21",
        summary: "0.01 mm offset",
        recordedAt: "2026-12-21T10:00:00Z",
        count: 1,
        active: true,
        reusable: true,
        setup: { nozzle: "0.4", orientation: "flat" },
      },
      {
        id: "rec-2",
        test: "clearance",
        title: "Fit clearance",
        printer: "Workshop",
        spool: "Matte PLA",
        source: "Calipers",
        conditions: "Old",
        readings: "0.2, 0.25",
        summary: "0.05 mm offset",
        recordedAt: "2026-12-19T10:00:00Z",
        count: 1,
        active: false,
        reusable: false,
      },
    ],
  });

  await withDesktop(
    (method, params) => {
      expect(method).toBe("filaments.lab");
      calls.push(params);
      if (params.action === "feeds") {
        return { ...makeReply(params.destinationId as string), feeds: feedsReply };
      }
      if (params.action === "link") {
        linkedFeed = "AMS 1 Slot 2";
        return makeReply(params.destinationId as string);
      }
      if (params.action === "unlink" || params.action === "renew") {
        linkedFeed = undefined;
        return makeReply(params.destinationId as string);
      }
      return makeReply((params.destinationId as string) || "p1");
    },
    async (page, show) => {
      await show(<MaterialLab back={() => {}} />);

      // Specimen picker shows ONLY exact match and defaults to "Other matching specimen" (never silently selected)
      const specimenSelect = [...page.querySelectorAll<HTMLSelectElement>("select")].find((s) =>
        s.closest("label")?.textContent?.includes("Test specimen project"),
      )!;
      expect(specimenSelect.value).toBe("");
      expect([...specimenSelect.options].map((o) => o.textContent)).toEqual([
        "Other matching specimen",
        "Clearance coupon · 2026-12-20",
      ]);
      expect(page.textContent).not.toContain(projMatch);

      // Setup fields start with server presets
      const nozzleInput = [...page.querySelectorAll<HTMLInputElement>("input")].find((i) =>
        i.closest("label")?.textContent?.includes("Nozzle size"),
      )!;
      const orientationSelect = [...page.querySelectorAll<HTMLSelectElement>("select")].find((s) =>
        s.closest("label")?.textContent?.includes("Orientation"),
      )!;
      expect(nozzleInput.value).toBe("0.4");
      expect(orientationSelect.value).toBe("flat");
      expect([...orientationSelect.options].map((o) => o.value)).toEqual(["", "flat", "upright"]);

      const selectValue = async (el: HTMLSelectElement, value: string) => {
        await act(async () => {
          el.querySelectorAll("option[selected]").forEach((o) => o.removeAttribute("selected"));
          el.querySelector<HTMLOptionElement>(`option[value="${value}"]`)!.selected = true;
          el.dispatchEvent(new window.Event("change", { bubbles: true }));
        });
      };

      // Choosing the matching specimen overrides setup presets from specimen.setup
      await selectValue(specimenSelect, projMatch);
      expect(nozzleInput.value).toBe("0.6");
      expect(orientationSelect.value).toBe("upright");

      const setField = async (el: HTMLInputElement | HTMLTextAreaElement, value: string) => {
        await act(async () => {
          if (el.tagName === "TEXTAREA") {
            const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")?.set;
            if (setter) setter.call(el, value);
            else el.value = value;
          } else {
            el.value = value;
          }
          el.dispatchEvent(new window.Event("input", { bubbles: true }));
          el.dispatchEvent(new window.Event("change", { bubbles: true }));
        });
      };

      // Record sends trimmed non-blank setup and optional projectId (omitting blank chamber)
      const sourceInput = [...page.querySelectorAll<HTMLInputElement>("input")].find((i) =>
        i.closest("label")?.textContent?.includes("Instrument and resolution"),
      )!;
      const conditionsInput = [...page.querySelectorAll<HTMLInputElement>("input")].find((i) =>
        i.closest("label")?.textContent?.includes("Conditions"),
      )!;
      const readingsArea = page.querySelectorAll<HTMLTextAreaElement>("textarea")[1]!;
      await setField(sourceInput, "Calipers 0.01 mm");
      await setField(conditionsInput, "Dry room");
      await setField(readingsArea, "0.2, 0.21");
      await press(page, "Save Measurements");
      const recordCall = calls.find((c) => c.action === "record")!;
      expect(recordCall).toEqual({
        action: "record",
        destinationId: "p1",
        test: "clearance",
        token: spool1,
        source: "Calipers 0.01 mm",
        conditions: "Dry room",
        readings: "0.2, 0.21",
        setup: { nozzle: "0.6", orientation: "upright" },
        projectId: projMatch,
      });

      // Expandable record details show reusable vs history only and setup key values
      expect(page.textContent).toContain("Reusable in matching designs");
      expect(page.textContent).toContain("History only");
      expect(page.textContent).toContain("Nozzle size · 0.4");
      expect(page.textContent).toContain("Orientation · flat");

      // Link loaded spool: empty feeds message
      await press(page, "Link loaded spool");
      expect(calls.at(-1)).toEqual({
        action: "feeds",
        destinationId: "p1",
        printerToken: printerA,
      });
      expect(page.textContent).toContain(
        "No identified spools on this printer. Measurements stay with the library spool.",
      );

      // Link loaded spool: non-empty feeds, explicit link, no feedToken visible, then unlink
      feedsReply = [{ feedToken: feed1, label: "AMS 1 Slot 2" }];
      await press(page, "Link loaded spool");
      expect(page.textContent).toContain("AMS 1 Slot 2");
      expect(page.textContent).not.toContain(feed1);
      await press(page, "AMS 1 Slot 2");
      expect(calls.at(-1)).toEqual({
        action: "link",
        destinationId: "p1",
        printerToken: printerA,
        token: spool1,
        feedToken: feed1,
      });
      expect(page.textContent).toContain("Linked to recorded feed · AMS 1 Slot 2");
      expect(page.textContent).toContain("Tagged rolls follow this feed.");
      expect(page.textContent).toContain("relink after swapping rolls or restarting the companion");
      expect(page.textContent).toContain("An identical replacement can’t be detected.");
      await press(page, "Unlink");
      expect(calls.at(-1)).toEqual({
        action: "unlink",
        destinationId: "p1",
        printerToken: printerA,
        token: spool1,
      });

      // Start new spool shows confirmation and sends renew
      await press(page, "Start new spool");
      expect(page.textContent).toContain("retires earlier measurements from automatic reuse");
      await press(page, "Confirm new spool");
      expect(calls.at(-1)).toEqual({
        action: "renew",
        destinationId: "p1",
        printerToken: printerA,
        token: spool1,
      });

      // Switching filament clears feeds, renew prompt, and specimen/setup selections
      await press(page, "Link loaded spool");
      expect(page.textContent).toContain("Choose a loaded spool to link");
      const filamentSelect = [...page.querySelectorAll<HTMLSelectElement>("select")].find((s) =>
        s.closest("label")?.textContent?.includes("Filament"),
      )!;
      await selectValue(filamentSelect, spool2);
      expect(page.textContent).not.toContain("Choose a loaded spool to link");
      expect(nozzleInput.value).toBe("0.4");
    },
  );
});

test("MaterialLab ask clears stale answers on spool switch plus clear and preserves clarification history only for follow-ups", async () => {
  const printerA = "a".repeat(64);
  const spool1 = "1".repeat(64);
  const spool2 = "2".repeat(64);
  const asks: Record<string, unknown>[] = [];
  let askCount = 0;

  const base = {
    enabled: false,
    destinationId: "p1",
    printerToken: printerA,
    destinations: [{ id: "p1", name: "Workshop" }],
    spools: [
      { token: spool1, label: "Matte PLA" },
      { token: spool2, label: "Clear PETG" },
    ],
    tests: [],
    records: [],
  };

  await withDesktop(
    (_method, params) => {
      if (params.action === "ask") {
        asks.push(params);
        askCount += 1;
        if (askCount === 1) {
          return {
            ...base,
            answer: {
              answer: "First reply",
              assumptions: "",
              followUp: "Indoor or outdoor?",
              choices: ["Indoor", "Outdoor"],
              calculations: [],
            },
          };
        }
        if (askCount === 2) {
          return {
            ...base,
            answer: {
              answer: "Second reply",
              assumptions: "",
              followUp: "Sustained load?",
              choices: ["Light", "Heavy"],
              calculations: [],
              history: [{ followUp: "Indoor or outdoor?", reply: "Outdoor" }],
            },
          };
        }
        return {
          ...base,
          answer: {
            answer: "Final reply",
            assumptions: "",
            followUp: "",
            choices: [],
            calculations: [],
            history: [
              { followUp: "Indoor or outdoor?", reply: "Outdoor" },
              { followUp: "Sustained load?", reply: "Heavy" },
            ],
          },
        };
      }
      return base;
    },
    async (page, show) => {
      await show(<MaterialLab back={() => {}} />);

      const setTextarea = async (el: HTMLTextAreaElement, value: string) => {
        await act(async () => {
          const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")?.set;
          if (setter) setter.call(el, value);
          else el.value = value;
          el.dispatchEvent(new window.Event("input", { bubbles: true }));
        });
      };
      const selectValue = async (el: HTMLSelectElement, value: string) => {
        await act(async () => {
          el.querySelectorAll("option[selected]").forEach((o) => o.removeAttribute("selected"));
          el.querySelector<HTMLOptionElement>(`option[value="${value}"]`)!.selected = true;
          el.dispatchEvent(new window.Event("change", { bubbles: true }));
        });
      };

      const questionArea = page.querySelector<HTMLTextAreaElement>("textarea")!;
      await setTextarea(questionArea, "Will this bracket hold 5 kg?");
      await press(page, "Ask about this setup");
      expect(page.textContent).toContain("First reply");
      expect(asks[0]).toEqual({
        action: "ask",
        destinationId: "p1",
        printerToken: printerA,
        token: spool1,
        question: "Will this bracket hold 5 kg?",
      });

      // First follow-up has no prior history -> omits history
      await press(page, "Outdoor");
      expect(page.textContent).toContain("Second reply");
      expect(asks[1]).toEqual({
        action: "ask",
        destinationId: "p1",
        printerToken: printerA,
        token: spool1,
        question: "Will this bracket hold 5 kg?",
        followUp: "Indoor or outdoor?",
        reply: "Outdoor",
      });

      // Second follow-up sends prior history from answer.history
      await press(page, "Heavy");
      expect(page.textContent).toContain("Final reply");
      expect(asks[2]).toEqual({
        action: "ask",
        destinationId: "p1",
        printerToken: printerA,
        token: spool1,
        question: "Will this bracket hold 5 kg?",
        followUp: "Sustained load?",
        reply: "Heavy",
        history: [{ followUp: "Indoor or outdoor?", reply: "Outdoor" }],
      });

      // Fresh ask on the same question never replays prior history
      await press(page, "Ask about this setup");
      expect(asks[3]).toEqual({
        action: "ask",
        destinationId: "p1",
        printerToken: printerA,
        token: spool1,
        question: "Will this bracket hold 5 kg?",
      });

      // Switching spool then clearing the question must NOT resurrect the old answer
      const filamentSelect = [...page.querySelectorAll<HTMLSelectElement>("select")].find((s) =>
        s.closest("label")?.textContent?.includes("Filament"),
      )!;
      await selectValue(filamentSelect, spool2);
      expect(page.textContent).not.toContain("Final reply");
      await setTextarea(questionArea, "");
      expect(page.textContent).not.toContain("Final reply");
    },
  );
});

test("Library shows loaded printer slots even when never saved, preserves duplicate physical slots, labels unique library matches, and filters search", async () => {
  const calls: string[] = [];
  const savedMatte = {
    id: "saved-matte-black",
    material: "PLA Matte",
    colour: "#111111",
    name: "Matte Charcoal",
    filamentId: "GFA01",
  };
  const savedOther = {
    id: "saved-petg-clear",
    material: "PETG",
    colour: "#00AA88",
    name: "Workshop Green",
  };
  await withDesktop(
    (method, params) => {
      calls.push(`${method}:${JSON.stringify(params ?? {})}`);
      if (method === "filaments.list") return { spools: [savedMatte, savedOther] };
      if (method === "printers.filaments") {
        return {
          filaments: [
            {
              destinationId: "h3c",
              slot: 2,
              label: "AMS-3H 2",
              name: "PLA Matte Black",
              material: "PLA Matte",
              colour: "#111111",
              filamentId: "GFA01",
              feed: "ams",
              libraryFilamentId: "saved-matte-black",
            },
            {
              destinationId: "h3c",
              slot: 4,
              label: "AMS-3H 4",
              name: "PLA Matte Ivory",
              material: "PLA Matte",
              colour: "#EEEEEE",
              filamentId: "GFA01",
              feed: "ams",
            },
          ],
          unavailable: [
            {
              destinationId: "h3c",
              slot: 8,
              label: "AMS-3H 8",
              feed: "ams",
              material: "TPU 75A",
              colour: "#FF5500",
              name: "TPU 75A Orange",
              reason: "Needs 2.85 mm toolhead",
            },
          ],
        };
      }
      if (method === "filaments.import") return { spools: [savedMatte, savedOther], imported: 0 };
      throw new Error(`unexpected ${method}`);
    },
    async (page, show) => {
      await show(
        <Library
          settingsVersion={0}
          printers={[
            { id: "h3c", name: "H3C", backend: "test", state: "ready" },
            { id: "p1s", name: "P1S", backend: "test", state: "ready" },
          ]}
          defaultDestinationId="h3c"
          onClose={() => {}}
        />,
      );
      // Only queries the scoped printer, never the whole farm, and never writes to printer
      expect(calls.filter((c) => c.startsWith("printers.filaments:"))).toEqual([
        'printers.filaments:{"destinationId":"h3c"}',
      ]);
      expect(calls.some((c) => c.startsWith("printers.setSlot:"))).toBe(false);

      // Both duplicate physical slots (same GFA01, different colors) render independently
      const loadedSection = page.querySelector('[aria-label="Loaded on H3C"]')!;
      expect(loadedSection.textContent).toContain("AMS-3H 2");
      expect(loadedSection.textContent).toContain("#111111");
      expect(loadedSection.textContent).toContain("AMS-3H 4");
      expect(loadedSection.textContent).toContain("#EEEEEE");
      expect(loadedSection.textContent).toContain("Needs 2.85 mm toolhead");
      expect(loadedSection.textContent).toContain("Blocked");

      // Saved profiles are labeled unambiguously (loaded match badged, not called "spares")
      const savedSection = page.querySelector('[aria-label="Saved Profiles"]')!;
      expect(savedSection.textContent).toContain("Loaded in AMS-3H 2");
      expect(savedSection.textContent).toContain("Workshop Green");
      expect(page.textContent).not.toMatch(/spare spool/i);

      // Search filters both loaded slots and saved profiles
      await fillInput(page, 'input[type="search"]', "ivory");
      expect(loadedSection.textContent).toContain("AMS-3H 4");
      expect(loadedSection.textContent).not.toContain("AMS-3H 2");
      expect(savedSection.textContent).toContain("No matching saved profiles.");

      // Import refreshes live printer inventory too
      await fillInput(page, 'input[type="search"]', "");
      await press(page, "Import from Slicer");
      expect(calls.filter((c) => c.startsWith("printers.filaments:")).length).toBe(2);
    },
  );
});

test("Library handles offline, empty, stale refresh, older companions without libraryFilamentId, and out-of-order printer switches", async () => {
  type Deferred = { resolve: (v: unknown) => void; reject: (e: unknown) => void };
  const pending: Record<string, Deferred[]> = { p1: [], p2: [] };
  let p2Reads = 0;
  await withDesktop(
    (method, params) => {
      if (method === "filaments.list") {
        return {
          spools: [{ id: "s1", material: "PLA", colour: "#222222", name: "Studio Black" }],
        };
      }
      if (method === "printers.filaments") {
        const dest = (params as { destinationId: string }).destinationId;
        if (dest === "p1") {
          return new Promise((resolve, reject) => {
            pending.p1.push({ resolve, reject });
          });
        }
        if (dest === "p2") {
          p2Reads++;
          if (p2Reads === 1) {
            return {
              filaments: [
                {
                  destinationId: "p2",
                  slot: 1,
                  label: "AMS 1",
                  name: "PLA Red",
                  material: "PLA",
                  colour: "#CC0000",
                  filamentId: "GFA00",
                  feed: "ams",
                  // intentionally omits libraryFilamentId (older companion)
                },
              ],
            };
          }
          throw { refused: false, message: "printer busy" };
        }
        if (dest === "empty") return { filaments: [], unavailable: [] };
      }
      return {};
    },
    async (page, show) => {
      await show(
        <Library
          settingsVersion={0}
          printers={[
            { id: "p1", name: "Printer One", backend: "test", state: "ready" },
            { id: "p2", name: "Printer Two", backend: "test", state: "ready" },
            { id: "empty", name: "Empty Printer", backend: "test", state: "ready" },
            { id: "off", name: "Offline Printer", backend: "test", state: "offline" },
          ]}
          defaultDestinationId="p1"
          onClose={() => {}}
        />,
      );
      // Saved profile is immediately accessible while p1 is still loading
      expect(page.textContent).toContain("Studio Black");

      // Switch to p2 BEFORE p1's slow response resolves
      await chooseOption(page, '[aria-label="Printer"]', "p2");
      expect(page.textContent).toContain("PLA Red");
      expect(page.textContent).not.toContain("Loaded in");

      // Now resolve stale p1 response out-of-order: must NOT overwrite p2's slots!
      await act(async () => {
        pending.p1[0].resolve({
          filaments: [
            {
              destinationId: "p1",
              slot: 3,
              label: "AMS 3",
              name: "Stale Blue",
              material: "PETG",
              colour: "#0000FF",
              filamentId: "GFG01",
              feed: "ams",
            },
          ],
        });
      });
      expect(page.textContent).toContain("PLA Red");
      expect(page.textContent).not.toContain("Stale Blue");

      // Failed refresh on p2 keeps last read and marks it stale
      await press(page, "Read Again");
      expect(page.textContent).toContain("showing last read");
      expect(page.textContent).toContain("PLA Red");

      // Empty printer state
      await chooseOption(page, '[aria-label="Printer"]', "empty");
      expect(page.textContent).toContain("No spools reported on Empty Printer.");

      // Offline printer state never blocks saved profiles
      await chooseOption(page, '[aria-label="Printer"]', "off");
      expect(page.textContent).toContain("Offline Printer is offline.");
      expect(page.textContent).toContain("Studio Black");
    },
  );
});

test("PrintSheet consumes optional resume on objects.filaments, survives late library load, never clobbers user edits or Read Again, and never dispatches directly", async () => {
  const fullPrinter = {
    ...printer,
    capabilities: {
      ...printer.capabilities,
      quality: true,
      strength: true,
      copies: true,
      layerPauses: true,
      cachedEstimate: true,
    },
  };
  const projectWithStaleDefaults = {
    ...stl,
    settings: {
      status: "ready",
      archived: false,
      printDefaults: { quality: "draft", strength: "standard", copies: 1 },
    },
  } as unknown as Project;
  let resolveLibrary!: (v: unknown) => void;
  const cachedCalls: unknown[] = [];
  const printCalls: unknown[] = [];
  const matteA = {
    destinationId: "p",
    slot: 2,
    label: "AMS 2",
    name: "PLA Matte Black",
    material: "PLA Matte",
    colour: "#111111",
    filamentId: "GFA01",
    feed: "ams",
    suggested: false,
  };
  const matteB = {
    destinationId: "p",
    slot: 4,
    label: "AMS 4",
    name: "PLA Matte Ivory",
    material: "PLA Matte",
    colour: "#EEEEEE",
    filamentId: "GFA01",
    feed: "ams",
    suggested: true,
  };
  const savedIvory = {
    id: "prof-ivory",
    material: "PLA Matte",
    colour: "#EEEEEE",
    name: "Ivory Tuned",
  };
  await withDesktop(
    (method, params) => {
      if (method === "objects.colourMapping") return { filaments: [], trays: [] };
      if (method === "objects.filaments") {
        return {
          filaments: [matteA, matteB],
          unavailable: [
            {
              destinationId: "p",
              slot: 8,
              label: "AMS 8",
              feed: "ams",
              reason: "Needs 2.85 mm",
            },
          ],
          resume: {
            quality: "fine",
            strength: "strong",
            copies: 3,
            pauseBeforeLayers: [12, 4],
            libraryFilamentId: "prof-ivory",
          },
        };
      }
      if (method === "filaments.list") {
        return new Promise((resolve) => {
          resolveLibrary = resolve;
        });
      }
      if (method === "objects.cachedEstimate") {
        cachedCalls.push(params);
        return { hit: false };
      }
      if (method === "objects.print") {
        printCalls.push(params);
        return {};
      }
      return {};
    },
    async (page, show) => {
      await show(
        <PrintSheet
          project={projectWithStaleDefaults}
          printers={[fullPrinter]}
          capabilities={{ cachedEstimate: true }}
          apply={() => {}}
          onClose={() => {}}
        />,
      );
      // Resume wins over stale printDefaults (draft/standard/1 -> fine/strong/3)
      const selects = [...page.querySelectorAll<HTMLSelectElement>("select")];
      expect(selects.some((s) => s.value === "fine")).toBe(true);
      expect(selects.some((s) => s.value === "strong")).toBe(true);
      const copiesInput = page.querySelector<HTMLInputElement>('input[type="number"]')!;
      expect(copiesInput.value).toBe("3");
      // Blocked row preserved
      expect(page.textContent).toContain("Needs 2.85 mm");
      // Late-loading Filament Library resolves resumed libraryFilamentId automatically
      await act(async () => {
        resolveLibrary({ spools: [savedIvory] });
      });
      const profileSelect = page.querySelector<HTMLSelectElement>(
        '[aria-label="Filament Library profile"]',
      )!;
      expect(profileSelect.value).toBe("prof-ivory");
      // User manual edit + Read Again must NOT be clobbered by resume
      const qualitySelect = [...page.querySelectorAll<HTMLSelectElement>("select")].find(
        (s) => s.closest("label")?.textContent?.includes("Quality"),
      )!;
      qualitySelect.setAttribute("data-test-q", "1");
      await chooseOption(page, '[data-test-q="1"]', "draft");
      await press(page, "Read Again");
      expect(qualitySelect.value).toBe("draft");
      // Never directly dispatches Print
      expect(printCalls).toHaveLength(0);
      expect(cachedCalls.length).toBeGreaterThan(0);
    },
  );
});

test("PrintSheet consumes positional libraryFilamentIds from objects.colourMapping.resume and honors capability restrictions", async () => {
  const limitedPrinter = {
    ...printer,
    capabilities: {
      ...printer.capabilities,
      quality: true,
      strength: false,
      copies: false,
      customFilaments: true,
      filaments: "ams",
    },
  };
  const multiProject = {
    ...stl,
    current: { model: "multi.3mf", renders: [] },
  } as unknown as Project;
  const profA = { id: "prof-a", material: "PLA", colour: "#111111", name: "Black Tuned" };
  const profB = { id: "prof-b", material: "PETG", colour: "#00AA88", name: "Green Tuned" };
  await withDesktop(
    (method) => {
      if (method === "filaments.list") return { spools: [profA, profB] };
      if (method === "objects.colourMapping") {
        return {
          modelVersion: "v2",
          filaments: [
            { index: 1, name: "Body", colour: "#111111", material: "PLA", slot: 1 },
            { index: 2, name: "Seal", colour: "#00AA88", material: "PETG", slot: 2 },
          ],
          trays: [
            { destinationId: "p", slot: 1, label: "AMS 1", name: "PLA Black", material: "PLA", colour: "#111111", filamentId: "GFA00", feed: "ams" },
            { destinationId: "p", slot: 2, label: "AMS 2", name: "PETG Green", material: "PETG", colour: "#00AA88", filamentId: "GFG02", feed: "ams" },
          ],
          resume: {
            quality: "fine",
            strength: "max", // disallowed by capability strength: false
            copies: 4, // disallowed by capability copies: false
            libraryFilamentIds: [null, "prof-b"],
          },
        };
      }
      if (method === "objects.cachedEstimate") return { hit: false };
      return {};
    },
    async (page, show) => {
      await show(
        <PrintSheet
          project={multiProject}
          printers={[limitedPrinter]}
          capabilities={{ cachedEstimate: true }}
          apply={() => {}}
          onClose={() => {}}
        />,
      );
      const bodyProfile = page.querySelector<HTMLSelectElement>('[aria-label="Profile for Body"]')!;
      const sealProfile = page.querySelector<HTMLSelectElement>('[aria-label="Profile for Seal"]')!;
      expect(bodyProfile.value).toBe("");
      expect(sealProfile.value).toBe("prof-b");
      // Quality applied (offered), copies remained 1 (not offered)
      expect(page.querySelector<HTMLInputElement>('input[type="number"]')!.value).toBe("1");
    },
  );
});

test("FilamentLibrary opens Material Lab for the selected printer without breaking hook order and keeps it on back", async () => {
  const printerA = { ...printer, id: "p-a", name: "Workshop X1C" };
  const printerB = { ...printer, id: "p-b", name: "Bench H2D" };
  const labCalls: Record<string, unknown>[] = [];
  await withDesktop(
    (method, params) => {
      if (method === "status.get") return { capabilities: {} };
      if (method === "filaments.list") return { spools: [profile] };
      if (method === "printers.filaments") return { filaments: [] };
      if (method === "filaments.lab") {
        labCalls.push(params as Record<string, unknown>);
        return {
          enabled: false,
          destinationId: (params as { destinationId?: string }).destinationId ?? "p-a",
          printerToken: "b".repeat(64),
          destinations: [
            { id: "p-a", name: "Workshop X1C" },
            { id: "p-b", name: "Bench H2D" },
          ],
          spools: [],
          tests: [],
          records: [],
        };
      }
      return {};
    },
    async (page, show) => {
      await show(
        <Library
          settingsVersion={0}
          printers={[printerA, printerB]}
          defaultDestinationId="p-a"
          onClose={() => {}}
        />,
      );
      await chooseOption(page, '[aria-label="Printer"]', "p-b");
      expect(page.querySelector<HTMLSelectElement>('[aria-label="Printer"]')!.value).toBe("p-b");
      await press(page, "Material Lab…");
      expect(page.textContent).toContain("Material Lab");
      expect(labCalls).toEqual([{ action: "list", destinationId: "p-b" }]);
      await press(page, "Back to Library");
      expect(page.querySelector<HTMLSelectElement>('[aria-label="Printer"]')!.value).toBe("p-b");
    },
  );
});
