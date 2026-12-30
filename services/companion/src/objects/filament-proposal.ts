import {z} from 'zod';
import {filamentNozzleSchema, filamentOpacitySchema, nozzleDiameterSchema} from '@scan-to-make/printer-handoff';

/**
 * The printer MCP's `counterpart_propose_filaments` result (docs/protocols/mcp-contract.md): which loaded spool
 * prints each of a model's colours, in the MCP's own words. The companion renders and passes it through; it keeps no
 * colour matching, tray naming or feed rules of its own.
 */
const colour = z.string().regex(/^#[0-9A-Fa-f]{6}([0-9A-Fa-f]{2})?$/);
export const ProposalTraySchema = z.object({
  nameSource:z.enum(['manual','rfid']).optional(),
  profileSource:z.literal('rfid').optional(),
  slot: z.number().int().min(0).max(4095),
  label: z.string().min(1).max(64),
  name: z.string().min(1).max(256),
  colour,
  opacity: filamentOpacitySchema.optional(),
  material: z.string().min(1).max(128),
  filamentId: z.string().max(128),
  feed: z.string().min(1).max(32),
  manualFeedNote: z.string().trim().min(1).max(1024).optional(),
  sliceable: z.boolean(),
  nozzle: filamentNozzleSchema.optional(),
  profile: z.string().startsWith('/').max(4096).optional(),
});
const slot = z.number().int().min(0).max(4095);
/**
 * A loaded spool the MCP won't print from now, with its reason in words for a person. Shown, never selectable. A
 * sensor can report a spool the printer knows nothing else about, so what it is may be missing, and stays missing: a
 * selectable tray still owes all of it. Anything else on a row (a profile path) is dropped here.
 */
const UnavailableTraySchema = ProposalTraySchema.pick({slot: true, label: true, name: true, colour: true, opacity: true, material: true, filamentId: true, feed: true})
  .partial({name: true, colour: true, opacity: true, material: true, filamentId: true}).extend({reason: z.string().trim().min(1).max(1024)});
const singleSpool = z.object({
  proposedSlot: slot.optional(), selectedSlot: slot.optional(),
  useSlicerDefault: z.literal(true).optional(), spoolId: z.number().int().positive().optional(),
  reason: z.string().min(1).max(64), note: z.string().min(1).max(1024), needsChoice: z.boolean(),
  selection: z.object({material: z.string().trim().min(1).max(128), useAms: z.boolean().optional(),
    amsSlots: z.array(slot).length(1).optional(), autoMatchAms: z.literal(false).optional()}).optional(),
  profile: z.string().startsWith('/').max(4096).optional(), colour: colour.optional(), opacity: filamentOpacitySchema.optional(),
});
export type SpoolDecision = Pick<z.infer<typeof singleSpool>, 'proposedSlot' | 'selectedSlot' | 'reason' | 'note'> & {
  /** Only an explicit spool, never the path to its slicing profile. The print records its destination. */
  chosen?: {index: number; slot: number; colour: string; material: string; filamentId: string};
};
export const FilamentProposalSchema = z.object({
  mixedFeeds: z.boolean().optional(),
  sliceDiameter: nozzleDiameterSchema.optional(),
  processDiameter: nozzleDiameterSchema.optional(),
  single: singleSpool.optional(),
  contract: z.literal('counterpart/1'),
  trays: z.array(ProposalTraySchema).max(256),
  unavailable: z.array(UnavailableTraySchema).max(256).optional(),
  proposal: z.array(z.object({
    index: z.number().int().min(1).max(64),
    slot: z.number().int().min(0).max(4095).optional(),
    verdict: z.enum(['same-colour', 'closest', 'no-colour', 'none']),
    distance: z.number().optional(),
    materialMismatch: z.boolean().optional(),
    note: z.string().max(1024).optional(),
  })).max(64),
  mapping: z.array(z.object({index: z.number().int().min(1).max(64), slot: z.number().int().min(0).max(4095)})).max(64).optional(),
  problems: z.array(z.object({code: z.string().max(64), message: z.string().min(1).max(1024), index: z.number().int().optional()})).max(64),
});
export type FilamentProposal = Omit<z.infer<typeof FilamentProposalSchema>, 'trays'> & {trays: ProposalTray[]};
export type ProposalTray = z.infer<typeof ProposalTraySchema> & import('./filament-library.js').CompatibleProfiles;
export type UnavailableTray = z.infer<typeof UnavailableTraySchema>;

/** The MCP's result, or undefined when it isn't a `counterpart/1` proposal. */
export function readFilamentProposal(value: unknown): FilamentProposal | undefined {
  const parsed = FilamentProposalSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

/**
 * Whether an answer contradicts itself about its blocked spools: a slot listed twice or also offered, a blocked slot
 * proposed or mapped, or every spool blocked without a refusal. Nothing may be shown, sliced or sent from it.
 */
export function conflictingSpools({unavailable, trays, proposal, mapping, single, problems}: FilamentProposal): boolean {
  if (!unavailable?.length) return false;
  const blocked = new Set(unavailable.map(tray => tray.slot));
  const used = [...trays, ...proposal, ...(mapping ?? [])].map(row => row.slot)
    .concat(single?.proposedSlot, single?.selectedSlot, single?.selection?.amsSlots ?? []);
  return blocked.size !== unavailable.length || used.some(value => value !== undefined && blocked.has(value))
    || (!trays.length && !problems.length && !single?.needsChoice);
}
