import test from 'node:test';
import {createHash} from 'node:crypto';
import assert from 'node:assert/strict';
import {mkdir, readFile, rm, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {DispatchedPrintError, HandoffBundleStore, InMemoryElicitationRelay, PrinterHandoffRunner, PrinterMcpError} from '@scan-to-make/printer-handoff';
import {ObjectStore} from '../dist/objects/store.js';
import {ObjectService, InvalidStateError, sendingWords} from '../dist/objects/service.js';
import {createControlDispatcher} from '../dist/local-control-services.js';
import {createObjectRoutes, publicObject} from '../dist/objects/http.js';
import {plateNeedsPrinterCheck} from '../dist/objects/plates.js';
import {createServer} from 'node:http';
import {PrintEstimateSchema} from '@scan-to-make/contracts/counterpart';
import {proposeSingleSpool} from './fixtures/mcp-propose-filaments.mjs';
import {showing, showingRunner} from './support/shown-print.mjs';
import {blockedRow, blockedSpoolProposals, dockSpools} from './support/mcp-filaments.mjs';
import {tempDir} from './support/temp.mjs';

const STL = Buffer.from('solid m\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 1 0 0\nvertex 0 1 0\nendloop\nendfacet\nendsolid m\n' + ' '.repeat(40));
// The advertised Bambu hardware-confirmation schema (including its unchecked default).
const CONFIRM = {type: 'object', properties: {confirmed: {type: 'boolean', title: 'I checked the printer and confirm this operation', default: false}}, required: ['confirmed']};

async function setup({singleService, runnerFails, afterDispatch, uncertain, objects = 1, slowMs = 0, schema = CONFIRM, mode = 'form', timeoutMs = 5000, inventory = loadedSpools(), progressUpdates, printerReport, relayExpiresEarlyMs, runTouchup} = {}) {
  const root = await tempDir('objects-print-');
  const store = new ObjectStore(join(root, 'objects'));
  const relay = new InMemoryElicitationRelay({timeoutMs});
  if (relayExpiresEarlyMs) {
    // The relay's own expiry firing before Date.now() reaches expiresAtMs, as a Node timer can.
    const request = relay.request.bind(relay);
    relay.request = (...args) => {
      const answer = request(...args);
      const asked = relay.pending().at(-1);
      setTimeout(() => relay.respond(asked.id, {action: 'cancel'}), Math.max(0, asked.expiresAtMs - Date.now() - relayExpiresEarlyMs));
      return answer;
    };
  }
  const bundles = new HandoffBundleStore(join(root, 'bundles'));
  const answers = [];
  const runs = [];
  const runner = {
    backend: 'bambu-printer-mcp',
    filaments: async () => inventory,
    runBundle: async (bundleStore, id, options = {}) => {
      runs.push({id, options});
      for (const update of progressUpdates ?? []) await options.onProgress?.(update);
      await new Promise(r => setTimeout(r, slowMs));
      if (runnerFails) throw new Error(runnerFails);
      if (uncertain) { await bundleStore.setStatus(id, 'uncertain', 'dispatch-uncertain'); throw Object.assign(new Error('dispatch-uncertain'), {code: 'dispatch-uncertain'}); }
      const result = await relay.request({method: 'elicitation/create', params: {mode, message: 'Printer: P1S. Build plate is clear?', requestedSchema: schema}},
        {bundleId: id});
      answers.push({id, result});
      result.bundleId = id;
      if (result.action !== 'accept') throw new Error('declined');
      if (afterDispatch) throw afterDispatch;
      return {bundleId: id};
    },
  };
  showingRunner(runner);
  // One printer, 'default', whose MCP reports an AMS (counterpart_printer_info) and its last counterpart_print_progress.
  const services = {store: bundles, relay, runner};
  const printers = {capabilities: () => ({contract:'counterpart/1', filaments: 'ams'}), lastReport: () => printerReport, session: () => undefined,
    record() {}, refresh: async () => {}, printing: async () => false, list: () => ({defaultDestinationId: 'default', destinations: []})};
  const emitted = [];
  const service = showing(new ObjectService({store, events: {emit: async event => { emitted.push(event); }}, runTouchup: runTouchup ?? (async () => { throw new Error('not used'); }), stlInfo: async () => undefined, claudePath: '/c',
    handoff: {backend: 'bambu-printer-mcp', process: {command: '/usr/bin/true'}}, printers,
    printerCatalog: {defaultDestinationId: 'default', canonical: id => id, destinations: [{id: 'default', name: 'Bambu Lab P1S', backend: 'bambu-printer-mcp', source: 'current', origin: 'printer-handoff'}],
      resolve: id => id === 'default' ? {backend: 'bambu-printer-mcp', process: {command: '/usr/bin/true'}} : undefined},
    print: {services, ...(singleService ? {} : {destinations: new Map([['default', services]])})}}));
  const made = [];
  for (let i = 0; i < objects; i++) {
    const object = await store.create('A hook.');
    await mkdir(join(store.dir(object.id), 'current'), {recursive: true});
    await writeFile(join(store.dir(object.id), 'current', 'model.stl'), STL);
    await store.update(object.id, o => ({...o, state: 'ready', current: {model: 'current/model.stl', renders: []}}));
    made.push(object);
  }
  return {service, store, object: made[0], objects: made, answers, relay, runs, bundles, emitted, runner, root, printers};
}
const approve = async (service, id) => {
  const question = await until(async () => (await service.get(id)).printConfirmation);
  return service.answerPrintConfirmation(id, question.id, {action: 'accept', content: {confirmed: true}});
};
const until = async check => { for (let i = 0; i < 200; i++) { const value = await check(); if (value) return value; await new Promise(r => setTimeout(r, 10)); } throw new Error('timed out'); };

// #784: missing evidence is never evidence that nothing was sent. An unreadable handoff record, a destination that is
// gone, or the call's own dispatch-uncertain keeps the print uncertain, so Print asks for "Check print result" first.
async function retainedPlate(f) {
  const sha256 = createHash('sha256').update(STL).digest('hex');
  await f.store.update(f.object.id, o => ({...o, kind: 'published',
    files: {current: 'current/model.stl', receipts: [{name: 'model.stl', path: 'current/model.stl', format: 'stl', sha256, byteLength: STL.length,
      plates: [{index: 0, name: 'Base', sliced: false}]}]}, publishedSelection: {fileIndex: 0, plateIndex: 0, sliced: false}}));
  return {sha256, plateIndex: 0};
}
function assertUncertainPlate(object) {
  assert.equal(object.print.uncertain, true);
  assert.doesNotMatch(object.failure ?? '', /interrupted/);
  const plate = publicObject(object).plates[0];
  assert.equal(plate.status, 'unknown');
  assert.equal(plate.uncertain, true);
  assert.equal(plateNeedsPrinterCheck(object), true);
}

async function checkedRetry(f) {
  await assert.rejects(f.service.print(f.object.id), InvalidStateError);
  const before = f.runs.length;
  await f.service.print(f.object.id, {checked: true, printCheckId: publicObject(await f.service.get(f.object.id)).printCheckId});
  await approve(f.service, f.object.id);
  await f.service.settled(f.object.id);
  assert.equal(f.runs.length, before + 1);
}

for (const reread of ['unreadable', 'failed', 'printed'])
test(`a print stays uncertain when its record is ${reread === 'unreadable' ? 'unreadable' : `read as ${reread}`} after a lost reply or a dispatch-uncertain error`, async t => {
  const f = await setup({afterDispatch: reread === 'unreadable' ? new Error('fixture reply lost') : new PrinterMcpError('dispatch-uncertain')});
  t.after(() => f.service.close());
  await retainedPlate(f);
  await f.service.print(f.object.id);
  const id = (await f.service.get(f.object.id)).print.bundleId;
  if (reread === 'unreadable') await writeFile(join(f.bundles.directory(id), 'handoff.json'), '{');
  else await f.bundles.setStatus(id, reread);
  await approve(f.service, f.object.id);
  const failed = await f.service.settled(f.object.id);
  assertUncertainPlate(failed);
  assert.equal(f.emitted.some(e => e.type === 'print.not-started'), false);
  await checkedRetry(f);
});

test("an ordinary lost reply with a readable failed handoff tells the phone the print didn't start", async t => {
  const f = await setup({afterDispatch: new Error('fixture reply lost')});
  t.after(() => f.service.close());
  await f.service.print(f.object.id);
  await f.bundles.setStatus((await f.service.get(f.object.id)).print.bundleId, 'failed');
  await approve(f.service, f.object.id);
  const failed = await f.service.settled(f.object.id);
  assert.equal(failed.state, 'failed');
  assert.equal(failed.print?.uncertain, undefined);
  assert.equal(f.emitted.some(event => event.type === 'print.not-started'), true);
});

for (const dispatch of ['timeout', 'accepted', 'upload-error']) {
  test('the companion uses the handoff runner’s real status writes on ' + dispatch, async t => {
    const f = await setup();
    t.after(() => f.service.close());
    const server = fileURLToPath(new URL('../../printer-handoff/tests/fixtures/fixture-printer-server.mjs', import.meta.url));
    const log = join(f.root, 'calls.jsonl');
    const handoff = new PrinterHandoffRunner({
      backend: f.runner.backend, selection: {model: 'p1s', nozzleDiameterMm: 0.4, material: 'PLA'},
      process: {command: process.execPath, args: [server, 'bambu', log], cwd: f.root, env: {HANDOFF_FIXTURE_DISPATCH: dispatch}},
      timeouts: {connectMs: 5000, toolMs: 1200, elicitationMs: 5000},
    }, {relay: f.relay, onStep(step) {
      if (step === 'print' && dispatch === 'accepted') throw new Error('progress observer stopped');
    }});
    const simulate = f.runner.runBundle;
    f.runner.runBundle = handoff.runBundle.bind(handoff);
    await f.service.print(f.object.id);
    if (dispatch !== 'upload-error') await approve(f.service, f.object.id);
    const object = await f.service.settled(f.object.id);
    const bundle = await f.bundles.read(object.print.bundleId);
    assert.equal(f.emitted.some(e => e.type === 'print.not-started'), dispatch === 'upload-error');
    if (dispatch === 'timeout') {
      assert.equal(bundle.status, 'uncertain');
      assert.equal(object.print.uncertain, true);
      f.runner.runBundle = simulate;
      await checkedRetry(f);
    } else if (dispatch === 'accepted') {
      assert.equal(bundle.status, 'printed');
      assert.equal(object.state, 'sent');
    } else {
      assert.equal(bundle.status, 'failed');
      assert.equal(object.state, 'failed');
    }
    assert.equal((await readFile(log, 'utf8')).trim().split('\n').map(JSON.parse).filter(c => c.tool === 'print_3mf').length, 1);
  });
}

for (const unavailable of ['an unreadable record', 'its destination gone'])
test(`after a restart, a print being sent stays uncertain with ${unavailable}`, async t => {
  const f = await setup(); t.after(() => f.service.close());
  const plate = await retainedPlate(f);
  await f.store.update(f.object.id, o => ({...o, state: 'printing', print: {bundleId: '00000000-0000-4000-8000-000000000001', printId: 'interrupted', plate, destinationId: 'default'}}));
  let resumed = f.service;
  if (unavailable === 'an unreadable record') f.bundles.read = async () => { throw new Error('fixture bundle read failed'); };
  else {
    resumed = new ObjectService({store: f.store, runTouchup: async () => { throw Error('unused'); }, stlInfo: async () => undefined, claudePath: '/unused'});
    t.after(() => resumed.close());
  }
  await resumed.resume();
  assertUncertainPlate(await f.store.get(f.object.id));
});

test('after a restart, a print already marked uncertain stays uncertain even when its record reads as not sent', async t => {
  const f = await setup(); t.after(() => f.service.close());
  const plate = await retainedPlate(f);
  const bundle = await f.bundles.create({stl: STL, prompt: '', backend: 'bambu-printer-mcp'});
  await f.store.update(f.object.id, o => ({...o, state: 'printing', print: {bundleId: bundle.id, printId: 'interrupted', plate, destinationId: 'default', uncertain: true}}));
  await f.service.resume();
  assertUncertainPlate(await f.store.get(f.object.id));
});

for (const status of ['ready', 'failed', 'sliced', 'printed', 'uncertain'])
test('restart recovers the print from a readable ' + status + ' record', async t => {
  const f = await setup(); t.after(() => f.service.close());
  const plate = await retainedPlate(f);
  const bundle = await f.bundles.create({stl: STL, prompt: '', backend: 'bambu-printer-mcp'});
  await f.store.update(f.object.id, o => ({...o, state: 'printing', print: {bundleId: bundle.id, printId: 'interrupted', plate, destinationId: 'default'}}));
  if (status !== 'ready') await f.bundles.setStatus(bundle.id, status);
  await f.service.resume();
  const object = await f.store.get(f.object.id);
  if (status === 'printed' || status === 'uncertain') {
    assertUncertainPlate(object);
    await checkedRetry(f);
    return;
  }
  assert.equal(object.failure, 'interrupted when your Mac restarted the app');
  assert.equal(object.print.uncertain, undefined);
  assert.equal(plateNeedsPrinterCheck(object), false);
});

test('printing with no model is refused', async () => {
  const {service, store} = await setup();
  const bare = await store.create();
  await assert.rejects(service.print(bare.id), InvalidStateError);
});

// #827: a Mac with no printer yet still lists and shows its projects; printing and estimates say what's missing.
test('with no printer set up, projects list and show, and print and estimate say to add a printer', async () => {
  const root = await tempDir('objects-noprinter-');
  const store = new ObjectStore(join(root, 'objects'));
  const service = new ObjectService({store, runTouchup: async () => { throw new Error('not used'); }, claudePath: ''});
  const object = await store.create('A hook.');
  await mkdir(join(store.dir(object.id), 'current'), {recursive: true});
  await writeFile(join(store.dir(object.id), 'current', 'model.stl'), STL);
  await store.update(object.id, o => ({...o, state: 'ready', current: {model: 'current/model.stl', renders: []}}));
  assert.deepEqual((await service.list()).map(item => item.id), [object.id]);
  assert.equal((await service.get(object.id)).id, object.id);
  assert.deepEqual(service.printers(), {defaultDestinationId: undefined, destinations: []});
  for (const call of [() => service.print(object.id), () => service.estimate(object.id)])
    await assert.rejects(call(), error => error instanceof InvalidStateError && error.message === 'Add a printer in Settings › Printers first.');
});

test('chosen live filament sets slicing profile and AMS slot; a changed spool is refused', async () => {
  const tray = {slot:1, loaded:true, tray_color:'FEC600FF', tray_type:'PLA', tray_info_idx:'GFA00',
    display_name:'PLA Basic PLA #FEC600', spool_name:'Sunflower Yellow PLA Basic', label:'A2', resolved_profile_path:'/profiles/yellow-pla.json'};
  const {service, object, runs, bundles} = await setup({inventory:{trays:[tray]}});
  const [choice] = await service.filaments(object.id);
  // The spool in the MCP's words (spool_name, label), never its raw display string.
  assert.deepEqual(choice, {slot:1, colour:'#FEC600', material:'PLA', name:'Sunflower Yellow PLA Basic', label:'A2', filamentId:'GFA00', destinationId:'default', feed:'ams', suggested:true,
    suggestion:'A2 · Sunflower Yellow PLA Basic is the first loaded spool with a slicing profile.'});
  delete tray.spool_name; delete tray.label;
  const [older] = await service.filaments(object.id);
  assert.equal(older.name, 'PLA', 'an MCP without spool names shows the material, not its display string');
  tray.spool_name = 'Sunflower Yellow PLA Basic'; tray.label = 'A2';
  await assert.rejects(service.print(object.id, {filament:{...choice, destinationId:'other-printer'}}), /filament changed/);
  tray.tray_color = '000000FF';
  await assert.rejects(service.print(object.id, {filament:choice}), /chosen spool changed/);
  assert.equal(runs.length, 0);
  tray.tray_color = 'FEC600FF';
  const started = await service.print(object.id, {filament:choice});
  const bundle = await bundles.read(started.print.bundleId);
  assert.deepEqual(bundle.selection, {material:'PLA', useAms:true, amsSlots:[1], autoMatchAms:false});
  assert.deepEqual(runs[0].options.slicer, {loadFilaments:'/profiles/yellow-pla.json', filamentColours:'#FEC600'});
  // The spool it prints from stays with the print once it is sent, as the MCP reported it then.
  assert.equal(started.print.spools, undefined, 'nothing is recorded before the print is sent');
  await approve(service, object.id);
  assert.deepEqual((await service.settled(object.id)).print.spools, [{colour:'#FEC600', material:'PLA', name:'Sunflower Yellow PLA Basic'}]);
});

test('Mac local control carries the selected filament through to print preparation', async () => {
  const inventory = {trays:[{slot:3, loaded:true, tray_color:'5B6579FF', tray_type:'PLA', tray_info_idx:'GFA00',
    display_name:'Blue PLA', resolved_profile_path:'/profiles/blue.json'}]};
  const {service, object, bundles, runs} = await setup({inventory});
  const dispatch = createControlDispatcher({auth:{}, companionVersion:'test', objects:service});
  const [choice] = (await dispatch('objects.filaments', {id:object.id})).filaments;
  const started = (await dispatch('objects.print', {id:object.id, checked:false, filament:choice})).object;
  assert.deepEqual((await bundles.read(started.print.bundleId)).selection.amsSlots, [3]);
  assert.equal(runs[0].options.slicer.filamentColours, '#5B6579');
  await approve(service, object.id);
  await service.settled(object.id);
});

test('phone inventory and print route preserve filament selection and printer scope', async t => {
  const inventory = {trays:[{slot:1, loaded:true, tray_color:'FEC600FF', tray_type:'PLA', tray_info_idx:'GFA00',
    display_name:'Yellow PLA', resolved_profile_path:'/profiles/pla.json'}]};
  const {service, object, bundles, runs} = await setup({inventory});
  const scopes = [], routes = createObjectRoutes(service);
  const server = createServer((request, response) => void routes.handle(request, response, async scope => { scopes.push(scope); }, () => undefined));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const endpoint = `http://127.0.0.1:${server.address().port}/v1/objects/${object.id}`;
  const inventoryResponse = await fetch(endpoint + '/filaments');
  assert.equal(inventoryResponse.status, 200);
  const [filament] = (await inventoryResponse.json()).filaments;
  assert.equal(filament.colour, '#FEC600');
  assert.equal('profile' in filament, false);
  const send = body => fetch(endpoint + '/print', {method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify(body)});
  assert.equal((await send({filament:{...filament, slot:4096}})).status, 400, 'outside the protocol range');
  assert.equal((await send({filament:{...filament, slot:999}})).status, 409, 'valid slot number, absent from this inventory');
  assert.equal(runs.length, 0);
  const result = await send({checked:false, filament});
  assert.equal(result.status, 200);
  const started = (await result.json()).object;
  assert.deepEqual((await bundles.read(started.print.bundleId)).selection.amsSlots, [1]);
  assert.equal(runs[0].options.slicer.filamentColours, '#FEC600');
  assert.deepEqual(scopes, Array(4).fill('printer-handoff:use'));
  await approve(service, object.id);
  await service.settled(object.id);
});

test('only the person answers the printer question: explicit checked values are required, and there is no bed check', async () => {
  const {service, object, answers} = await setup();
  const printing = await service.print(object.id);
  assert.equal(printing.state, 'printing');
  assert.ok(printing.print.bundleId);
  const waiting = await until(async () => (await service.get(object.id)).printConfirmation);
  assert.equal(waiting.message, 'Printer: P1S. Build plate is clear?');
  assert.equal(waiting.supported, true);
  assert.deepEqual(waiting.fields, [{name: 'confirmed', title: 'I checked the printer and confirm this operation', required: true, default: false}]);
  assert.equal(answers.length, 0);
  assert.equal((await service.get(object.id)).state, 'printing');
  assert.equal('plate' in (await service.get(object.id)), false);
  await service.answerPrintConfirmation(object.id, waiting.id, {action: 'accept', content: {confirmed: true}});
  const done = await service.settled(object.id);
  assert.equal(done.state, 'sent'); // A fake printer reports nothing: dispatched, not proven printed.
  assert.equal(done.printConfirmation, undefined);
  assert.deepEqual(answers[0].result, {action: 'accept', content: {confirmed: true}, bundleId: answers[0].id});
});

test('a print that fails says why', async () => {
  const {service, object} = await setup({runnerFails: 'The printer is busy'});
  await service.print(object.id);
  const done = await service.settled(object.id);
  assert.equal(done.state, 'failed');
  assert.match(done.failure, /printer is busy/);
});

test('a print the printer took is printed, even if saving its files failed afterwards', async () => {
  const {service, object} = await setup({afterDispatch: new DispatchedPrintError('could not save the sliced file', new Error('disk full'))});
  await service.print(object.id);
  await approve(service, object.id);
  assert.equal((await service.settled(object.id)).state, 'sent'); // A fake printer reports nothing: dispatched, not proven printed.
});

test('two quick Print taps start one print', async () => {
  const {service, object, runs} = await setup({slowMs: 30});
  const [first, second] = await Promise.allSettled([service.print(object.id), service.print(object.id)]);
  assert.equal([first, second].filter(r => r.status === 'fulfilled').length, 1);
  assert.ok([first, second].find(r => r.status === 'rejected').reason instanceof InvalidStateError);
  await approve(service, object.id);
  await service.settled(object.id);
  assert.equal(runs.length, 1);
});

test('with two prints waiting, each explicit answer reaches its own print', async () => {
  const {service, objects: [a, b], answers, runs} = await setup({objects: 2});
  await service.print(a.id);
  await service.print(b.id);
  await until(async () => (await service.get(a.id)).printConfirmation && (await service.get(b.id)).printConfirmation);
  await approve(service, a.id);
  assert.equal((await service.settled(a.id)).state, 'sent'); // A fake printer reports nothing: dispatched, not proven printed.
  assert.deepEqual(answers.map(x => x.id), [runs.find(r => r.id === answers[0].id).id]);
  assert.equal(answers[0].id, (await service.get(a.id)).print.bundleId);
  assert.equal((await service.get(b.id)).state, 'printing');
  await approve(service, b.id);
  assert.equal((await service.settled(b.id)).state, 'sent'); // A fake printer reports nothing: dispatched, not proven printed.
});

test('a print that may have reached the printer is never sent again until the user checks', async () => {
  const {service, object, runs} = await setup({uncertain: true});
  await service.print(object.id);
  const failed = await service.settled(object.id);
  assert.equal(failed.state, 'failed');
  assert.equal(failed.print.uncertain, true);
  assert.match(failed.failure, /may have started/);
  await assert.rejects(service.print(object.id), InvalidStateError);
  assert.equal(runs.length, 1);
  const first = publicObject(failed).printCheckId;
  assert.match(first, /^[0-9a-f]{64}$/);
  assert.equal(publicObject(await service.get(object.id)).printCheckId, first);
  await assert.rejects(service.print(object.id, {checked: true}), /last send changed/);
  await assert.rejects(service.print(object.id, {checked: false, printCheckId: first}), /may already be printing/);
  const sheet = {checked: true, printCheckId: first};
  await service.print(object.id, sheet);
  const retry = await service.settled(object.id);
  assert.notEqual(retry.print.printId, failed.print.printId);
  assert.notEqual(publicObject(retry).printCheckId, first);
  // The other sheet saw the same state but never checked the second attempt.
  await assert.rejects(service.print(object.id, sheet), /last send changed/);
  await service.setStatus(object.id, 'not-printed');
  assert.equal(publicObject(await service.get(object.id)).printCheckId, undefined);
  await assert.rejects(service.print(object.id, sheet), /last send changed/);
  assert.equal(runs.length, 2);
});

test('closing the service stops a print in progress and waits for it', async () => {
  const {service, object, runs} = await setup();
  await service.print(object.id);
  await until(async () => (await service.get(object.id)).printConfirmation);
  await service.close();
  assert.equal(runs[0].options.signal.aborted, true);
  assert.equal((await service.get(object.id)).printConfirmation, undefined);
});

test('answers are bound to the current question and preserve explicit false values', async () => {
  const {service, object, answers} = await setup();
  await service.print(object.id);
  const question = await until(async () => (await service.get(object.id)).printConfirmation);
  for (const answer of [{action: 'accept', content: {}}, {action: 'accept', content: {confirmed: 'true'}},
    {action: 'accept', content: {confirmed: true, extra: true}}, {action: 'cancel', content: {confirmed: true}}]) {
    await assert.rejects(service.answerPrintConfirmation(object.id, question.id, answer), InvalidStateError);
  }
  await assert.rejects(service.answerPrintConfirmation(object.id, '00000000-0000-4000-8000-000000000001', {action: 'accept', content: {confirmed: true}}), InvalidStateError);
  assert.equal(answers.length, 0);
  await service.answerPrintConfirmation(object.id, question.id, {action: 'accept', content: {confirmed: false}});
  await service.settled(object.id);
  assert.deepEqual(answers[0].result.content, {confirmed: false});
  // The fixture accepted it (a false checkbox is the MCP's to judge) and reports nothing back: printing again needs the check.
  await service.print(object.id, {checked: true, printCheckId: publicObject(await service.get(object.id)).printCheckId});
  const next = await until(async () => (await service.get(object.id)).printConfirmation);
  assert.notEqual(next.id, question.id);
  await assert.rejects(service.answerPrintConfirmation(object.id, question.id, {action: 'accept', content: {confirmed: true}}), InvalidStateError);
  await service.answerPrintConfirmation(object.id, next.id, {action: 'cancel'});
  const cancelled = await service.settled(object.id);
  assert.equal(cancelled.printConfirmation, undefined);
  assert.equal(cancelled.state, 'ready');
  assert.equal(cancelled.failure, undefined);
});

test('unknown schemas and modes preserve the original question but only permit cancellation', async () => {
  for (const options of [{schema: {type: 'object', properties: {name: {type: 'array'}}}}, {mode: 'url'},
    {schema: undefined, mode: 'url'}, {schema: {...CONFIRM, anyOf: [{required: ['confirmed']}]}}]) {
    const {service, object, answers} = await setup(options);
    await service.print(object.id);
    const question = await until(async () => (await service.get(object.id)).printConfirmation);
    assert.equal(question.supported, false);
    assert.equal(question.message, 'Printer: P1S. Build plate is clear?');
    assert.deepEqual(question.fields, []);
    await assert.rejects(service.answerPrintConfirmation(object.id, question.id, {action: 'accept', content: {confirmed: true}}), InvalidStateError);
    await service.answerPrintConfirmation(object.id, question.id, {action: 'cancel'});
    assert.equal((await service.settled(object.id)).printConfirmation, undefined);
    assert.equal(answers[0].result.action, 'cancel');
  }
});

test('a timed-out question cannot be answered or restored', async () => {
  const {service, store, object, answers} = await setup({timeoutMs: 80});
  await service.print(object.id);
  const question = await until(async () => (await service.get(object.id)).printConfirmation);
  const timedOut = await service.settled(object.id);
  assert.equal(answers[0].result.action, 'cancel');
  assert.equal(timedOut.state, 'failed');
  assert.match(timedOut.failure, /confirmation timed out; no print was sent/i);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await store.get(object.id)).printConfirmation, undefined);
  await assert.rejects(service.answerPrintConfirmation(object.id, question.id, {action: 'accept', content: {confirmed: true}}), InvalidStateError);
});

test('a question the relay expires just before its deadline still reads as timed out', async () => {
  // Gate failure on Node 24, Nov 4: the relay's timer won the race and the reason became the runner's "declined".
  const {service, object, answers} = await setup({timeoutMs: 600, relayExpiresEarlyMs: 200});
  await service.print(object.id);
  await until(async () => (await service.get(object.id)).printConfirmation);
  const timedOut = await service.settled(object.id);
  assert.equal(answers[0].result.action, 'cancel');
  assert.equal(timedOut.state, 'failed');
  assert.match(timedOut.failure, /confirmation timed out; no print was sent/i);
});

test('print phases and estimates are visible before confirmation and survive a failure', async () => {
  const {service, object} = await setup({progressUpdates:[{phase:'slicing'},{phase:'slice-ready',estimate:{seconds:2575,grams:16.74}}], uncertain:true});
  await service.print(object.id);
  const done = await service.settled(object.id);
  assert.equal(done.state, 'failed');
  assert.equal(done.progress, undefined);
  assert.equal(done.print.sliced, true);
  assert.deepEqual(done.print.estimate, {seconds:2575,grams:16.74});
  assert.deepEqual(done.print.events.map(x=>x.message), ['Slicing the model…','Sliced file saved.']);
});


test('the MCP\'s upload progress shows as "Sending to the printer… 62%", logged once, on the status every layout reads', async () => {
  // counterpart/1: print_3mf reports its upload as bytes of total, stage "upload" (bambu-printer-mcp 1.1.77).
  const total = 18_362_734;
  const upload = sent => ({phase:'requesting-print', mcp:{progress:sent, total, message:'any words', stage:'upload'}});
  const {service, object, emitted} = await setup({progressUpdates:[{phase:'requesting-print'},
    {phase:'requesting-print', mcp:{progress:1, message:'Waiting for service'}}, upload(0), upload(5_000_000), upload(11_400_000)]});
  await service.print(object.id);
  await until(async () => (await service.get(object.id)).printConfirmation);
  const sending = await service.get(object.id);
  // Announced once, not per percent; quick updates within 2 s don't each refresh the clients.
  assert.deepEqual(emitted.filter(e => e.type === 'print.preparing').map(e => e.data.stage), ['Requesting print. Waiting for the printer service', 'Sending to the printer']);
  assert.equal(emitted.filter(e => e.type === 'project.updated' && e.data?.keys?.includes('progress')).length, 0);
  // Project.progress is what ProjectWords (Mac, iPhone, iPad), Android Words.kt and Linux domain.ts show while printing starts.
  assert.equal(sending.progress, 'Sending to the printer… 62%');
  assert.deepEqual(sending.print.events.map(x => x.message), ['Requesting print. Waiting for the printer service…', 'Sending to the printer…']);
  assert.equal(sendingWords(0, total), 'Sending to the printer… 0%');
  assert.equal(sendingWords(total, total), 'Sending to the printer… 100%');
  await service.close();
});

test('later upload percentages reach the clients through the silent project.updated, never another announcement', async () => {
  // Clients reload a project on its events; without one, phones would keep the first percentage (Codex on #396).
  const total = 18_362_734;
  const upload = sent => ({phase:'requesting-print', mcp:{progress:sent, total, stage:'upload'}});
  const {service, object, emitted} = await setup({progressUpdates:[upload(0), upload(total)]});
  await service.print(object.id);
  await until(async () => (await service.get(object.id)).printConfirmation);
  assert.equal((await service.get(object.id)).progress, 'Sending to the printer… 100%');
  const refreshes = emitted.filter(e => e.type === 'project.updated' && e.projectId === object.id);
  assert.deepEqual(refreshes.map(e => e.data), [{keys: ['progress']}], 'the last percentage is always delivered');
  assert.equal(emitted.filter(e => e.type === 'print.preparing').length, 1);
  await service.close();
});

test('an existing failed attempt shows the estimate saved with its print, and the app never reads its sliced file for one', async () => {
  const {service,store,object,bundles}=await setup();
  const bundle=await bundles.create({stl:STL,prompt:'',backend:'bambu-printer-mcp'});
  await bundles.recordArtifact(bundle.id,'sliced','sliced.3mf',Buffer.from('PK\x03\x04 a sliced file the MCP read when it was printed'));
  await bundles.setStatus(bundle.id,'uncertain','dispatch-uncertain');
  // From before the MCP read it: no estimate rather than Counterpart parsing slice_info.config.
  await store.update(object.id,o=>({...o,state:'failed',failure:'old saved warning',print:{bundleId:bundle.id,uncertain:true}}));
  let loaded=await service.get(object.id);
  assert.equal(loaded.print.estimate,undefined);
  assert.equal(loaded.failure,'old saved warning');
  await store.update(object.id,o=>({...o,print:{...o.print,sliced:true,estimate:{seconds:2575,grams:16.74}}}));
  loaded=await service.get(object.id);
  assert.deepEqual(loaded.print.estimate,{seconds:2575,grams:16.74});
  assert.equal(loaded.print.sliced,true);
});


test('live printer status identifies its own job and omits stale progress for a failed job', async () => {
  const report={observedAt:new Date().toISOString(),state:'failed',job:{name:'Previous caliper',progress:23,remainingSec:66*60},problems:[],source:'counterpart'};
  const {service,store,object}=await setup({printerReport:report});
  await store.update(object.id,o=>({...o,state:'printing',print:{bundleId:'00000000-0000-4000-8000-000000000001',destination:{id:'default',name:'P1S'}}}));
  const loaded=await service.get(object.id);
  assert.equal(loaded.print.printerStatus.state,'FAILED');
  assert.equal(loaded.print.printerStatus.job,'Previous caliper');
  assert.equal(loaded.print.printerStatus.percent,undefined);
  assert.equal(loaded.print.printerStatus.remainingMinutes,undefined);
});


test('the printer\'s time left is shown for its running job', async () => {
 const report={observedAt:new Date().toISOString(),state:'printing',job:{name:'Checked mount',progress:3,remainingSec:42*60},problems:[],source:'counterpart'};
 const {service,store,object}=await setup({printerReport:report});
 await store.update(object.id,o=>({...o,state:'printing',print:{bundleId:'00000000-0000-4000-8000-000000000001',destination:{id:'default',name:'P1S'}}}));
 const loaded=await service.get(object.id);
 assert.equal(loaded.print.printerStatus.percent,3);
 assert.equal(loaded.print.printerStatus.remainingMinutes,42);
});

test('the Mac answers any flat MCP question; a wrong answer comes back as invalid-request with its reason', async () => {
  const schema = {type: 'object', required: ['confirmed', 'bambu_model'], properties: {
    confirmed: {type: 'boolean', title: 'I checked the printer'}, bambu_model: {type: 'string', title: 'Printer Model', oneOf: [{const: 'p1s', title: 'P1S'}]}}};
  const {service, object, answers} = await setup({schema});
  const dispatch = createControlDispatcher({auth: {}, companionVersion: 'test', objects: service});
  const {capabilities} = await createControlDispatcher({auth: {transport: 'lan', listDevices: async () => []}, companionVersion: 'test', objects: service})('status.get', {});
  assert.deepEqual([capabilities.genericConfirmations, capabilities.materialChoice], [true, true]);
  await service.print(object.id);
  const question = await until(async () => (await service.get(object.id)).printConfirmation);
  assert.equal(question.supported, true);
  assert.deepEqual(question.fields[1], {name: 'bambu_model', title: 'Printer Model', required: true, type: 'string', enum: ['p1s'], enumNames: ['P1S']});
  await assert.rejects(dispatch('objects.answerPrintConfirmation', {id: object.id, confirmationId: question.id, answer: {action: 'accept', content: {confirmed: true, bambu_model: 'x1c'}}}),
    error => error.code === 'invalid-request' && /"Printer Model" must be one of the choices/.test(error.message));
  assert.equal(answers.length, 0);
  await dispatch('objects.answerPrintConfirmation', {id: object.id, confirmationId: question.id, answer: {action: 'accept', content: {confirmed: true, bambu_model: 'p1s'}}});
  await service.settled(object.id);
  assert.deepEqual(answers[0].result.content, {confirmed: true, bambu_model: 'p1s'});
});

// Bambu Studio's own result.json (KAN-221), through the real runner and the fixture printer MCP.
test("Bambu Studio's words reach the project: its error is the failure, its warning is a question that needs a yes", async t => {
  const {createPrintHandoffServices} = await import('../dist/print-handoff-http.js');
  const fixtures = new URL('../../printer-handoff/tests/fixtures/', import.meta.url);
  const studio = async name => JSON.parse(await readFile(new URL(`slicer-results/${name}.json`, fixtures), 'utf8'));
  const run = async result => {
    const root = await tempDir('objects-print-studio-');
    t.after(() => rm(root, {recursive: true, force: true}));
    const log = join(root, 'calls.jsonl');
    await writeFile(log, '');
    const services = createPrintHandoffServices({backend: 'bambu-printer-mcp',
      process: {command: process.execPath, args: [new URL('fixture-printer-server.mjs', fixtures).pathname, 'bambu', log], cwd: root,
        env: {HANDOFF_FIXTURE_SLICER_RESULT: new URL(`slicer-results/${result}.json`, fixtures).pathname}},
      selection: {model: 'p1s', nozzleDiameterMm: 0.4, nozzleType: 'hardened_steel', bedType: 'textured_plate', material: 'PLA', plateIndex: 0},
      timeouts: {connectMs: 5000, toolMs: 5000, elicitationMs: 10000}}, join(root, 'bundles'));
    const store = new ObjectStore(join(root, 'objects'));
    const service = showing(new ObjectService({store, runTouchup: async () => { throw new Error('not used'); }, stlInfo: async () => undefined, claudePath: '/c',
      handoff: {backend: 'bambu-printer-mcp', process: {command: '/usr/bin/true'}}, print: {services}}));
    const object = await store.create('A stove gap filler.');
    await mkdir(join(store.dir(object.id), 'current'), {recursive: true});
    await writeFile(join(store.dir(object.id), 'current', 'model.stl'), STL);
    await store.update(object.id, o => ({...o, state: 'ready', current: {model: 'current/model.stl', renders: []}}));
    // Print as the sheet does: its estimate slices and previews, then Print sends that file.
    const printing = await service.print(object.id).then(() => undefined, error => error);
    const tools = async () => (await readFile(log, 'utf8')).trim().split('\n').filter(Boolean).map(JSON.parse).filter(entry => entry.tool).map(entry => entry.tool);
    return {service, id: object.id, tools, printing};
  };
  // The empty-layer error: the sheet shows Studio's words, and nothing is asked or sent.
  const failing = await studio('orient-empty-layers');
  const refused = await run('orient-empty-layers');
  assert.equal(refused.printing?.message, `${failing.error_string}\n${failing.sliced_plates[0].warning_message}`);
  assert.equal((await refused.service.get(refused.id)).printConfirmation, undefined);
  assert.deepEqual(await refused.tools(), ['slice_stl']);
  // The floating cantilever: Studio's words as a native question with one "Print anyway" switch, then the printer's own.
  const words = (await studio('lay-flat-floating-cantilever')).sliced_plates[0].warning_message;
  const warned = await run('lay-flat-floating-cantilever');
  const question = await until(async () => (await warned.service.get(warned.id)).printConfirmation);
  assert.equal(question.message, words);
  assert.equal(question.supported, true);
  assert.deepEqual(question.fields.map(field => [field.name, field.title, field.required]), [['confirmed', 'Print anyway', true]]);
  assert.equal((await warned.tools()).includes('print_3mf'), false, 'nothing sent before the yes');
  await warned.service.answerPrintConfirmation(warned.id, question.id, {action: 'accept', content: {confirmed: true}});
  const printer = await until(async () => { const asked = (await warned.service.get(warned.id)).printConfirmation; return asked && asked.id !== question.id ? asked : undefined; });
  assert.match(printer.message, /^Fixture bed-clearance confirmation/);
  await warned.service.answerPrintConfirmation(warned.id, printer.id, {action: 'accept', content: {confirmed: true}});
  await warned.service.settled(warned.id);
  // Sliced once, for the sheet: its preview, then the same file checked again just before it is sent.
  assert.deepEqual(await warned.tools(), ['slice_stl', 'inspect_print_file', 'inspect_print_file', 'print_3mf']);
});

// Audit F9: the printer MCP's own upload progress, through the real runner and session, to what every layout reads:
// project.progress (ProjectWords on Mac, iPhone and iPad; Android Words.kt; Linux domain.ts) and the silent
// project.updated they reload on. Audit F3: the upload runs past toolMs in total and still prints, as it reports progress.
test('the fixture MCP\'s upload progress reaches project.progress and project.updated, through 100%, past toolMs', async t => {
  const {createPrintHandoffServices} = await import('../dist/print-handoff-http.js');
  const fixtures = new URL('../../printer-handoff/tests/fixtures/', import.meta.url);
  const root = await tempDir('objects-print-upload-');
  t.after(() => rm(root, {recursive: true, force: true}));
  const log = join(root, 'calls.jsonl');
  await writeFile(log, '');
  // Five steps of 18,362,734 bytes (20% each) over 2.5 s: past the 2 s step bound in total and the 2 s spacing of
  // the silent refreshes, though never 2 s without progress.
  const gapsMs = [10, 10, 1500, 1000, 10];
  const services = createPrintHandoffServices({backend: 'bambu-printer-mcp',
    process: {command: process.execPath, args: [new URL('fixture-printer-server.mjs', fixtures).pathname, 'bambu', log], cwd: root,
      env: {HANDOFF_FIXTURE_UPLOAD: JSON.stringify({gapsMs})}},
    selection: {model: 'p1s', nozzleDiameterMm: 0.4, nozzleType: 'hardened_steel', bedType: 'textured_plate', material: 'PLA', plateIndex: 0},
    timeouts: {connectMs: 5000, toolMs: 2000, elicitationMs: 10000}}, join(root, 'bundles'));
  const store = new ObjectStore(join(root, 'objects'));
  const emitted = [];
  const service = showing(new ObjectService({store, events: {emit: async event => {
    emitted.push({...event, progress: event.projectId ? (await store.get(event.projectId))?.progress : undefined});
  }}, runTouchup: async () => { throw new Error('not used'); }, stlInfo: async () => undefined, claudePath: '/c',
    handoff: {backend: 'bambu-printer-mcp', process: {command: '/usr/bin/true'}}, print: {services}}));
  const object = await store.create('A stove gap filler.');
  await mkdir(join(store.dir(object.id), 'current'), {recursive: true});
  await writeFile(join(store.dir(object.id), 'current', 'model.stl'), STL);
  await store.update(object.id, o => ({...o, state: 'ready', current: {model: 'current/model.stl', renders: []}}));
  // Every progress the project is given, in order, as the clients would read it.
  const written = [];
  const update = store.update.bind(store);
  store.update = (id, change) => update(id, o => { const next = change(o); if (id === object.id && next.progress !== written.at(-1)) written.push(next.progress); return next; });
  await service.print(object.id);
  const printer = await until(async () => (await service.get(object.id)).printConfirmation);
  assert.match(printer.message, /^Fixture bed-clearance confirmation/);
  const sentAtMs = Date.now();
  await service.answerPrintConfirmation(object.id, printer.id, {action: 'accept', content: {confirmed: true}});
  await service.settled(object.id);
  assert.ok(Date.now() - sentAtMs > 2000, 'the upload outlived toolMs');
  const done = await service.get(object.id);
  assert.notEqual(done.print?.status, 'uncertain');
  assert.ok((await readFile(log, 'utf8')).includes('"uploaded":true'));
  // sendingWords rounds down: 3,672,546 of 18,362,734 bytes is 19%.
  const percents = ['19%', '39%', '59%', '79%', '100%'].map(percent => `Sending to the printer… ${percent}`);
  assert.deepEqual(written.filter(progress => progress?.startsWith('Sending to the printer')), percents);
  assert.ok(written.indexOf('Print request accepted.') > written.indexOf(percents[4]), 'accepted after the upload ended');
  // Announced once; then the silent refreshes: spaced 2 s apart, so never the 39% that follows 19% at once, in order,
  // and always ending at 100%. Which middle step crosses the spacing depends on load, so it isn't pinned.
  assert.deepEqual(emitted.filter(e => e.type === 'print.preparing' && e.data.stage === 'Sending to the printer').map(e => e.progress), [percents[0]]);
  const refreshes = emitted.filter(e => e.type === 'project.updated' && e.projectId === object.id && e.data?.keys?.includes('progress'));
  const refreshed = refreshes.map(e => e.progress);
  assert.equal(refreshed.at(-1), percents[4]);
  assert.ok(!refreshed.includes(percents[1]), 'no refresh inside the 2 s spacing');
  assert.deepEqual(refreshed, percents.filter(percent => refreshed.includes(percent)), 'in order, each once');
  assert.deepEqual(done.print.events.filter(e => e.message.startsWith('Sending')).map(e => e.message), ['Sending to the printer…']);
});

// KAN-224: the print sheet's estimate says what Print would, in Bambu Studio's words, through the same real runner.
test("an estimate carries Bambu Studio's words: its warning as slicerWarning, its error as the refusal; nothing is asked or sent", async t => {
  const {createPrintHandoffServices} = await import('../dist/print-handoff-http.js');
  const fixtures = new URL('../../printer-handoff/tests/fixtures/', import.meta.url);
  const studio = async name => JSON.parse(await readFile(new URL(`slicer-results/${name}.json`, fixtures), 'utf8'));
  const estimate = async (result, request = {}) => {
    const root = await tempDir('objects-estimate-studio-');
    t.after(() => rm(root, {recursive: true, force: true}));
    const log = join(root, 'calls.jsonl');
    await writeFile(log, '');
    const services = createPrintHandoffServices({backend: 'bambu-printer-mcp',
      process: {command: process.execPath, args: [new URL('fixture-printer-server.mjs', fixtures).pathname, 'bambu', log], cwd: root,
        env: {HANDOFF_FIXTURE_SLICE_SETTINGS: '1', HANDOFF_FIXTURE_SLICER_RESULT: new URL(`slicer-results/${result}.json`, fixtures).pathname}},
      selection: {model: 'p1s', nozzleDiameterMm: 0.4, nozzleType: 'hardened_steel', bedType: 'textured_plate', material: 'PLA', plateIndex: 0},
      timeouts: {connectMs: 5000, toolMs: 5000, elicitationMs: 10000}}, join(root, 'bundles'));
    const store = new ObjectStore(join(root, 'objects'));
    const service = new ObjectService({store, runTouchup: async () => { throw new Error('not used'); }, stlInfo: async () => undefined, claudePath: '/c',
      handoff: {backend: 'bambu-printer-mcp', process: {command: '/usr/bin/true'}}, print: {services}});
    const object = await store.create('A stove gap filler.');
    await mkdir(join(store.dir(object.id), 'current'), {recursive: true});
    await writeFile(join(store.dir(object.id), 'current', 'model.stl'), STL);
    await store.update(object.id, o => ({...o, state: 'ready', current: {model: 'current/model.stl', renders: []}}));
    const tools = async () => (await readFile(log, 'utf8')).trim().split('\n').filter(Boolean).map(JSON.parse).filter(entry => entry.tool).map(entry => entry.tool);
    const outcome = await service.estimate(object.id, request).then(value => ({value}), error => ({error}));
    const after = await store.get(object.id);
    assert.equal(after.state, 'ready', 'an estimate never changes the project');
    assert.equal(after.printConfirmation, undefined, 'an estimate asks nothing');
    assert.equal((await tools()).includes('print_3mf'), false, 'an estimate sends nothing');
    return {...outcome, service, id: object.id};
  };
  // A floating cantilever on the slice: the estimate comes back, with Studio's warning word for word.
  const words = (await studio('lay-flat-floating-cantilever')).sliced_plates[0].warning_message;
  const warned = await estimate('lay-flat-floating-cantilever');
  assert.equal(warned.error, undefined);
  assert.equal(warned.value.slicerWarning, words);
  PrintEstimateSchema.parse(warned.value);
  // A clean slice has no warning.
  const clean = await estimate('cap-down-clean');
  assert.equal(clean.error, undefined);
  assert.equal('slicerWarning' in clean.value, false);
  // The empty-layer error: refused with exactly the failure a Print of the same model gets, not a generic one.
  const failing = await studio('orient-empty-layers');
  const refused = await estimate('orient-empty-layers');
  assert.ok(refused.error instanceof InvalidStateError, 'still a 409 invalid-state on HTTP: the phone is unchanged');
  assert.equal(refused.error.message, `${failing.error_string}\n${failing.sliced_plates[0].warning_message}`);
  // The Mac's control socket names it, so the Mac's print sheet holds Print for this file and for nothing else.
  const dispatch = createControlDispatcher({auth: {}, companionVersion: 'test', objects: refused.service});
  await assert.rejects(dispatch('objects.estimate', {id: refused.id}),
    error => error.code === 'slicer-error' && error.message === refused.error.message);
  const copies = await estimate('copies-two-plates', {copies: 2});
  const copiesWords = 'The slicer placed 2 copies on 2 plates, requiring 2 separate prints. Choose fewer copies for this print.';
  assert.equal(copies.error.message, copiesWords);
  const copiesControl = createControlDispatcher({auth: {}, companionVersion: 'test', objects: copies.service});
  await assert.rejects(copiesControl('objects.estimate', {id: copies.id, copies: 2}),
    error => error.code === 'slicer-error' && error.message === copiesWords,
    'the Mac receives an actionable refusal that holds Print, not a transient estimate failure');
  const fine = createControlDispatcher({auth: {}, companionVersion: 'test', objects: warned.service});
  assert.equal((await fine('objects.estimate', {id: warned.id})).slicerWarning, words, 'a warning is an estimate, not a refusal');
});


test('a retained checkpoint in a failed capped project remains available for explicit manual printing', async t => {
  const {service, store, object, runs} = await setup();
  t.after(() => service.close());
  await store.update(object.id, value => ({...value, state: 'failed',
    failure: 'Stopped at the step limit. Try again or review the saved checkpoint.',
    passes: [{startedAtMs: 1, endedAtMs: 2, status: 'capped'}]}));
  await service.print(object.id);
  assert.equal(runs.length, 1);
  await approve(service, object.id);
  const sent = await service.settled(object.id);
  assert.equal(sent.state, 'sent');
  assert.equal(await readFile(join(store.dir(object.id), sent.current.model), 'utf8'), STL.toString());
});

// #616 follow-up: a pass that stops at a limit keeps its checkpoint in current/ but seals no design. Printing that
// checkpoint names the design whose bytes were sliced: the checkpoint, sealed as its own design, never the one before it.
test('printing a checkpoint kept by a capped correction records it against its own design, not the earlier printed one', async t => {
  const CHECKPOINT = 'solid checkpoint\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 2 0 0\nvertex 0 2 0\nendloop\nendfacet\nendsolid checkpoint\n';
  const runTouchup = async () => {
    const out = await tempDir('objects-print-pass-'); t.after(() => rm(out, {recursive: true, force: true}));
    await writeFile(join(out, 'touched.stl'), CHECKPOINT);
    return {status: 'capped', reason: 'stopped at the 120 tool-call limit', model: join(out, 'touched.stl'), renders: [], checkpoints: [], stats: {seconds: 1, toolCalls: 120}, passDir: out};
  };
  const {service, store, object} = await setup({runTouchup});
  t.after(() => service.close());
  // The first design prints, finishes and is answered It works.
  await service.print(object.id);
  await approve(service, object.id);
  await service.settled(object.id);
  await store.update(object.id, o => ({...o, state: 'printed', print: {...o.print, monitor: {phase: 'ended', endState: 'done', endedAt: new Date().toISOString()}}}));
  await service.setStatus(object.id, 'works');
  const first = (await store.get(object.id)).versions;
  assert.equal(first.length, 1);
  // A correction stops at the limit with a checkpoint: current/ changes, no design is sealed.
  await service.correct(object.id, 'Make it wider.');
  const stopped = await service.settled(object.id);
  assert.equal(stopped.state, 'failed');
  assert.equal(await readFile(join(store.dir(object.id), stopped.current.model), 'utf8'), CHECKPOINT);
  assert.equal(stopped.versions.length, 1, 'a capped pass seals nothing');
  // Print the checkpoint.
  await service.print(object.id);
  await approve(service, object.id);
  const sent = await service.settled(object.id);
  const sha = createHash('sha256').update(CHECKPOINT).digest('hex');
  const attempt = sent.prints.at(-1);
  const design = sent.versions.find(v => v.id === attempt.versionId);
  assert.ok(design, 'the attempt names a kept design');
  assert.equal(design.modelSha256, sha, 'the design it names holds the bytes that were sliced');
  assert.notEqual(design.id, first[0].id);
  assert.equal(await readFile(join(store.dir(object.id), design.result.model), 'utf8'), CHECKPOINT);
  assert.equal(sent.print.versionId, design.id);
  assert.equal(sent.prints[0].versionId, first[0].id, 'the first print stays on the first design');
  assert.equal(sent.versions[0].outcome, 'works', 'the first design keeps its answer');
  assert.equal(design.outcome, undefined, 'the printed checkpoint has not been answered');
  assert.equal(sent.outcome, undefined, 'a new design is not Done because an earlier one worked');
  // Printing the same checkpoint again names the same design: nothing is sealed twice.
  await service.print(object.id, {checked: true, printCheckId: publicObject(await service.get(object.id)).printCheckId});
  await approve(service, object.id);
  const again = await service.settled(object.id);
  assert.equal(again.versions.length, 2);
  assert.equal(again.prints.at(-1).versionId, design.id);
});

// Counterpart is a bridge: the designer's supports choice goes to the slicer as it is, and the slicer orients the model.
test("the designer's supports choice reaches the slicer as it is, and an MCP that can't take it is refused before slicing", async t => {
  const {createPrintHandoffServices} = await import('../dist/print-handoff-http.js');
  const fixtures = new URL('../../printer-handoff/tests/fixtures/', import.meta.url);
  const estimate = async ({supports, mcpSupports, kind, processIntent}) => {
    const root = await tempDir('objects-supports-');
    t.after(() => rm(root, {recursive: true, force: true}));
    const log = join(root, 'calls.jsonl');
    await writeFile(log, '');
    const services = createPrintHandoffServices({backend: 'bambu-printer-mcp',
      process: {command: process.execPath, args: [new URL('fixture-printer-server.mjs', fixtures).pathname, 'bambu', log], cwd: root,
        env: {HANDOFF_FIXTURE_SLICE_SETTINGS: '1', ...(mcpSupports ? {HANDOFF_FIXTURE_SUPPORTS: '1'} : {}), HANDOFF_FIXTURE_SLICER_RESULT: new URL('slicer-results/cap-down-clean.json', fixtures).pathname}},
      selection: {model: 'p1s', nozzleDiameterMm: 0.4, nozzleType: 'hardened_steel', bedType: 'textured_plate', material: 'PLA', plateIndex: 0},
      timeouts: {connectMs: 5000, toolMs: 5000, elicitationMs: 10000}}, join(root, 'bundles'));
    const store = new ObjectStore(join(root, 'objects'));
    const service = new ObjectService({store, runTouchup: async () => { throw new Error('not used'); }, stlInfo: async () => undefined, claudePath: '/c',
      handoff: {backend: 'bambu-printer-mcp', process: {command: '/usr/bin/true'}}, print: {services}});
    const object = await store.create('An AirPods Max desk hanger.', kind);
    await mkdir(join(store.dir(object.id), 'current'), {recursive: true});
    await writeFile(join(store.dir(object.id), 'current', 'model.stl'), STL);
    await store.update(object.id, o => ({...o, state: 'ready', current: {model: 'current/model.stl', renders: [], ...(supports ? {supports} : {}), ...(processIntent ? {processIntent} : {})}}));
    const outcome = await service.estimate(object.id, {}).then(value => ({value}), error => ({error}));
    const calls = (await readFile(log, 'utf8')).trim().split('\n').filter(Boolean).map(JSON.parse).filter(entry => entry.tool);
    return {...outcome, slice: calls.find(entry => entry.tool === 'slice_stl'), tools: calls.map(entry => entry.tool)};
  };
  for (const supports of [{enabled: true, type: 'tree(auto)'}, {enabled: false}]) {
    const sent = await estimate({supports, mcpSupports: true});
    assert.equal(sent.error, undefined);
    assert.equal(sent.slice.arguments.enable_support, supports.enabled, 'supports off is sent too');
    assert.equal(sent.slice.arguments.support_type, supports.type);
    assert.equal(sent.slice.arguments.orient, true, 'the slicer orients the model');
    assert.equal(sent.tools.includes('lay_flat'), false);
  }
  // No choice from the designer: the slicer profile decides, as before.
  const processIntent = {goals:['smooth-top'],direction_deg:17};
  const planned = await estimate({mcpSupports:true, processIntent});
  assert.equal(planned.error, undefined);
  assert.deepEqual(planned.slice.arguments.process_intent,processIntent);
  const optical = {goals:['clear-through'],clear_slots:[2]};
  const scoped = await estimate({mcpSupports:true, processIntent:optical});
  assert.equal(scoped.error, undefined);
  assert.deepEqual(scoped.slice.arguments.process_intent, optical);
  const oldPlan = await estimate({processIntent});
  assert.match(oldPlan.error.message,/process/);
  const none = await estimate({mcpSupports: true});
  assert.equal('process_intent' in none.slice.arguments,false);
  assert.equal('enable_support' in none.slice.arguments, false);
  // An installed MCP without the support arguments: refused in plain words, before anything is sliced.
  const old = await estimate({supports: {enabled: true, type: 'tree(auto)'}});
  assert.match(old.error?.message ?? '', /^Update bambu-printer-mcp in Settings → Printers so Counterpart can send this design’s supports to the slicer\./);
  assert.deepEqual(old.tools, []);
});

test('the print records the spool the MCP verified, including a default the MCP selected', async () => {
  // Lead review, Nov 10: a printed part is drawn in the colour it was printed in, recorded when it is sent; with no
  // record it is neutral, never the colour of whatever spool is loaded later.
  const trays = [{slot:2, loaded:true, tray_color:'5B6579FF', tray_type:'PLA', tray_info_idx:'GFA00', spool_name:'Blue Gray PLA Basic', label:'A3', resolved_profile_path:'/profiles/blue-gray.json'}];
  const {service, object, store} = await setup({inventory:{trays}});
  await service.print(object.id, {colour:{amsSlot:2}});
  await approve(service, object.id);
  const sent = await service.settled(object.id);
  assert.deepEqual(sent.print.spools, [{colour:'#5B6579', material:'PLA', name:'Blue Gray PLA Basic'}], 'an AMS slot records that tray, as the MCP reported it');
  await store.update(object.id, o => ({...o, state:'ready'}));
  const auto = await service.print(object.id, {colour:{auto:true}, checked:true, printCheckId: publicObject(await service.get(object.id)).printCheckId});
  assert.deepEqual(auto.print.spools, sent.print.spools, 'until this print is sent, the part keeps the colour it was printed in');
  await approve(service, object.id);
  const done = await service.settled(object.id);
  assert.deepEqual(done.print.spools, sent.print.spools, 'the MCP proposed and verified the same blue-grey spool');
  // Swapping the loaded spool afterwards changes nothing about what was printed.
  trays[0].tray_color = 'FFFFFFFF';
  assert.deepEqual((await service.get(object.id)).print.spools, sent.print.spools);
  assert.equal(done.print.printId, auto.print.printId);
});

test("a print that never goes out leaves the part's colour alone; a spool swapped during confirmation stops the job", async () => {
  // Review of #451, blocker 2: refused, timed out at the printer's question, or declined: nothing printed, so the part
  // keeps the colour of the last print that was sent. And the tray is read again as the print goes out.
  const trays = [{slot:1, loaded:true, tray_color:'FEC600FF', tray_type:'PLA', tray_info_idx:'GFA00', spool_name:'Sunflower Yellow PLA Basic', label:'A2', resolved_profile_path:'/profiles/yellow.json'},
    {slot:2, loaded:true, tray_color:'5B6579FF', tray_type:'PLA', tray_info_idx:'GFA00', spool_name:'Blue Gray PLA Basic', label:'A3', resolved_profile_path:'/profiles/blue-gray.json'}];
  const previous = [{colour:'#FEC600', material:'PLA', name:'Sunflower Yellow PLA Basic'}];
  const sentBefore = o => ({...o, state:'ready', print:{bundleId:'earlier', printId:'earlier', dispatchedAt:'2026-11-09T00:00:00Z', spools:previous}});
  // Refused by the printer service before anything was sent.
  {
    const {service, object, store} = await setup({inventory:{trays}, runnerFails:'The printer refused the job.'});
    await store.update(object.id, sentBefore);
    await service.print(object.id, {colour:{amsSlot:2}, checked:true, printCheckId: publicObject(await service.get(object.id)).printCheckId});
    const after = await service.settled(object.id);
    assert.deepEqual(after.print.spools, previous, 'refused: still the colour it was printed in');
  }
  // The printer's own question timed out.
  {
    const {service, object, store} = await setup({inventory:{trays}, timeoutMs:50});
    await store.update(object.id, sentBefore);
    await service.print(object.id, {colour:{amsSlot:2}, checked:true, printCheckId: publicObject(await service.get(object.id)).printCheckId});
    const after = await service.settled(object.id);
    assert.match(after.failure ?? '', /timed out|not sent|Not printed|declined/i);
    assert.deepEqual(after.print.spools, previous, 'timed out: still the colour it was printed in');
  }
  // The person answered No to the printer's question.
  {
    const {service, object, store} = await setup({inventory:{trays}});
    await store.update(object.id, sentBefore);
    await service.print(object.id, {colour:{amsSlot:2}, checked:true, printCheckId: publicObject(await service.get(object.id)).printCheckId});
    const question = await until(async () => (await service.get(object.id)).printConfirmation);
    await service.answerPrintConfirmation(object.id, question.id, {action:'decline'});
    const after = await service.settled(object.id);
    assert.deepEqual(after.print.spools, previous, 'declined: still the colour it was printed in');
  }
  // Even a swap to another colour of the same material invalidates the preview.
  {
    const live = trays.map(tray => ({...tray}));
    const {service, object, store, answers} = await setup({inventory:{trays:live}});
    await store.update(object.id, sentBefore);
    await service.print(object.id, {colour:{amsSlot:2}, checked:true, printCheckId: publicObject(await service.get(object.id)).printCheckId});
    const question = await until(async () => (await service.get(object.id)).printConfirmation);
    live[1].tray_color = 'FFFFFFFF'; live[1].spool_name = 'Jade White PLA Basic';
    await assert.rejects(service.answerPrintConfirmation(object.id, question.id, {action:'accept', content:{confirmed:true}}), /chosen spool changed/);
    const after = await service.settled(object.id);
    assert.equal(answers.at(-1).result.action, 'decline');
    assert.deepEqual(after.print.spools, previous);
  }
});

test('switching to a monitoring connection rejects even a kept slice and leaves the project ready (#892)', async () => {
  const f = await setup();
  const estimate = await f.service.estimate(f.object.id);
  assert.ok(estimate.sliceSha256);
  const monitor = {statusOnly:true, filaments:'ams'};
  f.printers.capabilities = () => monitor;
  let inventoryCalls = 0;
  f.runner.filaments = async () => { inventoryCalls++; return {slots:[]}; };
  assert.deepEqual(await f.service.filaments(f.object.id), []);
  assert.deepEqual(await f.service.colourMapping(f.object.id), {filaments:[],trays:[]});
  assert.equal(inventoryCalls, 0);
  // The latest report has not arrived on a fresh connection.
  f.printers.capabilities = () => undefined;
  f.printers.capabilitiesForPrint = async () => monitor;
  f.runner.estimate = async () => assert.fail('no slicing on a monitor');
  await assert.rejects(f.service.estimate(f.object.id), /status only/i);
  await assert.rejects(f.service.print(f.object.id, {sliceSha256:estimate.sliceSha256}), /status only/i);
  assert.equal((await f.service.get(f.object.id)).state, 'ready');
  assert.equal(f.runs.length, 0);
});

test('a single-spool request never gets filtered into an ordinary proposal by an older tool schema', async () => {
  const calls = [], properties = {filaments:{}};
  const session = {connect: async () => {}, hold: () => () => {}, hasTool: () => true,
    getTool: name => ({name,inputSchema:{type:'object',properties}}),
    call:async (name,args) => { calls.push(args); return {structuredContent:{ok:true},content:[]}; }};
  const runner = new PrinterHandoffRunner({backend:'bambu-printer-mcp',process:{command:'/usr/bin/true'}}, {session});
  const input = {single:{preferredMaterial:'PLA'},filaments:[],chosen:[{index:1,slot:2,material:'PETG',colour:'#77EDD7',filamentId:'GFG01'}]};
  for (const key of ['single','chosen']) {
    await assert.rejects(runner.proposeFilaments(input), e => e.code === 'filament-proposal-unavailable');
    assert.deepEqual(calls, []);
    properties[key] = {};
  }
  await runner.proposeFilaments(input);
  assert.deepEqual(calls, [input]);
});

function loadedSpools() {
  return {current_slot:0, trays:[
    {slot:0, loaded:true, tray_color:'000000FF', tray_type:'PLA', tray_info_idx:'GFA00', spool_name:'Black PLA', label:'A1', resolved_profile_path:'/profiles/black.json'},
    {slot:2, loaded:true, tray_color:'77EDD7FF', tray_type:'PETG', tray_info_idx:'GFG01', spool_name:'Teal PETG', label:'A3', resolved_profile_path:'/profiles/teal.json'},
  ]};
}

test('a single-colour job distinguishes the proposed black spool from the selected teal one and checks it at confirmation', async () => {
  const inventory = loadedSpools();
  const {service, object, runner, runs, bundles, answers} = await setup({inventory});
  const seen = [], propose = runner.proposeFilaments.bind(runner);
  runner.proposeFilaments = async input => { seen.push(input); return propose(input); };
  const [black, teal] = await service.filaments(object.id);
  assert.equal(black.suggested, true);
  assert.match(black.suggestion, /feeding the printer/);
  assert.ok(!teal.suggested);
  assert.ok(!JSON.stringify([black,teal]).includes('/profiles/'));
  const started = await service.print(object.id, {filament:teal});
  assert.deepEqual((await bundles.read(started.print.bundleId)).selection, {material:'PETG', useAms:true, amsSlots:[2], autoMatchAms:false});
  assert.deepEqual(runs[0].options.slicer, {loadFilaments:'/profiles/teal.json', filamentColours:'#77EDD7'});
  assert.deepEqual(seen.at(-1).chosen, [{index:1,slot:2,material:'PETG',colour:'#77EDD7',filamentId:'GFG01'}]);
  assert.equal(started.print.spoolDecision.proposedSlot, 0);
  assert.equal(started.print.spoolDecision.selectedSlot, 2);
  assert.equal(started.print.spoolDecision.reason, 'chosen');
  assert.ok(!JSON.stringify(started.print.spoolDecision).includes('/profiles/'));
  inventory.trays[1].tray_info_idx = 'DIFFERENT';
  const question = await until(async () => (await service.get(object.id)).printConfirmation);
  await assert.rejects(service.answerPrintConfirmation(object.id, question.id, {action:'accept',content:{confirmed:true}}), /spool changed/);
  await service.settled(object.id);
  assert.equal(answers.at(-1).result.action, 'decline');
  assert.equal(seen.at(-1).chosen[0].filamentId, 'GFG01');
});

test('a default single-colour print pins the MCP proposal, including the identity behind a reused slot', async () => {
  const inventory = loadedSpools();
  inventory.current_slot = 2;
  const {service, object, runs} = await setup({inventory});
  const choices = await service.filaments(object.id);
  assert.deepEqual(choices.filter(t => t.suggested).map(t => t.slot), [2]);
  const estimate = await service.estimate(object.id);
  inventory.trays[1].tray_info_idx = 'OTHER_ID';
  await assert.rejects(service.print(object.id, {sliceSha256:estimate.sliceSha256}), /preview|changed/);
  assert.equal(runs.length, 0);
});

test('an absent single-colour capability or an old multi-only response asks for an update, without slicing', async () => {
  const {service, object, runner, runs} = await setup({inventory:loadedSpools()});
  for (const proposal of [undefined, async () => ({contract:'counterpart/1',trays:[],proposal:[],problems:[]})]) {
    runner.proposeFilaments = proposal;
    await assert.rejects(service.filaments(object.id), /Update/);
    await assert.rejects(service.estimate(object.id, {colour:{auto:true}}), /Update/);
  }
  assert.equal(runs.length,0);
});

const wood = {slot:33, label:'AMS-3H 6', name:'Brown PLA Wood', colour:'#7F5240', material:'PLA', filamentId:'GFA15', feed:'ams', sliceable:false};
for (const [reason, trays, message] of [
  ['missing profile', [wood], 'No slicing profile is available for the requested spool. Choose another spool or install its profile.'],
  ['empty feed', [], 'No loaded spool is available on this feed.'],
]) test(`Mac filament choices preserve the MCP’s reason when there are no selectable spools (${reason})`, async t => {
  const {service, object, runner} = await setup();
  t.after(() => service.close());
  runner.proposeFilaments = async input => proposeSingleSpool({...input, trays}, 'counterpart/1');
  const dispatch = createControlDispatcher({auth:{}, companionVersion:'test', objects:service});
  await assert.rejects(dispatch('objects.filaments', {id:object.id}), {code:'conflict', message});
});

test('Mac filament choices still offer alternatives when the saved spool has no profile', async t => {
  const {service, store, object, runner} = await setup();
  t.after(() => service.close());
  await store.update(object.id, o => ({...o, preferences:{printDefaults:{colour:{amsSlot:wood.slot}}}}));
  const trays = [wood, {...wood, slot:36, label:'AMS-3H 9', name:'Black PLA', colour:'#000000', filamentId:'GFA00', sliceable:true, profile:'/profiles/black.json'}];
  runner.proposeFilaments = async input => proposeSingleSpool({...input, trays}, 'counterpart/1');
  const dispatch = createControlDispatcher({auth:{}, companionVersion:'test', objects:service});
  const {filaments} = await dispatch('objects.filaments', {id:object.id});
  assert.deepEqual(filaments.map(t => t.slot), [36]);
  assert.equal(filaments[0].suggested, undefined);
});

// #912: the H3C's nine loaded docks shrank to four when five hotends couldn't be verified, with nothing said about the five.
async function docked(t, blocked) {
  const f = await setup();
  const docks = {now: dockSpools(blocked)};
  f.runner.proposeFilaments = blockedSpoolProposals(() => docks.now);
  const dispatch = createControlDispatcher({auth:{}, companionVersion:'test', objects:f.service});
  const routes = createObjectRoutes(f.service);
  const server = createServer((request, response) => void routes.handle(request, response, async () => {}, () => undefined));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await new Promise(resolve => server.close(resolve)); await f.service.close(); });
  const phone = () => fetch(`http://127.0.0.1:${server.address().port}/v1/objects/${f.object.id}/filaments`);
  /** The menu, the same on the Mac socket and the phone route. */
  const menu = async () => {
    const mac = await dispatch('objects.filaments', {id:f.object.id});
    const response = await phone();
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), mac);
    return mac;
  };
  /** Neither the preview nor the send gets past the spools. */
  const nothingRuns = async (reason, options = {}) => {
    await assert.rejects(f.service.estimate(f.object.id, options), reason);
    await assert.rejects(f.service.printUnshown(f.object.id, options), reason);
    assert.equal(f.runs.length, 0);
  };
  return {...f, docks, dispatch, phone, menu, nothingRuns};
}

test('blocked docks are listed with their reasons beside the spools that can print, and come back when verified (#912)', async t => {
  const f = await docked(t, [2, 3, 5, 7, 9]);
  const menu = await f.menu();
  assert.deepEqual(menu.filaments.map(tray => tray.slot), [28, 31, 33, 35]);
  assert.deepEqual(menu.filaments.filter(tray => tray.suggested).map(tray => tray.slot), [28]);
  assert.deepEqual(menu.unavailable, f.docks.now.filter(tray => tray.reason).map(tray => ({...blockedRow(tray), destinationId:'default'})));
  assert.equal(menu.unavailable.length, 5);
  assert.ok(!('problem' in menu), 'there is still something to print with');
  assert.ok(!JSON.stringify(menu).includes('/profiles/'));
  assert.deepEqual(await f.service.filaments(f.object.id), menu.filaments, 'direct callers get the selectable spools alone');
  assert.ok((await f.service.estimate(f.object.id, {filament:menu.filaments[1]})).sliceSha256);

  f.docks.now = dockSpools();
  const recovered = await f.menu();
  assert.equal(recovered.filaments.length, 9);
  assert.deepEqual(recovered.unavailable, []);
  assert.ok(!('problem' in recovered));
});

test('with every dock blocked the sheet shows all nine and the refusal, and nothing is sliced or sent (#912)', async t => {
  const f = await docked(t, [1, 2, 3, 4, 5, 6, 7, 8, 9]);
  const menu = await f.menu();
  const reason = f.docks.now[0].reason;
  assert.deepEqual(menu.filaments, []);
  assert.deepEqual(menu.unavailable.map(tray => tray.slot), f.docks.now.map(tray => tray.slot));
  assert.equal(menu.problem, reason);
  await assert.rejects(f.service.filaments(f.object.id), error => error instanceof InvalidStateError && error.message === reason);
  await f.nothingRuns({message:reason});
  // A blocked row sent back as a choice is refused too, with that dock's reason.
  const {reason: _reason, ...row} = menu.unavailable[4];
  await f.nothingRuns({message:f.docks.now[4].reason}, {filament:row});

  f.docks.now = dockSpools([1, 2, 3, 4, 6, 7, 8, 9]);
  const recovered = await f.menu();
  assert.deepEqual(recovered.filaments.map(tray => [tray.slot, tray.suggested]), [[32, true]]);
  assert.ok(!('problem' in recovered));
});

test('a spool blocked after it was chosen is refused at the preview, at Print and at the printer’s question (#912)', async t => {
  const f = await docked(t, []);
  const filament = (await f.menu()).filaments.find(tray => tray.slot === 32);
  f.docks.now = dockSpools([5]);
  await f.nothingRuns({message:f.docks.now[4].reason}, {filament});
  // Saved as the project's default: the others can still be chosen, so it is no refusal, and nothing is suggested instead.
  await f.store.update(f.object.id, o => ({...o, preferences:{printDefaults:{colour:{amsSlot:32}}}}));
  const menu = await f.menu();
  assert.equal(menu.filaments.length, 8);
  assert.ok(menu.filaments.every(tray => !tray.suggested));
  assert.ok(!('problem' in menu));

  f.docks.now = dockSpools();
  await f.service.print(f.object.id, {filament});
  const question = await until(async () => (await f.service.get(f.object.id)).printConfirmation);
  f.docks.now = dockSpools([5]);
  await assert.rejects(f.service.answerPrintConfirmation(f.object.id, question.id, {action:'accept',content:{confirmed:true}}), {message:f.docks.now[4].reason});
  await f.service.settled(f.object.id);
  assert.equal(f.answers.at(-1).result.action, 'decline');
});

test('malformed or contradictory blocked spools stop the menu, the preview and the send (#912)', async t => {
  const f = await docked(t, [5]);
  const answers = f.runner.proposeFilaments, changed = change => async input => { const answer = structuredClone(await answers(input)); change(answer); return answer; };
  const malformed = [...['slot', 'label', 'feed', 'reason'].map(key => [`no ${key}`, answer => { delete answer.unavailable[0][key]; }]),
    // Only a blocked row may leave these out: a spool to choose is sent back by them.
    ...['name', 'material', 'colour', 'filamentId'].flatMap(key => [[`a spool to choose with no ${key}`, answer => { delete answer.trays[0][key]; }],
      [`a blocked spool whose ${key} is null`, answer => { answer.unavailable[0][key] = null; }]]),
    ['a blank reason', answer => { answer.unavailable[0].reason = ' '; }], ['a colour name', answer => { answer.unavailable[0].colour = 'pink'; }],
    ['a list that is not one', answer => { answer.unavailable = null; }]];
  const contradictory = [['a spool both offered and blocked', answer => { answer.unavailable[0].slot = 28; }],
    ['a slot blocked twice', answer => { answer.unavailable.push({...answer.unavailable[0], name:'Another spool'}); }],
    ['a blocked spool selected', answer => { answer.single.selectedSlot = 32; }],
    ['a blocked spool proposed', answer => { answer.single.proposedSlot = 32; }],
    ['a blocked spool in the feed', answer => { answer.single.selection.amsSlots = [32]; }],
    ['every spool blocked, without a refusal', answer => { answer.trays = []; answer.unavailable = dockSpools([1,2,3,4,5,6,7,8,9]).slice(4).map(blockedRow);
      answer.single = {reason:'slicer-default', useSlicerDefault:true, note:'Using the slicer’s preset.', needsChoice:false}; delete answer.mapping; }]];
  for (const [cases, reason] of [[malformed, /Update bambu-printer-mcp/], [contradictory, /conflicting spools/]])
    for (const [name, change] of cases) {
      f.runner.proposeFilaments = changed(change);
      await assert.rejects(f.dispatch('objects.filaments', {id:f.object.id}), error => error.code === 'conflict' && reason.test(error.message), name);
      assert.equal((await f.phone()).status, 409, name);
      await f.nothingRuns(reason);
    }
  // The printer reported one slot twice: its own words, not a request to update the MCP.
  f.runner.proposeFilaments = changed(answer => { answer.unavailable[0].slot = 28; answer.problems = [{code:'ambiguous-slot', message:'The printer reported a slot more than once.'}]; });
  await assert.rejects(f.dispatch('objects.filaments', {id:f.object.id}), {code:'conflict', message:'The printer reported a slot more than once.'});
  // Anything else on a row stays here.
  f.runner.proposeFilaments = changed(answer => { answer.unavailable[0].profile = '/profiles/dock-5.json'; });
  assert.ok(!JSON.stringify(await f.menu()).includes('/profiles/'));
});

test('a blocked spool the printer knows nothing about is listed with only what was reported (#912)', async t => {
  const f = await docked(t, [5]), {name: _name, material: _material, colour: _colour, filamentId: _id, ...dock} = f.docks.now[4];
  f.docks.now[4] = dock;
  const row = {slot:32, label:'AMS-3H 5', feed:'ams', reason:dock.reason, destinationId:'default'};
  const menu = await f.menu();
  assert.deepEqual(menu.unavailable, [row], 'nothing is filled in for the missing name, material, colour and id');
  assert.equal(menu.filaments.length, 8);
  assert.ok((await f.service.estimate(f.object.id, {filament:menu.filaments[0]})).sliceSha256, 'the others still print');
  // Alone in the printer, it is shown with the refusal and nothing runs.
  f.docks.now = [dock];
  assert.deepEqual(await f.menu(), {filaments:[], unavailable:[row], problem:dock.reason});
  await f.nothingRuns({message:dock.reason});
});

test('an MCP that lists no blocked spools answers exactly as before (#912)', async t => {
  const f = await docked(t, []);
  const answers = f.runner.proposeFilaments;
  f.runner.proposeFilaments = async input => { const {unavailable: _none, ...answer} = await answers(input); return answer; };
  assert.deepEqual(Object.keys(await f.menu()), ['filaments']);
  // An empty menu with no blocked spools to show is still a refusal, whether or not the MCP can list them.
  for (const extra of [{}, {unavailable:[]}]) {
    f.runner.proposeFilaments = async input => ({...proposeSingleSpool({...input, trays:[]}, 'counterpart/1'), ...extra});
    await assert.rejects(f.dispatch('objects.filaments', {id:f.object.id}), {code:'conflict', message:'No loaded spool is available on this feed.'});
    assert.equal((await f.phone()).status, 409);
  }
});

test('no selectable feed is an empty list, including while a new printer answers its first capability read', async () => {
  const f = await setup({inventory: loadedSpools()});
  f.runner.proposeFilaments = async () => assert.fail('no choices to propose');
  f.printers.capabilities = () => ({filaments:'none',contract:true});
  assert.deepEqual(await f.service.filaments(f.object.id), []);
  f.printers.capabilities = () => undefined;
  f.printers.capabilitiesForPrint = async () => ({filaments:'single',contract:true});
  assert.deepEqual(await f.service.filaments(f.object.id), []);
  f.printers.capabilitiesForPrint = async () => undefined;
  await assert.rejects(f.service.filaments(f.object.id), /unavailable|try again/i);
});

test('Print and Estimate reject conflicting colour choices and accept the same tray range as a proposal', async () => {
  const {parameters} = await import('../dist/local-control-protocol.js');
  const {service, object:{id}, runs} = await setup({inventory: loadedSpools()});
  const [filament] = await service.filaments(id);
  const conflict = {filament, colour:{auto:true}};
  for (const method of ['print', 'estimate']) {
    const schema = parameters['objects.' + method];
    assert.equal(schema.safeParse({id, ...conflict}).success, false);
    assert.equal(schema.safeParse({id, filament:{...filament, slot:4095}}).success, true);
    assert.equal(schema.safeParse({id, filament:{...filament, slot:4096}}).success, false);
    await assert.rejects(service[method](id, conflict), /one colour/);
  }
  assert.equal(runs.length, 0);
});

test('Print Another rechecks the chosen spool on its own printer, including the side of an external pair', async () => {
  for (const slot of [2, 255]) {
    const inventory = loadedSpools();
    if (slot === 255) {
      inventory.trays[1].slot = slot;
      inventory.trays.push({...inventory.trays[0], slot:254});
    }
    const {service, object, runner, store} = await setup({inventory});
    const chosen = (await service.filaments(object.id)).find(t => t.slot === slot);
    await service.print(object.id, {filament:chosen});
    await approve(service, object.id);
    await service.settled(object.id);
    const proposed = runner.proposeFilaments.bind(runner);
    let sent;
    runner.proposeFilaments = input => { sent = input; return proposed(input); };
    const suggested = async () => (await service.filaments(object.id)).filter(t => t.suggested).map(t => t.slot);
    assert.deepEqual(await suggested(), [slot], 'restore only the exact choice that the server verifies');
    assert.deepEqual(sent.chosen, [{index:1, slot, colour:'#77EDD7', material:'PETG', filamentId:'GFG01'}]);
    assert.ok(!JSON.stringify((await service.get(object.id)).print.spoolDecision).includes('/profiles/'));
    await service.setProjectSettings(object.id, {printDefaults:{copies:2},expectedDestinationId:'default'});
    assert.deepEqual(await suggested(), [slot], 'editing copies preserves the last confirmed identity');
    inventory.trays[1].tray_info_idx = 'DIFFERENT';
    assert.deepEqual(await suggested(), [], 'a replaced spool needs a new choice, even when the colour still matches');
    await store.update(object.id, o => ({...o, print:{...o.print, destinationId:'a-different-printer'}}));
    assert.deepEqual(await suggested(), [0]);
    assert.equal(sent.chosen, undefined, 'never replay the choice on a different printer');
    await store.update(object.id, o => ({...o, print:{...o.print, destinationId:'default'}}));
    await service.setProjectSettings(object.id, {printDefaults:{copies:2},expectedDestinationId:'default',changeColour:true});
    assert.deepEqual(await suggested(), [0], 'returning to printer defaults clears the old choice');
    assert.equal(sent.chosen, undefined);
  }
});

test('Print Another gets a fresh suggestion for legacy slot-only history and honours explicit project preferences', async () => {
  const {service, object, store} = await setup();
  await store.update(object.id, o => ({...o, print:{bundleId:'old',destinationId:'default',settings:{colour:{amsSlot:2}}}}));
  const suggested = async () => (await service.filaments(object.id)).filter(t => t.suggested).map(t => t.slot);
  assert.deepEqual(await suggested(), [0]);
  await store.update(object.id, o => ({...o, preferences:{printDefaults:{colour:{amsSlot:2}}}}));
  assert.deepEqual(await suggested(), [2]);
});

test('editing copies and duplicating a project never turn an old feed into a new spool selection', async () => {
  for (const colour of [{amsSlot:2}, {external:true}]) {
    const {service, object, store, runner, printers} = await setup();
    printers.capabilities = () => ({contract:'counterpart/1', filaments:'ams', copies:true});
    await store.update(object.id, o => ({...o, print:{bundleId:'old',destinationId:'default',settings:{colour}}}));
    const proposed = runner.proposeFilaments.bind(runner);
    const requests = [];
    runner.proposeFilaments = input => { requests.push(input.single); return proposed(input); };
    const suggested = async id => (await service.filaments(id)).filter(t => t.suggested).map(t => t.slot);
    assert.deepEqual(await suggested(object.id), [0]);
    const early = await service.duplicate(object.id);
    for (const id of [object.id, early.id]) {
      for (const copies of [2, 3]) {
        const result = await service.setProjectSettings(id, {printDefaults:{copies,colour},expectedDestinationId:'default'});
        assert.deepEqual(result.preferences.printDefaults, {copies,colour});
        assert.deepEqual(await suggested(id), [0]);
      }
      await service.estimate(id);
    }
    assert.deepEqual(await suggested((await service.duplicate(object.id)).id), [0]);
    assert.ok(requests.length > 6 && requests.every(request => !request.feed && request.slot === undefined));
    await service.setProjectSettings(object.id, {printDefaults:{copies:3,colour:{amsSlot:2}},expectedDestinationId:'default',changeColour:true});
    assert.deepEqual(await suggested(object.id), [2]);
  }
});

test('missing printer info cannot turn an outdated service into a feedless printer', async () => {
  const f = await setup();
  f.printers.capabilities = () => ({filaments:'none', server:{name:'old', version:'0.4'}, missing:['progress','filaments']});
  for (const call of [() => f.service.filaments(f.object.id), () => f.service.estimate(f.object.id), () => f.service.print(f.object.id)])
    await assert.rejects(call(), /Update bambu-printer-mcp in Settings/);
  assert.equal(f.runs.length, 0);
});

test('a transient printer-info failure asks to reconnect, while a missing tool needs an update even with a single service', async () => {
  for (const singleService of [false, true]) {
    const f = await setup({singleService});
    for (const [missing, reason] of [[[], /Check the printer connection/], [['filaments'], /Update bambu-printer-mcp in Settings/]]) {
      f.printers.capabilities = () => ({filaments:'none', server:{name:'service', version:'1'}, missing});
      await assert.rejects(f.service.filaments(f.object.id), reason);
      // A missing route must also stop the send, even if a default runner exists.
      await assert.rejects(f.service.estimate(f.object.id), singleService ? /Estimates are unavailable/ : reason);
      await assert.rejects(f.service.printUnshown(f.object.id), singleService ? /Printing is not set up/ : reason);
    }
    assert.equal(f.runs.length, 0);
  }
});

test('Astra #9: generated monochrome 4-object 1-filament 3MF inherits declared PETG design material even if 3MF omits material', async () => {
  const f = await setup();
  const modelPath = join(f.store.dir(f.object.id), 'current', 'model.3mf');
  await writeFile(modelPath, Buffer.from('PK\x03\x04fake-monochrome-4obj-3mf'));
  await f.store.update(f.object.id, o => ({
    ...o,
    state: 'ready',
    passes: [{id: 'pass-1', startedAtMs: 1, finishedAtMs: 2, status: 'done', engine: 'code'}],
    current: {model: 'current/model.3mf', renders: [], material: 'PETG'},
  }));
  f.runner.modelPlates = async () => ({
    plateCount: 1,
    plates: [{index: 0, name: 'Plate 1', sliced: false, filaments: [{index: 1, name: 'Cradle'}]}],
    projectFilaments: [{index: 1, name: 'Cradle'}],
  });
  let receivedFilaments;
  const origPropose = f.runner.proposeFilaments.bind(f.runner);
  f.runner.proposeFilaments = async input => {
    receivedFilaments = input.filaments;
    return origPropose(input);
  };
  const mapping = await f.service.colourMapping(f.object.id);
  assert.deepEqual(receivedFilaments, [{index: 1, name: 'Cradle', material: 'PETG'}]);
  assert.equal(mapping.filaments[0].material, 'PETG');
});
