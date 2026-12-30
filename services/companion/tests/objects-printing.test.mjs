import {createRequire} from 'node:module';
import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {mkdir, readdir, readFile, rm, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {createServer} from 'node:http';
import {HandoffBundleStore, InMemoryElicitationRelay, PrinterMcpError, PrinterSession} from '@scan-to-make/printer-handoff';
import {ObjectStore} from '../dist/objects/store.js';
import {ObjectService, InvalidStateError} from '../dist/objects/service.js';
import {PrinterDirectory} from '../dist/printing/directory.js';
import {CameraFrames} from '../dist/printing/camera.js';
import {CompanionSettingsStore} from '../dist/settings.js';
import {createObjectRoutes, publicObject} from '../dist/objects/http.js';
import {createControlDispatcher} from '../dist/local-control-services.js';
import {showing, showingRunner, shownSlice} from './support/shown-print.mjs';
import {createHash} from 'node:crypto';
import {blockedRow, blockedSpoolProposals, dockSpools} from './support/mcp-filaments.mjs';
import {codePasses, onPlates, platedDesign} from './support/plated-design.mjs';
import {tempDir} from './support/temp.mjs';

const STL = Buffer.from('solid m\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 1 0 0\nvertex 0 1 0\nendloop\nendfacet\nendsolid m\n' + ' '.repeat(40));
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(32, 7)]);
const CONFIRM = {type: 'object', properties: {confirmed: {type: 'boolean'}}, required: ['confirmed']};
const JOB = 'checked-1b2c-sliced';
const tool = (name, properties = {}) => ({name, inputSchema: {type: 'object', properties}});
const flush = async (n = 6) => { for (let i = 0; i < n; i++) await new Promise(resolve => setImmediate(resolve)); };
const until = async check => { for (let i = 0; i < 300; i++) { const value = await check(); if (value) return value; await new Promise(r => setTimeout(r, 5)); } throw new Error('timed out'); };

/**
 * A P1S behind a fake MCP session, a fake print runner, and a monitor clock the
 * test steps by hand: every printer report and every wait is scripted.
 */
async function setup(t, {tools = ['counterpart_printer_info', 'counterpart_print_progress', 'camera_snapshot', 'get_printer_filaments', 'pause_print', 'resume_print', 'cancel_print', 'slice_stl'], sliceArgs = false, copies = false, controlsRoute = false, reports = [], route, backend = 'bambu-printer-mcp', info, slots, controlEnds = false} = {}) {
  const root = await tempDir('objects-printing-');
  let service;
  t.after(async () => { await service?.close(); await rm(root, {recursive: true, force: true, maxRetries: 10, retryDelay: 20}); });
  const calls = [], events = [], runs = [];
  let endControl;
  const queue = [...reports];
  let lastObservedMs = 0;
  const pending = [];
  const clock = {t: Date.now(), now() { return this.t; }, sleep(ms, signal) {
    return new Promise(resolve => { pending.push({ms, resolve}); signal.addEventListener('abort', resolve, {once: true}); });
  }};
  const relay = new InMemoryElicitationRelay({timeoutMs: 5000});
  // Copies come from the MCP's own capabilities.slicing (bambu-printer-mcp 1.1.58+), as the real servers report it.
  // Every capability comes from counterpart_printer_info: this is what bambu-printer-mcp answers for a P1S with an
  // AMS.
  info ??= {contract: 'counterpart/1', server: {name: 'bambu-printer-mcp', version: '1.1.58'}, printer: {kind: 'bambu', host: '192.0.2.1'},
    capabilities: {progress: true, layers: true, camera: 'bambu-tcp', filaments: 'ams', pause: true, resume: true, cancel: true, print3mf: true, gcode: true,
      ...(copies ? {slicing: {supports: true, copies: true, orient: true}} : {})}};
  const catalogTools = [...tools, ...(route ? ['counterpart_print_route'] : []), ...(info && !tools.includes('counterpart_printer_info') ? ['counterpart_printer_info'] : [])].map(name => name === 'slice_stl' && (sliceArgs || copies)
    ? tool(name, {...(sliceArgs ? {quality: {}, strength: {}, layer_height: {}, wall_loops: {}, sparse_infill_density: {}} : {}), ...(copies ? {repetitions: {}} : {})}) : tool(name, controlsRoute && ['cancel_print', 'pause_print', 'resume_print'].includes(name) ? {connection_mode: {}, connection_type: {}} : {}));
  const factory = () => ({
    catalog: undefined,
    async connect() { this.catalog = {server: {name: 'bambu-printer-mcp', version: '1.1.46'}, tools: catalogTools}; return this.catalog; },
    hasTool(name) { return catalogTools.some(item => item.name === name); },
    getTool(name) { return catalogTools.find(item => item.name === name); },
    async callTool(name, args, options = {}) {
      calls.push({name, args, context: options.elicitationContext, timeoutMs: options.timeoutMs});
      if (name === 'counterpart_print_progress') {
        const next = queue.length > 1 ? queue.shift() : queue[0];
        if (!next) throw Object.assign(new Error('down'), {code: 'tool-failed'});
        const observedMs = Math.max(Date.now(), clock.now(), lastObservedMs + 1);
        lastObservedMs = observedMs;
        const report = {contract: 'counterpart/1', observedAt: new Date(observedMs).toISOString(), ...next};
        return {content: [{type: 'text', text: JSON.stringify(report)}], structuredContent: report};
      }
      if (name === 'camera_snapshot') return {content: [{type: 'text', text: JSON.stringify({format: 'jpeg', base64: JPEG.toString('base64')})}]};
      if (name === 'counterpart_printer_info' && info) return {content: [{type: 'text', text: JSON.stringify(info)}], structuredContent: info};
      if (name === 'get_printer_filaments' && slots) return {content: [{type: 'text', text: JSON.stringify({slots})}]};
      if (name === 'counterpart_print_route') {
        // As both MCPs answer since Nov 3: lan and cloud through FULU, developer straight to a Developer Mode printer.
        if (args?.route) route = args.route === 'cloud' ? {mode: 'bambu_network', type: 'cloud'} : args.route === 'developer' ? {mode: 'lan_mqtt_ftps', type: 'lan'} : {mode: 'bambu_network', type: 'lan'};
        const id = route.mode === 'lan_mqtt_ftps' ? 'developer' : route.mode === 'bambu_network' && route.type === 'cloud' ? 'cloud' : 'lan';
        const options = route.legacy ? undefined : [
          {id: 'lan', label: 'Local network', available: true, controls: 'Printers with authorization control refuse Pause, Resume and Stop sent this way.'},
          {id: 'cloud', label: 'Bambu Cloud', available: true, controls: 'Printers with authorization control refuse Pause, Resume and Stop sent this way.'},
          {id: 'developer', label: 'Local network, Developer Mode', available: true, controls: 'Pause, Resume and Stop go straight to the printer.'}];
        return {content: [{type: 'text', text: JSON.stringify({route: id, mode: route.mode, type: route.type,
          choices: route.legacy ? ['lan', 'cloud'] : ['lan', 'cloud', 'developer'], ...(options ? {options} : {}), savedTo: '/Users/x/bambu-printer-mcp/.env'})}]};
      }
      if (['pause_print', 'resume_print', 'cancel_print'].includes(name)) {
        if (controlEnds) {
          // The call ends (a client timeout) while its question is still open.
          relay.request({method: 'elicitation/create', params: {mode: 'form', message: `Confirm ${name}`, requestedSchema: CONFIRM}}, options.elicitationContext).catch(() => undefined);
          await new Promise(resolve => { endControl = resolve; });
          throw Object.assign(new Error('MCP error -32001: Request timed out'), {code: 'tool-failed'});
        }
        const answer = await relay.request({method: 'elicitation/create', params: {mode: 'form', message: `Confirm ${name}`, requestedSchema: CONFIRM}}, options.elicitationContext);
        if (answer.action !== 'accept') return {isError: true, content: [{type: 'text', text: 'Not confirmed. Nothing was sent.'}]};
        return {content: [{type: 'text', text: '{"status":"success"}'}]};
      }
      return {content: [{type: 'text', text: '{}'}]};
    },
    async close() {},
  });
  const config = {backend, process: {command: '/usr/bin/true'}, selection: {model: 'p1s', material: 'PLA'}};
  let directory;
  const session = new PrinterSession('current', config, {clientFactory: factory, relay, onConnect: catalog => directory?.connected('current', catalog)});
  const catalog = {defaultDestinationId: 'current', destinations: [{id: 'current', name: 'Bambu Lab P1S', backend: 'bambu-printer-mcp', source: 'current', origin: 'printer-handoff'}],
    resolve: id => id === 'current' ? structuredClone(config) : undefined, canonical: id => id === 'current' ? 'current' : undefined};
  directory = new PrinterDirectory(catalog, id => id === 'current' ? session : undefined);
  await session.connect();
  const bundles = new HandoffBundleStore(join(root, 'bundles'));
  const runner = {
    backend: 'bambu-printer-mcp', session,
    filaments: async () => ({trays: [
      {slot: 0, loaded: true, tray_color: '000000FF', tray_type: 'PETG', tray_info_idx: 'GFG00', resolved_profile_path: '/p/petg.json'},
      {slot: 1, loaded: true, tray_color: 'FEC600FF', tray_type: 'PLA', tray_info_idx: 'GFA00', resolved_profile_path: '/p/pla.json'},
      {slot: 254, loaded: true, tray_color: 'FFFFFFFF', tray_type: 'PLA', tray_info_idx: 'GFA00', resolved_profile_path: '/p/ext.json'}]}),
    estimate: async input => { runs.push({estimate: input}); return {estimate: {seconds: 3420, grams: 19.2}, settings: {layers: 183, layerHeightMm: input.slicer?.quality === 'fine' ? 0.12 : 0.2, infillPercent: 15, wallLoops: 2}}; }, // as the MCP's slice reports it
    runBundle: async (store, id, options = {}) => {
      runs.push({id, options, selection: (await store.read(id)).selection});
      for (const phase of ['slicing', 'checking-printer']) await options.onProgress?.({phase});
      await options.beforePrint?.();
      const answer = await relay.request({method: 'elicitation/create', params: {mode: 'form', message: 'Printer: P1S. Plate clear?', requestedSchema: CONFIRM}},
        {bundleId: id});
      if (answer.action !== 'accept') throw new Error('declined');
      await store.setStatus(id, 'printed');
      return {manifest: await store.read(id), result: {dispatch: {jobName: JOB}}};
    },
  };
  showingRunner(runner);
  const services = {store: bundles, relay, runner, selection: config.selection};
  const store = new ObjectStore(join(root, 'objects'));
  // Releases the monitor's next wait; when the monitor has ended there is none, and that's fine.
  const tick = async ms => { if (!await until(() => pending.length > 0).then(() => true, () => false)) return; const entry = pending.shift(); clock.t += ms ?? entry.ms; entry.resolve(); await flush(); };
  const settings = new CompanionSettingsStore(join(root, 'settings.json'));
  await settings.load();
  const deps = {store, handoff: config, printerCatalog: catalog, printers: directory, claudePath: '/unused', runTouchup: async () => { throw new Error('unused'); }, stlInfo: async () => undefined,
    print: {services, destinations: new Map([['current', services]])}, settings, camera: new CameraFrames(),
    events: {emit: async draft => { events.push(draft); }}, monitorClock: clock};
  service = showing(new ObjectService(deps));
  const object = await store.create('A mic mount for the stand');
  await mkdir(join(store.dir(object.id), 'current'));
  await writeFile(join(store.dir(object.id), 'current', 'model.stl'), STL);
  await store.update(object.id, o => ({...o, state: 'ready', current: {model: 'current/model.stl', renders: []}}));
  const approve = async () => {
    const question = await until(async () => (await service.get(object.id)).printConfirmation);
    return service.answerPrintConfirmation(object.id, question.id, {action: 'accept', content: {confirmed: true}});
  };
  return {service, store, object, calls, events, runs, relay, session, directory, queue, tick, clock, approve, deps, settings, root, slots, endControl: () => endControl?.()};
}
// The printer's report as counterpart_print_progress gives it (the MCP maps Bambu's gcode_state, minutes and HMS codes).
const STATES = {IDLE: 'idle', PREPARE: 'preparing', RUNNING: 'printing', PAUSE: 'paused', FINISH: 'finished', FAILED: 'failed'};
const status = (state, progress, {name = JOB, problems = []} = {}) => ({state: STATES[state],
  job: {name, id: '0', progress, ...(['PREPARE', 'RUNNING', 'PAUSE'].includes(state) ? {remainingSec: Math.max(0, 40 - progress) * 60} : {}), layer: progress, totalLayers: 100},
  problems});
/** HMS 0300_0D00_0002_0001 (attr 0x03000D00, code 0x00020001), with no words of its own. */
const HMS = {code: '0300_0D00_0002_0001', severity: 'error', message: 'The printer reported problem 0300_0D00_0002_0001.'};
const reset = f => f.store.update(f.object.id, o => ({...o, state: 'ready', print: undefined}));

test('a design in several colours prints its multi-part 3MF, not a one-spool STL', async t => {
  const f = await setup(t, {reports: [status('RUNNING', 10)]});
  const {zipSync, strToU8} = createRequire(new URL('../../printer-handoff/package.json', import.meta.url))('fflate');
  const parts = Buffer.from(zipSync({'[Content_Types].xml': strToU8('<Types/>'),
    '3D/3dmodel.model': strToU8('<model><resources><object id="1"><mesh/></object><object id="2"><mesh/></object></resources><build><item objectid="1"/><item objectid="2"/></build></model>')}));
  await writeFile(join(f.store.dir(f.object.id), 'current', 'model.3mf'), parts);
  await f.store.update(f.object.id, o => ({...o, kind: 'fit', current: {model: 'current/model.3mf', renders: []}}));
  await f.service.print(f.object.id);
  await f.approve();
  await f.service.settled(f.object.id);
  const manifest = await f.deps.print.services.store.read(f.runs[0].id);
  assert.equal(manifest.sourceModel?.format, '3mf', 'the parts and their filaments reach the printer service');
  assert.equal(manifest.cleanStl, undefined);
});

test('a design pass\'s 3MF whose mesh unpacks past 8 MB prints as its parts (#858)', async t => {
  const f = await setup(t, {reports: [status('RUNNING', 10)]});
  const {zipSync, strToU8} = fflate();
  const vertex = '<vertex x="12.345678" y="23.456789" z="34.567891"/>', mesh = `<mesh><vertices>${vertex.repeat(Math.ceil(9 * 1024 * 1024 / vertex.length))}</vertices></mesh>`;
  const parts = Buffer.from(zipSync({'[Content_Types].xml': strToU8('<Types/>'),
    '3D/3dmodel.model': strToU8(`<model><resources><object id="1">${mesh}</object><object id="2"><mesh/></object></resources><build><item objectid="1"/><item objectid="2"/></build></model>`)}));
  await multipart(f, {bytes: parts, filaments: [{name: 'bar', colour: '#B0855D'}, {name: 'letters and inscription', colour: '#111111'}]});
  await f.service.print(f.object.id);
  await f.approve();
  await f.service.settled(f.object.id);
  const manifest = await f.deps.print.services.store.read(f.runs[0].id);
  assert.equal(manifest.sourceModel?.format, '3mf', 'the pass\'s parts reach the printer service, not a refusal at Print');
  assert.equal(manifest.sourceModel.byteLength, parts.length);
});

const fflate = () => createRequire(new URL('../../printer-handoff/package.json', import.meta.url))('fflate');
const twoPart3mf = (projectSettings) => {
  const {zipSync, strToU8} = fflate();
  return Buffer.from(zipSync({'[Content_Types].xml': strToU8('<Types/>'),
    '3D/3dmodel.model': strToU8('<model><resources><object id="1"><mesh/></object></resources><build><item objectid="1"/></build></model>'),
    'Metadata/model_settings.config': strToU8('<config><object id="3"><metadata key="name" value="Pick"/><metadata key="extruder" value="1"/>'
      + '<part id="1" subtype="normal_part"><metadata key="name" value="body"/><metadata key="extruder" value="1"/></part>'
      + '<part id="2" subtype="normal_part"><metadata key="name" value="letters"/><metadata key="extruder" value="2"/></part></object></config>'),
    ...(projectSettings ? {'Metadata/project_settings.config': strToU8(JSON.stringify(projectSettings))} : {})}));
};
async function multipart(f, {bytes, filaments, kind = 'fit', publishedSelection} = {}) {
  await writeFile(join(f.store.dir(f.object.id), 'current', 'model.3mf'), bytes);
  await f.store.update(f.object.id, o => ({...o, kind, ...(publishedSelection ? {publishedSelection} : {}),
    current: {model: 'current/model.3mf', renders: [], ...(filaments ? {filaments} : {})}}));
}

test('a multi-colour design prints each part from the nearest loaded spool', async t => {
  const f = await setup(t, {reports: [status('RUNNING', 10)]});
  await multipart(f, {bytes: twoPart3mf(), filaments: [{name: 'body', colour: '#111111'}, {name: 'letters', colour: '#FFD200'}]});
  const mapping = await f.service.colourMapping(f.object.id);
  assert.deepEqual(mapping.filaments.map(x => [x.index, x.name, x.colour, x.slot]), [[1, 'body', '#111111', 0], [2, 'letters', '#FFD200', 1]]);
  assert.equal(mapping.trays.length, 3);
  assert.ok(mapping.trays.every(tray => !('profile' in tray)), 'trays reach the sheet without slicer paths');
  await f.service.print(f.object.id);
  await f.approve();
  await f.service.settled(f.object.id);
  assert.deepEqual(f.runs[0].selection.amsMapping, [0, 1], 'black body on the black spool, yellow letters on the yellow one');
  assert.equal(f.runs[0].selection.useAms, true);
  assert.equal(f.runs[0].selection.autoMatchAms, false);
  assert.equal(f.runs[0].selection.amsSlots, undefined);
  assert.equal(f.runs[0].options.slicer.loadFilaments, '/p/petg.json;/p/pla.json');
  assert.equal(f.runs[0].options.slicer.filamentColours, '#000000;#FEC600');
});

test('the sheet shows the MCP’s proposal in its words: a white part with no white on the AMS says where white is (caliper card, Nov 4)', async t => {
  const f = await setup(t, {reports: [status('RUNNING', 10)]});
  await multipart(f, {bytes: twoPart3mf(), filaments: [{name: 'body', colour: '#000000', material: 'PLA'}, {name: 'letters', colour: '#FFFFFF', material: 'PLA'}]});
  const mapping = await f.service.colourMapping(f.object.id);
  assert.deepEqual(mapping.filaments.map(x => [x.name, x.slot, x.verdict]), [['body', 0, 'same-colour'], ['letters', 1, 'closest']]);
  assert.equal(mapping.filaments[1].note, '#FFFFFF is loaded on External, but one print feeds from one source. Closest here: A2 PLA.',
    'never a quiet yellow: the MCP says white is on the external spool');
  assert.deepEqual(mapping.trays.map(tray => [tray.slot, tray.label, tray.feed]), [[0, 'A1', 'ams'], [1, 'A2', 'ams'], [254, 'External', 'external']],
    'each tray carries the MCP\'s feed, so the sheet can say when two choices can\'t print together (Codex, PR #341)');
  // The person's override goes to the MCP, which checks it against what is loaded now.
  const calls = [];
  const proposed = f.deps.print.services.runner.proposeFilaments;
  f.deps.print.services.runner.proposeFilaments = async function (input) { calls.push(input); return proposed.call(this, input); };
  const external = mapping.trays.find(tray => tray.slot === 254);
  await f.service.estimate(f.object.id, {filaments: [external, external], filamentsModelVersion: mapping.modelVersion});
  assert.deepEqual(calls.at(-1).chosen, [{index: 1, slot: 254, colour: '#FFFFFF', material: 'PLA', filamentId: 'GFA00'}, {index: 2, slot: 254, colour: '#FFFFFF', material: 'PLA', filamentId: 'GFA00'}]);
  assert.equal(f.runs.at(-1).estimate.slicer.loadFilaments, '/p/ext.json;/p/ext.json');
});

test('an MCP without the spool proposal asks for its update; its refusals reach the person in its words', async t => {
  const f = await setup(t, {reports: [status('RUNNING', 10)]});
  await multipart(f, {bytes: twoPart3mf(), filaments: [{colour: '#111111'}, {colour: '#FFD200'}]});
  const {modelVersion, trays} = await f.service.colourMapping(f.object.id);
  const runner = f.deps.print.services.runner;
  runner.proposeFilaments = async () => { throw new PrinterMcpError('filament-proposal-unavailable'); };
  await assert.rejects(f.service.colourMapping(f.object.id), /Update bambu-printer-mcp in Settings → Printers so Counterpart can match each colour/);
  delete runner.proposeFilaments;
  await assert.rejects(f.service.colourMapping(f.object.id), /Update bambu-printer-mcp in Settings → Printers/);
  // With no spools chosen (Android, Linux, a print from elsewhere) the colours are never silently dropped either (Codex, #341).
  await assert.rejects(f.service.estimate(f.object.id, {}), /Update bambu-printer-mcp in Settings → Printers so Counterpart can match each colour/);
  await assert.rejects(f.service.print(f.object.id), /Update bambu-printer-mcp in Settings → Printers so Counterpart can match each colour/);
  runner.proposeFilaments = async () => ({contract: 'counterpart/1', trays: [], proposal: [], problems: [{code: 'mixed-feeds', message: 'One print feeds from one source (in the MCP’s words).'}]});
  await assert.rejects(f.service.estimate(f.object.id, {filaments: [trays[0], trays[1]], filamentsModelVersion: modelVersion}), /in the MCP’s words/);
  runner.proposeFilaments = async () => ({not: 'a proposal'});
  await assert.rejects(f.service.estimate(f.object.id, {filaments: [trays[0], trays[1]], filamentsModelVersion: modelVersion}), /Update bambu-printer-mcp/);
});

test('the sheet’s spools override the suggestion, and a spool that changed since is refused', async t => {
  const f = await setup(t, {reports: [status('RUNNING', 10)]});
  await multipart(f, {bytes: twoPart3mf(), filaments: [{colour: '#111111'}, {colour: '#FFD200'}]});
  const {modelVersion} = await f.service.colourMapping(f.object.id);
  const choices = await f.service.filaments(f.object.id);
  const bySlot = slot => choices.find(choice => choice.slot === slot);
  await assert.rejects(f.service.print(f.object.id, {filaments: [{...bySlot(1), colour: '#123456'}, bySlot(0)], filamentsModelVersion: modelVersion}), /changed/);
  await assert.rejects(f.service.print(f.object.id, {filaments: [bySlot(1)], filamentsModelVersion: modelVersion}), /every colour/);
  await assert.rejects(f.service.print(f.object.id, {filaments: [bySlot(1), bySlot(254)], filamentsModelVersion: modelVersion}), /One print feeds from one source/);
  await f.service.print(f.object.id, {filaments: [bySlot(1), bySlot(0)], filamentsModelVersion: modelVersion});
  await f.approve();
  await f.service.settled(f.object.id);
  assert.deepEqual(f.runs.at(-1).selection.amsMapping, [1, 0]);
  assert.equal(f.runs.at(-1).options.slicer.loadFilaments, '/p/pla.json;/p/petg.json');
});

test('a published multi-colour 3MF maps its designer colours to loaded spools; a sliced one keeps its slicing and its material', async t => {
  const bytes = twoPart3mf({filament_colour: ['#000000', '#FFFFFF'], filament_type: ['PLA', 'PLA']});
  const f = await setup(t, {reports: [status('RUNNING', 10)]});
  await multipart(f, {bytes, kind: 'published'});
  await f.service.print(f.object.id);
  await f.approve();
  await f.service.settled(f.object.id);
  // One feed source per print: white follows the nearest AMS spool automatically, not the external one.
  assert.deepEqual(f.runs[0].selection.amsMapping, [0, 1], 'black to the black spool (PETG, re-sliced with it), white to the nearest AMS spool');
  assert.equal(f.runs[0].options.slicer.loadFilaments, '/p/petg.json;/p/pla.json');

  const g = await setup(t, {reports: [status('RUNNING', 10)]});
  await multipart(g, {bytes, kind: 'published', publishedSelection: {fileIndex: 0, plateIndex: 0, sliced: true}});
  const runner = g.deps.print.services.runner, propose = runner.proposeFilaments, seen = [];
  runner.proposeFilaments = async function(input) { seen.push(input); return propose.call(this,input); };
  const mapping = await g.service.colourMapping(g.object.id);
  assert.ok(!('slicedProject' in mapping));
  const pla = mapping.trays.find(t => t.slot === 1);
  await g.service.estimate(g.object.id, {filaments:[pla,pla], filamentsModelVersion:mapping.modelVersion});
  await g.service.print(g.object.id);
  await g.approve();
  await g.service.settled(g.object.id);
  // Sliced for PLA: the black PETG spool is not eligible at all (the MCP would refuse it at dispatch).
  const sent = g.runs.find(run => run.options);
  assert.deepEqual(sent.selection.amsMapping, [1, 1]);
  assert.ok(seen.length >= 4);
  assert.ok(seen.some(p => !p.chosen) && seen.filter(p => p.chosen).length >= 2);
  for (const check of seen) assert.deepEqual(check.slicedProject,{bytes,plateIndex:0});
  assert.equal(sent.options.slicer?.loadFilaments, undefined, 'an already-sliced file is never re-sliced with new profiles');
});

test('a pre-sliced plate refusal holds even the default proposal before slicing', async t => {
  const f = await setup(t);
  const bytes = twoPart3mf({filament_colour:['#000000','#FFFFFF'], filament_type:['PLA','PLA']});
  await multipart(f, {bytes,kind:'published',publishedSelection:{fileIndex:0,plateIndex:0,sliced:true}});
  f.deps.print.services.runner.proposeFilaments = async () => { throw new Error('file check failed'); };
  await assert.rejects(f.service.estimate(f.object.id), /read the printer’s filament/);
  assert.deepEqual(f.runs, []);
});

test('profiles and mapping cover every declared slot, and choices for an older model are refused', async t => {
  const f = await setup(t, {reports: [status('RUNNING', 10)]});
  const bytes = twoPart3mf({filament_colour: ['#000000', '#FEC600', '#FFFFFF', '#0000FF'], filament_type: ['PLA', 'PLA', 'PLA', 'PLA']});
  await multipart(f, {bytes, kind: 'published'});
  const mapping = await f.service.colourMapping(f.object.id);
  assert.ok(mapping.modelVersion);
  await assert.rejects(f.service.print(f.object.id, {filaments: [mapping.trays[0], mapping.trays[1]], filamentsModelVersion: 'stale'}), /model changed/);
  await f.service.print(f.object.id);
  await f.approve();
  await f.service.settled(f.object.id);
  assert.equal(f.runs.at(-1).selection.amsMapping.length, 4, 'one mapping entry per declared slot');
  assert.equal(f.runs.at(-1).options.slicer.loadFilaments.split(';').length, 4, 'one profile per declared slot (the MCP refuses fewer)');
  assert.equal(f.runs.at(-1).options.slicer.filamentColours.split(';').length, 4);
});

test('a plate prints only the filaments its MCP lists: an unused declared material never blocks it and gets no tray', async t => {
  const {zipSync, strToU8} = fflate();
  const bytes = Buffer.from(zipSync({'[Content_Types].xml': strToU8('<Types/>'),
    '3D/3dmodel.model': strToU8('<model><resources><object id="1"><mesh/></object></resources><build><item objectid="1"/></build></model>'),
    'Metadata/model_settings.config': strToU8('<config><object id="3"><metadata key="name" value="Pick"/><metadata key="extruder" value="1"/>'
      + '<part id="1" subtype="normal_part"><metadata key="name" value="body"/><metadata key="extruder" value="1"/></part></object></config>'),
    'Metadata/project_settings.config': strToU8(JSON.stringify({filament_colour: ['#FEC600', '#000000'], filament_type: ['PLA', 'ABS']})),
    'Metadata/plate_1.json': strToU8(JSON.stringify({filament_ids: [0]}))}));
  // Plate 1 uses only filament 1 (PLA, loaded): the unused ABS slot must not block it.
  const f = await setup(t, {reports: [status('RUNNING', 10)]});
  await multipart(f, {bytes, kind: 'published', publishedSelection: {fileIndex: 0, plateIndex: 0, sliced: true}});
  await f.service.print(f.object.id);
  await f.approve();
  await f.service.settled(f.object.id);
  assert.deepEqual(f.runs[0].selection.amsMapping, [1, -1], 'the PLA part prints from the loaded PLA spool; the unused slot gets -1, as Bambu Studio sends it');
});

// Nov 6 (the Kass scan rig's Screws plate): which filaments a plate prints is the MCP's to say (list_3mf_plates
// `filaments`), never the app's own reading of the whole file. Painted or not, a row is a filament the MCP lists.
test('the colour rows are the MCP’s filaments for the chosen plate, and an MCP without them asks for its update', async t => {
  const {zipSync, strToU8} = fflate();
  const bytes = Buffer.from(zipSync({'[Content_Types].xml': strToU8('<Types/>'),
    '3D/3dmodel.model': strToU8('<model><resources><object id="1"><mesh/></object></resources><build><item objectid="1"/></build></model>'),
    'Metadata/model_settings.config': strToU8('<config><object id="3"><metadata key="name" value="Pick"/><metadata key="extruder" value="1"/></object></config>')}));
  const listed = filaments => async () => ({plates: [{index: 0, name: 'Screws', objects: [], sliced: false, ...(filaments ? {filaments} : {})},
    {index: 1, name: 'Board', objects: [], sliced: false, ...(filaments ? {filaments: [{index: 2, colour: '#37C837'}]} : {})}],
    ...(filaments ? {projectFilaments: [{index: 1, colour: '#5F6478'}, {index: 2, colour: '#37C837'}, {index: 3, colour: '#FF0000'}]} : {})});
  const f = await setup(t, {reports: [status('RUNNING', 10)]});
  await multipart(f, {bytes, kind: 'published', publishedSelection: {fileIndex: 0, plateIndex: 0, sliced: false}});
  f.deps.print.services.runner.modelPlates = listed([{index: 3, colour: '#FF0000', material: 'PLA', name: 'Gear'}]);
  const mapping = await f.service.colourMapping(f.object.id);
  assert.deepEqual(mapping.filaments.map(x => [x.index, x.name]), [[3, 'Gear']], 'filaments 1 and 2 belong to other plates: no rows for them');
  await f.service.print(f.object.id);
  await f.approve();
  await f.service.settled(f.object.id);
  const run = f.runs.at(-1);
  assert.equal(run.selection.amsMapping.length, 3, 'one entry per declared filament');
  assert.deepEqual(run.selection.amsMapping.map(slot => slot >= 0), [false, false, true], 'a tray only for the filament the plate prints');
  assert.equal(run.options.slicer.loadFilaments.split(';').length, 3, 'one profile per declared filament (slice_stl takes no fewer)');
  const g = await setup(t, {reports: [status('RUNNING', 10)]});
  await multipart(g, {bytes, kind: 'published', publishedSelection: {fileIndex: 0, plateIndex: 0, sliced: false}});
  g.deps.print.services.runner.modelPlates = listed(undefined);
  await assert.rejects(g.service.colourMapping(g.object.id), /Update bambu-printer-mcp in Settings → Printers to choose colours for this plate/);
});

// Dec 23 (the Forester phone holder): a design the code engine lays out on two plates printed only its first. What is
// chosen, sliced, mapped and recorded is the plate; the design's other plate and its earlier versions keep their own.
/** A project whose passes leave these designs, with colours declared for the whole project under names of their own. */
async function plated(t, designs) {
  const f = await setup(t, {reports: [status('PREPARE', 0), status('RUNNING', 51), status('FINISH', 100)]});
  f.deps.runTouchup = codePasses(f.root, designs.map(design => ({colours: [{name: 'black one', colour: '#111111', material: 'PETG'}, {name: 'yellow one', colour: '#FFD200', material: 'PLA'}], ...design})));
  f.correct = async () => { await f.service.correct(f.object.id, 'Change it'); return f.service.settled(f.object.id); };
  f.shown = async () => publicObject(await f.service.get(f.object.id));
  f.send = async options => { await f.service.print(f.object.id, options); await f.approve(); await f.service.settled(f.object.id); return f.runs.filter(run => run.id).at(-1); };
  /** Print the chosen plate and let the printer finish it. */
  f.finish = async options => {
    f.queue.splice(0, f.queue.length, status('PREPARE', 0), status('RUNNING', 51), status('FINISH', 100));
    const run = await f.send(options);
    await until(async () => (await f.service.get(f.object.id)).state === 'printed' || void await f.tick());
    // The monitor saves the printed state before it appends the final event to the print history.
    const {printId} = (await f.service.get(f.object.id)).print;
    await until(() => f.events.some(event => event.type === 'print.done' && event.printId === printId));
    return run;
  };
  await f.correct();
  return f;
}
const plateStates = object => object.plates.map(plate => [plate.selected, plate.status]);

test('each plate of a design slices, maps, prints and is recorded as itself', async t => {
  const design = platedDesign(['stand', 'pads']), sha = createHash('sha256').update(design.bytes).digest('hex');
  const f = await plated(t, [design]);
  const one = await f.service.colourMapping(f.object.id);
  assert.deepEqual(one.filaments.map(x => [x.index, x.name, x.colour, x.material, x.slot]), [[1, 'stand', '#111111', 'PETG', 0]]);
  await f.service.estimate(f.object.id);
  assert.equal(f.runs.at(-1).estimate.selection.plateIndex, 0);

  const selected = publicObject(await f.service.selectPlate(f.object.id, 0, 1));
  const two = await f.service.colourMapping(f.object.id);
  assert.deepEqual(two.filaments.map(x => [x.index, x.name, x.colour, x.material, x.slot]), [[2, 'pads', '#FFD200', 'PLA', 1]],
    'the second plate prints the second filament, in the colour and material declared for it');
  assert.notEqual(two.modelVersion, one.modelVersion);
  await f.service.estimate(f.object.id);
  assert.equal(f.runs.at(-1).estimate.selection.plateIndex, 1);
  assert.deepEqual(f.runs.at(-1).estimate.selection.amsMapping, [-1, 1]);
  const spool = one.trays.find(tray => tray.slot === 0);
  await assert.rejects(f.service.estimate(f.object.id, {filaments: [spool], filamentsModelVersion: one.modelVersion}), /The model changed since you chose its spools/,
    'a spool chosen for the first plate is never used for the second');
  await f.service.estimate(f.object.id, {filaments: [spool], filamentsModelVersion: two.modelVersion});
  assert.deepEqual(f.runs.at(-1).estimate.selection.amsMapping, [-1, 0], 'one chosen for this plate is');

  // The sheet was opened on the second plate; another device chose the first since.
  const expectedPlate = selected.plates[1].id, sheet = await f.service.estimate(f.object.id);
  await f.service.selectPlate(f.object.id, 0, 0);
  const sent = f.runs.filter(run => run.id).length;
  await assert.rejects(f.service.printUnshown(f.object.id, {expectedPlate, sliceSha256: sheet.sliceSha256}), /The selected plate changed/);
  await assert.rejects(f.service.printUnshown(f.object.id, {sliceSha256: sheet.sliceSha256}), /changed since the preview/, 'nor does the other plate’s slice print');
  assert.equal(f.runs.filter(run => run.id).length, sent);

  const first = await f.finish();
  assert.equal(first.selection.plateIndex, 0); assert.deepEqual(first.selection.amsMapping, [0, -1]);
  assert.deepEqual(plateStates(await f.shown()), [[true, 'printed'], [false, 'not-printed']]);
  await assert.rejects(f.service.selectPlate(f.object.id, 0, 7), /Choose a plate in this model/);
  assert.deepEqual(plateStates(publicObject(await f.service.selectPlate(f.object.id, 0, 1))), [[false, 'printed'], [true, 'not-printed']]);

  f.queue.splice(0, f.queue.length, status('RUNNING', 10));
  const second = await f.send({expectedPlate});
  assert.equal(second.selection.plateIndex, 1); assert.deepEqual(second.selection.amsMapping, [-1, 1]);
  assert.equal(second.options.slicer.loadFilaments.split(';').length, 2, 'one profile per filament of the project');
  const printing = await f.service.get(f.object.id);
  assert.deepEqual(printing.print.plate, {sha256: sha, plateIndex: 1});
  await assert.rejects(f.service.selectPlate(f.object.id, 0, 0), /Wait until the current step finishes/);
  assert.deepEqual(printing.prints.map(print => [print.versionId, print.plate?.plateIndex]), [0, 1].map(index => [printing.versions[0].id, index]), 'two prints of one design');
  const {plates} = publicObject(await new ObjectStore(join(f.root, 'objects')).get(f.object.id));
  assert.equal(plates[0].status, 'printed'); assert.ok(plates[0].completedAtMs, 'the first plate stays printed while the second prints, on disk too');
  assert.equal(plates[1].selected, true); assert.match(plates[1].status, /^(preparing|printing)$/); assert.equal(plates[1].completedAtMs, undefined);
});

// Live approval review, Dec 24: the edit's meshes showed, but Print asked for plate 1, which its file no longer has.
test('a design edited down to its file’s third plate offers that plate’s spools, and Estimate and Print use the ones chosen', async t => {
  const three = platedDesign(['stand','clip','pads'], {plateNames:['Stand','Clip','Pads'], settings:false, extruders:[1,1,2]});
  const lone = onPlates(platedDesign(['pads'], {plateNames:['Pads'], settings:false, extruders:[2]}), [2]);
  const f = await plated(t, [three, lone]);
  await f.service.selectPlate(f.object.id, 0, 2);
  const before = await f.service.colourMapping(f.object.id);
  await f.correct();
  const {filaments, trays, modelVersion} = await f.service.colourMapping(f.object.id);
  assert.deepEqual(filaments.map(x => [x.index, x.name, x.colour, x.material, x.slot]), [[2, 'pads', '#FFD200', 'PLA', 1]]);
  await f.service.estimate(f.object.id);
  assert.deepEqual([f.runs.at(-1).estimate.selection.plateIndex, f.runs.at(-1).estimate.selection.amsMapping], [2, [-1, 1]]);

  const spool = trays.find(tray => tray.slot === 0), chosen = {filaments:[spool], filamentsModelVersion:modelVersion};
  assert.notEqual(spool.slot, filaments[0].slot, 'not the one proposed');
  await assert.rejects(f.service.estimate(f.object.id, {...chosen, filamentsModelVersion:before.modelVersion}), /The model changed since you chose its spools/);
  await f.service.estimate(f.object.id, chosen);
  assert.deepEqual([f.runs.at(-1).estimate.selection.plateIndex, f.runs.at(-1).estimate.selection.amsMapping], [2, [-1, 0]]);
  const run = await f.finish(chosen);
  assert.deepEqual([run.selection.plateIndex, run.selection.amsMapping], [2, [-1, 0]]);
  const printed = await f.service.get(f.object.id);
  assert.deepEqual(printed.print.plate, {sha256:createHash('sha256').update(lone.bytes).digest('hex'), plateIndex:2});
  assert.deepEqual(printed.print.spools.map(item => item.index), [2]);
});

/** The project as an earlier build kept it: the same file, with nothing said of its plates; then Counterpart opened again. */
async function forgetPlates(f) {
  const strip = ({plateFile: _plates, ...result}) => result;
  await f.store.update(f.object.id, o => ({...o, current: strip(o.current), publishedSelection: undefined, versions: o.versions.map(v => ({...v, result: strip(v.result)}))}));
  await f.reopen();
}
/** Counterpart stopped and started again on the same projects and printer. */
function reopens(f) {
  f.reopen = async () => {
    await f.service.close();
    const service = f.service = showing(new ObjectService(f.deps));
    f.approve = async () => {
      const question = await until(async () => (await service.get(f.object.id)).printConfirmation);
      return service.answerPrintConfirmation(f.object.id, question.id, {action: 'accept', content: {confirmed: true}});
    };
  };
  f.closeLast = () => f.service.close();
  return f;
}
const lonePads = extra => onPlates(platedDesign(['pads'], {plateNames: ['Pads'], settings: false, extruders: [2], ...extra}), [2]);

// Dec 24: a design saved before its plates were kept, whose file has only its third plate left. Nothing said which one, so
// the sheet had no colours for it and it was sent as the first plate, which its file doesn't have.
test('a design saved without its plates prints the one its file has, from the first look at its colours and after a restart', async t => {
  const lone = lonePads(), sha = createHash('sha256').update(lone.bytes).digest('hex');
  for (const first of ['colours', 'estimate']) {
    const f = reopens(await plated(t, [lone]));
    t.after(() => f.closeLast());
    await forgetPlates(f);
    const before = await f.service.get(f.object.id);
    assert.deepEqual([before.current.plateFile, before.publishedSelection], [undefined, undefined]);
    if (first === 'colours') {
      const mapping = await f.service.colourMapping(f.object.id);
      assert.deepEqual(mapping.filaments.map(x => [x.index, x.name, x.colour, x.material, x.slot]), [[2, 'pads', '#FFD200', 'PLA', 1]]);
      const spool = mapping.trays.find(tray => tray.slot === 0);
      await f.service.estimate(f.object.id, {filaments: [spool], filamentsModelVersion: mapping.modelVersion});
      assert.deepEqual(f.runs.at(-1).estimate.selection.amsMapping, [-1, 0], 'the spool chosen for it is the one it gets');
    }
    await f.service.estimate(f.object.id);
    assert.deepEqual([f.runs.at(-1).estimate.selection.plateIndex, f.runs.at(-1).estimate.selection.amsMapping], [2, [-1, 1]], first);
    const known = {sha256: sha, plates: [{index: 2, name: 'Pads', objects: ['pads'], sliced: false}]};
    await f.reopen();
    f.deps.print.services.runner.modelPlates = async () => { throw new Error('offline'); };
    const kept = await f.service.get(f.object.id);
    assert.deepEqual([kept.publishedSelection, kept.current.plateFile, kept.versions[0].result.plateFile], [{fileIndex: 0, plateIndex: 2, sliced: false}, known, known], 'kept with the design and its sealed copy');
    assert.equal(kept.updatedAtMs, before.updatedAtMs, 'opening Print is no news of the project');
    assert.ok(!('plates' in publicObject(kept)), 'one plate is still no choice');
    delete f.deps.print.services.runner.modelPlates; showingRunner(f.deps.print.services.runner);
    f.queue.splice(0, f.queue.length, status('RUNNING', 10));
    await f.service.print(f.object.id); await f.approve(); await f.service.settled(f.object.id);
    const sent = f.runs.filter(run => run.id).at(-1);
    assert.deepEqual([sent.selection.plateIndex, sent.selection.amsMapping], [2, [-1, 1]]);
    const printed = await f.service.get(f.object.id);
    assert.deepEqual([printed.print.plate, printed.print.versionId], [{sha256: sha, plateIndex: 2}, kept.versions[0].id]);
  }
});

test('a published file kept before receipts prints the plate it has, and a chosen one it lacks is refused', async t => {
  const f = await setup(t, {reports: [status('RUNNING', 10)]}), {bytes} = lonePads();
  await multipart(f, {bytes, kind: 'published'});
  await f.service.estimate(f.object.id);
  assert.equal(f.runs.at(-1).estimate.selection.plateIndex, 2);
  const kept = await f.service.get(f.object.id);
  assert.deepEqual([kept.publishedSelection, kept.current.plateFile], [{fileIndex: 0, plateIndex: 2, sliced: false}, undefined]);
  await multipart(f, {bytes, kind: 'published', publishedSelection: {fileIndex: 0, plateIndex: 1, sliced: false}});
  await assert.rejects(f.service.estimate(f.object.id), /doesn’t find this model’s chosen plate/);
  assert.equal((await f.service.get(f.object.id)).publishedSelection.plateIndex, 1, 'a choice is never changed for another');
});

test('a design saved without its plates offers the ones its file has when the first isn’t among them', async t => {
  const f = reopens(await plated(t, [onPlates(platedDesign(['stand', 'pads']), [1, 3])]));
  t.after(() => f.closeLast());
  await forgetPlates(f);
  await f.service.estimate(f.object.id);
  assert.deepEqual((await f.shown()).plates.map(plate => [plate.plateIndex, plate.selected]), [[1, true], [3, false]], 'shown, so another can be chosen');
  await f.service.selectPlate(f.object.id, 0, 3);
  await f.service.estimate(f.object.id);
  assert.equal(f.runs.at(-1).estimate.selection.plateIndex, 3);
});

test('a plate the printer service can’t list, or doesn’t find, is refused and never another one', async t => {
  const f = reopens(await plated(t, [lonePads()]));
  t.after(() => f.closeLast());
  const runner = f.deps.print.services.runner, listed = runner.modelPlates, kept = await f.service.get(f.object.id);
  const refuses = async words => {
    await assert.rejects(f.service.colourMapping(f.object.id), words);
    await assert.rejects(f.service.estimate(f.object.id), words);
    await assert.rejects(f.service.printUnshown(f.object.id, {sliceSha256: 'a'.repeat(64)}), words);
    assert.deepEqual(f.runs, []);
  };
  // The plate kept with it isn't one the printer service finds.
  await f.reopen();
  runner.modelPlates = async input => { const answer = await listed(input); return {...answer, plates: answer.plates.map(plate => ({...plate, index: 0}))}; };
  await refuses(/doesn’t find this model’s chosen plate in its file, so nothing was sliced or sent/);
  assert.deepEqual((await f.service.get(f.object.id)).publishedSelection, kept.publishedSelection);
  await forgetPlates(f);
  runner.modelPlates = async () => { throw new Error('offline'); };
  await refuses(/Couldn’t read this model’s plates/);
  const after = await f.service.get(f.object.id);
  assert.deepEqual([after.current.plateFile, after.publishedSelection], [undefined, undefined], 'nothing is guessed');
  // A pass that made another model while the plates were read: its own stay.
  const taller = lonePads({mark: 'taller'});
  runner.modelPlates = async input => {
    const answer = await listed(input);
    await writeFile(join(f.store.dir(f.object.id), 'current', 'model.3mf'), taller.bytes);
    return answer;
  };
  await f.service.colourMapping(f.object.id).catch(() => undefined);
  assert.equal((await f.service.get(f.object.id)).current.plateFile, undefined, 'plates read from the file before are not this one’s');
  runner.modelPlates = listed;
  await f.service.estimate(f.object.id);
  assert.equal((await f.service.get(f.object.id)).current.plateFile.sha256, createHash('sha256').update(taller.bytes).digest('hex'));
});

test('spools chosen before the same file was declared in other colours are asked for again, and each print names its own design', async t => {
  const design = platedDesign(['stand', 'pads'], {settings: false}), swapped = [{name: 'black one', colour: '#FFD200', material: 'PLA'}, {name: 'yellow one', colour: '#111111', material: 'PETG'}];
  const yellow = swapped.map(entry => ({...entry, colour: '#FFD200', material: 'PLA'}));
  const limit = {kind: 'absolute', value: 3_600_000};
  const f = await plated(t, [design, {...design, sameMesh: true, colours: swapped}, {...design, colours: yellow, limit}, {...design, limit}]);
  const before = await f.service.colourMapping(f.object.id);
  assert.equal(before.filaments[0].slot, 0);
  await f.finish();
  assert.deepEqual(plateStates(await f.shown()), [[true, 'printed'], [false, 'not-printed']]);
  const recoloured = await f.correct();
  assert.equal(recoloured.versions.length, 2);
  assert.deepEqual(plateStates(await f.shown()), [[true, 'not-printed'], [false, 'not-printed']], 'what printed was the design before it');
  assert.deepEqual(recoloured.prints.map(print => [print.versionId, print.monitor.endState]), [[recoloured.versions[0].id, 'done']], 'which still says so');
  assert.match((await f.shown()).status.text, /^New one ready · printed /);
  const now = await f.service.colourMapping(f.object.id);
  assert.deepEqual(now.filaments.map(x => [x.index, x.colour, x.material, x.slot]), [[1, '#FFD200', 'PLA', 1]]);
  await assert.rejects(f.service.estimate(f.object.id, {filaments: [before.trays[0]], filamentsModelVersion: before.modelVersion}), /The model changed since you chose its spools/);
  await f.finish();
  // A pass stopped at its limit seals nothing, but leaves the same bytes in other colours: printed, a design of its own.
  const stopped = await f.correct();
  assert.deepEqual([stopped.state, stopped.versions.length, stopped.current.filaments], ['failed', 2, yellow]);
  await f.service.selectPlate(f.object.id, 0, 1);
  await f.finish(); await f.finish();
  assert.deepEqual(plateStates(await f.shown()), [[false, 'not-printed'], [true, 'printed']], 'its first plate has not printed in these colours');
  const printed = await f.service.get(f.object.id), [first, second, third] = printed.versions.map(version => version.id);
  assert.deepEqual(printed.versions.map(version => version.result.filaments.map(entry => entry.colour)), [['#111111', '#FFD200'], ['#FFD200', '#111111'], ['#FFD200', '#FFD200']]);
  assert.equal(new Set([first, second, third]).size, 3);
  assert.deepEqual(printed.prints.map(print => print.versionId), [first, second, third, third], 'printed again, it is the same one');
  // Stopped again, back in the first design's colours: that is the first design.
  await f.correct(); await f.finish();
  const back = await f.service.get(f.object.id);
  assert.deepEqual([back.versions.length, back.prints.at(-1).versionId], [3, first]);
});

// Review of d6a1d16c: both MCPs write and read a 3MF with no filament settings. Its plates then say only which filaments
// each of them uses, so the design's count is what they use between them, never the chosen plate's alone.
test('a design whose 3MF keeps no filament settings still gives each plate the filament declared for it', async t => {
  const yellowFirst = [{name: 'yellow one', colour: '#FFD200', material: 'PLA'}, {name: 'black one', colour: '#111111', material: 'PETG'}];
  for (const [layout, extruders] of [['filaments 1 and 2', [1, 2]], ['filaments 1 and 3, the second unused', [1, 3]], ['the second plate on the first filament', [2, 1]]]) {
    const design = platedDesign(['stand', 'pads'], {settings: false, extruders}), slots = Math.max(...extruders);
    const f = await plated(t, [{...design, colours: yellowFirst}]);
    for (const plate of [0, 1]) {
      await f.service.selectPlate(f.object.id, 0, plate);
      const index = extruders[plate], declared = yellowFirst[index === 1 ? 0 : 1], slot = index === 1 ? 1 : 0;
      const mapping = await f.service.colourMapping(f.object.id);
      assert.deepEqual(mapping.filaments.map(x => [x.index, x.colour, x.material, x.slot, x.guessed]), [[index, declared.colour, declared.material, slot, undefined]], `${layout}, plate ${plate + 1}`);
      await f.service.estimate(f.object.id);
      const {selection, slicer} = f.runs.at(-1).estimate;
      assert.deepEqual(selection.amsMapping, Array.from({length: slots}, (_, i) => i + 1 === index ? slot : -1), layout);
      assert.equal(slicer.loadFilaments.split(';').length, slots, 'the slicer gets a profile for every filament of the design, whichever plate it slices');
    }
  }
  // The same for a design whose plates aren't known, from an MCP that lists none, a receipt that disagrees with its file or
  // a pass before they were kept: it prints its first plate, with the filament declared for that.
  const two = platedDesign(['stand', 'pads'], {settings: false});
  for (const [why, project] of [['none listed', undefined], ['a receipt that disagrees', platedDesign(['stand', 'pads'], {plateNames: ['Pads', 'Stand']}).project]]) {
    const f = await plated(t, [{...two, project, colours: yellowFirst}]);
    assert.equal((await f.service.get(f.object.id)).current.plateFile, undefined, why);
    assert.deepEqual((await f.service.colourMapping(f.object.id)).filaments.map(x => [x.index, x.colour, x.material, x.slot, x.guessed]), [[1, '#FFD200', 'PLA', 1, undefined]], why);
    await f.service.estimate(f.object.id);
    const {selection, slicer} = f.runs.at(-1).estimate;
    assert.deepEqual([selection.amsMapping, slicer.loadFilaments.split(';').length], [[1, -1], 2], why);
  }
  // Fewer declared than the design uses: which is which can't be told, so none is assumed.
  const f = await plated(t, [{...platedDesign(['stand', 'pads'], {settings: false}), colours: yellowFirst.slice(0, 1)}]);
  for (const plate of [0, 1]) {
    await f.service.selectPlate(f.object.id, 0, plate);
    assert.equal((await f.service.colourMapping(f.object.id)).filaments[0].colour, undefined);
  }
});

test('a part name used on two plates cannot move a declaration to a different filament', async t => {
  const colours = [{colour:'#111111', material:'PETG'}, {name:'Body', colour:'#FFD200', material:'PLA'}];
  for (const extruders of [[1,2], [3,1]]) {
    const f = await plated(t, [{...platedDesign(['Body','body'], {settings:false, extruders}), colours}]);
    for (const i of [0,1]) {
      await f.service.selectPlate(f.object.id, 0, i);
      const index = extruders[i], slot = index === 1 ? 0 : 1;
      const mapping = await f.service.colourMapping(f.object.id);
      assert.deepEqual(mapping.filaments.map(({index, material, slot}) => [index, material, slot]), [[index, colours[slot].material, slot]]);
      await f.service.estimate(f.object.id);
      assert.deepEqual(f.runs.at(-1).estimate.selection.amsMapping, Array.from({length:Math.max(...extruders)}, (_, j) => j+1 === index ? slot : -1));
    }
  }
});

test('an additional part on a shared filament makes a name ambiguous across plates', async t => {
  const colours = [{colour:'#111111', material:'PETG'}, {name:'Body', colour:'#FFD200', material:'PLA'}];
  const f = await plated(t, [{...platedDesign(['Body','Foot'], {settings:false}), colours}]);
  f.deps.print.services.runner.modelPlates = async () => ({plates:[
    {index:0, name:'Plate 1', objects:['Body'], sliced:false, filaments:[{index:1,name:'Body'}], parts:[{name:'Body',filament:1,object:1}]},
    {index:1, name:'Plate 2', objects:['Foot','Body'], sliced:false, filaments:[{index:2,name:'Foot'}],
      parts:[{name:'Foot',filament:2,object:2},{name:'Body',filament:2,object:3}]},
  ]});
  for (const plate of [0,1]) {
    await f.service.selectPlate(f.object.id, 0, plate);
    const mapping = await f.service.colourMapping(f.object.id);
    assert.deepEqual(mapping.filaments.map(({index,material,slot}) => [index,material,slot]), [[plate+1, colours[plate].material,plate]]);
    await f.service.estimate(f.object.id);
    assert.deepEqual(f.runs.at(-1).estimate.selection.amsMapping, plate ? [-1,1] : [0,-1]);
  }
});

test('one part with a different wall filament cannot give its name to both filaments', async t => {
  const colours = [{name:'Body', colour:'#111111', material:'PETG'}, {colour:'#FFD200', material:'PLA'}];
  const f = await plated(t, [{...platedDesign(['Body'], {settings:false}), colours}]);
  f.deps.print.services.runner.modelPlates = async () => ({plates:[{
    index:0, name:'Plate 1', objects:['Body'], sliced:false,
    filaments:[{index:1,name:'Body'}, {index:2,name:'body'}], parts:[{name:'Body',filament:1,object:1}],
  }]});
  await f.service.estimate(f.object.id);
  assert.deepEqual(f.runs.at(-1).estimate.selection.amsMapping, [0,1]);
});

test('an incomplete parts list rules out matching by a name that could be repeated', async t => {
  const colours = [{colour:'#111111', material:'PETG'}, {name:'Body', colour:'#FFD200', material:'PLA'}];
  const f = await plated(t, [{...platedDesign(['Body','Foot'], {settings:false}), colours}]);
  f.deps.print.services.runner.modelPlates = async () => ({plates:[
    {index:0, name:'Plate 1', objects:['Body'], sliced:false, filaments:[{index:1,name:'Body'}], parts:[{name:'Body',filament:1,object:1}]},
    {index:1, name:'Plate 2', objects:['Foot','Body',''], sliced:false, filaments:[{index:2,name:'Foot'}]},
  ]});
  await f.service.estimate(f.object.id);
  assert.deepEqual(f.runs.at(-1).estimate.selection.amsMapping, [0,-1]);
});

test('each project filament keeps its declared material across plates and object order', async t => {
  const colours = [{name:'Body', colour:'#111111', material:'PETG'}, {name:'Grip', colour:'#FFD200', material:'PLA'}];
  for (const reversed of [false,true]) {
    const f = await plated(t, [{...platedDesign(['Grip','Body'], {settings:false, extruders:[2,1]}), colours}]);
    const parts = [{name:'Foot',filament:1,object:2}, {name:'Body',filament:2,object:3}];
    if (reversed) parts.reverse();
    f.deps.print.services.runner.modelPlates = async () => ({plates:[
      {index:0, name:'Plate 1', objects:['Grip'], sliced:false, filaments:[{index:2,name:'Grip'}], parts:[{name:'Grip',filament:2,object:1}]},
      {index:1, name:'Plate 2', objects:parts.map(p => p.name), sliced:false,
        filaments:[{index:1,name:parts[0].name}, {index:2,name:'Body'}], parts},
    ]});
    for (const plate of [0,1]) {
      await f.service.selectPlate(f.object.id, 0, plate);
      await f.service.estimate(f.object.id);
      assert.deepEqual(f.runs.at(-1).estimate.selection.amsMapping, plate ? [0,1] : [-1,1]);
    }
  }
});

// The MCP labels a filament with the first part on the plate that uses it, walls included, so the label changes with the
// order of the plate's copies. Its complete part list says which filament each part is on, in any order.
test('a declared part keeps its filament whichever copy its plate lists first', async t => {
  const colours = [{name:'Foot', colour:'#FFD200', material:'PLA'}];
  const seen = [];
  for (const bodyFirst of [false,true]) {
    const f = await plated(t, [{...platedDesign(['Grip','Foot'], {settings:false, extruders:[2,1]}), colours}]);
    // Body prints its base on #2 and its walls on #1, beside Foot.
    const parts = [{name:'Foot',filament:1,object:2}, {name:'Body',filament:2,object:3}];
    if (bodyFirst) parts.reverse();
    f.deps.print.services.runner.modelPlates = async () => ({plates:[
      {index:0, name:'Plate 1', objects:['Grip'], sliced:false, filaments:[{index:2,name:'Grip'}], parts:[{name:'Grip',filament:2,object:1}]},
      {index:1, name:'Plate 2', objects:parts.map(p => p.name), sliced:false,
        filaments:[{index:1,name:parts[0].name}, {index:2,name:'Body'}], parts},
    ]});
    const plates = [];
    for (const plate of [0,1]) {
      await f.service.selectPlate(f.object.id, 0, plate);
      const {filaments} = await f.service.colourMapping(f.object.id);
      await f.service.estimate(f.object.id);
      plates.push({rows:filaments.map(({index,colour,material,slot}) => [index,colour,material,slot]), mapping:f.runs.at(-1).estimate.selection.amsMapping});
    }
    assert.deepEqual(plates[1].rows[0], [1,'#FFD200','PLA',1], 'Foot is on the first filament');
    assert.deepEqual([...plates[0].rows, plates[1].rows[1]].map(([index,colour,material]) => [index,colour,material]), [[2,undefined,undefined],[2,undefined,undefined]],
      'nothing was declared for the second');
    seen.push(plates);
  }
  assert.deepEqual(seen[1], seen[0]);
});

// Only the plate list knows a filament that no part is based on.
test('part pictures and Estimate give a filament the same declared colour when another one only prints walls', async t => {
  const colours = [{name:'Body', colour:'#111111', material:'PETG'}, {colour:'#FFD200', material:'PLA'}];
  const f = await setup(t), runner = f.deps.print.services.runner;
  let listings = 0, listing = async () => ({plates:[{index:0, name:'Plate 1', objects:['Body','Foot'], sliced:false,
    filaments:[{index:1,name:'Body'}, {index:3,name:'Body',colour:'#111111'}], parts:[{name:'Body',filament:3,object:1}, {name:'Foot',filament:3,object:2}]}]});
  runner.modelPlates = async input => { listings++; return listing(input); };
  runner.modelParts = async ({outputDir}) => ({skipped:[], parts:await Promise.all(['Body','Foot'].map(async (name, i) => {
    const stlPath = join(outputDir, `${name}.stl`);
    await writeFile(stlPath, STL);
    return {id:`${i+1}/1`, name, filament:3, colour:'#111111', stlPath};
  }))});
  f.deps.runTouchup = codePasses(f.root, ['', 'taller', 'wider'].map(mark => ({...platedDesign(['Body','Foot'], {settings:false, extruders:[3,3], mark}), project:undefined, colours})));
  const correct = async () => { await f.service.correct(f.object.id, 'Change it'); await f.service.settled(f.object.id); await f.service.partsMeshed(); return f.service.get(f.object.id); };
  const made = await correct();
  assert.deepEqual(made.current.parts.map(part => [part.name, part.colour]), [['Body','#FFD200'], ['Foot','#FFD200']]);
  assert.deepEqual(made.versions.at(-1).result.parts.map(part => part.colour), ['#FFD200','#FFD200']);
  assert.equal((await f.service.colourMapping(f.object.id)).filaments.find(row => row.index === 3).colour, '#FFD200');
  await f.service.estimate(f.object.id);
  assert.deepEqual(f.runs.at(-1).estimate.selection.amsMapping, [0,-1,1]);
  assert.equal(listings, 1, 'both read the one answer');

  // A plate list that fails says nothing about the colours: the parts are made again later, never kept in a guessed one.
  t.mock.method(console, 'error', () => {});
  const answer = listing;
  listing = async () => { throw new Error('offline'); };
  const failed = await correct();
  assert.equal(failed.current.parts, undefined);
  assert.equal(failed.partsChecked.outcome, 'retry');
  listing = answer;
  await f.service.resume(); await f.service.partsMeshed();
  assert.deepEqual((await f.service.get(f.object.id)).current.parts.map(part => part.colour), ['#FFD200','#FFD200']);

  // A file replaced while the MCP reads it: that answer is not kept for the earlier bytes.
  let swap = true;
  listing = async input => {
    if (swap) { swap = false; await writeFile(input.modelPath, 'another file'); }
    return answer();
  };
  const before = listings, replaced = await correct();
  assert.equal(replaced.current.parts, undefined);
  await writeFile(join(f.store.dir(f.object.id), replaced.current.model), platedDesign(['Body','Foot'], {settings:false, extruders:[3,3], mark:'wider'}).bytes);
  await f.service.colourMapping(f.object.id);
  assert.equal(listings, before + 2);
});

test('an out-of-order name cannot consume the material of another numbered filament', async t => {
  const colours = [{name:'Body', colour:'#111111', material:'PETG'}, {colour:'#FFD200', material:'PLA'}];
  const f = await plated(t, [{...platedDesign(['Grip','Body'], {settings:false}), colours}]);
  f.deps.print.services.runner.modelPlates = async () => ({plates:['Grip','Body'].map((name, index) => ({
    index, name:'Plate ' + (index+1), objects:[name], sliced:false, filaments:[{index:index+1,name}],
    parts:[{name,filament:index+1,object:index+1}],
  }))});
  await f.service.selectPlate(f.object.id, 0, 1);
  await f.service.estimate(f.object.id);
  assert.deepEqual(f.runs.at(-1).estimate.selection.amsMapping, [-1,1]);
});

test('the same file written again without its colours keeps them, the chosen plate and the spools chosen for it', async t => {
  for (const settings of [true, false]) {
    const design = platedDesign(['stand', 'pads'], {settings}), plain = {...design, colours: undefined};
    const f = await plated(t, [design, plain, {...plain, sameMesh: true}, {...platedDesign(['stand', 'pads'], {settings, mark: 'changed'}), colours: undefined}]);
    await f.service.selectPlate(f.object.id, 0, 1);
    const before = await f.service.colourMapping(f.object.id), spool = before.trays.find(tray => tray.slot === 0);
    assert.deepEqual(before.filaments.map(x => [x.index, x.colour, x.material, x.slot]), [[2, '#FFD200', 'PLA', 1]]);
    for (const pass of ['done', 'unchanged']) {
      await f.correct();
      assert.equal((await f.service.get(f.object.id)).publishedSelection.plateIndex, 1, pass);
      const mapped = await f.service.colourMapping(f.object.id);
      if (pass === 'done') assert.deepEqual(mapped, before);
      else {
        // An unchanged pass keeps the person's actual selection rather than restoring the original suggestion.
        assert.deepEqual(mapped,{...before,resume:{quality:'standard',strength:'standard',pauseBeforeLayers:[]},
          filaments:before.filaments.map(({distance,verdict,...part})=>({...part,slot:spool.slot,note:'From the last preview.'}))});
      }
      await f.service.estimate(f.object.id, {filaments: [spool], filamentsModelVersion: before.modelVersion});
      assert.deepEqual(f.runs.at(-1).estimate.selection.amsMapping, [-1, 0], pass);
    }
    await f.correct();
    assert.equal((await f.service.get(f.object.id)).current.filaments, undefined, 'another file’s colours are not this one’s');
  }
});

test('a printed one-plate design made into two plates: neither has printed, and the first version still has', async t => {
  const f = await plated(t, [platedDesign(['stand']), platedDesign(['stand', 'pads'])]);
  await f.finish();
  const before = await f.shown();
  assert.ok(!('plates' in before)); assert.equal(before.print.plate, undefined);
  await f.correct();
  const after = await f.shown();
  assert.deepEqual(plateStates(after), [[true, 'not-printed'], [false, 'not-printed']]);
  assert.deepEqual(after.versions.slice(0, 1), before.versions);
  assert.deepEqual(after.prints, before.prints);
  // Said by hand of a new plate, it is that plate's alone, and never the earlier print's.
  const marked = publicObject(await f.service.setStatus(f.object.id, 'printed'));
  assert.deepEqual(plateStates(marked), [[true, 'printed'], [false, 'not-printed']]);
  assert.equal(marked.plates[0].printId, undefined);
  assert.deepEqual(plateStates(publicObject(await f.service.selectPlate(f.object.id, 0, 1))), [[false, 'printed'], [true, 'not-printed']]);
  assert.deepEqual((await f.shown()).prints, before.prints);
});

test('a two-plate design printed before its plates were known printed its first, once the same file gives them', async t => {
  const two = platedDesign(['stand', 'pads']);
  const f = await plated(t, [{bytes: two.bytes}, {...two, sameMesh: true}]);
  const run = await f.finish();
  assert.equal(run.selection.plateIndex, undefined, 'as every design was sent: the slicer’s first plate');
  assert.equal((await f.shown()).print.plate, undefined);
  await f.correct();
  const known = await f.shown();
  assert.deepEqual(plateStates(known), [[true, 'printed'], [false, 'not-printed']]);
  assert.equal(known.versions.length, 1);
  assert.deepEqual(plateStates(publicObject(await f.service.selectPlate(f.object.id, 0, 1))), [[false, 'printed'], [true, 'not-printed']]);
});

test('a send that may have reached the printer is still checked for after the same file is declared in other colours', async t => {
  const design = platedDesign(['stand', 'pads']), red = [{name: 'black one', colour: '#FF0000', material: 'PETG'}, {name: 'yellow one', colour: '#FFD200', material: 'PLA'}];
  for (const switched of [false, true]) {
    const f = await plated(t, [design, {...design, sameMesh: true, colours: red}]);
    await f.finish();
    await f.store.update(f.object.id, o => ({...o, state: 'failed', print: {...o.print, uncertain: true, monitor: undefined, live: undefined}}));
    // Another plate was chosen since: the send is on its own plate's row by then, not on the project.
    if (switched) await f.service.selectPlate(f.object.id, 0, 1);
    await f.correct();
    assert.equal((await f.service.get(f.object.id)).versions.length, 2);
    if (switched) await f.service.selectPlate(f.object.id, 0, 0);
    assert.deepEqual(plateStates(await f.shown()), [[true, 'unknown'], [false, 'not-printed']]);
    await assert.rejects(f.service.print(f.object.id), /The printer may already be printing this/);
    const {printCheckId} = await f.shown();
    assert.match(printCheckId, /^[0-9a-f]{64}$/);
    await f.send({checked: true, printCheckId});
  }
});

test('a design file that is not the one its plates came with never prints', async t => {
  const f = await plated(t, [platedDesign()]);
  await writeFile(join(f.store.dir(f.object.id), 'current', 'model.3mf'), platedDesign(['stand', 'pads'], {mark: 'other'}).bytes);
  await assert.rejects(f.service.estimate(f.object.id), /This design’s saved file changed/);
  await assert.rejects(f.service.printUnshown(f.object.id, {sliceSha256: 'a'.repeat(64)}), /This design’s saved file changed/);
  assert.equal(f.runs.length, 0);
});

// R24-004: when a part's mesh is too large for the MCP to read its painting, the MCP lists every declared filament
// for that plate and says `filaments_complete: false`. The sheet offers every one of those rows (a spare row, never
// a missing one), and Print maps each to a spool: none is dropped for being unlikely.
test('a plate the MCP marks incomplete keeps every filament it lists as a row, and Print maps them all', async t => {
  const {zipSync, strToU8} = fflate();
  const bytes = Buffer.from(zipSync({'[Content_Types].xml': strToU8('<Types/>'),
    '3D/3dmodel.model': strToU8('<model><resources><object id="1"><mesh/></object></resources><build><item objectid="1"/></build></model>'),
    'Metadata/model_settings.config': strToU8('<config><object id="3"><metadata key="name" value="Scan"/><metadata key="extruder" value="1"/></object></config>')}));
  const every = [{index: 1, colour: '#111111', material: 'PLA', name: 'scan'}, {index: 2, colour: '#FFD200', material: 'PLA', name: 'scan'}, {index: 3, colour: '#EEEEEE', material: 'PLA', name: 'scan'}];
  const f = await setup(t, {reports: [status('RUNNING', 10)]});
  await multipart(f, {bytes, kind: 'published', publishedSelection: {fileIndex: 0, plateIndex: 0, sliced: false}});
  // As list_3mf_plates answers it, through the companion's own reading of the MCP's result.
  const {modelPlatesFrom} = await import('@scan-to-make/printer-handoff');
  const answer = modelPlatesFrom({plates: [{index: 0, name: 'Plate 1', objects: ['Scan'], sliced: false, filaments: every, filaments_complete: false}],
    project_filaments: every.map(({name: _name, ...filament}) => filament)});
  assert.ok(answer, 'an incomplete plate is still an answer');
  f.deps.print.services.runner.modelPlates = async () => answer;
  const mapping = await f.service.colourMapping(f.object.id);
  assert.deepEqual(mapping.filaments.map(x => x.index), [1, 2, 3], 'every listed filament is a row');
  await f.service.print(f.object.id);
  await f.approve();
  await f.service.settled(f.object.id);
  const run = f.runs.at(-1);
  assert.equal(run.selection.amsMapping.length, 3);
  assert.ok(run.selection.amsMapping.every(slot => slot >= 0), 'each listed filament gets a tray: none dropped');
});

// R24-005: an Update or Move restarts the MCP session; the plate filaments the old MCP gave are not reused, and a
// reply the old MCP sends after the restart can't fill the new MCP's place.
test('after an Update the new MCP is asked for the plate’s filaments again, and a late old reply is never kept', async t => {
  const {zipSync, strToU8} = fflate();
  const bytes = Buffer.from(zipSync({'[Content_Types].xml': strToU8('<Types/>'),
    '3D/3dmodel.model': strToU8('<model><resources><object id="1"><mesh/></object></resources><build><item objectid="1"/></build></model>'),
    'Metadata/model_settings.config': strToU8('<config><object id="3"><metadata key="name" value="Pick"/><metadata key="extruder" value="1"/></object></config>')}));
  const f = await setup(t, {reports: [status('RUNNING', 10)]});
  await multipart(f, {bytes, kind: 'published', publishedSelection: {fileIndex: 0, plateIndex: 0, sliced: false}});
  const runner = f.deps.print.services.runner;
  const session = {generation: 0};
  runner.session = session;
  const answers = [];
  // Each answer is its own: the old MCP lists filament 1, the updated one filaments 1 and 2 (R24-004's fix).
  const answer = filaments => ({plates: [{index: 0, name: 'Plate 1', objects: [], sliced: false, filaments: filaments.map(index => ({index, colour: '#111111', material: 'PLA'}))}],
    projectFilaments: [{index: 1}, {index: 2}]});
  let gate;
  runner.modelPlates = async () => { answers.push(session.generation); if (gate) await gate; return answer(session.generation === 0 ? [1] : [1, 2]); };
  assert.deepEqual((await f.service.colourMapping(f.object.id)).filaments.map(x => x.index), [1]);
  assert.deepEqual((await f.service.colourMapping(f.object.id)).filaments.map(x => x.index), [1], 'reopened: kept');
  assert.equal(answers.length, 1);
  session.generation = 1; // Update: the session restarts
  assert.deepEqual((await f.service.colourMapping(f.object.id)).filaments.map(x => x.index), [1, 2], 'the updated MCP is asked');
  assert.equal(answers.length, 2);

  // A call in flight when the session restarts: its reply is not kept for the new generation.
  session.generation = 2; // nothing kept for generation 2 yet
  let release; gate = new Promise(resolve => { release = resolve; });
  const pending = f.service.colourMapping(f.object.id);
  while (!answers.includes(2)) await new Promise(resolve => setImmediate(resolve));
  session.generation = 3; // restarted while generation 2's MCP is still answering
  release(); gate = undefined;
  await pending.catch(() => undefined);
  const before = answers.length;
  await f.service.colourMapping(f.object.id);
  assert.equal(answers.length, before + 1, 'generation 3 asks its own MCP; nothing from the call in flight was kept for it');
  await f.service.colourMapping(f.object.id);
  assert.equal(answers.length, before + 1, 'and keeps its own answer');
});

test('spool choices for a 3MF whose filaments cannot be read are refused, never dropped', async t => {
  const {zipSync, strToU8} = fflate();
  const bare = Buffer.from(zipSync({'[Content_Types].xml': strToU8('<Types/>'),
    '3D/3dmodel.model': strToU8('<model><resources><object id="1"><mesh/></object></resources><build><item objectid="1"/></build></model>')}));
  const f = await setup(t, {reports: [status('RUNNING', 10)]});
  await multipart(f, {bytes: bare});
  const tray = {slot: 1, colour: '#FEC600', material: 'PLA', filamentId: 'GFA00', destinationId: 'current', name: 'PLA'};
  await assert.rejects(f.service.print(f.object.id, {filaments: [tray], filamentsModelVersion: 'from-the-old-model'}), /model changed since you chose its spools/);
  await assert.rejects(f.service.estimate(f.object.id, {filaments: [tray], filamentsModelVersion: 'from-the-old-model'}), /model changed since you chose its spools/);
});

test('when the inventory cannot be read, a multi-part print falls back to the MCP defaults as before', async t => {
  const f = await setup(t, {reports: [status('RUNNING', 10)]});
  await multipart(f, {bytes: twoPart3mf({filament_colour: ['#000000', '#FFFFFF'], filament_type: ['PLA', 'PLA']}), kind: 'published'});
  f.deps.print.services.runner.filaments = async () => { throw new Error('offline'); };
  await f.service.print(f.object.id);
  await f.approve();
  await f.service.settled(f.object.id);
  assert.equal(f.runs[0].selection.amsMapping, undefined);
});

for (const slot of [254, 255, 128]) {
  test(`multipart rechecks and records the proposal's exact slot ${slot} without consulting display inventory`, async t => {
    const f=await setup(t,{reports:[status('RUNNING',10)]});
    await multipart(f,{bytes: twoPart3mf(),filaments:[{colour:'#A56837'},{colour:'#A56837'}]});
    const runner=f.deps.print.services.runner;
    const identity={slot,colour:'#A56837',material:'PLA',filamentId:'GFA16'};
    const tray={...identity,label:'Fixture',name:'Brown PLA Wood',feed:slot>=254?'external':'ams',profile:'/p/wood.json',sliceable:true};
    let checks=0,display=0;
    runner.filaments=async()=>{display++;return {trays:[]};};
    runner.proposeFilaments=async ({filaments,chosen})=>{
      const mapping=filaments.map(({index})=>({index,slot}));
      if(chosen) {
        assert.deepEqual(chosen,filaments.map(({index})=>({index,...identity})));
        checks++;
      }
      return {contract:'counterpart/1',trays:[tray],proposal:mapping.map(row=>({...row,verdict:'same-colour'})),mapping,problems:[]};
    };
    await f.service.print(f.object.id);
    await f.approve();
    const sent=await f.service.settled(f.object.id);
    assert.deepEqual(f.runs[0].selection.amsMapping,[slot,slot]);
    assert.equal(f.runs[0].selection.useAms,slot===128);
    assert.ok(checks>=2,'checked before dispatch and after the printer question');
    assert.equal(display,0);
    assert.deepEqual(sent.print.spools,[1,2].map(index=>({index,colour:identity.colour,material:'PLA',name:tray.name})));
  });
}

test('the sheet keeps the printer’s feed compatibility and load note, and dispatch keeps the model’s spool identities', async t => {
  const f = await setup(t, {reports: [status('RUNNING', 10)]});
  await multipart(f, {bytes: twoPart3mf(), filaments: [{colour:'#A56837'}, {colour:'#84C4E3'}]});
  const identities = [
    {index:1, slot:28, colour:'#A56837', material:'PC', filamentId:'GFC00'},
    {index:2, slot:248, colour:'#84C4E3', material:'TPU', filamentId:'GFU06'},
  ];
  const manualFeedNote = 'Load this spool into its hotend before printing.';
  const trays = identities.map(({index, ...identity}) => ({...identity, label:'Tray ' + index, name:identity.material,
    ...(index === 2 ? {feed:'external', manualFeedNote} : {feed:'ams'}), profile:'/p/' + index + '.json', sliceable:true}));
  const mapping = identities.map(({index, slot}) => ({index, slot}));
  f.deps.print.services.runner.proposeFilaments = async () => ({contract:'counterpart/1', trays, mixedFeeds:true,
    proposal:mapping.map(row => ({...row,verdict:'same-colour'})), mapping, problems:[]});
  const sheet = await f.service.colourMapping(f.object.id);
  assert.equal(sheet.mixedFeeds, true);
  assert.deepEqual(sheet.trays.map(t => [t.feed,t.manualFeedNote]), [['ams',undefined], ['external',manualFeedNote]]);
  await f.service.print(f.object.id, {filaments:sheet.trays, filamentsModelVersion:sheet.modelVersion});
  await f.approve();
  await f.service.settled(f.object.id);
  assert.deepEqual(f.runs[0].options.expectedSpools, identities.map(tray => ({...tray, manualFeed:tray.index === 2})));
  assert.deepEqual(f.runs[0].selection.amsMapping, [28,248]);
});

test('the single-spool picker keeps a load note on its own tray and sends only the selected identity', async t => {
  const f = await setup(t, {reports: [status('RUNNING', 10)]});
  const runner = f.deps.print.services.runner;
  const propose = runner.proposeFilaments.bind(runner);
  const manualFeedNote = 'Feed this spool first.';
  runner.proposeFilaments = async input => {
    const answer = await propose(input);
    for (const tray of answer.trays) if (tray.slot === 254) tray.manualFeedNote = manualFeedNote;
    return answer;
  };
  const menu = await f.service.filamentMenu(f.object.id);
  const filament = menu.filaments.find(tray => tray.slot === 254);
  assert.equal(filament.manualFeedNote, manualFeedNote);
  assert.ok(menu.filaments.some(tray => tray.slot !== 254 && !tray.manualFeedNote));
  await f.service.print(f.object.id, {filament});
  await f.approve();
  await f.service.settled(f.object.id);
  const {slot,colour,material,filamentId} = filament;
  assert.deepEqual(f.runs[0].options.expectedSpools, [{index:1,slot,colour,material,filamentId,manualFeed:true}]);
});

test('a spool that becomes manual after Estimate or during dispatch cannot use an unannounced loading step', async t => {
  for (const multi of [true,false]) for (const after of ['estimate','handoff']) {
    const f = await setup(t, {reports:[status('RUNNING',10)]});
    if (multi) await multipart(f,{bytes:twoPart3mf(),filaments:[{colour:'#111111'},{colour:'#FFD200'}]});
    const runner = f.deps.print.services.runner, propose = runner.proposeFilaments.bind(runner);
    let nowManual = false;
    runner.proposeFilaments = async input => {
      const answer = structuredClone(await propose(input));
      if (nowManual) for (const tray of answer.trays) tray.manualFeedNote = 'Load by hand.';
      return answer;
    };
    const quote = await f.service.estimate(f.object.id);
    const send = () => f.service.printUnshown(f.object.id,{sliceSha256:quote.sliceSha256});
    if (after === 'estimate') {
      nowManual = true;
      await assert.rejects(send(), /changed since the preview/);
      assert.equal(f.runs.filter(x => x.id).length,0);
    } else {
      const original = runner.runBundle;
      runner.runBundle = (...args) => { nowManual = true; return original(...args); };
      await send();
      const failed = await f.service.settled(f.object.id);
      assert.equal(failed.state,'failed');
      assert.match(failed.failure ?? '', /spool or profile changed|filament or its slicing profile changed/);
    }
  }
});

for (const kind of ['single', 'multipart', 'sliced']) {
  test(`a ${kind} preview binds the load instruction the sheet actually showed, even for identical bytes`, async t => {
    const f = await setup(t, {reports:[status('RUNNING',10)]});
    if (kind !== 'single') await multipart(f, {
      bytes: twoPart3mf({filament_colour:['#000000','#FEC600'], filament_type:['PETG','PLA']}),
      kind:'published', publishedSelection:{fileIndex:0, plateIndex:0, sliced:kind === 'sliced'},
    });
    const {id} = f.object, runner = f.deps.print.services.runner;
    const propose = runner.proposeFilaments.bind(runner);
    let note;
    runner.proposeFilaments = async input => {
      const answer = structuredClone(await propose(input));
      if (note) for (const tray of answer.trays) tray.manualFeedNote = note;
      return answer;
    };
    runner.estimate = async () => ({...shownSlice('identical'), estimate:{seconds:60, grams:1}, settings:{}, previewSupported:true});
    const choices = async () => {
      if (kind === 'single') return {filament:(await f.service.filamentMenu(id)).filaments.find(t => t.slot === 1)};
      const sheet = await f.service.colourMapping(id);
      return {filaments:[0,1].map(slot => sheet.trays.find(t => t.slot === slot)), filamentsModelVersion:sheet.modelVersion};
    };
    const stale = await choices();
    note = 'Feed the spool through its guide.';
    await assert.rejects(f.service.estimate(id, stale), /loading/i);
    await assert.rejects(f.service.estimate(id), /loading/i);
    const seen = await choices();
    const first = await f.service.estimate(id, seen);
    note = undefined;
    const fresh = await choices();
    const second = await f.service.estimate(id, fresh);
    assert.equal(first.sliceSha256, second.sliceSha256);
    const send = options => f.service.printUnshown(id, {...options, sliceSha256:second.sliceSha256});
    await assert.rejects(send(seen), /loading changed since the preview/, 'the sheet said to load by hand, which no longer holds');
    await assert.rejects(f.service.estimate(id, seen), /loading changed\. Reopen Print/);
    note = 'Feed the spool through its guide.';
    await assert.rejects(send(fresh), /loading/i);
    await assert.rejects(send({}), /loading/i);
    note = 'Feed through the other guide.';
    await assert.rejects(send(seen), /loading/i);
    await assert.rejects(send(await choices()), /changed since the preview/);
    assert.equal(f.runs.length, 0);
    const current = await choices();
    await f.service.estimate(id, current);
    await send(current);
    await f.approve();
    await f.service.settled(id);
    assert.ok(f.runs[0].options.expectedSpools.every(t => t.manualFeed === true && !('manualFeedNote' in t)));
  });
}

test('a single STL rechecks the selected hotend even when the spool and profile stay the same', async t => {
  const f = await setup(t, {reports:[status('RUNNING',10)]});
  const runner = f.deps.print.services.runner;
  const propose = runner.proposeFilaments.bind(runner);
  let changed = false;
  runner.proposeFilaments = async input => {
    const answer = await propose(input);
    for (const tray of answer.trays)
      tray.nozzle = {diameter:0.6,flow:changed?'standard':'high_flow'};
    return answer;
  };
  const run = runner.runBundle;
  runner.runBundle = (...args) => {
    changed = true;
    return run(...args);
  };
  await f.service.print(f.object.id);
  const failed = await f.service.settled(f.object.id);
  assert.equal(changed,true);
  assert.equal(failed.state,'failed');
  assert.match(failed.failure ?? '',/filament or its slicing profile changed/);
});

test('an unchanged spool with a different hotend flow stops the dispatch after slicing', async t => {
  const f = await setup(t, {reports:[status('RUNNING',10)]});
  await multipart(f, {bytes:twoPart3mf(),filaments:[{colour:'#111111'},{colour:'#FFD200'}]});
  const runner = f.deps.print.services.runner;
  let replaced = false;
  const run = runner.runBundle;
  runner.runBundle = (...args) => {
    replaced = true;
    return run(...args);
  };
  runner.proposeFilaments = async ({filaments}) => {
    const mapping = filaments.map(({index})=>({index,slot:27+index}));
    const trays = mapping.map(({index,slot})=>({
      slot, colour:index===1?'#111111':'#FFD200', material:'PLA', filamentId:'GFA00',
      label:'Tool '+index, name:'PLA Basic', feed:'ams', profile:'/p/basic.json', sliceable:true,
      nozzle:{diameter:0.4,flow:index===1 && !replaced?'high_flow':'standard'},
    }));
    return {contract:'counterpart/1',trays,proposal:mapping.map(row=>({...row,verdict:'same-colour'})),mapping,problems:[]};
  };
  await f.service.print(f.object.id);
  const failed = await f.service.settled(f.object.id);
  assert.equal(replaced,true);
  assert.equal(failed.state,'failed');
  assert.match(failed.failure ?? '',/changed before printing started/);
});

test('a spool swapped while slicing stops the dispatch before anything is sent', async t => {
  const f = await setup(t, {reports: [status('RUNNING', 10)]});
  await multipart(f, {bytes: twoPart3mf(), filaments: [{colour: '#111111'}, {colour: '#FFD200'}]});
  const real = f.deps.print.services.runner.filaments;
  let reads = 0;
  f.deps.print.services.runner.filaments = async () => {
    const inventory = await real();
    reads++;
    // The print sheet's estimate reads the spools once and Print once more; the swap comes after both.
    if (reads < 3) return inventory;
    return {trays: inventory.trays.map(tray => tray.slot === 1 ? {...tray, tray_color: 'FF0000FF'} : tray)};
  };
  await f.service.print(f.object.id);
  const failed = await f.service.settled(f.object.id);
  assert.equal(failed.state, 'failed');
  assert.match(failed.failure ?? '', /changed before printing started/);
});

test('a spool swapped while the printer’s question waits is caught before the acceptance is forwarded', async t => {
  const f = await setup(t, {reports: [status('RUNNING', 10)]});
  await multipart(f, {bytes: twoPart3mf(), filaments: [{colour: '#111111'}, {colour: '#FFD200'}]});
  const real = f.deps.print.services.runner.filaments;
  let swapped = false;
  f.deps.print.services.runner.filaments = async () => {
    const inventory = await real();
    return swapped ? {trays: inventory.trays.map(tray => tray.slot === 1 ? {...tray, tray_color: 'FF0000FF'} : tray)} : inventory;
  };
  await f.service.print(f.object.id);
  const question = await until(async () => (await f.service.get(f.object.id)).printConfirmation);
  swapped = true;
  await assert.rejects(f.service.answerPrintConfirmation(f.object.id, question.id, {action: 'accept', content: {confirmed: true}}), /changed before printing started/);
  const settled = await f.service.settled(f.object.id);
  // A safety-check refusal, like the dispatch one: failed, the reason kept, and the phone
  // hears print.not-started so its Live Activity ends instead of cancelling quietly.
  assert.equal(settled.state, 'failed', 'the declined print settles as not started, nothing sent');
  assert.match(settled.failure, /changed before printing started/);
  assert.ok(f.events.some(event => event.type === 'print.not-started'), 'the refusal is announced, not quiet');
});

test('the estimate for a multi-colour model slices with the mapped spools’ profiles', async t => {
  const f = await setup(t, {reports: [status('RUNNING', 10)]});
  await multipart(f, {bytes: twoPart3mf(), filaments: [{colour: '#111111'}, {colour: '#FFD200'}]});
  const estimate = await f.service.estimate(f.object.id);
  assert.equal(estimate.seconds, 3420);
  assert.equal(f.runs[0].estimate.slicer.loadFilaments, '/p/petg.json;/p/pla.json');
  assert.equal(f.runs[0].estimate.slicer.filamentColours, '#000000;#FEC600');
  // The sheet's edited spools slice the estimate too, not the suggestions.
  const {modelVersion} = await f.service.colourMapping(f.object.id);
  const choices = await f.service.filaments(f.object.id);
  const bySlot = slot => choices.find(choice => choice.slot === slot);
  await f.service.estimate(f.object.id, {filaments: [bySlot(254), bySlot(254)], filamentsModelVersion: modelVersion});
  assert.equal(f.runs.at(-1).estimate.slicer.loadFilaments, '/p/ext.json;/p/ext.json');
});

test('an estimate for another printer reads that printer’s spools, not the saved printer’s', async t => {
  const f = await setup(t, {reports: [status('RUNNING', 10)]});
  await multipart(f, {bytes: twoPart3mf(), filaments: [{colour: '#111111'}, {colour: '#FFD200'}]});
  const base = f.deps.print.services;
  const otherRunner = {...base.runner,
    filaments: async () => ({trays: [{slot: 0, loaded: true, tray_color: 'FFFFFFFF', tray_type: 'PLA', tray_info_idx: 'OTHER', resolved_profile_path: '/p/other.json'}]}),
    estimate: async input => { f.runs.push({estimate: input, other: true}); return {estimate: {seconds: 60, grams: 1}, settings: {layers: 10}}; }};
  f.deps.print.destinations.set('other', {...base, runner: otherRunner});
  f.deps.printerCatalog.canonical = id => ['current', 'other'].includes(id) ? id : undefined;
  // The other printer's MCP reports an AMS too (counterpart_printer_info), as the saved one's does.
  const capabilities = f.directory.capabilities.bind(f.directory);
  f.directory.capabilities = id => capabilities(id === 'other' ? 'current' : id);
  const {modelVersion} = await f.service.colourMapping(f.object.id);
  // Automatic matching uses the requested printer's inventory.
  await f.service.estimate(f.object.id, {destinationId: 'other'});
  assert.equal(f.runs.at(-1).other, true);
  assert.equal(f.runs.at(-1).estimate.slicer.loadFilaments, '/p/other.json;/p/other.json');
  assert.equal(f.runs.at(-1).estimate.slicer.filamentColours, '#FFFFFF;#FFFFFF');
  // Explicit choices from that printer validate against its trays, not the saved printer's.
  const tray = {slot: 0, colour: '#FFFFFF', material: 'PLA', filamentId: 'OTHER', destinationId: 'other', name: 'PLA'};
  await f.service.estimate(f.object.id, {destinationId: 'other', filaments: [tray, tray], filamentsModelVersion: modelVersion});
  assert.equal(f.runs.at(-1).estimate.slicer.loadFilaments, '/p/other.json;/p/other.json');
});

test('the mapping and per-colour spools cross both transports (Mac socket and phone HTTP)', async t => {
  const f = await setup(t, {reports: [status('RUNNING', 10)]});
  await multipart(f, {bytes: twoPart3mf(), filaments: [{name: 'body', colour: '#111111'}, {name: 'letters', colour: '#FFD200'}]});
  const dispatch = createControlDispatcher({auth: {}, companionVersion: 'test', objects: f.service});
  const viaSocket = await dispatch('objects.colourMapping', {id: f.object.id});
  assert.deepEqual(viaSocket.filaments.map(x => x.slot), [0, 1]);
  const routes = createObjectRoutes(f.service);
  const server = createServer((request, response) => void routes.handle(request, response, async () => {}, () => undefined));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/v1`;
  const viaHttp = await (await fetch(`${base}/objects/${f.object.id}/colour-mapping`)).json();
  assert.deepEqual(viaHttp, viaSocket);
  const printed = await (await fetch(`${base}/objects/${f.object.id}/print`, {method: 'POST', headers: {'content-type': 'application/json'},
    body: JSON.stringify({filaments: [viaSocket.trays.find(x => x.slot === 1), viaSocket.trays.find(x => x.slot === 0)], filamentsModelVersion: viaSocket.modelVersion})})).json();
  assert.equal(printed.object.state, 'printing');
  await f.approve();
  await f.service.settled(f.object.id);
  assert.deepEqual(f.runs.at(-1).selection.amsMapping, [1, 0]);
});

// #912: the colour sheet's half of the blocked-spool list (the one-colour half is in objects-print.test.mjs).
async function dockedColours(t, blocked, model = {bytes: twoPart3mf(), filaments: [{name: 'body', colour: '#000000'}, {name: 'letters', colour: '#F5A3C7'}]}) {
  const f = await setup(t, {reports: [status('RUNNING', 10)]});
  await multipart(f, model);
  const docks = {now: dockSpools(blocked)}, runner = f.deps.print.services.runner;
  runner.proposeFilaments = blockedSpoolProposals(() => docks.now);
  const dispatch = createControlDispatcher({auth: {}, companionVersion: 'test', objects: f.service});
  const routes = createObjectRoutes(f.service);
  const server = createServer((request, response) => void routes.handle(request, response, async () => {}, () => undefined));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const phone = () => fetch(`http://127.0.0.1:${server.address().port}/v1/objects/${f.object.id}/colour-mapping`);
  /** The mapping, the same on the Mac socket and the phone route. */
  const mapping = async () => {
    const mac = await dispatch('objects.colourMapping', {id: f.object.id});
    const response = await phone();
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), mac);
    return mac;
  };
  /** Neither the preview nor the send gets past the spools, and the MCP's own selection is never used instead. */
  const nothingRuns = async (reason, options = {}) => {
    await assert.rejects(f.service.estimate(f.object.id, options), reason);
    await assert.rejects(f.service.printUnshown(f.object.id, options), reason);
    assert.equal(f.runs.length, 0);
  };
  return {...f, runner, docks, dispatch, phone, mapping, nothingRuns};
}

test('the colour sheet lists blocked docks beside the four that can print, and maps to them once verified (#912)', async t => {
  const f = await dockedColours(t, [2, 3, 5, 7, 9]);
  const mapping = await f.mapping();
  assert.deepEqual(mapping.trays.map(tray => tray.slot), [28, 31, 33, 35]);
  assert.deepEqual(mapping.unavailable, f.docks.now.filter(tray => tray.reason).map(tray => ({...blockedRow(tray), destinationId: 'current'})));
  assert.equal(mapping.unavailable.length, 5);
  assert.ok(!('problem' in mapping));
  assert.ok(!JSON.stringify(mapping).includes('/profiles/'));
  assert.ok(mapping.filaments.every(row => mapping.trays.some(tray => tray.slot === row.slot)), 'only a spool that can print is proposed');
  await f.service.estimate(f.object.id);
  assert.ok(!f.runs.at(-1).estimate.slicer.loadFilaments.includes('dock-5'));

  f.docks.now = dockSpools();
  const recovered = await f.mapping();
  assert.equal(recovered.trays.length, 9);
  assert.deepEqual(recovered.unavailable, []);
  assert.deepEqual(recovered.filaments.map(row => row.slot), [28, 32], 'the pink letters get the pink dock back');
});

test('a missing suggestion can be completed by hand, with the printer checking the final choices', async t => {
  const f = await dockedColours(t, [9]);
  const propose = f.runner.proposeFilaments;
  const message = 'Choose a spool for the letters.';
  f.runner.proposeFilaments = async input => {
    const answer = await propose(input);
    if (!input.chosen) {
      answer.proposal[1] = {index:2, verdict:'none'};
      answer.problems = [{code:'choices-incomplete', index:2, message}];
      delete answer.mapping;
    }
    return answer;
  };
  const mapping = await f.mapping();
  assert.equal(mapping.problem, undefined);
  assert.equal(mapping.filaments[1].note, message);
  assert.deepEqual(mapping.filaments.map(row => row.slot), [28,undefined]);
  await f.nothingRuns({message});
  await f.service.estimate(f.object.id, {filaments: [28,32].map(slot => mapping.trays.find(tray => tray.slot === slot)),
    filamentsModelVersion: mapping.modelVersion});
  assert.deepEqual(f.runs.at(-1).estimate.selection.amsMapping, [28,32]);
});

test('the colour sheet lists a blocked spool the printer knows nothing about, with nothing filled in (#912)', async t => {
  const f = await dockedColours(t, [5]), {name: _name, material: _material, colour: _colour, filamentId: _id, ...dock} = f.docks.now[4];
  f.docks.now[4] = dock;
  const mapping = await f.mapping();
  assert.deepEqual(mapping.unavailable, [{slot: 32, label: 'AMS-3H 5', feed: 'ams', reason: dock.reason, destinationId: 'current'}]);
  assert.equal(mapping.trays.length, 8);
  await f.service.estimate(f.object.id);
  assert.equal(f.runs.length, 1, 'the others still print');
});

test('with every dock blocked the colour sheet keeps its rows and shows the refusal; nothing is sliced or sent (#912)', async t => {
  const f = await dockedColours(t, [1, 2, 3, 4, 5, 6, 7, 8, 9]);
  const mapping = await f.mapping(), reason = f.docks.now[0].reason;
  assert.deepEqual(mapping.filaments.map(row => [row.name, row.verdict, row.slot]), [['body', 'none', undefined], ['letters', 'none', undefined]]);
  assert.deepEqual(mapping.trays, []);
  assert.equal(mapping.unavailable.length, 9);
  assert.equal(mapping.problem, reason);
  assert.ok(mapping.modelVersion);
  await f.nothingRuns({message: reason});
});

test('a sliced file whose material is only on a blocked dock is refused, with the other spools still shown (#912)', async t => {
  const f = await dockedColours(t, [5], {bytes: twoPart3mf({filament_colour: ['#000000', '#F5A3C7'], filament_type: ['PLA', 'PETG']}),
    kind: 'published', publishedSelection: {fileIndex: 0, plateIndex: 0, sliced: true}});
  const mapping = await f.mapping();
  assert.equal(mapping.trays.length, 8);
  assert.deepEqual(mapping.unavailable.map(tray => tray.slot), [32]);
  assert.equal(mapping.problem, f.docks.now[4].reason);
  await f.nothingRuns({message: f.docks.now[4].reason});
});

test('a colour’s spool blocked since it was chosen is refused at the preview, at Print and before dispatch (#912)', async t => {
  const f = await dockedColours(t, []);
  const {trays, modelVersion} = await f.mapping();
  const options = {filaments: [28, 32].map(slot => trays.find(tray => tray.slot === slot)), filamentsModelVersion: modelVersion};
  f.docks.now = dockSpools([5]);
  await f.nothingRuns({message: f.docks.now[4].reason}, options);

  f.docks.now = dockSpools();
  const run = f.runner.runBundle;
  f.runner.runBundle = (...args) => { f.docks.now = dockSpools([5]); return run(...args); };
  await f.service.print(f.object.id, options);
  const failed = await f.service.settled(f.object.id);
  assert.equal(failed.state, 'failed');
  assert.match(failed.failure ?? '', /changed before printing started/);
});

test('malformed or contradictory blocked spools never fall back to the MCP’s own selection (#912)', async t => {
  const f = await dockedColours(t, [5]);
  const answers = f.runner.proposeFilaments, changed = change => async input => { const answer = structuredClone(await answers(input)); change(answer); return answer; };
  for (const [name, reason, change] of [
    ['no reason', /Update bambu-printer-mcp/, answer => { delete answer.unavailable[0].reason; }],
    ['offered and blocked', /conflicting spools/, answer => { answer.unavailable[0].slot = 28; }],
    ['a blocked spool proposed', /conflicting spools/, answer => { answer.proposal[1].slot = 32; }],
    ['a blocked spool mapped', /conflicting spools/, answer => { answer.mapping[1].slot = 32; }],
    ['every spool blocked, without a refusal', /conflicting spools/, answer => { answer.trays = []; answer.proposal = [1, 2].map(index => ({index, verdict: 'none'})); delete answer.mapping; }],
  ]) {
    f.runner.proposeFilaments = changed(change);
    await assert.rejects(f.dispatch('objects.colourMapping', {id: f.object.id}), error => error.code === 'conflict' && reason.test(error.message), name);
    assert.equal((await f.phone()).status, 409, name);
    await f.nothingRuns(reason);
  }
  // Blocked spools and neither a mapping nor a refusal: the MCP's own selection could take one of them.
  f.runner.proposeFilaments = changed(answer => { delete answer.mapping; });
  await f.nothingRuns(/Choose a spool for every colour/);
});

test('"printed" means printed: Print leaves the project printing until the printer reports this job done', async t => {
  const f = await setup(t, {reports: [status('FINISH', 100, {name: 'old job'}), status('PREPARE', 0), status('RUNNING', 3), status('RUNNING', 51), status('FINISH', 100)]});
  const started = await f.service.print(f.object.id);
  assert.match(started.print.printId, /^[0-9a-f-]{36}$/);
  await f.approve();
  const dispatched = await f.service.settled(f.object.id);
  assert.equal(dispatched.state, 'printing');
  assert.equal(dispatched.print.jobName, JOB);
  assert.ok(dispatched.print.dispatchedAt);
  assert.equal(dispatched.print.monitor.phase, 'starting');
  assert.equal(dispatched.print.destinationId, 'current');
  assert.ok(f.events.some(e => e.type === 'print.preparing'));
  assert.equal(f.events.find(e => e.type === 'print.confirm').data.confirmationId.length, 36);
  for (let i = 0; i < 4; i++) await f.tick();
  const done = await until(async () => { const o = await f.service.get(f.object.id); return o.state === 'printed' ? o : undefined; });
  assert.equal(done.print.monitor.endState, 'done');
  assert.equal(done.print.live.state, 'finished');
  assert.equal(done.print.printerStatus.state, 'FINISH');
  await until(() => f.events.some(e => e.type === 'print.done'));
  const types = f.events.map(e => e.type).filter(type => !['print.preparing', 'print.confirm', 'print.status'].includes(type));
  // No camera check here (no model worker): a percentage never says the first layer is down (#630).
  assert.deepEqual(types, ['print.started', 'print.milestone', 'print.done']);
  const frame = f.events.find(e => e.type === 'print.done').frame;
  assert.deepEqual(await readFile(join(f.service.dir(f.object.id), frame)), JPEG);
  await until(async () => (await f.service.get(f.object.id)).print.events.some(e => e.message === 'Done. Take it off the plate.'));
  await until(() => f.session.health().holders === 0);
});

test('a companion restart resumes the monitor of a dispatched print instead of failing it', async t => {
  const f = await setup(t, {reports: [status('RUNNING', 60), status('FINISH', 100)]});
  const printId = '8a2b4c6d-1e3f-4a5b-8c7d-9e0f1a2b3c4d';
  await f.store.update(f.object.id, o => ({...o, state: 'printing', print: {bundleId: '00000000-0000-4000-8000-000000000001', printId, destinationId: 'current',
    destination: {id: 'current', name: 'Bambu Lab P1S'}, dispatchedAt: new Date(f.clock.t - 600_000).toISOString(), jobName: JOB,
    monitor: {phase: 'watching', startedAt: new Date(f.clock.t - 600_000).toISOString(), lastReportAt: new Date(f.clock.t - 5000).toISOString(), milestonesSent: [50], firstLayerSent: true}}}));
  await f.store.recoverInterrupted();
  assert.equal((await f.store.get(f.object.id)).state, 'printing');
  await f.service.resume();
  await f.tick();
  const done = await until(async () => { const o = await f.service.get(f.object.id); return o.state === 'printed' ? o : undefined; });
  assert.equal(done.print.printId, printId);
  await until(() => f.events.some(e => e.type === 'print.done'));
  assert.equal(f.events.filter(e => e.type === 'print.milestone').length, 0, 'no milestone sent twice');
});

test('a restored pause stays one pause until the same job runs and pauses again', async t => {
  const f = await setup(t, {reports: [status('PAUSE', 0), status('RUNNING', 2), status('PAUSE', 3)]});
  const startedAt = new Date(f.clock.t - 90_000).toISOString();
  const observedAt = new Date(f.clock.t - 5000).toISOString();
  const printId = '8a2b4c6d-1e3f-4a5b-8c7d-9e0f1a2b3c4d';
  await f.store.update(f.object.id, o => ({...o, state: 'printing', print: {
    bundleId: '00000000-0000-4000-8000-000000000001', printId, destinationId: 'current',
    destination: {id: 'current', name: 'Fixture'}, dispatchedAt: startedAt, jobName: JOB,
    monitor: {phase: 'watching', startedAt, lastReportAt: observedAt, milestonesSent: [], firstLayerSent: false},
    live: {...status('PAUSE', 0), source: 'counterpart', observedAt},
  }}));
  await f.store.recoverInterrupted();
  await f.service.resume();
  await until(() => f.events.some(e => e.type === 'print.status'));
  const transitions = () => f.events.map(e => e.type).filter(type => ['print.paused','print.resumed'].includes(type));
  assert.deepEqual(transitions(), [], 'reconnecting to the same pause must not send a second alert');
  for (const expected of ['printing', 'paused']) {
    await f.tick();
    await until(async () => (await f.store.get(f.object.id)).print.live.state === expected);
  }
  assert.deepEqual(transitions(), ['print.resumed','print.paused']);
});

test('a print still being prepared at a restart is interrupted, and flagged when it may have reached the printer', async t => {
  const f = await setup(t);
  const bundle = await f.deps.print.services.store.create({stl: STL, prompt: '', backend: 'bambu-printer-mcp'});
  await f.deps.print.services.store.setStatus(bundle.id, 'uncertain', 'dispatch-uncertain');
  await f.store.update(f.object.id, o => ({...o, state: 'printing', print: {bundleId: bundle.id, destinationId: 'current'}}));
  await f.store.recoverInterrupted({keepPrinting: true});
  await f.service.resume();
  const object = await f.service.get(f.object.id);
  assert.equal(object.state, 'failed');
  assert.equal(object.print.uncertain, true);
  await assert.rejects(f.service.print(f.object.id), InvalidStateError);
});

test('print settings reach the slicer and printer; an MCP without them is refused before anything is sliced', async t => {
  const f = await setup(t, {sliceArgs: true, reports: [status('IDLE', 0)]});
  await f.service.print(f.object.id, {quality: 'fine', strength: 'strong', colour: {amsSlot: 1}});
  const run = await until(() => f.runs.at(-1));
  // The person's choice goes to the MCP as chosen; the MCP picks its slicer's numbers.
  assert.deepEqual(run.options.slicer, {loadFilaments: '/p/pla.json', filamentColours: '#FEC600', quality: 'fine', strength: 'strong'});
  assert.deepEqual(run.selection, {model: 'p1s', material: 'PLA', useAms: true, amsSlots: [1], autoMatchAms: false});
  assert.deepEqual((await f.service.get(f.object.id)).print.settings, {quality: 'fine', strength: 'strong', colour: {amsSlot: 1}});
  await f.approve(); await f.service.settled(f.object.id); await f.service.close();
  const g = await setup(t, {reports: [status('IDLE', 0)]});
  await g.service.print(g.object.id, {colour: {auto: true}});
  assert.deepEqual((await until(() => g.runs.at(-1))).selection, {model: 'p1s', material: 'PLA', useAms: true, amsSlots: [1], autoMatchAms: false});
  await g.approve(); await g.service.settled(g.object.id); await g.service.close(); await reset(g);
  const h = await setup(t, {reports: [status('IDLE', 0)]});
  await h.service.print(h.object.id, {colour: {external: true}});
  assert.equal((await until(() => h.runs.at(-1))).selection.useAms, false);
  assert.equal(h.runs.at(-1).options.slicer.loadFilaments, '/p/ext.json');
  await h.approve(); await h.service.settled(h.object.id); await h.service.close();
  const empty = await setup(t);
  await assert.rejects(empty.service.print(empty.object.id, {colour: {amsSlot: 3}}), /chosen spool changed or is unavailable/);
  const old = await setup(t);
  await assert.rejects(old.service.print(old.object.id, {quality: 'draft'}), /Update bambu-printer-mcp to choose quality/);
  await assert.rejects(old.service.estimate(old.object.id, {strength: 'max'}), /Update bambu-printer-mcp to choose strength/);
  assert.equal(old.runs.length, 0);
  // Standard keeps the preset’s quality and strength while still routing the chosen filament.
  await old.service.print(old.object.id, {quality: 'standard', strength: 'standard'});
  assert.deepEqual((await until(() => old.runs.at(-1))).options.slicer, {loadFilaments:'/p/pla.json', filamentColours:'#FEC600'});
  await old.approve();
});

test('an estimate slices exactly as Print would, is shared by identical requests, and is cached per model', async t => {
  const f = await setup(t, {sliceArgs: true});
  const [a, b] = await Promise.all([f.service.estimate(f.object.id, {quality: 'fine'}), f.service.estimate(f.object.id, {quality: 'fine'})]);
  assert.deepEqual(a, b);
  assert.equal(f.runs.filter(run => run.estimate).length, 1);
  assert.equal(a.seconds, 3420);
  assert.equal(a.layerHeightMm, 0.12);
  assert.equal(a.quality, 'fine');
  assert.equal(a.strength, 'standard');
  assert.deepEqual(f.runs.find(run => run.estimate).estimate.slicer, {quality: 'fine', loadFilaments: '/p/pla.json', filamentColours: '#FEC600'});
  await f.service.estimate(f.object.id, {quality: 'fine'});
  assert.equal(f.runs.filter(run => run.estimate).length, 1);
  await writeFile(join(f.service.dir(f.object.id), 'current', 'model.stl'), Buffer.concat([STL, Buffer.from(' ')]));
  await f.service.estimate(f.object.id, {quality: 'fine'});
  assert.equal(f.runs.filter(run => run.estimate).length, 2, 'a new model is sliced again');
  const dispatch = createControlDispatcher({auth: {}, companionVersion: 'test', objects: f.service});
  assert.equal((await dispatch('objects.estimate', {id: f.object.id, quality: 'fine'})).grams, 19.2);
});

test("a designer's 3MF prints with its own settings: the last print's quality and strength never carry over", async t => {
  // Whether the file carries its own settings is the printer MCP's to report (get_slice_settings own_process).
  const f = await setup(t, {sliceArgs: true});
  const runner = f.deps.print.services.runner, asked = [];
  let own = true;
  runner.ownProcess = async input => { asked.push(input.modelPath); return own; };
  await multipart(f, {bytes: twoPart3mf({layer_height: '0.16', sparse_infill_density: '100%', wall_loops: '2'}), kind: 'copy'});
  // The last print (or a saved default) asked for Draft and Strong.
  await f.store.update(f.object.id, o => ({...o, scan: 'scan.3mf', preferences: {printDefaults: {quality: 'draft', strength: 'strong'}}}));
  assert.equal((await f.service.get(f.object.id)).current.ownSettings, undefined, 'not asked yet');
  await f.service.list();
  const listed = await until(async () => (await f.service.get(f.object.id)).current.ownSettings === true ? f.service.get(f.object.id) : undefined);
  assert.equal(listed.current.ownSettings, true);
  assert.deepEqual(asked, [join(f.store.dir(f.object.id), 'current', 'model.3mf')], 'the project file itself, asked once');
  // Rename makes the record visible before the writer finishes publishing its event.
  await until(() => f.events.some(e => e.type === 'project.updated' && e.projectId === f.object.id && e.data.keys.includes('current')));
  await f.service.list();
  assert.equal(asked.length, 1, 'once per file');
  // A sheet that names nothing slices the file's own settings: no layer height, wall or infill override.
  const estimate = await f.service.estimate(f.object.id, {});
  assert.equal(estimate.quality, 'standard');
  assert.equal(estimate.strength, 'standard');
  const sliced = f.runs.find(run => run.estimate).estimate.slicer ?? {};
  for (const key of ['quality', 'strength', 'layerHeightMm', 'wallLoops', 'sparseInfillDensity']) assert.equal(sliced[key], undefined, key);
  // A choice the person makes still applies.
  await f.service.estimate(f.object.id, {quality: 'fine'});
  assert.equal(f.runs.filter(run => run.estimate).at(-1).estimate.slicer.quality, 'fine');
  // A new file is asked again; an MCP that doesn't say leaves it unknown and the saved defaults apply as before.
  own = undefined;
  await writeFile(join(f.store.dir(f.object.id), 'current', 'model.3mf'), twoPart3mf());
  await f.store.update(f.object.id, o => ({...o, current: {model: 'current/model.3mf', renders: []}}));
  await f.service.list();
  await until(() => asked.length === 2);
  assert.equal((await f.service.get(f.object.id)).current.ownSettings, undefined);
  await f.service.estimate(f.object.id, {});
  const {quality, strength} = f.runs.filter(run => run.estimate).at(-1).estimate.slicer;
  assert.deepEqual({quality, strength}, {quality: 'draft', strength: 'strong'}, "an MCP that doesn't say: today's behaviour");
});

test("the own-settings answer belongs to its printer, and another plate of the same file keeps it", async t => {
  const f = await setup(t, {sliceArgs: true});
  const runner = f.deps.print.services.runner, asked = [];
  runner.ownProcess = async input => { asked.push(input.modelPath); return true; };
  await multipart(f, {bytes: twoPart3mf({layer_height: '0.16'}), kind: 'copy'});
  await f.store.update(f.object.id, o => ({...o, scan: 'scan.3mf', preferences: {printDefaults: {quality: 'draft', strength: 'strong'}}}));
  await f.service.list();
  await until(async () => (await f.service.get(f.object.id)).current.ownSettings === true);
  const mine = (await f.service.get(f.object.id)).current.ownSettingsFor;
  assert.match(mine, /^current(@|$)/, 'this printer, with its MCP version');
  // An answer recorded for another printer is not this printer's: the estimate settles this printer's first (from
  // what it already knows about this file, without asking again), and slices with it.
  await f.store.update(f.object.id, o => ({...o, current: {...o.current, ownSettingsFor: 'garage'}}));
  await f.service.estimate(f.object.id, {});
  assert.equal((await f.service.get(f.object.id)).current.ownSettingsFor, mine);
  const {quality} = f.runs.filter(run => run.estimate).at(-1).estimate.slicer;
  assert.equal(quality, undefined, 'this printer\'s answer, settled before the slice, keeps the designer\'s settings');
  assert.equal(asked.length, 1, 'the answer for this file and printer is remembered, not asked again');
  // Updating the MCP (Settings → Printers) may change its decision: the updated MCP is asked again (Codex on #336).
  const capabilities = f.deps.printers.capabilities.bind(f.deps.printers);
  f.deps.printers.capabilities = id => ({...capabilities(id), server: {name: 'bambu-printer-mcp', version: '9.9.9'}});
  await f.service.estimate(f.object.id, {});
  assert.equal(asked.length, 2, 'the updated MCP is asked');
  assert.equal((await f.service.get(f.object.id)).current.ownSettingsFor, 'current@9.9.9');
});

test("the first estimate waits for the own-settings answer; an MCP that can't answer says to update it; a failure or a replaced file is asked again", async t => {
  // Codex on #336: a slice made before the answer used saved Draft/Strong, then Print (with the answer) refused it.
  const f = await setup(t, {sliceArgs: true});
  const runner = f.deps.print.services.runner;
  let answer = () => true, asks = 0;
  runner.ownProcess = async () => { asks++; await new Promise(resolve => setTimeout(resolve, 30)); return answer(); };
  await multipart(f, {bytes: twoPart3mf({layer_height: '0.16'}), kind: 'copy'});
  await f.store.update(f.object.id, o => ({...o, scan: 'scan.3mf', preferences: {printDefaults: {quality: 'draft', strength: 'strong'}}}));
  // The session connects for the question, and only then does the directory know the MCP's version (Codex on #336).
  let known = null;
  const capabilities = f.deps.printers.capabilities.bind(f.deps.printers);
  f.deps.printers.capabilities = id => known ? {...capabilities(id), server: {name: 'bambu-printer-mcp', version: known}} : capabilities(id);
  answer = () => { known = '1.1.65'; return true; };
  const first = await f.service.estimate(f.object.id, {});
  const {quality, strength} = f.runs.filter(run => run.estimate).at(-1).estimate.slicer;
  assert.deepEqual({quality, strength}, {quality: undefined, strength: undefined}, 'the first slice already keeps the designer\'s settings');
  assert.equal(first.ownSettingsUpdate, undefined);
  // An MCP that can't answer: today's behaviour, plus the sheet's line to update it; nothing is recorded.
  const g = await setup(t, {sliceArgs: true});
  g.deps.print.services.runner.ownProcess = async () => 'unsupported';
  await multipart(g, {bytes: twoPart3mf({layer_height: '0.16'}), kind: 'copy'});
  let version = '1.1.61';
  g.deps.printers.capabilities = () => ({server: {name: 'bambu-printer-mcp', version}});
  const old = await g.service.estimate(g.object.id, {});
  assert.equal(old.ownSettingsUpdate, "Update bambu-printer-mcp in Settings → Printers so Counterpart can keep a designer's settings for this file.");
  assert.equal((await g.service.get(g.object.id)).current.ownSettings, undefined);
  // After the person updates the MCP, its answer is asked for again, not the old one's 'unsupported'.
  version = '1.1.65';
  g.deps.print.services.runner.ownProcess = async () => true;
  const updated = await g.service.estimate(g.object.id, {});
  assert.equal(updated.ownSettingsUpdate, undefined);
  assert.equal((await g.service.get(g.object.id)).current.ownSettings, true);
  // A failed call is asked again, never recorded as an answer.
  const h = await setup(t, {sliceArgs: true});
  let fail = true, calls = 0;
  h.deps.print.services.runner.ownProcess = async () => { calls++; if (fail) throw new Error('printer service unreachable'); return true; };
  await multipart(h, {bytes: twoPart3mf({layer_height: '0.16'}), kind: 'copy'});
  await h.service.estimate(h.object.id, {});
  assert.equal((await h.service.get(h.object.id)).current.ownSettings, undefined);
  fail = false;
  await h.service.estimate(h.object.id, {});
  assert.equal(calls, 2);
  assert.equal((await h.service.get(h.object.id)).current.ownSettings, true);
  // A pass that replaces the file while the question is out: the old file's answer is not written onto the new one.
  const k = await setup(t, {sliceArgs: true});
  let release;
  k.deps.print.services.runner.ownProcess = () => new Promise(resolve => { release = resolve; });
  await multipart(k, {bytes: twoPart3mf({layer_height: '0.16'}), kind: 'copy'});
  await k.service.list();
  await until(() => release);
  await writeFile(join(k.store.dir(k.object.id), 'current', 'model.3mf'), Buffer.concat([twoPart3mf(), Buffer.from(' ')]));
  release(true);
  await flush();
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal((await k.service.get(k.object.id)).current.ownSettings, undefined, 'the replaced file is asked about itself');
});

test("an estimate for another printer asks that printer's MCP about the designer's settings, and keeps the saved printer's answer", async t => {
  // Codex on #336: the question, the defaults and the update notice all follow the printer this slice is for.
  const f = await setup(t, {sliceArgs: true});
  const base = f.deps.print.services;
  base.runner.ownProcess = async () => 'unsupported';
  const otherRunner = {...base.runner, ownProcess: async () => true,
    estimate: async input => { f.runs.push({estimate: input, other: true}); return {estimate: {seconds: 60, grams: 1}, settings: {layers: 10}}; }};
  f.deps.print.destinations.set('other', {...base, runner: otherRunner});
  f.deps.printerCatalog.canonical = id => ['current', 'other'].includes(id) ? id : undefined;
  const capabilities = f.directory.capabilities.bind(f.directory);
  f.directory.capabilities = id => capabilities(id === 'other' ? 'current' : id);
  await multipart(f, {bytes: twoPart3mf({layer_height: '0.16'}), kind: 'copy'});
  await f.store.update(f.object.id, o => ({...o, scan: 'scan.3mf', preferences: {printDefaults: {quality: 'draft', strength: 'strong'}}}));
  const other = await f.service.estimate(f.object.id, {destinationId: 'other'});
  const {quality} = f.runs.filter(run => run.other).at(-1).estimate.slicer ?? {};
  assert.equal(quality, undefined, "the other printer's MCP keeps the designer's settings");
  assert.equal(other.ownSettingsUpdate, undefined, "no update notice for a printer whose MCP answers");
  assert.equal((await f.service.get(f.object.id)).current.ownSettings, undefined, "the project's own printer's answer isn't replaced");
  const saved = await f.service.estimate(f.object.id, {});
  assert.match(saved.ownSettingsUpdate, /Update bambu-printer-mcp/, "the saved printer's MCP can't answer: its notice");
});

test('another plate of the same file keeps its own-settings answer; another file clears it', async () => {
  const {selectingPlate} = await import('../dist/objects/plates.js');
  const receipt = (sha256, path) => ({sha256, path, name: path, plates: [{index: 0, name: 'A', sliced: false}, {index: 1, name: 'B', sliced: false}]});
  const object = {id: 'p', kind: 'published', state: 'ready', photos: [], passes: [], files: {original: [], receipts: [receipt('a', 'original/a.3mf'), receipt('b', 'original/b.3mf')]},
    publishedSelection: {fileIndex: 0, plateIndex: 0, sliced: false},
    current: {model: 'original/a.3mf', renders: [], ownSettings: true, ownSettingsFor: 'current'}};
  const samefile = selectingPlate(object, 0, 1);
  assert.equal(samefile.current.ownSettings, true);
  assert.equal(samefile.current.ownSettingsFor, 'current');
  const other = selectingPlate(object, 1, 0);
  assert.equal(other.current.ownSettings, undefined);
  assert.equal(other.current.ownSettingsFor, undefined);
});

test('pause, resume and stop go through the printer\'s mutex and relay its own confirmation to the project', async t => {
  const f = await setup(t, {reports: [status('RUNNING', 10)]});
  await f.service.print(f.object.id);
  await f.approve();
  await f.service.settled(f.object.id);
  await until(() => f.events.some(e => e.type === 'print.started'));
  const pausing = f.service.control(f.object.id, 'pause');
  const question = await until(async () => (await f.service.get(f.object.id)).printConfirmation);
  assert.equal(question.message, 'Confirm pause_print');
  // A second control while the first one's question is open is refused, never queued behind it.
  await assert.rejects(f.service.control(f.object.id, 'cancel'), /still answering the last Pause, Resume or Stop/);
  await f.service.answerPrintConfirmation(f.object.id, question.id, {action: 'accept', content: {confirmed: true}});
  const paused = await pausing;
  assert.equal(paused.printConfirmation, undefined);
  assert.deepEqual(f.calls.find(c => c.name === 'pause_print').context, {bundleId: paused.print.bundleId});
  assert.ok(paused.print.events.some(e => e.message === 'Pause sent.'));
  // A declined confirmation is reported in words; nothing pretends it resumed.
  const resuming = f.service.control(f.object.id, 'resume').then(() => assert.fail('resumed'), error => error);
  const second = await until(async () => (await f.service.get(f.object.id)).printConfirmation);
  await f.service.answerPrintConfirmation(f.object.id, second.id, {action: 'decline'});
  assert.match((await resuming).message, /didn't resume: Not confirmed/);
  await assert.rejects(f.service.control((await f.store.create()).id, 'cancel'), /Nothing of this project is printing/);
});

// Nov 3: a Resume's question outlived its 2-minute call; the dead question then hid Resume until the print ended.
test('a control waits as long as its question can, and a question whose call ended never stays on the project', async t => {
  const f = await setup(t, {reports: [status('RUNNING', 10)], controlEnds: true});
  await f.service.print(f.object.id);
  await f.approve();
  await f.service.settled(f.object.id);
  await until(() => f.events.some(e => e.type === 'print.started'));
  const resuming = f.service.control(f.object.id, 'resume').then(() => assert.fail('resumed'), error => error);
  const question = await until(async () => (await f.service.get(f.object.id)).printConfirmation);
  assert.ok(f.calls.find(c => c.name === 'resume_print').timeoutMs > 600000, 'the call outlasts the 10-minute question');
  f.endControl();
  assert.match((await resuming).message, /didn't resume/);
  assert.equal((await f.service.get(f.object.id)).printConfirmation, undefined);
  // A question an older companion left behind: answering it takes it off the project.
  await f.store.update(f.object.id, o => ({...o, printConfirmation: question}));
  await assert.rejects(f.service.answerPrintConfirmation(f.object.id, question.id, {action: 'accept', content: {confirmed: true}}), /no longer waiting/);
  assert.equal((await f.service.get(f.object.id)).printConfirmation, undefined);  // An expired one can't be answered at all; a restart takes it away.
  await f.store.update(f.object.id, o => ({...o, printConfirmation: {...question, expiresAtMs: Date.now() - 1}}));
  await f.service.resume();
  assert.equal((await f.service.get(f.object.id)).printConfirmation, undefined);
});

test('the camera route serves one frame per 3 s to every viewer, and 404s a printer without a camera', async t => {
  const f = await setup(t, {reports: [status('IDLE', 0)]});
  const routes = createObjectRoutes(f.service);
  const server = createServer((request, response) => void routes.handle(request, response, async () => {}, () => undefined));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/v1`;
  const [one, two] = await Promise.all([fetch(`${base}/objects/${f.object.id}/camera.jpg`), fetch(`${base}/objects/printers/current/camera.jpg`)]);
  assert.equal(one.status, 200);
  assert.equal(two.status, 200);
  assert.equal(one.headers.get('content-type'), 'image/jpeg');
  assert.ok(Date.parse(one.headers.get('x-captured-at')));
  assert.deepEqual(Buffer.from(await one.arrayBuffer()), JPEG);
  assert.equal(f.calls.filter(c => c.name === 'camera_snapshot').length, 1);
  assert.equal((await fetch(`${base}/objects/printers/nope/camera.jpg`)).status, 404);
  const settings = await fetch(`${base}/settings`, {method: 'PATCH', headers: {'content-type': 'application/json'}, body: JSON.stringify({milestones: '25-50-75'})});
  assert.deepEqual(await settings.json(), {settings: {milestones: '25-50-75', notifications: {mac: {}, devices: {}}, general: {autoUpdateMcps: true}}});
  assert.deepEqual(await (await fetch(`${base}/settings`)).json(), {settings: {milestones: '25-50-75', notifications: {mac: {}, devices: {}}, general: {autoUpdateMcps: true}}});
  assert.equal((await fetch(`${base}/settings`, {method: 'PATCH', headers: {'content-type': 'application/json'}, body: JSON.stringify({milestones: '33'})})).status, 400);
  const blind = await setup(t, {tools: ['counterpart_printer_info', 'counterpart_print_progress']});
  await assert.rejects(blind.service.camera(blind.object.id), error => error.reason === 'no-camera');
});

// #758 review (P2, #638): the "can't follow" print closes the question as stored, so Not printed can't bring it back.
test('a print sent to a printer Counterpart can\'t follow closes the open question for good, through Not printed too', async t => {
  const f = await setup(t, {reports: [status('RUNNING', 1)]});
  f.deps.print.services.runner.runBundle = async (store, id) => { await store.setStatus(id, 'printed'); return {manifest: await store.read(id), result: {dispatch: {}}}; };
  const askId = '00000000-0000-4000-8000-000000000758';
  await f.store.update(f.object.id, o => ({...o, state: 'needs-closeup', question: {closeup: 'the clip'},
    ask: {id: askId, question: 'Can you take a close-up of the clip?', answers: ['camera', 'photos', 'best-guess'], status: 'open', askedAtMs: 1}}));
  await f.service.print(f.object.id);
  const sent = await f.service.settled(f.object.id);
  assert.equal(sent.state, 'sent');
  const stored = await f.store.get(f.object.id);
  assert.equal(stored.ask.status, 'answered', 'closed where it is kept, not only when read');
  assert.equal(stored.question, undefined);
  const notPrinted = await f.service.setStatus(f.object.id, 'not-printed');
  assert.equal(notPrinted.state, 'ready');
  assert.equal(notPrinted.ask.status, 'answered', 'Not printed doesn\'t reopen a question nobody can answer');
  assert.equal(notPrinted.ask.id, askId);
});

test('a project stored printed with an open question stays closed when marked Not printed', async t => {
  const f = await setup(t, {reports: [status('RUNNING', 1)]});
  await f.store.update(f.object.id, o => ({...o, state: 'printed', question: {closeup: 'the hooks'},
    ask: {id: '00000000-0000-4000-8000-000000000759', question: 'Can you take a close-up of the hooks?', answers: ['camera'], status: 'open', askedAtMs: 1}}));
  const notPrinted = await f.service.setStatus(f.object.id, 'not-printed');
  assert.deepEqual([notPrinted.state, notPrinted.ask.status, notPrinted.question], ['ready', 'answered', undefined]);
  assert.equal((await f.store.get(f.object.id)).ask.status, 'answered');
});

test('a print whose job the printer can\'t identify is "sent", never "printed"; one named after our file is adopted', async t => {
  const f = await setup(t, {reports: [status('RUNNING', 1)]});
  f.deps.print.services.runner.runBundle = async (store, id) => { await store.setStatus(id, 'printed'); return {manifest: await store.read(id), result: {dispatch: {}}}; };
  await f.service.print(f.object.id);
  const sent = await f.service.settled(f.object.id);
  assert.equal(sent.state, 'sent');
  assert.ok(sent.print.dispatchedAt);
  assert.equal(sent.print.uncertain, true, 'printing it again needs a check');
  assert.equal(sent.print.monitor, undefined);
  assert.equal(f.events.at(-1).type, 'print.sent');
  await assert.rejects(f.service.print(f.object.id), InvalidStateError);

  const named = await setup(t, {reports: [status('IDLE', 0, {name: 'old'}), {state: 'printing', job: {name: 'checked-77-sliced', progress: 2}, problems: []},
    {state: 'finished', job: {name: 'checked-77-sliced', progress: 100}, problems: []}]});
  named.deps.print.services.runner.runBundle = async (store, id) => { await store.setStatus(id, 'printed'); return {manifest: await store.read(id), result: {dispatch: {fileBase: 'sliced'}}}; };
  await named.service.print(named.object.id);
  const watching = await named.service.settled(named.object.id);
  assert.equal(watching.state, 'printing');
  assert.equal(watching.print.fileBase, 'sliced');
  for (let i = 0; i < 2; i++) await named.tick();
  const done = await until(async () => { const o = await named.service.get(named.object.id); return o.state === 'printed' ? o : undefined; });
  assert.equal(done.print.jobName, 'checked-77-sliced');

  const never = await setup(t, {reports: [status('IDLE', 0, {name: 'old'})]});
  never.deps.print.services.runner.runBundle = async (store, id) => { await store.setStatus(id, 'printed'); return {manifest: await store.read(id), result: {dispatch: {fileBase: 'sliced'}}}; };
  await never.service.print(never.object.id);
  await never.service.settled(never.object.id);
  for (let i = 0; i < 70 && (await never.service.get(never.object.id)).print.monitor.phase !== 'ended'; i++) await never.tick();
  const ended = await until(async () => { const o = await never.service.get(never.object.id); return o.state === 'sent' ? o : undefined; });
  assert.equal(ended.print.monitor.endState, 'sent');
  // The monitor persists the terminal state before it publishes the event.
  // Require both, allowing the asynchronous publish to complete.
  await until(() => never.events.find(e => e.type === 'print.sent'));
  assert.equal(never.events.some(e => e.type === 'print.not-started'), false, 'no identity: not seeing it proves nothing');
});

test('a print handed to Bambu Connect is "sent" at once: the person finishes it on the Mac', async t => {
  const f = await setup(t, {reports: [status('RUNNING', 1)], route: {mode: 'bambu_connect', type: 'cloud'}});
  f.deps.print.services.runner.runBundle = async (store, id) => { await store.setStatus(id, 'printed'); return {manifest: await store.read(id), result: {dispatch: {jobName: 'x', fileBase: 'x'}}}; };
  await f.service.print(f.object.id);
  const sent = await f.service.settled(f.object.id);
  assert.equal(sent.state, 'sent');
  assert.equal(sent.print.sentVia, 'bambu-connect');
});

test('Stop, Pause and Resume carry no route: the printer service controls over the connection it printed with', async t => {
  const f = await setup(t, {controlsRoute: true, reports: [status('RUNNING', 10)], route: {mode: 'bambu_network', type: 'lan'}});
  await f.service.print(f.object.id);
  await f.approve();
  await f.service.settled(f.object.id);
  await until(() => f.events.some(e => e.type === 'print.started'));
  const stopping = f.service.control(f.object.id, 'cancel');
  await f.approve();
  await stopping;
  const args = f.calls.find(c => c.name === 'cancel_print').args;
  assert.equal(args.connection_mode, undefined);
  assert.equal(args.connection_type, undefined);
});

test('a Bambu Connect choice copied into printer-handoff.json no longer decides anything: the MCP\'s route does', async t => {
  const f = await setup(t, {reports: [status('RUNNING', 1)], route: {mode: 'bambu_network', type: 'lan'}});
  f.deps.print.services.selection = {...f.deps.print.services.selection, connectionMode: 'bambu_connect'};
  f.deps.print.services.runner.runBundle = async (store, id) => { await store.setStatus(id, 'printed'); return {manifest: await store.read(id), result: {dispatch: {jobName: 'x', fileBase: 'x'}}}; };
  await f.service.print(f.object.id);
  const settled = await f.service.settled(f.object.id);
  assert.notEqual(settled.print.sentVia, 'bambu-connect');
});

test('switching routes clears the previous advisory and immediately allows a fresh report', async t => {
  const printAdvisory = {code: 'authorization-control-active', message: 'Authorization Control is active.'};
  const idle = status('IDLE', 0);
  const advised = {...idle, printAdvisory};
  const f = await setup(t, {route: {mode: 'lan_mqtt_ftps', type: 'lan'}, reports: [advised, advised, idle, idle, advised]});
  const listed = () => f.service.printers().destinations[0];
  await f.directory.refresh('current');
  assert.deepEqual(listed().printAdvisory, printAdvisory);
  await f.service.printRoute('current', 'cloud');
  assert.equal(listed().printAdvisory, undefined);
  await f.directory.refresh('current');
  assert.equal(listed().state, 'ready');
  assert.equal(listed().printAdvisory, undefined);
  await f.service.printRoute('current', 'developer');
  await f.directory.refresh('current');
  assert.deepEqual(listed().printAdvisory, printAdvisory);
});

test('Settings -> Printers reads and changes the MCP\'s own route, and has none to show for an MCP without one', async t => {
  const f = await setup(t, {route: {mode: 'bambu_network', type: 'lan'}});
  const read = await f.service.printRoute('current');
  assert.equal(read.route, 'lan');
  assert.deepEqual(read.options.map(option => option.label), ['Local network', 'Bambu Cloud', 'Local network, Developer Mode'], 'the MCP words each connection');
  const cloud = await f.service.printRoute('current', 'cloud');
  assert.deepEqual([cloud.route, cloud.mode, cloud.type], ['cloud', 'bambu_network', 'cloud']);
  // Developer Mode is a route Counterpart never had to know about: the MCP names and words it.
  const developer = await f.service.printRoute('current', 'developer');
  assert.deepEqual([developer.route, developer.mode], ['developer', 'lan_mqtt_ftps']);
  assert.match(developer.options.find(option => option.id === 'developer').controls, /straight to the printer/);
  assert.deepEqual(f.calls.filter(c => c.name === 'counterpart_print_route').map(c => c.args?.route), [undefined, 'cloud', 'developer']);
  await assert.rejects(f.service.printRoute('elsewhere'));
  const none = await setup(t, {});
  assert.equal(await none.service.printRoute('current'), undefined);
  // An MCP from before options still shows its two choices.
  const older = await setup(t, {route: {mode: 'bambu_network', type: 'lan', legacy: true}});
  const legacy = await older.service.printRoute('current');
  assert.deepEqual([legacy.route, legacy.choices, legacy.options], ['lan', ['lan', 'cloud'], undefined]);
});

// The phone's Settings -> Printers: the same printers.route and printers.chooseMcp the Mac uses, over HTTPS.
test('the phone reads and changes a printer\'s connection and MCP, never while it prints, and only with settings scope', async t => {
  const f = await setup(t, {reports: [status('IDLE', 0)], route: {mode: 'bambu_network', type: 'lan'}});
  const chosen = [];
  let setupBusy = false;
  const {PrinterSetupError} = await import('../dist/printing/setup.js');
  const printerSetup = {async chooseMcp(destinationId, backend) {
    if (destinationId !== 'current') throw new PrinterSetupError('not-found', 'That printer is no longer there.');
    if (setupBusy) throw new PrinterSetupError('conflict', 'This printer is printing. Change its MCP when the print finishes.');
    chosen.push(backend); return {destinationId: 'clone-1'};
  }};
  const routes = createObjectRoutes(f.service, {printerSetup});
  const scopes = [];
  let denied = [];
  const server = createServer((request, response) => void routes.handle(request, response, async scope => {
    scopes.push(scope);
    if (denied.includes(scope)) throw Object.assign(new Error('forbidden'), {name: 'RemoteAuthFailure'});
  }, () => undefined).catch(error => { response.statusCode = error.name === 'RemoteAuthFailure' ? 403 : 500; response.end(); }));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/v1/objects/printers`;
  const call = async (method, path, body) => {
    const response = await fetch(base + path, {method, headers: {'content-type': 'application/json'}, ...(body !== undefined ? {body: JSON.stringify(body)} : {})});
    const text = await response.text();
    return {status: response.status, json: text ? JSON.parse(text) : undefined};
  };

  const read = await call('GET', '/current/route');
  assert.equal(read.status, 200);
  assert.equal(read.json.route.route, 'lan');
  assert.deepEqual(read.json.route.options.map(option => option.id), ['lan', 'cloud', 'developer'], 'the MCP\'s own options, as on the Mac');
  assert.deepEqual(scopes, ['printer-handoff:use']);
  scopes.length = 0;
  const cloud = await call('PUT', '/current/route', {route: 'cloud'});
  assert.equal(cloud.status, 200);
  assert.deepEqual([cloud.json.route.route, cloud.json.route.type], ['cloud', 'cloud']);
  assert.deepEqual(scopes, ['printer-handoff:use', 'projects:write'], 'a change needs settings as well as printing');
  // Bad bodies, extra keys, and a token that can print but not change settings.
  for (const body of [{}, {route: 'Cloud!'}, {route: 'cloud', destinationId: 'current'}, {route: 'cloud', extra: 1}, []])
    assert.equal((await call('PUT', '/current/route', body)).status, 400, JSON.stringify(body));
  assert.equal((await call('POST', '/current/route', {route: 'lan'})).status, 200, 'the existing Android POST alias remains supported');
  denied = ['projects:write'];
  assert.equal((await call('PUT', '/current/route', {route: 'lan'})).status, 403);
  assert.equal((await call('PUT', '/current/mcp', {backend: 'mcp-3d-printer-server'})).status, 403);
  denied = [];
  assert.equal((await call('GET', '/elsewhere/route')).status, 404);

  // A project printing there: the connection stays as it is (409), and the MCP call is never made.
  await f.store.update(f.object.id, o => ({...o, state: 'printing'}));
  const before = f.calls.filter(c => c.name === 'counterpart_print_route').length;
  const refused = await call('PUT', '/current/route', {route: 'lan'});
  assert.equal(refused.status, 409);
  assert.match(refused.json.error.message, /printing/);
  assert.equal(f.calls.filter(c => c.name === 'counterpart_print_route').length, before);
  await f.store.update(f.object.id, o => ({...o, state: 'ready'}));
  // A print started outside Counterpart since the last read (the cache still says ready): the change reads the
  // printer live and is refused too, without calling the MCP's route tool.
  assert.equal(await f.directory.printing('current'), false);
  f.queue.splice(0, f.queue.length, status('RUNNING', 4));
  const outside = f.calls.filter(c => c.name === 'counterpart_print_route').length;
  assert.equal((await call('PUT', '/current/route', {route: 'lan'})).status, 409);
  assert.equal(f.calls.filter(c => c.name === 'counterpart_print_route').length, outside);
  f.queue.splice(0, f.queue.length, status('IDLE', 0));
  assert.equal((await call('PUT', '/current/route', {route: 'cloud'})).status, 200, 'and allowed once it is idle again');

  // Printer MCP: the companion's own chooseMcp, its refusals as HTTP statuses.
  const mcp = await call('PUT', '/current/mcp', {backend: 'mcp-3d-printer-server'});
  assert.deepEqual([mcp.status, mcp.json, chosen], [200, {destinationId: 'clone-1'}, ['mcp-3d-printer-server']]);
  setupBusy = true;
  assert.equal((await call('PUT', '/current/mcp', {backend: 'bambu-printer-mcp'})).status, 409);
  setupBusy = false;
  assert.equal((await call('PUT', '/elsewhere/mcp', {backend: 'bambu-printer-mcp'})).status, 404);
  assert.equal((await call('PUT', '/current/mcp', {backend: 'octoprint'})).status, 400);
  assert.equal((await call('GET', '/current/mcp')).status, 405);

  // An MCP without the choice: null to read, and nothing to change.
  const none = await setup(t, {});
  const plain = createObjectRoutes(none.service);
  const other = createServer((request, response) => void plain.handle(request, response, async () => {}, () => undefined));
  await new Promise(resolve => other.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => other.close(resolve)));
  const otherBase = `http://127.0.0.1:${other.address().port}/v1/objects/printers/current`;
  assert.deepEqual(await (await fetch(`${otherBase}/route`)).json(), {route: null});
  assert.equal((await fetch(`${otherBase}/route`, {method: 'PUT', body: JSON.stringify({route: 'cloud'})})).status, 409);
  assert.equal((await fetch(`${otherBase}/mcp`, {method: 'PUT', body: JSON.stringify({backend: 'bambu-printer-mcp'})})).status, 503, 'a companion without printer setup says so');

  // The Mac's own path refuses mid-print the same way.
  await f.store.update(f.object.id, o => ({...o, state: 'printing'}));
  await assert.rejects(f.service.printRoute('current', 'lan'), InvalidStateError);
  assert.equal((await f.service.printRoute('current')).route, 'cloud', 'reading is fine while it prints');
});

test('status.get says whether this companion has the phone\'s printer choices', async t => {
  const f = await setup(t, {});
  const auth = {transport: 'lan', listDevices: async () => []};
  const without = createControlDispatcher({auth, companionVersion: 'test', objects: f.service});
  assert.equal((await without('status.get', {})).capabilities.printerChoices, false);
  const withSetup = createControlDispatcher({auth, companionVersion: 'test', objects: f.service, printerSetup: {chooseMcp: async () => ({destinationId: 'current'})}});
  assert.equal((await withSetup('status.get', {})).capabilities.printerChoices, true);
});

// Nov 3: Bambu Handy resumed a pick after Counterpart's Resume was refused, and the activity said "Printing again."
test('a resume Counterpart did not send is logged as outside Counterpart; its own Resume keeps "Printing again."', async t => {
  const f = await setup(t, {reports: [status('RUNNING', 10)]});
  await f.service.print(f.object.id);
  await f.approve();
  await f.service.settled(f.object.id);
  await until(() => f.events.some(e => e.type === 'print.started'));
  const lines = async () => (await f.service.get(f.object.id)).print.events.map(e => e.message);
  const step = async (report, line) => {
    const before = (await lines()).length;
    f.queue.length = 0; f.queue.push(report);
    // The second pause must be observed before Resume; the first pause's identical text is not a receipt.
    await until(async () => { await f.tick(); return (await lines()).slice(before).includes(line) ? true : undefined; });
  };
  await step(status('PAUSE', 20), 'The printer paused it.');
  await step(status('RUNNING', 30), 'Resumed outside Counterpart (on the printer or another app).');
  assert.equal((await lines()).includes('Printing again.'), false);

  await step(status('PAUSE', 40), 'The printer paused it.');
  const resuming = f.service.control(f.object.id, 'resume');
  const question = await until(async () => (await f.service.get(f.object.id)).printConfirmation);
  await f.service.answerPrintConfirmation(f.object.id, question.id, {action: 'accept', content: {confirmed: true}});
  await resuming;
  await step(status('RUNNING', 50), 'Printing again.');
});

test('an MCP that reports AMS trays in the counterpart/1 slots shape (mcp-3D-printer-server) gets filament choices like bambu-printer-mcp', async t => {
  const info = {contract: 'counterpart/1', server: {name: 'mcp-3d-printer-server', version: '1.2.26'}, printer: {kind: 'bambu', host: '192.0.2.1', model: 'P1S'},
    capabilities: {progress: true, layers: true, camera: 'none', filaments: 'ams', pause: true, resume: true, cancel: true, print3mf: true, gcode: true}};
  const profile = '/Applications/BambuStudio.app/Contents/Resources/profiles/BBL/filament/Bambu PLA Basic @BBL P1S 0.4 nozzle.json';
  const f = await setup(t, {backend: 'mcp-3d-printer-server', info, tools: ['counterpart_print_progress', 'get_printer_filaments', 'counterpart_printer_info', 'slice_stl'], slots: [
    {id: '0', material: 'PLA', color: '#000000', name: 'PLA Basic PLA #000000', source: 'printer', profile},
    {id: '1', material: 'PLA', color: '#FEC600', name: 'PLA Basic PLA #fec600', source: 'printer', profile},
    {id: '9', material: 'PLA', color: 'yellow', source: 'printer', profile},
    {id: 'ext', material: 'PETG', color: '#FFFFFF', source: 'unknown', profile: 'relative.json'}]});
  // The runner reads get_printer_filaments through the MCP; here it answers in the contract's slots shape.
  const runner = f.deps.print.services.runner;
  runner.backend = 'mcp-3d-printer-server';
  runner.filaments = async () => ({slots: f.slots});
  const choices = await f.service.filaments(f.object.id);
  assert.deepEqual(choices.map(choice => [choice.slot, choice.colour, choice.material, !!choice.suggested]), [[0, '#000000', 'PLA', true], [1, '#FEC600', 'PLA', false]],
    'well-formed trays only: a colour name or a relative profile is dropped');
});

test('a spool the MCP names with an eight-digit colour round-trips as the same spool; nothing loaded refuses in the MCP\'s words (Codex, #341)', async t => {
  const f = await setup(t, {reports: [status('RUNNING', 10)]});
  await multipart(f, {bytes: twoPart3mf(), filaments: [{colour: '#000000'}, {colour: '#FEC600'}]});
  const runner = f.deps.print.services.runner;
  runner.filaments = async () => ({slots: [
    {id: '0', material: 'PLA', color: '#000000FF', name: 'Black PLA Basic', label: 'A1', source: 'printer', profile: '/p/pla.json'},
    {id: '1', material: 'PLA', color: '#FEC600FF', name: 'Sunflower Yellow PLA Basic', label: 'A2', source: 'printer', profile: '/p/pla.json'}]});
  const mapping = await f.service.colourMapping(f.object.id);
  assert.deepEqual(mapping.trays.map(tray => tray.colour), ['#000000FF', '#FEC600FF'], 'the MCP\'s colour, unchanged, is the spool\'s identity');
  await f.service.estimate(f.object.id, {filaments: [mapping.trays[0], mapping.trays[1]], filamentsModelVersion: mapping.modelVersion});
  assert.equal(f.runs.at(-1).estimate.slicer.filamentColours, '#000000;#FEC600', 'the slicer still gets #RRGGBB');
  // The same spools through the requests the clients send (control socket and phone HTTP share these schemas).
  const dispatch = createControlDispatcher({auth: {}, companionVersion: 'test', objects: f.service});
  // The request schema refuses invalid parameters with `invalid-request` before the service sees them.
  const viaSocket = await dispatch('objects.estimate', {id: f.object.id, filaments: [mapping.trays[0], mapping.trays[1]], filamentsModelVersion: mapping.modelVersion});
  assert.equal(viaSocket.seconds, 3420, 'an eight-digit spool is a valid choice through the request schema');
  await assert.rejects(dispatch('objects.estimate', {id: f.object.id, filaments: [{...mapping.trays[0], colour: 'black'}, mapping.trays[1]], filamentsModelVersion: mapping.modelVersion}),
    error => error.code === 'invalid-request', 'only a colour in the MCP\'s hex format');
  // The MCP's refusal is never read by its code to fall back: it reaches the person as the MCP says it.
  runner.filaments = async () => ({slots: []});
  await assert.rejects(f.service.estimate(f.object.id, {}), /No filament is loaded/);
});

test('a control is sent only while the printer is still printing this project\'s job', async t => {
  const f = await setup(t, {reports: [status('RUNNING', 10)]});
  await f.service.print(f.object.id);
  await f.approve();
  await f.service.settled(f.object.id);
  await until(() => f.events.some(e => e.type === 'print.started'));
  f.queue.length = 0;
  f.queue.push({state: 'printing', job: {name: 'someone else', progress: 3}, problems: []});
  await assert.rejects(f.service.control(f.object.id, 'cancel'), /isn't printing A mic mount for the stand any more, so nothing was sent/);
  assert.equal(f.calls.filter(c => c.name === 'cancel_print').length, 0);
});

test('"What\'s loaded?" on Bambu prints from a spool of that material with its profile, and never slices it with another material\'s', async t => {
  const f = await setup(t);
  // A loaded PETG spool: print from it with its own profile.
  await f.service.print(f.object.id, {colour: {material: 'petg'}});
  const run = await until(() => f.runs.at(-1));
  assert.deepEqual(run.selection, {model: 'p1s', material: 'PETG', useAms: true, amsSlots: [0], autoMatchAms: false});
  assert.equal(run.options.slicer.loadFilaments, '/p/petg.json');
  await f.approve();
  await f.service.settled(f.object.id);
  // No spool reports ASA: refused with what to do, nothing sliced or sent (the preset would slice it as PLA).
  const g = await setup(t);
  await assert.rejects(g.service.print(g.object.id, {colour: {material: 'ASA'}}), /does not report a ASA spool on this feed/);
  assert.equal(g.runs.length, 0);
  assert.equal((await g.service.get(g.object.id)).state, 'ready');
  assert.equal(g.directory.capabilities('current').materialChoice, true);
});

test('an event\'s frame is served from the project folder, and every object carries its status line', async t => {
  const f = await setup(t);
  const eventId = '00000000-0000-4000-8000-000000000011', printId = '8a2b4c6d-1e3f-4a5b-8c7d-9e0f1a2b3c4d';
  await mkdir(join(f.service.dir(f.object.id), 'prints', printId, 'frames'), {recursive: true});
  await writeFile(join(f.service.dir(f.object.id), 'prints', printId, 'frames', `${eventId}.jpg`), JPEG);
  const routes = createObjectRoutes(f.service);
  const scopes = [];
  const server = createServer((request, response) => void routes.handle(request, response, async scope => { scopes.push(scope); }, () => undefined));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/v1/objects/${f.object.id}`;
  const frame = await fetch(`${base}/prints/${printId}/frames/${eventId}.jpg`);
  assert.equal(frame.status, 200);
  assert.deepEqual(Buffer.from(await frame.arrayBuffer()), JPEG);
  assert.equal((await fetch(`${base}/prints/${printId}/frames/00000000-0000-4000-8000-000000000012.jpg`)).status, 404);
  assert.equal((await fetch(`${base}/prints/../frames/x.jpg`)).status, 404);
  assert.deepEqual(scopes, ['projects:read', 'projects:read']);
  const {object} = await (await fetch(base)).json();
  assert.deepEqual(object.status, {phase: 'ready', text: 'Ready to print', symbol: 'checkmark.seal', tint: 'accent'});
});

test('a Done project prints again without "checked", with copies, and comes back Done; hiding keeps Done', async t => {
  const f = await setup(t, {copies: true, reports: [status('PREPARE', 0), status('RUNNING', 3), status('RUNNING', 51), status('FINISH', 100)]});
  // It was printed elsewhere (or sent) and marked Works by hand: an old uncertain flag doesn't stop a reprint.
  await f.store.update(f.object.id, o => ({...o, state: 'sent', print: {bundleId: 'old', uncertain: true}}));
  const marked = await f.service.setStatus(f.object.id, 'works');
  assert.deepEqual([marked.state, marked.print.uncertain], ['confirmed', undefined]);
  const {objectStatus} = await import('../dist/events/words.js');
  assert.equal(objectStatus(marked).text, 'Done · it works');
  // Hide from Home keeps Done, and showing it again leaves it Done.
  const {projectStatus} = await import('../dist/objects/service.js');
  const hidden = await f.service.setArchived(f.object.id, true);
  assert.deepEqual([hidden.archived, hidden.state, projectStatus(hidden)], [true, 'confirmed', 'works']);
  const shown = await f.service.setArchived(f.object.id, false);
  assert.deepEqual([shown.archived, shown.state], [undefined, 'confirmed']);
  // Print two more.
  const printing = await f.service.print(f.object.id, {copies: 2});
  assert.equal(printing.state, 'printing');
  const run = await until(() => f.runs.find(entry => entry.id === printing.print.bundleId));
  assert.equal(run.options.slicer.repetitions, 2);
  assert.equal(printing.print.settings.copies, 2);
  await f.approve();
  await f.service.settled(f.object.id);
  for (let i = 0; i < 4; i++) await f.tick();
  const done = await until(async () => { const o = await f.service.get(f.object.id); return o.print?.monitor?.phase === 'ended' ? o : undefined; });
  assert.equal(done.state, 'confirmed', 'a known-good part is still known-good');
  assert.equal(projectStatus(done), 'works');
});

test('after changes, the next finished print asks "Did it fit?" again: needs-changes ends with it', async t => {
  const f = await setup(t, {reports: [status('PREPARE', 0), status('RUNNING', 3), status('RUNNING', 51), status('FINISH', 100)]});
  await f.store.update(f.object.id, o => ({...o, state: 'printed'}));
  const marked = await f.service.setStatus(f.object.id, 'needs-changes');
  const {projectStatus} = await import('../dist/objects/service.js');
  assert.equal(projectStatus(marked), 'needs-changes');
  await f.service.print(f.object.id);
  await f.approve();
  await f.service.settled(f.object.id);
  for (let i = 0; i < 4; i++) await f.tick();
  const done = await until(async () => { const o = await f.service.get(f.object.id); return o.print?.monitor?.phase === 'ended' ? o : undefined; });
  assert.deepEqual([done.state, done.outcome, projectStatus(done)], ['printed', undefined, 'printed']);
});

test('copies reach the estimate and the print only where the MCP takes them, and the flag says so', async t => {
  const f = await setup(t, {sliceArgs: true});
  // This fixture's slice_stl has no repetitions: refused with the update, before anything is sliced.
  await assert.rejects(f.service.estimate(f.object.id, {copies: 2}), /copies/);
  await assert.rejects(f.service.print(f.object.id, {copies: 2}), /copies/);
  assert.equal(f.service.printCopiesAvailable, false);
  const estimate = await f.service.estimate(f.object.id, {});
  assert.equal('copies' in estimate, false);
  // An MCP that takes repetitions: the estimate covers every copy.
  const g = await setup(t, {copies: true});
  assert.equal(g.service.printCopiesAvailable, true);
  const two = await g.service.estimate(g.object.id, {copies: 2});
  assert.equal(two.copies, 2);
  assert.equal(g.runs.at(-1).estimate.slicer.repetitions, 2);
});

test('one copy named is sent as repetitions 1, so it overrides a printer profile set to 3, on Print and on Estimate', async t => {
  // The printer-handoff runner merges the profile's slicer under these overrides (printer-handoff.test.mjs checks that 1 wins).
  const f = await setup(t, {copies: true, reports: [status('PREPARE', 0), status('RUNNING', 3), status('FINISH', 100)]});
  await f.service.estimate(f.object.id, {copies: 1});
  assert.equal(f.runs.at(-1).estimate.slicer.repetitions, 1);
  // Not the cached answer for "nothing named": that one is the profile's own count.
  await f.service.estimate(f.object.id, {});
  assert.equal(f.runs.at(-1).estimate.slicer?.repetitions, undefined);
  const printing = await f.service.print(f.object.id, {copies: 1});
  const run = await until(() => f.runs.find(entry => entry.id === printing.print.bundleId));
  assert.equal(run.options.slicer.repetitions, 1);
  assert.equal(printing.print.settings?.copies, 1, 'an explicit one survives reprinting and saved defaults');
  await f.approve();
  await f.service.settled(f.object.id);
  // An MCP without repetitions: one copy is still fine (it slices one), never refused.
  const g = await setup(t, {sliceArgs: true});
  await g.service.estimate(g.object.id, {copies: 1});
  assert.equal(g.runs.at(-1).estimate.slicer.repetitions, 1);
  const plain = await g.service.print(g.object.id, {copies: 1});
  assert.equal(plain.state, 'printing');
  await g.approve();
  await g.service.settled(g.object.id);
});

test('the stove gap filler, end to end: "Getting ready" while it levels, then the printer stops it; failed in its own words, and prints again', async t => {
  // HMS 0300_0D00_0002_0001 at layer 0 of 52, 3 %, then the job is gone (the real abort of 2026-11-02, as counterpart_print_progress reports it).
  const levelling = {state: 'printing', job: {name: JOB, id: '0', progress: 3, remainingSec: 175 * 60, layer: 0, totalLayers: 52}, problems: [HMS]};
  const f = await setup(t, {reports: [status('PREPARE', 0), levelling, levelling, {state: 'idle', problems: [HMS]}]});
  const {objectStatus, eventWords} = await import('../dist/events/words.js');
  await f.service.print(f.object.id);
  await f.approve();
  await f.service.settled(f.object.id);
  await f.tick(); await f.tick();
  const getting = await until(async () => { const o = await f.service.get(f.object.id); return o.print?.live?.job?.layer === 0 ? o : undefined; });
  assert.deepEqual([objectStatus(getting).phase, objectStatus(getting).text], ['preparing', 'Getting ready']);
  assert.equal(getting.print.printerStatus.percent, undefined, 'no percent while it gets ready');
  for (let i = 0; i < 2; i++) await f.tick();
  const failed = await until(async () => { const o = await f.service.get(f.object.id); return o.print?.monitor?.phase === 'ended' ? o : undefined; });
  // The state really flips to failed, in the printer's own words (this report has only the code).
  assert.equal(failed.state, 'failed');
  assert.equal(failed.failure, 'The printer stopped (0300_0D00_0002_0001).');
  assert.deepEqual(objectStatus(failed), {phase: 'failed', text: failed.failure, symbol: 'exclamationmark.triangle', tint: 'red'});
  const event = f.events.find(item => item.type === 'print.failed');
  assert.ok(event?.frame, 'with the camera frame');
  assert.equal(eventWords(event.type, event.data, {title: 'Stove gap filler', printer: 'Bambu Lab P1S'}).notify, 'timeSensitive');
  assert.equal(eventWords(event.type, event.data, {title: 'Stove gap filler', printer: 'Bambu Lab P1S'}).body, 'The printer stopped (0300_0D00_0002_0001).');
  // Print Again: a failed project with its model prints again.
  const again = await f.service.print(f.object.id);
  assert.equal(again.state, 'printing');
});

test('the failure sentence and code come from the report that ended the print (Codex repro: preparing, then idle with the code)', async t => {
  const f = await setup(t, {reports: [status('PREPARE', 0), {state: 'idle', problems: [HMS]}]});
  await f.service.print(f.object.id);
  await f.approve();
  await f.service.settled(f.object.id);
  for (let i = 0; i < 2; i++) await f.tick();
  const failed = await until(async () => { const o = await f.service.get(f.object.id); return o.print?.monitor?.phase === 'ended' ? o : undefined; });
  assert.deepEqual([failed.state, failed.failure], ['failed', 'The printer stopped (0300_0D00_0002_0001).']);
  // The saved record is that ending report too, not the last one while it got ready.
  assert.deepEqual(failed.print.live.problems.map(problem => problem.code), ['0300_0D00_0002_0001']);
});


test('saved project defaults reach Print, and explicit Standard overrides a saved Fine default', async t => {
  const defaults = {quality: 'fine', strength: 'strong', colour: {amsSlot: 1}, copies: 3};
  const f = await setup(t, {sliceArgs: true, copies: true, reports: [status('IDLE', 0)]});
  await f.service.setProjectSettings(f.object.id, {printDefaults: defaults});
  assert.equal(f.runs.length, 0, 'saving defaults never starts a print');
  await f.service.print(f.object.id);
  const run = await until(() => f.runs.at(-1));
  assert.equal(run.options.slicer.quality, 'fine');
  assert.equal(run.options.slicer.strength, 'strong');
  assert.equal(run.options.slicer.layerHeightMm, undefined, 'no slicer numbers from the app');
  assert.equal(run.options.slicer.repetitions, 3);
  assert.deepEqual(run.selection.amsSlots, [1]);
  await f.approve(); await f.service.settled(f.object.id);
  const g = await setup(t, {sliceArgs: true, copies: true, reports: [status('IDLE', 0)]});
  await g.service.setProjectSettings(g.object.id, {printDefaults: defaults});
  await g.service.print(g.object.id, {quality: 'standard', strength: 'standard', copies: 1, colour: {auto: true}});
  const overridden = await until(() => g.runs.at(-1));
  assert.equal(overridden.options.slicer.quality, undefined, 'Standard sends nothing');
  assert.equal(overridden.options.slicer.strength, undefined);
  assert.equal(overridden.options.slicer.repetitions, 1);
  assert.equal(overridden.selection.autoMatchAms, false);
  assert.deepEqual(overridden.selection.amsSlots, [1]);
  await g.approve(); await g.service.settled(g.object.id);
});

test('problems-only projects retain print events without routine notification alerts', async t => {
  const f = await setup(t, {reports: [status('PREPARE', 0), status('RUNNING', 3), status('RUNNING', 51), status('FINISH', 100)]});
  await f.service.setProjectSettings(f.object.id, {notifications: 'problems'});
  await f.service.print(f.object.id); await f.approve(); await f.service.settled(f.object.id);
  for (let i = 0; i < 3; i++) await f.tick();
  await until(() => f.events.some(event => event.type === 'print.done'));
  for (const type of ['print.started', 'print.milestone', 'print.done']) {
    const event = f.events.find(event => event.type === type);
    assert.ok(event, type + ' remains in history');
    assert.equal(event.notify, 'none');
  }
  assert.equal(f.events.find(event => event.type === 'print.confirm').notify, undefined, 'questions still need an answer');
});


test('a one-copy-only destination can override an old saved count for Print and Estimate', async t => {
  const f = await setup(t, {sliceArgs: true, reports: [status('IDLE', 0)]});
  await f.service.setProjectSettings(f.object.id, {printDefaults: {copies: 3}});
  await f.service.estimate(f.object.id, {copies: 1});
  assert.equal(f.runs.at(-1).estimate.slicer.repetitions, 1);
  await f.service.print(f.object.id, {copies: 1});
  const run = await until(() => f.runs.find(entry => entry.options));
  assert.equal(run.options.slicer.repetitions, 1);
  assert.equal((await f.service.get(f.object.id)).preferences.printDefaults.copies, 3, 'the default remains available for a capable printer');
  await f.approve(); await f.service.settled(f.object.id);
});

test('a print the printer service refuses reaches the phone as an event (review item 23): "didn\'t start" with the reason, or a project update when it may have reached the printer', async t => {
  const f = await setup(t);
  const refusal = 'Error: Printer nozzle 0 type is unknown or does not match the job. Suggestion: A safety check stopped this before anything reached the printer.';
  // Refused before the print call: nothing can have reached the printer.
  f.deps.print.services.runner.runBundle = async () => { throw new PrinterMcpError('tool-failed', undefined, refusal); };
  await f.service.print(f.object.id);
  const refused = await f.service.settled(f.object.id);
  assert.deepEqual([refused.state, refused.failure], ['failed', refusal]);
  const event = f.events.find(item => item.type === 'print.not-started');
  assert.deepEqual([event?.projectId, event?.printId, event?.destinationId, event?.detail?.reason], [f.object.id, refused.print.printId, 'current', refusal]);
  // The print call was made and its answer is unclear: the phone is told the project changed, never that it didn't start.
  await reset(f);
  f.events.length = 0;
  f.deps.print.services.runner.runBundle = async (store, id) => { await store.setStatus(id, 'uncertain', 'dispatch-uncertain'); throw new PrinterMcpError('tool-failed', undefined, refusal); };
  await f.service.print(f.object.id);
  const unclear = await f.service.settled(f.object.id);
  assert.equal(unclear.state, 'failed');
  assert.equal(unclear.print.uncertain, true);
  assert.equal(f.events.some(item => item.type === 'print.not-started'), false);
  assert.deepEqual(f.events.filter(item => item.type === 'project.updated').map(item => [item.projectId, item.data]), [[f.object.id, {keys: ['print']}]]);
});

test('Print and Estimate leave reusing a slice to the printer MCP: Counterpart keeps no slice cache of its own', async t => {
  const f = await setup(t, {reports: [status('IDLE', 0)]});
  await f.service.estimate(f.object.id).catch(() => undefined);
  assert.equal('sliceCache' in (f.runs.find(run => run.estimate)?.estimate ?? {}), false);
  await f.service.print(f.object.id);
  await f.approve();
  await f.service.settled(f.object.id);
  assert.equal('sliceCache' in (f.runs.find(run => run.options)?.options ?? {}), false);
  // Only the slice the sheet showed is kept (slices/shown, what will print); no cache entries beside it.
  const kept = existsSync(join(f.store.dir(f.object.id), 'slices')) ? await readdir(join(f.store.dir(f.object.id), 'slices')) : [];
  assert.deepEqual(kept.filter(name => name !== 'shown'), []);
});

// A design pass from before Counterpart kept colour parts (#293): its out/ holds the merged touched.stl and a 3MF.
async function legacyPass(f, {model = STL, threeMf} = {}) {
  const dir = join(f.root, `pass-${Math.random().toString(16).slice(2)}`);
  await mkdir(join(dir, 'out'), {recursive: true});
  await writeFile(join(dir, 'out', 'touched.stl'), model);
  if (threeMf) await writeFile(join(dir, 'out', 'pick_2color.3mf'), threeMf);
  await f.store.update(f.object.id, o => ({...o, kind: 'fit', passes: [...o.passes, {startedAtMs: Date.now(), endedAtMs: Date.now(), status: 'improved', dir}]}));
}
const oneFilamentAssembly = () => {
  const {zipSync, strToU8} = fflate();
  return Buffer.from(zipSync({'[Content_Types].xml': strToU8('<Types/>'),
    '3D/3dmodel.model': strToU8('<model><resources><object id="1"><mesh/></object></resources><build><item objectid="1"/></build></model>'),
    'Metadata/model_settings.config': strToU8('<config><object id="3"><metadata key="extruder" value="1"/>'
      + '<part id="1" subtype="normal_part"><metadata key="extruder" value="1"/></part><part id="2" subtype="normal_part"><metadata key="extruder" value="1"/></part></object></config>')}));
};

test('a colour design from before colour parts asks before printing; making it again sends nothing and starts that pass', async t => {
  const f = await setup(t, {reports: [status('RUNNING', 10)]});
  await legacyPass(f, {threeMf: twoPart3mf()});
  await f.service.print(f.object.id);
  await f.approve();
  await f.service.settled(f.object.id);
  const ask = f.runs[0].options.ask;
  assert.equal(ask?.proceed, 'one-colour', 'Print asks first, and only "one colour" prints the merged model');
  assert.deepEqual(ask.choices.map(choice => choice.value), ['one-colour', 'remake']);
  assert.match(ask.message, /several colours.*one colour/);
  assert.equal((await f.deps.print.services.store.read(f.runs[0].id)).cleanStl?.file, 'clean.stl', 'the merged STL is what prints when the person chooses it');

  // "Make it again in colour": nothing is sliced or sent, the phone hears why, and the person's message starts the pass.
  const g = await setup(t);
  await legacyPass(g, {threeMf: twoPart3mf()});
  const touchups = [];
  g.deps.runTouchup = async input => { touchups.push(input); throw new Error('test: stop the pass here'); };
  g.deps.print.services.runner.runBundle = async (_store, _id, options) => { g.runs.push({options}); throw new PrinterMcpError('print-choice', undefined, 'remake'); };
  await g.service.print(g.object.id);
  await g.service.settled(g.object.id);
  const stopped = g.events.find(event => event.type === 'print.not-started');
  assert.equal(stopped?.detail?.reason, 'Not printed. Making it again in colour.');
  const remade = await until(async () => (await g.service.get(g.object.id)).messages?.find(message => /again in the colours it was designed with/.test(message.text)));
  assert.ok(remade, 'the choice is sent as the person\'s own change request');
  await until(() => touchups.length > 0);
  assert.equal(touchups.length, 1, 'one design pass, started by the choice');
});

test('no colour question for a one-colour assembly, or once a later redesign made the model', async t => {
  const assembly = await setup(t, {reports: [status('RUNNING', 10)]});
  await legacyPass(assembly, {threeMf: oneFilamentAssembly()});
  await assembly.service.print(assembly.object.id);
  await assembly.approve();
  await assembly.service.settled(assembly.object.id);
  assert.equal(assembly.runs[0].options.ask, undefined, 'parts on one filament are an ordinary one-colour model');

  const redesigned = await setup(t, {reports: [status('RUNNING', 10)]});
  await legacyPass(redesigned, {model: Buffer.concat([STL, Buffer.from(' ')]), threeMf: twoPart3mf()});
  await legacyPass(redesigned, {});
  await redesigned.service.print(redesigned.object.id);
  await redesigned.approve();
  await redesigned.service.settled(redesigned.object.id);
  assert.equal(redesigned.runs[0].options.ask, undefined, 'only the pass that made the current model counts');
});

test('Print sends exactly the file the sheet previewed; without that preview, or with changed settings, nothing is sent', async t => {
  const f = await setup(t, {reports: [status('RUNNING', 10)], sliceArgs: true});
  await assert.rejects(f.service.printUnshown(f.object.id), /Open Print to see what will print/);
  assert.equal(f.runs.filter(run => run.id).length, 0, 'nothing dispatched without a preview');
  const shown = await f.service.estimate(f.object.id);
  assert.match(shown.sliceSha256, /^[0-9a-f]{64}$/);
  assert.equal(shown.preview.sha256, shown.sliceSha256);
  assert.deepEqual(shown.preview.views.map(view => view.name), ['top', 'bed_side']);
  await assert.rejects(f.service.printUnshown(f.object.id, {quality: 'fine', sliceSha256: shown.sliceSha256}), /settings changed since the preview/);
  await assert.rejects(f.service.printUnshown(f.object.id, {sliceSha256: 'f'.repeat(64)}), /Open Print to see what will print/);
  assert.equal(f.runs.filter(run => run.id).length, 0);
  await f.service.printUnshown(f.object.id, {sliceSha256: shown.sliceSha256});
  await f.approve();
  await f.service.settled(f.object.id);
  const dispatched = f.runs.find(run => run.id);
  assert.equal(dispatched.options.expectedSha256, shown.sliceSha256, 'the printer gets the previewed file, checked by its hash');
  assert.equal(createHash('sha256').update(dispatched.options.presliced.bytes).digest('hex'), shown.sliceSha256);
});

test('two print recipes that slice to the same file each keep their own preview; Print sends it for either (#321)', async t => {
  // Codex on #321: an already-sliced file estimated for two recipes is the same bytes, and the second recipe's record
  // replaced the first's, so switching back showed the first estimate but Print refused it.
  const f = await setup(t, {reports: [status('RUNNING', 10)], sliceArgs: true});
  const same = shownSlice('already sliced');
  f.deps.print.services.runner.estimate = async () => ({...same, previewSupported: true, estimate: {seconds: 60, grams: 1}, settings: {}});
  const standard = await f.service.estimate(f.object.id);
  const fine = await f.service.estimate(f.object.id, {quality: 'fine'});
  assert.equal(standard.sliceSha256, fine.sliceSha256, 'the same sliced bytes');
  await f.service.printUnshown(f.object.id, {sliceSha256: standard.sliceSha256});
  await f.approve();
  await f.service.settled(f.object.id);
  await reset(f);
  await f.service.printUnshown(f.object.id, {quality: 'fine', sliceSha256: fine.sliceSha256});
  await f.approve();
  await f.service.settled(f.object.id);
  const dispatched = f.runs.filter(run => run.id);
  assert.equal(dispatched.length, 2, 'both recipes print the file their sheet showed');
  for (const run of dispatched) assert.equal(createHash('sha256').update(run.options.presliced.bytes).digest('hex'), same.sliced.sha256);
  // Only the recipe that was shown: one the sheet never estimated still asks for a preview.
  await reset(f);
  await assert.rejects(f.service.printUnshown(f.object.id, {quality: 'draft', sliceSha256: same.sliced.sha256}), /changed since the preview/);
});

test('a preview from before the model changed never prints: Print with its hash is refused after a correction (#321)', async t => {
  // Codex on #321: the shown-slice check didn't include the model, so a delayed Print sent the old geometry.
  const f = await setup(t, {reports: [status('RUNNING', 10)]});
  const shown = await f.service.estimate(f.object.id);
  await writeFile(join(f.store.dir(f.object.id), 'current', 'model.stl'), Buffer.concat([STL, Buffer.from(' corrected')]));
  await assert.rejects(f.service.printUnshown(f.object.id, {sliceSha256: shown.sliceSha256}), /model or its print settings changed since the preview/);
  assert.equal(f.runs.filter(run => run.id).length, 0, 'nothing sent');
  const fresh = await f.service.estimate(f.object.id);
  assert.notEqual(fresh.sliceSha256, shown.sliceSha256, 'the corrected model is sliced again');
  await f.service.printUnshown(f.object.id, {sliceSha256: fresh.sliceSha256});
  await f.approve();
  await f.service.settled(f.object.id);
  assert.equal(f.runs.find(run => run.id).options.expectedSha256, fresh.sliceSha256);
});

test('an MCP that cannot draw what will print is asked to update; nothing is sent', async t => {
  const f = await setup(t);
  showingRunner(f.deps.print.services.runner, {preview: false});
  const shown = await f.service.estimate(f.object.id);
  assert.equal(shown.preview, undefined);
  await assert.rejects(f.service.printUnshown(f.object.id, {sliceSha256: shown.sliceSha256}), /Update bambu-printer-mcp in Settings → Printers so Counterpart can show you what will print/);
  assert.equal(f.runs.filter(run => run.id).length, 0);
});

// Only one estimate runs per project and printer at a time so rapid setting changes do not stack concurrent slices
// into timeouts: a newer request aborts the older slice.
const slowEstimates = f => {
  const slices = [];
  f.deps.print.services.runner.estimate = input => new Promise((resolve, reject) => {
    const slice = {input, finish: () => resolve({estimate: {seconds: 60, grams: 2}, settings: {}})};
    slices.push(slice);
    input.signal?.addEventListener('abort', () => reject(Object.assign(new PrinterMcpError('cancelled', input.signal.reason,
      `MCP error -32001: ${input.signal.reason?.name ?? 'AbortError'}: The operation was aborted due to timeout`), {incomplete: true})), {once: true});
  });
  return slices;
};

test('a newer estimate for the same project and printer stops the older slice; the same settings share one slice', async t => {
  const f = await setup(t, {reports: [status('RUNNING', 10)], sliceArgs: true});
  const slices = slowEstimates(f);
  const standard = f.service.estimate(f.object.id, {quality: 'standard'});
  const again = f.service.estimate(f.object.id, {quality: 'standard'});
  await until(() => slices.length === 1);
  const fine = f.service.estimate(f.object.id, {quality: 'fine'});
  // The older settings' slice is stopped (the MCP is told to cancel it), and its callers hear a plain sentence.
  for (const older of [standard, again]) await assert.rejects(older, {name: 'EstimateSupersededError', message: 'A newer estimate replaced this one.'});
  assert.equal(slices[0].input.signal.aborted, true);
  await until(() => slices.length === 2);
  assert.equal(slices.length, 2, 'one slice per settings: the duplicate request joined the first');
  slices[1].finish();
  assert.equal((await fine).seconds, 60);
  // Once the newest estimate is done, the next change slices as usual and stops nothing.
  const later = f.service.estimate(f.object.id, {quality: 'draft'});
  await until(() => slices.length === 3);
  slices[2].finish();
  assert.equal((await later).seconds, 60);
  assert.equal(slices.filter(slice => slice.input.signal.aborted).length, 1, 'only the superseded slice was stopped');
});

// Codex on #375: settings A, then B, then A again while A's slice is still stopping (an MCP takes a moment to stop
// one). The newest A is the sheet's own request: it slices afresh instead of joining the stopping slice and failing.
test('settings changed back while the old slice is still stopping slice again', async t => {
  const f = await setup(t, {reports: [status('RUNNING', 10)], sliceArgs: true});
  const slices = [];
  f.deps.print.services.runner.estimate = input => new Promise((resolve, reject) => {
    slices.push({input, finish: () => resolve({estimate: {seconds: 60, grams: 2}, settings: {}})});
    // Stopping takes a while: the call ends 300 ms after it is cancelled.
    input.signal?.addEventListener('abort', () => setTimeout(() => reject(Object.assign(new PrinterMcpError('cancelled'), {incomplete: true})), 300), {once: true});
  });
  const firstA = f.service.estimate(f.object.id, {quality: 'standard'});
  firstA.catch(() => undefined);
  await until(() => slices.length === 1);
  const b = f.service.estimate(f.object.id, {quality: 'fine'});
  b.catch(() => undefined);
  await until(() => slices.length === 2);
  assert.equal(slices[0].input.signal.aborted, true, 'A is stopping, not stopped');
  const againA = f.service.estimate(f.object.id, {quality: 'standard'});
  await until(() => slices.length === 3);
  assert.equal(slices[1].input.signal.aborted, true, 'B is stopped for the newest A');
  slices[2].finish();
  assert.equal((await againA).seconds, 60);
  await assert.rejects(firstA, {name: 'EstimateSupersededError'});
  await assert.rejects(b, {name: 'EstimateSupersededError'});
});

test('an estimate that expires while the model is being staged never starts the slicer', async t => {
  const f = await setup(t, {reports: [status('RUNNING', 10)], sliceArgs: true});
  f.deps.estimateTimeoutMs = 37;
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, 'timeout', ms => ms === 37 ? AbortSignal.abort(new DOMException('late', 'TimeoutError')) : timeout(ms));
  const calls = t.mock.method(f.deps.print.services.runner, 'estimate', async () => ({settings:{}}));
  await assert.rejects(f.service.estimate(f.object.id), /Slicing is taking longer/);
  assert.equal(calls.mock.callCount(), 0);
});

test('an estimate that runs out of time, or whose MCP call never finishes, says so plainly, never in the MCP client’s words', async t => {
  const f = await setup(t, {reports: [status('RUNNING', 10)], sliceArgs: true});
  slowEstimates(f);
  f.deps.estimateTimeoutMs = 50;
  // AbortSignal.timeout's timer doesn't hold the event loop open (the running companion's server does); without this,
  // Node 22's runner sees an empty loop and cancels the test before the timeout fires.
  const hold = setInterval(() => {}, 1000);
  t.after(() => clearInterval(hold));
  const timedOut = await f.service.estimate(f.object.id).then(() => undefined, error => error);
  assert.ok(timedOut instanceof InvalidStateError);
  assert.equal(timedOut.message, 'Slicing is taking longer than usual. Try again in a moment.');
  // Only the deliberately stalled call above gets a 50 ms deadline. Under load it could
  // otherwise beat the independent connection-close and refusal cases below.
  delete f.deps.estimateTimeoutMs;
  // A call cut short some other way (the MCP closed its connection) keeps its client's text out of the sentence too.
  f.deps.print.services.runner.estimate = async () => {
    throw Object.assign(new PrinterMcpError('tool-failed', new Error('closed'), 'MCP error -32000: Connection closed'), {incomplete: true});
  };
  const closed = await f.service.estimate(f.object.id, {quality: 'fine'}).then(() => undefined, error => error);
  assert.equal(closed.message, 'The printer service stopped answering before the slice finished. Try again in a moment.');
  for (const error of [timedOut, closed]) assert.doesNotMatch(error.message, /MCP error|TimeoutError|AbortError|-320/);
  // A finished call's failure is the MCP's own answer to a person, and still reaches them.
  f.deps.print.services.runner.estimate = async () => { throw new PrinterMcpError('tool-failed', undefined, 'Update bambu-printer-mcp in Settings → Printers.'); };
  await assert.rejects(f.service.estimate(f.object.id, {quality: 'draft'}), {message: "Couldn't slice it for an estimate: Update bambu-printer-mcp in Settings → Printers."});
});

test('make, print, monitor done, Works, then change preserves the printed design and every attempt', async t => {
  const f = await setup(t, {reports: [status('RUNNING', 3), status('FINISH', 100)]});
  let round = 0;
  f.deps.runTouchup = async () => {
    const dir = join(f.root, `design-${++round}`), out = join(dir, 'out'); await mkdir(out, {recursive: true});
    await writeFile(join(out, 'touched.stl'), Buffer.concat([STL, Buffer.from(`\nround${round}`)]));
    await writeFile(join(out, 'front.png'), `render-${round}`);
    return {status: 'done', model: join(out, 'touched.stl'), renders: [join(out, 'front.png')], summary: `Holder ${round}`,
      stats: {seconds: 1, toolCalls: 1}, checkpoints: [], passDir: dir};
  };
  await f.service.correct(f.object.id, 'Make the first holder.'); await f.service.settled(f.object.id);
  const first = (await f.store.get(f.object.id)).versions[0];
  const bytes = await readFile(join(f.store.dir(f.object.id), first.result.model));
  await f.service.print(f.object.id); await f.approve(); await f.service.settled(f.object.id);
  for (let i = 0; i < 3; i++) await f.tick();
  await until(async () => (await f.service.get(f.object.id)).print?.monitor?.endState === 'done');
  await f.service.setStatus(f.object.id, 'works');
  await f.service.correct(f.object.id, 'Make it wider.'); await f.service.settled(f.object.id);
  const object = await f.store.get(f.object.id);
  assert.equal(object.versions.length, 2);
  assert.equal(object.versions[0].outcome, 'works');
  assert.equal(object.prints[0].versionId, first.id);
  assert.equal(object.prints[0].monitor.endState, 'done');
  assert.deepEqual(await readFile(join(f.store.dir(f.object.id), first.result.model)), bytes);
});

test('Mac shutdown cancels in-flight 3MF settings and never publishes the late result', async t => {
  const f = await setup(t, {sliceArgs:true});
  let asking = false, cleaned = false;
  f.deps.print.services.runner.ownProcess = async ({signal}) => {
    asking = true;
    await new Promise(resolve => signal.addEventListener('abort',resolve,{once:true}));
    await new Promise(resolve => setImmediate(resolve));
    cleaned = true;
    return true;
  };
  await multipart(f, {bytes:twoPart3mf({layer_height:'0.16'}),kind:'copy'});
  await f.service.list();
  await until(() => asking);
  await f.service.close();
  assert.equal(cleaned,true);
  assert.equal((await f.store.get(f.object.id)).current.ownSettings, undefined);
});

test('moving a partial declaration to another part invalidates the old plate mapping', async t => {
  const model = platedDesign(['stand', 'pads'], {settings: false});
  const assigned = name => ({...model, colours: [{name, colour: '#111111', material: 'PETG'}]});
  const f = await plated(t, [assigned('stand'), {...assigned('pads'), sameMesh: true}]);
  f.deps.print.services.runner.modelPlates = async () => ({plates: model.project.plates.map(plate => ({
    ...plate, sliced: false, objects: plate.parts.map(part => part.name),
    parts: plate.parts.map(({name, filament, object_id}) => ({name, filament, object: object_id})),
  }))});
  const before = await f.service.colourMapping(f.object.id);
  assert.equal(before.filaments[0].material, 'PETG');
  const moved = await f.correct();
  assert.equal(moved.versions.length, 2);
  assert.equal(moved.current.filaments[0].name, 'pads');
  const now = await f.service.colourMapping(f.object.id);
  assert.notEqual(now.modelVersion, before.modelVersion);
  assert.notEqual(now.filaments[0].material, 'PETG');
  await assert.rejects(f.service.estimate(f.object.id, {filaments: [before.trays[0]], filamentsModelVersion: before.modelVersion}), /The model changed since you chose/);
  await f.service.selectPlate(f.object.id, 0, 1);
  assert.equal((await f.service.colourMapping(f.object.id)).filaments[0].material, 'PETG');
});

test('a capped pass that first declares materials prints on its own revision', async t => {
  const model = platedDesign(), limit = {kind: 'absolute', value: 3_600_000};
  const f = await plated(t, [{...model, colours: undefined}, {...model, limit}]);
  const stopped = await f.correct();
  assert.equal(stopped.state, 'failed');
  assert.equal(stopped.versions[0].result.filaments, undefined);
  assert.equal(stopped.current.filaments.length, 2);
  await f.finish();
  const after = await f.service.get(f.object.id);
  assert.equal(after.versions.length, 2);
  assert.equal(after.prints.at(-1).versionId, after.versions[1].id);
});

// Dec 24 (Astra's review of the generated plates): the design on the page isn't always the newest one kept.
const LIMIT = {kind: 'absolute', value: 3_600_000};
const PLAIN = [{name: 'stand', colour: '#111111', material: 'PETG'}, {name: 'pads', colour: '#FFD200', material: 'PLA'}];
const RED = [{...PLAIN[0], colour: '#FF0000'}, PLAIN[1]];

test('rewriting a one-piece file on an unchanged pass preserves the displayed design and invalidates its old slice', async t => {
  const model = {colours: undefined};
  const f = await plated(t, [model, {...model, sameMesh: true}]);
  const {id} = f.object, pass = f.deps.runTouchup;
  const filament = (await f.service.filamentMenu(id)).filaments.find(tray => tray.slot === 1);
  const runner = f.deps.print.services.runner;
  let number = 0;
  runner.estimate = async () => ({...shownSlice('rewritten-' + ++number), estimate: {seconds: 60, grams: 1}, settings: {}, previewSupported: true});
  const old = await f.service.estimate(id, {filament});
  assert.ok(old.designId);
  f.deps.runTouchup = async input => {
    const result = await pass(input);
    assert.equal(result.status, 'unchanged');
    // A re-export can differ only in the header.
    const bytes = await readFile(result.model);
    if (bytes.length >= 84 && bytes.readUInt32LE(80) * 50 + 84 === bytes.length) {
      bytes.write('Re-export', 0);
      await writeFile(result.model, bytes);
    } else await writeFile(result.model, Buffer.concat([bytes, Buffer.from('\n')]));
    return result;
  };
  const changed = await f.correct();
  assert.equal(changed.passes.at(-1).status, 'unchanged');
  assert.equal((await f.shown()).current.designId, old.designId);
  await assert.rejects(f.service.printUnshown(id, {filament, designId: old.designId, sliceSha256: old.sliceSha256}), /changed since the preview/);
  const next = await f.service.estimate(id, {filament});
  assert.equal(next.designId, (await f.shown()).current.designId);
  assert.equal(f.runs.length, 0);
  await f.finish({filament, designId: next.designId, sliceSha256: next.sliceSha256});
  assert.equal((await f.service.get(id)).print.versionId, old.designId);
});

for (const kind of ['plated', 'one-piece']) {
  test(`a ${kind} preview belongs to the design it was drawn for, even when a recheck leaves the same bytes`, async t => {
    const refusal = 'Spread the load.', model = kind === 'plated' ? platedDesign() : {colours: undefined};
    for (const previewed of [false, true]) {
      const f = await plated(t, [{...model, receipt: {ready: true}},
        {...model, sameMesh: true, receipt: {ready: false, final: false, final_refused: [refusal], draft_reasons: [refusal]}}]);
      const {id} = f.object;
      f.deps.print.services.runner.estimate = async () => ({...shownSlice('identical'), estimate: {seconds: 60, grams: 1}, settings: {}, previewSupported: true});
      const choose = async () => {
        if (kind === 'one-piece') return {filament: (await f.service.filamentMenu(id)).filaments.find(tray => tray.slot === 1)};
        const sheet = await f.service.colourMapping(id);
        return {filaments: [sheet.trays.find(tray => tray.slot === 1)], filamentsModelVersion: sheet.modelVersion, expectedPlate: (await f.shown()).plates[0].id};
      };
      const preview = ({expectedPlate: _plate, ...choices}) => f.service.estimate(id, choices);
      const estimate = async choices => (await preview(choices)).sliceSha256;
      const old = await choose(), {sliceSha256, designId} = await preview(old);
      assert.equal(designId, (await f.shown()).current.designId);
      assert.ok(designId);
      const [first] = (await f.service.get(id)).versions;
      await rm(join(f.store.dir(id), first.result.design.result));
      const refused = await f.correct();
      assert.deepEqual([refused.versions.length, refused.current.draft], [2, {reasons: [refusal]}]);
      // The new draft's own sheet can show the very same sliced file.
      if (previewed) assert.equal(await estimate(await choose()), sliceSha256);
      assert.notEqual(designId, (await f.shown()).current.designId);
      await assert.rejects(f.service.printUnshown(id, {...old, designId, sliceSha256}), /The model (or its print settings )?changed since/);
      // Older clients echo only a file hash. When only one sheet has previewed, the recipe still distinguishes it.
      if (kind === 'plated' || !previewed) await assert.rejects(f.service.printUnshown(id, {...old, sliceSha256}), /The model (or its print settings )?changed since/);
      if (!previewed) await assert.rejects(f.service.printUnshown(id, {...await choose(), sliceSha256}), /changed since the preview/, 'choosing the spools again is not seeing it');
      assert.deepEqual([f.runs.length, (await f.service.get(id)).prints ?? []], [0, []], 'nothing is sent, or credited to the draft');
      const now = await choose();
      const fresh = await preview(now);
      assert.equal(fresh.designId, refused.versions[1].id);
      assert.equal(fresh.sliceSha256, sliceSha256);
      f.queue.splice(0, f.queue.length, status('RUNNING', 10));
      await f.service.printUnshown(id, {...now, sliceSha256, designId:fresh.designId}); await f.approve(); await f.service.settled(id);
      assert.equal((await f.service.get(id)).print.versionId, refused.versions[1].id);
    }
  });
}

test('a stopped pass that goes back to a design under another part name prints that design', async t => {
  const model = platedDesign(), cradle = [{...PLAIN[0], name: 'Cradle'}, PLAIN[1]];
  const f = await plated(t, [{...model, colours: PLAIN}, {...model, colours: RED}, {...model, colours: cradle, limit: LIMIT}]);
  await f.correct();
  const stopped = await f.correct();
  assert.equal(stopped.state, 'failed');
  await f.finish();
  const {versions, prints} = await f.service.get(f.object.id);
  assert.deepEqual(versions.map(version => version.result.filaments), [PLAIN, RED], 'no third design');
  assert.equal(prints.at(-1).versionId, versions[0].id);
});

test('a name that places a declaration is still another design, after a stopped pass too', async t => {
  const model = platedDesign(['stand', 'pads'], {settings: false}), on = name => [{name, colour: '#111111', material: 'PETG'}];
  const f = await plated(t, [{...model, colours: on('stand')}, {...model, colours: on('pads'), limit: LIMIT}]);
  f.deps.print.services.runner.modelPlates = async () => ({plates: model.project.plates.map(plate => ({
    ...plate, sliced: false, objects: plate.parts.map(part => part.name),
    parts: plate.parts.map(({name, filament, object_id}) => ({name, filament, object: object_id}))}))});
  await f.correct();
  await f.finish();
  const {versions, prints} = await f.service.get(f.object.id);
  assert.deepEqual(versions.map(version => version.result.filaments), [on('stand'), on('pads')]);
  assert.equal(prints.at(-1).versionId, versions[1].id);
});

test('each design of one file keeps its own printed plates, whichever is on the page', async t => {
  const model = platedDesign();
  const f = await plated(t, [{...model, colours: PLAIN}, {...model, colours: RED}, {...model, colours: PLAIN, limit: LIMIT}, {...model, colours: RED, limit: LIMIT}]);
  await f.finish();
  await f.correct();
  await f.service.selectPlate(f.object.id, 0, 1);
  await f.finish();
  assert.deepEqual(plateStates(await f.shown()), [[false, 'not-printed'], [true, 'printed']], 'the red one’s second');
  await f.correct();
  assert.deepEqual(plateStates(await f.shown()), [[false, 'printed'], [true, 'not-printed']], 'the first design’s first');
  await f.service.selectPlate(f.object.id, 0, 0);
  await f.finish();
  assert.deepEqual(plateStates(await f.shown()), [[true, 'printed'], [false, 'not-printed']], 'printed again, and still only that one');
  await f.correct();
  assert.deepEqual(plateStates(await f.shown()), [[true, 'not-printed'], [false, 'printed']], 'the red one’s are as they were');
  const {versions, prints} = await f.service.get(f.object.id), [first, red] = versions.map(version => version.id);
  assert.deepEqual(prints.map(print => [print.versionId, print.plate.plateIndex]), [[first, 0], [red, 1], [first, 0]]);
});

test('plates learned later never give a recoloured design the print of the one before it', async t => {
  const a = platedDesign(), b = platedDesign(['stand', 'pads'], {mark: 'taller'}), quiet = {bytes: a.bytes};
  // `between` prints the other file too, so the last print is no longer the first design's.
  for (const between of [false, true]) {
    const f = await plated(t, [{...quiet, colours: PLAIN}, {bytes: b.bytes, colours: PLAIN}, {...quiet, colours: RED}, {...a, colours: RED, sameMesh: true}, {...a, colours: PLAIN, limit: LIMIT}]);
    await f.finish();
    await f.correct();
    if (between) await f.finish();
    const red = await f.correct();
    assert.equal(red.current.plateFile, undefined);
    await f.correct();
    const shown = await f.shown();
    assert.equal(shown.versions.length, 3);
    assert.deepEqual(plateStates(shown), [[true, 'not-printed'], [false, 'not-printed']]);
    await f.correct();
    assert.deepEqual(plateStates(await f.shown()), [[true, 'printed'], [false, 'not-printed']], 'the first design’s print is still its own');
  }
});

test('a send that may have reached the printer is checked for once, on any design of that file', async t => {
  const model = platedDesign();
  const f = await plated(t, [{...model, colours: PLAIN}, {...model, colours: RED}, {...model, colours: PLAIN, limit: LIMIT}, {...model, colours: RED, limit: LIMIT}]);
  const uncertain = () => f.store.update(f.object.id, o => ({...o, state: 'failed', print: {...o.print, uncertain: true, monitor: undefined, live: undefined}}));
  await f.finish(); await uncertain();
  await f.correct();
  // Printing the other plate says nothing of this one, though the printer was checked for that.
  await f.service.selectPlate(f.object.id, 0, 1);
  await f.finish({checked: true});
  await f.service.selectPlate(f.object.id, 0, 0);
  assert.deepEqual(plateStates(await f.shown()), [[true, 'unknown'], [false, 'printed']]);
  await assert.rejects(f.service.print(f.object.id), /The printer may already be printing this/);
  const {printCheckId} = await f.shown();
  assert.match(printCheckId, /^[0-9a-f]{64}$/);
  await f.finish({checked: true, printCheckId});
  assert.deepEqual(plateStates(await f.shown()), [[true, 'printed'], [false, 'printed']]);
  // Back on the design that send was of: the printer has been checked since.
  await f.correct();
  assert.ok(!(await f.shown()).plates.some(plate => plate.uncertain));
  await f.finish(); await uncertain();
  await f.correct();
  assert.deepEqual((await f.shown()).plates.map(plate => [plate.status, plate.uncertain]), [['unknown', true], ['printed', undefined]], 'also over a plate that printed in these colours');
  await assert.rejects(f.service.print(f.object.id), /The printer may already be printing this/);
  // The person says what came of it, and nothing asks again.
  await f.service.setStatus(f.object.id, 'not-printed');
  assert.ok(!(await f.shown()).plates.some(plate => plate.uncertain));
  await f.finish();
});

test('a stopped pass’s design prints twice from one preview, before and after it is kept', async t => {
  const model = platedDesign();
  const f = await plated(t, [{...model, colours: PLAIN}, {...model, colours: RED, limit: LIMIT}]);
  const {id} = f.object, stopped = await f.correct();
  assert.equal(stopped.versions.length, 1);
  const {sliceSha256} = await f.service.estimate(id), sheet = await f.service.colourMapping(id);
  await f.finish({sliceSha256}); await f.finish({sliceSha256});
  const {versions, prints} = await f.service.get(id);
  assert.deepEqual(versions.map(version => version.result.filaments), [PLAIN, RED]);
  assert.deepEqual(prints.map(print => print.versionId), [versions[1].id, versions[1].id]);
  assert.equal((await f.service.colourMapping(id)).modelVersion, sheet.modelVersion, 'and the spools chosen for it stay chosen');
});

test('a design kept before its page was recorded prints, and is said to work, as itself', async t => {
  const model = platedDesign();
  const f = await plated(t, [{...model, colours: PLAIN}, {...model, colours: RED}, {...model, colours: PLAIN, limit: LIMIT}]);
  const forget = () => f.store.update(f.object.id, o => ({...o, pageDesign: undefined}));
  await f.correct(); await f.correct(); await forget();
  const displayed = await f.shown();
  const estimated = await f.service.estimate(f.object.id);
  assert.equal(displayed.current.designId, displayed.versions[0].id);
  assert.equal(estimated.designId, displayed.current.designId);
  assert.equal(publicObject((await f.service.list()).find(o => o.id === f.object.id)).current.designId, displayed.current.designId);
  await f.finish();
  const printed = await f.service.get(f.object.id);
  assert.deepEqual([printed.versions.length, printed.print.versionId, printed.pageDesign.id], [2, printed.versions[0].id, printed.versions[0].id]);
  assert.deepEqual(plateStates(await f.shown()), [[true, 'printed'], [false, 'not-printed']]);
  await forget();
  assert.deepEqual(plateStates(await f.shown()), [[true, 'printed'], [false, 'not-printed']]);
  await f.service.setStatus(f.object.id, 'works');
  assert.deepEqual((await f.service.get(f.object.id)).versions.map(version => version.outcome), ['works', undefined]);
});

test('explicit estimate for a differently coloured spool asks the MCP for a matching slice and preview; identical recipes share one estimate', async t => {
  const f = await setup(t, {sliceArgs: true});
  f.deps.print.services.runner.filaments = async () => ({trays: [
    {slot: 1, loaded: true, tray_color: '6B7385FF', tray_type: 'PLA', tray_info_idx: 'GFA00', resolved_profile_path: '/p/pla.json'},
    {slot: 3, loaded: true, tray_color: 'FEC600FF', tray_type: 'PLA', tray_info_idx: 'GFA00', resolved_profile_path: '/p/pla.json'},
  ]});
  const menu = await f.service.filamentMenu(f.object.id);
  const plaA = menu.filaments.find(s => s.slot === 1);
  const plaB = menu.filaments.find(s => s.slot === 3);
  assert.ok(plaA && plaB, 'fixture exposes two PLA slots');

  const first = await f.service.estimate(f.object.id, {filament: plaA});
  assert.equal(f.runs.filter(r => r.estimate).length, 1);
  // Repeating the exact same recipe shares the kept estimate.
  const repeated = await f.service.estimate(f.object.id, {filament: plaA});
  assert.equal(f.runs.filter(r => r.estimate).length, 1);
  assert.equal(repeated.sliceSha256, first.sliceSha256);

  // Explicit Slice to Print on a different colour asks the printer MCP so the preview PNG and .gcode.3mf colour match.
  const second = await f.service.estimate(f.object.id, {filament: plaB});
  assert.equal(f.runs.filter(r => r.estimate).length, 2);
  await f.service.print(f.object.id, {filament: plaB, sliceSha256: second.sliceSha256});
  const sent = await until(() => f.runs.find(r => !r.estimate));
  assert.deepEqual(sent.selection.amsSlots, [3]);
  await f.approve();
  await f.service.settled(f.object.id);
});

test('a legacy pre-1.1.128 design receipt with non-PLA purpose.material enforces that material in filamentMenu', async t => {
  const f = await setup(t, {sliceArgs: true});
  const receiptRel = 'current/design/touched.result.json';
  await mkdir(join(f.store.dir(f.object.id), 'current', 'design'), {recursive: true});
  await writeFile(join(f.store.dir(f.object.id), receiptRel), JSON.stringify({
    ok: true,
    purpose: {material: 'tpu 90a'},
  }));
  await f.store.update(f.object.id, o => ({
    ...o,
    current: {
      ...o.current,
      material: undefined,
      design: {script: 'current/design/touched.py', parameters: 'current/design/touched.parameters.json', result: receiptRel},
    },
  }));
  const seen = [];
  const runner = f.deps.print.services.runner;
  const origPropose = runner.proposeFilaments.bind(runner);
  runner.proposeFilaments = async input => {
    seen.push(input);
    return origPropose(input);
  };
  await f.service.filamentMenu(f.object.id);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].single?.material, 'tpu 90a', 'legacy non-PLA purpose.material must be enforced');
});

test('setPrinterSlot rejects mismatch and unconfirmed MCP reports with the MCP explanation', async t => {
  const f = await setup(t, {sliceArgs: true});
  const runner = f.deps.print.services.runner;
  f.deps.print.destinations = new Map([['current', f.deps.print.services]]);
  f.deps.printerCatalog = {canonical: id => id, defaultDestinationId: 'current'};
  let reply = {status: 'mismatch', message: 'AMS 32 tray 0 still reports PLA after the command; the printer may have rejected it.'};
  runner.setAmsSlot = async () => reply;
  await assert.rejects(
    f.service.setPrinterSlot({destinationId: 'current', amsId: 32, trayId: 0, clear: true}),
    {name: 'InvalidStateError', message: /still reports PLA/}
  );
  reply = {status: 'unconfirmed', message: 'AMS 32 tray 0 was not in a fresh report within 8 s; the command was sent but not confirmed.'};
  await assert.rejects(
    f.service.setPrinterSlot({destinationId: 'current', amsId: 32, trayId: 0, clear: true}),
    {name: 'InvalidStateError', message: /not confirmed/}
  );
  reply = {status: 'applied', message: 'AMS 32 tray 0 now reports no filament (cleared).'};
  const ok = await f.service.setPrinterSlot({destinationId: 'current', amsId: 32, trayId: 0, clear: true});
  assert.equal(ok.result.status, 'applied');
});

test('physics cache invalidates when bedType or nozzleType changes on the printer selection', async t => {
  const f = await setup(t, {sliceArgs: true});
  f.deps.print.services.selection = {model: 'h3c', bedType: 'Textured PEI Plate', nozzleType: 'hardened_steel'};
  await f.service.estimate(f.object.id);
  assert.equal(f.runs.filter(r => r.estimate).length, 1);
  f.deps.print.services.selection = {model: 'h3c', bedType: 'Smooth PEI Plate', nozzleType: 'hardened_steel'};
  await f.service.estimate(f.object.id);
  assert.equal(f.runs.filter(r => r.estimate).length, 2, 'bedType change must reslice');
  f.deps.print.services.selection = {model: 'h3c', bedType: 'Smooth PEI Plate', nozzleType: 'stainless_steel'};
  await f.service.estimate(f.object.id);
  assert.equal(f.runs.filter(r => r.estimate).length, 3, 'nozzleType change must reslice');
});

test('engineering details follow the live setting without re-slicing, editing the recipe or creating a warning',async t=>{
  const f=await setup(t,{reports:[status('RUNNING',10)],sliceArgs:true});
  const slice=shownSlice('already sliced');
  let calls=0;
  f.deps.print.services.runner.estimate=async()=>{
    calls++;
    return {...slice,previewSupported:true,estimate:{seconds:60,grams:1},settings:{},
      processNote:'Visible surface faces up.',engineeringNote:'Check thin areas in the preview.'};
  };
  const get=async()=>f.service.estimate(f.object.id);
  const start=await get();
  assert.equal(start.processNote,'Visible surface faces up.');
  await f.deps.settings.changeLab(previous=>({...previous,enabled:true}));
  const engineering=await get();
  assert.equal(engineering.processNote,'Visible surface faces up. Check thin areas in the preview.');
  await f.deps.settings.changeLab(previous=>({...previous,enabled:false}));
  const standard=await get();
  assert.equal(standard.processNote,start.processNote);
  for(const shown of [start,engineering,standard]){
    assert.equal(shown.sliceSha256,start.sliceSha256);
    assert.equal(shown.engineeringNote,undefined);
    assert.equal(shown.slicerWarning,undefined);
    (await import('@scan-to-make/contracts/counterpart')).PrintEstimateSchema.parse(shown);
  }
  assert.ok(start.sliceSha256);
  assert.equal(calls,1);
});
