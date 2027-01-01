import {reapWorkerGroup} from '../worker-group.js';
import {parseSeats} from '../objects/seats.js';
import {spawn as nodeSpawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {readdir, readFile, stat} from 'node:fs/promises';
import {join} from 'node:path';
import {createInterface} from 'node:readline';
import {inspectModelFile, readModelFile, printerSlicerSchema, type PrinterSlicer} from '@scan-to-make/printer-handoff';
import type {TouchupPass} from './inputs.js';
import type {TouchupInvocation} from './invocation.js';
import {collectCodeRuns, designPlates, type DesignPlates, type DesignSource} from './code-engine.js';
import {designSlicesPath, readDesignSlicesForFile, type DesignSlice} from './design-slices.js';
export {designSliceKey, type DesignSlice} from './design-slices.js';

import {WorkWatch} from '../worker-progress.js';
export interface WorkerLimit {kind: 'inactivity' | 'absolute' | 'tool-calls'; value: number; repeated?: true}
export function limitWords(limit: WorkerLimit): string {
  if (limit.repeated) return 'The design kept repeating the same steps without making progress';
  if (limit.kind === 'tool-calls') return `Stopped at the ${limit.value} tool-call limit`;
  if (limit.kind==='inactivity' && limit.value>60_000 && limit.value%60_000!==0)
    return 'Stopped after about '+Math.round(limit.value/60_000)+' minutes without worker activity';
  const [unit, divisor] = limit.value % 3_600_000 === 0 ? ['hour', 3_600_000] as const
    : limit.value % 60_000 === 0 ? ['minute', 60_000] as const : ['second', 1000] as const;
  const count = Math.round(limit.value / divisor), duration = `${count} ${unit}${count === 1 ? '' : 's'}`;
  return limit.kind === 'inactivity' ? `Stopped after ${duration} without worker activity`
    : `Stopped at the absolute time limit of ${duration}`;
}
const KILL_GRACE_MS = 5000;

export interface TouchupChange {tag: 'added' | 'changed' | 'assumed' | 'estimated'; text: string; toleranceMm?: number}
export interface TouchupAsk {question: string; options?: string[]; photo?: string; region?: {x: number; y: number; width: number; height: number};
  /** Sizes the worker wants confirmed or corrected, each with a label a person can act on and where the number came
   *  from; a published one with the product it is for and where the maker published it (#622). */
  sizes?: {label: string; mm: number; from: 'scan' | 'published' | 'estimate'; product?: string; reference?: string}[]}
/** The designer's supports choice, passed to the slicer as it is (slice_stl `enable_support` / `support_type`). */
export interface TouchupSupports {enabled: boolean; type?: 'tree(auto)' | 'normal(auto)'}
export interface TouchupResult {
  status: 'done' | 'unchanged' | 'needs_closeup' | 'capped' | 'failed';
  /** The worker's short name for the thing (PR 4). */
  title?: string;
  changes?: TouchupChange[];
  ask?: TouchupAsk;
  supports?: TouchupSupports;
  processIntent?: PrinterSlicer['processIntent'];
  /** True only when touchup.ts applied guidance.suggestedProcess because the worker supplied no processIntent. */
  processSuggested?: true;
  /** Design-time slice_stl process evidence from a scoped code pass, matched to the adopted model's SHA-256. */
  designSlices?: DesignSlice[];
  /** The design source: Fusion's archive and parameters (fusion_mcp_export), or a code pass's script and parameters. */
  design?: DesignSource;
  /** #788: the model is a draft, the last valid run of a code pass with no final run; `reasons` are the MCP's words. */
  draft?: {reasons?: string[]};
  /** #790: the model is a code run the engine let the worker make final, so a draft with the same mesh is cleared. */
  finalRun?: true;
  reason?: string;
  /** CLI loader rejection, recognized from its terminal event before any model turn. */
  resumeUnavailable?: boolean;
  limit?: WorkerLimit;
  sessionId?: string;
  sessionCwd?: string;
  /** Only a limit or a process exit without a final answer may continue. */
  resumable?: boolean;
  resume?: {sessionId: string; outcome: 'resumed' | 'cold-start' | 'attempted'; reason?: string};
  closeup?: string;
  summary?: string;
  model?: string;
  /** A request in several colours: the printer MCP's multi-part 3MF (counterpart_make_3mf), each part on its filament. */
  parts?: string;
  /** The plates of `parts`, unless it is only a first plate: as its cad/1 receipt says, checked against its bytes. */
  plateFile?: DesignPlates;
  /** The colour (and material, when named) the worker declares for each of `parts`' filaments, in order. */
  partColours?: {name?: string; colour?: string; material?: string}[];
  /** The design material declared by a code run's receipt (`purpose.material_declared === true`). */
  material?: string;
  /** Structured assembly showcase metadata and studio renders from the CAD engine. */
  showcase?: import('./code-engine.js').DesignShowcase;
  /** Where the scanned object sits in the model, as the worker said (docs/protocols/seats.md); unchecked here. */
  seats?: import('../objects/seats.js').Seat[];
  componentPoses?: import('../objects/seats.js').Seat[];
  assembly?: {mesh: string; sha256: string};
  renders: string[];
  checkpoints: string[];
  stats: {seconds: number; toolCalls: number; costUsd?: number};
  /** What the worker actually started with, from Claude Code's init event: proof of isolation. */
  worker?: {model?: string; apiKeySource?: string; tools: string[]; plugins: string[]; mcpServers: string[]};
}
export interface TouchupActivity {atMs: number; kind: 'message' | 'tool'; text: string}
export interface TouchupProgress {
  seconds: number;
  sessionId?: string;
  sessionCwd?: string;
  passDir?: string;
  /** Live session until its final result event; persisted so later file errors cannot resume completed work. */
  resumable?: boolean;
  toolCalls: number;
  lastText?: string;
  /** New public events only, in stream order. Never thinking, tool input or tool output. */
  activity?: TouchupActivity[];
}

/** Public progress must not echo configured credentials, even if the worker mentions one. */
export function publicTouchupText(text: string, env: NodeJS.ProcessEnv = {}): string {
  let safe = text;
  for (const [name, value] of Object.entries(env)) {
    if (value && value.length >= 4 && /key|token|password|secret|credential|access.?code/i.test(name)) safe = safe.split(value).join('[redacted]');
  }
  return safe.replace(/\b(Bearer\s+)[A-Za-z0-9._~+\/-]+=*/gi, '$1[redacted]')
    .replace(/\b((?:api[_ -]?key|access[_ -]?code|token|password|secret)\s*[:=]\s*)["']?[^\s,"';]+["']?/gi, '$1[redacted]')
    .replace(/\bsk-[A-Za-z0-9_-]{16,}\b/g, '[redacted]')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim().slice(0, 2000);
}

export interface ResultEvent {
  subtype?: string;
  num_turns?: number;
  duration_api_ms?: number;
  errors?: string[];
  is_error?: boolean;
  result?: string;
  total_cost_usd?: number;
  session_id?: string;
  structured_output?: {status?: string; closeup?: string; summary?: string; title?: string; changes?: unknown; ask?: unknown; processIntent?: unknown; parts?: unknown; seats?: unknown; componentPoses?:unknown; seatFrame?: unknown};
}

/** The worker's title, what-changed list and Ask, checked and made safe to show. Exported for its tests. */
export function structured(answer: ResultEvent['structured_output'], publicText: (text: string) => string): Pick<TouchupResult, 'title' | 'changes' | 'ask' | 'supports' | 'processIntent'> {
  const out: Pick<TouchupResult, 'title' | 'changes' | 'ask' | 'supports' | 'processIntent'> = {};
  if (answer?.processIntent != null) out.processIntent = printerSlicerSchema.shape.processIntent.parse(answer.processIntent);
  const supports = (answer as {supports?: unknown} | undefined)?.supports as Record<string, unknown> | undefined;
  if (supports && typeof supports.enabled === 'boolean')
    out.supports = {enabled: supports.enabled, ...(supports.enabled && (supports.type === 'tree(auto)' || supports.type === 'normal(auto)') ? {type: supports.type} : {})};
  if (typeof answer?.title === 'string' && answer.title.trim()) out.title = publicText(answer.title).replace(/[.!]+$/, '').slice(0, 40);
  if (Array.isArray(answer?.changes)) {
    const changes = answer.changes.flatMap((item: unknown): TouchupChange[] => {
      const change = item as Record<string, unknown> | null;
      if (!change || !['added', 'changed', 'assumed', 'estimated'].includes(change.tag as string) || typeof change.text !== 'string' || !change.text.trim()) return [];
      const tolerance = typeof change.toleranceMm === 'number' && Number.isFinite(change.toleranceMm) && change.toleranceMm >= 0 ? {toleranceMm: change.toleranceMm} : {};
      return [{tag: change.tag as TouchupChange['tag'], text: publicText(change.text).slice(0, 300), ...tolerance}];
    }).slice(0, 12);
    if (changes.length) out.changes = changes;
  }
  const ask = answer?.ask as Record<string, unknown> | undefined;
  if (ask && typeof ask.question === 'string' && ask.question.trim()) {
    const region = ask.region as Record<string, unknown> | undefined;
    const unit = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;
    out.ask = {question: publicText(ask.question).slice(0, 300),
      ...(typeof ask.photo === 'string' && /^[A-Za-z0-9._ -]{1,128}$/.test(ask.photo.split('/').at(-1) ?? '') ? {photo: ask.photo.split('/').at(-1)!} : {}),
      ...(region && unit(region.x) && unit(region.y) && unit(region.width) && unit(region.height)
        ? {region: {x: region.x as number, y: region.y as number, width: region.width as number, height: region.height as number}} : {})};
    const options = Array.isArray(ask.options)
      ? ask.options.map((item: unknown) => typeof item === 'string' ? publicText(item).trim() : '') : [];
    if (ask.sizes === undefined && options.length >= 2 && options.length <= 5 &&
        options.every(item => item.length && item.length <= 120 && !/[\u0000-\u001f]/.test(item)) &&
        new Set(options.map(item => item.toLowerCase())).size === options.length) out.ask.options = options;
    // Sizes to confirm: every entry must be whole (a label, a positive number, a known source, and for a published
    // size the product and where it was published), or none is kept and the question stands as words. A published
    // number with no product named could be any product's (#622: a bare phone's, offered for a phone in a case).
    const sizes = Array.isArray(ask.sizes) ? ask.sizes.map((item: unknown) => {
      const size = item as Record<string, unknown> | null;
      const label = typeof size?.label === 'string' ? publicText(size.label).trim().slice(0, 120) : '';
      const product = typeof size?.product === 'string' ? publicText(size.product).trim().slice(0, 120) : '';
      const reference = typeof size?.reference === 'string' ? publicText(size.reference).trim().slice(0, 300) : '';
      const from = size?.from === 'scan' || size?.from === 'published' || size?.from === 'estimate' ? size.from : undefined;
      if (!label || typeof size?.mm !== 'number' || !Number.isFinite(size.mm) || size.mm <= 0 || size.mm > 10_000 || !from) return undefined;
      if (from === 'published') return product && reference ? {label, mm: size.mm, from, product, reference} : undefined;
      return {label, mm: size.mm, from};
    }) : [];
    if (sizes.length >= 1 && sizes.length <= 6 && sizes.every(Boolean)) out.ask.sizes = sizes as NonNullable<TouchupAsk['sizes']>;
  }
  return out;
}

/**
 * The worker's per-filament colours for a multi-colour pass. Positions are
 * filaments, so a garbled entry keeps its place with the garbled fields
 * dropped; shifting the list would put later colours on the wrong parts.
 */
function partColours(answer: ResultEvent['structured_output'], publicText: (text: string) => string): TouchupResult['partColours'] {
  if (!Array.isArray(answer?.parts)) return undefined;
  const entries = answer.parts.slice(0, 64).map((item: unknown) => {
    const part = item && typeof item === 'object' ? item as Record<string, unknown> : {};
    const colour = typeof part.colour === 'string' ? /^#([0-9a-fA-F]{6})$/.exec(part.colour.trim()) : null;
    const name = typeof part.name === 'string' && part.name.trim() ? publicText(part.name).slice(0, 256) : undefined;
    const material = typeof part.material === 'string' && part.material.trim() ? publicText(part.material).slice(0, 64) : undefined;
    return {...(name ? {name} : {}), ...(colour ? {colour: `#${colour[1]!.toUpperCase()}`} : {}), ...(material ? {material} : {})};
  });
  return entries.some(entry => entry.colour || entry.name || entry.material) ? entries : undefined;
}

/** A printable STL: every triangle complete and every vertex coordinate finite. Cut-off or corrupt exports fail. */
export async function isValidStl(path: string): Promise<boolean> {
  let bytes: Buffer;
  try { bytes = await readFile(path); } catch { return false; }
  if (bytes.length >= 84) {
    const triangles = bytes.readUInt32LE(80);
    if (triangles > 0 && bytes.length === 84 + 50 * triangles) {
      for (let t = 0; t < triangles; t++) {
        const base = 84 + 50 * t + 12;
        for (let k = 0; k < 9; k++) if (!Number.isFinite(bytes.readFloatLE(base + 4 * k))) return false;
      }
      return true;
    }
  }
  const text = bytes.toString('latin1');
  if (!text.trimStart().startsWith('solid') || !/\bendsolid\b/.test(text)) return false;
  const vertices = [...text.matchAll(/\bvertex\s+(\S+)\s+(\S+)\s+(\S+)/g)];
  const facets = (text.match(/\bendfacet\b/g) ?? []).length;
  if (vertices.length < 3 || vertices.length !== facets * 3) return false;
  return vertices.every(match => [match[1], match[2], match[3]].every(value => Number.isFinite(Number(value))));
}
async function list(dir: string, extension: string): Promise<string[]> {
  try { return (await readdir(dir)).filter(name => name.toLowerCase().endsWith(extension)).sort().map(name => join(dir, name)); }
  catch { return []; }
}
const sha256 = async (path: string) => createHash('sha256').update(await readFile(path)).digest('hex');

/**
 * Runs one touch-up pass and enforces the guard rails the model can't be trusted
 * to keep: a time cap, a tool-call cap, and never losing the last checkpoint.
 */
/** One `claude -p --output-format stream-json` worker, run to its end: limits, cancellation, activity and the result event. */
export interface WorkerRun {
  sessionId?: string;
  sessionCwd?: string; limit?: WorkerLimit; resultEvent?: ResultEvent; worker?: TouchupResult['worker']; toolCalls: number; stopReason?: string; stderrTail: string;
  exitCode: number | null; error?: NodeJS.ErrnoException; seconds: number; publicText: (text: string) => string;
}
export type ProjectWorker = ((inv: TouchupInvocation, opts: {visionImage?: string; timeoutMs?: number; inactivityMs?: number; maxToolCalls?: number; onProgress?: (progress: TouchupProgress) => void; signal?: AbortSignal}) => Promise<WorkerRun>)
  /** false when this worker can't drive the person's browser (`--chrome`): only Claude Code can. */
  & {browser?: boolean};

export async function runClaudeWorker(inv: TouchupInvocation, opts: {
  streamInput?: string;
  spawn?: typeof nodeSpawn; timeoutMs?: number; inactivityMs?: number; maxToolCalls?: number; onProgress?: (progress: TouchupProgress) => void; signal?: AbortSignal;
} = {}): Promise<WorkerRun> {
  if (opts.signal?.aborted) return {toolCalls: 0, stopReason: 'cancelled', stderrTail: '', exitCode: null, seconds: 0, publicText: text => text};
  const spawn = opts.spawn ?? nodeSpawn;
  // Count calls for diagnostics. Only explicitly bounded requests (e.g. image
  // identification) have a work budget. Design passes can run while active.
  const {timeoutMs, maxToolCalls} = opts;
  const started = Date.now();
  const seconds = () => Math.round((Date.now() - started) / 1000);
  const publicText = (text: string) => publicTouchupText(text, {...inv.env, ...inv.mcpConfig.mcpServers.printer?.env, ...inv.redactionEnv});
  const child = spawn(inv.command, inv.args, {cwd: inv.cwd, env: inv.env, detached: true, stdio: [opts.streamInput ? 'pipe' : 'ignore', 'pipe', 'pipe']});
  if (opts.streamInput) {
    child.stdin?.on('error', () => {});
    child.stdin?.end(opts.streamInput);
  }
  const group = reapWorkerGroup(child);
  let toolCalls = 0, lastText: string | undefined, resultEvent: ResultEvent | undefined, stopReason: string | undefined, stderrTail = '';
  let worker: TouchupResult['worker'], sessionId: string | undefined, limit: WorkerLimit | undefined;
  let killTimer: NodeJS.Timeout | undefined, exitTimer: NodeJS.Timeout | undefined;

  const stop = (reason: string) => {
    if (stopReason !== undefined || !child.pid) return;
    stopReason = reason;
    group('SIGTERM');
    killTimer = setTimeout(() => { group('SIGKILL'); }, KILL_GRACE_MS);
  };
  const atLimit = (kind: WorkerLimit['kind'], value: number, repeated?:boolean) => {
    if (stopReason !== undefined) return;
    limit = {kind, value, ...(repeated?{repeated:true}:{})}; stop(limitWords(limit));
  };
  const timer = timeoutMs === undefined ? undefined : setTimeout(() => atLimit('absolute', timeoutMs), timeoutMs);
  const watch = new WorkWatch(opts.inactivityMs, (ms,repeated) => atLimit('inactivity', ms,repeated));
  const onAbort = () => stop('cancelled');
  opts.signal?.addEventListener('abort', onAbort, {once: true});
  child.stderr?.on('data', chunk => { stderrTail = (stderrTail + String(chunk)).slice(-2000); });

  const lines = createInterface({input: child.stdout!});
  lines.on('line', line => {
    let event: {type?: string; message?: {content?: {type?: string; text?: string; name?: string; id?:string; input?:unknown; tool_use_id?:string; content?:unknown; is_error?:boolean}[]}} & ResultEvent;
    try { event = JSON.parse(line); } catch { return; }
    if (!event || typeof event.type !== 'string') return;
    // Count streamed argument and thought deltas as liveness. Dispatch,
    // display and bill a tool only on its complete assistant message.
    if (event.type === 'stream_event') {watch.message(); return;}
    const blocks = event.message?.content;
    if (Array.isArray(blocks)) {
      for (const b of blocks) {
        if (b.type==='thinking' || b.type==='text' || b.type==='redacted_thinking') watch.message();
        if (b.type==='tool_use' && b.name!=='StructuredOutput') watch.tool('start',b.id ?? '',[b.name,b.input]);
        if (b.type==='tool_result') watch.tool('finish',b.tool_use_id ?? '',[b.is_error,b.content]);
      }
    } else if (event.type==='user' || (event.type==='system' && !sessionId)) watch.message();
    if (typeof event.session_id === 'string' && event.session_id.trim() && sessionId !== event.session_id) {
      sessionId = event.session_id;
      opts.onProgress?.({seconds: seconds(), toolCalls, sessionId, resumable: event.type !== 'result'});
    }
    if (event.type === 'system' && (event as {subtype?: string}).subtype === 'init') {
      const init = event as {model?: string; apiKeySource?: string; tools?: string[]; plugins?: {name?: string; source?: string}[]; mcp_servers?: {name?: string; status?: string}[]};
      worker = {
        ...(init.model ? {model: init.model} : {}), ...(init.apiKeySource ? {apiKeySource: init.apiKeySource} : {}),
        tools: init.tools ?? [], plugins: (init.plugins ?? []).map(plugin => plugin.source ?? plugin.name ?? '?'),
        mcpServers: (init.mcp_servers ?? []).map(server => `${server.name}:${server.status}`),
      };
    } else if (event.type === 'assistant') {
      const activity: TouchupActivity[] = [];
      for (const block of event.message?.content ?? []) {
        if (block.type === 'tool_use') {
          // Claude can emit multiple attempts at its built-in response
          // schema. These do not invoke a tool in the project.
          if (block.name === 'StructuredOutput') continue;
          toolCalls++;
          if (typeof block.name === 'string' && /^[A-Za-z0-9_.:-]{1,200}$/.test(block.name))
            activity.push({atMs: Date.now(), kind: 'tool', text: publicText(block.name)});
        } else if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
          lastText = publicText(block.text);
          activity.push({atMs: Date.now(), kind: 'message', text: lastText});
        }
      }
      opts.onProgress?.({seconds: seconds(), toolCalls, lastText, activity});
      if (maxToolCalls !== undefined && toolCalls > maxToolCalls) atLimit('tool-calls', maxToolCalls);
    } else if (event.type === 'result') {
      resultEvent = event;
      // The provider has delivered its result. A lingering helper must not
      // turn it into an inactivity failure. Only this worker owns the group.
      watch.close();
      clearTimeout(timer);
      if (!stopReason && !exitTimer) exitTimer=setTimeout(()=>{
        group('SIGTERM');
        killTimer=setTimeout(()=>group('SIGKILL'), KILL_GRACE_MS);
      }, KILL_GRACE_MS);
      opts.onProgress?.({seconds: seconds(), toolCalls, resumable: false});
    }
  });

  // Node may emit 'error' without 'close' when the executable can't start, so settle on whichever comes first.
  const ended = await new Promise<{code: number | null; error?: NodeJS.ErrnoException}>(resolve => {
    let settled = false;
    const settle = (value: {code: number | null; error?: NodeJS.ErrnoException}) => { if (!settled) { settled = true; resolve(value); } };
    child.once('error', error => settle({code: null, error}));
    child.once('close', code => settle({code}));
  });
  clearTimeout(timer);
  watch.close();
  clearTimeout(exitTimer);
  clearTimeout(killTimer);
  opts.signal?.removeEventListener('abort', onAbort);
  return {...(sessionId ? {sessionId} : {}), ...(limit ? {limit} : {}), ...(resultEvent ? {resultEvent} : {}), ...(worker ? {worker} : {}), toolCalls, ...(stopReason !== undefined ? {stopReason} : {}), stderrTail,
    exitCode: ended.code, ...(ended.error ? {error: ended.error} : {}), seconds: seconds(), publicText};
}

/** Why a pass's 3MF was refused, as a sentence: inspectModelFile's own words, else the zip reader's terse error in ours. */
function refusal(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  // readModelFile's own refusal speaks to a person choosing a file; a pass's file gets the same limit in its words.
  if (/^Choose a model file/.test(message) || (error as NodeJS.ErrnoException)?.code === 'ELOOP') return 'It isn’t a regular file of at most 64 MiB.';
  return /^[A-Z].*\.$/.test(message) ? message : 'It isn’t a readable 3MF file.';
}

export async function runTouchupWorker(inv: TouchupInvocation, pass: TouchupPass, opts: {
  spawn?: typeof nodeSpawn; timeoutMs?: number; inactivityMs?: number; maxToolCalls?: number; inputStlSha256?: string;
  onProgress?: (progress: TouchupProgress) => void; signal?: AbortSignal;
  /** A locate pass makes no model: its answer is done without one (the companion refuses one that comes with a model). */
  locate?: boolean;
} = {}): Promise<TouchupResult> {
  const started0 = Date.now();
  if (opts.signal?.aborted) return {status: 'failed', reason: 'cancelled', renders: [], checkpoints: [], stats: {seconds: Math.round((Date.now() - started0) / 1000), toolCalls: 0}};
  const run = await (inv.worker ?? runClaudeWorker)(inv, opts);
  const {resultEvent, worker, toolCalls, stopReason, stderrTail, publicText} = run;
  const exitCode = run.exitCode, ended = run.error ? {error: run.error} : {} as {error?: NodeJS.ErrnoException};
  const seconds = () => run.seconds;

  // A code pass's worker can't write files: its cad_run folders become the checkpoints, model, renders and design
  // source here, on every ending (a limit or a crash keeps its last run, as any pass keeps its last checkpoint).
  let code: Awaited<ReturnType<typeof collectCodeRuns>> | undefined, collectFailed: string | undefined;
  if (inv.engine === 'code') {
    // #788: only an answer that would end as done may keep a draft; a question, a limit, a failure or a locate never does.
    const said = resultEvent?.structured_output?.status;
    const draft = !opts.locate && stopReason === undefined && !run.error && !!resultEvent && !resultEvent.is_error && !!resultEvent.structured_output
      && said !== 'failed' && said !== 'needs_closeup';
    try { code = await collectCodeRuns(pass, isValidStl, {draft}); }
    catch (error) { code = {}; collectFailed = error instanceof Error ? error.message : String(error); }
  }
  const touched = join(pass.outDir, 'touched.stl');
  const checkpoints = code ? code.artifacts?.checkpoints ?? [] : await list(pass.checkpointsDir, '.stl');
  const renders = code ? code.artifacts?.renders ?? [] : await list(pass.outDir, '.png');
  const validCheckpoints: string[] = [];
  for (const checkpoint of checkpoints) if (await isValidStl(checkpoint)) validCheckpoints.push(checkpoint);
  let model: string | undefined;
  if ((!code || code.design) && await isValidStl(touched)) model = touched;
  else if (!code) model = validCheckpoints.at(-1);
  else if (code.design) collectFailed = 'The selected design mesh is missing or unreadable.';

  const partsPath = join(pass.outDir, 'touched.3mf');
  // The 3MF becomes the model that prints, so it is validated like one: a broken, symlinked, or missing
  // multi-part 3MF fails the pass instead of silently downgrading to a single-colour STL.
  // It also only counts beside the final mesh it was exported with — never a checkpoint's.
  // #858: it is read with a pass's limits (its whole mesh is in it), and one that is refused is never dropped silently.
  // #870 review: read capped (64 MiB) and without following a link, as every model file is, so a runaway file can't
  // fill memory; no file is a one-colour pass and says nothing, and any other read failure is said like a refusal.
  const say = (words: string) => {
    const said = publicText(words);
    console.error(`touch-up: ${said}`);
    opts.onProgress?.({seconds: seconds(), toolCalls, activity: [{atMs: Date.now(), kind: 'message', text: said}]});
    return undefined;
  };
  let partsFailure: string | undefined;
  const notKept = (error: unknown) => {
    partsFailure = `Counterpart couldn’t keep the multi-part file this pass made. ${refusal(error)}`;
    return say(partsFailure);
  };
  const inspected = model === touched && (!code || code.artifacts?.hasParts) ? await readModelFile(partsPath).then(bytes => {
    try { return inspectModelFile(bytes, '3mf', {origin: 'pass'}); }
    catch (error) { return notKept(error); }
  }, (error: NodeJS.ErrnoException) => error?.code === 'ENOENT' && !code ? undefined : notKept(error)) : undefined;
  const parts = inspected ? partsPath : undefined;
  // The plates to choose from are the inspected file's own, once the receipt says the very same ones. Without them the
  // design is kept and prints its first plate, as every design did before; a receipt that disagrees with its file says so.
  let plateFile: DesignPlates | undefined;
  if (inspected) try { plateFile = designPlates(code?.project, inspected); }
    catch { say('Counterpart couldn’t match this design’s plates to its file, so only its first plate can be printed.'); }
  const resumeIndex = inv.args.indexOf('--resume'), resumeId = resumeIndex < 0 ? undefined : inv.args[resumeIndex + 1];
  // Claude Code 2.1.321: exact loader error, exit 1, zero API time/turns. Init is not evidence either way.
  const resumeUnavailable = !!resumeId && run.exitCode === 1 && toolCalls === 0
    && resultEvent?.is_error === true && resultEvent.subtype === 'error_during_execution'
    && resultEvent.num_turns === 0 && resultEvent.duration_api_ms === 0 && !resultEvent.structured_output
    && Array.isArray(resultEvent.errors) && resultEvent.errors.includes(`No conversation found with session ID: ${resumeId}`);
  const material = code?.material ? publicText(code.material).slice(0, 64) : undefined;
  const base = {renders, ...(resumeUnavailable ? {resumeUnavailable: true} : {}), checkpoints: validCheckpoints, ...(run.sessionId ? {sessionId: run.sessionId} : {}),
    ...(code?.showcase ? {showcase: code.showcase} : {}),
    resumable: !!run.sessionId && !resumeUnavailable && stopReason !== 'cancelled'
      && (!resultEvent || (resultEvent.is_error === true && toolCalls > 0 && !resultEvent.structured_output)),
    ...(run.limit ? {limit: run.limit} : {}), ...(parts ? {parts} : {}), ...(plateFile ? {plateFile} : {}), ...(material ? {material} : {}), ...(worker ? {worker} : {}), stats: {seconds: seconds(), toolCalls, ...(resultEvent?.total_cost_usd !== undefined ? {costUsd: resultEvent.total_cost_usd} : {})}};
  const withModel = model ? {model} : {};
  const answer = resultEvent?.structured_output;
  const declaredParts = partColours(answer, publicText);
  if (parts && declaredParts) Object.assign(base, {partColours: declaredParts});
  const seats = parseSeats(answer?.seats, publicText);
  const componentPoses=opts.locate?parseSeats(answer?.componentPoses, publicText):undefined;
  if(componentPoses && !componentPoses.some(p=>p.sizeReference))Object.assign(base,{componentPoses});
  const assembly = model === touched ? code?.assembly : undefined;
  if (assembly) Object.assign(base, {assembly});
  // A missing or stale view never downgrades a use-frame placement into a
  // model-frame one. A locate pass is given exactly the mesh to place into.
  if (seats && (opts.locate || (assembly ? answer?.seatFrame === 'use'
    : answer?.seatFrame === undefined || answer.seatFrame === 'model'))) Object.assign(base, {seats});
  const summary = {...(answer?.summary ? {summary: publicText(answer.summary)} : {}), ...structured(answer, publicText)};
  const f3d = join(pass.outDir, 'touched.f3d'), parameters = join(pass.outDir, 'touched.parameters.json');
  // A draft's reasons are the MCP's words, made safe to show and otherwise as given.
  const draft = code?.draft ? {draft: code.draft.reasons ? {reasons: code.draft.reasons.map(reason => publicText(reason))} : {}}
    : code?.final ? {finalRun: true as const} : {};
  const design = code ? (code.design ? {design: code.design} : {}) : await stat(f3d).then(info => info.isFile(), () => false)
    ? {design: {f3d, ...(await stat(parameters).then(info => info.isFile(), () => false) ? {parameters} : {})}} : {};
  Object.assign(base, design);

  // A code pass whose selected run couldn't be kept says so, and offers no model without its design source.
  if (collectFailed !== undefined) {
    const {parts: _parts, plateFile: _plates, partColours: _colours, design: _design, assembly: _assembly, seats: _seats, material: _material, showcase: _showcase, ...kept} = base as typeof base & {parts?: string; plateFile?: unknown; partColours?: unknown; design?: unknown; assembly?: unknown; seats?: unknown; material?: string; showcase?: unknown};
    return {...kept, status: 'failed', reason: publicText(`Counterpart couldn't keep this pass's design: ${collectFailed}`)};
  }
  // Never silently downgrade a broken or declared multi-part 3MF to a single-colour STL on any return path
  // (capped, failed, needs_closeup, unchanged, or done).
  if (!opts.locate && (partsFailure !== undefined || (!parts && declaredParts && declaredParts.length > 0))) {
    const reason = partsFailure ?? 'Counterpart couldn’t keep the multi-part 3MF file this pass declared because none was saved.';
    if (partsFailure === undefined) say(reason);
    const {parts: _parts, plateFile: _plates, partColours: _colours, design: _design, assembly: _assembly, seats: _seats, material: _material, showcase: _showcase, ...kept} = base as typeof base & {parts?: string; plateFile?: unknown; partColours?: unknown; design?: unknown; assembly?: unknown; seats?: unknown; material?: string; showcase?: unknown};
    if (stopReason === 'cancelled') return {...kept, status: 'failed', reason: 'cancelled'};
    if (answer?.status === 'needs_closeup') return {...kept, ...summary, status: 'needs_closeup', closeup: publicText(answer.closeup ?? 'a part of the object')};
    return {...kept, ...summary, status: 'failed', reason: publicText(reason)};
  }
  if (ended.error) {
    const reason = ended.error.code === 'ENOENT' ? `Claude Code wasn't found at ${inv.command}. Install it or sign in.` : `Claude Code couldn't start: ${ended.error.message}`;
    return {status: 'failed', reason: publicText(reason), ...withModel, ...base};
  }
  if (stopReason === 'cancelled') return {status: 'failed', reason: 'cancelled', ...withModel, ...base};
  if (stopReason !== undefined) return {status: 'capped', reason: stopReason, ...withModel, ...base};
  if (!resultEvent || resultEvent.is_error || !answer) {
    const reason = resultEvent?.result?.trim() || stderrTail.trim().split('\n').at(-1) || `the worker exited with code ${exitCode}`;
    return {status: 'failed', reason: publicText(reason), ...withModel, ...base};
  }
  if (answer.status === 'failed') return {status: 'failed', reason: publicText(answer.summary?.trim() || 'the worker could not finish'), ...withModel, ...base};
  if (answer.status === 'needs_closeup') return {status: 'needs_closeup', closeup: publicText(answer.closeup ?? 'a part of the object'), ...summary, ...withModel, ...base};
  if (!model) return opts.locate ? {status: 'done', ...summary, ...base} : {status: 'failed', reason: 'no model was saved', ...summary, ...base};
  if (opts.locate) return {status: 'done', ...summary, model, ...base};
  // The rules require a checkpoint after every fix: a touch-up of a scan with none saved fixed nothing.
  // A make job (no scan) has nothing to be unchanged.
  if (pass.scanPaths.length > 0 && validCheckpoints.length === 0) return {status: 'unchanged', ...summary, model, ...base};
  // #788 (review of #790): a draft whose mesh is the pass's input still brings the engine's reasons; the project decides
  // where they go (a draft keeps them, a finished design keeps them on the pass only).
  const isUnchanged = Boolean(opts.inputStlSha256 && await sha256(model) === opts.inputStlSha256);
  let designSlices: DesignSlice[] | undefined;
  const printerEnv = inv.mcpConfig.mcpServers.printer?.env;
  if (inv.engine === 'code' && !opts.locate && model === touched
      && printerEnv?.COUNTERPART_DESIGN_PASS === 'code' && typeof printerEnv.COUNTERPART_PASS_STOCK === 'string' && printerEnv.COUNTERPART_PASS_STOCK) {
    designSlices = await readDesignSlicesForFile(designSlicesPath(printerEnv.COUNTERPART_PASS_STOCK), parts ?? model);
  }
  if (isUnchanged) return {status: 'unchanged', ...summary, model, ...base, ...(model === touched ? draft : {}), ...(designSlices ? {designSlices} : {})};
  return {status: 'done', ...summary, model, ...base, ...(model === touched ? draft : {}), ...(designSlices ? {designSlices} : {})};
}
