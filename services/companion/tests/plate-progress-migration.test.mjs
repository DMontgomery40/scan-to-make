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

// The printer said it finished after the camera check saw nothing coming out: its word alone is no print (`printedOut`).
const flagged = (printId, extra) => { const item = print(printId, 'v1', 'done', extra); return {...item, monitor: {...item.monitor, checkSent: true, checkMessage: 'Nothing is coming out of the nozzle.'}}; };
const ENDED = Date.parse('2026-12-23T12:00:00.000Z');

test('a finish the camera check spoke against prints no plate, as the last print or an earlier one', () => {
  const page = {pageDesign: {id: 'v1', model: MODEL}}, seen = object => projectPlates(object).map(plate => [plate.status, plate.completedAtMs]);
  const none = ['not-printed', undefined];
  const real = {...flagged('p1'), monitor: {...flagged('p1').monitor, checkSent: undefined}};
  for (const state of ['printed', 'confirmed', 'failed', 'sent', 'ready']) {
    assert.deepEqual(seen(project({...page, state, print: flagged('p1'), prints: [attempt(flagged('p1'))]})), [['unknown', undefined], none], state);
    assert.deepEqual(seen(project({...page, state, print: real, prints: [attempt(real)]})), [['printed', ENDED], none], `${state}, nothing against it`);
  }
  assert.deepEqual(seen(project({...page, prints: [attempt(flagged('p1'))]})), [none, none], 'only in the attempts');
  assert.deepEqual(seen(project({...page, prints: [attempt(real)]})), [['printed', ENDED], none]);
  // The one before it did print, and stays when it did.
  assert.deepEqual(seen(project({...page, prints: [attempt(print('p0', 'v1', 'done')), attempt(flagged('p1'))]})), [['printed', ENDED], none]);
  const again = project({...page, state: 'printed', print: flagged('p1'), prints: [attempt(print('p0', 'v1', 'done')), attempt(flagged('p1'))], plateProgress: {[`${A}:0:v1`]: {status: 'printed', printId: 'p0', completedAtMs: 1}}});
  assert.deepEqual(seen(again), [['unknown', 1], none]);
  assert.equal(plateNeedsPrinterCheck(again), false, 'it ended: nothing is in doubt on the printer');
});

test('a plate an older build saved as printed on that finish alone is no longer, and an answer about it stands', () => {
  const page = {pageDesign: {id: 'v1', model: MODEL}}, prints = [attempt(print('p0', 'v1', 'done')), attempt(flagged('p1'))];
  const row = completedAtMs => ({[`${A}:0:v1`]: {status: 'printed', printId: 'p1', completedAtMs}});
  for (const last of [{}, {state: 'printed', print: flagged('p1')}]) {
    const seen = plateProgress => { const [{status, completedAtMs}] = projectPlates(project({...page, ...last, prints, plateProgress})); return [status, completedAtMs]; };
    assert.deepEqual(seen(row(ENDED)), ['unknown', undefined], 'its date was that finish');
    assert.deepEqual(seen(row(1)), ['unknown', 1], 'its date was an earlier print');
    for (const status of ['printed', 'not-printed']) assert.equal(seen({[`${A}:0:v1`]: said(status, 'p1')})[0], status);
  }
  const old = project({...page, state: 'printed', print: flagged('p1'), prints});
  const answered = {...old, plateProgress: acknowledgePlate(old, 'printed')};
  assert.deepEqual([statuses(answered), statuses(selectingPlate(answered, 0, 1))], [['printed', 'not-printed'], ['printed', 'not-printed']]);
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
  // An older installation is stopped before the new one reads its file. In particular its background
  // part-mesh writer must not race a fixture using another store's independent write queue.
  await f.service.close();
  await store.update(id, o => ({...o, pageDesign: undefined, ...seed(o)}));
  f.service = open();
  f.get = () => f.service.get(id);
  f.update = async change => { await f.service.close(); await store.update(id, change); f.service = open(); };
  f.statuses = async () => publicObject(await f.get()).plates.map(plate => plate.status);
  f.select = plate => f.service.selectPlate(id, 0, plate);
  f.say = status => f.service.setStatus(id, status);
  /** Project history's answer, which names the design. */
  f.history = async (status, version) => f.service.setProjectSettings(id, {versionId: (version ?? (await f.get()).versions.at(-1)).id, status});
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

const uncertainSend = (o, plateIndex, extra) => ({...print('p2', o.versions[0].id), plate: {sha256: FILE, plateIndex}, uncertain: true, ...extra});
/** The second plate's send may have reached the printer, and it is still the last print. */
const inDoubtNow = o => ({state: 'failed', failure: 'Check the printer.', print: uncertainSend(o, 1)});
const checks = async f => { const object = await f.get(); return [plateNeedsPrinterCheck(object), inDoubt(object)]; };

test('It works from the project’s history is the design’s, never the chosen plate’s that hasn’t printed', async t => {
  for (const answer of ['works', 'needs-changes']) for (const [label, change, status, doubtful] of [
    ['not printed', () => ({}), 'not-printed', false],
    ['its send in doubt', inDoubtNow, 'unknown', true],
    ['its send in doubt, kept on its row alone', o => ({plateProgress: {...o.plateProgress, [`${FILE}:1:${o.versions[0].id}`]: doubt('p2')}}), 'unknown', true],
    ['printed before, its reprint in doubt', o => ({...inDoubtNow(o), plateProgress: {...o.plateProgress, [`${FILE}:1:${o.versions[0].id}`]: said('printed', 'p0')}}), 'unknown', true]]) {
    const on = `${answer}: ${label}`, f = await upgraded(t, [design], () => ({}));
    await f.say('printed'); await f.select(1);
    await f.update(o => ({...o, ...change(o)}));
    const before = await f.get();
    await f.history(answer);
    const after = await f.get();
    assert.equal(after.versions[0].outcome, answer, on);
    assert.equal(after.versions[0].printedAtMs, before.versions[0].printedAtMs, on);
    assert.deepEqual([await f.statuses(), await checks(f)], [['printed', status], [doubtful, [false, doubtful]]], on);
    // The page is still about the second plate: neither Done, nor rid of what its send still asks.
    assert.deepEqual([after.state, after.outcome, after.failure, after.print, after.plateProgress], [before.state, before.outcome, before.failure, before.print, before.plateProgress], on);
    // What is said of that plate is.
    await f.reopen(); await f.say('printed');
    assert.deepEqual([await f.statuses(), await checks(f)], [['printed', 'printed'], [false, [false, false]]], `${on}: said of the plate`);
  }
});

test('It works from the history leaves a send in doubt of the plate that isn’t chosen, and marks no other', async t => {
  const f = await upgraded(t, [design], o => ({plateProgress: {[`${FILE}:0:${o.versions[0].id}`]: doubt()}}));
  await f.select(1); await f.history('works');
  assert.deepEqual([await f.statuses(), (await checks(f))[1]], [['unknown', 'not-printed'], [true, false]]);
  assert.equal((await f.get()).versions[0].outcome, 'works');
});

test('It works from the history is still the chosen plate’s when it is the one that printed, or the only one sent', async t => {
  const printed = o => ({state: 'printed', print: {...print('p1', o.versions[0].id, 'done'), plate: {sha256: FILE, plateIndex: 1}}});
  for (const [label, change] of [['printed', printed], ['the only one sent', inDoubtNow], ['none sent', () => ({})]]) {
    const f = await upgraded(t, [design], () => ({}));
    await f.select(1); await f.update(o => ({...o, ...change(o)})); await f.history('works');
    const after = await f.get();
    assert.deepEqual([after.state, after.outcome, after.versions[0].outcome], ['confirmed', 'works', 'works'], label);
    assert.deepEqual([await f.statuses(), await checks(f)], [['not-printed', 'printed'], [false, [false, false]]], label);
  }
});

test('what is said of a changed design never settles a send in doubt of the design before it', async t => {
  const changed = {...platedDesign(['stand', 'pads'], {mark: 'taller'}), colours: COLOURS};
  // Of plates of its own, or in one piece. An older print names no plate: it was its design's first.
  for (const [kind, next] of [['plates', changed], ['one piece', {}]]) for (const plate of [1, 0]) for (const answer of ['printed', 'works', 'not-printed']) {
    const on = `${kind}, plate ${plate + 1}, ${answer}`, f = await upgraded(t, [design, next, {...design, limit: {kind: 'absolute', value: 3_600_000}}], () => ({}));
    if (plate) await f.select(1);
    await f.update(o => ({...o, ...inDoubtNow(o), print: uncertainSend(o, plate, plate ? {} : {plate: undefined})}));
    await f.correct();
    assert.notEqual((await f.get()).pageDesign.id, (await f.get()).versions[0].id, on);
    await f.say(answer); await f.reopen();
    if (kind === 'plates') assert.equal((await f.statuses())[0], answer === 'not-printed' ? answer : 'printed', on);
    await f.correct();
    assert.equal((await f.get()).pageDesign.id, (await f.get()).versions[0].id, `${on}: back at the first`);
    await f.select(plate);
    assert.deepEqual(await checks(f), [true, [plate === 0, plate === 1]], on);
    // Said of that very plate, it is settled.
    await f.say('not-printed');
    assert.deepEqual([await checks(f), await f.statuses()], [[false, [false, false]], ['not-printed', 'not-printed']], `${on}: said of it`);
  }
});

test('what is said of the same plate in other colours still settles its send', async t => {
  const f = await upgraded(t, [design, {...design, colours: RED}, design], () => ({}));
  await f.select(1); await f.update(o => ({...o, ...inDoubtNow(o)})); await f.correct();
  assert.deepEqual(await checks(f), [true, [false, true]]);
  await f.say('printed'); await f.correct(); await f.reopen();
  assert.deepEqual(await checks(f), [false, [false, false]]);
});
