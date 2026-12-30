import type {PrinterSelection, PrinterSlicer} from '@scan-to-make/printer-handoff';
import type {StmObject} from './store.js';
import {designSliceKey, designSliceSlicerSchema, type DesignSlice, type DesignSliceMachine} from '../touchup/design-slices.js';
import type {TouchupResult} from '../touchup/runner.js';

type Process = Pick<NonNullable<StmObject['current']>,
  'designPrinterKey' | 'designSlices' | 'supports' | 'processIntent' | 'processSuggested'>;
type Binding = {modelHash:string; printerKey:string; selection?:PrinterSelection};
type Overrides = Pick<PrinterSlicer,'quality'|'strength'>;

export function designProcessIdentity(current?: Process): string {
  return JSON.stringify([current?.designPrinterKey, current?.designSlices, current?.processIntent,
    current?.processSuggested, current?.supports]);
}

/** A process-only change can keep the exact model. Merge plate by plate. An
 * explicit empty record cancels earlier defaults, including on a later pass. */
export function adoptProcess(result:TouchupResult & {designPrinterKey?:string}, modelHash:string,
    previous?:Process, allowSlices=true): Process {
  const entries = new Map<string,DesignSlice>();
  const priorKey = previous?.designPrinterKey;
  const prior = previous?.designSlices?.filter(entry => entry.sourceSha256 === modelHash);
  const incoming = allowSlices && result.designPrinterKey && (result.status === 'done' || result.status === 'unchanged')
    ? result.designSlices?.filter(entry => entry.sourceSha256 === modelHash) : undefined;
  const key = incoming?.length ? result.designPrinterKey : priorKey;
  if (allowSlices && key && priorKey === key)
    for (const entry of prior ?? []) entries.set(designSliceKey(entry),entry);
  for (const entry of incoming ?? []) {
    const parsed = designSliceSlicerSchema.safeParse(entry.slicer);
    if (!parsed.success) continue;
    const key = designSliceKey(entry);
    entries.delete(key);
    if (Object.keys(parsed.data).length) entries.set(key,{...entry,slicer:parsed.data});
  }
  const supports = result.supports ?? previous?.supports;
  const processIntent = result.processIntent ?? previous?.processIntent;
  const suggested = result.processIntent ? result.processSuggested : previous?.processSuggested;
  return {
    ...(entries.size && key ? {designPrinterKey:key,designSlices:[...entries.values()].sort((a,b)=>a.plateIndex-b.plateIndex)} : {}),
    ...(supports ? {supports} : {}),
    ...(processIntent ? {processIntent,...(suggested ? {processSuggested:true as const} : {})} : {}),
  };
}

function matchesMachine(machine:DesignSliceMachine|undefined, target:PrinterSelection|undefined):boolean {
  if (!machine) return true;
  if (machine.model && target?.model && machine.model.trim().toLowerCase() !== target.model.trim().toLowerCase()) return false;
  return machine.nozzleDiameterMm === undefined || target?.nozzleDiameterMm === undefined ||
    machine.nozzleDiameterMm === target.nozzleDiameterMm;
}

/** The printer service owns all preset numbers and machine checks. */
export function designedProcess(object:StmObject, source:Binding, overrides:Overrides = {}):PrinterSlicer {
  const current = object.current;
  if (!current || object.kind === 'published' || object.publishedSelection?.sliced) return {};
  const plate = object.publishedSelection?.plateIndex ?? 0;
  const candidates = !object.specimen && current.designPrinterKey === source.printerKey
    ? current.designSlices?.filter(record => record.plateIndex === plate && record.sourceSha256 === source.modelHash
      && matchesMachine(record.machine,source.selection)) : undefined;
  // A comparison may include more than one hardware setup. If the current
  // selection cannot distinguish them, do not choose by attempt order.
  const saved = candidates?.length === 1 ? candidates[0] : candidates?.find(record =>
    !!source.selection?.model && !!source.selection.nozzleDiameterMm &&
    !!record.machine?.model && record.machine.nozzleDiameterMm !== undefined);
  // Validate persisted data too. A design record cannot supply a feeder, extra
  // copies, profile paths, manual pauses or arbitrary device commands.
  const parsed = saved && designSliceSlicerSchema.safeParse(saved.slicer);
  const defaults:PrinterSlicer = parsed?.success ? parsed.data : {};
  if (overrides.quality || defaults.quality === 'standard') delete defaults.quality;
  if (overrides.quality) delete defaults.layerHeightMm;
  if (defaults.strength === 'standard') delete defaults.strength;
  if (overrides.strength) {
    const {wallLoops,sparseInfillDensity,strength} = defaults;
    if (wallLoops !== undefined || sparseInfillDensity !== undefined || strength)
      defaults.designMinimums = {
        ...(wallLoops !== undefined ? {wall_loops:wallLoops} : {}),
        ...(sparseInfillDensity !== undefined ? {sparse_infill_density:sparseInfillDensity} : {}),
        ...(strength ? {strength} : {}),
      };
    delete defaults.strength;
    delete defaults.wallLoops;
    delete defaults.sparseInfillDensity;
  }
  if (current.processIntent && !object.specimen && (!current.processSuggested || !defaults.processIntent))
    defaults.processIntent = current.processIntent;
  if (current.supports) {
    defaults.enableSupport = current.supports.enabled;
    delete defaults.supportType;
    if (current.supports.enabled && current.supports.type) defaults.supportType = current.supports.type;
  }
  return defaults;
}

/** The controls stay on Standard for the designed process. Show what that
 * choice used, including after a stored preview is reopened by another client. */
export function processExplanation(defaults: PrinterSlicer):string|undefined {
  const details = [
    defaults.layerHeightMm !== undefined ? `${defaults.layerHeightMm} mm layers` : defaults.quality && `${defaults.quality} layers`,
    defaults.wallLoops !== undefined && `${defaults.wallLoops} ${defaults.wallLoops === 1 ? 'wall' : 'walls'}`,
    defaults.sparseInfillDensity && `${defaults.sparseInfillDensity} infill`,
    defaults.strength && `${defaults.strength} strength`,
  ].filter(Boolean);
  if (details.length) return `Standard uses this design’s ${details.join(', ')}.`;
  return undefined;
}

