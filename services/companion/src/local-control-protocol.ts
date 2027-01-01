import {z} from 'zod';
import {materialLabRequest} from './objects/material-lab.js';
import {spareEdit} from './settings.js';
import {ModelPreferenceSchema} from './model-access-protocol.js';
import {ReasoningEffortSchema} from '@scan-to-make/contracts/model-access';
import {ObtainRequestSchema, PrinterFormSchema} from './printing/setup.js';
import {CompanionSettingsPatchSchema, FitSchema, ProjectSettingsPatchSchema, SizesAnswerSchema, PrintColourSchema, PrintQualitySchema, PrintStrengthSchema, PrintSettingsSchema} from '@scan-to-make/contracts/counterpart';
import {ReconstructionAnswerSchema} from '@scan-to-make/contracts/reconstruction';

export const MAX_REQUEST_BYTES = 64 * 1024;
export const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
/** Plain sentences the apps show as they are; a refusal with its own sentence replaces these. */
const messages = {
  'invalid-request': 'Update Counterpart on this Mac, then try again.',
  'unsupported-version': 'Update Counterpart on this Mac, then try again.',
  'not-found': 'This one is no longer on your Mac.',
  conflict: 'That can’t be done right now.',
  unavailable: 'That isn’t available on your Mac right now.',
  internal: 'Something went wrong on your Mac.',
  // KAN-223: Bambu Studio refused the slice; the message is Studio's own words.
  'slicer-error': 'Bambu Studio could not slice this model',
  // Nov 6: a request past its deadline, or past the connection limit, is answered, never dropped without a word.
  'timed-out': 'Your Mac took too long to answer. It may still finish; this page updates when it does.',
  busy: 'Your Mac is answering too many requests at once. Try again in a moment.',
} as const;
/** Concise, log-safe summary of Zod validation issues (paths + messages) for companion diagnostics. */
export function formatZodIssues(issues: readonly {path: readonly PropertyKey[]; message: string}[]): string {
  return issues.slice(0, 8).map(issue => {
    const path = issue.path.length ? issue.path.map(String).join('.') : '<root>';
    return `${path}: ${issue.message.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 160)}`;
  }).join('; ');
}
export class ControlFailure extends Error {
  /** Internal-only diagnostic detail written to companion logs, never sent to clients. */
  readonly diagnostic?: string;
  /** `detail` replaces the generic sentence when the refusal has a plain one of its own. */
  constructor(readonly code: keyof typeof messages, detail?: string, diagnostic?: string) {
    super(detail ?? messages[code]);
    this.diagnostic = diagnostic;
  }
}
export function controlError(error: unknown) {
  const failure = error instanceof ControlFailure ? error : new ControlFailure('internal');
  return {code: failure.code, message: failure.message};
}
const projectId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/);
const empty = z.strictObject({});
const answer = z.union([
  z.strictObject({action: z.literal('accept'), content: z.record(z.string().max(128), z.union([
    z.string().max(4096), z.number().finite(), z.boolean(), z.array(z.string().max(4096)).max(64),
  ]))}),
  z.strictObject({action: z.enum(['decline', 'cancel'])}),
]);
// The preview and Print must accept the same full identity, including the optional note shown on the sheet.
const trayChoice = z.strictObject({
  slot: z.number().int().min(0).max(4095), colour: z.string().regex(/^#[0-9A-Fa-f]{6}([0-9A-Fa-f]{2})?$/),
  opacity: z.enum(['opaque', 'translucent', 'clear']).optional(),
  material: z.string().min(1).max(128), name: z.string().max(256), filamentId: z.string().max(128),
  destinationId: z.string().min(1).max(256), label: z.string().max(64).optional(), feed: z.string().max(32).optional(),
  manualFeedNote: z.string().max(1024).optional(),
  suggested: z.boolean().optional(), suggestion: z.string().max(1024).optional(),
});
// The preview and dispatch accept exactly the same choices, including their slot range.
const printChoices = {
  id: z.uuid(), quality: PrintQualitySchema.optional(), strength: PrintStrengthSchema.optional(),
  colour: PrintColourSchema.optional(), pauseBeforeLayers: PrintSettingsSchema.shape.pauseBeforeLayers,
  copies: z.number().int().min(1).max(64).optional(), filament: trayChoice.optional(),
  filaments: z.array(trayChoice).min(1).max(64).optional(), filamentsModelVersion: z.string().min(1).max(128).optional(),
  libraryFilamentId: z.uuid().optional(),
  libraryFilamentIds: z.array(z.uuid().nullable()).min(1).max(64).optional(),
};
const oneColour = (args: {filament?: unknown; colour?: unknown}) => !(args.filament && args.colour);

export const parameters = {
  'printer.check': z.strictObject({start:z.boolean().default(false)}),
  'modelAccess.get': empty,
  'modelAccess.set': z.strictObject({expectedRevision:z.uuid(),choice:ModelPreferenceSchema}),
  'modelAccess.check': z.strictObject({revision:z.uuid()}),
  'health': empty,
  'status.get': empty,
  'app.prepareUpdate': empty,
  'jobs.active': empty,
  'jobs.list': z.strictObject({projectId: projectId.optional(), cursor: z.string().max(1024).optional(), limit: z.number().int().min(1).max(100).default(50)}),
  'devices.list': empty,
  'devices.remove': z.strictObject({deviceId: z.uuid()}),
  'events.wait': z.strictObject({after: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER), timeoutMs: z.number().int().min(0).max(25000).optional(), limit: z.number().int().min(0).max(500).optional()}),
  'liveActivity.tokens': empty,
  'pairing.create': z.strictObject({login: z.string().min(1).max(256).optional()}),
  'pairing.icloudToken': empty,
  'pairing.isActive': z.strictObject({code: z.string().regex(/^[A-Za-z0-9_-]{32}$/)}),
  'nearby.list': empty,
  'nearby.answer': z.strictObject({id: z.uuid(), allow: z.boolean()}),
  'confirmations.list': empty,
  'confirmations.answer': z.strictObject({id: z.uuid(), answer}),
  'doors.prepare': z.strictObject({projectId: projectId.optional(), handoffId: z.uuid().optional(), door: z.enum(['finder', 'bambu-studio', 'orca'])})
    .refine(p => (p.projectId === undefined) !== (p.handoffId === undefined)),
  'objects.list': z.strictObject({since: z.string().regex(/^[a-f0-9]{64}$/).optional()}),
  'objects.printers': empty,
  'objects.filaments': z.strictObject({id: z.uuid()}),
  'objects.colourMapping': z.strictObject({id: z.uuid()}),
  'objects.selectPrinter': z.strictObject({id: z.uuid(), destinationId: z.string().min(1).max(256)}),
  'objects.get': z.strictObject({id: z.uuid()}),
  'objects.settings.get': z.strictObject({id: z.uuid()}),
  'objects.settings.set': ProjectSettingsPatchSchema.safeExtend({id: z.uuid()}).refine(value => Object.keys(value).some(key => key !== 'id')),
  'objects.duplicate': z.strictObject({id: z.uuid()}),
  'objects.makePlate': z.strictObject({
    destinationId: z.string().min(1).max(256),
    items: z.array(z.strictObject({id:z.uuid(), updatedAtMs:z.number().int().nonnegative(), filament:z.number().int().min(1).max(64)})).min(2).max(64),
  }),
  /** A new project made from this one's scan: the scan, photos, capture and checked sizes are copied into it. */
  'objects.makeFromScan': z.strictObject({id: z.uuid(), kind: z.enum(['fit', 'copy']), instructions: z.string().max(8000).optional(), fit: FitSchema.optional(), destinationId: z.string().min(1).max(256).optional(), photos: z.array(z.string().min(2).max(4096)).max(24).optional(), deferStart: z.boolean().optional(), reasoningEffort: ReasoningEffortSchema.optional()}),
  'objects.locate': z.strictObject({id: z.uuid(),versionId:z.uuid().optional(),refresh:z.boolean().optional()}),
  'objects.passActivity': z.strictObject({id: z.uuid(), index: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER)}),
  'objects.start': z.strictObject({
    id: z.uuid(), allowIncompleteCapture: z.boolean().optional(),
    expectedCapture: z.strictObject({received: z.int().nonnegative(), total: z.int().positive(), run: z.string().optional()}).optional(),
    reasoningEffort: ReasoningEffortSchema.optional(),
  }),
  'objects.cancelPass': z.strictObject({id: z.uuid()}),
  'objects.delete': z.strictObject({id: z.uuid()}),
  'objects.correct': z.strictObject({id: z.uuid(), note: z.string().trim().min(1).max(4000), photoNames: z.array(z.string().min(1).max(128)).max(100).optional(), photos: z.array(z.string().min(2).max(4096)).max(24).optional(),
    messageId: z.string().regex(/^[A-Za-z0-9-]{8,64}$/).optional(), reasoningEffort: ReasoningEffortSchema.optional()}),
  'objects.addStarter': z.strictObject({starterId: z.enum(['scan-platform', 'long-vernier-caliper'])}),
  'objects.create': z.strictObject({instructions: z.string().max(8000).optional(), kind: z.enum(['fit', 'copy', 'published']).optional(), url: z.string().max(2048).optional(), destinationId: z.string().min(1).max(256).optional()}),
  'objects.selectPlate': z.strictObject({id: z.uuid(), fileIndex: z.number().int().nonnegative(), plateIndex: z.number().int().nonnegative()}),
  'objects.answerAsk': z.strictObject({id: z.uuid(), askId: z.uuid(), choices: z.array(z.string().min(1).max(64)).max(32), text:z.string().trim().min(1).max(2000).optional()}).refine(v => v.text ? v.choices.length === 0 : v.choices.length > 0),
  'objects.addFile': z.strictObject({id: z.uuid(), kind: z.enum(['photos', 'scan', 'model']), path: z.string().min(2).max(4096), forMessage: z.boolean().optional()}),
  'objects.answerCloseup': z.strictObject({id: z.uuid(), bestGuess: z.boolean(), photoNames: z.array(z.string().min(1).max(128)).max(100).optional(), text: z.string().trim().min(1).max(2000).optional(),
    // A sizes question's numbers, for the sizes it listed, and the ids the person typed or edited (contracts
    // `SizesAnswerSchema`).
    sizes: SizesAnswerSchema.shape.sizes.optional(), measured: SizesAnswerSchema.shape.measured}),
  'objects.answerReconstruction': z.strictObject({id: z.uuid(), reviewId: z.uuid(), answer: ReconstructionAnswerSchema}),
  'objects.print': z.strictObject({...printChoices, expectedDestinationId: z.string().min(1).max(256).optional(), expectedPlate: z.string().regex(/^[0-9a-f]{64}:[0-9]+$/).optional(),
    checked: z.boolean().optional(), printCheckId: z.string().regex(/^[0-9a-f]{64}$/).optional(), designId: z.string().min(1).max(128).optional(), sliceSha256: z.string().regex(/^[0-9a-f]{64}$/).optional()}).refine(oneColour, 'Choose one colour.'),
  'objects.estimate': z.strictObject({...printChoices, destinationId: z.string().min(1).max(256).optional(), clientId: z.string().min(1).max(128).optional()}).refine(oneColour, 'Choose one colour.'),
  'objects.cachedEstimate': z.strictObject({...printChoices, destinationId: z.string().min(1).max(256).optional(), clientId: z.string().min(1).max(128).optional()}).refine(oneColour, 'Choose one colour.'),
  'objects.pausePrint': z.strictObject({id: z.uuid()}),
  'objects.resumePrint': z.strictObject({id: z.uuid()}),
  'objects.cancelPrint': z.strictObject({id: z.uuid()}),
  'objects.camera': z.strictObject({id: z.uuid()}),
  'printers.camera': z.strictObject({destinationId: z.string().min(1).max(256)}),
  'printers.setDefault': z.strictObject({destinationId: z.string().regex(/^[A-Za-z0-9_-]{1,256}$/)}),
  'printers.filaments': z.strictObject({destinationId: z.string().min(1).max(256)}),
  'printers.setSlot': z.strictObject({
    destinationId: z.string().min(1).max(256),
    amsId: z.number().int().min(0).max(135).optional(),
    trayId: z.number().int().min(0).max(8).optional(),
    external: z.boolean().optional(),
    nozzle: z.enum(['main', 'deputy']).optional(),
    libraryFilamentId: z.uuid().optional(),
    clear: z.boolean().optional(),
  }),
  'printers.route': z.strictObject({
    destinationId: z.string().min(1).max(256),
    route: z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/).optional(),
    setup: z.literal(true).optional(),
  }).refine(value => !value.setup || Boolean(value.route), {message: 'setup requires route'}),
  'printers.mcps': z.strictObject({retry: z.boolean().optional()}),
  'printers.installMcp': z.strictObject({package: z.enum(['bambu-printer-mcp', 'mcp-3d-printer-server'])}),
  'printers.discover': empty,
  'printers.check': z.strictObject({printer: PrinterFormSchema}),
  'printers.obtain': ObtainRequestSchema,
  'printers.add': z.strictObject({printer: PrinterFormSchema}),
  'printers.remove': z.strictObject({destinationId: z.string().min(1).max(256)}),
  'printers.completeSettings': z.strictObject({destinationId: z.string().min(1).max(256), model: z.string().regex(/^[a-z0-9]{1,16}$/).optional()}),
  'printers.chooseMcp': z.strictObject({destinationId: z.string().min(1).max(256), backend: z.enum(['bambu-printer-mcp', 'mcp-3d-printer-server'])}),
  'printers.updateMcp': z.strictObject({mcpId: z.string().regex(/^mcp-[0-9a-f]{16}$/), fresh: z.boolean().optional()}),
  'fusion.report': z.strictObject({installed:z.boolean(), configured:z.boolean(), running:z.boolean()}),
  'fusion.claimSetup': z.strictObject({claimantId:z.uuid()}),
  'fusion.setupDone': z.strictObject({requestId:z.uuid(), ok:z.boolean(), message:z.string().max(500).optional()}),
  'fusion.setup': z.strictObject({install:z.boolean()}),
  'fusion.status': empty,
  // The printer MCP's code design engine: its cad_status, and Set Up or Take Out (cad_setup), on every layout.
  'cad.status': empty,
  'cad.setup': z.strictObject({remove: z.literal(true).optional()}),
  'settings.get': empty,
  'filaments.list': empty,
  'filaments.lab': materialLabRequest,
  'filaments.identify': z.strictObject({
    path:z.string().min(1).max(4096).startsWith('/').regex(/\.(jpe?g|png|webp|heic)$/i),
    destinationId:z.string().min(1).max(256).optional(),
  }),
  'filaments.presets': z.strictObject({
    destinationId: z.string().min(1).max(256).optional(),
    material: z.string().max(48).optional(),
    query: z.string().max(120).optional(),
  }),
  'filaments.import': z.strictObject({
    destinationId: z.string().min(1).max(256).optional(),
    presetIds: z.array(z.string().min(1).max(200)).max(128).optional(),
  }),
  'filaments.save': spareEdit,
  'filaments.remove': z.strictObject({id:z.uuid()}),
  // Export Diagnostics (#799): the companion's own state, redacted, and each printer MCP's own bundle.
  'diagnostics.bundle': empty,
  'settings.set': CompanionSettingsPatchSchema,
  'objects.answerPrintConfirmation': z.strictObject({id: z.uuid(), confirmationId: z.uuid(), answer: z.union([
    // Any elicitation primitive; checked field by field against the pending question's own schema.
    z.strictObject({action: z.literal('accept'), content: z.record(z.string().max(128), z.union([z.boolean(), z.string().max(4096), z.number().finite()]))}),
    z.strictObject({action: z.enum(['decline', 'cancel'])}),
  ])}),
};
export type ControlMethod = keyof typeof parameters;
export type DoorParameters = z.infer<typeof parameters['doors.prepare']>;
export type JobParameters = z.infer<typeof parameters['jobs.list']>;
const envelope = z.strictObject({v: z.number(), id: z.uuid(), method: z.string(), params: z.unknown()});
export function parseRequest(value: unknown) {
  const result = envelope.safeParse(value);
  if (!result.success) throw new ControlFailure('invalid-request', undefined, formatZodIssues(result.error.issues));
  if (result.data.v !== 1) throw new ControlFailure('unsupported-version');
  if (!Object.hasOwn(parameters, result.data.method)) throw new ControlFailure('invalid-request', undefined, `unknown method ${result.data.method.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 128)}`);
  const method = result.data.method as ControlMethod;
  const parsed = parameters[method].safeParse(result.data.params);
  if (!parsed.success) throw new ControlFailure('invalid-request', undefined, formatZodIssues(parsed.error.issues));
  return {...result.data, method};
}
