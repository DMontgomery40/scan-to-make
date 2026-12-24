import { designChanged } from "./domain";
import type { DesignVersion, Plate, PrintAttempt, Project } from "./types";

/**
 * A project's designs and prints (#616 slice 1), ported from CounterpartKit `DesignHistory` so the words and the rules
 * are the iPhone's and the Mac's. The page's design is the one `current.designId` names, else the last of `versions`.
 * `packages/contracts/fixtures/project-versions.json` is read by Kit, the contracts and `domain.test.ts`.
 */

/** "Nov 4", in this computer's time zone, as the Mac's words write it. */
export function designDate(at: number, timeZone?: string): string {
  return new Date(at).toLocaleDateString("en-US", { month: "short", day: "numeric", ...(timeZone ? { timeZone } : {}) });
}

/** How a person points at a design (DESIGN.md §2): its pass's first sentence, else its date. */
export function designLabel(version: DesignVersion, timeZone?: string): string {
  const line = version.result.summary?.split("\n")[0]?.trim();
  if (!line) return designDate(version.sealedAtMs, timeZone);
  const end = line.indexOf(". ");
  return end < 0 ? line : line.slice(0, end) + ".";
}

/**
 * The page's own design among `versions`: undefined for one not kept there yet, which is never the newest kept one
 * whatever its file. An older companion doesn't name it, and shows its newest.
 */
export function pageDesign(p: Project): DesignVersion | undefined {
  const id = p.current?.designId;
  return id === undefined ? p.versions?.at(-1) : p.versions?.find((v) => v.id === id);
}
/** A stopped pass can return to a saved design that has a later sibling. */
export function hasNewerVersion(p: Project): boolean {
  const current = pageDesign(p);
  return !!current && current.id !== p.versions?.at(-1)?.id;
}

/** Every saved design except the one on the page, oldest first. */
function otherDesigns(p: Project): DesignVersion[] {
  const page = pageDesign(p)?.id;
  return (p.versions ?? []).filter((v) => v.id !== page);
}

export function attempts(p: Project, version: DesignVersion): PrintAttempt[] {
  return (p.prints ?? []).filter((attempt) => attempt.versionId === version.id);
}

/** When this design was printed: its own answer, else its latest attempt that finished. */
export function printedAt(p: Project, version: DesignVersion): number | undefined {
  if (version.printedAtMs !== undefined) return version.printedAtMs;
  const done = attempts(p, version)
    .filter((attempt) => attempt.monitor?.endState === "done")
    .map((attempt) => {
      const ended = attempt.monitor?.endedAt ? Date.parse(attempt.monitor.endedAt) : NaN;
      return Number.isFinite(ended) ? ended : attempt.startedAtMs;
    });
  return done.length ? Math.max(...done) : undefined;
}

/** Attempts on this design whose end was never kept (made before attempts were recorded; their frames survive). */
export function unknownEnds(p: Project, version: DesignVersion): number {
  return attempts(p, version).filter((attempt) => attempt.monitor?.endState === undefined).length;
}

export function designHistory(p: Project, timeZone?: string) {
  const others = otherDesigns(p);
  const printed = (v: DesignVersion) => printedAt(p, v) !== undefined;
  return {
    /** Every design printed or answered It works, newest first (the page's own included: it is printed too). */
    have: [...(p.versions ?? [])].reverse().filter((v) => printed(v) || v.outcome === "works"),
    /** Sealed designs never printed, newest first, without the one on the page's own stage. */
    earlier: [...others].reverse().filter((v) => !printed(v) && v.outcome !== "works"),
    /** A project with one design reads exactly as before: no sections. One kept beside a page not kept yet makes two. */
    showsSections: others.length > 0,
    printedLine: (v: DesignVersion) => printedLine(p, v, timeZone),
    outcomeLine: (v: DesignVersion) => outcomeLine(p, v),
    label: (v: DesignVersion) => designLabel(v, timeZone),
  };
}

export function printedLine(p: Project, version: DesignVersion, timeZone?: string): string {
  const at = printedAt(p, version);
  if (at === undefined) {
    if (version.outcome === "works") return "Printed";
    // Never "not printed" for a design that went to the printer: say what is known (#616, the hanger's Nov 4 design).
    const tries = attempts(p, version).length, unknown = unknownEnds(p, version);
    if (unknown > 0)
      return `Sent to the printer ${tries === 1 ? "once" : `${tries} times`} · how ${tries === 1 ? "it" : "they"} ended wasn’t kept`;
    if (tries > 0) return `Not printed · ${tries === 1 ? "1 try" : `${tries} tries`} didn’t finish`;
    return "Not printed yet";
  }
  const printer = attempts(p, version).filter((attempt) => attempt.monitor?.endState === "done").at(-1)?.destination?.name;
  return [`Printed ${designDate(at, timeZone)}`, printer].filter(Boolean).join(" · ");
}

export function outcomeLine(p: Project, version: DesignVersion): string {
  if (version.outcome === "works") return "It works";
  if (version.outcome === "needs-changes") return "Needs changes";
  return printedAt(p, version) === undefined ? "Ready to print" : "Did it fit?";
}

const RUNNING_OR_WAITING = ["new", "touching-up", "needs-closeup", "printing", "failed", "sent", "confirmed", "printed"];
/**
 * The one case the list line changes (DESIGN.md §3.1): the page's design is unprinted and unanswered while another
 * one was printed. Every other project keeps today's words; Done stays Done. A companion that knows designs writes this
 * line itself (`status.text`); this is only for a project whose companion wrote none.
 */
export function twoTruthsLine(p: Project, timeZone?: string): string | undefined {
  const page = pageDesign(p);
  if (page && (page.outcome !== undefined || printedAt(p, page) !== undefined)) return undefined;
  if (RUNNING_OR_WAITING.includes(p.state)) return undefined;
  const earlier = otherDesigns(p).map((v) => printedAt(p, v)).filter((at): at is number => at !== undefined);
  const title = hasNewerVersion(p) ? "Ready · another design printed" : "New one ready · printed";
  return earlier.length ? `${title} ${designDate(Math.max(...earlier), timeZone)}` : undefined;
}

/** Activity's mark on the pass that sealed a design: "This became the Nov 4 design" (only with two or more designs). */
export function sealedLine(p: Project, passStartedAtMs: number, timeZone?: string): string | undefined {
  if (!otherDesigns(p).length) return undefined;
  const version = p.versions!.find((v) => v.passStartedAtMs === passStartedAtMs);
  return version ? `This became the ${designDate(version.sealedAtMs, timeZone)} design` : undefined;
}

/**
 * A sealed design's own plates, by the bytes it was sealed from, never another design's: the project's rows for that
 * same file, else the plates sealed with the design, else those of the imported original it is. Undefined for one with
 * none. The project's rows say what printed and which is chosen for the page's design: another design of the very same
 * file takes only their names and pictures. Choosing, printing and progress read the project's own.
 */
function sealedPlates(p: Project, version: DesignVersion): Plate[] | undefined {
  const sha = version.modelSha256;
  const listed = p.plates?.filter((plate) => plate.id.startsWith(`${sha}:`));
  if (listed?.length)
    return designChanged(p, version.id)
      ? listed.map(({ id, fileIndex, plateIndex, name, fileName, thumbnail, sliced }) =>
          ({ id, fileIndex, plateIndex, name, fileName, ...(thumbnail ? { thumbnail } : {}), selected: false, sliced, status: "not-printed" }))
      : listed;
  const own = version.result.plateFile;
  const receipts = p.files?.receipts ?? [];
  const imported = receipts.findIndex((file) => file.sha256 === sha);
  const file = own?.sha256 === sha ? own : receipts[imported];
  if (!file?.plates?.length) return undefined;
  return file.plates.map((plate) => ({
    id: `${sha}:${plate.index}`, fileIndex: file === own ? 0 : imported, plateIndex: plate.index, name: plate.name,
    fileName: file.name ?? version.result.model.split("/").pop()!, ...(plate.thumbnail ? { thumbnail: plate.thumbnail } : {}),
    selected: false, sliced: plate.sliced ?? false, status: "not-printed",
  }));
}

/**
 * A view of one sealed design for the existing stage and header (Kit `Project.showingDesign`). It never goes back to
 * the companion. An unknown id, or none, is the project as it is.
 */
export function showingDesign(p: Project, id: string | undefined): Project {
  const version = id ? p.versions?.find((v) => v.id === id) : undefined;
  if (!version) return p;
  const tried = attempts(p, version);
  const last = tried.at(-1);
  const printed = printedAt(p, version) !== undefined;
  const plates = sealedPlates(p, version);
  return {
    ...p,
    current: { ...version.result, designId: version.id },
    plates,
    publishedSelection: plates?.some((plate) => plate.selected) ? p.publishedSelection : undefined,
    picture: version.picture,
    pictures: version.pictures,
    pictureStates: version.pictureStates,
    outcome: version.outcome,
    status: undefined,
    progress: undefined,
    versions: [version],
    prints: tried,
    print: last
      ? { destination: last.destination, spools: last.spools, monitor: last.monitor ? { ...last.monitor, phase: last.monitor.phase ?? "ended" } : undefined }
      : undefined,
    state: version.outcome === "works" ? "confirmed" : printed ? "printed" : unknownEnds(p, version) > 0 ? "sent" : "ready",
    updatedAtMs: version.sealedAtMs,
  };
}

/** The bar over an earlier design on the stage: "Earlier design · Printed Nov 4 · Workshop printer". */
export function viewingLine(p: Project, version: DesignVersion, timeZone?: string): string {
  return `${hasNewerVersion(p) ? "Saved design" : "Earlier design"} · ${printedLine(p, version, timeZone)}`;
}

/** The picture a design's row shows: its own picture, else its first render. Undefined shows the placeholder. */
export function designThumbnail(version: DesignVersion): string | undefined {
  return version.picture ?? version.result.renders[0];
}

/**
 * What was asked and answered in the project this one was made from (#600, Kit `ProjectConversation`): the line that
 * names it ("From “Phone mount”", with ", since deleted" once it is gone) and its entries, read-only, in time order.
 */
export interface InheritedEntry {
  id: string;
  role: "person" | "counterpart";
  text: string;
  atMs: number;
  /** Shown when more than an hour passed since the previous entry (and on the first). */
  showsTime: boolean;
}
export function inheritedConversation(p: Project, projects: Project[]) {
  const history = p.inherited;
  if (!history) return undefined;
  const live = projects.find((x) => x.id === history.from.id);
  const from = { id: history.from.id, title: live?.title || history.from.title, exists: !!live };
  let previous: number | undefined;
  const entries: InheritedEntry[] = history.items.map((item, index) => {
    const showsTime = previous === undefined || item.at - previous > 3_600_000;
    previous = item.at;
    return { id: `inherited-${index}`, role: item.who === "you" ? "person" : "counterpart", text: item.text, atMs: item.at, showsTime };
  });
  return { from, line: `From “${from.title}”${from.exists ? "" : ", since deleted"}`, entries };
}

/**
 * An earlier design's own Did it fit? (`objects.settings.set` with `versionId`, docs/protocols/objects-api.md): the
 * answer goes to that sealed design only; the project's own status stays as it is.
 */
export function designAnswer(p: Pick<Project, "id">, versionId: string, status: "works" | "needs-changes") {
  return { id: p.id, status, versionId };
}

/** What the page says while an earlier design is on the stage and the newest's actions wait. */
export const NEWEST_WAITS = "Show the newest design to print it, answer for it or ask for changes.";
/** The other design on the stage, if `viewing` names one that is not the page's own; else undefined (the page's is shown). */
export function earlierOnStage(p: Project, viewing: string | undefined): DesignVersion | undefined {
  return viewing ? otherDesigns(p).find((v) => v.id === viewing) : undefined;
}
