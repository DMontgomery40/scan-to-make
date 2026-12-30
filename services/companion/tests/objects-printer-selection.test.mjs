import test from 'node:test';
import {FilamentMenuSchema} from '@scan-to-make/contracts/counterpart';
import {proposeSingleSpool} from './fixtures/mcp-propose-filaments.mjs';
import assert from 'node:assert/strict';
import {mkdir, readdir, rm, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {createServer} from 'node:http';
import {HandoffBundleStore, InMemoryElicitationRelay} from '@scan-to-make/printer-handoff';
import {ObjectStore} from '../dist/objects/store.js';
import {bindPreview, previewIdentifiesPrinter} from '../dist/objects/preview-printers.js';
import {PrintGate} from '../dist/printing/print-gate.js';
import {ObjectService, InvalidStateError} from '../dist/objects/service.js';
import {createObjectRoutes, publicObject} from '../dist/objects/http.js';
import {createControlDispatcher} from '../dist/local-control-services.js';
import {showing, showingRunner} from './support/shown-print.mjs';
import {tempDir} from './support/temp.mjs';

const STL = Buffer.from('solid m\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 1 0 0\nvertex 0 1 0\nendloop\nendfacet\nendsolid m\n' + ' '.repeat(40));
const CONFIRM = {type: 'object', properties: {confirmed: {type: 'boolean'}}, required: ['confirmed']};
const until = async check => { for (let i = 0; i < 100; i++) { if (await check()) return; await new Promise(resolve => setTimeout(resolve, 5)); } throw new Error('timed out'); };

async function fixture(t, {printers, runTouchup, settings, printGate, modelAccess} = {}) {
  const root = await tempDir('object-printers-');
  t.after(() => rm(root, {recursive: true, force: true}));
  const current = {backend: 'bambu-printer-mcp', process: {command: '/usr/bin/ssh', args: ['retained-route'], env: {TOKEN: 'private-current-token'}}};
  const second = {backend: 'mcp-3d-printer-server', process: {command: '/absolute/other-mcp', args: ['serve'], env: {API_KEY: 'private-other-key'}}, selection: {host: 'second.local'}};
  const destinations = [
    {id: 'current', name: 'Current printer', backend: current.backend, source: 'current'},
    {id: 'second', name: 'Other printer', backend: second.backend, source: 'mcp-profile', address: 'second.local'},
  ];
  const catalog = {destinations, defaultDestinationId: 'current', resolve: id => id === 'current' ? structuredClone(current) : id === 'second' ? structuredClone(second) : undefined,
    canonical: id => ['current', 'second'].includes(id) ? id : undefined};
  const calls = [], answers = [], routes = new Map();
  for (const destination of destinations) {
    const config = catalog.resolve(destination.id), relay = new InMemoryElicitationRelay({timeoutMs: 2000});
    routes.set(destination.id, {store: new HandoffBundleStore(join(root, 'bundles')), relay, selection: config.selection,
      runner: showingRunner({backend: config.backend, runBundle: async (bundles, id, options = {}) => {
        const bundle = await bundles.read(id);
        calls.push({destination: destination.id, backend: bundle.backend, selection: bundle.selection, ...(options.slicer ? {slicer: options.slicer} : {})});
        const answer = await relay.request({method: 'elicitation/create', params: {mode: 'form', message: 'Check the selected printer.', requestedSchema: CONFIRM}}, {bundleId: id});
        answers.push({destination: destination.id, answer});
        if (answer.action !== 'accept') throw new Error('declined');
        return {bundleId: id};
      }})});
  }
  const store = new ObjectStore(join(root, 'objects'));
  const service = showing(new ObjectService({store, handoff: current, printerCatalog: catalog, modelAccess, claudePath: '/unused', ...(printers ? {printers} : {}),
    runTouchup: runTouchup ?? (async () => { throw new Error('unused'); }), settings, printGate, stlInfo: async () => undefined,
    print: {services: routes.get('current'), destinations: routes}}));
  t.after(() => service.close());
  const object = await service.create('A hook.');
  await mkdir(join(store.dir(object.id), 'current'));
  await writeFile(join(store.dir(object.id), 'current', 'model.stl'), STL);
  await store.update(object.id, o => ({...o, state: 'ready', current: {model: 'current/model.stl', renders: []}}));
  return {service, store, object, calls, answers, catalog, routes};
}

test('a new project remembers its printer once and never picks again for a preview, print or duplicate', async t => {
  const printers = {...fixedPrinter(), nameOf: () => undefined, capabilities: () => ({contract:'counterpart/1', filaments:'none'}),
    newProjectDestination: () => 'second', list: () => assert.fail('no printer discovery on creation')};
  const {service, store, object, calls, catalog} = await fixture(t, {printers});
  assert.equal(object.printerDestinationId, 'second');
  assert.equal((await store.get(object.id)).printerDestinationId, 'second');
  assert.equal(catalog.defaultDestinationId, 'current');
  printers.newProjectDestination = () => assert.fail('an existing project must keep its destination');
  const printing = await service.print(object.id);
  assert.equal(printing.print.destination.id, 'second');
  await until(async () => (await service.get(object.id)).printConfirmation);
  const question = (await service.get(object.id)).printConfirmation;
  await service.answerPrintConfirmation(object.id, question.id, {action:'accept', content:{confirmed:true}});
  await service.settled(object.id);
  assert.deepEqual(calls.map(c => c.destination), ['second']);
  await service.selectPrinter(object.id, 'current');
  assert.equal((await service.duplicate(object.id)).printerDestinationId, 'current');
  await service.setProjectSettings(object.id, {printerDestinationId:null});
  const cleared = await service.get(object.id);
  assert.equal(cleared.printerDestinationId, undefined);
  assert.equal(cleared.print.destination.id, 'second');
  assert.equal((await service.duplicate(object.id)).printerDestinationId, undefined);
});

test('selected printer dispatches through its own runner and confirmation relay; a running job cannot be retargeted', async t => {
  const {service, store, object, calls, answers} = await fixture(t);
  await service.selectPrinter(object.id, 'second');
  const printing = await service.print(object.id);
  assert.deepEqual(printing.print.destination, {id: 'second', name: 'Other printer'});
  await until(async () => (await service.get(object.id)).printConfirmation);
  await assert.rejects(service.selectPrinter(object.id, 'current'), InvalidStateError);
  await service.answerPrintConfirmation(object.id, (await service.get(object.id)).printConfirmation.id, {action: 'accept', content: {confirmed: true}});
  const finished = await service.settled(object.id);
  assert.equal(finished.state, 'sent'); // A fake printer reports nothing: dispatched, not proven printed.
  assert.deepEqual(calls, [{destination: 'second', backend: 'mcp-3d-printer-server', selection: {host: 'second.local'}}]);
  assert.equal(answers[0].destination, 'second');
  assert.equal(answers[0].answer.action, 'accept');
  assert.deepEqual(finished.print.destination, printing.print.destination);
  assert.equal((await store.get(object.id)).printerDestinationId, 'second');
  await service.selectPrinter(object.id, 'current');
  await service.print(object.id, {checked: true, printCheckId: publicObject(await service.get(object.id)).printCheckId});
  await until(async () => (await service.get(object.id)).printConfirmation);
  await service.answerPrintConfirmation(object.id, (await service.get(object.id)).printConfirmation.id, {action: 'accept', content: {confirmed: true}});
  await service.settled(object.id);
  assert.deepEqual(calls.map(call => call.destination), ['second', 'current']);
});

test('phone and Mac confirmation answers use the selected destination and reject legacy or stale approval', async t => {
  const {service, object, answers} = await fixture(t);
  await service.selectPrinter(object.id, 'second');
  const dispatch = createControlDispatcher({auth: {}, companionVersion: 'test', objects: service});
  await dispatch('objects.print', {id: object.id});
  await until(async () => (await service.get(object.id)).printConfirmation);
  const question = (await dispatch('objects.get', {id: object.id})).object.printConfirmation;
  assert.equal(question.message, 'Check the selected printer.');
  // There is no plate answer any more.
  await assert.rejects(dispatch('objects.answerPlate', {id: object.id}));
  await assert.rejects(dispatch('objects.answerPrintConfirmation', {id: object.id, confirmationId: '00000000-0000-4000-8000-000000000001', answer: {action: 'accept', content: {confirmed: true}}}), error => error.code === 'conflict');
  await dispatch('objects.answerPrintConfirmation', {id: object.id, confirmationId: question.id, answer: {action: 'accept', content: {confirmed: true}}});
  await service.settled(object.id);
  assert.equal(answers[0].destination, 'second');
  assert.deepEqual(answers[0].answer.content, {confirmed: true});

  await service.print(object.id, {checked: true, printCheckId: publicObject(await service.get(object.id)).printCheckId});
  await until(async () => (await service.get(object.id)).printConfirmation);
  const next = (await service.get(object.id)).printConfirmation;
  const scopes = [], routes = createObjectRoutes(service);
  const server = createServer(async (request, response) => {
    try { await routes.handle(request, response, async scope => { scopes.push(scope); }, () => undefined); }
    catch { response.writeHead(500); response.end(); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const endpoint = `http://127.0.0.1:${server.address().port}/v1/objects/${object.id}/print-confirmation`;
  const post = body => fetch(endpoint, {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify(body)});
  assert.equal((await post({confirmationId: question.id, answer: {action: 'accept', content: {confirmed: true}}})).status, 409);
  // An answer that doesn't fit the question is refused with the field's reason.
  const extra = await post({confirmationId: next.id, answer: {action: 'accept', content: {confirmed: true, other: true}}});
  assert.equal(extra.status, 400);
  assert.match((await extra.json()).error.message, /"other" isn't part of the printer's question/);
  assert.equal(answers.length, 1);
  assert.equal((await post({confirmationId: next.id, answer: {action: 'cancel'}})).status, 200);
  assert.equal((await service.settled(object.id)).state, 'ready');
  assert.equal(answers[1].destination, 'second');
  assert.equal(answers[1].answer.action, 'cancel');
  assert.deepEqual(scopes, ['printer-handoff:use', 'printer-handoff:use', 'printer-handoff:use']);
});

test('unknown printers and changes during a touch-up are rejected without changing the selection', async t => {
  const {service, store, object} = await fixture(t);
  await assert.rejects(service.selectPrinter(object.id, 'unknown'), InvalidStateError);
  assert.equal((await service.get(object.id)).printerDestinationId, undefined);
  await store.update(object.id, o => ({...o, state: 'touching-up'}));
  await assert.rejects(service.selectPrinter(object.id, 'second'), InvalidStateError);
  assert.equal((await service.get(object.id)).printerDestinationId, undefined);
});

test('missing printer capabilities are a failed read, never an instruction to choose material in another app', async t => {
  const {service, object} = await fixture(t);
  await service.selectPrinter(object.id, 'second');
  await assert.rejects(service.filaments(object.id), /Check the printer connection/);
});

test('changing printer after an uncertain print preserves the original printer warning', async t => {
  const {service, store, object} = await fixture(t);
  await store.update(object.id, o => ({...o, state:'failed', print:{bundleId:'prior', uncertain:true, destination:{id:'current', name:'Current printer'}}}));
  const updated = await service.selectPrinter(object.id, 'second');
  assert.equal(updated.printerDestinationId, 'second');
  assert.deepEqual(updated.print.destination, {id:'current', name:'Current printer'});
  assert.equal(updated.print.uncertain, true);
  await assert.rejects(service.print(object.id), /Check the printer/);
});

test('the phone and local control expose the same destination ids without MCP configuration or credentials', async t => {
  const {service, object, catalog} = await fixture(t);
  catalog.destinations.find(d => d.id === 'second').aliases = ['old-duplicate'];
  const dispatch = createControlDispatcher({auth: {}, companionVersion: 'test', objects: service});
  assert.deepEqual(await dispatch('objects.printers', {}), {destinations: catalog.destinations, defaultDestinationId: 'current'});
  assert.equal((await dispatch('objects.selectPrinter', {id: object.id, destinationId: 'second'})).object.printerDestinationId, 'second');
  await assert.rejects(dispatch('objects.selectPrinter', {id: object.id, destinationId: 'missing'}), error => error.code === 'conflict');
  const scopes = [], routes = createObjectRoutes(service);
  const server = createServer(async (request, response) => {
    try { await routes.handle(request, response, async scope => { scopes.push(scope); }, () => undefined); }
    catch { response.writeHead(500); response.end(); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/v1/objects`;
  const list = await fetch(`${base}/printers`);
  assert.equal(list.status, 200);
  assert.deepEqual(await list.json(), {destinations: catalog.destinations, defaultDestinationId: 'current'});
  const selected = await fetch(`${base}/${object.id}/printer`, {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({destinationId: 'current'})});
  assert.equal(selected.status, 200);
  assert.equal((await selected.json()).object.printerDestinationId, 'current');
  assert.deepEqual(scopes, ['projects:read', 'printer-handoff:use']);
  const publicData = JSON.stringify({catalog: await service.printers(), object: publicObject(await service.get(object.id))});
  for (const privateValue of ['private-current-token', 'private-other-key', '/usr/bin/ssh', '/absolute/other-mcp', 'process', 'args']) assert.equal(publicData.includes(privateValue), false);
});

test('a print recorded against a destination that became a duplicate still reads its printer through the winner', async t => {
  // Each printer's last counterpart_print_progress report, as the printer directory keeps it.
  const printers = {lastReport: id => ({observedAt: new Date().toISOString(), state: 'printing', job: {name: `job on ${id}`, progress: 10}, problems: [], source: 'counterpart'}),
    capabilities: () => undefined, session: () => undefined, record() {}, refresh: async () => {}, printing: async () => false, list: () => ({destinations: []})};
  const {service, store, object, catalog} = await fixture(t, {printers});
  catalog.canonical = id => id === 'old-duplicate' ? 'second' : ['current', 'second'].includes(id) ? id : undefined;
  await store.update(object.id, o => ({...o, state: 'printing', print: {bundleId: '00000000-0000-4000-8000-000000000001', destination: {id: 'old-duplicate', name: 'Old'}}}));
  const loaded = await service.get(object.id);
  assert.equal(loaded.print.printerStatus.job, 'job on second');
  assert.equal(loaded.print.destination.id, 'old-duplicate', 'history is not rewritten');
});

function fixedPrinter() {
  return {capabilities: () => ({contract:'counterpart/1', filaments:'single'}), lastReport: () => undefined, session: () => undefined,
    record() {}, refresh: async () => {}, printing: async () => false};
}

test('a fixed feed verifies a required material and supplies the profile for preferred and reported spools', async t => {
  const {service, object, calls, routes} = await fixture(t, {printers:fixedPrinter()});
  await service.selectPrinter(object.id, 'second');
  const route = routes.get('second');
  const fixedFeeds = [];
  route.runner.proposeFilaments = async input => proposeSingleSpool({...input, fixedFeeds, trays:[],
    preferredProfile:input.single.preferredMaterial === 'PLA' ? '/profiles/pla.ini' : undefined}, 'counterpart/1');
  const answer = async () => {
    await until(async () => (await service.get(object.id)).printConfirmation);
    const question = (await service.get(object.id)).printConfirmation;
    await service.answerPrintConfirmation(object.id, question.id, {action: 'accept', content: {confirmed: true}});
    await service.settled(object.id);
  };
  await assert.rejects(service.print(object.id, {colour:{material:'PETG'}}), /cannot verify the requested material/);
  route.selection = {...route.selection, material:'PLA'};
  await assert.rejects(service.print(object.id, {colour:{material:'PLA'}}), /cannot verify the requested material/);
  assert.equal(calls.length, 0);
  await service.print(object.id);
  await answer();
  assert.equal(calls.at(-1).selection.material, 'PLA');
  assert.deepEqual(calls.at(-1).slicer, {loadFilaments:'/profiles/pla.ini'});
  fixedFeeds.push({id:'ext', material:'PETG', source:'spoolman'});
  await assert.rejects(service.print(object.id, {checked:true, printCheckId: publicObject(await service.get(object.id)).printCheckId, colour:{material:'PETG'}}), /No matching slicing profile/);
  fixedFeeds[0].profile = '/profiles/petg.ini';
  await service.print(object.id, {checked:true, printCheckId: publicObject(await service.get(object.id)).printCheckId, colour:{material:'petg'}});
  await answer();
  assert.equal(calls.length, 2);
  assert.deepEqual(calls.at(-1).slicer, {loadFilaments:'/profiles/petg.ini'});
});

test('a fixed feed without a sensor keeps its normal preset and asks the user to check, without claiming a spool', async t => {
  const {service, object, calls, routes} = await fixture(t, {printers:fixedPrinter()});
  await service.selectPrinter(object.id, 'second');
  const route = routes.get('second');
  route.runner.proposeFilaments = async input => proposeSingleSpool({...input, fixedFeeds:[{source:'unknown'}], trays:[]}, 'counterpart/1');
  assert.deepEqual(await service.filaments(object.id), []);
  const preview = await service.estimate(object.id);
  assert.match(preview.spoolNote, /Check the loaded spool/);
  await service.print(object.id, {sliceSha256:preview.sliceSha256});
  await until(async () => (await service.get(object.id)).printConfirmation);
  const question = (await service.get(object.id)).printConfirmation;
  await service.answerPrintConfirmation(object.id, question.id, {action:'accept', content:{confirmed:true}});
  const after = await service.settled(object.id);
  assert.deepEqual(calls[0].selection, {host:'second.local'});
  assert.equal(calls[0].slicer, undefined);
  assert.equal(after.print.spools, undefined);
  assert.equal(after.print.spoolDecision.reason, 'slicer-default');
});

test('identical fixed-feed spools have different identities during preview and at confirmation', async t => {
  const {service, object, calls, routes, answers} = await fixture(t, {printers:fixedPrinter()});
  await service.selectPrinter(object.id, 'second');
  const spool = {id:'ext', source:'spoolman', spoolId:17, material:'PETG', color:'#77EDD7', profile:'/profiles/petg.ini'};
  routes.get('second').runner.proposeFilaments = async input => proposeSingleSpool({...input, fixedFeeds:[spool], trays:[]}, 'counterpart/1');
  const preview = await service.estimate(object.id);
  spool.spoolId++;
  await assert.rejects(service.print(object.id,{sliceSha256:preview.sliceSha256}), /preview|changed/);
  assert.equal(calls.length,0);
  await service.print(object.id);
  await until(async () => (await service.get(object.id)).printConfirmation);
  const question = (await service.get(object.id)).printConfirmation;
  spool.spoolId++;
  await assert.rejects(service.answerPrintConfirmation(object.id, question.id, {action:'accept', content:{confirmed:true}}), /changed/);
  await service.settled(object.id);
  assert.equal(answers.at(-1).answer.action,'decline');
});

test('a default-preset reply cannot override a material request or a tray choice', async t => {
  const {service, object, calls, routes} = await fixture(t, {printers:fixedPrinter()});
  await service.selectPrinter(object.id, 'second');
  routes.get('second').runner.proposeFilaments = async () => proposeSingleSpool({single:{},filaments:[],fixedFeeds:[{source:'unknown'}],trays:[]},'counterpart/1');
  for (const colour of [{material:'PLA'}, {amsSlot:0}, {external:true}])
    await assert.rejects(service.estimate(object.id, {colour}), /Update/);
  assert.equal(calls.length, 0);
});

test('a feed label alone cannot stand in for a successful printer capability read', async t => {
  const printers = {...fixedPrinter(), capabilities: () => ({filaments:'single'})};
  const {service, object, calls} = await fixture(t, {printers});
  await service.selectPrinter(object.id, 'second');
  await assert.rejects(service.filaments(object.id), /Check the printer connection/);
  await assert.rejects(service.estimate(object.id), /Check the printer connection/);
  assert.equal(calls.length, 0);
});

test('the Mac builds a new checked plate from saved revisions on the chosen printer, leaving originals and jobs alone', async t => {
  const {readFile,stat} = await import('node:fs/promises');
  const {zipSync,strToU8} = (await import('node:module')).createRequire(new URL('../../printer-handoff/package.json',import.meta.url))('fflate');
  const printers={...fixedPrinter(),nameOf:()=>undefined, capabilities:id=>({contract:'counterpart/1',filaments:'ams',plateLayout:id==='second'})};
  const printGate = new PrintGate();
  const {service,store,object,routes,calls} = await fixture(t,{printers,printGate});
  const first=await store.update(object.id,o=>({...o,title:'Hook'}));
  const second=await service.duplicate(first.id);
  const draft = [first,second].map((p,i)=>({id:p.id,updatedAtMs:p.updatedAtMs,filament:i+1}));
  const parts = draft.map((p,i)=>({name:[first.title,second.title][i],filament:p.filament}));
  const dispatch = createControlDispatcher({auth:{},companionVersion:'test',objects:service});
  const make = (items=draft,destinationId='second')=>dispatch('objects.makePlate',{items,destinationId});
  const runner = routes.get('second').runner;
  let outputs=0,staged,replace=false,overwrite=false;
  runner.makePlate = async input => {
    outputs++;
    assert.ok(printGate.held('second'));
    assert.equal(printGate.beginUpdate(['second']),false);
    staged=input.outPath;
    assert.deepEqual(input.parts.map(({name,filament})=>({name,filament})),parts);
    for (const part of input.parts) {
      assert.ok(!part.path.startsWith(store.dir(first.id)));
      assert.deepEqual(await readFile(part.path),STL);
    }
    if(replace)await store.update(second.id,o=>({...o,title:'Changed during layout'}));
    if(overwrite) await writeFile(join(store.dir(second.id),'current','model.stl'),Buffer.from(STL.toString().replace('1 0 0','2 0 0')));
    await writeFile(staged,zipSync({
      '[Content_Types].xml':strToU8('<Types/>'),
      '3D/3dmodel.model':strToU8('<model><resources><object id="1"><mesh/></object></resources><build><item objectid="1"/></build></model>'),
      'Metadata/model_settings.config':strToU8('<config><object id="3"><part id="1"><metadata key="extruder" value="1"/></part><part id="2"><metadata key="extruder" value="2"/></part></object></config>'),
    }));
  };
  const conflict = error=>error.code==='conflict';
  assert.ok(printGate.beginUpdate(['second']));
  await assert.rejects(make(), /software is updating/);
  printGate.endUpdate(['second']);
  assert.ok(!printGate.busy());
  await assert.rejects(make(draft,'current'),conflict);
  await assert.rejects(make(draft,'unknown'),conflict);
  await assert.rejects(make([draft[0]]),{code:'invalid-request'});
  await assert.rejects(make([draft[0],{...draft[1],filament:3}]),conflict);
  await assert.rejects(make([draft[0],{...draft[1],path:'/not-an-input.stl'}]),{code:'invalid-request'});
  await assert.rejects(make([draft[0],{...draft[1],updatedAtMs:1000}]),conflict);
  assert.equal(outputs,0);
  const {object:plate}=await make();
  assert.ok(!printGate.busy());
  await service.partsMeshed();
  assert.equal(plate.state,'ready');
  assert.equal(plate.printerDestinationId,'second');
  const saved=await store.get(plate.id);
  assert.deepEqual(saved.current.filaments,parts.map(({name})=>({name})));
  assert.equal(saved.versions.length,1);
  assert.equal(saved.print,undefined);
  assert.deepEqual(await store.get(first.id),first);
  assert.deepEqual(await store.get(second.id),second);
  assert.deepEqual(calls,[]);
  await assert.rejects(stat(staged),{code:'ENOENT'});
  runner.filaments = async()=>[];
  runner.proposeFilaments=async()=>({contract:'counterpart/1',proposal:[],trays:[],problems:[{code:'no-profile',message:'Loaded spools need a profile for this printer.'}]});
  await assert.rejects(service.colourMapping(plate.id), /Loaded spools need a profile/);
  overwrite=true;
  await assert.rejects(make(), /selected project changed/);
  await writeFile(join(store.dir(second.id),'current','model.stl'),STL);
  overwrite=false;
  replace=true;
  await assert.rejects(make(), /selected project changed/);
  assert.ok(!printGate.busy());
  await assert.rejects(stat(staged),{code:'ENOENT'});
  assert.equal((await store.list()).length,3);
  const changed=await store.get(second.id);
  for (const patch of [{state:'printing'}, {print:{uncertain:true,bundleId:'prior'}}, {current:{...second.current,draft:{}}}, {current:{model:'current/other.obj',renders:[]}}]) {
    const other=await store.update(second.id,()=>({...changed,...patch}));
    await assert.rejects(make([draft[0],{...draft[1],updatedAtMs:other.updatedAtMs}]),conflict);
  }
  assert.equal(outputs,3);
  assert.equal((await store.list()).length,3);
});

test('Print Together arranges repeated copies of a .3mf model into distinct filament groups without an AI pass', async t => {
  const {readFile} = await import('node:fs/promises');
  const {zipSync,strToU8} = (await import('node:module')).createRequire(new URL('../../printer-handoff/package.json',import.meta.url))('fflate');
  const threeMf = Buffer.from(zipSync({
    '[Content_Types].xml': strToU8('<Types/>'),
    '3D/3dmodel.model': strToU8('<model><resources><object id="1"><mesh/></object></resources><build><item objectid="1"/></build></model>'),
  }));
  const printers={...fixedPrinter(),nameOf:()=>undefined, capabilities:id=>({contract:'counterpart/1',filaments:'ams',plateLayout:id==='second'})};
  const {service,store,object,routes} = await fixture(t,{printers});
  await writeFile(join(store.dir(object.id),'current','flexy_triangle.3mf'),threeMf);
  const tri = await store.update(object.id,o=>({...o,title:'Flexy triangle',state:'ready',current:{model:'current/flexy_triangle.3mf',renders:[]}}));
  let capturedParts;
  routes.get('second').runner.makePlate = async input => {
    capturedParts = input.parts;
    for (const part of input.parts) {
      assert.ok(part.path.endsWith('.3mf'), `expected .3mf staged path, got ${part.path}`);
      assert.deepEqual(await readFile(part.path), threeMf);
    }
    await writeFile(input.outPath, zipSync({
      '[Content_Types].xml': strToU8('<Types/>'),
      '3D/3dmodel.model': strToU8('<model><resources><object id="1"><mesh/></object></resources><build><item objectid="1"/></build></model>'),
      'Metadata/model_settings.config': strToU8('<config><object id="3"><part id="1"><metadata key="extruder" value="1"/></part><part id="2"><metadata key="extruder" value="2"/></part></object></config>'),
    }));
  };
  const dispatch = createControlDispatcher({auth:{},companionVersion:'test',objects:service});
  const {object: plate} = await dispatch('objects.makePlate', {
    destinationId: 'second',
    items: [
      {id: tri.id, updatedAtMs: tri.updatedAtMs, filament: 1},
      {id: tri.id, updatedAtMs: tri.updatedAtMs, filament: 2},
    ],
  });
  assert.deepEqual(capturedParts.map(({name, filament}) => ({name, filament})), [
    {name: 'Flexy triangle', filament: 1},
    {name: 'Flexy triangle (2)', filament: 2},
  ]);
  const saved = await store.get(plate.id);
  await service.partsMeshed();
  assert.equal(saved.state, 'ready');
  assert.equal(saved.current.arrangedPlate, true);
  assert.deepEqual(saved.current.filaments, [{name: 'Flexy triangle'}, {name: 'Flexy triangle (2)'}]);
});

test('Print Together and its duplicate revise their own 3MFs and never need a source STL', async t => {
  const {readFile} = await import('node:fs/promises');
  const inputs=[];
  const {service,object,store,routes}=await fixture(t,{runTouchup:async input=>{
    inputs.push(input);
    const passDir=await tempDir('plate-pass-');
    const model=join(passDir,'touched.stl'), parts=join(passDir,'touched.3mf');
    await writeFile(model,STL);
    await writeFile(parts,Buffer.concat([await readFile(input.scan[0]),Buffer.from(' saved')]));
    return {status:'done',passDir,model,parts,engine:'code',renders:[],checkpoints:[],stats:{toolCalls:1,seconds:1}};
  }});
  const filaments=[{name:'Left + Side'},{name:'Right'}];
  const path='current/plate.3mf';
  await rm(join(store.dir(object.id),'current','model.stl'));
  await writeFile(join(store.dir(object.id),path),'original');
  await store.update(object.id,o=>({...o,printerDestinationId:'second',kind:'fit',
    current:{model:path,arrangedPlate:true,filaments,renders:[]}}));
  let editedGroups=2;
  routes.get('second').runner.modelPlates=async ({modelPath})=>({plates:[{index:0,sliced:false,objects:['Left','Side','Right'],
    parts:['Left','Side','Right'].map((name,i)=>({name,filament:i===2?2:1,object:i+1})),
    filaments:filaments.slice(0,modelPath.endsWith('touched.3mf') ? editedGroups : 2).map((f,i)=>({...f,index:i+1}))}]});
  const copy=await service.duplicate(object.id);
  for (const project of [copy,object]) {
    await service.correct(project.id,'Round the left corner.');
    const updated=await service.settled(project.id);
    assert.equal(updated.state,'ready',updated.failure);
    assert.deepEqual(inputs.at(-1).scan,[join(store.dir(project.id),path)]);
    assert.equal(inputs.at(-1).designerCopy,true);
    assert.equal(updated.current.arrangedPlate,true);
    assert.deepEqual(updated.current.filaments,filaments);
    assert.equal(await readFile(join(store.dir(project.id),updated.current.model),'utf8'),'original saved');
  }
  editedGroups=1;
  await service.correct(object.id,'Round another corner.');
  const failed=await service.settled(object.id);
  assert.match(failed.failure,/spool groups/);
  assert.equal(await readFile(join(store.dir(object.id),failed.current.model),'utf8'),'original saved');
});

test('updates cannot change the selected printer under a design, or consume an unanswered question', async t => {
  const printGate = new PrintGate();
  const entered = Promise.withResolvers(), finish = Promise.withResolvers();
  const {service, store} = await fixture(t, {printGate,runTouchup:async () => {
    entered.resolve();
    await finish.promise;
    throw new Error('worker stopped');
  }});
  const project = await service.create('A fitted insert','fit');
  await service.selectPrinter(project.id,'second');
  printGate.beginUpdate(['second']);
  await assert.rejects(service.start(project.id),/software is updating/);
  assert.equal(printGate.holding(),false);
  printGate.endUpdate(['second']);
  await service.start(project.id);
  await entered.promise;
  try {
    assert.equal(printGate.held('second'),true,'holds the pass’s own printer MCP');
    assert.equal(printGate.held('current'),false,'does not hold an unrelated MCP package');
    assert.equal(printGate.beginUpdate(['second']),false,'blocks updates to the pass’s own MCP');
    assert.equal(printGate.beginUpdate(['current']),true,'allows updating a different MCP package concurrently');
    printGate.endUpdate(['current']);
  } finally { finish.resolve(); }
  await service.settled(project.id);
  assert.equal(printGate.busy(),false);
  const before=await store.update(project.id, o=>({...o,state:'needs-closeup',
    ask:{id:'clarify',question:'Which part?',answers:['text'],status:'open',askedAtMs:Date.now()}}));
  assert.ok(printGate.beginUpdate(['second']));
  await assert.rejects(service.answerCloseup(project.id,{text:'The loop.'}),/software is updating/);
  assert.deepEqual(await store.get(project.id),before);
  assert.ok(!printGate.holding());
  printGate.endUpdate(['second']);
});

test('a running bambu-printer-mcp design pass does not block updating mcp-3D-printer-server', async t => {
  const printGate = new PrintGate();
  const entered = Promise.withResolvers(), finish = Promise.withResolvers();
  const {service} = await fixture(t, {printGate, runTouchup: async () => {
    entered.resolve();
    await finish.promise;
    throw new Error('stopped');
  }});
  const project = await service.create('Camera case', 'fit');
  await service.selectPrinter(project.id, 'current'); // bambu-printer-mcp
  await service.start(project.id);
  await entered.promise;
  try {
    assert.equal(printGate.held('current'), true);
    assert.equal(printGate.held('second'), false);
    assert.equal(printGate.beginUpdate(['current']), false);
    assert.equal(printGate.beginUpdate(['second']), true, 'mcp-3D-printer-server update is not blocked by bambu-printer-mcp pass');
    printGate.endUpdate(['second']);
  } finally { finish.resolve(); }
  await service.settled(project.id);
  assert.equal(printGate.busy(), false);
});

test('single-STL design material enforces single.material automatically while preserving user overrides and leaving multi-part 3MFs unaffected', async t => {
  const {zipSync,strToU8} = (await import('node:module')).createRequire(new URL('../../printer-handoff/package.json',import.meta.url))('fflate');
  const trays = [
    {slot: 0, label: 'A1', name: 'Black PLA Basic', colour: '#111111', material: 'PLA', filamentId: 'GFA00', feed: 'ams', sliceable: true, profile: '/profiles/pla.json'},
    {slot: 1, label: 'A2', name: 'Black TPU 95A', colour: '#222222', material: 'TPU', filamentId: 'GFU01', feed: 'ams', sliceable: true, profile: '/profiles/tpu.json'},
  ];
  const printers = {...fixedPrinter(), nameOf: () => undefined, capabilities: () => ({contract: 'counterpart/1', filaments: 'ams', multiColour: true})};
  const passDir = await tempDir('tpu-pass-');
  t.after(() => rm(passDir, {recursive: true, force: true}));
  await writeFile(join(passDir, 'touched.stl'), STL);
  const {service, store, routes} = await fixture(t, {
    printers,
    runTouchup: async () => ({status: 'done', passDir, model: join(passDir, 'touched.stl'), material: 'TPU', engine: 'code', renders: [], checkpoints: [], stats: {toolCalls: 2, seconds: 3}}),
  });
  const route = routes.get('current');
  const seenProposals = [], seenEstimates = [];
  route.runner.proposeFilaments = async input => {
    seenProposals.push(input);
    return proposeSingleSpool({...input, trays, currentSlot: 0}, 'counterpart/1');
  };
  route.runner.estimate = async input => {
    seenEstimates.push(input);
    return {estimate: {seconds: 900, grams: 24}, settings: {layers: 40, layerHeightMm: 0.2}, sliced: {bytes: Buffer.from('3mf'), extension: '.3mf', sha256: 'b'.repeat(64)}, previewSupported: false};
  };

  // Design pass declares material = TPU.
  const cam = await service.create('Flexible camera case', 'fit');
  await service.start(cam.id);
  const ready = await service.settled(cam.id);
  assert.equal(ready.state, 'ready');
  assert.equal(ready.current.material, 'TPU');

  // Automatic filamentMenu proposes TPU (slot 1), not PLA (slot 0).
  const menu = await service.filamentMenu(cam.id);
  assert.equal(seenProposals.at(-1).single.material, 'TPU');
  assert.equal(menu.filaments.find(f => f.suggested)?.slot, 1);

  // Automatic estimate enforces single.material = TPU and slices with the TPU profile.
  await service.estimate(cam.id);
  assert.equal(seenProposals.at(-1).single.material, 'TPU');
  assert.equal(seenEstimates.at(-1).slicer.loadFilaments, '/profiles/tpu.json');
  assert.equal(seenEstimates.at(-1).selection.material, 'TPU');

  // Explicit user tray override (PLA slot 0) is preserved without triggering TPU material mismatch.
  const plaChoice = menu.filaments.find(f => f.slot === 0);
  await service.estimate(cam.id, {filament: plaChoice});
  assert.equal(seenProposals.at(-1).single.material, undefined);
  assert.equal(seenEstimates.at(-1).slicer.loadFilaments, '/profiles/pla.json');
  assert.equal(seenEstimates.at(-1).selection.material, 'PLA');

  // Explicit user colour.material override is preserved.
  await service.estimate(cam.id, {colour: {material: 'PLA'}});
  assert.equal(seenProposals.at(-1).single.material, 'PLA');

  // Multi-part 3MF design with current.material set never injects material into filaments or triggers auto materialMismatch.
  const multi3mf = Buffer.from(zipSync({
    '[Content_Types].xml': strToU8('<Types/>'),
    '3D/3dmodel.model': strToU8('<model><resources><object id="1"><mesh/></object></resources><build><item objectid="1"/></build></model>'),
  }));
  await writeFile(join(store.dir(cam.id), 'current', 'model.3mf'), multi3mf);
  await store.update(cam.id, o => ({...o, current: {...o.current, model: 'current/model.3mf', material: 'TPU', filaments: [{name: 'Body', colour: '#111111'}, {name: 'Trim', colour: '#222222'}]}}));
  route.runner.filaments = async () => [];
  route.runner.modelPlates = async () => ({plates: [{index: 0, sliced: false, objects: ['Body', 'Trim'], filaments: [{index: 1}, {index: 2}]}], projectFilaments: [{index: 1}, {index: 2}]});
  route.runner.proposeFilaments = async input => {
    seenProposals.push(input);
    return {
      contract: 'counterpart/1',
      trays,
      proposal: [
        {index: 1, slot: 0, verdict: 'same-colour', note: 'PLA'},
        {index: 2, slot: 1, verdict: 'same-colour', note: 'TPU'},
      ],
      mapping: [{index: 1, slot: 0}, {index: 2, slot: 1}],
      problems: [],
    };
  };
  await service.colourMapping(cam.id);
  const multiInput = seenProposals.at(-1);
  assert.equal(multiInput.single, undefined);
  assert.equal(multiInput.filaments[0].material, undefined);
  assert.equal(multiInput.filaments[1].material, undefined);
});

test('the native design pass follows the chosen active profile and passes only the user’s spare palette', async t => {
  const {CompanionSettingsStore}=await import('../dist/settings.js');
  const settings=new CompanionSettingsStore(join(await tempDir('design-spares-'),'settings.json'));
  const inputs=[];
  const {service,routes,catalog}=await fixture(t,{settings,runTouchup:async input=>{
    inputs.push(input);
    throw new Error('deliberate stop before the design worker');
  }});
  const dispatch=createControlDispatcher({auth:{},companionVersion:'test',objects:service});
  const spare={material:'TPU',colour:'#F01234',name:'85A'};
  const {spools} = await dispatch('filaments.save',spare);
  assert.deepEqual((await dispatch('filaments.list',{})).spools,spools);
  assert.ok(spools[0].id);
  const session=catalog.resolve('second');
  session.process.command='/selected/active';
  routes.get('second').runner.session={config:session};
  const project=await service.create('Make a fitted shoe insert.','fit');
  await service.selectPrinter(project.id,'second');
  const started=await service.start(project.id);
  await service.settled(project.id);
  assert.equal(started.passes[0].stages[0].words,'Getting the design engine ready');
  assert.equal(inputs.length,1);
  assert.equal(inputs[0].handoff.selection.host,'second.local');
  assert.equal(inputs[0].handoff.process.command,session.process.command);
  assert.deepEqual(await inputs[0].readSpares(),[spare]);
  await assert.rejects(dispatch('filaments.save',{...spare,slot:5}),{code:'invalid-request'});
  assert.deepEqual(await dispatch('filaments.remove',{id:spools[0].id}),{spools:[]});
  assert.deepEqual(await inputs[0].readSpares(),[], 'a queued design reads the latest library');
});

test('a switch after preview rejects even identical sliced files, including an ambiguous older client', async t => {
  const {service, object, catalog, calls} = await fixture(t);
  const first = await service.estimate(object.id);
  catalog.defaultDestinationId = 'second';
  const second = await service.estimate(object.id);
  assert.equal(first.sliceSha256, second.sliceSha256);
  await assert.rejects(service.print(object.id, {expectedDestinationId:first.destinationId, sliceSha256:first.sliceSha256}), /printer.*changed/i);
  await assert.rejects(service.print(object.id, {sliceSha256:first.sliceSha256}), /printer.*changed/i);
  assert.equal(calls.length, 0);
  await service.print(object.id, {expectedDestinationId:second.destinationId, sliceSha256:second.sliceSha256});
  await until(async () => (await service.get(object.id)).printConfirmation);
  const question = (await service.get(object.id)).printConfirmation;
  catalog.defaultDestinationId = 'current';
  await assert.rejects(service.answerPrintConfirmation(object.id, question.id, {action:'accept',content:{confirmed:true}}), /printer.*changed/i);
  await service.settled(object.id);
  assert.deepEqual(calls.map(c => c.destination), ['second']);
});

test('an explicit project printer survives a default switch while a confirmation waits', async t => {
  const {service, object, catalog, answers} = await fixture(t);
  await service.selectPrinter(object.id, 'current');
  await service.print(object.id, {expectedDestinationId:'current'});
  await until(async () => (await service.get(object.id)).printConfirmation);
  const question = (await service.get(object.id)).printConfirmation;
  catalog.defaultDestinationId = 'second';
  await service.answerPrintConfirmation(object.id, question.id, {action:'accept', content:{confirmed:true}});
  await service.settled(object.id);
  assert.equal(answers[0].destination, 'current');
  assert.equal(answers[0].answer.action, 'accept');
});

test('an unpinned project retains its quality but never offers a tray saved on a different printer', async t => {
  const {service, object, catalog, store} = await fixture(t);
  const defaults = {quality:'fine', colour:{amsSlot:3}};
  await service.setProjectSettings(object.id, {printDefaults:defaults});
  assert.deepEqual((await service.get(object.id)).preferences.printDefaults, defaults);
  catalog.defaultDestinationId = 'second';
  assert.deepEqual((await service.get(object.id)).preferences.printDefaults, {quality:'fine'});
  assert.deepEqual((await service.list())[0].preferences.printDefaults, {quality:'fine'});
  assert.equal((await store.get(object.id)).printerDestinationId, undefined);
  catalog.defaultDestinationId = 'current';
  assert.deepEqual((await service.get(object.id)).preferences.printDefaults, defaults);
});

test('an evicted hash-only preview cannot print on another printer with identical sliced bytes', async t => {
  const {service, store, object, catalog, calls} = await fixture(t);
  const first = await service.estimate(object.id);
  const shown = join(store.dir(object.id), 'slices', 'shown');
  for (let copies = 2; copies <= 11; copies++) await service.estimate(object.id, {copies});
  const remaining = await readdir(shown);
  assert.equal(remaining.filter(f => f.endsWith('.json')).length, 8);
  assert.ok(!remaining.some(f => f.startsWith(first.sliceSha256)));
  catalog.defaultDestinationId = 'second';
  const second = await service.estimate(object.id);
  assert.equal(second.sliceSha256, first.sliceSha256);
  await assert.rejects(service.print(object.id, {sliceSha256:first.sliceSha256}), /printer.*changed/i);
  assert.equal(calls.length,0);
});

test('pre-upgrade records accept a fresh equivalent recipe but cannot authorize a different printer after eviction', async t => {
  const root = await tempDir('legacy-preview-');
  t.after(() => rm(root, {recursive:true,force:true}));
  const shown = join(root,'slices','shown'), a = 'a'.repeat(64), b = 'b'.repeat(64);
  const oldRecipe = 'c'.repeat(64), newRecipe = 'd'.repeat(64);
  await mkdir(shown,{recursive:true});
  for (const hash of [a,b]) await writeFile(join(shown,hash + '.' + oldRecipe + '.json'),JSON.stringify({shape:{recipe:oldRecipe}}));
  await bindPreview(root,a,'printer-a',oldRecipe);
  assert.equal(await previewIdentifiesPrinter(root,a,'printer-a'),true);
  await rm(shown,{recursive:true});
  await bindPreview(root,b,'printer-b',newRecipe);
  assert.equal(await previewIdentifiesPrinter(root,b,'printer-b'),false);
  await bindPreview(root,a,'printer-b',newRecipe);
  assert.equal(await previewIdentifiesPrinter(root,a,'printer-b'),false);
  assert.equal(await previewIdentifiesPrinter(root,a,'printer-a'),false);
});

test('a stale defaults form cannot reassign a tray to the new default, and a deliberate new choice can', async t => {
  const {service, object, catalog} = await fixture(t);
  const colour = {amsSlot:3}, id = object.id;
  await service.setProjectSettings(id,{printDefaults:{colour}});
  catalog.defaultDestinationId = 'second';
  const settings = {printDefaults:{colour,copies:2}};
  await assert.rejects(service.setProjectSettings(id,{...settings,expectedDestinationId:'current'}),/printer changed/i);
  await service.setProjectSettings(id,settings);
  assert.deepEqual((await service.get(id)).preferences.printDefaults,{copies:2});
  catalog.defaultDestinationId = 'current';
  assert.deepEqual((await service.get(id)).preferences.printDefaults,settings.printDefaults);
  catalog.defaultDestinationId = 'second';
  const stale = await service.setProjectSettings(id,{...settings,expectedDestinationId:'second'});
  assert.deepEqual(stale.preferences.printDefaults,{copies:2});
  assert.deepEqual((await service.get(id)).preferences.printDefaults,{copies:2});
  await service.setProjectSettings(id,{...settings,expectedDestinationId:'second',changeColour:true});
  assert.deepEqual((await service.get(id)).preferences.printDefaults,settings.printDefaults);
});

test('a cold status-only printer cannot become the default while its metadata is loading', async t => {
  const seen = [];
  const printers = {...fixedPrinter(), capabilities:()=>undefined, capabilitiesForPrint:async id=>{
    seen.push(id); return {statusOnly:true,contract:'counterpart/1'};
  }};
  const {service,catalog} = await fixture(t,{printers});
  catalog.setDefault = async () => assert.fail('a monitor cannot become the default printer');
  await assert.rejects(service.setDefaultPrinter('second'), /status|monitor|print/i);
  assert.deepEqual(seen,['second']);
});

test('generic confirmation controls cannot approve a project after the default changes', async t => {
  const {service,object,catalog,routes,answers} = await fixture(t);
  const printHandoff = routes.get('current');
  const dispatch = createControlDispatcher({auth:{},companionVersion:'test',objects:service,printHandoff});
  await service.print(object.id);
  await until(async () => (await service.get(object.id)).printConfirmation);
  const {id} = (await service.get(object.id)).printConfirmation;
  catalog.defaultDestinationId = 'second';
  const answer = {action:'accept',content:{confirmed:true}};
  assert.deepEqual(await dispatch('confirmations.list',{}),{items:[]});
  await assert.rejects(dispatch('confirmations.answer',{id,answer}),{code:'not-found'});
  await assert.rejects(service.answerPrintConfirmation(object.id,id,answer), /printer.*changed/i);
  await service.settled(object.id);
  assert.equal(answers[0].answer.action,'decline');
});

test('a full pre-upgrade preview folder needs a printer ID for a hash already evicted before migration', async t => {
  const {service,object,store,catalog,calls} = await fixture(t);
  const shown = join(store.dir(object.id),'slices','shown');
  await mkdir(shown,{recursive:true});
  for (let i=0;i<8;i++) {
    const recipe = String(i).repeat(64);
    await writeFile(join(shown,recipe + '.' + recipe + '.json'),JSON.stringify({shape:{recipe}}));
  }
  catalog.defaultDestinationId = 'second';
  const preview = await service.estimate(object.id);
  await assert.rejects(service.print(object.id,{sliceSha256:preview.sliceSha256}), /identify the printer/);
  assert.deepEqual(calls,[]);
  await service.print(object.id,{sliceSha256:preview.sliceSha256,expectedDestinationId:preview.destinationId});
  await until(async () => (await service.get(object.id)).printConfirmation);
  const {id} = (await service.get(object.id)).printConfirmation;
  await service.answerPrintConfirmation(object.id,id,{action:'decline'});
  await service.settled(object.id);
  assert.equal(calls[0].destination,'second');
});

test('a placeholder cannot transfer a pre-upgrade tray to the next printer, and an alias can still edit copies', async t => {
  const {service,object,store,catalog} = await fixture(t);
  catalog.placeholder = true;
  await store.update(object.id,o=>({...o,preferences:{printDefaults:{quality:'fine',colour:{amsSlot:4}}}}));
  catalog.defaultDestinationId = 'second';
  assert.deepEqual((await service.get(object.id)).preferences.printDefaults,{quality:'fine'});
  const original = catalog.canonical;
  catalog.canonical = id => id === 'old-profile' ? 'second' : original(id);
  await store.update(object.id,o=>({...o,printerDestinationId:'old-profile'}));
  const answer = await service.setProjectSettings(object.id,{printDefaults:{copies:4},expectedDestinationId:'old-profile'});
  assert.deepEqual(answer.preferences.printDefaults,{copies:4,colour:{amsSlot:4}});
});

test('duplicating a project on a non-bootstrap default keeps its last tray only on that printer', async t => {
  const {service,object,store,catalog} = await fixture(t);
  catalog.defaultDestinationId = 'second';
  const settings = {copies:2,colour:{amsSlot:4}};
  await store.update(object.id,o=>({...o,print:{bundleId:'past',destinationId:'second',settings}}));
  const copy = await service.duplicate(object.id);
  assert.deepEqual((await service.get(copy.id)).preferences.printDefaults,settings);
  catalog.defaultDestinationId = 'current';
  assert.deepEqual((await service.get(copy.id)).preferences.printDefaults,{copies:2});
  catalog.defaultDestinationId = 'second';
  assert.deepEqual((await service.get(copy.id)).preferences.printDefaults,settings);
});

for (const route of ['selectPrinter', 'setProjectSettings']) {
  test('pinning a placeholder catalog default cannot claim its predecessor’s tray via ' + route, async t => {
    const {service,object,store,catalog} = await fixture(t);
    catalog.placeholder = true;
    await store.update(object.id,o=>({...o,preferences:{printDefaults:{quality:'fine',colour:{amsSlot:4}}}}));
    catalog.defaultDestinationId = 'second';
    assert.deepEqual((await service.get(object.id)).preferences.printDefaults,{quality:'fine'});
    const pinned = route === 'selectPrinter' ? await service.selectPrinter(object.id,'second')
      : await service.setProjectSettings(object.id,{printerDestinationId:'second'});
    assert.deepEqual(pinned.preferences.printDefaults,{quality:'fine'});
    assert.deepEqual((await service.get(object.id)).preferences.printDefaults,{quality:'fine'});
  });
}

test('changing printer and copies together cannot select an echoed feed from the old printer', async t => {
  for (const colour of [{amsSlot:2}, {external:true}]) {
    const {service, object, store} = await fixture(t);
    await store.update(object.id, o => ({...o, print:{bundleId:'old', destinationId:'current', settings:{colour}}}));
    const duplicate = await service.duplicate(object.id);
    const patched = await service.duplicate(object.id);
    const change = {printerDestinationId:'second', printDefaults:{copies:2,colour},expectedDestinationId:'second'};
    for (const id of [object.id, duplicate.id]) {
      const updated = await service.setProjectSettings(id,change);
      assert.equal(updated.printerDestinationId,'second');
      assert.deepEqual(updated.preferences.printDefaults,{copies:2});
      assert.deepEqual((await store.get(id)).preferences.printDefaults,{copies:2});
    }
    const deliberate = await service.setProjectSettings(patched.id,{...change,changeColour:true});
    assert.deepEqual(deliberate.preferences.printDefaults,change.printDefaults);
  }
});

test('editing copies preserves the previous print colour only on the printer it used', async t => {
  const {service,object,store,catalog} = await fixture(t);
  catalog.defaultDestinationId = 'second';
  const colour = {amsSlot:4};
  await store.update(object.id,o=>({...o,print:{bundleId:'past',destinationId:'second',settings:{colour}}}));
  const edited = await service.setProjectSettings(object.id,{printDefaults:{copies:3,colour},expectedDestinationId:'second'});
  assert.deepEqual(edited.preferences.printDefaults,{copies:3,colour});
  catalog.defaultDestinationId = 'current';
  assert.deepEqual((await service.get(object.id)).preferences.printDefaults,{copies:3});
});

test('objects.create, POST /v1/objects, and objects.makeFromScan persist target destinationId and route turn-1 touchup to its MCP', async t => {
  const seenHandoffs = [];
  const {service, store, catalog} = await fixture(t, {
    runTouchup: async input => {
      seenHandoffs.push({backend: input.handoff.backend, command: input.handoff.process.command, selection: input.handoff.selection});
      const dir = await tempDir('touchup-dest-');
      t.after(() => rm(dir, {recursive: true, force: true}));
      await writeFile(join(dir, 'part.stl'), STL);
      return {status: 'done', model: join(dir, 'part.stl'), renders: [], summary: 'Designed.', checkpoints: [], stats: {seconds: 1, toolCalls: 1}, passDir: dir};
    },
  });
  const dispatch = createControlDispatcher({auth: {}, companionVersion: 'test', objects: service});
  const routes = createObjectRoutes(service);
  const server = createServer(async (request, response) => {
    try { await routes.handle(request, response, async () => {}, name => request.headers[name]); }
    catch (error) { response.statusCode = 500; response.end(JSON.stringify({error: {code: String(error.message)}})); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { routes.close(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = async (path, body) => {
    const res = await fetch(base + path, {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify(body)});
    return {status: res.status, json: await res.json()};
  };

  // Control socket objects.create with destinationId.
  const viaControl = (await dispatch('objects.create', {instructions: 'A bracket for the second printer', kind: 'fit', destinationId: 'second'})).object;
  assert.equal(viaControl.printerDestinationId, 'second');
  assert.equal((await store.get(viaControl.id)).printerDestinationId, 'second');
  await service.start(viaControl.id);
  await service.settled(viaControl.id);
  assert.deepEqual(seenHandoffs.at(-1), {backend: 'mcp-3d-printer-server', command: '/absolute/other-mcp', selection: {host: 'second.local'}});

  // HTTP POST /v1/objects with destinationId (also resolves catalog aliases).
  const originalCanonical = catalog.canonical;
  catalog.canonical = id => id === 'second-alias' ? 'second' : originalCanonical(id);
  const viaHttp = await post('/v1/objects', {instructions: 'A mount via HTTP', kind: 'fit', destinationId: 'second-alias'});
  assert.equal(viaHttp.status, 201);
  assert.equal(viaHttp.json.object.printerDestinationId, 'second');

  // Unknown destinationId is rejected across service, control, and HTTP.
  await assert.rejects(service.create('Bad target', 'fit', undefined, undefined, 'no-such-printer'), {name: 'InvalidStateError', message: 'Unknown printer.'});
  await assert.rejects(dispatch('objects.create', {instructions: 'Bad target', destinationId: 'no-such-printer'}), {code: 'conflict', message: 'Unknown printer.'});
  const badHttp = await post('/v1/objects', {instructions: 'Bad target', destinationId: 'no-such-printer'});
  assert.equal(badHttp.status, 409);
  assert.equal(badHttp.json.error.message, 'Unknown printer.');

  // Seed a scan on a project targeted to 'current', then makeFromScan targeting 'second'.
  const scanned = await service.create('Copy this object', 'copy', undefined, undefined, 'current');
  await mkdir(join(store.dir(scanned.id), 'scan'), {recursive: true});
  await writeFile(join(store.dir(scanned.id), 'scan', 'scan.usdz'), 'scan-bytes');
  await store.update(scanned.id, o => ({...o, state: 'ready', scan: 'scan.usdz', scanSource: 'mac'}));

  const madeControl = (await dispatch('objects.makeFromScan', {id: scanned.id, kind: 'fit', instructions: 'A sleeve for it', destinationId: 'second'})).object;
  assert.equal(madeControl.printerDestinationId, 'second');
  await until(async () => (await store.get(madeControl.id)).state === 'ready');
  assert.deepEqual(seenHandoffs.at(-1), {backend: 'mcp-3d-printer-server', command: '/absolute/other-mcp', selection: {host: 'second.local'}});

  const madeHttp = await post(`/v1/objects/${scanned.id}/make-from-scan`, {kind: 'copy', instructions: 'Clean up the base', destinationId: 'second'});
  assert.equal(madeHttp.status, 201);
  assert.equal(madeHttp.json.object.printerDestinationId, 'second');
  await until(async () => (await store.get(madeHttp.json.object.id)).state === 'ready');
  assert.deepEqual(seenHandoffs.at(-1), {backend: 'mcp-3d-printer-server', command: '/absolute/other-mcp', selection: {host: 'second.local'}});

  await assert.rejects(dispatch('objects.makeFromScan', {id: scanned.id, kind: 'copy', destinationId: 'no-such-printer'}), {code: 'conflict', message: 'Unknown printer.'});
  const badScanHttp = await post(`/v1/objects/${scanned.id}/make-from-scan`, {kind: 'copy', destinationId: 'no-such-printer'});
  assert.equal(badScanHttp.status, 409);
  assert.equal(badScanHttp.json.error.message, 'Unknown printer.');

  // Placeholder catalog rejects placeholder 'current', while still accepting real coexisting printers in destinations.
  catalog.placeholder = true;
  const savedDestinations = catalog.destinations;
  catalog.destinations = [savedDestinations.find(d => d.id === 'second')];
  await assert.rejects(service.create('Placeholder target', 'fit', undefined, undefined, 'current'), {name: 'InvalidStateError', message: 'Unknown printer.'});
  await assert.rejects(service.makeFromScan(scanned.id, {kind: 'copy', instructions: 'Clean', destinationId: 'current'}), {name: 'InvalidStateError', message: 'Unknown printer.'});
  const realAlongsidePlaceholder = await service.create('Real printer alongside placeholder', 'fit', undefined, undefined, 'second');
  assert.equal(realAlongsidePlaceholder.printerDestinationId, 'second');
  // Placeholder-only catalog with no real printers rejects 'current' even if listed in a synthetic catalog.
  catalog.destinations = [savedDestinations.find(d => d.id === 'current')];
  await assert.rejects(service.create('Placeholder-only current', 'fit', undefined, undefined, 'current'), {name: 'InvalidStateError', message: 'Unknown printer.'});
  catalog.placeholder = false;
  catalog.destinations = [];
  await assert.rejects(service.create('Unlisted target', 'fit', undefined, undefined, 'current'), {name: 'InvalidStateError', message: 'Unknown printer.'});
  catalog.destinations = savedDestinations;

  // Control status.get advertises targetPrinterOnCreate alongside printerChoices.
  const dispatchNoSetup = createControlDispatcher({auth: {transport: 'lan', listDevices: async () => []}, companionVersion: 'test', objects: service});
  const dispatchWithSetup = createControlDispatcher({auth: {transport: 'lan', listDevices: async () => []}, companionVersion: 'test', objects: service, printerSetup: {}});
  assert.equal((await dispatchNoSetup('status.get', {})).capabilities.targetPrinterOnCreate, false);
  assert.equal((await dispatchWithSetup('status.get', {})).capabilities.targetPrinterOnCreate, true);
});

test('single-material filamentMenu surfaces material-not-loaded as notice without suggesting an incompatible spool', async t => {
  const printers = {
    ...fixedPrinter(),
    nameOf: () => undefined,
    capabilities: () => ({contract: 'counterpart/1', filaments: 'ams'}),
    list: () => ({defaultDestinationId: 'current', destinations: []}),
  };
  const {service, store, object, routes} = await fixture(t, {printers});
  const plaPetgTrays = [
    {slot: 0, label: 'A1', feed: 'ams', colour: '#FFFFFF', material: 'PLA', name: 'White PLA Basic', filamentId: 'GFA00', profile: '/profiles/pla.json', sliceable: true},
    {slot: 1, label: 'A2', feed: 'ams', colour: '#1188CC', material: 'PETG', name: 'Blue PETG HF', filamentId: 'GFG02', profile: '/profiles/petg.json', sliceable: true},
  ];
  let activeTrays = plaPetgTrays;
  routes.get('current').runner.proposeFilaments = async input => proposeSingleSpool({...input, trays: activeTrays, currentSlot: 0}, 'counterpart/1');

  await store.update(object.id, o => ({...o, current: {...o.current, material: 'tpu 90a'}}));

  // Only PLA/PETG loaded while design requires tpu 90a: returns selectable trays, NO suggested tray, and notice set.
  const missing = await service.filamentMenu(object.id);
  FilamentMenuSchema.parse(missing);
  assert.equal(missing.filaments.length, 2);
  assert.equal(missing.filaments.some(f => f.suggested), false);
  assert.equal(missing.problem, undefined);
  assert.match(missing.notice ?? '', /tpu 90a/i);

  // Once a matching TPU 90A spool is loaded, notice is absent and that spool is suggested.
  activeTrays = [
    ...plaPetgTrays,
    {slot: 2, label: 'External', feed: 'external', colour: '#111111', material: 'TPU 90A', name: 'Black TPU 90A', filamentId: 'GFU01', profile: '/profiles/tpu90a.json', sliceable: true},
  ];
  const matched = await service.filamentMenu(object.id);
  FilamentMenuSchema.parse(matched);
  assert.equal(matched.notice, undefined);
  assert.equal(matched.problem, undefined);
  assert.equal(matched.filaments.find(f => f.suggested)?.slot, 2);
});

test('Material Lab persists scoped readings, handles different loads and never sends a job', async t => {
  const {CompanionSettingsStore}=await import('../dist/settings.js');
  const {createHash}=await import('node:crypto');
  const file=join(await tempDir('scoped-materials-'),'settings.json');
  const settings=new CompanionSettingsStore(file);
  const inputs=[];
  const {service,routes,calls,catalog}=await fixture(t,{settings,runTouchup:async i=>{
    inputs.push(i);
    throw new Error('stop before the design worker');
  }});
  const dispatch=createControlDispatcher({auth:{},companionVersion:'test',objects:service});
  const lab=(action,p={})=>dispatch('filaments.lab',{action,destinationId:'second',...p});
  const brand={vendor:'Brand',material:'PA612-CF',name:'CF15',colour:'#111111',source:'manual',basePreset:'Generic PA-CF',settings:{nozzleTemp:270}};
  const [spool]=(await dispatch('filaments.save',brand)).spools;
  await dispatch('filaments.save',{material:'PCTG',colour:'#123456'});
  let serial='second-device';
  catalog.choiceKey=id=>id==='second'?serial:id;
  catalog.destinations[1].name='Design lab 👩‍🔬';
  const runner=routes.get('second').runner;
  const test={title:'Test bend',id:'bend',model:'reference.stl',instrument:'Scale',instructions:'Weigh and measure.',columns:['g','mm'],minRows:2,paired:false,precision:false};
  const model={name:test.model,sha256:createHash('sha256').update(STL).digest('hex'),base64:STL.toString('base64')};
  const process={wallLoops:2,sparseInfillDensity:'100%',enableSupport:false};
  const schema='cad-materials/1';
  runner.materialLab=async v=>{
    if(v.action==='catalog')return {schema,status:'lab',tests:[test,{...test,id:'pair',paired:true}],estimates:v.spools.map(x=>'Estimate '+x.material)};
    if(v.action==='model')return {schema,status:'specimen',model,process};
    const load=v.readings.split(' ')[0];
    return {schema,status:'observation',observation:{test:v.test,count:2,summary:'At '+load+' g',regime:load+' g',limits:'Test only'}};
  };
  const initial=await lab('list');
  assert.equal(initial.enabled,false);
  assert.equal(initial.spools.length,2);
  assert.deepEqual(initial.tools,[]);
  const tool={printerToken:initial.printerToken,availability:'spare',diameterMm:0.6,label:'Hardened high flow'};
  const added=await lab('addTool',tool);
  assert.equal(added.enabled,false);
  assert.equal(added.tools.length,1);
  assert.equal((await lab('addTool',tool)).tools.length,1);
  assert.equal((await lab('list',{destinationId:catalog.destinations[0].id})).tools.length,0);
  assert.doesNotMatch(JSON.stringify(initial),/private-|second\.local/);
  const token=initial.spools.find(s=>s.label.includes('CF15')).token;
  const partnerToken=initial.spools.find(s=>s.token!==token).token;
  const command={test:'bend',token};
  await assert.rejects(lab('project',command),{code:'conflict'});
  await lab('enable',{enabled:true});
  await assert.rejects(lab('project',{...command,token:partnerToken,partnerToken}),{code:'conflict'});
  await assert.rejects(lab('project',{...command,source:'spoof'}),{code:'invalid-request'});
  const receipt=await lab('project',command);
  const project=await service.get(receipt.projectId);
  assert.equal(project.state,'ready');
  assert.equal(project.printerDestinationId,'second');
  assert.deepEqual(project.specimen,{sha256:model.sha256,process,binding:{printerToken:initial.printerToken,...command}});
  assert.equal(receipt.specimens[0].projectId,project.id);
  let slice;
  const estimate=runner.estimate.bind(runner);
  runner.estimate=async input=>{slice=input.slicer;return estimate(input);};
  await service.estimate(project.id);
  assert.equal(slice.sparseInfillDensity,'100%');
  assert.equal(slice.wallLoops,2);
  assert.equal(slice.enableSupport,false);
  await assert.rejects(service.estimate(project.id,{strength:'max'}),/Standard/);
  assert.equal(calls.length,0);
  const saved={...command,source:'scale 0.001 g',conditions:'Lot A\nflat 23 C',readings:'20 0.4\n20 0.41'};
  const entry=await lab('record',saved);
  const recordId=entry.records[0].id;
  assert.equal(entry.records[0].conditions,'Lot A flat 23 C');
  assert.equal(entry.records[0].active,true);
  assert.equal((await new CompanionSettingsStore(file).lab()).records[0].id,recordId);
  await lab('record',{...saved,readings:'10 0.2\n10 0.205'});
  await lab('record',{...saved,test:'pair',partnerToken});
  await lab('record',saved);
  const before=await service.create('Make an adjustable stop','fit');
  await service.selectPrinter(before.id,'second');
  await service.start(before.id);
  await service.settled(before.id);
  const now=async()=>(await inputs[0].readSpares()).find(s=>s.name==='CF15');
  const selected=await now();
  assert.deepEqual(selected.observations.map(v=>v.summary),['At 20 g','At 20 g','At 10 g']);
  assert.ok(selected.observations.some(v=>v.partner?.includes('PCTG')));
  assert.equal(selected.basePreset,'Generic PA-CF');
  // A timestamp may contain .41 in its milliseconds. Check for the actual
  // decimal value while allowing the provenance clock to vary.
  assert.doesNotMatch(JSON.stringify(selected),/readings|private-|(?:^|[^\d])0\.41(?!\d)|token|second-device/);
  assert.deepEqual(await inputs[0].readTools(),[{availability:'spare',diameterMm:0.6,label:tool.label}]);
  serial='new-device';
  assert.deepEqual(await inputs[0].readTools(),[]);
  await assert.rejects(lab('addTool',tool),{code:'conflict'});
  assert.equal((await now()).observations,undefined);
  await assert.rejects(lab('record',saved),{code:'conflict'});
  serial='second-device';
  await lab('enable',{enabled:false});
  assert.equal((await inputs[0].readTools()).length,1);
  await lab('removeTool',{id:added.tools[0].id,printerToken:tool.printerToken});
  assert.deepEqual(await inputs[0].readTools(),[]);
  assert.equal((await now()).observations,undefined);
  assert.equal((await lab('list')).records.length,4);
  await lab('enable',{enabled:true});
  await dispatch('filaments.save',{...spool,colour:'#123456',settings:{...spool.settings,costPerKg:32}});
  assert.equal((await now()).observations.length,3);
  await dispatch('filaments.save',{...spool,settings:{...spool.settings,nozzleTemp:280}});
  assert.equal((await now()).observations,undefined);
  await assert.rejects(lab('record',saved),{code:'conflict'});
  await lab('remove',{id:recordId});
  assert.equal((await settings.lab()).records.length,3);
  model.sha256='0'.repeat(64);
  await assert.rejects(lab('project',{test:'bend',token:partnerToken}),{code:'conflict'});
  assert.equal(calls.length,0);
});

for (const [backend,entry] of [['bambu-printer-mcp',process.env.PRINTER_HANDOFF_BAMBU_ENTRY],
    ['mcp-3d-printer-server',process.env.PRINTER_HANDOFF_MCP_3D_ENTRY]]) {
  test('Material Lab through the real printer MCP and saved project: '+backend,
    {skip:entry?false:'Set the corresponding PRINTER_HANDOFF entry to the built MCP',timeout:90_000},async t=>{
    const {PrinterHandoffRunner,PrinterSession}=await import('@scan-to-make/printer-handoff');
    const {CompanionSettingsStore}=await import('../dist/settings.js');
    const home=await tempDir('lab-real-mcp-');
    const {PrinterMcpClient}=await import('@scan-to-make/printer-handoff');
    const {readFile,stat}=await import('node:fs/promises');
    const work=[];
    // Only the model's response is scripted. The companion, worker scope, actual
    // tool calls, calculation log, follow-up and spool selection cross stdio.
    const modelAccess={projectWorker:()=>async(inv,limits)=>{
      const printer=inv.mcpConfig.mcpServers.printer;
      assert.equal(printer.env.COUNTERPART_DESIGN_PASS,'question');
      assert.equal(limits.maxToolCalls,undefined);
      const input=JSON.parse(inv.args.at(-1));
      const state=JSON.parse(await readFile(printer.env.COUNTERPART_PASS_STOCK,'utf8'));
      assert.equal(state.sparesOnHand[0].material,'PCTG');
      assert.equal(input.selectedLibrarySpool.material,'PCTG');
      assert.equal(state.sparesOnHand[0].observations,undefined);
      work.push({cwd:inv.cwd,input});
      const worker=new PrinterMcpClient({backend,process:printer});
      try{
        const {tools}=await worker.connect();
        assert.deepEqual(tools.map(t=>t.name).sort(),['cad_materials','design_guidance']);
        const result=await worker.callTool('cad_materials',{estimate:{grade:'PCTG',axis:'xy'}});
        assert.equal(result.structuredContent.polymer,'PCTG');
        if(input.history){
          // The tool can find the material yet have no readings that far
          // out. The model response below intentionally omits that limit.
          const hold=await worker.callTool('cad_materials',{service:{kind:'creep',grade:'PCTG',days:365}});
          assert.equal(hold.structuredContent.status,'printed_evidence');
        }
      } finally {await worker.close()}
      return {exitCode:0,publicText:v=>v,resultEvent:{structured_output:{
        answer:'See the family estimate.',assumptions:'Indoor use.',
        followUp:input.history?'':input.reply?'Which service?':'Which matters more?',
        choices:input.history?[]:input.reply?['Indoor','Outdoor']:['Strength','Clarity'],
      }}};
    }};
    const {service,routes,calls}=await fixture(t,{modelAccess,settings:new CompanionSettingsStore(join(home,'settings.json'))});
    const destinationId=backend==='bambu-printer-mcp'?'current':'second';
    const config={backend,process:{command:process.execPath,args:[entry],cwd:home,env:{
      PATH:process.env.PATH,HOME:home,MCP_TRANSPORT:'stdio',TEMP_DIR:home,CAD_DATA_DIR:join(home,'no-cad'),
      BAMBU_PRINTER_HOST:'127.0.0.1',PRINTER_HOST:'127.0.0.1'}}};
    const session=new PrinterSession(destinationId,config);
    t.after(()=>session.close());
    const call=session.call.bind(session);
    session.call=async(name,...args)=>{
      assert.ok(['cad_materials','list_3mf_plates','counterpart_part_meshes'].includes(name),'unexpected tool '+name);
      return call(name,...args);
    };
    const runner=new PrinterHandoffRunner(config,{session});
    routes.get(destinationId).runner=runner;
    const dispatch=createControlDispatcher({auth:{},companionVersion:'test',objects:service});
    const lab=(action,p={})=>dispatch('filaments.lab',{action,destinationId,...p});
    await dispatch('filaments.save',{material:'ASA',name:'Bambu ASA',vendor:'Bambu Lab',source:'preset',colour:'#000000'});
    await dispatch('filaments.save',{material:'PCTG',name:'Natural',colour:'#123456'});
    const unopened=await lab('list');
    const ask={token:unopened.spools.find(s=>s.label.includes('Natural')).token,printerToken:unopened.printerToken,
      question:'Which finish could work for this spool?'};
    const question=await lab('ask',ask);
    assert.equal(question.enabled,false);
    assert.equal(question.answer.calculations.length,1);
    assert.equal(JSON.parse(question.answer.calculations[0].detail).input.estimate.grade,'PCTG');
    assert.deepEqual(question.answer.choices,['Strength','Clarity']);
    const answer=await lab('ask',{...ask,followUp:question.answer.followUp,reply:'Consistent color'});
    assert.equal(answer.answer.followUp,'Which service?');
    assert.equal(work[1].input.reply,'Consistent color');
    assert.deepEqual(answer.answer.history,[{followUp:question.answer.followUp,reply:'Consistent color'}]);
    const end=await lab('ask',{...ask,history:answer.answer.history,followUp:answer.answer.followUp,reply:'Indoor'});
    assert.equal(end.answer.followUp,'');
    assert.equal(work[2].input.history[0].reply,'Consistent color');
    assert.equal(work[2].input.reply,'Indoor');
    assert.equal(end.answer.calculations.length,2);
    const hold=JSON.parse(end.answer.calculations[1].detail);
    assert.equal(hold.input.service.days,365);
    assert.ok(hold.limits.some(limit=>end.answer.assumptions.includes(limit)));
    assert.match(end.answer.assumptions,/hold extends beyond the recorded creep measurements/i);
    assert.match(end.answer.assumptions,/Indoor use/);
    await assert.rejects(lab('ask',{...ask,history:answer.answer.history}));
    for (const item of work) await assert.rejects(stat(item.cwd),{code:'ENOENT'});
    await assert.rejects(lab('ask',{...ask,printerToken:'0'.repeat(64)}));
    assert.equal(work.length,3);
    const view=await lab('enable',{enabled:true});
    assert.deepEqual(view.tests.map(t=>t.id).sort(),[
      'bend','creep','density','dimensions','engineering','flex','force','gauge','relaxation','section',
      'shore_a','shore_d','slide','tension','tilt',
    ],view.notice);
    const primary=view.spools.find(s=>s.label.includes('Bambu'));
    assert.match(primary.estimate,/MPa/);
    const token=primary.token, partnerToken=view.spools.find(s=>s.token!==token).token;
    const seen=new Set();
    for(const test of view.tests) {
      // Tests sharing geometry can still request different toolpath settings.
      seen.add(test.model);
      const result=await lab('project',{token,test:test.id,...(test.paired?{partnerToken}:{})});
      const project=await service.get(result.projectId);
      assert.equal(project.state,'ready');
      assert.equal(project.files.receipts[0].name,test.model);
      if (test.paired) {
        await until(async()=>!!(await service.get(project.id)).partsChecked);
        assert.equal((await service.get(project.id)).partsChecked.outcome,'parts');
      }
      assert.equal(project.specimen.binding.test,test.id);
      assert.equal(project.specimen.process.sparseInfillDensity,['density','section'].includes(test.id)?undefined:'100%');
      assert.equal(project.specimen.process.enableSupport,false);
      const duplicate = await service.duplicate(project.id);
      assert.deepEqual(duplicate.specimen, project.specimen);
      assert.equal(duplicate.files.receipts[0].sha256, duplicate.specimen.sha256);
    }
    assert.equal(seen.size,7);
    const measure={token,test:'bend',source:'scale',conditions:'XY flat 23 C',readings:'10 0.22\n10 0.23'};
    const result=await lab('record',measure);
    assert.match(result.records[0].summary,/N\/mm/);
    await assert.rejects(lab('record',{...measure,readings:'5 1\n10 1'}),/load/);
    assert.equal(result.records[0].reusable,false);
    assert.equal(result.records[0].active,false);
    const project = await lab('project',{token,test:'bend'});
    const setup={nozzleMm:'.4',layerMm:'0.20',axis:'X',ambientC:'23',process:'Standard dry',
      widthMm:'12',thicknessMm:'1.6',walls:'2',infillPct:'100',dwellS:'3'};
    const bound={...measure,projectId:project.projectId,setup};
    assert.ok(project.specimens.find(s=>s.projectId===project.projectId)?.setup?.axis);
    const reading=(await lab('record',bound)).records[0];
    assert.equal(reading.active,true);
    assert.equal(reading.reusable,true);
    assert.equal(reading.projectId,project.projectId);
    assert.equal(reading.setup.layerMm,'0.2');
    assert.equal(reading.metrics[2].unit,'MPa');
    assert.match(reading.geometry,/70 × 12 × 1\.6 mm/);
    await assert.rejects(lab('record',{...bound,conditions:'.'}));
    await assert.rejects(lab('record',{...bound,token:partnerToken}),/no longer matches/);
    const logged=await lab('record',{...measure,test:'creep',readings:'0 1 3\n2 1.1 3\n20 1.3 3'});
    assert.deepEqual(logged.records[0].trace,[[0,1],[2,1.1],[20,1.3]]);
    assert.equal(logged.records[0].referenceInput,3);
    const updated=await lab('renew',{token,printerToken:view.printerToken});
    assert.equal(updated.spools.some(s=>s.token===token),false);
    assert.equal(updated.specimens.some(s=>s.projectId===project.projectId),false);
    assert.equal(updated.records.find(s=>s.id===reading.id).active,false);
    await assert.rejects(lab('record',bound),/spool selection/);

    assert.equal(calls.length,0);
  });
}
