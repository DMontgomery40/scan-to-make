import {createHash} from 'node:crypto';
import {lstat, readFile, realpath} from 'node:fs/promises';
import {basename, dirname, isAbsolute, join, relative, resolve, sep} from 'node:path';
import type {CodeDesign, DesignSource} from '../touchup/code-engine.js';
import {hash} from './versions.js';

export interface DesignChecks {
  id: string;
  scope: 'assembly' | 'part';
  conditions: string[];
  findings: {name: string; status: 'checked' | 'issue' | 'unresolved'; detail: string}[];
  limitations: string[];
}

const MAX_CACHE_ENTRIES = 512;
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const nonEmptyString = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
const digest = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const line = (value: unknown, limit = 512): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= limit && value.trim() === value && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value);
const lines = (value: unknown): value is string[] => Array.isArray(value) && value.length <= 16 && value.every(item => line(item));
const inside = (root: string, file: string) => {
  const rel = relative(resolve(root), resolve(file));
  return !!rel && rel !== '..' && !rel.startsWith('../') && !rel.startsWith('/') && !isAbsolute(rel);
};
const regularFileStat = async (file: string) => {
  const info = await lstat(file, {bigint: true}).catch(() => undefined);
  return info && info.isFile() && !info.isSymbolicLink() ? info : undefined;
};
async function containedRegularFileStat(root: string, realRoot: string, file: string) {
  if (!inside(root, file)) return undefined;
  const rel = relative(resolve(root), resolve(file));
  let cur = resolve(root);
  for (const part of rel.split(sep)) {
    cur = join(cur, part);
    const seg = await lstat(cur).catch(() => undefined);
    if (!seg || seg.isSymbolicLink()) return undefined;
  }
  const info = await regularFileStat(file);
  if (!info) return undefined;
  const realTarget = await realpath(file).catch(() => undefined);
  if (!realTarget || (realTarget !== realRoot && !realTarget.startsWith(realRoot + sep))) return undefined;
  return info;
}
const stamp = (file: string, info: {ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint}) =>
  `${file}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;

/** Verify the MCP's design-checks/1 record against the files Counterpart actually kept.
 * Use the project copies, never the temporary paths in the receipt. A partial list could hide a failed check.
 */
export async function readDesignChecks(source: CodeDesign, stl: string, projectHash?: string): Promise<DesignChecks | undefined> {
  if (!source.result) return;
  try {
    if (!await regularFileStat(source.result) || !await regularFileStat(source.script)
        || !await regularFileStat(source.parameters) || !await regularFileStat(stl)) return;
    if (source.inputs && !await regularFileStat(source.inputs)) return;
    const receipt: unknown = JSON.parse(await readFile(source.result, 'utf8'));
    if (!record(receipt) || receipt.status !== 'completed' || receipt.role !== 'design' || receipt.valid !== true) return;
    const {design_checks: report, lineage_id: script, parameters_sha256: parameters, input_hashes: inputs, stl_sha256: mesh} = receipt;
    if (!record(report) || !digest(script) || !digest(parameters) || !digest(mesh) || !record(inputs)
        || (projectHash ? receipt.three_mf_sha256 !== projectHash : receipt.three_mf_sha256 != null || receipt.three_mf != null)) return;
    // STEP headers can vary on re-export. Verify that file separately from
    // the stable findings ID, including when we revisit or duplicate a design.
    if (receipt.step_sha256 !== undefined && (!digest(receipt.step_sha256) || !source.step
        || !await regularFileStat(source.step) || await hash(source.step) !== receipt.step_sha256)) return;
    const {id, scope, conditions, limitations} = report;
    if (!digest(id) || (scope !== 'assembly' && scope !== 'part') || !lines(conditions) || !lines(limitations)
        || !Array.isArray(report.findings) || !report.findings.length || report.findings.length > 48) return;
    const findings: DesignChecks['findings'] = [];
    for (const item of report.findings) {
      if (!record(item)) return;
      const {name, status, detail} = item;
      if (!line(name, 120) || !line(detail) || (status !== 'checked' && status !== 'issue' && status !== 'unresolved')) return;
      findings.push({name, status, detail});
    }
    const aliases = Object.keys(inputs).sort();
    const manifest: unknown = source.inputs ? JSON.parse(await readFile(source.inputs, 'utf8')) : {};
    if (!record(manifest) || Object.keys(manifest).length !== aliases.length) return;
    const proof = ['design-checks/1', script, parameters, aliases.map(key => [key, inputs[key]]), mesh, projectHash ?? null,
      scope, conditions, findings.map(({name, status, detail}) => [name, status, detail]), limitations];
    if (createHash('sha256').update(JSON.stringify(proof)).digest('hex') !== id) return;
    if (await hash(source.script) !== script || await hash(source.parameters) !== parameters || await hash(stl) !== mesh) return;
    for (const alias of aliases) {
      const saved = manifest[alias];
      if (!Object.hasOwn(manifest, alias) || typeof saved !== 'string' || !digest(inputs[alias]) || !source.inputs) return;
      const inputsDir = join(dirname(source.inputs), 'inputs');
      const dirInfo = await lstat(inputsDir).catch(() => undefined);
      if (!dirInfo || !dirInfo.isDirectory() || dirInfo.isSymbolicLink()) return;
      const local = join(inputsDir, basename(saved));
      if (resolve(saved) !== resolve(local) || !await regularFileStat(local) || await hash(local) !== inputs[alias]) return;
    }
    return {id, scope, conditions, findings, limitations};
  } catch {
    // An older, damaged or incomplete report gives no verified checks. The model and any draft warnings still display.
    return;
  }
}

export interface StoredCheckTarget {
  model: string;
  design?: DesignSource;
  designChecks?: DesignChecks;
}

/**
 * Revalidate stored `designChecks` against the revision's kept files on disk.
 * Fails closed on missing/malformed metadata or symlinked parent/leaf paths, and caches results
 * by file metadata stamps so repeated reads stay fast while any tampering immediately drops checks.
 */
export async function verifyStoredDesignChecks(
  dir: string,
  target: StoredCheckTarget,
  cache?: Map<string, boolean>,
  revisionKey?: string,
): Promise<DesignChecks | undefined> {
  try {
    const stored = target?.designChecks;
    if (!stored || !record(stored)) return undefined;
    if (!nonEmptyString(target.model) || !record(target.design)) return undefined;
    const rawDesign = target.design as Record<string, unknown>;
    if (!nonEmptyString(rawDesign.script) || !nonEmptyString(rawDesign.parameters) || !nonEmptyString(rawDesign.result)) return undefined;
    if (rawDesign.inputs !== undefined && !nonEmptyString(rawDesign.inputs)) return undefined;
    if (rawDesign.step !== undefined && !nonEmptyString(rawDesign.step)) return undefined;

    const realRoot = await realpath(dir).catch(() => undefined);
    if (!realRoot) return undefined;

    const source: CodeDesign = {
      script: join(dir, rawDesign.script),
      parameters: join(dir, rawDesign.parameters),
      result: join(dir, rawDesign.result),
      ...(nonEmptyString(rawDesign.inputs) ? {inputs: join(dir, rawDesign.inputs)} : {}),
      ...(nonEmptyString(rawDesign.step) ? {step: join(dir, rawDesign.step)} : {}),
    };
    const modelPath = join(dir, target.model);
    const isThreeMf = target.model.toLowerCase().endsWith('.3mf');
    const threeMfPath = isThreeMf ? modelPath : undefined;
    const stlPath = isThreeMf ? join(dirname(modelPath), 'model.stl') : modelPath;
    const paths = [source.result!, source.script, source.parameters, stlPath, ...(source.step ? [source.step] : []), ...(threeMfPath ? [threeMfPath] : []), ...(source.inputs ? [source.inputs] : [])];

    const stamps: string[] = [];
    for (const file of paths) {
      const info = await containedRegularFileStat(dir, realRoot, file);
      if (!info) return undefined;
      stamps.push(stamp(file, info));
    }
    if (source.inputs) {
      const manifest: unknown = await readFile(source.inputs, 'utf8').then(text => JSON.parse(text)).catch(() => undefined);
      if (!record(manifest)) return undefined;
      for (const alias of Object.keys(manifest).sort()) {
        const saved = manifest[alias];
        if (typeof saved !== 'string') return undefined;
        const local = join(dirname(source.inputs), 'inputs', basename(saved));
        if (resolve(saved) !== resolve(local)) return undefined;
        const info = await containedRegularFileStat(dir, realRoot, local);
        if (!info) return undefined;
        stamps.push(`${alias}=${stamp(local, info)}`);
      }
    }
    const serialized = JSON.stringify(stored);
    const cacheKey = `${revisionKey ?? dir}\0${serialized}\0${stamps.join('|')}`;
    if (cache?.has(cacheKey)) return cache.get(cacheKey) ? stored : undefined;

    const projectHash = threeMfPath ? await hash(threeMfPath).catch(() => undefined) : undefined;
    if (threeMfPath && !projectHash) return undefined;
    const verified = await readDesignChecks(source, stlPath, projectHash);
    const valid = !!verified && JSON.stringify(verified) === serialized;
    if (cache) {
      if (cache.size >= MAX_CACHE_ENTRIES) {
        const oldest = cache.keys().next().value;
        if (oldest !== undefined) cache.delete(oldest);
      }
      cache.set(cacheKey, valid);
    }
    return valid ? verified : undefined;
  } catch {
    return undefined;
  }
}
