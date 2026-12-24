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

/** Realistic slicer defaults per material family when no installed slicer preset is available. */
export const FALLBACK_MATERIAL_DEFAULTS: Record<string, FilamentSlicerSettings> = {
  PLA: {
    nozzleTempInitial: 220, nozzleTemp: 220, nozzleTempMin: 190, nozzleTempMax: 240,
    bedTempTexturedInitial: 55, bedTempTextured: 55, bedTempSmoothInitial: 55, bedTempSmooth: 55,
    bedTempCoolInitial: 35, bedTempCool: 35, bedTempSuperTackInitial: 45, bedTempSuperTack: 45,
    chamberTemp: 0, softeningTemp: 55, flowRatio: 0.98, maxVolumetricSpeed: 21, diameterMm: 1.75, density: 1.24,
    fanMinSpeed: 60, fanMaxSpeed: 100, noCoolingFirstLayers: 1, fullFanSpeedLayer: 0, slowDownLayerTime: 8,
    slowDownMinSpeed: 20, overhangFanSpeed: 100, auxFanSpeed: 70, exhaustFanSpeed: 0, dryingTemp: 55, dryingHours: 8,
  },
  PETG: {
    nozzleTempInitial: 255, nozzleTemp: 255, nozzleTempMin: 230, nozzleTempMax: 270,
    bedTempTexturedInitial: 70, bedTempTextured: 70, bedTempSmoothInitial: 70, bedTempSmooth: 70,
    bedTempEngInitial: 70, bedTempEng: 70,
    chamberTemp: 0, softeningTemp: 70, flowRatio: 0.95, maxVolumetricSpeed: 12, diameterMm: 1.75, density: 1.27,
    fanMinSpeed: 10, fanMaxSpeed: 40, noCoolingFirstLayers: 3, fullFanSpeedLayer: 0, slowDownLayerTime: 8,
    slowDownMinSpeed: 20, overhangFanSpeed: 80, auxFanSpeed: 20, exhaustFanSpeed: 0, dryingTemp: 65, dryingHours: 8,
  },
  'PETG TRANSLUCENT': {
    nozzleTempInitial: 245, nozzleTemp: 245, nozzleTempMin: 230, nozzleTempMax: 265,
    bedTempTexturedInitial: 70, bedTempTextured: 70, bedTempSmoothInitial: 70, bedTempSmooth: 70,
    bedTempEngInitial: 70, bedTempEng: 70,
    chamberTemp: 0, softeningTemp: 70, flowRatio: 0.95, maxVolumetricSpeed: 6, diameterMm: 1.75, density: 1.27,
    fanMinSpeed: 10, fanMaxSpeed: 40, noCoolingFirstLayers: 3, fullFanSpeedLayer: 0, slowDownLayerTime: 8,
    slowDownMinSpeed: 20, overhangFanSpeed: 80, auxFanSpeed: 0, exhaustFanSpeed: 0, dryingTemp: 65, dryingHours: 8,
  },
  TPU: {
    nozzleTempInitial: 230, nozzleTemp: 230, nozzleTempMin: 200, nozzleTempMax: 250,
    bedTempTexturedInitial: 35, bedTempTextured: 35, bedTempSmoothInitial: 35, bedTempSmooth: 35,
    chamberTemp: 0, softeningTemp: 60, flowRatio: 1.0, maxVolumetricSpeed: 3.5, diameterMm: 1.75, density: 1.22,
    fanMinSpeed: 60, fanMaxSpeed: 100, noCoolingFirstLayers: 1, fullFanSpeedLayer: 0, slowDownLayerTime: 8,
    slowDownMinSpeed: 15, overhangFanSpeed: 100, auxFanSpeed: 50, exhaustFanSpeed: 0, dryingTemp: 70, dryingHours: 8,
  },
  ABS: {
    nozzleTempInitial: 270, nozzleTemp: 270, nozzleTempMin: 240, nozzleTempMax: 280,
    bedTempTexturedInitial: 90, bedTempTextured: 90, bedTempSmoothInitial: 90, bedTempSmooth: 90,
    bedTempEngInitial: 90, bedTempEng: 90,
    chamberTemp: 50, softeningTemp: 95, flowRatio: 0.95, maxVolumetricSpeed: 16, diameterMm: 1.75, density: 1.05,
    fanMinSpeed: 10, fanMaxSpeed: 40, noCoolingFirstLayers: 3, fullFanSpeedLayer: 0, slowDownLayerTime: 6,
    slowDownMinSpeed: 20, overhangFanSpeed: 80, auxFanSpeed: 0, exhaustFanSpeed: 0, dryingTemp: 80, dryingHours: 8,
  },
  ASA: {
    nozzleTempInitial: 260, nozzleTemp: 260, nozzleTempMin: 240, nozzleTempMax: 280,
    bedTempTexturedInitial: 100, bedTempTextured: 100, bedTempSmoothInitial: 100, bedTempSmooth: 100,
    bedTempEngInitial: 100, bedTempEng: 100,
    chamberTemp: 55, softeningTemp: 100, flowRatio: 0.95, maxVolumetricSpeed: 16, diameterMm: 1.75, density: 1.07,
    fanMinSpeed: 10, fanMaxSpeed: 30, noCoolingFirstLayers: 3, fullFanSpeedLayer: 0, slowDownLayerTime: 6,
    slowDownMinSpeed: 20, overhangFanSpeed: 60, auxFanSpeed: 0, exhaustFanSpeed: 0, dryingTemp: 80, dryingHours: 8,
  },
  PA: {
    nozzleTempInitial: 280, nozzleTemp: 280, nozzleTempMin: 260, nozzleTempMax: 300,
    bedTempTexturedInitial: 100, bedTempTextured: 100, bedTempEngInitial: 100, bedTempEng: 100,
    chamberTemp: 60, softeningTemp: 120, flowRatio: 0.96, maxVolumetricSpeed: 10, diameterMm: 1.75, density: 1.15,
    fanMinSpeed: 0, fanMaxSpeed: 20, noCoolingFirstLayers: 3, fullFanSpeedLayer: 0, slowDownLayerTime: 8,
    slowDownMinSpeed: 20, overhangFanSpeed: 40, auxFanSpeed: 0, exhaustFanSpeed: 0, dryingTemp: 80, dryingHours: 12,
  },
  PC: {
    nozzleTempInitial: 270, nozzleTemp: 270, nozzleTempMin: 250, nozzleTempMax: 290,
    bedTempTexturedInitial: 100, bedTempTextured: 100, bedTempEngInitial: 100, bedTempEng: 100,
    chamberTemp: 60, softeningTemp: 115, flowRatio: 0.96, maxVolumetricSpeed: 12, diameterMm: 1.75, density: 1.2,
    fanMinSpeed: 0, fanMaxSpeed: 20, noCoolingFirstLayers: 3, fullFanSpeedLayer: 0, slowDownLayerTime: 8,
    slowDownMinSpeed: 20, overhangFanSpeed: 50, auxFanSpeed: 0, exhaustFanSpeed: 0, dryingTemp: 80, dryingHours: 8,
  },
};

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
});
export type FilamentPresetsResponse = z.infer<typeof FilamentPresetsResponseSchema>;

/** Canonical polymer family for safety checks when applying a library profile to a live loaded spool. */
export function polymerFamily(material: string): string {
  const cleaned = material.trim().toUpperCase().replace(/\s+/g, ' ');
  if (/^PLA[- ]?(CF|GF)\b/.test(cleaned)) return 'PLA-CF';
  if (/^PETG[- ]?(CF|GF)\b/.test(cleaned)) return 'PETG-CF';
  if (/^ABS[- ]?(CF|GF)\b/.test(cleaned)) return 'ABS-GF';
  if (/^ASA[- ]?(CF|GF)\b/.test(cleaned)) return 'ASA-CF';
  if (/^(PA|PA6|PA12|PAHT)[- ]?(CF|GF)\b/.test(cleaned)) return 'PA-CF';
  if (/^PLA\b/.test(cleaned) || cleaned === 'PLA+') return 'PLA';
  if (/^PETG\b/.test(cleaned) || cleaned === 'PETG+') return 'PETG';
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

/** Fail-closed compatibility check: never slice e.g. ABS temperatures onto a loaded PLA spool. */
export function assertLibraryCompatibleWithLoaded(librarySpool: SpareFilament, loadedMaterial: string): void {
  const libFamily = polymerFamily(librarySpool.material);
  const loadedFamily = polymerFamily(loadedMaterial);
  if (libFamily !== loadedFamily) {
    throw new InvalidStateError(
      `“${librarySpool.name ?? librarySpool.material}” is a ${librarySpool.material} profile and can’t be used on a loaded ${loadedMaterial} spool. Choose a ${loadedMaterial} profile or load ${librarySpool.material}.`,
    );
  }
}

/** Convert a Filament Library spool into the real CustomFilamentSpec sent to slice_stl.custom_filaments. */
export function toCustomFilamentSpec(spool: SpareFilament): CustomFilamentSpec {
  const {colour, opacity} = normalizeLibraryColour(spool.colour, spool.opacity);
  const displayName = [spool.vendor, spool.name].filter(Boolean).join(' ').trim() || `${spool.material} (${colour})`;
  return {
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

/** Build a `set_ams_slot` MCP argument object for declaring a non-RFID AMS or external slot from a library spool. */
export function buildSetAmsSlotArgs(
  target: {amsId?: number; trayId?: number; external?: boolean; nozzle?: 'main' | 'deputy'},
  spool?: SpareFilament,
  clear = false,
): Record<string, unknown> {
  const slotArgs: Record<string, unknown> = target.external
    ? {slot: 'external', ...(target.nozzle ? {nozzle: target.nozzle} : {})}
    : {ams_id: target.amsId, tray_id: target.trayId};
  if (clear) return {...slotArgs, clear: true};
  if (!spool) throw new InvalidStateError('Choose a filament from your Filament Library to assign to this slot.');
  const {colour} = normalizeLibraryColour(spool.colour, spool.opacity);
  const fallback = FALLBACK_MATERIAL_DEFAULTS[polymerFamily(spool.material)] ?? FALLBACK_MATERIAL_DEFAULTS.PLA!;
  const tempMin = spool.settings?.nozzleTempMin ?? Math.max(170, (spool.settings?.nozzleTemp ?? fallback.nozzleTemp ?? 220) - 20);
  const tempMax = spool.settings?.nozzleTempMax ?? Math.min(300, (spool.settings?.nozzleTemp ?? fallback.nozzleTemp ?? 220) + 20);
  const clampedMin = Math.max(1, Math.min(300, Math.round(tempMin)));
  const clampedMax = Math.max(clampedMin, Math.min(300, Math.round(tempMax)));
  const trimmedName = spool.name?.trim();
  const trimmedVendor = spool.vendor?.trim();
  const spoolName = trimmedName
    ? (trimmedVendor && !trimmedName.toLowerCase().startsWith(trimmedVendor.toLowerCase()) ? `${trimmedVendor} ${trimmedName}` : trimmedName)
    : trimmedVendor;
  return {
    ...slotArgs,
    ...(spool.basePreset ? {filament_profile: spool.basePreset} : {}),
    ...(spool.filamentId ? {tray_info_idx: spool.filamentId} : !spool.basePreset ? {tray_info_idx: genericFilamentIdFor(spool.material)} : {}),
    tray_type: spool.material,
    color: colour,
    ...(spoolName ? {spool_name: spoolName.slice(0, 120)} : {}),
    nozzle_temp_min: clampedMin,
    nozzle_temp_max: clampedMax,
  };
}

function genericFilamentIdFor(material: string): string {
  switch (polymerFamily(material)) {
    case 'PLA': return 'GFL99';
    case 'PLA-CF': return 'GFL98';
    case 'PETG': return 'GFG99';
    case 'PETG-CF': return 'GFG98';
    case 'TPU': return 'GFU99';
    case 'ABS': return 'GFB99';
    case 'ASA': return 'GFB98';
    case 'PA': case 'PA-CF': return 'GFN99';
    case 'PC': return 'GFC99';
    case 'PVA': return 'GFS99';
    default: return 'GFL99';
  }
}
