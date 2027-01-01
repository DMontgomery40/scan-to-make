import { z } from 'zod';
import { ReasoningEffortSchema } from './model-access.js';

/**
 * Counterpart 2 wire contracts between the Mac companion and its clients (the
 * iPhone app over HTTPS, the Mac app over the control socket). The prose
 * specification is in docs/protocols/objects-api.md and docs/protocols/events.md.
 * Every object here is additive to what older clients already decode: unknown
 * keys must be ignored and unknown enum values must not fail a whole list.
 */

const uuid = z.uuid();
const iso = z.iso.datetime({ offset: true });
const text = (max: number) => z.string().max(max);

// --------------------------------------------------------------------------- Events

export const COUNTERPART_EVENT_TYPES = [
  'pass.started', 'pass.stage', 'pass.ready', 'pass.ask', 'pass.failed',
  'print.preparing', 'print.confirm', 'print.started', 'print.status', 'print.first-layer',
  'print.milestone', 'print.paused', 'print.resumed', 'print.done', 'print.failed', 'print.cancelled',
  'print.not-started', 'print.unreachable', 'print.sent',
  // #630: the printer's own camera shows something the printer doesn't detect itself (nothing coming out of the nozzle).
  'print.check',
  // A project's status (or, later, its settings) changed.
  'project.updated',
  // A project and its files were deleted; `data.by` says from where.
  'project.deleted',
  // Companion-wide settings changed; clients refresh their saved preferences.
  'settings.changed',
  // (KAN-214 PR 6). No projectId; emitted only once every client decodes events without one.
  'mcp.update.started', 'mcp.update.waiting', 'mcp.update.done', 'mcp.update.failed',
] as const;
export const CounterpartEventTypeSchema = z.enum(COUNTERPART_EVENT_TYPES);
export type CounterpartEventType = z.infer<typeof CounterpartEventTypeSchema>;

export const NotifyLevelSchema = z.enum(['none', 'passive', 'active', 'timeSensitive']);
export type NotifyLevel = z.infer<typeof NotifyLevelSchema>;

export const EventProblemSchema = z.strictObject({ code: text(64), message: text(500) });

export const CounterpartEventDataSchema = z.strictObject({
  progress: z.number().min(0).max(100).optional(),
  remainingSec: z.number().int().nonnegative().optional(),
  endsAt: iso.optional(),
  layer: z.number().int().nonnegative().optional(),
  totalLayers: z.number().int().nonnegative().optional(),
  state: text(32).optional(),
  stage: text(120).optional(),
  problems: z.array(EventProblemSchema).max(16).optional(),
  estimateSec: z.number().int().nonnegative().optional(),
  grams: z.number().nonnegative().optional(),
  askId: uuid.optional(),
  confirmationId: uuid.optional(),
  expiresAt: iso.optional(),
  /** project.updated: what changed (for example `["status"]`). */
  keys: z.array(text(64)).max(16).optional(),
  /** project.deleted: who deleted it, the phone's device id or `mac`. */
  by: text(128).optional(),
  /** mcp.update.*: the install, the versions, and on failure the end of its log (≤ 4 KB). */
  mcpId: text(64).optional(),
  fromVersion: text(64).optional(),
  toVersion: text(64).optional(),
  log: text(4096).optional(),
});

/** Exactly the `CounterpartEvent`. `frame` is relative to the project's directory. */
export const CounterpartEventSchema = z.strictObject({
  v: z.literal(1),
  seq: z.number().int().positive(),
  id: uuid,
  at: iso,
  type: CounterpartEventTypeSchema,
  /** Absent for events about the Mac rather than a project (mcp.update.*). */
  projectId: uuid.optional(),
  printId: uuid.optional(),
  destinationId: text(256).optional(),
  printerName: text(120).optional(),
  title: text(200),
  body: text(500),
  notify: NotifyLevelSchema,
  data: CounterpartEventDataSchema.optional(),
  frame: z.string().regex(/^prints\/[0-9a-f-]{36}\/frames\/[0-9a-f-]{36}\.jpg$/).optional(),
});
export type CounterpartEvent = z.infer<typeof CounterpartEventSchema>;

/** `GET /v1/events` and the control method `events.wait`. */
export const EventsPageSchema = z.strictObject({
  events: z.array(CounterpartEventSchema).max(500),
  /** Pass this as `after` next time. Never smaller than the `after` that was sent, unless `reset`. */
  next: z.number().int().nonnegative(),
  /** The newest seq in the log (0 when it is empty). */
  latest: z.number().int().nonnegative(),
  /** Events between `after` and the oldest retained one were pruned (7-day retention): resync from the objects list. */
  truncated: z.literal(true).optional(),
  /** `after` was beyond `latest` (the log was recreated): resync from the objects list and continue from `next`. */
  reset: z.literal(true).optional(),
});
export type EventsPage = z.infer<typeof EventsPageSchema>;

/** Public walk-around declaration. The caller may confirm missing photos only when explicitly allowed.
 * Older companions omit the permission. The declaring phone's id and upload lease stay on the host. */
export const CaptureDeclarationSchema = z.strictObject({
  source: z.literal('object-capture'),
  images: z.array(z.string().regex(/^[0-9]{4}\.(heic|jpe?g|png)$/)).min(1).max(10000),
  run: z.string().optional(),
  canStartIncomplete: z.boolean().optional(),
});
export type CaptureDeclaration = z.infer<typeof CaptureDeclarationSchema>;

// --------------------------------------------------------------------------- Project status words (state table),
// written by the companion's events/words.ts

export const PROJECT_PHASES = ['sending', 'working', 'needs-you', 'ready', 'preparing', 'printing', 'printed', 'failed', 'sent', 'confirmed', 'draft'] as const;
export const ProjectPhaseSchema = z.enum(PROJECT_PHASES);
export type ProjectPhase = z.infer<typeof ProjectPhaseSchema>;

export const ObjectStatusSchema = z.strictObject({
  phase: ProjectPhaseSchema,
  /** The whole status line, e.g. "Printing on Bambu Lab P1S · 42% · 1 h 5 min left". */
  text: text(300),
  /**
   * What a list row shows under the project's title when the row already sits under its phase's heading ("Needs
   * you", "Ready"): only what differs between rows there (the question, the size, the stage), never the heading
   * again. Absent when the whole line is already that (a print's line, a failure's sentence).
   */
  detail: text(300).optional(),
  /** SF Symbol name from the table. */
  symbol: text(64),
  tint: z.enum(['blue', 'orange', 'accent', 'green', 'secondary', 'red']),
});
export type ObjectStatus = z.infer<typeof ObjectStatusSchema>;

// --------------------------------------------------------------------------- Printing (–§8.6)

export const PRINT_STATES = ['idle', 'preparing', 'printing', 'paused', 'finished', 'failed', 'cancelled', 'offline', 'busy'] as const;
export const PrintStateSchema = z.enum(PRINT_STATES);

export const PrintProblemSchema = z.strictObject({
  code: text(64),
  severity: z.enum(['fatal', 'error', 'warning', 'info']),
  message: text(500),
  url: z.url().optional(),
});

/** The last report from the printer, normalized from `counterpart_print_progress` or the older `get_printer_status`. */
export const PrintLiveSchema = z.strictObject({
  source: z.enum(['counterpart', 'status-fallback']),
  observedAt: iso,
  state: PrintStateSchema,
  job: z.strictObject({
    name: text(256),
    id: text(128).optional(),
    progress: z.number().min(0).max(100).optional(),
    elapsedSec: z.number().nonnegative().optional(),
    remainingSec: z.number().nonnegative().optional(),
    layer: z.number().int().nonnegative().optional(),
    totalLayers: z.number().int().nonnegative().optional(),
    stage: text(120).optional(),
  }).optional(),
  /** `observedAt + remainingSec`, when the printer reports a time left. */
  endsAt: iso.optional(),
  temps: z.strictObject({
    nozzle: z.strictObject({ actual: z.number(), target: z.number() }).optional(),
    bed: z.strictObject({ actual: z.number(), target: z.number() }).optional(),
    chamber: z.number().optional(),
  }).optional(),
  activeFilament: z.strictObject({
    slot: text(32).optional(), label: text(64).optional(), material: text(64).optional(),
    name: text(128).optional(), nameSource: z.enum(['rfid', 'manual']).optional(),
    color: z.string().regex(/^#[0-9A-Fa-f]{6}$/).optional(),
  }).optional(),
  problems: z.array(PrintProblemSchema).max(32),
});
export type PrintLive = z.infer<typeof PrintLiveSchema>;

/** `sent`: the printer accepted it but Counterpart can't follow this print (no job identity it could match). */
export const MonitorEndSchema = z.enum(['done', 'failed', 'cancelled', 'not-started', 'replaced', 'sent']);
export const PrintMonitorSchema = z.strictObject({
  phase: z.enum(['starting', 'watching', 'ended']),
  startedAt: iso,
  /** The printer's report time of the last report that belonged to this print. */
  lastReportAt: iso.optional(),
  milestonesSent: z.array(z.number().int().min(1).max(99)).max(99),
  /** "First layer's down" was said, from the camera showing plastic where the slice puts it (#630), never from counters. */
  firstLayerSent: z.boolean(),
  /** `print.check` was sent for this print: once, even across a restart. */
  checkSent: z.boolean().optional(),
  /** The printer MCP's own words for that verdict when it was sent: the card and the done keep them (#630). */
  checkMessage: text(500).optional(),
  /** Set while the printer can't be reached (3 failed reads, or offline for 60 s). Never a failure by itself. */
  unreachableSince: iso.optional(),
  endState: MonitorEndSchema.optional(),
  endedAt: iso.optional(),
});
export type PrintMonitor = z.infer<typeof PrintMonitorSchema>;

export const PrintQualitySchema = z.enum(['draft', 'standard', 'fine']);
export const PrintStrengthSchema = z.enum(['standard', 'strong', 'max']);
/** v1 colour: one AMS slot, the external spool, or (generic printers) the loaded material. Omitted: the MCP's own default. */
export const PrintColourSchema = z.union([
  z.strictObject({ auto: z.literal(true) }),
  z.strictObject({ amsSlot: z.number().int().min(0).max(253) }),
  z.strictObject({ external: z.literal(true) }),
  z.strictObject({ material: z.string().trim().min(1).max(64) }),
]);
export const PrintSettingsSchema = z.strictObject({
  quality: PrintQualitySchema.optional(),
  strength: PrintStrengthSchema.optional(),
  colour: PrintColourSchema.optional(),
  /** How many on the plate. An explicit 1 overrides slicer profile repetitions. Omission inherits the profile. */
  copies: z.number().int().min(1).max(64).optional(),
  /** Manual pauses before 1-based layers. The print sheet returns [] after clearing.
   * Like omission, that adds no manual stops. Embedded assembly stops are separate. */
  pauseBeforeLayers: z.array(z.number().int().min(2).max(100000)).max(16).optional(),
});
export type PrintSettings = z.infer<typeof PrintSettingsSchema>;

/** `objects.estimate` and `POST /v1/objects/<id>/estimate`. */
export const PrintEstimateSchema = z.strictObject({
  destinationId: text(256),
  quality: PrintQualitySchema,
  strength: PrintStrengthSchema,
  seconds: z.number().nonnegative().optional(),
  grams: z.number().nonnegative().optional(),
  layers: z.number().int().positive().optional(),
  layerHeightMm: z.number().positive().optional(),
  infillPercent: z.number().min(0).max(100).optional(),
  wallLoops: z.number().int().nonnegative().optional(),
  /** How many on the plate; time and grams cover every copy. */
  copies: z.number().int().min(1).max(64).optional(),
  /** Bambu Studio's own warning on this slice, verbatim (KAN-223), e.g. a floating cantilever. Print asks before sending. */
  slicerWarning: text(2000).optional(),
  /** The printer MCP's explanation of this slice's spool choice or unverified preset. */
  spoolNote: text(1024).optional(),
  /** Process guidance, optionally including local engineering details for this exact file. */
  processNote: text(1600).optional(),
  /** Display-only assembly steps measured for this exact plate. */
  insertPlan: z.strictObject({
    version:z.literal(1),verified:z.literal(true),plate:z.number().int().positive(),title:text(256),
    steps:z.array(z.strictObject({layer:z.number().int().min(2).optional(),mapPng:z.string().max(65536).optional(),title:text(512),detail:text(131072)})).min(1).max(192)
  }).optional(),
  /** The installed printer MCP can't say whether this 3MF prints with its own settings: update it, in its own words. */
  ownSettingsUpdate: text(500).optional(),
  slicedAt: iso,
  /** The design shown by this estimate. A previous design can have the very same slice. */
  designId: z.string().min(1).max(128).optional(),
  /** The SHA-256 of this estimate's sliced file. Print sends it as `sliceSha256` and prints exactly that file. */
  sliceSha256: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  /**
   * The printer MCP's pictures of that exact file's G-code: what will print, shown before Print. Absent when
   * the installed MCP doesn't draw them (then Print is refused until it is updated).
   */
  preview: z.strictObject({
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
    views: z.array(z.strictObject({
      name: z.enum(['top', 'bed_side']), label: text(120),
      png: z.string().max(6_000_000), width: z.number().int().positive(), height: z.number().int().positive(),
    })).length(2),
    mmPerPixel: z.number().positive().optional(),
  }).optional(),
});
export type PrintEstimate = z.infer<typeof PrintEstimateSchema>;

export const FilamentChoiceSchema = z.strictObject({
  slot: z.number().int().min(0).max(4095),
  colour: z.string().regex(/^#[0-9A-Fa-f]{6}([0-9A-Fa-f]{2})?$/),
  opacity: z.enum(['opaque', 'translucent', 'clear']).optional(),
  material: z.string().min(1).max(128),
  name: text(256),
  filamentId: text(128),
  destinationId: text(256),
  label: text(64).optional(),
  feed: text(32).optional(),
  manualFeedNote: text(1024).optional(),
  suggested: z.boolean().optional(),
  suggestion: text(1024).optional(),
});
export type FilamentChoice = z.infer<typeof FilamentChoiceSchema>;

export const UnavailableFilamentSchema = z.strictObject({
  slot: z.number().int().min(0).max(4095),
  label: text(64),
  feed: text(32),
  destinationId: text(256),
  reason: z.string().min(1).max(1024),
  name: text(256).optional(),
  material: text(128).optional(),
  colour: z.string().regex(/^#[0-9A-Fa-f]{6}([0-9A-Fa-f]{2})?$/).optional(),
  filamentId: text(128).optional(),
  opacity: z.enum(['opaque', 'translucent', 'clear']).optional(),
});
export type UnavailableFilament = z.infer<typeof UnavailableFilamentSchema>;

/** `objects.filaments` and `GET /v1/objects/<id>/filaments`: selectable spools, blocked spools, and any refusal or notice. */
export const FilamentMenuSchema = z.strictObject({
  filaments: z.array(FilamentChoiceSchema).max(256),
  unavailable: z.array(UnavailableFilamentSchema).max(256).optional(),
  problem: z.string().min(1).max(1024).optional(),
  notice: z.string().min(1).max(1024).optional(),
});
export type FilamentMenu = z.infer<typeof FilamentMenuSchema>;

/** What a destination's installed MCP can do, read from its `initialize` reply and tool list. */
export const PrinterCapabilitiesSchema = z.strictObject({
  statusOnly: z.literal(true).optional(),
  server: z.strictObject({ name: text(128), version: text(64) }),
  /** "counterpart/1" when the MCP has `counterpart_printer_info`. */
  contract: z.literal('counterpart/1').optional(),
  progress: z.boolean(),
  layers: z.boolean(),
  camera: z.enum(['bambu-tcp', 'rtsp', 'http-snapshot', 'none']),
  filaments: z.enum(['ams', 'single', 'none']),
  pause: z.boolean(),
  resume: z.boolean(),
  cancel: z.boolean(),
  /** `slice_stl` takes `layer_height`. */
  quality: z.boolean(),
  /** `slice_stl` takes `wall_loops` and `sparse_infill_density`. */
  strength: z.boolean(),
  multiColour: z.boolean(),
  plateLayout: z.boolean().optional(),
  plateFilamentLimit: z.number().int().min(1).max(64).optional(),
  /** slice_stl takes `repetitions`: Print and Estimate take `copies`. */
  copies: z.boolean().optional(),
  /** slice_stl takes `pause_at_layers`: Print takes `pauseBeforeLayers`. */
  layerPauses: z.boolean().optional(),
  /** The print sheet may ask "What's loaded?": `colour: {material}` is accepted (shown as chips when there is no spool list). */
  materialChoice: z.boolean().optional(),
  /** The features this install lacks, each with the update that unlocks it. */
  missing: z.array(z.enum(['progress', 'camera', 'filaments', 'pause', 'resume', 'quality', 'strength', 'multi-colour'])).max(8),
  /** Present when `missing` is not empty: "Update mcp-3D-printer-server to see progress and camera." */
  update: z.strictObject({
    message: text(300),
    package: z.enum(['bambu-printer-mcp', 'mcp-3d-printer-server']),
    /** The package manager command for how this MCP is installed, as argv; absent when it can't be told (a git checkout). */
    command: z.array(text(512)).max(16).optional(),
    /** (PR 6): the newest published version (`npm view`), when it is newer than this one or features are missing. */
    latestVersion: text(64).optional(),
  }).optional(),
  detectedAt: iso,
});
export type PrinterCapabilities = z.infer<typeof PrinterCapabilitiesSchema>;

export const PrinterReadinessSchema = z.enum(['ready', 'busy', 'offline', 'monitoring', 'unknown']);

/** One entry of `GET /v1/objects/printers` / `objects.printers`. */
export const PrinterDestinationSchema = z.strictObject({
  id: text(256),
  /** Earlier profile ids that resolve to this physical printer. */
  aliases: z.array(text(256)).optional(),
  name: text(120),
  backend: z.enum(['bambu-printer-mcp', 'mcp-3d-printer-server']),
  model: text(64).optional(),
  address: text(255).optional(),
  source: z.enum(['current', 'mcp-profile']),
  /** Which client config it came from: claude-code, claude-desktop, cursor, codemode, codex, or the Mac app's own printer-handoff.json. */
  origin: text(32).optional(),
  /** Last known state, from the destination's session; `unknown` until a session has read it. */
  state: PrinterReadinessSchema.optional(),
  stateCheckedAt: iso.optional(),
  /** Pre-print guidance from the latest report, independent of readiness and print problems. */
  printAdvisory: z.strictObject({code: text(128).min(1), message: text(2000).min(1)}).optional(),
  /** Absent until the destination's MCP has connected once since the companion started. */
  capabilities: PrinterCapabilitiesSchema.optional(),
  /** (PR 6): the MCP install this printer runs; every printer on the same install shares it. */
  mcpId: z.string().regex(/^mcp-[0-9a-f]{16}$/).optional(),
  /** The MCP its prints go through, as people know it (`mcp-3D-printer-server`): clients show it as sent. */
  mcpLabel: text(64).optional(),
  /**
   * The same printer reached through both MCPs: each MCP's profile, the one in use first (`printers.chooseMcp`). Each
   * names the install it runs, its name as people know it and its versions, so every MCP keeps its Settings row and Update.
   */
  mcps: z.array(z.strictObject({backend: z.enum(['bambu-printer-mcp', 'mcp-3d-printer-server']), destinationId: text(256),
    mcpId: z.string().regex(/^mcp-[0-9a-f]{16}$/).optional(), label: text(64).optional(), version: text(64).optional(),
    latestVersion: text(64).optional()})).max(2).optional(),
  /** A printer added in Counterpart (`origin: "counterpart"`): the folder its MCP runs in, whose `.env` holds its settings. */
  folder: text(4096).optional(),
  /** Its `.env` lacks settings its MCP needs (names only); `fill` is what `printers.completeSettings` adds (only the model). */
  incomplete: z.strictObject({missing: z.array(text(64)).max(16), fill: z.record(text(64), text(4096))}).optional(),
});
export type PrinterDestination = z.infer<typeof PrinterDestinationSchema>;

/** `printers.updateMcp` / `POST /v1/printers/mcp/<mcpId>/update`. */
export const McpUpdateSchema = z.strictObject({
  mcpId: z.string().regex(/^mcp-[0-9a-f]{16}$/),
  state: z.enum(['started', 'waiting', 'current', 'unresolved']),
  fromVersion: text(64).optional(),
  toVersion: text(64).optional(),
  /** `unresolved`: what was found, in plain words. Offer Install a Fresh Copy (`fresh: true`). */
  found: text(500).optional(),
});
export type McpUpdate = z.infer<typeof McpUpdateSchema>;

// --------------------------------------------------------------------------- Passes

export const PASS_STAGES = ['building', 'preparing', 'working', 'saving'] as const;
export const PassStageSchema = z.strictObject({
  id: z.enum(PASS_STAGES),
  /** "Building the model from your photos", "Designing it", "Saving the result". */
  words: text(120),
  startedAtMs: z.number().int().nonnegative(),
  endedAtMs: z.number().int().nonnegative().optional(),
  /** The median of this stage's recent real durations on this Mac (a default until there are some). */
  typicalSec: z.number().int().nonnegative(),
});
export const PassEstimateSchema = z.strictObject({ remainingSec: z.number().int().nonnegative(), endsAtMs: z.number().int().nonnegative() });

export const ChangeSchema = z.strictObject({
  tag: z.enum(['added', 'changed', 'assumed', 'estimated']),
  text: text(300),
  /** For estimated sizes: plus or minus this many millimetres. */
  toleranceMm: z.number().nonnegative().optional(),
});
export type Change = z.infer<typeof ChangeSchema>;

/**
 * One size of a real object, in millimetres. `id` is opaque (nothing may switch on it); `label` says what was
 * measured in words a person can act on ("longest side", "width at the waist").
 */
export const SizeSchema = z.strictObject({ id: text(64).min(1), label: text(120).min(1), mm: z.number().positive().max(10_000) });
export type Size = z.infer<typeof SizeSchema>;
/**
 * How a fit gets its exact size, chosen in New: the maker's published size confirmed by the person (`lookup`), the
 * person's own measurements (`measured`), or the scan (`scan`). Sent as fields beside `instructions`, which holds
 * only what the person typed; the companion composes the worker's brief from this.
 */
export const FitSchema = z.strictObject({
  sizeSource: z.enum(['lookup', 'measured', 'scan']),
  measured: z.array(SizeSchema).min(1).max(6).optional(),
}).refine(fit => fit.sizeSource !== 'measured' || !!fit.measured?.length, { message: 'measured sizes are required when the person measured' })
  .refine(fit => fit.sizeSource === 'measured' || fit.measured === undefined, { message: 'measured sizes go with the measured source only' });
export type Fit = z.infer<typeof FitSchema>;

/**
 * Where the Mac's number for a size came from (#622). `published`: the maker published it for `product`, at
 * `reference`; `scan`: read off the scan; `estimate`: the Mac's own guess, neither measured nor published. A client
 * shows which, and never calls an estimate or an unknown source "from your scan".
 */
export const SizeFromSchema = z.enum(['scan', 'published', 'estimate']);
export type SizeFrom = z.infer<typeof SizeFromSchema>;
/**
 * One size a `sizes` question asks about. A published size names the exact product the number is for, as the person
 * has it ("JETech clear case for iPhone 16 Pro", not "iPhone 16 Pro" when the phone is in that case), and where the
 * maker published it (a page or a document). Both are optional here only so questions saved before Nov 12 still
 * read; the companion keeps no new published size without them.
 */
export const AskSizeSchema = z.strictObject({
  ...SizeSchema.shape,
  from: SizeFromSchema,
  product: text(120).min(1).optional(),
  reference: text(300).min(1).optional(),
});
export type AskSize = z.infer<typeof AskSizeSchema>;
/**
 * How the person checked a size they sent back (#622). `measured`: they typed or edited the number. `accepted`:
 * they confirmed the Mac's number untouched, so it is exactly as certain as where it came from, never a measurement.
 */
export const SizeCheckSchema = z.enum(['measured', 'accepted']);
export type SizeCheck = z.infer<typeof SizeCheckSchema>;
/**
 * A `sizes` answer: `{id, mm}` for each size the person filled, and `measured`, the ids they typed or edited. A
 * client from before Nov 12 sends no `measured`; then a number equal to the asked one is accepted and any other is
 * measured. `measured` sits beside `sizes`, not inside each size, so a companion from before it still takes the answer.
 */
export const SizesAnswerSchema = z.strictObject({
  sizes: z.array(z.strictObject({ id: text(64).min(1), mm: z.number().positive().max(10_000) })).min(1).max(6),
  measured: z.array(text(64).min(1)).max(6).optional(),
});
export type SizesAnswer = z.infer<typeof SizesAnswerSchema>;

export const AskSchema = z.strictObject({
  id: uuid,
  question: text(300),
  /** Relative to the project's directory; served at GET /v1/objects/<id>/asks/<askId>.jpg. */
  photo: z.string().regex(/^asks\/[0-9a-f-]{36}\.jpg$/).optional(),
  /** The region to highlight on `photo`, as fractions of its width and height (origin top-left). */
  region: z.strictObject({ x: z.number().min(0).max(1), y: z.number().min(0).max(1), width: z.number().min(0).max(1), height: z.number().min(0).max(1) }).optional(),
  answers: z.array(z.enum(['camera', 'photos', 'best-guess', 'text', 'file', 'choice', 'sizes'])).min(1).max(6),
  /**
   * (PR 7): `file` asks for a published model's file, `choice` lists options. Absent means `closeup`. Kept for
   * clients from before `kind`; a `sizes` ask leaves it absent, so they show the question and their text box.
   */
  type: z.enum(['closeup', 'file', 'choice']).optional(),
  /**
   * What the project is waiting on the person for: the one enumeration of waits. `closeup`: a photo or words about
   * a part; `file`: the designer's file; `choice`: one of `options`; `region` / `scale`: the two questions of a
   * reconstruction review (which part is the object, how big it is), answered through the review's own route;
   * `sizes`: confirm or correct `sizes`. A client that doesn't know a kind shows the question and says to update.
   */
  kind: z.enum(['closeup', 'file', 'choice', 'region', 'scale', 'sizes']).optional(),
  /** `file`: why the file is wanted when it isn't simply "send it": macOS refused the Downloads folder. */
  reason: z.enum(['downloads-access']).optional(),
  /** `sizes`: the sizes to confirm or correct, prefilled, each with where the number came from. One to six. */
  sizes: z.array(AskSizeSchema).min(1).max(6).optional(),
  /** `file`: the model's page (Open in Safari), its name and site, and the file types it takes. */
  url: z.string().url().max(2048).optional(),
  modelName: text(120).optional(),
  site: text(64).optional(),
  accepts: z.array(z.enum(['3mf', 'stl'])).max(2).optional(),
  /** `file`: a likely file the Mac found but isn't sure of (an absolute path on the Mac). */
  candidate: z.strictObject({ path: text(1024), name: text(255) }).optional(),
  /** `choice`: what to pick from, and whether several may be picked; `choices` holds the answer. */
  options: z.array(z.strictObject({ id: text(64), label: text(120), detail: text(300).optional(), thumbnail: text(512).optional() })).max(32).optional(),
  multiple: z.boolean().optional(),
  choices: z.array(text(64)).max(32).optional(),
  status: z.enum(['open', 'answered']),
  askedAtMs: z.number().int().nonnegative(),
});
export type Ask = z.infer<typeof AskSchema>;

// --------------------------------------------------------------------------- Settings and Live Activity tokens

export const MilestonesSchema = z.enum(['off', '50', '25-50-75', 'every-10']);
// Sparse maps preserve explicit choices, including event types introduced by newer clients.
const NotificationChoicesSchema = z.record(z.string().min(1).max(128), z.boolean());
const NotificationDevicesSchema = z.record(z.string().min(1).max(128), NotificationChoicesSchema);
const GeneralSettingsSchema = z.strictObject({
  openAtLogin: z.boolean().optional(), showInDock: z.boolean().optional(), keepAwake: z.boolean().optional(),
  /** "Keep printer software up to date": the companion installs a newer printer MCP by itself while nothing is working. On unless turned off. */
  autoUpdateMcps: z.boolean().optional(),
});
const NotificationsSchema = z.strictObject({
  mac: NotificationChoicesSchema.default({}), devices: NotificationDevicesSchema.default({}),
});
export const CompanionSettingsSchema = z.strictObject({
  milestones: MilestonesSchema,
  notifications: NotificationsSchema.optional(),
  general: GeneralSettingsSchema.optional(),
});
export type CompanionSettings = z.infer<typeof CompanionSettingsSchema>;
export const PhoneAIChangeSchema = z.union([
  z.strictObject({
    expectedRevision: z.uuid(),
    choice: z.strictObject({
      kind: z.enum(['none', 'automatic', 'claude-code', 'codex-cli', 'antigravity-cli']),
      reasoningEffort: ReasoningEffortSchema.optional(),
    }),
  }),
  z.strictObject({
    expectedRevision: z.uuid(),
    reasoningEffort: ReasoningEffortSchema.nullable(),
  }),
]);
/** Paired phone API key save: sent over pinned TLS, persisted only in the computer's Keychain / Secret Service. */
export const PhoneAIApiKeySchema = z.strictObject({
  expectedRevision: z.uuid(),
  provider: z.enum(['anthropic', 'openai', 'openrouter']),
  model: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/),
  apiKey: z.string().min(1).max(16384).refine(value => !/[\s\u0000-\u001f\u007f]/.test(value), 'Invalid API key'),
  reasoningEffort: ReasoningEffortSchema.optional(),
});
export type PhoneAIApiKey = z.infer<typeof PhoneAIApiKeySchema>;
export const CompanionSettingsPatchSchema = z.strictObject({
  milestones: MilestonesSchema.optional(),
  ai: PhoneAIChangeSchema.optional(),
  notifications: z.strictObject({mac: NotificationChoicesSchema.optional(), devices: NotificationDevicesSchema.optional()}).optional(),
  general: GeneralSettingsSchema.optional(),
}).refine(value => Object.keys(value).length > 0, 'A setting is required')
  .refine(value => !value.ai || Object.keys(value).length === 1, 'Change AI separately from other settings');
export type CompanionSettingsPatch = z.infer<typeof CompanionSettingsPatchSchema>;

/** Status, set by hand: `PATCH /v1/objects/<id>/settings {status}` / `objects.settings.set {id, status}`. */
export const PROJECT_STATUSES = ['not-printed', 'printed', 'works', 'needs-changes', 'archived'] as const;
export const ProjectStatusSchema = z.enum(PROJECT_STATUSES);
export type ProjectStatus = z.infer<typeof ProjectStatusSchema>;

/** Print and engine defaults apply to future work; notification choices affect future events. */
export const ProjectPreferencesSchema = z.strictObject({
  printDefaults: PrintSettingsSchema.optional(),
  /** 'blender' is an old choice older apps can still send: it is the automatic one now. */
  designEngine: z.enum(['auto', 'blender', 'fusion']).transform(engine => engine === 'blender' ? 'auto' : engine).optional(),
  notifications: z.enum(['all', 'problems']).optional(),
});
export type ProjectPreferences = z.infer<typeof ProjectPreferencesSchema>;
export const ProjectSettingsPatchSchema = ProjectPreferencesSchema.extend({
  title: z.string().trim().min(1).max(120).regex(/^[^\u0000-\u001f\u007f]+$/).optional(),
  versionId: z.string().min(1).max(128).optional(),
  status: ProjectStatusSchema.optional(), archived: z.boolean().optional(),
  printerDestinationId: z.string().min(1).max(256).nullable().optional(),
  /** A change to the colour picker, as distinct from the full defaults echoed when editing copies. */
  changeColour: z.literal(true).optional(),
  /** The printer shown when the settings form loaded its spool choices. */
  expectedDestinationId: z.string().min(1).max(256).optional(),
}).refine(value => Object.keys(value).some(key => key !== 'expectedDestinationId')
  && (!value.changeColour || value.expectedDestinationId !== undefined)
  && (value.expectedDestinationId === undefined || value.printDefaults !== undefined));
export type ProjectSettingsPatch = z.infer<typeof ProjectSettingsPatchSchema>;


const apnsToken = z.string().regex(/^[0-9a-fA-F]{16,512}$/);
/** `POST /v1/devices/live-activity-tokens`. At least one of the two. */
export const LiveActivityTokenUploadSchema = z.strictObject({
  pushToStart: apnsToken.optional(),
  activity: z.strictObject({ printId: uuid, token: apnsToken.nullable() }).optional(),
}).refine(body => body.pushToStart !== undefined || body.activity !== undefined);

/** The control method `liveActivity.tokens`. */
export const LiveActivityTokensSchema = z.strictObject({
  pushToStart: z.array(z.strictObject({ deviceId: uuid, token: apnsToken, updatedAt: iso })).max(64),
  activities: z.array(z.strictObject({ printId: uuid, deviceId: uuid, token: apnsToken, updatedAt: iso })).max(1024),
});
export type LiveActivityTokens = z.infer<typeof LiveActivityTokensSchema>;

// A read-only snapshot: deleting or changing the source never changes the new project's context.
// `items` are the person's words (`you`) and the app's replies and questions (`app`), in time order. An item copied
// from an earlier generation (the source was itself made from another) names that project in `from`; the source's
// own items have none. `fit` is how the source's size was settled, measured sizes included: a brief, not words.
const InheritedFromSchema = z.object({id: z.string(), title: z.string()});
export const InheritedHistorySchema = z.object({
  from: InheritedFromSchema,
  items: z.array(z.object({at: z.number().finite(), who: z.enum(['you', 'app']), text: z.string(), from: InheritedFromSchema.optional()})),
  fit: FitSchema.optional(),
});
export type InheritedHistory = z.infer<typeof InheritedHistorySchema>;

// #616: a project's designs and print attempts, beside the old one-slot `current`/`print`/`outcome` (which stay for older
// clients). A design is sealed when a pass finishes with a model and is never edited or replaced afterwards: only its
// own answer (`outcome`, `printedAtMs`) and its own pictures are added later. Paths are relative to the project folder
// and live under `versions/<id>/`. The newest design is the last; there is no stored "current version".
const relativePath = z.string().min(1).max(512).refine(path => !path.startsWith('/') && !path.split('/').includes('..'));
/**
 * #788: a draft design, never a finished one: the code engine's last valid run of a pass that ended with no run the
 * engine let the worker make final. `reasons` are the printer MCP's own words (its `draft_reasons`, its `final_refused`, or its failing
 * purpose requirements), shown as given and never interpreted; an MCP from before engine round 4 gives none. On
 * `current.draft` and on the sealed design's `result.draft`. Every layout shows `DRAFT_LINE` with it.
 */
export const DesignDraftSchema = z.object({reasons: z.array(z.string().min(1).max(300)).max(12).optional()}).passthrough();
export type DesignDraft = z.infer<typeof DesignDraftSchema>;
/** #788: the one plain line every layout shows for a draft design. */
export const DRAFT_LINE = "Not finished: the design engine couldn't check everything";
/** #788: what a print's confirmation adds for a draft design. */
export const DRAFT_PRINT_NOTE = "This part wasn't fully checked: the design engine couldn't check everything.";
/**
 * #691: one part of a multi-part 3MF design, as the printer MCP meshed it: `id` its key (never parse it), `mesh` that
 * part's STL in the 3MF's build frame, `colour` #RRGGBB (absent: neutral), `plate` 0-based (absent for a plain 3MF),
 * `painted` when it carries painting. Recorded only for more than one part (docs/protocols/objects-api.md).
 */
export const DesignPartSchema = z.object({
  id: z.string().min(1).max(64),
  name: z.string().max(128).optional(),
  colour: z.string().regex(/^#[0-9A-Fa-f]{6}$/).optional(),
  filament: z.number().int().min(1).max(64).optional(),
  plate: z.number().int().min(0).max(999).optional(),
  painted: z.literal(true).optional(),
  mesh: relativePath,
}).passthrough();
export type DesignPart = z.infer<typeof DesignPartSchema>;
/** A report about this revision only. A partial report could hide a failed check. */
const checkText = (max = 512) => z.string().min(1).max(max).refine(value =>
  value === value.trim() && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value));
export const DesignChecksSchema = z.object({
  id: z.string().regex(/^[0-9a-f]{64}$/),
  scope: z.enum(['assembly', 'part']),
  conditions: z.array(checkText()).max(16),
  findings: z.array(z.object({
    name: checkText(120),
    status: z.enum(['checked', 'issue', 'unresolved']),
    detail: checkText(),
  })).min(1).max(48),
  limitations: z.array(checkText()).max(16),
});
export type DesignChecks = z.infer<typeof DesignChecksSchema>;
export const DesignVersionSchema = z.object({
  id: z.string().min(1).max(128),
  sealedAtMs: z.number().finite(),
  /** The pass that sealed it (Activity's "This became the … design"). */
  passStartedAtMs: z.number().finite().optional(),
  /** The person's words that asked for it. */
  note: z.string().optional(),
  modelSha256: z.string().regex(/^[0-9a-f]{64}$/),
  result: z.object({model: relativePath, renders: z.array(relativePath), summary: z.string().optional(),
    sizeMm: z.tuple([z.number(), z.number(), z.number()]).optional(),
    /** #769: the merged mesh sealed beside a multi-part design's 3MF, listed only while the file is there. */
    mergedMesh: relativePath.optional(),
    /** #788: this design is a draft (above). */
    draft: DesignDraftSchema.optional(),
    designChecks: DesignChecksSchema.optional().catch(undefined),
    /** #691: its parts, each its own mesh and colour, sealed with it (more than one, or none). */
    parts: z.array(DesignPartSchema).min(2).max(256).optional()}).passthrough(),
  picture: relativePath.optional(),
  pictures: z.record(z.string(), relativePath).optional(),
  pictureStates: z.record(z.string(), z.enum(['drawing', 'failed'])).optional(),
  outcome: z.enum(['works', 'needs-changes']).optional(),
  printedAtMs: z.number().finite().optional(),
});
export type DesignVersion = z.infer<typeof DesignVersionSchema>;
/** One print of one design. Appended, never replaced: a later print never removes an earlier one. */
export const PrintAttemptSchema = z.object({
  id: z.string().min(1).max(128),
  /** Absent only for a published file's print (its plates carry the history) or an attempt before any design. */
  versionId: z.string().min(1).max(128).optional(),
  startedAtMs: z.number().finite(),
  printId: z.string().optional(),
  bundleId: z.string(),
  destination: z.object({id: z.string(), name: z.string()}).optional(),
  monitor: z.object({endState: MonitorEndSchema.optional(), endedAt: iso.optional()}).passthrough().optional(),
}).passthrough();
export type PrintAttempt = z.infer<typeof PrintAttemptSchema>;
export const ProjectDesignsSchema = z.object({
  versions: z.array(DesignVersionSchema).optional(),
  prints: z.array(PrintAttemptSchema).optional(),
  /** Written once by the startup migration when it rebuilt earlier designs from this Mac's pass folders. */
  historyRestored: z.string().optional(),
}).superRefine((value, context) => {
  const ids = new Set(value.versions?.map(v => v.id));
  if (ids.size !== (value.versions?.length ?? 0)) context.addIssue({code: 'custom', message: 'design ids repeat'});
  for (const attempt of value.prints ?? []) if (attempt.versionId && !ids.has(attempt.versionId)) context.addIssue({code: 'custom', message: `print ${attempt.id} names no design`});
  const sealed = value.versions?.map(v => v.sealedAtMs) ?? [];
  if (sealed.some((at, i) => i > 0 && at < sealed[i - 1]!)) context.addIssue({code: 'custom', message: 'designs are oldest first'});
});
export type ProjectDesigns = z.infer<typeof ProjectDesignsSchema>;
