// Builds before a design had its own plate rows kept one row per file and plate, whichever design printed. What a person
// said of a print there ("Not printed", "Works") stands over that same print's older report once the rows are the designs'
// own (Astra's review, Dec 24), a later design never gets it, and a send in doubt stays in doubt.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {rm} from 'node:fs/promises';
import {join} from 'node:path';
import {InMemoryElicitationRelay} from '@scan-to-make/printer-handoff';
import {ObjectStore} from '../dist/objects/store.js';
import {ObjectService} from '../dist/objects/service.js';
import {publicObject} from '../dist/objects/http.js';
import {acknowledgePlate, lastPrintOf, plateChecked, plateNeedsPrinterCheck, progressOf, projectPlates, retainedPlateProgress, selectingPlate} from '../dist/objects/plates.js';
import {mcpPlates} from './support/shown-print.mjs';
import {codePasses, platedDesign} from './support/plated-design.mjs';
import {tempDir} from './support/temp.mjs';

const A = 'a'.repeat(64), B = 'b'.repeat(64), MODEL = 'current/model.3mf';
const plates = ['Stand', 'Pads'].map((name, index) => ({index, name, objects: [name], sliced: false}));
const version = (id, sha256, extra) => ({id, sealedAtMs: 1000, modelSha256: sha256, result: {model: `versions/${id}/model.3mf`, renders: [], plateFile: {sha256, plates}}, ...extra});
const print = (printId, versionId, endState, extra) => ({bundleId: `bundle-${printId}`, ...(printId ? {printId} : {}), versionId, plate: {sha256: A, plateIndex: 0},
  ...(endState ? {monitor: {phase: 'ended', endState, endedAt: '2026-12-23T12:00:00.000Z'}} : {}), ...extra});
const attempt = item => ({...item, id: item.printId ?? item.bundleId, startedAtMs: 2000});
/** A design of file A on the page, first plate chosen, as a build before the page's design was recorded left it. */
const project = extra => ({id: 'holder', createdAtMs: 1, updatedAtMs: 9000, state: 'ready', kind: 'fit', photos: [], passes: [], versions: [version('v1', A)],
  current: {model: MODEL, renders: [], plateFile: {sha256: A, plates}}, publishedSelection: {fileIndex: 0, plateIndex: 0, sliced: false}, ...extra});
const said = (status, printId, extra) => ({status, acknowledgedAtMs: 5000, ...(printId ? {printId} : {}), ...(status === 'printed' ? {completedAtMs: 5000} : {}), ...extra});
const doubt = (printId = 'p1') => ({status: 'unknown', printId, uncertain: true});
/** What the service does once it knows the design on the page is `id`. */
const settled = (object, id, sha256 = A) => {
  const next = {...object, ...progressOf(object, id, sha256), pageDesign: {id, model: object.current.model}};
  return {...next, ...lastPrintOf(next)};
};
const statuses = object => projectPlates(object).map(plate => plate.status);
const inDoubt = object => projectPlates(object).map(plate => plate.uncertain === true);

for (const [answer, status, endState] of [['Not printed', 'not-printed', 'done'], ['Works', 'printed', 'failed'], ['Printed', 'printed', 'cancelled'], ['Printed', 'printed', 'sent']]) {
  test(`${answer} stands over the older "${endState}" of the print it was said of`, () => {
    // An older print has no id of its own, and neither has the answer.
    for (const printId of ['p1', undefined]) {
      const old = project({print: print(printId, 'v1', endState), plateProgress: {[`${A}:0`]: said(status, printId)}});
      old.prints = [attempt(old.print)];
      assert.deepEqual(statuses(old), [status, 'not-printed'], 'before the page’s design is known');
      const now = settled(old, 'v1');
      assert.deepEqual(statuses(now), [status, 'not-printed']);
      assert.deepEqual(now.plateProgress, {[`${A}:0:v1`]: said(status, printId)}, 'moved, not copied');
      assert.deepEqual(settled(now, 'v1').plateProgress, now.plateProgress, 'and once');
      // Neither another plate nor a print since cleared brings the older report back.
      const away = selectingPlate(now, 0, 1), back = selectingPlate(away, 0, 0);
      assert.equal(back.print, undefined);
      assert.deepEqual([statuses(away)[0], statuses(back)[0]], [status, status]);
      assert.deepEqual(statuses(selectingPlate(old, 0, 1)), [status, 'not-printed'], 'also when the plate is chosen first');
    }
  });
}

test('an answer is found again where the older report was already saved over it', () => {
  // cc2b4556 kept both rows until the page's design was recorded, and then only the report.
  const report = {status: 'printed', printId: 'p1', completedAtMs: 1};
  const old = project({prints: [attempt(print('p1', 'v1', 'done'))], plateProgress: {[`${A}:0`]: said('not-printed', 'p1'), [`${A}:0:v1`]: report}});
  assert.deepEqual([statuses(old), settled(old, 'v1').plateProgress], [['not-printed', 'not-printed'], {[`${A}:0:v1`]: said('not-printed', 'p1')}]);
  // What was said since, or of a later print, is the newer word.
  for (const own of [said('printed', 'p1'), {...report, printId: 'p2'}])
    assert.deepEqual(settled({...old, plateProgress: {...old.plateProgress, [`${A}:0:v1`]: own}}, 'v1').plateProgress, {[`${A}:0:v1`]: own});
});

test('a print sent after the answer still says how it ended, and the plate keeps when it first printed', () => {
  // Its print named, none named, and none named with a stopped pass before it, so only the page says whose it was.
  for (const [printId, passes] of [['p1', []], [undefined, []], [undefined, [{startedAtMs: 4000, endedAtMs: 4010, status: 'capped'}]]]) {
    const row = said('printed', printId);
    const old = project({state: 'failed', passes, print: print('p2', 'v1', 'failed'), prints: [print('p1', 'v1', 'done'), print('p2', 'v1', 'failed')].map(attempt), plateProgress: {[`${A}:0`]: row}});
    const now = settled(old, 'v1');
    assert.deepEqual([statuses(old), statuses(now)], [['failed', 'not-printed'], ['failed', 'not-printed']]);
    assert.deepEqual(now.plateProgress, {[`${A}:0:v1`]: {status: 'failed', printId: 'p2', completedAtMs: row.completedAtMs}});
  }
});

test('a check made for a later print of the plate still counts', () => {
  // Every build asks "I checked the printer" before it prints a plate in doubt again, so the later print's row replaced it.
  const now = settled(project({state: 'printed', print: print('p2', 'v1', 'done'), prints: [attempt(print('p1', 'v1')), attempt(print('p2', 'v1', 'done'))], plateProgress: {[`${A}:0`]: doubt()}}), 'v1');
  assert.deepEqual([statuses(now), plateNeedsPrinterCheck(now)], [['printed', 'not-printed'], false]);
});

test('an answer about one design is never given to a later design of the same file', () => {
  for (const [status, endState] of [['printed', 'failed'], ['not-printed', 'done']]) for (const cleared of [false, true]) {
    const last = print('p1', 'v1', endState);
    const old = project({versions: [version('v1', A), version('v2', A)], prints: [attempt(last)], ...(cleared ? {} : {print: last}), plateProgress: {[`${A}:0`]: said(status, 'p1')}});
    const label = `${status}, print ${cleared ? 'cleared' : 'still the last'}`;
    assert.deepEqual(statuses(old), ['not-printed', 'not-printed'], label);
    const later = settled(old, 'v2');
    assert.deepEqual(later.plateProgress, {[`${A}:0:v1`]: said(status, 'p1')}, label);
    assert.deepEqual(statuses(later), ['not-printed', 'not-printed'], label);
    assert.deepEqual(statuses(settled({...later, pageDesign: undefined}, 'v1')), [status, 'not-printed'], `${label}: still the first one's`);
  }
});

test('an answer is found again when a stopped pass goes back to the file it was about', () => {
  // The older build left another design on the page: of file B, or of the very same file. The page is recorded from then on.
  // Choosing another plate cleared the print there, so an answer given after coming back names none.
  for (const printId of ['p1', undefined]) for (const sha256 of [B, A]) {
    const old = project({versions: [version('v1', A, {passStartedAtMs: 900}), version('v2', sha256, {passStartedAtMs: 6000})], prints: [attempt(print('p1', 'v1', 'done'))],
      current: {model: MODEL, renders: [], plateFile: {sha256, plates}}, plateProgress: {[`${A}:0`]: said('not-printed', printId), [`${sha256}:1`]: said('printed', undefined, {acknowledgedAtMs: 7000})}});
    const label = `${printId ? 'named' : 'no print named'}, ${sha256 === A ? 'the same file' : 'another file'}`;
    const later = settled(old, 'v2', sha256);
    assert.deepEqual([statuses(old), statuses(later)], [['not-printed', 'printed'], ['not-printed', 'printed']], label);
    const back = {...later, ...progressOf(later, 'v2', sha256), current: {...later.current, plateFile: {sha256: A, plates}}, pageDesign: {id: 'v1', model: MODEL}};
    assert.deepEqual(statuses(back), ['not-printed', 'not-printed'], label);
    assert.deepEqual(back.plateProgress[`${A}:0:v1`], said('not-printed', printId), label);
  }
});

test('an answer with no print goes to the design on the page, unless that was made after it', () => {
  const rows = {[`${A}:0`]: said('printed')};
  assert.deepEqual(settled(project({plateProgress: rows}), 'v1').plateProgress, {[`${A}:0:v1`]: rows[`${A}:0`]});
  const made = passStartedAtMs => project({versions: [version('v1', A), version('v2', A, {passStartedAtMs})], plateProgress: rows});
  assert.deepEqual([statuses(made(4999)), statuses(settled(made(4999), 'v2'))], [['printed', 'not-printed'], ['printed', 'not-printed']]);
  const later = settled(made(5001), 'v2');
  assert.deepEqual([statuses(made(5001)), statuses(later)], [['not-printed', 'not-printed'], ['not-printed', 'not-printed']]);
  assert.deepEqual(later.plateProgress, {[`${A}:0:v1`]: rows[`${A}:0`]}, 'the design it was about');
});

test('an answer with no print is only given to a design that can have been on the page when it was said', () => {
  const pass = (startedAtMs, status) => ({startedAtMs, endedAtMs: startedAtMs + 10, status}), row = said('printed'), rows = {[`${A}:0`]: row};
  const first = version('v1', A, {passStartedAtMs: 900});
  // A pass that stopped kept no version of what it left: 'unkept' is that design, on the page.
  const after = (passes, versions = [first]) => settled(project({versions, passes, plateProgress: rows}), 'unkept').plateProgress;
  assert.deepEqual(after([pass(900, 'done'), pass(6000, 'capped')]), {[`${A}:0:v1`]: row}, 'said before that pass');
  assert.deepEqual(after([pass(900, 'done'), pass(4000, 'capped')]), {[`${A}:0:unkept`]: row}, 'said after it');
  assert.deepEqual(after([pass(900, 'done'), pass(6000, 'capped')], []), rows, 'about a file nothing was kept of: nobody else’s');
  // Kept since, when it printed or was answered: it still says nothing of when it was made, but the stopped pass does.
  const kept = version('v2', A, {sealedAtMs: 8000});
  const on = (passes, id) => settled(project({versions: [first, kept], passes, plateProgress: rows}), id).plateProgress;
  assert.deepEqual(on([pass(900, 'done'), pass(6000, 'capped')], 'v2'), {[`${A}:0:v1`]: row});
  assert.deepEqual(on([pass(900, 'done'), pass(4000, 'capped')], 'v2'), {[`${A}:0:v2`]: row});
  // Two stopped passes around the answer: either can have made it, so it stays with the page as before.
  assert.deepEqual(on([pass(900, 'done'), pass(4000, 'failed'), pass(6000, 'capped')], 'v2'), {[`${A}:0:v2`]: row});
  // A designer's own file is no pass's: one that failed since changes nothing about what was said of it.
  const original = 'original/holder.3mf', file = {original: [original], current: original, receipts: [{path: original, name: 'holder.3mf', sha256: A, bytes: 1, format: '3mf', plates}]};
  const imported = project({kind: 'copy', versions: [], current: {model: original, renders: []}, files: file, passes: [pass(6000, 'failed')], plateProgress: rows});
  assert.deepEqual(progressOf(imported, 'original', A).plateProgress, {[`${A}:0:original`]: row});
});

test('an earlier answer cannot clear a printer check recorded against a revision', () => {
  const old = project({plateProgress: {[A + ':0']: said('printed', 'p1'), [A + ':0:v1']: doubt('p1')}});
  const migrated = settled(old, 'v1');
  assert.deepEqual(inDoubt(migrated), [true, false]);
  assert.deepEqual(statuses(migrated), ['unknown', 'not-printed']);
});

test('a send that may have reached the printer stays in doubt on every design of its file until the person says', () => {
  const last = print('p1', 'v1', undefined, {uncertain: true}), versions = [version('v1', A), version('v2', A)];
  const cases = {
    'the send is still the last print': {state: 'failed', print: last},
    'its row was saved': {plateProgress: {[`${A}:0`]: doubt()}},
    'its row was saved, and it is still the last print': {state: 'failed', print: last, plateProgress: {[`${A}:0`]: doubt()}},
    'an earlier print was answered for': {state: 'failed', print: last, prints: [attempt(print('p0', 'v1', 'done')), attempt(last)], plateProgress: {[`${A}:0`]: said('printed', 'p0')}},
    'the design has a row of another print': {plateProgress: {[`${A}:0`]: doubt(), [`${A}:0:v1`]: {status: 'printed', printId: 'p2', completedAtMs: 1}}},
    'no print on record is that send': {prints: [], plateProgress: {[`${A}:0`]: doubt('gone'), [`${A}:0:v1`]: said('printed', 'p2'), [`${A}:0:v2`]: said('not-printed')}},
  };
  for (const [label, extra] of Object.entries(cases)) for (const id of ['v1', 'v2']) {
    const old = project({versions, prints: [attempt(last)], ...extra}), on = `${label}, on ${id}`;
    const now = settled(old, id);
    for (const object of [old, now, settled(now, id), selectingPlate(selectingPlate(now, 0, 1), 0, 0)]) {
      assert.equal(plateNeedsPrinterCheck(object), true, on);
      assert.deepEqual(inDoubt(object), [true, false], on);
    }
    // The other plate's answer says nothing of this one.
    const other = {...now, ...selectingPlate(now, 0, 1)}, answered = {...other, plateProgress: acknowledgePlate(other, 'printed')};
    assert.deepEqual(inDoubt(answered), [true, false], on);
    const free = {...now, print: undefined, plateProgress: acknowledgePlate(now, 'not-printed')};
    assert.deepEqual([statuses(free)[0], inDoubt(free)], ['not-printed', [false, false]], `${on}: said`);
    const checked = {...now, print: undefined, plateProgress: plateChecked(retainedPlateProgress(now), {sha256: A, plateIndex: 0})};
    assert.deepEqual(inDoubt(checked), [false, false], `${on}: checked`);
    if (id === 'v2') assert.equal(statuses(checked)[0], 'not-printed', `${on}: that send was never its own`);
  }
});

test('an answer kept beside a print still in doubt never releases that send', () => {
  const old = project({state: 'failed', print: print('p1', 'v1', undefined, {uncertain: true}), plateProgress: {[`${A}:0`]: said('not-printed', 'p1')}});
  const now = settled(old, 'v1'), back = selectingPlate(selectingPlate(now, 0, 1), 0, 0);
  for (const object of [old, now, back]) assert.deepEqual([plateNeedsPrinterCheck(object), inDoubt(object)], [true, [true, false]]);
  assert.equal(back.print, undefined);
});

test('a kept file’s rows stay the file’s until a pass makes a design of it', () => {
  const kept = 'original/holder.3mf', rows = {[`${A}:0`]: said('not-printed', 'p1'), [`${A}:1`]: said('printed')};
  const old = project({kind: 'copy', state: 'printed', current: {model: kept, renders: []}, files: {original: [kept], current: kept, receipts: [{path: kept, name: 'holder.3mf', sha256: A, bytes: 1, format: '3mf', plates}]},
    print: print('p1', 'v1', 'done'), prints: [attempt(print('p1', 'v1', 'done'))], plateProgress: rows});
  assert.deepEqual(retainedPlateProgress(old), rows);
  assert.deepEqual(statuses(old), ['not-printed', 'printed']);
  assert.deepEqual(progressOf(old, 'v1', A).plateProgress, {[`${A}:0:v1`]: rows[`${A}:0`], [`${A}:1:v1`]: rows[`${A}:1`]});
});

// The same through the service, as an updated companion opens a project an older one saved.
const COLOURS = [{name: 'stand', colour: '#111111', material: 'PETG'}, {name: 'pads', colour: '#FFD200', material: 'PLA'}];
const RED = [{...COLOURS[0], colour: '#FF0000'}, COLOURS[1]];
const design = {...platedDesign(), colours: COLOURS}, FILE = createHash('sha256').update(design.bytes).digest('hex');
async function upgraded(t, designs, seed) {
  const root = await tempDir('plate-progress-'), store = new ObjectStore(join(root, 'objects')), services = [];
  t.after(async () => { for (const service of services) await service.close(); await rm(root, {recursive: true, force: true, maxRetries: 10, retryDelay: 20}); });
  const runTouchup = codePasses(join(root, 'passes'), designs);
  const open = () => {
    const service = new ObjectService({store: new ObjectStore(join(root, 'objects')), runTouchup, stlInfo: async () => [1, 2, 3], claudePath: '/unused',
      handoff: {backend: 'bambu-printer-mcp', process: {command: '/usr/bin/true'}}, events: {emit: async () => {}},
      print: {services: {store: undefined, relay: new InMemoryElicitationRelay({timeoutMs: 1000}), runner: {backend: 'bambu-printer-mcp', modelPlates: mcpPlates, runBundle: async () => { throw new Error('unused'); }}}}});
    services.push(service);
    return service;
  };
  const f = {service: open()};
  const {id} = await f.service.create('A phone holder', 'fit');
  await f.service.start(id); await f.service.settled(id);
  await store.update(id, o => ({...o, pageDesign: undefined, ...seed(o)}));
  await f.service.close(); f.service = open();
  f.get = () => f.service.get(id);
  f.update = async change => { await store.update(id, change); await f.reopen(); };
  f.statuses = async () => publicObject(await f.get()).plates.map(plate => plate.status);
  f.select = plate => f.service.selectPlate(id, 0, plate);
  f.say = status => f.service.setStatus(id, status);
  f.correct = async () => { await f.service.correct(id, 'Change it'); await f.service.settled(id); };
  f.reopen = async () => { await f.service.close(); f.service = open(); };
  return f;
}
const seeded = (status, endState, extra) => o => {
  const last = {...print('p1', o.versions[0].id, endState), plate: {sha256: FILE, plateIndex: 0}};
  return {state: status === 'printed' ? 'confirmed' : 'ready', print: last, plateProgress: {[`${FILE}:0`]: said(status, 'p1')}, ...extra};
};

test('an updated companion keeps the answer through the other plate, a pass and a restart', async t => {
  for (const [status, endState] of [['not-printed', 'done'], ['printed', 'failed']]) {
    const f = await upgraded(t, [design, {...design, colours: RED}, {...design, limit: {kind: 'absolute', value: 3_600_000}}], seeded(status, endState));
    assert.deepEqual(await f.statuses(), [status, 'not-printed']);
    await f.select(1); await f.say('printed');
    assert.deepEqual(await f.statuses(), [status, 'printed']);
    await f.say('not-printed'); await f.select(0); await f.reopen();
    assert.deepEqual(await f.statuses(), [status, 'not-printed']);
    // Recoloured: another design of the very same file, and nobody has said anything of its plates.
    await f.correct();
    assert.equal((await f.get()).versions.length, 2);
    assert.deepEqual(await f.statuses(), ['not-printed', 'not-printed'], `${status}: the red one`);
    await f.reopen(); await f.correct();
    assert.deepEqual(await f.statuses(), [status, 'not-printed'], `${status}: back at the first`);
  }
});

test('an updated companion gives a stopped pass’s design none of the answers said before it', async t => {
  for (const status of ['printed', 'not-printed']) {
    const f = await upgraded(t, [design, {...design, colours: RED, limit: {kind: 'absolute', value: 3_600_000}}, {...design, limit: {kind: 'absolute', value: 3_600_000}}], () => ({}));
    const {versions: [first]} = await f.get(), row = said(status, undefined, {acknowledgedAtMs: Date.now()});
    await new Promise(resolve => setTimeout(resolve, 5));
    await f.correct();
    // As the older build left it: the red one on the page, unkept, and the answer by file and plate alone.
    await f.update(o => ({...o, pageDesign: undefined, print: undefined, prints: [attempt({...print('p1', first.id, 'done'), plate: {sha256: FILE, plateIndex: 0}})], plateProgress: {[`${FILE}:0`]: row}}));
    assert.deepEqual(await f.statuses(), ['not-printed', 'not-printed'], `${status}: before the page is known`);
    await f.select(1); await f.say('printed');
    const red = await f.get();
    assert.equal(red.versions.length, 2);
    assert.deepEqual(await f.statuses(), ['not-printed', 'printed'], status);
    assert.deepEqual(red.plateProgress[`${FILE}:0:${first.id}`], row, status);
    await f.reopen(); await f.correct();
    assert.equal((await f.get()).pageDesign.id, first.id);
    assert.deepEqual(await f.statuses(), [status, 'not-printed'], `${status}: back at the first`);
  }
});

test('an updated companion still asks about a send in doubt after a recolour', async t => {
  const f = await upgraded(t, [design, {...design, colours: RED}], o => ({state: 'ready', prints: [attempt({...print('p1', o.versions[0].id), plate: {sha256: FILE, plateIndex: 0}, uncertain: true})],
    plateProgress: {[`${FILE}:0`]: doubt()}}));
  await f.correct(); await f.reopen();
  assert.equal(plateNeedsPrinterCheck(await f.get()), true);
  await f.say('not-printed');
  assert.deepEqual([plateNeedsPrinterCheck(await f.get()), await f.statuses()], [false, ['not-printed', 'not-printed']]);
  assert.ok(!Object.values((await f.get()).plateProgress).some(row => row.uncertain));
});
