import {mkdir, readFile, rename, rm, writeFile} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {dirname} from 'node:path';
import {z} from 'zod';
import {CompanionSettingsSchema, CompanionSettingsPatchSchema, type CompanionSettings, type CompanionSettingsPatch} from '@scan-to-make/contracts/counterpart';
import {filamentOpacitySchema, filamentSlicerSettingsSchema} from '@scan-to-make/printer-handoff';
import {InvalidStateError} from './objects/errors.js';
import {labState, type LabState} from './objects/material-lab.js';
import {normalizeLibraryColour} from './objects/filament-library.js';

// Saved filament library entries carry real slicer profile settings, opacity
// (opaque, translucent, clear) and optional vendor/preset links. They carry no
// printer, slot or live AMS identity, and can be compiled into real slicer
// profiles when chosen or used to declare a non-RFID slot.
const label = (limit:number) => z.string().trim().min(1).max(limit).regex(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+$/u);
const spareBase = z.strictObject({
  id:z.uuid().optional(),
  material:label(48),
  colour:z.string().regex(/^#[a-fA-F0-9]{6}([a-fA-F0-9]{2})?$/).transform(s => s.toUpperCase()),
  opacity:filamentOpacitySchema.optional(),
  name:label(80).optional(),
  vendor:label(64).optional(),
  finish:label(48).optional(),
  basePreset:label(200).optional(),
  filamentId:z.string().trim().regex(/^[A-Za-z0-9_-]{1,32}$/).optional(),
  settings:filamentSlicerSettingsSchema.optional(),
  notes:label(240).optional(),
  source:z.enum(['manual', 'preset', 'slicer-import']).optional(),
});

function validateAndNormalizeSpare<T extends z.infer<typeof spareBase>>(value: T, ctx: z.RefinementCtx): T {
  const s = value.settings;
  if (s) {
    if (s.nozzleTempMin !== undefined && s.nozzleTempMax !== undefined && s.nozzleTempMin > s.nozzleTempMax) {
      ctx.addIssue({code: 'custom', path: ['settings', 'nozzleTempMin'], message: 'Minimum nozzle temp cannot exceed maximum nozzle temp.'});
    }
    if (s.nozzleTemp !== undefined && s.nozzleTempMax !== undefined && s.nozzleTemp > s.nozzleTempMax) {
      ctx.addIssue({code: 'custom', path: ['settings', 'nozzleTemp'], message: 'Nozzle temp cannot exceed maximum nozzle temp.'});
    }
    if (s.nozzleTempInitial !== undefined && s.nozzleTempMax !== undefined && s.nozzleTempInitial > s.nozzleTempMax) {
      ctx.addIssue({code: 'custom', path: ['settings', 'nozzleTempInitial'], message: 'First-layer nozzle temp cannot exceed maximum nozzle temp.'});
    }
    if (s.fanMinSpeed !== undefined && s.fanMaxSpeed !== undefined && s.fanMinSpeed > s.fanMaxSpeed) {
      ctx.addIssue({code: 'custom', path: ['settings', 'fanMinSpeed'], message: 'Minimum fan speed cannot exceed maximum fan speed.'});
    }
  }
  const normalized = normalizeLibraryColour(value.colour, value.opacity);
  return {
    ...value,
    colour: normalized.colour,
    ...(normalized.opacity !== 'opaque' || value.opacity !== undefined ? {opacity: normalized.opacity} : {}),
  };
}

export const spareEdit = spareBase.transform((value, ctx) => validateAndNormalizeSpare(value, ctx));
const storedSpare = spareBase.required({id:true}).transform((value, ctx) => validateAndNormalizeSpare(value, ctx));
const library = z.array(storedSpare).max(256);
export type SpareFilament = z.infer<typeof library>[number];
export type SpareChange = {save:z.input<typeof spareEdit>} | {remove:string} | {import:z.input<typeof spareEdit>[]};

// General values are supplied by the Mac, never guessed by the companion. Empty notification maps mean the documented
// platform defaults; stored false values always remain explicit. The companion's own General choice,
// `autoUpdateMcps`, is on until the person turns it off: a new install and a settings file from before it was added
// both read it as on.
export const DEFAULT_SETTINGS: CompanionSettings = {milestones: '50', notifications: {mac: {}, devices: {}}, general: {autoUpdateMcps: true}};
/** Whether the companion keeps the printer MCPs up to date by itself (Settings → Printers). */
export const autoUpdatesMcps = (settings: CompanionSettings): boolean => settings.general?.autoUpdateMcps !== false;

/** Saved choices shared by the Mac and phone. Every partial update merges inside one write queue. */
export class CompanionSettingsStore {
  readonly #path: string;
  #cache?: CompanionSettings;
  #document: Record<string, unknown> = {};
  #loading?: Promise<void>;
  #writing: Promise<unknown> = Promise.resolve();
  constructor(path: string) { this.#path = path; }

  async #read(): Promise<void> {
    let stored: Record<string, unknown> = {};
    try { stored = z.record(z.string(), z.unknown()).parse(JSON.parse(await readFile(this.#path, 'utf8'))); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    // Keep unknown sections on disk for a newer companion, without advertising unsupported APIs.
    const known = CompanionSettingsSchema.parse({milestones: stored.milestones ?? '50', notifications: stored.notifications ?? {mac: {}, devices: {}}, general: {autoUpdateMcps: true, ...(stored.general as object ?? {})}});
    this.#document = stored;
    this.#cache = known;
  }
  async load(): Promise<CompanionSettings> {
    if (!this.#cache) {
      this.#loading ??= this.#read().finally(() => { this.#loading = undefined; });
      await this.#loading;
    }
    return structuredClone(this.#cache!);
  }
  /** Last successfully loaded values; used by the print monitor for its milestone schedule. */
  current(): CompanionSettings { return structuredClone(this.#cache ?? DEFAULT_SETTINGS); }

  async #replace(document: Record<string, unknown>) {
    await mkdir(dirname(this.#path), {recursive:true, mode:0o700});
    const temporary = `${this.#path}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, JSON.stringify(document) + '\n', {mode:0o600, flag:'wx'});
      await rename(temporary, this.#path);
      this.#document = document;
    } catch (error) {
      await rm(temporary, {force:true}).catch(() => undefined);
      throw error;
    }
  }

  async lab(): Promise<LabState> {
    await this.load();
    const saved = labState.safeParse(this.#document.materialLab ?? {enabled:false, records:[]});
    if (!saved.success) throw new InvalidStateError('The saved measurements could not be read. The library is unchanged.');
    return saved.data;
  }
  changeLab(change:(previous:LabState)=>LabState): Promise<LabState> {
    const write = this.#writing.catch(()=>undefined).then(async ()=>{
      const next = labState.parse(change(await this.lab()));
      await this.#replace({...this.#document,materialLab:next});
      return structuredClone(next);
    });
    this.#writing = write;
    return write;
  }
  async spares(): Promise<SpareFilament[]> {
    await this.load();
    const parsed = library.safeParse(this.#document.spareFilaments ?? []);
    if (!parsed.success) throw new InvalidStateError('Couldn’t read your filament library. Your saved spools haven’t changed.');
    return parsed.data;
  }

  changeSpare(change:SpareChange): Promise<SpareFilament[]> {
    const write = this.#writing.catch(() => undefined).then(async () => {
      const spools = await this.spares();
      if ('import' in change) {
        const keyOf = (s: {basePreset?: string; name?: string; material: string}) =>
          `${(s.basePreset ?? s.name ?? '').trim().toLowerCase()}|${s.material.trim().toLowerCase()}`;
        const existing = new Set(spools.map(keyOf));
        for (const item of change.import) {
          if (spools.length >= 256) break;
          const parsed = spareEdit.parse(item);
          const key = keyOf(parsed);
          if (existing.has(key)) continue;
          existing.add(key);
          spools.push({...parsed, id: parsed.id ?? randomUUID()});
        }
        await this.#replace({...this.#document, spareFilaments:spools});
        return structuredClone(spools);
      }
      const id = 'save' in change ? change.save.id : z.uuid().parse(change.remove);
      const index = spools.findIndex(spool => spool.id === id);
      if (id !== undefined && index < 0) throw new InvalidStateError('That spool is no longer in your library. Reopen the library to see the latest list.');
      if ('save' in change) {
        if (!id && spools.length >= 256) throw new InvalidStateError('Your library holds up to 256 spools. Remove an old spool before adding another.');
        spools[index < 0 ? spools.length : index] = {...spareEdit.parse(change.save), id:id ?? randomUUID()};
      } else spools.splice(index, 1);
      await this.#replace({...this.#document, spareFilaments:spools});
      return structuredClone(spools);
    });
    this.#writing = write;
    return write;
  }

  async update(input: CompanionSettingsPatch): Promise<CompanionSettings> {
    const write = this.#writing.catch(() => undefined).then(async () => {
      const patch = CompanionSettingsPatchSchema.parse(input);
      if (patch.ai) throw new Error('AI choices belong to ModelAccessService');
      const previous = await this.load();
      const devices = structuredClone(previous.notifications?.devices ?? {});
      for (const [id, choices] of Object.entries(patch.notifications?.devices ?? {})) {
        devices[id] = {...devices[id], ...choices};
      }
      const next = CompanionSettingsSchema.parse({
        milestones: patch.milestones ?? previous.milestones,
        notifications: {mac: {...previous.notifications?.mac, ...patch.notifications?.mac}, devices},
        general: {...previous.general, ...patch.general},
      });
      await this.#replace({...this.#document, ...next});
      this.#cache = next;
      return structuredClone(next);
    });
    this.#writing = write;
    return write;
  }
}
