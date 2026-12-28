import {createHash, randomUUID} from 'node:crypto';
import {lstat, mkdir, open, readFile, readdir, rename, rm, writeFile} from 'node:fs/promises';
import {constants} from 'node:fs';
import {join, resolve} from 'node:path';
import {z} from 'zod';
import {inspectModelFile, type ModelFileOrigin} from './model-file.js';
import {printerBackendSchema, printerSelectionSchema, type PrinterBackend, type PrinterSelection} from './config.js';

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const safeBasename = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/).refine(name => name !== '.' && name !== '..');
const artifactSchema = z.strictObject({
  file: safeBasename,
  sha256: digest,
  byteLength: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
});
export type HandoffArtifact = z.infer<typeof artifactSchema>;

export const handoffStatusSchema = z.enum(['ready', 'claimed', 'designed', 'sliced', 'printed', 'uncertain', 'failed']);
export type HandoffStatus = z.infer<typeof handoffStatusSchema>;

export const handoffManifestSchema = z.strictObject({
  schema: z.literal('scan-to-make.printer-handoff/0.1'),
  id: z.uuid(),
  createdAtMs: z.number().int().nonnegative(),
  prompt: z.string().max(8000),
  backend: printerBackendSchema,
  selection: printerSelectionSchema.optional(),
  cleanStl: artifactSchema.optional(),
  sourceModel: artifactSchema.extend({format: z.enum(['stl', '3mf'])}).optional(),
  designedStl: artifactSchema.optional(),
  artifacts: z.record(z.string(), artifactSchema),
  status: handoffStatusSchema,
  claimedBy: z.string().max(256).optional(),
  failure: z.string().max(2048).optional(),
}).refine(value => !!value.cleanStl !== !!value.sourceModel, 'Choose one input artifact');
export type HandoffManifest = z.infer<typeof handoffManifestSchema>;

const MAX_STL_BYTES = 64 * 1024 * 1024;
const DIGEST_CACHE_LIMIT = 512;
const LIST_CONCURRENCY = 8;
const DEFAULT_KEEP_TERMINAL_COUNT = 20;
const DEFAULT_PRUNE_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
const PRUNABLE_STATUSES: ReadonlySet<HandoffStatus> = new Set(['printed', 'failed']);
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const bundleId = z.uuid();
const digestCache = new Map<string, string>();

export interface PruneBundlesOptions {
  /** Minimum number of most-recent terminal (`printed`/`failed`) bundles to keep regardless of age. Default 20. */
  keepTerminalCount?: number;
  /** Minimum age in ms before terminal bundles beyond `keepTerminalCount` are removed. Default 14 days. */
  maxAgeMs?: number;
  /** Bundle IDs that must never be removed (active bundles and bundles still referenced by projects). */
  preserveIds?: Iterable<string>;
  /** Clock for deterministic testing. */
  now?: () => number;
}

function digestKey(path: string, stat: {dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint}): string {
  return `${path}\0${stat.dev}\0${stat.ino}\0${stat.size}\0${stat.mtimeNs}\0${stat.ctimeNs}`;
}

function digestCacheGet(key: string): string | undefined {
  const value = digestCache.get(key);
  if (value !== undefined) {
    digestCache.delete(key);
    digestCache.set(key, value);
  }
  return value;
}

function digestCacheSet(key: string, value: string): void {
  if (digestCache.has(key)) digestCache.delete(key);
  digestCache.set(key, value);
  if (digestCache.size > DIGEST_CACHE_LIMIT) {
    const oldest = digestCache.keys().next().value;
    if (oldest !== undefined) digestCache.delete(oldest);
  }
}

async function rememberWrittenDigest(
  path: string,
  before: import('node:fs').BigIntStats,
  digestValue: string,
): Promise<void> {
  const after = await lstat(path, {bigint: true}).catch(() => undefined);
  if (
    after?.isFile()
    && after.dev === before.dev
    && after.ino === before.ino
    && after.size === before.size
    && after.mtimeNs === before.mtimeNs
  ) {
    digestCacheSet(digestKey(path, after), digestValue);
  }
}

function artifactFor(file: string, bytes: Buffer, digestValue = sha256(bytes)): HandoffArtifact {
  return {file, sha256: digestValue, byteLength: bytes.length};
}
async function writeAtomically(path: string, bytes: Buffer, knownDigest?: string): Promise<void> {
  const temporary = `${path}.tmp-${randomUUID()}`;
  let before: import('node:fs').BigIntStats | undefined;
  try {
    if (knownDigest) {
      const handle = await open(temporary, 'wx', 0o600);
      try {
        await handle.writeFile(bytes);
        before = await handle.stat({bigint: true});
      } finally { await handle.close(); }
    } else {
      await writeFile(temporary, bytes, {flag: 'wx', mode: 0o600});
    }
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, {force: true}).catch(() => undefined);
    throw error;
  }
  if (knownDigest && before) await rememberWrittenDigest(path, before, knownDigest);
}
async function verifyFile(path: string, artifact: HandoffArtifact): Promise<void> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await handle.stat({bigint: true});
    if (!stat.isFile() || stat.size !== BigInt(artifact.byteLength)) throw new Error('Handoff artifact identity mismatch');
    const key = digestKey(path, stat);
    let actual = digestCacheGet(key);
    if (actual === undefined) {
      const bytes = await handle.readFile();
      if (bytes.length !== artifact.byteLength) throw new Error('Handoff artifact identity mismatch');
      actual = sha256(bytes);
      digestCacheSet(key, actual);
    }
    if (actual !== artifact.sha256) throw new Error('Handoff artifact identity mismatch');
  } finally { await handle.close(); }
}

/**
 * Filesystem handoff bundles: one directory per handoff holding the clean
 * STL, the user's prompt and the chosen backend, for a desktop agent session
 * to claim locally and for the companion to print from afterwards.
 */
export class HandoffBundleStore {
  readonly #root: string;
  constructor(root: string) { this.#root = resolve(root); }

  directory(id: string): string { return join(this.#root, bundleId.parse(id)); }
  private manifestPath(id: string): string { return join(this.directory(id), 'handoff.json'); }

  async create(input: ({stl: Buffer; model?: never} | {model: {bytes: Buffer; format: 'stl' | '3mf'; origin?: ModelFileOrigin}; stl?: never}) & {prompt: string; backend: PrinterBackend; selection?: PrinterSelection}): Promise<HandoffManifest> {
    const bytes = input.model?.bytes ?? input.stl;
    if (!Buffer.isBuffer(bytes) || bytes.length < 84 || bytes.length > MAX_STL_BYTES) {
      throw new Error('Clean STL byte limit exceeded');
    }
    z.string().max(8000).parse(input.prompt);
    printerBackendSchema.parse(input.backend);
    if (input.selection !== undefined) printerSelectionSchema.parse(input.selection);
    const id = randomUUID();
    const stl = Buffer.from(bytes);
    if (input.model) inspectModelFile(stl, input.model.format, input.model.origin ? {origin: input.model.origin} : {});
    const file = input.model ? `original.${input.model.format}` : 'clean.stl';
    const stlDigest = sha256(stl);
    const artifact = artifactFor(file, stl, stlDigest);
    const manifest = handoffManifestSchema.parse({
      schema: 'scan-to-make.printer-handoff/0.1', id, createdAtMs: Date.now(),
      prompt: input.prompt, backend: input.backend,
      ...(input.selection === undefined ? {} : {selection: input.selection}),
      ...(input.model ? {sourceModel: {...artifact, format: input.model.format}} : {cleanStl: artifact}), artifacts: {}, status: 'ready',
    });
    await mkdir(this.#root, {recursive: true, mode: 0o700});
    const staging = join(this.#root, `.tmp-${id}`);
    await mkdir(staging, {mode: 0o700});
    let writtenStat: import('node:fs').BigIntStats;
    try {
      const handle = await open(join(staging, file), 'wx', 0o600);
      try {
        await handle.writeFile(stl);
        writtenStat = await handle.stat({bigint: true});
      } finally { await handle.close(); }
      await writeFile(join(staging, 'handoff.json'), JSON.stringify(manifest) + '\n', {flag: 'wx', mode: 0o600});
      await rename(staging, this.directory(id));
    } catch (error) {
      await rm(staging, {recursive: true, force: true}).catch(() => undefined);
      throw error;
    }
    await rememberWrittenDigest(join(this.directory(id), file), writtenStat, stlDigest);
    return structuredClone(manifest);
  }

  async read(id: string): Promise<HandoffManifest> {
    const manifest = handoffManifestSchema.parse(JSON.parse(await readFile(this.manifestPath(id), 'utf8')));
    if (manifest.id !== bundleId.parse(id)) throw new Error('Handoff bundle identity mismatch');
    const source = manifest.sourceModel ?? manifest.cleanStl!;
    await verifyFile(join(this.directory(id), source.file), source);
    if (manifest.designedStl) await verifyFile(join(this.directory(id), manifest.designedStl.file), manifest.designedStl);
    for (const artifact of Object.values(manifest.artifacts)) {
      await verifyFile(join(this.directory(id), artifact.file), artifact);
    }
    return manifest;
  }

  async list(): Promise<HandoffManifest[]> {
    const entries = (await readdir(this.#root).catch(() => [])).filter(entry => bundleId.safeParse(entry).success);
    const manifests: HandoffManifest[] = new Array(entries.length);
    let next = 0;
    const worker = async () => {
      while (next < entries.length) {
        const index = next++;
        manifests[index] = await this.read(entries[index]!);
      }
    };
    await Promise.all(Array.from({length: Math.min(LIST_CONCURRENCY, entries.length)}, worker));
    return manifests.sort((a, b) => a.createdAtMs - b.createdAtMs);
  }

  private async writeManifest(manifest: HandoffManifest): Promise<void> {
    await writeAtomically(this.manifestPath(manifest.id), Buffer.from(JSON.stringify(manifest) + '\n'));
  }
  private async update(id: string, patch: Partial<HandoffManifest>): Promise<HandoffManifest> {
    const current = await this.read(id);
    const next = handoffManifestSchema.parse({...current, ...patch, id: current.id});
    await this.writeManifest(next);
    return next;
  }
  // Publishes replacement bytes under a digest-versioned name first, so the
  // manifest never points at bytes that fail its previous digest mid-swap.
  // A name already owned by another manifest entry is versioned the same
  // way, so a new artifact key can never overwrite a sibling's file.
  private async publishReplacement(
    id: string, fileName: string, copy: Buffer, existing: HandoffArtifact | undefined, ownedFiles: ReadonlySet<string>,
  ): Promise<HandoffArtifact> {
    const digest = sha256(copy);
    if (existing?.sha256 === digest && existing.byteLength === copy.length) return existing;
    let target = fileName;
    if (existing || ownedFiles.has(target)) {
      const dot = fileName.lastIndexOf('.');
      target = dot > 0 ? `${fileName.slice(0, dot)}-${digest.slice(0, 12)}${fileName.slice(dot)}` : `${fileName}-${digest.slice(0, 12)}`;
      safeBasename.parse(target);
      if (ownedFiles.has(target)) throw new Error('Artifact file already in use');
    }
    await writeAtomically(join(this.directory(id), target), copy, digest);
    return artifactFor(target, copy, digest);
  }

  async claim(id: string, claimedBy: string): Promise<HandoffManifest> {
    const current = await this.read(id);
    if (current.status !== 'ready') throw new Error(`Handoff bundle is not ready to claim: ${current.status}`);
    const next = handoffManifestSchema.parse({...current, status: 'claimed', claimedBy: z.string().max(256).parse(claimedBy)});
    await this.writeManifest(next);
    return next;
  }
  setStatus(id: string, status: HandoffStatus, failure?: string): Promise<HandoffManifest> {
    return this.update(id, {status, failure: failure?.slice(0, 2048)});
  }

  async writeDesignedStl(id: string, bytes: Buffer): Promise<HandoffManifest> {
    if (!Buffer.isBuffer(bytes) || bytes.length < 84 || bytes.length > MAX_STL_BYTES) throw new Error('Designed STL byte limit exceeded');
    const current = await this.read(id);
    if (current.sourceModel) throw new Error('Published originals cannot be replaced by a design pass');
    const copy = Buffer.from(bytes);
    const owned = new Set([current.cleanStl!.file, ...Object.values(current.artifacts).map(artifact => artifact.file)]);
    const designedStl = await this.publishReplacement(id, 'designed.stl', copy, current.designedStl, owned);
    const next = handoffManifestSchema.parse({...current, designedStl, status: 'designed'});
    await this.writeManifest(next);
    return next;
  }

  async recordArtifact(id: string, name: string, fileName: string, bytes: Buffer): Promise<HandoffManifest> {
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(name)) throw new Error('Invalid artifact name');
    safeBasename.parse(fileName);
    if (fileName === 'handoff.json') throw new Error('Invalid artifact file');
    if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > MAX_STL_BYTES) throw new Error('Artifact byte limit exceeded');
    const current = await this.read(id);
    const copy = Buffer.from(bytes);
    const owned = new Set([
      (current.sourceModel ?? current.cleanStl!).file,
      ...(current.designedStl ? [current.designedStl.file] : []),
      ...Object.entries(current.artifacts).filter(([key]) => key !== name).map(([, artifact]) => artifact.file),
    ]);
    const artifact = await this.publishReplacement(id, fileName, copy, current.artifacts[name], owned);
    const next = handoffManifestSchema.parse({...current, artifacts: {...current.artifacts, [name]: artifact}});
    await this.writeManifest(next);
    return next;
  }

  stlPath(manifest: HandoffManifest): string {
    return join(this.directory(manifest.id), (manifest.sourceModel ?? manifest.designedStl ?? manifest.cleanStl!).file);
  }

  /**
   * Prunes old terminal (`printed` / `failed`) bundles beyond `keepTerminalCount` and older than `maxAgeMs`.
   * Fail-closed: never deletes `ready`, `claimed`, `designed`, `sliced`, `uncertain`, unreadable/corrupt bundles,
   * or any ID in `preserveIds`.
   */
  async prune(options: PruneBundlesOptions = {}): Promise<{removed: string[]; kept: number}> {
    const keepTerminalCount = Math.max(0, options.keepTerminalCount ?? DEFAULT_KEEP_TERMINAL_COUNT);
    const maxAgeMs = Math.max(0, options.maxAgeMs ?? DEFAULT_PRUNE_MAX_AGE_MS);
    const now = (options.now ?? Date.now)();
    const preserved = new Set(options.preserveIds ?? []);
    const entries = (await readdir(this.#root).catch(() => [])).filter(entry => bundleId.safeParse(entry).success);
    if (!entries.length) return {removed: [], kept: 0};

    const readStatus = async (id: string): Promise<{id: string; status: HandoffStatus; createdAtMs: number} | undefined> => {
      try {
        const parsed = handoffManifestSchema.safeParse(JSON.parse(await readFile(this.manifestPath(id), 'utf8')));
        if (!parsed.success || parsed.data.id !== id) return undefined;
        return {id, status: parsed.data.status, createdAtMs: parsed.data.createdAtMs};
      } catch {
        return undefined;
      }
    };

    const candidates: {id: string; createdAtMs: number}[] = [];
    let next = 0;
    const worker = async () => {
      while (next < entries.length) {
        const id = entries[next++]!;
        if (preserved.has(id)) continue;
        const info = await readStatus(id);
        if (!info || !PRUNABLE_STATUSES.has(info.status)) continue;
        candidates.push({id: info.id, createdAtMs: info.createdAtMs});
      }
    };
    await Promise.all(Array.from({length: Math.min(LIST_CONCURRENCY, entries.length)}, worker));

    candidates.sort((a, b) => b.createdAtMs - a.createdAtMs || b.id.localeCompare(a.id));
    const expired = candidates.slice(keepTerminalCount).filter(item => maxAgeMs === 0 || now - item.createdAtMs >= maxAgeMs);
    const removed: string[] = [];
    for (const candidate of expired) {
      // Re-verify terminal status immediately before removal so a concurrent state change can never be deleted.
      const latest = await readStatus(candidate.id);
      if (!latest || !PRUNABLE_STATUSES.has(latest.status) || preserved.has(candidate.id)) continue;
      await rm(this.directory(candidate.id), {recursive: true, force: true}).catch(() => undefined);
      removed.push(candidate.id);
    }
    return {removed, kept: entries.length - removed.length};
  }
}
