import {createHash} from 'node:crypto';
import {projectPlates, selectedPlateIdentity} from './plates.js';
import type {StmObject} from './store.js';

/** One confirmation belongs to the unresolved send shown on the sheet. Two
 * screens can stay open while a retry ends in exactly the same state. Neither
 * a file hash nor the plate number distinguishes those attempts. */
export function printCheckId(object: StmObject): string | undefined {
  const print = object.print?.uncertain ? object.print : undefined;
  const selection = selectedPlateIdentity(object);
  const plate = selection && projectPlates(object).find(row => row.selected && row.uncertain);
  if (!print && !plate) return undefined;
  // A legacy report may predate printId. Its bundle survives restarts, and
  // the next attempt always gets a fresh printId, even on the same plate.
  return createHash('sha256').update(JSON.stringify([
    object.id, selection?.sha256, selection?.plateIndex,
    print?.printId ?? print?.bundleId, plate?.printId,
  ])).digest('hex');
}
