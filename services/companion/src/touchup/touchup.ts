import {createHash} from 'node:crypto';
import {link, lstat, mkdir, readFile, rename, rm, unlink, writeFile} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {homedir} from 'node:os';
import {basename, dirname, join, resolve} from 'node:path';
import {PrinterMcpClient, readDesignInfo, type PrinterHandoffConfig} from '@scan-to-make/printer-handoff';
import {defaultBlenderLaunch, ensureBlenderMcp, resetBlenderScene, stopOwnedBlender} from './blender.js';
import {prepareTouchupPass, type TouchupPass} from './inputs.js';
import {buildTouchupInvocation, type DesignEngine, type DesignGuidance, type ScanFrame, type TouchupInvocation} from './invocation.js';
import {codeEngineNotSetUp, codeEngineState, codeEngineUnreadableScan, copyDesign, FUSION_NOT_RESPONDING, isCodeDesign, passCadDir, passDesignDir, type CodeEngineState, type DesignSource} from './code-engine.js';
import {CaptureConversionError, convertScanMesh, createCaptureConverter, publicConversionReason} from '../capture-converter.js';
import {toolErrorText} from './blender.js';
import {runTouchupWorker, publicTouchupText, type TouchupProgress, type TouchupResult} from './runner.js';
import {DESIGNER_FILE_REBUILT, designerEditProblem} from './designer-file.js';
import {mcpPackageName} from '../printing/print-settings.js';

export interface TouchupInput {
  /** The previous attempt's session, with the engine it worked in: continued only by a pass on that engine. */
  resume?: {sessionId: string; passDir: string; sessionCwd?: string; photos?: string[]; engine?: DesignEngine};
  worker?: import('./runner.js').ProjectWorker;
  root: string;
  objectId: string;
  /** The scan as captured (model plus sidecars), or the current model for a correction pass. */
  scan: string[];
  photos: string[];
  /** The user's own printer MCP config, unchanged (bambu-printer-mcp or mcp-3D-printer-server). */
  handoff: PrinterHandoffConfig;
  claudePath: string;
  /** The user's own words, used as the prompt exactly as written. Without them the pass is a touch-up. */
  instructions?: string;
  note?: string;
  summary?: string;
  /** The supplied scan is the previously generated STL, already in millimetres. */
  currentModel?: boolean;
  /**
   * A copy of a designer's 3MF: `scan` is the working 3MF and then, when it differs, the designer's own file.
   * The pass edits the working 3MF in place; one that rebuilds it is refused (see designerEditProblem).
   */
  designerCopy?: boolean;
  onProgress?: (progress: TouchupProgress) => void;
  signal?: AbortSignal;
  /**
   * "fit" (make something that fits) or "copy" (clean up a captured or supplied object). Both use the printer MCP's
   * code engine when it is set up; otherwise a fit may design in Fusion and a copy uses Blender (PRD §8.9).
   */
  kind?: 'fit' | 'copy';
  /** The project's own engine choice (Blender or Fusion), which wins over the automatic one. */
  preferredEngine?: DesignEngine;
  /** The current design source, so a change starts from it: Fusion's archive and parameters, or a code design's script and parameters. */
  design?: DesignSource;
  /** Stage changes: getting the engine ready, then the worker. */
  onStage?: (stage: 'preparing' | 'working', engine: DesignEngine) => void;
  /** The current model's seats, for a change to restate (docs/protocols/seats.md). */
  seats?: unknown[];
  /** Only locate the scanned object in the finished part: `scan` is [the part's STL, the scan]; nothing is modelled. */
  locate?: boolean;
}

/** Which engine ran, and why it isn't Fusion (or the code engine) when that was wanted. */
export interface EngineChoice {engine: DesignEngine; note?: string; documentId?: string;
  /** A note the person sees in the pass's activity: why the code engine didn't run. */
  activity?: string;
  /** Fusion runs but didn't answer (#852): when Blender can't take the pass either, this is what it fails with. */
  fusionUnresponsive?: boolean}
export interface TouchupDeps {
  ensureBlender?: () => Promise<unknown>;
  resetScene?: (client: ReturnType<NonNullable<TouchupDeps['client']>>, signal?: AbortSignal) => Promise<void>;
  stopBlender?: typeof stopOwnedBlender;
  client?: (handoff: PrinterHandoffConfig) => Pick<PrinterMcpClient, 'connect' | 'callTool' | 'close' | 'hasTool' | 'getTool'>;
  prepare?: typeof prepareTouchupPass;
  /** The printer MCP's own design and slicing guidance for this pass, if it serves them. */
  guidance?: (handoff: PrinterHandoffConfig, signal?: AbortSignal) => Promise<DesignGuidance | undefined>;
  run?: (inv: TouchupInvocation, pass: TouchupPass, opts: Parameters<typeof runTouchupWorker>[2]) => Promise<TouchupResult>;
  lockPath?: string;
  fusionLockPath?: string;
  /** Code passes take turns across companion processes: the printer MCP's engine runs one job at a time. */
  codeLockPath?: string;
  /** How long a pass with no Blender waits before looking at a not-responding Fusion once more (tests set 0). */
  fusionRecheckMs?: number;
  /** Turns a capture (USDZ) into a mesh the code engine reads, with its unit and up axis from the conversion report. */
  convertCapture?: (source: string, outDir: string, signal?: AbortSignal) => Promise<{files: string[]; frame: ScanFrame}>;
}

/** One Blender, one scene: touch-ups run strictly one at a time, within this process (queue) and across processes (lock file). */
let queue: Promise<unknown> = Promise.resolve();
let queuedPasses = 0;
let idleBlender: {input: TouchupInput; deps: TouchupDeps} | undefined;
export const BLENDER_LOCK_PATH = join(homedir(), 'Library', 'Caches', 'scan-to-make', 'blender.lock');
/** One open Fusion document: design passes take turns across companion processes too. */
export const FUSION_LOCK_PATH = join(homedir(), 'Library', 'Caches', 'scan-to-make', 'fusion.lock');
/** The printer MCP's code engine refuses a second job while one runs: code passes and its setup take turns. */
export const CODE_LOCK_PATH = join(homedir(), 'Library', 'Caches', 'scan-to-make', 'code-engine.lock');

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
}

/**
 * Holds the Mac's Blender for one touch-up. The lock file appears atomically with its owner's pid in it
 * (written aside, then hard-linked into place), so a contender never sees it half-written. A lock left by a
 * dead process is moved aside and checked before it's dropped, so a fresh lock is never taken over.
 */
export async function acquireBlenderLock(lockPath = BLENDER_LOCK_PATH, opts: {pollMs?: number; signal?: AbortSignal} = {}): Promise<() => Promise<void>> {
  await mkdir(dirname(lockPath), {recursive: true});
  const mine = String(process.pid);
  for (;;) {
    opts.signal?.throwIfAborted();
    const staged = `${lockPath}.${mine}.${randomUUID()}`;
    await writeFile(staged, mine);
    try {
      await link(staged, lockPath);
      await unlink(staged).catch(() => undefined);
      return async () => {
        if ((await readFile(lockPath, 'utf8').catch(() => '')) === mine) await unlink(lockPath).catch(() => undefined);
      };
    } catch (error) {
      await unlink(staged).catch(() => undefined);
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    const holder = Number(await readFile(lockPath, 'utf8').catch(() => ''));
    if (holder && !alive(holder)) {
      const aside = `${lockPath}.stale.${mine}.${randomUUID()}`;
      try {
        await rename(lockPath, aside);
        if (Number(await readFile(aside, 'utf8').catch(() => '')) === holder) await unlink(aside).catch(() => undefined);
        else await link(aside, lockPath).catch(() => undefined).finally(() => unlink(aside).catch(() => undefined));
      } catch { /* someone else moved it first */ }
      continue;
    }
    await new Promise(resolve => setTimeout(resolve, opts.pollMs ?? 1000));
  }
}

/** The pass's refusal when the installed MCP serves no slicing guidance. */
export function slicingGuidanceUnavailable(backend: string): string {
  return `Update ${mcpPackageName(backend)} in Settings → Printers so Counterpart can plan how this prints. Nothing was changed.`;
}

/** The pass's refusal when the printer MCP's code engine is ready but it serves no code design instructions to design with. */
export function codeGuidanceUnavailable(backend: string): string {
  return `Update ${mcpPackageName(backend)} in Settings → Printers so Counterpart can design with its code engine. Nothing was changed.`;
}

/** The pass's refusal when the printer MCP couldn't be reached for its guidance: a connection problem, not an old MCP. */
export function slicingGuidanceUnreachable(backend: string): string {
  return `Counterpart couldn't reach ${mcpPackageName(backend)} to plan how this prints. Check it in Settings → Printers, then try again. Nothing was changed.`;
}

/**
 * The printer MCP's manufacturing and slicing guidance. Undefined when the MCP couldn't be reached; an MCP that
 * answers without slicing guidance is refused by the pass (slicingGuidanceUnavailable).
 */
export async function printerDesignGuidance(handoff: PrinterHandoffConfig, signal?: AbortSignal): Promise<DesignGuidance | undefined> {
  const client = new PrinterMcpClient(handoff);
  try {
    await client.connect(signal);
    const options = signal ? {signal} : {};
    const info = await readDesignInfo(client, handoff, signal);
    const names = info?.designPrompts;
    if (!names || (names.onDemand.length && !client.hasTool(names.onDemandTool))) return {};
    const design = await client.prompt(names.design, options);
    const slicing = await client.prompt(names.slicing, options);
    if (!design?.trim() || !slicing?.trim()) return {};
    const cad = names.cad && client.hasTool('cad_run') ? await client.prompt(names.cad, options) : undefined;
    return {design, slicing, ...(cad ? {cad} : {}),
      ...(info.capabilities.partMeshes === true ? {partColours:true} : {}),
      ...(names.onDemand.length ? {onDemandTool:names.onDemandTool, onDemand:names.onDemand} : {})};
  } catch (error) {
    if (signal?.aborted) throw error;
    return undefined;
  } finally {
    await client.close().catch(() => undefined);
  }
}

async function stlSha256(scan: string[]): Promise<string | undefined> {
  if (scan.length !== 1 || !scan[0]!.toLowerCase().endsWith('.stl')) return undefined;
  return createHash('sha256').update(await readFile(scan[0]!)).digest('hex');
}

type ChoiceInput = Pick<TouchupInput, 'handoff' | 'kind' | 'signal' | 'preferredEngine' | 'design' | 'designerCopy'>;

/**
 * Whether this pass uses the printer MCP's code engine (PRD §8.9), from the MCP's own answers: `absent` when the
 * pass can't use it or the MCP doesn't offer it. A project's own engine choice wins, a Fusion design's change
 * goes back to Fusion, and a designer's 3MF is edited in place, which the engine (cad/1) can't write.
 */
export async function codeEngineFor(input: ChoiceInput, deps: Pick<TouchupDeps, 'client'> = {}): Promise<CodeEngineState> {
  if (input.preferredEngine || input.designerCopy || (input.design && !isCodeDesign(input.design))) return 'absent';
  const client = (deps.client ?? (handoff => new PrinterMcpClient(handoff)))(input.handoff);
  try {
    await client.connect(input.signal);
    return await codeEngineState(client, input.signal);
  } catch (error) {
    if (input.signal?.aborted) throw error;
    return 'absent';
  } finally {
    await Promise.resolve().then(() => client.close()).catch(() => undefined);
  }
}

/** A choice with one more note for the person, after any it already has. */
function withNote(choice: EngineChoice, note: string): EngineChoice {
  return {...choice, note: choice.note ? `${choice.note} ${note}` : note};
}

/**
 * PRD §8.9: the printer MCP's code engine designs and cleans up whenever it is there and set up. Otherwise, as
 * before: a copy is cleaned up in Blender, and a new design uses Fusion when the printer MCP's bridge reports it
 * connected (after `launch: true`) and a new design opens, else Blender, with the reason recorded. When the code
 * engine is there but not set up, the choice says so.
 */
export async function chooseEngine(input: ChoiceInput, deps: Pick<TouchupDeps, 'client'> = {}): Promise<EngineChoice> {
  const code = await codeEngineFor(input, deps);
  if (code === 'ready') return {engine: 'code'};
  const choice = await appEngine(input, deps);
  return code === 'not-set-up' ? withNote(choice, codeEngineNotSetUp(choice.engine === 'fusion' ? 'fusion' : 'blender')) : choice;
}

/** Blender, or Fusion for a new design when it's connected and a new design opens (the engines before cad/1). */
async function appEngine(input: ChoiceInput, deps: Pick<TouchupDeps, 'client'> = {}): Promise<EngineChoice> {
  if (input.kind !== 'fit' || input.preferredEngine === 'blender') return {engine: 'blender'};
  const client = (deps.client ?? (handoff => new PrinterMcpClient(handoff)))(input.handoff);
  try {
    await client.connect(input.signal);
    if (!client.hasTool('fusion_mcp_status')) return {engine: 'blender'};
    const status = await client.callTool('fusion_mcp_status', {launch: true, timeout_ms: 90_000}, {signal: input.signal, timeoutMs: 120_000});
    if (status.isError) return {engine: 'blender', note: `Fusion isn't reachable: ${toolErrorText(status).slice(0, 200)}`};
    const value = JSON.parse((status.content ?? []).flatMap(item => item.type === 'text' ? [item.text] : []).join('') || '{}') as {connected?: unknown; configured?: unknown; error?: unknown; fusionRunning?: unknown};
    if (value.configured === false) return {engine: 'blender'};
    // #852: Fusion is running but its MCP got no answer from it (the add-in, or its read of the design, since
    // bambu-printer-mcp 1.1.76): not responding, which a restart fixes. Said from the status's own fields, never its words.
    if (value.connected !== true && value.fusionRunning === true)
      return {engine: 'blender', note: FUSION_NOT_RESPONDING, fusionUnresponsive: true};
    if (value.connected !== true) return {engine: 'blender', note: `Fusion isn't connected${typeof value.error === 'string' && value.error ? `: ${value.error.slice(0, 200)}` : ''}.`};
    if (!client.hasTool('fusion_mcp_new_design')) return {engine: 'blender', note: "This printer MCP can't open a new Fusion design."};
    if (!client.getTool('fusion_mcp_new_design').inputSchema.properties?.bind_document)
      return {engine: 'blender', note: "The Fusion bridge needs an update for document binding."};
    const opened = await client.callTool('fusion_mcp_new_design', {bind_document: true, ...(input.design && !isCodeDesign(input.design) ? {source_f3d: input.design.f3d} : {})}, {signal: input.signal, timeoutMs: 120_000});
    if (opened.isError) return {engine: 'blender', note: `Fusion couldn't open a new design: ${toolErrorText(opened).slice(0, 200)}`};
    const created = JSON.parse((opened.content ?? []).flatMap(item => item.type === 'text' ? [item.text] : []).join('') || '{}') as {document_id?: unknown; document_binding?: unknown};
    if (created.document_binding !== 1 || typeof created.document_id !== 'string' || !created.document_id.trim())
      return {engine: 'blender', note: "Fusion did not confirm document binding. Update its bridge and add-in before using it."};
    return {engine: 'fusion', documentId: created.document_id};
  } catch (error) {
    if (input.signal?.aborted) throw error;
    return {engine: 'blender', note: `Fusion isn't reachable: ${error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200)}`};
  } finally {
    await client.close().catch(() => undefined);
  }
}

/** Reopen the saved archive with Fusion before discarding the original recovery document.
 * Native import understands Fusion's archive compression and validates the editable design. */
async function closeCompletedFusionDocument(input: TouchupInput, deps: TouchupDeps, documentId: string, archive: string): Promise<{valid: boolean; note?: string}> {
  const client = (deps.client ?? (handoff => new PrinterMcpClient(handoff)))(input.handoff);
  const signal = AbortSignal.timeout(120_000);
  let valid = false, verificationId: string | undefined;
  const close = async (id: string) => {
    const reply = await client.callTool('fusion_mcp_call', {tool_name: 'close_document', arguments: {}, document_id: id}, {signal, timeoutMs: 10_000});
    if (reply.isError) throw new Error('close refused');
  };
  try {
    const file = await lstat(archive);
    if (!file.isFile() || file.size === 0) throw new Error('missing archive');
    await client.connect(signal);
    const imported = await client.callTool('fusion_mcp_new_design', {bind_document: true, source_f3d: archive}, {signal, timeoutMs: 120_000});
    if (imported.isError) throw new Error('archive import refused');
    const receipt = JSON.parse((imported.content ?? []).flatMap(item => item.type === 'text' ? [item.text] : []).join('') || '{}') as {document_binding?: unknown; document_id?: unknown};
    if (receipt.document_binding !== 1 || typeof receipt.document_id !== 'string' || !receipt.document_id.trim() || receipt.document_id === documentId)
      throw new Error('archive import did not confirm a separate owned document');
    verificationId = receipt.document_id;
    valid = true;
    await close(verificationId);
    verificationId = undefined;
    await close(documentId);
    return {valid};
  } catch {
    const note = !valid
      ? 'The editable Fusion archive could not be reopened. The original Fusion document remains open for recovery.'
      : verificationId
        ? 'The design files were verified. The original Fusion document remains open because closing the verification document could not be confirmed.'
        : 'The design files were verified. The original Fusion document may still be open because closing it could not be confirmed.';
    process.stderr.write(`Counterpart: ${note}\n`);
    return {valid, note};
  } finally {
    await client.close().catch(() => undefined);
  }
}

const isCapture = (path: string) => /\.(usdz|usdc|usda)$/i.test(path);

/** A conversion's reason in plain words, with its technical detail (#852). */
function conversionReason(error: unknown): string {
  // Without this computer's file paths (review of #853, P2-4): the full line is in the companion's log only.
  if (error instanceof CaptureConversionError) {
    const reason = publicConversionReason(error.reason);
    if (error.kind === 'too-large') return `it is larger than this computer reads: ${reason}`;
    if (error.kind === 'timed-out') return `converting it took too long: ${reason}`;
    return reason ? `it couldn't be converted: ${reason}` : "it couldn't be converted";
  }
  return `it couldn't be converted: ${publicConversionReason((error instanceof Error ? error.message : String(error)).slice(0, 300))}`;
}

/** Waits `ms`, or until the pass is stopped. */
function wait(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((done, stopped) => {
    if (signal?.aborted) { stopped(signal.reason); return; }
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', () => { clearTimeout(timer); stopped(signal.reason); }, {once: true});
  });
}

/** The capture converter the companion already uses for imports, writing the mesh and its material files to `outDir`. */
async function defaultConvertCapture(source: string, outDir: string, signal?: AbortSignal): Promise<{files: string[]; frame: ScanFrame}> {
  const converter = createCaptureConverter({executable: process.env.SCAN_TO_MAKE_CAPTURE_PYTHON ?? 'python3', temporaryRoot: outDir, timeoutMs: 120_000});
  // A rebuild over the converter's usual limit (a Mac's or Linux's at full detail, about 200 MB, nearly all textures)
  // gives its mesh alone: the same triangles in the same frame (#852).
  const converted = await convertScanMesh(converter, source, signal);
  const report = JSON.parse(converted.report.toString('utf8')) as {metersPerUnit?: unknown; upAxis?: unknown};
  if (typeof report.metersPerUnit !== 'number' || !(report.metersPerUnit > 0) || typeof report.upAxis !== 'string') throw new Error('The capture has no unit or up axis.');
  // The mesh keeps the name its material file refers to.
  const files = [join(outDir, 'mesh.obj')];
  await writeFile(files[0]!, converted.derived);
  for (const [name, bytes] of Object.entries(converted.assets ?? {})) { await writeFile(join(outDir, name), bytes); files.push(join(outDir, name)); }
  return {files, frame: {unitMetres: report.metersPerUnit, upAxis: report.upAxis}};
}

async function touchUp(input: TouchupInput, deps: TouchupDeps): Promise<TouchupResult & {passDir: string} & EngineChoice> {
  let code: CodeEngineState | 'unreadable' = await codeEngineFor(input, deps);
  let scan = input.scan, frame: ScanFrame | undefined, converted: string | undefined, unreadable: string | undefined;
  // The engine reads meshes, not captures: a scan comes to it as the capture converter's mesh, unchanged.
  if (code === 'ready' && input.scan.some(isCapture)) {
    converted = join(resolve(input.root), `.capture-${randomUUID()}`);
    try {
      await mkdir(converted, {recursive: true});
      const meshes: string[] = [];
      for (const path of input.scan) {
        if (!isCapture(path)) { meshes.push(path); continue; }
        const result = await (deps.convertCapture ?? defaultConvertCapture)(path, converted, input.signal);
        meshes.push(...result.files); frame = result.frame;
      }
      scan = meshes;
    } catch (error) {
      await rm(converted, {recursive: true, force: true}).catch(() => undefined);
      if (input.signal?.aborted) throw error;
      code = 'unreadable'; converted = undefined;
      // #852: the reason, never dropped. Its technical words go to the companion's log for Diagnostics, and the pass's
      // activity says it before any other engine starts, so a tester sees the real cause first.
      unreadable = conversionReason(error);
      console.error(`touch-up ${input.objectId}: the code design engine couldn't read ${input.scan.filter(isCapture).map(path => basename(path)).join(', ')}: ${error instanceof Error ? error.message : String(error)}`);
      input.onProgress?.({seconds: 0, toolCalls: 0, activity: [{atMs: Date.now(), kind: 'message', text: codeEngineUnreadableScan(undefined, unreadable).split('. Your scan')[0]! + '.'}]});
    }
  }
  if (code === 'ready') {
    input.onStage?.('preparing', 'code');
    const release = await acquireBlenderLock(deps.codeLockPath ?? CODE_LOCK_PATH, input.signal ? {signal: input.signal} : {});
    try { return {...await touchUpLocked({...input, scan}, deps, {engine: 'code'}, frame), engine: 'code'}; }
    finally {
      await release();
      if (converted) await rm(converted, {recursive: true, force: true}).catch(() => undefined);
    }
  }
  input.onStage?.('preparing', 'blender');
  // A design may open a new Fusion document: hold Fusion from that call to the end of the worker.
  const releaseFusion = input.kind === 'fit' && input.preferredEngine !== 'blender' ? await acquireBlenderLock(deps.fusionLockPath ?? FUSION_LOCK_PATH) : undefined;
  let choice: EngineChoice;
  try {
    choice = await appEngine(input, deps);
    const engine = choice.engine === 'fusion' ? 'fusion' : 'blender';
    // The person sees why the faster engine didn't run, in the pass's activity on every layout.
    if (code === 'not-set-up') choice = {...withNote(choice, codeEngineNotSetUp(engine)), activity: codeEngineNotSetUp(engine)};
    else if (code === 'unreadable') choice = {...withNote(choice, codeEngineUnreadableScan(engine, unreadable)), activity: codeEngineUnreadableScan(engine, unreadable)};
  }
  catch (error) { await releaseFusion?.(); throw error; }
  // When the engine this pass falls back to isn't there either, it fails with the cause, never "install Blender": a
  // scan the code engine should have read (#852 release check: 30 ms to "Blender isn't installed"), or a Fusion that
  // stopped responding. Nothing ran, so there is nothing to continue: Try Again starts it again.
  const cause = code === 'unreadable' ? codeEngineUnreadableScan(undefined, unreadable) : choice.fusionUnresponsive ? FUSION_NOT_RESPONDING : undefined;
  // Fusion passes don't touch Blender: no Blender lock, no launch, no scene reset.
  const fusionPass = async (fusion: EngineChoice, releaseIt?: () => Promise<void>) => {
    try {
      const result = await touchUpLocked(input, deps, fusion);
      if ((result.status === 'done' || result.status === 'unchanged') && result.model && result.design && !isCodeDesign(result.design) && fusion.documentId) {
        const checked = await closeCompletedFusionDocument(input, deps, fusion.documentId, result.design.f3d);
        if (!checked.valid) {
          const {design: _invalidArchive, ...savedMesh} = result;
          return {...savedMesh, ...fusion, status: 'failed' as const, reason: checked.note};
        }
        return {...result, ...fusion, ...(checked.note ? {note: checked.note} : {})};
      }
      return {...result, ...fusion};
    }
    finally { await releaseIt?.(); }
  };
  if (choice.engine === 'fusion') return fusionPass(choice, releaseFusion);
  await releaseFusion?.();
  const started = {blender: false};
  let unavailable: unknown;
  const release = await acquireBlenderLock(deps.lockPath);
  try { const {activity: _shown, fusionUnresponsive: _down, ...made} = choice; return {...await touchUpLocked(input, deps, choice, undefined, started), ...made}; }
  catch (error) {
    // Blender couldn't start, for any reason (not installed, not ready, its bridge, its scene: review of #853, P2-2):
    // with a cause, the cause is what the pass fails with. An error once Blender is running is the pass's own.
    if (!cause || started.blender || input.signal?.aborted) throw error;
    unavailable = error;
  }
  finally { await release(); }
  console.error(`touch-up ${input.objectId}: Blender couldn't take the pass either: ${unavailable instanceof Error ? unavailable.message : String(unavailable)}`);
  // A Fusion still starting (a sign-in or update dialog) isn't hung: one more look after a short wait (review of #853, P2-1).
  if (choice.fusionUnresponsive) {
    await wait(deps.fusionRecheckMs ?? FUSION_RECHECK_MS, input.signal);
    const releaseAgain = await acquireBlenderLock(deps.fusionLockPath ?? FUSION_LOCK_PATH);
    let again: EngineChoice;
    try { again = await appEngine(input, deps); }
    catch (error) { await releaseAgain(); throw error; }
    if (again.engine === 'fusion') {
      const said = code === 'unreadable' ? codeEngineUnreadableScan('fusion', unreadable) : undefined;
      return fusionPass(said ? {...withNote(again, said), activity: said} : again, releaseAgain);
    }
    await releaseAgain();
  }
  // Thrown like any pass that couldn't start: the project fails with this sentence, never resumable, and its
  // `pass.failed` event carries it to the event log.
  throw new Error(cause);
}

/** How long a pass with no Blender waits before looking at a not-responding Fusion once more (review of #853, P2-1). */
const FUSION_RECHECK_MS = 20_000;

async function touchUpLocked(input: TouchupInput, deps: TouchupDeps, choice: EngineChoice, frame?: ScanFrame, started?: {blender: boolean}): Promise<TouchupResult & {passDir: string}> {
  if (choice.engine === 'blender') {
    idleBlender = {input, deps};
    await (deps.ensureBlender ?? (() => ensureBlenderMcp({launch: defaultBlenderLaunch()})))();
    const client = (deps.client ?? (handoff => new PrinterMcpClient(handoff)))(input.handoff);
    await (deps.resetScene ?? resetBlenderScene)(client, input.signal);
    if (started) started.blender = true;
  }
  const pass = await (deps.prepare ?? prepareTouchupPass)({root: input.root, objectId: input.objectId, scan: input.scan, photos: input.photos,
    requirePhotos: !input.locate && !(input.instructions?.trim() || input.note?.trim())});
  // A designer copy whose last edit already lost the designer's settings (one made before they were checked,
  // like the Nov 4 caliper card) starts again from the designer's own file rather than building on it.
  if (input.designerCopy && pass.scanPaths.length > 1
      && await designerEditProblem(input.handoff, pass.scanPaths.at(-1)!, pass.scanPaths[0], {...(deps.client ? {client: deps.client} : {}), ...(input.signal ? {signal: input.signal} : {})}) === DESIGNER_FILE_REBUILT)
    pass.scanPaths = [pass.scanPaths.at(-1)!];
  // Older CLI callers use a note plus a single STL for a revision. The object
  // service supplies the explicit flag, including false for failed first passes.
  const currentModel = input.currentModel ?? (input.note !== undefined && input.scan.length === 1 && input.scan[0]!.toLowerCase().endsWith('.stl'));
  const fetchGuidance = deps.guidance ?? printerDesignGuidance;
  // A connection blip gets one more try; the pass never starts without the MCP's guidance.
  const guidance = await fetchGuidance(input.handoff, input.signal) ?? await fetchGuidance(input.handoff, input.signal);
  // PRD §8.0 #10: how the slicer orients, supports and checks a slice comes only from the MCP. An MCP that couldn't
  // be reached, or that answers without slicing guidance (it predates it), means the pass doesn't start.
  if (!guidance) {
    return {status: 'failed', reason: slicingGuidanceUnreachable(input.handoff.backend), renders: [], checkpoints: [], stats: {seconds: 0, toolCalls: 0}, passDir: pass.dir};
  }
  if (!guidance.slicing?.trim()) {
    return {status: 'failed', reason: slicingGuidanceUnavailable(input.handoff.backend), renders: [], checkpoints: [], stats: {seconds: 0, toolCalls: 0}, passDir: pass.dir};
  }
  const code = choice.engine === 'code';
  // The code engine's rules are its MCP's: without its code design instructions the pass doesn't start.
  if (code && !guidance.cad?.trim()) {
    return {status: 'failed', reason: codeGuidanceUnavailable(input.handoff.backend), renders: [], checkpoints: [], stats: {seconds: 0, toolCalls: 0}, passDir: pass.dir};
  }
  // A code pass keeps its runs in its own design folder; a change to a code design starts from a copy of it, so
  // the project's saved design is never written to and the engine reads it inside this project's passes.
  let design = input.design;
  if (code) {
    await mkdir(passCadDir(pass), {recursive: true});
    design = isCodeDesign(input.design) ? await copyDesign(input.design, passDesignDir(pass)) : undefined;
  }
  // A session continues only on the engine it worked in (#609): a Blender attempt's history and folders mean nothing to a
  // code pass, so a project that moves engines starts that pass fresh. A pass saved before passes recorded their engine continues as before.
  const resume = input.resume && (!input.resume.engine || input.resume.engine === choice.engine) ? input.resume : undefined;
  input.onStage?.('working', choice.engine);
  if (choice.activity) input.onProgress?.({seconds: 0, toolCalls: 0, activity: [{atMs: Date.now(), kind: 'message', text: choice.activity}]});
  const inv = buildTouchupInvocation({...(resume ? {resumeSessionId: resume.sessionId} : {}), pass, printer: input.handoff.process, claudePath: input.claudePath, currentModel, engine: choice.engine, documentId: choice.documentId, handoff: input.handoff,
    ...(input.kind ? {kind: input.kind} : {}),
    ...(input.designerCopy ? {designerCopy: true} : {}),
    ...(input.seats?.length ? {seats: input.seats} : {}), ...(input.locate ? {locate: true} : {}),
    ...((choice.engine === 'fusion' && input.design && !isCodeDesign(input.design)) || (code && design) ? {design: design!} : {}), ...(guidance ? {guidance} : {}),
    ...(code && frame ? {scanFrame: frame} : {}),
    ...(input.instructions !== undefined ? {instructions: input.instructions} : {}),
    ...(input.note !== undefined ? {note: input.note} : {}), ...(input.summary !== undefined ? {summary: input.summary} : {})});
  inv.worker = input.worker;
  const inputStlSha256 = await stlSha256(input.scan);
  const coldPrompt = inv.args.at(-1)!;
  if (resume) {
    // Use the session's original working directory: Claude stores -p sessions by cwd.
    inv.cwd = resume.sessionCwd ?? resume.passDir;
    // Session lookup keeps its original cwd; relative output names must still belong to this new attempt.
    const rules = inv.args.indexOf('--append-system-prompt') + 1;
    inv.args[rules] += code
      ? `\nFor this resumed attempt, give every cad_run ${passCadDir(pass)} as its output_dir, and write any other output only to ${pass.outDir}, using absolute paths. The previous pass folder is a recovery source: do not overwrite its files.`
      : `\nFor this resumed attempt, resolve every out/... output name in these rules and the result schema against ${pass.dir}, not the session working directory. Write final files only to ${pass.outDir} and checkpoints only to ${pass.checkpointsDir}, using absolute paths. The previous pass folder is a recovery source: do not overwrite its files.`;
    inv.args[inv.args.length - 1] = code
      ? `Continue from where you stopped. The previous attempt's cad_run folders are in ${passCadDir({dir: resume.passDir})}: start from the latest one's script and parameters if needed. Give this pass's cad_run calls ${passCadDir(pass)} as output_dir, and mark the finished model's run final.`
      : `Continue from where you stopped. The previous checkpoints folder is ${join(resume.passDir, 'out', 'checkpoints')}. Restore the latest valid checkpoint if needed. Save this pass's checkpoints in ${pass.checkpointsDir} and final files in ${pass.outDir}.`;
    inv.args[inv.args.length - 1] += ` The modeling engine is prepared for this pass; use its current MCP binding. You already have the original request and photos in this session.${input.note ? ` New request: ${input.note}` : ''}${resume.photos?.length ? ` New photos for this request: ${resume.photos.map(path => pass.photoPaths[input.photos.indexOf(path)]).filter(Boolean).join(', ')}.` : ''}`;
  }
  const runOptions = {
    ...(inputStlSha256 && !input.locate ? {inputStlSha256} : {}), ...(input.locate ? {locate: true} : {}),
    onProgress: (progress: TouchupProgress) => input.onProgress?.({...progress, passDir: pass.dir, sessionCwd: inv.cwd}),
    ...(input.signal ? {signal: input.signal} : {}),
  };
  // Persist the pass folder before the worker can exit or the companion can restart.
  input.onProgress?.({seconds: 0, toolCalls: 0, passDir: pass.dir, sessionCwd: inv.cwd, ...(resume ? {sessionId: resume.sessionId} : {})});
  let result = await (deps.run ?? runTouchupWorker)(inv, pass, runOptions);
  if (resume) {
    const unavailable = result.status === 'failed' && result.resumeUnavailable === true && result.stats.toolCalls === 0;
    if (unavailable && !input.signal?.aborted) {
      const reason = 'The previous Claude Code session is unavailable. Trying again from the saved project inputs.';
      input.onProgress?.({seconds: 0, toolCalls: 0, activity: [{atMs: Date.now(), kind: 'message', text: reason}]});
      inv.cwd = pass.dir;
      const coldArgs = [...inv.args], index = coldArgs.indexOf('--resume');
      coldArgs.splice(index, 2); coldArgs[coldArgs.length - 1] = coldPrompt;
      const prior = result;
      const coldStarted = Date.now();
      try { result = await (deps.run ?? runTouchupWorker)({...inv, args: coldArgs, cwd: pass.dir}, pass, runOptions); }
      catch (error) {
        if (input.signal?.aborted) throw error;
        result = {status: 'failed', reason: publicTouchupText(error instanceof Error ? error.message : String(error), {...inv.env, ...input.handoff.process.env, ...inv.redactionEnv}),
          resumable: false, renders: prior.renders, checkpoints: prior.checkpoints, stats: {seconds: Math.round((Date.now() - coldStarted) / 1000), toolCalls: 0}};
      }
      if (result.status === 'failed' && result.reason !== 'cancelled') result = {...result, resumable: result.resumable === true,
        reason: `The previous Claude Code session is unavailable, and starting again failed. ${result.reason ?? 'The worker could not start.'}`};
      result = {...result, stats: {...result.stats, seconds: prior.stats.seconds + result.stats.seconds},
        resume: {sessionId: resume.sessionId, outcome: 'cold-start', reason: result.status === 'failed' ? result.reason : reason}};
    } else result = {...result, resume: {sessionId: resume.sessionId, outcome: result.sessionId === resume.sessionId ? 'resumed' : 'attempted'}};
  }
  result = {...result, sessionCwd: inv.cwd};
  // Whatever the pass's status: a model a capped, failed or close-up pass saved still becomes the current model.
  if (input.designerCopy && (result.model || result.parts)) {
    const problem = await designerEditProblem(input.handoff, pass.scanPaths.at(-1)!, result.parts,
      {...(deps.client ? {client: deps.client} : {}), ...(input.signal ? {signal: input.signal} : {})});
    if (problem) {
      // Nothing from this pass becomes the model. A pass that failed or asks for a close-up keeps its own ending.
      const {parts: _rebuilt, partColours: _colours, model: _mesh, ...rest} = result;
      return {...rest, ...(rest.status === 'failed' || rest.status === 'needs_closeup' ? {} : {status: 'failed', reason: problem}), passDir: pass.dir};
    }
  }
  return {...result, passDir: pass.dir};
}

/** Touches up one scan pass through the user's printer MCP's Blender bridge. */
export function runTouchup(input: TouchupInput, deps: TouchupDeps = {}): Promise<TouchupResult & {passDir: string} & Partial<EngineChoice>> {
  queuedPasses++;
  const next = queue.then(async () => {
    try { return await touchUp(input, deps); }
    finally {
      queuedPasses--;
      await closeIdleBlender();
    }
  });
  queue = next.catch(() => undefined);
  return next;
}

/** A batch may finish in Fusion after using Blender: retain the Blender route until the whole queue drains. */
async function closeIdleBlender(): Promise<void> {
  const idle = idleBlender;
  if (queuedPasses || !idle) return;
  let release: (() => Promise<void>) | undefined;
  try {
    release = await acquireBlenderLock(idle.deps.lockPath);
    // Another caller may have joined the queue while we waited for another companion's pass.
    if (queuedPasses) return;
    idleBlender = undefined;
    const client = (idle.deps.client ?? (handoff => new PrinterMcpClient(handoff)))(idle.input.handoff);
    await (idle.deps.stopBlender ?? stopOwnedBlender)(client);
  } catch {
    // The generated part remains usable even if the bridge disappeared during cleanup.
    console.error('Counterpart could not close its idle Blender. Check the Blender MCP connection.');
  } finally { await release?.(); }
}
