import {projectPlates} from './plates.js';
import {createHash} from 'node:crypto';
import {execFile} from 'node:child_process';
import {mkdir, readdir, rename, rm, stat} from 'node:fs/promises';
import {join} from 'node:path';
import {promisify} from 'node:util';
import type {StmObject} from './store.js';
import {seatMatrix} from './seats.js';

/**
 * A project's picture (PRD §5.1, §5.4; David, Nov 10: "of ALL THE OPTIONS, the scanned thing, the 3d thing, everything
 * else, this option, of the photograph including everything in it is by far the worst"). It is the project page's
 * first picture, drawn as the object alone on the apps' stage, once, here, so every client, notification and Live
 * Activity shows the same one: the result in the spool it prints in (or the neutral material before one is chosen);
 * before a result, the scanned object in its own colours; before a scan model exists, a photo's subject cut out of
 * its room. A designer's file whose every plate has its own picture keeps them; any other file is drawn whole.
 */
export interface PictureSpec {
  /** A project path: `current/model.stl` or `scan/scan.usdz`. */
  model?: string;
  zUp?: boolean;
  /** `#RRGGBB`: the spool a one-colour result prints in. */
  tint?: string;
  /** A project path: the scan drawn at each seat (Together). */
  object?: string;
  seats?: number[][];
  /** A project path: a photo whose subject is cut out, when there is no model yet. */
  photo?: string;
  /** #691: a multi-part design drawn part by part, each mesh (a project path) in its `#RRGGBB` colour, or neutral. */
  parts?: {mesh: string; colour?: string}[];
}

/** The pictures a project can have: its result, its scan, the two together, and a photo's subject before any model. */
export type PictureRole = 'part' | 'scan' | 'together' | 'photo';
export type ProjectPictureNames = Partial<Record<PictureRole, string>>;
/**
 * A picture the project has no current drawing of, by role (review B2 on #539), so clients can tell "coming" from
 * "never": `drawing` (its old picture was of another file and was taken down; the new one is being drawn), `failed`
 * (it can't be drawn; nothing is tried again until what it would show changes). No entry and no picture: not drawn yet.
 * Its own field on the project, beside `pictures`, so a client that doesn't know it ignores it (board X82).
 */
export type PictureState = 'drawing' | 'failed';
export type ProjectPictureStates = Partial<Record<PictureRole, PictureState>>;

/** Draws `spec` (project paths resolved against `dir`) to `output`. False when it can't (no subject, nothing to draw). */
export type DrawPicture = (dir: string, spec: PictureSpec, output: string) => Promise<boolean>;

const hex = (value: string | undefined) => {
  const match = value ? /^#?([0-9A-Fa-f]{6})/.exec(value.trim()) : null;
  return match ? `#${match[1]!.toUpperCase()}` : undefined;
};

/** The one spool a one-colour result prints in: the last print's spools, else the colour the printer reported printing it. */
export function spoolColour(object: Pick<StmObject, 'print'>): string | undefined {
  const spools = object.print?.spools;
  if (spools?.length) {
    const colours = new Set(spools.map(spool => hex(spool.colour)));
    return colours.size === 1 ? hex(spools[0]!.colour) : undefined;
  }
  return hex(object.print?.live?.activeFilament?.color);
}

const isModelScan = (name: string | undefined) => !!name && /\.(usdz|usdc|usda|stl)$/i.test(name);

/**
 * The colour a 3MF is drawn in when the file gives none: the project's first colour (a spool its print recorded, else
 * the first the design asked for), else neutral. Which part prints on which filament is the printer MCP's to say, so a
 * multi-colour part is drawn in one colour until an installed MCP reports it (AGENTS.md, "The app staples onto the MCPs").
 */
export function firstColour(object: Pick<StmObject, 'print' | 'current'>): string | undefined {
  return spoolColour(object) ?? hex(object.print?.spools?.[0]?.colour) ?? hex(object.current?.filaments?.[0]?.colour);
}

/**
 * What each of the project's pictures draws (CounterpartKit `ProjectGallery`'s entries, for clients that show pictures).
 * Every model file gets one, a 3MF like an STL (Nov 10: a 3MF with four objects had none and David couldn't tell what
 * the project was), drawn as its objects sit in the file. A designer's file that carries its own plate pictures keeps
 * them and gets none drawn; a multi-plate file is drawn whole until the MCP reports which objects sit on which plate.
 */
export function pictureSpecs(object: StmObject): Partial<Record<PictureRole, PictureSpec>> {
  const specs: Partial<Record<PictureRole, PictureSpec>> = {};
  const current = object.current, published = object.kind === 'published';
  const model = current?.model, threeMF = !!model?.toLowerCase().endsWith('.3mf');
  const scan = isModelScan(object.scan) ? `scan/${object.scan}` : undefined;
  // Only when every plate has its own picture (review S7 on #539): one plate picture never stands for the others.
  const plates = projectPlates(object);
  const ownPlatePictures = published && plates.length > 0 && plates.every(plate => plate.thumbnail);
  if (current && model && /\.(stl|3mf)$/i.test(model) && !ownPlatePictures) {
    const tint = threeMF ? firstColour(object) : spoolColour(object);
    specs.part = {model, zUp: true, ...(tint ? {tint} : {})};
    // #691: the MCP meshed the design's parts: drawn part by part, each in its colour (a designer's kit: the chosen plate).
    const plate = published ? object.publishedSelection?.plateIndex : undefined;
    const parts = drawableParts(current.parts).filter(part => plate === undefined || part.plate === undefined || part.plate === plate)
      .map(part => ({mesh: part.mesh, ...(hex(part.colour) ? {colour: hex(part.colour)} : {})}));
    if (parts.length) specs.part = {model, zUp: true, parts};
    if (!published && (!threeMF || parts.length) && scan && /\.usdz$/i.test(scan) && current.seats?.length) {
      // A copy's Together is the part in the scan's place (#691): the scan (its turntable, its loose bits) isn't drawn
      // over it. A fit's Together is the part with the scanned object in each seat.
      specs.together = object.kind === 'copy' ? {...specs.part} : {...specs.part, object: scan, seats: current.seats.map(seat => seatMatrix(seat))};
    }
  }
  if (scan && object.kind !== 'published') specs.scan = /\.stl$/i.test(scan) ? {model: scan, zUp: true} : {model: scan};
  // No model yet (photos still uploading, a rebuild still running): a photo's subject, cut out of its room.
  if (!current && !scan) {
    const photo = object.photos[0] ? `photos/${object.photos[0]}` : object.capture?.[0] ? `capture/${object.capture[0]}` : undefined;
    if (photo) specs.photo = {photo};
  }
  return specs;
}

// A broken entry invalidates the entire assembly, just as on the clients. Never draw a partial model.
function drawableParts(parts: NonNullable<StmObject['current']>['parts']) {
  return Array.isArray(parts) && parts.every(part => part && typeof part.mesh === 'string' && part.mesh.length
    && !part.mesh.startsWith('/') && !part.mesh.split('/').includes('..')
    && (part.plate === undefined || Number.isInteger(part.plate))) ? parts : [];
}

/**
 * Whether a copy still leads with its scan: until its result is drawn in its real colours, the scan in its own colours is
 * the truest picture of it (the mockup's potato). It is drawn in them once a spool is chosen, or (#858, #691: the DAD
 * replay's copy led with its scan, turntable and all, though its parts were black letters in a wood-colour bar) once
 * the printer MCP's parts carry their colours.
 */
export function copyLeadsWithScan(object: Pick<StmObject, 'kind' | 'print' | 'current'>): boolean {
  return object.kind === 'copy' && !spoolColour(object) && !drawableParts(object.current?.parts).some(part => hex(part.colour));
}

/** The project's picture (the gallery's first entry): its result, else its scan, else a photo's subject; a copy as above. */
export function leadPicture(names: ProjectPictureNames | undefined, object?: Pick<StmObject, 'kind' | 'print' | 'current'>): string | undefined {
  if (object && copyLeadsWithScan(object) && names?.scan) return names.scan;
  return names?.part ?? names?.scan ?? names?.photo;
}

/** How the pictures are drawn (`mac-reconstruct picture`): raised when the drawing changes, so every picture is redrawn. 2: the light stage; 3: pale parts keep their shading; 5: always dark, with a material floor for dark filament. */
const PICTURE_VERSION = 5;

/**
 * The picture's file name, `pictures/<role>-<files>-<drawing>.png`: changes whenever what it draws changes (a file, a
 * spool, a seat), so client caches refresh. `<files>` changes only when a source file does (its inode, size or mtime:
 * a replaced file is a new inode even at the same size and time, review S3 on #539), so a picture of an earlier file is
 * told apart from one only drawn in another colour.
 */
export async function pictureName(dir: string, role: PictureRole, spec: PictureSpec): Promise<string | undefined> {
  const sources = [spec.model, spec.object, spec.photo, ...(spec.parts ?? []).map(part => part.mesh)].filter((path): path is string => !!path);
  if (!sources.length) return undefined;
  const files = [];
  for (const source of sources) {
    const info = await stat(join(dir, source)).catch(() => undefined);
    if (!info?.isFile()) return undefined;
    files.push([source, info.ino, info.size, Math.round(info.mtimeMs)]);
  }
  const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 8);
  return `pictures/${role}-${hash(files)}-${hash({v: PICTURE_VERSION, spec, files})}.png`;
}

/** The source-files part of a picture's name; undefined for a name from before it had one. */
const filesKey = (name: string | undefined) => name ? /-([0-9a-f]{8})-[0-9a-f]{8}\.png$/.exec(name)?.[1] : undefined;
/** True when `old` is a picture of other files than `wanted` would be (not only another colour or seat). */
export const ofOtherFiles = (old: string | undefined, wanted: string) => {
  const was = filesKey(old);
  return was !== undefined && was !== filesKey(wanted);
};

/**
 * Keeps each project's pictures current: draws one once when what it shows changes, one project at a time, and records
 * the names on the project (`pictures`, and `picture` for the lead one) and the roles with none (`pictureStates`).
 * - A picture only drawn in another colour stays until its new one is drawn, and stays if that redraw fails.
 * - A picture of an earlier file never stands for a new one (review S3 on #539: a 3MF's picture comes before its pass's
 *   render on every client): it is taken down as soon as the file changes, before the queue reaches the project, and
 *   the role says `drawing`; if the redraw fails, `failed`.
 * - What was tried is remembered: a drawing that failed (a photo whose subject can't be cut out) is not tried again,
 *   and nothing is written, until what the picture would show changes.
 * - Nothing is saved, and no event goes out, when the names didn't change.
 * Each project's work runs in one queue and reads the project afresh there, so two quick changes never save out of order.
 */
export class ProjectPictures {
  readonly #draw: DrawPicture | undefined;
  readonly #save: (id: string, names: ProjectPictureNames, object: StmObject, states: ProjectPictureStates) => Promise<void>;
  readonly #read: (id: string) => Promise<StmObject>;
  /** Per project: the inputs last tried (role → name wanted), so `ensure` does nothing until they change. */
  readonly #attempted = new Map<string, string>();
  readonly #pending = new Set<string>();
  /** Projects that changed while their pictures were being drawn: drawn again once that drawing ends (#858). */
  readonly #again = new Set<string>();
  #queue: Promise<unknown> = Promise.resolve();

  constructor(draw: DrawPicture | undefined, save: (id: string, names: ProjectPictureNames, object: StmObject, states: ProjectPictureStates) => Promise<void>,
      read?: (id: string) => Promise<StmObject>) {
    this.#draw = draw; this.#save = save; this.#read = read ?? (async () => { throw new Error('no store'); });
  }

  /** Queues whatever of the project's pictures is missing or out of date. Never waits for the drawing. */
  ensure(object: StmObject, dir: string): void {
    const draw = this.#draw;
    if (!draw) return;
    // #858 (the DAD replay): parts that landed while the picture was drawn from the 3MF's one colour were never drawn.
    if (this.#pending.has(object.id)) { this.#again.add(object.id); return; }
    this.#pending.add(object.id);
    // Takes down a picture of an earlier file at once, not when the queue reaches this project.
    const takenDown = this.#takeDownStale(object, dir).catch(() => undefined);
    this.#queue = this.#queue.then(async () => {
      try {
        await takenDown;
        // Again here: a project already queued when its file changed skipped the early take-down.
        await this.#takeDownStale(await this.#read(object.id).catch(() => object), dir).catch(() => undefined);
        const fresh = await this.#read(object.id).catch(() => object);
        const {specs, wanted} = await this.#wanted(fresh, dir);
        const have = fresh.pictures ?? {}, haveStates = fresh.pictureStates ?? {};
        const key = JSON.stringify(wanted);
        const same = sameNames(have, wanted) && fresh.picture === leadPicture(wanted, fresh) && !Object.keys(haveStates).length;
        if (same) { this.#attempted.set(object.id, key); return; }
        // Tried with these very inputs already (and a drawing failed): nothing to do until they change. With every
        // picture already there, only the record is out of date (a `drawing` left by a companion that stopped).
        const allThere = (await Promise.all(Object.values(wanted).map(name => exists(dir, name)))).every(Boolean);
        if (this.#attempted.get(object.id) === key && !allThere) return;
        this.#attempted.set(object.id, key);
        await mkdir(join(dir, 'pictures'), {recursive: true});
        const drawn: ProjectPictureNames = {}, states: ProjectPictureStates = {};
        for (const [role, name] of Object.entries(wanted) as [PictureRole, string][]) {
          if (await exists(dir, name)) { drawn[role] = name; continue; }
          const temp = join(dir, `${name}.drawing.png`);
          if (await draw(dir, specs[role]!, temp).catch(() => false)) { await rename(temp, join(dir, name)); drawn[role] = name; continue; }
          await rm(temp, {force: true});
          // The redraw failed: a picture of these same files (another colour) stays; one of other files never does.
          if (have[role] && !ofOtherFiles(have[role], name) && await exists(dir, have[role]!)) drawn[role] = have[role];
          else states[role] = 'failed';
        }
        // Only the pictures in use are kept.
        const keep = new Set(Object.values(drawn));
        for (const file of await readdir(join(dir, 'pictures')).catch(() => [] as string[]))
          if (!keep.has(`pictures/${file}`) && !file.endsWith('.drawing.png')) await rm(join(dir, 'pictures', file), {force: true});
        if (sameNames(have, drawn) && sameNames(haveStates, states) && fresh.picture === leadPicture(drawn, fresh)) return;
        await this.#save(object.id, drawn, fresh, states);
      } finally {
        this.#pending.delete(object.id);
        if (this.#again.delete(object.id)) { const latest = await this.#read(object.id).catch(() => undefined); if (latest) this.ensure(latest, dir); }
      }
    }).catch(() => undefined);
  }

  async #wanted(object: StmObject, dir: string) {
    const specs = pictureSpecs(object), wanted: ProjectPictureNames = {};
    for (const [role, spec] of Object.entries(specs) as [PictureRole, PictureSpec][]) {
      const name = await pictureName(dir, role, spec);
      if (name) wanted[role] = name;
    }
    return {specs, wanted};
  }

  /** Removes from the project each picture of an earlier file than its role now shows, and marks that role `drawing`. */
  async #takeDownStale(object: StmObject, dir: string): Promise<void> {
    const have = object.pictures ?? {};
    if (!Object.keys(have).length) return;
    const {wanted} = await this.#wanted(object, dir);
    const names: ProjectPictureNames = {...have}, states: ProjectPictureStates = {...object.pictureStates};
    let changed = false;
    for (const role of Object.keys(have) as PictureRole[]) {
      const name = wanted[role];
      if (name && ofOtherFiles(have[role], name) && !(await exists(dir, name))) { delete names[role]; states[role] = 'drawing'; changed = true; }
    }
    if (changed) await this.#save(object.id, names, object, states);
  }

  /** Waits for every queued drawing, and any it queued again (tests, shutdown). */
  async idle(): Promise<void> {
    for (let i = 0; i < 3; i++) { await new Promise(resolve => setTimeout(resolve, 10)); await this.#queue; }
    for (let queue = this.#queue; ; queue = this.#queue) { await queue; await new Promise(resolve => setTimeout(resolve, 10)); if (queue === this.#queue) return; }
  }
}

const exists = async (dir: string, file: string) => stat(join(dir, file)).then(info => info.size > 0, () => false);

const sameNames = (a: Partial<Record<PictureRole, string>>, b: Partial<Record<PictureRole, string>>) =>
  (Object.keys(a) as PictureRole[]).every(role => a[role] === b[role]) && (Object.keys(b) as PictureRole[]).every(role => a[role] === b[role]);

/** The Mac's drawing: `mac-reconstruct picture` (SceneKit and Vision on this Mac). */
export function macDrawPicture(binary: string): DrawPicture {
  const run = promisify(execFile);
  return async (dir, spec, output) => {
    const args = ['picture', output, '--pixels', '720'];
    if (spec.parts?.length) args.push(...(spec.zUp ? ['--z-up'] : []), ...spec.parts.flatMap(part => ['--part', join(dir, part.mesh), ...(part.colour ? ['--part-tint', part.colour.slice(1)] : [])]));
    else if (spec.model) args.push('--model', join(dir, spec.model), ...(spec.zUp ? ['--z-up'] : []), ...(spec.tint ? ['--tint', spec.tint.slice(1)] : []));
    if (spec.object && spec.seats?.length) args.push('--object', join(dir, spec.object), ...spec.seats.flatMap(matrix => ['--seat', matrix.map(value => Number(value.toFixed(6))).join(',')]));
    else if (spec.photo) args.push('--photo', join(dir, spec.photo));
    try { await run(binary, args, {timeout: 120_000}); return (await stat(output)).size > 0; }
    catch { return false; }
  };
}


/** Sealed designs draw from their own files and attempts. No pruning can remove an earlier design's picture. */
export class VersionPictures {
  #queue: Promise<unknown> = Promise.resolve();
  readonly #pending = new Set<string>();
  readonly #again = new Set<string>();
  readonly #attempted = new Map<string, string>();
  constructor(private draw: DrawPicture | undefined, private read: (id: string) => Promise<StmObject>,
    private save: (id: string, versionId: string, names: ProjectPictureNames, states: ProjectPictureStates) => Promise<void>) {}
  ensure(object: StmObject, dir: string): void {
    if (!this.draw || !object.versions?.length) return;
    // #858: a sealed design whose parts landed while its picture was drawn is drawn again, part by part.
    if (this.#pending.has(object.id)) { this.#again.add(object.id); return; }
    this.#pending.add(object.id);
    this.#queue = this.#queue.then(async () => {
      const fresh = await this.read(object.id);
      for (const version of fresh.versions ?? []) {
        const print = fresh.prints?.filter(p => p.versionId === version.id && p.dispatchedAt).at(-1);
        const view: StmObject = {...fresh, current: version.result, print, pictures: version.pictures, picture: version.picture};
        const specs = pictureSpecs(view), names: ProjectPictureNames = {}, states: ProjectPictureStates = {};
        for (const role of ['part', 'together'] as const) {
          const spec = specs[role]; if (!spec) continue;
          const name = await pictureName(dir, role, spec); if (!name) continue;
          const path = `versions/${version.id}/${name}`, key = `${object.id}:${version.id}:${role}`;
          await mkdir(join(dir, 'versions', version.id, 'pictures'), {recursive: true});
          if (await exists(dir, path)) { names[role] = path; continue; }
          if (this.#attempted.get(key) === path) { states[role] = 'failed'; continue; }
          this.#attempted.set(key, path);
          const temp = `${path}.drawing.png`;
          if (await this.draw!(dir, spec, join(dir, temp)).catch(() => false)) { await rename(join(dir, temp), join(dir, path)); names[role] = path; }
          else { await rm(join(dir, temp), {force: true}); states[role] = 'failed'; }
        }
        if (!sameNames(version.pictures ?? {}, names) || !sameNames(version.pictureStates ?? {}, states)) await this.save(object.id, version.id, names, states);
      }
    }).catch(() => undefined).finally(async () => {
      this.#pending.delete(object.id);
      if (this.#again.delete(object.id)) { const latest = await this.read(object.id).catch(() => undefined); if (latest) this.ensure(latest, dir); }
    });
  }
  async idle(): Promise<void> { for (let queue = this.#queue; ; queue = this.#queue) { await queue; await new Promise(resolve => setTimeout(resolve, 10)); if (queue === this.#queue) return; } }
}
