import test from 'node:test';
import assert from 'node:assert/strict';
import {PrinterSession} from '@scan-to-make/printer-handoff';
import {PrinterDestinationSchema} from '@scan-to-make/contracts/counterpart';
import {PrinterDirectory, READINESS_REFRESH_MS} from '../dist/printing/directory.js';

const tool = (name, properties = {}) => ({name, inputSchema: {type: 'object', properties}});
const until = async check => { for (let i = 0; i < 400; i++) { if (await check()) return; await new Promise(resolve => setTimeout(resolve, 5)); } throw new Error('timed out'); };
// What bambu-printer-mcp answers for a P1S (counterpart/1): its capabilities, and its reports as counterpart_print_progress.
const INFO = {contract: 'counterpart/1', server: {name: 'bambu-printer-mcp', version: '1.1.61'}, printer: {kind: 'bambu', host: '192.0.2.1', model: 'A1 Mini'},
  capabilities: {progress: true, layers: true, camera: 'bambu-tcp', filaments: 'ams', pause: true, resume: false, cancel: true, print3mf: true, gcode: true}};
const CONTRACT = [tool('counterpart_printer_info'), tool('counterpart_print_progress')];
const progress = state => ({contract: 'counterpart/1', observedAt: new Date().toISOString(), state, problems: []});
function destination({id = 'current', tools, status, failing = () => false, info = INFO, infoFails = 0}) {
  let directory;
  const reads = [];
  const factory = () => ({
    catalog: undefined,
    async connect() { if (failing()) throw Object.assign(new Error('down'), {code: 'connection-failed'}); this.catalog = {server: {name: 'bambu-printer-mcp', version: '1.1.44'}, tools}; return this.catalog; },
    hasTool(name) { return tools.some(item => item.name === name); },
    getTool(name) { return tools.find(item => item.name === name); },
    async callTool(name) {
      if (name === 'counterpart_printer_info') {
        if (infoFails-- > 0) throw Object.assign(new Error('MCP error -32001: Request timed out'), {code: 'tool-failed'});
        return {content: [{type: 'text', text: JSON.stringify(info)}]};
      }
      reads.push(name); return {content: [{type: 'text', text: JSON.stringify(await status())}]};
    },
    async close() {},
  });
  const session = new PrinterSession(id, {backend: 'bambu-printer-mcp', process: {command: '/usr/bin/true'}, selection: {model: 'p1s'}},
    {clientFactory: factory, onConnect: catalog => directory.connected(id, catalog)});
  return {session, reads, set: value => { directory = value; }};
}
const catalog = {defaultDestinationId: 'current', destinations: [{id: 'current', aliases: ['old-duplicate'], name: 'Bambu Lab P1S', backend: 'bambu-printer-mcp', source: 'current', origin: 'printer-handoff'}],
  resolve: () => undefined, canonical: id => id === 'current' || id === 'old-duplicate' ? 'current' : undefined};

test('the catalog carries only the latest route advisory for that printer, including while idle', async t => {
  const printAdvisory = {code: 'authorization-control-active', message: 'Authorization Control is active.'};
  const d = destination({tools: CONTRACT, status: () => ({...progress('idle'), printAdvisory})});
  t.after(() => d.session.close());
  const printers = {...catalog, destinations: [...catalog.destinations, {...catalog.destinations[0], id: 'second'}]};
  const directory = new PrinterDirectory(printers, id => id === 'current' ? d.session : undefined);
  d.set(directory);
  await directory.refresh('current');
  const [first, second] = directory.list().destinations;
  assert.equal(first.state, 'ready');
  assert.deepEqual(PrinterDestinationSchema.parse(first).printAdvisory, printAdvisory);
  assert.deepEqual(directory.lastReport('current').problems, []);
  assert.equal(second.printAdvisory, undefined);
  directory.record('current', progress('idle'));
  assert.equal('printAdvisory' in directory.list().destinations[0], false);
  directory.record('current', {...progress('idle'), printAdvisory});
  directory.record('current', undefined, true);
  assert.equal('printAdvisory' in directory.list().destinations[0], false);
});

test('a late read on the previous route cannot restore its advisory or block a new read', async t => {
  const old = Promise.withResolvers();
  const d = destination({tools: CONTRACT, status: () => d.reads.length === 1 ? old.promise : progress('idle')});
  t.after(() => d.session.close());
  const directory = new PrinterDirectory(catalog, () => d.session);
  d.set(directory);
  const pending = directory.refresh('current');
  await until(() => d.reads.length === 1);
  directory.invalidateReport('old-duplicate');
  const fresh = directory.refresh('current');
  await until(() => d.reads.length === 2);
  await fresh;
  old.resolve({...progress('idle'), printAdvisory: {code: 'old', message: 'Previous connection'}});
  await pending;
  assert.equal(directory.lastState('current'), 'ready');
  assert.equal(directory.list().destinations[0].printAdvisory, undefined);
});

test('a new project can choose the sole ready printer from fresh reports without starting a refresh', async t => {
  let now = 1000;
  const progress = (state, at = now) => ({contract:'counterpart/1', state, observedAt:new Date(at).toISOString(), problems:[]});
  const printers = {...catalog, destinations: [...catalog.destinations, {id:'second'}], canonical: id => id};
  const second = destination({id:'second', tools:CONTRACT, status:() => progress('idle')});
  t.after(() => second.session.close());
  const directory = new PrinterDirectory(printers, () => second.session, {now:() => now});
  second.set(directory);
  await directory.refresh('second');
  await until(() => directory.capabilities('second')?.contract);
  directory.refresh = () => assert.fail('creating a project must not ask any printer for a report');
  for (const state of [undefined, 'idle', 'printing']) {
    directory.record('current', state && progress(state));
    assert.equal(directory.newProjectDestination(), undefined);
  }
  directory.record('current', progress('offline'));
  assert.equal(directory.newProjectDestination(), 'second');
  assert.equal(printers.defaultDestinationId, 'current');
  for (const observedAt of [progress('idle', now - 300_000).observedAt, progress('idle', now + 1).observedAt, undefined, 'bad']) {
    directory.record('second', {...progress('idle'), observedAt});
    assert.equal(directory.newProjectDestination(), undefined, 'newly read, stale ready report');
    directory.record('second', progress('idle'));
    directory.record('current', {...progress('offline'), observedAt});
    assert.equal(directory.newProjectDestination(), undefined, 'newly read, stale offline report');
    directory.record('current', progress('offline'));
  }
  now += READINESS_REFRESH_MS;
  directory.record('second', progress('idle'));
  assert.equal(directory.newProjectDestination(), undefined, 'offline report expired');
  directory.record('current', undefined, true);
  assert.equal(directory.newProjectDestination(), 'second');
  now += READINESS_REFRESH_MS;
  directory.record('current', progress('offline'));
  assert.equal(directory.newProjectDestination(), undefined, 'ready report expired');
});

test('a new project leaves an ambiguous or unverified printer choice alone', async t => {
  const printers = {...catalog, destinations: [...catalog.destinations, {id:'second'}, {id:'third'}], canonical: id => id};
  const sessions = new Map();
  const directory = new PrinterDirectory(printers, id => sessions.get(id));
  const connect = async (id, info) => {
    const d = destination({id, tools:CONTRACT, status:() => progress('idle'), info});
    t.after(() => d.session.close());
    sessions.set(id, d.session);
    d.set(directory);
    await d.session.connect();
    await until(() => directory.capabilities(id)?.contract);
  };
  directory.record('current', progress('offline'));
  directory.record('second', progress('idle'));
  directory.record('third', progress('printing'));
  assert.equal(directory.newProjectDestination(), undefined, 'no capabilities yet');
  await connect('second', {...INFO, live:false});
  assert.equal(directory.newProjectDestination(), undefined, 'configuration only');
  await connect('second', {...INFO, capabilities:{...INFO.capabilities, print3mf:false, gcode:false}});
  assert.equal(directory.newProjectDestination(), undefined, 'monitoring only');
  await connect('second', INFO);
  assert.equal(directory.newProjectDestination(), 'second');
  directory.record('third', undefined);
  assert.equal(directory.newProjectDestination(), undefined, 'another printer has unknown readiness');
  directory.record('third', progress('idle'));
  await connect('third', INFO);
  assert.equal(directory.newProjectDestination(), undefined, 'two printers are ready');
});

test('a printer list answers at once, then fills in state and capabilities from the session without waiting on it', async () => {
  let now = 1_000_000;
  const d = destination({tools: [...CONTRACT, tool('camera_snapshot'), tool('pause_print')], status: () => progress('printing')});
  const directory = new PrinterDirectory(catalog, id => id === 'current' ? d.session : undefined, {now: () => now});
  d.set(directory);
  const first = directory.list();
  assert.deepEqual(JSON.parse(JSON.stringify(first)).destinations[0].aliases, ['old-duplicate']);
  assert.equal(first.destinations[0].state, 'unknown');
  assert.equal(first.destinations[0].capabilities, undefined);
  await directory.refresh('current');
  await until(() => directory.capabilities('current')?.contract);
  const second = directory.list().destinations[0];
  assert.equal(second.state, 'busy');
  assert.equal(second.stateCheckedAt, new Date(now).toISOString());
  assert.equal(second.capabilities.camera, 'bambu-tcp');
  assert.deepEqual(second.capabilities.missing.includes('resume'), true);
  assert.equal(directory.lastReport('old-duplicate').state, 'printing');
  // At most one background read per destination every 30 s.
  directory.list(); directory.list();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(d.reads.length, 1);
  now += READINESS_REFRESH_MS;
  await directory.refresh('current');
  assert.equal(d.reads.length, 2);
});

test('a printer info read that fails is tried again at the next refresh, so a timeout never leaves the printer without its capabilities', async () => {
  let now = 1_000_000;
  const d = destination({tools: [...CONTRACT, tool('camera_snapshot'), tool('pause_print')], status: () => progress('idle'), infoFails: 1});
  const directory = new PrinterDirectory(catalog, id => id === 'current' ? d.session : undefined, {now: () => now});
  d.set(directory);
  await directory.refresh('current');
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(directory.capabilities('current').contract, undefined, 'the first read timed out');
  assert.deepEqual([directory.capabilities('current').camera, directory.capabilities('current').pause], ['none', false]);
  now += READINESS_REFRESH_MS;
  await directory.refresh('current');
  assert.equal(directory.capabilities('current').contract, 'counterpart/1');
  assert.deepEqual([directory.capabilities('current').camera, directory.capabilities('current').pause], ['bambu-tcp', true]);
  // Once it has answered, a refresh reads only the printer's progress.
  const reads = d.reads.length;
  now += READINESS_REFRESH_MS;
  await directory.refresh('current');
  assert.deepEqual(d.reads.slice(reads), ['counterpart_print_progress']);
});

test('a printer whose MCP can\'t be reached reads as offline', async () => {
  const d = destination({tools: CONTRACT, status: () => ({}), failing: () => true});
  const directory = new PrinterDirectory(catalog, () => d.session);
  d.set(directory);
  await directory.refresh('current');
  assert.equal(directory.list().destinations[0].state, 'offline');
});

test('camera frames go to the destination\'s own route on mcp-3D-printer-server', async () => {
  const {CameraFrames} = await import('../dist/printing/camera.js');
  const calls = [];
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(8)]);
  const tools = [tool('camera_snapshot', {host: {}, type: {}, port: {}, timeout_ms: {}})];
  const session = new PrinterSession('voron', {backend: 'mcp-3d-printer-server', process: {command: '/usr/bin/true'}, selection: {host: 'voron.local', printerType: 'klipper', port: '7125'}}, {clientFactory: () => ({
    catalog: undefined,
    async connect() { this.catalog = {server: {name: 'mcp-3d-printer-server', version: '1'}, tools}; return this.catalog; },
    hasTool: name => tools.some(item => item.name === name), getTool: name => tools.find(item => item.name === name),
    async callTool(name, args) { calls.push(args); return {content: [{type: 'text', text: JSON.stringify({format: 'image/jpeg', base64: jpeg.toString('base64')})}]}; },
    async close() {},
  })});
  await new CameraFrames().frame('voron', session);
  assert.deepEqual(calls, [{host: 'voron.local', type: 'klipper', port: '7125', timeout_ms: 8000}]);
});

test('a view shares recent camera frames and event snapshots without overlapping captures', async () => {
  const {CameraFrames, CAMERA_STALE_MS} = await import('../dist/printing/camera.js');
  const frameOf = n => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(8, n)]);
  let calls = 0, gate;
  const tools = [tool('camera_snapshot', {timeout_ms: {}})];
  const session = new PrinterSession('p1s', {backend: 'bambu-printer-mcp', process: {command: '/usr/bin/true'}}, {clientFactory: () => ({
    catalog: undefined,
    async connect() { this.catalog = {server: {name: 'bambu-printer-mcp', version: '1'}, tools}; return this.catalog; },
    hasTool: name => tools.some(item => item.name === name), getTool: name => tools.find(item => item.name === name),
    async callTool() {
      const n = ++calls;
      if (n > 1) await new Promise(resolve => { gate = resolve; });
      return {content: [{type: 'text', text: JSON.stringify({format: 'image/jpeg', base64: frameOf(n).toString('base64'), capturedAt: new Date(Date.UTC(2026, 10, 1, 0, 0, n)).toISOString()})}]};
    },
    async close() {},
  })});
  const clock = {t: 1_000_000};
  const camera = new CameraFrames({now: () => clock.t});
  const view = {view: true};
  const first = await camera.frame('p1s', session, view);
  assert.equal(first.bytes[4], 1);
  assert.equal(session.health().holders, 1, 'a viewer holds the session');
  // 5 s later: the last frame at once, with when it was really taken, while the next one is fetched.
  clock.t += 5000;
  const meanwhile = await camera.frame('p1s', session, view);
  assert.equal(meanwhile.capturedAt, first.capturedAt);
  await until(() => calls === 2);
  clock.t += 1000;
  assert.equal((await camera.frame('p1s', session, view)).capturedAt, first.capturedAt, 'one fetch at a time');
  assert.equal(calls, 2);
  // An event's frame (no `view`) waits for the fetch in flight rather than taking the older one.
  const forEvent = camera.frame('p1s', session);
  gate();
  assert.equal((await forEvent).bytes[4], 2);
  assert.equal(calls, 2);
  await until(async () => (await camera.frame('p1s', session, view)).bytes[4] === 2);
  // Too old to show: wait for a fresh one.
  clock.t += CAMERA_STALE_MS + 1;
  const waiting = camera.frame('p1s', session);
  await until(() => calls === 3);
  gate();
  assert.equal((await waiting).bytes[4], 3);
  camera.close();
  assert.equal(session.health().holders, 0, 'closing lets the session go');
  await session.close();
});

test('printing() asks the printer now, so a print with no project (the phone handoff) still counts', async () => {
  let state = 'printing', now = 1_000_000;
  const d = destination({tools: CONTRACT, status: () => progress(state)});
  const directory = new PrinterDirectory(catalog, id => id === 'current' ? d.session : undefined, {now: () => now});
  d.set(directory);
  assert.equal(await directory.printing('current'), true);
  assert.equal(await directory.printing('old-duplicate'), true, 'a duplicate id is the same printer');
  state = 'finished';
  // Not from the 30 s cache: the second read sees the print end at once.
  assert.equal(await directory.printing('current'), false);
  assert.equal(d.reads.length, 3);
  assert.equal(await directory.printing('nowhere'), false);
  // A printer that can't be read isn't printing.
  const down = destination({tools: CONTRACT, status: () => ({}), failing: () => true});
  const offline = new PrinterDirectory(catalog, id => id === 'current' ? down.session : undefined, {now: () => now});
  down.set(offline);
  assert.equal(await offline.printing('current'), false);
});


test('concurrent fresh camera requests share one snapshot, while a later fresh request bypasses the cache', async () => {
  const {CameraFrames} = await import('../dist/printing/camera.js');
  const camera = new CameraFrames();
  const pending = Promise.withResolvers();
  let snapshots = 0;
  const session = {connect: async () => {}, hasTool: () => true, getTool: () => tool('camera_snapshot'), config: {},
    call: async () => { snapshots++; await pending.promise; return {content: [{type: 'text', text: JSON.stringify({base64: Buffer.from([0xff, 0xd8, snapshots]).toString('base64')})}]}; }};
  const first = camera.frame('current', session, {fresh: true});
  const second = camera.frame('current', session, {fresh: true});
  await new Promise(resolve => setImmediate(resolve));
  pending.resolve();
  const frames = await Promise.all([first, second]);
  assert.equal(snapshots, 1, 'fresh bypasses old frames, not a snapshot already being captured');
  assert.deepEqual(frames[0], frames[1]);
  await camera.frame('current', session, {fresh: true});
  assert.equal(snapshots, 2);
  camera.close();
});

const named = (name, backend = 'bambu-printer-mcp') => ({defaultDestinationId: 'current',
  destinations: [{id: 'current', name, address: '192.0.2.1', backend, source: 'current', origin: 'printer-handoff'}],
  resolve: () => undefined, canonical: id => id === 'current' ? 'current' : undefined});
async function listedName(catalog, info = INFO) {
  const d = destination({tools: [...CONTRACT], status: () => progress('idle'), info});
  const directory = new PrinterDirectory(catalog, id => id === 'current' ? d.session : undefined, {now: () => 1_000_000});
  d.set(directory);
  const before = directory.list().destinations[0].name;
  await directory.refresh('current');
  await until(() => directory.capabilities('current')?.contract);
  return {before, after: directory.list().destinations[0].name};
}

test('a printer nobody named is listed by the display name its MCP reports, exactly as reported (first look U9, review F1)', async () => {
  // bambu-printer-mcp's own display name, as its counterpart_printer_info gives it: no brand added, nothing uppercased.
  assert.deepEqual(await listedName(named('Your printer')), {before: 'Your printer', after: 'A1 Mini'});
  // mcp-3D-printer-server's shape: another kind and a mixed-case model, passed through the same way.
  const prusa = {...INFO, server: {name: 'mcp-3D-printer-server', version: '1.2.40'}, printer: {kind: 'prusa', host: '192.0.2.1', model: 'Original Prusa MK4S'}};
  assert.equal((await listedName(named('Your printer', 'mcp-3d-printer-server'), prusa)).after, 'Original Prusa MK4S');
});

test('a chosen name that looks generated stays after the live printer replies (#781)', async () => {
  for (const name of ['Your printer', 'Printer 2', 'Bambu printer', 'Configured printer', 'Printer at the back']) {
    const catalog = {...named(name), namedByUser: id => id === 'current'};
    assert.deepEqual(await listedName(catalog), {before: name, after: name});
  }
});

test('names older builds generated count as unnamed; a name someone gave stays (review F6)', async () => {
  for (const legacy of ['Bambu printer', 'Configured printer', 'Printer at 192.0.2.1', 'Printer 2']) assert.equal((await listedName(named(legacy))).after, 'A1 Mini', legacy);
  assert.equal((await listedName(named('Garage printer'))).after, 'Garage printer');
});

test('a config that names a model still shows what the MCP reports; an MCP that cannot be asked leaves where it is (F1 follow-up)', async () => {
  // The config says "p1s": the companion composes nothing from it; the MCP's own display name is shown.
  const withModel = named('Your printer');
  withModel.destinations[0].model = 'p1s';
  assert.equal((await listedName(withModel)).after, 'A1 Mini');
  // No counterpart_printer_info (an MCP without the contract, or one that never answers): "Your printer", never its address.
  const d = destination({tools: [tool('get_printer_status')], status: () => ({connected: true, status: 'idle'})});
  const directory = new PrinterDirectory(named('Your printer'), id => id === 'current' ? d.session : undefined, {now: () => 1_000_000});
  d.set(directory);
  await directory.refresh('current');
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(directory.list().destinations[0].name, 'Your printer');
});

// #766: both MCPs now say the model with its maker (printer.displayName, "Bambu Lab P1S"). A printer nobody named shows that,
// exactly as given; a name the person chose stays; an MCP without it keeps showing its model as before.
test('#766: a printer nobody named shows the display name its MCP gives; a chosen name stays; without one, the model', async () => {
  const p1s = {...INFO, server: {name: 'bambu-printer-mcp', version: '1.1.94'}, printer: {kind: 'bambu', host: '192.0.2.1', model: 'P1S', displayName: 'Bambu Lab P1S'}};
  assert.deepEqual(await listedName(named('Your printer'), p1s), {before: 'Your printer', after: 'Bambu Lab P1S'});
  for (const legacy of ['Bambu printer', 'Configured printer', 'Printer at 192.0.2.1', 'Printer 2']) assert.equal((await listedName(named(legacy), p1s)).after, 'Bambu Lab P1S', legacy);
  assert.equal((await listedName(named('Garage printer'), p1s)).after, 'Garage printer');
  // Whatever the MCP's words, they are shown as given: the companion knows no makers.
  const generic = {...INFO, server: {name: 'mcp-3D-printer-server', version: '1.2.76'}, printer: {kind: 'prusa', host: '192.0.2.1', model: 'MK4S', displayName: 'Original Prusa MK4S'}};
  assert.equal((await listedName(named('Your printer', 'mcp-3d-printer-server'), generic)).after, 'Original Prusa MK4S');
  // An MCP without displayName: its model, as before.
  const {displayName: _displayName, ...modelOnly} = p1s.printer;
  assert.equal((await listedName(named('Your printer'), {...p1s, printer: modelOnly})).after, 'P1S');
  // A display name and no model is still a name to show.
  const {model: _model, ...nameOnly} = p1s.printer;
  assert.equal((await listedName(named('Your printer'), {...p1s, printer: nameOnly})).after, 'Bambu Lab P1S');
});

test('#766: nameOf, which project snapshots and event words read, gives the same display name the list shows', async () => {
  const p1s = {...INFO, printer: {kind: 'bambu', host: '192.0.2.1', model: 'P1S', displayName: 'Bambu Lab P1S'}};
  const d = destination({tools: [...CONTRACT], status: () => progress('idle'), info: p1s});
  const directory = new PrinterDirectory(named('Your printer'), id => id === 'current' ? d.session : undefined, {now: () => 1_000_000});
  d.set(directory);
  await directory.refresh('current');
  await until(() => directory.capabilities('current')?.contract);
  assert.equal(directory.nameOf('current'), 'Bambu Lab P1S');
  assert.equal(directory.nameOf('current'), directory.list().destinations[0].name);
});

// A printer set up in both MCPs is listed as one printer, and each MCP it is set up in carries its own install,
// label, and versions so Settings can update both installs (matches packages/contracts/fixtures/printer-both-mcps.json).
test('each MCP a printer is set up in names its install, label and versions', async () => {
  const {readFile} = await import('node:fs/promises');
  const expected = JSON.parse(await readFile(new URL('../../../packages/contracts/fixtures/printer-both-mcps.json', import.meta.url), 'utf8'));
  const both = {...catalog, destinations: [{id: 'current', name: 'Bambu Lab P1S', backend: 'bambu-printer-mcp', source: 'current', origin: 'printer-handoff',
    mcps: [{backend: 'bambu-printer-mcp', destinationId: 'current'}, {backend: 'mcp-3d-printer-server', destinationId: 'counterpart-a07c6f7d'}]}]};
  const directory = new PrinterDirectory(both, () => undefined);
  const installs = {current: ['mcp-812bcaf2d1ff2948', '1.1.73'], 'counterpart-a07c6f7d': ['mcp-3a2f0c9e5b7d1e44', '1.2.56']};
  directory.useVersions({mcpId: id => installs[id]?.[0], version: id => installs[id]?.[1],
    latestVersion: pkg => ({'bambu-printer-mcp': '1.1.78', 'mcp-3d-printer-server': '1.2.58'})[pkg]});
  assert.deepEqual(JSON.parse(JSON.stringify(directory.list())), expected);
  // A companion's updater without `version` (or none at all) still lists both MCPs.
  directory.useVersions({mcpId: () => undefined, latestVersion: () => undefined});
  assert.deepEqual(directory.list().destinations[0].mcps, [{backend: 'bambu-printer-mcp', destinationId: 'current', label: 'bambu-printer-mcp'},
    {backend: 'mcp-3d-printer-server', destinationId: 'counterpart-a07c6f7d', label: 'mcp-3D-printer-server'}]);
});

test("configuration-only capabilities are usable immediately and refreshed after a printer comes back (#815)", async () => {
  let now = 1_000_000;
  const info = {...INFO, live: false, capabilities: {...INFO.capabilities, camera: 'none', pause: false}};
  const d = destination({tools: [...CONTRACT, tool('camera_snapshot'), tool('pause_print')], status: () => progress('idle'), info});
  const directory = new PrinterDirectory(catalog, () => d.session, {now: () => now});
  d.set(directory);
  await directory.refresh('current');
  await until(() => directory.capabilities('current')?.contract === 'counterpart/1');
  assert.equal(directory.capabilities('current').pause, false);
  Object.assign(info, INFO, {live: true});
  // The active print monitor refreshes progress more often than capabilities.
  now += READINESS_REFRESH_MS;
  directory.record('current', progress('printing'));
  await directory.refresh('current');
  assert.equal(directory.capabilities('current').pause, true);
  assert.equal(directory.capabilities('current').camera, 'bambu-tcp');
  // A subsequent progress read must not probe again once live capabilities are in hand.
  info.capabilities = {...INFO.capabilities, pause: false};
  now += READINESS_REFRESH_MS;
  await directory.refresh('current');
  assert.equal(directory.capabilities('current').pause, true);
});

test('a connection and immediate refresh share the same live capabilities probe (#815)', async () => {
  const reply = Promise.withResolvers();
  const tools = [...CONTRACT, tool('pause_print')];
  const published = {server: INFO.server, tools};
  let calls = 0;
  const session = {
    config: {backend: 'bambu-printer-mcp', process: {command: '/usr/bin/true'}, selection: {model: 'p1s'}},
    catalog: published, getTool: name => tools.find(item => item.name === name), hasTool: () => true,
    call: async name => {
      if (name !== 'counterpart_printer_info') return {structuredContent: progress('idle')};
      calls++;
      await reply.promise;
      return {structuredContent: {...INFO, live: true}};
    },
  };
  const directory = new PrinterDirectory(catalog, () => session);
  directory.connected('current', published);
  const refreshing = directory.refresh('current');
  await new Promise(resolve => setImmediate(resolve));
  reply.resolve();
  await refreshing;
  assert.equal(calls, 1);
  assert.equal(directory.capabilities('current').pause, true);
});

test('only explicit refusal of both print formats labels a connection status only (#892)', async () => {
  for (const [print3mf, gcode] of [[false, false], [true, false], [false, true]]) {
    const info = {...INFO, printer: {...INFO.printer, displayName: 'Example'}, capabilities: {...INFO.capabilities, print3mf, gcode}};
    const d = destination({tools: [...CONTRACT, tool('get_printer_filaments')], status: () => progress('idle'), info});
    const directory = new PrinterDirectory(catalog, () => d.session);
    d.set(directory);
    await directory.refresh('current');
    await until(() => directory.capabilities('current')?.contract);
    const row = directory.list().destinations[0];
    assert.equal(row.name.includes('(status only)'), !print3mf && !gcode);
    const parsed = PrinterDestinationSchema.safeParse(row);
    assert.ok(parsed.success, parsed.error?.message);
    assert.equal(row.state, print3mf || gcode ? 'ready' : 'monitoring');
    assert.equal(directory.lastState('current'), row.state);
    assert.equal(row.capabilities.materialChoice, print3mf || gcode);
    assert.equal(row.capabilities.filaments, print3mf || gcode ? 'ams' : 'none');
    if (!print3mf && !gcode) {
      for (const feature of ['quality','strength','multiColour','copies','layerPauses']) assert.equal(row.capabilities[feature], false);
      directory.record('current', progress('printing'));
      assert.equal(directory.lastState('current'), 'busy');
      directory.record('current', undefined, true);
      assert.equal(directory.lastState('current'), 'offline');
      directory.record('current', progress('idle'));
    }
    assert.equal(row.capabilities.progress, true);
    assert.equal(directory.lastReport('current').state, 'idle');
    await d.session.close();
  }
});


for (const liveFirst of [false, true]) test(`a cold print checks the destination before trays and plates (#892, live first ${liveFirst})`, async () => {
  const live = Promise.withResolvers(), configured = Promise.withResolvers();
  const tools = [tool('counterpart_printer_info', {configured_only: {type: 'boolean'}}), tool('get_printer_filaments')];
  const published = {server: INFO.server, tools};
  const asks = [];
  let connected = false;
  const session = {
    config: {backend: 'bambu-printer-mcp', process: {command: '/usr/bin/true'}, selection: {model: 'p1s'}},
    connect: async () => {
      if (!connected) { connected = true; directory.connected('current', published); }
      return published;
    },
    hasTool: () => true, getTool: name => tools.find(item => item.name === name),
    call: async (name, args) => {
      assert.equal(name, 'counterpart_printer_info');
      asks.push(!!args.configured_only);
      return {structuredContent: await (args.configured_only ? configured.promise : live.promise)};
    },
  };
  const directory = new PrinterDirectory(catalog, () => session);
  const first = directory.capabilitiesForPrint('old-duplicate');
  const second = directory.capabilitiesForPrint('current');
  const monitor = {...INFO, live:false, capabilities:{...INFO.capabilities, print3mf:false, gcode:false}};
  await until(() => asks.length === 2);
  if (liveFirst) {
    live.resolve({...INFO, live:true});
    await until(() => directory.capabilities('current')?.filaments === 'ams');
  }
  configured.resolve(monitor);
  assert.equal((await first).statusOnly, liveFirst ? undefined : true);
  assert.equal((await second).filaments, liveFirst ? 'ams' : 'none');
  assert.deepEqual(asks, [false, true]);
  live.resolve({...INFO, live:true});
  await until(() => directory.capabilities('current')?.filaments === 'ams');
  assert.equal((await directory.capabilitiesForPrint('current')).statusOnly, undefined);
  assert.deepEqual(asks, [false, true]);
});
