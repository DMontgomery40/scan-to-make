import { withDesktop, desktopButton, press, fillInput, chooseOption, sliceNow } from "./desktop";
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ar, canLocate, isPlacementSurface, gallery, partMesh, drawnColour, drawnParts, pictureFor, photoPicture, still, filePath, stageStill, pictureClock, PICTURE_PATIENCE_MS, NOT_DRAWN_LINE } from "../src/gallery";
import { act, createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ProjectPage, ProjectView } from "../src/ProjectView";
import { NEWEST_WAITS, earlierOnStage, designAnswer, designHistory, designThumbnail, inheritedConversation, pageDesign, sealedLine, showingDesign, twoTruthsLine, viewingLine } from "../src/designs";
import {
  MAKE_FROM_SCAN, FIT_CHOICE, COPY_CHOICE, USE_EXISTING_SCAN, canMakeFromScan, scanLineage, scansToReuse, scannedLine,
  FIT_SIZE_SOURCES, fitSizeDetail, fitMissing, makeFromScanParams, newFitChoice, newProjectParams,
  pageActions,
  activeSpoolText,
  designChecks,
  projectPage,
  codeEngineRow,
  passEnding,
  stageMark,
  passHeading,
  sizeFields,
  sizesAnswer,
  sizesParams,
  sizesUnchanged,
  sizeSource,
  KNOWN_ASK_KINDS,
  rowWords,
  askAnswerable,
  sizesCarried,
  requestedChange,
  AFTER_PRINTING,
  didItFitQuestion,
  projectGroups,
  plateEligible, plateItems, spareProblem, isMonitoring, printDestination, printerStatus, printerSummary,
  ReadOrder,
  estimateRequest,
  freezePlate,
  offeredChoices,
  printRequest,
  shownSlice,
  stageTint,
  matchPartFilamentIndex,
  resolvePartTints,
  slotUpdateOutcome,
  guardPlate,
  parseLayers,
  searchProject,
  searchSnippet,
  resolvedPrinter,
  projectThumbnail,
  words,
  startersShown,
  normalizeQuestion,
  validateAnswer,
  startingChoices,
  designerSettingsWords,
  slicerControls,
  obtainControl,
  obtainValue,
  addressField,
  folderModel,
  keepFields,
  typeSerial,
  canSelectPlate,
  plateStatusText,
  printNeedsCheck,
  AUTO_UPDATE_LABEL,
  AUTO_UPDATE_WORDS,
  autoUpdatePatch,
  autoUpdateSwitch,
  applyObjectList,
  polymerFamily,
} from "../src/domain.ts";
import type { Project, ReconstructionReview, SetupOptions } from "../src/types.ts";
import type { CodeEngineView } from "../src/domain.ts";
import {
  buildRegionAnswer,
  buildScaleAnswer,
  componentWords,
  formatPreviewExtent,
  parseExtentMm,
  selectionBox,
  suggestedComponent,
} from "../src/domain.ts";
const project = {
  id: "p",
  title: "Mount",
  instructions: "25 inches",
  state: "ready",
  photos: [],
  passes: [],
  updatedAtMs: 1,
  createdAtMs: 1,
  plates: [{ id: "a:1", selected: true }],
  directory: "/private/needle",
} as unknown as Project;
test("a project's picture is the object alone on the stage, never a photo of the room", () => {
  const rendered = { ...project, plates: undefined, current: { model: "current/model.stl", renders: ["current/renders/overview.png"] } } as unknown as Project;
  assert.equal(projectThumbnail({ ...rendered, photos: ["bottle.jpg"], capture: ["0001.heic"] }), "current/renders/overview.png", "until the computer draws it: the render");
  assert.equal(projectThumbnail({ ...rendered, picture: "pictures/part-1.png" }), "pictures/part-1.png");
  assert.equal(projectThumbnail({ ...project, plates: undefined, photos: ["bottle.jpg"], capture: ["0001.heic"] } as unknown as Project), undefined, "the placeholder, never the room");
});

// Pictures: the same entries as CounterpartKit and Android, from the shared cases.
test("every client derives the same pictures from the shared gallery cases", () => {
  const doc = JSON.parse(readFileSync(new URL("../../../packages/contracts/fixtures/project-gallery.json", import.meta.url), "utf8"));
  assert.ok(doc.cases.length >= 8);
  // `designs`: a sealed design shown from its history has its own pictures, never the newest design's.
  const shownCases = doc.cases.flatMap((item: { name: string; project: Project; designs?: Record<string, unknown[]> }) => [item,
    ...Object.entries(item.designs ?? {}).map(([id, entries]) => ({ name: `${item.name}, design ${id}`, project: showingDesign(item.project, id), entries }))]);
  assert.ok(shownCases.length > doc.cases.length);
  for (const item of shownCases) {
    const entries = gallery(item.project as Project);
    assert.deepEqual(entries.map((e) => e.id), item.entries.map((e: { id: string }) => e.id), item.name);
    if (item.photoPicture) assert.equal(photoPicture(item.project as Project), item.photoPicture, item.name);
    if (item.canLocate !== undefined) assert.equal(canLocate(item.project as Project), item.canLocate, item.name);
    entries.forEach((entry, index) => {
      const want = item.entries[index];
      assert.equal(entry.kind, want.kind, item.name);
      if (want.placementSurface !== undefined) assert.equal(isPlacementSurface(entry.kind), want.placementSurface, item.name);
      assert.equal(entry.label, want.label, item.name);
      assert.equal(entry.measures, want.measures, item.name);
      assert.equal(entry.colour, want.colour, item.name);
      assert.deepEqual(entry.sizeMm, want.sizeMm, item.name);
      assert.deepEqual(entry.photos ?? [], want.photos ?? [], item.name);
      if (want.still !== undefined) {
        const got = still(item.project as Project, entry);
        assert.equal(typeof got === "string" ? got : got.picture, want.still, `${item.name}: ${entry.id}'s stage`);
      }
      if ("assembly" in entry.drawing) {
        assert.equal(entry.drawing.assembly.seats[0]?.sizeReference?.measuredMm, want.measuredSpanMm, item.name);
      }
      const drawing = "assembly" in entry.drawing
        ? { assembly: { part: entry.drawing.assembly.part, object: entry.drawing.assembly.object, seats: entry.drawing.assembly.seats.length } }
        : entry.drawing;
      assert.deepEqual(drawing, want.drawing, item.name);
      // #840: what the stage's AR opens, the one rule every client derives (null: none).
      assert.ok("ar" in want, `${item.name}: ${entry.id} says what its AR opens`);
      assert.equal(ar(entry) ?? null, want.ar, `${item.name}: ${entry.id}'s AR`);
    });
  }
  const many = doc.cases.find((c: { name: string }) => c.name.includes("six plates"));
  assert.equal(gallery(many.project).length, 6, "a designer's six plates: six labelled entries");
});

test("an earlier design never carries the newest design's plates or plate choice", () => {
  const doc = JSON.parse(readFileSync(new URL("../../../packages/contracts/fixtures/project-gallery.json", import.meta.url), "utf8"));
  const p = doc.cases.find((c: { name: string }) => c.name.startsWith("a fit laid out on two plates")).project as Project;
  const [onePiece, threePlates, newest] = p.versions!.map((v) => showingDesign(p, v.id));
  assert.equal(onePiece!.plates, undefined);
  assert.equal(onePiece!.publishedSelection, undefined);
  assert.deepEqual(threePlates!.plates!.map((plate) => [plate.plateIndex, plate.name, plate.selected]), [[0, "Cradle", false], [1, "Feet", false], [2, "Clips", false]]);
  assert.equal(threePlates!.publishedSelection, undefined);
  assert.deepEqual(newest!.plates, p.plates, "the same file: its plates as they are, with what printed and which is chosen");
  assert.deepEqual(newest!.publishedSelection, p.publishedSelection);
  assert.equal(p.plates!.length, 2, "the project itself is untouched");
});

test("two designs of the very same file: only the page's own has the plates' progress and choice", () => {
  const doc = JSON.parse(readFileSync(new URL("../../../packages/contracts/fixtures/project-gallery.json", import.meta.url), "utf8"));
  const p = doc.cases.find((c: { name: string }) => c.name.startsWith("a fit laid out on two plates")).project as Project;
  const newest = p.versions!.at(-1)!;
  const again = { ...newest, id: "again", sealedAtMs: newest.sealedAtMs + 1 };
  const page = { ...p, versions: [...p.versions!, again], current: { ...p.current!, designId: again.id },
    plates: p.plates!.map((plate, i) => ({ ...plate, selected: i === 0, status: "printed", completedAtMs: 5, uncertain: true })) } as Project;
  const own = showingDesign(page, again.id), other = showingDesign(page, newest.id);
  assert.deepEqual(own.plates, page.plates);
  assert.deepEqual(own.publishedSelection, page.publishedSelection);
  assert.deepEqual(other.plates!.map((plate) => [plate.id, plate.name, plate.thumbnail]), page.plates!.map((plate) => [plate.id, plate.name, plate.thumbnail]));
  assert.ok(other.plates!.every((plate) => !plate.selected && plate.status === "not-printed" && !("completedAtMs" in plate) && !("uncertain" in plate)));
  assert.equal(other.publishedSelection, undefined);
  assert.equal(other.current?.designId, newest.id);
  // An older companion doesn't say whose the rows are: they stay with their file.
  assert.deepEqual(showingDesign({ ...page, current: p.current }, newest.id).plates, page.plates);
});

test("a finished print asks Did it fit? until it's answered, as the other clients do", () => {
  const done = {
    ...project,
    state: "printed",
    print: { monitor: { phase: "ended", endState: "done" } },
  } as unknown as Project;
  assert.equal(didItFitQuestion(done), "Did it fit?");
  assert.equal(didItFitQuestion({ ...done, kind: "published" }), "Did it come out right?");
  assert.equal(
    didItFitQuestion({ ...done, settings: { status: "printed", archived: false } }),
    "Did it fit?",
  );
  for (const status of ["works", "needs-changes", "not-printed"])
    assert.equal(didItFitQuestion({ ...done, settings: { status, archived: false } }), undefined, status);
  assert.equal(didItFitQuestion({ ...done, outcome: "works" }), undefined);
  // Accepted by the printer isn't finished; a cancelled print isn't asked about.
  assert.equal(didItFitQuestion({ ...done, print: { monitor: { phase: "watching" } } } as unknown as Project), undefined);
  assert.equal(didItFitQuestion({ ...done, print: { monitor: { phase: "ended", endState: "cancelled" } } } as unknown as Project), undefined);
  assert.equal(AFTER_PRINTING, "After printing: ");
});

test("sidebar failures need you, ready is a group rather than a selection", () => {
  const rows = ["ready", "failed", "needs-closeup", "printed"].map(
    (state, i) => ({ ...project, id: String(i), state }),
  );
  assert.deepEqual(
    projectGroups(rows).map((g) => [g.title, g.projects.map((p) => p.id)]),
    [
      ["Needs you", ["1", "2"]],
      ["Ready", ["0"]],
      ["Printed", ["3"]],
    ],
  );
  assert.equal(projectGroups([{ ...rows[1], archived: true }]).length, 0);
});

test("printer summary keeps the attention badge and active print with projects present", () => {
  const printers = [
    {
      id: "p1",
      name: "Bambu Lab P1S",
      // The companion's model is the printer's config code; the name is what to show (#766).
      model: "p1s",
      backend: "",
      state: "ready",
    },
    { id: "p2", name: "Desk", backend: "", state: "offline" },
  ];
  const rows = [
    { ...project, state: "printing", print: { destinationId: "p1" } },
  ];
  assert.deepEqual(printerSummary(printers, rows), {
    problems: 1,
    label: "Printers, 1 needs attention",
    status: "Bambu Lab P1S printing",
  });
  assert.equal(printerSummary([], rows).problems, 0);
  assert.equal(
    printerSummary(
      printers.map((p) => ({ ...p, state: "offline" })),
      rows,
    ).label,
    "Printers, 2 need attention",
  );
});

test("a print sheet rejects a changed plate and never adopts it", () => {
  const frozen = freezePlate(project);
  assert.equal(frozen, "a:1");
  assert.throws(() =>
    guardPlate(
      { ...project, plates: [{ ...project.plates![0], id: "b:2" }] },
      frozen,
    ),
  );
  assert.equal(frozen, "a:1");
});
// Plate 1's start couldn't be confirmed; every plate stays choosable, on the project and in Print, and only the plate
// that may have started asks for the printer check.
test("after an unconfirmed start every plate stays choosable, and only its plate asks for a printer check", () => {
  // The shared fixture the companion's own tests check: David's rig after plate 1's start timed out.
  const rig = JSON.parse(
    readFileSync(new URL("../../../packages/contracts/fixtures/six-plate-unconfirmed.json", import.meta.url), "utf8"),
  ) as Record<"unconfirmed" | "switched" | "back" | "cancelled", Project>;
  assert.equal(canSelectPlate(rig.unconfirmed), true);
  assert.equal(printNeedsCheck(rig.unconfirmed), true);
  assert.equal(canSelectPlate(rig.switched), true);
  assert.equal(printNeedsCheck(rig.switched), false, "another plate prints without the check");
  assert.equal(printNeedsCheck(rig.back), true, "back on plate 1 it asks again");
  assert.equal(printNeedsCheck(rig.cancelled), false, "a cancelled send was never sent (Codex on #380)");
  assert.equal(canSelectPlate({ ...rig.switched, state: "printing" }), false);
  const choices = { destinationId: "p1s", quality: "standard", strength: "standard", pauseBeforeLayers: [] } as Parameters<typeof printRequest>[1];
  assert.equal(printRequest("p", choices, "sha", rig.back.plates![0].id, true).checked, true);
  assert.equal("checked" in printRequest("p", choices, "sha", rig.switched.plates![3].id, false), false);
});
// #784: a send that may have reached the printer reads "Check print result" on Linux too, as on Apple and Android.
test("a plate whose send may have reached the printer reads Check print result, never its raw status", () => {
  assert.equal(plateStatusText({ status: "unknown" }), "Check print result");
  assert.equal(plateStatusText({ status: "failed" }), "Print failed");
  assert.equal(plateStatusText({ status: "failed", completedAtMs: 1 }), "Reprint failed · printed before");
  assert.equal(plateStatusText({ status: "not-printed" }), "Not printed");
  const rig = JSON.parse(
    readFileSync(new URL("../../../packages/contracts/fixtures/six-plate-unconfirmed.json", import.meta.url), "utf8"),
  ) as Record<"unconfirmed", Project>;
  const html = renderToStaticMarkup(createElement(ProjectPage, {
    project: rig.unconfirmed, printers: [], apply() {}, mutate: async () => ({}), onBack() {}, onView() {}, viewing: undefined,
    changes: { queue: [], loaded: true, error: "", enqueue: async () => {}, discard: async () => {}, retry: async () => {} } as never,
    capabilities: { projectSettings: true }, projects: [rig.unconfirmed], onOpenProject() {},
  }));
  assert.match(html, /Check print result/);
  assert.doesNotMatch(html, /<span>unknown<\/span>/);
});
test("read issued before a mutation cannot overwrite its result", () => {
  const order = new ReadOrder();
  const a = order.begin();
  order.invalidate();
  assert.equal(order.accept(a), false);
  const b = order.begin();
  const c = order.begin();
  assert.equal(order.accept(c), true);
  assert.equal(order.accept(b), false);
});
test("search includes conversation but excludes paths and identifiers", () => {
  assert.equal(searchProject(project, "25 inches"), true);
  assert.equal(searchProject(project, "needle"), false);
  assert.equal(
    searchProject(
      {
        ...project,
        messages: [
          { id: "secret-id", text: "make it green", atMs: 2, photos: [] },
        ],
      },
      "green",
    ),
    true,
  );
});
test("an active spool uses a declared or tagged name and keeps the location and swatch separate", () => {
  const slot = {slot: "34", material: "PETG", color: "#F9C1BD"};
  assert.equal(activeSpoolText(slot), "34 · PETG");
  assert.equal(activeSpoolText({...slot, name: "Beige"}), "34 · PETG");
  assert.equal(activeSpoolText({...slot, label: "AMS-3H 7", name: "Translucent Pink PETG", nameSource: "rfid"}), "AMS-3H 7 · Translucent Pink PETG");
  assert.equal(activeSpoolText({...slot, name: "My pink", nameSource: "manual"}), "34 · My pink");
});

test("layer pauses use exact integers within the estimate, unique and sorted", () => {
  assert.deepEqual(parseLayers("5, 2, 5", 6), [2, 5]);
  for (const s of ["1", "2.5", "2oops", "9", "-4"])
    assert.throws(() => parseLayers(s, 6));
});
test("dynamic questions preserve primitives and reject unsupported schema", () => {
  const q = normalizeQuestion({
    id: "q",
    mode: "form",
    message: "Confirm",
    expiresAtMs: 9999999999999,
    requestedSchema: {
      type: "object",
      required: ["ok", "copies"],
      properties: {
        ok: { type: "boolean" },
        copies: { type: "integer", minimum: 1, maximum: 3 },
        route: { type: "string", enum: ["lan", "cloud"] },
      },
    },
  });
  assert.equal(q.supported, true);
  assert.deepEqual(
    validateAnswer(q, { ok: false, copies: "2", route: "lan" }),
    { ok: false, copies: 2, route: "lan" },
  );
  assert.throws(() => validateAnswer(q, { copies: "2" }));
  assert.throws(() => validateAnswer(q, { ok: true, copies: "4" }));
  assert.equal(
    normalizeQuestion({
      id: "q",
      message: "X",
      expiresAtMs: 1,
      requestedSchema: {
        type: "object",
        properties: { nested: { type: "object" } },
      },
    }).supported,
    false,
  );
});
test("a late mutation response cannot replace newer project state", async () => {
  const { newerProject } = await import("../src/domain");
  const newer = { ...project, updatedAtMs: 10, state: "printing" };
  assert.equal(
    newerProject(newer, { ...project, updatedAtMs: 9, state: "ready" }).state,
    "printing",
  );
  assert.equal(newerProject(project, newer).state, "printing");
});
const review: ReconstructionReview = {
  id: "123e4567-e89b-42d3-a456-426614174000",
  kind: "region",
  preview: "reconstruction-preview.stl?reviewId=123e4567-e89b-42d3-a456-426614174000",
  previewMeshSha256: "a".repeat(64),
  boundsMin: [0, 0, 0], boundsMax: [10, 4, 2],
  extents: { x: 10, y: 4, z: 2 }, scaleKnown: false,
  suggestion: { type: "component", reason: "Largest piece", extents: { x: 8, y: 4, z: 2 } },
  components: [
    { index: 0, vertices: 100, faces: 50, share: 0.8, boundsMin: [1, 0, 0], boundsMax: [9, 4, 2], extents: { x: 8, y: 4, z: 2 } },
    { index: 1, vertices: 10, faces: 5, share: 0.2, boundsMin: [0, 0, 0], boundsMax: [1, 1, 1], extents: { x: 1, y: 1, z: 1 } },
  ],
};
test("reconstruction answers bind to the current review hash and kind", () => {
  assert.deepEqual(buildRegionAnswer(review, { type: "suggested" }),
    { type: "region", previewMeshSha256: "a".repeat(64), selection: { type: "suggested" } });
  assert.deepEqual(buildRegionAnswer(review, { type: "component", index: 1 }).type, "region");
  assert.throws(() => buildRegionAnswer(review, { type: "component", index: 9 }));
  assert.throws(() => buildRegionAnswer({ ...review, previewMeshSha256: undefined }, { type: "suggested" }));
  assert.throws(() => buildScaleAnswer(review, "x", 50));
  const scale = { ...review, kind: "scale" as const, meshSha256: "b".repeat(64), previewMeshSha256: undefined };
  assert.deepEqual(buildScaleAnswer(scale, "y", 42.5),
    { type: "scale", meshSha256: "b".repeat(64), axis: "y", extentMm: 42.5 });
  assert.throws(() => buildScaleAnswer(scale, "y", Number.NaN));
  assert.throws(() => buildScaleAnswer(scale, "y", 0.5));
});
test("crop must be finite, ordered, and overlap the preview", () => {
  assert.equal(buildRegionAnswer(review, { type: "crop", min: [2, 0, 0], max: [5, 4, 2] }).type, "region");
  assert.throws(() => buildRegionAnswer(review, { type: "crop", min: [5, 0, 0], max: [5, 4, 2] }));
  assert.throws(() => buildRegionAnswer(review, { type: "crop", min: [20, 0, 0], max: [30, 4, 2] }));
  assert.throws(() => buildRegionAnswer(review, { type: "crop", min: [Number.NaN, 0, 0], max: [5, 4, 2] }));
});
test("preview units are never labelled mm without a proven scale", () => {
  assert.match(formatPreviewExtent(review, 10), /preview units/);
  assert.doesNotMatch(formatPreviewExtent(review, 10), /mm/);
  assert.equal(formatPreviewExtent({ ...review, scaleKnown: true, scaleMPerUnit: 0.002 }, 10), "20 mm");
  assert.match(formatPreviewExtent({ ...review, scaleKnown: true }, 10), /preview units/);
});
test("suggestion and component boxes drive the highlight; words stay human", () => {
  assert.equal(suggestedComponent(review)?.index, 0);
  assert.deepEqual(selectionBox(review, { type: "suggested" }), { min: [1, 0, 0], max: [9, 4, 2] });
  assert.deepEqual(selectionBox(review, { type: "component", index: 1 }), { min: [0, 0, 0], max: [1, 1, 1] });
  const anchor = { ...review, suggestion: { type: "anchor-region" as const, reason: "Near tap", extents: { x: 2, y: 2, z: 2 } } };
  assert.equal(selectionBox(anchor, { type: "suggested" }), undefined);
  assert.match(componentWords(review.components![0]!), /Piece 1 — 80% of the model · 50 triangles/);
  assert.throws(() => parseExtentMm(""), /between 1 and 10,000 mm/);
  assert.throws(() => parseExtentMm("12x"));
  assert.equal(parseExtentMm("12.5"), 12.5);
});

test("the print sheet's estimate slices exactly what Print sends, and Print sends only the slice whose pictures were shown", () => {
  const filament = { slot: 2, colour: "#FFD200", material: "PLA", name: "Bambu PLA Basic", filamentId: "GFA00", destinationId: "p1s" };
  const choices = { destinationId: "p1s", quality: "fine", strength: "strong", copies: 2, filament, material: "PETG", pauseBeforeLayers: [3, 20] };
  const sha = "a".repeat(64);
  const estimate = estimateRequest("o1", choices);
  // A loaded spool wins over "what's loaded"; the estimate takes every choice Print takes.
  assert.deepEqual(estimate, { id: "o1", destinationId: "p1s", quality: "fine", strength: "strong", copies: 2, filament, pauseBeforeLayers: [3, 20] });
  const { destinationId: _d, ...same } = estimate;
  assert.deepEqual(printRequest("o1", choices, sha, "plate-1"), { ...same, expectedPlate: "plate-1", sliceSha256: sha });
  const plain = { ...choices, filament: undefined, pauseBeforeLayers: [] };
  assert.deepEqual((estimateRequest("o1", plain) as { colour?: unknown }).colour, { material: "PETG" });
  assert.equal("pauseBeforeLayers" in estimateRequest("o1", plain), false);
  assert.equal("expectedPlate" in printRequest("o1", plain, sha), false);
  // The design goes back with its slice, and only in Print: the companion's estimate takes no such field.
  assert.deepEqual(printRequest("o1", choices, sha, "plate-1", false, undefined, "design-1"),
    { ...same, expectedPlate: "plate-1", designId: "design-1", sliceSha256: sha });
  assert.equal("designId" in printRequest("o1", plain, sha), false);
  assert.equal("designId" in same, false);
  // Only an estimate whose pictures are of its own sliced file can be printed.
  const views = [
    { name: "top", label: "From above", png: "iVBORw0KGgo=", width: 400, height: 400 },
    { name: "bed_side", label: "From the side", png: "iVBORw0KGgo=", width: 400, height: 200 },
  ];
  const base = { destinationId: "p1s", quality: "fine", strength: "strong" };
  assert.equal(shownSlice({ ...base, sliceSha256: sha, preview: { sha256: sha, views } }), sha);
  assert.equal(shownSlice({ ...base, sliceSha256: sha }), undefined, "an MCP that draws nothing");
  assert.equal(shownSlice({ ...base, sliceSha256: sha, preview: { sha256: "b".repeat(64), views } }), undefined, "pictures of another file");
  assert.equal(shownSlice({ ...base, preview: { sha256: sha, views } }), undefined, "an older companion");
  assert.equal(shownSlice(undefined), undefined);
});

test("the print sheet sends only the choices the printer's MCP offers, so its estimate (and Print) aren't refused", () => {
  const chosen = {
    destinationId: "p1s",
    quality: "fine",
    strength: "max",
    copies: 3,
    pauseBeforeLayers: [5],
  };
  const all = {
    quality: true,
    strength: true,
    copies: true,
    layerPauses: true,
  };
  assert.deepEqual(
    offeredChoices(chosen, {
      capabilities: all,
      sliced: false,
      savedCopies: false,
    }),
    chosen,
  );
  // An MCP without those choices: its own preset, and no copies unless some were saved (then exactly one).
  assert.deepEqual(
    offeredChoices(chosen, {
      capabilities: {},
      sliced: false,
      savedCopies: false,
    }),
    {
      destinationId: "p1s",
      quality: "standard",
      strength: "standard",
      copies: undefined,
      pauseBeforeLayers: [],
    },
  );
  assert.equal(
    offeredChoices(chosen, {
      capabilities: {},
      sliced: false,
      savedCopies: true,
    }).copies,
    1,
  );
  assert.equal(
    "copies" in
      estimateRequest(
        "o1",
        offeredChoices(chosen, {
          capabilities: {},
          sliced: false,
          savedCopies: false,
        }),
      ),
    false,
  );
  // A sliced plate keeps its own settings.
  assert.deepEqual(
    offeredChoices(chosen, {
      capabilities: all,
      sliced: true,
      savedCopies: false,
    }),
    {
      destinationId: "p1s",
      quality: "standard",
      strength: "standard",
      copies: 1,
      pauseBeforeLayers: [],
    },
  );
});

// The starters follow the view, not how many projects there are: the Projects view lists them with or without
// projects.
test("Home lists the starters in the Projects view whatever projects exist", () => {
  assert.equal(startersShown({ search: "", filter: "all" }), true);
  assert.equal(startersShown({ search: "   ", filter: "all" }), true);
  assert.equal(startersShown({ search: "caliper", filter: "all" }), false);
  assert.equal(startersShown({ search: "", filter: "working" }), false);
  assert.equal(startersShown({ search: "", filter: "archived" }), false);
});

test("MCP row shows the printer’s checkout separately from the app copy", async () => {
  const { readFile } = await import("node:fs/promises");
  const { mcpUsageWords } = await import("../src/domain.ts");
  const fixture = JSON.parse(
    await readFile(
      new URL(
        "../../../packages/contracts/fixtures/mcp-profile-copies.json",
        import.meta.url,
      ),
      "utf8",
    ),
  );
  assert.equal(
    mcpUsageWords(fixture.uses[0]),
    "Bambu Lab P1S uses your copy at /home/ada/mcp-3D-printer-server (1.2.25).",
  );
  assert.equal(fixture.appCopy.version, "1.2.45");
});

test("Settings → Printers follow-up: two P1S profiles get Moves that read apart, in listed order; another client's update shows in its MCP's group", async () => {
  const { readFile } = await import("node:fs/promises");
  const { mcpMoves, mcpPackageIds, mcpUsageWords, mcpUpdateNotices } = await import("../src/domain.ts");
  const { packages } = JSON.parse(await readFile(new URL("../../../packages/contracts/fixtures/mcp-printer-moves.json", import.meta.url), "utf8"));
  const titles = packages.flatMap((pkg: any) => mcpMoves(pkg).map((move) => move.title));
  assert.equal(new Set(titles).size, 2, "two P1S Moves never read the same");
  for (const pkg of packages) assert.deepEqual(mcpMoves(pkg).map((move) => move.mcpId), pkg.uses.filter((use: any) => use.canMove).map((use: any) => use.mcpId));
  assert.match(mcpUsageWords(packages[0].uses[0]), /older than Counterpart’s copy \(1\.1\.69\)/);
  // A companion before Nov 6 (no moves, no words): listed order, not sorted ids, each naming its copy.
  const older = {package: "bambu-printer-mcp", label: "bambu-printer-mcp", description: "", installed: true, appMcpId: "mcp-a", installs: [], uses: [
    {destinationId: "z", printer: "Bambu Lab P1S", mcpId: "mcp-f", kind: "app", path: "/x/printers/bambu-1.1.46", version: "1.1.65", canMove: true},
    {destinationId: "a", printer: "Bambu Lab P1S", mcpId: "mcp-0", kind: "checkout", path: "/x/bambu-printer-mcp", canMove: true}]};
  assert.deepEqual(mcpMoves(older).map((move) => move.mcpId), ["mcp-f", "mcp-0"]);
  assert.notEqual(mcpMoves(older)[0]!.title, mcpMoves(older)[1]!.title);
  // An mcp.update.* event from any client is a notice under its package (the Move's install and Counterpart's copy).
  const id = packages[1].moves[0].mcpId;
  const notices = mcpUpdateNotices({}, [{type: "mcp.update.started", title: "Updating mcp-3D-printer-server", body: "1.2.25 to 1.2.50", data: {mcpId: id}}]);
  assert.ok(mcpPackageIds(packages[1]).includes(id) && notices[id]);
  assert.ok(mcpPackageIds(packages[1]).includes(packages[1].appMcpId));
  assert.ok(!mcpPackageIds(packages[0]).includes(id), "never under the other MCP");
});

test("an accepted MCP move explains that it waits for Counterpart's own work", async () => {
  const {readFile} = await import("node:fs/promises");
  const {mcpMoveNotice} = await import("../src/domain.ts");
  const reply = JSON.parse(await readFile(new URL("../../../packages/contracts/fixtures/mcp-update-waiting.json", import.meta.url), "utf8"));
  assert.equal(mcpMoveNotice(reply), "Moves to Counterpart’s updated copy as soon as Counterpart finishes its work on this printer.");
});

// Nov 6, "mcps won't update they just spin forever": Update answered `waiting`, and Linux showed the bare word. Every
// answer is a sentence.
test("Update's answer is a sentence, and waiting says what for", async () => {
  const {readFile} = await import("node:fs/promises");
  const {mcpUpdateNotice} = await import("../src/domain.ts");
  const waiting = JSON.parse(await readFile(new URL("../../../packages/contracts/fixtures/mcp-update-waiting.json", import.meta.url), "utf8"));
  assert.equal(mcpUpdateNotice(waiting), "Updates as soon as Counterpart finishes its work on this printer.");
  assert.equal(mcpUpdateNotice({update: {state: "started", toVersion: "1.1.76"}}), "Updating to 1.1.76…");
  assert.equal(mcpUpdateNotice({update: {state: "current"}}), "Already the newest version.");
  assert.equal(mcpUpdateNotice({update: {state: "unresolved", found: "It runs over SSH."}}), "It runs over SSH.");
  assert.equal(mcpUpdateNotice({state: "waiting"}), "Updates as soon as Counterpart finishes its work on this printer.", "an older companion's flat answer");
  for (const state of ["waiting", "started", "current", "unresolved"]) assert.notEqual(mcpUpdateNotice({update: {state}}), state);
});

test("a designer's file starts at its own settings, never the saved quality and strength", () => {
  const settings = { printDefaults: { quality: "draft", strength: "strong", copies: 2 } };
  const designer = { settings, current: { model: "current/model.3mf", renders: [], ownSettings: true } } as unknown as Project;
  assert.deepEqual(startingChoices(designer), { copies: 2 });
  assert.equal(designerSettingsWords(designer, "standard", "standard"), "Prints with the designer’s settings saved in this file.");
  assert.equal(designerSettingsWords(designer, "fine", "standard"), "Changes the designer’s settings saved in this file.");
  const unknown = { settings, current: { model: "current/model.3mf", renders: [] } } as unknown as Project;
  assert.deepEqual(startingChoices(unknown), settings.printDefaults, "an MCP that doesn't say: the saved defaults, as before");
  assert.equal(designerSettingsWords(unknown, "standard", "standard"), undefined);
});

test("a multi-colour model's rows: the MCP's proposal, its note, mixed feeds, and the spools Estimate and Print send", async () => {
  const { proposedSlots, chosenSpools, mixesFeeds, partNote, spoolTitle } = await import("../src/domain.ts");
  const tray = (slot: number, label: string, name: string, colour: string, material: string, feed: string) =>
    ({ slot, label, name, colour, material, filamentId: "GFA00", destinationId: "p1s", feed });
  const mapping = {
    filaments: [
      { index: 1, name: "body", colour: "#000000", material: "PLA", slot: 0, verdict: "same-colour" },
      { index: 2, name: "markings", colour: "#FFFFFF", material: "PLA", slot: 1, verdict: "closest",
        note: "White isn’t loaded. Closest loaded: A2 Sunflower Yellow PLA Basic." },
    ],
    trays: [tray(0, "A1", "Black PLA Basic", "#000000", "PLA", "ams"), tray(1, "A2", "Sunflower Yellow PLA Basic", "#FEC600", "PLA", "ams"),
      tray(2, "A3", "Translucent Teal PETG Translucent", "#77EDD7", "PETG", "ams"), tray(254, "External", "White PLA", "#FFFFFF", "PLA", "external")],
    modelVersion: "v1",
  };
  const slots = proposedSlots(mapping);
  assert.deepEqual(slots, { 1: 0, 2: 1 });
  assert.equal(partNote(mapping, mapping.filaments[1], slots), "White isn’t loaded. Closest loaded: A2 Sunflower Yellow PLA Basic.");
  assert.equal(partNote(mapping, mapping.filaments[1], { 1: 0, 2: 2 }), "Prints in PETG, not PLA.", "the person's own choice, said plainly");
  assert.equal(mixesFeeds(mapping, { 1: 0, 2: 254 }), true);
  assert.equal(mixesFeeds(mapping, slots), false);
  assert.equal(spoolTitle(mapping.trays[1]), "A2 · Sunflower Yellow PLA Basic");
  assert.equal(chosenSpools(mapping, { 1: 0 }), undefined, "every part needs a spool");
  const spools = chosenSpools(mapping, { 1: 254, 2: 254 })!;
  const request = estimateRequest("p", { destinationId: "p1s", quality: "standard", strength: "standard", pauseBeforeLayers: [], spools, modelVersion: "v1" });
  assert.ok("filaments" in request);
  assert.deepEqual(request.filaments.map((f) => f.slot), [254, 254]);
  assert.equal("filamentsModelVersion" in request && request.filamentsModelVersion, "v1");
  assert.equal("filament" in request, false, "per-part spools, never one spool for the whole model");
});

test("software results retain a waiting move when another MCP updates", async () => {
  const {readFile} = await import("node:fs/promises");
  const {mcpUpdateNotices} = await import("../src/domain.ts");
  const events = JSON.parse(await readFile(new URL("../../../packages/contracts/fixtures/mcp-copy-update-events.json", import.meta.url), "utf8"));
  const pkg = JSON.parse(await readFile(new URL("../../../packages/contracts/fixtures/mcp-profile-copies.json", import.meta.url), "utf8"));
  const move = events[1];
  const update = {...events[2], data: {...events[2].data, mcpId: pkg.appMcpId}};
  const completed = mcpUpdateNotices({}, [move]);
  const later = mcpUpdateNotices(completed, [update]);
  assert.equal(later[move.data.mcpId], `${move.title} ${move.body}`);
  assert.equal(later[update.data.mcpId], `${update.title} ${update.body}`);
  assert.deepEqual(mcpUpdateNotices({}, [move, update]), later);
});

test("Add a printer offers the chosen MCP's own slicer choice and paths, and sends only a changed slicer (Codex review on #346)", () => {
  // What mcp-3d-printer-server 1.2.50 really declares (counterpart_setup_fields, captured with no slicer installed).
  const fields = JSON.parse(readFileSync(new URL("../../../services/companion/tests/fixtures/setup-fields-mcp-3d-printer-server-1.2.50.json", import.meta.url), "utf8"));
  const options = { types: [], models: {}, slicer: { "mcp-3d-printer-server": fields.slicer } };
  const controls = slicerControls(options, "mcp-3d-printer-server");
  assert.ok(controls, "the Slicer section is reachable for an MCP that declares one");
  assert.equal(controls.choice?.env, "SLICER_TYPE");
  assert.deepEqual(controls.choice?.choices?.map((c) => c.value), fields.slicer.fields[0].choices.map((c: { value: string }) => c.value));
  assert.deepEqual(controls.paths.map((p) => [p.key, p.field.required, p.placeholder]), [["slicerPath", true, "/opt/nowhere/bambu-studio"]]);
  // The MCP's own slicer shows as chosen and sends nothing; another one is sent, so SLICER_TYPE and SLICER_PATH agree.
  assert.equal(controls.selected({ slicer: "" }), "prusaslicer");
  assert.equal(controls.choose("prusaslicer"), "");
  assert.equal(controls.choose("orcaslicer"), "orcaslicer");
  assert.equal(controls.selected({ slicer: "orcaslicer" }), "orcaslicer");
  // An MCP that declares no slicer settings shows no Slicer section.
  assert.equal(slicerControls(options, "bambu-printer-mcp"), undefined);
  assert.equal(slicerControls(undefined, "mcp-3d-printer-server"), undefined);
});

test("Add a printer offers the MCP's own approval button for its key, and the approved key fills the form", async () => {
  // The options `printers.discover` returns from mcp-3d-printer-server 1.2.53's counterpart_setup_fields.
  const options = {
    types: [
      { printerType: "bambu", label: "Bambu Lab", backends: ["bambu-printer-mcp"], serial: true, secret: { label: "Access code", required: true } },
      {
        printerType: "octoprint", label: "OctoPrint", backends: ["mcp-3d-printer-server"], serial: false,
        secret: { label: "API key", required: true, obtain: { label: "Approve in OctoPrint", hint: "OctoPrint asks you to allow this app in its web page", backends: ["mcp-3d-printer-server"] } },
      },
    ],
    models: {},
  };
  assert.deepEqual(obtainControl(options, { printerType: "octoprint", backend: "mcp-3d-printer-server" }),
    { field: "secret", label: "Approve in OctoPrint", hint: "OctoPrint asks you to allow this app in its web page" });
  assert.equal(obtainControl(options, { printerType: "bambu", backend: "bambu-printer-mcp" }), undefined, "only where the MCP declares it");
  assert.equal(obtainControl(options, { printerType: "octoprint", backend: "bambu-printer-mcp" }), undefined, "only for the MCP that declares it");

  const sent: object[] = [];
  const answers = [
    { session: "s1", status: "pending", message: "Click Allow in OctoPrint.", approveUrl: "http://octopi.local/plugin/appkeys/auth/t" },
    { session: "s1", status: "pending", message: "Click Allow in OctoPrint.", approveUrl: "http://octopi.local/plugin/appkeys/auth/t" },
    { status: "approved", message: "Allowed.", value: "KEY" },
  ];
  const fake = async <T,>(method: string, params: object): Promise<T> => {
    assert.equal(method, "printers.obtain");
    sent.push(params);
    return answers.shift() as T;
  };
  const steps: string[] = [];
  const last = await obtainValue(fake, { backend: "mcp-3d-printer-server", printerType: "octoprint", host: " octopi.local ", port: "", secret: "" },
    (step) => steps.push(step.status), () => false);
  assert.deepEqual(last, { status: "approved", message: "Allowed.", value: "KEY" });
  assert.deepEqual(steps, ["pending", "pending", "approved"]);
  assert.deepEqual(sent[0], { backend: "mcp-3d-printer-server", printerType: "octoprint", host: "octopi.local", field: "secret" });
  assert.deepEqual(sent[2], { ...sent[0], session: "s1" });

  // Closing the sheet stops asking.
  let asked = 0;
  await obtainValue(async <T,>() => { asked++; return { session: "s2", status: "pending", message: "Click Allow." } as T; },
    { backend: "mcp-3d-printer-server", printerType: "octoprint", host: "octopi.local" }, () => {}, () => asked >= 1);
  assert.equal(asked, 1);
});

test("Add a printer's address offers a web address only where the MCP's field takes one (mcp-3d-printer-server 1.2.55)", () => {
  const options = {
    types: [
      { printerType: "octoprint", label: "OctoPrint", backends: ["mcp-3d-printer-server"], serial: false,
        address: { hint: "OctoPrint's address (octopi.local or an IP address), or its full URL for HTTPS or a sub-path", url: true } },
      { printerType: "klipper", label: "Klipper (Moonraker)", backends: ["mcp-3d-printer-server"], serial: false,
        address: { hint: "The printer's IP address or host name" } },
    ],
    models: {},
  };
  assert.match(addressField(options, "octoprint").placeholder, /https:/);
  assert.match(addressField(options, "octoprint").hint!, /sub-path/);
  assert.doesNotMatch(addressField(options, "klipper").placeholder, /https:/);
  assert.equal(addressField(options, "klipper").hint, "The printer's IP address or host name");
  assert.doesNotMatch(addressField(undefined, "octoprint").placeholder, /https:/);
});

// Add a printer's options as the companion builds them from the MCPs' own counterpart_setup_fields (bambu-printer-mcp
// 1.1.82's Bambu kind; mcp-3d-printer-server's OctoPrint), plus a made-up kind with the same roles under other names.
const setupOptions = () => {
  const model = (env: string) => ({ name: "model", env, label: "Model", required: true, choices: [{ value: "p1s", label: "P1S" }, { value: "a1", label: "A1" }] });
  return {
    types: [
      { printerType: "bambu", label: "Bambu Lab", backends: ["bambu-printer-mcp", "mcp-3d-printer-server"], serial: true,
        fields: [{ name: "host", env: "PRINTER_HOST", label: "Address", required: true }, { name: "serial", env: "BAMBU_SERIAL", label: "Serial number", required: true },
          model("BAMBU_MODEL"), { name: "secret", env: "BAMBU_TOKEN", label: "Access code", required: true }] },
      { printerType: "octoprint", label: "OctoPrint", backends: ["mcp-3d-printer-server"], serial: false,
        fields: [{ name: "host", env: "PRINTER_HOST", label: "Address", required: true }, { name: "port", env: "PRINTER_PORT", label: "Port", required: false },
          { name: "secret", env: "API_KEY", label: "API key", required: true }] },
      { printerType: "acme", label: "Acme", backends: ["mcp-3d-printer-server"], serial: true,
        fields: [{ name: "host", env: "PRINTER_HOST", label: "Address", required: true }, { name: "serial", env: "ACME_SN", label: "Serial", required: true }, model("ACME_KIND")] },
    ],
    models: { "bambu-printer-mcp": [{ value: "p1s", label: "P1S" }, { value: "a1", label: "A1" }], "mcp-3d-printer-server": [{ value: "p1s", label: "P1S" }, { value: "a1", label: "A1" }] },
    serialModels: { "01P": "p1s", "039": "a1" },
  };
};

test("Add a printer: a found folder whose model nobody could tell asks for it, by its MCP's own model variable (Muse audit F2)", () => {
  const options = setupOptions();
  // David's mcp-3D-printer-server clone for a P1S whose serial names no model: the person chooses, and that goes to Add.
  assert.deepEqual(folderModel({ printerType: "bambu", missing: ["BAMBU_MODEL", "BAMBU_TOKEN"], fill: {} }, options), { setting: "BAMBU_MODEL", needed: true, filled: undefined });
  // A model Counterpart could tell is filled, and nothing is asked.
  assert.deepEqual(folderModel({ printerType: "bambu", missing: ["BAMBU_MODEL"], fill: { BAMBU_MODEL: "p1s" } }, options), { setting: "BAMBU_MODEL", needed: false, filled: "p1s" });
  // The variable is whatever the kind's model field says, never a name the app knows.
  assert.deepEqual(folderModel({ printerType: "acme", missing: ["ACME_KIND"] }, options), { setting: "ACME_KIND", needed: true, filled: undefined });
  assert.equal(folderModel({ printerType: "acme", missing: ["BAMBU_MODEL"] }, options).needed, false);
  // A kind without a model field, or no fields from the MCPs yet, never asks.
  assert.deepEqual(folderModel({ printerType: "octoprint", missing: ["API_KEY"] }, options), { setting: undefined, needed: false, filled: undefined });
  assert.equal(folderModel({ printerType: "bambu", missing: ["BAMBU_MODEL"] }, undefined).needed, false);
});

test("Add a printer: a typed serial names the model unless the person chose one, and a corrected serial picks again (Muse audit F7)", () => {
  const options = setupOptions();
  const form = { backend: "bambu-printer-mcp", printerType: "bambu", host: "192.0.2.1" };
  // Typing a P1S serial fills its model, as inferred.
  let typed = typeSerial(form, "01P00A123456789", options, false);
  assert.deepEqual([typed.form.model, typed.inferred], ["p1s", true]);
  // A corrected serial picks again; one that names nothing clears the model it had picked.
  typed = typeSerial(typed.form, "03900A000000001", options, typed.inferred);
  assert.deepEqual([typed.form.model, typed.inferred], ["a1", true]);
  typed = typeSerial(typed.form, "ZZZ00A", options, typed.inferred);
  assert.deepEqual([typed.form.model, typed.inferred], ["", false]);
  // A model the person chose is never replaced by a serial, on any keystroke.
  const chosen = { ...form, model: "a1" };
  for (const serial of ["0", "01", "01P", "01P00A123456789"]) {
    typed = typeSerial(chosen, serial, options, false);
    assert.deepEqual([typed.form.model, typed.form.serial, typed.inferred], ["a1", serial, false]);
  }
  // A model the MCP doesn't list for this backend is never filled.
  assert.equal(typeSerial({ ...form, backend: "other" }, "01P00A", options, false).form.model, undefined);
});

test("Add a printer sends only what the chosen kind's MCP reads: a port for OctoPrint, a serial and model for a Bambu", () => {
  const options = setupOptions();
  const typedEverything = { backend: "mcp-3d-printer-server", host: "192.0.2.1", port: "80", serial: "01P00A", model: "p1s", secret: "k" };
  assert.deepEqual(keepFields({ ...typedEverything, printerType: "octoprint" }, options),
    { backend: "mcp-3d-printer-server", printerType: "octoprint", host: "192.0.2.1", port: "80", secret: "k" });
  assert.deepEqual(keepFields({ ...typedEverything, printerType: "bambu" }, options),
    { backend: "mcp-3d-printer-server", printerType: "bambu", host: "192.0.2.1", serial: "01P00A", model: "p1s", secret: "k" });
  assert.deepEqual(keepFields({ ...typedEverything, printerType: "acme" }, options).model, "p1s", "any kind that declares a model keeps it");
  assert.deepEqual(keepFields({ ...typedEverything, printerType: "bambu" }, undefined), { ...typedEverything, printerType: "bambu" }, "unknown fields: kept");
});

test("while the printer MCP sends the file, a project shows the companion's percentage", () => {
  // counterpart/1 upload progress, as the companion writes it to Project.progress (Mac, iPhone, iPad and Android show the same).
  assert.equal(words({ id: "x", state: "printing", progress: "Sending to the printer… 62%" } as unknown as Project), "Sending to the printer… 62%");
});


test("all three shared limit reasons survive project words with projects present", () => {
  const rows = JSON.parse(readFileSync(new URL("../../../packages/CounterpartKit/Tests/CounterpartKitTests/Fixtures/capped-projects.json", import.meta.url), "utf8"));
  const reasons: Record<string, string> = {
    "limit-inactivity": "Stopped after 10 minutes without worker activity",
    "limit-absolute": "Stopped at the absolute time limit of 2 hours",
    "limit-tool-calls": "Stopped at the 120 tool-call limit",
  };
  const stopped = rows.filter((row: {name: string}) => row.name.startsWith("limit-"));
  assert.deepEqual(stopped.map((row: {name: string}) => row.name).sort(), Object.keys(reasons).sort());
  const projects = [project, ...stopped.map((row: {expected: Project}) => row.expected)];
  assert.equal(projects.length, 4);
  for (const row of stopped) {
    // The pass's own line is the companion's words too, never the wire status ("capped").
    assert.equal(passHeading(row.expected.passes.at(-1), 0), `Pass 1 · ${reasons[row.name]}`);
    assert.equal(passHeading({}, 1), "Pass 2 · Working", "a running pass");
    assert.equal(words(row.expected), `${reasons[row.name]}. Trying again carries on from where it stopped.`);
    assert.equal(row.expected.canRetryCleanup, true);
  }
});

// The code design engine's row is in Settings → Model access → Design engine, from the companion's cad.status (the
// printer MCP's cad_status), with Set Up (cad.setup) when the companion offers it.
test("the code design engine row is reachable in Settings and shows the companion's words and Set Up", () => {
  const settings = readFileSync(new URL("../src/Settings.tsx", import.meta.url), "utf8");
  const models = settings.slice(settings.indexOf("<h3>Design engine</h3>"));
  assert.ok(models.indexOf("<CodeEngine />") > 0, "listed under Design engine");
  // Counterpart's own engine does the designing: no screen offers Blender, sets it up or opens it.
  for (const file of ["../src/Settings.tsx", "../src/ProjectView.tsx", "../src/bridge.ts", "../src-tauri/src/main.rs", "../src-tauri/src/protocol.rs"])
    assert.doesNotMatch(readFileSync(new URL(file, import.meta.url), "utf8"), /blender/i, file);
  assert.match(settings, /call<\{ cad: CodeEngineView \}>\("cad\.status"\)/);
  assert.match(settings, /call<\{ cad: CodeEngineView \}>\("cad\.setup"\)/);
  const tauri = readFileSync(new URL("../src-tauri/src/protocol.rs", import.meta.url), "utf8");
  assert.match(tauri, /"cad\.status"/); assert.match(tauri, /"cad\.setup"/);
  assert.deepEqual(codeEngineRow({ state: "not-set-up", message: "Not set up yet.", canSetUp: true }), { message: "Not set up yet.", action: "Set Up", working: false });
  // Sizes from the MCP's storage fields, before and after Set Up; a refusal in the MCP's words, its code never read.
  assert.equal(codeEngineRow({ state: "not-set-up", message: "Not set up yet.", canSetUp: true, size: "Set Up downloads about 367 MB and uses about 1.6 GB on this computer." }).size,
    "Set Up downloads about 367 MB and uses about 1.6 GB on this computer.");
  assert.equal(codeEngineRow({ state: "ready", message: "Ready.", canSetUp: true, size: "Uses 1.4 GB on this computer." }).size, "Uses 1.4 GB on this computer.");
  assert.deepEqual(codeEngineRow({ state: "not-set-up", message: "Not set up yet.", canSetUp: true,
    result: { ok: false, message: "The MCP's sentence.", suggestion: "The MCP's suggestion.", refusal: { code: "cad-uv-missing" } } as CodeEngineView["result"] }).result,
    { ok: false, message: "The MCP's sentence.", suggestion: "The MCP's suggestion." });
  assert.match(settings, /\{row\.size && <p>\{row\.size\}<\/p>\}/, "the size line is shown");
  assert.deepEqual(codeEngineRow({ state: "ready", message: "Ready. New designs and scan cleanups use it.", canSetUp: true, result: { ok: true, message: "CAD is ready." } }),
    { message: "Ready. New designs and scan cleanups use it.", action: "Set Up Again", working: false, result: { ok: true, message: "CAD is ready." } });
  assert.deepEqual(codeEngineRow({ state: "ready", message: "Ready.", canSetUp: true, canTakeOut: true }), { message: "Ready.", action: "Set Up Again", takeOut: true, working: false });
  assert.match(settings, /\("cad\.setup", \{ remove: true \}\)/, "Take Out asks for the removal");
  assert.deepEqual(codeEngineRow({ state: "setting-up", message: "Setting up… 12 s so far.", seconds: 12, canSetUp: false }), { message: "Setting up… 12 s so far.", working: true });
  assert.deepEqual(codeEngineRow({ state: "unavailable", message: "Update mcp-3D-printer-server in Settings → Printers to use its code design engine.", canSetUp: false }),
    { message: "Update mcp-3D-printer-server in Settings → Printers to use its code design engine.", working: false });
  assert.deepEqual(codeEngineRow(undefined), { message: "Checking…", working: true });
});

// Q9, "Keep printer software up to date" is in Settings → Printers → Printer software, on unless turned off, and
// writes the companion's own setting (general.autoUpdateMcps) through settings.set.
test("Keep printer software up to date is reachable in Settings → Printers and reads and writes the companion's setting", () => {
  const settings = readFileSync(new URL("../src/Settings.tsx", import.meta.url), "utf8");
  const printers = settings.slice(settings.indexOf("function Printers("));
  const tools = printers.slice(printers.indexOf("<h3>Printer software</h3>"));
  assert.ok(printers.includes("<h3>Printer software</h3>") && tools.indexOf("{AUTO_UPDATE_LABEL}") > 0, "under Printer software, as on every layout (#775)");
  assert.ok(tools.indexOf("{AUTO_UPDATE_LABEL}") < tools.indexOf("{packages.map("), "above the MCPs and their Update buttons");
  assert.ok(tools.indexOf("{AUTO_UPDATE_WORDS}") > 0, "with its one sentence");
  // One set of words on every layout: the Swift apps' (CounterpartKit) and Android's copies are these, exactly.
  assert.equal(AUTO_UPDATE_LABEL, "Keep printer software up to date");
  assert.equal(AUTO_UPDATE_WORDS, "Counterpart updates its printer software by itself when nothing is printing or being designed, and tells you afterwards.");
  const swift = readFileSync(new URL("../../../packages/CounterpartKit/Sources/CounterpartKit/Settings/SettingsSchema.swift", import.meta.url), "utf8");
  const kotlin = readFileSync(new URL("../../../android/app/src/main/java/com/scantomake/counterpart/ui/PrinterSettings.kt", import.meta.url), "utf8");
  assert.ok(swift.includes(`label: "${AUTO_UPDATE_LABEL}"`) && swift.includes(`footer: "${AUTO_UPDATE_WORDS}"`), "iPhone, iPad and Mac");
  assert.ok(kotlin.includes(`AUTO_UPDATE_MCPS_LABEL = "${AUTO_UPDATE_LABEL}"`) && kotlin.includes(`AUTO_UPDATE_MCPS_WORDS = "${AUTO_UPDATE_WORDS}"`), "Android");
  assert.match(printers, /call<\{ settings: CompanionSettings \}>\("settings\.get"\)/);
  assert.match(printers, /call<\{ settings: CompanionSettings \}>\("settings\.set", autoUpdatePatch\(e\.target\.checked\)\)/);
  // On for a companion that says nothing else; off only when turned off; hidden for a companion without the setting.
  assert.deepEqual(autoUpdateSwitch({ milestones: "50", general: { autoUpdateMcps: true } }), { shown: true, on: true });
  assert.deepEqual(autoUpdateSwitch({ milestones: "50", general: { autoUpdateMcps: false } }), { shown: true, on: false });
  assert.deepEqual(autoUpdateSwitch({ milestones: "50", general: {} }), { shown: false, on: true });
  assert.deepEqual(autoUpdateSwitch(undefined), { shown: false, on: true });
  assert.deepEqual(autoUpdatePatch(false), { general: { autoUpdateMcps: false } });
  const tauri = readFileSync(new URL("../src-tauri/src/protocol.rs", import.meta.url), "utf8");
  assert.match(tauri, /"settings\.get"/); assert.match(tauri, /"settings\.set"/);
});

test("bottle question: the question's caption is true for any question, and the scan is five frames and the count", async () => {
  const { askCaption, clampRegion, scanSample, scanWords } = await import("../src/domain");
  const region = { x: 0.42, y: 0.3, width: 0.28, height: 0.34 };
  assert.equal(askCaption({ photo: "asks/a.jpg", region }), "The outlined part is what this question is about.");
  assert.equal(askCaption({ photo: "asks/a.jpg" }), "The picture that goes with this question.");
  assert.equal(askCaption(undefined), "Your project’s picture. No picture came with this question.");
  for (const caption of [askCaption({ photo: "a", region }), askCaption(undefined)]) assert.doesNotMatch(caption, /can.t see/i);
  assert.equal(clampRegion({ x: 1.2, y: 0, width: 0.3, height: 0.3 }), undefined);
  assert.deepEqual(scanSample(130), [0, 32, 65, 97, 129], "the same frames as the iPhone, Mac and Android");
  assert.deepEqual(scanSample(3), [0, 1, 2]);
  assert.equal(scanWords(130), "130 photos");
});

test("a search result whose title lacks the words says where it matched (first look U10)", () => {
  const hanger = {
    ...project,
    title: "AirPods Max desk hanger",
    messages: [
      {
        id: "m",
        text: "okay the main holder is actually terrible cause the ridge of teh rails holds it too high and it wobbles when I take the headphones off",
        atMs: 2,
        photos: [],
      },
    ],
  };
  assert.equal(searchProject(hanger, "holder"), true);
  const snippet = searchSnippet(hanger, "holder");
  assert.ok(snippet);
  assert.match(snippet.text, /main holder is actually terrible/);
  assert.ok(snippet.text.length < 120, snippet.text);
  assert.equal(snippet.text.slice(...snippet.match).toLowerCase(), "holder");
  assert.equal(searchSnippet(hanger, "desk"), undefined, "the title says it");
  assert.equal(searchSnippet(hanger, "  "), undefined);
});

// The stage stays dark for every colour: a dark part is floored in its material, the same values as CounterpartKit
// StageMaterial and the Mac's still pictures, from the shared fixture.
test("every filament colour stays readable on the dark stage", () => {
  const doc = JSON.parse(readFileSync(new URL("../../../packages/contracts/fixtures/project-gallery.json", import.meta.url), "utf8"));
  for (const [spool, want] of Object.entries<string>(doc.stage.drawnColours)) assert.equal(drawnColour(spool), want, spool);
  assert.equal(drawnColour("#000000"), "#333435", "a true black filament is drawn as charcoal, not a silhouette");
  assert.equal(drawnColour("#5B6579"), "#5B6579", "blue grey is already above the floor");
});

test("a pass that stopped to ask or stopped short never reads as all ticks", () => {
  const stages = [{ id: "preparing", words: "Getting ready", endedAtMs: 2 }, { id: "working", words: "Designing it", endedAtMs: 3 }];
  const marks = (status: string | undefined, endedAtMs: number | undefined = 3) => stages.map((_, i) => stageMark({ endedAtMs, status, stages }, i));
  assert.deepEqual(marks("done"), ["✓", "✓"]);
  assert.deepEqual(marks("unchanged"), ["✓", "✓"]);
  assert.deepEqual(marks("needs_closeup"), ["✓", "?"]);
  assert.deepEqual(marks("needs_file"), ["✓", "?"]);
  for (const status of ["capped", "failed", "interrupted", "cancelled"]) assert.deepEqual(marks(status), ["✓", "✕"], status);
  assert.equal(passEnding({ status: "failed" }), undefined, "a running pass has not ended");
  assert.deepEqual(stages.map((_, i) => stageMark({ stages: [stages[0], { id: "working", words: "Designing it" }] }, i)), ["✓", "◌"]);
});

test("a size question is number fields with the companion's labels, prefilled, with projects present", () => {
  const ask = {
    kind: "sizes",
    sizes: [
      { id: "size-1", label: "width at the widest point", mm: 64, from: "scan" },
      { id: "size-2", label: "width at the waist", mm: 53.5, from: "scan" },
      { id: "size-3", label: "height to the cap tip", mm: 107, from: "published" },
    ],
  };
  const fields = sizeFields(ask)!;
  assert.deepEqual(fields.map((f) => [f.label, f.text]), [["width at the widest point", "64"], ["width at the waist", "53.5"], ["height to the cap tip", "107"]]);
  assert.equal(sizesUnchanged(fields), true);
  assert.deepEqual(sizesAnswer(fields), [{ id: "size-1", mm: 64 }, { id: "size-2", mm: 53.5 }, { id: "size-3", mm: 107 }]);
  // A correction with a comma, and a size the person doesn't know left out (never sent as confirmed).
  const edited = fields.map((f, i) => (i === 0 ? { ...f, text: " 63,2 " } : i === 2 ? { ...f, text: "" } : f));
  assert.equal(sizesUnchanged(edited), false);
  assert.deepEqual(sizesAnswer(edited), [{ id: "size-1", mm: 63.2 }, { id: "size-2", mm: 53.5 }]);
  // Nothing is sent while a field isn't a number, or all are blank.
  for (const bad of ["about 60", "0", "-4", "10001", "6 3", "1e3"]) assert.equal(sizesAnswer(fields.map((f, i) => (i === 0 ? { ...f, text: bad } : f))), undefined, bad);
  assert.equal(sizesAnswer(fields.map((f) => ({ ...f, text: " " }))), undefined);
  // Only a sizes question with sizes is one; every other kind keeps its own card.
  // The companion's number can be finer than the field shows; untouched, that is still Confirm.
  const fine = sizeFields({ kind: "sizes", sizes: [{ id: "a", label: "width", mm: 68.412, from: "scan" }, { id: "b", label: "waist", mm: 53.4567, from: "scan" }] })!;
  assert.deepEqual(fine.map((f) => f.text), ["68.41", "53.46"]);
  assert.equal(sizesUnchanged(fine), true);
  assert.deepEqual(sizesAnswer(fine), [{ id: "a", mm: 68.41 }, { id: "b", mm: 53.46 }]);
  assert.equal(sizesUnchanged(fine.map((f) => (f.id === "a" ? { ...f, text: "68.42" } : f))), false);
  assert.equal(sizeFields({ kind: "closeup", sizes: ask.sizes }), undefined);
  assert.equal(sizeFields({ kind: "sizes", sizes: [] }), undefined);
  assert.equal(sizeFields(undefined), undefined);
  assert.equal(sizeSource("scan"), "Read from your scan");
  assert.deepEqual(KNOWN_ASK_KINDS, ["closeup", "file", "choice", "region", "scale", "sizes"]);
  // The same forms on every client (F8): digits with at most one decimal part.
  const typed = (text: string) => sizesAnswer([{ ...fields[0], text }])?.[0].mm;
  for (const good of ["64", "53.5", " 53,25 ", "0.5", "10000"]) assert.notEqual(typed(good), undefined, good);
  for (const bad of ["1e3", ".5", "5.", "5.5.5", "+5", "-4", "0", "10001", "6 3", "about 60", "٥"]) assert.equal(typed(bad), undefined, bad);
  // Train #499 review, F3: another answer from the card carries the numbers as they stand, or does not go.
  assert.deepEqual(sizesCarried(fields), sizesAnswer(fields));
  assert.deepEqual(sizesCarried(edited), [{ id: "size-1", mm: 63.2 }, { id: "size-2", mm: 53.5 }]);
  assert.equal(sizesCarried(fields.map((f, i) => (i === 1 ? { ...f, text: "about 53" } : f))), "invalid");
  assert.equal(sizesCarried(fields.map((f) => ({ ...f, text: " " }))), "none");
  // F6: a kind this build doesn't know offers no answer; no kind is an older companion's question.
  for (const kind of KNOWN_ASK_KINDS) assert.equal(askAnswerable({ kind }), true, kind);
  assert.equal(askAnswerable({}), true);
  assert.equal(askAnswerable({ kind: "colour" }), false);
});

// #622: the Forester phone mount (packages/contracts/fixtures/size-sources.json, which CounterpartKit, Android and the
// companion read too). Each field says where the computer's number came from, a published one with its product and
// where it was published; an untouched number goes as accepted and only a typed one as measured.
test("each size keeps its source, and only a number the person typed is sent as measured", () => {
  const doc = JSON.parse(readFileSync(new URL("../../../packages/contracts/fixtures/size-sources.json", import.meta.url), "utf8"));
  for (const row of doc.words) assert.equal(sizeSource(row.from, row.product, row.reference), row.other, row.from);
  const fields = sizeFields(doc.ask)!;
  assert.deepEqual(fields.map((f) => sizeSource(f.from, f.product, f.reference)), [
    "Published for JETech clear case for iPhone 16 Pro · example.invalid", "Published for JETech clear case for iPhone 16 Pro · JETech product listing (placeholder)",
    "Your computer's estimate, not measured", "Read from your scan", "Published size, product not named"]);
  for (const answer of doc.answers) {
    const edited = fields.map((f) => (f.id in answer.edits ? { ...f, text: answer.edits[f.id] } : f));
    assert.deepEqual(sizesParams(edited), { sizes: answer.sizes, measured: answer.measured }, answer.name);
    assert.equal(sizesUnchanged(edited), answer.unchanged, answer.name);
    assert.deepEqual(sizesCarried(edited), answer.sizes, answer.name);
  }
  assert.equal(sizesParams(fields.map((f) => ({ ...f, text: "" }))), undefined);
});

test("an ended pass from an older companion is worded from its status, never headed Working", () => {
  // Train #499 review, F7: with no `words` every ended pass on Linux read "Pass n · Working".
  assert.equal(passHeading({ endedAtMs: 2, status: "done" }, 0), "Pass 1 · Finished");
  assert.equal(passHeading({ endedAtMs: 2 }, 0), "Pass 1 · Finished");
  assert.equal(passHeading({ endedAtMs: 2, status: "needs_closeup" }, 1), "Pass 2 · Asked you a question");
  assert.equal(passHeading({ endedAtMs: 2, status: "interrupted" }, 0), "Pass 1 · Stopped when Counterpart restarted");
  assert.equal(passHeading({ endedAtMs: 2, status: "needs_file" }, 0), "Pass 1 · Needs File");
  assert.equal(passHeading({ endedAtMs: 2, status: "failed", words: "Stopped before it finished" }, 0), "Pass 1 · Stopped before it finished");
  assert.equal(passHeading({ status: "failed" }, 0), "Pass 1 · Working", "not ended yet");
});

test("Your change is the person's own note, for every trigger the companion writes", () => {
  // Train #499 review, F5: Linux showed every pass's note, including the text the companion composes for an answer.
  const shown: [string | undefined, boolean][] = [["changes", true], ["late-photos", true], [undefined, true], ["ask-answer", false], ["new", false], ["something-later", false]];
  for (const [trigger, yes] of shown) assert.equal(requestedChange({ note: " see the photos ", trigger }), yes ? "see the photos" : undefined, String(trigger));
  assert.equal(requestedChange({ trigger: "changes" }), undefined);
  assert.equal(requestedChange({ note: "  ", trigger: "changes" }), undefined);
});

test("a row under its phase heading shows the companion's detail, never the heading again, with projects present", () => {
  const asking = { ...project, id: "a", state: "needs-closeup", status: { phase: "needs-you", tint: "orange", text: "Needs you · Can you confirm these sizes?", detail: "Can you confirm these sizes?" } } as Project;
  const ready = { ...project, id: "b", state: "ready", status: { phase: "ready", tint: "accent", text: "Ready to print · 68.4 × 34.6 × 149.2 mm", detail: "68.4 × 34.6 × 149.2 mm" } } as Project;
  const failed = { ...project, id: "c", state: "failed", status: { phase: "failed", tint: "red", text: "The printer stopped." } } as Project;
  assert.equal(rowWords(asking), "Can you confirm these sizes?");
  assert.equal(rowWords(ready), "68.4 × 34.6 × 149.2 mm");
  assert.equal(rowWords(failed), "The printer stopped.", "no detail: the line as it is");
  for (const p of [asking, ready]) assert.doesNotMatch(rowWords(p), /^(Needs you|Ready to print)/);
});

test("every project state has its one main action, as on every layout (main-actions.json)", () => {
  const doc = JSON.parse(readFileSync(new URL("../../../packages/CounterpartKit/Tests/CounterpartKitTests/Fixtures/main-actions.json", import.meta.url), "utf8"));
  const numbers: number[] = doc.rows.map((row: { row: number }) => row.row);
  assert.deepEqual([...new Set(numbers)].sort((a, b) => a - b), Array.from({ length: 16 }, (_, i) => i + 1));
  for (const row of doc.rows) {
    const page = pageActions({ title: "", ...row.project } as Project, row.sending === true, row.projectSettings !== false);
    assert.equal(page.main ?? null, row.expected.main, `${row.name}: main`);
    assert.deepEqual(page.others, row.expected.others, `${row.name}: others`);
    assert.equal(page.printWords ?? null, row.expected.printWords, `${row.name}: what printing is called`);
    assert.equal(page.printPlace ?? null, row.expected.printPlace, `${row.name}: where printing goes`);
    assert.equal(page.printNote ?? null, row.expected.printNote, `${row.name}: what would be printed`);
    // The rule: an action once, and Print never both the lead and listed.
    assert.equal(new Set(page.others).size, page.others.length, row.name);
    assert.equal(page.main === "print" && page.others.some((a) => a.startsWith("print")), false, row.name);
  }
});

test("the page reads what the companion keeps: no Did it fit? without projectSettings (review of #527 part 4, S1)", () => {
  const doc = JSON.parse(readFileSync(new URL("../../../packages/CounterpartKit/Tests/CounterpartKitTests/Fixtures/main-actions.json", import.meta.url), "utf8"));
  const row = doc.rows.find((r: { name: string }) => r.name === "printed-older-mac");
  const printed = { title: "", ...row.project } as Project;
  for (const capabilities of [undefined, {}, { projectSettings: false }]) {
    const { page, fit } = projectPage(printed, capabilities);
    assert.equal(page.main, "print", `${JSON.stringify(capabilities)}: Print leads`);
    assert.equal(fit, undefined, `${JSON.stringify(capabilities)}: no Did it fit? the companion can't keep`);
  }
  const { page, fit } = projectPage(printed, { projectSettings: true });
  assert.equal(page.main, "itWorks");
  assert.ok(fit, "a companion that keeps the answer asks");
});

test("search reasons survive a project without a title, and never cut an emoji in half (review F5)", () => {
  const untitled = { ...project, title: undefined, instructions: "A hook for the stroller handle", messages: [] } as unknown as Project;
  const reason = searchSnippet(untitled, "stroller");
  assert.ok(reason, "the instructions are still searched for the reason");
  assert.match(reason.text, /stroller handle/);
  // A long note with emoji right where the cut lands, and no spaces near it.
  const emoji = "🙂".repeat(40);
  const noisy = { ...project, title: "Clip", messages: [{ id: "m", text: `${emoji}holder${emoji}`, atMs: 1, photos: [] }] } as Project;
  const cut = searchSnippet(noisy, "holder");
  assert.ok(cut);
  assert.equal(cut.text.slice(...cut.match), "holder");
  assert.doesNotMatch(cut.text, /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/, "no half of a surrogate pair");
});

test("a project's printer saved under its other MCP's id is still that printer (review F2)", () => {
  const printers = [{ id: "current", name: "P1S", mcps: [{ backend: "bambu-printer-mcp", destinationId: "current" }, { backend: "mcp-3d-printer-server", destinationId: "mcp-1a2b" }] }];
  assert.equal(resolvedPrinter(printers, "mcp-1a2b")?.name, "P1S");
  assert.equal(resolvedPrinter(printers, "current")?.name, "P1S");
  assert.equal(resolvedPrinter(printers, "gone"), undefined);
  assert.equal(resolvedPrinter(printers, undefined), undefined);
});

test("a project's printer saved under one of the catalog's aliases is that printer, as the Mac resolves it (S4)", () => {
  const printers = [{ id: "winner", name: "Printer", aliases: ["old-duplicate", "previous-mcp"] }, { id: "other", name: "Printer" }];
  assert.equal(resolvedPrinter(printers, "old-duplicate")?.id, "winner");
  assert.equal(resolvedPrinter(printers, "previous-mcp")?.id, "winner");
  assert.equal(resolvedPrinter(printers, "other")?.id, "other");
  assert.equal(resolvedPrinter(printers, "unknown"), undefined);
  assert.equal(resolvedPrinter(printers, "Printer"), undefined, "a matching display name is not identity evidence");
});


test("make something else from this scan: every project with a scan offers it, and both pages say where the scan came from", () => {
  const base = { photos: [], passes: [], state: "ready" } as unknown as Project;
  const leatherman = { ...base, id: "src", title: "Leatherman Wave+ replica", kind: "copy", scan: "scan.usdz", createdAtMs: 1000 } as Project;
  const made = (id: string, title: string, ms: number) => ({ ...base, id, title, kind: "fit", scan: "scan.usdz", createdAtMs: ms,
    scanFrom: { id: "src", title: "Leatherman Wave+ replica" } }) as Project;
  const belt = made("belt", "Belt case", 2000), clip = made("clip", "Pocket clip", 3000);
  assert.equal(MAKE_FROM_SCAN, "Make something else from this scan");
  assert.equal(FIT_CHOICE, "Make something that fits this");
  assert.equal(COPY_CHOICE, "Copy this object");
  assert.equal(USE_EXISTING_SCAN, "Use a scan you already have");
  assert.ok(canMakeFromScan(leatherman), "a copy's scan can become a fit");
  assert.ok(!canMakeFromScan({ ...base, capture: ["0001.heic"] } as Project));
  assert.equal(scanLineage(belt, [leatherman, belt, clip]).fromLine, "Uses the scan from “Leatherman Wave+ replica”");
  assert.equal(scanLineage(leatherman, [leatherman, belt]).madeLine, "Also made from this scan: “Belt case”");
  assert.equal(scanLineage(leatherman, [leatherman, belt, clip]).madeLine, "Also made from this scan: 2 projects");
  assert.deepEqual(scanLineage(leatherman, [leatherman, belt, clip]).made.map((l) => l.id), ["clip", "belt"]);
  assert.equal(scanLineage(belt, [{ ...leatherman, title: "Leatherman Wave+" }, belt]).fromLine, "Uses the scan from “Leatherman Wave+”");
  const gone = scanLineage(belt, [belt]);
  assert.equal(gone.fromLine, "Uses the scan from “Leatherman Wave+ replica”, since deleted");
  assert.equal(gone.from?.exists, false);
  assert.deepEqual(scansToReuse([leatherman, { ...base, id: "w", title: "Hook", createdAtMs: 9000 } as Project, belt]).map((p) => p.id), ["belt", "src"]);
  assert.equal(scannedLine({ createdAtMs: 1_762_243_200_000 }, "America/Denver"), "scanned Nov 4");
});

test("a fit made from a kept scan sends how its size is settled, starting on Use scan, as the iPhone and the Mac do", () => {
  const id = "6f1c1b6e-2d1e-4c3a-9a51-0e7a0b9e1a01";
  // The same words as CounterpartKit's ProjectFit.SizeSource.
  assert.deepEqual(FIT_SIZE_SOURCES.map(([, label]) => label), ["Look up", "I measured", "Use scan"]);
  assert.match(fitSizeDetail("scan"), /^Uses the scan's size as an estimate\. Best for loose holders; your computer says the clearance it allowed\.$/);
  const choice = newFitChoice();
  assert.equal(choice.source, "scan", "the scan is the thing it must fit");
  assert.deepEqual(makeFromScanParams(id, "fit", " A belt case for it ", choice),
    { id, kind: "fit", instructions: "A belt case for it", fit: { sizeSource: "scan" } });
  const measured = { ...choice, source: "measured" as const, longest: "115,5", shortest: "" };
  assert.equal(fitMissing(measured), undefined);
  assert.deepEqual(makeFromScanParams(id, "fit", "A sheath", measured).fit,
    { sizeSource: "measured", measured: [{ id: "longest", label: "longest side", mm: 115.5 }] });
  assert.equal(fitMissing({ ...measured, longest: "" }), "Enter at least one measurement in millimetres.");
  assert.equal(fitMissing({ ...measured, middle: "wide" }), "Enter at least one measurement in millimetres.");
  // A copy, or a fit with no words yet, sends no fit.
  assert.deepEqual(makeFromScanParams(id, "copy", "", choice), { id, kind: "copy" });
  assert.equal(makeFromScanParams(id, "fit", "  ", choice).fit, undefined);
  assert.equal(makeFromScanParams(id, "fit", "Snug case", choice, undefined, true).deferStart, true);
  assert.equal(makeFromScanParams(id, "fit", "Snug case", choice, undefined, false).deferStart, undefined);
});

// An update the companion said waits or started, whose finishing event never came (a restart), says so instead of
// "waiting" forever; any word about that install first stops its clock. The Mac's and phones' clocks. The
// useWorkspace wiring of the sentence has no component harness here and is untested.
test("a wait or a start that never hears back says so, and any other word stops its clock", async () => {
  const { mcpPhase, mcpWaitClock, MCP_UNHEARD, MCP_WAIT_LIMIT_MS, MCP_STARTED_LIMIT_MS, mcpUpdateNotice } = await import("../src/domain.ts");
  assert.equal(MCP_WAIT_LIMIT_MS, 120_000);
  assert.equal(MCP_STARTED_LIMIT_MS, 35 * 60_000);
  assert.equal(MCP_UNHEARD, "Counterpart didn’t say whether this updated. Try Update again.");
  const reply = JSON.parse(readFileSync(new URL("../../../packages/contracts/fixtures/mcp-update-waiting.json", import.meta.url), "utf8"));
  assert.equal(mcpPhase(reply), "waiting", "Update's answer: waiting");
  assert.equal(mcpUpdateNotice(reply), "Updates as soon as Counterpart finishes its work on this printer.");
  assert.equal(mcpPhase({ type: "mcp.update.waiting" }), "waiting");
  assert.equal(mcpPhase({ type: "mcp.update.started" }), "started");
  assert.equal(mcpPhase({ update: { state: "started" } }), "started");
  assert.equal(mcpPhase({ type: "mcp.update.done" }), undefined);
  assert.equal(mcpPhase({ update: { state: "current" } }), undefined);
  // Download (printers.installMcp) answers in the same shape, and Settings passes its phase like Update and Move.
  assert.equal(mcpPhase({ update: { state: "started", found: "Installing bambu-printer-mcp…" } } as { update: { state: string } }), "started");
  const settings = readFileSync(new URL("../src/Settings.tsx", import.meta.url), "utf8");
  const download = settings.slice(settings.indexOf('"printers.installMcp"'));
  assert.match(download.slice(0, download.indexOf("await refresh()")), /mcpPhase\(r\)/, "Download starts the wait clock");
  const expired: string[] = [];
  const clock = mcpWaitClock((id) => expired.push(id), { waiting: 30, started: 60 });
  clock.note(reply.update.mcpId, "waiting");
  clock.note("stuck", "started");
  clock.note("heard", "waiting");
  clock.note("heard", undefined);
  clock.note("finished", "started");
  clock.note("finished", undefined);
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.deepEqual(expired, [reply.update.mcpId, "stuck"]);
  clock.note("stopped", "started");
  clock.stop();
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.deepEqual(expired, [reply.update.mcpId, "stuck"], "stopping clears every clock");
});

// #630: the companion's "nothing is coming out of the nozzle" line, from the fixture every client decodes. The Print tab
// lists `print.live.problems` and every row and header shows `words()`: both are the line, with no Linux-only copy.
test("a print whose camera shows nothing coming out says so on its card and in its Print tab", () => {
  const doc = JSON.parse(readFileSync(new URL("../../../packages/contracts/fixtures/print-check.json", import.meta.url), "utf8"));
  const project = doc.project as Project;
  assert.equal(words(project), doc.line);
  assert.equal(project.print?.live?.problems[0]?.message, doc.line);
  assert.equal(doc.event.type, "print.check");
  assert.equal(doc.event.body, doc.line);
  // After the printer says it finished, the card keeps the warning.
  assert.equal(words(doc.printedProject as Project), doc.printedProject.status.text);
  assert.ok(words(doc.printedProject as Project).endsWith(doc.line), "the printer MCP's own words");
});

// #616 slice 1 (#744): earlier designs and prints, the same fixture Kit and the contracts read.
const versionsDoc = JSON.parse(readFileSync(new URL("../../../packages/contracts/fixtures/project-versions.json", import.meta.url), "utf8"));
const hanger = versionsDoc.project as Project;
const [firstDesign, widerDesign, newestDesign] = hanger.versions!;

test("project-versions.json: What you have, Earlier designs and the list line, as Kit derives them", () => {
  const history = designHistory(hanger, "UTC");
  assert.ok(history.showsSections);
  assert.deepEqual(history.have.map((v) => v.id), versionsDoc.expected.have);
  assert.deepEqual(history.earlier.map((v) => v.id), versionsDoc.expected.earlier);
  assert.equal(twoTruthsLine(hanger, "UTC"), versionsDoc.expected.line);
  assert.equal(history.printedLine(firstDesign!), "Printed Nov 4 · Workshop printer");
  assert.equal(history.outcomeLine(firstDesign!), "It works");
  assert.equal(history.label(firstDesign!), "A rest for a 25 mm desk.");
  assert.equal(history.printedLine(widerDesign!), "Not printed yet");
  // A companion that writes its own line wins; with none, the derived one (as Kit's ProjectWords).
  assert.equal(words(hanger), twoTruthsLine(hanger));
  assert.equal(words({ ...hanger, status: { text: "Ready to print", phase: "ready", tint: "accent" } }), "Ready to print");
  // Done stays Done, and a project with one design reads exactly as before: no sections, no new line.
  assert.equal(twoTruthsLine({ ...hanger, state: "confirmed" }), undefined);
  const single = { ...hanger, versions: [newestDesign!], prints: [] } as Project;
  assert.equal(designHistory(single).showsSections, false);
  assert.equal(twoTruthsLine(single), undefined);
  assert.equal(words(single), "Ready to print");
});

test("an earlier design opens on the same stage from its own files, with Show the newest, with projects present (#744)", () => {
  const others = [{ ...project, id: "other-1", title: "Pink box" }, { ...project, id: "other-2", title: "Wall holder" }] as Project[];
  const page = [others[0]!, hanger, others[1]!].find((p) => p.id === hanger.id)!;
  const history = designHistory(page, "UTC");
  const shown = showingDesign(page, history.have[0]!.id);
  // Named as David's records name it (#769): a sealed design is touched.stl, never model.stl.
  assert.equal(shown.current?.model, `versions/${firstDesign!.id}/touched.stl`);
  assert.equal(filePath(shown, "model.stl"), `versions/${firstDesign!.id}/touched.stl`, "Explore in 3D reads the design's own model");
  assert.deepEqual(gallery(shown)[0]?.drawing, { model: `versions/${firstDesign!.id}/touched.stl` }, "a printed earlier design turns in 3D");
  // A sealed multi-part design (touched.3mf) turns from the merged model.stl beside it, neutral (#769).
  const lid = showingDesign(page, widerDesign!.id);
  assert.deepEqual(gallery(lid)[0]?.drawing, { model: `versions/${widerDesign!.id}/model.stl` });
  assert.equal(gallery(lid)[0]?.colour, "neutral");
  assert.equal(filePath(lid, "model.stl"), `versions/${widerDesign!.id}/model.stl`);
  // Review of #770: when the computer lists no merged mesh beside the 3MF (none written, or an older companion), the design
  // is its picture: no Explore in 3D that would fail.
  const bare = { ...lid, current: { ...lid.current!, mergedMesh: undefined } } as Project;
  assert.equal(partMesh(bare), undefined);
  assert.ok("picture" in gallery(bare)[0]!.drawing, "a picture, not a model to turn");
  assert.equal(filePath(shown, `renders/front.png`), `versions/${firstDesign!.id}/renders/front.png`);
  assert.equal(shown.state, "confirmed");
  assert.equal(words(shown), "Done", "the header shows the design's own state, never the newest's words");
  assert.equal(shown.versions?.length, 1, "no sections inside the design's own view");
  assert.equal(shown.print?.destination?.name, "Workshop printer");
  assert.equal(viewingLine(page, firstDesign!, "UTC"), "Earlier design · Printed Nov 4 · Workshop printer");
  assert.equal(designThumbnail(firstDesign!), firstDesign!.picture);
  assert.equal(designThumbnail(widerDesign!), undefined, "no render: the placeholder");
  assert.equal(showingDesign(page, undefined), page, "Show the newest is the project as it is");
  assert.equal(showingDesign(page, "gone"), page);
  // A merged mesh sits beside a sealed 3MF.
  const three = showingDesign({ ...page, versions: [{ ...firstDesign!, result: { ...firstDesign!.result, model: `versions/${firstDesign!.id}/model.3mf` } }, newestDesign!] }, firstDesign!.id);
  assert.equal(filePath(three, "model.stl"), `versions/${firstDesign!.id}/model.stl`);
  // Its own Did it fit? goes to that design only.
  assert.deepEqual(designAnswer(page, widerDesign!.id, "needs-changes"), { id: hanger.id, status: "needs-changes", versionId: widerDesign!.id });
});

test("a design that went to the printer is never called unprinted, and Activity names the pass that sealed it", () => {
  const sent = {
    ...hanger,
    versions: hanger.versions!.map((v, i) => (i === 1 ? { ...v, passStartedAtMs: 1793836000000 } : v)),
    prints: [...hanger.prints!, ...[1, 2, 3].map((n) => ({ id: `old-${n}`, bundleId: "b", versionId: widerDesign!.id, startedAtMs: 1793836900000 + n }))],
  } as Project;
  const history = designHistory(sent, "UTC");
  assert.equal(history.printedLine(widerDesign!), "Sent to the printer 3 times · how they ended wasn’t kept");
  assert.equal(showingDesign(sent, widerDesign!.id).state, "sent");
  const failed = { ...hanger, prints: [...hanger.prints!, { id: "f", bundleId: "b", versionId: widerDesign!.id, startedAtMs: 1, monitor: { endState: "failed" } }] } as Project;
  assert.equal(designHistory(failed).printedLine(widerDesign!), "Not printed · 1 try didn’t finish");
  assert.equal(sealedLine(sent, 1793836000000, "UTC"), "This became the Nov 5 design");
  assert.equal(sealedLine(sent, 42), undefined);
  assert.equal(sealedLine({ ...sent, versions: [sent.versions![1]!] }, 1793836000000), undefined, "one design: no mark");
});

test("the page's design is the one the computer names: an earlier one, or one not kept yet, never just the last", () => {
  const showing = (designId: string | undefined, more: object = {}) => ({ ...hanger, ...more, current: { ...hanger.current!, designId } }) as Project;
  const ids = (list: { id: string }[]) => list.map((v) => v.id);
  // The page went back to the wider rest: the newest is listed and opens, and the wider one is the page itself.
  const back = showing(widerDesign!.id);
  assert.equal(pageDesign(back)?.id, widerDesign!.id);
  assert.deepEqual(ids(designHistory(back).have), [firstDesign!.id]);
  assert.deepEqual(ids(designHistory(back).earlier), [newestDesign!.id]);
  assert.equal(earlierOnStage(back, newestDesign!.id)?.id, newestDesign!.id);
  assert.equal(earlierOnStage(back, widerDesign!.id), undefined);
  assert.equal(twoTruthsLine(back, "UTC"), "Ready · another design printed Nov 4");
  assert.match(viewingLine(back, newestDesign!, "UTC"), /^Saved design · /);
  // The page's own design was printed, or answered: there is no new one.
  assert.equal(twoTruthsLine(showing(firstDesign!.id)), undefined);
  // A pass stopped at its limit: nothing kept is the page's, even with one kept design of the very same file.
  const capped = showing("not-kept", { versions: [firstDesign!] });
  assert.equal(pageDesign(capped), undefined);
  assert.ok(designHistory(capped).showsSections);
  assert.deepEqual(ids(designHistory(capped).have), [firstDesign!.id]);
  assert.equal(earlierOnStage(capped, firstDesign!.id)?.id, firstDesign!.id);
  assert.equal(twoTruthsLine(capped, "UTC"), versionsDoc.expected.line);
  const unprinted = showing("not-kept", { versions: [newestDesign!], prints: [] });
  assert.deepEqual(ids(designHistory(unprinted).earlier), [newestDesign!.id]);
  assert.equal(twoTruthsLine(unprinted), undefined);
  assert.equal(sealedLine({ ...unprinted, versions: [{ ...newestDesign!, passStartedAtMs: 7 }] }, 7, "UTC"), "This became the Nov 6 design");
  // Named as the newest, or not named at all (an older companion): as before.
  for (const p of [showing(newestDesign!.id), hanger]) {
    assert.equal(pageDesign(p)?.id, newestDesign!.id);
    assert.deepEqual(ids(designHistory(p).earlier), versionsDoc.expected.earlier);
    assert.equal(earlierOnStage(p, newestDesign!.id), undefined);
  }
  assert.equal(designHistory(showing(newestDesign!.id, { versions: [newestDesign!] })).showsSections, false);
});

test("a design being looked at that becomes the page's own hands the stage back to the page, and it stays there", async () => {
  const at = (designId: string, updatedAtMs: number) => ({ ...hanger, updatedAtMs, current: { ...hanger.current!, designId } }) as Project;
  await withDesktop(() => new Promise(() => {}), async (page, show) => {
    const view = (p: Project) => createElement(ProjectView, {
      project: p, printers: [], apply() {}, mutate: async () => ({}), onBack() {},
      changes: { queue: [], loaded: true, error: "", enqueue: async () => {}, discard: async () => {}, retry: async () => {} } as never,
      capabilities: { projectSettings: true }, projects: [p], onOpenProject() {},
    });
    const looking = () => !!page.querySelector('[data-testid="viewing-earlier-design"]');
    await show(view(at(newestDesign!.id, 1)));
    assert.ok(!looking());
    const row = [...page.querySelectorAll('[data-testid="design-history"] button')].find((b) => b.textContent!.includes("A wider rest."));
    assert.ok(row);
    await act(async () => { (row as HTMLButtonElement).click(); });
    assert.ok(looking());
    await show(view(at(newestDesign!.id, 2)));
    assert.ok(looking(), "another read of the same design keeps the one being looked at");
    await show(view(at(widerDesign!.id, 3)));
    assert.ok(!looking());
    await show(view(at(newestDesign!.id, 4)));
    assert.ok(!looking(), "a later design is not covered by the one looked at before");
  });
});

// #613: a project made from another shows what was asked and answered there.
test("inherited-history.json: a made project shows its source's conversation, read-only, with projects present", () => {
  const [source, made] = JSON.parse(readFileSync(new URL("../../../packages/contracts/fixtures/inherited-history.json", import.meta.url), "utf8")) as Project[];
  const others = [{ ...project, id: "o", title: "Hook" }] as Project[];
  const history = inheritedConversation(made!, [...others, source!, made!])!;
  assert.equal(history.line, "From “Forester phone mount”");
  assert.equal(history.from.exists, true);
  assert.deepEqual(history.entries.map((e) => [e.role, e.text]), [
    ["person", "A mount for my phone."],
    ["counterpart", "Which case is on the phone?"],
    ["person", "The case is a JETech clear case."],
    ["counterpart", "Made a holder for that case."],
  ]);
  assert.deepEqual(history.entries.map((e) => e.showsTime), [true, false, false, false]);
  const renamed = inheritedConversation(made!, [{ ...source!, title: "Phone mount v2" }])!;
  assert.equal(renamed.line, "From “Phone mount v2”", "the source's name now");
  const gone = inheritedConversation(made!, others)!;
  assert.equal(gone.line, "From “Forester phone mount”, since deleted");
  assert.equal(gone.from.exists, false);
  assert.equal(gone.entries.length, 4, "deleting the source never changes the copy");
  assert.equal(inheritedConversation(source!, [source!, made!]), undefined);
});

// #626: the stage never says a picture is coming forever.
test("a picture the computer never draws settles into a reason with Try again, never an endless coming (#626)", () => {
  // As a Linux companion leaves it: an STL result, no renders, no pictures, no pictureStates.
  const linux = { ...project, id: "l", state: "ready", current: { model: "current/model.stl", renders: [] } } as Project;
  const entry = gallery(linux)[0]!;
  assert.equal(still(linux, entry), "waiting");
  assert.deepEqual(stageStill(linux, "waiting", entry.label, "x", 0, entry.kind), { state: "waiting", line: "Your part: coming from your computer" });
  assert.deepEqual(stageStill(linux, "waiting", entry.label, "x", PICTURE_PATIENCE_MS, entry.kind), { state: "not available", line: NOT_DRAWN_LINE, retry: true });
  // While a pass runs, or while the computer says it is drawing it, it is still coming.
  assert.equal(stageStill({ ...linux, state: "touching-up" }, "waiting", entry.label, "x", 10 * PICTURE_PATIENCE_MS, entry.kind).state, "waiting");
  assert.equal(stageStill({ ...linux, pictureStates: { part: "drawing" } }, "waiting", entry.label, "x", 10 * PICTURE_PATIENCE_MS, entry.kind).state, "waiting");
  // A failed drawing says so at once; a picture shows.
  assert.equal(still({ ...linux, pictureStates: { part: "failed" } }, entry), "not available");
  assert.deepEqual(stageStill(linux, "not available", entry.label, "Your computer couldn't draw a picture of this.", 0, entry.kind),
    { state: "not available", line: "Your computer couldn't draw a picture of this.", retry: false });
  assert.deepEqual(stageStill(linux, { picture: "renders/front.png" }, entry.label, "x", 0, entry.kind), { state: "picture", picture: "renders/front.png" });
  // A draft with nothing to show yet ends in its own line.
  assert.deepEqual(stageStill({ ...linux, state: "new" }, "waiting", "Your project", "Nothing to show yet.", PICTURE_PATIENCE_MS),
    { state: "not available", line: "Nothing to show yet.", retry: false });
  // A scan's picture (no Linux route to draw it) settles too.
  const scanned = { ...linux, scan: "scan.usdz" } as Project;
  const scanEntry = gallery(scanned).find((e) => e.kind === "scan")!;
  assert.equal(stageStill(scanned, still(scanned, scanEntry), scanEntry.label, "x", PICTURE_PATIENCE_MS, scanEntry.kind).state, "not available");
});

// Review of #753 (Muse, P2 ×2): the page itself, with other projects present; every send and answer for the newest
// waits while an earlier design is on the stage (the Mac's `blocked`); and the stage's own 20 s clock.
const pageOf = (p: Project, viewing: string | undefined, projects: Project[], queue: object[] = []) =>
  renderToStaticMarkup(createElement(ProjectPage, {
    project: p, printers: [], apply() {}, mutate: async () => ({}), onBack() {}, onView() {}, viewing,
    changes: { queue, loaded: true, error: "", enqueue: async () => {}, discard: async () => {}, retry: async () => {} } as never,
    capabilities: { projectSettings: true }, projects, onOpenProject() {},
  }));
/** The opening tag of the first button whose text starts with `text`. */
const buttonTag = (html: string, text: string) => {
  const at = html.indexOf(`>${text}`);
  assert.ok(at > 0, `a "${text}" control is on the page`);
  return html.slice(html.lastIndexOf("<button", at), at + 1);
};
const fieldsetTag = (html: string, id: string) => {
  const match = new RegExp(`<fieldset[^>]*data-testid="${id}"[^>]*>`).exec(html);
  assert.ok(match, `${id} is on the page`);
  return match[0];
};
const disabled = (tag: string) => /\sdisabled=""/.test(tag);

test("the project page with other projects present: designs under the stage, an earlier one on it, and every action for the newest waits (#744)", () => {
  const pink = { ...project, id: "pink", title: "Pink box", plates: undefined } as Project;
  const holder = { ...project, id: "holder", title: "Wall holder", plates: undefined } as Project;
  // Two printed designs (the earlier one unanswered, so its own answer shows), a saved follow-up, an open question,
  // a plate, and a history carried from another project on the list.
  const page = {
    ...hanger,
    prints: [...hanger.prints!, { id: "p2", bundleId: "b", versionId: widerDesign!.id, startedAtMs: 1793900000000, monitor: { endState: "done" } }],
    pendingFollowup: "Make the hook longer",
    ask: { id: "ask-1", question: "How thick is the desk?", answers: ["text", "best-guess"], status: "open" },
    plates: [{ id: "1:1", fileIndex: 0, plateIndex: 1, name: "Plate 1", fileName: "hanger.3mf", selected: true, sliced: false, status: "ready" }],
    inherited: { from: { id: "pink", title: "Pink box (old name)" }, items: [{ at: 1, who: "you", text: "A box." }] },
  } as Project;
  const projects = [pink, page, holder];
  const queue = [{ id: "q1", projectId: page.id, note: "Round the edges", state: "uncertain" }];
  // An open question holds Print by itself, so Print is checked on the page without it.
  const quiet = { ...page, ask: undefined } as Project;
  const live = pageOf(page, undefined, projects, queue), quietLive = pageOf(quiet, undefined, projects, queue);
  const viewing = pageOf(page, firstDesign!.id, projects, queue), quietViewing = pageOf(quiet, firstDesign!.id, projects, queue);
  assert.doesNotMatch(pageOf({ ...page, kind: "fit" }, undefined, projects), /Add original files/);
  assert.match(pageOf({ ...page, kind: "published" }, undefined, projects), /Add original files/);
  assert.equal(disabled(/<button[^>]*data-testid="print"[^>]*>/.exec(quietViewing)![0]), true, "Print waits while an earlier design is on the stage");
  assert.equal(disabled(/<button[^>]*data-testid="print"[^>]*>/.exec(quietLive)![0]), false, "Print works with the newest on the stage");
  for (const html of [live, viewing]) {
    assert.match(html, /data-testid="design-history"/);
    assert.match(html, /What you have/);
    assert.match(html, />From “Pink box”</, "the list's own project, by its name now");
  }
  // The newest on the stage: nothing waits.
  assert.doesNotMatch(live, /data-testid="viewing-earlier-design"/);
  assert.equal(earlierOnStage(page, newestDesign!.id), undefined, "choosing the newest is showing the newest");
  // An earlier design on the stage: its bar, Show the newest, and its own state in the header.
  assert.match(viewing, /data-testid="viewing-earlier-design"/);
  assert.match(viewing, /Earlier design · Printed \w{3} \d{1,2} · Workshop printer/);
  assert.match(viewing, />Show the newest</);
  assert.match(viewing, /<p class="status ">Done<\/p>/);
  assert.ok(viewing.includes(NEWEST_WAITS));
  const paths: [string, (html: string) => string][] = [
    ["Ask for changes", (h) => buttonTag(h, "Ask for changes…")],
    ["Retry saved request (objects.correct)", (h) => buttonTag(h, "Retry saved request")],
    ["a queued change's retry", (h) => buttonTag(h, "I checked the conversation; retry")],
    ["the open question", (h) => fieldsetTag(h, "ask-wait")],
  ];
  for (const [name, tag] of paths) {
    assert.equal(disabled(tag(viewing)), true, `${name} waits while an earlier design is on the stage`);
    assert.equal(disabled(tag(live)), false, `${name} works with the newest on the stage`);
  }
  // The page's plates, their controls and how many printed are about the page's own design, never another one's.
  for (const words of [/data-testid="plates"/, /0 of 1 plates printed/, /Mark selected plate printed/]) {
    assert.match(live, words);
    assert.doesNotMatch(viewing, words);
  }
  // The question's own controls sit inside the waiting card.
  const ask = viewing.slice(viewing.indexOf('data-testid="ask-wait"'));
  assert.ok(ask.indexOf("Use your best guess") < ask.indexOf("</fieldset>"));
  // What stays live: each printed design's own answer, and Show the newest.
  assert.equal(disabled(buttonTag(viewing, "It works")), false);
  assert.equal(disabled(buttonTag(viewing, "Needs changes")), false);
  assert.equal(disabled(buttonTag(viewing, "Show the newest")), false);
  // A reconstruction review (which replaces the question card) waits too.
  const review = { ...page, ask: undefined, reconstructionReview: { id: "r1", kind: "scale", preview: "reconstruction-preview.stl?reviewId=r1",
    boundsMin: [0, 0, 0], boundsMax: [1, 1, 1], extents: { x: 1, y: 1, z: 1 }, scaleKnown: false } } as Project;
  assert.equal(disabled(fieldsetTag(pageOf(review, firstDesign!.id, projects), "review-wait")), true);
  assert.equal(disabled(fieldsetTag(pageOf(review, undefined, projects), "review-wait")), false);
  assert.ok(pageOf(review, firstDesign!.id, projects).slice(pageOf(review, firstDesign!.id, projects).indexOf('data-testid="review-wait"')).includes("Confirm this size"));
});

test("the stage's clock: coming for 20 s, then the reason with Try again; Try again and a new picture start it again (#626)", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const ready = { ...project, id: "c", state: "ready", current: { model: "current/model.stl", renders: [] } } as Project;
  const entry = gallery(ready)[0]!;
  let woke = 0;
  const clock = pictureClock(() => woke++);
  const shownAt = (p: Project, key: string) => stageStill(p, "waiting", entry.label, "x", clock.waited(key), entry.kind);
  clock.watch("c#part#0", true);
  assert.equal(shownAt(ready, "c#part#0").state, "waiting");
  t.mock.timers.tick(PICTURE_PATIENCE_MS - 1);
  assert.equal(woke, 0);
  assert.equal(shownAt(ready, "c#part#0").state, "waiting", "19.999 s: still coming");
  t.mock.timers.tick(51);
  assert.equal(woke, 1, "the page is woken to settle");
  assert.deepEqual(shownAt(ready, "c#part#0"), { state: "not available", line: NOT_DRAWN_LINE, retry: true });
  // While a pass runs it is still coming; when it ends the same wait settles at once.
  assert.equal(shownAt({ ...ready, state: "touching-up" }, "c#part#0").state, "waiting");
  // Try again is a new attempt: coming again, for another 20 s.
  clock.watch("c#part#1", true);
  assert.equal(shownAt(ready, "c#part#1").state, "waiting");
  assert.equal(clock.waited("c#part#0"), 0, "the old wait is forgotten");
  t.mock.timers.tick(PICTURE_PATIENCE_MS + 50);
  assert.equal(woke, 2);
  assert.equal(shownAt(ready, "c#part#1").state, "not available");
  // The same key again keeps its clock; a picture that is shown sets none; a remount starts again.
  clock.watch("c#part#1", true);
  assert.equal(woke, 2);
  clock.watch("c#renders/front.png#0", false);
  t.mock.timers.tick(10 * PICTURE_PATIENCE_MS);
  assert.equal(woke, 2, "no clock for a picture that came");
  clock.stop();
  clock.watch("c#renders/front.png#0", true);
  t.mock.timers.tick(PICTURE_PATIENCE_MS + 50);
  assert.equal(woke, 3, "after an unmount the same wait is timed again");
});

// #775: one quiet row per MCP.
test("#778: with a saved project, retry an unanswered version lookup in Settings without installing", async () => {
  const { act } = await import("react");
  const { App } = await import("../src/App.tsx");
  const requests: unknown[] = [];
  await withDesktop((method, params) => {
    if (method === "objects.list") return { objects: [project] };
    if (method === "objects.printers") return { destinations: [] };
    if (method === "jobs.active") return {items: []};
    requests.push({method, params});
    const name = params.retry ? "update" : "offline";
    return JSON.parse(readFileSync(new URL(
      `../../../packages/contracts/fixtures/mcp-printer-software-${name}.json`, import.meta.url), "utf8"));
  }, async (page, show) => {
    await show(createElement(App));
    assert.match(page.textContent!, /Mount/);
    const button = (label: string) => Array.from(page.querySelectorAll("button"))
      .find(el => el.textContent?.trim().includes(label));
    await act(async () => { button("Printers")!.click(); });
    assert.match(page.textContent!, /Printer software/);
    await act(async () => { button("Check for updates")!.click(); });
    assert.equal(button("Check for updates"), undefined);
    assert.match(page.textContent!, /1\.1\.95 available/);
    assert.deepEqual(requests, [
      { method: "printers.mcps", params: {} },
      { method: "printers.mcps", params: { retry: true } },
    ]);
  });
});

test("#775: two profiles of one printer are one 'Used by'; nothing newer is up to date with no Update", async () => {
  const { readFile } = await import("node:fs/promises");
  const { printerSoftwareRow } = await import("../src/domain.ts");
  const { packages } = JSON.parse(await readFile(new URL("../../../packages/contracts/fixtures/mcp-printer-software-current.json", import.meta.url), "utf8"));
  const [bambu, generic] = packages.map((pkg: any) => printerSoftwareRow(pkg));
  assert.deepEqual([bambu.name, bambu.version, bambu.status, bambu.update, bambu.usedBy, bambu.others],
    ["bambu-printer-mcp", "1.1.94", "Up to date", undefined, "Used by P1S", []]);
  assert.deepEqual([generic.version, generic.usedBy], ["1.2.76", "No printer uses it yet"]);
  for (const row of [bambu, generic]) assert.ok(!JSON.stringify(row).includes("Counterpart’s copy"), "no jargon on the usual path");
});

test("#775: a newer version says '<version> available' with one Update of Counterpart's copy", async () => {
  const { readFile } = await import("node:fs/promises");
  const { printerSoftwareRow } = await import("../src/domain.ts");
  const { packages } = JSON.parse(await readFile(new URL("../../../packages/contracts/fixtures/mcp-printer-software-update.json", import.meta.url), "utf8"));
  const row = printerSoftwareRow(packages[0]);
  assert.equal(row.status, "1.1.95 available");
  assert.equal(row.update, packages[0].appMcpId);
  assert.equal(printerSoftwareRow(packages[1]).update, undefined);
});

test("#775: a printer on another copy gets one line, 'Use Counterpart’s', and the footnote only then", async () => {
  const { readFile } = await import("node:fs/promises");
  const { printerSoftwareRow } = await import("../src/domain.ts");
  const { packages } = JSON.parse(await readFile(new URL("../../../packages/contracts/fixtures/mcp-printer-software-own-copy.json", import.meta.url), "utf8"));
  const row = printerSoftwareRow(packages[0]);
  assert.equal(row.usedBy, "Used by P1S");
  assert.deepEqual(row.others, [{
    mcpId: packages[0].uses[1].mcpId, words: "P1S also runs your own copy (1.1.80)", button: "Use Counterpart’s",
    label: "Use Counterpart’s bambu-printer-mcp for P1S instead of your own copy (1.1.80)",
    footnote: "Runs from a folder you manage, so Counterpart doesn't update it by itself. Your own copy is left as it is.",
  }]);
});

test("#775: a companion from before #775 renders cleanly: no Update, no status, printers once", async () => {
  const { printerSoftwareRow } = await import("../src/domain.ts");
  const older = {package: "bambu-printer-mcp", label: "bambu-printer-mcp", description: "", installed: true, version: "1.1.94", latestVersion: "1.1.95",
    appMcpId: "mcp-a", installs: [], appCopy: {kind: "app", version: "1.1.94"}, uses: [
      {destinationId: "current", printerId: "p1s", printer: "P1S", mcpId: "mcp-a", kind: "app", version: "1.1.94", canMove: false, managed: true, words: "Your printer uses Counterpart’s copy (1.1.94)."},
      {destinationId: "lan", printerId: "p1s", printer: "P1S", mcpId: "mcp-a", kind: "app", version: "1.1.94", canMove: false, managed: true, words: "Your printer uses Counterpart’s copy (1.1.94)."},
      {destinationId: "x1c", printerId: "x1c", printer: "X1C", mcpId: "mcp-b", kind: "checkout", path: "/x/bambu", version: "1.1.80", canMove: true}],
    moves: [{mcpId: "mcp-b", title: "Move X1C (bambu-printer-mcp, your copy at /x/bambu) to Counterpart’s updated copy"}]};
  const row = printerSoftwareRow(older);
  assert.deepEqual([row.version, row.status, row.update, row.usedBy], ["1.1.94", undefined, undefined, "Used by P1S"], "only printers on Counterpart's copy (#775 review)");
  assert.deepEqual(row.others.map((other) => [other.words, other.footnote]), [["X1C runs your own copy (1.1.80)", "Your own copy is left as it is."]]);
});

test("#775 review (#320): a checkout-only install still offers Update; its printer isn't 'Used by'", async () => {
  const { printerSoftwareRow } = await import("../src/domain.ts");
  const row = printerSoftwareRow({package: "bambu-printer-mcp", label: "bambu-printer-mcp", description: "", installed: true, version: "1.1.80", latestVersion: "1.1.95",
    available: "1.1.95", usedBy: [], appMcpId: "mcp-a", installs: [], uses: [
      {destinationId: "lan", printerId: "p1s", printer: "P1S", mcpId: "mcp-b", kind: "checkout", version: "1.1.80", canMove: true, managed: false}],
    moves: [{mcpId: "mcp-b", title: "Move P1S", printers: ["P1S"], words: "P1S runs your own copy (1.1.80)"}]});
  assert.deepEqual([row.status, row.update, row.usedBy], ["1.1.95 available", "mcp-a", "No printer uses it yet"]);
  // An older companion with one printer on both copies says "also".
  const older = printerSoftwareRow({package: "bambu-printer-mcp", label: "bambu-printer-mcp", description: "", installed: true, appMcpId: "mcp-a", installs: [],
    appCopy: {kind: "app", version: "1.1.94"}, uses: [
      {destinationId: "current", printerId: "p1s", printer: "P1S", mcpId: "mcp-a", kind: "app", version: "1.1.94", canMove: false},
      {destinationId: "lan", printerId: "p1s", printer: "P1S", mcpId: "mcp-b", kind: "checkout", version: "1.1.80", canMove: true}]});
  assert.equal(older.usedBy, "Used by P1S");
  assert.deepEqual(older.others.map((other) => [other.words, other.label]),
    [["P1S also runs your own copy (1.1.80)", "Use Counterpart’s bambu-printer-mcp for P1S instead of your own copy (1.1.80)"]]);
});

// #788: a code design pass that ended with no final run keeps its last valid run as a draft. The same fixture as the
// contracts, Kit, the Mac and Android: the plain line, the printer MCP's reasons as given (two, then Show all), Print
// and Ask for changes where they are, and Print's sheet says the part wasn't fully checked.
const draftDoc = JSON.parse(readFileSync(new URL("../../../packages/contracts/fixtures/project-draft.json", import.meta.url), "utf8")) as {
  line: string; printNote: string; collapseAfter: number;
  projects: Record<"round4" | "older" | "finished", { project: Project; draft: boolean; reasons: string[] }>;
};
test("project-draft.json: a draft says it isn't finished, with the engine's reasons as given; a finished design doesn't", async () => {
  const { DRAFT_LINE, DRAFT_PRINT_NOTE, DRAFT_COLLAPSE_AFTER, draftReasons } = await import("../src/domain");
  assert.equal(DRAFT_LINE, draftDoc.line);
  assert.equal(DRAFT_PRINT_NOTE, draftDoc.printNote);
  assert.equal(DRAFT_COLLAPSE_AFTER, draftDoc.collapseAfter);
  const projects = Object.values(draftDoc.projects).map((entry) => entry.project);
  for (const [name, entry] of Object.entries(draftDoc.projects)) {
    const p = entry.project;
    assert.deepEqual(p.current?.draft?.reasons ?? [], entry.reasons, name);
    assert.deepEqual(showingDesign(p, p.versions?.at(-1)?.id).current?.draft, p.current?.draft, `${name}: the sealed design too`);
    const { status: _status, ...older } = p;
    assert.equal(words(older as Project) === draftDoc.line, entry.draft, `${name}: a companion that wrote no line`);
    const html = pageOf(p, undefined, projects);
    assert.equal(html.includes(draftDoc.line.replaceAll("'", "&#x27;")), entry.draft, `${name}: the line on the page`);
    assert.ok(buttonTag(html, "Ask for changes"), `${name}: another pass is asked for as always`);
  }
  const round4 = draftDoc.projects.round4;
  assert.deepEqual(draftReasons(round4.project.current!.draft!, false), round4.reasons.slice(0, 2));
  assert.deepEqual(draftReasons(round4.project.current!.draft!, true), round4.reasons);
  const html = pageOf(round4.project, undefined, projects);
  assert.equal(html.split(draftDoc.line.replaceAll("'", "&#x27;")).length - 1, 1, "one plain line, not two");
  for (const reason of round4.reasons.slice(0, 2)) assert.ok(html.includes(reason.replaceAll("'", "&#x27;")), reason);
  assert.ok(!html.includes(round4.reasons[2]!.replaceAll("'", "&#x27;")), "the third is behind Show all");
  assert.match(html, /Show all 3/);
  assert.doesNotMatch(pageOf(draftDoc.projects.older.project, undefined, projects), /Show all/, "no reasons from an older MCP");
  const { PrintSheet } = await import("../src/PrintSheet");
  const sheet = (p: Project) => renderToStaticMarkup(createElement(PrintSheet, { project: p, printers: [], apply() {}, onClose() {} }));
  assert.ok(sheet(round4.project).includes(draftDoc.printNote.replaceAll("'", "&#x27;")));
  assert.ok(!sheet(draftDoc.projects.finished.project).includes(draftDoc.printNote.replaceAll("'", "&#x27;")));
});

// The shown design's own checks: collapsed with title, scope and physical testing, plain text, apart from draft and plates.
const checksOf = (over: object = {}) => ({
  id: "0a".repeat(32), scope: "assembly", conditions: ["Phone in the cradle"],
  findings: [
    { name: "Hinge clearance", status: "checked", detail: "0.4 mm all round" },
    { name: "Cable exit", status: "issue", detail: "<b>Blocked</b> by [the clip](https://example.com)" },
    { name: "Tape hold", status: "unresolved", detail: "Adhesive strength not measured" },
  ],
  limitations: ["Heat was not modelled"], ...over,
});
const checksHtml = (html: string) => /<details[^>]*data-testid="design-checks"[^>]*>.*?<\/details>/s.exec(html)?.[0];
test("the shared design report keeps issues, unknowns and checks in order on its own revision", () => {
  const raw = JSON.parse(readFileSync(new URL("../../../packages/contracts/fixtures/project-design-checks.json", import.meta.url), "utf8"));
  const [a, b, c] = raw.project.versions;
  assert.equal(designChecks(a.result) ?? null, null);
  assert.equal(designChecks(b.result)?.scope, "part");
  assert.deepEqual(designChecks(c.result), raw.project.current.designChecks);
  const html = checksHtml(pageOf(raw.project, undefined, [raw.project]))!;
  assert.ok(html.includes("The pin crosses the path by 0.2 mm."));
  assert.ok(!html.includes("Tip deflection"));
});

test("the selected design's checks: collapsed with scope and testing lines showing, then its own words as plain text", () => {
  const draft = { reasons: ["Model the desk."] };
  const result = (over: object) => ({ model: "current/model.stl", renders: [], ...over });
  const version = (id: string, sealedAtMs: number, over: object) => ({ id, sealedAtMs, modelSha256: "1", result: result(over) });
  const newest = { draft, designChecks: checksOf() };
  const p = {
    ...project, id: "checks", kind: "fit", state: "ready", current: result(newest),
    plates: [{ id: "1:1", fileIndex: 0, plateIndex: 1, name: "Plate 1", fileName: "mount.3mf", selected: true, sliced: false, status: "ready" }],
    versions: [
      version("none", 1, {}),
      version("part", 2, { designChecks: checksOf({ id: "1b".repeat(32), scope: "part", conditions: [],
        findings: [{ name: "Clip wall", status: "checked", detail: "3 mm thick" }], limitations: ["Only the clip"] }) }),
      version("newest", 3, newest),
    ],
  } as unknown as Project;
  const projects = [project, p];

  const html = pageOf(p, undefined, projects), shown = checksHtml(html)!;
  assert.doesNotMatch(/^<details[^>]*>/.exec(shown)![0], /\sopen/, "collapsed to begin with");
  assert.equal(/<summary>(.*?)<\/summary>/s.exec(shown)![1]!.replace(/<[^>]*>/g, "|"), "|Design checks||Whole assembly||Physical testing needed|");
  const lines = shown.slice(shown.indexOf("</summary>")).split(/<[^>]*>/).filter(Boolean);
  assert.deepEqual(lines, [
    "Conditions", "Phone in the cradle", "Checked · Hinge clearance", "0.4 mm all round",
    "Issue · Cable exit", "&lt;b&gt;Blocked&lt;/b&gt; by [the clip](https://example.com)", "Unresolved · Tape hold",
    "Adhesive strength not measured", "Limitations", "Heat was not modelled",
  ]);
  const at = (id: string) => html.indexOf(`data-testid="${id}"`);
  assert.ok(at("draft-design") > 0 && at("draft-design") < at("design-checks") && at("design-checks") < at("plates"));
  assert.ok(!html.slice(at("draft-design"), html.indexOf("</section>", at("draft-design"))).includes("Hinge clearance"), "not a draft reason");
  assert.ok(!html.slice(at("plates")).includes("Hinge clearance"), "not a plate's");

  const earlier = checksHtml(pageOf(p, "part", projects))!;
  assert.equal(/<summary>(.*?)<\/summary>/s.exec(earlier)![1]!.replace(/<[^>]*>/g, "|"), "|Design checks||Part||Physical testing needed|");
  assert.deepEqual(earlier.slice(earlier.indexOf("</summary>")).split(/<[^>]*>/).filter(Boolean), ["Checked · Clip wall", "3 mm thick", "Limitations", "Only the clip"]);
  assert.doesNotMatch(pageOf(p, "none", projects), /Design checks|Physical testing needed/, "a design without checks never borrows the newest's");
});
test("a design with no checks, or checks that can't all be read, adds nothing", () => {
  assert.deepEqual(designChecks({ designChecks: checksOf() }), checksOf());
  const raw = JSON.parse(readFileSync(new URL("../../../packages/contracts/fixtures/project-design-checks.json", import.meta.url), "utf8"));
  assert.ok(Array.isArray(raw.unreadable) && raw.unreadable.length >= 30);
  for (const { name, value } of [{ name: "undefined", value: undefined }, ...raw.unreadable]) {
    assert.equal(designChecks({ designChecks: value }), undefined, name);
    const p = { ...project, id: "unread", state: "ready", current: { model: "current/model.stl", renders: [], designChecks: value } } as unknown as Project;
    assert.doesNotMatch(pageOf(p, undefined, [project, p]), /Design checks|Physical testing needed/, name);
  }
  assert.equal(designChecks(undefined), undefined);
});

// #799, Export Diagnostics is in Settings → About on Linux, as Settings → Advanced on the Mac. The native side (not
// the window) reads the companion's diagnostics.bundle, asks where to save and writes the ZIP.
test("Export Diagnostics is reachable in Settings → About and runs the native export", () => {
  const settings = readFileSync(new URL("../src/Settings.tsx", import.meta.url), "utf8");
  const about = settings.slice(settings.indexOf('{tab === "Help & About" && ('));
  assert.ok(about.indexOf("<Diagnostics />") > 0 && about.indexOf("<Diagnostics />") < about.indexOf("</section>"), "in the About tab");
  assert.match(settings, /Export Diagnostics…/);
  assert.match(settings, /await exportDiagnostics\(\)/);
  const bridge = readFileSync(new URL("../src/bridge.ts", import.meta.url), "utf8");
  assert.match(bridge, /invoke<[^>]*>\(\s*"export_diagnostics",?\s*\)/);
  const main = readFileSync(new URL("../src-tauri/src/main.rs", import.meta.url), "utf8");
  const handlers = main.slice(main.indexOf("generate_handler!["));
  assert.ok(handlers.slice(0, handlers.indexOf("]")).includes("export_diagnostics"), "registered with Tauri");
  assert.match(main, /request\(&app, "diagnostics\.bundle", json!\(\{\}\)\)/);
  const tauri = readFileSync(new URL("../src-tauri/src/protocol.rs", import.meta.url), "utf8");
  assert.match(tauri, /"diagnostics\.bundle" => 47_000/);
});

// #691: each part of a multi-part design in its own colour, from the shared parts fixture (the same cases CounterpartKit
// and Android read): what the stage turns for the design shown, the chosen plate of a designer's kit, a sealed design's
// own parts, and the merged mesh exactly as before when there are no parts.
test("a multi-part design is drawn part by part, each in its own colour, from the shared cases", () => {
  const fixture = JSON.parse(readFileSync(new URL("../../../packages/contracts/fixtures/project-parts.json", import.meta.url), "utf8")) as {
    cases: { name: string; object: Partial<Project>; draw: { mesh: string; colour: string }[]; drawVersion?: Record<string, { mesh: string; colour: string }[]> }[];
  };
  assert.equal(fixture.cases.length, 5);
  const drawn = (p: Project) => {
    const entry = gallery(p).find((e) => e.kind === "part")!;
    if ("parts" in entry.drawing) return entry.drawing.parts;
    assert.ok("model" in entry.drawing, `${entry.id} turns`);
    return [{ mesh: entry.drawing.model, colour: entry.colour }];
  };
  for (const c of fixture.cases) {
    const p = { ...project, id: "6f1c1b6e-2d1e-4c3a-9a51-0e7a0b9e1a99", state: "ready", ...c.object, passes: [] } as Project;
    assert.deepEqual(drawn(p), c.draw, c.name);
    for (const [id, draw] of Object.entries(c.drawVersion ?? {})) assert.deepEqual(drawn(showingDesign(p, id)), draw, `${c.name}, design ${id}`);
  }
  // A part list nobody can read is no parts: the merged mesh turns, as before.
  assert.equal(drawnParts({ ...project, current: { model: "current/model.3mf", renders: [], parts: [{ id: "x", mesh: "../object.json" }] } } as Project), undefined);
});

test("a multi-part design's page offers Explore in 3D with other projects present", () => {
  const fixture = JSON.parse(readFileSync(new URL("../../../packages/contracts/fixtures/project-parts.json", import.meta.url), "utf8")) as { cases: { object: Partial<Project> }[] };
  const withParts = { ...project, id: "6f1c1b6e-2d1e-4c3a-9a51-0e7a0b9e1a98", state: "ready", title: "Desk sign", ...fixture.cases[0]!.object, passes: [] } as Project;
  const html = pageOf(withParts, undefined, [project, withParts]);
  assert.doesNotMatch(buttonTag(html, "Explore in 3D"), /disabled/);
  // The same design without parts, before the computer lists its merged mesh: nothing to turn, as before.
  const without = { ...withParts, current: { ...withParts.current!, parts: undefined, mergedMesh: undefined } } as Project;
  assert.match(buttonTag(pageOf(without, undefined, [project, without]), "Explore in 3D"), /disabled/);
});

// #871 (#842 on Linux): a question's card is in the inspector, its own column beside the stage that scrolls on its own,
// so a project with nothing on its stage never pushes the question or its action below the first screen.
test("a question beside an empty stage is in the inspector, never under the stage, with other projects present", () => {
  const asking = { ...project, id: "6f1c1b6e-2d1e-4c3a-9a51-0e7a0b9e1a97", state: "needs-closeup", title: "Wall holder for three",
    photos: [], capture: [], current: undefined, picture: undefined, pictures: undefined,
    ask: { id: "1af638c1-ec63-46fc-aa2f-e74cd29df231", question: "Can you send a photo of it from the side?", answers: ["camera", "photos", "best-guess", "text"], status: "open" },
  } as unknown as Project;
  assert.equal(gallery(asking).length, 0, "nothing to draw");
  const html = pageOf(asking, undefined, [project, asking]);
  const inspector = html.indexOf('<aside class="inspector"');
  const question = html.indexOf('data-testid="ask-wait"');
  assert.ok(inspector > 0 && question > inspector, "the question is in the inspector");
  assert.ok(html.indexOf('class="project-main"') < inspector, "the stage's column ends before the inspector starts");
});

test("New project sends a kind only when the person chose one (#867)", () => {
  // "A replica of …" with nothing chosen: no kind, so the companion reads the words and makes a copy.
  assert.deepEqual(newProjectParams("A replica of this desk thing", undefined, ""), { instructions: "A replica of this desk thing" });
  assert.deepEqual(newProjectParams("A belt case", "fit", ""), { instructions: "A belt case", kind: "fit" });
  assert.deepEqual(newProjectParams("", "copy", "https://ignored.example"), { instructions: "", kind: "copy" });
  assert.deepEqual(newProjectParams("", "published", "https://makerworld.com/x"), { instructions: "", kind: "published", url: "https://makerworld.com/x" });
});

// Review of #869 (P1-2, P2-4, P2-6, P3): the same rules as CounterpartKit, from the shared parts fixture.
const partsFixture = () => JSON.parse(readFileSync(new URL("../../../packages/contracts/fixtures/project-parts.json", import.meta.url), "utf8")) as {
  plates: { object: Partial<Project>; drawPlates: Record<string, { mesh: string; colour: string }[] | { picture: string }> };
  unreadable: { object: Partial<Project>; draw: { mesh: string; colour: string }[] };
  cases: { object: Partial<Project> }[];
};
const asProject = (o: Partial<Project>, extra: Partial<Project> = {}) => ({ ...project, id: "6f1c1b6e-2d1e-4c3a-9a51-0e7a0b9e1a96", state: "ready", passes: [], ...o, ...extra }) as Project;

test("each plate of a kit turns its own parts in the gallery, and offers AR from them", () => {
  const { plates } = partsFixture();
  const kit = asProject(plates.object);
  const entries = gallery(kit);
  assert.deepEqual(entries.map((e) => e.id), Object.keys(plates.drawPlates));
  for (const entry of entries) {
    assert.equal(entry.kind, "plate");
    const want = plates.drawPlates[entry.id]!;
    if (Array.isArray(want)) {
      assert.deepEqual("parts" in entry.drawing ? entry.drawing.parts : entry.drawing, want, entry.id);
      assert.equal(ar(entry), want[0]!.mesh, `#845: ${entry.id}'s AR is its first part`);
    } else {
      assert.deepEqual(entry.drawing, want, entry.id);
      assert.equal(ar(entry), undefined);
    }
  }
  assert.equal(pictureFor(kit, entries[1]!), "renders/k-1.png", "a plate drawn by its parts keeps its own picture as the still");
});

test("one unreadable part means no parts at all: the merged mesh turns, neutral", () => {
  const { unreadable } = partsFixture();
  const p = asProject(unreadable.object);
  assert.equal(drawnParts(p), undefined);
  const entry = gallery(p).find((e) => e.kind === "part")!;
  assert.deepEqual([{ mesh: "model" in entry.drawing ? entry.drawing.model : "", colour: entry.colour }], unreadable.draw);
  const badPlate = asProject({ kind: "fit", current: { model: "current/model.3mf", renders: [], parts: [{ id: "1/1", mesh: "current/parts/part-1.stl", plate: "one" as unknown as number }] } });
  assert.equal(drawnParts(badPlate), undefined);
});

test("a copy's Together is the copy in the scan's place, drawn as the part is; a fit's keeps the object in its seats", () => {
  const first = partsFixture().cases[0]!.object;
  const current = { ...first.current!, seats: [{ rotationDeg: [0, 0, 0], translationMm: [0, -19.5, 3] }] };
  const copy = gallery(asProject({ ...first, current }, { scan: "scan.usdz", photos: [] }));
  const part = copy.find((e) => e.kind === "part")!, together = copy.find((e) => e.kind === "together")!;
  assert.deepEqual(together.drawing, part.drawing);
  assert.equal(ar(together), undefined);
  const fit = gallery(asProject({ ...first, current, kind: "fit" }, { scan: "scan.usdz", photos: [] })).find((e) => e.kind === "together")!;
  assert.deepEqual(fit.drawing, { assembly: { part: "current/model.stl", object: "scan/scan.usdz", seats: current.seats } });
});

// #691: a design's parts land after the project is ready, with project.updated (keys current, and versions when a sealed
// design gets them). The read after that event carries them, and the stage's design revision moves so it draws them again
// even under the same mesh names; other updates (status, print) don't redraw the stage.
test("parts that land after the project is ready are drawn again when their event arrives", async () => {
  const { noteDesignChanges, withDesignRevision } = await import("../src/domain");
  const id = "6f1c1b6e-2d1e-4c3a-9a51-0e7a0b9e1a95";
  let revisions = noteDesignChanges({}, [
    { type: "project.updated", projectId: id, data: { keys: ["status"] } },
    { type: "print.started", projectId: id },
  ]);
  assert.deepEqual(revisions, {}, "a status or print event leaves the stage alone");
  revisions = noteDesignChanges(revisions, [{ type: "project.updated", projectId: id, data: { keys: ["current"] } }]);
  assert.equal(revisions[id], 1);
  revisions = noteDesignChanges(revisions, [{ type: "project.updated", projectId: id, data: { keys: ["current", "versions"] } }]);
  assert.equal(revisions[id], 2);
  const first = partsFixture().cases[0]!.object;
  const before = asProject({ ...first, id, current: { ...first.current!, parts: undefined } });
  assert.equal(withDesignRevision(before, {}).designRevision, undefined, "a read never carries a revision of its own");
  assert.ok("model" in gallery(before)[0]!.drawing, "before: the merged mesh");
  const after = withDesignRevision(asProject({ ...first, id }), revisions);
  assert.equal(after.designRevision, 2);
  assert.ok("parts" in gallery(after)[0]!.drawing, "after the event's read: part by part");
});

test("status-only setup preserves the MCP choice without counting a ready printer with projects present (#892)", () => {
  const { discover } = JSON.parse(readFileSync(new URL("../../../packages/contracts/fixtures/printer-setup-status.json", import.meta.url), "utf8"));
  const options: SetupOptions = discover.options;
  const { backend, printerType, serial, host, name } = discover.found[0];
  const earlier = typeSerial({ backend, printerType, host }, "01PTEST", options, false);
  assert.equal(earlier.form.model, "p1s");
  const { form } = typeSerial(earlier.form, serial, options, earlier.inferred);
  const choices = options.models?.[backend] ?? [];
  assert.equal(choices.find(choice => choice.value === form.model)?.label, "H3C (status only)");
  assert.deepEqual(keepFields(form, options), { backend, printerType, host, serial, model: "h3c" });
  const monitor = { id: "printer1", name, backend, state: "monitoring" };
  assert.equal(isMonitoring(monitor), true);
  assert.equal(printerStatus(monitor), "Monitoring");
  for (const state of ["busy", "offline", "unknown", "ready"]) {
    const reported = {...monitor, state, capabilities: {statusOnly: true}};
    assert.equal(isMonitoring(reported), true);
    assert.equal(printerStatus(reported), state === "ready" ? "Monitoring" : state);
    assert.equal(printerSummary([reported], [project]).status, "0 printers ready");
  }
  assert.equal(isMonitoring({...monitor, state: "ready"}), false);
  assert.equal(printerSummary([monitor], [project]).status, "0 printers ready");
});

test("#892: a busy monitor with a saved project has no spool or preview request until another printer is selected", async () => {
  const { act } = await import("react");
  const { PrintSheet } = await import("../src/PrintSheet.tsx");
  const monitor = { id: "workshop", name: "Workshop", backend: "test", state: "busy", aliases: ["old"], capabilities: { statusOnly: true } };
  const office = { id: "office", name: "Office", backend: "test", state: "ready" };
  const printers = [monitor, office];
  assert.equal(printDestination(printers, undefined), undefined);
  assert.equal(printDestination(printers, "old"), undefined);
  assert.equal(printDestination(printers, "office")?.id, office.id);
  let saved = {...project, printerDestinationId: "old"};
  const requests: string[] = [];
  await withDesktop((method, params) => {
    requests.push(method);
    assert.equal(params.id, project.id);
    if (method === "objects.selectPrinter") {
      assert.equal(params.destinationId, office.id);
      saved = {...saved, printerDestinationId: office.id};
    }
    if (method === "objects.colourMapping" || method === "objects.filaments") return { filaments: [] };
    if (method === "objects.estimate") return { destinationId: office.id, warnings: ["Office sample preview"] };
    return {object: saved};
  }, async (page, show) => {
    await show(createElement(PrintSheet, {project: saved, printers, apply() {}, onClose() {}}));
    assert.match(page.textContent!, /shows printer status only/);
    const choice = page.querySelector("select")!;
    const option = choice.querySelector<HTMLOptionElement>('option[value="office"]')!;
    assert.equal(option.hasAttribute("disabled"), false);
    assert.ok(choice.querySelector('option[value="workshop"][disabled]'));
    assert.deepEqual(requests, []);
    await act(async () => {
      option.selected = true;
      choice.dispatchEvent(new window.Event("change", {bubbles: true}));
    });
    assert.doesNotMatch(page.textContent!, /shows printer status only/);
    assert.match(page.textContent!, /Slice to Print/);
    await sliceNow(page);
    assert.match(page.textContent!, /Office sample preview/);
    assert.equal(requests[0], "objects.selectPrinter");
    assert.deepEqual(requests.slice(1).sort(), [
      "objects.cachedEstimate", "objects.colourMapping", "objects.estimate", "objects.filaments", "objects.get", "objects.get",
    ]);
  });
});

test("#893: the sidebar shows current jobs without requesting finished work", async () => {
  const { App } = await import("../src/App.tsx");
  const requests: string[] = [];
  await withDesktop(method => {
    if (method === "objects.list") return {objects:[project]};
    if (method === "objects.printers") return {destinations:[]};
    requests.push(method);
    if (method === "jobs.active") return {items:[
      {kind:"cleanup", id:"waiting", projectName:"Office clip", status:"queued"},
      {kind:"print", id:"sending", projectName:null, status:"running"},
    ]};
    return {items:[{kind:"print", projectName:"Old print", job:{status:"printed"}}]};
  }, async (page, show) => {
    await show(createElement(App));
    assert.match(page.textContent!, /Mount/);
    assert.doesNotMatch(page.textContent!, /Old print/);
    assert.match(page.textContent!, /Office clip · queued/);
    assert.match(page.textContent!, /Print handoff · running/);
    assert.deepEqual(requests, ["jobs.active"]);
  });
});

test("#631: the print sheet explains the proposed spool and re-slices with the chosen spool identity", async () => {
  const { act } = await import("react");
  const { PrintSheet } = await import("../src/PrintSheet.tsx");
  const inventory = JSON.parse(readFileSync(new URL("../../../packages/contracts/fixtures/single-spool-print.json", import.meta.url), "utf8"));
  const saved = {...project, printerDestinationId:"previous-profile"};
  const printers = [{id:"p1s", aliases:["previous-profile"], name:"Studio", state:"ready", backend:"test", capabilities:{filaments:"ams"}}];
  const seen: unknown[] = [];
  await withDesktop((method,params) => {
    if (method === "objects.filaments") return inventory;
    if (method === "objects.colourMapping") return {filaments:[], trays:[]};
    if (method === "objects.estimate") {
      assert.equal(params.destinationId, "p1s");
      seen.push((params.filament as {filamentId?:string} | undefined)?.filamentId);
      return {destinationId:"p1s",slicerWarning:"Review the overhang.",spoolNote:"The preview uses the selected spool."};
    }
    return {object:saved};
  }, async (page,show) => {
    await show(createElement(PrintSheet,{project:saved,printers,apply(){},onClose(){}}));
    assert.match(page.textContent!,/Black PLA is feeding the printer now/);
    assert.deepEqual(seen,[]);
    await sliceNow(page);
    const option = [...page.querySelectorAll<HTMLOptionElement>("option")].find(el => el.textContent?.includes("Teal PETG"))!;
    await act(async () => {
      option.selected = true;
      option.closest("select")!.dispatchEvent(new window.Event("change",{bubbles:true}));
    });
    assert.deepEqual(seen,["GFA00"]);
    await sliceNow(page);
    assert.doesNotMatch(page.textContent!,/Black PLA is feeding the printer now/);
    assert.deepEqual(seen,["GFA00","GFG01"]);
    assert.match(page.textContent!,/The preview uses the selected spool/);
    assert.match(page.textContent!,/Review the overhang/);
  });
});

test("#858: show both part names and send the same ordered choices as the preview", async () => {
  const { act } = await import("react");
  const { PrintSheet } = await import("../src/PrintSheet.tsx");
  const saved = { ...project, printerDestinationId: "studio", current: {model:"current/model.3mf", renders:[]} };
  const printers = [{id:"studio", name:"Studio", state:"ready", backend:"test", capabilities:{filaments:"ams"}}];
  const modelVersion = "fixture-sign-v1";
  const digest = "a".repeat(64);
  const trays = [
    {destinationId:"studio", filamentId:"GFA00", slot:0, colour:"#1A1A1A", label:"A1", name:"Matte Charcoal Black PLA Basic", material:"PLA", feed:"ams"},
    {destinationId:"studio", filamentId:"GFA00", slot:2, colour:"#C9A26B", label:"A3", name:"PLA Basic", material:"PLA", feed:"ams"},
  ];
  const requests: Array<[string, Record<string, unknown>]> = [];
  await withDesktop((method, params) => {
    if (method === "objects.colourMapping") return {modelVersion, trays, filaments:[
      {index:1, name:"Base", colour:"#C9A26B", slot:2, verdict:"same-colour"},
      {index:2, name:"Letters and inscription", colour:"#1A1A1A", slot:0, verdict:"same-colour"},
    ]};
    if (method === "objects.estimate" || method === "objects.print") requests.push([method, params]);
    if (method === "objects.estimate") return {
      destinationId:"studio", sliceSha256:digest,
      preview:{sha256:digest, views:[{name:"top", label:"Top", png:"", width:1, height:1}]}
    };
    return {object:saved};
  }, async (page, show) => {
    await show(createElement(PrintSheet, {project:saved, printers, apply(){}, onClose(){}}));
    const base = page.querySelector<HTMLSelectElement>('select[aria-label="Spool for Base"]');
    const letters = page.querySelector<HTMLSelectElement>('select[aria-label="Spool for Letters and inscription"]');
    assert.ok(base && letters);
    assert.match(letters.closest("label")!.textContent!, /Letters and inscription/);
    assert.match(letters.textContent!, /A1 · Matte Charcoal Black PLA Basic/);
    assert.equal(requests.length, 0);
    await sliceNow(page);
    const send = [...page.querySelectorAll("button")].find(el => el.textContent === "Print on Studio");
    assert.ok(send && !send.disabled);
    await act(async () => { send.click(); });
    assert.deepEqual(requests.map(([method]) => method), ["objects.estimate", "objects.print"]);
    for (const [, params] of requests) {
      assert.deepEqual(params.filaments, [trays[1], trays[0]]);
      assert.equal(params.filamentsModelVersion, modelVersion);
      assert.equal(params.filament, undefined);
    }
    assert.equal(requests[1][1].sliceSha256, digest);
  });
});

test("#631: the fixed-feed sheet waits for a successful read and shows the MCP's preset reminder", async () => {
  const { act } = await import("react");
  const { PrintSheet } = await import("../src/PrintSheet.tsx");
  const saved = {...project, printerDestinationId:"studio"};
  const printers = [{id:"studio", name:"Studio", state:"ready", backend:"test", capabilities:{filaments:"single"}}];
  let read = 0;
  let estimates = 0;
  await withDesktop((method,params) => {
    if (method === "objects.filaments") {
      if (++read === 1) throw new Error("The inventory could not be read.");
      return {filaments:[]};
    }
    if (method === "objects.colourMapping") return {filaments:[], trays:[]};
    if (method === "objects.estimate") {
      ++estimates;
      assert.equal(params.filament,undefined);
      return {destinationId:"studio",spoolNote:"Check the loaded spool against the preset."};
    }
    return {object:saved};
  }, async (page,show) => {
    await show(createElement(PrintSheet,{project:saved,printers,apply(){},onClose(){}}));
    await act(async () => { await new Promise(resolve => setTimeout(resolve,650)); });
    assert.equal(estimates,0);
    assert.match(page.textContent!,/inventory could not be read/);
    const retry = [...page.querySelectorAll("button")].find(el => el.textContent === "Read Again");
    assert.ok(retry);
    await act(async () => { retry.click(); });
    assert.match(page.textContent!,/Check the loaded spool/);
    assert.equal(estimates,0);
    await sliceNow(page);
    assert.equal(estimates,1);
    assert.match(page.textContent!,/Check the loaded spool against the preset/);
  });
});

test("#896: a project is open while a login is pinned and restored to the companion's automatic choice", async () => {
  const { act } = await import("react");
  const { ModelAccess } = await import("../src/Settings.tsx");
  const logins = [
    {kind: "codex-cli", provider: "Codex", label: "GPT-6.3 Astra"},
    {kind: "antigravity-cli", provider: "Antigravity", label: "Gemini 4 Neon"},
    {kind: "claude-code", provider: "Claude Code", label: "Opus 5.5"},
  ];
  const choices: string[] = [];
  let revision = "r1";
  const methods: string[] = [];
  await withDesktop((method, params) => {
    methods.push(method);
    if (method === "modelAccess.set") {
      assert.equal(params.expectedRevision, revision);
      choices.push((params.choice as {kind: string}).kind);
      revision = "r" + (choices.length + 1);
    }
    const automatic = (choices.at(-1) ?? "automatic") === "automatic";
    if (!choices.length) return {revision, automatic, logins, choice: {kind:"none"}};
    return {revision, automatic, logins, choice: {kind: automatic ? "codex-cli" : choices.at(-1)}, modelLabel: automatic ? logins[0].label : logins[1].label};
  }, async (page, show) => {
    await show(createElement("div", null, createElement("h1", null, project.title), createElement(ModelAccess)));
    assert.match(page.textContent!, /Automatic · No login found/);
    await act(async () => { Array.from(page.querySelectorAll("button")).find(b => b.textContent === "Check for logins")!.click(); });
    const select = page.querySelector("select")!;
    assert.deepEqual(Array.from(select.querySelectorAll("option")).slice(0, 4).map(o => o.textContent),
      ["Automatic · GPT-6.3 Astra", "Codex · GPT-6.3 Astra", "Antigravity · Gemini 4 Neon", "Claude Code · Opus 5.5"]);
    for (const kind of ["antigravity-cli", "automatic"]) {
      await act(async () => {
        select.querySelector<HTMLOptionElement>('option[value="' + kind + '"]')!.selected = true;
        select.dispatchEvent(new window.Event("change", {bubbles: true}));
      });
      await act(async () => { Array.from(page.querySelectorAll("button")).find(b => b.textContent === "Save choice")!.click(); });
      if (kind === "antigravity-cli") assert.match(page.textContent!, /Credit overages are off/);
      else assert.match(page.textContent!, /Automatic · GPT-6.3 Astra/);
    }
    assert.deepEqual(choices, ["automatic", "antigravity-cli", "automatic"]);
    assert.deepEqual(methods, ["modelAccess.get", "modelAccess.set", "modelAccess.set", "modelAccess.set"]);
  });
});

test("#631: a 3MF without editable mappings previews without requesting or overriding its spool", async () => {
  const { PrintSheet } = await import("../src/PrintSheet.tsx");
  const saved = {...project, current:{model:"current/part.3MF",renders:[]}, printerDestinationId:"studio"};
  const printers = [{id:"studio", name:"Studio", state:"ready", backend:"test", capabilities:{filaments:"ams",materialChoice:true}}];
  const calls: string[] = [];
  const estimates: unknown[] = [];
  await withDesktop((method,params) => {
    calls.push(method);
    if (method === "objects.colourMapping") return {filaments:[],trays:[]};
    if (method === "objects.estimate") {
      estimates.push([params.filament,params.colour,params.filaments,params.material]);
      return {destinationId:"studio",slicerWarning:"Review this plate."};
    }
    return {object:saved};
  }, async (page,show) => {
    await show(createElement(PrintSheet,{project:saved,printers,apply(){},onClose(){}}));
    assert.ok(calls.includes("objects.colourMapping"));
    assert.ok(!calls.includes("objects.filaments"));
    assert.deepEqual(estimates,[]);
    await sliceNow(page);
    assert.deepEqual(estimates,[[undefined,undefined,undefined,undefined]]);
    assert.doesNotMatch(page.textContent!, /loaded spool|Loaded filament|Choose a spool|What.s loaded/i);
    assert.match(page.textContent!, /Review this plate/);
  });
});

test("a retained picture distinguishes edited renders, while content-named pictures stay reusable", async () => {
  const { pictureKey } = await import("../src/Stage");
  const render = "current/renders/top.png";
  assert.notEqual(pictureKey("hook", render, 1), pictureKey("hook", render, 2));
  assert.notEqual(pictureKey("hook", render, 1), pictureKey("base", render, 1));
  const drawing = "pictures/part-a-b.png";
  assert.equal(pictureKey("hook", drawing, 1), pictureKey("hook", drawing, 2));
});

function pendingReply() {
  let resolve!: (value: unknown) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<unknown>((ok, fail) => { resolve = ok; reject = fail; });
  return {promise, resolve, reject};
}

test("Filament Library validates labels and RGB without treating a spare as a loaded tray", () => {
  const spare = {material:"PLA", colour:"#12ab56"};
  assert.equal(spareProblem(spare), undefined);
  assert.equal(spareProblem({...spare, material:"m".repeat(48), name:"n".repeat(80)}), undefined);
  for (const material of [" ", "m".repeat(49), "A\nB", "A\u200bB"]) assert.ok(spareProblem({...spare, material}));
  for (const colour of ["red", "FFFFFF", "#FFFFF", "#FFFFFF8", "#GABCDE"]) assert.ok(spareProblem({...spare, colour}));
  assert.ok(spareProblem({...spare, name:"n".repeat(81)}));
});

test("Settings with projects present opens Filament Library, searches, adds, edits and confirms removal", async () => {
  const { App } = await import("../src/App.tsx");
  const old = {id:"old", material:"PETG", name:"Ocean", colour:"#ABCDEF"};
  const saved = {id:"new", material:"PLA", name:"Walnut", colour:"#123ABC"};
  const writes: unknown[] = [];
  await withDesktop((method, params) => {
    if (method === "objects.list") return { objects: [project] };
    if (method === "objects.printers") return { destinations: [] };
    if (method === "jobs.active") return {items: []};
    if (method === "printers.mcps") return {packages:[]};
    if (method === "filaments.presets") return {presets:[],fallbackDefaults:{}};
    if (method === "filaments.list") return {spools:[old]};
    writes.push([method,params]);
    return {spools:method === "filaments.remove" ? [old] : [old,{id:"new", ...params}]};
  }, async (page, show) => {
    await show(createElement(App));
    assert.match(page.textContent!, /Mount/);
    await act(async () => { [...page.querySelectorAll("button")].find(b => b.textContent?.includes("Materials"))!.click(); });
    const search = 'main input[type="search"]';
    for (const value of ["petg", "oCean", "#abc", "PLA"]) {
      await fillInput(page, search, value);
      assert.equal(page.textContent!.includes("Ocean"), value !== "PLA");
    }
    await press(page, "Add Spool…");
    assert.ok(desktopButton(page,"Save").disabled);
    await fillInput(page, '[aria-label="Material"]', " PLA ");
    await fillInput(page, '[aria-label="Hex color"]', "#BAD");
    assert.ok(desktopButton(page,"Save").disabled);
    await fillInput(page, 'input[type="color"]', "#123abc");
    await fillInput(page, '[aria-label="Spool name"]', " Walnut ");
    await press(page, "Save");
    assert.match(page.textContent!, /Walnut.*PLA · #123ABC/);
    await act(async () => { page.querySelector<HTMLButtonElement>('[aria-label="Edit Walnut"]')!.click(); });
    await fillInput(page, '[aria-label="Spool name"]', "");
    await press(page, "Save");
    await act(async () => { page.querySelector<HTMLButtonElement>('[aria-label="Remove PLA"]')!.click(); });
    assert.match(page.textContent!, /Remove this profile/);
    assert.equal(writes.length, 2);
    await press(page, "Remove");
    assert.deepEqual(writes, [
      ["filaments.save", {material:"PLA",name:"Walnut",colour:saved.colour}],
      ["filaments.save", {id:"new",material:"PLA",colour:saved.colour}],
      ["filaments.remove", {id:"new"}],
    ]);
    assert.doesNotMatch(page.textContent!, /#123ABC/);
  });
});

test("an uncertain spare save requires a reload and the 256-spool cap only blocks adding", async () => {
  const { FilamentLibrary } = await import("../src/FilamentLibrary");
  let reads = 0, writes = 0;
  await withDesktop(method => {
    if (method === "filaments.presets") return {presets:[],fallbackDefaults:{}};
    if (method === "filaments.list") return {spools: ++reads === 1 ? [] :
      Array.from({length:256}, (_, i) => ({id:String(i),material:"PLA",colour:"#EEFFFF"}))};
    writes++;
    throw {refused:false, message:"connection lost"};
  }, async (page,show) => {
    await show(createElement("div",null,project.title,createElement(FilamentLibrary)));
    await press(page,"Filament Library…");
    await press(page,"Add Spool…");
    await fillInput(page,'[aria-label="Material"]',"PLA");
    await press(page,"Save");
    assert.match(page.textContent!,/Reload the library/);
    assert.doesNotMatch(page.textContent!,/Save|Add Spool/);
    await press(page,"Reload Library");
    assert.ok(desktopButton(page,"Add Spool…").disabled);
    assert.equal(desktopButton(page,"Edit…").disabled,false);
    assert.equal(writes,1);
    assert.equal(reads,2);
  });
});

test("Filament Library reloads live on settings.changed while idle and preserves an open editor", async () => {
  const { FilamentLibrary } = await import("../src/FilamentLibrary");
  let reads = 0;
  await withDesktop(method => {
    if (method === "filaments.list") {
      reads++;
      return { spools: reads === 1
        ? [{ id: "1", material: "PLA", colour: "#112233", name: "Initial" }]
        : [{ id: "1", material: "PLA", colour: "#112233", name: "Initial" }, { id: "2", material: "PETG", colour: "#445566", name: "From iPhone" }] };
    }
    throw { refused: true, message: "unexpected write" };
  }, async (page, show) => {
    await show(createElement("div", null, project.title, createElement(FilamentLibrary, { settingsVersion: 0 })));
    await press(page, "Filament Library…");
    assert.match(page.textContent!, /Initial/);
    assert.doesNotMatch(page.textContent!, /From iPhone/);
    assert.equal(reads, 1);

    await show(createElement("div", null, project.title, createElement(FilamentLibrary, { settingsVersion: 1 })));
    assert.match(page.textContent!, /From iPhone/);
    assert.equal(reads, 2);

    await press(page, "Add Spool…");
    await fillInput(page, '[aria-label="Material"]', "ASA");
    await show(createElement("div", null, project.title, createElement(FilamentLibrary, { settingsVersion: 2 })));
    assert.equal(reads, 2, "does not clobber an open editor on external settings.changed");
    assert.equal((page.querySelector('[aria-label="Material"]') as HTMLInputElement).value, "ASA");
    await press(page, "Cancel");
    assert.equal(reads, 3, "reloads deferred external change once the editor closes");
  });
});

const livePrinter = {id:"h3c",name:"H3C",backend:"test",state:"ready",capabilities:{plateLayout:true,plateFilamentLimit:2}};
const offlinePrinter = {id:"p1s",name:"P1S",backend:"test",state:"offline",aliases:["old"]};
const stl = {...project, printerDestinationId:"h3c", current:{model:"current/part.STL",renders:[]}};
const bracket = {...stl,id:"b",title:"Bracket",updatedAtMs:2};
const foot = {...stl,id:"f",title:"Foot",updatedAtMs:3};
const dock = {destinationId:"h3c",slot:0,material:"PLA",name:"Black",colour:"#000000",filamentId:"one",label:"Dock 1 · 0.4 mm · Standard flow",suggested:true};

test("Print Together offers finished STLs and 3MFs and numbers groups in pick order after removal", () => {
  for (const state of ["ready","printed","confirmed","sent","failed"]) assert.ok(plateEligible({...stl,state}));
  for (const state of ["new","printing","touching-up","waiting"]) assert.ok(!plateEligible({...stl,state}));
  assert.ok(!plateEligible({...stl,current:{...stl.current,draft:{}}}));
  assert.ok(plateEligible({...stl,current:{...stl.current,model:"current/plate.3mf"}}));
  assert.ok(plateEligible({...stl,current:{...stl.current,model:"current/plate.3MF"}}));
  assert.ok(!plateEligible({...stl,current:{...stl.current,model:"../escape.3mf"}}));
  assert.ok(!plateEligible({...stl,current:{...stl.current,model:"current/part.obj"}}));
  assert.ok(!plateEligible({...stl,print:{...stl.print,uncertain:true}} as Project));
  assert.ok(!plateEligible({...stl,plates:stl.plates!.map(p => ({...p,uncertain:true}))}));
  const group = Symbol();
  const picks = new Map([[stl,Symbol()],[bracket,group],[foot,group]]);
  assert.deepEqual(plateItems(picks,false).map(i => i.filament),[1,2,2]);
  picks.delete(bracket);
  picks.set(bracket,Symbol());
  assert.deepEqual(plateItems(picks,false).map(i => i.filament),[1,2,3]);
  assert.deepEqual(plateItems(picks,true).map(i => i.filament),[1,1,1]);
  // Repeated copies of the same project keep distinct or shared filament slots.
  const copyGroup = Symbol();
  const repeated = [
    { key: 1, project: stl, group: copyGroup },
    { key: 2, project: stl, group: Symbol() },
    { key: 3, project: stl, group: copyGroup },
  ];
  assert.deepEqual(plateItems(repeated, false), [
    { id: stl.id, updatedAtMs: stl.updatedAtMs, filament: 1 },
    { id: stl.id, updatedAtMs: stl.updatedAtMs, filament: 2 },
    { id: stl.id, updatedAtMs: stl.updatedAtMs, filament: 1 },
  ]);
  assert.deepEqual(plateItems(repeated, true).map((i) => i.filament), [1, 1, 1]);
});

test("Print Together allows 3MF models and repeated copies of the same project", async () => {
  const { PlatePlanner, planPlate } = await import("../src/PlatePlanner");
  const threeMf = { ...stl, id: "m3", title: "Clip", updatedAtMs: 7, current: { model: "current/clip.3mf", renders: [] } };
  const writes: unknown[] = [];
  let finished: Project | undefined;
  const made = { ...threeMf, id: "made-plate", title: "Clip plate" };
  await withDesktop((method, params) => {
    if (method === "objects.makePlate") {
      writes.push(params);
      return { object: made };
    }
    return {};
  }, async (page, show) => {
    await show(createElement(PlatePlanner, {
      plan: planPlate(livePrinter, threeMf, [threeMf]),
      printers: [livePrinter],
      finish: (p) => { finished = p; },
    }));
    assert.ok(desktopButton(page, "Create Plate").disabled, "one copy alone cannot create a plate");
    const addBtn = page.querySelector<HTMLButtonElement>('[aria-label="Add another copy of Clip"]')!;
    const removeBtn = page.querySelector<HTMLButtonElement>('[aria-label="Remove a copy of Clip"]')!;
    assert.ok(removeBtn.disabled, "anchored project keeps at least one copy");
    await act(async () => { addBtn.click(); });
    assert.equal(desktopButton(page, "Create Plate").disabled, false);
    assert.match(page.textContent!, /2 selected · 2 colors/);
    // Third copy exceeds 2-color limit until it shares a spool with copy 1.
    await act(async () => { addBtn.click(); });
    assert.match(page.textContent!, /supports up to 2 colors/);
    assert.ok(desktopButton(page, "Create Plate").disabled);
    await chooseOption(page, 'select[aria-label="Color for Clip (3)"]', "m3");
    assert.equal(desktopButton(page, "Create Plate").disabled, false);
    assert.match(page.textContent!, /3 selected · 2 colors/);
    await press(page, "Create Plate");
    assert.deepEqual(writes, [{
      destinationId: "h3c",
      items: [
        { id: "m3", updatedAtMs: 7, filament: 1 },
        { id: "m3", updatedAtMs: 7, filament: 2 },
        { id: "m3", updatedAtMs: 7, filament: 1 },
      ],
    }]);
    assert.equal(finished?.id, "made-plate");
  });
});

test("ProjectView cancels active passes, displays cancelled pass status, and allows deleting active/queued projects", async () => {
  const { ProjectView } = await import("../src/ProjectView");
  const { passWords } = await import("../src/domain");
  assert.equal(passWords({ endedAtMs: 2, status: "cancelled" }), "Cancelled");
  const calls: [string, object | undefined][] = [];
  const running: Project = {
    ...project,
    state: "touching-up",
    passes: [{ startedAtMs: 1, stages: [{ id: "working", words: "Designing it" }] }],
  };
  const afterCancel: Project = {
    ...running,
    state: "ready",
    passes: [{ startedAtMs: 1, endedAtMs: 2, status: "cancelled", words: "Cancelled" }],
  };
  let deleted = false;
  const changes = { queue: [], error: "", loaded: true, enqueue: async () => {}, discard: async () => {}, retry: async () => {} };
  await withDesktop(() => ({}), async (page, show) => {
    const mutate = async (method: string, params?: object) => {
      calls.push([method, params]);
      if (method === "objects.cancelPass") return { object: afterCancel };
      return {};
    };
    await show(createElement(ProjectView, {
      project: running,
      printers: [livePrinter],
      apply: () => {},
      mutate,
      onBack: () => { deleted = true; },
      changes,
    }));
    await press(page, "Cancel pass…");
    assert.match(page.textContent!, /Cancel this pass\?/);
    assert.equal(calls.length, 0, "cancel pass waits for confirmation");
    await press(page, "Cancel pass");
    assert.deepEqual(calls[0], ["objects.cancelPass", { id: running.id }]);

    // Activity tab shows Cancel pass… for running pass and Cancelled after it ends.
    await press(page, "Activity");
    assert.ok(desktopButton(page, "Cancel pass…"), "Activity tab shows Cancel pass… on the running pass");

    // Project settings allows deleting an active/queued project (not blocked like active print).
    await press(page, "Project settings");
    await press(page, "Delete…");
    assert.match(page.textContent!, /Stop the active pass and delete/);
    assert.equal(desktopButton(page, "Delete project").disabled, false);
    await press(page, "Delete project");
    assert.deepEqual(calls[1], ["objects.delete", { id: running.id }]);
    assert.equal(deleted, true);

    // Cancelled pass displays cleanly in Activity tab.
    await show(createElement(ProjectView, {
      project: afterCancel,
      printers: [livePrinter],
      apply: () => {},
      mutate,
      onBack: () => {},
      changes,
    }));
    await press(page, "Activity");
    assert.match(page.textContent!, /Pass 1 · Cancelled/);
  });
});

async function togglePart(page: HTMLElement, name: string) {
  const input = [...page.querySelectorAll<HTMLInputElement>('.library-row input')].find(i => i.closest("label")!.textContent!.includes(name))!;
  await act(async () => { input.checked = !input.checked; input.click(); });
}

test("Print Together searches, enforces the color limit, groups selected STLs and opens a freshly mapped plate", async () => {
  const { PrintSheet } = await import("../src/PrintSheet");
  const made = {...stl,id:"made",title:"Combined projects",current:{model:"current/plate.3mf",renders:[]}};
  const projects = [stl,bracket,foot,{...bracket,id:"draft",title:"Not finished",current:{...stl.current,draft:{}}}];
  const writes: unknown[] = [], applied: Project[] = [], estimates: unknown[] = [];
  await withDesktop((method,params) => {
    if (method === "objects.makePlate") { writes.push(params); return {object:made}; }
    if (method === "objects.filaments") return {filaments:[dock]};
    if (method === "objects.colourMapping") return params.id === made.id
      ? {trays:[dock],filaments:[{name:"Combined base",index:1,slot:0}],modelVersion:"new"}
      : {trays:[],filaments:[]};
    if (method === "objects.estimate") { estimates.push(params.id); return {destinationId:"h3c"}; }
    return {object:params.id === made.id ? made : stl};
  }, async (page,show) => {
    await show(createElement(PrintSheet,{project:stl,projects,printers:[livePrinter],apply:p=>applied.push(p),onClose(){}}));
    await press(page,"Print Together…");
    assert.ok(desktopButton(page,"Create Plate").disabled);
    assert.doesNotMatch(page.textContent!, /Not finished/);
    await fillInput(page,'input[type="search"]',"brack");
    assert.doesNotMatch(page.textContent!, /Foot/);
    await togglePart(page,"Bracket");
    await fillInput(page,'input[type="search"]',"");
    await togglePart(page,"Foot");
    assert.match(page.textContent!,/supports up to 2 colors/);
    assert.ok(desktopButton(page,"Create Plate").disabled);
    await press(page,"One shared spool");
    assert.match(page.textContent!,/3 selected · 1 color/);
    await press(page,"A spool per project");
    const color = 'select[aria-label="Color for Foot"]';
    await chooseOption(page,color,"b");
    assert.equal(desktopButton(page,"Create Plate").disabled,false);
    await chooseOption(page,color,"own");
    assert.ok(desktopButton(page,"Create Plate").disabled);
    await chooseOption(page,color,"p");
    await press(page,"Create Plate");
    assert.deepEqual(writes,[{destinationId:"h3c",items:[
      {id:"p",updatedAtMs:1,filament:1},{id:"b",updatedAtMs:2,filament:2},{id:"f",updatedAtMs:3,filament:1}
    ]}]);
    assert.deepEqual(applied,[made]);
    assert.match(page.textContent!, /Combined projects/);
    assert.match(page.textContent!, /Combined base.*Dock 1 · 0.4 mm · Standard flow/);
    assert.doesNotMatch(page.textContent!, /Loaded filament/);
    assert.deepEqual(estimates,[]);
    await sliceNow(page);
    assert.deepEqual(estimates,["made"]);
  });
});

test("an uncertain plate reply locks creation and sends one shared spool only once", async () => {
  const { PrintSheet } = await import("../src/PrintSheet");
  const writes: unknown[] = [];
  await withDesktop((method,params) => {
    if (method === "objects.makePlate") { writes.push(params); throw new Error("lost"); }
    return {filaments:[],trays:[]};
  }, async (page,show) => {
    await show(createElement(PrintSheet,{project:stl,projects:[stl,foot],printers:[livePrinter],apply(){},onClose(){}}));
    await press(page,"Print Together…");
    await togglePart(page,"Foot");
    await press(page,"One shared spool");
    await press(page,"Create Plate");
    assert.match(page.textContent!,/Check your projects/);
    assert.ok(desktopButton(page,"Create Plate").disabled);
    assert.deepEqual(writes,[{destinationId:"h3c",items:[{id:"p",updatedAtMs:1,filament:1},{id:"f",updatedAtMs:3,filament:1}]}]);
  });
});

test("offline defaults and pinned aliases stay offline with no reads until an explicit printer switch", async () => {
  const { PrintSheet } = await import("../src/PrintSheet");
  const calls: string[] = [];
  const printers = [offlinePrinter, livePrinter];
  const saved = {...stl,printerDestinationId:"old"};
  await withDesktop((method,params) => {
    calls.push(method);
    if (method === "objects.selectPrinter") {
      assert.deepEqual(params,{id:stl.id,destinationId:"h3c"});
      return {object:stl};
    }
    if (method === "objects.filaments") return {filaments:[dock]};
    if (method === "objects.colourMapping") return {trays:[],filaments:[]};
    if (method === "objects.estimate") return {destinationId:"h3c",warnings:["Fresh preview"]};
    return {object:stl};
  }, async (page,show) => {
    for (const [printerDestinationId,defaultDestinationId] of [[undefined,"p1s"],["old","h3c"]]) {
      await show(createElement(PrintSheet,{project:{...saved,printerDestinationId},projects:[stl,foot],printers,defaultDestinationId,apply(){},onClose(){}}));
      assert.match(page.textContent!,/P1S is offline. Choose another printer or wait for it to reconnect\./);
      assert.doesNotMatch(page.textContent!,/Print Together/);
      assert.ok(desktopButton(page,"Slice to Print").disabled);
      assert.equal(calls.length,0);
    }
    await chooseOption(page,"select","h3c");
    assert.equal(calls[0],"objects.selectPrinter");
    assert.match(page.textContent!,/Dock 1/);
    await sliceNow(page);
    assert.match(page.textContent!,/Fresh preview/);
    assert.doesNotMatch(page.textContent!,/P1S is offline/);
  });
});

test("a reconnected catalog default loads inventory without pinning a project", async () => {
  const { PrintSheet } = await import("../src/PrintSheet");
  const saved = {...stl,printerDestinationId:undefined};
  const calls: string[] = [];
  await withDesktop(method => {
    calls.push(method);
    if (method === "objects.get") return {object:saved};
    if (method === "objects.estimate") return {destinationId:"p1s",warnings:["Reconnected preview"]};
    return {trays:[],filaments:[]};
  }, async (page,show) => {
    const sheet = (state:string) => createElement(PrintSheet,{project:saved,printers:[{...offlinePrinter,state},livePrinter],defaultDestinationId:"p1s",apply(){},onClose(){}});
    await show(sheet("offline"));
    assert.equal(calls.length,0);
    await show(sheet("ready"));
    await sliceNow(page);
    assert.match(page.textContent!,/Reconnected preview/);
    assert.doesNotMatch(page.textContent!,/Print Together/);
    assert.ok(!calls.includes("objects.selectPrinter"));
  });
});

test("a late P1S inventory error and mapping never replace the H3C dock selection, even after a project revision", async () => {
  const { PrintSheet } = await import("../src/PrintSheet");
  const oldFeed = pendingReply();
  const oldMapping = pendingReply();
  const oldRevision = pendingReply();
  const printers = [{...offlinePrinter,state:"ready"},livePrinter];
  let saved = {...stl,printerDestinationId:"p1s"};
  const profiles = [dock,{...dock,slot:1,suggested:false,label:"Dock 2 · 0.6 mm · High flow"}];
  const requests: unknown[] = [];
  await withDesktop((method,params) => {
    if (method === "objects.selectPrinter") saved = stl;
    if (method === "objects.filaments") return saved.printerDestinationId === "p1s"
      ? oldFeed.promise : saved.updatedAtMs === 1 ? oldRevision.promise : {filaments:profiles};
    if (method === "objects.colourMapping") return saved.printerDestinationId === "p1s" ? oldMapping.promise : {filaments:[],trays:[]};
    if (method === "objects.estimate") {
      requests.push(params.filament);
      return {destinationId:"h3c"};
    }
    return {object:saved};
  }, async (page,show) => {
    const sheet = () => createElement(PrintSheet,{project:saved,printers,apply(){},onClose(){}});
    await show(sheet());
    await chooseOption(page,"select","h3c");
    saved = {...stl,updatedAtMs:2};
    await show(sheet());
    assert.match(page.textContent!,/Dock 2 · 0.6 mm · High flow/);
    await act(async () => {
      oldFeed.reject(new Error("Late P1S error"));
      oldMapping.resolve({trays:[],filaments:[{index:1,name:"Old P1S part"}]});
      oldRevision.resolve({filaments:[{...dock,label:"Stale spool"}]});
    });
    assert.doesNotMatch(page.textContent!,/Late P1S error|Old P1S part|Stale spool/);
    await sliceNow(page);
    const option = [...page.querySelectorAll("option")].find(o => o.textContent?.includes("Dock 2"))!;
    await act(async () => {
      option.selected = true;
      option.closest("select")!.dispatchEvent(new window.Event("change",{bubbles:true}));
    });
    await sliceNow(page);
    assert.deepEqual(requests,profiles);
  });
});

test("a late failed estimate cannot overwrite a different printer’s successful preview", async () => {
  const { PrintSheet } = await import("../src/PrintSheet");
  const old = pendingReply();
  let saved = {...stl,printerDestinationId:"p1s"};
  const estimates: unknown[] = [];
  await withDesktop((method,params) => {
    if (method === "objects.selectPrinter") saved = stl;
    if (method === "objects.estimate") {
      estimates.push(params.destinationId);
      return params.destinationId === "p1s" ? old.promise : {destinationId:"h3c",warnings:["H3C preview"]};
    }
    if (method === "objects.colourMapping" || method === "objects.filaments") return {trays:[],filaments:[]};
    return {object:saved};
  }, async (page,show) => {
    await show(createElement(PrintSheet,{project:saved,printers:[{...offlinePrinter,state:"ready"},livePrinter],apply(){},onClose(){}}));
    await sliceNow(page);
    await chooseOption(page,"select","h3c");
    await sliceNow(page);
    await act(async () => { old.reject(new Error("Old preview failed")); });
    assert.deepEqual(estimates,["p1s","h3c"]);
    assert.match(page.textContent!,/H3C preview/);
    assert.doesNotMatch(page.textContent!,/Old preview failed/);
  });
});

test("Print Together keeps the starting project and stops at 64 selections", async () => {
  const { PrintSheet } = await import("../src/PrintSheet");
  const projects = Array.from({length:64}, (_,i) => ({...stl,id:"part-"+i,title:"Part "+i}));
  await withDesktop(() => ({filaments:[],trays:[]}), async (page,show) => {
    await show(createElement(PrintSheet,{project:stl,projects,printers:[livePrinter],apply(){},onClose(){}}));
    await press(page,"Print Together…");
    await press(page,"One shared spool");
    const inputs = page.querySelectorAll<HTMLInputElement>(".library-row input");
    assert.ok(inputs[0].disabled);
    for (let i=1; i<=63; i++) {
      await act(async () => { inputs[i].checked = true; inputs[i].click(); });
    }
    assert.ok(inputs[64].disabled);
    assert.match(page.textContent!, /64 selected · 1 color/);
    await togglePart(page, "Part 0");
    assert.equal(inputs[64].disabled,false);
  });
});

// #913:
const DEFAULT_PRINTER = 'select[aria-label="Default printer"]';
const readyP1S = {...offlinePrinter,state:"ready"};
const statusOnly = {id:"wall",name:"Wall",backend:"test",state:"ready",capabilities:{statusOnly:true}};
const chosen = (page: HTMLElement, selector: string) => page.querySelector<HTMLSelectElement>(selector)!.value;
/** Settings → Printers in the real window, with a project present. The companion keeps `state.defaultDestinationId`. */
async function withPrinterSettings(
  state: {defaultDestinationId?: string; destinations: object[]},
  answer: (method: string, params: Record<string, unknown>) => unknown,
  exercise: (page: HTMLElement) => Promise<void>,
  companion: Parameters<typeof withDesktop>[2] = {capabilities:{defaultPrinter:true}},
) {
  const { App } = await import("../src/App");
  await withDesktop((method,params) => {
    if (method === "objects.list") return {objects:[project]};
    if (method === "jobs.active") return {items:[]};
    if (method === "printers.mcps") return {packages:[]};
    if (method === "printers.route") return {route:null};
    return answer(method,params) ?? (method === "objects.printers" ? {...state} : assert.fail(method));
  }, async (page,show) => {
    await show(createElement(App));
    assert.match(page.textContent!,/Mount/);
    await openSettings(page);
    await exercise(page);
  }, companion);
}
const openSettings = (page: HTMLElement) => act(async () => {
  [...page.querySelectorAll("button")].find(b => b.textContent?.includes("Printers"))!.click();
});

test("#913: Settings → Printers saves a default printer with projects present, offline ones too, and shows it saved", async () => {
  const state = {defaultDestinationId:"h3c",destinations:[livePrinter,offlinePrinter,statusOnly]};
  const reply = pendingReply();
  const writes: unknown[] = [];
  await withPrinterSettings(state,(method,params) => {
    if (method === "printers.setDefault") { writes.push(params); return reply.promise; }
  }, async page => {
    assert.equal(chosen(page,DEFAULT_PRINTER),"h3c");
    const option = (id: string) => page.querySelector(`${DEFAULT_PRINTER} option[value="${id}"]`)!;
    assert.match(option("p1s").textContent!,/P1S · offline/);
    assert.equal(option("p1s").hasAttribute("disabled"),false);
    assert.ok(option("wall").hasAttribute("disabled"),"a printer that only reports its status can't print");
    await chooseOption(page,DEFAULT_PRINTER,"p1s");
    assert.match(page.textContent!,/Saving…/);
    assert.doesNotMatch(page.textContent!,/Saved\./);
    assert.ok(page.querySelector<HTMLSelectElement>(DEFAULT_PRINTER)!.disabled);
    state.defaultDestinationId = "p1s";
    await act(async () => { reply.resolve({...state}); });
    assert.deepEqual(writes,[{destinationId:"p1s"}]);
    assert.match(page.textContent!,/Saved\. P1S is your default printer\./);
    assert.equal(page.querySelector<HTMLSelectElement>(DEFAULT_PRINTER)!.disabled,false);
    await act(async () => { [...page.querySelectorAll("button")].find((b) => b.textContent?.includes("Projects"))!.click(); });
    await openSettings(page);
    assert.equal(chosen(page,DEFAULT_PRINTER),"p1s","still saved when Printers opens again");
  });
});

test("#913: no default-printer control for a companion that can't save one, or without printers", async () => {
  const destinations = [livePrinter,offlinePrinter];
  for (const [printers,capabilities] of [[destinations,{}],[[],{defaultPrinter:true}]] as const)
    await withPrinterSettings({defaultDestinationId:"h3c",destinations:[...printers]},() => undefined, async page => {
      assert.match(page.textContent!,/Your printers/);
      assert.ok(!page.querySelector(DEFAULT_PRINTER));
    }, {capabilities});
});

test("#913: a refused default keeps the saved one and says why; an unconfirmed one shows none until a reload answers", async () => {
  const state = {defaultDestinationId:"h3c",destinations:[livePrinter,readyP1S]};
  let failure: unknown = {refused:true,message:"P1S is no longer set up."};
  let unreadable = false;
  let writes = 0;
  await withPrinterSettings(state,method => {
    if (method === "printers.setDefault") { writes++; throw failure; }
    if (method === "objects.printers" && unreadable) throw "The companion is not answering.";
  }, async page => {
    const locked = () => page.querySelector<HTMLSelectElement>(DEFAULT_PRINTER)!.disabled;
    await chooseOption(page,DEFAULT_PRINTER,"p1s");
    assert.match(page.textContent!,/P1S is no longer set up\./);
    assert.doesNotMatch(page.textContent!,/Reload Printers|Saved\./);
    assert.equal(chosen(page,DEFAULT_PRINTER),"h3c");
    assert.equal(locked(),false);

    failure = {refused:false,message:"timed out"};
    unreadable = true;
    await chooseOption(page,DEFAULT_PRINTER,"p1s");
    assert.match(page.textContent!,/couldn’t confirm the change/);
    assert.equal(chosen(page,DEFAULT_PRINTER),"");
    assert.ok(locked());
    await press(page,"Reload Printers");
    assert.match(page.textContent!,/The companion is not answering\./);
    assert.ok(locked(),"a failed reload settles nothing");
    unreadable = false;
    await press(page,"Reload Printers");
    assert.match(page.textContent!,/Your default printer didn’t change\. Choose it again\./);
    assert.equal(chosen(page,DEFAULT_PRINTER),"h3c");
    assert.equal(locked(),false);

    await chooseOption(page,DEFAULT_PRINTER,"p1s");
    state.defaultDestinationId = "old"; // it was saved after all, under the printer's other id
    await press(page,"Reload Printers");
    assert.match(page.textContent!,/Saved\. P1S is your default printer\./);
    assert.equal(chosen(page,DEFAULT_PRINTER),"p1s");
    assert.equal(writes,3,"nothing is ever sent again by itself");
  });
});

test("#913: a read or an answer from before the last choice never brings the old default back", async () => {
  const third = {...livePrinter,id:"a1",name:"A1"};
  const state = {defaultDestinationId:"h3c",destinations:[livePrinter,readyP1S,third]};
  const answers = [pendingReply(),pendingReply()];
  let held: ReturnType<typeof pendingReply> | undefined;
  let writes = 0;
  await withPrinterSettings(state,method => {
    if (method === "printers.setDefault") return answers[writes++].promise;
    if (method === "objects.printers" && held) return held.promise;
  }, async page => {
    const reopen = async () => {
      await act(async () => { [...page.querySelectorAll("button")].find((b) => b.textContent?.includes("Projects"))!.click(); });
      await openSettings(page);
    };
    await chooseOption(page,DEFAULT_PRINTER,"p1s");
    // Settings closed and opened again while the first choice is still being saved: its read is held, and a second choice goes out.
    const before = {...state};
    const late = held = pendingReply();
    await reopen();
    await chooseOption(page,DEFAULT_PRINTER,"a1");
    state.defaultDestinationId = "a1";
    await act(async () => { answers[1].resolve({...state}); });
    assert.match(page.textContent!,/Saved\. A1 is your default printer\./);
    await act(async () => { answers[0].resolve({...before,defaultDestinationId:"p1s"}); });
    assert.equal(chosen(page,DEFAULT_PRINTER),"a1","the first choice's late answer");
    const followUp = held = pendingReply();
    await act(async () => { late.resolve(before); });
    assert.equal(chosen(page,DEFAULT_PRINTER),"a1","the read that began before the choice");
    held = undefined;
    await act(async () => { followUp.resolve({...state}); });
    assert.equal(chosen(page,DEFAULT_PRINTER),"a1");
  });
});

test("#913: another device's default shows at once, even when a read is already under way", async () => {
  const state = {defaultDestinationId:"h3c",destinations:[livePrinter,readyP1S]};
  const changed = pendingReply();
  const pages: Promise<unknown>[] = [changed.promise];
  let held: ReturnType<typeof pendingReply> | undefined;
  await withPrinterSettings(state,method => {
    if (method === "objects.printers" && held) return held.promise;
  }, async page => {
    const before = {...state};
    const slow = held = pendingReply();
    await act(async () => { [...page.querySelectorAll("button")].find((b) => b.textContent?.includes("Projects"))!.click(); });
    await openSettings(page);
    state.defaultDestinationId = "p1s";
    await act(async () => {
      changed.resolve({next:1,events:[{type:"settings.changed",title:"",body:"",data:{keys:["defaultPrinter"]}}]});
    });
    held = undefined;
    await act(async () => { slow.resolve(before); });
    assert.equal(chosen(page,DEFAULT_PRINTER),"p1s");
    assert.doesNotMatch(page.textContent!,/Saved\./,"nothing was saved here");
  }, {capabilities:{defaultPrinter:true}, events:() => pages.shift() ?? new Promise(() => {})});
});

test("#913: Print names the printer its preview was sliced for, only to a companion that checks it", async () => {
  const { PrintSheet } = await import("../src/PrintSheet");
  const saved = {...stl,printerDestinationId:undefined};
  const slice = (destinationId: string, sha: string) => ({destinationId,sliceSha256:sha.repeat(64),
    preview:{sha256:sha.repeat(64),views:[{name:"top",label:destinationId + " from above",png:"",width:1,height:1}]}});
  for (const capabilities of [{defaultPrinter:true},{},undefined]) {
    const old = pendingReply();
    const sliced: unknown[] = [];
    const prints: Record<string, unknown>[] = [];
    await withDesktop((method,params) => {
      if (method === "objects.estimate") {
        sliced.push(params.destinationId);
        return params.destinationId === "p1s" ? old.promise : slice("h3c","b");
      }
      if (method === "objects.print") { prints.push(params); return {object:saved}; }
      if (method === "objects.get") return {object:saved};
      return {trays:[],filaments:[]};
    }, async (page,show) => {
      const sheet = (defaultDestinationId: string) => createElement(PrintSheet,{project:saved,printers:[readyP1S,livePrinter],
        defaultDestinationId,capabilities,apply(){},onClose(){}});
      // The project follows the default, saved under the printer's other id; it changes while the first printer slices.
      await show(sheet("old"));
      await sliceNow(page);
      await show(sheet("h3c"));
      await sliceNow(page);
      await act(async () => { old.resolve(slice("p1s","a")); });
      assert.deepEqual(sliced,["p1s","h3c"]);
      assert.ok(page.querySelector('img[alt="h3c from above"]'));
      assert.ok(!page.querySelector('img[alt="p1s from above"]'),"the old printer's late preview");
      await press(page,"Print on H3C");
      assert.equal(prints.length,1);
      assert.equal(prints[0].sliceSha256,"b".repeat(64));
      assert.equal(prints[0].expectedDestinationId,capabilities?.defaultPrinter ? "h3c" : undefined);
      assert.equal("expectedDestinationId" in prints[0],!!capabilities?.defaultPrinter);
    });
  }
});

// #912:
const amsPrinter = {...livePrinter,capabilities:{filaments:"ams"}};
const loadedSpool = (slot: number, destinationId = "h3c") => ({destinationId,slot,material:"PLA",name:`Spool ${slot + 1}`,
  colour:"#112233",filamentId:"F" + slot,label:`${slot < 4 ? "A" : "B"}${slot % 4 + 1}`,feed:slot < 4 ? "a" : "b"});
const spools = (from: number, to: number, destinationId?: string) =>
  Array.from({length:to - from},(_,i) => loadedSpool(from + i,destinationId));
const cannot = (list: ReturnType<typeof spools>) => list.map(f => ({...f,reason:`Slot ${f.slot + 1} can’t reach this nozzle.`}));
const spoolSelect = (page: HTMLElement) => [...page.querySelectorAll<HTMLSelectElement>("label.field select")]
  .find(s => s.closest("label")!.textContent!.startsWith("Loaded filament"));
/** A picker's spools as "usable" or "blocked" slot numbers, without its placeholder. */
const offered = (select: HTMLSelectElement) => {
  const rows = [...select.querySelectorAll("option")].filter(o => o.getAttribute("value"));
  const slots = (blocked: boolean) => rows.filter(o => o.hasAttribute("disabled") === blocked).map(o => Number(o.getAttribute("value")));
  return {usable:slots(false),blocked:slots(true)};
};
const range = (from: number, to: number) => Array.from({length:to - from},(_,i) => from + i);
const reasons = (page: HTMLElement) => [...page.querySelectorAll(".spool-notes li small")].map(e => e.textContent);
async function pickSpool(select: HTMLSelectElement, slot: number) {
  await act(async () => {
    select.querySelectorAll("option[selected]").forEach((o) => o.removeAttribute("selected"));
    select.querySelector<HTMLOptionElement>(`option[value="${slot}"]`)!.selected = true;
    select.dispatchEvent(new window.Event("change",{bubbles:true}));
  });
}
/** Print on `amsPrinter` for a one-colour STL; `reply` answers each inventory read, `sent` gets each slice's spool. */
async function withSpools(
  reply: () => unknown,
  exercise: (page: HTMLElement, sent: unknown[]) => Promise<void>,
  printer: object = amsPrinter,
) {
  const { PrintSheet } = await import("../src/PrintSheet");
  const sent: unknown[] = [];
  await withDesktop((method,params) => {
    if (method === "objects.filaments") return reply();
    if (method === "objects.colourMapping") return {trays:[],filaments:[]};
    if (method === "objects.estimate") { sent.push((params.filament as {slot?: number} | undefined)?.slot); return {destinationId:"h3c"}; }
    return {object:stl};
  }, async (page,show) => {
    await show(createElement(PrintSheet,{project:stl,projects:[stl,bracket],printers:[printer as typeof livePrinter],apply(){},onClose(){}}));
    await exercise(page,sent);
  });
}

test("#912: all nine usable spools are choices, and a reply without unavailable spools reads as before", async () => {
  for (const extra of [{},{unavailable:[]}])
    await withSpools(() => ({filaments:spools(0,9).map(f => ({...f,suggested:f.slot === 8})),...extra}), async (page,sent) => {
      assert.deepEqual(offered(spoolSelect(page)!),{usable:range(0,9),blocked:[]});
      assert.ok(!page.querySelector(".spool-notes"));
      assert.deepEqual(sent,[],"never auto-slices on open");
      await sliceNow(page);
      assert.deepEqual(sent,[8]);
    });
});

test("#912: four usable and five blocked spools all show, each blocked one with the server's reason and never chosen", async () => {
  const blocked = cannot(spools(4,9)).map(f => ({...f,suggested:true}));
  await withSpools(() => ({filaments:spools(0,4),unavailable:blocked}), async (page,sent) => {
    assert.deepEqual(offered(spoolSelect(page)!),{usable:range(0,4),blocked:range(4,9)});
    assert.deepEqual(reasons(page),blocked.map(f => f.reason));
    assert.match(page.textContent!,/B1 · Spool 5Slot 5 can’t reach this nozzle\./);
    assert.deepEqual(sent,[],"a blocked spool's suggestion chooses nothing");
    assert.ok(desktopButton(page,"Slice to Print").disabled);
    await pickSpool(spoolSelect(page)!,2);
    assert.deepEqual(sent,[],"picking a spool never auto-slices");
    await sliceNow(page);
    assert.deepEqual(sent,[2]);
    assert.equal(reasons(page).length,5);
  });
});

test("#912: with every spool blocked nothing is sent, and Read Again recovers with nothing stale chosen", async () => {
  // A printer that never said "ams" too: loaded spools nobody can use are not the same as none reported.
  for (const printer of [amsPrinter,{...livePrinter,capabilities:{filaments:"single",materialChoice:true}}]) {
    let reply: object = {filaments:[],unavailable:cannot(spools(0,9)),problem:"Load PLA on the left side first."};
    await withSpools(() => reply, async (page,sent) => {
      assert.match(page.textContent!,/Load PLA on the left side first\./);
      assert.doesNotMatch(page.textContent!,/No loaded spools were reported|What’s loaded|Check the loaded spool/);
      assert.deepEqual(offered(spoolSelect(page)!),{usable:[],blocked:range(0,9)});
      assert.equal(reasons(page).length,9);
      assert.deepEqual(sent,[]);
      assert.ok(desktopButton(page,"Slice to Print").disabled);

      reply = {filaments:[],unavailable:cannot(spools(0,9,"p1s"))};
      await press(page,"Read Again");
      assert.match(page.textContent!,/spool list changed\. Read the spools again/);
      assert.equal(reasons(page).length,0,"another printer's spools are never shown");
      reply = {filaments:[],unavailable:cannot(spools(0,9))};
      await press(page,"Read Again");
      assert.match(page.textContent!,/None of the loaded spools can be used for this print\./);
      reply = {filaments:spools(0,9)};
      await press(page,"Read Again");
      assert.deepEqual(offered(spoolSelect(page)!),{usable:range(0,9),blocked:[]});
      assert.ok(!page.querySelector(".spool-notes"));
      await pickSpool(spoolSelect(page)!,7);
      await sliceNow(page);
      assert.deepEqual(sent,[7]);
    }, printer);
  }
});

test("#912: a refresh or another printer clears the chosen spool and the last printer's blocked rows", async () => {
  const { PrintSheet } = await import("../src/PrintSheet");
  const other = {...readyP1S,capabilities:{filaments:"ams"}};
  const late = pendingReply();
  let saved: Project = stl;
  let reads = 0;
  const sent: unknown[] = [];
  await withDesktop((method,params) => {
    if (method === "objects.selectPrinter") saved = {...stl,printerDestinationId:params.destinationId as string};
    if (method === "objects.filaments") {
      if (saved.printerDestinationId === "p1s") return {filaments:[loadedSpool(1,"p1s")],unavailable:cannot([loadedSpool(0,"p1s")])};
      if (++reads === 3) return late.promise;
      // First 4 + 5; read again, the person's slot 2 is blocked as well.
      return reads === 1 ? {filaments:spools(0,4),unavailable:cannot(spools(4,9))}
        : {filaments:spools(3,4),unavailable:cannot([...spools(0,3),...spools(4,9)])};
    }
    if (method === "objects.colourMapping") return {trays:[],filaments:[]};
    if (method === "objects.estimate") { sent.push((params.filament as {slot: number}).slot); return {destinationId:params.destinationId}; }
    return {object:saved};
  }, async (page,show) => {
    await show(createElement(PrintSheet,{project:stl,projects:[stl,bracket],printers:[amsPrinter,other],apply(){},onClose(){}}));
    await pickSpool(spoolSelect(page)!,2);
    await sliceNow(page);
    assert.deepEqual(sent,[2]);
    await press(page,"Read Again");
    assert.equal(spoolSelect(page)!.value,"");
    assert.deepEqual(offered(spoolSelect(page)!),{usable:[3],blocked:[0,1,2,4,5,6,7,8]});
    assert.deepEqual(sent,[2],"nothing slices until a usable spool is chosen again");
    assert.ok(desktopButton(page,"Slice to Print").disabled);

    await press(page,"Read Again");
    await chooseOption(page,"select","p1s");
    assert.deepEqual(offered(spoolSelect(page)!),{usable:[1],blocked:[0]});
    await act(async () => { late.resolve({filaments:[],unavailable:cannot(spools(0,9)),problem:"H3C’s old problem"}); });
    assert.deepEqual(reasons(page),["Slot 1 can’t reach this nozzle."]);
    assert.doesNotMatch(page.textContent!,/old problem/);
  });
});

test("#912: a multi-colour model shows blocked spools once, never fills a part with one, and holds Print until each part has a usable spool", async () => {
  const { PrintSheet } = await import("../src/PrintSheet");
  const parts = {...stl,current:{model:"current/model.3mf",renders:[]}};
  const colours = [{index:1,name:"Base",slot:0},{index:2,name:"Letters",slot:6}];
  let reply: object = {modelVersion:"v",filaments:colours.map(({slot: _slot,...part}) => part),trays:[],
    unavailable:cannot(spools(0,9)),problem:"No loaded spool suits these colours."};
  const sent: unknown[] = [];
  await withDesktop((method,params) => {
    if (method === "objects.colourMapping") return reply;
    if (method === "objects.estimate") { sent.push((params.filaments as {slot: number}[]).map(f => f.slot)); return {destinationId:"h3c"}; }
    return {object:parts};
  }, async (page,show) => {
    const part = (name: string) => page.querySelector<HTMLSelectElement>(`select[aria-label="Spool for ${name}"]`)!;
    await show(createElement(PrintSheet,{project:parts,projects:[parts,bracket],printers:[amsPrinter],apply(){},onClose(){}}));
    assert.match(page.textContent!,/No loaded spool suits these colours\./);
    assert.deepEqual(offered(part("Base")),{usable:[],blocked:range(0,9)});
    assert.equal(reasons(page).length,9,"once, not once per part");
    assert.deepEqual(sent,[]);
    assert.ok(desktopButton(page,"Slice to Print").disabled);

    reply = {modelVersion:"v",filaments:colours,trays:spools(0,4),unavailable:cannot(spools(4,9))};
    await press(page,"Read Again");
    assert.doesNotMatch(page.textContent!,/No loaded spool suits/);
    assert.equal(part("Base").value,"0");
    assert.equal(part("Letters").value,"","a proposal for a blocked spool is left to the person");
    assert.deepEqual(sent,[]);
    assert.ok(desktopButton(page,"Slice to Print").disabled);
    await pickSpool(part("Letters"),3);
    await sliceNow(page);
    assert.deepEqual(sent,[[0,3]]);

    reply = {modelVersion:"v",filaments:colours,trays:spools(0,9).map(f => ({...f,feed:"one"}))};
    await press(page,"Read Again");
    assert.deepEqual(offered(part("Letters")),{usable:range(0,9),blocked:[]});
    assert.equal(part("Letters").value,"6","recovered: the proposal stands and the old choice is gone");
    await sliceNow(page);
    assert.deepEqual(sent,[[0,3],[0,6]]);
  });
});

test("#912: a 3MF with no colours to map waits while the server says nothing loaded suits it", async () => {
  const { PrintSheet } = await import("../src/PrintSheet");
  const plate = {...stl,current:{model:"current/plate.3mf",renders:[]}};
  let reply: object = {filaments:[],trays:[],unavailable:cannot(spools(0,2)),problem:"The plate needs PETG."};
  let slices = 0;
  await withDesktop(method => {
    if (method === "objects.colourMapping") return reply;
    if (method === "objects.estimate") { slices++; return {destinationId:"h3c"}; }
    return {object:plate};
  }, async (page,show) => {
    await show(createElement(PrintSheet,{project:plate,printers:[amsPrinter],apply(){},onClose(){}}));
    assert.match(page.textContent!,/The plate needs PETG\./);
    assert.equal(reasons(page).length,2);
    assert.ok(desktopButton(page,"Slice to Print").disabled);
    assert.equal(slices,0);
    reply = {filaments:[],trays:[],unavailable:cannot(spools(0,2))};
    await press(page,"Read Again");
    assert.equal(desktopButton(page,"Slice to Print").disabled,false);
    await sliceNow(page);
    assert.equal(slices,1);
    assert.equal(reasons(page).length,2);
  });
});

const twoColour = {...stl,current:{model:"current/model.3mf",renders:[]}};
test("#912: a blocked spool the printer knows nothing about shows its place and reason, and nothing made up", async () => {
  // All a spool sensor may give: every other field is absent.
  const bare = {slot:32,label:"AMS-3H 5",feed:"ams",destinationId:"h3c",reason:"Set this spool’s material on the printer."};
  const partial = {...bare,slot:33,label:"AMS-3H 6",material:"PETG",colour:"#F5A3C7"};
  const named = {...partial,slot:34,label:"AMS-3H 7",name:"Pink PETG",filamentId:"GFG02"};
  const check = (page: HTMLElement, select: HTMLSelectElement) => {
    assert.deepEqual(offered(select),{usable:range(0,4),blocked:[32,33,34]});
    assert.deepEqual([...select.querySelectorAll("option[disabled]")].map(o => o.textContent),
      ["AMS-3H 5","AMS-3H 6 · PETG","AMS-3H 7 · Pink PETG"]);
    const rows = [...page.querySelectorAll(".spool-notes li")];
    assert.equal(rows[0].textContent,"AMS-3H 5" + bare.reason);
    assert.deepEqual(rows.map(row => !!row.querySelector(".swatch")),[false,true,true],"no colour is ever guessed");
    assert.doesNotMatch(page.textContent!,/undefined|null|Unknown/i);
  };
  const unavailable = [bare,partial,named];
  await withSpools(() => ({filaments:spools(0,4),unavailable}), async (page,sent) => {
    check(page,spoolSelect(page)!);
    await pickSpool(spoolSelect(page)!,1);
    await sliceNow(page);
    assert.deepEqual(sent,[1]);
  });
  const { PrintSheet } = await import("../src/PrintSheet");
  await withDesktop(method => method === "objects.colourMapping"
    ? {modelVersion:"v",filaments:[{index:1,name:"Base"}],trays:spools(0,4),unavailable} : {object:twoColour},
  async (page,show) => {
    await show(createElement(PrintSheet,{project:twoColour,printers:[amsPrinter],apply(){},onClose(){}}));
    check(page,page.querySelector<HTMLSelectElement>('select[aria-label="Spool for Base"]')!);
  });
});

test("#912: a problem no choice can lift holds Print even after every part has a spool", async () => {
  const { PrintSheet } = await import("../src/PrintSheet");
  let problem: string | undefined = "No loaded spool can print Letters.";
  let slices = 0;
  await withDesktop(method => {
    if (method === "objects.colourMapping") return {modelVersion:"v",trays:spools(0,4),unavailable:cannot(spools(4,9)),problem,
      filaments:[{index:1,name:"Base",slot:0},{index:2,name:"Letters",verdict:"none"}]};
    if (method === "objects.estimate") { slices++; return {destinationId:"h3c"}; }
    return {object:twoColour};
  }, async (page,show) => {
    const letters = () => page.querySelector<HTMLSelectElement>('select[aria-label="Spool for Letters"]')!;
    await show(createElement(PrintSheet,{project:twoColour,printers:[amsPrinter],apply(){},onClose(){}}));
    await pickSpool(letters(),2);
    assert.equal(slices,0);
    assert.match(page.textContent!,/No loaded spool can print Letters\./);
    assert.ok(desktopButton(page,"Slice to Print").disabled);
    problem = undefined;
    await press(page,"Read Again");
    await pickSpool(letters(),2);
    await sliceNow(page);
    assert.equal(slices,1);
  });
});

// A printer whose external spool is loaded by hand. The companion says whether one print can use it beside the AMS.
const mixedFeedReplies = JSON.parse(readFileSync(new URL("../../../packages/contracts/fixtures/mixed-feeds.json", import.meta.url), "utf8"));
const HAND_NOTE = "External · Red PLA Basic\nLoad this spool by hand before you print.";
const loadingNotes = (page: HTMLElement) => [...page.querySelectorAll(".spool-loading")].map(e => e.textContent);

test("mixed feeds: spools from two feeds print together only when the companion says so, each sent back with its own loading note", async () => {
  const { PrintSheet } = await import("../src/PrintSheet");
  const { mixesFeeds } = await import("../src/domain.ts");
  const parts = {...stl,printerDestinationId:"p1s",current:{model:"current/model.3mf",renders:[]}};
  const digest = "a".repeat(64);
  const { mixedFeeds: _said, ...silent } = mixedFeedReplies.colours;
  for (const [reply,allowed] of [[mixedFeedReplies.colours,true],[silent,false],[{...silent,mixedFeeds:false},false]] as const) {
    assert.equal(mixesFeeds(reply,{1:0,2:254}),!allowed);
    const sent: Array<[string, Record<string, unknown>]> = [];
    await withDesktop((method,params) => {
      if (method === "objects.colourMapping") return reply;
      if (method === "objects.estimate" || method === "objects.print") sent.push([method,params]);
      if (method === "objects.estimate") return {destinationId:"p1s",sliceSha256:digest,
        preview:{sha256:digest,views:[{name:"top",label:"Top",png:"",width:1,height:1}]}};
      return {object:parts};
    }, async (page,show) => {
      await show(createElement(PrintSheet,{project:parts,printers:[{...readyP1S,capabilities:{filaments:"ams"}}],apply(){},onClose(){}}));
      assert.equal(/One print feeds from one source/.test(page.textContent!),!allowed);
      assert.equal(desktopButton(page,"Slice to Print").disabled,!allowed);
      assert.deepEqual(loadingNotes(page),[HAND_NOTE],"what to do by hand is said either way");
      assert.match(page.textContent!,/#FF0000 isn’t loaded\. Closest loaded/,"beside the printer MCP's own note");
      if (allowed) {
        await sliceNow(page);
        await press(page,`Print on ${readyP1S.name}`);
        assert.deepEqual(sent.map(([method]) => method),["objects.estimate","objects.print"]);
        for (const [,params] of sent) {
          const spools = params.filaments as Record<string, unknown>[];
          assert.deepEqual(spools,[silent.trays[0],silent.trays[2]],"as the companion listed them");
          assert.deepEqual(spools.map(spool => spool.manualFeedNote),[undefined,"Load this spool by hand before you print."]);
          assert.ok(!("manualFeedNote" in spools[0]),"no key for a spool that is only loaded");
        }
        return;
      }
      assert.deepEqual(sent,[]);
      // One feed for every part prints as before.
      await pickSpool(page.querySelector<HTMLSelectElement>('select[aria-label="Spool for Letters"]')!,1);
      await sliceNow(page);
      assert.equal(sent.length,1);
      assert.doesNotMatch(page.textContent!,/One print feeds from one source/);
      assert.deepEqual(loadingNotes(page),[],"nothing chosen needs loading by hand");
      // Both parts on the external spool: one spool to load, said once.
      await pickSpool(page.querySelector<HTMLSelectElement>('select[aria-label="Spool for Letters"]')!,254);
      await pickSpool(page.querySelector<HTMLSelectElement>('select[aria-label="Spool for Base"]')!,254);
      assert.deepEqual(loadingNotes(page),[HAND_NOTE]);
    });
  }
});

test("a one-colour model says how to load the chosen spool beside Print, and sends that note back with it", async () => {
  const { PrintSheet } = await import("../src/PrintSheet");
  const single = {...stl,printerDestinationId:"p1s"};
  const [black,external] = mixedFeedReplies.spools.filaments;
  // Another spool's note says nothing here.
  const list = [black,external];
  const sent: Record<string, unknown>[] = [];
  await withDesktop((method,params) => {
    if (method === "objects.filaments") return {filaments:list};
    if (method === "objects.colourMapping") return {trays:[],filaments:[]};
    if (method === "objects.estimate") { sent.push(params.filament as Record<string, unknown>); return {destinationId:"p1s"}; }
    return {object:single};
  }, async (page,show) => {
    await show(createElement(PrintSheet,{project:single,printers:[{...readyP1S,capabilities:{filaments:"ams"}}],apply(){},onClose(){}}));
    await sliceNow(page);
    assert.match(page.textContent!,/Black PLA is feeding the printer now\./);
    assert.deepEqual(loadingNotes(page),[]);
    await pickSpool(spoolSelect(page)!,254);
    assert.deepEqual(loadingNotes(page),[HAND_NOTE],"at once, before the preview");
    await sliceNow(page);
    assert.deepEqual(sent,[black,external]);
    assert.ok(!("manualFeedNote" in sent[0]));
    const note = page.querySelector(".spool-loading")!;
    assert.ok(note.nextElementSibling!.classList.contains("dialog-actions"),"right above Print");
    await pickSpool(spoolSelect(page)!,0);
    assert.deepEqual(loadingNotes(page),[]);
  });
});

test("the one proposed spool goes back with its loading note, and a reread that changes the note invalidates the slice", async () => {
  const { PrintSheet } = await import("../src/PrintSheet");
  const single = {...stl,printerDestinationId:"p1s"};
  const digest = "b".repeat(64);
  // Words go back as they came. The blocked spool is only here for Read Again.
  let note: string | undefined = " Feed it until it stops.\nThen close the lid. ";
  const listed = () => ({...mixedFeedReplies.spools.filaments[1],suggested:true,...(note ? {manualFeedNote:note} : {manualFeedNote:undefined})});
  const sent: Array<[string, Record<string, unknown>]> = [];
  await withDesktop((method,params) => {
    if (method === "objects.filaments") return JSON.parse(JSON.stringify({filaments:[listed()],unavailable:cannot(spools(4,5)).map(s => ({...s,destinationId:"p1s"}))}));
    if (method === "objects.colourMapping") return {trays:[],filaments:[]};
    if (method === "objects.estimate" || method === "objects.print") sent.push([method,params.filament as Record<string, unknown>]);
    if (method === "objects.estimate") return {destinationId:"p1s",sliceSha256:digest,
      preview:{sha256:digest,views:[{name:"top",label:"Top",png:"",width:1,height:1}]}};
    return {object:single};
  }, async (page,show) => {
    await show(createElement(PrintSheet,{project:single,printers:[{...readyP1S,capabilities:{filaments:"ams"}}],apply(){},onClose(){}}));
    await sliceNow(page);
    assert.deepEqual(sent.map(([method,spool]) => [method,spool.manualFeedNote]),[["objects.estimate",note]]);
    for (const next of ["Load it into the right nozzle.",undefined]) {
      note = next;
      await press(page,"Read Again");
      assert.equal(desktopButton(page,"Slice to Print").disabled,false,"the slice on screen was made for other words");
      await sliceNow(page);
      assert.equal(sent.at(-1)![1].manualFeedNote,next);
      assert.equal("manualFeedNote" in sent.at(-1)![1],next !== undefined);
      assert.equal(loadingNotes(page).length,next ? 1 : 0);
    }
    assert.equal(sent.length,3);
    note = "Load it into the right nozzle.";
    await press(page,"Read Again");
    await sliceNow(page);
    await act(async () => { desktopButton(page,`Print on ${readyP1S.name}`).click(); });
    assert.deepEqual(sent.slice(-2).map(([method,spool]) => [method,spool.manualFeedNote]),[["objects.estimate",note],["objects.print",note]]);
  });
});

// The same plate of the same file can be another design (Forester phone holder, Dec 23): every reply here has the same
// path, plate, times and slice bytes, so only the design tells them apart.
const slicedDigest = "d".repeat(64);
const designSlice = (designId?: string) => ({destinationId:"h3c",sliceSha256:slicedDigest,...(designId ? {designId} : {}),
  preview:{sha256:slicedDigest,views:[{name:"top",label:"Top",png:"",width:1,height:1}]}});
const ofDesign = (designId?: string) => ({...stl,current:{...stl.current,...(designId ? {designId} : {})}}) as Project;
async function designSheet(
  first: string | undefined, slicedAs: () => string | undefined,
  exercise: (sheet: {page: HTMLElement; sent: [string, Record<string, unknown>][]; become: (designId?: string, shown?: boolean) => Promise<void>}) => Promise<void>,
) {
  const { PrintSheet } = await import("../src/PrintSheet");
  let now = ofDesign(first);
  const sent: [string, Record<string, unknown>][] = [];
  await withDesktop((method,params) => {
    if (method === "objects.get") return {object:now};
    sent.push([method,params]);
    if (method === "objects.filaments") return {filaments:spools(0,3).map(f => ({...f,suggested:f.slot === 0}))};
    if (method === "objects.colourMapping") return {trays:[],filaments:[]};
    if (method === "objects.estimate") return designSlice(slicedAs());
    return {object:now};
  }, async (page,show) => {
    const printers = [{...amsPrinter,capabilities:{...amsPrinter.capabilities,quality:true}}];
    const sheet = () => createElement(PrintSheet,{project:now,printers,apply(){},onClose(){}});
    await show(sheet());
    await exercise({page,sent,become: async (designId,shown = true) => { now = ofDesign(designId); if (shown) await show(sheet()); }});
  });
}
const methodsOf = (sent: [string, unknown][]) => sent.map(([method]) => method);

test("another design of the same plate and slice never prints from the last design's preview, and the choices stay", async () => {
  let slicedAs = "one";
  await designSheet("one",() => slicedAs,async ({page,sent,become}) => {
    const quality = [...page.querySelectorAll<HTMLSelectElement>("label.field select")].find(s => s.closest("label")!.textContent!.startsWith("Quality"))!;
    await act(async () => {
      quality.querySelector<HTMLOptionElement>('option[value="fine"]')!.selected = true;
      quality.dispatchEvent(new window.Event("change",{bubbles:true}));
    });
    await sliceNow(page);
    assert.ok(!desktopButton(page,"Print on H3C").disabled);
    slicedAs = "two";
    await become("two");
    assert.ok(desktopButton(page,"Slice to Print").disabled);
    assert.match(page.textContent!,/The plate or model changed on another device\./);
    slicedAs = "one";
    await become("one");
    await sliceNow(page);
    assert.doesNotMatch(page.textContent!,/changed on another device/);
    assert.equal(quality.value,"fine");
    await press(page,"Print on H3C");
    const [method,print] = sent.at(-1)!;
    assert.equal(method,"objects.print");
    assert.equal(print.designId,"one");
    assert.equal(print.sliceSha256,slicedDigest);
    assert.equal(print.quality,"fine");
    assert.equal(sent.filter(([m]) => m === "objects.print").length,1);
    assert.ok(sent.every(([m,params]) => m !== "objects.estimate" || !("designId" in params)));
  });
});

test("a design the sheet hasn't heard of yet stops Print at the last check", async () => {
  await designSheet("one",() => "one",async ({page,sent,become}) => {
    await sliceNow(page);
    await become("two",false);
    await press(page,"Print on H3C");
    assert.ok(!methodsOf(sent).includes("objects.print"));
    assert.match(page.textContent!,/The model changed\. Reopen Print and review it\./);
  });
});

test("naming the design the sheet already shows reads and slices nothing again, and keeps the chosen spool", async () => {
  await designSheet(undefined,() => "one",async ({page,sent,become}) => {
    await pickSpool(spoolSelect(page)!,2);
    await sliceNow(page);
    const before = methodsOf(sent);
    await become("one");
    assert.deepEqual(methodsOf(sent),before);
    assert.equal(spoolSelect(page)!.value,"2");
    await press(page,"Print on H3C");
    assert.equal(sent.at(-1)![1].designId,"one");
    // From here it is the sheet's design, so the next one is another.
    await become("two");
    assert.ok(desktopButton(page,"Slice to Print").disabled);
  });
});

test("a slice from a different design cannot be printed, even if the model and slice bytes match", async () => {
  await designSheet("one",() => "two", async ({page, sent}) => {
    await sliceNow(page);
    assert.match(page.textContent!, /The model changed/);
    assert.ok(!methodsOf(sent).includes("objects.print"));
  });
  await designSheet(undefined,() => "one", async ({page, sent, become}) => {
    await sliceNow(page);
    await become("two");
    assert.ok(desktopButton(page,"Slice to Print").disabled);
    assert.ok(!methodsOf(sent).includes("objects.print"));
  });
});

test("Print sends back the design its preview was sliced from, as it came", async () => {
  // Older companions may omit the identifier from either response.
  for (const [shown,slicedAs] of [["one","one"],[undefined,"one"],["one",undefined],[undefined,undefined]] as const)
    await designSheet(shown,() => slicedAs,async ({page,sent}) => {
      await sliceNow(page);
      await press(page,"Print on H3C");
      const [method,print] = sent.at(-1)!;
      assert.equal(method,"objects.print");
      assert.equal(print.designId,slicedAs);
      assert.equal("designId" in print,slicedAs !== undefined);
    });
});

test("a design the companion stops naming is still the sheet's: a slice of another one, byte for byte the same, is never printed", async () => {
  let slicedAs = "one";
  await designSheet("one",() => slicedAs,async ({page,sent,become}) => {
    await sliceNow(page);
    await become(undefined);
    assert.ok(!desktopButton(page,"Print on H3C").disabled,"no other design was named");
    slicedAs = "two";
    await press(page,"Slice again");
    assert.equal(methodsOf(sent).filter(m => m === "objects.estimate").length,2);
    assert.match(page.textContent!,/The model changed\. Reopen Print and review it\./);
    slicedAs = "one";
    await sliceNow(page);
    await press(page,"Print on H3C");
    assert.equal(sent.at(-1)![0],"objects.print");
    assert.equal(sent.at(-1)![1].designId,"one");
    assert.equal(methodsOf(sent).filter(m => m === "objects.print").length,1);
  });
});

test("a plate of another file chosen in the sheet prints that file's design, named only by its slice", async () => {
  const { PrintSheet } = await import("../src/PrintSheet");
  const plate = (file: number, selected: boolean) => ({id:`${file ? "b" : "a"}`.repeat(64) + ":1",fileIndex:file,plateIndex:1,name:`Part ${file + 1}`,
    fileName:`${file}.3mf`,selected,sliced:false,status:"not-printed"});
  const on = (file: number) => ({...stl,kind:"published",plates:[plate(0,file === 0),plate(1,file === 1)],
    current:{model:`original/${file}.3mf`,renders:[],...(file ? {} : {designId:"one"})}}) as Project;
  let now = on(0);
  const prints: Record<string, unknown>[] = [];
  await withDesktop((method,params) => {
    if (method === "objects.selectPlate") now = on(params.fileIndex as number);
    if (method === "objects.colourMapping") return {trays:[],filaments:[]};
    if (method === "objects.estimate") return designSlice(now.plates![0].selected ? "one" : "two");
    if (method === "objects.print") prints.push(params);
    return {object:now};
  }, async (page,show) => {
    const sheet = (project: Project) => createElement(PrintSheet,{project,printers:[amsPrinter],apply(){},onClose(){}});
    await show(sheet(now));
    await sliceNow(page);
    const before = now;
    await chooseOption(page,"select",plate(1,true).id);
    // The page may draw once more before it hears of the choice: that is no return to the first file's design.
    await show(sheet(before));
    await show(sheet(now));
    await sliceNow(page);
    assert.doesNotMatch(page.textContent!,/changed on another device|The model changed/);
    await press(page,"Print on H3C");
    assert.equal(prints.length,1);
    assert.equal(prints[0].designId,"two");
    assert.equal(prints[0].expectedPlate,plate(1,true).id);
  });
});

// "I checked the printer" answers for one send, the one the companion names (`printCheckId`), whatever the project's state.
const checkId = (letter: string) => letter.repeat(64);
const checkBox = (page: HTMLElement) => page.querySelector<HTMLInputElement>('label.notice input[type="checkbox"]');
const tickCheck = (page: HTMLElement) => act(async () => { const box = checkBox(page)!; box.checked = !box.checked; box.click(); });
async function checkSheet(
  first: Partial<Project>,
  exercise: (sheet: {page: HTMLElement; sent: [string, Record<string, unknown>][]; become: (next: Partial<Project>) => Promise<void>;
    beforeRead: (hold: () => Promise<unknown>) => void; refreshed: (next: Partial<Project>) => void}) => Promise<void>,
) {
  const { PrintSheet } = await import("../src/PrintSheet");
  let now = {...stl,...first} as Project;
  let hold: () => Promise<unknown> = async () => {};
  const sent: [string, Record<string, unknown>][] = [];
  await withDesktop(async (method,params) => {
    if (method === "objects.get") { await hold(); return {object:now}; }
    sent.push([method,params]);
    if (method === "objects.filaments") return {filaments:spools(0,1).map(f => ({...f,suggested:true}))};
    if (method === "objects.colourMapping") return {trays:[],filaments:[]};
    if (method === "objects.estimate") return designSlice();
    return {object:now};
  }, async (page,show) => {
    const sheet = () => createElement(PrintSheet,{project:now,printers:[amsPrinter],apply(){},onClose(){}});
    await show(sheet());
    await sliceNow(page);
    await exercise({page,sent,become: async next => { now = {...stl,...next} as Project; await show(sheet()); },
      beforeRead: next => { hold = next; }, refreshed: next => { now = {...stl,...next} as Project; }});
  });
}

test("a named send in doubt is checked before Print in every state, and the tick is for that send alone", async () => {
  for (const state of ["ready","confirmed","printed","failed"])
    await checkSheet({state,printCheckId:checkId("a")},async ({page,sent,become}) => {
      assert.ok(desktopButton(page,"Print on H3C").disabled,`${state} waits for the check`);
      await tickCheck(page);
      assert.ok(!desktopButton(page,"Print on H3C").disabled);
      // Another send, then the first again: neither was checked.
      for (const next of ["b","a"]) {
        await become({state,printCheckId:checkId(next)});
        assert.equal(checkBox(page)!.checked,false);
        assert.ok(desktopButton(page,"Print on H3C").disabled);
      }
      await tickCheck(page);
      await press(page,"Print on H3C");
      const [method,print] = sent.at(-1)!;
      assert.equal(method,"objects.print");
      assert.equal(print.checked,true);
      assert.equal(print.printCheckId,checkId("a"));
      assert.ok(sent.every(([m,params]) => m === "objects.print" || !("printCheckId" in params)));
    });
  assert.ok(!plateEligible({...stl,printCheckId:checkId("a")} as Project),"Print Together never takes a project with a send in doubt");
});

test("Print sends the check that was on screen when it was pressed, never one read afterwards", async () => {
  await checkSheet({state:"confirmed",printCheckId:checkId("a")},async ({page,sent,beforeRead,refreshed}) => {
    await tickCheck(page);
    const reading = pendingReply();
    beforeRead(() => reading.promise);
    await press(page,"Print on H3C");
    refreshed({state:"confirmed",printCheckId:checkId("b")});
    await act(async () => { reading.resolve({}); });
    const prints = sent.filter(([m]) => m === "objects.print");
    assert.equal(prints.length,1);
    assert.equal(prints[0][1].checked,true);
    assert.equal(prints[0][1].printCheckId,checkId("a"));
  });
});

test("a companion that names no send is told only that it was checked, and nothing when there is no doubt", async () => {
  await checkSheet({print:{uncertain:true}},async ({page,sent}) => {
    assert.ok(desktopButton(page,"Print on H3C").disabled);
    await tickCheck(page);
    await press(page,"Print on H3C");
    assert.equal(sent.at(-1)![1].checked,true);
    assert.ok(!("printCheckId" in sent.at(-1)![1]));
  });
  await checkSheet({},async ({page,sent}) => {
    assert.equal(checkBox(page),null);
    await press(page,"Print on H3C");
    assert.equal(sent.at(-1)![0],"objects.print");
    assert.ok(!("checked" in sent.at(-1)![1]) && !("printCheckId" in sent.at(-1)![1]));
  });
});

test("explicit copies = 1 is sent on both estimate and print when the printer supports copies", () => {
  const choices = offeredChoices(
    { destinationId: "h3c", quality: "standard", strength: "standard", copies: 1, pauseBeforeLayers: [] },
    { capabilities: { copies: true }, sliced: false, savedCopies: false },
  );
  assert.equal(choices.copies, 1);
  assert.equal(estimateRequest("o1", choices).copies, 1);
  assert.equal(printRequest("o1", choices, "a".repeat(64)).copies, 1);
  // Even undefined or 0 copies normalizes to explicit 1 when printer offers copies.
  const normalized = offeredChoices(
    { destinationId: "h3c", quality: "standard", strength: "standard", copies: undefined, pauseBeforeLayers: [] },
    { capabilities: { copies: true }, sliced: false, savedCopies: false },
  );
  assert.equal(normalized.copies, 1);
  assert.equal(estimateRequest("o1", normalized).copies, 1);
  assert.equal(printRequest("o1", normalized, "a".repeat(64)).copies, 1);
});

test("multi-part 3D preview matches part.filament index first before name/colour and handles opaque/translucent/clear", () => {
  const filaments = [
    { index: 1, name: "Letters", colour: "#FF0000" },
    { index: 2, name: "Accent", colour: "#222222" },
    { index: 3, name: "Trim", colour: "#0000FF" },
  ];
  const parts = [
    // Explicit `filament: 2` MUST take priority even though name & colour match filament 1!
    { id: "p1", name: "Letters", colour: "#FF0000", filament: 2, mesh: "current/parts/p1.stl" },
    { id: "p2", name: "Trim", colour: "#0000FF", mesh: "current/parts/p2.stl" },
    { id: "p3", name: "Other", colour: "#FF0000", mesh: "current/parts/p3.stl" },
  ];
  assert.equal(matchPartFilamentIndex(parts[0]!, 0, filaments), 2);
  assert.equal(matchPartFilamentIndex(parts[1]!, 1, filaments), 3);
  assert.equal(matchPartFilamentIndex(parts[2]!, 2, filaments), 1);

  const tints = resolvePartTints(parts, filaments, {
    1: { colour: "#1188CC80", opacity: "translucent" },
    2: { colour: "#00000000", opacity: "clear" },
    3: { colour: "#22AA44", opacity: "opaque" },
  });
  assert.deepEqual(tints[0], { hex: "#DCE6F2", alpha: 0.32, opacity: "clear" });
  assert.deepEqual(tints[1], { hex: "#22AA44", alpha: 1, opacity: "opaque" });
  assert.deepEqual(tints[2], { hex: "#1188CC", alpha: 0.62, opacity: "translucent" });
  assert.deepEqual(stageTint("#00000000", "clear"), { hex: "#DCE6F2", alpha: 0.32, opacity: "clear" });
});

test("slotUpdateOutcome confirms applied/unchanged/absent and surfaces mismatch/unconfirmed messages as errors", () => {
  assert.deepEqual(slotUpdateOutcome({ result: { status: "applied" }, spools: { filaments: [] } }), { ok: true, text: "Slot updated." });
  assert.deepEqual(slotUpdateOutcome({ result: { status: "unchanged" }, spools: { filaments: [] } }), { ok: true, text: "Slot updated." });
  assert.deepEqual(slotUpdateOutcome({ spools: { filaments: [] } }), { ok: true, text: "Slot updated." });
  assert.deepEqual(slotUpdateOutcome({ result: { status: "applied" } }), { ok: true, text: "Slot updated. Refresh to verify the reported spools." });
  assert.deepEqual(
    slotUpdateOutcome({ result: { status: "mismatch", message: "Printer still reports PLA in dock 2." }, spools: { filaments: [] } }),
    { ok: false, text: "Printer still reports PLA in dock 2." },
  );
  assert.deepEqual(
    slotUpdateOutcome({ result: { status: "unconfirmed", message: "Printer did not confirm the slot write." } }),
    { ok: false, text: "Printer did not confirm the slot write." },
  );
  assert.equal(slotUpdateOutcome({ result: { status: "mismatch" } }).ok, false);
  assert.equal(slotUpdateOutcome({ result: { status: "unconfirmed" } }).ok, false);
});

test("choosing a spool photo leaves the shared request permits free until a file is selected", () => {
  const main = readFileSync(new URL("../src-tauri/src/main.rs", import.meta.url), "utf8");
  const command = main.split("async fn identify_filament_photo(")[1]!.split("#[tauri::command]")[0]!;
  const picker = command.search(/\.pick_file\(\)\s*\.await/);
  const permit = command.indexOf(".try_acquire()");
  assert.ok(picker >= 0 && picker < permit && permit < command.indexOf('request(&app, "filaments.identify"'));
});

test("applyObjectList merges incremental since snapshots, handles removals/reorders, and rejects mismatched bases", () => {
  const p1: Project = { ...project, id: "p1", title: "One", updatedAtMs: 10 };
  const p2: Project = { ...project, id: "p2", title: "Two", updatedAtMs: 20 };
  const full = applyObjectList({ objects: [p1, p2], snapshot: "snap-1" });
  assert.deepEqual(full, { snapshot: "snap-1", objects: [p1, p2] });

  // Unchanged delta (base matches snapshot, no changed objects, same order).
  const unchanged = applyObjectList({ objects: [], snapshot: "snap-1", base: "snap-1", order: ["p1", "p2"] }, full);
  assert.deepEqual(unchanged, { snapshot: "snap-1", objects: [p1, p2] });

  // Updated p2 + removed p1 + added p3 in new order.
  const p2Updated: Project = { ...p2, title: "Two v2", updatedAtMs: 30 };
  const p3: Project = { ...project, id: "p3", title: "Three", updatedAtMs: 35 };
  const delta = applyObjectList(
    { objects: [p2Updated, p3], snapshot: "snap-2", base: "snap-1", order: ["p3", "p2"] },
    full,
  );
  assert.deepEqual(delta, { snapshot: "snap-2", objects: [p3, p2Updated] });

  // Mismatched base or missing referenced ID forces a full reload (returns undefined).
  assert.equal(applyObjectList({ objects: [], snapshot: "snap-3", base: "stale", order: ["p3", "p2"] }, delta), undefined);
  assert.equal(applyObjectList({ objects: [], snapshot: "snap-3", base: "snap-2", order: ["p3", "missing"] }, delta), undefined);
});

test("useWorkspace sends since snapshot on incremental refresh and falls back on invalid-request", async () => {
  const { App } = await import("../src/App.tsx");
  const listCalls: unknown[] = [];
  let step = 0;
  await withDesktop((method, params) => {
    if (method === "objects.list") {
      listCalls.push(params);
      step++;
      if (step === 1) return { objects: [project], snapshot: "snap-1" };
      if (step === 2) return { objects: [{ ...project, title: "Mount v2", updatedAtMs: 99 }], snapshot: "snap-2", base: "snap-1", order: [project.id] };
      if (step === 3) throw new Error("invalid-request: expired snapshot");
      return { objects: [{ ...project, title: "Mount v3", updatedAtMs: 100 }], snapshot: "snap-3" };
    }
    if (method === "objects.printers") return { destinations: [] };
    if (method === "jobs.active") return { items: [] };
    return {};
  }, async (page, show) => {
    await show(createElement(App));
    assert.match(page.textContent!, /Mount/);
    await press(page, "Refresh");
    assert.match(page.textContent!, /Mount v2/);
    await press(page, "Refresh");
    assert.match(page.textContent!, /Mount v3/);
    assert.deepEqual(listCalls, [
      {},
      { since: "snap-1" },
      { since: "snap-2" },
      {},
    ]);
  });
});

test("polymerFamily aligns ABS-GF and ABS-CF to ABS-GF", () => {
  assert.equal(polymerFamily("ABS-GF"), "ABS-GF");
  assert.equal(polymerFamily("ABS-CF"), "ABS-GF");
  assert.equal(polymerFamily("ABS GF"), "ABS-GF");
  assert.equal(polymerFamily("PLA-GF"), "PLA-CF");
});

test("Stop printing modal stays open on failure, closes on success, and active printing filament uses Swatch", async () => {
  const cancellablePrinter = { ...livePrinter, capabilities: { ...livePrinter.capabilities, cancel: true } };
  const printing: Project = {
    ...project,
    state: "printing",
    printerDestinationId: cancellablePrinter.id,
    print: {
      destinationId: cancellablePrinter.id,
      live: {
        observedAt: "2026-01-01T00:00:00.000Z",
        state: "printing",
        problems: [],
        job: { progress: 40 },
        activeFilament: { name: "Blue PLA", material: "PLA", color: "#1188CC", slot: "AMS 1" },
      },
    },
  };
  let shouldFail = true;
  const changes = { queue: [], error: "", loaded: true, enqueue: async () => {}, discard: async () => {}, retry: async () => {} };
  await withDesktop(() => ({}), async (page, show) => {
    await show(createElement(ProjectView, {
      project: printing,
      printers: [cancellablePrinter],
      apply: () => {},
      mutate: async (method: string) => {
        if (method === "objects.cancelPrint") {
          if (shouldFail) throw new Error("Printer busy");
          return { object: { ...printing, state: "ready" } };
        }
        return {};
      },
      onBack: () => {},
      changes,
    }));
    // Print tab renders the active printing filament via <Swatch> (role="img").
    await press(page, "Print");
    assert.ok(page.querySelector('.live-spool .swatch[role="img"]'), "active filament uses Swatch");
    await press(page, "Stop…");
    assert.match(page.textContent!, /Stop printing\?/);
    await press(page, "Stop printing");
    assert.match(page.textContent!, /Stop printing\?/, "modal stays open when cancelPrint rejects");
    assert.match(page.textContent!, /Printer busy/);

    shouldFail = false;
    await press(page, "Stop printing");
    assert.doesNotMatch(page.textContent!, /Stop printing\?/, "modal closes once cancelPrint succeeds");
  });
});

test("ProjectSettings maps wire enum values to human labels", async () => {
  const changes = { queue: [], error: "", loaded: true, enqueue: async () => {}, discard: async () => {}, retry: async () => {} };
  await withDesktop(() => ({}), async (page, show) => {
    await show(createElement(ProjectView, {
      project,
      printers: [livePrinter],
      apply: () => {},
      mutate: async () => ({}),
      onBack: () => {},
      changes,
    }));
    await press(page, "Project settings");
    const options = [...page.querySelectorAll("dialog option")].map((o) => o.textContent);
    for (const expected of ["Not printed", "Printed", "Done", "Needs changes", "Archived", "Draft", "Standard", "Fine", "Strong", "Maximum"]) {
      assert.ok(options.includes(expected), `expected human option "${expected}" in ${JSON.stringify(options)}`);
    }
    assert.ok(!options.includes("not-printed"));
    assert.ok(!options.includes("needs-changes"));
    assert.ok(!options.includes("max"));
  });
});

test("Sidebar destinations open Projects, Printers, Materials and Settings cleanly", async () => {
  const { App } = await import("../src/App.tsx");
  await withDesktop((method) => {
    if (method === "objects.list") return { objects: [project] };
    if (method === "objects.printers") return { destinations: [livePrinter] };
    if (method === "jobs.active") return { items: [] };
    if (method === "printers.mcps") return { packages: [] };
    if (method === "printers.route") return { route: null };
    if (method === "filaments.list") return { spools: [] };
    return {};
  }, async (page, show) => {
    await show(createElement(App));
    await act(async () => { [...page.querySelectorAll("button")].find((b) => b.textContent?.includes("⚙ Settings"))!.click(); });
    const generalDialog = page.querySelector("dialog")!.textContent!;
    assert.match(generalDialog, /This computer/);
    assert.doesNotMatch(generalDialog, /Your printers/);
    await act(async () => { page.querySelector<HTMLButtonElement>('[aria-label="Close Settings"]')!.click(); });

    await act(async () => { [...page.querySelectorAll("button")].find((b) => b.textContent?.includes("Printers"))!.click(); });
    const printersMain = page.querySelector("main")!.textContent!;
    assert.match(printersMain, /Your printers/);
    assert.doesNotMatch(printersMain, /This computer/);

    await act(async () => { [...page.querySelectorAll("button")].find((b) => b.textContent?.includes("Materials"))!.click(); });
    const materialsMain = page.querySelector("main")!.textContent!;
    assert.match(materialsMain, /Materials/);
    assert.match(materialsMain, /Material Lab/);
  });
});

test("PrintSheet reuses verified cachedEstimate immediately without prompting Slice to Print or calling objects.estimate", async () => {
  const { PrintSheet } = await import("../src/PrintSheet.tsx");
  const saved = { ...project, printerDestinationId: "studio" };
  const printers = [{ id: "studio", name: "Studio", state: "ready", backend: "test", capabilities: { filaments: "ams", quality: true, strength: true } }];
  const digest = "b".repeat(64);
  const tray = { destinationId: "studio", filamentId: "GFA00", slot: 0, colour: "#1A1A1A", label: "A1", name: "Black PLA", material: "PLA", feed: "ams", suggested: true };
  let estimateCalls = 0;
  let cachedCalls = 0;
  let cachedHit: unknown = {
    destinationId: "studio",
    seconds: 1200,
    grams: 18.5,
    layers: 90,
    sliceSha256: digest,
    preview: { sha256: digest, views: [{ name: "top", label: "Top", png: "", width: 1, height: 1 }] },
  };
  await withDesktop((method) => {
    if (method === "objects.colourMapping") return { filaments: [], trays: [] };
    if (method === "objects.filaments") return { filaments: [tray] };
    if (method === "objects.cachedEstimate") {
      cachedCalls++;
      return { estimate: cachedHit };
    }
    if (method === "objects.estimate") {
      estimateCalls++;
      throw new Error("should not call objects.estimate on warm cache hit");
    }
    return { object: saved };
  }, async (page, show) => {
    await show(createElement(PrintSheet, { project: saved, printers, apply() {}, onClose() {} }));
    assert.equal(estimateCalls, 0);
    assert.ok(cachedCalls >= 1);
    const printBtn = [...page.querySelectorAll("button")].find((b) => b.textContent === "Print on Studio");
    assert.ok(printBtn && !printBtn.disabled, "warm cache hit should enable Print immediately");
    assert.equal([...page.querySelectorAll("button")].find((b) => b.textContent === "Slice to Print"), undefined);
  });

  // Cache miss on unsliced model: 0 objects.estimate calls and shows "Slice to Print".
  cachedHit = null;
  await withDesktop((method) => {
    if (method === "objects.colourMapping") return { filaments: [], trays: [] };
    if (method === "objects.filaments") return { filaments: [tray] };
    if (method === "objects.cachedEstimate") return { estimate: null };
    if (method === "objects.estimate") {
      estimateCalls++;
      throw new Error("must not auto-slice on cache miss");
    }
    return { object: saved };
  }, async (page, show) => {
    await show(createElement(PrintSheet, { project: saved, printers, apply() {}, onClose() {} }));
    assert.equal(estimateCalls, 0);
    const sliceBtn = [...page.querySelectorAll("button")].find((b) => b.textContent === "Slice to Print");
    assert.ok(sliceBtn && !sliceBtn.disabled);
  });
});

test("PrintSheet auto-checks already-sliced 3MF (plate.sliced === true) without prompting Slice to Print", async () => {
  const { PrintSheet } = await import("../src/PrintSheet.tsx");
  const digest = "c".repeat(64);
  const presliced = {
    ...project,
    printerDestinationId: "studio",
    current: { model: "current/model.3mf", renders: [] },
    plates: [{ id: `${digest}:0`, fileIndex: 0, plateIndex: 0, name: "Plate 1", fileName: "model.3mf", selected: true, sliced: true, status: "not-printed" as const }],
  };
  const printers = [{ id: "studio", name: "Studio", state: "ready", backend: "test", capabilities: { filaments: "ams" } }];
  const tray = { destinationId: "studio", filamentId: "GFA00", slot: 0, colour: "#1A1A1A", label: "A1", name: "Black PLA", material: "PLA", feed: "ams" };
  let inspectEstimateCalls = 0;
  await withDesktop((method) => {
    if (method === "objects.colourMapping") return { modelVersion: "v1", trays: [tray], filaments: [{ index: 1, name: "Body", colour: "#1A1A1A", slot: 0, verdict: "same-colour" }] };
    if (method === "objects.estimate") {
      inspectEstimateCalls++;
      return {
        destinationId: "studio",
        seconds: 900,
        grams: 12.0,
        layers: 60,
        sliceSha256: digest,
        preview: { sha256: digest, views: [{ name: "top", label: "Top", png: "", width: 1, height: 1 }] },
      };
    }
    return { object: presliced };
  }, async (page, show) => {
    await show(createElement(PrintSheet, { project: presliced, printers, apply() {}, onClose() {} }));
    assert.equal(inspectEstimateCalls, 1);
    const printBtn = [...page.querySelectorAll("button")].find((b) => b.textContent === "Print on Studio");
    assert.ok(printBtn && !printBtn.disabled, "already-sliced 3MF should be ready to Print immediately");
    assert.equal([...page.querySelectorAll("button")].find((b) => b.textContent === "Slice to Print"), undefined);
  });
});

test("PrintSheet joins an in-flight slice when objects.cachedEstimate returns status running", async () => {
  const { PrintSheet } = await import("../src/PrintSheet.tsx");
  const saved = { ...project, printerDestinationId: "studio" };
  const printers = [{ id: "studio", name: "Studio", state: "ready", backend: "test", capabilities: { filaments: "ams", quality: true, strength: true } }];
  const digest = "d".repeat(64);
  const tray = { destinationId: "studio", filamentId: "GFA00", slot: 0, colour: "#1A1A1A", label: "A1", name: "Black PLA", material: "PLA", feed: "ams", suggested: true };
  let joinedCalls = 0;
  await withDesktop((method) => {
    if (method === "objects.colourMapping") return { filaments: [], trays: [] };
    if (method === "objects.filaments") return { filaments: [tray] };
    if (method === "objects.cachedEstimate") return { status: "running", estimate: null };
    if (method === "objects.estimate") {
      joinedCalls++;
      return {
        destinationId: "studio",
        seconds: 1500,
        grams: 22.0,
        layers: 100,
        sliceSha256: digest,
        preview: { sha256: digest, views: [{ name: "top", label: "Top", png: "", width: 1, height: 1 }] },
      };
    }
    return { object: saved };
  }, async (page, show) => {
    await show(createElement(PrintSheet, { project: saved, printers, apply() {}, onClose() {} }));
    assert.equal(joinedCalls, 1);
    const printBtn = [...page.querySelectorAll("button")].find((b) => b.textContent === "Print on Studio");
    assert.ok(printBtn && !printBtn.disabled, "reopening mid-slice should join and enable Print when ready");
  });
});

test("gallery adds Inside entry and picturePath prefers studio hero when showcase is present", async () => {
  const { gallery, picturePath, still } = await import("../src/gallery.ts");
  const withShowcase = {
    ...project,
    picture: "pictures/part.png",
    current: {
      model: "current/model.stl",
      renders: ["current/renders/0-hero.png", "current/renders/exploded.png"],
      showcase: {
        partCount: 3,
        parts: [{ name: "Sun Gear", color: "#E0653B", material: "PLA", sizeMm: [24, 24, 8] }],
        estimatedGrams: 42.5,
        hardware: ["2x M3x8 screws"],
        mechanisms: ["rotary"],
        tagline: "Three-gear spinner.",
        howItWorks: ["Turn the ring."],
        highlight: { value: "3x", label: "gear ratio" },
        heroRender: "current/renders/0-hero.png",
        explodedRender: "current/renders/exploded.png",
      },
    },
  };
  assert.equal(picturePath(withShowcase), "renders/0-hero.png");
  const entries = gallery(withShowcase);
  assert.deepEqual(entries.map((e) => e.kind), ["part", "inside"]);
  const inside = entries[1]!;
  assert.equal(inside.label, "Inside");
  assert.deepEqual(inside.drawing, { picture: "renders/exploded.png" });
  assert.deepEqual(still(withShowcase, inside), { picture: "renders/exploded.png" });
});
