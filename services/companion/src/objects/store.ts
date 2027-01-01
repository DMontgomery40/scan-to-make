import {randomUUID} from 'node:crypto';
import {mkdir, open, stat, readdir, readFile, rename, rm, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import type {Fit, SizeFrom} from '@scan-to-make/contracts/counterpart';
import {withPassEnded, type PassStatus} from './pass-end.js';
import {retainAttempts, migrateProjectVersions, migrationBytes, freeBytes} from './versions.js';
/** What the first start after the update did to each project's history (#616). */
export interface VersionsMigrationReport {migrated: string[]; skipped: {id: string; reason: string}[]; failed: {id: string; reason: string}[]}
import type {TouchupActivity, TouchupChange, WorkerLimit} from '../touchup/runner.js';
import type {PassStage} from '../touchup/stages.js';
import type {SavedEngine} from '../touchup/invocation.js';
import type {Ask} from '@scan-to-make/contracts/counterpart';
import type {ReconstructionReview} from '@scan-to-make/contracts/reconstruction';
import type {PrintLive, PrintMonitor, PrintSettings, ProjectPreferences} from '@scan-to-make/contracts/counterpart';

/** `sent`: the printer accepted the print, but Counterpart can't follow it to the end (no evidence it printed). */
export type ObjectState = 'new' | 'touching-up' | 'needs-closeup' | 'ready' | 'printing' | 'printed' | 'failed' | 'sent' | 'confirmed';

export interface ObjectPrintConfirmation {
  id: string;
  message: string;
  expiresAtMs: number;
  /**
   * One per property of the MCP's schema. `type` is absent for booleans (older
   * clients read only name/title/description/required).
   */
  fields: {name: string; title: string; description?: string; required: boolean;
    type?: 'string' | 'number' | 'integer'; enum?: string[]; enumNames?: string[]; default?: string | number | boolean;
    minimum?: number; maximum?: number; minLength?: number; maxLength?: number; format?: 'email' | 'uri' | 'date' | 'date-time'}[];
  supported: boolean;
}

/**
 * A size the person sent back for a size question (#622). `certainty` is how they checked it: `measured` (typed or
 * edited the number) or `accepted` (confirmed the Mac's number untouched). `confirmed` is how an accepted size was
 * stored before Nov 12: it stays as stored and is read as accepted, with its source unknown. `from`, `product` and
 * `reference` are where the Mac's number came from (`AskSizeSchema`); `asked` is that number.
 */
export interface CheckedSize { label: string; mm: number; certainty: 'accepted' | 'measured' | 'confirmed';
  from?: SizeFrom; product?: string; reference?: string; asked?: number }
export interface ObjectMessage { id: string; text: string; atMs: number; photos: string[];
  /**
   * The sending client's own id for this message. A second request carrying it is the same message arriving again,
   * never a new one.
   */
  clientId?: string }

/**
 * What a locate pass found on the project when it started (docs/protocols/seats.md): it changes nothing, so it gives all
 * of this back when it ends, however it ends, a restart included.
 */
export interface LocateSnapshot {
  state: StmObject['state'];
  question?: StmObject['question'];
  failure?: string;
  failedPass?: number;
  pendingFollowup?: string;
  pendingMessageId?: string;
  completion?: StmObject['completion'];
}

export interface ObjectPass {
  /** A locate pass only: the project as it was before it, restored when it ends. */
  before?: LocateSnapshot;
  messageId?: string;
  /** Photos explicitly sent with this message, never inferred from old project files. */
  photos?: string[];
  startedAtMs: number;
  endedAtMs?: number;
  note?: string;
  /**
   * The question this pass ended on, as the person was asked it. The project's `ask` holds only the latest question,
   * so this is how an earlier one stays with its answer (a made-from-another project's `inherited` history). Passes
   * saved before Nov 11 have none; `inheritHistory` recovers it from the answering pass's note.
   */
  question?: string;
  /** How it ended (`PassEnd`); absent while it runs. Closed only by `endPass`. */
  status?: PassStatus;
  summary?: string;
  seconds?: number;
  costUsd?: number;
  toolCalls?: number;
  limit?: WorkerLimit;
  /** Local worker recovery; never sent to clients. */
  sessionId?: string;
  sessionCwd?: string;
  resumable?: boolean;
  checkpoints?: string[];
  resume?: {sessionId: string; outcome: 'resumed' | 'cold-start' | 'attempted'; reason?: string};
  dir?: string;
  /** The most recent public worker messages and tool names, in stream order. */
  activity?: TouchupActivity[];
  /** What started it: a new project, Ask for changes, a late photo, an answered Ask. */
  trigger?: 'new' | 'changes' | 'late-photos' | 'ask-answer' | 'locate';
  /** Stages with real start and end times and this Mac's typical duration for each. */
  stages?: PassStage[];
  /** While it runs: time left from the stages' typical durations. */
  estimate?: {remainingSec: number; endsAtMs: number};
  engine?: SavedEngine;
  /** Why a design pass used another engine than the one wanted. */
  engineNote?: string;
  /**
   * #788: this pass's result was a draft (the code engine's last valid run, no run made final), with the printer MCP's
   * reasons as given. Also on a pass that changed nothing on a finished design, which stays finished: the reasons say why.
   */
  draft?: {reasons?: string[]};
}

/** One thing the user scanned or asked to have made, as the phone and the Mac app both show it. */
export interface StmObject {
  id: string;
  createdAtMs: number;
  updatedAtMs: number;
  /** What the person typed. A project saved before `fit` was a field may still end with the "Fit brief:" block a client appended (`fitRequest`). */
  instructions?: string;
  /** How a fit's exact size is settled, as New sent it (contracts `FitSchema`). */
  fit?: Fit;
  /** Sizes the person confirmed or corrected in answer to a size question, by the question's own label. Kept on any
   *  project, for every later pass (`checkedSizesBrief`). Not `fit.measured`, which is the overall size from New. */
  checkedSizes?: CheckedSize[];
  preferences?: ProjectPreferences;
  /** Private printer identity for the project's saved colour and feed. */
  colourPrinterKey?: string;
  /** A feed copied from print history can be displayed, but never identifies the spool now in it. */
  historicalFeed?: true;
  /** A configured destination id; process settings and credentials stay in the companion. */
  printerDestinationId?: string;
  state: ObjectState;
  /** Status set by hand: `works` (state `confirmed`), `needs-changes`, `archived` (hidden, everything kept). */
  outcome?: 'works' | 'needs-changes';
  /** A message held for retry when intent classification was unavailable or uncertain. */
  pendingFollowup?: string;
  pendingMessageId?: string;
  messages?: ObjectMessage[];
  requestPhotos?: string[];
  pendingPhotos?: string[];
  /** The success report that marked this project Done without a design pass. */
  completion?: {messageId?: string; note: string; atMs: number; previousStatus: import('@scan-to-make/contracts/counterpart').ProjectStatus; undone?: boolean};
  archived?: boolean;
  /** The short generated title ("Mic mount"). */
  title?: string;
  /** Curated starter identity; never inherited by Duplicate. */
  starterId?: string;
  /** The printer engine's fixed coupon process only applies to these exact unsliced bytes. */
  specimen?: {sha256:string; process:import('./material-lab.js').SpecimenProcess; binding?:import('./material-lab.js').SpecimenBinding};
  /** Make something that fits, or copy an object. */
  kind?: 'fit' | 'copy' | 'published';
  /** The published model this project prints, credited on the project page (`thumbnail` relative to its folder). */
  credit?: {url: string; designer?: string; site?: string; title?: string; licence?: string; thumbnail?: string};
  /** The designer's files as published, and the one that prints. Relative to the project's folder. */
  files?: {original: string[]; current: string; receipts?: (import('@scan-to-make/printer-handoff').ModelFileInfo & {path: string; name: string; credit?: NonNullable<StmObject['credit']>;
    /** false: a 3MF kept before a printer MCP could list its plates (list_3mf_plates); they are listed when one can. */
    platesListed?: false})[]};
  plateProgress?: Record<string, import('./plates.js').PlateProgress>;
  publishedSelection?: {fileIndex: number; plateIndex: number; sliced: boolean};
  /** The Mac's open (or last) question, with its picture and allowed answers (Ask). */
  ask?: Ask;
  /** File name under scan/. */
  scan?: string;
  /**
   * The project whose scan this one was made from ("Make something else from this scan"), with its title then, so this
   * page can say so after that one is renamed or deleted. Its files were copied in: nothing is shared. A plain new
   * field on object.json, which no build parses strictly: an older companion keeps it through its updates and sends it
   * on, and every client decodes projects ignoring fields it doesn't know.
   */
  scanFrom?: {id: string; title: string};
  versions?: import('./versions.js').DesignVersion[];
  prints?: import('./versions.js').PrintAttempt[];
  versionsV1?: boolean;
  historyRestored?: string;
  /**
   * What was asked and answered for the project this one was made from (Make something else from this scan, or
   * Duplicate), snapshotted when it was made (`inheritHistory`): every later pass's worker reads it, and deleting or
   * changing the source never changes it.
   */
  inherited?: import('@scan-to-make/contracts/counterpart').InheritedHistory;
  /**
   * The project's picture: the object alone on the stage, drawn by the companion (`pictures/…png`), and each of its
   * gallery pictures for clients that show pictures (`part`, `scan`, `together`, `photo`).
   */
  picture?: string;
  pictures?: import('./pictures.js').ProjectPictureNames;
  /** Each gallery picture with no current drawing: `drawing` or `failed` (review B2 on #539). */
  pictureStates?: import('./pictures.js').ProjectPictureStates;
  /**
   * Where `scan` came from when the phone sent an Object Capture session's photos with it: `phone-preview` is the
   * phone's own quick model, kept until this Mac rebuilds from the photos (and kept as the scan, said in words, when
   * it can't); `mac` is that rebuild, with the phone's preview kept as scan/phone-preview.usdz.
   */
  scanSource?: 'phone-preview' | 'mac';
  /**
   * The scan files a client may fetch, with their sizes, kept by the companion as it reads the project: the scan
   * itself, and the phone's own model (`phone-preview.usdz`) kept beside a Mac rebuild. A phone draws what it can
   * take (its own model for What you scanned; the scan, whose frame the seats are in, for Together) and never asks
   * for a file over its limit.
   */
  scanFiles?: {name: string; bytes: number}[];
  /** File names under photos/, in upload order. */
  photos: string[];
  /**
   * Photos for a rebuild on this Mac, under capture/: a handheld scan's (with depth), or every image of an iPhone
   * Object Capture session (`captureCompletion.source`), rebuilt into scan/scan.usdz.
   */
  capture?: string[];
  /** Lossless depth/calibration companions under capture/, separate from viewable images. */
  captureDepth?: string[];
  /** The source phone confirmed the entire finished capture; the digest binds its retained file names. */
  /** A walk-around's images, declared by the phone before it sends any; cleared when its start completes the capture. */
  /** `atMs`: when it was declared, or its last frame or depth file came; the lease an answer waits on (review of #831, F2). Store only. */
  captureDeclared?: {source: 'object-capture'; images: string[]; run?: string; atMs?: number; deviceId?: string};
  captureCompletion?: {version: 1; depthRequired: boolean; cameraMetadataRequired?: boolean; scaleQualificationRequired?: boolean; source?: 'object-capture'; frameCount: number; sha256: string; completedAtMs: number};
  /** capture-camera v1 was supplied and bound to the saved photos; only its digest is public. */
  captureCamera?: {sha256: string; frameCount: number};
  /** A rebuild waiting on the person (which part is the object, or how big it is). Public, path-free. */
  reconstructionReview?: ReconstructionReview;
  /** What the Mac is doing right now, in words, while it is longer than a moment (building a handheld scan). */
  progress?: string;
  passes: ObjectPass[];
  /**
   * Which design `current` is, while its model is still `model`: the `versions` entry it was kept as, or the id it will be
   * kept under. A pass stopped at a limit keeps no version, so the design on the page can be an earlier one, or one not
   * kept yet. Its previews, prints, answers and printed plates are that design's. Absent on a project saved before this
   * was recorded, and on an imported file until it prints. Store only: never sent to clients.
   */
  pageDesign?: {id: string; model: string; /** Exact re-export from a pass that left the design unchanged. */ reexportSha256?: string};
  current?: {model: string; renders: string[]; sizeMm?: [number, number, number]; summary?: string;
    /** #769: the merged mesh beside a multi-part design's 3MF (`current/model.stl`, or a sealed design's
     * `versions/<id>/model.stl`), listed only while that file is there (read from disk as the project is read). */
    mergedMesh?: string;
    /**
     * #788: a draft, never a finished design: the code engine's last valid run of a pass that ended with no run the
     * engine let the worker make final. `reasons` are the printer MCP's own words (`final_refused`, or its failing
     * purpose requirements), shown as given; an MCP from before engine round 4 gives none.
     */
    draft?: {reasons?: string[]};
    /** A design in several colours: the colour (and material, when named) each of the 3MF's filaments
     * belongs in, in filament order, as the pass declared them. The 3MF itself carries none. */
    filaments?: {name?: string; colour?: string; material?: string}[];
    /** The material explicitly declared by a code design's receipt (`purpose.material_declared === true`). */
    material?: string;
    /** Studio hero / exploded 'Inside' renders and structured part/BOM/how-it-works metadata from the CAD engine. */
    showcase?: import('../touchup/code-engine.js').DesignShowcase;
    /** A plate made from separate local projects. Each named group owns exactly one 3MF filament index. */
    arrangedPlate?: true;
    /**
     * A design laid out on more than one plate: the plates of this `model`, as the design engine's receipt gave them and
     * its file confirmed, with that file's SHA-256. `publishedSelection` (file 0) is the one that prints. One plate is
     * kept only when its number isn't the first (an edit removed the others), and never sent to clients: it is no choice.
     * Absent for a first plate on its own, and for a design from an MCP that didn't say: those print as they always have.
     * A designer's kept file has its plates in `files.receipts` instead, which a design never changes.
     */
    plateFile?: import('../touchup/code-engine.js').DesignPlates;
    /** The selected MCP run's checks, verified against this revision's stored design and printable files. */
    designChecks?: import('./design-checks.js').DesignChecks;
    /**
     * #691: a multi-part 3MF's parts as the printer MCP meshed them (`counterpart_part_meshes`), each its own STL in the
     * 3MF's build frame, so they line up drawn together (`current/parts/part-<n>.stl`, or a sealed design's
     * `versions/<id>/parts/part-<n>.stl`), with the MCP's id (a key, never parsed), its name, the colour it prints in
     * (the pass's declared colour, else the 3MF's own), its plate (0-based, absent for a plain 3MF) and `painted` when
     * the part carries painting (its colour is then the base filament's). Absent when the MCP doesn't mesh parts:
     * the design is then drawn as its merged mesh, in the neutral material.
     */
    parts?: {id: string; name?: string; colour?: string; filament?: number; plate?: number; painted?: true; mesh: string}[];

    /** What changed, each tagged (Result). */
    changes?: TouchupChange[];
    /**
     * A fit's places for the scanned object: each a rigid placement of the scan in this model's frame, as the pass that
     * made it said (docs/protocols/seats.md). Absent for a model with no scan to fit, or one whose pass didn't say.
     */
    seats?: import('./seats.js').Seat[];
    /** Optional gallery explanation for a fit that cannot yet be shown. */
    togetherNotice?:string;
    /** Added only to the public view of a kit whose merged STL has been checked. */
    placementLayout?:true;
    /** An older layout can contain independently movable pieces. Their
     * transforms are for the gallery alone. Never alter the model file. */
    installation?: {source:string;inputSha256?:string;scanSha256?:string;parts:{index:number;faces:number;bounds_mm:number[][]}[];
      prior?:import('./seats.js').Seat[];poses?:import('./seats.js').Seat[]};
    /** Local proof for an explicit placement. The printable file,
     * display frame and capture may each change independently. */
    placement?: {frame:'model'|'use';meshSha256:string;modelSha256:string;scanSha256:string;pendingLayout?:true;
      seats:import('./seats.js').Seat[]};
    /** Display only. These seats are in use() coordinates, not the print
     * layout. Clients that only understand model seats must not mix them. */
    assembly?: {
      mesh: string; sha256: string; modelSha256?: string;
      seats?: import('./seats.js').Seat[];
      scene?: string; sceneBytes?: number; sceneSha256?: string;
      scanScale?: number;
      /** Retained for recovery when a legacy placement's frame cannot be proved. Not a display pose. */
      previousSeats?:import('./seats.js').Seat[];
      scanSha256?: string;
      capture?: {sha256:string;format?:number;support:import('../capture-converter.js').CaptureSupport|null};
      frame?: 'use'|'model';
      /** A standalone model was checked for independently movable pieces. */
      layoutChecked?: boolean;
      recipe?: string;
      groups?: {triangles:number;filament:number}[];
      subjects?: {name:string;bounds_mm:number[][]}[];
    };
    /** The designer's supports choice for this model, sent to the slicer as it is. */
    supports?: import('../touchup/runner.js').TouchupSupports;
    processIntent?: import('../touchup/runner.js').TouchupResult['processIntent'];
    processSuggested?: true;
    /** Accepted process on this printer. Each entry also binds the plate and exact model bytes. */
    designPrinterKey?: string;
    designSlices?: import('../touchup/runner.js').DesignSlice[];
    engine?: SavedEngine;
    /**
     * The design source a pass keeps for the next "Ask for changes", relative paths: Fusion's `design.f3d` and
     * `parameters.json`, or a code design's script, parameters, input snapshots and STEP.
     */
    design?: {f3d: string; parameters?: string} | {script: string; parameters: string; inputs?: string; step?: string; result?: string};
    /**
     * This 3MF prints with the settings it carries (a designer's project), as the project's printer MCP says
     * (get_slice_settings own_process): the print sheet starts at the file's own settings and sends no quality or
     * strength the person didn't choose. Absent until the MCP has been asked, or when it doesn't say.
     */
    ownSettings?: boolean;
    /** Whose answer `ownSettings` is: the destination and its MCP's version (`current@1.1.65`); another printer or an updated MCP asks again. */
    ownSettingsFor?: string};
  question?: {closeup: string};
  /** The printer MCP's original question. Only an explicit answer to this ID can approve it. */
  printConfirmation?: ObjectPrintConfirmation;
  failure?: string;
  /** The pass (its `startedAtMs`) whose ending is `failure`. Dropped by `update` when anything else changes the failure. */
  failedPass?: number;
  /**
   * #874: the last model a part-mesh job checked (its path, its bytes' SHA-256, what came of it and the printer MCP's
   * version when known), so a start only asks the MCP again about a design that changed, was never checked, met an MCP
   * without the tool, or had no meshes on an older MCP. Store only: never sent to clients.
   */
  partsChecked?: {model: string; sha256: string; outcome: 'parts' | 'none' | 'unlisted' | 'retry'; server?: string;
    /** #845, #882: keep the MCP's local plate numbers by original file hash. Each empty array means a checked file with no parts. An absent hash can be retried. */
    byFile?: Record<string, NonNullable<NonNullable<StmObject['current']>['parts']>>};
  /** The last print; `uncertain` when it may have reached the printer and must not be sent again by itself. */
  print?: {versionId?: string; plate?: import('./plates.js').PlateIdentity; bundleId: string; uncertain?: boolean; destination?: {id: string; name: string}; printerStatus?: {state: string; job?: string; checkedAtMs: number; percent?: number; remainingMinutes?: number}; sliced?: boolean; estimate?: {seconds?: number; grams?: number}; events?: {atMs: number; message: string}[];
    /** One uuid per print, from Print. */
    printId?: string;
    destinationId?: string;
    /** When the printer MCP accepted it (ISO). */
    dispatchedAt?: string;
    jobName?: string;
    taskId?: string;
    /** Without a job identity: the sliced file's base name, to adopt a job named after it. */
    fileBase?: string;
    /** The print was handed to Bambu Connect: the person finishes it there. */
    sentVia?: 'bambu-connect';
    settings?: PrintSettings;
    insertPlan?: import('@scan-to-make/contracts/counterpart').PrintEstimate['insertPlan'];
    /**
     * The spools this print uses, as the printer MCP reported them when it was sent (colour `#RRGGBB`, material, name):
     * one for a one-spool print, one per model filament (`index`) for a multi-part model. The result is drawn in them.
     */
    spools?: import('./service.js').PrintSpool[];
    /** The printer service’s proposal and the resulting job choice, without local paths. */
    spoolDecision?: import('./filament-proposal.js').SpoolDecision;
    /** The latest report of this print's job. */
    live?: PrintLive;
    monitor?: PrintMonitor;
  };
}

/** The project as a locate pass found it: every field it would otherwise disturb, exactly as it was. */
export function restoreLocate(o: StmObject, before: LocateSnapshot): StmObject {
  const {question: _q, failure: _f, failedPass: _p, pendingFollowup: _pf, pendingMessageId: _pm, completion: _c, ...rest} = o;
  return {...rest, state: before.state, ...(before.question ? {question: before.question} : {}), ...(before.failure !== undefined ? {failure: before.failure} : {}),
    ...(before.failedPass !== undefined ? {failedPass: before.failedPass} : {}), ...(before.pendingFollowup !== undefined ? {pendingFollowup: before.pendingFollowup} : {}),
    ...(before.pendingMessageId !== undefined ? {pendingMessageId: before.pendingMessageId} : {}), ...(before.completion ? {completion: before.completion} : {})};
}

const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._ -]{0,127}$/;

export class ObjectNotFoundError extends Error {
  constructor() { super('Object not found'); this.name = 'ObjectNotFoundError'; }
}

// Only list and gallery readers share these values. Modifiers always start
// from a private get(), including the read inside the per-object write queue.
function immutable(value: unknown) {
  if (!value || typeof value !== 'object') return;
  for (const child of Object.values(value)) immutable(child);
  Object.freeze(value);
}

function parse(text: string): StmObject {
  const object = JSON.parse(text) as StmObject & {plate?: unknown};
  // Blender was an engine choice once. Such a project goes on with the automatic one.
  if ((object.preferences?.designEngine as string | undefined) === 'blender') object.preferences!.designEngine = 'auto';
  // Legacy plate observations are never shown again.
  if ('plate' in object) delete object.plate;
  return object;
}

/** Objects on this Mac, one folder each: object.json plus scan/, photos/, current/ and passes/. */
export class ObjectStore {
  readonly #root: string;
  /** Read-modify-write of one object is serialized, so simultaneous changes never overwrite each other. */
  readonly #queues = new Map<string, Promise<unknown>>();
  constructor(root: string) { this.#root = root; }
  /** The folder that holds every project's folder. */
  get root(): string { return this.#root; }

  dir(id: string): string {
    if (!ID.test(id)) throw new ObjectNotFoundError();
    return join(this.#root, id);
  }

  async create(instructions?: string, kind?: 'fit' | 'copy' | 'published', fit?: Fit, printerDestinationId?: string): Promise<StmObject> {
    const now = Date.now();
    const object: StmObject = {id: randomUUID(), createdAtMs: now, updatedAtMs: now, state: 'new', versionsV1: true, versions: [], prints: [], photos: [], requestPhotos: [], pendingPhotos: [], messages: [], passes: [],
      ...(printerDestinationId ? {printerDestinationId} : {}),
      ...(instructions?.trim() ? {instructions: instructions.trim()} : {}), ...(kind ? {kind} : {}), ...(fit ? {fit} : {})};
    await mkdir(this.dir(object.id), {recursive: true});
    await this.#write(object);
    return object;
  }

  async get(id: string): Promise<StmObject> {
    try { return parse(await readFile(join(this.dir(id), 'object.json'), 'utf8')); }
    catch { throw new ObjectNotFoundError(); }
  }

  // Bound both the number of records and their source bytes. The recency
  // timestamp is deliberately unchanged when gallery pictures are replaced.
  readonly #snapshots = new Map<string, {stamp: string; bytes: number; object: StmObject}>();
  #bytes = 0;
  #forget(id: string) {
    this.#bytes -= this.#snapshots.get(id)?.bytes ?? 0;
    this.#snapshots.delete(id);
  }
  static #stamp(s: import('node:fs').BigIntStats): string {
    return [s.dev, s.ino, s.size, s.ctimeNs, s.mtimeNs].join(':');
  }
  #remember(id: string, info: import('node:fs').BigIntStats, object: StmObject): void {
    const bytes = Number(info.size);
    this.#forget(id);
    // Do not churn every slot on each pass through an oversized library.
    if (bytes <= 1024 * 1024 && this.#bytes + bytes <= 8 * 1024 * 1024 && this.#snapshots.size < 512) {
      immutable(object);
      this.#snapshots.set(id, {stamp: ObjectStore.#stamp(info), bytes, object});
      this.#bytes += bytes;
    }
  }

  async snapshot(id: string): Promise<StmObject> {
    const path = join(this.dir(id), 'object.json');
    try {
      const cached = this.#snapshots.get(id);
      if (cached && cached.stamp === ObjectStore.#stamp(await stat(path, {bigint:true}))) return cached.object;
      // Pin the bytes and identity to the same open file across an atomic replace.
      const file = await open(path, 'r');
      try {
        const info = await file.stat({bigint:true});
        const object = parse(await file.readFile('utf8'));
        if (object.id !== id) throw new ObjectNotFoundError();
        this.#remember(id, info, object);
        return object;
      } finally { await file.close(); }
    } catch { this.#forget(id); throw new ObjectNotFoundError(); }
  }

  async #readForUpdate(id: string): Promise<StmObject> {
    const cached = this.#snapshots.get(id);
    if (cached) {
      const path = join(this.dir(id), 'object.json');
      try {
        if (cached.stamp === ObjectStore.#stamp(await stat(path, {bigint:true}))) return structuredClone(cached.object);
      } catch {
        this.#forget(id);
      }
    }
    return this.get(id);
  }

  async list(options: {snapshots?: boolean} = {}): Promise<StmObject[]> {
    let names: string[];
    try { names = (await readdir(this.#root)).filter(name => ID.test(name)); } catch { return []; }
    if (this.#snapshots.size) {
      const present = new Set(names);
      for (const id of this.#snapshots.keys()) if (!present.has(id)) this.#forget(id);
    }
    // Keep directory order for equal timestamps and cap simultaneous open files.
    const objects: StmObject[] = [];
    let index = 0;
    const read = async () => {
      while (index < names.length) {
        const at = index++, name = names[at]!;
        try { objects[at] = options.snapshots ? await this.snapshot(name) : await this.get(name); }
        catch { /* a missing or damaged project does not hide the rest */ }
      }
    };
    await Promise.all(Array.from({length:Math.min(12,names.length)}, read));
    return objects.filter(Boolean).sort((a,b) => b.createdAtMs - a.createdAtMs);
  }

  /** `keepUpdatedAt`: a change that isn't the project's news (its picture redrawn) keeps its place in recency order. */
  update(id: string, change: (object: StmObject) => StmObject, options: {keepUpdatedAt?: boolean} = {}): Promise<StmObject> {
    const previous = this.#queues.get(id) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(async () => {
      const before = await this.#readForUpdate(id);
      const updated = retainAttempts(before, {...change(before), id, updatedAtMs: options.keepUpdatedAt ? before.updatedAtMs : Date.now()});
      // A failure belongs to the pass that set it only until something else sets one: a change that carries
      // `failedPass` over while the project stops being failed, or fails for another reason, loses it.
      if (updated.failedPass !== undefined && updated.failedPass === before.failedPass && (updated.state !== 'failed' || updated.failure !== before.failure)) delete updated.failedPass;
      if (updated.failedPass !== undefined && updated.state !== 'failed') delete updated.failedPass;
      await this.#write(updated);
      return updated;
    });
    this.#queues.set(id, next);
    void next.finally(() => { if (this.#queues.get(id) === next) this.#queues.delete(id); }).catch(() => undefined);
    return next;
  }

  /** Stores an uploaded file under the object; the name must be a plain file name. */
  async addFile(id: string, kind: 'scan' | 'photos' | 'capture', name: string, bytes: Buffer): Promise<string> {
    if (!FILE_NAME.test(name) || name.includes('..')) throw new Error('Invalid file name');
    const folder = join(this.dir(id), kind);
    await mkdir(folder, {recursive: true});
    const path = join(folder, name);
    await writeFile(path, bytes);
    return path;
  }

  /** Removes the object and every file it has. */
  async remove(id: string): Promise<void> {
    await this.get(id);
    await rm(this.dir(id), {recursive: true, force: true});
    this.#forget(id);
  }

  /**
   * Runs before recovery. Read old source folders and events, write only additive project fields and sealed copies.
   * Each project on its own (#602 review, finding 1): one that fails, or that would leave the disk with less than
   * `reserveBytes` free, is reported and left exactly as it was (unmigrated, read as before, tried again next start), and
   * the others go on. It never throws: restoring history must not stop the companion serving projects or prints.
   */
  async migrateVersions(options: {eventsPath?: string; stlInfo?: (path: string) => Promise<[number, number, number] | undefined>;
    freeBytes?: (dir: string) => Promise<number>; reserveBytes?: number} = {}): Promise<VersionsMigrationReport> {
    const report: VersionsMigrationReport = {migrated: [], skipped: [], failed: []};
    const reserve = options.reserveBytes ?? 2 * 1024 ** 3, free = options.freeBytes ?? freeBytes;
    let objects: StmObject[];
    try { objects = await this.list({snapshots:true}); } catch (error) { report.failed.push({id: '*', reason: String((error as Error)?.message ?? error)}); return report; }
    // On an upgraded library there is no history to restore. Don't read
    // and parse a second copy of the entire event log on every restart.
    if (objects.every(object => object.versionsV1)) return report;
    const lines = options.eventsPath ? await readFile(options.eventsPath, 'utf8').catch(() => '') : '';
    const events = lines.split('\n').flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } });
    for (const snapshot of objects) {
      if (snapshot.versionsV1) continue;
      const object = structuredClone(snapshot);
      const dir = this.dir(object.id);
      try {
        const needed = await migrationBytes(object, dir), available = await free(dir);
        if (available - needed < reserve) {
          report.skipped.push({id: object.id, reason: `needs about ${Math.ceil(needed / 1024 ** 2)} MB; ${Math.floor(available / 1024 ** 2)} MB free leaves less than ${Math.round(reserve / 1024 ** 2)} MB`});
          continue;
        }
        const migrated = await migrateProjectVersions(object, dir, {...options, events: events.filter(e => e.projectId === object.id)});
        await this.update(object.id, () => migrated, {keepUpdatedAt: true});
        report.migrated.push(object.id);
      } catch (error) {
        report.failed.push({id: object.id, reason: String((error as NodeJS.ErrnoException)?.code ?? (error as Error)?.message ?? error)});
      }
    }
    return report;
  }

  /** After a restart nothing is still running: record interruption, never successful completion. */
  async recoverInterrupted(options: {keepPrinting?: boolean} = {}): Promise<void> {
    for (const object of await this.list({snapshots:true})) {
      // A dispatched print keeps going on the printer: its monitor resumes.
      if (object.state === 'printing' && (options.keepPrinting || object.print?.monitor?.phase === 'starting' || object.print?.monitor?.phase === 'watching')) continue;
      if (object.state === 'touching-up' || object.state === 'printing') {
        const atMs = Date.now(), failure = 'interrupted when your Mac restarted the app';
        await this.update(object.id, o => {
          const open = o.state === 'touching-up' ? o.passes.at(-1) : undefined;
          // A locate pass changes nothing, a restart included: the project is given back as it was.
          if (open?.trigger === 'locate' && open.endedAtMs === undefined && open.before) return {...restoreLocate(o, open.before), progress: undefined,
            passes: withPassEnded(o.passes, open.startedAtMs, {status: 'interrupted', resumable: false}, atMs,
              pass => ({activity: [...(pass.activity ?? []), {atMs, kind: 'message' as const, text: failure}].slice(-200)}))};
          if (!open || open.endedAtMs !== undefined) return {...o, state: 'failed', failure, progress: undefined, printConfirmation: undefined};
          // Only a pass whose worker had a live session when the app stopped may continue it.
          return {...o, state: 'failed', failure, failedPass: open.startedAtMs, progress: undefined, printConfirmation: undefined,
            passes: withPassEnded(o.passes, open.startedAtMs, {status: 'interrupted', resumable: open.resumable === true}, atMs,
              pass => ({activity: [...(pass.activity ?? []), {atMs, kind: 'message' as const, text: failure}].slice(-200)}))};
        });
      }
    }
  }

  async #write(object: StmObject): Promise<void> {
    const path = join(this.dir(object.id), 'object.json'), temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
    const serialized = JSON.stringify(object);
    let before: import('node:fs').BigIntStats;
    try {
      const file = await open(temp, 'wx', 0o600);
      try {
        await file.writeFile(serialized, 'utf8');
        before = await file.stat({bigint:true});
      } finally { await file.close(); }
      await rename(temp, path);
    } catch (error) {
      await rm(temp, {force:true}).catch(() => undefined);
      throw error;
    }
    this.#forget(object.id);
    // Pin the post-rename stat against the fstat taken before rename so rename's ctime update
    // is captured without any TOCTOU window if another writer replaces object.json concurrently.
    const after = await stat(path, {bigint:true}).catch(() => undefined);
    if (after && after.dev === before.dev && after.ino === before.ino && after.size === before.size && after.mtimeNs === before.mtimeNs) {
      this.#remember(object.id, after, parse(serialized));
    }
  }
}
