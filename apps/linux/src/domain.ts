import filamentFields from "./filament-fields.json";
import { twoTruthsLine } from "./designs";
import { drawnColour, filePath, picturePath } from "./gallery";
import type {
  ActiveFilament,
  Estimate,
  Field,
  Plate,
  PlateLayoutItem,
  SpareFilamentDraft, FilamentOpacity, FilamentPreset, FilamentSlicerSettings,
  Filament,
  PrintOptions,
  Project,
  Printer,
  PrinterCatalog,
  Question,
  RawQuestion,
  SetupOptions,
  ReconstructionAnswer,
  ReconstructionComponent,
  ReconstructionReview,
  ReconstructionSelection,
  Vec3,
  Pass,
  Ask,
  DesignChecks,
} from "./types";

export function activeSpoolText(spool?: ActiveFilament): string {
  if (!spool) return "";
  const named = spool.nameSource === "manual" || spool.nameSource === "rfid";
  return [spool.label ?? spool.slot, (named && spool.name) || spool.material].filter(Boolean).join(" · ");
}

/** Issue tickets before reads AND mutations. Late reads cannot roll the UI back. */
export class ReadOrder {
  private issued = 0;
  private accepted = 0;
  begin() {
    return ++this.issued;
  }
  invalidate() {
    this.accepted = ++this.issued;
  }
  accept(ticket: number) {
    if (ticket < this.accepted) return false;
    this.accepted = ticket;
    return true;
  }
}
export function freezePlate(project: Project) {
  return project.plates?.find((p) => p.selected)?.id;
}
export function guardPlate(project: Project, frozen: string | undefined) {
  if (freezePlate(project) !== frozen)
    throw new Error(
      "The selected plate changed on another device. Close Print and review the plate again.",
    );
  if (project.kind === "published" && !frozen)
    throw new Error("Choose a plate before printing.");
}
/** Two different designs. One the companion doesn't name is no other. */
export function otherDesign(a: string | undefined, b: string | undefined) {
  return a !== undefined && b !== undefined && a !== b;
}
/** Whether the page shows another design than `design`. One the companion doesn't name, now or then, is no change. */
export function designChanged(project: Project, design: string | undefined) {
  return otherDesign(project.current?.designId, design);
}
/**
 * Whether Home lists the starters. They follow the view, never the project count: on the Mac and iPad they once
 * showed only with no projects or nothing selected, and David asked where they went. The Projects view lists them
 * under the grid; a search or the In progress and Archive views show only projects.
 */
export function startersShown(view: { search: string; filter: string }) {
  return view.search.trim() === "" && view.filter === "all";
}

/** The project's picture: the object alone on the stage, never a photo of the room (`gallery.ts`). */
export function projectThumbnail(p: Project): string | undefined {
  const path = picturePath(p);
  return path ? filePath(p, path) : undefined;
}

/** What Needs Changes puts before the person's words, as on the iPhone, iPad, Android and Mac. */
export const AFTER_PRINTING = "After printing: ";

/**
 * "Did it fit?" on a project whose print the printer says finished, until it's answered here or with any status in
 * Project settings: the same condition as the other clients (`ProjectWords`, printed + monitor done).
 */
export function didItFitQuestion(p: Project): string | undefined {
  if (p.state !== "printed" || p.print?.monitor?.endState !== "done") return undefined;
  const status = p.settings?.status ?? p.outcome;
  if (status !== undefined && status !== "printed") return undefined;
  return p.kind === "published" ? "Did it come out right?" : "Did it fit?";
}

/** Sidebar groups describe what the person needs to do, not a second selection state. */
export function projectGroups(projects: Project[]) {
  const groups = ["Now", "Needs you", "Ready", "Printed", "Done", "Drafts"];
  const group = (p: Project) => {
    if (["printing", "touching-up", "sending"].includes(p.state)) return "Now";
    if (["needs-closeup", "failed"].includes(p.state)) return "Needs you";
    if (p.state === "ready") return "Ready";
    if (["printed", "sent"].includes(p.state)) return "Printed";
    if (p.state === "confirmed") return "Done";
    return "Drafts";
  };
  return groups
    .map((title) => ({
      title,
      projects: projects.filter((p) => !p.archived && group(p) === title),
    }))
    .filter((g) => g.projects.length > 0);
}

export function isMonitoring(printer: Printer | undefined) {
  return printer?.state === "monitoring" || printer?.capabilities?.statusOnly === true;
}

export function printerStatus(printer: Printer) {
  if (isMonitoring(printer) && (printer.state === "ready" || printer.state === "monitoring")) return "Monitoring";
  return printer.state ?? "Checking";
}

// Inventory, mapping and preview all require a listed, online print destination.
export function printDestination(printers: Printer[], id: string | undefined) {
  const printer = resolvedPrinter(printers, id);
  return isMonitoring(printer) || printer?.state === "offline" ? undefined : printer;
}

export function printerSummary(printers: Printer[], projects: Project[]) {
  const problems = printers.filter(
    (p) => p.state === "offline" || p.capabilities?.update != null,
  ).length;
  const printing = printers.filter((printer) =>
    projects.some(
      (p) =>
        p.state === "printing" &&
        p.print?.monitor?.phase !== "ended" &&
        (p.print?.destinationId ?? p.print?.destination?.id) === printer.id,
    ),
  );
  const ready = printers.filter((p) => p.state === "ready" && !isMonitoring(p)).length;
  return {
    problems,
    label: problems
      ? `Printers, ${problems} ${problems === 1 ? "needs" : "need"} attention`
      : "Printers",
    status:
      printing.length === 1
        ? // The listed name (the person's, else what the MCP calls it), as the Mac says it: `model` is a config code (#766).
          `${printing[0].name} printing`
        : printing.length > 1
          ? `${printing.length} printers printing`
          : `${ready} ${ready === 1 ? "printer" : "printers"} ready`,
  };
}

export function searchProject(p: Project, query: string) {
  return searchValues(p)
    .join(" ")
    .toLocaleLowerCase()
    .includes(query.trim().toLocaleLowerCase());
}

/**
 * Why a search found a project whose title doesn't say (first look U10, Nov 10): the first searched value holding the
 * query, cut to a short line around it, with the match's place in that line. Undefined when the title has it.
 */
export function searchSnippet(p: Project, query: string) {
  const needle = query.trim().toLocaleLowerCase();
  if (!needle || p.title?.toLocaleLowerCase().includes(needle)) return undefined;
  for (const value of searchValues(p).slice(1)) {
    const line = value.split(/\s+/).filter(Boolean).join(" ");
    const at = line.toLocaleLowerCase().indexOf(needle);
    if (at < 0) continue;
    let start = Math.max(0, at - 30);
    let end = Math.min(line.length, at + needle.length + 70);
    if (start > 0) { const space = line.indexOf(" ", start); if (space >= 0 && space < at) start = space + 1; }
    if (end < line.length) { const space = line.lastIndexOf(" ", end); if (space > at + needle.length) end = space; }
    // Never inside a character: an emoji is two UTF-16 units (review F5).
    const low = (i: number) => { const c = line.charCodeAt(i); return c >= 0xdc00 && c <= 0xdfff; };
    if (start > 0 && start < line.length && low(start)) start -= 1;
    if (end > 0 && end < line.length && low(end)) end += 1;
    const lead = start > 0 ? "…" : "";
    return {
      text: lead + line.slice(start, end) + (end < line.length ? "…" : ""),
      match: [lead.length + at - start, lead.length + at - start + needle.length] as const,
    };
  }
  return undefined;
}

/** Every value a search reads, the title first and always in first place, so a project without one keeps its others (review F5). */
function searchValues(p: Project) {
  return [p.title ?? "", ...searchedFields(p)];
}
function searchedFields(p: Project) {
  return [
    p.instructions,
    p.status?.text,
    p.failure,
    p.current?.summary,
    p.credit?.designer,
    p.credit?.title,
    p.credit?.licence,
    ...(p.messages ?? []).map((x) => x.text),
    ...p.passes.flatMap((x) => [x.note, x.summary]),
    ...(p.current?.changes ?? []).map((x) => x.text),
    ...(p.plates ?? []).map((x) => x.name),
  ].filter((x): x is string => !!x);
}
export function parseLayers(text: string, total?: number) {
  if (!text.trim()) return [];
  const parts = text.split(",").map((x) => x.trim());
  if (parts.length > 16 || parts.some((x) => !/^\d+$/.test(x)))
    throw new Error("Enter up to 16 whole layer numbers separated by commas.");
  const layers = [...new Set(parts.map(Number))].sort((a, b) => a - b);
  if (
    layers.some(
      (x) => x < 2 || x > 100000 || (total !== undefined && x > total),
    )
  )
    throw new Error(
      `Pauses must be before layer 2${total ? ` through ${total}` : " or later"}.`,
    );
  return layers;
}
export function normalizeQuestion(raw: RawQuestion): Question {
  if (raw.fields)
    return {
      ...raw,
      fields: raw.fields,
      supported: raw.supported === true && raw.fields.every(supportedField),
    };
  const schema = raw.requestedSchema as
    | {
        type?: string;
        properties?: Record<string, Record<string, unknown>>;
        required?: string[];
      }
    | undefined;
  let supported =
    schema?.type === "object" &&
    !!schema.properties &&
    Object.values(schema.properties).every((p) => typeof p.type === "string");
  const fields: Field[] = Object.entries(schema?.properties ?? {}).map(
    ([name, p]) =>
      ({
        ...p,
        name,
        title: typeof p.title === "string" ? p.title : name,
        required: schema?.required?.includes(name) ?? false,
        type: p.type === "boolean" ? undefined : p.type,
      }) as Field,
  );
  supported &&= fields.length <= 64 && fields.every(supportedField);
  return { ...raw, fields, supported: !!supported };
}
function supportedField(f: Field) {
  return (
    (f.type === undefined ||
      ["boolean", "string", "integer", "number"].includes(f.type) ||
      (f.type === "array" && f.items?.type === "string" && !!f.items.enum)) &&
    (!f.enum || f.enum.every((x) => typeof x === "string"))
  );
}
export function validateAnswer(
  q: Question,
  values: Record<string, unknown>,
  now = Date.now(),
): Record<string, string | number | boolean | string[]> {
  if (!q.supported)
    throw new Error("This question uses fields this version cannot answer.");
  if (now >= q.expiresAtMs)
    throw new Error(
      "This question expired. Refresh to read the current question.",
    );
  const out: Record<string, string | number | boolean | string[]> = {};
  for (const f of q.fields) {
    const value = values[f.name];
    if (value === undefined || value === "") {
      if (f.required) throw new Error(`${f.title} is required.`);
      continue;
    }
    if (f.type === "number" || f.type === "integer") {
      const n = typeof value === "number" ? value : Number(value);
      if (
        !Number.isFinite(n) ||
        (f.type === "integer" && !Number.isInteger(n)) ||
        (f.minimum !== undefined && n < f.minimum) ||
        (f.maximum !== undefined && n > f.maximum)
      )
        throw new Error(`${f.title} is outside the allowed range.`);
      out[f.name] = n;
    } else if (!f.type || f.type === "boolean") {
      if (typeof value !== "boolean")
        throw new Error(`${f.title} needs a yes or no answer.`);
      out[f.name] = value;
    } else if (f.type === "array") {
      if (
        !Array.isArray(value) ||
        value.length > 64 ||
        value.some((v) => typeof v !== "string" || !f.items?.enum?.includes(v))
      )
        throw new Error(`Choose valid values for ${f.title}.`);
      out[f.name] = value;
    } else {
      if (
        typeof value !== "string" ||
        value.length > (f.maxLength ?? 4096) ||
        value.length < (f.minLength ?? 0) ||
        (f.enum && !f.enum.includes(value))
      )
        throw new Error(`Check ${f.title}.`);
      if (f.format === "email" && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value))
        throw new Error("Enter an email address.");
      if (f.format === "uri") {
        try {
          new URL(value);
        } catch {
          throw new Error("Enter a complete URL.");
        }
      }
      out[f.name] = value;
    }
  }
  return out;
}
/** #788: the one plain line every layout shows for a draft design (contracts `DRAFT_LINE`). */
export const DRAFT_LINE = "Not finished: the design engine couldn't check everything";
/** #788: what Print's sheet adds for a draft design (contracts `DRAFT_PRINT_NOTE`). */
export const DRAFT_PRINT_NOTE = "This part wasn't fully checked: the design engine couldn't check everything.";
/** #788: more reasons than this are behind Show all. */
export const DRAFT_COLLAPSE_AFTER = 2;
/** #788: the reasons a draft shows, as given: all when expanded or few, else the first ones. Anything not words is left out. */
export const draftReasons = (draft: { reasons?: unknown }, expanded: boolean): string[] => {
  const all = Array.isArray(draft.reasons) ? draft.reasons.filter((r): r is string => typeof r === "string" && !!r.trim()) : [];
  return expanded ? all : all.slice(0, DRAFT_COLLAPSE_AFTER);
};
/** The words around a design's checks. The first two show while they are collapsed. */
export const DESIGN_CHECKS = "Design checks";
export const PHYSICAL_TESTING = "Physical testing needed";
export const CHECK_SCOPES = { assembly: "Whole assembly", part: "Part" } as const;
export const CHECK_STATUSES = { checked: "Checked", issue: "Issue", unresolved: "Unresolved" } as const;
const MAX_CHECK_ITEMS = 16;
const MAX_CHECK_FINDINGS = 48;
const MAX_CHECK_NAME = 120;
const MAX_CHECK_TEXT = 512;
const isValidCheckText = (value: unknown, max = MAX_CHECK_TEXT): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= max &&
  value === value.trim() && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value);
/**
 * A design's checks as the computer sent them, or undefined. All or nothing: one entry that can't be read hides them all,
 * so an issue is never left out of a list that looks complete.
 */
export function designChecks(design: { designChecks?: unknown } | undefined): DesignChecks | undefined {
  const checks = design?.designChecks as Partial<DesignChecks> | null | undefined;
  const strings = (value: unknown) =>
    Array.isArray(value) && value.length <= MAX_CHECK_ITEMS && value.every((item) => isValidCheckText(item));
  if (!checks || typeof checks !== "object") return undefined;
  if (typeof checks.id !== "string" || !/^[0-9a-f]{64}$/.test(checks.id)) return undefined;
  if (typeof checks.scope !== "string" || !Object.hasOwn(CHECK_SCOPES, checks.scope)) return undefined;
  if (!strings(checks.conditions) || !strings(checks.limitations)) return undefined;
  if (!Array.isArray(checks.findings) || checks.findings.length < 1 || checks.findings.length > MAX_CHECK_FINDINGS) return undefined;
  const readable = checks.findings.every((finding) => !!finding && typeof finding === "object"
    && isValidCheckText(finding.name, MAX_CHECK_NAME) && isValidCheckText(finding.detail)
    && typeof finding.status === "string" && Object.hasOwn(CHECK_STATUSES, finding.status));
  return readable ? (checks as DesignChecks) : undefined;
}
export const words = (p: Project) =>
  p.status?.text ??
  p.progress ??
  // #788: a draft is never presented as finished, also by a companion that wrote no line.
  (p.state === "ready" && p.current?.draft ? DRAFT_LINE : undefined) ??
  // #616: a companion that knows designs writes "New one ready · printed …" itself; this is for one that wrote nothing.
  twoTruthsLine(p) ??
  {
    new: "Draft",
    ready: "Ready to print",
    "touching-up": "Working",
    printing: "Printing",
    printed: "Printed",
    confirmed: "Done",
    "needs-closeup": "Needs you",
    failed: "Needs attention",
    sent: "Sent to printer",
  }[p.state] ??
  p.state;
export const activePrint = (p: Project) =>
  p.state === "printing" || !!p.print?.uncertain;
/**
 * Any plate can be chosen except while a step runs. A send Counterpart couldn't confirm stays on its own plate
 * ("unknown") and never locks the others.
 */
export const canSelectPlate = (p: Project) =>
  !!p.plates?.length && p.state !== "printing" && p.state !== "touching-up";
/** A plate's last result in words, as CounterpartKit's and Android's `statusText`: a send that may have reached the
 * printer ("unknown") reads "Check print result", never the raw status (#784). */
export const plateStatusText = (plate: Pick<Plate, "status" | "completedAtMs">) =>
  ({
    printed: "Printed",
    preparing: "Getting ready",
    printing: "Printing",
    paused: "Paused",
    cancelled: plate.completedAtMs === undefined ? "Cancelled" : "Reprint cancelled · printed before",
    failed: plate.completedAtMs === undefined ? "Print failed" : "Reprint failed · printed before",
    sent: "Sent to printer",
    unknown: "Check print result",
  })[plate.status] ?? (plate.completedAtMs === undefined ? "Not printed" : "Printed");
/** Print asks "I checked the printer" first: the last send, or the chosen plate's, may have reached it (the companion's rule). */
export const printNeedsCheck = (p: Project) =>
  p.printCheckId !== undefined || !!p.print?.uncertain || p.plates?.find((x) => x.selected)?.uncertain === true;
export const duration = (seconds?: number) =>
  seconds === undefined
    ? "Time unavailable"
    : seconds < 3600
      ? `${Math.ceil(seconds / 60)} min`
      : `${Math.floor(seconds / 3600)} h ${Math.ceil((seconds % 3600) / 60)} min`;
const AXES = ["x", "y", "z"] as const;
export type Axis = (typeof AXES)[number];
const finite3 = (v: Vec3) => v.every(Number.isFinite);
/** Preview coordinates are arbitrary unless scaleMPerUnit proves a metric size. */
export function formatPreviewExtent(review: ReconstructionReview, value: number) {
  if (!Number.isFinite(value)) return "unknown size";
  if (review.scaleKnown && review.scaleMPerUnit && review.scaleMPerUnit > 0)
    return `${(value * review.scaleMPerUnit * 1000).toLocaleString(undefined, { maximumFractionDigits: 1 })} mm`;
  return `${value.toLocaleString(undefined, { maximumFractionDigits: 3 })} preview units`;
}
export function formatExtents(
  review: ReconstructionReview,
  extents: ReconstructionReview["extents"],
) {
  return AXES.map((a) => formatPreviewExtent(review, extents[a])).join(" × ");
}
export function componentWords(c: ReconstructionComponent) {
  const share = Math.round(c.share * 100);
  return `Piece ${c.index + 1} — ${share}% of the model · ${c.faces.toLocaleString()} triangles · ${c.vertices.toLocaleString()} points`;
}
/** The component the suggestion describes, matched by its published extents. */
export function suggestedComponent(review: ReconstructionReview) {
  if (review.suggestion?.type !== "component" || !review.components?.length)
    return undefined;
  const wanted = review.suggestion.extents;
  const distance = (c: ReconstructionComponent) =>
    AXES.reduce((sum, a) => {
      const scale = Math.max(Math.abs(wanted[a]), Math.abs(c.extents[a]), 1e-9);
      return sum + Math.abs(wanted[a] - c.extents[a]) / scale;
    }, 0);
  const best = [...review.components].sort((a, b) => distance(a) - distance(b))[0];
  return best && distance(best) < 0.01 ? best : undefined;
}
/** Box to highlight for a selection; undefined when the contract gives no location. */
export function selectionBox(
  review: ReconstructionReview,
  selection: ReconstructionSelection,
): { min: Vec3; max: Vec3 } | undefined {
  if (selection.type === "crop") return { min: selection.min, max: selection.max };
  if (selection.type === "component") {
    const c = review.components?.find((x) => x.index === selection.index);
    return c ? { min: c.boundsMin, max: c.boundsMax } : undefined;
  }
  const c = suggestedComponent(review);
  return c ? { min: c.boundsMin, max: c.boundsMax } : undefined;
}
export function validateCrop(review: ReconstructionReview, min: Vec3, max: Vec3) {
  if (!finite3(min) || !finite3(max) || min.some((v, i) => !(v < max[i]!)))
    throw new Error("Each crop minimum must be below its maximum.");
  if (min.some((v, i) => max[i]! < review.boundsMin[i]! || v > review.boundsMax[i]!))
    throw new Error("That crop does not cover any of the model. Adjust the bounds.");
}
export function buildRegionAnswer(
  review: ReconstructionReview,
  selection: ReconstructionSelection,
): ReconstructionAnswer {
  if (review.kind !== "region" || !review.previewMeshSha256)
    throw new Error("This review changed. Look at the current question and answer again.");
  if (
    selection.type === "component" &&
    review.components &&
    !review.components.some((c) => c.index === selection.index)
  )
    throw new Error("That piece is not in the current preview. Choose again.");
  if (selection.type === "crop") validateCrop(review, selection.min, selection.max);
  if (selection.type === "suggested" && !review.suggestion)
    throw new Error("There is no suggestion in the current preview. Choose a piece or crop.");
  return { type: "region", previewMeshSha256: review.previewMeshSha256, selection };
}
export function parseExtentMm(text: string) {
  const value = Number(text);
  if (!text.trim() || !Number.isFinite(value) || value < 1 || value > 10000)
    throw new Error("Enter a measured size between 1 and 10,000 mm.");
  return value;
}
export function buildScaleAnswer(
  review: ReconstructionReview,
  axis: Axis,
  extentMm: number,
): ReconstructionAnswer {
  if (review.kind !== "scale" || !review.meshSha256)
    throw new Error("This review changed. Look at the current question and answer again.");
  if (!Number.isFinite(extentMm) || extentMm < 1 || extentMm > 10000)
    throw new Error("Enter a measured size between 1 and 10,000 mm.");
  if (!(review.extents[axis] > 0))
    throw new Error("That side has no size in the current model. Choose another side.");
  return { type: "scale", meshSha256: review.meshSha256, axis, extentMm };
}
/**
 * #691: the events that say a project's design files changed in place (`project.updated` with keys `current` or
 * `versions`: its parts landed after it was ready), counted per project. The stage redraws its parts when the count moves.
 */
export function noteDesignChanges(revisions: Record<string, number>, events: { type: string; projectId?: string; data?: { keys?: string[] } }[]) {
  const next = { ...revisions };
  for (const event of events)
    if (event.type === "project.updated" && event.projectId && event.data?.keys?.some((key) => key === "current" || key === "versions"))
      next[event.projectId] = (next[event.projectId] ?? 0) + 1;
  return next;
}

/** A project as read, with the design revision this client counted for it (a read never carries one). */
export function withDesignRevision(project: Project, revisions: Record<string, number>): Project {
  const revision = revisions[project.id];
  return revision ? { ...project, designRevision: revision } : project;
}

export function newerProject(existing: Project | undefined, incoming: Project) {
  return existing && existing.updatedAtMs > incoming.updatedAtMs
    ? existing
    : incoming;
}

/** The print sheet's choices: its estimate slices exactly these, and Print sends exactly that slice. */
export interface PrintChoices {
  destinationId: string;
  quality: string;
  strength: string;
  /** Absent when the printer's MCP doesn't offer copies and none were saved: the MCP's own setting. */
  copies?: number;
  filament?: Filament;
  material?: string;
  pauseBeforeLayers: number[];
  /** A multi-colour model: one spool per part, in the model's order, and the model version they were chosen for. */
  spools?: Filament[];
  libraryFilamentId?: string;
  libraryFilamentIds?: (string | null)[];
  modelVersion?: string;
}
/**
 * Only what this printer's MCP offers is sent, as the Mac sheet does: a saved "fine" on a printer without the quality
 * choice is refused, and with it the preview Print needs. A sliced plate keeps its own settings (one copy, no pauses).
 */
export function offeredChoices(
  c: PrintChoices,
  printer: {
    capabilities?: Record<string, unknown>;
    sliced: boolean;
    savedCopies: boolean;
  },
): PrintChoices {
  const offers = (choice: string) =>
    !printer.sliced && printer.capabilities?.[choice] === true;
  return {
    ...c,
    quality: offers("quality") ? c.quality : "standard",
    strength: offers("strength") ? c.strength : "standard",
    copies: printer.sliced
      ? 1
      : offers("copies")
        ? Math.max(1, c.copies ?? 1)
        : printer.savedCopies
          ? 1
          : undefined,
    pauseBeforeLayers: offers("layerPauses") ? c.pauseBeforeLayers : [],
  };
}
/** The compatibility menu belongs to display. Echo the spool fields the
 * companion can verify, including the loading note the user saw. */
function printTray(f: Filament) {
  const tray = {
    slot: f.slot, colour: f.colour, material: f.material, name: f.name,
    filamentId: f.filamentId, destinationId: f.destinationId,
  };
  return {
    ...tray,
    ...(f.label !== undefined ? { label: f.label } : {}),
    ...(f.feed !== undefined ? { feed: f.feed } : {}),
    ...(f.opacity !== undefined ? { opacity: f.opacity } : {}),
    ...(f.manualFeedNote !== undefined ? { manualFeedNote: f.manualFeedNote } : {}),
    ...(f.suggested !== undefined ? { suggested: f.suggested } : {}),
    ...(f.suggestion !== undefined ? { suggestion: f.suggestion } : {}),
  };
}
/** Slice and Print submit the same choices, including any selected profile. */
export function estimateRequest(id: string, c: PrintChoices) {
  return {
    id,
    destinationId: c.destinationId,
    quality: c.quality,
    strength: c.strength,
    ...(c.copies !== undefined ? { copies: c.copies } : {}),
    ...(c.libraryFilamentId ? { libraryFilamentId: c.libraryFilamentId } : {}),
    ...(c.libraryFilamentIds?.some(Boolean) ? { libraryFilamentIds: c.libraryFilamentIds } : {}),
    ...(c.spools?.length
      ? { filaments: c.spools.map(printTray), filamentsModelVersion: c.modelVersion }
      : c.filament
        ? { filament: printTray(c.filament) }
        : c.material
          ? { colour: { material: c.material } }
          : {}),
    ...(c.pauseBeforeLayers.length
      ? { pauseBeforeLayers: c.pauseBeforeLayers }
      : {}),
  };
}
/** `objects.print`: the same choices, the plate it was opened on, and the slice whose pictures were shown. */
export function printRequest(
  id: string,
  c: PrintChoices,
  sliceSha256: string,
  expectedPlate?: string,
  checked?: boolean,
  /** The printer that preview was sliced for: the companion refuses the print if the project now goes to another (#913). */
  expectedDestinationId?: string,
  /** That same estimate's design, never the project's: another design can slice to the very same file. */
  designId?: string,
  /** The send the person checked, as the sheet showed it; none from a companion that doesn't name it. */
  printCheckId?: string,
) {
  const { destinationId: _destination, ...choices } = estimateRequest(id, c);
  return {
    ...choices,
    ...(expectedPlate ? { expectedPlate } : {}),
    ...(checked ? { checked: true, ...(printCheckId !== undefined ? { printCheckId } : {}) } : {}),
    ...(expectedDestinationId ? { expectedDestinationId } : {}),
    ...(designId ? { designId } : {}),
    sliceSha256,
  };
}
/** The slice Print may send: only one whose pictures are of that exact file. */
export function shownSlice(estimate: Estimate | undefined) {
  const sha = estimate?.sliceSha256;
  return sha && estimate.preview?.sha256 === sha && estimate.preview.views.length
    ? sha
    : undefined;
}

/** These are the defaults for a plate. An MCP process note may describe regional overrides. */
export function sliceSettingsText(estimate: Pick<Estimate, "layerHeightMm" | "wallLoops" | "infillPercent">) {
  const parts: string[] = [];
  if (estimate.layerHeightMm !== undefined) parts.push(`${estimate.layerHeightMm.toFixed(2)} mm layers`);
  if (estimate.wallLoops !== undefined) parts.push(`${estimate.wallLoops} ${estimate.wallLoops === 1 ? "wall" : "walls"}`);
  if (estimate.infillPercent !== undefined) parts.push(`${estimate.infillPercent}% default infill`);
  return parts.join(" · ");
}

/** The effective profile copy, never the package catalog's selected/default version. */
export function mcpUsageWords(
  use: NonNullable<import("./types").McpPackage["uses"]>[number],
): string {
  if (use.words) return use.words;
  const place = use.path ? ` at ${use.path}` : "";
  const source = (use.managed ?? !use.canMove)
    ? "Counterpart’s copy"
    : use.kind === "app" ? `Counterpart’s older copy${place}` : `your copy${place}`;
  return `${use.printer} uses ${source} (${use.version ?? "version unknown"}).`;
}

/** The Moves in the order the uses are listed (never by id), each titled so two Moves for one printer read apart. */
export function mcpMoves(pkg: import("./types").McpPackage): NonNullable<import("./types").McpPackage["moves"]> {
  if (pkg.moves) return pkg.moves;
  const uses = pkg.uses ?? [];
  return [...new Set(uses.filter((use) => use.canMove).map((use) => use.mcpId))].map((mcpId) => {
    const on = uses.filter((use) => use.mcpId === mcpId), first = on[0]!;
    const from = first.kind === "app"
      ? `Counterpart’s older copy${first.path ? ` at ${first.path}` : ""}`
      : first.path ? `your copy at ${first.path}` : "your copy";
    return { mcpId, title: `Move ${[...new Set(on.map((use) => use.printer))].join(", ")} (${pkg.label}, ${from}) to Counterpart’s updated copy` };
  });
}

/** "P1S", "P1S and X1C", "P1S, X1C and A1". */
export function listedNames(names: string[]): string {
  return names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : names[0] ?? "";
}
/** Each printer once, by its catalog id (by name from a companion without ids), in the order listed. */
function printersOnce(uses: { printerId?: string; printer: string }[]): string[] {
  return [...new Map(uses.map((use) => [use.printerId ?? use.printer, use.printer])).values()];
}

/**
 * Settings → Printer software (#775), the same as CounterpartKit's `PrinterSoftwareRow` (iPhone, iPad, Mac) and Android's
 * `printerSoftwareRow`: its name and version; "Up to date" or "<version> available" with one Update; the printers that
 * use it, each once; and only when a printer runs another copy, one line and one "Use Counterpart’s". A companion from
 * before #775 sends no `usedBy`, `available` or `upToDate`: no status line and no Update.
 */
export function printerSoftwareRow(pkg: import("./types").McpPackage, printerId?: string) {
  const uses = pkg.uses ?? [];
  // `available` whatever the install: Update installs Counterpart's own copy, so a hand-built one is never the only one (#320).
  const status = pkg.available ? `${pkg.available} available` : pkg.upToDate ? "Up to date" : undefined;
  // "Used by" names only printers on Counterpart's copy; one also on another copy "also runs" it (#775 review).
  const managed = uses.filter((use) => use.managed ?? !use.canMove);
  const others = mcpMoves(pkg)
    .filter((move) => !printerId || uses.some((use) => use.printerId === printerId && use.mcpId === move.mcpId))
    .map((move) => {
      const on = uses.filter((use) => use.mcpId === move.mcpId), first = on[0];
      const printers = move.printers ?? printersOnce(on);
      const also = on.every((use) => managed.some((other) => (other.printerId ?? other.printer) === (use.printerId ?? use.printer)));
      const words = move.words ?? (first
        ? `${listedNames(printers)} ${also ? "also " : ""}${printers.length > 1 ? "run" : "runs"} ${first.kind === "app" ? "an earlier copy" : "your own copy"}${first.version ? ` (${first.version})` : ""}`
        : move.title);
      const lead = `${listedNames(printers)} `;
      const copy = words.startsWith(lead) ? words.slice(lead.length).replace(/^(also )?runs? /, "") : words;
      return {
        mcpId: move.mcpId, words, button: "Use Counterpart’s",
        label: `Use Counterpart’s ${pkg.label} for ${listedNames(printers)} instead of ${copy}`,
        footnote: [move.reason, "Your own copy is left as it is."].filter(Boolean).join(" "),
      };
    });
  const used = pkg.usedBy ?? printersOnce(managed);
  return {
    name: pkg.label,
    version: pkg.appCopy?.version ?? pkg.version,
    status,
    update: pkg.available ? pkg.appMcpId : undefined,
    check: pkg.canCheck && !status ? "Check for updates" : undefined,
    usedBy: used.length ? `Used by ${listedNames(used)}` : "No printer uses it yet",
    others,
  };
}

/** The installs a package's notices belong to: its printers' and Counterpart's own copy. */
export function mcpPackageIds(pkg: import("./types").McpPackage): string[] {
  return [...new Set([...(pkg.uses ?? []).map((use) => use.mcpId), pkg.appMcpId])];
}

/**
 * What Update's answer says, in words: never the bare state. Waiting for a print Counterpart's own work is a
 * sentence, not progress; the mcp.update.* events carry it on from there.
 */
export function mcpUpdateNotice(reply: {update?: {state: string; toVersion?: string; found?: string}; state?: string; toVersion?: string; found?: string}): string {
  const update = reply.update ?? (reply.state ? {state: reply.state, toVersion: reply.toVersion, found: reply.found} : undefined);
  if (!update) return "Update requested.";
  if (update.found) return update.found;
  switch (update.state) {
    case "waiting": return "Updates as soon as Counterpart finishes its work on this printer.";
    case "current": return "Already the newest version.";
    case "started": return update.toVersion ? `Updating to ${update.toVersion}…` : "Updating…";
    default: return "Update requested.";
  }
}

/**
 * Q9, "Keep printer software up to date" (`general.autoUpdateMcps`): on unless the person turned it off, as the
 * companion reads it. An older companion that doesn't send the key has no automatic updates: the switch isn't shown.
 */
export function autoUpdateSwitch(settings: import("./types").CompanionSettings | undefined): { shown: boolean; on: boolean } {
  const value = settings?.general?.autoUpdateMcps;
  return { shown: value !== undefined, on: value !== false };
}
export const autoUpdatePatch = (on: boolean) => ({ general: { autoUpdateMcps: on } });
/** The switch's words, the same on every layout: CounterpartKit `SettingsSchema.autoUpdateMcps` (iPhone, iPad, Mac) and Android's `PrinterSettings.kt` (`domain.test.ts` checks them). */
export const AUTO_UPDATE_LABEL = "Keep printer software up to date";
export const AUTO_UPDATE_WORDS = "Counterpart updates its printer software by itself when nothing is printing or being designed, and tells you afterwards.";

export function mcpMoveNotice(reply: {update: {state: string; found?: string}}): string {
  const update = reply.update;
  if (update.found) return update.found;
  if (update.state === "waiting") return "Moves to Counterpart’s updated copy as soon as Counterpart finishes its work on this printer.";
  if (update.state === "current") return "Already using the current copy.";
  return "Moving to Counterpart’s updated copy…";
}

/**
 * The print sheet's starting choices: the saved defaults, except that a file that prints with its own settings (a
 * designer's 3MF, as its printer's MCP says) starts at Standard quality and strength, which send nothing.
 */
export function startingChoices(project: Pick<Project, "settings" | "preferences" | "current">): PrintOptions {
  const saved = project.settings?.printDefaults ?? project.preferences?.printDefaults ?? {};
  if (!project.current?.ownSettings) return saved;
  const { quality: _quality, strength: _strength, ...rest } = saved;
  return rest;
}

/** What the sheet says under Quality and Strength for a designer's file; nothing for any other. */
export function designerSettingsWords(project: Pick<Project, "current">, quality: string, strength: string): string | undefined {
  if (!project.current?.ownSettings) return undefined;
  return quality === "standard" && strength === "standard"
    ? "Prints with the designer’s settings saved in this file."
    : "Changes the designer’s settings saved in this file.";
}

type Mapping = import("./types").ColourMapping;
/** The printer MCP's proposal per part (part index → spool slot): where the sheet starts. */
export function proposedSlots(mapping: Mapping): Record<number, number> {
  return Object.fromEntries(
    mapping.filaments.flatMap((f) =>
      // Only a usable spool is ever chosen for the person: a proposal outside `trays` leaves the part to them (#912).
      f.slot !== undefined && mapping.trays.some((t) => t.slot === f.slot) ? [[f.index, f.slot]] : [],
    ),
  );
}
/** Each part's spool, in the model's order; undefined for a part without one. */
export function partSpools(mapping: Mapping, slots: Record<number, number>) {
  return mapping.filaments.map((f) => mapping.trays.find((t) => t.slot === slots[f.index]));
}
/** The chosen spools that are loaded by hand, once each: the print sheet says how beside Print. */
export function loadedByHand(chosen: (import("./types").Filament | undefined)[]) {
  return [...new Set(chosen)].filter((f) => f !== undefined).filter((f) => f.manualFeedNote?.trim());
}
/** The chosen spool for every part, in the model's order; undefined until every part has one. */
export function chosenSpools(
  mapping: Mapping,
  slots: Record<number, number>,
): import("./types").Filament[] | undefined {
  const spools = partSpools(mapping, slots);
  return mapping.filaments.length && spools.every((t) => t)
    ? (spools as import("./types").Filament[])
    : undefined;
}
/**
 * The chosen spools come from more than one of the MCP's feeds, and this print can't take that: one print feeds from
 * one, unless the companion says otherwise (`mixedFeeds`).
 */
export function mixesFeeds(
  mapping: Mapping,
  slots: Record<number, number>,
): boolean {
  if (mapping.mixedFeeds === true) return false;
  const feeds = new Set(
    Object.values(slots).flatMap((slot) => {
      const feed = mapping.trays.find((t) => t.slot === slot)?.feed;
      return feed ? [feed] : [];
    }),
  );
  return feeds.size > 1;
}
/** What the person should know about a part's spool: the MCP's note while its proposal stands. */
export function partNote(
  mapping: Mapping,
  part: Mapping["filaments"][number],
  slots: Record<number, number>,
): string | undefined {
  if (slots[part.index] === part.slot && part.note) return part.note;
  const tray = mapping.trays.find((t) => t.slot === slots[part.index]);
  if (tray && part.material && tray.material.toUpperCase() !== part.material.toUpperCase())
    return `Prints in ${tray.material}, not ${part.material}.`;
  return undefined;
}
/** A spool as a person reads it: the MCP's label and name ("A2 · Sunflower Yellow PLA Basic"). */
export function spoolTitle(f: import("./types").Filament): string {
  return f.label ? `${f.label} · ${f.name}` : `${f.material} · ${f.name || f.colour}`;
}
/** Concise short slot + material/name caption under compact spool circles (e.g. "1 · PLA", "7 · PETG", "8-Ext · PETG"),
 *  never truncating long H3C nozzle labels like "AMS-3H 1 · 0.4 mm Standard". */
export function shortSpoolCaption(
  f: Pick<Partial<import("./types").Filament>, "label" | "material" | "name">,
): string {
  const head = f.label?.split("·")[0]?.trim() ?? "";
  const match = /^(?:AMS(?:-[A-Za-z0-9]+)?|Dock)\s+([A-Za-z0-9-]+)$/i.exec(head);
  const shortSlot = match
    ? match[1]!
    : /^External\b/i.test(head)
      ? "Ext"
      : head;
  const body = f.material?.trim() || f.name?.trim() || "";
  return [shortSlot, body].filter(Boolean).join(" · ");
}
/** A blocked spool by what the printer reported, and nothing it didn't: its place alone when that is all there is (#912). */
export function unavailableTitle(f: import("./types").UnavailableFilament): string {
  return [f.label, f.name || f.material].filter(Boolean).join(" · ");
}

/**
 * An update that hears nothing more from the companion says so, as on the Mac and phones. A wait for Counterpart's
 * own work: the companion waits up to 60 s, then admits the update after one claim and one npm lookup (~97 s at most
 * before `started`).
 */
export const MCP_WAIT_LIMIT_MS = 120_000;
/** An update under way: three install steps of up to 10 minutes each plus the MCP's restart. */
export const MCP_STARTED_LIMIT_MS = 35 * 60_000;
export const MCP_UNHEARD = "Counterpart didn’t say whether this updated. Try Update again.";
export type McpPhase = "waiting" | "started";

/** Where an Update answer, or an mcp.update.* event, leaves that install: waiting, under way, or neither. */
export function mcpPhase(change: {type?: string; update?: {state: string}; state?: string}): McpPhase | undefined {
  const state = change.type ? change.type.replace(/^mcp\.update\./, "") : change.update?.state ?? change.state;
  return state === "waiting" || state === "started" ? state : undefined;
}

/**
 * The clock for each install: `note` on every change of its state (waiting or started starts that phase's clock,
 * anything else stops it); `expire` runs for an install that heard nothing more within its phase's limit.
 */
export function mcpWaitClock(expire: (mcpId: string) => void, limits: Record<McpPhase, number> = {waiting: MCP_WAIT_LIMIT_MS, started: MCP_STARTED_LIMIT_MS}) {
  const clocks = new Map<string, ReturnType<typeof setTimeout>>();
  return {
    note(mcpId: string, phase: McpPhase | undefined) {
      clearTimeout(clocks.get(mcpId));
      clocks.delete(mcpId);
      if (phase) clocks.set(mcpId, setTimeout(() => { clocks.delete(mcpId); expire(mcpId); }, limits[phase]));
    },
    stop() { for (const clock of clocks.values()) clearTimeout(clock); clocks.clear(); },
  };
}

/** Keep the latest software result for every MCP operation. */
export function mcpUpdateNotices(previous: Record<string, string>, events: {type: string; title: string; body: string; data?: {mcpId?: string}}[]): Record<string, string> {
  const next = {...previous};
  for (const event of events) {
    if (event.type.startsWith("mcp.update.")) next[event.data?.mcpId ?? event.type] = `${event.title} ${event.body}`;
  }
  return next;
}

/**
 * Add a printer's Slicer section, from the chosen MCP's own `slicer` fields (`counterpart_setup_fields`): its slicer
 * choice, and the paths it reads when it can't find its slicer or Bambu profiles. None for an MCP that declares none.
 */
export function slicerControls(options: SetupOptions | undefined, backend: string) {
  const slicer = options?.slicer?.[backend];
  if (!slicer) return undefined;
  const choice = slicer.fields.find((f) => f.name === "slicer" && f.choices?.length);
  const paths = slicer.fields
    .filter((f) => f.input === "path")
    .map((f) => ({
      field: f,
      key: (f.name === "slicer-path" ? "slicerPath" : "profiles") as "slicerPath" | "profiles",
      placeholder: (f.name === "slicer-path" ? slicer.path : slicer.profilesRoot) ?? "",
    }));
  return {
    choice,
    paths,
    /** The slicer shown as chosen: the person's, else the one the MCP would run. */
    selected: (form: { slicer?: string }) => form.slicer || slicer.type,
    /** What the form keeps for a choice: nothing for the MCP's own, so only a change is sent. */
    choose: (value: string) => (value === slicer.type ? "" : value),
  };
}

/**
 * Add a printer's button that fetches the key or access code for the person, when the chosen MCP declares one for this
 * kind (`obtain` on its secret field, `counterpart_setup_fields`): its words come from the MCP. None otherwise.
 */
export function obtainControl(options: SetupOptions | undefined, form: { printerType?: string; backend?: string }) {
  const obtain = options?.types.find((t) => t.printerType === form.printerType)?.secret?.obtain;
  if (!obtain || !form.backend || !obtain.backends.includes(form.backend)) return undefined;
  return { field: "secret" as const, label: obtain.label, hint: obtain.hint };
}

/**
 * Runs `printers.obtain` for the form until the person answers in the MCP's page, it fails, or `stopped()` (the sheet
 * closed). Each step is shown as it comes; the last is returned, with the value when approved.
 */
export async function obtainValue(
  call: <T>(method: string, params: object) => Promise<T>,
  form: Record<string, string>,
  onStep: (step: import("./types").ObtainStep) => void,
  stopped: () => boolean,
): Promise<import("./types").ObtainStep> {
  const request = {
    backend: form.backend,
    printerType: form.printerType,
    host: form.host?.trim(),
    ...(form.port ? { port: form.port } : {}),
    field: "secret",
  };
  let step = await call<import("./types").ObtainStep>("printers.obtain", request);
  onStep(step);
  while (step.status === "pending" && step.session && !stopped()) {
    step = await call<import("./types").ObtainStep>("printers.obtain", { ...request, session: step.session });
    if (!stopped()) onStep(step);
  }
  return step;
}

/** A kind's setting by its form role (`host`, `port`, `serial`, `model`, `secret`), as the MCP declares it. */
export function setupField(options: SetupOptions | undefined, printerType: string | undefined, name: string) {
  return options?.types.find((t) => t.printerType === printerType)?.fields?.find((f) => f.name === name);
}

/** A found MCP folder, as Add a printer lists it: what its `.env` lacks and what Add fills (only the model). */
export interface FoundFolder { printerType: string; missing?: string[]; fill?: Record<string, string> }

/**
 * The model a found folder's MCP needs: the variable it reads it from (the kind's `model` field, never a name the app
 * knows), whether Counterpart couldn't tell it (so the person chooses), and the one Add fills. Port of CounterpartKit's
 * `PrinterCandidate.modelSetting/needsModel/filledModel`.
 */
export function folderModel(candidate: FoundFolder, options: SetupOptions | undefined) {
  const setting = setupField(options, candidate.printerType, "model")?.env;
  return {
    setting,
    needed: !!setting && !!candidate.missing?.includes(setting) && candidate.fill?.[setting] === undefined,
    filled: setting ? candidate.fill?.[setting] : undefined,
  };
}

/**
 * The model a typed serial number names, looked up in the MCP's own answer (`serialModels` from
 * counterpart_setup_fields, keyed by its own key length). The app keeps no such table. Port of CounterpartKit's
 * `PrinterSetupOptions.model(forSerial:)`; this lookup was inline in Settings.tsx.
 */
export function modelForSerial(options: SetupOptions | undefined, serial: string) {
  const length = Object.keys(options?.serialModels ?? {})[0]?.length;
  const key = length ? serial.trim().slice(0, length).toUpperCase() : "";
  return length && key.length === length ? options?.serialModels?.[key] : undefined;
}

/**
 * Types the serial number into the form. The model the MCP's answer names for it fills the form unless the person
 * chose one, so a corrected serial fills again and one the MCP names nothing for clears a model it had filled.
 * `inferred` says whether the current model came from discovery or the serial; the result says whether it now does.
 * Port of CounterpartKit's `PrinterForm.setSerial`.
 */
export function typeSerial(form: Record<string, string>, value: string, options: SetupOptions | undefined, inferred: boolean) {
  const next: Record<string, string> = { ...form, serial: value };
  if (form.model && !inferred) return { form: next, inferred: false };
  const found = modelForSerial(options, value);
  const named = found && options?.models[form.backend]?.some((m) => m.value === found) ? found : undefined;
  if (named || inferred) next.model = named ?? "";
  return { form: next, inferred: !!named };
}

/**
 * The form for a kind: values for fields its MCP doesn't declare (port, serial, model) are dropped, so they are never
 * sent. Kept as they are when the kind's fields are unknown. Port of CounterpartKit's `PrinterForm.keepFields(of:)`.
 */
export function keepFields(form: Record<string, string>, options: SetupOptions | undefined) {
  const fields = options?.types.find((t) => t.printerType === form.printerType)?.fields;
  if (!fields) return form;
  const next = { ...form };
  for (const name of ["port", "serial", "model"]) if (!fields.some((f) => f.name === name)) delete next[name];
  return next;
}

/** Add a printer's address field: the MCP's hint, and a placeholder that offers a web address only where the MCP takes one. */
export function addressField(options: SetupOptions | undefined, printerType: string | undefined) {
  const address = options?.types.find((t) => t.printerType === printerType)?.address;
  return {
    hint: address?.hint,
    placeholder: address?.url ? "192.168.1.20, printer.local or https://…" : "192.168.1.20 or printer.local",
  };
}

/** The code design engine's row, as the companion's `cad.status` reports the printer MCP's cad_status. */
export interface CodeEngineView {
  state: "checking" | "unavailable" | "not-set-up" | "setting-up" | "ready";
  message: string;
  server?: string;
  seconds?: number;
  /** What it takes on disk, in the companion's words from the MCP's figures: before Set Up, then after. */
  size?: string;
  /** A refusal's sentence and suggestion are the MCP's; its structured result (with its code) is never read here. */
  result?: { ok: boolean; message: string; suggestion?: string };
  canSetUp: boolean;
  /** The engine is on this computer and its printer MCP can take it out. */
  canTakeOut?: boolean;
}
/** What the row shows: the companion's words, Set Up when offered, and whether to keep reading while it works. */
export function codeEngineRow(view: CodeEngineView | undefined): {
  message: string;
  size?: string;
  action?: "Set Up" | "Set Up Again";
  takeOut?: true;
  working: boolean;
  result?: { ok: boolean; message: string; suggestion?: string };
} {
  if (!view) return { message: "Checking…", working: true };
  return {
    message: view.message,
    ...(view.size ? { size: view.size } : {}),
    ...(view.canSetUp ? { action: view.state === "ready" ? "Set Up Again" as const : "Set Up" as const } : {}),
    ...(view.canTakeOut === true ? { takeOut: true as const } : {}),
    working: view.state === "checking" || view.state === "setting-up",
    ...(view.result ? { result: { ok: view.result.ok, message: view.result.message, ...(view.result.suggestion ? { suggestion: view.result.suggestion } : {}) } } : {}),
  };
}

type Region = { x: number; y: number; width: number; height: number };

/** Inside the picture, or undefined when nothing of it is (CounterpartKit `Region.clamped`). */
export function clampRegion(r: Region | undefined): Region | undefined {
  if (!r || ![r.x, r.y, r.width, r.height].every(Number.isFinite)) return undefined;
  const c = (v: number) => Math.min(Math.max(v, 0), 1);
  const left = c(r.x), top = c(r.y), right = c(r.x + r.width), bottom = c(r.y + r.height);
  return right - left > 0.001 && bottom - top > 0.001 ? { x: left, y: top, width: right - left, height: bottom - top } : undefined;
}

/** The words under a question's picture, true for any question (CounterpartKit `AskPicture.caption`). */
export function askCaption(ask: { photo?: string; region?: Region } | undefined): string {
  if (!ask?.photo) return "Your project’s picture. No picture came with this question.";
  return clampRegion(ask.region) ? "The outlined part is what this question is about." : "The picture that goes with this question.";
}

/** The scan frames a strip shows: the first, the last and evenly between; 130 give 0, 32, 65, 97, 129 on every client. */
export function scanSample(count: number, shown = 5): number[] {
  if (count <= shown) return Array.from({ length: count }, (_, i) => i);
  if (shown <= 1) return [0];
  return Array.from({ length: shown }, (_, i) => Math.floor((i * (count - 1) + Math.floor((shown - 1) / 2)) / (shown - 1)));
}

export const scanWords = (count: number) => (count === 1 ? "1 photo" : `${count} photos`);

/** The kinds of question this build knows how to answer (contracts `AskSchema.kind`). */
export const KNOWN_ASK_KINDS = ["closeup", "file", "choice", "region", "scale", "sizes"];

/** One field of a size question: the companion's label and number, and what the field holds now. */
export interface SizeField {
  id: string;
  label: string;
  from: string;
  product?: string;
  reference?: string;
  asked: number;
  text: string;
}

/** A number as a person types it: no trailing ".0", at most two decimals (CounterpartKit `AskSizesForm.text`). */
export function sizeText(mm: number): string {
  return String(Math.round(mm * 100) / 100);
}

/** The fields of a size question, prefilled; undefined when the question isn't one (CounterpartKit `AskSizesForm`). */
export function sizeFields(ask: Pick<Ask, "kind" | "sizes"> | undefined): SizeField[] | undefined {
  if (ask?.kind !== "sizes" || !ask.sizes?.length) return undefined;
  return ask.sizes.map((size) => ({ id: size.id, label: size.label, from: size.from, ...(size.product ? { product: size.product } : {}),
    ...(size.reference ? { reference: size.reference } : {}), asked: size.mm, text: sizeText(size.mm) }));
}

/** The person typed or edited this number (anything but the prefilled text, spaces aside). Untouched, it is the
 *  computer's number accepted, never a measurement (#622; CounterpartKit `AskSizesForm.Field.measured`). */
export function sizeMeasured(field: SizeField): boolean {
  return field.text.trim() !== sizeText(field.asked);
}

function millimetres(text: string): number | undefined {
  const typed = text.trim().replace(",", ".");
  if (!typed || !/^\d+(\.\d+)?$/.test(typed)) return undefined;
  const mm = Number(typed);
  return Number.isFinite(mm) && mm > 0 && mm <= 10_000 ? mm : undefined;
}

/** What to send: every field that holds a number. Undefined while a filled field isn't a number, or none is filled.
 *  A field left blank is a size the person doesn't know: it is left out, never sent as accepted. */
export function sizesAnswer(fields: SizeField[]): { id: string; mm: number }[] | undefined {
  const sizes: { id: string; mm: number }[] = [];
  for (const field of fields) {
    if (!field.text.trim()) continue;
    const mm = millimetres(field.text);
    if (mm === undefined) return undefined;
    sizes.push({ id: field.id, mm });
  }
  return sizes.length ? sizes : undefined;
}

/** What goes with any other answer sent from the same card (CounterpartKit `AskSizesForm.carried`): the numbers as
 *  they stand; "none" when every field is blank; "invalid" while a filled field isn't a number. */
export function sizesCarried(fields: SizeField[]): { id: string; mm: number }[] | "none" | "invalid" {
  return sizesAnswer(fields) ?? (fields.every((field) => !field.text.trim()) ? "none" : "invalid");
}

/** The answer's params for the companion: the numbers, and `measured`, the ids the person typed or edited (contracts
 *  `SizesAnswerSchema`, #622). Undefined while nothing can be sent. */
export function sizesParams(fields: SizeField[]): { sizes: { id: string; mm: number }[]; measured: string[] } | undefined {
  const sizes = sizesAnswer(fields);
  if (!sizes) return undefined;
  return { sizes, measured: fields.filter((field) => sizes.some((size) => size.id === field.id) && sizeMeasured(field)).map((field) => field.id) };
}

/** False for a kind this build doesn't know: the card shows the question and says to update, and offers no answer
 *  at all (CounterpartKit `Ask.answerable`). A question with no kind is from a companion older than kinds. */
export const askAnswerable = (ask: Pick<Ask, "kind">) => !ask.kind || KNOWN_ASK_KINDS.includes(ask.kind);

/** Nothing was typed: the button says Confirm, and every number goes as accepted. */
export const sizesUnchanged = (fields: SizeField[]) => !fields.some(sizeMeasured);

/** Where a published size was published, short: a link's site (without "www."), or the document's name as given. */
function sizePlace(reference: string | undefined): string | undefined {
  const trimmed = reference?.trim();
  if (!trimmed) return undefined;
  const host = /^https?:\/\/([^/?#:]+)/i.exec(trimmed)?.[1]?.toLowerCase();
  return host?.replace(/^www\./, "") || trimmed;
}

/** Under a field: where the computer's number came from (#622; CounterpartKit `AskSizesForm.source`, in this client's
 *  words). A published one names the product it is for and where it was published; a source this build doesn't know
 *  reads as an estimate, never as the scan or the maker's. */
export function sizeSource(from: string, product?: string, reference?: string): string {
  if (from === "published") {
    const named = product?.trim();
    if (!named) return "Published size, product not named";
    const place = sizePlace(reference);
    return place ? `Published for ${named} · ${place}` : `Published for ${named}`;
  }
  return from === "scan" ? "Read from your scan" : "Your computer's estimate, not measured";
}
/** The line under a project's title in the list grouped by phase (CounterpartKit `ProjectWords.row`). */
export function rowWords(p: Project): string {
  return p.status?.detail?.trim() || words(p);
}

/** A pass in the project's history: how it ended in the companion's words (`passes[].words`), or that it is running. */
export function passHeading(pass: Pick<Pass, "words" | "endedAtMs" | "status">, index: number): string {
  return `Pass ${index + 1} · ${passWords(pass) ?? "Working"}`;
}

/** How an ended pass is worded: the companion's `words`, or for an older companion its status worded here
 *  (CounterpartKit `Pass.endingWords`). Undefined while it runs. */
export function passWords(pass: Pick<Pass, "words" | "endedAtMs" | "status">): string | undefined {
  if (!pass.endedAtMs) return undefined;
  if (pass.words) return pass.words;
  if (pass.status === "needs_closeup") return "Asked you a question";
  if (pass.status === "interrupted") return "Stopped when Counterpart restarted";
  if (pass.status === "cancelled") return "Cancelled";
  if (!pass.status || pass.status === "done") return "Finished";
  return pass.status.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

/** The words that started a pass, when it was a change the person asked for (CounterpartKit `requestedChange`):
 *  a note with or without photos, or from a companion older than triggers. Never the first request or an answer
 *  to a question, whose note the companion composes. */
export function requestedChange(pass: Pick<Pass, "note" | "trigger">): string | undefined {
  const note = pass.note?.trim();
  if (!note || !(pass.trigger === undefined || pass.trigger === "changes" || pass.trigger === "late-photos")) return undefined;
  return note;
}

/** How an ended pass left things (CounterpartKit `Pass.ending`): finished, stopped to ask, or stopped short. */
export function passEnding(pass: Pick<Pass, "endedAtMs" | "status">): "finished" | "asked" | "stopped" | undefined {
  if (!pass.endedAtMs) return undefined;
  if (pass.status === "needs_closeup" || pass.status === "needs_file") return "asked";
  if (pass.status === "capped" || pass.status === "failed" || pass.status === "interrupted" || pass.status === "cancelled") return "stopped";
  return "finished";
}

/** The mark beside a stage. The last stage carries how the pass ended: asked or stopped is never a tick. */
export function stageMark(pass: Pick<Pass, "endedAtMs" | "status" | "stages">, index: number): string {
  const stage = pass.stages?.[index];
  const ending = index === (pass.stages?.length ?? 0) - 1 ? passEnding(pass) : undefined;
  if (ending === "asked") return "?";
  if (ending === "stopped") return "✕";
  return stage?.endedAtMs ? "✓" : "◌";
}

/**
 * What a project's page leads with and what else it offers, as one decision: the port of CounterpartKit
 * `PageActions`. One filled control, `main`; an action appears once; Print is in the bar only where `printPlace` is
 * "bar", filled only when it is `main`, and in the failed card under its true name otherwise. Held to the shared
 * table `main-actions.json`.
 */
export interface PageActions {
  main?: "scan" | "finishSending" | "confirmSizes" | "openCamera" | "chooseFile" | "review" | "print" | "openPrinting" | "itWorks" | "retry";
  others: string[];
  printWords?: string;
  printPlace?: "bar" | "card";
  printNote?: string;
}
const PRINT_NOTES: Record<string, string> = {
  "Print the last version": "Your last version is still here.",
  "Print Again": "The same file is sent to the printer again.",
};
/** The project page's actions and its "Did it fit?" question, from what this computer's companion says it keeps
 *  (review of #527 part 4, S1): without `projectSettings` (or before it is known) a finished print asks nothing and
 *  Print leads. */
export function projectPage(p: Project, capabilities: Record<string, unknown> | undefined, sending = false) {
  const keeps = capabilities?.projectSettings === true;
  return { page: pageActions(p, sending, keeps), fit: keeps ? didItFitQuestion(p) : undefined };
}

/** `projectSettings`: the Mac keeps a project's status; on an older Mac a printed project asks nothing and Print leads (review S2). */
export function pageActions(p: Project, sending = false, projectSettings = true): PageActions {
  const made = p.current ? [p.print?.uncertain ? "printChecked" : "print", "correct"] : [];
  const printing = (main: PageActions["main"], others: string[], printWords: string, printPlace: "bar" | "card"): PageActions => {
    if (!p.current) return { main: main === "print" ? undefined : main, others: others.filter((a) => a !== "print" && a !== "printChecked") };
    return { main, others, printWords, printPlace, ...(PRINT_NOTES[printWords] ? { printNote: PRINT_NOTES[printWords] } : {}) };
  };
  const correct = made.filter((a) => a === "correct");
  // Marked Works: Done, whatever state it was marked in.
  if (p.state === "confirmed" || p.status?.phase === "confirmed") return printing("print", p.current ? ["correct"] : [], "Print Another", "bar");
  switch (p.state) {
    case "new": {
      if (sending) return { others: [] };
      if (p.scan || p.capture?.length || p.photos.length) return { main: "finishSending", others: [] };
      return { main: "scan", others: p.instructions?.trim() ? ["attachPhotos", "makeIt"] : ["attachPhotos"] };
    }
    // No Print while a change is being made: the version shown is the one they asked to change.
    case "touching-up": return { others: [] };
    case "needs-closeup": {
      const ask = p.ask;
      if (ask && !askAnswerable(ask)) return { others: [] };
      if (sizeFields(ask)) return { main: "confirmSizes", others: ["openCamera"] };
      if (ask?.type === "file") return { main: "chooseFile", others: [] };
      if (ask?.type === "choice") return { others: [] };
      return { main: "openCamera", others: ["attachPhotos", "bestGuess"] };
    }
    case "ready": return printing("print", correct, "Print", "bar");
    case "printing": return { main: p.printConfirmation ? "review" : "openPrinting", others: [] };
    case "printed": {
      if (projectSettings && didItFitQuestion(p)) return printing("itWorks", ["needsChanges", ...made], "Print Another", "bar");
      return printing("print", correct, p.print?.monitor?.endState === "done" ? "Print Another" : "Print", "bar");
    }
    case "sent": return printing("print", correct, "Print", "bar");
    case "failed": {
      // A pass stopped: with an earlier result, that result still prints, from the card, under its true name.
      if (!p.current) return { main: "retry", others: ["correct"] };
      if (p.canRetryCleanup) return printing("retry", made, "Print the last version", "card");
      // The print failed and the model is fine: the same file goes again; refused before send is not "again".
      if (p.print) return printing("print", correct, p.print.dispatchedAt ? "Print Again" : "Print", "card");
      // A pass failed for good. Nothing leads: a filled "Print the last version" would steer the person to print the
      // very version they asked to change. It is offered plain; Ask for changes stays.
      return printing(undefined, made, "Print the last version", "card");
    }
    default: return { others: [] };
  }
}

/**
 * The printer a saved id stands for now: itself, or the printer it became under its other MCP's id (review F2), or one of
 * the catalog's `aliases` for it (S4), as the print sheet, iOS and the Mac resolve it.
 */
export function resolvedPrinter<P extends { id: string; mcps?: { destinationId: string }[]; aliases?: string[] }>(printers: P[], id: string | undefined) {
  if (!id) return undefined;
  return printers.find((x) => x.id === id) ?? printers.find((x) => x.mcps?.some((m) => m.destinationId === id) || x.aliases?.includes(id));
}

/** Whether a catalog has `id`, or the printer it stands for now, as its default (#913). */
export function isDefaultPrinter(catalog: PrinterCatalog, id: string) {
  const printer = resolvedPrinter(catalog.destinations, id);
  return !!printer && printer.id === resolvedPrinter(catalog.destinations, catalog.defaultDestinationId)?.id;
}

/**
 * "Make something else from this scan" (things-and-versions design §3.3), ported word for word from CounterpartKit's
 * `ScanLineage`: which projects offer it, where a project's scan came from, and what else was made from it.
 */
export const MAKE_FROM_SCAN = "Make something else from this scan";
export const USE_EXISTING_SCAN = "Use a scan you already have";
export const FIT_CHOICE = "Make something that fits this";
export const COPY_CHOICE = "Copy this object";
/** The companion has this project's scan, whatever the project's kind. */
export function canMakeFromScan(p: Pick<Project, "scan">) {
  return !!p.scan;
}
export interface LineageLink { id: string; title: string; exists: boolean }
export function scanLineage(p: Project, projects: Project[]) {
  const live = p.scanFrom ? projects.find((x) => x.id === p.scanFrom!.id) : undefined;
  const from: LineageLink | undefined = p.scanFrom
    ? { id: p.scanFrom.id, title: live?.title ?? p.scanFrom.title, exists: !!live }
    : undefined;
  const made: LineageLink[] = projects
    .filter((x) => x.scanFrom?.id === p.id && x.id !== p.id)
    .sort((a, b) => b.createdAtMs - a.createdAtMs)
    .map((x) => ({ id: x.id, title: x.title, exists: true }));
  const fromLine = from
    ? from.exists ? `Uses the scan from “${from.title}”` : `Uses the scan from “${from.title}”, since deleted`
    : undefined;
  const madeLine = made.length === 0 ? undefined
    : made.length === 1 ? `Also made from this scan: “${made[0]!.title}”`
    : `Also made from this scan: ${made.length} projects`;
  return { from, made, fromLine, madeLine };
}
/** The scans New offers, newest first. */
export function scansToReuse(projects: Project[]) {
  return projects.filter(canMakeFromScan).sort((a, b) => b.createdAtMs - a.createdAtMs);
}
/** "scanned Nov 4", under a scan's project name in New. */
export function scannedLine(p: Pick<Project, "createdAtMs">, timeZone?: string) {
  return `scanned ${new Date(p.createdAtMs).toLocaleDateString("en-US", { month: "short", day: "numeric", ...(timeZone ? { timeZone } : {}) })}`;
}

/**
 * New's "Exact size" for a fit made from a kept scan, word for word from CounterpartKit's `ProjectFit.SizeSource` and
 * `FitChoice` (the iPhone's and the Mac's): it starts on "Use scan", since the scan is the thing the new part must fit.
 */
export type FitSizeSource = "lookup" | "measured" | "scan";
export const FIT_SIZE_SOURCES: readonly (readonly [FitSizeSource, string])[] = [["lookup", "Look up"], ["measured", "I measured"], ["scan", "Use scan"]];
export function fitSizeDetail(source: FitSizeSource, computer = "your computer") {
  const named = computer.charAt(0).toUpperCase() + computer.slice(1);
  if (source === "lookup") return `${named} identifies it, finds the maker's published size, and asks “I found this exact size — is that right?” before designing to it.`;
  if (source === "measured") return "Measure the outside of the real thing. Leave a side blank if you don't know it.";
  return `Uses the scan's size as an estimate. Best for loose holders; ${computer} says the clearance it allowed.`;
}
export interface FitChoice { source: FitSizeSource; longest: string; middle: string; shortest: string }
export const newFitChoice = (): FitChoice => ({ source: "scan", longest: "", middle: "", shortest: "" });
const SIDES = ["longest", "middle", "shortest"] as const;
/** The sides typed as positive millimetres (a comma decimal too); blank sides are unknown. */
export function measuredSizes(c: FitChoice) {
  return SIDES.flatMap((edge) => {
    const text = c[edge].trim();
    const mm = Number(text.replace(",", "."));
    return text && Number.isFinite(mm) && mm > 0 && mm <= 10_000 ? [{ id: edge, label: `${edge} side`, mm }] : [];
  });
}
/** What is still needed before Send, in words; undefined when nothing is. */
export function fitMissing(c: FitChoice) {
  if (c.source !== "measured") return undefined;
  const typed = SIDES.filter((edge) => c[edge].trim()).length;
  return typed > 0 && measuredSizes(c).length === typed ? undefined : "Enter at least one measurement in millimetres.";
}
/** `objects.makeFromScan`'s parameters: `fit` only with a fit's words, as the iPhone and the Mac send it. */
export type NewProjectKind = "fit" | "copy" | "published";

/**
 * What New project sends (#867): a kind only when the person chose one. With none chosen the companion decides from
 * the words and files, so "A replica of …" becomes a copy, never a fit the picker happened to start on.
 */
export function newProjectParams(instructions: string, kind: NewProjectKind | undefined, url: string, destinationId?: string) {
  return {
    instructions,
    ...(kind ? { kind } : {}),
    ...(kind === "published" ? { url } : {}),
    ...(destinationId ? { destinationId } : {}),
  };
}

export function makeFromScanParams(id: string, kind: "fit" | "copy", instructions: string, choice: FitChoice, destinationId?: string, deferStart?: boolean, reasoningEffort?: string) {
  const words = instructions.trim();
  const measured = choice.source === "measured" ? measuredSizes(choice) : [];
  const fit = kind === "fit" && words && !(choice.source === "measured" && !measured.length)
    ? { sizeSource: choice.source, ...(choice.source === "measured" ? { measured } : {}) } : undefined;
  return {
    id,
    kind,
    ...(words ? { instructions: words } : {}),
    ...(fit ? { fit } : {}),
    ...(destinationId ? { destinationId } : {}),
    ...(deferStart ? { deferStart: true } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
  };
}

export const spoolLabels = {
  material: ["Material", 48],
  name: ["Spool name", 80],
  vendor: ["Vendor", 64],
  finish: ["Finish", 48],
  basePreset: ["Base preset", 200],
  filamentId: ["Filament ID", 32],
  notes: ["Notes", 240],
} as const;
export function spareProblem(draft: SpareFilamentDraft) {
  for (const key of Object.keys(spoolLabels) as (keyof typeof spoolLabels)[]) {
    const value = draft[key]?.trim() ?? "";
    const [label, max] = spoolLabels[key];
    if (
      (key === "material" && !value) ||
      value.length > max ||
      /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value)
    )
      return `Enter 1–${max} printable characters for ${label.toLowerCase()}.`;
    if (key === "filamentId" && value && !/^[A-Za-z0-9_-]+$/.test(value))
      return "Use letters, numbers, hyphens or underscores for the filament ID.";
  }
  if (!/^#[0-9a-f]{6}([0-9a-f]{2})?$/i.test(draft.colour))
    return "Enter a color as #RRGGBB or #RRGGBBAA.";
  if (draft.opacity !== undefined && !["opaque", "translucent", "clear"].includes(draft.opacity))
    return "Choose an opacity.";
  if (draft.source !== undefined && !["manual", "preset", "slicer-import"].includes(draft.source))
    return "Unknown profile source.";
  const s = draft.settings;
  if (!s) return;
  for (const [key, value] of Object.entries(s)) {
    if (value === undefined) continue;
    if (key === "wipe") {
      if (value !== null && typeof value !== "boolean") return "Choose a wipe setting.";
      continue;
    }
    if (!Object.hasOwn(filamentFields, key)) return "Unknown slicer setting.";
    const rule = filamentFields[key as keyof typeof filamentFields];
    if (value === null && "nullable" in rule) continue;
    if (
      typeof value !== "number" ||
      !Number.isFinite(value) ||
      value < rule.min ||
      value > rule.max ||
      ("integer" in rule && !Number.isInteger(value))
    )
      return `${rule.label} must be ${"integer" in rule ? "a whole number " : ""}between ${rule.min} and ${rule.max}.`;
  }
  if (
    s.nozzleTempMax !== undefined &&
    [s.nozzleTempMin, s.nozzleTempInitial, s.nozzleTemp].some(
      (n) => n !== undefined && n > s.nozzleTempMax!,
    )
  )
    return "Minimum and printing temperatures cannot exceed the maximum nozzle temperature.";
  if (s.fanMinSpeed !== undefined && s.fanMaxSpeed !== undefined && s.fanMinSpeed > s.fanMaxSpeed)
    return "Minimum fan speed cannot exceed maximum fan speed.";
}

export function opacityFor(colour: string, explicit?: FilamentOpacity): FilamentOpacity {
  const alpha = colour.length === 9 ? parseInt(colour.slice(7), 16) : 255;
  return explicit ?? (alpha === 0 ? "clear" : alpha < 240 ? "translucent" : "opaque");
}
export function tintedColour(colour: string, opacity: FilamentOpacity) {
  if (opacity === "clear") return "#00000000";
  const rgb = /^#[0-9a-f]{6}/i.test(colour) ? colour.slice(0, 7) : "#808080";
  return (
    opacity === "opaque" ? rgb : opacityFor(colour) === "translucent" ? colour : rgb + "80"
  ).toUpperCase();
}
export function fromPreset(p: FilamentPreset): SpareFilamentDraft {
  return {
    name: p.displayName.slice(0, 80),
    vendor: p.vendor.slice(0, 64),
    material: p.material,
    opacity: p.defaultOpacity,
    colour: tintedColour(p.defaultColour ?? "#808080", p.defaultOpacity),
    source: "preset",
    basePreset: p.id,
    filamentId: p.filamentId,
    settings: { ...p.settings },
  };
}
export function slicerSummary(s?: FilamentSlicerSettings) {
  if (!s) return "";
  const bed =
    s.bedTempTextured ??
    s.bedTempSmooth ??
    s.bedTempCool ??
    s.bedTempSuperTack ??
    s.bedTempEng ??
    s.bedTempTexturedInitial;
  const temps = [s.nozzleTemp ?? s.nozzleTempInitial, bed]
    .filter((n) => n !== undefined)
    .map((n) => n + "°C")
    .join(" / ");
  return [temps, s.maxVolumetricSpeed && s.maxVolumetricSpeed + " mm³/s"].filter(Boolean).join(" · ");
}

// Mirror the companion's polymer families for display. It checks the live spool again at dispatch.
export function polymerFamily(material: string) {
  const name = material.trim().toUpperCase().replace(/\s+/g, " ");
  const composite = /^(PLA|PET[- ]?G|ABS|ASA|PA(?:6|12|HT)?)[- ]?(CF|GF)\b/.exec(name);
  if (composite) {
    const base = composite[1].startsWith("PA") ? "PA" : composite[1].startsWith("PET") ? "PETG" : composite[1];
    return base === "ABS" ? "ABS-GF" : base + "-CF";
  }
  if (/^(PA|PA6|PA12|PAHT|NYLON)\b/.test(name)) return "PA";
  if (/^PET[- ]?G\b/.test(name)) return "PETG";
  return /^(PLA|TPU|ABS|ASA|PC|PVA|BVOH|HIPS|PP)\b/.exec(name)?.[1] ?? name;
}

export interface ObjectListSnapshot {
  snapshot?: string;
  objects: Project[];
}

export interface ObjectListReply {
  objects: Project[];
  snapshot?: string;
  base?: string;
  order?: string[];
  objectsAvailable?: boolean;
}

/**
 * Merges a full or incremental (`since` / `base` / `order`) `objects.list` reply against `prior`,
 * matching Mac `Published.swift` `ProjectList.init(_:against:)`. Returns `undefined` if a delta
 * reply is inconsistent so the caller falls back to a full `objects.list` fetch.
 */
export function applyObjectList(
  reply: ObjectListReply,
  prior?: ObjectListSnapshot,
): ObjectListSnapshot | undefined {
  if (!Array.isArray(reply?.objects)) return undefined;
  if (reply.base) {
    if (!prior || !prior.snapshot || reply.base !== prior.snapshot || !Array.isArray(reply.order) || !reply.snapshot) {
      return undefined;
    }
    if (
      reply.base === reply.snapshot &&
      reply.objects.length === 0 &&
      prior.objects.length === reply.order.length &&
      prior.objects.every((item, i) => item.id === reply.order![i])
    ) {
      return prior;
    }
    const kept = new Set(reply.order);
    if (kept.size !== reply.order.length) return undefined;
    const byId = new Map<string, Project>();
    for (const item of prior.objects) {
      if (kept.has(item.id)) byId.set(item.id, item);
    }
    const changed = new Set<string>();
    for (const item of reply.objects) {
      if (!item?.id || !kept.has(item.id) || changed.has(item.id)) return undefined;
      changed.add(item.id);
      byId.set(item.id, item);
    }
    const merged: Project[] = [];
    for (const id of reply.order) {
      const entry = byId.get(id);
      if (!entry) return undefined;
      merged.push(entry);
    }
    return { snapshot: reply.snapshot, objects: merged };
  }
  if (reply.order !== undefined) return undefined;
  const seen = new Set<string>();
  for (const item of reply.objects) {
    if (!item?.id || seen.has(item.id)) return undefined;
    seen.add(item.id);
  }
  return { snapshot: reply.snapshot, objects: reply.objects };
}

export function plateEligible(project: Project) {
  const model = project.current?.model;
  const lower = model?.toLowerCase();
  return ["ready", "printed", "confirmed", "sent", "failed"].includes(project.state)
    && !project.current?.draft && !printNeedsCheck(project)
    && (lower?.endsWith(".stl") === true || lower?.endsWith(".3mf") === true)
    && !model!.startsWith("/")
    && !model!.split("/").some((part) => !part || part === "." || part === "..");
}

export interface PlatePick {
  key: number;
  project: Project;
  group: symbol;
}

// Pick order sets color numbering. A group's identity survives removing its first member.
export function plateItems(
  selection: Map<Project, symbol> | readonly PlatePick[],
  shared: boolean,
): PlateLayoutItem[] {
  const numbers = new Map<symbol, number>();
  const entries =
    selection instanceof Map
      ? Array.from(selection, ([project, group]) => ({ project, group }))
      : selection;
  return entries.map(({ project: { id, updatedAtMs }, group }) => {
    if (!numbers.has(group)) numbers.set(group, numbers.size + 1);
    return { id, updatedAtMs, filament: shared ? 1 : numbers.get(group)! };
  });
}

export interface StageTint {
  hex: string;
  alpha: number;
  opacity: FilamentOpacity;
}

const NEUTRAL_STAGE_HEX = "#94949A";

function normalizedSixHex(raw?: string): string | undefined {
  if (!raw) return undefined;
  const match = /^#?([0-9a-fA-F]{6})/.exec(raw.trim());
  return match ? match[1]!.toUpperCase() : undefined;
}

/** Converts a spool or library colour + opacity into a visible 3D stage tint (frosted crystal for clear, dark-floored for opaque/translucent). */
export function stageTint(colour?: string, opacity?: FilamentOpacity): StageTint {
  const resolved = colour ? opacityFor(colour, opacity) : (opacity ?? "opaque");
  if (resolved === "clear") {
    return { hex: "#DCE6F2", alpha: 0.32, opacity: "clear" };
  }
  const six = normalizedSixHex(colour);
  if (!six) return { hex: NEUTRAL_STAGE_HEX, alpha: 1, opacity: "opaque" };
  const hex = drawnColour(`#${six}`);
  return { hex, alpha: resolved === "translucent" ? 0.62 : 1, opacity: resolved };
}

/** The multi-part meshes belonging to the currently selected plate (0-based plate matching). */
export function activePlateParts(
  project: Project,
  frozenPlateId?: string,
): NonNullable<NonNullable<Project["current"]>["parts"]> {
  const all: unknown = project.current?.parts;
  if (!Array.isArray(all) || !all.length) return [];
  const readable = (
    part: unknown,
  ): part is NonNullable<NonNullable<Project["current"]>["parts"]>[number] => {
    if (!part || typeof part !== "object") return false;
    const { mesh, plate } = part as { mesh?: unknown; plate?: unknown };
    return (
      typeof mesh === "string" &&
      !!mesh &&
      !mesh.startsWith("/") &&
      !mesh.split("/").includes("..") &&
      (plate === undefined || (typeof plate === "number" && Number.isInteger(plate)))
    );
  };
  if (!all.every(readable)) return [];
  const plates = project.plates ?? [];
  const platePos =
    plates.length > 1
      ? (() => {
          const idx = frozenPlateId
            ? plates.findIndex((p) => p.id === frozenPlateId)
            : plates.findIndex((p) => p.selected);
          return idx >= 0 ? idx : undefined;
        })()
      : project.kind === "published"
        ? project.publishedSelection?.plateIndex
        : undefined;
  return all.filter((part) => platePos === undefined || part.plate === undefined || part.plate === platePos);
}

/**
 * Resolves which colour-mapping filament index drives a 3MF part:
 * 1. Explicit MCP `part.filament` index FIRST
 * 2. Trimmed case-insensitive `part.name` match
 * 3. Normalized 6-hex `part.colour` match
 * 4. Positional fallback within `filaments`
 */
export function matchPartFilamentIndex(
  part: { name?: string; colour?: string; filament?: number },
  orderIndex: number,
  filaments: import("./types").ColourMapping["filaments"],
): number | undefined {
  if (typeof part.filament === "number" && Number.isInteger(part.filament)) {
    const exact = filaments.find((f) => f.index === part.filament);
    return exact ? exact.index : part.filament;
  }
  if (!filaments.length) return undefined;
  const partName = part.name?.trim().toLowerCase();
  if (partName) {
    const byName = filaments.find((f) => f.name?.trim().toLowerCase() === partName);
    if (byName) return byName.index;
  }
  const partHex = normalizedSixHex(part.colour);
  if (partHex) {
    const byColour = filaments.find((f) => normalizedSixHex(f.colour) === partHex);
    if (byColour) return byColour.index;
  }
  return filaments[Math.min(orderIndex, filaments.length - 1)]?.index;
}

/** Resolves instantaneous per-part 3D stage tints from active colour mapping + chosen spools/profiles. */
export function resolvePartTints(
  parts: readonly { name?: string; colour?: string; filament?: number }[],
  filaments: import("./types").ColourMapping["filaments"],
  chosenByFilamentIndex: Record<number, { colour: string; opacity?: FilamentOpacity } | undefined>,
): StageTint[] {
  return parts.map((part, orderIndex) => {
    const matched = matchPartFilamentIndex(part, orderIndex, filaments);
    const chosen = matched !== undefined ? chosenByFilamentIndex[matched] : undefined;
    if (chosen) return stageTint(chosen.colour, chosen.opacity);
    if (part.colour) return stageTint(part.colour);
    return { hex: NEUTRAL_STAGE_HEX, alpha: 1, opacity: "opaque" };
  });
}

/**
 * Inspects the companion's `printers.setSlot` reply: only reports success when `result.status` is
 * "applied", "unchanged", or absent (older mocks). Surfaces `result.message` as an error/warning
 * when `status` is "mismatch", "unconfirmed", or any other non-confirmed state.
 */
export function slotUpdateOutcome(reply: { result?: unknown; spools?: unknown }): {
  ok: boolean;
  text: string;
} {
  const res =
    reply.result && typeof reply.result === "object"
      ? (reply.result as { status?: unknown; message?: unknown })
      : undefined;
  const status = typeof res?.status === "string" ? res.status.trim().toLowerCase() : undefined;
  const msg = typeof res?.message === "string" && res.message.trim() ? res.message.trim() : undefined;
  if (!status || status === "applied" || status === "unchanged") {
    return {
      ok: true,
      text: reply.spools ? "Slot updated." : "Slot updated. Refresh to verify the reported spools.",
    };
  }
  if (msg) return { ok: false, text: msg };
  if (status === "mismatch") {
    return {
      ok: false,
      text: "The printer reported a different spool than requested. Check the slot and try again.",
    };
  }
  if (status === "unconfirmed") {
    return {
      ok: false,
      text: "The printer didn’t confirm the slot update. Refresh to check the slot.",
    };
  }
  return { ok: false, text: "Couldn’t confirm the slot update." };
}
