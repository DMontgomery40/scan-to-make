import {copyFile, mkdir, readdir, readFile, realpath, rm, stat, writeFile} from 'node:fs/promises';
import {basename, dirname, extname, isAbsolute, join, relative, resolve, sep} from 'node:path';
import {createReadStream} from 'node:fs';
import {createHash} from 'node:crypto';
import {readModelFile, toolResultJson, type ModelFileInfo, type PrinterMcpClient} from '@scan-to-make/printer-handoff';
import type {TouchupPass} from './inputs.js';

/**
 * Counterpart's side of the printer MCP's code design engine (`cad/1`). The MCP owns the engine, its Python, how a
 * script looks and how it is checked; Counterpart only asks whether it is there and ready, gives a pass somewhere to
 * keep its runs, and keeps the script and parameters as the project's design source.
 */

/** A code design, as a project keeps it: the script and its parameters, plus the input snapshots it reads. */
export interface CodeDesign {script: string; parameters: string; inputs?: string; step?: string;
  /** The selected run's receipt (cad/1 `cad-result.json`): its validation, kept with the design so it is never rebuilt to know it. */
  result?: string}
/** A Fusion design, as a project keeps it. */
export interface FusionDesign {f3d: string; parameters?: string}
export type DesignSource = FusionDesign | CodeDesign;
export const isCodeDesign = (design: DesignSource | undefined): design is CodeDesign => !!design && 'script' in design;

/** The folder in a pass where every cad_run leaves its own run folder (the worker's `output_dir`). */
export const passCadDir = (pass: Pick<TouchupPass, 'dir'>) => join(pass.dir, 'cad');
/** Where a change to a code design gets its copy of the saved design. */
export const passDesignDir = (pass: Pick<TouchupPass, 'dir'>) => join(pass.dir, 'design');

/** `unknown`: it has the tools but its state couldn't be read, so nothing may be installed over what the person chose. */
export type CodeEngineState = 'ready' | 'not-set-up' | 'taken-out' | 'absent' | 'unknown';

/**
 * How long Counterpart waits for `cad_status`, wherever it reads it: a pass choosing its engine and the Settings row.
 * After an MCP update that changed the engine, the first `cad_status` re-runs the engine's confined round trip itself
 * (bambu-printer-mcp 1.1.90, mcp-3D-printer-server 1.2.72: 14–22 s measured, waiting at most 25 s for a busy engine),
 * and a caller that gives up cancels it. At 15 s the pass gave up first, saying the engine
 * "isn't set up" (#609).
 */
export const CAD_STATUS_TIMEOUT_MS = 30_000;
type Client = Pick<PrinterMcpClient, 'hasTool' | 'callTool'>;

/**
 * Whether the printer MCP's code engine can run this pass, from its own structured answers only: it lists the
 * `cad/1` tools, and `cad_status` says `ready` (never its wording, package or version).
 */
export async function codeEngineState(client: Client, signal?: AbortSignal): Promise<CodeEngineState> {
  if (!client.hasTool('cad_status') || !client.hasTool('cad_run')) return 'absent';
  try {
    const reply = await client.callTool('cad_status', {}, {...(signal ? {signal} : {}), timeoutMs: CAD_STATUS_TIMEOUT_MS});
    if (reply.isError) return 'unknown';
    const engine = toolResultJson<{ready?: unknown; removed?: unknown}>(reply);
    return engine.ready === true ? 'ready' : engine.removed === true ? 'taken-out' : 'not-set-up';
  } catch (error) {
    if (signal?.aborted) throw error;
    return 'unknown';
  }
}

export function codeEngineNotSetUp(reason?: string): string {
  const why = reason?.trim() ? `: ${reason.trim().replace(/[.\s]+$/, '')}` : '';
  return `The code design engine isn't ready${why}. Check it in Settings, then try again. Nothing was changed.`;
}
/** The person took the engine out: it is theirs to put back, never a pass's. */
export function codeEngineTakenOut(): string {
  return 'You took the code design engine out of this computer. Set it up again in Settings to design parts and clean up scans. Nothing was changed.';
}

/**
 * The engine is in by default, so the first pass on a computer without it installs it (`cad_setup {install: true}`) and
 * goes on. The caller holds the engine's turn. Throws in the MCP's own words when it can't.
 */
export async function setUpCodeEngine(client: Client, signal?: AbortSignal): Promise<void> {
  if (!client.hasTool('cad_setup')) throw new Error(codeEngineNotSetUp());
  let reply;
  // The MCP reports progress every few seconds while it installs; each one restarts the wait, up to 20 minutes.
  const limit = AbortSignal.timeout(20 * 60_000);
  try { reply = await client.callTool('cad_setup', {install: true}, {signal: signal ? AbortSignal.any([signal, limit]) : limit, timeoutMs: 120_000, onProgress: () => undefined}); }
  catch (error) {
    if (signal?.aborted) throw error;
    const {detail, structured} = error as {detail?: unknown; structured?: {message?: unknown}};
    throw new Error(codeEngineNotSetUp(typeof structured?.message === 'string' ? structured.message : typeof detail === 'string' ? detail : undefined));
  }
  if (reply.isError) {
    const message = (reply.structuredContent as {message?: unknown} | undefined)?.message;
    throw new Error(codeEngineNotSetUp(typeof message === 'string' ? message : undefined));
  }
  if (toolResultJson<{ready?: unknown}>(reply).ready !== true) throw new Error(codeEngineNotSetUp());
}

/** Keep the converter's own reason without exposing paths from this computer. */
export function codeEngineUnreadableScan(reason?: string): string {
  const why = reason?.trim() ? ` (${reason.trim().replace(/[.\s]+$/, '')})` : '';
  return `The code design engine couldn't read this scan${why}. Your scan is kept. Try Again, and if it happens again, share Diagnostics from Settings.`;
}

/** #852: a Fusion that answers its add-in's ping but not a read of its design (hung on a dialog). */
export const FUSION_NOT_RESPONDING = "Fusion isn't responding on your Mac. Restart Fusion, then Try Again.";

async function isFile(path: string): Promise<boolean> { return stat(path).then(info => info.isFile(), () => false); }

/**
 * Copies a code design into `toDir` as `touched.*`, with its input snapshots in `toDir/inputs`, and rewrites the
 * inputs list (alias → file, as the MCP writes it beside the script) to point at the copies. The source is never
 * written to. Returns the copy.
 */
export async function copyDesign(from: CodeDesign, toDir: string, recordedDir = toDir): Promise<CodeDesign> {
  await mkdir(toDir, {recursive: true});
  // The saved files keep the extensions the MCP gave them; only their stem is Counterpart's.
  const scriptName = `touched${extname(from.script)}`;
  await copyFile(from.script, join(toDir, scriptName));
  await copyFile(from.parameters, join(toDir, 'touched.parameters.json'));
  const copy: CodeDesign = {script: join(recordedDir, scriptName), parameters: join(recordedDir, 'touched.parameters.json')};
  if (from.step && await isFile(from.step)) {
    const stepName = `touched${extname(from.step)}`;
    await copyFile(from.step, join(toDir, stepName));
    copy.step = join(recordedDir, stepName);
  }
  if (from.result && await isFile(from.result)) {
    await copyFile(from.result, join(toDir, 'touched.result.json'));
    copy.result = join(recordedDir, 'touched.result.json');
  }
  if (from.inputs && await isFile(from.inputs)) {
    const listed: unknown = JSON.parse(await readFile(from.inputs, 'utf8'));
    if (!listed || typeof listed !== 'object' || Array.isArray(listed)) throw new Error('The design input manifest is invalid.');
    const manifest: Record<string, string> = {};
    await mkdir(join(toDir, 'inputs'), {recursive: true});
    for (const [alias, path] of Object.entries(listed)) {
      if (typeof path !== 'string') continue;
      // A snapshot's own file name is kept: a mesh's material and texture files find each other by name.
      const source = await isFile(path) ? path : join(dirname(from.inputs), 'inputs', basename(path));
      const target = join(toDir, 'inputs', basename(path));
      if (resolve(source) !== resolve(target)) await copyFile(source, target);
      manifest[alias] = join(recordedDir, 'inputs', basename(path));
    }
    await writeFile(join(toDir, 'touched.inputs.json'), JSON.stringify(manifest, null, 2));
    copy.inputs = join(recordedDir, 'touched.inputs.json');
  }
  return copy;
}

/** A valid STL: every triangle complete and finite. Shared with the runner's own check. */
type StlCheck = (path: string) => Promise<boolean>;

export interface DesignShowcasePart {
  name: string;
  color?: string;
  filament?: number;
  material?: string;
  sizeMm?: [number, number, number];
  volumeCm3?: number;
}
export interface DesignShowcase {
  partCount: number;
  parts: DesignShowcasePart[];
  estimatedGrams?: number;
  gramsBasis?: string;
  hardware?: string[];
  mechanisms?: string[];
  tagline?: string;
  howItWorks?: string[];
  highlight?: {value: string; label: string};
  heroRender?: string;
  explodedRender?: string;
}

/**
 * One run's receipt, as the MCP writes it to `cad-result.json` in each immediate `cad-*` run folder (cad/1): protected
 * from the script, it records whether the run completed, whether the worker selected it (`final`), when, and the full
 * validation and artifact paths, so it is read from disk once the worker ends, without building again.
 */
interface CadReceipt {
  status?: unknown; final?: unknown; completed_at?: unknown; valid?: unknown;
  checks?: unknown; stl_sha256?: unknown; step_sha256?: unknown; three_mf_sha256?: unknown; parameters_sha256?: unknown; lineage_id?: unknown;
  use_stl?: unknown; use_stl_sha256?: unknown;
  stl?: unknown; step?: unknown; script?: unknown; parameters?: unknown; input_manifest?: unknown; input_hashes?: unknown; renders?: unknown;
  /** Optional: studio hero + exploded Inside breakdown + measured parts/BOM metadata from the CAD engine. */
  showcase?: unknown;
  /** Engine round 4 (#608), optional: why `final: true` was not recorded, each as the step that fixes it. */
  final_refused?: unknown;
  /** Engine round 4, optional: what the part is for, compiled into requirements (`pass`, `fail`, `not_modelled`). */
  purpose?: unknown;
  /** Engine round 4, optional: whether the engine would let it be final. */
  ready?: unknown;
  /** #790, optional: what the run is, `design` or `check` (the worker measuring a pose, a diagnostic). Absent: a design. */
  role?: unknown;
  /** #790, optional: why a run that isn't final is a draft, as the MCP says it; first among the reasons. */
  draft_reasons?: unknown;
  /** Optional: the 3MF project the run wrote when its build() returned project_3mf(), one part per colour (#858). */
  three_mf?: unknown; three_mf_withheld?: unknown; stl_preview_only?: unknown;
  /** Optional: what that project holds (`plate_count`, and `plates` as list_3mf_plates numbers them), written with it. */
  three_mf_project?: unknown;
}
interface CadRun {dir: string; receipt: CadReceipt; manifest: string; stl: string; step?: string; script: string; parameters: string; completedAt: string}

const text = (value: unknown) => typeof value === 'string' && value ? value : undefined;
/** The MCP returns canonical paths, while the companion may have created the
 * pass under an alias such as /tmp on macOS. Compare the real locations on
 * both sides, then keep the app's path spelling. Never follow an artifact
 * link outside this run. */
const inside = async (dir: string, value: unknown) => {
  const path = text(value);
  if (!path || !isAbsolute(path)) return;
  const [root, file] = await Promise.all([dir, path].map(p => realpath(p).catch(() => undefined)));
  if (!root || !file) return;
  const child = relative(root, file);
  if (!child || child === '..' || child.startsWith('..' + sep) || isAbsolute(child)) return;
  return join(dir, child);
};

// Older cad/1 receipts omit readiness or digests. Honour every check they do supply.
function failedGeometry(receipt: CadReceipt) {
  return receipt.valid === false || !!receipt.checks && typeof receipt.checks === 'object'
    && Object.values(receipt.checks).includes(false);
}

// A display mesh can still provide editable source for Retry. It cannot
// stand in for a missing printable project or its installation instructions.
function displayOnly(receipt: CadReceipt) {
  return receipt.three_mf_withheld === true || (receipt.stl_preview_only === true && !text(receipt.three_mf));
}

function refusedRun(receipt: CadReceipt) {
  const purpose = receipt.purpose as {ready?: unknown; blocked?: unknown; requirements?: unknown} | undefined;
  return failedGeometry(receipt) || displayOnly(receipt) || receipt.ready === false || purpose?.ready === false
    || (Array.isArray(receipt.final_refused) && receipt.final_refused.length > 0)
    || (Array.isArray(purpose?.blocked) && purpose.blocked.length > 0)
    || rows(purpose?.requirements).some(row => row.status === 'fail' || row.status === 'not_modelled');
}

async function matchesFile(file: string, expected: unknown): Promise<boolean> {
  if (expected == null) return true;
  if (typeof expected !== 'string' || !/^[0-9a-f]{64}$/.test(expected)) return false;
  const hash = createHash('sha256');
  try {
    for await (const bytes of createReadStream(file)) hash.update(bytes);
    return hash.digest('hex') === expected;
  } catch { return false; }
}

/** Snapshot bundles can be shared across runs. Verify the aliases as well
 * as the bytes so the checked script sees the same scan on a later edit. */
async function matchesInputs(dir:string, receipt:CadReceipt, verified:Map<string,string>) {
  const hashes=receipt.input_hashes;
  if (hashes===undefined) return true;
  if (!hashes || typeof hashes!=='object' || Array.isArray(hashes)) return false;
  if (receipt.input_manifest==null) return Object.keys(hashes).length===0;
  const file=await inside(dir,receipt.input_manifest);
  if (!file || !await isFile(file)) return false;
  try {
    const listed=JSON.parse(await readFile(file,'utf8'));
    if (!listed || typeof listed!=='object' || Array.isArray(listed)
        || Object.keys(listed).length!==Object.keys(hashes).length) return false;
    for (const [alias,digest] of Object.entries(hashes)) {
      const path=listed[alias];
      if (!Object.hasOwn(listed,alias) || typeof path!=='string' || !isAbsolute(path)
          || typeof digest!=='string' || !await isFile(path)) return false;
      if (verified.get(path)===digest) continue;
      if (!await matchesFile(path,digest)) return false;
      verified.set(path,digest);
    }
    return true;
  } catch { return false; }
}

async function copyChecked(source: string, target: string, digest: unknown) {
  await copyFile(source, target);
  if (!await matchesFile(target, digest)) {
    await rm(target, {force: true});
    throw new Error('The exported file does not match the engine’s checked design. Rebuild it before use.');
  }
}

/**
 * The runs that completed with valid geometry, a complete STL and their own script and parameters, oldest first:
 * every immediate `cad-*` folder of the pass's design folder whose `cad-result.json` says so. `final` is the worker's
 * selection among them (round 4: recorded only when the engine found the design ready).
 */
async function validRuns(cadDir: string, validStl: StlCheck): Promise<CadRun[]> {
  let folders: string[];
  try { folders = (await readdir(cadDir, {withFileTypes: true})).filter(entry => entry.isDirectory() && entry.name.startsWith('cad-')).map(entry => entry.name); }
  catch { return []; }
  const runs: CadRun[] = [];
  const verifiedInputs = new Map<string,string>();
  for (const folder of folders) {
    const dir = join(cadDir, folder), manifest = await inside(dir, join(dir, 'cad-result.json'));
    if (!manifest) continue;
    let receipt: CadReceipt;
    try { receipt = JSON.parse(await readFile(manifest, 'utf8')) as CadReceipt; } catch { continue; }
    // Final is the worker's selection, not proof: the run must also have completed, passed its checks and kept its STL.
    if (!receipt || receipt.status !== 'completed' || receipt.valid !== true || failedGeometry(receipt)) continue;
    // #790: a run the receipt says is not the design (a check part) is never a checkpoint, the model or a draft.
    if (receipt.role !== undefined && receipt.role !== 'design') continue;
    const [stl, stepPath] = await Promise.all([inside(dir, receipt.stl), inside(dir, receipt.step)]);
    if (!stl || !await validStl(stl) || !await matchesFile(stl, receipt.stl_sha256)) continue;
    const step = stepPath && await isFile(stepPath) ? stepPath : undefined;
    if (receipt.step_sha256 !== undefined
        && (!step || typeof receipt.step_sha256 !== 'string' || !await matchesFile(step, receipt.step_sha256))) continue;
    // The model and its design source come together: a run without its own script and parameters can't be selected.
    const [script, parameters] = await Promise.all([inside(dir, receipt.script), inside(dir, receipt.parameters)]);
    if (!script || !parameters || !await isFile(script) || !await isFile(parameters)) continue;
    // Pre-digest versions used opaque lineage identifiers.
    if (!await matchesFile(parameters, receipt.parameters_sha256)
        || (typeof receipt.lineage_id === 'string' && /^[0-9a-f]{64}$/.test(receipt.lineage_id)
          && !await matchesFile(script, receipt.lineage_id))
        || !await matchesInputs(dir, receipt, verifiedInputs)) continue;
    runs.push({dir, receipt, manifest, stl, ...(step ? {step} : {}), script, parameters, completedAt: text(receipt.completed_at) ?? ''});
  }
  return runs.sort((a, b) => a.completedAt.localeCompare(b.completedAt) || a.dir.localeCompare(b.dir));
}

/**
 * Finds the latest trusted, readable, in-root CAD checkpoint inside a prior pass's folder for explicit Retry when no
 * CLI conversation session exists. Strictly confined to `<projectDir>/passes/...` via realpath so symlinks or
 * unrelated project folders can never be read. Only completed, valid `design` runs (never `role: "check"` probes) with
 * a valid STL and readable `script` + `parameters` qualify. Never promotes a `final: false` draft to a ready design:
 * callers stage it into the new pass via `copyDesign` while keeping `object.current` immutable.
 */
export async function latestCodeCheckpoint(projectDir: string, passDir: string, validStl: StlCheck): Promise<CodeDesign | undefined> {
  const safePassDir = await inside(join(projectDir, 'passes'), passDir);
  if (!safePassDir) return undefined;
  const valid = await validRuns(passCadDir({dir: safePassDir}), validStl);
  const selected = valid.filter(run => run.receipt.final === true && !refusedRun(run.receipt));
  const model = selected.at(-1) ?? valid.at(-1);
  if (!model) return undefined;
  const inputs = await inside(model.dir, model.receipt.input_manifest);
  const {step} = model;
  return {
    script: model.script,
    parameters: model.parameters,
    result: model.manifest,
    ...(inputs && await isFile(inputs) ? {inputs} : {}),
    ...(step ? {step} : {}),
  };
}

/**
 * Files a code pass's runs the way every pass's results are kept, from the runs the worker marked final (cad/1's
 * `cad-result.json`): each becomes a checkpoint (`out/checkpoints/001.stl`, …), the latest becomes `out/touched.stl`
 * with its views as the pass's renders, and its script, parameters and receipt are the pass's design source. Runs
 * not marked final (measuring the scan, one colour's part) never become the model, so a pass that measures and then
 * asks, or stops before selecting a run, leaves the project's model alone. The one exception is `draft` (#788): a pass
 * the worker answered as done, with no final run, keeps its last valid run as a draft with the MCP's reasons. Reads only what is on disk, on any worker
 * ending; a companion stopped mid-pass doesn't collect that attempt, and the resumed attempt starts from its run folders.
 * Nothing the worker made is changed.
 */
async function parseShowcase(dir: string, raw: unknown): Promise<{showcase: DesignShowcase; heroFile?: string; explodedFile?: string} | undefined> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  const rawParts = Array.isArray(r.parts) ? r.parts : [];
  const parts: DesignShowcasePart[] = [];
  for (const item of rawParts) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const p = item as Record<string, unknown>;
    const name = text(p.name);
    if (!name) continue;
    const color = text(p.color);
    const filament = typeof p.filament === 'number' && Number.isInteger(p.filament) && p.filament > 0 ? p.filament : undefined;
    const material = text(p.material);
    const size = Array.isArray(p.size_mm) && p.size_mm.length === 3 && p.size_mm.every(v => typeof v === 'number' && Number.isFinite(v))
      ? p.size_mm as [number, number, number] : undefined;
    const volumeCm3 = typeof p.volume_cm3 === 'number' && Number.isFinite(p.volume_cm3) && p.volume_cm3 >= 0 ? p.volume_cm3 : undefined;
    parts.push({name, ...(color ? {color} : {}), ...(filament !== undefined ? {filament} : {}), ...(material ? {material} : {}), ...(size ? {sizeMm: size} : {}), ...(volumeCm3 !== undefined ? {volumeCm3} : {})});
  }
  const partCount = typeof r.part_count === 'number' && Number.isInteger(r.part_count) && r.part_count > 0 ? r.part_count : parts.length;
  if (partCount <= 0 && !parts.length) return undefined;
  const estimatedGrams = typeof r.estimated_grams === 'number' && Number.isFinite(r.estimated_grams) && r.estimated_grams > 0 ? r.estimated_grams : undefined;
  const gramsBasis = text(r.grams_basis);
  const strings = (v: unknown) => Array.isArray(v) ? v.filter((s): s is string => typeof s === 'string' && !!s.trim()).map(s => s.trim()) : [];
  const hardware = strings(r.hardware);
  const mechanisms = strings(r.mechanisms);
  const howItWorks = strings(r.how_it_works);
  const tagline = text(r.tagline);
  const hl = r.highlight && typeof r.highlight === 'object' && !Array.isArray(r.highlight) ? r.highlight as Record<string, unknown> : undefined;
  const highlight = hl && text(hl.value) && text(hl.label) ? {value: text(hl.value)!, label: text(hl.label)!} : undefined;
  const heroCandidate = await inside(dir, r.hero);
  const heroFile = heroCandidate && extname(heroCandidate).toLowerCase() === '.png' && await isFile(heroCandidate) ? heroCandidate : undefined;
  const explodedCandidate = await inside(dir, r.exploded);
  const explodedFile = explodedCandidate && extname(explodedCandidate).toLowerCase() === '.png' && await isFile(explodedCandidate) ? explodedCandidate : undefined;
  const showcase: DesignShowcase = {
    partCount,
    parts,
    ...(estimatedGrams !== undefined ? {estimatedGrams} : {}),
    ...(gramsBasis ? {gramsBasis} : {}),
    ...(hardware.length ? {hardware} : {}),
    ...(mechanisms.length ? {mechanisms} : {}),
    ...(tagline ? {tagline} : {}),
    ...(howItWorks.length ? {howItWorks} : {}),
    ...(highlight ? {highlight} : {}),
    ...(heroFile ? {heroRender: '0-hero.png'} : {}),
    ...(explodedFile ? {explodedRender: 'exploded.png'} : {}),
  };
  return {showcase, ...(heroFile ? {heroFile} : {}), ...(explodedFile ? {explodedFile} : {})};
}

export async function collectCodeRuns(pass: Pick<TouchupPass, 'dir' | 'outDir' | 'checkpointsDir'>, validStl: StlCheck,
  opts: {draft?: boolean} = {}): Promise<{assembly?: {mesh: string; sha256: string}; design?: CodeDesign; draft?: CodeDraft; final?: true; project?: unknown; material?: string; showcase?: DesignShowcase;
    artifacts?: {checkpoints: string[]; renders: string[]; hasParts: boolean}}> {
  const readable = await validRuns(passCadDir(pass), validStl);
  const valid = readable.filter(run => !displayOnly(run.receipt));
  if (opts.draft && readable.length && !valid.length)
    throw new Error('The design engine returned only a preview. Resolve the missing printable 3MF before using this design.');
  const selected = valid.filter(run => run.receipt.final === true && !refusedRun(run.receipt));
  // #788: with no final run, a pass the worker answered as done keeps its last valid run as a draft, never nothing.
  const draft = !selected.length && opts.draft ? valid.at(-1) : undefined;
  const runs = draft ? [draft] : selected;
  const model = runs.at(-1);
  if (!model) return {};
  const inputs = await inside(model.dir, model.receipt.input_manifest);
  const {step} = model;
  const design: CodeDesign = {script: model.script, parameters: model.parameters, result: model.manifest,
    ...(inputs && await isFile(inputs) ? {inputs} : {}), ...(step ? {step} : {})};
  // The overall sheet first, then the single views: the rules ask for the clearest overall view to sort first.
  // A view the receipt names but that isn't there is left out; it never costs the model or its design.
  const renders = model.receipt.renders && typeof model.receipt.renders === 'object' ? model.receipt.renders as Record<string, unknown> : {};
  const views: {view: string; file: string}[] = [];
  for (const [view, path] of Object.entries(renders)) {
    if (!/^[a-z0-9_-]+$/i.test(view)) continue;
    const file = await inside(model.dir, path);
    if (file && extname(file).toLowerCase() === '.png' && await isFile(file)) views.push({view, file});
  }
  views.sort((a, b) => Number(b.view === 'contact') - Number(a.view === 'contact') || a.view.localeCompare(b.view));
  const parsedShowcase = await parseShowcase(model.dir, model.receipt.showcase);
  const touched = join(pass.outDir, 'touched.stl'), parts = await inside(model.dir, model.receipt.three_mf);
  const declaredThreeMf = model.receipt.three_mf_sha256 != null || (model.receipt.three_mf !== undefined && model.receipt.three_mf !== null)
    || (model.receipt.three_mf_project !== undefined && model.receipt.three_mf_project !== null);
  const material = declaredMaterial(model.receipt);
  let project: {project?: unknown} = {};
  // Only return artifacts copied from the selected runs in this attempt.
  // Resuming a pass can leave an older 3MF, views or checkpoints beside them.
  const checkpoints = runs.map((_, index) => join(pass.checkpointsDir, `${String(index + 1).padStart(3, '0')}.stl`));
  const rendersOut: string[] = [];
  const renderCopies: Array<{from: string; to: string}> = [];
  if (parsedShowcase?.heroFile) {
    const dest = join(pass.outDir, '0-hero.png');
    rendersOut.push(dest);
    renderCopies.push({from: parsedShowcase.heroFile, to: dest});
  }
  if (parsedShowcase?.explodedFile) {
    const dest = join(pass.outDir, 'exploded.png');
    rendersOut.push(dest);
    renderCopies.push({from: parsedShowcase.explodedFile, to: dest});
  }
  for (const [index, {view, file}] of views.entries()) {
    const dest = join(pass.outDir, `${index + 1}-${view}.png`);
    rendersOut.push(dest);
    renderCopies.push({from: file, to: dest});
  }
  try {
    await mkdir(pass.checkpointsDir, {recursive: true});
    for (const [index, run] of runs.entries()) await copyChecked(run.stl, checkpoints[index]!, run.receipt.stl_sha256);
    for (const {from, to} of renderCopies) await copyFile(from, to);
    await copyChecked(model.stl, touched, model.receipt.stl_sha256);
    // #858, #859 fix 5: a run whose build() returned project_3mf() made its colour parts with the model, in one run.
    // Its 3MF is the pass's multi-part file, beside the merged mesh it was written with (the STL in the same run).
    // Never silently drop a declared 3MF to a single STL: if the receipt declared a 3MF, it must exist inside the run folder.
    if (parts && await isFile(parts)) {
      await copyChecked(parts, join(pass.outDir, 'touched.3mf'), model.receipt.three_mf_sha256);
      if (model.receipt.three_mf_project !== undefined) project = {project: model.receipt.three_mf_project};
    } else if (declaredThreeMf) {
      throw new Error('The multi-part 3MF declared by this design run is missing or unreadable.');
    }
  } catch (error) {
    // Nothing half-kept: without its design source the model is not offered either.
    await rm(touched, {force: true}).catch(() => undefined);
    await rm(join(pass.outDir, 'touched.3mf'), {force: true}).catch(() => undefined);
    throw error;
  }
  // A verified assembly is useful for a draft too. Draft reasons and
  // final status still come exclusively from the selected run.
  const mesh = await inside(model.dir, model.receipt.use_stl);
  const digest = text(model.receipt.use_stl_sha256);
  let assembly: {mesh: string; sha256: string} | undefined;
  if (mesh && digest && /^[0-9a-f]{64}$/.test(digest) && mesh.endsWith('.use.stl') && await validStl(mesh)) {
    const bytes = await readModelFile(mesh).catch(() => undefined);
    if (bytes && createHash('sha256').update(bytes).digest('hex') === digest) assembly = {mesh, sha256: digest};
  }
  const saved = {design, artifacts: {checkpoints, renders: rendersOut, hasParts: !!parts}, ...project, ...(assembly ? {assembly} : {}), ...(material ? {material} : {}), ...(parsedShowcase ? {showcase: parsedShowcase.showcase} : {})};
  if (!draft) return {...saved,final:true};
  const reasons = draftReasons(draft.receipt);
  return {...saved, draft: reasons.length ? {reasons} : {}};
}

/**
 * The material explicitly declared by a code run's `purpose` (`material_declared: true` + non-empty `material`),
 * or a legacy non-PLA material from a receipt written before `material_declared` existed (e.g. `tpu 90a`, `petg`).
 * Never inferred when `material_declared` is false or for a legacy generic `pla` fallback.
 */
export function declaredMaterial(receipt: Pick<CadReceipt, 'purpose'>): string | undefined {
  const purpose = receipt.purpose && typeof receipt.purpose === 'object' && !Array.isArray(receipt.purpose)
    ? receipt.purpose as Record<string, unknown> : undefined;
  if (purpose?.material_declared === false) return undefined;
  const material = typeof purpose?.material === 'string' ? purpose.material.trim() : '';
  if (!material) return undefined;
  if (purpose?.material_declared !== true && /^pla$/i.test(material)) return undefined;
  return material.slice(0, 64);
}

/**
 * What a kept code design was asked to be and what the engine found of it, read from its own parameters and receipt.
 * Two designs can have the same mesh and still differ here: another material, a heavier phone, another use.
 */
export interface CodeStanding {
  /** The parameters its script ran with. Undefined when the file is missing or can't be read. */
  parameters?: unknown;
  /** The receipt's `purpose`: only its plain values, never its sentences. Undefined when the receipt has none. */
  purpose?: {declared: Record<string, unknown>; user?: unknown; loads: Record<string, unknown>[]; found: Map<string, string>};
  /** The engine wouldn't let it be final. Undefined when the receipt doesn't say either way. */
  refused?: boolean;
}

const rows = (value: unknown) => (Array.isArray(value) ? value : []).filter((row): row is Record<string, unknown> => !!row && typeof row === 'object' && !Array.isArray(row));
const plain = (value: unknown) => typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';
const pick = (from: Record<string, unknown>, keep: (value: unknown, key: string) => boolean) => Object.fromEntries(Object.entries(from).filter(([key, value]) => keep(value, key)));

/** Reads a kept code design's standing. Anything that isn't there stays undefined: unknown is never a difference. */
export async function codeStanding(design: DesignSource | undefined): Promise<CodeStanding> {
  if (!isCodeDesign(design)) return {};
  const read = async (path: string | undefined): Promise<unknown> => path ? readFile(path, 'utf8').then(text => JSON.parse(text) as unknown).catch(() => undefined) : undefined;
  const [parameters, saved] = await Promise.all([read(design.parameters), read(design.result)]);
  const receipt = saved && typeof saved === 'object' ? saved as CadReceipt : {};
  const block = receipt.purpose && typeof receipt.purpose === 'object' && !Array.isArray(receipt.purpose) ? receipt.purpose as Record<string, unknown> : undefined;
  const found = new Map<string, string>();
  // A name can be on several rows (two held things): all of their answers count, in order.
  for (const {requirement, status} of rows(block?.requirements))
    if (typeof requirement === 'string' && typeof status === 'string') found.set(requirement, [found.get(requirement), status].filter(Boolean).join(' '));
  const ready = receipt.ready ?? block?.ready;
  const refused = refusedRun(receipt) ? true : receipt.final === true || ready === true ? false : undefined;
  return {...(parameters === undefined ? {} : {parameters}), ...(refused === undefined ? {} : {refused}),
    // `ready` is the verdict, not what was declared. A load's words name its case; its numbers are what a mass changes.
    ...(block ? {purpose: {declared: pick(block, (value, key) => plain(value) && key !== 'ready'), user: block.user, found,
      loads: rows(block.loads).map(load => pick(load, value => typeof value === 'number' || typeof value === 'boolean'))}} : {})};
}

/** The same value, whatever order an object's keys were written in and however a sentence was spaced or capitalised. */
function sameValue(a: unknown, b: unknown): boolean {
  if (typeof a === 'string' && typeof b === 'string') { const words = (text: string) => text.trim().replace(/\s+/g, ' ').toLowerCase(); return words(a) === words(b); }
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return a === b;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every(key => Object.hasOwn(b, key) && sameValue((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]));
}
/** The same, over the fields both have: an MCP that starts or stops writing one hasn't changed the design. */
const sameShared = (a: Record<string, unknown>, b: Record<string, unknown>) => Object.keys(a).every(key => !Object.hasOwn(b, key) || sameValue(a[key], b[key]));

/** Whether `next` declares another design than `before`: other parameters, another purpose, or other loads from it. */
export function redeclared(before: CodeStanding, next: CodeStanding): boolean {
  if (before.parameters !== undefined && next.parameters !== undefined && !sameValue(before.parameters, next.parameters)) return true;
  const was = before.purpose, now = next.purpose;
  if (!was || !now) return false;
  return !sameShared(was.declared, now.declared) || (was.user !== undefined && now.user !== undefined && !sameValue(was.user, now.user))
    // No loads means none were worked out, not that there are none.
    || (was.loads.length > 0 && now.loads.length > 0 && (was.loads.length !== now.loads.length || was.loads.some((load, i) => !sameShared(load, now.loads[i]!))));
}

/** Whether the engine now says something else of it: whether it can be final, or how one of its requirements came out. */
export function rejudged(before: CodeStanding, next: CodeStanding): boolean {
  if (before.refused !== undefined && next.refused !== undefined && before.refused !== next.refused) return true;
  return [...before.purpose?.found ?? []].some(([requirement, status]) => next.purpose?.found.has(requirement) && next.purpose.found.get(requirement) !== status);
}

/** A designed 3MF's plates, as printed: good only for the file whose bytes have this SHA-256. */
export interface DesignPlates {sha256: string; plates: ModelFileInfo['plates']}
/**
 * The plates of a design's 3MF, as its cad/1 receipt (`three_mf_project.plates`) says, when it isn't only a first plate.
 * What a person reads and picks is the inspected file's own index, name and objects, bound to its bytes, never the
 * receipt's. The MCP writes its receipt by reading that same file, so the two always agree on every plate's index and name:
 * when they don't, the receipt is of another file, and this throws rather than offer a plate under a name nobody can
 * vouch for. An edit can leave one plate that keeps a later number, and that number is what slices, so it is kept too.
 * Undefined for a first plate on its own, which prints with nothing chosen, and for an MCP that doesn't say.
 */
export function designPlates(project: unknown, file: Pick<ModelFileInfo, 'sha256' | 'plates'>): DesignPlates | undefined {
  const said = project && typeof project === 'object' ? project as {plates?: unknown; plate_count?: unknown} : {};
  if (said.plates === undefined || said.plates === null) return undefined;
  const rows = Array.isArray(said.plates) ? said.plates.map(row => row && typeof row === 'object' ? row as Record<string, unknown> : {}) : [];
  if (rows.length === 1 && file.plates.length < 2 && !file.plates[0]?.index) return undefined;
  const named = new Map<unknown, unknown>(rows.map(row => [row.index, row.name]));
  if (!rows.length || named.size !== rows.length || file.plates.length !== rows.length || (said.plate_count !== undefined && said.plate_count !== rows.length)
      || !file.plates.every(plate => named.get(plate.index) === plate.name && !plate.sliced))
    throw new Error('The plates it reports are not the ones in its file.');
  return {sha256: file.sha256, plates: file.plates};
}

/**
 * A draft: the model of a pass that ended with no run the engine let the worker make final (#788). `reasons` are the
 * MCP's own words, as it wrote them; an MCP from before engine round 4 gives none.
 */
export interface CodeDraft {reasons?: string[]}
export const DRAFT_REASONS_MAX = 12, DRAFT_REASON_CHARS = 300;

/**
 * Why a run is a draft, in the MCP's words and never reworded or interpreted: its `draft_reasons` (#790) when it has
 * any, else its `final_refused` (round 4: each the step that fixes it), else what each purpose requirement that didn't
 * pass says to do (`fix`, or what it `says`). Anything not a string is left out.
 */
export function draftReasons(receipt: Pick<CadReceipt, 'draft_reasons' | 'final_refused' | 'purpose'>): string[] {
  const strings = (items: unknown[]) => items.filter((item): item is string => typeof item === 'string' && !!item.trim()).map(item => item.trim());
  const given = Array.isArray(receipt.draft_reasons) ? strings(receipt.draft_reasons) : [];
  if (given.length) return given.slice(0, DRAFT_REASONS_MAX).map(reason => reason.slice(0, DRAFT_REASON_CHARS));
  const refused = Array.isArray(receipt.final_refused) ? strings(receipt.final_refused) : [];
  const requirements = receipt.purpose && typeof receipt.purpose === 'object' ? (receipt.purpose as {requirements?: unknown}).requirements : undefined;
  const failing = refused.length || !Array.isArray(requirements) ? [] : strings(requirements.map(item => {
    const requirement = item && typeof item === 'object' ? item as Record<string, unknown> : {};
    if (typeof requirement.status !== 'string' || requirement.status === 'pass' || requirement.status === 'not_checked') return undefined;
    return typeof requirement.fix === 'string' && requirement.fix.trim() ? requirement.fix : requirement.says;
  }));
  return (refused.length ? refused : failing).slice(0, DRAFT_REASONS_MAX).map(reason => reason.slice(0, DRAFT_REASON_CHARS));
}
