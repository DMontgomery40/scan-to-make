import {projectPlates} from './plates.js';
import {createHash} from 'node:crypto';
import {spawn} from 'node:child_process';
import {watch, type FSWatcher} from 'node:fs';
import {reapWorkerGroup} from '../worker-group.js';
import {lstat, mkdir, readdir, rename, rm, stat} from 'node:fs/promises';
import {join} from 'node:path';
import type {DesignVersion} from './versions.js';
import type {StmObject} from './store.js';
import {seatMatrix} from './seats.js';

/**
 * A project's picture. It is the project page's first picture, drawn as the object alone on the apps' stage, once,
 * here, so every client, notification and Live Activity shows the same one: the result in the spool it prints in (or
 * the neutral material before one is chosen); before a result, the scanned object in its own colours; before a scan
 * model exists, a photo's subject cut out of its room. A designer's file whose every plate has its own picture keeps
 * them; any other file is drawn whole.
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
export type DrawPicture = (dir: string, spec: PictureSpec, output: string, signal?: AbortSignal) => Promise<boolean>;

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
 * What each of the project's pictures draws (CounterpartKit `ProjectGallery`'s entries, for clients that show
 * pictures). Every model file gets one, a 3MF like an STL, drawn as its objects sit in the file. A designer's file
 * that carries its own plate pictures keeps them and gets none drawn; a multi-plate file is drawn whole until the
 * MCP reports which objects sit on which plate.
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
    const pose = current.assembly;
    const seats = pose ? pose.seats : current.seats;
    if (!published && scan && /\.usdz$/i.test(scan) && seats?.length) {
      const parent = model.slice(0, model.lastIndexOf('/') + 1);
      // A copy replaces its scan. A fit needs one common frame, never
      // the meshes shifted onto the build plate, even for a single plate.
      if (object.kind === 'copy' || (seats.length===1 && seats[0]?.replacesScan && !pose)) {
        if (plates.length <= 1 && (!threeMF || parts.length)) specs.together = {...specs.part};
      } else if (pose?.scene && pose.scene === parent + 'together.usdz') {
        specs.together = {model:pose.scene};
      } else {
        const mesh = pose?.mesh ?? (threeMF ? current.mergedMesh : model);
        const sameFrame = mesh && (pose ? mesh === parent + 'use.stl' :
          !threeMF || (!current.design && mesh === model.replace(/\.3mf$/i, '.stl') && (plates.length <= 1 || !!current.plateFile)));
        if (sameFrame && /^(current|versions\/[a-f0-9-]+)\/(model|touched|use)\.stl$/i.test(mesh)) {
          specs.together = {model:mesh, zUp:true, ...(!threeMF && specs.part?.tint ? {tint:specs.part.tint} : {}),
            ...(seats.length===1 && seats[0]?.replacesScan ? {} : {object:scan, seats:seats.map(seat => seatMatrix(seat))})};
        }
      }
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

// v6 changes framing and shading only on printed parts. Keep
// existing photographs and textured scans without running Vision or Metal again.
const MODEL_PICTURE_VERSION = 6;
const ORIGINAL_PICTURE_VERSION = 5;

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
  // A single plate can contain hundreds of meshes. Bound concurrency
  // while retaining source order and the exact names of existing pictures.
  const stamp = async (source: string) => {
    const info = await stat(join(dir, source)).catch(() => undefined);
    return info?.isFile() ? [source, info.ino, info.size, Math.round(info.mtimeMs)] : undefined;
  };
  for (let i = 0; i < sources.length; i += 8) {
    const batch = sources.length === 1 ? [await stamp(sources[0]!)] : await Promise.all(sources.slice(i, i+8).map(stamp));
    if (batch.includes(undefined)) return undefined;
    files.push(...batch);
  }
  const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 8);
  const v = spec.zUp || spec.parts?.length || spec.tint ? MODEL_PICTURE_VERSION : ORIGINAL_PICTURE_VERSION;
  return `pictures/${role}-${hash(files)}-${hash({v, spec, files})}.png`;
}

/** The source-files part of a picture's name; undefined for a name from before it had one. */
const filesKey = (name: string | undefined) => name ? /-([0-9a-f]{8})-[0-9a-f]{8}\.png$/.exec(name)?.[1] : undefined;
/** True when `old` is a picture of other files than `wanted` would be (not only another colour or seat). */
export const ofOtherFiles = (old: string | undefined, wanted: string) => {
  const was = filesKey(old);
  return was !== undefined && was !== filesKey(wanted);
};

/** The Mac's drawing: `mac-reconstruct picture` (SceneKit and Vision on this Mac). */
export function macDrawPicture(binary: string): DrawPicture {
  return async (dir, spec, output, signal) => {
    if (signal?.aborted) return false;
    const args = ['picture', output, '--pixels', '720'];
    if (spec.parts?.length) args.push(...(spec.zUp ? ['--z-up'] : []), ...spec.parts.flatMap(part => ['--part', join(dir, part.mesh), ...(part.colour ? ['--part-tint', part.colour.slice(1)] : [])]));
    else if (spec.model) args.push('--model', join(dir, spec.model), ...(spec.zUp ? ['--z-up'] : []), ...(spec.tint ? ['--tint', spec.tint.slice(1)] : []));
    if (spec.object && spec.seats?.length) args.push('--object', join(dir, spec.object), ...spec.seats.flatMap(matrix => ['--seat', matrix.map(value => Number(value.toFixed(6))).join(',')]));
    else if (spec.photo) args.push('--photo', join(dir, spec.photo));
    const child = spawn(binary, args, {detached:true, stdio:'ignore', timeout:120_000, signal, killSignal:'SIGKILL'});
    reapWorkerGroup(child);
    // An abort reports an error before the writer has stopped. Wait to unlink.
    const ok = await new Promise<boolean>(resolve => {
      child.on('error', () => { if (!child.pid) resolve(false); });
      child.once('close', code => resolve(code === 0));
    });
    return ok && !signal?.aborted && await exists(output);
  };
}

const exists = async (path: string) => lstat(path).then(info => info.isFile() && info.size > 0, () => false);
const directory = async (path: string) => lstat(path).then(info => info.isDirectory(), () => false);
const sameNames = (a: ProjectPictureNames, b: ProjectPictureNames) =>
  (Object.keys(a) as PictureRole[]).every(role => a[role] === b[role]) && (Object.keys(b) as PictureRole[]).every(role => a[role] === b[role]);
const versionKey = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const owned = /^(?:part|together|scan|photo)-[a-f0-9]{8}-[a-f0-9]{8}\.png(?:\.drawing\.png)?$/;

// The queue owns only its generated names. Never recursively remove a folder,
// follow a link into another project or recreate a deleted project's parents.
async function prune(folder: string, ...keep: ProjectPictureNames[]) {
  if (!await directory(folder)) return;
  const names = new Set(keep.flatMap(item => Object.values(item)).map(path => path.split('/').at(-1)));
  for (const file of await readdir(folder, {withFileTypes:true})) {
    if (file.isFile() && owned.test(file.name) && !names.has(file.name))
      await rm(join(folder,file.name), {force:true});
  }
}

function viewOf(object: StmObject, versionId?: string): StmObject | undefined {
  if (!versionId) return object;
  const version = object.versions?.find(v => v.id === versionId);
  if (!version) return undefined;
  const print = object.prints?.filter(p => p.versionId === versionId && p.dispatchedAt).at(-1);
  return {...object, current:version.result, print, pictures:version.pictures, picture:version.picture, pictureStates:version.pictureStates};
}

function specsFor(view: StmObject, sealed: boolean) {
  const specs = pictureSpecs(view);
  if (sealed) { delete specs.photo; delete specs.scan; }
  return specs;
}

async function wantedFor(dir: string, specs: ReturnType<typeof pictureSpecs>, versionId?: string) {
  const wanted: ProjectPictureNames = {};
  for (const [role, spec] of Object.entries(specs) as [PictureRole, PictureSpec][]) {
    const name = await pictureName(dir, role, spec);
    if (name) wanted[role] = versionId ? `versions/${versionId}/${name}` : name;
  }
  return wanted;
}

/**
 * One native directory subscription on the Mac, shared by both galleries.
 * A list delta still checks every object.json. An unchanged immutable record
 * only needs its pictures inspected when a file changed. Recheck periodically
 * too (events can be coalesced or dropped). No per-file watchers or timers.
 */
export class GalleryChanges {
  #watcher?: FSWatcher;
  #checked = new Map<string, {record: WeakRef<StmObject>; at: number}>();

  constructor(root: string, subscribe = (change: (name:string|null) => void) =>
    watch(root, {recursive:true, persistent:false}, (_event,name) => change(name))) {
    try {
      this.#watcher = subscribe(name => {
        const id = name?.split('/', 1)[0];
        if (id && id !== '.' && id !== '..') this.#checked.delete(id);
        else this.#checked.clear();
      });
      this.#watcher.once('error', () => this.close());
      this.#watcher.once('close', () => { this.#watcher = undefined; this.#checked.clear(); });
    } catch { /* A missing folder or unsupported volume needs the ordinary file checks. */ }
  }

  needsCheck(record: StmObject, incremental: boolean, now: number): boolean {
    if (!this.#watcher || !Object.isFrozen(record)) return true;
    const prior = this.#checked.get(record.id);
    if (incremental && prior?.record.deref() === record && now - prior.at < 30_000) return false;
    if (this.#checked.size >= 512) this.#checked.clear();
    this.#checked.set(record.id, {record:new WeakRef(record), at:now});
    return true;
  }

  close() {
    this.#watcher?.close();
    this.#watcher = undefined;
    this.#checked.clear();
  }
}

type SavePictures = (id: string, names: ProjectPictureNames, states: ProjectPictureStates,
  matches: (object: StmObject) => boolean, versionId?: string) => Promise<boolean>;

/**
 * One queue for current pictures, one for sealed designs. A cheap check of
 * the incoming snapshot handles unchanged lists without rereading object.json.
 * Changes while pending schedule one last check, including an empty version list.
 */
export class ProjectPictures {
  readonly #stop = new AbortController();
  readonly #pending = new Set<string>();
  readonly #again = new Set<string>();
  readonly #attempted = new Map<string, string>();
  readonly #swept = new Map<string, string>();
  #queue: Promise<void> = Promise.resolve();

  constructor(private draw: DrawPicture | undefined, private read: (id: string) => Promise<StmObject>,
      private save: SavePictures, private sealed = false) {}

  ensure(object: StmObject, dir: string): void {
    if (!this.draw || this.#stop.signal.aborted) return;
    const id = object.id;
    if (this.#pending.has(id)) { this.#again.add(id); return; }
    if (this.sealed && !object.versions?.length && this.#swept.get(id) === '' && !this.#again.has(id)) return;
    this.#pending.add(id);
    // Take down a stale current picture before a long drawing ahead of it
    // finishes. A later pass may replace the file again while we are queued.
    const check = this.sealed ? undefined : this.#check(object, dir).catch(() => false);
    this.#queue = this.#queue.then(async () => {
      const same = await check;
      if (this.#stop.signal.aborted) return;
      if (!this.sealed && same && !this.#again.has(id) && this.#swept.has(id)) {
        this.#attempted.delete(id);
        return;
      }
      // The sealed check can use this list's record. Read afresh before
      // pruning (first use, or a changed set), and whenever it lost a race.
      const known = this.#swept.get(id);
      const stable = this.sealed && known === (object.versions ?? []).map(v => v.id).join(',');
      if (!stable && !await directory(dir)) return;
      const fresh = stable && !this.#again.has(id) ? object : await this.read(id);
      if (this.sealed) await this.#versions(fresh, dir);
      else {
        // An unchanged first read still sweeps leftovers, but needn't
        // inspect the same meshes and thumbnails twice.
        if (same && fresh === object && !this.#again.has(id)) await prune(join(dir,'pictures'), fresh.pictures ?? {});
        else await this.#render(fresh, dir);
        if (!this.#again.has(id)) this.#swept.set(id, '');
      }
    }).catch(() => undefined).finally(async () => {
      if (this.#again.delete(id) && !this.#stop.signal.aborted) {
        const latest = await this.read(id).catch(() => undefined);
        this.#pending.delete(id);
        if (latest) this.ensure(latest, dir);
      } else this.#pending.delete(id);
    });
  }

  async #versions(fresh: StmObject, dir: string) {
    const versions = fresh.versions ?? [];
    const ids = new Set(versions.map(v => v.id));
    const key = [...ids].join(',');
    const sweep = this.#swept.get(fresh.id) !== key;
    if (sweep) {
      const root = join(dir, 'versions');
      if (await directory(root)) for (const entry of await readdir(root, {withFileTypes:true})) {
        if (!entry.isDirectory() || !versionKey.test(entry.name) || ids.has(entry.name)) continue;
        await prune(join(root,entry.name,'pictures'), {});
        this.#attempted.delete(fresh.id + ':' + entry.name);
      }
    }
    for (const version of versions) {
      if (this.#stop.signal.aborted) return;
      await this.#render(fresh, dir, version, sweep);
    }
    if (!this.#again.has(fresh.id)) this.#swept.set(fresh.id, key);
  }

  async #check(view: StmObject, dir: string) {
    const specs = specsFor(view, false), wanted = await wantedFor(dir,specs);
    if (sameNames(view.pictures ?? {}, wanted) && !Object.keys(view.pictureStates ?? {}).length &&
        view.picture === leadPicture(wanted,view) && (await Promise.all(Object.values(wanted).map(name => exists(join(dir,name))))).every(Boolean)) return true;
    await this.#takeDown(view, dir, wanted, specs);
    return false;
  }

  async #takeDown(view: StmObject, dir: string, wanted: ProjectPictureNames, specs: ReturnType<typeof pictureSpecs>) {
    const names = {...view.pictures}, states = {...view.pictureStates};
    let changed = false;
    for (const role of Object.keys(names) as PictureRole[]) {
      const name = wanted[role];
      if (name && ofOtherFiles(names[role], name) && !await exists(join(dir,name))) {
        delete names[role]; states[role] = 'drawing'; changed = true;
      }
    }
    if (changed && !this.#stop.signal.aborted)
      await this.save(view.id, names, states, o => sameNames(o.pictures ?? {},view.pictures ?? {}) && JSON.stringify(pictureSpecs(o)) === JSON.stringify(specs));
  }

  async #render(object: StmObject, dir: string, version?: DesignVersion, sweep = !this.#swept.has(object.id)) {
    const id = object.id, versionId = version?.id;
    if (version && !versionKey.test(version.id)) return;
    const view = viewOf(object, versionId)!;
    const specs = specsFor(view, !!version), wanted = await wantedFor(dir,specs,versionId);
    const have = view.pictures ?? {}, haveStates = view.pictureStates ?? {};
    const folder = version ? join(dir,'versions',version.id,'pictures') : join(dir,'pictures');
    const target = version ? id + ':' + version.id : id;
    const key = JSON.stringify(wanted);
    const allThere = (await Promise.all(Object.values(wanted).map(name => exists(join(dir,name))))).every(Boolean);
    const lead = (names: ProjectPictureNames) => version ? names.part : leadPicture(names,view);
    if (sweep) {
      if (version && (!await directory(join(dir,'versions')) || !await directory(join(dir,'versions',version.id)))) return;
      // A crash after rename and before save can leave the wanted file.
      await prune(folder, have, wanted);
    }
    if (allThere && sameNames(have,wanted) && view.picture === lead(wanted) && !Object.keys(haveStates).length) {
      this.#attempted.delete(target);
      return;
    }
    if (this.#attempted.get(target) === key && !allThere) return;
    if (!version) await this.#takeDown(view,dir,wanted,specs);
    const drawn: ProjectPictureNames = {}, states: ProjectPictureStates = {};
    if (!allThere) {
      if (version && (!await directory(join(dir,'versions')) || !await directory(join(dir,'versions',version.id)))) return;
      await mkdir(folder).catch(error => { if (error.code !== 'EEXIST') throw error; });
      if (!await directory(folder)) return;
    }
    // A single publication can span several files. If an abort, later
    // version or failed write interrupts it, undo only this draw's outputs.
    const created: string[] = [];
    try {
      for (const [role, name] of Object.entries(wanted) as [PictureRole,string][]) {
        if (this.#stop.signal.aborted) return;
        const output = join(dir,name);
        if (allThere || await exists(output)) { drawn[role] = name; continue; }
        const temp = output + '.drawing.png';
        // A renderer must not write through a pre-existing symbolic link.
        const leftover = await lstat(temp).catch(() => undefined);
        if (leftover && !leftover.isFile()) return;
        if (leftover) await rm(temp, {force:true});
        try {
          if (await this.draw!(dir,specs[role]!,temp,this.#stop.signal).catch(() => false)
              && !this.#stop.signal.aborted && await exists(temp)) {
            await rename(temp,output);
            created.push(name);
            drawn[role] = name;
            continue;
          }
        } finally { await rm(temp, {force:true}); }
        if (!version && have[role] && !ofOtherFiles(have[role],name) && await exists(join(dir,have[role]!))) drawn[role] = have[role];
        else states[role] = 'failed';
      }
      if (this.#stop.signal.aborted) return;
      // Gate both the bytes (a pass may reuse a name) and, inside the write
      // queue, the current model, selected plate, tint, seats and parts.
      const matches = (latest: StmObject) => {
        const current = viewOf(latest,versionId);
        return !this.#stop.signal.aborted && !!current && JSON.stringify(specsFor(current,!!version)) === JSON.stringify(specs);
      };
      const unchanged = !created.length && sameNames(have,drawn) && sameNames(haveStates,states) && view.picture === lead(drawn);
      if (!sameNames(wanted, await wantedFor(dir,specs,versionId)) ||
          (!unchanged && !await this.save(id,drawn,states,matches,versionId))) {
        this.#again.add(id);
        this.#swept.delete(id);
        return;
      }
      created.length = 0;
    } finally {
      if (created.length && await directory(folder)) {
        // Even a post-commit notification failure must keep a published file.
        const latest = await this.read(id).catch(() => undefined);
        if (latest && (!version || (await directory(join(dir,'versions')) && await directory(join(dir,'versions',version.id))))) {
          const kept = Object.values(viewOf(latest,versionId)?.pictures ?? {});
          for (const name of created) if (!kept.includes(name)) await rm(join(dir,name), {force:true});
        }
      }
    }
    if (Object.keys(states).length || !sameNames(drawn, wanted)) this.#attempted.set(target,key);
    else this.#attempted.delete(target);
    await prune(folder,drawn);
  }

  forget(id: string) {
    this.#swept.delete(id);
    this.#again.delete(id);
    for (const key of this.#attempted.keys()) if (key === id || key.startsWith(id + ':')) this.#attempted.delete(key);
  }

  async idle(): Promise<void> {
    for (;;) {
      const queue = this.#queue;
      await queue;
      if (queue === this.#queue) return;
    }
  }

  close(): Promise<void> {
    this.#stop.abort();
    return this.idle();
  }
}
