import {basename} from 'node:path';
import {printedOut} from '../events/words.js';
import {failedPass} from './pass-end.js';
import type {StmObject} from './store.js';
import {sameFilaments} from './versions.js';

export interface PlateIdentity {sha256: string; plateIndex: number}
export interface PlateProgress {
  status: 'not-printed' | 'preparing' | 'printing' | 'paused' | 'printed' | 'cancelled' | 'failed' | 'sent' | 'unknown';
  printId?: string;
  completedAtMs?: number;
  acknowledgedAtMs?: number;
  /** The send may have reached the printer (`print.uncertain`): printing this plate again asks "I checked the printer".
   *  A cancelled or refused send also reads "unknown" when it has no end state, but it was never sent, so it isn't this. */
  uncertain?: true;
}
export interface ProjectPlate extends PlateProgress {
  id: string; fileIndex: number; plateIndex: number; name: string; fileName: string;
  thumbnail?: string; selected: boolean; sliced: boolean;
}
/**
 * A kept file's plate goes by its file and number. A design's goes by the design too: the same file declared in other
 * colours, or judged otherwise, is another design, and one design's prints and answers say nothing of the other's plates.
 */
const key = (plate: PlateIdentity, revision?: string) => `${plate.sha256}:${plate.plateIndex}${revision ? `:${revision}` : ''}`;
/** Original file and legacy progress keys omit the revision ID. */
const ofPlate = (id: string, plate: PlateIdentity) => id === key(plate) || id.startsWith(`${key(plate)}:`);
/** The files whose plates this project prints: its kept originals, or the one 3MF its own design laid out on plates. */
function plateFiles(object: StmObject): Pick<NonNullable<NonNullable<StmObject['files']>['receipts']>[number], 'sha256' | 'path' | 'name' | 'plates'>[] {
  if (keptFile(object)) return object.files?.receipts ?? [];
  const current = object.current;
  return current?.plateFile ? [{...current.plateFile, path: current.model, name: basename(current.model)}] : [];
}
export function selectedPlateIdentity(object: StmObject): PlateIdentity | undefined {
  const selected = object.publishedSelection;
  const file = selected && plateFiles(object)[selected.fileIndex];
  return file && selected ? {sha256: file.sha256, plateIndex: selected.plateIndex} : undefined;
}
/** The design recorded as the one on the page, while its model is still there. */
export function recordedDesign({pageDesign, current}: Pick<StmObject, 'pageDesign' | 'current'>): string | undefined {
  return pageDesign?.model === current?.model ? pageDesign?.id : undefined;
}
/**
 * The design on the page: the one recorded with its model. A project saved before that was recorded shows the newest kept
 * design of its file, colours and finish; the service settles which one it is before anything more is said of it.
 */
function pageRevision(object: StmObject): string | undefined {
  const {current, versions} = object;
  return recordedDesign(object) ?? [...(versions ?? [])].reverse().find(({modelSha256, result}) =>
    modelSha256 === current?.plateFile?.sha256 && !result.draft === !current.draft && sameFilaments(result.filaments, current.filaments))?.id;
}
/**
 * The plate a print was of. Older builds did not freeze a plate on the print. A design had no plates to choose and
 * printed its first: that counts only when the version it printed is this very file, never for an earlier one's.
 */
function designPlate(object: StmObject, print: Pick<NonNullable<StmObject['print']>, 'plate' | 'versionId'>): PlateIdentity | undefined {
  if (print.plate) return print.plate;
  const file = object.current?.plateFile, design = object.versions?.find(version => version.id === print.versionId);
  return file && design?.modelSha256 === file.sha256 ? {sha256: file.sha256, plateIndex: 0} : undefined;
}
/** The last print's plate and the row that keeps it: its own design's, whichever is on the page by now. A kept file's
 *  selection could not change during printing, so an older print of one is of that plate. */
function printedPlate(object: StmObject): {plate: PlateIdentity; id: string} | undefined {
  const print = object.print, kept = keptFile(object);
  const plate = print && (kept ? print.plate ?? selectedPlateIdentity(object) : designPlate(object, print));
  return plate && {plate, id: key(plate, kept ? undefined : print!.versionId)};
}

/** Whether a saved row is kept by file and plate alone: a kept file's, or a design's from before each had its own. */
const byFile = (id: string) => id.split(':').length === 2;
/** An interrupted pass can leave an unsealed design on the page. */
const stoppedPasses = ({passes}: StmObject) => passes.filter(({status, trigger}) =>
  status && status !== 'done' && status !== 'unchanged' && trigger !== 'locate').map(pass => pass.startedAtMs);
/** Bounds on when this revision was made. A later seal can lack an originating pass ID. */
function revisionTimes(object: StmObject, revision: string | undefined): {first: number; last: number} {
  const versions = object.versions ?? [], at = versions.findIndex(version => version.id === revision), version = versions[at];
  if (version?.passStartedAtMs !== undefined) return {first: version.passStartedAtMs, last: version.passStartedAtMs};
  const before = at < 0 ? versions.at(-1) : versions[at - 1], since = before?.passStartedAtMs ?? before?.sealedAtMs ?? 0;
  const starts = stoppedPasses(object).filter(start => start > since && start < (version?.sealedAtMs ?? Infinity));
  return {first: starts[0] ?? 0, last: starts.at(-1) ?? 0};
}
/** Switching plates used to lose the print ID. Recover the newest matching revision at the time of
 * the answer, unless an interrupted pass may have changed the displayed model in the meantime. */
function answeredDesign(object: StmObject, id: string, {acknowledgedAtMs: said}: PlateProgress): string | undefined {
  if (said === undefined || keptFile(object)) return undefined;
  const design = object.versions?.filter(version => id.startsWith(`${version.modelSha256}:`) && revisionTimes(object, version.id).last <= said).at(-1);
  const made = design && revisionTimes(object, design.id).last;
  return made === undefined || stoppedPasses(object).some(start => start > made && start <= said) ? undefined : design!.id;
}
/** Prefer the version linked to the recorded print even if the page now shows a different design. */
function rowDesign(object: StmObject, id: string, row: PlateProgress): string | undefined {
  const {print, prints, versions} = object, {printId} = row, last = print?.printId === printId ? printedPlate(object) : undefined;
  if (last && key(last.plate) === id) return print!.versionId;
  // Older prints have no id, so a row without one can be the last print's and never an earlier one's.
  const of = printId === undefined ? undefined : prints?.find(item => item.printId === printId)?.versionId;
  const file = versions?.find(version => version.id === of)?.modelSha256;
  return of && (file === undefined || id.startsWith(`${file}:`)) ? of : answeredDesign(object, id, row);
}
/** Never apply feedback to a design made after it was recorded. */
function couldApply(object: StmObject, revision: string | undefined, {acknowledgedAtMs: said}: PlateProgress): boolean {
  return said === undefined || keptFile(object) || said >= revisionTimes(object, revision).first;
}
/** A user answer supersedes the monitor for the same attempt. Preserve any pending printer check. */
function moveProgress(rows: Record<string, PlateProgress>, id: string, revision: string): void {
  const row = rows[id]!, to = `${id}:${revision}`, own = rows[to];
  if (own && (row.uncertain || own.uncertain)) return;
  delete rows[id];
  const answered = own?.acknowledgedAtMs !== undefined, answers = row.acknowledgedAtMs !== undefined && row.printId === own?.printId;
  if (!own || (answers && !answered)) rows[to] = row;
  else if (!answered && row.completedAtMs !== undefined) rows[to] = {...own, completedAtMs: row.completedAtMs};
}

type Ended = Pick<NonNullable<StmObject['print']>, 'monitor'>;
const endedAt = ({monitor}: Ended) => monitor?.endedAt ? Date.parse(monitor.endedAt) : NaN;
/** Older builds saved a plate as printed on the printer's word alone, whatever the camera check had said (`printedOut`).
 *  What a person said of it stands, and so does an earlier print's date. */
function withoutFalseFinish(row: PlateProgress, prints: StmObject['prints']): PlateProgress {
  if (row.status !== 'printed' || row.acknowledgedAtMs !== undefined || !row.printId) return row;
  const print = prints?.find(item => item.printId === row.printId);
  if (print?.monitor?.endState !== 'done' || printedOut(print)) return row;
  const {completedAtMs, ...rest} = row;
  return {...rest, status: 'unknown', ...(completedAtMs !== undefined && completedAtMs !== endedAt(print) ? {completedAtMs} : {})};
}

/** Save one result per plate of a kept file or a design, never one per attempt. The in-flight print owns its identity. */
export function retainedPlateProgress(object: StmObject): Record<string, PlateProgress> {
  const saved = Object.fromEntries(Object.entries(object.plateProgress ?? {}).map(([id, row]) => [id, withoutFalseFinish(row, object.prints)]));
  if (!keptFile(object)) for (const [id, row] of Object.entries(saved)) {
    const design = byFile(id) ? rowDesign(object, id, row) : undefined;
    if (design) moveProgress(saved, id, design);
  }
  const print = object.print;
  const id = printedPlate(object)?.id;
  if (!print || !id) return saved;
  const previous = saved[id];
  const active = object.state === 'printing';
  const uncertain = print.uncertain && !active ? {uncertain: true as const} : {};
  // The answer stands over that print's own report, but it never releases a send still in doubt.
  if (previous?.acknowledgedAtMs !== undefined && previous.printId === print.printId) return {...saved, [id]: {...previous, ...uncertain}};
  const end = print.monitor?.endState;
  const status: PlateProgress['status'] = end === 'done' ? (printedOut(print) ? 'printed' : 'unknown')
    : end === 'cancelled' ? 'cancelled'
    : end === 'failed' || end === 'not-started' || end === 'replaced' ? 'failed'
    : end === 'sent' || object.state === 'sent' ? 'sent'
    : active ? (print.live?.state === 'paused' ? 'paused' : print.live?.state === 'printing' ? 'printing' : 'preparing')
    // A start Counterpart couldn't confirm (such as a timed-out printer report) is unknown, never "failed": it may be printing.
    : print.uncertain ? 'unknown'
    : object.state === 'failed' ? 'failed' : 'unknown';
  const ended = endedAt(print);
  const completedAtMs = previous?.completedAtMs ?? (status === 'printed' ? (Number.isFinite(ended) ? ended : object.updatedAtMs) : undefined);
  saved[id] = {status, ...(print.printId ? {printId: print.printId} : {}), ...(completedAtMs !== undefined ? {completedAtMs} : {}), ...uncertain};
  return saved;
}

/** Move legacy rows to the design they describe. Two revisions can have identical model bytes. */
export function progressOf(object: StmObject, revision: string, sha256: string): Pick<StmObject, 'plateProgress'> {
  const plateProgress = retainedPlateProgress(object), saved = Object.entries(plateProgress);
  for (const [id, row] of saved) {
    if (!byFile(id) || !id.startsWith(`${sha256}:`)) continue;
    const design = rowDesign(object, id, row) ?? (couldApply(object, revision, row) ? revision : undefined);
    if (design) moveProgress(plateProgress, id, design);
  }
  return saved.length ? {plateProgress} : {};
}
/**
 * The last print, once another design of the very same file is on the page: it was of the one before it. `prints` keeps
 * every attempt with the design it was of. A send that may have reached the printer stays until the person has checked.
 */
export function lastPrintOf(object: StmObject): Pick<StmObject, 'print' | 'printConfirmation'> {
  const {print, printConfirmation, current} = object, sha256 = current?.plateFile?.sha256;
  const others = !!print && !print.uncertain && !!sha256 && print.versionId !== recordedDesign(object) && printedPlate(object)?.plate.sha256 === sha256;
  return others ? {print: undefined, printConfirmation: undefined} : {print, printConfirmation};
}
/** The person has checked the printer, or said what came of this plate: no send of it is in doubt any more, on any design of its file. */
export function plateChecked(progress: Record<string, PlateProgress>, plate: PlateIdentity | undefined): Record<string, PlateProgress> {
  return Object.fromEntries(Object.entries(progress).map(([id, row]) => {
    if (!row.uncertain || !plate || !ofPlate(id, plate)) return [id, row];
    const {uncertain: _uncertain, ...checked} = row;
    return [id, checked];
  }));
}
/**
 * What is known of a plate of the file on the page. A design's is its own, or what its prints say (its plates were learned
 * after it printed). A send in doubt is the printer's, not the design's: it is checked for whichever design prints next.
 */
function plateRow(object: StmObject, progress: Record<string, PlateProgress>, plate: PlateIdentity): PlateProgress | undefined {
  const revision = keptFile(object) ? undefined : pageRevision(object);
  const shared = recordedDesign(object) ? undefined : progress[key(plate)];
  const own = progress[key(plate, revision)] ?? (shared && couldApply(object, revision, shared) ? shared : undefined) ?? (revision ? printedBefore(object, plate, revision) : undefined);
  const doubt = own?.uncertain ? undefined : Object.entries(progress).find(([id, row]) => row.uncertain && ofPlate(id, plate))?.[1];
  return doubt ? {...own, status: 'unknown', ...(doubt.printId ? {printId: doubt.printId} : {}), uncertain: true} : own;
}
function printedBefore(object: StmObject, plate: PlateIdentity, revision: string): PlateProgress | undefined {
  const done = object.prints?.filter(print => {
    if (print.versionId !== revision || !printedOut(print)) return false;
    const of = designPlate(object, print);
    return of && key(of) === key(plate);
  }).at(-1);
  if (!done) return undefined;
  const ended = endedAt(done);
  return {status: 'printed', ...(done.printId ? {printId: done.printId} : {}), completedAtMs: Number.isFinite(ended) ? ended : done.startedAtMs};
}

/**
 * A project that prints a kept file's plates: a published model, or a designer's 3MF a copy kept as it came (#641),
 * until a pass makes a new model of it.
 */
export function keptFile(object: Pick<StmObject, 'kind' | 'files' | 'current'>): boolean {
  return object.kind === 'published' || (!!object.files?.current && object.current?.model === object.files.current);
}

export function projectPlates(object: StmObject): ProjectPlate[] {
  const files = plateFiles(object);
  if (!files.length) return [];
  const progress = retainedPlateProgress(object);
  const rows = files.flatMap((file, fileIndex) =>
    (file.plates.length ? file.plates : [{index: 0, name: 'Model', sliced: false, thumbnail: undefined}]).map(plate => ({
      id: `${file.sha256}:${plate.index}`, fileIndex, plateIndex: plate.index, name: plate.name, fileName: file.name,
      ...(plate.thumbnail ? {thumbnail: plate.thumbnail} : {}), sliced: plate.sliced,
      selected: object.publishedSelection?.fileIndex === fileIndex && object.publishedSelection.plateIndex === plate.index,
      status: 'not-printed' as const, ...plateRow(object, progress, {sha256: file.sha256, plateIndex: plate.index}),
    })));
  // Older projects can retain the same original bytes under multiple download names.
  const unique = new Map<string, ProjectPlate>();
  for (const row of rows) if (!unique.has(row.id) || row.selected) unique.set(row.id, row);
  const plates = [...unique.values()];
  // A plate number starts over at each file. Keep unique names exactly as the designer gave them.
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const row of plates) {
    if (seen.has(row.name)) duplicates.add(row.name);
    seen.add(row.name);
  }
  const labels = new Set(plates.filter(p => !duplicates.has(p.name)).map(p => p.name));
  for (const row of plates) {
    if (!duplicates.has(row.name)) continue;
    const sameFileName = plates.some(other => other.fileIndex !== row.fileIndex && other.fileName === row.fileName);
    const source = sameFileName ? 'File ' + (row.fileIndex + 1) : row.fileName;
    const label = source + ' · ' + row.name;
    row.name = label;
    for (let n = 2; labels.has(row.name); n++) row.name = label + ' (' + n + ')';
    labels.add(row.name);
  }
  return plates;
}

type Parts = NonNullable<NonNullable<StmObject['current']>['parts']>;
/**
 * Clients draw a plate's parts by its place in the displayed list, while a file numbers its own plates, with gaps where
 * others were removed. With one plate they go by `publishedSelection`, the file's own number, so that one is kept. A part
 * with no plate is on every plate; one on a plate that isn't displayed has no place.
 */
function displayedParts(parts: Parts | undefined, plateIndices: number[]): Parts | undefined {
  if (!parts || plateIndices.length < 2) return parts;
  const shown = parts.flatMap(part => {
    if (part.plate === undefined) return [part];
    const place = plateIndices.indexOf(part.plate);
    return place < 0 ? [] : [{...part, plate: place}];
  });
  return shown.length ? shown : undefined;
}

// The gallery indexes the displayed plates across all files. A local plate number (or no number) belongs to
// one original only. A pre-upgrade record can supply the current file, never its neighbours' meshes.
export function galleryParts(object: StmObject, plates: ProjectPlate[]): Parts | undefined {
  const current = object.current, files = object.files?.receipts;
  if (!current) return undefined;
  if (!keptFile(object) || !files || files.length < 2) return displayedParts(current.parts, plates.map(plate => plate.plateIndex));
  const checked = object.partsChecked;
  const parts = plates.flatMap((plate, index) => {
    const file = files[plate.fileIndex];
    if (!file) return [];
    const local = checked?.byFile?.[file.sha256]
      ?? (file.path === current.model && (!checked || checked.model === current.model) ? current.parts : undefined);
    return (local ?? []).filter(part => part.plate === plate.plateIndex || (part.plate === undefined && file.plates.length <= 1))
      // The same bytes under two names are one plate: like a file on its own, it keeps its number.
      .map(part => ({...part, ...(plates.length > 1 ? {plate: index} : {}), id: index + ':' + part.id}));
  });
  return parts.length ? parts : undefined;
}

/**
 * A sealed design's parts by their place among its own plates, the ones clients list for it: the project's rows of the
 * same file, else the plates sealed with it, else those of the original it is.
 */
export function sealedParts(object: StmObject, {modelSha256, result}: NonNullable<StmObject['versions']>[number], plates: ProjectPlate[]): Parts | undefined {
  const listed = plates.filter(plate => plate.id.startsWith(modelSha256 + ':'));
  if (listed.length) return displayedParts(result.parts, listed.map(plate => plate.plateIndex));
  const file = result.plateFile?.sha256 === modelSha256 ? result.plateFile : object.files?.receipts?.find(item => item.sha256 === modelSha256);
  return displayedParts(result.parts, file?.plates.map(plate => plate.index) ?? []);
}

/** An explicit user acknowledgement, including a part printed outside Counterpart. */
export function acknowledgePlate(object: StmObject, status: 'printed' | 'not-printed'): Record<string, PlateProgress> {
  const progress = retainedPlateProgress(object), plate = selectedPlateIdentity(object);
  if (!plate) return progress;
  const saved = plateChecked(progress, plate), now = Date.now(), id = key(plate, keptFile(object) ? undefined : pageRevision(object));
  saved[id] = {status, acknowledgedAtMs: now,
    ...(object.print?.printId && printedPlate(object)?.id === id ? {printId: object.print.printId} : {}),
    ...(status === 'printed' ? {completedAtMs: plateRow(object, progress, plate)?.completedAtMs ?? now} : {})};
  return saved;
}

/**
 * Project history answers a design, not one of its plates. With a plate of it already printed or sent, that says nothing of
 * the chosen one when it hasn't printed, or was sent again and may still be printing.
 */
export function answersAnotherPlate(object: StmObject): boolean {
  const plates = projectPlates(object), chosen = plates.find(plate => plate.selected);
  return !!chosen && (chosen.completedAtMs === undefined || !!chosen.uncertain)
    && plates.some(plate => plate.completedAtMs !== undefined || (plate !== chosen && (plate.uncertain || plate.status === 'sent')));
}

/**
 * Whether what a person says of the project settles its last send: not one of another plate, or of a design before this
 * one. That send stays in doubt until its own plate is answered for, or the printer is checked.
 */
export function answersLastPrint(object: StmObject): boolean {
  const chosen = selectedPlateIdentity(object), printed = printedPlate(object)?.plate;
  if (printed) return !!chosen && key(chosen) === key(printed);
  // An older print names no plate. Once another file is on the page, only the row kept for it still says it had one.
  return !Object.values(object.plateProgress ?? {}).some(row => row.uncertain && row.printId === object.print?.printId);
}

/** A plate whose last send may have reached the printer: printing it again needs the person to check the printer first. */
export function plateNeedsPrinterCheck(object: StmObject): boolean {
  return !!object.print?.uncertain || projectPlates(object).find(plate => plate.selected)?.uncertain === true;
}

export function selectingPlate(object: StmObject, fileIndex: number, plateIndex: number): StmObject {
  const plate = projectPlates(object).find(item => item.fileIndex === fileIndex && item.plateIndex === plateIndex);
  if (!plate || !object.current) throw new Error('Choose a plate in this model.');
  if (!keptFile(object)) {
    if (plate.selected) return object;
    // Another plate of the same design: its pictures, source and parts stay, and so does what its last pass still asks or
    // offers to retry. Only the last print, and what was said of it, belongs to the plate that printed.
    const passWaits = object.state === 'needs-closeup' || failedPass(object) !== undefined;
    return {...object, ...(passWaits ? {} : {state: 'ready' as const, failure: undefined}), plateProgress: retainedPlateProgress(object),
      print: undefined, printConfirmation: undefined, progress: undefined, outcome: undefined, completion: undefined,
      publishedSelection: {fileIndex, plateIndex, sliced: plate.sliced}};
  }
  const file = object.files?.receipts?.[fileIndex];
  if (!file) throw new Error('Choose a plate in this model.');
  // Selecting the current plate is a no-op unless it is the initial unanswered plate question.
  if (plate.selected && object.ask?.status !== 'open') return object;
  const switched = file.path !== object.current.model;
  const checked = object.partsChecked;
  const cached = checked?.byFile?.[file.sha256];
  return {...object, state: 'ready', plateProgress: retainedPlateProgress(object),
    print: undefined, printConfirmation: undefined, failure: undefined, progress: undefined,
    outcome: undefined, completion: undefined,
    // Another file: whether it carries its own settings is asked again (ownSettings). Another plate of the same file keeps it.
    current: {...object.current, model: file.path, renders: plate.thumbnail ? [plate.thumbnail] : [],
      ...(switched ? {ownSettings: undefined, ownSettingsFor: undefined, parts: cached?.length ? cached : undefined} : {})},
    ...(switched && checked?.byFile ? {partsChecked: {...checked, model: file.path, sha256: file.sha256,
      outcome: cached?.length ? 'parts' as const : 'none' as const}} : {}),
    ...(file.credit ? {credit: file.credit} : {}), files: {...object.files!, current: file.path},
    publishedSelection: {fileIndex, plateIndex, sliced: plate.sliced},
    ...(object.ask?.type === 'choice' && object.ask.status === 'open' ? {ask: {...object.ask, status: 'answered', choices: [`${fileIndex}:${plateIndex}`]}} : {}),
  };
}

/** The chosen plate once a pass has made `next`: the same one while its file's bytes are the same, else the first. */
export function selectionAfterPass(before: StmObject, next: NonNullable<StmObject['current']>): StmObject['publishedSelection'] {
  const file = next.plateFile;
  if (!file) return undefined;
  const was = selectedPlateIdentity(before);
  const plate = file.plates.find(item => was?.sha256 === file.sha256 && item.index === was.plateIndex) ?? file.plates[0]!;
  return {fileIndex: 0, plateIndex: plate.index, sliced: plate.sliced};
}
