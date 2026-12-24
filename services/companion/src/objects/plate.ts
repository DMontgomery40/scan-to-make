import {createHash} from 'node:crypto';
import {mkdtemp, realpath, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {isAbsolute, join, sep} from 'node:path';
import {arrangedParts, inspectModelFile, PrinterMcpError, readModelFile} from '@scan-to-make/printer-handoff';
import {projectTitle} from '../events/words.js';
import type {PrintHandoffServices} from '../print-handoff-http.js';
import {InvalidStateError} from './errors.js';
import type {ObjectStore, StmObject} from './store.js';

export type PlateItem = {id:string; updatedAtMs:number; filament:number};
const changed = () => new InvalidStateError('A selected project changed. Choose the projects again to use their latest designs.');

/** Copy only the selected, checked local revisions into a private workspace.
 * The printer service sees no writable path inside the original projects. */
export async function arrangePlate(items:PlateItem[], runner:PrintHandoffServices['runner'],
    read:(item:PlateItem) => Promise<{source:StmObject; bytes:Buffer}>) {
  if (!runner.makePlate) throw new InvalidStateError('This printer cannot arrange projects on one plate.');
  if (items.length < 2 || items.length > 64)
    throw new InvalidStateError('Select between 2 and 64 models for this plate.');
  const slots = new Set(items.map(i => i.filament));
  if (items.some(i => !Number.isSafeInteger(i.filament) || i.filament < 1 || i.filament > slots.size))
    throw new InvalidStateError('Choose a spool group for each project.');
  const signal = AbortSignal.timeout(150_000);
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'counterpart-plate-')));
  try {
    const parts: {name:string; path:string; filament:number}[] = [];
    const hashes: string[] = [];
    let total = 0;
    for (const [i, item] of items.entries()) {
      signal.throwIfAborted();
      const {source, bytes} = await read(item);
      const base = projectTitle(source).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0,110) || 'Project';
      let name = base;
      for (let suffix = 2; parts.some(p => p.name === name); suffix++) name = `${base} (${suffix})`;
      if ((total += bytes.length) > 256 * 1024 * 1024)
        throw new InvalidStateError('These projects are over 256 MB in total. Pick fewer projects for this plate.');
      const ext = source.current?.model.toLowerCase().endsWith('.3mf') ? '.3mf' : '.stl';
      const path = join(dir, `model-${i + 1}${ext}`);
      await writeFile(path, bytes, {flag:'wx', mode:0o600});
      hashes.push(createHash('sha256').update(bytes).digest('hex'));
      parts.push({name, path, filament:item.filament});
    }
    const outPath = join(dir, 'plate.3mf');
    await runner.makePlate({parts, outPath, signal});
    const bytes = await readModelFile(outPath);
    const info = inspectModelFile(bytes, '3mf', {origin:'pass'});
    if (info.plates.length !== 1 || info.plates[0]?.index !== 0 || info.plates[0].sliced)
      throw new InvalidStateError('These models didn’t make a single editable plate. Nothing was saved.');
    // A file can be replaced in place without changing the library timestamp.
    // Go through the same project lock and receipt checks a second time.
    for (const [i, item] of items.entries()) {
      signal.throwIfAborted();
      const source = await read(item);
      if (createHash('sha256').update(source.bytes).digest('hex') !== hashes[i]) throw changed();
    }
    signal.throwIfAborted();
    const names = parts.map(p => p.name);
    const filaments = Array.from({length:slots.size}, (_, i) =>
      ({name:parts.filter(p => p.filament === i + 1).map(p => p.name).join(' + ').slice(0,256)}));
    return {bytes, names, filaments};
  } catch (error) {
    if (error instanceof InvalidStateError) throw error;
    if (signal.aborted) throw new InvalidStateError('Arranging the plate took too long. Try fewer projects.');
    if (error instanceof PrinterMcpError && error.detail) throw new InvalidStateError(error.detail);
    throw new InvalidStateError('Couldn’t arrange these projects. Check their saved models and try again.');
  } finally {
    await rm(dir, {recursive:true, force:true});
  }
}

/** A revision of a shared plate must still describe the same editable spool groups. */
export async function checkPlateEdit(runner:PrintHandoffServices['runner'] | undefined,
    original:string, edited:string | undefined, groups:number, signal:AbortSignal) {
  const invalid = () => new InvalidStateError('The change didn’t preserve the projects and spool groups on this plate. Your plate is unchanged.');
  if (!runner?.modelPlates || !edited || !groups) throw invalid();
  const list = runner.modelPlates.bind(runner);
  const describe = async (modelPath:string) => {
    const parts = arrangedParts(await list({modelPath,thumbnails:false,signal}), groups);
    if (!parts) throw invalid();
    return JSON.stringify(parts);
  };
  if (await describe(original) !== await describe(edited)) throw invalid();
}

export async function plateSource(store:ObjectStore, item:PlateItem):Promise<StmObject> {
  const o = await store.get(item.id).catch(() => undefined);
  if (!o || o.updatedAtMs !== item.updatedAtMs) throw changed();
  const model = o.current?.model;
  const lower = model?.toLowerCase();
  if (!['ready','printed','confirmed','sent','failed'].includes(o.state) || o.current?.draft || o.print?.uncertain ||
      !(lower?.endsWith('.stl') || lower?.endsWith('.3mf')) || isAbsolute(model!) || model!.split('/').some(p => !p || p === '.' || p === '..'))
    throw new InvalidStateError('Choose finished projects with a saved STL or 3MF model and no unresolved print.');
  const root = await realpath(store.dir(o.id));
  if (await realpath(join(root, model!)) !== root + sep + model) throw changed();
  return o;
}
