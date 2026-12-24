import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {rm, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {CompanionSettingsStore} from '../dist/settings.js';
import {ObjectStore} from '../dist/objects/store.js';
import {ObjectService} from '../dist/objects/service.js';
import {createObjectRoutes} from '../dist/objects/http.js';
import {createControlDispatcher} from '../dist/local-control-services.js';
import {tempDir} from './support/temp.mjs';

function cubeStl() {
  return Buffer.from([
    'solid cube',
    '  facet normal 0 0 1',
    '    outer loop',
    '      vertex 0 0 0',
    '      vertex 10 0 0',
    '      vertex 10 10 10',
    '    endloop',
    '  endfacet',
    'endsolid cube',
  ].join('\n'));
}

async function setupHarness(t, opts = {}) {
  const root = await tempDir('companion-filament-lib-');
  t.after(() => rm(root, {recursive: true, force: true}));
  const settingsPath = join(root, 'settings.json');
  if (opts.initialSettings) await writeFile(settingsPath, JSON.stringify(opts.initialSettings));
  const settings = new CompanionSettingsStore(settingsPath);
  const store = new ObjectStore(join(root, 'objects'));
  const events = [];
  const calls = {estimate: [], setAmsSlot: [], presets: [], propose: []};

  const runner = {
    backend: 'bambu-printer-mcp',
    proposeFilaments: async input => {
      calls.propose.push(input);
      if (opts.proposal) return opts.proposal(input);
      return {
        contract: 'counterpart/1',
        trays: [
          {
            slot: 32,
            label: 'AMS-3H 5 · 0.4 mm Standard',
            name: 'Translucent Teal PETG Translucent',
            colour: '#77EDD780',
            opacity: 'translucent',
            material: 'PETG',
            filamentId: 'GFG01',
            feed: 'ams',
            sliceable: true,
            profile: '/tmp/Bambu PETG Translucent @BBL H3C.json',
          },
          {
            slot: 28,
            label: 'AMS-3H 1 · 0.4 mm Standard',
            name: 'Blue Gray PLA Basic',
            colour: '#5B6579',
            material: 'PLA',
            filamentId: 'GFA00',
            feed: 'ams',
            sliceable: true,
            profile: '/tmp/Bambu PLA Basic @BBL H3C.json',
          },
        ],
        unavailable: [
          {
            slot: 35,
            label: 'AMS-3H 8',
            name: 'Orange PLA Basic',
            colour: '#FF6A13',
            material: 'PLA',
            filamentId: 'GFA00',
            feed: 'ams',
            reason: 'H3C nozzle at AMS-3H dock 8 is a TPU285 hotend, which only prints 2.85 mm TPU from an external spool.',
          },
        ],
        proposal: [],
        mapping: [{index: 1, slot: 32}],
        problems: [],
        single: {
          proposedSlot: 32,
          selectedSlot: 32,
          reason: 'current',
          note: 'AMS-3H 5 · Translucent Teal PETG Translucent is loaded.',
          needsChoice: false,
          profile: '/tmp/Bambu PETG Translucent @BBL H3C.json',
          colour: '#77EDD780',
          opacity: 'translucent',
          selection: {material: 'PETG', useAms: true, amsSlots: [32], autoMatchAms: false},
        },
      };
    },
    filamentPresets: async input => {
      calls.presets.push(input);
      return {
        contract: 'counterpart/1',
        slicer: 'bambustudio',
        model: 'h3c',
        nozzleDiameter: '0.4',
        presets: [
          {
            id: 'Inland PETG - Copy',
            displayName: 'Inland PETG - Copy',
            vendor: 'Inland',
            material: 'PETG',
            source: 'user',
            inherits: 'Bambu PETG Translucent @BBL H3C',
            defaultColour: '#77EDD780',
            defaultOpacity: 'translucent',
            settings: {
              nozzleTempInitial: 252,
              nozzleTemp: 248,
              nozzleTempMin: 230,
              nozzleTempMax: 265,
              bedTempTexturedInitial: 75,
              bedTempTextured: 70,
              flowRatio: 0.95,
              maxVolumetricSpeed: 6,
              fanMinSpeed: 10,
              fanMaxSpeed: 40,
            },
          },
          {
            id: 'Bambu PETG Translucent @BBL H3C',
            displayName: 'Bambu PETG Translucent',
            vendor: 'Bambu Lab',
            material: 'PETG',
            source: 'system',
            filamentId: 'GFG01',
            defaultColour: '#77EDD780',
            defaultOpacity: 'translucent',
            settings: {
              nozzleTempInitial: 245,
              nozzleTemp: 245,
              nozzleTempMin: 230,
              nozzleTempMax: 260,
              bedTempTexturedInitial: 70,
              bedTempTextured: 70,
              flowRatio: 0.95,
              maxVolumetricSpeed: 6,
              fanMinSpeed: 10,
              fanMaxSpeed: 40,
            },
          },
        ],
      };
    },
    setAmsSlot: async input => {
      calls.setAmsSlot.push(input);
      return {applied: true, slot: input};
    },
    estimate: async input => {
      calls.estimate.push(input);
      return {
        estimate: {seconds: 1200, grams: 15},
        settings: {layers: 50, layerHeightMm: 0.2},
        sliced: {bytes: Buffer.from('fake-3mf-' + JSON.stringify(input.slicer ?? {})), extension: '.3mf', sha256: 'a'.repeat(64)},
        previewSupported: true,
      };
    },
    runBundle: async () => ({ok: true}),
  };

  const destination = {id: 'h3c-1', name: 'H3C', backend: 'bambu-printer-mcp', model: 'h3c', source: 'mcp-profile'};
  const printerCatalog = {
    defaultDestinationId: 'h3c-1',
    destinations: [destination],
    placeholder: false,
    resolve: id => id === 'h3c-1' ? {backend: 'bambu-printer-mcp', process: {command: '/usr/bin/true'}, selection: {model: 'h3c'}} : undefined,
    canonical: id => id === 'h3c-1' ? 'h3c-1' : undefined,
    namedByUser: () => true,
    entries: () => [],
    choiceKey: () => 'serial:32XTEST',
    reload: async () => {},
  };
  const printers = {
    list: () => ({defaultDestinationId: 'h3c-1', destinations: [{...destination, state: 'ready', capabilities: {filaments: 'ams', filamentPresets: true, customFilaments: true}}]}),
    capabilities: () => ({contract: 'counterpart/1', filaments: 'ams', filamentPresets: true, customFilaments: true, quality: true, strength: true, copies: true, layerPauses: true, multiColour: true}),
    session: () => undefined,
  };
  const print = {
    services: {runner},
    destinations: new Map([['h3c-1', {runner, selection: {model: 'h3c'}}]]),
  };

  const service = new ObjectService({
    store,
    settings,
    printerCatalog,
    printers,
    print,
    runTouchup: async () => { throw new Error('unused'); },
    stlInfo: async () => undefined,
    claudePath: '/unused',
    handoff: {backend: 'bambu-printer-mcp', process: {command: '/usr/bin/true'}},
    events: {emit: async e => events.push(e)},
  });
  const routes = createObjectRoutes(service);
  const server = createServer(async (req, res) => {
    try { await routes.handle(req, res, async () => {}, name => req.headers[name]); }
    catch { res.statusCode = 500; res.end(); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await service.close();
    await new Promise(resolve => server.close(resolve));
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const dispatch = createControlDispatcher({
    auth: {transport: 'lan', listDevices: async () => []},
    companionVersion: 'test',
    objects: service,
  });
  return {service, settings, store, baseUrl, dispatch, calls, events};
}

test('Filament Library stores real slicer settings, opacity (translucent/clear), stays backwards-compatible, and rejects bad ranges', async t => {
  const legacyId = '11111111-1111-4111-8111-111111111111';
  const {baseUrl, dispatch} = await setupHarness(t, {
    initialSettings: {
      milestones: '50',
      spareFilaments: [{id: legacyId, material: 'PLA', colour: '#7C4F35', name: 'PLA Wood'}],
    },
  });

  // Legacy entries read cleanly.
  const initial = await (await fetch(`${baseUrl}/v1/filaments`)).json();
  assert.equal(initial.spools.length, 1);
  assert.equal(initial.spools[0].colour, '#7C4F35');

  // Save a translucent PETG with full slicer settings.
  const savedReply = await fetch(`${baseUrl}/v1/filaments`, {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({
      material: 'PETG',
      colour: '#77EDD7',
      opacity: 'translucent',
      vendor: 'Inland',
      name: 'Translucent Teal',
      finish: 'Translucent',
      basePreset: 'Bambu PETG Translucent @BBL H3C',
      filamentId: 'GFG01',
      settings: {
        nozzleTempInitial: 253,
        nozzleTemp: 248,
        nozzleTempMin: 230,
        nozzleTempMax: 265,
        bedTempTexturedInitial: 75,
        bedTempTextured: 72,
        flowRatio: 0.94,
        maxVolumetricSpeed: 5.5,
        fanMinSpeed: 10,
        fanMaxSpeed: 38,
        retractionLength: 1.2,
        wipe: true,
        dryingTemp: 65,
        dryingHours: 8,
      },
      source: 'preset',
    }),
  });
  assert.equal(savedReply.status, 200);
  const {spools} = await savedReply.json();
  assert.equal(spools.length, 2);
  const teal = spools.find(s => s.name === 'Translucent Teal');
  assert.equal(teal.colour, '#77EDD780');
  assert.equal(teal.opacity, 'translucent');
  assert.equal(teal.settings.nozzleTemp, 248);
  assert.equal(teal.settings.maxVolumetricSpeed, 5.5);
  assert.equal(teal.settings.dryingTemp, 65);

  // Save a completely Clear PETG (#00000000).
  const clearReply = await dispatch('filaments.save', {
    material: 'PETG',
    colour: '#FFFFFF',
    opacity: 'clear',
    name: 'Crystal Clear PETG',
    settings: {nozzleTemp: 245, bedTempTextured: 70, maxVolumetricSpeed: 6},
  });
  const clear = clearReply.spools.find(s => s.name === 'Crystal Clear PETG');
  assert.equal(clear.colour, '#00000000');
  assert.equal(clear.opacity, 'clear');

  // Invalid temp range (min > max) MUST be rejected with 400.
  const bad = await fetch(`${baseUrl}/v1/filaments`, {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({
      material: 'PETG',
      colour: '#FF0000',
      settings: {nozzleTempMin: 260, nozzleTempMax: 230},
    }),
  });
  assert.equal(bad.status, 400);
});

test('filaments.presets, filaments.import, printers.filaments, and printers.setSlot work over HTTP and local control', async t => {
  const {baseUrl, dispatch, calls} = await setupHarness(t);

  // Discover presets + fallback defaults
  const presets = await (await fetch(`${baseUrl}/v1/filaments/presets?destinationId=h3c-1&material=PETG`)).json();
  assert.equal(presets.slicer, 'bambustudio');
  assert.equal(presets.presets.length, 2);
  assert.ok(presets.fallbackDefaults['PETG TRANSLUCENT']);

  // Import user presets into Filament Library; second import deduplicates.
  const firstImport = await (await fetch(`${baseUrl}/v1/filaments/import`, {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({destinationId: 'h3c-1'}),
  })).json();
  assert.equal(firstImport.imported, 1);
  assert.equal(firstImport.spools.length, 1);
  assert.equal(firstImport.spools[0].name, 'Inland PETG - Copy');
  assert.equal(firstImport.spools[0].colour, '#77EDD780');
  assert.equal(firstImport.spools[0].opacity, 'translucent');
  assert.equal(firstImport.spools[0].settings.nozzleTemp, 248);

  const secondImport = await dispatch('filaments.import', {destinationId: 'h3c-1'});
  assert.equal(secondImport.imported, 0);
  assert.equal(secondImport.spools.length, 1);

  // Direct printer spool read works with 0 projects and preserves opacity + unavailable docks!
  const directSpools = await (await fetch(`${baseUrl}/v1/objects/printers/h3c-1/filaments`)).json();
  assert.equal(directSpools.filaments.length, 2);
  assert.equal(directSpools.filaments[0].colour, '#77EDD780');
  assert.equal(directSpools.filaments[0].opacity, 'translucent');
  assert.equal(directSpools.unavailable.length, 1);
  assert.match(directSpools.unavailable[0].reason, /TPU285/);

  // Declare non-RFID AMS-3H dock 2 using imported library spool.
  const slotReply = await (await fetch(`${baseUrl}/v1/objects/printers/h3c-1/slot`, {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({amsId: 32, trayId: 1, libraryFilamentId: firstImport.spools[0].id}),
  })).json();
  assert.equal(calls.setAmsSlot.length, 1);
  assert.equal(calls.setAmsSlot[0].ams_id, 32);
  assert.equal(calls.setAmsSlot[0].tray_id, 1);
  assert.equal(calls.setAmsSlot[0].color, '#77EDD780');
  assert.equal(calls.setAmsSlot[0].tray_type, 'PETG');
  assert.equal(calls.setAmsSlot[0].spool_name, 'Inland PETG - Copy');
  assert.equal(calls.setAmsSlot[0].nozzle_temp_min, 230);
  assert.equal(calls.setAmsSlot[0].nozzle_temp_max, 265);
  assert.ok(slotReply.spools);

  // A custom PA-CF spool with no basePreset, no filamentId, and no matching MCP preset fails closed
  // instead of inventing PLA 200-240C fallback temperatures or Bambu-specific SKU IDs.
  const pacfSpools = await dispatch('filaments.save', {
    material: 'PA-CF',
    colour: '#222222',
    name: 'Mystery PA-CF',
  });
  const pacf = pacfSpools.spools.find(s => s.name === 'Mystery PA-CF');
  await assert.rejects(
    dispatch('printers.setSlot', {destinationId: 'h3c-1', amsId: 32, trayId: 2, libraryFilamentId: pacf.id}),
    /no slicer preset or filament ID/i,
  );
  assert.equal(calls.setAmsSlot.length, 1, 'unconfigured PA-CF must not send PLA fallback limits to MCP');
});

test('estimate with libraryFilamentId sends real customFilaments to the slicer and refuses mismatched polymers', async t => {
  const {service, store, calls} = await setupHarness(t);
  const created = await store.create('Test bracket');
  await store.addFile(created.id, 'current', 'model.stl', cubeStl());
  await store.update(created.id, o => ({
    ...o,
    state: 'ready',
    printerDestinationId: 'h3c-1',
    current: {model: 'current/model.stl', renders: [], summary: 'Ready', engine: 'code'},
  }));

  // Save a compatible PETG Translucent library profile and an incompatible ABS library profile.
  const [petg] = await service.spareFilaments({
    save: {
      material: 'PETG',
      colour: '#77EDD7',
      opacity: 'translucent',
      vendor: 'Inland',
      name: 'My Translucent PETG',
      basePreset: 'Bambu PETG Translucent @BBL H3C',
      settings: {nozzleTempInitial: 254, nozzleTemp: 249, bedTempTextured: 74, maxVolumetricSpeed: 5.5, flowRatio: 0.94},
    },
  });
  const spoolsAfterAbs = await service.spareFilaments({
    save: {
      material: 'ABS',
      colour: '#222222',
      name: 'Black ABS',
      settings: {nozzleTemp: 270, bedTempTextured: 95},
    },
  });
  const abs = spoolsAfterAbs.find(s => s.material === 'ABS');

  // Compatible PETG library profile over loaded PETG AMS slot 32 succeeds and sends customFilaments!
  await service.estimate(created.id, {libraryFilamentId: petg.id});
  assert.equal(calls.estimate.length, 1);
  const sentSlicer = calls.estimate[0].slicer;
  assert.ok(Array.isArray(sentSlicer.customFilaments));
  assert.equal(sentSlicer.customFilaments[0].material, 'PETG');
  assert.equal(sentSlicer.customFilaments[0].opacity, 'translucent');
  assert.equal(sentSlicer.customFilaments[0].colour, '#77EDD780');
  assert.equal(sentSlicer.customFilaments[0].settings.nozzleTemp, 249);
  assert.equal(sentSlicer.customFilaments[0].settings.maxVolumetricSpeed, 5.5);
  assert.equal(sentSlicer.filamentColours, '#77EDD780');

  // Incompatible ABS library profile over loaded PETG AMS slot 32 MUST fail closed!
  await assert.rejects(
    () => service.estimate(created.id, {libraryFilamentId: abs.id}),
    /can’t be used on a loaded PETG spool/,
  );
  assert.equal(calls.estimate.length, 1, 'incompatible profile must never reach the slicer');

  // Editing the library profile's temperature MUST invalidate the estimate cache and trigger a fresh slice!
  await service.spareFilaments({
    save: {
      id: petg.id,
      material: 'PETG',
      colour: '#77EDD7',
      opacity: 'translucent',
      vendor: 'Inland',
      name: 'My Translucent PETG',
      basePreset: 'Bambu PETG Translucent @BBL H3C',
      settings: {nozzleTempInitial: 258, nozzleTemp: 253, bedTempTextured: 74, maxVolumetricSpeed: 5.5, flowRatio: 0.94},
    },
  });
  await service.estimate(created.id, {libraryFilamentId: petg.id});
  assert.equal(calls.estimate.length, 2, 'edited temperature must re-slice instead of reusing stale estimate');
  assert.equal(calls.estimate[1].slicer.customFilaments[0].settings.nozzleTemp, 253);
});
