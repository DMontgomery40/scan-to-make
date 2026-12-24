// A design the code engine laid out on more than one plate prints any of them, chosen where a published model's plates
// are (Forester phone holder, Dec 23: its second plate was in the file and nothing could reach it). The plates are its
// file's own, once the receipt says the very same ones, and bound to those bytes; the design stays editable and its
// versions stay as they were.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createServer} from 'node:http';
import {existsSync} from 'node:fs';
import {mkdir, readFile, readdir, rm, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {InMemoryElicitationRelay} from '@scan-to-make/printer-handoff';
import {ObjectStore} from '../dist/objects/store.js';
import {ObjectService} from '../dist/objects/service.js';
import {createObjectRoutes, publicObject} from '../dist/objects/http.js';
import {createControlDispatcher} from '../dist/local-control-services.js';
import {designPlates} from '../dist/touchup/code-engine.js';
import {mcpPlates} from './support/shown-print.mjs';
import {codePasses, onPlates, platedDesign} from './support/plated-design.mjs';
import {tempDir} from './support/temp.mjs';

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const NAMES = {plateNames: ['Stand', 'Pads']};
/** A service whose passes leave `designs`, in order, with a printer MCP that lists plates and meshes parts. */
async function setup(t, designs, {start = true, modelPlates = mcpPlates, meshing = () => {}} = {}) {
  const root = await tempDir('design-plates-');
  const meshed = [];
  const modelParts = async ({modelPath, outputDir}) => {
    meshing(); meshed.push(modelPath);
    const {plates} = await mcpPlates({modelPath}), folder = join(outputDir, 'meshes');
    await mkdir(folder);
    const parts = [];
    for (const plate of plates) {
      const stlPath = join(folder, `${plate.index}.stl`);
      await writeFile(stlPath, `solid p\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 1 0 0\nvertex 0 1 0\nendloop\nendfacet\nendsolid p\n`);
      parts.push({id: `${plate.index}/1`, name: plate.objects[0] ?? `part ${plate.index}`, plate: plate.index, filament:plate.filaments[0]?.index, stlPath});
    }
    return {parts, skipped: []};
  };
  const services = [];
  t.after(async () => { for (const service of services) await service.close(); await rm(root, {recursive: true, force: true, maxRetries: 10, retryDelay: 20}); });
  const open = () => {
    const service = new ObjectService({store: new ObjectStore(join(root, 'objects')), runTouchup: codePasses(join(root, `passes-${services.length}`), designs), stlInfo: async () => [1, 2, 3], claudePath: '/unused',
      handoff: {backend: 'bambu-printer-mcp', process: {command: '/usr/bin/true'}}, events: {emit: async () => {}},
      print: {services: {store: undefined, relay: new InMemoryElicitationRelay({timeoutMs: 1000}), runner: {backend: 'bambu-printer-mcp', modelPlates, modelParts, runBundle: async () => { throw new Error('unused'); }}}}});
    services.push(service);
    return service;
  };
  const f = {root, store: new ObjectStore(join(root, 'objects')), service: open(), meshed, reopen: async () => { await f.service.close(); f.service = open(); return f.service; }};
  f.settle = async id => { await f.service.settled(id); await f.service.partsMeshed(); return f.service.get(id); };
  f.object = await f.service.create('A phone holder for the Forester', 'fit');
  if (start) { await f.service.start(f.object.id); f.object = await f.settle(f.object.id); }
  f.shown = async () => publicObject(await f.service.get(f.object.id));
  f.correct = async (words = 'A little taller') => { await f.service.correct(f.object.id, words); return f.settle(f.object.id); };
  /** As the monitor leaves a print of the chosen plate that ended this way. */
  f.printed = (sha, plateIndex, endState = 'done') => f.store.update(f.object.id, o => ({...o, state: endState === 'done' ? 'printed' : 'failed',
    print: {bundleId: `b${plateIndex}`, printId: `p${plateIndex}-${endState}`, versionId: o.versions.at(-1).id, plate: {sha256: sha, plateIndex}, live: {state: endState}, monitor: {phase: 'ended', endState}}}));
  return f;
}
const chosen = object => object.plates.map(plate => [plate.plateIndex, plate.name, plate.selected, plate.status]);

test('a two-plate design is chosen through the same plate controls as a published file, on the Mac socket and over HTTP', async t => {
  const two = platedDesign(['stand', 'pads'], NAMES);
  const f = await setup(t, [two]);
  const first = await f.shown();
  assert.equal(first.kind, 'fit', 'still a design, not a published file');
  assert.equal(first.state, 'ready');
  assert.deepEqual(chosen(first), [[0, 'Stand', true, 'not-printed'], [1, 'Pads', false, 'not-printed']]);
  assert.deepEqual(first.plates.map(plate => plate.id), [`${sha256(two.bytes)}:0`, `${sha256(two.bytes)}:1`], 'each names the bytes it is a plate of');
  assert.equal(first.files, undefined, 'no published originals are made up for it');

  const dispatch = createControlDispatcher({auth: {}, companionVersion: 'test', objects: f.service});
  const second = (await dispatch('objects.selectPlate', {id: f.object.id, fileIndex: 0, plateIndex: 1})).object;
  assert.deepEqual(chosen(second), [[0, 'Stand', false, 'not-printed'], [1, 'Pads', true, 'not-printed']]);
  assert.equal(second.state, 'ready');
  for (const key of ['model', 'renders', 'design', 'parts', 'plateFile', 'sizeMm']) assert.deepEqual(second.current[key], first.current[key], `choosing a plate keeps the design's ${key}`);
  assert.equal(first.current.parts.length, 2); assert.equal(first.current.renders.length, 1);
  assert.match(first.current.design.script, /^current\/design\//);
  assert.deepEqual(second.versions, first.versions, 'and is no new version');
  assert.equal(f.meshed.length, 1, 'nor a reason to mesh the parts again');
  await assert.rejects(dispatch('objects.selectPlate', {id: f.object.id, fileIndex: 0, plateIndex: 2}), /Choose a plate in this model/);
  await assert.rejects(dispatch('objects.selectPlate', {id: f.object.id, fileIndex: 1, plateIndex: 0}), /Choose a plate in this model/);

  assert.deepEqual(chosen(publicObject(await (await f.reopen()).get(f.object.id))), chosen(second), 'the choice outlives a restart');

  const routes = createObjectRoutes(f.service), scopes = [];
  const server = createServer((request, response) => void routes.handle(request, response, async scope => { scopes.push(scope); }, name => request.headers[name]));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/v1/objects/${f.object.id}`;
  const select = body => fetch(`${url}/plate-selection`, {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify(body)});
  const back = await select({fileIndex: 0, plateIndex: 0});
  assert.equal(back.status, 200);
  assert.deepEqual(chosen((await back.json()).object), chosen(first));
  assert.equal((await select({fileIndex: 0, plateIndex: 2})).status, 409);
  assert.deepEqual(chosen((await (await fetch(url)).json()).object), chosen(first), 'a refused choice changes nothing');
  assert.deepEqual(scopes, ['captures:import', 'captures:import', 'projects:read']);
});

test('one plate, an MCP that lists none, and a receipt that disagrees with its file all print as before', async t => {
  t.mock.method(console, 'error', () => {});
  const one = platedDesign(['stand']), two = platedDesign();
  const words = 'Counterpart couldn’t match this design’s plates to its file, so only its first plate can be printed.';
  for (const [name, design, said] of [['one plate', one], ['an older MCP', {bytes: two.bytes}], ['a project with no plates', {bytes: two.bytes, project: {base: null, changes: []}}],
    ['a receipt for another file', {bytes: two.bytes, project: platedDesign(['a', 'b', 'c']).project}, words],
    ['a receipt with the names on the wrong plates', {bytes: platedDesign(['stand', 'pads'], NAMES).bytes, project: platedDesign(['stand', 'pads'], {plateNames: ['Pads', 'Stand']}).project}, words]]) {
    const f = await setup(t, [design]), object = await f.shown();
    assert.equal(object.state, 'ready', name);
    assert.equal(object.current.model, 'current/model.3mf', `${name}: the design is kept either way`);
    assert.ok(!('plates' in object), `${name}: nothing to choose, so no client shows a picker`);
    assert.equal(object.publishedSelection, undefined, name);
    assert.equal(object.current.plateFile, undefined, name);
    await assert.rejects(f.service.selectPlate(f.object.id, 0, 0), /Choose a plate in this model/);
    assert.deepEqual((await f.service.get(f.object.id)).passes[0].activity?.map(item => item.text).filter(text => text.includes('plate')) ?? [], said ? [said] : [], name);
  }
});

test('the plates are the inspected file’s own, and only when the receipt says the very same ones', () => {
  const plate = (index, name) => ({index, name, objects: [`object ${index}`], sliced: false});
  const file = {sha256: 'f'.repeat(64), plates: [plate(0, 'Stand'), plate(1, 'Plate 2')]};
  const row = (index, name = file.plates[index]?.name, extra = {}) => ({index, name, parts: [{name: 'whatever the receipt says'}], ...extra});
  assert.deepEqual(designPlates({plate_count: 2, plates: [row(1), row(0)]}, file), {sha256: file.sha256, plates: file.plates}, 'in the file’s order, with the file’s objects');
  for (const project of [undefined, null, 'x', {}, {plates: null}]) assert.equal(designPlates(project, file), undefined);
  const refused = (project, of = file) => assert.throws(() => designPlates(project, of), /not the ones in its file/, JSON.stringify(project));
  // Names on the wrong plates, or one the file doesn't give: the label a person would pick by.
  refused({plates: [row(0, 'Plate 2'), row(1, 'Stand')]});
  refused({plates: [row(0), row(1, 'Pads')]}); refused({plates: [row(0), {index: 1}]}); refused({plates: [row(0), row(1, 2)]});
  for (const plates of [[], 'x', [row(0)], [row(0), row(0)], [row(0), row(2)], [row(0), row(1), row(2)], [row(0), row('1', 'Plate 2')], [row(0), null], [row(0), row(1.5)]]) refused({plates});
  refused({plates: [row(0), row(1)]}, {...file, plates: [...file.plates, plate(2, 'Spare')]});
  refused({plate_count: 3, plates: [row(0), row(1)]});
  refused({plates: [row(0), row(1)]}, {...file, plates: [file.plates[0], {...file.plates[1], sliced: true}]});
  assert.equal(designPlates({plates: [row(0)]}, {...file, plates: [plate(0, 'Plate 1')]}), undefined, 'one plate has nothing to choose');
});

test('a plate left on its own keeps the number its file gives it, once the receipt says the same', () => {
  const plate = (index, extra = {}) => ({index, name: 'Pads', objects: ['pads'], sliced: false, ...extra});
  const file = (...plates) => ({sha256: 'f'.repeat(64), plates}), said = (index, name = 'Pads', extra = {}) => ({plate_count: 1, plates: [{index, name}], ...extra});
  assert.deepEqual(designPlates(said(2), file(plate(2))), file(plate(2)));
  assert.equal(designPlates(said(0), file(plate(0))), undefined, 'the first is what prints with nothing chosen');
  for (const [project, of] of [[said(0), file(plate(2))], [said(2, 'Stand'), file(plate(2))], [said(2, 'Pads', {plate_count: 3}), file(plate(2))],
    [said(2), file(plate(2, {sliced: true}))], [said(2), file(plate(0), plate(2))], [{plates: []}, file(plate(2))]])
    assert.throws(() => designPlates(project, of), /not the ones in its file/, JSON.stringify([project, of.plates]));
});

test('a file that changes after its plates were checked fails the pass and leaves the design as it was', async t => {
  t.mock.method(console, 'error', () => {});
  const v1 = platedDesign(), v2 = platedDesign(['stand', 'pads'], {mark: 'taller'}), other = platedDesign(['stand', 'pads'], {mark: 'swapped in'});
  const words = 'This design’s file changed while Counterpart was saving it, so nothing from this pass was kept. Ask for it again.';
  const f = await setup(t, [{...v1, swapped: other.bytes}, v1, {...v2, swapped: other.bytes}, {...v2, sameMesh: true, swapped: Buffer.from('gone')}, v2]);
  assert.equal(f.object.state, 'failed'); assert.equal(f.object.failure, words);
  assert.equal(f.object.current, undefined, 'a first design is not kept with one plate to print');
  const files = async () => { const found = {}; for (const entry of await readdir(join(f.store.dir(f.object.id), 'current'), {recursive: true, withFileTypes: true}))
    if (entry.isFile()) found[join(entry.parentPath, entry.name)] = sha256(await readFile(join(entry.parentPath, entry.name))); return found; };

  await f.correct(); await f.service.selectPlate(f.object.id, 0, 1);
  const kept = await f.service.get(f.object.id), disk = await files();
  assert.equal(kept.state, 'ready');
  for (const pass of ['another file', 'a file that is no model, after a pass that changed no mesh']) {
    const refused = await f.correct();
    assert.equal(refused.state, 'failed', pass); assert.equal(refused.failure, words, pass);
    for (const key of ['current', 'versions', 'publishedSelection']) assert.deepEqual(refused[key], kept[key], `${pass}: ${key}`);
    assert.deepEqual(await files(), disk, `${pass}: not one of the project’s files is touched`);
    assert.equal(publicObject(refused).canRetryCleanup, false, 'its session ended with an answer: the person asks again');
  }
  const next = publicObject(await f.correct());
  assert.equal(next.state, 'ready'); assert.deepEqual(next.plates.map(plate => plate.id), [0, 1].map(index => `${sha256(v2.bytes)}:${index}`));
});

test('a changed design starts at its first plate with nothing printed; the same file again keeps the choice and what printed', async t => {
  const v1 = platedDesign(), v2 = platedDesign(['stand', 'pads'], {mark: 'taller'});
  // The third pass writes v2's file again without its plates (an older MCP), and the fourth says it changed nothing.
  const f = await setup(t, [v1, v2, {bytes: v2.bytes}, {...v2, sameMesh: true}]);
  await f.service.selectPlate(f.object.id, 0, 1);
  await f.printed(sha256(v1.bytes), 1);
  assert.deepEqual(chosen(await f.shown()), [[0, 'Plate 1', false, 'not-printed'], [1, 'Plate 2', true, 'printed']]);
  const sealed = (await f.service.get(f.object.id)).versions[0];

  const changed = publicObject(await f.correct());
  assert.deepEqual(changed.plates.map(plate => plate.id), [`${sha256(v2.bytes)}:0`, `${sha256(v2.bytes)}:1`]);
  assert.deepEqual(chosen(changed), [[0, 'Plate 1', true, 'not-printed'], [1, 'Plate 2', false, 'not-printed']], 'v1’s print is not v2’s');
  assert.equal(changed.versions.length, 2);
  assert.deepEqual(changed.versions[0], publicObject({...changed, versions: [sealed]}).versions[0], 'the design that printed is as it was');
  assert.equal(sha256(await readFile(join(f.store.dir(f.object.id), sealed.result.model))), sha256(v1.bytes));
  assert.equal(changed.prints.find(print => print.printId === 'p1-done').versionId, sealed.id, 'and still the one that printed');

  await f.service.selectPlate(f.object.id, 0, 1);
  await f.printed(sha256(v2.bytes), 1);
  for (const pass of ['the same bytes with no plates said', 'a pass that changed nothing']) {
    const same = publicObject(await f.correct('Check it once more'));
    assert.deepEqual(chosen(same), [[0, 'Plate 1', false, 'not-printed'], [1, 'Plate 2', true, 'printed']], pass);
    assert.equal(same.versions.length, 2, pass);
  }
});

test('part meshes sharing a name on different plates keep their own colours', async t => {
  const colours = [{colour:'#000000', material:'PC'}, {name:'Body', colour:'#FEC600', material:'TPU'}];
  for (const extruders of [[1,2], [3,1]]) {
    const f = await setup(t, [{...platedDesign(['Body','Body'], {settings:false, extruders}), colours}]);
    const expected = extruders.map(i => colours[i === 1 ? 0 : 1].colour);
    assert.deepEqual(f.object.current.parts.map(part => part.colour), expected);
    assert.deepEqual(f.object.versions[0].result.parts.map(part => part.colour), expected);
  }
});

// Clients draw the parts whose `plate` is the entry's place in the list. A file's own plate numbers can have gaps.
test('a design whose plates are its file’s third and fourth shows each its own parts, now and once sealed', async t => {
  const ids = [2,3], two = onPlates(platedDesign(['stand','pads'], NAMES), ids);
  const f = await setup(t, [two, platedDesign(['one piece'])]);
  const stored = await f.service.get(f.object.id);
  assert.deepEqual(stored.current.parts.map(part => part.plate), ids, 'the record keeps the file’s numbers');
  const shown = await f.shown();
  assert.deepEqual(shown.plates.map(plate => [plate.id, plate.plateIndex]), ids.map(index => [`${sha256(two.bytes)}:${index}`, index]));
  assert.deepEqual(shown.current.parts.map(part => [part.id, part.name, part.plate]), [['2/1','stand',0], ['3/1','pads',1]]);
  assert.deepEqual(shown.versions[0].result.parts.map(part => [part.name, part.plate]), [['stand',0], ['pads',1]]);
  assert.deepEqual(shown.current.plateFile, stored.current.plateFile);
  const chosenPlate = publicObject(await f.service.selectPlate(f.object.id, 0, 3));
  assert.deepEqual(chosenPlate.publishedSelection, {fileIndex:0, plateIndex:3, sliced:false}, 'what slices is still the file’s own number');
  await assert.rejects(f.service.selectPlate(f.object.id, 0, 1), /Choose a plate in this model/);
  assert.deepEqual((await f.service.get(f.object.id)).current.parts, stored.current.parts);
  const routes = createObjectRoutes(f.service);
  const server = createServer((request, response) => void routes.handle(request, response, async () => {}, () => undefined));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  for (const part of [...shown.current.parts, ...shown.versions[0].result.parts])
    assert.equal((await fetch(`http://127.0.0.1:${server.address().port}/v1/objects/${f.object.id}/${part.mesh}`)).status, 200, part.mesh);

  const later = publicObject(await f.correct('Make it one piece'));
  assert.ok(!('plates' in later));
  assert.deepEqual(later.versions[0].result.parts.map(part => [part.name, part.plate]), [['stand',0], ['pads',1]], 'by the plates sealed with it');
  assert.deepEqual((await f.service.get(f.object.id)).versions[0].result.parts.map(part => part.plate), ids);
});

test('an edit that leaves only the file’s third plate prints that one, and offers no choice of plates', async t => {
  const three = platedDesign(['stand','clip','pads'], {plateNames:['Stand','Clip','Pads']});
  const lone = onPlates(platedDesign(['pads'], {plateNames:['Pads']}), [2]);
  const f = await setup(t, [three, lone, platedDesign(['one piece'])]);
  await f.service.selectPlate(f.object.id, 0, 1);
  const stored = await f.correct('Only keep the pads'), shown = publicObject(stored);
  assert.deepEqual(stored.publishedSelection, {fileIndex:0, plateIndex:2, sliced:false}, 'what slices is the file’s own number');
  assert.deepEqual(stored.current.plateFile, {sha256:sha256(lone.bytes), plates:[{index:2, name:'Pads', objects:['pads'], sliced:false}]});
  assert.ok(!('plates' in shown), 'one plate is no choice, whatever its number');
  assert.ok(!('plateFile' in shown.current));
  const parts = [1,2].map(n => ({id:`${n}/1`, name:`pad ${n}`, plate:2, mesh:`current/parts/part-${n}.stl`}));
  assert.deepEqual(publicObject({...stored, current:{...stored.current, parts}}).current.parts, parts, 'its parts are drawn as they are');
  assert.deepEqual(shown.versions.map(version => version.result.plateFile?.plates.length), [3, undefined], 'nor for the sealed design');
  assert.deepEqual((await f.service.get(f.object.id)).current, stored.current, 'the record is untouched');

  const copy = await f.service.duplicate(f.object.id);
  assert.equal(copy.publishedSelection.plateIndex, 2);
  await f.printed(sha256(lone.bytes), 2);
  const later = await f.correct('Make it one piece');
  assert.equal(later.publishedSelection, undefined);
  assert.equal(publicObject(later).versions[1].result.plateFile, undefined);
  assert.deepEqual(later.prints.at(-1).plate, {sha256:sha256(lone.bytes), plateIndex:2});
});

test('sealed designs of one 3MF each keep the colours they were declared in when their parts come later', async t => {
  t.mock.method(console, 'error', () => {});
  const same = platedDesign(['stand','pads'], {...NAMES, settings:false}), other = platedDesign(['case','strap'], {settings:false});
  const swatches = (stand, pads) => [{name:'stand', material:'PLA', ...(stand ? {colour:stand} : {})}, {name:'pads', material:'TPU', ...(pads ? {colour:pads} : {})}];
  const between = [{name:'case', colour:'#0000FF'}, {name:'strap', colour:'#00FFFF'}];
  for (const [name, first, last, listsAgain = true] of [
    ['both declared', ['#111111','#FFD200'], ['#FF0000','#00FF00']],
    ['one left undeclared first', ['#111111',undefined], ['#FF0000','#00FF00']],
    ['none declared first', undefined, ['#FF0000','#00FF00']],
    ['none declared last', ['#111111','#FFD200'], undefined],
    ['none declared last, and no plate list either', ['#111111','#FFD200'], undefined, false]]) {
    // A design with nothing declared doesn't ask for its plates, so there it is the meshes that fail the first time.
    let listing = false, meshes = !!first;
    const f = await setup(t, [{...same, ...(first ? {colours:swatches(...first)} : {})}, {...other, colours:between}, {...same, ...(last ? {colours:swatches(...last)} : {})}],
      {modelPlates:async input => { if (!listing) throw new Error('offline'); return mcpPlates(input); }, meshing:() => { if (!meshes) throw new Error('offline'); }});
    assert.deepEqual([f.object.partsChecked.outcome, f.object.versions[0].result.parts], ['retry', undefined], name);
    listing = meshes = true; await f.correct(); listing = listsAgain;
    const {current, versions} = await f.correct();
    const colours = parts => parts?.map(part => part.colour);
    assert.equal(versions.length, 3, name); assert.equal(versions[0].modelSha256, versions[2].modelSha256);
    assert.deepEqual(colours(current.parts), last ?? [undefined,undefined], `${name}: now`);
    assert.deepEqual(colours(versions[2].result.parts), last ?? [undefined,undefined], `${name}: the newest`);
    assert.deepEqual(colours(versions[0].result.parts), listsAgain ? first ?? [undefined,undefined] : undefined, `${name}: the first, never in a guessed colour`);
    assert.deepEqual(colours(versions[1].result.parts), ['#0000FF','#00FFFF'], `${name}: the one between`);
    for (const part of versions.flatMap(version => version.result.parts ?? [])) assert.ok(existsSync(join(f.store.dir(f.object.id), part.mesh)), `${name}: ${part.mesh}`);
  }
});

test('a verified receipt for the same bytes fills in the earlier design’s plates only on a matching file', async t => {
  const two = platedDesign(['stand','pads'], NAMES);
  const other = platedDesign(['case','strap'], {plateNames:['Case','Strap']});
  const f = await setup(t, [{bytes:two.bytes}, two, {...other,sameMesh:true}, platedDesign(['new piece'])]);
  assert.equal(f.object.versions[0].result.plateFile, undefined);
  const learned = await f.correct();
  assert.equal(learned.versions.length, 1);
  assert.deepEqual(learned.versions[0].result.plateFile, learned.current.plateFile);
  assert.deepEqual(learned.versions[0].result.plateFile.plates.map(row => row.name), NAMES.plateNames);
  await f.correct();
  const later = await f.correct();
  assert.deepEqual(later.versions[0].result.plateFile, learned.current.plateFile);
});

test('a later verified receipt reaches every sealed copy of its bytes across intervening designs', async t => {
  const a = platedDesign(['stand', 'pads'], NAMES);
  const b = platedDesign(['case', 'spare'], {plateNames:['Case','Spare']});
  const f = await setup(t, [{bytes:a.bytes}, b, a, platedDesign(['new piece'])]);
  const other = await f.correct();
  assert.equal(other.versions[0].result.plateFile, undefined);
  await f.correct();
  const last = await f.correct();
  assert.deepEqual(last.versions.map(v => v.result.plateFile?.plates.map(p => p.name)),
    [NAMES.plateNames, ['Case','Spare'], NAMES.plateNames, undefined]);
  assert.deepEqual(last.versions[1], other.versions[1]);
  assert.equal(last.versions[0].id, f.object.versions[0].id);
});

test('a pass that says nothing changed but wrote another 3MF is bound to the file it wrote', async t => {
  const v1 = platedDesign(), v2 = platedDesign(['stand', 'pads'], {mark: 'colours only'});
  const f = await setup(t, [v1, {...v2, sameMesh: true}, {bytes: v1.bytes}, v1, {sameMesh: true}]);
  await f.service.selectPlate(f.object.id, 0, 1);
  const recoloured = publicObject(await f.correct('Swap the colours'));
  assert.deepEqual(recoloured.plates.map(plate => [plate.id, plate.selected]), [[`${sha256(v2.bytes)}:0`, true], [`${sha256(v2.bytes)}:1`, false]]);
  const unsaid = publicObject(await f.correct('Swap them back'));
  assert.ok(!('plates' in unsaid), 'another file whose plates nobody said never gets the last one’s');
  assert.equal(unsaid.publishedSelection, undefined); assert.equal(unsaid.current.plateFile, undefined);
  assert.equal(publicObject(await f.correct('Say its plates')).plates.length, 2);
  const single = publicObject(await f.correct('Make it one piece'));
  assert.equal(single.current.model, 'current/model.stl');
  assert.ok(!('plates' in single)); assert.equal(single.publishedSelection, undefined);
});

test('choosing a plate leaves what the last pass asked, or offers to retry, where it is', async t => {
  const two = platedDesign();
  const f = await setup(t, [two, {...two, answer: {status: 'needs_closeup', summary: 'One thing.', closeup: 'the clip', ask: {question: 'How wide is the clip?'}}},
    {...two, limit: {kind: 'absolute', value: 3_600_000}}]);
  const asking = await f.correct();
  assert.equal(asking.state, 'needs-closeup'); assert.equal(asking.ask.status, 'open');
  const still = await f.service.selectPlate(f.object.id, 0, 1);
  assert.equal(still.state, 'needs-closeup'); assert.deepEqual(still.ask, asking.ask); assert.deepEqual(still.question, asking.question);
  assert.equal(still.publishedSelection.plateIndex, 1);

  const stopped = publicObject(await f.correct());
  assert.equal(stopped.state, 'failed'); assert.equal(stopped.canRetryCleanup, true);
  assert.equal(stopped.publishedSelection.plateIndex, 1, 'the same file, so the same plate');
  const switched = publicObject(await f.service.selectPlate(f.object.id, 0, 0));
  assert.equal(switched.failure, stopped.failure); assert.equal(switched.canRetryCleanup, true);

  // A print that failed is that plate's: another plate starts clean, and the failed one still says so.
  await f.store.update(f.object.id, o => ({...o, state: 'ready', failure: undefined}));
  await f.printed(sha256(two.bytes), 0, 'failed');
  await f.store.update(f.object.id, o => ({...o, failure: 'The printer stopped.'}));
  const clean = publicObject(await f.service.selectPlate(f.object.id, 0, 1));
  assert.equal(clean.state, 'ready'); assert.equal(clean.failure, undefined); assert.equal(clean.print, undefined);
  assert.deepEqual(clean.plates.map(plate => plate.status), ['failed', 'not-printed']);
});

test('a duplicate has the same plates and choice, its own part meshes, and nothing printed', async t => {
  const f = await setup(t, [platedDesign()]);
  await f.printed((await f.service.get(f.object.id)).current.plateFile.sha256, 0);
  await f.service.selectPlate(f.object.id, 0, 1);
  const source = await f.shown();
  assert.equal(source.plates[0].status, 'printed');
  const copy = await f.service.duplicate(f.object.id);
  await f.service.partsMeshed();
  const shown = publicObject(await f.service.get(copy.id));
  assert.deepEqual(chosen(shown), [[0, 'Plate 1', false, 'not-printed'], [1, 'Plate 2', true, 'not-printed']]);
  assert.deepEqual(shown.current.parts, source.current.parts);
  for (const part of shown.current.parts) assert.ok(existsSync(join(f.store.dir(copy.id), part.mesh)), `${part.mesh} is the copy's own`);
  assert.equal(f.meshed.length, 1, 'copied, not made again');
  await f.service.selectPlate(copy.id, 0, 0);
  assert.equal((await f.service.get(f.object.id)).publishedSelection.plateIndex, 1, 'the projects choose apart');

  // A mesh gone from disk is never listed: the copy has them all made again.
  await rm(join(f.store.dir(f.object.id), source.current.parts[1].mesh));
  const again = await f.service.duplicate(f.object.id);
  await f.service.partsMeshed();
  assert.equal(f.meshed.length, 2);
  const parts = (await f.service.get(again.id)).current.parts;
  assert.equal(parts.length, 2);
  for (const part of parts) assert.ok(existsSync(join(f.store.dir(again.id), part.mesh)));
});

test('a designer’s plated file, changed: the design’s plates replace the choice and the original stays as it came', async t => {
  const original = platedDesign(['small', 'large'], {mark: 'designer'}), edited = platedDesign(['small', 'large', 'spare'], {mark: 'edited'});
  const f = await setup(t, [edited], {start: false});
  f.object = await f.service.create(undefined, 'copy');
  await f.service.addScan(f.object.id, 'scan.3mf', original.bytes);
  const asking = await f.service.start(f.object.id);
  const kept = await f.service.answerAsk(f.object.id, asking.ask.id, ['0:1']);
  assert.deepEqual(publicObject(kept).plates.map(plate => plate.id), [`${sha256(original.bytes)}:0`, `${sha256(original.bytes)}:1`]);
  assert.equal(kept.current.plateFile, undefined, 'a kept file’s plates are its receipt’s');
  await f.service.partsMeshed();
  const meshed = f.meshed.length;

  const changed = await f.correct('Add a spare');
  assert.deepEqual(changed.files.receipts, kept.files.receipts);
  assert.equal(sha256(await readFile(join(f.store.dir(f.object.id), kept.files.receipts[0].path))), sha256(original.bytes));
  assert.deepEqual(publicObject(changed).plates.map(plate => [plate.id, plate.selected]), [0, 1, 2].map(index => [`${sha256(edited.bytes)}:${index}`, index === 0]));
  const third = await f.service.selectPlate(f.object.id, 0, 2);
  await f.service.partsMeshed();
  assert.equal(third.current.model, 'current/model.3mf', 'never back to the original');
  assert.deepEqual(third.files, changed.files);
  assert.equal(f.meshed.length, meshed + 1, 'the design’s parts, once');
  const copy = await f.service.duplicate(f.object.id);
  assert.equal(copy.files, undefined); assert.equal(publicObject(copy).plates.length, 3); assert.equal(copy.publishedSelection.plateIndex, 2);
});

test('what is said of one plate leaves the other plate’s print and answer on the design', async t => {
  const f = await setup(t, [platedDesign()]), version = async () => (await f.service.get(f.object.id)).versions[0];
  await f.service.setStatus(f.object.id, 'works');
  const marked = await version();
  assert.ok(marked.printedAtMs); assert.equal(marked.outcome, 'works');
  await f.service.selectPlate(f.object.id, 0, 1);
  await f.service.setStatus(f.object.id, 'printed');
  assert.deepEqual((await f.shown()).plates.map(plate => plate.status), ['printed', 'printed']);
  await f.service.setStatus(f.object.id, 'not-printed');
  assert.deepEqual((await f.shown()).plates.map(plate => plate.status), ['printed', 'not-printed']);
  assert.deepEqual(await version(), marked);
  await f.service.selectPlate(f.object.id, 0, 0);
  await f.service.setStatus(f.object.id, 'not-printed');
  assert.equal((await version()).printedAtMs, undefined, 'the last plate taken back takes the design’s date');
  assert.equal((await version()).outcome, undefined);
});
