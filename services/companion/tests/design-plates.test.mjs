// A design the code engine laid out on more than one plate prints any of them, chosen where a published model's plates
// are (Forester phone holder, Dec 23: its second plate was in the file and nothing could reach it). The plates are its
// file's own, once the receipt says the very same ones, and bound to those bytes; the design stays editable and its
// versions stay as they were.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createServer} from 'node:http';
import {existsSync} from 'node:fs';
import {mkdir, readFile, readdir, rename, rm, symlink, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {InMemoryElicitationRelay} from '@scan-to-make/printer-handoff';
import {ObjectStore} from '../dist/objects/store.js';
import {ObjectService} from '../dist/objects/service.js';
import {createObjectRoutes, publicObject} from '../dist/objects/http.js';
import {createControlDispatcher} from '../dist/local-control-services.js';
import {designPlates} from '../dist/touchup/code-engine.js';
import {mcpPlates} from './support/shown-print.mjs';
import {codePasses, onPlates, platedDesign, STL} from './support/plated-design.mjs';
import {tempDir} from './support/temp.mjs';

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const NAMES = {plateNames: ['Stand', 'Pads']};
/** A service whose passes leave `designs`, in order, with a printer MCP that lists plates and meshes parts. */
async function setup(t, designs, {start = true, modelPlates = mcpPlates, meshing = () => {}, beforeStoreUpdate} = {}) {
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
    const store = new ObjectStore(join(root, 'objects'));
    if (beforeStoreUpdate) {
      const originalUpdate = store.update.bind(store);
      store.update = async (id, fn, options) => {
        await beforeStoreUpdate(id, fn);
        return originalUpdate(id, fn, options);
      };
    }
    const service = new ObjectService({store, runTouchup: codePasses(join(root, `passes-${services.length}`), designs), stlInfo: async () => [1, 2, 3], claudePath: '/unused',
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

function checked(two, {stock = 'insert-1', limit = '10 N', change} = {}) {
  const script = '# edits to this declaration do not have to move a face', parameters = {width: 13};
  const inputs = {insert: stock, back: 'back of the panel'};
  const receipt = {role: 'design', lineage_id: sha256(script), parameters_sha256: sha256(JSON.stringify(parameters)),
    input_hashes: Object.fromEntries(Object.entries(inputs).map(([alias, bytes]) => [alias, sha256(bytes)])),
    stl_sha256: sha256(STL), ...(two.bytes ? {three_mf_sha256: sha256(two.bytes)} : {})};
  const report = {scope: two.bytes ? 'assembly' : 'part', conditions: [limit],
    findings: [{name: 'Side load', status: 'checked', detail: '0.4 mm at the edge.'},
      {name: 'Clearance', status: 'unresolved', detail: 'No sleeve model.'}], limitations: ['Heat was not modelled.']};
  const proof = ['design-checks/1', receipt.lineage_id, receipt.parameters_sha256,
    Object.entries(receipt.input_hashes).sort(([a], [b]) => a < b ? -1 : 1), receipt.stl_sha256, receipt.three_mf_sha256 ?? null,
    report.scope, report.conditions, report.findings.map(f => [f.name, f.status, f.detail]), report.limitations];
  receipt.design_checks = {...report, id: sha256(JSON.stringify(proof))};
  const pass = {...two, script, parameters, inputs, receipt};
  change?.(pass, receipt, receipt.design_checks);
  return pass;
}

test('a changed check or input seals its own revision even when no triangle moves', async t => {
  const two = platedDesign(['stand', 'pads'], NAMES);
  const one = checked(two), load = checked(two, {limit:'20 N'}), stock = checked(two, {stock:'insert-2', limit:'20 N'});
  const f = await setup(t, [one, load, stock, two]);
  const root = f.store.dir(f.object.id);
  const shown = await f.shown();
  assert.deepEqual(shown.current.designChecks, one.receipt.design_checks);
  assert.deepEqual(shown.versions[0].result.designChecks, shown.current.designChecks);
  assert.equal(JSON.stringify(shown).includes('insert-1'), false);
  await f.correct('Use the heavier load.');
  const third = await f.correct('I measured the insert again.');
  assert.deepEqual(third.versions.map(v => v.result.designChecks), [one, load, stock].map(x => x.receipt.design_checks));
  assert.equal(new Set(third.versions.map(v => v.modelSha256)).size, 1);
  assert.deepEqual(third.current.designChecks, stock.receipt.design_checks);
  await f.correct('Make one without any checks.');
  await f.reopen();
  const last = await f.shown();
  assert.equal(last.current.designChecks, undefined);
  assert.equal(last.versions.length, 4);
  assert.equal(last.versions.at(-1).result.designChecks, undefined);
  assert.deepEqual(last.versions[0].result.designChecks, one.receipt.design_checks);
  const kept = [];
  for (const v of third.versions) {
    const inputs = JSON.parse(await readFile(join(root, v.result.design.inputs), 'utf8'));
    assert.equal(inputs.insert.startsWith(join(root, 'versions', v.id) + '/'), true, inputs.insert);
    kept.push(await readFile(inputs.insert, 'utf8'));
  }
  assert.deepEqual(kept, ['insert-1', 'insert-1', 'insert-2']);
});

test('a changed design or snapshot cannot become a checked model or overwrite an earlier version', async t => {
  for (const [why, change] of Object.entries({
    'script': d => { d.script += ' changed'; },
    'parameters': d => { d.parameters.width++; },
    'scan': d => { d.inputs.insert = 'a different input'; },
    'alias': d => { d.inputs.front = d.inputs.back; delete d.inputs.back; },
    'missing scan': d => { delete d.inputs.insert; },
    'mesh': (_, r) => { r.stl_sha256 = sha256('new stl'); },
    'plates': (_, r) => { r.three_mf_sha256 = sha256('new 3mf'); },
    'extra scan': d => { d.inputs.extra = 'uninspected'; },
  })) {
    const changed=checked(platedDesign(),{change});
    const f=await setup(t,[changed]);
    assert.equal((await f.shown()).current,undefined,why);
    const original=checked(platedDesign());
    const retry=await setup(t,[original,changed]);
    await retry.correct('Check the geometry again');
    const kept=await retry.shown();
    assert.deepEqual(kept.current.designChecks,original.receipt.design_checks,why);
    assert.equal(kept.versions.length,1,why);
  }
});

test('a changed report never accompanies the intact design', async t => {
  for (const [why, change] of Object.entries({
    'conditions': (_, r, c) => { c.conditions = ['12 N']; },
    'status': (_, r, c) => { c.findings[1].status = 'checked'; },
    'missing issue': (_, r, c) => { c.findings.pop(); },
    'unsafe text': (_, r, c) => { c.findings[1].detail = 'a\u202eb'; },
    'scope': (_, r, c) => { c.scope = 'part'; },
    'identity': (_, r, c) => { c.id = 'a'.repeat(64); },
  })) {
    const f = await setup(t, [checked(platedDesign(), {change})]);
    const saved = await f.shown();
    assert.ok(saved.current, why);
    assert.equal(saved.current.designChecks, undefined, why);
    assert.equal(saved.versions.at(-1).result.designChecks, undefined, why);
  }
  const part = checked({}), f = await setup(t, [part]);
  assert.deepEqual((await f.shown()).current.designChecks, part.receipt.design_checks);
});

test('a failed redesign with a malformed manifest never overwrites the kept mesh or attaches stale checks to new geometry', async t => {
  const two = platedDesign(['stand', 'pads'], NAMES);
  const first = checked(two);
  const newStl = 'solid replaced\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 9 0 0\nvertex 0 9 0\nendloop\nendfacet\nendsolid replaced\n';
  const broken = {stl: newStl, inputsText: '{not-valid-json'};
  const f = await setup(t, [first, broken]);
  const dir = f.store.dir(f.object.id);
  assert.deepEqual((await f.shown()).current.designChecks, first.receipt.design_checks);
  const after = await f.correct('Make it much wider.');
  assert.equal(after.state, 'failed');
  assert.equal(await readFile(join(dir, 'current', 'model.stl'), 'utf8'), STL, 'kept mesh stays untouched when staging fails');
  assert.deepEqual((await f.shown()).current.designChecks, first.receipt.design_checks, 'untouched mesh keeps its own verified checks');
});

test('tampering with a kept STL, STEP, script or input invalidates stored checks on get and duplicate', async t => {
  for (const [why, tamper] of Object.entries({
    'kept STL': async dir => { await writeFile(join(dir, 'current', 'model.stl'), STL + '\n# tampered\n'); },
    'kept STEP': async dir => { await writeFile(join(dir, 'current', 'design', 'touched.step'), 'different bore'); },
    'kept script': async dir => { await writeFile(join(dir, 'current', 'design', 'touched.py'), '# tampered script'); },
    'kept input': async dir => { await writeFile(join(dir, 'current', 'design', 'inputs', 'insert.stl'), 'tampered-insert'); },
  })) {
    const first = checked(platedDesign(['stand', 'pads'], NAMES));
    first.step = 'the inspected solid';
    first.receipt.step_sha256 = sha256(first.step);
    const f = await setup(t, [first]);
    const dir = f.store.dir(f.object.id);
    // Warm the verification cache on an untampered project and verify duplicate preserves valid checks.
    assert.deepEqual((await f.shown()).current.designChecks, first.receipt.design_checks, `${why}: initial read`);
    const cleanCopy = await f.service.duplicate(f.object.id);
    assert.deepEqual(cleanCopy.current.designChecks, first.receipt.design_checks, `${why}: untampered duplicate`);

    await tamper(dir);
    const readAfter = await f.service.get(f.object.id);
    assert.equal(readAfter.current.designChecks, undefined, `${why}: get() omits tampered checks`);
    assert.deepEqual(readAfter.versions[0].result.designChecks, first.receipt.design_checks, `${why}: sealed version remains valid`);
    const tamperedCopy = await f.service.duplicate(f.object.id);
    assert.equal(tamperedCopy.current.designChecks, undefined, `${why}: duplicate() omits tampered checks`);
    assert.equal(tamperedCopy.versions[0].result.designChecks, undefined, `${why}: duplicate sealed version omits tampered checks`);
  }
  // Tampering with a sealed revision's script drops only that revision's checks.
  const first = checked(platedDesign(['stand', 'pads'], NAMES));
  const f = await setup(t, [first]);
  const dir = f.store.dir(f.object.id);
  const initial = await f.service.get(f.object.id);
  const versionId = initial.versions[0].id;
  await writeFile(join(dir, 'versions', versionId, 'design', 'touched.py'), '# tampered sealed script');
  const after = await f.service.get(f.object.id);
  assert.equal(after.versions[0].result.designChecks, undefined, 'tampered sealed version drops checks');
  assert.deepEqual(after.current.designChecks, first.receipt.design_checks, 'untampered current keeps checks');
});

test('a symlinked current/design directory drops stored checks even when leaf files match hashes', async t => {
  const first = checked(platedDesign(['stand', 'pads'], NAMES));
  const f = await setup(t, [first]);
  const dir = f.store.dir(f.object.id);
  const outside = await tempDir('outside-design-dir-');
  t.after(() => rm(outside, {recursive: true, force: true}));
  assert.deepEqual((await f.service.get(f.object.id)).current.designChecks, first.receipt.design_checks);
  const moved = join(outside, 'design');
  await rename(join(dir, 'current', 'design'), moved);
  await symlink(moved, join(dir, 'current', 'design'));
  assert.equal((await f.service.get(f.object.id)).current.designChecks, undefined);
});

test('mutation responses (setProjectSettings, selectPlate) do not resurrect invalidated designChecks', async t => {
  const first = checked(platedDesign(['stand', 'pads'], NAMES));
  const f = await setup(t, [first]);
  const dir = f.store.dir(f.object.id);
  assert.deepEqual((await f.service.get(f.object.id)).current.designChecks, first.receipt.design_checks);
  await writeFile(join(dir, 'current', 'model.stl'), STL + '\n# tampered\n');
  const renamed = await f.service.setProjectSettings(f.object.id, {title: 'Renamed holder'});
  assert.equal(renamed.current.designChecks, undefined, 'setProjectSettings omits invalidated checks');
  const switched = await f.service.selectPlate(f.object.id, 0, 1);
  assert.equal(switched.current.designChecks, undefined, 'selectPlate omits invalidated checks');
});

test('a mid-promotion publish failure rolls back current files and keeps original verified checks intact', async t => {
  const two = platedDesign(['stand', 'pads'], NAMES);
  const first = checked(two);
  const newStl = 'solid promoted\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 7 0 0\nvertex 0 7 0\nendloop\nendfacet\nendsolid promoted\n';
  const second = {stl: newStl, script: '# second pass script', parameters: {width: 99}};
  let failPublishOnce = false;
  let injected = false;
  const f = await setup(t, [first, second], {
    beforeStoreUpdate: async (_id, fn) => {
      if (!failPublishOnce || injected) return;
      // Only fail the finish-pass publication update (which sets current and ends the pass as ready), not pass start or #fail.
      const probe = fn({id: 'p', state: 'touching-up', passes: [], versions: []});
      if (probe.state === 'ready' && probe.current) {
        injected = true;
        throw new Error('simulated publish failure after promotion');
      }
    },
  });
  const dir = f.store.dir(f.object.id);
  const before = await f.service.get(f.object.id);
  assert.deepEqual(before.current.designChecks, first.receipt.design_checks);
  failPublishOnce = true;
  const after = await f.correct('Make it much bigger.');
  assert.equal(injected, true, 'publish failure was triggered after promotion');
  assert.equal(after.state, 'failed');
  assert.equal(await readFile(join(dir, 'current', 'model.stl'), 'utf8'), STL, 'original STL restored on rollback');
  assert.equal(await readFile(join(dir, 'current', 'design', 'touched.py'), 'utf8'), first.script, 'original script restored on rollback');
  assert.deepEqual((await f.service.get(f.object.id)).current.designChecks, first.receipt.design_checks, 'original verified checks stay intact');
  assert.equal((await readdir(join(dir, 'versions'))).length, 1, 'newly sealed version removed on rollback');
  assert.deepEqual((await readdir(dir)).filter(n => n.startsWith('.current-')), [], 'staging and backup folders cleaned up');
});

test('malformed stored design metadata fails closed without breaking get or list', async t => {
  const first = checked(platedDesign(['stand', 'pads'], NAMES));
  const f = await setup(t, [first]);
  await f.store.update(f.object.id, o => ({
    ...o,
    current: {...o.current, design: {script: o.current.design.script, result: o.current.design.result}},
  }));
  const one = await f.service.get(f.object.id);
  assert.equal(one.current.designChecks, undefined);
  const listed = await f.service.list();
  assert.equal(listed.length, 1);
  assert.equal(listed[0].current.designChecks, undefined);
});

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

// Dec 24: a pass can leave the very same bytes and still have made another design. Its colours aren't in the file, and what
// it carries, is made of and is for are in its script's declaration, which only the engine's receipt repeats.
const PURPOSE = {declared: true, for: 'Holds a phone on the dash', modelled_on: 'A vent clip', classes: ['holder'], user: [0, -400, 200], material: 'pla', jolt_g: 1.5, press_n: 1.5,
  within_deg: 25, requirements: [{requirement: 'tape on dash, sustained', status: 'pass', says: 'peak tension 2.1 kPa'}], loads: [{case: 'gravity', force_n: 2.35, moment_nm: 0.061, tips: false}],
  not_checked: [], blocked: [], ready: true};
const REASON = 'The designer didn’t mark this run final.';
const run = (purpose, extra = {}) => ({purpose: {...PURPOSE, ...purpose}, ready: true, ...extra});
const unmarked = (purpose, extra) => run(purpose, {final: false, draft_reasons: [REASON], ...extra});
const COLOURS = [{name: 'stand', colour: '#111111', material: 'PETG'}, {name: 'pads', colour: '#FFD200', material: 'PLA'}];
const draftsOf = object => object.versions.map(version => version.result.draft?.reasons);
const swatches = result => result.parts?.map(part => part.colour);
const parameters = async (f, version) => JSON.parse(await readFile(join(f.store.dir(f.object.id), version.result.design.parameters), 'utf8'));

test('another material, payload or purpose on the same mesh is a new draft, and the finished design stays as it was', async t => {
  const base = {...platedDesign(['stand', 'pads'], NAMES), colours: COLOURS, parameters: {phone_g: 240, wall: 3}, receipt: run()};
  for (const [name, next] of [
    ['a parameter', {parameters: {phone_g: 410, wall: 3}, receipt: unmarked()}],
    ['the material', {receipt: unmarked({material: 'petg'})}],
    ['the declared purpose', {receipt: unmarked({for: 'Holds a tablet on the dash'})}],
    // The mass is only in the script: the receipt shows it as the loads worked out from it.
    ['the payload’s mass', {receipt: unmarked({loads: [{...PURPOSE.loads[0], force_n: 4.02, moment_nm: 0.104}]})}]]) {
    for (const sameMesh of [true, false]) {
      const label = `${name}, ${sameMesh ? 'said unchanged' : 'said done'}`, changed = {...base, ...next, sameMesh};
      const f = await setup(t, [base, changed, changed]);
      await f.service.selectPlate(f.object.id, 0, 1);
      await f.service.setStatus(f.object.id, 'works');
      const [first] = (await f.service.get(f.object.id)).versions;
      const after = await f.correct('Use it for something else');
      assert.equal(after.versions.length, 2, label);
      assert.deepEqual(after.versions[0], first, `${label}: finished, answered, and as it was sealed`);
      assert.deepEqual(await parameters(f, after.versions[0]), base.parameters, label);
      assert.deepEqual(await parameters(f, after.versions[1]), changed.parameters, label);
      assert.deepEqual([after.current.draft, after.versions[1].result.draft], [{reasons: [REASON]}, {reasons: [REASON]}], `${label}: never the finished status of the one before`);
      assert.deepEqual([after.state, after.outcome, after.versions[1].outcome, after.passes.at(-1).status], ['ready', undefined, undefined, 'done'], label);
      assert.equal(after.versions[1].modelSha256, after.versions[0].modelSha256, label);
      assert.equal(after.publishedSelection.plateIndex, 1, `${label}: the plate chosen in this file stays`);
      for (const result of [after.current, ...after.versions.map(version => version.result)]) assert.deepEqual(swatches(result), ['#111111', '#FFD200'], label);
      assert.notEqual(after.versions[0].result.parts[0].mesh, after.versions[1].result.parts[0].mesh, `${label}: each has its own copies`);
      const again = await f.correct('Check it once more');
      assert.deepEqual(again.versions, after.versions, `${label}: the same again is the same design`);
      assert.deepEqual((await (await f.reopen()).get(f.object.id)).versions, after.versions, label);
    }
  }
});

test('a design in one piece is kept apart by what it declares too', async t => {
  const base = {parameters: {phone_g: 240}, receipt: run()}, heavier = {parameters: {phone_g: 410}, receipt: run({material: 'petg'}), sameMesh: true};
  const f = await setup(t, [base, heavier, heavier, {...heavier, limit: {kind: 'absolute', value: 3_600_000}}]);
  assert.equal(f.object.current.model, 'current/model.stl');
  const after = await f.correct('For the heavier phone');
  assert.deepEqual(after.versions[0], f.object.versions[0]);
  assert.deepEqual(await Promise.all(after.versions.map(version => parameters(f, version))), [base.parameters, heavier.parameters]);
  assert.deepEqual([draftsOf(after), after.passes.at(-1).status], [[undefined, undefined], 'done'], 'a final run finishes the new one too');
  assert.deepEqual((await f.correct()).versions, after.versions);
  assert.deepEqual((await f.correct()).versions, after.versions, 'a pass stopped at a limit seals nothing');
});

test('a pass that declares the same thing in other words, order or spacing leaves a finished design finished', async t => {
  const base = {...platedDesign(['stand', 'pads'], NAMES), colours: COLOURS, parameters: {phone_g: 240, size: {wall: 3, lip: 2}}, receipt: run()};
  const noop = {...base, sameMesh: true};
  const f = await setup(t, [base,
    {...noop, parameters: {size: {lip: 2, wall: 3}, phone_g: 240}, receipt: unmarked({for: ' holds a phone  on the dash'})},
    // A later MCP words its findings its own way, and writes a field this design's receipt never had.
    {...noop, receipt: unmarked({environment: 'vehicle', requirements: [{...PURPOSE.requirements[0], says: 'Peak 2.1 kPa of 20 allowed.'}, {requirement: 'balance', status: 'pass'}],
      loads: [{...PURPOSE.loads[0], case: 'its own weight', slides: false}], not_checked: ['The strength of the clamp.']})},
    {...noop, receipt: {final: false}}, {...noop, parameters: base.parameters, receipt: run()}]);
  await f.service.setStatus(f.object.id, 'works');
  const {versions, current} = await f.service.get(f.object.id);
  for (const pass of ['keys and spacing', 'the MCP’s words and new fields', 'a receipt that says nothing of it', 'the final run again']) {
    const same = await f.correct('Does it still fit?');
    assert.deepEqual([same.state, same.outcome, same.current.draft, same.passes.at(-1).status], ['confirmed', 'works', undefined, 'unchanged'], pass);
    assert.deepEqual(same.versions, versions, pass);
    assert.deepEqual([same.current.parts, same.current.filaments], [current.parts, current.filaments], pass);
  }
});

test('the engine’s verdict on the same mesh is kept with the design it was given on', async t => {
  const two = {...platedDesign(['stand', 'pads'], NAMES), colours: COLOURS};
  const refusal = 'Spread the tape or bring the load closer to it.';
  const failing = {requirements: [{requirement: 'tape on dash, sustained', status: 'fail', fix: refusal}], ready: false};
  const refused = run(failing, {ready: false, final: false, final_refused: [refusal], draft_reasons: [refusal]});
  const f = await setup(t, [{...two, receipt: run()}, {...two, sameMesh: true, receipt: refused},
    {...two, sameMesh: true, receipt: {...refused, final_refused: undefined, draft_reasons: ['Another way to say it.']}},
    {...two, sameMesh: true, receipt: unmarked()}, {...two, sameMesh: true, receipt: run()}, {...two, sameMesh: true, receipt: run()}]);
  assert.deepEqual(draftsOf(await f.correct()), [undefined, [refusal]], 'refused now: a draft, beside the one it let be final');
  assert.deepEqual(draftsOf(await f.correct()), [undefined, ['Another way to say it.']], 'the same verdict in other words is the same draft, saying the latest');
  const passing = await f.correct();
  assert.deepEqual(draftsOf(passing), [undefined, ['Another way to say it.'], [REASON]], 'a requirement that passes now is another draft');
  const finished = await f.correct();
  assert.deepEqual(draftsOf(finished), [undefined, ['Another way to say it.'], [REASON], undefined]);
  assert.equal(finished.current.draft, undefined);
  assert.deepEqual(finished.versions.slice(0, 3), passing.versions);
  assert.deepEqual((await f.correct()).versions, finished.versions);
});

test('the same file in other colours is another design; each keeps its own swatches, and a part’s new name is no change', async t => {
  t.mock.method(console, 'error', () => {});
  const same = {...platedDesign(['stand', 'pads'], NAMES), colours: COLOURS, receipt: run()}, red = [{...COLOURS[0], colour: '#FF0000'}, COLOURS[1]], abs = [red[0], {...red[1], material: 'ABS'}];
  for (const sameMesh of [true, false]) {
    let offline = false;
    const f = await setup(t, [same, {...same, sameMesh, colours: [{...COLOURS[0], name: 'Cradle'}, COLOURS[1]]}, {...same, sameMesh, colours: red}],
      {meshing: () => { if (offline) throw new Error('offline'); }});
    await f.service.selectPlate(f.object.id, 0, 1);
    await f.service.setStatus(f.object.id, 'works');
    const renamed = await f.correct('Call it a cradle');
    assert.deepEqual([renamed.versions.length, renamed.state, renamed.current.filaments], [1, 'confirmed', COLOURS]);
    offline = true;
    const waiting = await f.correct('Make the stand red');
    assert.deepEqual(waiting.versions.map(version => version.result.filaments), [COLOURS, red]);
    assert.deepEqual([waiting.versions[0], waiting.outcome], [renamed.versions[0], undefined]);
    assert.deepEqual([swatches(waiting.current), swatches(waiting.versions[1].result)], [undefined, undefined], 'never the earlier colours under the new ones');
    offline = false; await (await f.reopen()).resume(); await f.service.partsMeshed();
    const landed = await f.service.get(f.object.id);
    assert.deepEqual([landed.current, ...landed.versions.map(version => version.result)].map(swatches), [['#FF0000', '#FFD200'], ['#111111', '#FFD200'], ['#FF0000', '#FFD200']]);
    assert.equal(landed.publishedSelection.plateIndex, 1);
  }
  const f = await setup(t, [same, {...same, colours: red}, {...same, colours: abs}, {...same, colours: undefined}]);
  await f.correct();
  const material = await f.correct('Pads in ABS');
  assert.deepEqual(material.versions.map(version => version.result.filaments), [COLOURS, red, abs]);
  const unsaid = await f.correct('Check it');
  assert.deepEqual([unsaid.versions, unsaid.current.filaments], [material.versions, abs], 'colours nobody said are the ones it had');
});

test('a run that leaves a draft’s mesh alone keeps it a draft when only its colours change', async t => {
  const two = {...platedDesign(['stand', 'pads'], NAMES), colours: COLOURS, receipt: unmarked()}, red = [{...COLOURS[0], colour: '#FF0000'}, COLOURS[1]];
  const f = await setup(t, [two, {...two, sameMesh: true, colours: red}]);
  const after = await f.correct('Make the stand red');
  assert.deepEqual(draftsOf(after), [[REASON], [REASON]]);
  assert.deepEqual(after.current.draft, {reasons: [REASON]});
  assert.deepEqual(after.versions.map(version => version.result.filaments), [COLOURS, red]);
});

test('a pass that leaves the mesh alone keeps the swatches when the printer service can’t make them again', async t => {
  t.mock.method(console, 'error', () => {});
  let offline = false;
  const two = {...platedDesign(['stand', 'pads'], NAMES), colours: COLOURS, receipt: run()};
  const f = await setup(t, [two, {...two, sameMesh: true}, {...two, sameMesh: true, receipt: unmarked({material: 'petg'})}], {meshing: () => { if (offline) throw new Error('offline'); }});
  offline = true;
  for (const versions of [1, 2]) {
    const after = await f.correct('Check it');
    assert.equal(after.versions.length, versions);
    for (const result of [after.current, ...after.versions.map(version => version.result)]) {
      assert.deepEqual(swatches(result), ['#111111', '#FFD200']);
      for (const part of result.parts) assert.ok(existsSync(join(f.store.dir(f.object.id), part.mesh)), part.mesh);
    }
  }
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

test('an explicit refusal replaces a finished verdict even if the old receipt is missing', async t => {
  const base = {...platedDesign(), colours: COLOURS, receipt: run()};
  const refusal = 'Spread the load.';
  const f = await setup(t, [base, {...base, sameMesh: true, receipt: run({}, {ready: false, final: false, final_refused: [refusal], draft_reasons: [refusal]})}]);
  await f.service.setStatus(f.object.id, 'works');
  await rm(join(f.store.dir(f.object.id), f.object.versions[0].result.design.result));
  const corrected = await f.correct();
  assert.deepEqual(draftsOf(corrected), [undefined, [refusal]]);
  assert.equal(corrected.outcome, undefined);
  assert.equal(corrected.state, 'ready');
});

test('a byte-identical 3MF leaves a finished design finished when no STL comparison was supplied', async t => {
  const base = {...platedDesign(), colours: COLOURS, receipt: run()};
  const f = await setup(t, [base, {...base, receipt: unmarked()}]);
  await f.service.setStatus(f.object.id, 'works');
  const corrected = await f.correct();
  assert.deepEqual([corrected.state, corrected.outcome, corrected.current.draft, draftsOf(corrected)], ['confirmed', 'works', undefined, [undefined]]);
});

test('returning to an earlier file with other materials starts its plates over', async t => {
  const a = {...platedDesign(), colours: COLOURS, receipt: run()}, b = {...a, ...platedDesign(['stand', 'pads'], {mark: 'taller'})};
  const f = await setup(t, [a, b, {...a, colours: [{...COLOURS[0], material: 'ABS'}, COLOURS[1]]}]);
  await f.printed(f.object.versions[0].modelSha256, 0);
  assert.equal((await f.shown()).plates[0].status, 'printed');
  await f.correct();
  const back = await f.correct();
  assert.equal(back.versions.length, 3);
  assert.equal((await f.shown()).plates[0].status, 'not-printed');
});

// Dec 24 (Astra's review): a pass that stops at a limit seals nothing, so the design on the page isn't always the newest one
// kept. What prints, what is said of it and which plates have printed are that design's own.
const LIMIT = {kind: 'absolute', value: 3_600_000};
const RED = [{...COLOURS[0], colour: '#FF0000'}, COLOURS[1]];
const statuses = object => object.plates.map(plate => plate.status);

test('a duplicate of a designer’s file keeps its answer, its plate and its finish when a pass leaves the same bytes', async t => {
  const original = platedDesign(['small', 'large'], {plateNames: ['Small', 'Large']}), file = sha256(original.bytes);
  // With the plates its receipt gives, and from an MCP that gives none.
  for (const project of [original.project, undefined]) for (const duplicated of [true, false]) {
    const label = `${project ? 'plates said' : 'no plates said'}, ${duplicated ? 'duplicate' : 'the import itself'}`;
    const f = await setup(t, [{bytes: original.bytes, project, receipt: {final: false, draft_reasons: [REASON]}}], {start: false});
    f.object = await f.service.create(undefined, 'copy');
    await f.service.addScan(f.object.id, 'scan.3mf', original.bytes);
    const asking = await f.service.start(f.object.id);
    await f.service.answerAsk(f.object.id, asking.ask.id, ['0:1']);
    await f.service.partsMeshed();
    if (duplicated) { f.object = await f.service.duplicate(f.object.id); await f.service.partsMeshed(); }
    assert.match((await f.service.get(f.object.id)).current.model, /^original\//, label);
    await f.service.setStatus(f.object.id, 'works');
    const before = await f.service.get(f.object.id), after = await f.correct('Is it still right?');
    assert.deepEqual([after.state, after.outcome, after.current.draft], ['confirmed', 'works', undefined], label);
    assert.equal(after.versions.length, 1, label);
    if (duplicated) assert.deepEqual(after.versions[0].outcome, 'works', label);
    if (duplicated) assert.equal(after.versions[0].id, before.versions[0].id, label);
    assert.equal(after.versions[0].result.draft, undefined, label);
    assert.deepEqual(chosen(await f.shown()), [[0, 'Small', false, 'not-printed'], [1, 'Large', true, 'printed']], label);
    assert.deepEqual((await f.shown()).plates.map(plate => plate.id), [`${file}:0`, `${file}:1`], label);
    assert.deepEqual(chosen(publicObject(await (await f.reopen()).get(f.object.id))), chosen(await f.shown()), label);
  }
});

test('a duplicate’s first declared colours are another design, and the designer’s file keeps the answer', async t => {
  const original = platedDesign(['small', 'large']);
  const f = await setup(t, [{...original, colours: COLOURS, receipt: run()}], {start: false});
  f.object = await f.service.create(undefined, 'copy');
  await f.service.addScan(f.object.id, 'scan.3mf', original.bytes);
  const asking = await f.service.start(f.object.id);
  await f.service.answerAsk(f.object.id, asking.ask.id, ['0:1']);
  f.object = await f.service.duplicate(f.object.id);
  await f.service.partsMeshed();
  await f.service.setStatus(f.object.id, 'works');
  const after = await f.correct('Make it black and yellow');
  assert.deepEqual(after.versions.map(version => [version.outcome, version.result.filaments]), [['works', undefined], [undefined, COLOURS]]);
  assert.deepEqual([after.state, after.outcome, after.publishedSelection.plateIndex], ['ready', undefined, 1]);
  assert.deepEqual(statuses(await f.shown()), ['not-printed', 'not-printed']);
});

test('a capped first STL from before page IDs keeps its answer when remade', async t => {
  const a = {parameters: {phone_g: 240}, receipt: run()};
  const f = await setup(t, [{...a, limit: LIMIT}, {...a, parameters: {phone_g: 410}}]);
  const id = f.object.id;
  assert.equal(f.object.current.model, 'current/model.stl');
  assert.equal(f.object.versions?.length ?? 0, 0);
  await f.store.update(id, o => ({...o, versionsV1: true, pageDesign: undefined}));
  const shown = await f.shown();
  assert.ok(shown.current.designId);
  await f.service.setStatus(id, 'works');
  const changed = await f.correct('For the heavier phone');
  assert.deepEqual(changed.versions.map(v => [v.id, v.outcome]), [[shown.current.designId, 'works'], [changed.pageDesign.id, undefined]]);
});

test('an answer to the very first capped pass keeps its design even after the colours change', async t => {
  const a = {...platedDesign(['stand', 'pads'], NAMES), receipt: run()};
  const f = await setup(t, [{...a, limit: LIMIT}, {...a, colours: RED}]);
  assert.equal(f.object.versions?.length ?? 0, 0);
  const stopped = await f.shown();
  assert.ok(stopped.current.designId);
  assert.equal('pageDesign' in stopped, false);
  await f.service.setStatus(f.object.id, 'works');
  const changed = await f.correct('Change the colours');
  assert.deepEqual(changed.versions.map(v => [v.id, v.outcome]), [[stopped.current.designId, 'works'], [changed.pageDesign.id, undefined]]);
  assert.notEqual((await f.shown()).current.designId, stopped.current.designId);
});

test('what is said of a design a stopped pass left is kept with that design, never the one before it', async t => {
  const plain = {...platedDesign(['stand', 'pads'], NAMES), receipt: run()};
  for (const status of ['works', 'printed', 'needs-changes']) {
    const f = await setup(t, [plain, {...plain, colours: COLOURS, limit: LIMIT}]);
    const [first] = f.object.versions;
    const stopped = await f.correct('Declare its colours');
    assert.deepEqual([stopped.state, stopped.versions, stopped.current.filaments], ['failed', [first], COLOURS], 'a stopped pass seals nothing');
    await f.service.selectPlate(f.object.id, 0, 1);
    await f.service.setStatus(f.object.id, status);
    const said = await f.service.get(f.object.id);
    assert.equal(said.versions.length, 2, status);
    assert.deepEqual(said.versions[0], first, `${status}: the unlabelled design is as it was`);
    assert.deepEqual(said.versions[1].result.filaments, COLOURS);
    assert.equal(said.versions[1].outcome, status === 'printed' ? undefined : status);
    assert.equal(!!said.versions[1].printedAtMs, status !== 'needs-changes', status);
    assert.deepEqual(statuses(await f.shown()), ['not-printed', status === 'needs-changes' ? 'not-printed' : 'printed'], status);
    // Said again, it is the same design; taken back, only its own.
    await f.service.setStatus(f.object.id, 'not-printed');
    const taken = await f.service.get(f.object.id);
    assert.deepEqual([taken.versions.length, taken.versions[0], taken.versions[1].outcome, taken.versions[1].printedAtMs], [2, first, undefined, undefined], status);
    assert.deepEqual((await (await f.reopen()).get(f.object.id)).versions, taken.versions);
  }
  // Hidden, or never printed, there is nothing to keep of it.
  const f = await setup(t, [plain, {...plain, colours: COLOURS, limit: LIMIT}]);
  await f.service.setStatus(f.object.id, 'works');
  const [works] = (await f.service.get(f.object.id)).versions;
  await f.correct('Declare its colours');
  for (const status of ['not-printed', 'archived']) await f.service.setStatus(f.object.id, status);
  assert.deepEqual((await f.service.get(f.object.id)).versions, [works], 'and the earlier design keeps the answer it was given');
});

test('an answer after a stopped pass went back to an earlier design is that design’s', async t => {
  const a = {...platedDesign(['stand', 'pads'], NAMES), colours: COLOURS, receipt: run()};
  const f = await setup(t, [a, {...a, colours: RED}, {...a, limit: LIMIT}, {...a, sameMesh: true}, {...a, colours: RED}]);
  await f.correct('Make the stand red');
  await f.service.setStatus(f.object.id, 'works');
  const {versions: [first, red]} = await f.service.get(f.object.id);
  const back = await f.correct('Black again');
  assert.deepEqual([back.versions, back.outcome], [[first, red], undefined], 'the red one works, and nobody said so of this one');
  await f.service.setStatus(f.object.id, 'needs-changes');
  const said = await f.service.get(f.object.id);
  assert.deepEqual([said.versions[0].outcome, said.versions[1]], ['needs-changes', red]);
  // Named by its id, the newest design is answered on its own and the page keeps its status.
  await f.service.setProjectSettings(f.object.id, {versionId: red.id, status: 'needs-changes'});
  await f.service.setProjectSettings(f.object.id, {versionId: red.id, status: 'works'});
  assert.deepEqual([(await f.service.get(f.object.id)).outcome, (await f.service.get(f.object.id)).versions.map(version => version.outcome)], ['needs-changes', ['needs-changes', 'works']]);
  // The next pass starts from the design on the page: leaving it alone makes no third one, and the red one again is the red one.
  const checked = await f.correct('Is it still right?');
  assert.deepEqual([checked.versions.map(version => version.id), checked.passes.at(-1).status], [[first.id, red.id], 'unchanged']);
  const again = await f.correct('Red after all');
  assert.deepEqual([again.versions.map(version => version.id), again.outcome, again.state], [[first.id, red.id], 'works', 'confirmed']);
});

test('the plates and status an app is sent are those of the design on the page, kept or not', async t => {
  const a = {...platedDesign(['stand', 'pads'], NAMES), colours: COLOURS, receipt: run()};
  const newOne = /^New one ready · printed /;
  // Stopped at a limit: the red one isn't kept yet, and nothing of it has printed.
  const f = await setup(t, [a, {...a, colours: RED, limit: LIMIT}]);
  await f.printed(sha256(a.bytes), 0);
  await f.correct('Make the stand red');
  await f.service.selectPlate(f.object.id, 0, 1);
  await f.service.setStatus(f.object.id, 'not-printed');
  const unkept = await f.shown();
  assert.deepEqual([unkept.versions.length, statuses(unkept)], [1, ['not-printed', 'not-printed']]);
  assert.match(unkept.status.text, newOne);
  // Stopped once it was back at the first design: that one printed, though the newest never did.
  const g = await setup(t, [a, {...a, colours: RED}, {...a, limit: LIMIT}]);
  await g.printed(sha256(a.bytes), 0);
  await g.correct('Make the stand red');
  assert.match((await g.shown()).status.text, newOne);
  await g.correct('Black again');
  await g.service.selectPlate(g.object.id, 0, 1);
  await g.service.setStatus(g.object.id, 'not-printed');
  const back = await g.shown();
  assert.deepEqual([back.versions.length, statuses(back)], [2, ['printed', 'not-printed']]);
  assert.equal(back.status.phase, 'ready');
  assert.doesNotMatch(back.status.text, newOne);
});

test('the design on the page is recorded for the companion alone', async t => {
  const a = {...platedDesign(['stand', 'pads'], NAMES), colours: COLOURS, receipt: run()};
  const f = await setup(t, [a, {...a, colours: RED, limit: LIMIT}]);
  assert.deepEqual(f.object.pageDesign, {id: f.object.versions[0].id, model: 'current/model.3mf'});
  const stopped = await f.correct('Make the stand red');
  assert.ok(!stopped.versions.some(version => version.id === stopped.pageDesign.id), 'the id it will be kept under');
  await f.service.setStatus(f.object.id, 'works');
  const kept = await f.service.get(f.object.id);
  assert.equal(kept.versions[1].id, stopped.pageDesign.id);
  const copy = await f.service.duplicate(f.object.id);
  assert.deepEqual([copy.pageDesign.id, copy.versions.length], [copy.versions[0].id, 1], 'a copy’s is its own');
  for (const object of [kept, copy]) assert.ok(!('pageDesign' in publicObject(object)));
});
