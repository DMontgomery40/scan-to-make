import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir, readFile, rm, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {request as send} from 'node:http';
import {PrinterSession} from '@scan-to-make/printer-handoff';
import {RemoteAuthStore} from '../dist/remote-auth.js';
import {startCompanionServer} from '../dist/server.js';
import {ObjectStore} from '../dist/objects/store.js';
import {createControlDispatcher} from '../dist/local-control-services.js';
import {ObjectService} from '../dist/objects/service.js';
import {loadPrinterCatalog} from '../dist/objects/printers.js';
import {PrinterDirectory} from '../dist/printing/directory.js';
import {PrintGate} from '../dist/printing/print-gate.js';
import {PrinterSetup} from '../dist/printing/setup.js';
import {hostEnvironment} from '../dist/printing/mcp-install.js';
import {tempDir} from './support/temp.mjs';

async function fixture(t, second = false) {
  const home = await tempDir('phone-printer-settings-');
  t.after(() => rm(home, {recursive: true, force: true}));
  const clone = join(home, 'generic');
  await mkdir(clone);
  const settings = 'PRINTER_HOST=192.0.2.1\nBAMBU_SERIAL=01P00A123456789\nBAMBU_MODEL=p1s\n';
  await writeFile(join(home, '.env'), settings);
  await writeFile(join(clone, '.env'), settings + 'PRINTER_TYPE=bambu\n');
  const configPath = join(home, 'mcp.json');
  await writeFile(configPath, JSON.stringify({mcpServers: {generic: {command: 'node', args: [join(clone, 'mcp-3D-printer-server/dist/index.js')], cwd: clone}}}));
  const config = {backend: 'bambu-printer-mcp', process: {command: '/usr/bin/true', cwd: home}};
  const env = {...hostEnvironment(join(home, 'data')), home};
  const profilesPath = join(env.appPrinters, 'profiles.json');
  if (second) {
    const extra = join(home, 'other');
    await mkdir(extra);
    await writeFile(join(extra, '.env'), 'PRINTER_HOST=192.0.2.2\nBAMBU_SERIAL=32X00B123456789\nBAMBU_MODEL=h3c\n');
    const sources = JSON.parse(await readFile(configPath, 'utf8'));
    sources.mcpServers.other = {command: 'node', args: [join(extra, 'bambu-printer-mcp/dist/index.js')], cwd: extra};
    await writeFile(configPath, JSON.stringify(sources));
  }
  const load = () => loadPrinterCatalog(config, {homeDirectory: home, sourcePaths: [configPath], profilesPath});
  const catalog = await load();
  const calls = [];
  let route = 'lan', obnInstalled = false, liveBusy = false, routeBarrier, reloadBarrier;
  const sessions = new Map(catalog.entries().map(entry => [entry.id, new PrinterSession(entry.id, entry.config, {clientFactory: () => ({
    connect: async () => ({server: {name: entry.config.backend, version: '1.0.0'}, tools: [
      {name: 'counterpart_print_route', inputSchema: {type: 'object', properties: {route: {type: 'string'}, setup: {type: 'boolean'}}}},
      {name: 'counterpart_print_progress', inputSchema: {type: 'object'}},
    ]}),
    callTool: async (name, args) => {
      calls.push({name, args});
      if (name === 'counterpart_print_progress') return {content: [{type: 'text', text: JSON.stringify({contract: 'counterpart/1', observedAt: new Date().toISOString(), state: liveBusy ? 'printing' : 'idle', problems: []})}]};
      if (args?.route && routeBarrier) {
        const barrier = routeBarrier; routeBarrier = undefined;
        barrier.started.resolve(); await barrier.finished.promise;
      }
      if (args?.setup === true && args?.route === 'open_bamboo_networking') obnInstalled = true;
      if (args?.route) route = args.route;
      const choices = obnInstalled ? ['lan', 'cloud', 'open_bamboo_networking'] : ['lan', 'cloud'];
      return {content: [{type: 'text', text: JSON.stringify({route, mode: route === 'open_bamboo_networking' ? 'open_bamboo_networking' : 'bambu_network', type: route === 'cloud' ? 'cloud' : 'lan', choices,
        options: [
          {id: 'lan', label: 'Local network', available: true},
          {id: 'cloud', label: 'Bambu Cloud', available: true, controls: 'Controls use Bambu Cloud.'},
          {id: 'open_bamboo_networking', label: 'Open Bamboo Networking', available: obnInstalled,
            ...(obnInstalled ? {} : {canSetUp: true, reason: 'Not set up yet.'}),
            controls: 'Uses Open Bamboo Networking.'},
        ], savedTo: null})}]};
    }, close: async () => {},
  })})]));
  const directory = new PrinterDirectory(catalog, id => sessions.get(id));
  const gate = new PrintGate(), store = new ObjectStore(join(home, 'objects'));
  const objects = new ObjectService({store, printerCatalog: catalog, printers: directory, printGate: gate,
    claudePath: '/unused', handoff: config, runTouchup: async () => { throw Error('unused'); }, stlInfo: async () => undefined});
  const setup = new PrinterSetup({env, profilesPath, gate, configs: () => catalog.entries(), catalog: () => catalog,
    reload: async () => {
      if (reloadBarrier) { const barrier = reloadBarrier; reloadBarrier = undefined; barrier.started.resolve(); await barrier.finished.promise; }
      await catalog.reload();
    }, busy: async id => gate.held(id) || await objects.printerBusy(id) || await directory.printing(id)});
  const auth = await RemoteAuthStore.create(join(home, 'auth'), {host: 'companion.example-tail.ts.net', allowedLogins: ['alice@example.test']});
  const phone = async scopes => { const {code} = await auth.createPairing('alice@example.test', scopes); return auth.exchange('alice@example.test', {code, deviceName: 'Test'}); };
  const full = await phone(['generation:health', 'projects:read', 'projects:write', 'printer-handoff:use']);
  const readOnly = await phone(['projects:read']);
  const printOnly = await phone(['printer-handoff:use']);
  const settingsOnly = await phone(['projects:write']);
  const server = await startCompanionServer({port: 0, remoteAuth: auth, objects, printerSetup: setup});
  t.after(async () => { await server.close(); await objects.close(); for (const session of sessions.values()) await session.close(); });
  const forwarded = JSON.parse(await readFile(new URL('./fixtures/tailscale-serve-v1.94.2.json', import.meta.url), 'utf8')).expected;
  const call = (path, method = 'GET', body, credential = full) => new Promise((resolve, reject) => {
    const req = send(server.url + path, {method, headers: {...forwarded, authorization: `Bearer ${credential.token}`, 'x-scan-device': credential.deviceId, 'content-type': 'application/json'}}, response => {
      const chunks = []; response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => resolve({status: response.statusCode, body: JSON.parse(Buffer.concat(chunks).toString())}));
    }); req.on('error', reject); req.end(body === undefined ? undefined : JSON.stringify(body));
  });
  return {home, call, load, setup, readOnly, printOnly, settingsOnly, objects, store, gate, catalog, calls, liveBusy: value => { liveBusy = value; }, holdRoute: () => {
    const barrier = {started: Promise.withResolvers(), finished: Promise.withResolvers()};
    routeBarrier = barrier;
    return {started: barrier.started.promise, release: () => barrier.finished.resolve()};
  }, holdMcp: () => {
    const barrier = {started: Promise.withResolvers(), finished: Promise.withResolvers()};
    reloadBarrier = barrier;
    return {started: barrier.started.promise, release: () => barrier.finished.resolve()};
  }};
}

test('paired phone reads and changes the actual MCP route and switches the existing MCP preference', async t => {
  const f = await fixture(t);
  const health = await f.call('/healthz');
  assert.equal(health.body.capabilities.printerSettings, true);
  assert.equal(health.body.capabilities.defaultPrinter, true);
  assert.equal(health.body.capabilities.printLayerPauses, true);
  const path = '/v1/objects/printers/current';
  const read = await f.call(path + '/route');
  assert.equal(read.status, 200);
  assert.equal(read.body.route.route, 'lan');
  assert.equal(read.body.route.options[2].canSetUp, true);
  assert.equal(read.body.route.options[2].available, false);
  const setupObn = await f.call(path + '/route', 'PUT', {route: 'open_bamboo_networking', setup: true});
  assert.equal(setupObn.status, 200);
  assert.equal(setupObn.body.route.route, 'open_bamboo_networking');
  assert.equal(setupObn.body.route.options[2].available, true);
  assert.equal(setupObn.body.route.options[2].canSetUp, undefined);
  const changed = await f.call(path + '/route', 'POST', {route: 'cloud'});
  assert.equal(changed.status, 200);
  assert.equal(changed.body.route.options[1].controls, 'Controls use Bambu Cloud.');
  assert.equal((await f.objects.printRoute('current')).route, 'cloud');
  const switched = await f.call(path + '/mcp', 'POST', {backend: 'mcp-3d-printer-server'});
  assert.equal(switched.status, 200);
  assert.equal(switched.body.destinations.find(printer => printer.id === switched.body.destinationId).backend, 'mcp-3d-printer-server');
  assert.equal(f.catalog.canonical('current'), switched.body.destinationId);
});

test('printer settings require their existing scopes and refuse malformed mutations before changing the MCP', async t => {
  const f = await fixture(t), path = '/v1/objects/printers/current';
  for (const [suffix, method, body] of [['/route', 'GET'], ['/route', 'POST', {route: 'cloud'}], ['/mcp', 'POST', {backend: 'mcp-3d-printer-server'}]]) {
    assert.equal((await f.call(path + suffix, method, body, f.readOnly)).status, 403);
  }
  for (const body of [{route: '../cloud'}, {route: 'cloud', destinationId: 'elsewhere'}, null, {route: 'cloud', extra: true}]) {
    assert.equal((await f.call(path + '/route', 'POST', body)).status, 400);
  }
  assert.equal((await f.call(path + '/mcp', 'POST', {backend: 'other'})).status, 400);
  assert.equal((await f.call(path + '/route', 'DELETE')).status, 405);
  assert.equal((await f.call('/v1/objects/printers/missing/route')).status, 404);
  assert.equal(f.calls.length, 0, 'unauthorized or invalid requests must not reach the printer');
  assert.equal((await f.call(path + '/route', 'GET', undefined, f.printOnly)).status, 200);
  assert.equal((await f.call(path + '/route', 'POST', {route: 'cloud'}, f.printOnly)).status, 403);
  assert.equal((await f.call(path + '/route', 'POST', {route: 'lan'}, f.settingsOnly)).status, 403, 'settings permission does not grant printer controls');
  assert.equal((await f.call(path + '/mcp', 'POST', {backend: 'mcp-3d-printer-server'}, f.printOnly)).status, 403, 'print permission does not grant settings mutations');
  assert.equal((await f.call(path + '/mcp', 'POST', {backend: 'mcp-3d-printer-server'}, f.settingsOnly)).status, 403);
});

test('route and MCP mutations refuse active project prints, reservations and printer-reported jobs while reads remain available', async t => {
  const f = await fixture(t), path = '/v1/objects/printers/current';
  const refused = async () => {
    const route = await f.call(path + '/route', 'POST', {route: 'cloud'});
    assert.equal(route.status, 409); assert.match(route.body.error.message, /printing|work|finish/i);
    assert.equal((await f.call(path + '/mcp', 'POST', {backend: 'mcp-3d-printer-server'})).status, 409);
    assert.equal((await f.call(path + '/route')).status, 200, 'connection can still be inspected');
  };
  const object = await f.objects.create();
  await f.store.update(object.id, current => ({...current, state: 'printing', printerDestinationId: 'current'}));
  await refused();
  await f.store.update(object.id, current => ({...current, state: 'ready'}));
  const release = f.gate.hold('current'); await refused(); release();
  f.liveBusy(true); await refused();
  assert.equal(f.calls.filter(call => call.name === 'counterpart_print_route' && call.args?.route).length, 0);
});

test('a route mutation excludes new print admissions until it finishes while connection reads remain free', async t => {
  const f = await fixture(t), path = '/v1/objects/printers/current/route';
  const barrier = f.holdRoute();
  const changing = f.call(path, 'POST', {route: 'cloud'});
  await barrier.started;
  let unexpectedRelease;
  try {
    assert.equal((await f.call(path)).status, 200);
    assert.throws(() => { unexpectedRelease = f.gate.hold('current'); }, /updating/);
    assert.equal((await f.call(path, 'POST', {route: 'lan'})).status, 409);
    assert.equal((await f.call('/v1/objects/printers/current/mcp', 'POST', {backend: 'mcp-3d-printer-server'})).status, 409);
  } finally { unexpectedRelease?.(); barrier.release(); await changing; }
  assert.equal(f.gate.updating('current'), false, 'the exclusion is released after the MCP answers');
  const release = f.gate.hold('current'); release();
});

test('an MCP preference mutation excludes print admissions through both aliases until catalog reload completes', async t => {
  const f = await fixture(t);
  const barrier = f.holdMcp();
  const changing = f.call('/v1/objects/printers/current/mcp', 'POST', {backend: 'mcp-3d-printer-server'});
  await barrier.started;
  let unexpectedRelease;
  try {
    assert.equal((await f.call('/v1/objects/printers/current/route')).status, 200);
    for (const choice of f.catalog.destinations[0].mcps) {
      assert.throws(() => { unexpectedRelease = f.gate.hold(choice.destinationId); }, /updating/);
    }
    assert.equal((await f.call('/v1/objects/printers/current/route', 'POST', {route: 'cloud'})).status, 409);
  } finally { unexpectedRelease?.(); barrier.release(); await changing; }
  for (const choice of f.catalog.destinations[0].mcps) assert.equal(f.gate.updating(choice.destinationId), false);
});

test('paired clients can read every MCP copy, including hidden profiles, without update permission', async t => {
  const f = await fixture(t);
  const response = await f.call('/v1/printers/mcps', 'GET', undefined, f.readOnly);
  const retry = '/v1/printers/mcps?retry=1';
  assert.equal((await f.call(retry, 'GET', undefined, f.readOnly)).status, 200);
  assert.equal((await f.call(retry, 'GET', undefined, f.printOnly)).status, 403);
  assert.equal((await f.call(retry, 'POST', {}, f.readOnly)).status, 405);
  assert.equal(response.status, 200);
  const generic = response.body.packages.find(item => item.package === 'mcp-3d-printer-server');
  assert.equal(generic.uses.length, 1);
  assert.equal(generic.uses[0].printerId, f.catalog.canonical(generic.uses[0].destinationId));
  assert.equal(JSON.stringify(response.body).includes('192.0.2.1'), false, 'process environment is not exposed');
  for (const credential of [f.printOnly, f.settingsOnly])
    assert.equal((await f.call('/v1/printers/mcps', 'GET', undefined, credential)).status, 403);
  assert.equal((await f.call('/v1/printers/mcps', 'POST', {}, f.readOnly)).status, 405);
});

// Lead, Nov 10: an address is never part of a printer's name. Names reach read-only clients, notifications and the Live
// Activity, so no name on any route a read-only client can call carries a host, port or serial from a profile's environment.
test('no printer name a read-only client can read carries a host, port or serial from a profile', async t => {
  const f = await fixture(t);
  const secrets = ['192.0.2.1', '01P00A123456789'];
  // Projects sliced or printed by an older build keep the name it stored with the print: "Printer at <address>".
  const legacy = async destinationId => {
    const {id} = await f.store.create('a bracket');
    await f.store.update(id, o => ({...o, state: 'printed', print: {bundleId: 'b-' + destinationId, destination: {id: destinationId, name: 'Printer at 192.0.2.1'}}}));
    return id;
  };
  const listed = f.catalog.destinations[0];
  const kept = await legacy(listed.id), gone = await legacy('profile:removed-since');
  const names = [];
  const collect = (value, key) => {
    if (Array.isArray(value)) { for (const item of value) collect(item, key); return; }
    if (value && typeof value === 'object') { for (const [k, v] of Object.entries(value)) collect(v, k); return; }
    if (typeof value === 'string' && /name|printer|title|label/i.test(key ?? '')) names.push(`${key}: ${value}`);
  };
  for (const path of ['/v1/printers/mcps', '/v1/objects/printers', '/v1/objects']) {
    const response = await f.call(path, 'GET', undefined, f.readOnly);
    if (response.status !== 200) continue;
    collect(response.body);
  }
  // The catalog every other surface (events, notifications, the Live Activity) takes its names from.
  for (const destination of f.catalog.destinations) names.push(`catalog: ${destination.name}`);
  assert.ok(names.length > 0);
  for (const name of names) for (const secret of secrets) assert.equal(name.includes(secret), false, name);
  assert.ok(f.catalog.destinations.every(destination => !/^Printer at /.test(destination.name)));
  const shown = (await f.call('/v1/objects', 'GET', undefined, f.readOnly)).body.objects;
  assert.equal(shown.find(o => o.id === kept).print.destination.name, listed.name, 'a printer still listed reads as the catalog names it');
  assert.equal(shown.find(o => o.id === gone).print.destination.name, 'Your printer', 'one no longer listed reads as an unnamed printer');
  assert.equal((await f.objects.get(kept)).print.destination.name, listed.name);
  assert.equal((await f.store.get(kept)).print.destination.name, 'Printer at 192.0.2.1', 'what was stored is not rewritten');
});

// Add printer… on the phone: the Mac's own printers.* methods behind HTTP, with the shared answers the iPhone and
// Android tests also read (packages/contracts/fixtures/printer-setup-phone.json).
test('a paired phone adds a printer through the same discover, check, obtain and add calls as the Mac', async t => {
  const f = await fixture(t);
  const answers = JSON.parse(await readFile(new URL('../../../packages/contracts/fixtures/printer-setup-phone.json', import.meta.url), 'utf8'));
  const seen = [];
  const folder = '/home/ada/bambu-printer-mcp';
  f.setup.discover = async () => { seen.push(['discover']); return {...answers.discover, found: [...answers.discover.found, {id: `folder:${folder}`, source: 'folder', name: 'P1S', backend: 'bambu-printer-mcp', printerType: 'bambu', host: '192.168.1.42', folder, added: false}]}; };
  f.setup.check = async printer => { seen.push(['check', printer]); return answers.check.check; };
  f.setup.add = async printer => { seen.push(['add', printer]); return answers.add; };
  f.setup.obtain = async input => { seen.push(['obtain', input]); return input.session ? answers.obtainApproved : answers.obtainPending; };
  assert.equal((await f.call('/healthz')).body.capabilities.printerAdd, true);
  const found = await f.call('/v1/printers/setup/discover', 'POST', {});
  assert.equal(found.status, 200);
  assert.deepEqual(found.body.options, answers.discover.options, 'the MCPs\' own fields reach the phone unchanged');
  // The phones' fixture is what the companion builds from the MCPs' captured counterpart_setup_fields, not hand-made.
  const {setupOptions} = await import('../dist/printing/mcp-setup.js');
  const {SETUP_FIELDS} = await import('./support/setup-mcp.mjs');
  assert.deepEqual(answers.discover.options, setupOptions([
    {package: 'bambu-printer-mcp', label: 'bambu-printer-mcp', setup: SETUP_FIELDS['bambu-printer-mcp'], installed: true},
    {package: 'mcp-3d-printer-server', label: 'mcp-3D-printer-server', setup: SETUP_FIELDS['mcp-3d-printer-server'], installed: true}]));
  assert.deepEqual(found.body.labels, answers.discover.labels, 'each MCP\'s name as people see it, from the companion');
  const p1s = {backend: 'bambu-printer-mcp', printerType: 'bambu', host: '192.168.1.42', serial: '01P00A451601106', model: 'p1s', secret: '12345678'};
  assert.deepEqual((await f.call('/v1/printers/setup/check', 'POST', {printer: p1s})).body, answers.check);
  assert.deepEqual((await f.call('/v1/printers/setup/add', 'POST', {printer: p1s})).body, answers.add);
  const octo = {backend: 'mcp-3d-printer-server', printerType: 'octoprint', host: 'octopi.local', port: '80', field: 'secret'};
  const pending = await f.call('/v1/printers/setup/obtain', 'POST', octo);
  assert.deepEqual(pending.body, answers.obtainPending);
  assert.deepEqual((await f.call('/v1/printers/setup/obtain', 'POST', {...octo, session: pending.body.session})).body, answers.obtainApproved);
  // A found folder adds as it does on the Mac; a path the phone names itself never reaches the setup.
  assert.equal((await f.call('/v1/printers/setup/add', 'POST', {printer: {folder}})).status, 200);
  // A second device's discovery, which no longer lists it, never takes back the folder the first was shown.
  f.setup.discover = async () => answers.discover;
  assert.equal((await f.call('/v1/printers/setup/discover', 'POST', {})).status, 200);
  assert.equal((await f.call('/v1/printers/setup/add', 'POST', {printer: {folder}})).status, 200);
  assert.equal((await f.call('/v1/printers/setup/add', 'POST', {printer: {folder: '/tmp/elsewhere'}})).status, 400);
  assert.equal((await f.call('/v1/printers/setup/check', 'POST', {printer: {folder: '/tmp/elsewhere'}})).status, 400);
  assert.deepEqual(seen.map(([name]) => name), ['discover', 'check', 'add', 'obtain', 'obtain', 'add', 'add']);
  assert.deepEqual(seen[1][1], p1s, 'the Mac\'s PrinterFormSchema parses it');
});

test('phone Add printer needs printing and settings, refuses what the Mac would refuse, and says the MCP\'s words', async t => {
  const f = await fixture(t);
  let reached = 0;
  for (const name of ['discover', 'check', 'add', 'obtain']) f.setup[name] = async () => { reached++; return {}; };
  for (const credential of [f.readOnly, f.printOnly, f.settingsOnly])
    assert.equal((await f.call('/v1/printers/setup/discover', 'POST', {}, credential)).status, 403);
  assert.equal((await f.call('/v1/printers/setup/discover')).status, 405);
  for (const [path, body] of [['check', {printer: {backend: 'bambu-printer-mcp', printerType: 'bambu', host: 'h', port: '0'}}],
    ['add', {printer: {backend: 'mcp-3d-printer-server', printerType: 'octoprint', host: ''}}], ['add', {}],
    ['obtain', {backend: 'mcp-3d-printer-server', printerType: 'octoprint', host: 'octopi.local', field: 'secret', session: 'nope'}],
    ['discover', {extra: true}]])
    assert.equal((await f.call('/v1/printers/setup/' + path, 'POST', body)).status, 400, path);
  assert.equal(reached, 0, 'nothing invalid or unauthorized reaches the MCPs');
  const {PrinterSetupError} = await import('../dist/printing/setup.js');
  f.setup.add = async () => { throw new PrinterSetupError('unavailable', 'Download mcp-3D-printer-server first, then add the printer.'); };
  const refused = await f.call('/v1/printers/setup/add', 'POST', {printer: {backend: 'mcp-3d-printer-server', printerType: 'octoprint', host: 'octopi.local'}});
  assert.equal(refused.status, 503);
  const words = 'Download mcp-3D-printer-server first, then add the printer.';
  assert.deepEqual(refused.body.error, {code: 'unavailable', message: words, sentence: words}, 'the phone shows the setup\'s own sentence');
});

test('a Mac restart hold also covers the paired phone’s setup calls (#838)', async t => {
  const f = await fixture(t);
  assert.equal(f.gate.prepareRestart(), true);
  const printer = {backend: 'bambu-printer-mcp', printerType: 'bambu', host: '192.0.2.4', serial: '01P00A451601106', model: 'p1s', secret: '12345678'};
  const obtain = {backend: 'mcp-3d-printer-server', printerType: 'octoprint', host: 'octopi.local', port: '80', field: 'secret'};
  for (const [method, input] of [['check', {printer}], ['add', {printer}], ['obtain', obtain], ['discover', {}]]) {
    const reply = await f.call('/v1/printers/setup/' + method, 'POST', input);
    assert.equal(reply.status, 409, method);
    assert.match(reply.body.error.message, /restarting/);
  }
  assert.equal(f.setup.working(), false);
  assert.equal((await f.call('/v1/printers/mcps')).status, 200, 'the installed list is still readable');
});

test('the paired phone can change the default and restart with only normal status reads', async t => {
  const f = await fixture(t, true);
  const original = await f.call('/v1/objects/printers');
  assert.equal(original.body.destinations.length, 2);
  assert.equal(original.body.defaultDestinationId, 'current');
  const other = original.body.destinations.find(p => p.id !== 'current');
  const path = '/v1/objects/printers/' + other.id + '/default';
  const changed = await f.call(path, 'POST', {});
  assert.equal(changed.status, 200, JSON.stringify(changed.body));
  assert.equal(changed.body.defaultDestinationId, other.id);
  assert.equal((await f.call('/v1/objects/printers')).body.defaultDestinationId, other.id);
  assert.equal((await f.load()).defaultDestinationId, other.id);
  assert.ok(f.calls.every(call => call.name === 'counterpart_print_progress'));
});

test('Only print plus settings can change the default. A failed save leaves the old choice visible.', async t => {
  const f = await fixture(t, true);
  const other = f.catalog.destinations.find(p => p.id !== 'current').id;
  const path = '/v1/objects/printers/' + other + '/default';
  for (const auth of [f.readOnly, f.printOnly, f.settingsOnly])
    assert.equal((await f.call(path, 'POST', {}, auth)).status, 403);
  for (const body of [{destinationId: 'current'}, {extra: true}, []])
    assert.equal((await f.call(path, 'POST', body)).status, 400);
  assert.equal((await f.call(path, 'PUT', {})).status, 405);
  assert.equal((await f.call('/v1/objects/printers/missing/default', 'POST', {})).status, 409);
  const directory = join(hostEnvironment(join(f.home,'data')).appPrinters, 'default-printer.json');
  await mkdir(directory, {recursive: true});
  const failed = await f.call(path, 'POST', {});
  assert.equal(failed.status, 409);
  assert.ok(!JSON.stringify(failed.body).includes(f.home));
  assert.equal(f.catalog.defaultDestinationId, 'current');
  await rm(directory, {recursive: true});
  assert.equal((await f.call(path, 'POST', {})).status, 200);
  assert.ok(!/32X00B|192\.0\.2\./.test(await readFile(directory, 'utf8')));
});

test('A local default follows the same printer through its other MCP and rejects a different serial at the old address', async t => {
  const f = await fixture(t, true);
  const dispatch = createControlDispatcher({auth: {}, companionVersion: 'test', objects: f.objects});
  const other = f.catalog.destinations.find(p => p.id !== 'current').id;
  const selected = await dispatch('printers.setDefault', {destinationId: other});
  assert.equal(f.objects.defaultPrinterAvailable, true);
  assert.equal(selected.defaultDestinationId, other);
  const profile = join(f.home, 'other', '.env');
  const saved = await readFile(profile, 'utf8');
  await writeFile(profile, saved.replace('32X00B', '32X00C'));
  assert.equal((await f.load()).defaultDestinationId, 'current');
  await assert.rejects(dispatch('printers.setDefault', {destinationId: other}), error => error.code === 'conflict');
  await writeFile(profile, saved);
  const original = await dispatch('printers.setDefault', {destinationId: 'current'});
  assert.equal(original.defaultDestinationId, 'current');
  await f.setup.chooseMcp('current', 'mcp-3d-printer-server');
  const winner = f.catalog.canonical('current');
  assert.notEqual(winner, 'current');
  assert.equal(f.catalog.defaultDestinationId, winner);
  assert.equal((await f.load()).defaultDestinationId, winner);
  assert.equal((await dispatch('printers.setDefault', {destinationId: 'current'})).defaultDestinationId, winner);
});

test('Catalog reloads serialize with default saves. Removing the last matching profile forgets the choice.', async t => {
  const f = await fixture(t, true);
  const other = f.catalog.destinations.find(p => p.id !== 'current').id;
  await Promise.all([f.catalog.setDefault(other), f.catalog.reload(), f.catalog.setDefault('current'), f.catalog.reload()]);
  assert.equal((await f.load()).defaultDestinationId, 'current');
  assert.equal(f.catalog.defaultDestinationId, 'current');
  await f.catalog.setDefault(other);
  const source = join(f.home, 'mcp.json'), saved = await readFile(source, 'utf8');
  await writeFile(source, '{"mcpServers":{}}');
  await f.catalog.reload(other);
  assert.equal(f.catalog.defaultDestinationId, 'current');
  await writeFile(source, saved);
  assert.equal((await f.load()).defaultDestinationId, 'current');
});
