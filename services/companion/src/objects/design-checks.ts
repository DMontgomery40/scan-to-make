import {createHash} from 'node:crypto';
import {lstat, readFile} from 'node:fs/promises';
import {basename, dirname, join, resolve} from 'node:path';
import type {CodeDesign} from '../touchup/code-engine.js';
import {hash} from './versions.js';

export interface DesignChecks {
  id: string;
  scope: 'assembly' | 'part';
  conditions: string[];
  findings: {name: string; status: 'checked' | 'issue' | 'unresolved'; detail: string}[];
  limitations: string[];
}

const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const digest = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const line = (value: unknown, limit = 512): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= limit && value.trim() === value && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value);
const lines = (value: unknown): value is string[] => Array.isArray(value) && value.length <= 16 && value.every(item => line(item));

/** Verify the MCP's design-checks/1 record against the files Counterpart actually kept.
 * Use the project copies, never the temporary paths in the receipt. A partial list could hide a failed check.
 */
export async function readDesignChecks(source: CodeDesign, stl: string, projectHash?: string): Promise<DesignChecks | undefined> {
  if (!source.result) return;
  try {
    const receipt: unknown = JSON.parse(await readFile(source.result, 'utf8'));
    if (!record(receipt) || receipt.status !== 'completed' || receipt.role !== 'design' || receipt.valid !== true) return;
    const {design_checks: report, lineage_id: script, parameters_sha256: parameters, input_hashes: inputs, stl_sha256: mesh} = receipt;
    if (!record(report) || !digest(script) || !digest(parameters) || !digest(mesh) || !record(inputs)
        || (projectHash ? receipt.three_mf_sha256 !== projectHash : receipt.three_mf_sha256 != null || receipt.three_mf != null)) return;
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
      const local = join(dirname(source.inputs), 'inputs', basename(saved));
      if (resolve(saved) !== resolve(local) || !(await lstat(local)).isFile() || await hash(local) !== inputs[alias]) return;
    }
    return {id, scope, conditions, findings, limitations};
  } catch {
    // An older, damaged or incomplete report gives no verified checks. The model and any draft warnings still display.
    return;
  }
}
