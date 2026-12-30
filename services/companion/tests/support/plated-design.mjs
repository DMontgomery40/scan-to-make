// A design the code engine laid out on more than one plate, as a pass leaves it: the run's own 3MF and what its receipt
// (`cad-result.json`, bambu-printer-mcp cad_run `three_mf_project`) says that file holds.
import {createHash} from 'node:crypto';
import {createRequire} from 'node:module';
import {mkdir, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {prepareTouchupPass} from '../../dist/touchup/inputs.js';
import {runTouchupWorker} from '../../dist/touchup/runner.js';

const {unzipSync, zipSync, strToU8} = createRequire(new URL('../../../printer-handoff/package.json', import.meta.url))('fflate');
export const STL = 'solid x\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 1 0 0\nvertex 0 1 0\nendloop\nendfacet\nendsolid x\n';

/**
 * One part on each plate, each on a filament of its own (its number, unless `extruders` says); `names` are the parts. The
 * receipt says what reading the file back does, as the MCP's own: a plate the file leaves unnamed is "Plate N".
 * `settings: false` is a project that keeps no filament settings. `mark` makes another file of the same layout.
 */
export function platedDesign(names = ['stand', 'pads'], {mark = '', plateNames = [], extruders = names.map((_, i) => i + 1), settings = true} = {}) {
  const each = make => names.map((name, i) => make(name, i + 1)).join('');
  const bytes = Buffer.from(zipSync({'[Content_Types].xml': strToU8('<Types/>'),
    '3D/3dmodel.model': strToU8(`<model><!--${mark}--><resources>${each((_, id) => `<object id="${id}"><mesh/></object>`)}</resources><build>${each((_, id) => `<item objectid="${id}"/>`)}</build></model>`),
    'Metadata/model_settings.config': strToU8(`<config>${each((name, id) => `<object id="${id}"><metadata key="name" value="${name}"/><metadata key="extruder" value="${extruders[id - 1]}"/>`
      + `<part id="${id}" subtype="normal_part"><metadata key="name" value="${name}"/><metadata key="extruder" value="${extruders[id - 1]}"/></part></object>`)}${each((_, id) =>
      `<plate><metadata key="plater_id" value="${id}"/><metadata key="plater_name" value="${plateNames[id - 1] ?? ''}"/><model_instance><metadata key="object_id" value="${id}"/></model_instance></plate>`)}</config>`),
    // One entry per filament, no colour or material of its own: those are the pass's to declare.
    ...(settings ? {'Metadata/project_settings.config': strToU8(JSON.stringify({filament_colour: names.map(() => '')}))} : {})}, {mtime: new Date('2026-01-01T00:00:00Z')}));
  return {bytes, project: {base: null, changes: [], plate_count: names.length, plates: names.map((name, index) => ({index, name: plateNames[index] ?? `Plate ${index + 1}`, build_items: [index],
    parts: [{object_id: index + 1, build_object_id: index + 10, name, filament: extruders[index]}], filaments: [{index: extruders[index], name}]}))}};
}

/** The same design on the plates with these file indices (from 0), as an edit leaves it once the others are gone. Name its plates. */
export function onPlates({bytes, project}, indices) {
  const files = unzipSync(bytes), name = 'Metadata/model_settings.config';
  let n = 0;
  files[name] = strToU8(Buffer.from(files[name]).toString('utf8').replace(/key="plater_id" value="\d+"/g, () => `key="plater_id" value="${indices[n++] + 1}"`));
  return {bytes: Buffer.from(zipSync(files, {mtime: new Date('2026-01-01T00:00:00Z')})), project: {...project, plates: project.plates.map((plate, i) => ({...plate, index: indices[i]}))}};
}

/**
 * `runTouchup` for a service: each pass is a code pass over the run that left the next of `designs`, read by the real
 * runner. `parameters` is what its script ran with, and `receipt` what its receipt says besides (cad/1: `purpose`, `ready`,
 * `final: false` for a run the worker didn't mark, with the MCP's reasons).
 */
export function codePasses(root, designs) {
  let n = 0;
  return async input => {
    const design = designs[Math.min(n, designs.length - 1)];
    const pass = await prepareTouchupPass({root: join(root, `pass-${++n}`), objectId: 'design', scan: [], photos: [], requirePhotos: false});
    const run = join(pass.dir, 'cad', 'cad-holder-1'), at = name => join(run, name);
    await mkdir(run, {recursive: true});
    await writeFile(at('holder.py'), design.script ?? `# design ${n}`);
    if (design.inputsText !== undefined) {
      await writeFile(at('holder.inputs.json'), design.inputsText);
    } else if (design.inputs) {
      await mkdir(at('inputs'));
      const listed = {};
      for (const [alias, bytes] of Object.entries(design.inputs)) {
        listed[alias] = at('inputs/' + alias + '.stl');
        await writeFile(listed[alias], bytes);
      }
      await writeFile(at('holder.inputs.json'), JSON.stringify(listed));
    }
    await writeFile(at('holder.parameters.json'), JSON.stringify(design.parameters ?? {}));
    await writeFile(at('holder.stl'), design.stl ?? STL);
    await writeFile(at('front.png'), 'front');
    if (design.bytes) await writeFile(at('holder.3mf'), design.bytes);
    if (design.step) await writeFile(at('holder.step'), design.step);
    await writeFile(at('cad-result.json'), JSON.stringify({status: 'completed', final: true, valid: true, completed_at: new Date().toISOString(),
      script: at('holder.py'), parameters: at('holder.parameters.json'), stl: at('holder.stl'), renders: {front: at('front.png')},
      ...(design.step ? {step: at('holder.step')} : {}),
      ...(design.bytes ? {three_mf: at('holder.3mf')} : {}), ...(design.project ? {three_mf_project: design.project} : {}), ...(design.inputs || design.inputsText !== undefined ? {input_manifest:at('holder.inputs.json')} : {}), ...design.receipt}));
    const answer = design.answer ?? {status: 'done', summary: 'Made.', ...(design.colours ? {parts: design.colours} : {})};
    const worker = async () => ({toolCalls: 1, stderrTail: '', exitCode: 0, seconds: 1, publicText: text => text, ...(design.limit ? {stopReason: 'time limit', limit: design.limit, sessionId: 'session-1'} : {}),
      resultEvent: {type: 'result', structured_output: answer}});
    // The mesh every one of these passes starts from is the mesh it leaves, so `sameMesh` is a pass that says nothing changed.
    const result = await runTouchupWorker({command: '/c', args: [], env: {}, cwd: pass.dir, mcpConfigPath: '', mcpConfig: {mcpServers: {}}, engine: 'code', worker}, pass,
      {onProgress: input.onProgress, ...(design.sameMesh ? {inputStlSha256: createHash('sha256').update(STL).digest('hex')} : {})});
    // Another file put in its place once the runner has checked it, before the project keeps it.
    if (design.swapped) await writeFile(result.parts, design.swapped);
    return {...result, passDir: pass.dir, engine: 'code'};
  };
}
