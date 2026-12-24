import {basename} from 'node:path';
import {failedPass} from './pass-end.js';
import type {StmObject} from './store.js';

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
const key = (plate: PlateIdentity) => `${plate.sha256}:${plate.plateIndex}`;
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
/**
 * The plate the last print was of. Older builds did not freeze a plate on the print. A kept file's selection could not
 * change during printing, so it is that one. A design had no plates to choose and printed its first: that counts for the
 * plates of this model only when the version it printed is this very file, never for an earlier one's.
 */
function printedPlate(object: StmObject): PlateIdentity | undefined {
  const print = object.print, file = object.current?.plateFile;
  if (!print || print.plate) return print?.plate;
  if (keptFile(object)) return selectedPlateIdentity(object);
  const design = object.versions?.find(version => version.id === print.versionId);
  return file && design?.modelSha256 === file.sha256 ? {sha256: file.sha256, plateIndex: 0} : undefined;
}

/** Save one result per file hash + plate, never one per attempt. The in-flight print owns its identity. */
export function retainedPlateProgress(object: StmObject): Record<string, PlateProgress> {
  const saved = {...object.plateProgress};
  const print = object.print;
  const plate = printedPlate(object);
  if (!print || !plate) return saved;
  const previous = saved[key(plate)];
  if (previous?.acknowledgedAtMs !== undefined && previous.printId === print.printId) return saved;
  const end = print.monitor?.endState;
  const active = object.state === 'printing';
  const status: PlateProgress['status'] = end === 'done' ? 'printed'
    : end === 'cancelled' ? 'cancelled'
    : end === 'failed' || end === 'not-started' || end === 'replaced' ? 'failed'
    : end === 'sent' || object.state === 'sent' ? 'sent'
    : active ? (print.live?.state === 'paused' ? 'paused' : print.live?.state === 'printing' ? 'printing' : 'preparing')
    // A start Counterpart couldn't confirm (such as a timed-out printer report) is unknown, never "failed": it may be printing.
    : print.uncertain ? 'unknown'
    : object.state === 'failed' ? 'failed' : 'unknown';
  const ended = print.monitor?.endedAt ? Date.parse(print.monitor.endedAt) : object.updatedAtMs;
  const completedAtMs = previous?.completedAtMs ?? (status === 'printed' ? (Number.isFinite(ended) ? ended : object.updatedAtMs) : undefined);
  saved[key(plate)] = {status, ...(print.printId ? {printId: print.printId} : {}), ...(completedAtMs !== undefined ? {completedAtMs} : {}),
    ...(print.uncertain && !active ? {uncertain: true as const} : {})};
  return saved;
}

/**
 * Another design of the very same file (other colours, another purpose): what printed was the one before it, so its plates
 * start again, as a changed file's do. `prints` keeps every attempt with the design it was of. A send that may have
 * reached the printer stays on its plate: printing that one still asks the person to check the printer first.
 */
export function platesStartAgain(object: StmObject): Pick<StmObject, 'plateProgress' | 'print' | 'printConfirmation'> {
  const {print, printConfirmation} = object, sha256 = object.current?.plateFile?.sha256;
  if (!sha256) return {plateProgress: object.plateProgress, print, printConfirmation};
  const plateProgress = Object.fromEntries(Object.entries(retainedPlateProgress(object)).filter(([id, row]) => row.uncertain || !id.startsWith(`${sha256}:`)));
  return {plateProgress, ...(print?.uncertain || printedPlate(object)?.sha256 !== sha256 ? {print, printConfirmation} : {print: undefined, printConfirmation: undefined})};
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
      status: 'not-printed' as const, ...progress[`${file.sha256}:${plate.index}`],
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
  const saved = retainedPlateProgress(object), plate = selectedPlateIdentity(object);
  if (!plate) return saved;
  const now = Date.now(), printed = printedPlate(object);
  saved[key(plate)] = {status, acknowledgedAtMs: now,
    ...(object.print?.printId && printed && key(printed) === key(plate) ? {printId: object.print.printId} : {}),
    ...(status === 'printed' ? {completedAtMs: saved[key(plate)]?.completedAtMs ?? now} : {})};
  return saved;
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
