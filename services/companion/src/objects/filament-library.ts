import {createHash} from 'node:crypto';
import {z} from 'zod';
import {
  filamentOpacitySchema,
  filamentSlicerSettingsSchema,
  type CustomFilamentSpec,
  type FilamentOpacity,
  type FilamentSlicerSettings,
} from '@scan-to-make/printer-handoff';
import type {SpareFilament} from '../settings.js';
import {InvalidStateError} from './errors.js';

/** Normalize `#RRGGBB` / `#RRGGBBAA` with an explicit or inferred opacity. */
export function normalizeLibraryColour(colour: string, opacity?: FilamentOpacity): {colour: string; opacity: FilamentOpacity} {
  const raw = colour.trim().replace(/^#/, '').toUpperCase();
  const inferred: FilamentOpacity = opacity ?? (
    raw.length === 8
      ? (raw.slice(6, 8) === '00' ? 'clear' : Number.parseInt(raw.slice(6, 8), 16) < 0xf0 ? 'translucent' : 'opaque')
      : 'opaque'
  );
  if (inferred === 'clear') return {colour: '#00000000', opacity: 'clear'};
  const rgb = raw.slice(0, 6);
  if (inferred === 'translucent') {
    const existingAlpha = raw.length === 8 ? Number.parseInt(raw.slice(6, 8), 16) : 0x80;
    const alpha = existingAlpha > 0 && existingAlpha < 0xf0 ? existingAlpha : 0x80;
    return {colour: `#${rgb}${alpha.toString(16).toUpperCase().padStart(2, '0')}`, opacity: 'translucent'};
  }
  return {colour: `#${rgb}`, opacity: 'opaque'};
}

/** Derive per-material typical defaults strictly from the printer MCP's returned slicer presets. */
export function defaultsFromPresets(presets: readonly FilamentPreset[]): Record<string, FilamentSlicerSettings> {
  const out: Record<string, FilamentSlicerSettings> = {};
  const ordered = [...presets].sort((a, b) => Number(a.source !== 'system') - Number(b.source !== 'system'));
  for (const preset of ordered) {
    if (!preset.settings || !Object.keys(preset.settings).length) continue;
    const family = polymerFamily(preset.material);
    if (!out[family]) out[family] = preset.settings;
    if (preset.defaultOpacity === 'translucent') {
      const translucentKey = `${family} TRANSLUCENT`;
      if (!out[translucentKey]) out[translucentKey] = preset.settings;
    }
  }
  return out;
}

/** Pick the best matching slicer preset from the printer MCP for a given material family. */
export function matchPresetForMaterial(presets: readonly FilamentPreset[], material: string): FilamentPreset | undefined {
  const family = polymerFamily(material);
  const normalize = (v:string) => v.trim().toUpperCase().replace(/[ -]+/g,'-');
  const exact = presets.filter(p => normalize(p.material) === normalize(material));
  const matching = exact.length ? exact : presets.filter(p => polymerFamily(p.material) === family);
  if (!matching.length) return undefined;
  return matching.find(p => p.source === 'system' && /\bgeneric\b/i.test(p.displayName))
    ?? matching.find(p => p.source === 'system')
    ?? matching[0];
}

export const FilamentPresetSchema = z.object({
  id: z.string().min(1).max(200),
  displayName: z.string().min(1).max(120),
  vendor: z.string().min(1).max(80),
  material: z.string().min(1).max(48),
  source: z.enum(['system', 'user']),
  inherits: z.string().max(200).optional(),
  filamentId: z.string().max(32).optional(),
  defaultColour: z.string().regex(/^#[0-9A-Fa-f]{6}([0-9A-Fa-f]{2})?$/).optional(),
  defaultOpacity: filamentOpacitySchema,
  settings: filamentSlicerSettingsSchema,
});
export type FilamentPreset = z.infer<typeof FilamentPresetSchema>;

export const FilamentPresetsResponseSchema = z.object({
  contract: z.literal('counterpart/1'),
  slicer: z.string().min(1).max(64),
  model: z.string().max(64).optional(),
  nozzleDiameter: z.string().max(16).optional(),
  presets: z.array(FilamentPresetSchema).max(2000),
  matchedMaterial: z.string().trim().min(1).max(48).optional(),
  matchedPreset: FilamentPresetSchema.optional(),
  matchSupported: z.boolean().optional(), // Local handoff metadata, never sent to the MCP or clients.
});
export type FilamentPresetsResponse = z.infer<typeof FilamentPresetsResponseSchema>;

/** Canonical polymer family for safety checks when applying a library profile to a live loaded spool. */
export function polymerFamily(material: string): string {
  const cleaned = material.trim().toUpperCase().replace(/\s+/g, ' ');
  if (/^PLA[- ]?(CF|GF)\b/.test(cleaned)) return 'PLA-CF';
  if (/^PET[- ]?G[- ]?(CF|GF)\b/.test(cleaned)) return 'PETG-CF';
  if (/^ABS[- ]?(CF|GF)\b/.test(cleaned)) return 'ABS-GF';
  if (/^ASA[- ]?(CF|GF)\b/.test(cleaned)) return 'ASA-CF';
  if (/^(PA|PA6|PA12|PAHT)[- ]?(CF|GF)\b/.test(cleaned)) return 'PA-CF';
  if (/^PLA\b/.test(cleaned) || cleaned === 'PLA+') return 'PLA';
  if (/^PET[- ]?G\b/.test(cleaned) || cleaned === 'PETG+' || cleaned === 'PET-G+') return 'PETG';
  if (/^TPU\b/.test(cleaned)) return 'TPU';
  if (/^ABS\b/.test(cleaned)) return 'ABS';
  if (/^ASA\b/.test(cleaned)) return 'ASA';
  if (/^(PA|PA6|PA12|PAHT|NYLON)\b/.test(cleaned)) return 'PA';
  if (/^PC\b/.test(cleaned)) return 'PC';
  if (/^PVA\b/.test(cleaned)) return 'PVA';
  if (/^BVOH\b/.test(cleaned)) return 'BVOH';
  if (/^HIPS\b/.test(cleaned)) return 'HIPS';
  if (/^PP\b/.test(cleaned)) return 'PP';
  return cleaned;
}

export type Feed = NonNullable<CustomFilamentSpec['reportedFeed']> & {nozzle?:{flow:string}; colour?:string; opacity?:string};
function reportedFeed({material,filamentId,name,nameSource,profileSource}:Feed):Feed {
  return {material,...(filamentId?{filamentId}:{}),...(name&&nameSource?{name,nameSource}:{}),
    ...(profileSource?{profileSource}:{})};
}
type Reader = {feedCompatibility?:(input:Record<string,unknown>)=>Promise<unknown>};
/** Only local library IDs cross to the sheet. Keep the exact lookup inputs
 * beside the IDs through print preflight. Never accept a match from a client. */
export const checkedLibrary = Symbol('engine-resolved library labels');
export type CompatibleProfiles = {compatibleLibraryIds?:string[]; libraryFilamentId?:string; [checkedLibrary]?:{spools:ReadonlyMap<string,string>;feed:Feed} | "unavailable"};

export function libraryLabel({name,material,source,vendor,filamentId,basePreset,finish,opacity,settings,colour}:SpareFilament) {
  return {name,material,source,vendor,filamentId,basePreset,finish,opacity,colour,
    ...(settings?.diameterMm?{strandMm:settings.diameterMm}:{})};
}

export async function checkLibraryProfiles(runner:Reader|undefined, loaded:readonly Feed[], spares:readonly SpareFilament[], link=false):Promise<CompatibleProfiles[]> {
  if(!runner?.feedCompatibility || !loaded.length || !spares.length)return [];
  const sparesOnHand=spares.map(libraryLabel);
  const result=await runner.feedCompatibility({
    loaded:loaded.map(t=>({...reportedFeed(t),...(t.nozzle?.flow?{toolFlow:t.nozzle.flow}:{}),
      ...(t.colour ? {colour:t.colour, ...(t.name?{name:t.name}:{}), ...(t.opacity ? {opacity:t.opacity} : {})} : {})})),
    sparesOnHand,...(link?{link}:{}),
  });
  // A server predating this capability returns undefined. An explicit empty
  // match set on a current server must survive all the way to each client.
  if(result===undefined)return [];
  const parsed=z.object({status:z.literal('feed_classes'),indices:z.array(
    z.array(z.number().int().min(0).max(spares.length-1)).max(spares.length)
  ).length(loaded.length), matches:z.array(z.number().int().min(0).max(spares.length-1).nullable()).length(loaded.length).optional()}).safeParse(result);
  if(!parsed.success)throw new InvalidStateError('The printer service returned incomplete filament choices. Reload your spools.');
  const snapshot=new Map(spares.map((s,i)=>[s.id,JSON.stringify(sparesOnHand[i])]));
  // Compatibility authorizes a profile. A unique display match only tells the library
  // where to show it. Neither proves which physical roll was calibrated.
  const {matches}=parsed.data;
  return parsed.data.indices.map((row,i)=>{
    const index=matches?.[i];
    const equivalent=index!=null && row.includes(index) && matches!.indexOf(index)===matches!.lastIndexOf(index)
      ? spares[index]?.id : undefined;
    return {compatibleLibraryIds:row.map(k=>spares[k]!.id),
      ...(equivalent?{libraryFilamentId:equivalent}:{}),
      [checkedLibrary]:{spools:snapshot,feed:reportedFeed(loaded[i]!)}};
  });
}

/** Fail-closed compatibility check: never slice e.g. ABS temperatures onto a loaded PLA spool. */
export function assertLibraryCompatibleWithLoaded(librarySpool: SpareFilament, loadedMaterial: string, result?: CompatibleProfiles): void {
  const snapshot = result?.[checkedLibrary];
  if (snapshot==='unavailable') throw new InvalidStateError('The printer service could not check library profiles. Reload your spools or use the printer default.');
  if (snapshot && snapshot.spools.get(librarySpool.id) !== JSON.stringify(libraryLabel(librarySpool)))
    throw new InvalidStateError('The Filament Library profile changed. Reopen Print and check your spool.');
  const compatible = snapshot ? result?.compatibleLibraryIds?.includes(librarySpool.id)
    : polymerFamily(librarySpool.material) === polymerFamily(loadedMaterial);
  if (!compatible) {
    throw new InvalidStateError(
      `“${librarySpool.name ?? librarySpool.material}” is a ${librarySpool.material} profile and can’t be used on a loaded ${loadedMaterial} spool. Choose a ${loadedMaterial} profile or load ${librarySpool.material}.`,
    );
  }
}

export function spareDisplayName(spool: SpareFilament): string {
  const name = spool.name?.trim();
  const vendor = spool.vendor?.trim();
  if (name) {
    if (vendor && !name.toLowerCase().startsWith(vendor.toLowerCase())) return `${vendor} ${name}`;
    return name;
  }
  return [vendor, spool.material.trim()].filter(Boolean).join(' ') || spool.material.trim();
}

/** Nominal strand gauge (mm) for a library spare: explicit setting, explicit mm label, else 1.75 mm. */
export function spareStrandMm(spool: SpareFilament): number {
  const explicit = spool.settings?.diameterMm;
  if (typeof explicit === 'number' && Number.isFinite(explicit) && explicit >= 1.5) return explicit;
  const text = [spool.name, spool.material, spool.basePreset].filter(Boolean).join(' ');
  const match = text.match(/(?:^|[ (])([12]\.\d{1,2})\s*mm(?:\b|$)/i);
  if (match && Number(match[1]) >= 1.5) return Number(match[1]);
  return 1.75;
}

const normSpareKey = (value: string) =>
  value.trim().replace(/[®™]/g, '').replace(/[\s_/-]+/g, ' ').toLowerCase();

/**
 * Match a design's declared material string against the user's complete Filament Library without
 * ever using mere polymer similarity. Returns `unique` only when one spare unambiguously matches,
 * `ambiguous` when multiple similar spares match (so the user confirms intention), or `none`.
 */
export function matchLibrarySpares(
  query: string | undefined,
  library: readonly SpareFilament[],
): {kind: 'unique'; spool: SpareFilament} | {kind: 'ambiguous'; spools: SpareFilament[]} | {kind: 'none'} {
  const q = query ? normSpareKey(query) : '';
  if (!q || !library.length) return {kind: 'none'};

  const exactMatches = library.filter(spool => {
    const full = normSpareKey(spareDisplayName(spool));
    const name = spool.name ? normSpareKey(spool.name) : '';
    const qualified = normSpareKey([
      spool.vendor,
      spool.material,
      spool.opacity === 'translucent' ? 'translucent' : spool.opacity === 'clear' ? 'clear' : undefined,
      spool.finish,
    ].filter(Boolean).join(' '));
    return full === q || (name && name === q) || (qualified && qualified === q);
  });
  if (exactMatches.length === 1) return {kind: 'unique', spool: exactMatches[0]!};
  if (exactMatches.length > 1) return {kind: 'ambiguous', spools: exactMatches};

  // Secondary check: every query token must appear as a whole token in the spare's full identity,
  // and polymer family must agree when the query names a polymer. Never widen a specific query
  // (e.g. brand/colour/grade) to an unrelated roll of the same polymer.
  const qTokens = q.split(' ').filter(Boolean);
  if (qTokens.length < 2) return {kind: 'none'};
  const qFamily = polymerFamily(q);
  const qHasFamily = qFamily !== q.toUpperCase();
  const tokenMatches = library.filter(spool => {
    if (qHasFamily && polymerFamily(spool.material) !== qFamily) return false;
    const descriptor = normSpareKey([
      spool.vendor,
      spool.name,
      spool.material,
      spool.finish,
      spool.opacity === 'translucent' ? 'translucent' : spool.opacity === 'clear' ? 'clear' : undefined,
    ].filter(Boolean).join(' '));
    const words = new Set(descriptor.split(' ').filter(Boolean));
    return qTokens.every(token => words.has(token));
  });
  if (tokenMatches.length === 1) return {kind: 'unique', spool: tokenMatches[0]!};
  if (tokenMatches.length > 1) return {kind: 'ambiguous', spools: tokenMatches};
  return {kind: 'none'};
}

/** Convert a Filament Library spool into the real CustomFilamentSpec sent to slice_stl.custom_filaments. */
export function toCustomFilamentSpec(spool: SpareFilament, approved?:CompatibleProfiles): CustomFilamentSpec {
  const verified=approved?.[checkedLibrary];
  if(verified)assertLibraryCompatibleWithLoaded(spool,verified==='unavailable'?spool.material:verified.feed.material,approved);
  const {colour, opacity} = normalizeLibraryColour(spool.colour, spool.opacity);
  const displayName = [spool.vendor, spool.name].filter(Boolean).join(' ').trim() || `${spool.material} (${colour})`;
  return {
    ...(verified && verified!=='unavailable' ? {reportedFeed:verified.feed} : {}),
    name: displayName.slice(0, 120),
    material: spool.material,
    colour,
    opacity,
    ...(spool.basePreset ? {basePreset: spool.basePreset} : {}),
    ...(spool.vendor ? {vendor: spool.vendor} : {}),
    ...(spool.filamentId ? {filamentId: spool.filamentId} : {}),
    ...(spool.settings && Object.keys(spool.settings).length ? {settings: spool.settings} : {}),
  };
}

/** Deterministic fingerprint for a library spool's compiled slicer spec. */
export function libraryFilamentFingerprint(spool: SpareFilament): string {
  const spec = toCustomFilamentSpec(spool);
  const canonical = (value: unknown): unknown => Array.isArray(value) ? value.map(canonical)
    : value && typeof value === 'object'
      ? Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, canonical(v)]))
      : value;
  return createHash('sha256').update(JSON.stringify(canonical(spec))).digest('hex');
}

/** Build a `set_ams_slot` MCP argument object for declaring a non-RFID AMS or external slot from a library spool.
 * Delegates filament ID and temperature-range defaults to the printer MCP via `filament_profile` whenever a slicer
 * preset is known, and fails closed instead of synthesizing printer-specific IDs or unrelated polymer defaults. */
export function buildSetAmsSlotArgs(
  target: {amsId?: number; trayId?: number; external?: boolean; nozzle?: 'main' | 'deputy'},
  spool?: SpareFilament,
  clear = false,
  matchedPreset?: FilamentPreset,
): Record<string, unknown> {
  const slotArgs: Record<string, unknown> = target.external
    ? {slot: 'external', ...(target.nozzle ? {nozzle: target.nozzle} : {})}
    : {ams_id: target.amsId, tray_id: target.trayId};
  if (clear) return {...slotArgs, clear: true};
  if (!spool) throw new InvalidStateError('Choose a filament from your Filament Library to assign to this slot.');
  const {colour} = normalizeLibraryColour(spool.colour, spool.opacity);
  const filamentProfile = spool.basePreset?.trim() || matchedPreset?.id;
  const filamentId = spool.filamentId?.trim();
  if (!filamentProfile && !filamentId) {
    throw new InvalidStateError(
      `“${spool.name ?? spool.material}” has no slicer preset or filament ID. Pick a base preset in Filament Library before assigning it to a printer slot.`,
    );
  }
  const hasExplicitTemp = spool.settings?.nozzleTempMin !== undefined
    || spool.settings?.nozzleTempMax !== undefined
    || spool.settings?.nozzleTemp !== undefined;
  let tempRange: {nozzle_temp_min: number; nozzle_temp_max: number} | undefined;
  if (hasExplicitTemp) {
    // A single declared point is not evidence for 20 more degrees. Forward only the supplied bounds.
    const tempMin = spool.settings?.nozzleTempMin ?? spool.settings?.nozzleTemp ?? spool.settings!.nozzleTempMax!;
    const tempMax = spool.settings?.nozzleTempMax ?? spool.settings?.nozzleTemp ?? tempMin;
    if (tempMin > tempMax) throw new InvalidStateError('Check the nozzle temperature and range in Filament Library. The maximum is below the minimum.');
    tempRange = {nozzle_temp_min:tempMin, nozzle_temp_max:tempMax};
  } else if (!filamentProfile) {
    throw new InvalidStateError(
      `“${spool.name ?? spool.material}” has no nozzle temperature range or slicer preset. Set its temperatures or base preset in Filament Library before assigning it to a slot.`,
    );
  }
  const trimmedName = spool.name?.trim();
  const trimmedVendor = spool.vendor?.trim();
  const spoolName = trimmedName
    ? (trimmedVendor && !trimmedName.toLowerCase().startsWith(trimmedVendor.toLowerCase()) ? `${trimmedVendor} ${trimmedName}` : trimmedName)
    : trimmedVendor;
  const normalizedMaterial = spool.material.trim().replace(/^PET[- ]G(?=$|[\s+_/-])/i, 'PETG');
  const trayType = matchedPreset?.material?.trim()
    || (/^PETG\b/i.test(normalizedMaterial) && !/^PETG[- ]?(CF|GF)\b/i.test(normalizedMaterial) ? 'PETG' : normalizedMaterial);
  return {
    ...slotArgs,
    ...(filamentProfile ? {filament_profile: filamentProfile} : {}),
    ...(filamentId ? {tray_info_idx: filamentId} : {}),
    tray_type: trayType,
    color: colour,
    ...(spoolName ? {spool_name: spoolName.slice(0, 120)} : {}),
    ...(tempRange ?? {}),
  };
}
