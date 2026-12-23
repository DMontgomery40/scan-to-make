import {mkdir, readFile, rename, rm, writeFile} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {dirname} from 'node:path';
import {z} from 'zod';
import {CompanionSettingsSchema, CompanionSettingsPatchSchema, type CompanionSettings, type CompanionSettingsPatch} from '@scan-to-make/contracts/counterpart';
import {InvalidStateError} from './objects/errors.js';

// Only the library editor and the design pass read these. No tray or
// destination IDs here. Spares cannot enter a print's spool mapping.
const label = (limit:number) => z.string().trim().min(1).max(limit).regex(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+$/u);
export const spareEdit = z.strictObject({
  id:z.uuid().optional(), material:label(48), colour:z.string().regex(/^#[a-fA-F0-9]{6}$/).transform(s => s.toUpperCase()), name:label(80).optional(),
});
const library = z.array(spareEdit.required({id:true})).max(256);
export type SpareFilament = z.infer<typeof library>[number];
export type SpareChange = {save:z.input<typeof spareEdit>} | {remove:string};

// General values are supplied by the Mac, never guessed by the companion. Empty notification
// maps mean the documented platform defaults; stored false values always remain explicit.
// The companion's own General choice, `autoUpdateMcps`, is on until the person turns it off (David, Nov 10: "ours
// should default to on"): a new install and a settings file from before it was added both read it as on.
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

  async spares(): Promise<SpareFilament[]> {
    await this.load();
    const parsed = library.safeParse(this.#document.spareFilaments ?? []);
    if (!parsed.success) throw new InvalidStateError('Couldn’t read your filament library. Your saved spools haven’t changed.');
    return parsed.data;
  }

  changeSpare(change:SpareChange): Promise<SpareFilament[]> {
    const write = this.#writing.catch(() => undefined).then(async () => {
      const spools = await this.spares();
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
