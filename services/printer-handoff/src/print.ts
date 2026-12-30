import {copyFile, lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {basename, dirname, extname, isAbsolute, join} from 'node:path';
import type {ElicitResult, Tool} from '@modelcontextprotocol/sdk/types.js';
import {z} from 'zod';
import {
  printerHandoffConfigSchema, nozzleDiameterSchema,
  type FilamentOpacity, type PrinterHandoffConfig, type PrinterSelection, type PrinterSlicer, type PrinterPrintOptions,
} from './config.js';
import type {ElicitationContext, ElicitationRelay} from './elicitation.js';
import {slicedFacts, constructionNote, type SliceEstimate, type SliceSettings} from './slice-estimate.js';
import {arrangedParts, modelPlatesFrom, type McpModelPlates} from './model-plates.js';
import {PART_MESHES_TOOL, confinedParts, modelPartsFrom, type McpModelPart} from './model-parts.js';
import {lacksSlicerReport, refusalMessage, slicerReport} from './slicer-report.js';
import {slicePreview, type SlicePreview} from './slice-preview.js';
import {createHash} from 'node:crypto';
import type {HandoffBundleStore} from './bundle.js';
import {PrinterMcpError, toolResultJson, toolResultText, type McpProgress, type PrinterToolCatalog} from './mcp-client.js';
import {PrinterSession} from './session.js';
import {packageLabel, readPrinterInfo, routeArgs, statusOnlyPrinter} from './counterpart.js';

/** Optional schema metadata from the running server, never evidence of installed hardware. */
export function advertisedSliceDiameter(session?: Pick<PrinterSession,'hasTool'|'getTool'>):PrinterSelection['nozzleDiameterMm'] {
  if (!session?.hasTool('slice_stl')) return undefined;
  const property=session.getTool('slice_stl').inputSchema.properties?.nozzle_diameter;
  if (!property || typeof property!=='object' || !('default' in property)) return undefined;
  const raw=property.default;
  if (typeof raw!=='number' && (typeof raw!=='string' || !/^\d+(?:\.\d+)?$/.test(raw.trim()))) return undefined;
  const parsed=nozzleDiameterSchema.safeParse(Number(raw));
  return parsed.success ? parsed.data : undefined;
}

export const STATUS_ONLY_MESSAGE = 'This connection shows printer status only. Choose another printer to preview or print this model.';

export type PrintStep = 'discover' | 'lay_flat' | 'slice_stl' | 'inspect' | 'print';
export type PrintPhase = 'connecting' | 'orienting' | 'slicing' | 'inspecting' | 'slice-ready' | 'checking-printer' | 'requesting-print' | 'accepted';
/** `mcp`: the printer MCP's own progress during that phase (slicing, requesting the print), when it sends any. */
export interface PrintProgress {phase: PrintPhase; estimate?: SliceEstimate; mcp?: McpProgress}
export interface PrintRunInput {
  onProgress?: (update: PrintProgress) => Promise<void>;
  /** Persist a non-replayable intent before sending the print tool call. */
  beforePrint?: () => Promise<void>;
  /** Spools verified by the proposal, indexed by project filament, for the printer's final live check. */
  expectedSpools?: {index: number; slot: number; colour: string; material: string; filamentId: string; manualFeed?: boolean}[];
  /** Save backend scratch outputs while the MCP is alive; dispatch uses the returned durable paths. */
  persistOutput?: (output: {slicedPath: string; orientedStlPath: string; constructionNote?: (sha256:string)=>string|undefined}) => Promise<{slicedPath: string; orientedStlPath: string}>;
  stlPath: string;
  selection?: PrinterSelection;
  slicer?: PrinterSlicer;
  printOptions?: PrinterPrintOptions;
  /** Set false to stop after slicing and inspection. Defaults to printing. */
  print?: boolean;
  signal?: AbortSignal;
  /** Tags the printer's questions with the bundle being printed. */
  bundleId?: string;
  /**
   * The sliced file the person was shown (an estimate's `sliced`): printed as it is, never sliced again.
   * With `expectedSha256`, the MCP's inspection of what is about to be sent must report that same hash.
   */
  presliced?: {bytes: Buffer; extension: string; slicerWarning?: string; plateCount?: number};
  /** The SHA-256 of the file the person saw previewed. Printing refuses (`preview-mismatch`) unless the inspected file has it. */
  expectedSha256?: string;
  /** Ask the MCP's inspect_print_file for its G-code preview of the sliced file. */
  preview?: boolean;
  /**
   * A question Counterpart asks before slicing, through the relay that carries the printer's own questions.
   * The print goes on only when the person picks `proceed`; any other choice, a decline or a timeout stops
   * before anything is sliced or sent (PrinterMcpError `print-choice`, detail = the choice or `declined`).
   * Asked only when printing: an estimate never asks.
   */
  ask?: PrintAsk;
}
/** A choice put to the person before a print (`PrintRunInput.ask`). */
export interface PrintAsk {message: string; title: string; choices: {value: string; title: string}[]; proceed: string}
/** How the printer will report this print, so its job can be recognised. */
export interface DispatchIdentity {
  /** The printer's task id, when the print tool returned a real one. */
  taskId?: string;
  /** The job name the printer reports: Bambu's subtask name, or the uploaded file name. */
  jobName?: string;
  /** The sliced file's name without its extension: a job the printer names after it can be adopted. */
  fileBase?: string;
}
// The printer server verifies the toolpaths. The companion transports only
// presentation fields bound to this estimate and never schedules a pause itself.
function smallDiagram(value:string) {
  const bytes=Buffer.from(value, 'base64');
  return bytes.length>=33 && bytes.subarray(0,8).toString('hex')==='89504e470d0a1a0a'
      && bytes.toString('ascii',12,16)==='IHDR' && bytes.readUInt32BE(16)<=640 && bytes.readUInt32BE(20)<=640;
}
const insertPlanSchema=z.object({
  version:z.literal(1),verified:z.literal(true),plate:z.number().int().positive(),
  title:z.string().trim().min(1).max(256),
  steps:z.array(z.object({layer:z.number().int().min(2).optional(),
    mapPng:z.string().max(65536).refine(smallDiagram).optional().catch(undefined),title:z.string().trim().min(1).max(512),
    detail:z.string().trim().min(1).max(131072)})).min(1).max(192)
});
type InsertPlan=z.infer<typeof insertPlanSchema>;

// Portable Counterpart markers, independent of the slicer or firmware. Only
// the printer service interprets the records and verifies the native stops.
function hasAssemblyGuide(bytes:Uint8Array) {
  const contents=Buffer.from(bytes.buffer,bytes.byteOffset,bytes.byteLength);
  return contents.includes('Metadata/counterpart_inserts.config') ||
    contents.includes('Metadata/counterpart_assembly.config') || contents.includes(';CP-INSERT-V1 ');
}
function verifiedAssembly(value:unknown,plate:number) {
  if (value===undefined) return undefined;
  const plan=insertPlanSchema.safeParse(value).data;
  if (!plan || plan.plate!==plate)
    throw new PrinterMcpError('slicer-error',undefined,"The hardware instructions are incomplete or for a different plate. Slice this plate again before printing.");
  return plan;
}
function stepsForComparison(plan:InsertPlan) {
  return JSON.stringify([plan.title,plan.steps.map(s=>[s.layer,s.title,s.detail])]);
}
const sliceRecipeSchema = z.object({sha256:z.string().regex(/^[a-f0-9]{64}$/), scope:z.enum(['local','session'])});
type SliceRecipe = z.infer<typeof sliceRecipeSchema>;
type ResolvedRecipe = {sliceRecipe?: SliceRecipe};

export interface PrintRunResult extends ResolvedRecipe {
  backend: PrinterHandoffConfig['backend'];
  dispatch?: DispatchIdentity;
  catalog: PrinterToolCatalog;
  stlPath: string;
  orientedStlPath: string;
  slicedPath: string;
  inspection?: {tool: string; result: unknown};
  /** Bambu Studio's warning on this slice, word for word (slice_stl's `slicer_result`); printing it needed the user's go. */
  slicerWarning?: string;
  /** Informational process evidence or limits from the printer MCP. */
  processNote?: string;
  insertPlan?: InsertPlan;
  print?: unknown;
  steps: PrintStep[];
}
export interface ProcessAndPrintInput {
  stlPath: string;
  extensionInches?: number;
  material?: string;
  selection?: PrinterSelection;
  signal?: AbortSignal;
}

/** Label evidence for the optional match argument of counterpart_filament_presets. */
export interface FilamentPresetMatch {
  material: string;
  finish?: string;
  vendor?: string;
  opacity?: FilamentOpacity;
  basePreset?: string;
}

/** `counterpart_propose_filaments` arguments (docs/protocols/mcp-contract.md). */
export interface FilamentProposalInput {
  /** Local product labels only. Let the MCP match them to live feeds for an unsliced proposal. */
  libraryLabels?: {material:string; colour:string; name?:string; vendor?:string; opacity?:string; finish?:string;
    source?:string; basePreset?:string; filamentId?:string; strandMm?:number}[];
  /** One unsliced model. A preference can be overridden. An explicit material or spool cannot. */
  single?: {preferredMaterial?: string; material?: string; feed?: 'ams' | 'external'; slot?: number};
  filaments: {index: number; name?: string; colour?: string; material?: string}[];
  painted?: {index: number; colour?: string; material?: string; prints?: boolean}[];
  chosen?: {index: number; slot: number; colour?: string; material?: string; filamentId?: string}[];
  sliced?: boolean;
  /** Local handoff only. The MCP gets a temporary path when it advertises sliced_project. */
  slicedProject?: {bytes: Buffer; plateIndex: number};
}

function fail(code: string): never { throw new PrinterMcpError(code); }

/** Bare, phone-safe failure code for a bundle manifest; never a message or path. */
export function sanitizedFailureReason(error: unknown): string {
  const code = (error as {code?: unknown})?.code;
  return typeof code === 'string' && /^[a-z0-9-]{1,64}$/.test(code) ? code : 'print-failed';
}

/** A print call succeeded even though recording its result failed. */
export class DispatchedPrintError extends PrinterMcpError {
  constructor(cause: unknown) { super(sanitizedFailureReason(cause), cause); }
}
function defined(args: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(args).filter(([, value]) => value !== undefined));
}
function filtered(session: PrinterSession, name: string, args: Record<string, unknown>): Record<string, unknown> {
  const tool: Tool = session.getTool(name);
  const clean = defined(args);
  const properties = (tool.inputSchema as {properties?: unknown}).properties;
  if (!properties || typeof properties !== 'object') return clean;
  const allowed = new Set(Object.keys(properties));
  return Object.fromEntries(Object.entries(clean).filter(([key]) => allowed.has(key)));
}
const DISPATCH_TOOLS = ['print_3mf', 'upload_gcode', 'process_and_print_stl'];
const plateReceipt = z.object({
  contract:z.literal('counterpart/1'), path:z.string(), objects:z.number().int(), filaments:z.number().int(),
  parts:z.array(z.object({name:z.string(), stl_path:z.string(), filament:z.number().int(), triangles:z.number().int().positive()})).max(64),
});
interface CallOptions {signal?: AbortSignal; beforeDispatch?: () => Promise<void>; elicitationContext?: ElicitationContext; failFast?: boolean; onProgress?: (progress: McpProgress) => void; largeResult?: boolean}
/** `list_3mf_plates` on this session's MCP: its plates, or `plates-unsupported` (Update) when it has no such tool. */
async function listPlates(session: PrinterSession, modelPath: string, backend: PrinterHandoffConfig['backend'], options: CallOptions = {}, thumbnails = false): Promise<McpModelPlates> {
  if (!session.hasTool('list_3mf_plates'))
    throw new PrinterMcpError('plates-unsupported', undefined, `Update ${packageLabel(backend)} in Settings → Printers to show this file’s plates.`);
  // With every plate's picture the answer can pass the usual result limit: it is a read, bounded by the forwarding one.
  const result = await call(session, 'list_3mf_plates', {three_mf_path: modelPath, include_thumbnails: thumbnails}, {...options, ...(thumbnails ? {largeResult: true} : {})});
  const plates = modelPlatesFrom(result.structuredContent);
  if (!plates) throw new PrinterMcpError('plates-unsupported', undefined, `Update ${packageLabel(backend)} in Settings → Printers to show this file’s plates.`);
  return plates;
}

async function call(session: PrinterSession, name: string, args: Record<string, unknown>, options: CallOptions = {}) {
  return session.call(name, filtered(session, name, args), {
    ...(options.signal ? {signal: options.signal} : {}),
    ...(DISPATCH_TOOLS.includes(name) ? {dispatchSensitive: true} : {}),
    ...(options.beforeDispatch ? {beforeDispatch: options.beforeDispatch} : {}),
    ...(options.elicitationContext ? {elicitationContext: options.elicitationContext} : {}),
    ...(options.failFast ? {failFast: true} : {}),
    ...(options.onProgress ? {onProgress: options.onProgress} : {}),
    ...(options.largeResult ? {largeResult: true} : {}),
  });
}
function absolutePath(result: Parameters<typeof toolResultText>[0]): string {
  const path = toolResultText(result).trim();
  if (!isAbsolute(path) || /[\0\r\n]/.test(path)) fail('invalid-output-path');
  return path;
}
function resultValue(result: Parameters<typeof toolResultText>[0]): unknown {
  if (result.isError) fail('tool-failed');
  if (result.structuredContent !== undefined) return result.structuredContent;
  try { return toolResultJson(result); } catch { return toolResultText(result); }
}

export interface PrinterHandoffRunnerOptions {
  relay?: ElicitationRelay;
  onStep?: (step: PrintStep) => void;
  onStderr?: (chunk: string) => void;
  /**
   * The destination's long-lived session. Without one, each operation opens its own MCP process and closes it when
   * it ends.
   */
  session?: PrinterSession;
}

/**
 * The identity the printer will report for a dispatched print: the
 * counterpart/1 `taskId`/`subtaskName` or `jobName` when the MCP returns them;
 * otherwise, for bambu-printer-mcp today, the uploaded file's name without
 * `.3mf` (its `subtask_name`); for G-code uploads, the file name sent.
 */
export function dispatchIdentity(printed: unknown, slicedPath: string): DispatchIdentity {
  const value = printed && typeof printed === 'object' ? printed as Record<string, unknown> : {};
  const text = (item: unknown) => typeof item === 'string' && item.trim() ? item.trim().slice(0, 256) : typeof item === 'number' && Number.isFinite(item) ? String(item) : undefined;
  const taskId = text(value.taskId);
  // bambu_network / bambu_native report the checked name they sent as printerJobName.
  const named = text(value.subtaskName) ?? text(value.jobName) ?? text(value.printerJobName);
  const remote = text(value.remoteProjectPath);
  const jobName = named ?? (remote ? basename(remote).replace(/\.3mf$/i, '') : slicedPath.toLowerCase().endsWith('.3mf') ? undefined : basename(slicedPath));
  const fileBase = basename(slicedPath).replace(/(\.gcode)?\.(3mf|gcode|bgcode)$/i, '');
  return {...(taskId && taskId !== '0' ? {taskId} : {}), ...(jobName ? {jobName} : {}), ...(fileBase ? {fileBase} : {})};
}

/**
 * The slicer a run uses. A 3MF already owns its per-part filaments and its process: the config's global defaults for
 * them apply only when the request names them, so they never collapse a designer's file.
 */
function runSlicer(configured: PrinterSlicer | undefined, requested: PrinterSlicer | undefined, threeMf: boolean): PrinterSlicer {
  const slicer: PrinterSlicer = {...configured, ...requested};
  if (threeMf) {
    for (const key of ['loadFilaments', 'customFilaments', 'filamentProfile', 'filamentColours', 'filamentNozzles', 'templateName', 'quality', 'strength', 'layerHeightMm', 'wallLoops', 'sparseInfillDensity', 'designMinimums', 'processIntent', 'enableSupport', 'supportType'] as const) {
      if (requested?.[key] === undefined) delete slicer[key];
    }
  }
  return slicer;
}

type BundleRunOptions = {print?: boolean; signal?: AbortSignal; slicer?: PrinterSlicer; onProgress?: PrintRunInput['onProgress']; beforePrint?: PrintRunInput['beforePrint']; ask?: PrintAsk;
    presliced?: PrintRunInput['presliced']; expectedSha256?: string; expectedSpools?: PrintRunInput['expectedSpools']};

class NoSavedSlice extends Error {}
type EstimateRequest = {stlPath: string; selection?: PrinterSelection; slicer?: PrinterSlicer; signal?: AbortSignal};
export class PrinterHandoffRunner {
  static readonly #runningBundles = new Set<string>();

  /** Only this companion's in-flight calls count. A persisted state cannot tell
   * us that a worker is still alive after an app restart. */
  static activeBundles(store: HandoffBundleStore): string[] {
    return [...this.#runningBundles].flatMap(key => {
      const id = basename(key);
      return store.directory(id) === key ? [id] : [];
    });
  }
  readonly #config: PrinterHandoffConfig;
  readonly #relay?: ElicitationRelay;
  readonly #onStep?: (step: PrintStep) => void;
  readonly #onStderr?: (chunk: string) => void;
  readonly #session?: PrinterSession;

  constructor(config: PrinterHandoffConfig, options: PrinterHandoffRunnerOptions = {}) {
    this.#config = printerHandoffConfigSchema.parse(structuredClone(config));
    this.#relay = options.relay;
    this.#onStep = options.onStep;
    this.#onStderr = options.onStderr;
    this.#session = options.session;
  }

  get backend(): PrinterHandoffConfig['backend'] { return this.#config.backend; }
  /** The shared session, when this runner has one. */
  get session(): PrinterSession | undefined { return this.#session; }

  async #use<T>(work: (session: PrinterSession, shared: boolean) => Promise<T>): Promise<T> {
    if (this.#session) {
      const release = this.#session.hold();
      try { return await work(this.#session, true); } finally { release(); }
    }
    const session = new PrinterSession('one-shot', this.#config, {relay: this.#relay, onStderr: this.#onStderr});
    try { return await work(session, false); } finally { await session.close(); }
  }

  /** Connecting refreshes an idle session's schema. No tool call or printer traffic. */
  async defaultSliceDiameter(signal?:AbortSignal):Promise<PrinterSelection['nozzleDiameterMm']> {
    return this.#use(async session=>{
      await session.connect({signal,failFast:true});
      return advertisedSliceDiameter(session);
    });
  }

  /**
   * Slices the model exactly as a print would, then reads the
   * time, grams and settings from the sliced file. Never prints.
   */
  async estimate(input: EstimateRequest) {
    return this.#estimate(input, false);
  }

  /** Ask the selected backend to resolve exactly the same profiles and inspect a
   * saved result. A missing capability or an empty cache never starts a slice. */
  async lookupEstimate(input: EstimateRequest) {
    try { return await this.#estimate(input, true); }
    catch (error) { if (error instanceof NoSavedSlice) return undefined; throw error; }
  }

  /** Resolve the backend's effective profiles, executable and post-processing.
   * No slicer launch, cache restore, file inspection or dispatch. Older services
   * do not advertise this operation and fall back to their existing lookup. */
  async resolveRecipe(input: EstimateRequest): Promise<SliceRecipe|undefined> {
    if (!isAbsolute(input.stlPath)) fail('invalid-stl-path');
    const result = await this.#use((session, shared) =>
      this.#run(session, shared, {...input,print:false,preview:true}, undefined, 'recipe'));
    return result.sliceRecipe;
  }

  async #estimate(input: EstimateRequest, lookupOnly:boolean): Promise<ResolvedRecipe & {estimate?: SliceEstimate; settings: SliceSettings; slicerWarning?: string; processNote?: string; insertPlan?: InsertPlan; engineeringNote?: string;
    /** The exact sliced file this estimate describes, to be printed as it is (`PrintRunInput.presliced`). */
    sliced: {bytes: Buffer; extension: string; sha256: string; slicerWarning?: string};
    /** The MCP's picture of that file's G-code (inspect_print_file `preview`), when it draws one. */
    preview?: SlicePreview;
    /** False when the installed MCP's inspect_print_file can't draw previews at all (an update would). */
    previewSupported: boolean}> {
    let sliced: Buffer | undefined, extension = '.3mf';
    let fromProject:((sha:string)=>string|undefined)|undefined;
    const run = lookupOnly ? (args: PrintRunInput) => {
      if (!isAbsolute(args.stlPath)) fail('invalid-stl-path');
      return this.#use((session, shared) => this.#run(session, shared, args, undefined, true));
    } : (args: PrintRunInput) => this.run(args);
    const {slicerWarning, processNote, insertPlan, inspection, sliceRecipe} = await run({stlPath: input.stlPath, print: false, preview: true, ...(input.selection ? {selection: input.selection} : {}), ...(input.slicer ? {slicer: input.slicer} : {}),
      ...(input.signal ? {signal: input.signal} : {}),
      // Read the output while the MCP is alive: a one-shot backend may delete it when it closes.
      persistOutput: async output => {
        sliced = await readFile(output.slicedPath);
        extension = extname(output.slicedPath) || '.3mf';
        fromProject=output.constructionNote;
        return output;
      }});
    if (!sliced) fail('invalid-output-path');
    const sha256 = createHash('sha256').update(sliced).digest('hex');
    const preview = slicePreview(inspection?.result, sha256);
    const previewSupported = (inspection as {previewAsked?: boolean} | undefined)?.previewAsked === true;
    // The MCP's reading of that exact file (inspect_print_file `sliced`).
    const {estimate, settings} = slicedFacts(inspection?.result);
    // The slicer knows about per-part overrides that cannot be recovered
    // from exported G-code. A pre-sliced file has only its own inspection.
    const plate={...this.#config.selection,...input.selection}.plateIndex??0;
    const engineeringNote=fromProject?.(sha256)??constructionNote(inspection?.result,sha256,plate);
    return {...(sliceRecipe ? {sliceRecipe} : {}),...(insertPlan ? {insertPlan} : {}),...(engineeringNote ? {engineeringNote} : {}),...(estimate ? {estimate} : {}), settings, ...(slicerWarning ? {slicerWarning} : {}), ...(processNote ? {processNote} : {}),
      sliced: {bytes: sliced, extension, sha256, ...(slicerWarning ? {slicerWarning} : {})}, ...(preview ? {preview} : {}), previewSupported};
  }

  /**
   * Whether this 3MF prints with the process it carries (a designer's project), as the MCP says: get_slice_settings'
   * `own_process`, asked with the slice arguments Print's own slice gets (`runSlicer`, then slice_stl's names), so
   * the MCP decides which of them replace or change the file's process. `unsupported` when this MCP can't answer (no
   * get_slice_settings, no own_process, or one of those arguments missing): an older MCP the person updates. A
   * failed call throws; nothing here reads an MCP's errors.
   */
  async ownProcess(input: {modelPath: string; selection?: PrinterSelection;
    slicer?: Pick<PrinterSlicer, 'enableSupport' | 'supportType' | 'processIntent' | 'quality' | 'strength' | 'layerHeightMm' | 'wallLoops' | 'sparseInfillDensity'>; signal?: AbortSignal}): Promise<boolean | 'unsupported'> {
    // Print's slicer for this file, with the design's settings as Print sends them (`input.slicer`).
    const slicer = runSlicer(this.#config.slicer, input.slicer, extname(input.modelPath).toLowerCase() === '.3mf');
    const selection: PrinterSelection = {...this.#config.selection, ...input.selection};
    // The config's own values, under the names slice_stl takes (as sliceArgs in run), passed through as they are.
    const sliceArgs: Record<string, unknown> = Object.fromEntries(Object.entries({slicer_type: slicer.type, bambu_model: selection.model,
      nozzle_diameter: selection.nozzleDiameterMm === undefined ? undefined : String(selection.nozzleDiameterMm),
      slicer_profile: slicer.profile, template_name: slicer.templateName, layer_height: slicer.layerHeightMm, wall_loops: slicer.wallLoops,
      sparse_infill_density: slicer.sparseInfillDensity, quality: slicer.quality, strength: slicer.strength,
      process_intent: slicer.processIntent,
      enable_support: slicer.enableSupport, support_type: slicer.supportType}).filter(([, value]) => value !== undefined));
    return this.#use(async (session, shared) => {
      const options = {...(input.signal ? {signal: input.signal} : {}), failFast: shared};
      await session.connect(options);
      if (!session.hasTool('get_slice_settings')) return 'unsupported';
      // An MCP that can't take one of them would answer for another slice than Print's.
      const properties = session.getTool('get_slice_settings').inputSchema.properties ?? {};
      if (Object.keys(sliceArgs).some(key => !['slicer_type', 'bambu_model', 'nozzle_diameter'].includes(key) && !Object.hasOwn(properties, key))) return 'unsupported';
      const reply = resultValue(await call(session, 'get_slice_settings', {source_path: input.modelPath, ...sliceArgs}, options));
      const own = reply && typeof reply === 'object' ? (reply as {own_process?: unknown}).own_process : undefined;
      return typeof own === 'boolean' ? own : 'unsupported';
    });
  }

  /**
   * A 3MF's plates as the MCP lists them before slicing (`list_3mf_plates`), with each plate's own picture. An MCP
   * without the tool is one to update: `plates-unsupported`, saying so. Counterpart reads no plate metadata itself.
   */
  async modelPlates(input: {modelPath: string; signal?: AbortSignal; thumbnails?: boolean}): Promise<McpModelPlates> {
    return this.#use(async (session, shared) => {
      const options = {...(input.signal ? {signal: input.signal} : {}), failFast: shared};
      await session.connect(options);
      return listPlates(session, input.modelPath, this.#config.backend, options, input.thumbnails !== false);
    });
  }

  /** Ask this destination to arrange independent projects. An older tool that
   * ignores layout would put the models on top of each other as one assembly. */
  async makePlate(input: {parts: {path:string; name:string; filament:number}[]; outPath:string; signal?:AbortSignal}): Promise<void> {
    return this.#use(async (session, shared) => {
      const options = {signal:input.signal, failFast:shared};
      await session.connect(options);
      const tool = 'counterpart_make_3mf';
      const properties = session.hasTool(tool) && session.getTool(tool).inputSchema.properties;
      if (!properties || !['parts','layout','out_path'].every(key => Object.hasOwn(properties, key)) || !session.hasTool('list_3mf_plates'))
        throw new PrinterMcpError('plates-unsupported', undefined, 'This printer cannot arrange projects on one plate.');
      const has3mf = input.parts.some(p => p.path.toLowerCase().endsWith('.3mf'));
      if (has3mf && !session.hasTool(PART_MESHES_TOOL))
        throw new PrinterMcpError('plates-unsupported', undefined, `Update ${packageLabel(this.#config.backend)} in Settings → Printers to arrange 3MF projects on one plate.`);
      const extractWork = has3mf ? await mkdtemp(join(tmpdir(), 'counterpart-plate-3mf-')) : undefined;
      try {
        const extractedBySource = new Map<string, string>();
        const parts: {stl_path: string; name: string; filament: number}[] = [];
        for (const [i, part] of input.parts.entries()) {
          let stlPath = part.path;
          if (part.path.toLowerCase().endsWith('.3mf')) {
            const cached = extractedBySource.get(part.path);
            if (cached) {
              stlPath = cached;
            } else {
              const outDir = join(extractWork!, `part-${i + 1}`);
              await mkdir(outDir, {recursive: true, mode: 0o700});
              const extractedResult = await call(session, PART_MESHES_TOOL, {three_mf_path: part.path, out_dir: outDir}, options);
              const read = modelPartsFrom(extractedResult.structuredContent, outDir);
              const extracted = read && await confinedParts(read.parts, read.folder, outDir);
              if (!read || !extracted || read.skipped.length > 0 || extracted.length === 0)
                throw new PrinterMcpError('plate-layout-invalid', undefined, `Couldn’t read printable geometry from ${part.name}. Check its 3MF file and try again.`);
              if (extracted.length > 1)
                throw new PrinterMcpError('plate-layout-invalid', undefined, `${part.name} has multiple parts. Print Together supports single-part 3MF and STL models.`);
              stlPath = extracted[0]!.stlPath;
              extractedBySource.set(part.path, stlPath);
            }
          }
          parts.push({stl_path: stlPath, name: part.name, filament: part.filament});
        }
        const result = await call(session, tool, {parts, layout:'plate', out_path:input.outPath}, options);
        const receipt = plateReceipt.safeParse(result.structuredContent);
        const count = Math.max(...parts.map(p => p.filament));
        const invalid = () => new PrinterMcpError('plate-layout-invalid', undefined, 'The arranged plate did not match all the selected projects and spool choices. Nothing was saved.');
        if (!receipt.success || receipt.data.path !== input.outPath || receipt.data.objects !== parts.length ||
            receipt.data.filaments !== count || receipt.data.parts.length !== parts.length ||
            receipt.data.parts.some((part, i) => part.name !== parts[i]!.name || part.stl_path !== parts[i]!.stl_path || part.filament !== parts[i]!.filament))
          throw invalid();
        const listed = arrangedParts(await listPlates(session, input.outPath, this.#config.backend, options), count);
        if (listed?.length !== parts.length ||
            listed.some((part,i) => part.name !== parts[i]!.name || part.filament !== parts[i]!.filament)) throw invalid();
      } finally {
        if (extractWork) await rm(extractWork, {recursive: true, force: true});
      }
    });
  }

  /**
   * #691: a 3MF's parts, one STL each, written by the MCP into a new folder it makes inside `outputDir`
   * (`counterpart_part_meshes`), with their names, plates, filaments and colours, and the names of any it skipped.
   * Undefined when the MCP doesn't offer it: the design is then drawn as today (its merged mesh, neutral). An answer
   * this version can't read fails `parts-unreadable`. Counterpart reads no 3MF geometry itself.
   */
  async modelParts(input: {modelPath: string; outputDir: string; signal?: AbortSignal}): Promise<{parts: McpModelPart[]; skipped: string[]; server: string} | undefined> {
    return this.#use(async (session, shared) => {
      const options = {...(input.signal ? {signal: input.signal} : {}), failFast: shared};
      const {server} = await session.connect(options);
      if (!session.hasTool(PART_MESHES_TOOL)) return undefined;
      const result = await call(session, PART_MESHES_TOOL, {three_mf_path: input.modelPath, out_dir: input.outputDir}, options);
      // The MCP resolves macOS /var -> /private/var and /tmp -> /private/tmp. Accept only that same
      // canonical directory as a second spelling. confinedParts still verifies each file against the caller's root.
      const read = modelPartsFrom(result.structuredContent, input.outputDir)
        ?? modelPartsFrom(result.structuredContent, await realpath(input.outputDir).catch(()=>input.outputDir));
      // Every mesh really inside the folder the MCP made in outputDir: a symlink never reaches the project (#874 P2-3).
      const parts = read && await confinedParts(read.parts, read.folder, input.outputDir);
      if (!read || !parts) throw new PrinterMcpError('parts-unreadable', undefined, `Update ${packageLabel(this.#config.backend)} in Settings → Printers to show this design's parts in their colours.`);
      return {parts, skipped: read.skipped, server: server.version};
    });
  }

  /** Cheap feature discovery before converting a scan or retrying a missing
   * display option. A failed connection still throws and can be retried. */
  async previewCapabilities(signal?:AbortSignal) {
    return this.#use(async (session,shared)=>{
      await session.connect({...(signal?{signal}:{}),failFast:shared});
      const props=session.hasTool('cad_view')?session.getTool('cad_view').inputSchema.properties??{}:{};
      return {support:Object.hasOwn(props,'capture_frame'),components:Object.hasOwn(props,'component_poses'),
        assembly:Object.hasOwn(props,'assembly_preview')};
    });
  }

  /** A measured display window in the capture frame. Null is an
   * affirmative "no support". Undefined means the server has no reader. */
  async captureSupport(input: {modelPath:string; metersPerUnit:number; upAxis:string; signal?:AbortSignal}) {
    return this.#use(async (session,shared) => {
      const options={...(input.signal ? {signal:input.signal} : {}),failFast:shared};
      await session.connect(options);
      if(!session.hasTool('cad_view') || !Object.hasOwn(session.getTool('cad_view').inputSchema.properties ?? {},'capture_frame'))return;
      const result=await session.display.withFiles([input.modelPath],(_dir,[model])=>
        call(session,'cad_view',{model,views:['perspective'],
          capture_frame:{meters_per_unit:input.metersPerUnit,up_axis:input.upAxis},timeout_ms:45000},options));
      const n=z.number().finite(),vec=z.tuple([n,n,n]);
      const parsed=z.object({capture_support:z.object({normal:vec,above_mm:n,boundary:z.array(vec).length(16)}).nullable()})
        .safeParse(result.structuredContent);
      if(!parsed.success)return;
      const plane=parsed.data.capture_support;
      if(plane && (Math.abs(Math.hypot(...plane.normal)-1)>.00001 || plane.normal[2]<.9 ||
        plane.boundary.some(([x,y])=>Math.abs(Math.hypot(x,y)-1)>.00001)))return;
      return plane;
    });
  }

  /** Local, read-only reconstruction of an older use STEP. No slicing,
   * model generation, design execution or printer commands. A pre-upgrade
   * MCP may have cad_view without the assembly option. */
  async assemblyDisplay(input: {stepPath:string; modelPath:string; signal?:AbortSignal}) {
    return this.#use(async (session,shared) => {
      const options = {...(input.signal ? {signal:input.signal} : {}),failFast:shared};
      await session.connect(options);
      if (!session.hasTool('cad_view') || !Object.hasOwn(session.getTool('cad_view').inputSchema.properties ?? {},'assembly_preview')) return;
      return session.display.withFiles([input.stepPath,input.modelPath],async (directory,[model,compare])=>{
        const result=await call(session,'cad_view',{model,compare,assembly_preview:true,
          views:['perspective'],output_dir:directory,timeout_ms:90000},options);
        return this.#displayReceipt(result.structuredContent,directory);
      });
    });
  }

  /** Identify every connected piece in one old STL, or apply the
   * installation transforms provided by a locate pass. */
  async componentDisplay(input:{modelPath:string;poses?:{rotationDeg:number[];translationMm:number[]}[];signal?:AbortSignal}) {
    return this.#use(async(session,shared)=>{
      const options={...(input.signal?{signal:input.signal}:{}),failFast:shared};
      await session.connect(options);
      if(!session.hasTool('cad_view') || !Object.hasOwn(session.getTool('cad_view').inputSchema.properties??{},'component_poses'))return;
      const moves=input.poses?.map(({translationMm,rotationDeg})=>({translationMm,rotationDeg}))??[];
      return session.display.withFiles([input.modelPath],async (directory,[model])=>{
        const result=await call(session,'cad_view',{model,component_poses:moves,
          views:['perspective'],...(moves.length?{output_dir:directory}:{}),timeout_ms:60000},options);
        const data=result.structuredContent;
        const point=z.tuple([z.number().finite(),z.number().finite(),z.number().finite()]);
        const overflow=z.object({source_sha256:z.string().regex(/^[a-f0-9]{64}$/),components:z.array(z.unknown()).length(0),
          component_limit:z.number().int().positive(),component_count:z.number().int().positive()}).safeParse(data);
        if(!moves.length && overflow.success && overflow.data.component_count>overflow.data.component_limit)
          return {source:overflow.data.source_sha256,parts:[],exceedsLimit:true as const,display:undefined};
        const parsed=z.object({source_sha256:z.string().regex(/^[a-f0-9]{64}$/),components:z.array(z.object({
          index:z.number().int().min(0),faces:z.number().int().positive(),bounds_mm:z.tuple([point,point])})).min(1).max(32)}).safeParse(data);
        if(!parsed.success || parsed.data.components.some((piece,i)=>piece.index!==i))return;
        return {source:parsed.data.source_sha256,parts:parsed.data.components,
          display:moves.length?await this.#displayReceipt(data,directory):undefined};
      });
    });
  }

  async #displayReceipt(data:unknown,outputDir:string){
    const receipt = z.object({use_stl:z.string(), use_stl_sha256:z.string().regex(/^[a-f0-9]{64}$/),
      use_subjects:z.array(z.unknown()).max(128),use_groups:z.array(z.unknown()).max(256)}).safeParse(data);
    if (!receipt.success) return;
    const {use_stl:mesh,use_stl_sha256:sha256} = receipt.data;
    const root = await realpath(outputDir), sub = basename(dirname(mesh));
    if (!/^view-[a-z0-9_-]+$/i.test(sub) || !isAbsolute(mesh) ||
        ![root,outputDir].some(path => mesh === join(path,sub,'use.stl')) ||
        await realpath(mesh) !== join(root,sub,'use.stl')) return;
    const st = await lstat(mesh);
    if (!st.isFile() || st.size < 134 || st.size > 64*1024*1024) return;
    const bytes = await readFile(mesh);
    if (bytes.length !== st.size || createHash('sha256').update(bytes).digest('hex') !== sha256) return;
    return {bytes,sha256,groups:receipt.data.use_groups,subjects:receipt.data.use_subjects};
  }

  /** Connects and lists the server's tools without calling one (a one-shot session then disconnects). */
  async discover(signal?: AbortSignal): Promise<PrinterToolCatalog> {
    return this.#use(session => session.connect(signal ? {signal} : {}));
  }

  /** Inventory, spool checks and dispatch must all use the same destination. */
  #filamentArgs(session: PrinterSession, name: 'get_printer_filaments' | 'counterpart_propose_filaments', input?: FilamentProposalInput) {
    const unavailable = name === 'get_printer_filaments' ? 'filament-inventory-unavailable' : 'filament-proposal-unavailable';
    if (!session.hasTool(name)) fail(unavailable);
    const args = {...defined(routeArgs(this.#config)), ...input};
    const advertised = session.getTool(name).inputSchema.properties ?? {};
    // filtered() must never discard a destination override or a choice on an older server.
    if (Object.keys(args).some(key => !Object.hasOwn(advertised, key))) fail(unavailable);
    const selection = this.#config.selection;
    const perTool = input && !input.sliced && (input.single !== undefined || input.filaments.length > 0) &&
      Object.hasOwn(advertised, 'per_filament_nozzles') && session.hasTool('slice_stl') &&
      Object.hasOwn(session.getTool('slice_stl').inputSchema.properties ?? {}, 'filament_nozzles');
    return {...args, ...(perTool ? {per_filament_nozzles:true} : {}), bambu_model: selection?.model,
      nozzle_diameter: selection?.nozzleDiameterMm === undefined ? undefined : String(selection.nozzleDiameterMm)};
  }

  /** Read the printer's live material inventory without starting or uploading a print. */
  async filaments(signal?: AbortSignal): Promise<unknown> {
    return this.#use(async (session, shared) => {
      await session.connect({...(signal ? {signal} : {}), failFast: shared});
      const args = this.#filamentArgs(session, 'get_printer_filaments');
      return resultValue(await call(session, 'get_printer_filaments', args, {...(signal ? {signal} : {}), failFast: shared}));
    });
  }

  /** Engine result indexes the supplied library. This stays local to the
   * printer service and never adds a catalog to the model's prompt. */
  async feedCompatibility(compatibility: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    return this.#use(async (session, shared) => {
      await session.connect({...(signal ? {signal} : {}), failFast:shared});
      if (!session.hasTool('cad_materials') || !Object.hasOwn(session.getTool('cad_materials').inputSchema.properties ?? {}, 'compatibility'))
        return undefined;
      return resultValue(await call(session, 'cad_materials', {compatibility}, {...(signal ? {signal} : {}), failFast:shared, largeResult:true}));
    });
  }

  /** Offline design query only. Never sends printer credentials, tool routes or live print commands. */
  async materialLab(lab: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    return this.#use(async (session, shared) => {
      await session.connect({...(signal ? {signal} : {}), failFast: shared});
      if (!session.hasTool('cad_materials') || !Object.hasOwn(session.getTool('cad_materials').inputSchema.properties ?? {}, 'lab'))
        fail('filament-presets-unavailable');
      return resultValue(await call(session, 'cad_materials', {lab}, {...(signal ? {signal} : {}), failFast:shared, largeResult:lab.action === 'model'}));
    });
  }

  /** Read installed slicer system and user filament presets with editable defaults (`counterpart_filament_presets`). */
  async filamentPresets(input: {material?: string; query?: string; match?: FilamentPresetMatch} = {}, signal?: AbortSignal): Promise<unknown> {
    return this.#use(async (session, shared) => {
      await session.connect({...(signal ? {signal} : {}), failFast: shared});
      if (!session.hasTool('counterpart_filament_presets')) fail('filament-presets-unavailable');
      const matchSupported = Object.hasOwn(session.getTool('counterpart_filament_presets').inputSchema.properties ?? {}, 'match');
      const selection = this.#config.selection;
      const args = {
        ...defined(routeArgs(this.#config)),
        bambu_model: selection?.model,
        nozzle_diameter: selection?.nozzleDiameterMm === undefined ? undefined : String(selection.nozzleDiameterMm),
        ...(input.material ? {material: input.material} : {}),
        ...(input.query ? {query: input.query} : {}),
        ...(input.match && matchSupported ? {match: input.match} : {}),
      };
      const result = resultValue(await call(session, 'counterpart_filament_presets', args, {...(signal ? {signal} : {}), failFast: shared}));
      // Local metadata distinguishes an explicit no-match (both fields optional) from a legacy catalog.
      return input.match && result && typeof result === 'object' && !Array.isArray(result)
        ? {...result, matchSupported} : result;
    });
  }

  /** Declare a non-RFID AMS or external slot on the printer (`set_ams_slot`). */
  async setAmsSlot(input: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    return this.#use(async (session, shared) => {
      await session.connect({...(signal ? {signal} : {}), failFast: shared});
      if (!session.hasTool('set_ams_slot')) fail('slot-declare-unsupported');
      const selection = this.#config.selection;
      const args = {
        ...defined(routeArgs(this.#config)),
        bambu_model: selection?.model,
        ...input,
      };
      return resultValue(await call(session, 'set_ams_slot', args, {...(signal ? {signal} : {}), failFast: shared}));
    });
  }

  /**
   * The MCP's per-part spool proposal (`counterpart_propose_filaments`): which loaded spool prints each of the
   * model's colours, with the MCP's own words for each spool and part; with `chosen`, the person's spools checked
   * against what is loaded now and the full mapping. An MCP without the tool fails `filament-proposal-unavailable`.
   */
  async proposeFilaments(input: FilamentProposalInput, signal?: AbortSignal): Promise<unknown> {
    return this.#use(async (session, shared) => {
      await session.connect({...(signal ? {signal} : {}), failFast: shared});
      const {slicedProject, libraryLabels, ...wire} = input;
      const name = 'counterpart_propose_filaments';
      const args = this.#filamentArgs(session, name, wire);
      // This hint may be omitted on older servers. A destination, a chosen spool
      // and the actual slicing profile must still pass the strict capability checks.
      const hints = !wire.sliced && !slicedProject && libraryLabels?.length &&
        Object.hasOwn(session.getTool(name).inputSchema.properties ?? {}, 'library_labels')
        ? {library_labels:libraryLabels} : {};
      const propose = async (fields: Record<string, unknown>) =>
        resultValue(await call(session, name, fields, {...(signal ? {signal} : {}), failFast: shared}));
      if (!slicedProject || !wire.sliced || !Object.hasOwn(session.getTool(name).inputSchema.properties ?? {}, 'sliced_project'))
        return propose({...args,...hints});
      signal?.throwIfAborted();
      const work = await mkdtemp(join(tmpdir(), 'counterpart-plate-'));
      try {
        const path = join(work, 'model.3mf');
        await writeFile(path, slicedProject.bytes, {mode: 0o600, signal});
        signal?.throwIfAborted();
        return await propose({...args, sliced_project: {three_mf_path: path, plate_index: slicedProject.plateIndex}});
      } finally {
        await rm(work, {recursive: true, force: true});
      }
    });
  }

  private async inspect(session: PrinterSession, slicedPath: string, selection: PrinterSelection, options: CallOptions, preview: boolean, print3mf?: boolean) {
    const schema = session.hasTool('inspect_print_file') ? session.getTool('inspect_print_file').inputSchema : undefined;
    // When the MCP declares a G-code-only route (capabilities.print3mf === false) and its
    // inspect_print_file schema requires a model key this printer does not have, use confirm_temperatures.
    const gcode = slicedPath.toLowerCase().endsWith('.gcode') && session.hasTool('confirm_temperatures');
    const schemaNeedsModel = Boolean(schema?.required?.some(key => key.endsWith('_model')) && !selection.model);
    if (schema && !(gcode && print3mf === false && schemaNeedsModel)) {
      const takesPreview = preview && Object.hasOwn(schema.properties ?? {}, 'include_preview');
      const result = await call(session, 'inspect_print_file', {
        ...(takesPreview ? {include_preview: true} : {}),
        file_path: slicedPath,
        bambu_model: selection.model,
        plate_index: selection.plateIndex ?? 0,
        nozzle_diameters: selection.nozzleDiameterMm === undefined ? undefined : [selection.nozzleDiameterMm],
        bed_type: selection.bedType,
      }, options);
      return {tool: 'inspect_print_file', result: toolResultJson(result), previewAsked: takesPreview};
    }
    if (gcode) {
      const result = await call(session, 'confirm_temperatures', {gcode_path: slicedPath}, options);
      return {tool: 'confirm_temperatures', result: toolResultJson(result)};
    }
    return undefined;
  }

  /**
   * Asks the user, through the relay that carries the printer's own questions, whether to print
   * despite Bambu Studio's warning. The question is Studio's words; only an explicit yes goes on,
   * and a decline, a timeout or an abort stops before the printer is asked anything.
   */
  async #slicerGo(warning: string, context: ElicitationContext, signal?: AbortSignal): Promise<void> {
    const declined = () => new PrinterMcpError('slicer-warning-declined', undefined, warning);
    const relay = this.#relay;
    if (!relay) throw declined();
    if (signal?.aborted) fail('cancelled');
    // The relay announces a question synchronously as it is asked: the first announcement is this one.
    let id: string | undefined;
    const stop = relay.subscribe(pending => { id ??= pending.id; });
    let answer: Promise<ElicitResult>;
    try {
      answer = relay.request({method: 'elicitation/create', params: {mode: 'form', message: warning, requestedSchema: {
        type: 'object', required: ['confirmed'],
        properties: {confirmed: {type: 'boolean', title: 'Print anyway', default: false}},
      }}}, context);
    } finally { stop(); }
    const abort = () => { if (id) relay.respond(id, {action: 'cancel'}); };
    signal?.addEventListener('abort', abort, {once: true});
    try {
      const result = await answer;
      if (signal?.aborted) fail('cancelled');
      if (result.action !== 'accept' || result.content?.confirmed !== true) throw declined();
    } finally { signal?.removeEventListener('abort', abort); }
  }

  /** Puts `ask` to the person; returns only when they pick `ask.proceed`. */
  async #choose(ask: PrintAsk, context: ElicitationContext, signal?: AbortSignal): Promise<void> {
    const stopped = (choice: string) => new PrinterMcpError('print-choice', undefined, choice);
    const relay = this.#relay;
    if (!relay) throw stopped('declined');
    if (signal?.aborted) fail('cancelled');
    let id: string | undefined;
    const stop = relay.subscribe(pending => { id ??= pending.id; });
    let answer: Promise<ElicitResult>;
    try {
      answer = relay.request({method: 'elicitation/create', params: {mode: 'form', message: ask.message, requestedSchema: {
        type: 'object', required: ['choice'],
        properties: {choice: {type: 'string', title: ask.title, oneOf: ask.choices.map(choice => ({const: choice.value, title: choice.title}))}},
      }}}, context);
    } finally { stop(); }
    const abort = () => { if (id) relay.respond(id, {action: 'cancel'}); };
    signal?.addEventListener('abort', abort, {once: true});
    try {
      const result = await answer;
      if (signal?.aborted) fail('cancelled');
      const choice = result.action === 'accept' && typeof result.content?.choice === 'string' ? result.content.choice : 'declined';
      if (choice !== ask.proceed) throw stopped(choice);
    } finally { signal?.removeEventListener('abort', abort); }
  }

  /**
   * Runs one handoff: slice -> inspect -> print, using the tool
   * sequence of the configured backend. Print confirmations are elicited by
   * the server during the print call and answered through the relay.
   */
  async run(input: PrintRunInput): Promise<PrintRunResult> {
    if (!isAbsolute(input.stlPath)) fail('invalid-stl-path');
    return this.#use((session, shared) => this.#run(session, shared, input));
  }

  async #run(session: PrinterSession, shared: boolean, input: PrintRunInput, accepted: undefined, lookupOnly:'recipe'): Promise<ResolvedRecipe>;
  async #run(session: PrinterSession, shared: boolean, input: PrintRunInput, accepted?: () => void, lookupOnly?:boolean): Promise<PrintRunResult>;
  async #run(session: PrinterSession, shared: boolean, input: PrintRunInput, accepted?: () => void, lookupOnly:boolean|'recipe'=false): Promise<PrintRunResult|ResolvedRecipe> {
    const selection: PrinterSelection = {...this.#config.selection, ...input.selection};
    // A bundle round trip drops undefined values. Keep the job's explicit route exclusive
    // even if the printer config still has the other kind of mapping from a previous print.
    if (input.selection?.amsSlots && !input.selection.amsMapping) delete selection.amsMapping;
    if (input.selection?.amsMapping && !input.selection.amsSlots) delete selection.amsSlots;
    const threeMf = extname(input.stlPath).toLowerCase() === '.3mf';
    const slicer = runSlicer(this.#config.slicer, input.slicer, threeMf);
    // A chosen spool's profile (load_filaments) replaces the configured filament alias: MCPs refuse the two when they differ.
    if (input.slicer?.loadFilaments && input.slicer.filamentProfile === undefined) delete slicer.filamentProfile;
    const printOptions: PrinterPrintOptions = {...this.#config.print, ...input.printOptions};
    const steps: PrintStep[] = [];
    const step = (name: PrintStep) => { steps.push(name); this.#onStep?.(name); };
    const tag: ElicitationContext = input.bundleId === undefined ? {} : {bundleId: input.bundleId};
    // A one-shot session is this run's alone, so every question it causes is this
    // run's. On a shared session only a mutex holder may tag questions: slicing
    // without a known model may ask for it, so it holds the mutex then.
    const signal = input.signal;
    // Counterpart's own question comes first: nothing is sliced or sent until the person picks the print.
    if (input.ask && input.print !== false) await this.#choose(input.ask, tag, signal);
    const local: CallOptions = {signal, ...(shared ? (selection.model ? {} : {elicitationContext: tag}) : {elicitationContext: tag})};
    const progress = async (phase: PrintPhase, estimate?: SliceEstimate) => { await input.onProgress?.({phase, ...(estimate ? {estimate} : {})}); };
    const mcpProgress = (phase: PrintPhase) => (mcp: McpProgress) => { void input.onProgress?.({phase, mcp})?.catch(() => undefined); };
    await progress('connecting');
    const catalog = await session.connect(signal ? {signal} : {});
    step('discover');
    const info = await readPrinterInfo(session, {configuredOnly: true, ...(signal ? {signal} : {})}).catch(() => undefined);
    if (statusOnlyPrinter(info)) {
      throw new PrinterMcpError('printer-status-only', undefined, STATUS_ONLY_MESSAGE);
    }
    // The file's plates as the MCP lists them (list_3mf_plates): the chosen one must be there, and whether it is
    // already sliced decides what may still change.
    const plate = threeMf ? (await listPlates(session, input.stlPath, this.#config.backend, local)).plates.find(item => item.index === (selection.plateIndex ?? 0)) : undefined;
    if (threeMf && !plate) throw new PrinterMcpError('invalid-plate', undefined, 'Choose a plate contained in this model.');
    const sourceModel=threeMf?await readFile(input.stlPath):undefined;
    const modelSha256=sourceModel?createHash('sha256').update(sourceModel).digest('hex'):undefined;
    const guideRequired=sourceModel!==undefined&&hasAssemblyGuide(sourceModel);
    const alreadySliced = plate?.sliced === true;
    if (lookupOnly==='recipe' && (alreadySliced || !session.hasTool('slice_stl') ||
        !Object.hasOwn(session.getTool('slice_stl').inputSchema.properties ?? {}, 'recipe_only'))) return {};
    if (lookupOnly===true && !alreadySliced && !Object.hasOwn(session.getTool('slice_stl').inputSchema.properties ?? {}, 'cache_only'))
      throw new NoSavedSlice();
    if (alreadySliced && slicer.pauseAtLayers?.length)
      throw new PrinterMcpError('published-sliced-settings', undefined, 'This file is already sliced, so its layer pauses are the ones it was sliced with. Share the designer’s editable 3MF to add a pause.');
    if (alreadySliced && ((slicer.repetitions ?? 1) !== 1 || ['quality', 'strength', 'layerHeightMm', 'wallLoops', 'sparseInfillDensity', 'designMinimums', 'processIntent', 'enableSupport', 'supportType', 'loadFilaments', 'customFilaments', 'filamentProfile', 'filamentColours', 'filamentNozzles', 'templateName'].some(key => Object.hasOwn(input.slicer ?? {}, key))))
      throw new PrinterMcpError('published-sliced-settings', undefined, 'This file is already sliced. Share the designer’s editable 3MF to change its slicing settings or copies.');
    if (slicer.filamentNozzles && (alreadySliced || !Object.hasOwn(session.getTool('slice_stl').inputSchema.properties ?? {}, 'filament_nozzles')))
      fail('filament-selection-unsupported');
    if (slicer.customFilaments && (alreadySliced || !Object.hasOwn(session.getTool('slice_stl').inputSchema.properties ?? {}, 'custom_filaments')))
      fail('filament-selection-unsupported');
    if (slicer.filamentColours) {
      const sliceProperties = session.getTool('slice_stl').inputSchema.properties ?? {};
      if (!Object.hasOwn(sliceProperties, 'filament_colours') || !Object.hasOwn(sliceProperties, 'load_filaments'))
        fail('filament-selection-unsupported');
      if (input.print !== false) {
        const printProperties = session.getTool('print_3mf').inputSchema.properties ?? {};
        if (!Object.hasOwn(printProperties, 'ams_slots') || !Object.hasOwn(printProperties, 'use_ams'))
          fail('filament-selection-unsupported');
      }
    }
    // What this MCP's slice can apply (supports, copies, orient): the MCP says, the app never knows slicers. An MCP
    // without it (older than bambu-printer-mcp 1.1.58 / mcp-3d-printer-server 1.2.32) gets none of them.
    const slicing = info?.capabilities.slicing;
    // A chosen quality or strength the MCP can't apply is refused, never silently printed at preset values.
    {
      const sliceProperties = session.getTool('slice_stl').inputSchema.properties ?? {};
      if ((slicer.quality !== undefined && slicer.quality !== 'standard' && !Object.hasOwn(sliceProperties, 'quality'))
          || (slicer.strength !== undefined && slicer.strength !== 'standard' && !Object.hasOwn(sliceProperties, 'strength'))
          || (slicer.layerHeightMm !== undefined && !Object.hasOwn(sliceProperties, 'layer_height'))
          || (slicer.wallLoops !== undefined && !Object.hasOwn(sliceProperties, 'wall_loops'))
          || (slicer.designMinimums !== undefined && !Object.hasOwn(sliceProperties, 'design_minimums'))
          || (slicer.sparseInfillDensity !== undefined && !Object.hasOwn(sliceProperties, 'sparse_infill_density'))
          || (slicer.processIntent !== undefined && !Object.hasOwn(sliceProperties, 'process_intent'))
          || (slicer.pauseAtLayers?.length && !Object.hasOwn(sliceProperties, 'pause_at_layers'))
          // Supports and copies only where the MCP says its slice applies them (capabilities.slicing).
          || ((slicer.enableSupport !== undefined || slicer.supportType !== undefined) && !slicing?.supports)
          || (slicer.enableSupport !== undefined && !Object.hasOwn(sliceProperties, 'enable_support'))
          || (slicer.supportType !== undefined && !Object.hasOwn(sliceProperties, 'support_type'))
              || (slicer.repetitions !== undefined && slicer.repetitions > 1 && (!Object.hasOwn(sliceProperties, 'repetitions') || !slicing?.copies))) fail('print-settings-unsupported');
    }
    // Every slice_stl argument but the model's path.
    const sliceArgs = {
      ...(input.preview === true && !alreadySliced && Object.hasOwn(session.getTool('slice_stl').inputSchema.properties ?? {}, 'include_insert_diagrams')
        ? {include_insert_diagrams: true} : {}),
      slice_plate: threeMf ? (selection.plateIndex ?? 0) + 1 : undefined,
      // The printer's configured model, as the person set it; the MCP decides what its slicer does with it.
      bambu_model: selection.model,
      nozzle_diameter: selection.nozzleDiameterMm === undefined ? undefined : String(selection.nozzleDiameterMm),
      bed_type: selection.bedType,
      nozzle_type: selection.nozzleType,
      slicer_type: slicer.type,
      slicer_profile: slicer.profile,
      filament_profile: slicer.filamentProfile,
      load_filaments: slicer.loadFilaments,
      custom_filaments: slicer.customFilaments,
      filament_colours: slicer.filamentColours,
      filament_nozzles: slicer.filamentNozzles,
      template_name: slicer.templateName,
      // Standard sends nothing: the preset decides, on MCPs with or without quality and strength.
      quality: slicer.quality === 'standard' ? undefined : slicer.quality,
      strength: slicer.strength === 'standard' ? undefined : slicer.strength,
      layer_height: slicer.layerHeightMm,
      wall_loops: slicer.wallLoops,
      design_minimums: slicer.designMinimums,
      sparse_infill_density: slicer.sparseInfillDensity,
      process_intent: slicer.processIntent,
      enable_support: slicer.enableSupport,
      support_type: slicer.supportType,
      pause_at_layers: slicer.pauseAtLayers?.length ? slicer.pauseAtLayers : undefined,
      // Sent whenever it is set and the tool takes it, 1 included: a request for one copy overrides a configured 3.
      repetitions: slicer.repetitions !== undefined && (slicer.repetitions > 1 || Object.hasOwn(session.getTool('slice_stl').inputSchema.properties ?? {}, 'repetitions'))
        ? slicer.repetitions : undefined,
      use_printer_filaments: false,
      arrange: !threeMf || (slicer.repetitions ?? 1) > 1,
      ensure_on_bed: !threeMf,
      // An STL is oriented by the slicer where the MCP says it can (capabilities.slicing.orient); a 3MF keeps its placement.
      orient: threeMf ? false : slicing?.orient ? true : undefined,
    };
    // The file the person was shown is printed as it is: it is never sliced again (see expectedSha256 below).
    // Slicing the same model the same way again is the MCP's to reuse (its slice cache), not Counterpart's.
    const reused = input.presliced && !alreadySliced ? input.presliced : undefined;
    // Counterpart is a bridge: the model goes to the slicer as it is, and the slicer orients it.
    let orientedStlPath = input.stlPath;
    if (threeMf && !alreadySliced && !Object.hasOwn(session.getTool('slice_stl').inputSchema.properties ?? {}, 'slice_plate'))
      throw new PrinterMcpError('plate-selection-unsupported', undefined, 'Update your printer service to slice the selected 3MF plate.');
    if (!alreadySliced && !reused) await progress('slicing');
    const sliced = alreadySliced || reused ? undefined : await call(session, 'slice_stl', {
      stl_path: orientedStlPath,
      ...(lookupOnly==='recipe' ? {recipe_only:true} : lookupOnly ? {cache_only:true} : {}),
      ...sliceArgs,
    }, {...local, onProgress: mcpProgress('slicing')});
    const receipt=sliced?.structuredContent as {slice_recipe?:unknown; recipe_only?:unknown; cache_miss?:unknown}|undefined;
    const sliceRecipe=sliceRecipeSchema.safeParse(receipt?.slice_recipe).data;
    if (lookupOnly==='recipe') {
      if (receipt?.recipe_only!==true || !sliceRecipe)
        throw new PrinterMcpError('slicer-error',undefined,'Could not verify the saved slice against the current slicer settings. Try checking again.');
      return {sliceRecipe};
    }
    if (lookupOnly && receipt?.cache_miss === true)
      throw new NoSavedSlice();
    if (sliced) step('slice_stl');
    // The slicer's own verdict on this slice (absent from an MCP that returns only the path): an error is
    // never printed, and a warning is printed only on the user's explicit go, as in Studio.
    // An MCP that passes the slicer's result.json but not its verdict could hide a slicer warning: Update.
    if (sliced && lacksSlicerReport(sliced.structuredContent))
      throw new PrinterMcpError('slicer-report-unavailable', undefined, `Update ${packageLabel(this.#config.backend)} in Settings → Printers to print from Counterpart.`);
    const report = reused ? undefined : slicerReport(sliced?.structuredContent);
    if (report?.failed) throw new PrinterMcpError('slicer-error', undefined, refusalMessage(report));
    let slicedPath = sliced ? absolutePath(sliced) : input.stlPath;
    if (reused) {
      // Named as a fresh slice of this input would be: the printer's job is named after the file.
      slicedPath = join(dirname(input.stlPath), `${basename(input.stlPath, extname(input.stlPath))}_sliced${reused.extension}`);
      await writeFile(slicedPath, reused.bytes, {mode: 0o600});
    }
    // Process observations inform the preview without adding a print approval.
    const plateNumber=(selection.plateIndex??0)+1;
    const freshPlan=verifiedAssembly((sliced?.structuredContent as {insert_plan?:unknown}|undefined)?.insert_plan,plateNumber);
    const note=(sliced?.structuredContent as {process_plan?: {note?: unknown}} | undefined)?.process_plan?.note;
    const processNote = [report?.advice, typeof note === 'string' ? note.trim() : undefined]
      .filter(Boolean).join(' ').slice(0, 1000);
    let slicerWarning = reused ? reused.slicerWarning : report?.message ?? report?.slicerMessage?.slice(0, 2000);
    await progress('inspecting');
    const inspection = await this.inspect(session, slicedPath, selection, local, input.preview === true, info?.capabilities.print3mf);
    const inspectedPlan=verifiedAssembly((inspection?.result as {insert_plan?:unknown}|undefined)?.insert_plan,plateNumber);
    const needsGuide=guideRequired || freshPlan!==undefined || Boolean(reused && hasAssemblyGuide(reused.bytes));
    if (needsGuide && !inspectedPlan)
      throw new PrinterMcpError('slicer-error',undefined,"This assembly needs hardware instructions. Update the printer service and reslice the original project so the verified steps travel with this plate.");
    if (freshPlan && inspectedPlan && stepsForComparison(freshPlan)!==stepsForComparison(inspectedPlan))
      throw new PrinterMcpError('slicer-error',undefined,"The checked file has different assembly instructions. Reslice the original project before printing.");
    const insertPlan=inspectedPlan&&freshPlan?.steps.some(s=>s.mapPng)&&!inspectedPlan.steps.some(s=>s.mapPng)?freshPlan:inspectedPlan;
    // Exact-artifact manufacturing report from inspect_print_file or confirm_temperatures covers reused/pre-sliced & G-code-only files too.
    type MfgReportShape = {verdict?: string; summary?: string; findings?: {severity?: string; detail?: string; action?: string}[]};
    const inspectedMfg =
      (inspection?.result as {inspection?: {manufacturing_report?: MfgReportShape}} | undefined)?.inspection?.manufacturing_report
      ?? (inspection?.result as {manufacturing_report?: MfgReportShape} | undefined)?.manufacturing_report;
    if (inspectedMfg?.verdict === 'refused') {
      throw new PrinterMcpError('slicer-error', undefined, inspectedMfg.summary || 'This sliced file has an unprintable floating extrusion.');
    }
    if (inspectedMfg?.verdict === 'review_required') {
      const reviewItems = (inspectedMfg.findings ?? []).filter(f => f.severity === 'review_required' && f.detail);
      const missingLines = reviewItems.length
        ? reviewItems
            .filter(f => !slicerWarning || !slicerWarning.includes(f.detail!))
            .map(f => f.action ? `${f.detail} ${f.action}` : f.detail!)
        : (inspectedMfg.summary && (!slicerWarning || !slicerWarning.includes(inspectedMfg.summary)) ? [inspectedMfg.summary] : []);
      if (missingLines.length) {
        slicerWarning = slicerWarning ? `${slicerWarning}\n${missingLines.join('\n')}` : missingLines.join('\n');
      }
    }
    // The MCP's reading of the exact file (inspect_print_file `sliced`): its plates, estimate and settings.
    const facts = slicedFacts(inspection?.result);
    // Either reading of a second plate counts: the file's plates or the ones the slicer says it sliced.
    const plateCount = Math.max(facts.plateCount ?? 0, report?.plateCount ?? 0, reused?.plateCount ?? 0) || undefined;
    // Copies in this flow mean copies in one print. The MCP dispatches one selected plate,
    // so never present one plate's estimate or dispatch as fulfilling a multi-plate request.
    // Without a plate count from the MCP (one from before `sliced`/`slicer_report`), copies can't be checked: Update.
    if ((slicer.repetitions ?? 1) > 1 && plateCount === undefined)
      throw new PrinterMcpError('print-settings-unsupported', undefined, `Update ${packageLabel(this.#config.backend)} in Settings → Printers to print copies from Counterpart.`);
    if ((slicer.repetitions ?? 1) > 1 && plateCount && plateCount > 1) {
      throw new PrinterMcpError('copies-multiple-plates', undefined,
        `The slicer placed ${slicer.repetitions} copies on ${plateCount} plates, requiring ${plateCount} separate prints. Choose fewer copies for this print.`);
    }
    const estimate = facts.estimate;
    if (input.expectedSha256 !== undefined) {
      // What was previewed is what prints: the MCP's own hash of the exact file about to be sent.
      const sent = (inspection?.result as {artifact?: {sha256?: string}} | undefined)?.artifact?.sha256;
      if (inspection?.tool !== 'inspect_print_file' || sent !== input.expectedSha256)
        throw new PrinterMcpError('preview-mismatch', undefined, 'What would print is not the file you were shown. Open Print again to see it before printing.');
    }
    if (alreadySliced) {
      const receipt = inspection?.result as {artifact?: {sha256?: string}; selection?: {plate_index?: number; bambu_model?: string}; inspection?: unknown} | undefined;
      if (inspection?.tool !== 'inspect_print_file' || receipt?.artifact?.sha256 !== modelSha256 || receipt?.selection?.plate_index !== (selection.plateIndex ?? 0) || receipt?.selection?.bambu_model !== selection.model)
        throw new PrinterMcpError('published-inspection-required', undefined, 'This sliced file needs a compatible printer and a current printer service that can check it.');
    }
    if (inspection) step('inspect');
    if (input.persistOutput) ({slicedPath, orientedStlPath} = await input.persistOutput({slicedPath, orientedStlPath,
      ...(sliced?.structuredContent ? {constructionNote:(sha:string)=>constructionNote(sliced.structuredContent,sha,selection.plateIndex??0)} : {})}));
    // The file the printer is sent is the saved copy: it too must be the one previewed.
    if (input.expectedSha256 !== undefined && createHash('sha256').update(await readFile(slicedPath)).digest('hex') !== input.expectedSha256)
      throw new PrinterMcpError('preview-mismatch', undefined, 'What would print is not the file you were shown. Open Print again to see it before printing.');
    await progress('slice-ready', estimate);
    const common = {backend: this.#config.backend, catalog, stlPath: input.stlPath, orientedStlPath, slicedPath, inspection, steps,
      ...(sliceRecipe?{sliceRecipe}:{}),
      ...(insertPlan ? {insertPlan} : {}), ...(processNote ? {processNote} : {}), ...(slicerWarning ? {slicerWarning} : {})};
    if (input.print === false) return common;
    if (slicerWarning) await this.#slicerGo(slicerWarning, tag, signal);

    await progress('checking-printer');
    // No bed check. Bambu's own bed levelling finds a full plate; the MCP's own confirmation is relayed as it asks.
    const printContext: ElicitationContext = tag;

    // The printer MCP owns its route and the printer's errors: Print never clears one itself.
    await progress('requesting-print');
    let printed: unknown;
    // How a sliced file is sent is the MCP's to say (counterpart_printer_info print3mf / gcode), never the package's.
    if (!info) throw new PrinterMcpError('print-unavailable', undefined, `Update ${packageLabel(this.#config.backend)} in Settings → Printers to print from Counterpart.`);
    if (slicedPath.toLowerCase().endsWith('.3mf')) {
      if (!info.capabilities.print3mf) fail('expected-sliced-gcode');
      // The file is already sliced. Send the inspection form when available.
      // Some servers advertise both forms but reject them together.
      const diameter = selection.nozzleDiameterMm;
      const nozzle = diameter === undefined ? {}
        : Object.hasOwn(session.getTool('print_3mf').inputSchema.properties ?? {}, 'nozzle_diameters')
          ? {nozzle_diameters: [diameter]}
          : {nozzle_diameter: String(diameter)};
      const result = await call(session, 'print_3mf', {
        three_mf_path: slicedPath,
        bambu_model: selection.model,
        bed_type: selection.bedType,
        nozzle_type: selection.nozzleType,
        ...nozzle,
        plate_index: selection.plateIndex ?? 0,
        use_ams: selection.useAms,
        ams_slots: selection.amsSlots,
        ams_mapping: selection.amsMapping,
        ...(Object.hasOwn(session.getTool('print_3mf').inputSchema.properties ?? {}, 'expected_spools')
          ? {expected_spools: input.expectedSpools} : {}),
        auto_match_ams: selection.autoMatchAms,
        bed_leveling: printOptions.bedLeveling,
        flow_calibration: printOptions.flowCalibration,
        vibration_calibration: printOptions.vibrationCalibration,
        layer_inspect: printOptions.layerInspect,
        timelapse: printOptions.timelapse,
      }, {signal, beforeDispatch: input.beforePrint, elicitationContext: printContext, onProgress: mcpProgress('requesting-print')});
      accepted?.();
      printed = resultValue(result);
    } else {
      if (!info.capabilities.gcode) fail('expected-sliced-3mf');
      const result = await call(session, 'upload_gcode', {
        gcode_path: slicedPath,
        print: true,
        filename: basename(slicedPath),
        material: selection.material,
        type: selection.printerType,
        host: selection.host,
        port: selection.port,
      }, {signal, beforeDispatch: input.beforePrint, elicitationContext: printContext, onProgress: mcpProgress('requesting-print')});
      accepted?.();
      printed = resultValue(result);
    }
    step('print');
    await progress('accepted').catch(() => undefined); // Telemetry cannot erase an accepted dispatch.
    return {...common, print: printed, dispatch: dispatchIdentity(printed, slicedPath)};
  }

  /**
   * Runs a stored handoff bundle and records the sliced output back into it.
   * The bundle backend must match this runner's configured backend.
   */
  async runBundle(store: HandoffBundleStore, id: string, options: BundleRunOptions = {}) {
    // Two phone/desktop requests can reach different runners in this companion
    // before either writes "uncertain". Check and claim before the first await.
    const key = store.directory(id);
    if (PrinterHandoffRunner.#runningBundles.has(key)) fail('dispatch-uncertain');
    PrinterHandoffRunner.#runningBundles.add(key);
    try { return await this.#runBundle(store, id, options); }
    finally { PrinterHandoffRunner.#runningBundles.delete(key); }
  }

  async #runBundle(store: HandoffBundleStore, id: string, options: BundleRunOptions) {
    const manifest = await store.read(id);
    if (manifest.backend !== this.#config.backend) fail('backend-mismatch');
    if (manifest.status === 'uncertain') fail('dispatch-uncertain');
    if (manifest.status === 'printed') fail('already-printed');
    // Slice in a throwaway per-run directory: backends write outputs beside
    // the input STL, and a re-slice must never overwrite a manifest-owned
    // artifact before the new one is recorded.
    const workDirectory = await mkdtemp(join(tmpdir(), 'printer-handoff-run-'));
    let dispatched = false;
    try {
      const inputStl = join(workDirectory, basename(store.stlPath(manifest)));
      await copyFile(store.stlPath(manifest), inputStl);
      // Keep the on-disk "uncertain" marker until the write below succeeds.
      // Once the tool has replied, parsing or reporting progress can still throw.
      const result = await this.#use((session, shared) => this.#run(session, shared, {stlPath: inputStl, selection: manifest.selection, slicer: options.slicer, print: options.print, signal: options.signal, bundleId: id, onProgress: options.onProgress,
        ...(options.ask ? {ask: options.ask} : {}),
        ...(options.expectedSpools ? {expectedSpools: options.expectedSpools} : {}),
        ...(options.presliced ? {presliced: options.presliced} : {}), ...(options.expectedSha256 !== undefined ? {expectedSha256: options.expectedSha256} : {}),
        persistOutput: async output => {
          // MCP backends may delete scratch files on close. Save both artifacts
          // before dispatch, and give the printer the durable bundle path.
          let saved = await store.recordArtifact(id, 'sliced', basename(output.slicedPath), await readFile(output.slicedPath));
          if (output.orientedStlPath !== inputStl) {
            saved = await store.recordArtifact(id, 'oriented', basename(output.orientedStlPath), await readFile(output.orientedStlPath));
          }
          return {slicedPath: join(store.directory(id), saved.artifacts.sliced!.file),
            orientedStlPath: saved.artifacts.oriented ? join(store.directory(id), saved.artifacts.oriented.file) : store.stlPath(saved)};
        },
        // The caller's last check runs first: if it refuses, nothing was dispatched and the bundle is not uncertain.
        beforePrint: async () => { await options.beforePrint?.(); await store.setStatus(id, 'uncertain', 'dispatch-uncertain'); },
      }, () => { dispatched = true; }));
      const updated = await store.setStatus(id, dispatched ? 'printed' : 'sliced');
      // Report persisted bundle paths, not the throwaway run directory.
      const persisted: PrintRunResult = {
        ...result,
        stlPath: store.stlPath(updated),
        orientedStlPath: updated.artifacts.oriented
          ? join(store.directory(id), updated.artifacts.oriented.file)
          : store.stlPath(updated),
        slicedPath: join(store.directory(id), updated.artifacts.sliced!.file),
      };
      return {manifest: updated, result: persisted};
    } catch (error) {
      await store.setStatus(id, dispatched ? 'printed' : sanitizedFailureReason(error) === 'dispatch-uncertain' ? 'uncertain' : 'failed', sanitizedFailureReason(error)).catch(() => undefined);
      throw dispatched ? new DispatchedPrintError(error) : error;
    } finally {
      await rm(workDirectory, {recursive: true, force: true}).catch(() => undefined);
    }
  }

  /** mcp-3D-printer-server's one-call extend-and-print pipeline. */
  async processAndPrint(input: ProcessAndPrintInput): Promise<{catalog: PrinterToolCatalog; result: unknown}> {
    if (this.#config.backend !== 'mcp-3d-printer-server') fail('unsupported-backend');
    if (!isAbsolute(input.stlPath)) fail('invalid-stl-path');
    const selection: PrinterSelection = {...this.#config.selection, ...input.selection};
    return this.#use(async session => {
      const catalog = await session.connect(input.signal ? {signal: input.signal} : {});
      this.#onStep?.('discover');
      const result = await call(session, 'process_and_print_stl', {
        stl_path: input.stlPath,
        extension_inches: input.extensionInches,
        material: input.material ?? selection.material,
        type: selection.printerType,
        host: selection.host,
        port: selection.port,
      }, {signal: input.signal, elicitationContext: {}});
      this.#onStep?.('print');
      return {catalog, result: resultValue(result)};
    });
  }
}
