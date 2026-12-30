import {createHash, randomUUID} from 'node:crypto';
import {mkdir, readFile, rename, rm, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {z} from 'zod';
import {PrintSettingsSchema} from '@scan-to-make/contracts/counterpart';
import type {FilamentChoice, PrintOptions} from './service.js';
import type {ProposalTray} from './filament-proposal.js';

// A preview is a candidate for restoring the controls. It never authorizes a
// print, supplies slicer inputs on its own or changes the project's defaults.
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const slot = z.strictObject({
  index: z.number().int().min(1).max(64), slot: z.number().int().min(0).max(4095),
  colour: z.string().regex(/^#[0-9a-f]{6}([0-9a-f]{2})?$/i), filamentId:z.string().max(128),
  material: z.string().min(1).max(128), feed:z.string().max(32).optional(),
  manualFeedNote:z.string().max(1024).optional(),
});
const resume = PrintSettingsSchema.pick({quality:true, strength:true, copies:true, pauseBeforeLayers:true})
  .required({quality:true, strength:true})
  .extend({
    libraryFilamentId:z.uuid().optional(),
    libraryFilamentIds:z.array(z.uuid().nullable()).min(1).max(64).optional(),
  });
export type PreviewSettings = z.infer<typeof resume>;
const selection = z.strictObject({
  scope: hash, recipe: hash, slice: hash, controls:resume, selected:z.array(slot).max(64),
  version:z.string().min(1).max(128).optional(), profiles:z.record(z.uuid(),hash),
});
export type PreviewSelection = z.infer<typeof selection>;

export function previewScope(fields:{
  route:string; identity:string; modelHash:string; designId?:string; plateIndex:number;
  fileIndex?:number; defaults:unknown; process:unknown;
}):string {
  return createHash('sha256').update(JSON.stringify(fields)).digest('hex');
}

export function previewSettings(options:PrintOptions):PreviewSettings {
  const {quality='standard',strength='standard',copies,pauseBeforeLayers,libraryFilamentId,libraryFilamentIds}=options;
  const layers=pauseBeforeLayers?.length?[...new Set(pauseBeforeLayers)].sort((a,b)=>a-b):[];
  // Omitted copies inherits the configured profile. Explicit 1 overrides it.
  return {quality,strength,...(copies !== undefined ? {copies} : {}),pauseBeforeLayers:layers,
    ...(libraryFilamentId?{libraryFilamentId}:{}),...(libraryFilamentIds?.some(Boolean)?{libraryFilamentIds}:{})};
}

export function previewSlot({slot,material,filamentId,colour,feed,manualFeedNote}:FilamentChoice,index:number) {
  return {slot,material,filamentId,colour,index,...(feed?{feed}:{}),...(manualFeedNote?{manualFeedNote}:{})};
}

export function stillAvailable(saved:PreviewSelection, trays:ProposalTray[]):boolean {
  return saved.selected.every((choice,i)=>{
    const live=trays.find(t=>t.slot===choice.slot);
    const profile=saved.controls.libraryFilamentIds?.[i] ?? (saved.version ? undefined : saved.controls.libraryFilamentId);
    return !!live && live.material===choice.material && live.filamentId===choice.filamentId &&
      live.colour.toUpperCase()===choice.colour.toUpperCase() &&
      // Earlier native clients omitted feed. This only restores the controls.
      // The fresh proposal, slice recipe and preflight still verify the route.
      (choice.feed===undefined || live.feed===choice.feed) &&
      live.manualFeedNote===choice.manualFeedNote &&
      (!profile || !live.compatibleLibraryIds || live.compatibleLibraryIds.includes(profile));
  });
}

export async function readSelection(project:string,scope:string) {
  const file=join(project,'print-sheet',scope+'.json');
  try {
    const parsed=selection.safeParse(JSON.parse(await readFile(file,'utf8')));
    if(parsed.success && parsed.data.scope===scope)return parsed.data;
  } catch { /* Older versions and projects without a preview don't have this file. */ }
  return undefined;
}

/** Write inside the project gate. A slow completion from an earlier sheet
 * must not replace a more recent successful choice. */
export async function rememberSelection(project:string, input:PreviewSelection) {
  const data=selection.parse(input);
  const directory=join(project,'print-sheet');
  await mkdir(directory,{recursive:true});
  const file=join(directory,data.scope+'.json');
  const serialized=JSON.stringify(data);
  if(await readFile(file,'utf8').catch(()=>undefined)===serialized)return;
  const temporary=join(directory,'.'+randomUUID()+'.tmp');
  try {
    await writeFile(temporary,serialized,{mode:0o600,flag:'wx'});
    await rename(temporary,file);
  } finally { await rm(temporary,{force:true}); }
}
