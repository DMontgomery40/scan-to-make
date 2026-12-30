import {z} from 'zod';
import {createHash} from 'node:crypto';
import {constants} from 'node:fs';
import {open, readFile, realpath, unlink, writeFile} from 'node:fs/promises';
import {dirname, isAbsolute, join, relative, sep} from 'node:path';
import {printerSlicerSchema} from '@scan-to-make/printer-handoff';

export const DESIGN_SLICES_FILE = 'design-slices.ndjson';
export const DESIGN_SLICES_PARENT_FILE = 'design-slices-parent.json';
export const designSlicesPath = (stockPath: string): string => join(dirname(stockPath), DESIGN_SLICES_FILE);

const MAX_DESIGN_SLICES_BYTES = 1024 * 1024;
const MAX_DESIGN_SLICES_LINES = 4096;
const MAX_PARENT_LINK_BYTES = 4096;
const MAX_RESUME_HOPS = 16;

/** Explicit design-process slicer inputs accepted from a scoped code worker's design-slices receipt. */
export const designSliceSlicerSchema = printerSlicerSchema.pick({
  wallLoops: true,
  layerHeightMm: true,
  sparseInfillDensity: true,
  quality: true,
  strength: true,
  enableSupport: true,
  supportType: true,
  processIntent: true,
});

export type DesignSliceSlicer = z.infer<typeof designSliceSlicerSchema>;

/** Resolved slicer machine family and nozzle diameter (never raw serials, trays, or arbitrary strings). */
export const designSliceMachineSchema = z.strictObject({
  model: z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$/).optional(),
  nozzleDiameterMm: z.number().finite().min(0.1).max(2.0).optional(),
});

export type DesignSliceMachine = z.infer<typeof designSliceMachineSchema>;

export const designSliceRecordSchema = z.strictObject({
  version: z.literal(1),
  sourceSha256: z.string().regex(/^[0-9a-f]{64}$/i).transform(value => value.toLowerCase()),
  plateIndex: z.number().int().min(0).max(999).default(0),
  slicer: designSliceSlicerSchema,
  machine: designSliceMachineSchema.optional(),
});

export interface DesignSlice {
  sourceSha256: string;
  plateIndex: number;
  slicer: DesignSliceSlicer;
  machine?: DesignSliceMachine;
}

const parentLinkSchema = z.strictObject({
  version: z.literal(1),
  parent: z.string().regex(/^[A-Za-z0-9._-]{1,128}$/).refine(name => name !== '.' && name !== '..'),
});

/**
 * Canonical reduction key for a design-slice binding: (plateIndex, normalized lowercase machine.model,
 * machine.nozzleDiameterMm). Keeps per-machine settings and resets isolated on the same plate.
 */
export function designSliceKey(input: Pick<DesignSlice, 'plateIndex' | 'machine'>): string {
  const model = typeof input.machine?.model === 'string' ? input.machine.model.trim().toLowerCase() : '';
  const nozzle = typeof input.machine?.nozzleDiameterMm === 'number' && Number.isFinite(input.machine.nozzleDiameterMm)
    ? String(Number(input.machine.nozzleDiameterMm.toFixed(4)))
    : '';
  return JSON.stringify([input.plateIndex, model, nozzle]);
}

async function readBoundedRegularFileTail(path: string, maxBytes: number): Promise<string | undefined> {
  const flags = constants.O_RDONLY | (typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0);
  let handle;
  try {
    handle = await open(path, flags);
    const info = await handle.stat();
    if (!info.isFile() || info.size === 0) return undefined;
    const truncated = info.size > maxBytes;
    const readSize = truncated ? maxBytes : info.size;
    const fileStart = truncated ? info.size - maxBytes : 0;
    const buffer = Buffer.allocUnsafe(readSize);
    let offset = 0;
    while (offset < readSize) {
      const {bytesRead} = await handle.read(buffer, offset, readSize - offset, fileStart + offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    const text = buffer.subarray(0, offset).toString('utf8');
    if (!truncated) return text;
    // Drop the leading partial line when reading a tail window so newest lines always win cleanly.
    const firstNewline = text.indexOf('\n');
    return firstNewline >= 0 ? text.slice(firstNewline + 1) : undefined;
  } catch {
    return undefined;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function resolveSiblingPassDir(passesRootReal: string, candidateDir: string): Promise<{realDir: string; name: string} | undefined> {
  const candidateReal = await realpath(candidateDir).catch(() => undefined);
  if (!candidateReal) return undefined;
  const rel = relative(passesRootReal, candidateReal);
  if (!rel || rel === '.' || rel === '..' || rel.startsWith('..') || isAbsolute(rel) || rel.includes(sep)) return undefined;
  return {realDir: candidateReal, name: rel};
}

/**
 * Records an authenticated same-project sibling parent pass name inside `currentPassDir` so multi-hop
 * resume chains (e.g. stopped twice with no new slice) preserve earlier receipts safely.
 */
export async function recordResumedPassParent(currentPassDir: string, resumedPassDir: string): Promise<void> {
  const [passesRootReal, currentReal] = await Promise.all([
    realpath(dirname(currentPassDir)).catch(() => undefined),
    realpath(currentPassDir).catch(() => undefined),
  ]);
  if (!passesRootReal || !currentReal) return;
  const sibling = await resolveSiblingPassDir(passesRootReal, resumedPassDir);
  if (!sibling || sibling.realDir === currentReal) return;
  const checked = parentLinkSchema.safeParse({version: 1, parent: sibling.name});
  if (!checked.success) return;
  await writeFile(join(currentReal, DESIGN_SLICES_PARENT_FILE), JSON.stringify(checked.data), {mode: 0o600}).catch(() => undefined);
}

/** Clears the resumed parent breadcrumb when a pass falls back to cold-start. */
export async function clearResumedPassParent(currentPassDir: string): Promise<void> {
  await unlink(join(currentPassDir, DESIGN_SLICES_PARENT_FILE)).catch(() => undefined);
}

/**
 * Resolves the bounded, cycle-free, same-project sibling receipt chain oldest-first ending with `currentPassDir`.
 * Rejects nested directories, cross-project paths, symlinks, and loops.
 */
export async function resolveDesignSliceReceiptChain(currentPassDir: string, resumedPassDir?: string): Promise<string[]> {
  const currentReceipt = designSlicesPath(join(currentPassDir, 'pass-stock.json'));
  if (!resumedPassDir) return [currentReceipt];
  const [passesRootReal, currentReal] = await Promise.all([
    realpath(dirname(currentPassDir)).catch(() => undefined),
    realpath(currentPassDir).catch(() => undefined),
  ]);
  if (!passesRootReal || !currentReal) return [currentReceipt];
  const visited = new Set<string>([currentReal]);
  const ancestorsNewestFirst: string[] = [];
  let candidate: string | undefined = resumedPassDir;
  for (let hop = 0; hop < MAX_RESUME_HOPS && candidate; hop++) {
    const sibling = await resolveSiblingPassDir(passesRootReal, candidate);
    if (!sibling || visited.has(sibling.realDir)) break;
    visited.add(sibling.realDir);
    ancestorsNewestFirst.push(designSlicesPath(join(sibling.realDir, 'pass-stock.json')));
    const rawLink = await readBoundedRegularFileTail(join(sibling.realDir, DESIGN_SLICES_PARENT_FILE), MAX_PARENT_LINK_BYTES);
    if (!rawLink) break;
    let parsedLink: unknown;
    try { parsedLink = JSON.parse(rawLink); } catch { break; }
    const link = parentLinkSchema.safeParse(parsedLink);
    if (!link.success) break;
    candidate = join(passesRootReal, link.data.parent);
  }
  return [...ancestorsNewestFirst.reverse(), currentReceipt];
}

function applyDesignSliceLines(ndjson: string, normalizedTarget: string, byKey: Map<string, DesignSlice>): void {
  const lines = ndjson.split(/\r?\n/);
  // Process the newest tail window so old rows can never win after the line cap.
  const start = Math.max(0, lines.length - MAX_DESIGN_SLICES_LINES);
  for (let i = start; i < lines.length; i++) {
    const raw = lines[i]!.trim();
    if (!raw) continue;
    let parsedJson: unknown;
    try { parsedJson = JSON.parse(raw); } catch { continue; }
    const checked = designSliceRecordSchema.safeParse(parsedJson);
    if (!checked.success) continue;
    const {sourceSha256, plateIndex, slicer, machine} = checked.data;
    if (sourceSha256 !== normalizedTarget) continue;
    const compactSlicer = Object.fromEntries(
      Object.entries(slicer).filter(([, value]) => value !== undefined),
    ) as DesignSliceSlicer;
    const compactMachine = machine
      ? Object.fromEntries(Object.entries(machine).filter(([, value]) => value !== undefined)) as DesignSliceMachine
      : undefined;
    const hasMachine = compactMachine !== undefined && Object.keys(compactMachine).length > 0;
    const entry: DesignSlice = {
      sourceSha256,
      plateIndex,
      slicer: compactSlicer,
      ...(hasMachine ? {machine: compactMachine} : {}),
    };
    const key = designSliceKey(entry);
    // Delete then set so insertion order reflects stable update order on equal plateIndex.
    byKey.delete(key);
    byKey.set(key, entry);
  }
}

/**
 * Parses one or more design-slices.ndjson receipts (oldest first, newest last) for one adopted source file hash.
 * Keeps only the latest matching entry per (plateIndex, normalized machine.model, machine.nozzleDiameterMm);
 * an empty `slicer: {}` is retained for that binding to signal an explicit reset, while no matching record returns `undefined`.
 */
export function parseDesignSlices(ndjson: string | readonly string[], targetSha256: string): DesignSlice[] | undefined {
  const normalizedTarget = targetSha256.toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(normalizedTarget)) return undefined;
  const byKey = new Map<string, DesignSlice>();
  const sources = typeof ndjson === 'string' ? [ndjson] : ndjson;
  for (const source of sources) {
    if (source) applyDesignSliceLines(source, normalizedTarget, byKey);
  }
  if (byKey.size === 0) return undefined;
  return [...byKey.values()].sort((a, b) => a.plateIndex - b.plateIndex);
}

/**
 * Reads one or more `design-slices.ndjson` receipts in order (oldest first, newest last; regular files, bounded tail)
 * and returns the latest matching DesignSlice entries for the adopted model file's SHA-256.
 * Harmlessly returns undefined on absence, symlink, non-regular file, or no matching records.
 */
export async function readDesignSlicesForFile(
  receiptPaths: string | readonly string[],
  adoptedFilePath: string,
): Promise<DesignSlice[] | undefined> {
  const paths = typeof receiptPaths === 'string' ? [receiptPaths] : receiptPaths;
  const contents: string[] = [];
  for (const receiptPath of paths) {
    const content = await readBoundedRegularFileTail(receiptPath, MAX_DESIGN_SLICES_BYTES);
    if (content) contents.push(content);
  }
  if (contents.length === 0) return undefined;
  let targetSha256: string;
  try {
    targetSha256 = createHash('sha256').update(await readFile(adoptedFilePath)).digest('hex');
  } catch {
    return undefined;
  }
  return parseDesignSlices(contents, targetSha256);
}
