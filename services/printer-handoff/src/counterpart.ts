import {basename} from 'node:path';
import type {Tool} from '@modelcontextprotocol/sdk/types.js';
import {z} from 'zod';
import type {PrinterBackend, PrinterHandoffConfig, PrinterSelection} from './config.js';
import {PrinterMcpError, toolResultJson, type PrinterMcpClient, type PrinterToolCatalog} from './mcp-client.js';
import type {PrinterSession, SessionCallOptions} from './session.js';

/**
 * The consumer side of the `counterpart/1` tool contract that both printer MCPs add. The contract is required: an
 * install without it says "Update <MCP>". Results are validated here; unknown extra fields from a newer MCP are
 * dropped.
 */

const promptName = z.string().regex(/^[a-zA-Z0-9_.-]{1,128}$/);
const printerKinds = ['bambu', 'octoprint', 'klipper', 'prusa', 'duet', 'repetier', 'creality'] as const;
export const counterpartPrinterInfoSchema = z.object({
  contract: z.literal('counterpart/1'),
  /** Configuration alone is usable now, but the next refresh should ask again for live capabilities. */
  live: z.boolean().optional().catch(undefined),
  /** Only pass workers require these names. A missing declaration must leave monitoring available. */
  designPrompts: z.object({
    design: promptName, slicing: promptName, cad: promptName.optional(), pass:promptName.optional(),
    onDemandTool: z.literal('design_guidance'),
    onDemand: z.array(z.object({name: promptName, when: z.string().trim().min(1).max(512)})).max(64),
  }).optional().catch(undefined),
  server: z.object({name: z.string().max(128), version: z.string().max(64)}),
  printer: z.object({
    kind: z.enum(printerKinds), model: z.string().max(64).optional(), serial: z.string().max(64).optional(),
    host: z.string().max(255), name: z.string().max(120).optional(),
    /**
     * The model with its maker, as the MCP names it ("Bambu Lab P1S"), shown as given (#766). Optional: an install
     * without it, or one this version can't read, loses only this field, never the printer info.
     * Spaces around it are dropped, and a name of only spaces counts as none.
     */
    displayName: z.string().trim().min(1).max(120).optional().catch(undefined),
  }),
  capabilities: z.object({
    progress: z.boolean(), layers: z.boolean(),
    camera: z.enum(['bambu-tcp', 'rtsp', 'http-snapshot', 'none']),
    cameraStream: z.boolean().optional(),
    filaments: z.enum(['ams', 'single', 'none']),
    pause: z.boolean(), resume: z.boolean(), cancel: z.boolean(), print3mf: z.boolean(), gcode: z.boolean(),
    /** What slice_stl can apply with the MCP's slicer for this printer: the app never knows slicers. */
    slicing: z.object({supports: z.boolean(), copies: z.boolean(), orient: z.boolean()}).optional(),
    /** `counterpart_diagnostics` is there: the MCP hands over its own redacted bundle for Export Diagnostics (#799). */
    diagnostics: z.boolean().optional().catch(undefined),
    /**
     * #691, #858: `counterpart_part_meshes` is there, and the same release takes each part's colour (`project_3mf()`'s
     * `add_part(color=…)`, `counterpart_make_3mf` `parts[].color`) and refuses a slice short of loaded filaments with
     * `needs-more-filaments`. Optional: an older MCP leaves it out.
     */
    partMeshes: z.boolean().optional().catch(undefined),
    plateLayout: z.boolean().optional().catch(undefined),
    plateFilamentLimit: z.number().int().min(1).max(64).optional().catch(undefined),
    filamentPresets: z.boolean().optional().catch(undefined),
    customFilaments: z.boolean().optional().catch(undefined),
  }),
});
export type CounterpartPrinterInfo = z.infer<typeof counterpartPrinterInfoSchema>;

// The design worker gets an allow-list of facts only. Routing, serials,
// profile paths and printer messages stay on the companion.
const inventoryText = z.string().trim().min(1).max(96).regex(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+$/u);
const numberId = z.number().int().min(0).max(4095);
const dimension = z.number().positive().max(10_000);
const designFacts = z.object({
  contract:z.literal('counterpart/1'), model:inventoryText.optional(),
  inventory:z.enum(['unknown','partial','reported']), observedAt:z.iso.datetime({offset:true}).optional(),
  volumeMm:z.tuple([dimension,dimension,dimension]).optional(),
  maxC:z.object({nozzle:numberId, bed:numberId, chamber:numberId}).optional(),
  slicing:z.object({mixedNozzleDiameters:z.boolean(), sameFlowRequired:z.boolean().optional(), mixedAmsAndExternal:z.boolean().optional()}).optional(),
  profileTools:z.object({model:inventoryText.optional(),nozzleDiametersMm:z.array(dimension.max(10)).min(1).max(64),
    singleExtruderMultiMaterial:z.boolean().optional()}).optional(),
  nozzleReport:z.object({toolIndex:numberId,diameterMm:dimension.max(10).optional(),mmu:z.boolean().optional()}).optional(),
  amsSlots:numberId.optional(), externalHolders:numberId.optional(),
  tools:z.array(z.object({id:numberId, diameterMm:dimension.max(10), type:inventoryText.optional(), flow:inventoryText.optional(),
    dock:numberId.optional(), slot:numberId.optional()})).max(64).optional(),
  loaded:z.array(z.object({slot:numberId, feed:inventoryText, label:inventoryText.optional(), name:inventoryText.optional(),
    filamentId:z.string().regex(/^[A-Za-z0-9_-]{1,32}$/).optional().catch(undefined),
    nameSource:z.enum(['rfid','manual']).optional().catch(undefined),
    profileSource:z.literal('rfid').optional().catch(undefined),
    spoolTag:z.string().regex(/^(?:spool-[a-f0-9]{32}|chip-(?:[a-f0-9]{2}){4,16})$/).optional().catch(undefined),
    material:inventoryText.optional(), colour:z.string().regex(/^#[a-fA-F0-9]{6}([a-fA-F0-9]{2})?$/).optional(),
    opacity:z.enum(['opaque','translucent','clear']).optional()})).max(64).optional(),
});
export type DesignFacts = Omit<z.infer<typeof designFacts>, 'contract'> & {configuredNozzleMm?:number; configuredNozzleType?:string};

export const printStateSchema = z.enum(['idle', 'preparing', 'printing', 'paused', 'finished', 'failed', 'cancelled', 'offline', 'busy']);
export type PrintState = z.infer<typeof printStateSchema>;

const savedId = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
const sha256Hex = z.string().regex(/^[0-9a-f]{64}$/i);
const mm = z.number().finite();
/** `progress.physical.assessment`: one saved frame the MCP asks the client's vision worker to judge (counterpart/1). */
export const physicalAssessmentSchema = z.object({
  required: z.boolean(),
  frameId: savedId,
  referenceFrameIds: z.array(savedId).max(16).catch([]),
  layer: z.number().int().nonnegative(),
  expectedHeightMm: mm.optional().catch(undefined),
  /** The exact slice's deposition footprint at that layer: [minX, minY, maxX, maxY] in the printer's bed coordinates. */
  expectedFootprintMm: z.tuple([mm, mm, mm, mm]),
});
export type PhysicalAssessment = z.infer<typeof physicalAssessmentSchema>;
/**
 * `progress.physical`. `status` stays a string so a status this version doesn't know is carried, not fatal;
 * Counterpart acts only on `suspect_no_extrusion` (a clearly empty expected footprint after printing was attempted).
 */
export const physicalEvidenceSchema = z.object({
  status: z.string().max(64),
  evidence: z.array(z.string().max(64)).max(16).catch([]),
  assessment: physicalAssessmentSchema.optional().catch(undefined),
});
export type PhysicalEvidence = z.infer<typeof physicalEvidenceSchema>;
const temp =z.object({actual: z.number().finite(), target: z.number().finite()});
export const counterpartPrintProgressSchema = z.object({
  contract: z.literal('counterpart/1'),
  observedAt: z.iso.datetime({offset: true}),
  state: printStateSchema,
  job: z.object({
    name: z.string().max(256), id: z.string().max(128).optional(),
    progress: z.number().min(0).max(100).optional(), elapsedSec: z.number().nonnegative().optional(),
    remainingSec: z.number().nonnegative().optional(), layer: z.number().int().nonnegative().optional(),
    totalLayers: z.number().int().nonnegative().optional(), stage: z.string().max(120).optional(),
  }).optional(),
  temps: z.object({nozzle: temp.optional(), bed: temp.optional(), chamber: z.number().finite().optional()}).optional(),
  activeFilament: z.object({slot: z.string().max(32).optional(), material: z.string().max(64).optional(),
    label: z.string().trim().min(1).max(64).optional().catch(undefined),
    name: z.string().trim().min(1).max(128).regex(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+$/u).optional().catch(undefined),
    nameSource: z.enum(['rfid', 'manual']).optional().catch(undefined),
    color: z.string().regex(/^#[0-9A-Fa-f]{6}$/).optional()})
    .transform(({name, nameSource, ...filament}) => name && nameSource ? {...filament, name, nameSource} : filament).optional(),
  // Optional route guidance must never invalidate a report or become a print problem.
  printAdvisory: z.object({
    code: z.string().trim().min(1).max(128), message: z.string().trim().min(1).max(2000),
  }).optional().catch(undefined),
  problems: z.array(z.object({
    code: z.string().max(64), severity: z.enum(['fatal', 'error', 'warning', 'info']),
    message: z.string().max(500), url: z.url().optional(),
  })).max(32),
  /**
   * Physical evidence, kept apart from the firmware's state (#630): the MCP's verdict from saved camera frames and
   * the client's visual observations, and the frame it wants a client vision worker to look at next. Lenient: an
   * MCP that sends something this version can't read loses only this field, never the report.
   */
  physical: physicalEvidenceSchema.optional().catch(undefined),
});
export type CounterpartPrintProgress = z.infer<typeof counterpartPrintProgressSchema>;

/** A printer report: `counterpart_print_progress` without its contract tag. */
export type PrintReport = Omit<CounterpartPrintProgress, 'contract'> & {source: 'counterpart'};

function argsFor(tool: Tool, args: Record<string, unknown>): Record<string, unknown> {
  const properties = (tool.inputSchema as {properties?: unknown}).properties;
  const allowed = properties && typeof properties === 'object' ? new Set(Object.keys(properties)) : undefined;
  return Object.fromEntries(Object.entries(args).filter(([key, value]) => value !== undefined && (!allowed || allowed.has(key))));
}

/** The configured route overrides each tool accepts (the MCP's own env supplies the rest). */
export function routeArgs(config: PrinterHandoffConfig, selection: PrinterSelection | undefined = config.selection): Record<string, unknown> {
  return config.backend === 'bambu-printer-mcp' ? {} : {host: selection?.host, type: selection?.printerType, port: selection?.port};
}

/** One printer report through the destination's session (`counterpart_print_progress`); an MCP without it must be updated. */
export async function readPrintReport(session: PrinterSession, options: SessionCallOptions = {}): Promise<PrintReport> {
  await session.connect({...(options.signal ? {signal: options.signal} : {}), ...(options.failFast ? {failFast: true} : {})});
  const call = {...(options.signal ? {signal: options.signal} : {}), ...(options.failFast ? {failFast: true} : {}), timeoutMs: options.timeoutMs ?? 15000};
  if (!session.hasTool('counterpart_print_progress')) throw new PrinterMcpError('progress-unavailable', undefined, `Update ${packageLabel(session.backend)} in Settings → Printers to see its prints.`);
  const result = await session.call('counterpart_print_progress', argsFor(session.getTool('counterpart_print_progress'), routeArgs(session.config)), call);
  const parsed = counterpartPrintProgressSchema.safeParse(toolResultJson(result));
  if (!parsed.success) throw new PrinterMcpError('invalid-progress');
  const {contract: _contract, ...report} = parsed.data;
  return {...report, source: 'counterpart'};
}

/** One saved camera frame of a print record, as `counterpart_print_record` describes it. */
const recordFrameSchema = z.object({
  id: savedId, role: z.string().max(32).optional(), layer: z.number().int().nonnegative(), status: z.string().max(32),
  sha256: sha256Hex.optional(), imageContentIndex: z.number().int().positive().optional(),
});
const printRecordSchema = z.object({
  contract: z.literal('counterpart/1'),
  status: z.literal('recorded'),
  record: z.object({id: savedId, dispatch: z.object({sha256: sha256Hex}), frames: z.array(z.looseObject({})).max(64)}),
});
export type PrintRecordFrame = z.infer<typeof recordFrameSchema> & {jpeg?: Buffer};
/** The saved frames a client vision worker judges, bound to the exact job and artifact they belong to. */
export interface PrintRecordFrames {jobId: string; artifactSha256: string; frames: PrintRecordFrame[]}

/**
 * `counterpart_print_record` with `frame_format: "images"` for up to four saved frames of the printer's latest job
 * (#630). Reads the MCP's disk only: no printer contact. Undefined when the install lacks the tool, has no record,
 * or the frames aren't part of its latest job (the request belonged to an earlier one).
 */
export async function readPrintRecordFrames(session: PrinterSession, frameIds: string[], options: SessionCallOptions = {}): Promise<PrintRecordFrames | undefined> {
  if (!frameIds.length) return undefined;
  await session.connect({...(options.signal ? {signal: options.signal} : {}), failFast: true});
  if (!session.hasTool('counterpart_print_record')) return undefined;
  let result;
  try {
    result = await session.call('counterpart_print_record', argsFor(session.getTool('counterpart_print_record'),
      {...routeArgs(session.config), frame_format: 'images', frame_ids: frameIds.slice(0, 4)}), {timeoutMs: 20000, largeResult: true, ...options});
  } catch (error) {
    // A frame that isn't in the latest job is the MCP saying the request is stale: nothing to judge.
    if (error instanceof PrinterMcpError && error.code === 'tool-failed') return undefined;
    throw error;
  }
  const parsed = printRecordSchema.safeParse(toolResultJson(result));
  if (!parsed.success) return undefined;
  const content = (result.content ?? []) as {type: string; data?: string; mimeType?: string}[];
  const frames: PrintRecordFrame[] = [];
  for (const raw of parsed.data.record.frames) {
    const frame = recordFrameSchema.safeParse(raw);
    if (!frame.success || !frameIds.includes(frame.data.id)) continue;
    const block = frame.data.imageContentIndex !== undefined ? content[frame.data.imageContentIndex] : undefined;
    const jpeg = block?.type === 'image' && block.mimeType === 'image/jpeg' && typeof block.data === 'string' ? Buffer.from(block.data, 'base64') : undefined;
    frames.push({...frame.data, ...(jpeg?.length ? {jpeg} : {})});
  }
  return {jobId: parsed.data.record.id, artifactSha256: parsed.data.record.dispatch.sha256, frames};
}

/** A client's visual observation of one saved frame, in `counterpart_print_assess`'s words. */
export interface PrintAssessment {
  jobId: string; artifactSha256: string; frameId: string; imageSha256: string;
  visibility: 'clear' | 'dark' | 'occluded' | 'out_of_view' | 'unknown';
  footprintVisible: boolean;
  deposition: 'absent' | 'present' | 'unknown';
  attempted: boolean;
  reference?: {frameId: string; visibility: PrintAssessment['visibility']; empty: boolean};
}

/**
 * `counterpart_print_assess`: saves the observation against the exact job, artifact and image hashes (local evidence
 * in the MCP; no printer contact). Resolves to the MCP's physical verdict after it, when it says one.
 */
export async function submitPrintAssessment(session: PrinterSession, assessment: PrintAssessment, options: SessionCallOptions = {}): Promise<PhysicalEvidence | undefined> {
  await session.connect({...(options.signal ? {signal: options.signal} : {}), failFast: true});
  if (!session.hasTool('counterpart_print_assess')) return undefined;
  const result = await session.call('counterpart_print_assess', argsFor(session.getTool('counterpart_print_assess'), {
    ...routeArgs(session.config),
    job_id: assessment.jobId, artifact_sha256: assessment.artifactSha256, frame_id: assessment.frameId, image_sha256: assessment.imageSha256,
    visibility: assessment.visibility, footprint_visible: assessment.footprintVisible, deposition: assessment.deposition, attempted: assessment.attempted,
    ...(assessment.reference ? {reference_frame_id: assessment.reference.frameId, reference_visibility: assessment.reference.visibility,
      reference_empty: assessment.reference.empty} : {}),
  }), {timeoutMs: 20000, largeResult: true, ...options});
  const physical = physicalEvidenceSchema.safeParse((toolResultJson(result) as {physical?: unknown}).physical);
  return physical.success ? physical.data : undefined;
}

/** Diagnostics, slicing and design need installed capabilities even when a printer is unreachable (#815). */
function printerInfoArgs(tool: Tool, config: PrinterHandoffConfig, configuredOnly = false): Record<string, unknown> {
  const offline = configuredOnly && Object.hasOwn(tool.inputSchema.properties ?? {}, 'configured_only');
  return argsFor(tool, {...routeArgs(config), ...(offline ? {configured_only: true} : {})});
}

/** `counterpart_printer_info`, when the install has it; undefined otherwise or when its result is invalid. */
export async function readPrinterInfo(session: PrinterSession, {configuredOnly, ...options}: SessionCallOptions & {configuredOnly?: boolean} = {}): Promise<CounterpartPrinterInfo | undefined> {
  if (!session.hasTool('counterpart_printer_info')) return undefined;
  const tool = session.getTool('counterpart_printer_info');
  const result = await session.call('counterpart_printer_info', printerInfoArgs(tool, session.config, configuredOnly), {timeoutMs: 15000, ...options});
  const parsed = counterpartPrinterInfoSchema.safeParse(toolResultJson(result));
  return parsed.success ? parsed.data : undefined;
}

/** A worker can queue behind scan conversion or another design. Only the
 * non-observed part of an old snapshot survives the wait. */
export function currentDesignFacts(facts:DesignFacts, now = Date.now()):DesignFacts {
  const {model, volumeMm, maxC, slicing, configuredNozzleMm, configuredNozzleType, profileTools, inventory, observedAt} = facts;
  const age = observedAt ? now - Date.parse(observedAt) : Infinity;
  if (age>=0 && age<=30_000) {
    if(inventory!=='unknown') return facts;
    if(facts.nozzleReport) return {model,volumeMm,maxC,slicing,configuredNozzleMm,configuredNozzleType,inventory,observedAt,
      profileTools,nozzleReport:facts.nozzleReport};
  }
  return {model, volumeMm, maxC, slicing, configuredNozzleMm, configuredNozzleType, ...(profileTools?{profileTools}:{}), inventory:'unknown'};
}

/** One bounded read on the selected worker's connection, independent of print preflight.
 * Off-line, keep the configured model and limits. Never bring a previous pass's spools forward. */
export async function readDesignFacts(client:Pick<PrinterMcpClient, 'hasTool' | 'getTool' | 'callTool'>,
    config:PrinterHandoffConfig, info:CounterpartPrinterInfo, signal?:AbortSignal):Promise<DesignFacts> {
  const target = inventoryText.safeParse(info.printer.model ?? info.printer.displayName ?? config.selection?.model);
  const fallback:DesignFacts = {inventory:'unknown', ...(target.success ? {model:target.data} : {}),
    ...(config.selection?.nozzleDiameterMm ? {configuredNozzleMm:config.selection.nozzleDiameterMm} : {}),
    ...(config.selection?.nozzleType ? {configuredNozzleType:config.selection.nozzleType} : {})};
  const name = 'counterpart_design_context';
  if (!client.hasTool(name) || statusOnlyPrinter(info)) return fallback;
  const tool = client.getTool(name);
  const parse = (reply: unknown): DesignFacts | undefined => {
    const parsed = designFacts.safeParse(toolResultJson(reply as Parameters<typeof toolResultJson>[0]));
    if (!parsed.success) return undefined;
    const {contract:_, observedAt, inventory, model, volumeMm, maxC, slicing, profileTools, ...reported} = parsed.data;
    if (model && info.printer.model && model.toLowerCase() !== info.printer.model.toLowerCase()) return undefined;
    const configured = {...fallback, ...(model ? {model} : {}), ...(profileTools ? {profileTools}:{}), volumeMm, maxC, slicing};
    return currentDesignFacts({...configured, inventory, observedAt, ...reported});
  };
  try {
    const reply = await client.callTool(name, argsFor(tool, routeArgs(config)), {timeoutMs:3500, ...(signal ? {signal} : {})});
    return parse(reply) ?? fallback;
  } catch (error) {
    if (signal?.aborted) throw error;
    if (Object.hasOwn(tool.inputSchema.properties ?? {}, 'configured_only')) {
      try {
        const offline = await client.callTool(name, argsFor(tool, {...routeArgs(config), configured_only: true}), {timeoutMs:2000, ...(signal ? {signal} : {})});
        return parse(offline) ?? fallback;
      } catch (offlineError) {
        if (signal?.aborted) throw offlineError;
      }
    }
    return fallback;
  }
}

/** One offline lookup on the worker’s existing MCP connection supplies the prompt names and part colours.
 * An absent declaration means update the MCP. A connection failure can be retried by the caller.
 */
export async function readDesignInfo(client: Pick<PrinterMcpClient, 'hasTool' | 'getTool' | 'callTool'>,
  config: PrinterHandoffConfig, signal?: AbortSignal): Promise<CounterpartPrinterInfo | undefined> {
  if (!client.hasTool('counterpart_printer_info')) return undefined;
  const tool = client.getTool('counterpart_printer_info');
  if (!Object.hasOwn(tool.inputSchema.properties ?? {}, 'configured_only')) return undefined;
  const result = await client.callTool('counterpart_printer_info', printerInfoArgs(tool, config, true),
    {timeoutMs: 15000, ...(signal ? {signal} : {})});
  const parsed = counterpartPrinterInfoSchema.safeParse(toolResultJson(result));
  return parsed.success ? parsed.data : undefined;
}

/**
 * `counterpart_diagnostics` (#799): the MCP's own redacted bundle for a tester's report. Names are relative paths the
 * MCP chose; the app adds them to its export as they are (after its own redaction) and knows none of them.
 */
export const counterpartDiagnosticsSchema = z.object({
  package: z.string().max(128),
  version: z.string().max(64),
  files: z.array(z.object({name: z.string().min(1).max(512), content: z.string(), truncated: z.boolean()})).max(512),
  notes: z.array(z.string().max(8192)).max(512),
});
export type CounterpartDiagnostics = z.infer<typeof counterpartDiagnosticsSchema>;

/**
 * The MCP's diagnostics bundle, at most `maxBytes` (its names, contents and notes). `unsupported` when the install
 * doesn't advertise `capabilities.diagnostics` in `counterpart_printer_info` (an older MCP): the caller says to update it.
 * Throws when the MCP can't be started, doesn't answer, or answers something else.
 */
export async function readDiagnostics(session: PrinterSession, maxBytes: number, options: SessionCallOptions = {}): Promise<{server: {name: string; version: string}} & (
  {diagnostics: CounterpartDiagnostics; infoUnread?: true} | {unsupported: true})> {
  const catalog = await session.connect({...(options.signal ? {signal: options.signal} : {}), ...(options.failFast ? {failFast: true} : {})});
  const server = {name: catalog.server.name, version: catalog.server.version};
  if (!session.hasTool('counterpart_diagnostics')) return {server, unsupported: true};
  // Printer info may ask the printer itself (an OctoPrint that's away times out): a printer that can't be reached is
  // when diagnostics matter most, so an unreadable answer doesn't stop the ask; the listed tool says it's there.
  const info = await readPrinterInfo(session, {...options, configuredOnly: true, timeoutMs: 8000}).catch(() => undefined);
  if (info && info.capabilities.diagnostics !== true) return {server, unsupported: true};
  const result = await session.call('counterpart_diagnostics', {max_bytes: maxBytes}, {timeoutMs: 20000, largeResult: true, ...options});
  const parsed = counterpartDiagnosticsSchema.safeParse(toolResultJson(result));
  if (!parsed.success) throw new PrinterMcpError('invalid-response');
  return {server, diagnostics: parsed.data, ...(info ? {} : {infoUnread: true as const})};
}

/**
 * How the printer MCP reaches the printer for prints and Stop/Pause/Resume: the MCP's own
 * setting (`counterpart_print_route`, both MCPs). Today `lan` (the local network through FULU), `cloud`
 * (Bambu Cloud) and `developer` (straight to a printer in LAN Only + Developer Mode); `options` carries the
 * MCP's own label, availability and what controls do on each, so a new route needs no Counterpart change.
 */
const routeId = z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/);
export const printRouteSchema = z.object({
  route: routeId,
  mode: z.string(),
  type: z.string(),
  choices: z.array(routeId),
  options: z.array(z.object({
    id: routeId, label: z.string().min(1).max(80), available: z.boolean(),
    canSetUp: z.boolean().optional(),
    reason: z.string().max(500).optional(), controls: z.string().max(400).optional(),
  })).optional(),
  savedTo: z.string().nullable(),
});
export type PrintRoute = z.infer<typeof printRouteSchema>;

/** Read the MCP's print route; undefined when the install has no route tool or answers something else. */
export async function readPrintRoute(session: PrinterSession, options: SessionCallOptions = {}): Promise<PrintRoute | undefined> {
  if (!session.hasTool('counterpart_print_route')) return undefined;
  const parsed = printRouteSchema.safeParse(toolResultJson(await session.call('counterpart_print_route', {}, {timeoutMs: 15000, ...options})));
  return parsed.success ? parsed.data : undefined;
}

/** Change the MCP's print route (optionally running its in-app setup first). The MCP applies it to the next print and control and saves it in its own config. */
export async function setPrintRoute(session: PrinterSession, route: PrintRoute['route'], options: SessionCallOptions & {setup?: boolean} = {}): Promise<PrintRoute> {
  if (!session.hasTool('counterpart_print_route')) throw new PrinterMcpError('route-unavailable');
  const {setup, ...callOptions} = options;
  if (setup) {
    const properties = (session.getTool('counterpart_print_route').inputSchema as {properties?: Record<string, unknown>} | undefined)?.properties;
    if (!properties || !('setup' in properties)) {
      throw new PrinterMcpError('route-setup-unsupported', 'Update your printer software in Settings → Printers to set up this connection from Counterpart.');
    }
  }
  const args = setup ? {route, setup: true} : {route};
  const parsed = printRouteSchema.safeParse(toolResultJson(await session.call('counterpart_print_route', args, {timeoutMs: setup ? 180000 : 15000, ...callOptions})));
  if (!parsed.success) throw new PrinterMcpError('invalid-route');
  return parsed.data;
}

export type CapabilityFeature = 'progress' | 'camera' | 'filaments' | 'pause' | 'resume' | 'quality' | 'strength' | 'multi-colour';
/** An explicit refusal of both file formats is a monitoring connection.
 * A missing reply, or a printer that accepts only one format, is different. */
export function statusOnlyPrinter(info: CounterpartPrinterInfo | undefined): boolean {
  return info?.capabilities.print3mf === false && info.capabilities.gcode === false;
}

export interface PrinterCapabilities {
  statusOnly?: true;
  server: {name: string; version: string};
  contract?: 'counterpart/1';
  progress: boolean; layers: boolean;
  camera: 'bambu-tcp' | 'rtsp' | 'http-snapshot' | 'none';
  filaments: 'ams' | 'single' | 'none';
  pause: boolean; resume: boolean; cancel: boolean;
  quality: boolean; strength: boolean; multiColour: boolean;
  /** Can lay out independent designs as separate build items on a single plate. */
  plateLayout?: true;
  plateFilamentLimit?: number;
  filamentPresets?: true;
  customFilaments?: true;
  copies: boolean;
  /** slice_stl takes pause_at_layers. */
  layerPauses: boolean;
  materialChoice: boolean;
  missing: CapabilityFeature[];
  /** `latestVersion` is added by the companion from `npm view`. */
  update?: {message: string; package: PrinterBackend; command?: string[]; latestVersion?: string};
  detectedAt: string;
}

const PACKAGE_NAMES: Record<PrinterBackend, string> = {'bambu-printer-mcp': 'bambu-printer-mcp', 'mcp-3d-printer-server': 'mcp-3D-printer-server'};
/** The MCP's package name as people see it on npm, for "Update <MCP> in Settings → Printers". */
export function packageLabel(backend: PrinterBackend): string { return PACKAGE_NAMES[backend]; }

function hasArgs(catalog: PrinterToolCatalog, tool: string, names: string[]): boolean {
  const properties = (catalog.tools.find(item => item.name === tool)?.inputSchema as {properties?: Record<string, unknown>} | undefined)?.properties;
  return !!properties && names.every(name => Object.hasOwn(properties, name));
}

/** How to update the installed MCP, as argv, when it's a global npm install; undefined for npx (always fetches) or a checkout. */
export function updateCommand(config: PrinterHandoffConfig): string[] | undefined {
  const name = config.backend;
  const command = config.process.command, args = config.process.args ?? [];
  if (/^npx$/.test(basename(command))) return undefined;
  if (args.some(arg => /(^|\/)npx-cli\.js$/.test(arg))) return undefined;
  const paths = [command, ...args];
  if (paths.some(path => new RegExp(`/lib/node_modules/${name}(/|$)`, 'i').test(path)) || new RegExp(`/bin/${name}$`, 'i').test(command))
    return ['npm', 'install', '-g', `${name}@latest`];
  return undefined;
}

function sentence(items: string[]): string {
  return items.length <= 1 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`;
}

/**
 * Capabilities from the server's `initialize` reply and tool list, and its `counterpart_printer_info`. What the
 * printer can do comes only from `counterpart_printer_info`: without it (an MCP older than the contract, or before
 * its first answer) nothing lights up and Printers says to update the MCP.
 */
export function detectCapabilities(config: PrinterHandoffConfig, catalog: PrinterToolCatalog, info?: CounterpartPrinterInfo, at = new Date()): PrinterCapabilities {
  const has = (tool: string) => catalog.tools.some(item => item.name === tool);
  const contract = has('counterpart_printer_info');
  const statusOnly = statusOnlyPrinter(info);
  const progress = has('counterpart_print_progress') && info?.capabilities.progress === true;
  const camera = has('camera_snapshot') ? info?.capabilities.camera ?? 'none' : 'none';
  const filaments = !statusOnly && has('get_printer_filaments') ? info?.capabilities.filaments ?? 'none' : 'none';
  const pause = has('pause_print') && info?.capabilities.pause === true;
  const resume = has('resume_print') && info?.capabilities.resume === true;
  const cancel = has('cancel_print') && info?.capabilities.cancel === true;
  // The MCP turns quality and strength into its slicer's numbers; older versions say Update.
  const quality = hasArgs(catalog, 'slice_stl', ['quality']);
  const strength = hasArgs(catalog, 'slice_stl', ['strength']);
  const multiColour = has('counterpart_make_3mf');
  // Copies only where the MCP says its slice makes them (capabilities.slicing); older versions say Update.
  const copies = hasArgs(catalog, 'slice_stl', ['repetitions']) && info?.capabilities.slicing?.copies === true;
  const layerPauses = hasArgs(catalog, 'slice_stl', ['pause_at_layers']);
  // Missing means this version lacks the tool, not that the printer lacks the hardware.
  const missing: CapabilityFeature[] = [];
  if (!contract || !has('counterpart_print_progress')) missing.push('progress');
  if (!has('camera_snapshot')) missing.push('camera');
  if (!contract || !has('get_printer_filaments')) missing.push('filaments');
  if (!has('pause_print')) missing.push('pause');
  if (!has('resume_print')) missing.push('resume');
  if (!quality) missing.push('quality');
  if (!strength) missing.push('strength');
  // Colours per part are missing only where the MCP says the printer has an AMS to print them with.
  if (info?.capabilities.filaments === 'ams' && !multiColour) missing.push('multi-colour');
  const see = missing.filter(item => ['progress', 'camera', 'filaments'].includes(item)).map(item => item === 'filaments' ? 'the loaded filament' : item);
  const control = missing.filter(item => item === 'pause' || item === 'resume');
  const choose = missing.filter(item => ['quality', 'strength', 'multi-colour'].includes(item)).map(item => item === 'multi-colour' ? 'colours per part' : item);
  const phrases = [
    ...(see.length ? [`see ${sentence(see)}`] : []),
    ...(control.length ? [control.length === 2 ? 'pause and resume prints' : `${control[0]} prints`] : []),
    ...(choose.length ? [`choose ${sentence(choose)}`] : []),
  ];
  const command = updateCommand(config);
  return {
    server: {name: catalog.server.name.slice(0, 128), version: catalog.server.version.slice(0, 64)},
    ...(info ? {contract: 'counterpart/1' as const} : {}),
    ...(statusOnly ? {statusOnly: true as const} : {}),
    progress, layers: progress && info?.capabilities.layers === true,
    camera, filaments, pause, resume, cancel,
    quality: !statusOnly && quality, strength: !statusOnly && strength, multiColour: !statusOnly && multiColour,
    ...(!statusOnly && info?.capabilities.plateLayout === true && has('list_3mf_plates')
      && hasArgs(catalog, 'counterpart_make_3mf', ['layout', 'parts', 'out_path']) ? {
      plateLayout:true as const,
      ...(info.capabilities.plateFilamentLimit ? {plateFilamentLimit:info.capabilities.plateFilamentLimit} : {}),
    } : {}),
    ...(!statusOnly && has('counterpart_filament_presets') ? {filamentPresets:true as const} : {}),
    ...(!statusOnly && hasArgs(catalog, 'slice_stl', ['custom_filaments']) ? {customFilaments:true as const} : {}),
    copies: !statusOnly && copies, layerPauses: !statusOnly && layerPauses,
    // Choosing a material makes sense only when this connection accepts a print.
    materialChoice: !statusOnly,
    missing,
    ...(missing.length ? {update: {message: `Update ${PACKAGE_NAMES[config.backend]} to ${sentence(phrases)}.`, package: config.backend, ...(command ? {command} : {})}} : {}),
    detectedAt: at.toISOString(),
  };
}

/** Destination readiness for the print sheet's printer cards. */
export function readiness(report: Pick<PrintReport, 'state'> | undefined): 'ready' | 'busy' | 'offline' | 'unknown' {
  if (!report) return 'unknown';
  switch (report.state) {
    case 'idle': case 'finished': case 'failed': case 'cancelled': return 'ready';
    case 'offline': return 'offline';
    default: return 'busy';
  }
}
