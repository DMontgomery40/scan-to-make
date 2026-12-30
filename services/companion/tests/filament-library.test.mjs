import {modelTransport} from '../dist/provider-stream.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {readFile, stat, symlink, rm, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {CompanionSettingsStore, spareEdit} from '../dist/settings.js';
import {normalizeFilamentReading, MAX_SPOOL_PHOTO} from '../dist/objects/filament-identify.js';
import {ObjectStore} from '../dist/objects/store.js';
import {ObjectService} from '../dist/objects/service.js';
import {createObjectRoutes} from '../dist/objects/http.js';
import {createControlDispatcher} from '../dist/local-control-services.js';
import {tempDir} from './support/temp.mjs';

test('slot temperature declarations keep the selected point and reject inverted partial ranges', async () => {
  const {buildSetAmsSlotArgs} = await import('../dist/objects/filament-library.js');
  const slot = settings => buildSetAmsSlotArgs({external:true}, {material:'PC', colour:'#FFAABB',basePreset:'PC',settings});
  const chosen = slot({nozzleTemp:270});
  assert.deepEqual([chosen.nozzle_temp_min,chosen.nozzle_temp_max],[270,270]);
  assert.throws(()=>slot({nozzleTempMin:240,nozzleTemp:220}),/below the minimum/);
  assert.throws(()=>slot({nozzleTempMax:240,nozzleTemp:250}),/below the minimum/);
});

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
      if (opts.filamentPresets) return opts.filamentPresets(input);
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
    modelAccess:opts.modelAccess,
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
    try { await routes.handle(req, res, opts.authorize ?? (async () => {}), name => req.headers[name]); }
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
  return {root, service, settings, store, baseUrl, dispatch, calls, events, runner};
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

  // A manual hyphenated "PET-G Translucent" entry with no basePreset or filamentId resolves
  // via the MCP catalog without an exact-material filter, sends canonical tray_type "PETG",
  // and passes polymer compatibility against loaded PETG.
  const hyphenSpools = await dispatch('filaments.save', {
    material: 'PET-G Translucent',
    colour: '#FFFFFF',
    opacity: 'translucent',
    vendor: 'Inland',
    name: 'PET-G Translucent',
  });
  const hyphenPetg = hyphenSpools.spools.find(s => s.material === 'PET-G Translucent');
  await dispatch('printers.setSlot', {destinationId: 'h3c-1', amsId: 32, trayId: 0, libraryFilamentId: hyphenPetg.id});
  assert.equal(calls.setAmsSlot.length, 2);
  assert.equal(calls.setAmsSlot[1].filament_profile, 'Bambu PETG Translucent @BBL H3C');
  assert.equal(calls.setAmsSlot[1].tray_type, 'PETG');
  assert.equal(calls.presets.at(-1).material, undefined, 'setPrinterSlot must not pass an exact material filter that drops descriptive labels');
  assert.equal(calls.presets.at(-1).match?.material, 'PET-G Translucent');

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
  assert.equal(calls.setAmsSlot.length, 2, 'unconfigured PA-CF must not send PLA fallback limits to MCP');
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


const label = {name:'Inland Silk Pink PLA', material:'PLA', finish:'Silk', vendor:'Inland',
  colour:'#fe4a99', confidence:'high', diameterMm:1.75, notes:'1 kg', nozzleTempMin:190, nozzleTempMax:230,
  bedTempMin:45, bedTempMax:60};
const profile = {
  id:'Installed profile 42', displayName:'Workshop profile', source:'system', vendor:'Generic',
  material:'PLA', defaultOpacity:'opaque', filamentId:'GFA01',
  settings:{flowRatio:0.95, wipe:true, nozzleTemp:245, nozzleTempInitial:180, bedTempSmooth:42,bedTempTextured:55,
    bedTempEng:90,bedTempTexturedInitial:68,requiredNozzleHrc:40,dryingHours:5},
};
const photo={bytes:Buffer.from([255,216,255]),type:'image/jpeg'};
const modelReading=reading=>({projectWorker:()=>async ()=>({exitCode:0,resultEvent:{structured_output:reading}})});

test('spool photo sends only validated label evidence and accepts the MCP material and preset over the suggested ID',async t=>{
  const suggested={...profile,id:'Suggested profile'};
  const selected={...profile,material:'PLA-CF'};
  const catalog={contract:'counterpart/1',slicer:'studio',presets:[suggested,selected]};
  const match={material:'Carbon Fiber PLA',finish:'Carbon Fiber',vendor:'Inland',opacity:'opaque',basePreset:suggested.id};
  const {service,calls}=await setupHarness(t,{
    modelAccess:modelReading({...label,...match}),
    filamentPresets:input=>input.match?{...catalog,matchedMaterial:'PLA-CF',matchedPreset:selected}:catalog,
  });
  const result=await service.identifyFilament(photo,'h3c-1');
  assert.deepEqual(calls.presets,[{},{match}]);
  assert.deepEqual(result.matchedPreset,selected);
  assert.equal(result.draft.material,'PLA-CF');
  assert.equal(result.draft.basePreset,selected.id);
  assert.equal(result.draft.filamentId,selected.filamentId);
  assert.equal(result.draft.settings.flowRatio,0.95);
  assert.equal(result.draft.settings.nozzleTemp,230);
  assert.equal(result.draft.settings.diameterMm,1.75);
});

test('an MCP can decline the proposed ID with or without a canonical material',async t=>{
  for(const matchedMaterial of ['PLA-CF',undefined]){
    const {service}=await setupHarness(t,{
      modelAccess:modelReading({...label,basePreset:profile.id}),
      filamentPresets:({match})=>({contract:'counterpart/1',slicer:'studio',presets:[profile],
        ...(match?{matchSupported:true,matchedMaterial}:{})}),
    });
    const {draft,warnings}=await service.identifyFilament(photo);
    assert.equal(draft.material,matchedMaterial??label.material);
    assert.equal(draft.basePreset,undefined);
    assert.equal(draft.settings.flowRatio,undefined);
    assert.equal(draft.settings.nozzleTemp,210);
    assert.ok(warnings.some(w=>w.includes('No matching slicer preset')));
  }
});

test('legacy catalogs accept only an exact installed ID and never infer a material or rank by name',async t=>{
  const legacy={...profile,id:'Generic PLA Silk @BBL H3C',displayName:'Generic PLA Silk'};
  for(const basePreset of [legacy.id,legacy.displayName,legacy.id.toLowerCase(),'invented',undefined]){
    const {service}=await setupHarness(t,{
      modelAccess:modelReading({...label,basePreset}),
      filamentPresets:()=>({contract:'counterpart/1',slicer:'studio',presets:[legacy]}),
    });
    const result=await service.identifyFilament(photo);
    assert.equal(result.draft.material,label.material);
    assert.equal(result.draft.basePreset,basePreset===legacy.id?legacy.id:undefined);
    assert.equal(result.draft.settings.flowRatio,basePreset===legacy.id?0.95:undefined);
  }
});

test('label accepts omitted, blank and null optionals and folds notes without relaxing required fields',async()=>{
  const partial={material:'PLA',confidence:'medium',notes:'  1 kg\n 190°C  –\t230°C  ',vendor:' ',finish:null,
    basePreset:null,nozzleTemp:'',nozzleTempMin:null,bedTemp:'  ',warnings:null,colour:null,opacity:null};
  const {draft}=await normalizeFilamentReading(partial,async match=>{
    assert.deepEqual(match,{material:'PLA'});
    return undefined;
  });
  assert.equal(draft.notes,'1 kg 190°C – 230°C');
  for(const key of ['name','vendor','finish','basePreset'])assert.equal(draft[key],undefined);
  assert.deepEqual(draft.settings,{});
  assert.ok(spareEdit.safeParse(draft).success);
  for(const invalid of [{material:'  '},{confidence:null},{nozzleTemp:'hot'},{id:null}]){
    await assert.rejects(normalizeFilamentReading({...partial,...invalid},async()=>assert.fail('invalid input reached MCP')),/read the spool label/);
  }
});

test('a single printed nozzle limit supersedes a conflicting preset and clamps both targets',async()=>{
  const preset={...profile,settings:{nozzleTempMin:200,nozzleTempMax:220,nozzleTemp:210,nozzleTempInitial:215}};
  for(const [nozzleTempMin,nozzleTempMax] of [[235,undefined],[undefined,185]]){
    const {draft,warnings}=await normalizeFilamentReading({...label,nozzleTempMin,nozzleTempMax},async()=>({matchedPreset:preset}));
    assert.equal(draft.settings.nozzleTempMin,nozzleTempMin);
    assert.equal(draft.settings.nozzleTempMax,nozzleTempMax);
    assert.equal(draft.settings.nozzleTemp,nozzleTempMin??nozzleTempMax);
    assert.equal(draft.settings.nozzleTempInitial,nozzleTempMin??nozzleTempMax);
    assert.match(warnings.join(' '),/nozzle temperature range/);
    assert.ok(spareEdit.safeParse(draft).success);
  }
  await assert.rejects(normalizeFilamentReading({...label,nozzleTempMin:235,nozzleTempMax:225},async()=>({matchedPreset:preset})),/read the spool label/);
});

test('spool photo preserves profile settings, clamps targets and produces a saveable draft',async()=>{
  const resolve=async()=>({matchedPreset:profile});
  const {draft}=await normalizeFilamentReading(label,resolve);
  assert.equal(draft.colour,'#FE4A99');
  assert.equal(draft.id,undefined);
  assert.deepEqual(draft.settings,{...profile.settings,nozzleTempMin:190,nozzleTempMax:230,
    nozzleTemp:230,nozzleTempInitial:190,diameterMm:1.75,bedTempSmooth:45,bedTempEng:60,
    bedTempTexturedInitial:60,bedTempSmoothInitial:53,bedTempEngInitial:53});
  assert.ok(spareEdit.safeParse(draft).success);
  const other=await normalizeFilamentReading({...label,opacity:'clear',bedTemp:200,nozzleTemp:-5,diameterMm:99,
    nozzleTempInitial:214,bedTempMin:undefined},resolve);
  assert.equal(other.draft.colour,'#00000000');
  assert.equal(other.draft.settings.nozzleTempInitial,214);
  assert.equal(other.draft.settings.bedTempEng,60);
  assert.equal(other.draft.settings.diameterMm,undefined);
  assert.ok(other.warnings.length);
  for (const bad of [null,'not JSON',{}, {...label,material:'unknown'}, {...label,colour:'blue'},
    {...label,settings:{flowRatio:1.4}}, {...label,nozzleTempMin:242}, {...label,bedTempMax:41}])
    await assert.rejects(normalizeFilamentReading(bad,resolve),/read the spool label/);
});

test('photo HTTP and local control share a private snapshot, grounded worker and cleanup on all exits',async t=>{
  const scopes=[], dirs=[], photo=Buffer.from([255,216,255,1,2,3]);
  let mode='ok';
  const modelAccess={projectWorker:()=>async (inv,options)=>{
    dirs.push(inv.cwd);
    assert.equal(options.timeoutMs,45000);
    assert.deepEqual(inv.mcpConfig.mcpServers,{});
    assert.match(inv.args.at(-1),/Bambu PETG Translucent @BBL H3C/);
    const filename=join(inv.cwd,options.visionImage);
    assert.deepEqual(await readFile(filename),photo);
    assert.equal((await stat(filename)).mode & 0o077,0);
    if(mode==='throw')throw Error('private diagnostic');
    return {exitCode:0,resultEvent:{structured_output:mode==='ok'?{...label,material:'PETG',finish:'Translucent',basePreset:'Bambu PETG Translucent @BBL H3C'}:{}}};
  }};
  const {root,baseUrl,dispatch,settings}=await setupHarness(t,{modelAccess,authorize:async scope=>scopes.push(scope)});
  const post=(body=photo,type='image/jpeg')=>fetch(baseUrl+'/v1/filaments/identify?destinationId=h3c-1',
    {method:'POST',body,headers:{'content-type':type}});
  const result=await post();
  assert.equal(result.status,200);
  assert.deepEqual(scopes,['projects:write']);
  assert.equal((await result.json()).draft.basePreset,'Bambu PETG Translucent @BBL H3C');
  const path=join(root,'photo.jpg');
  await writeFile(path,photo);
  assert.equal((await dispatch('filaments.identify',{path})).draft.finish,'Translucent');
  assert.equal((await dispatch('status.get',{})).capabilities.filamentPhotoScan,true);
  assert.equal((await dispatch('health',{})).capabilities.filamentPhotoScan,true);
  await symlink(path,path+'.jpg');
  await assert.rejects(dispatch('filaments.identify',{path:path+'.jpg'}));
  assert.equal((await post(photo,'application/json')).status,415);
  assert.equal((await post(photo,'image/png')).status,409);
  assert.equal((await post(Buffer.alloc(MAX_SPOOL_PHOTO+1))).status,413);
  mode='bad';
  assert.equal((await post()).status,409);
  mode='throw';
  assert.match(await (await post()).text(),/Settings → AI/);
  assert.equal(dirs.length,4);
  for(const dir of dirs) await assert.rejects(stat(dir),{code:'ENOENT'});
  assert.deepEqual(await readFile(path),photo);
  assert.deepEqual(await settings.spares(),[]);
});

test('photo identification with AI off offers manual entry',async t=>{
  const {service}=await setupHarness(t);
  await assert.rejects(service.identifyFilament({type:'image/jpeg',bytes:Buffer.from([255,216,255])}),/Settings → AI.*manually/);
});

test('configured vision endpoint receives one image, the catalog and only the structured result tool', async t => {
  const {runProjectModel}=await import('../dist/project-worker.js');
  const requests=[];
  const endpoint=createServer(async (req,res)=>{
    const chunks=[];
    for await(const chunk of req) chunks.push(chunk);
    requests.push(JSON.parse(Buffer.concat(chunks).toString()));
    res.end(JSON.stringify({choices:[{message:{tool_calls:[{function:{name:'finish',arguments:JSON.stringify(label)}}]}}]}));
  });
  await new Promise(resolve=>endpoint.listen(0,'127.0.0.1',resolve));
  t.after(()=>endpoint.close());
  const access={kind:'endpoint',model:'fixture',url:'http://127.0.0.1:'+endpoint.address().port};
  const modelAccess={projectWorker:()=>async (inv,options)=>runProjectModel({...inv,...options},{access},options.signal)};
  const {service}=await setupHarness(t,{modelAccess});
  const bytes=Buffer.from([255,216,255,0,1,2]);
  const result=await service.identifyFilament({bytes,type:'image/jpeg'});
  assert.equal(result.draft.finish,'Silk');
  assert.equal(requests.length,1);
  assert.deepEqual(requests[0].tool_choice,{type:'function',function:{name:'finish'}});
  assert.deepEqual(requests[0].tools.map(t=>t.function.name),['finish']);
  const [image,prompt]=requests[0].messages.at(-1).content;
  assert.equal(image.image_url.url,'data:image/jpeg;base64,'+bytes.toString('base64'));
  assert.match(prompt.text,/Inland PETG - Copy/);
});

test('HEIC is converted to a private JPEG for vision', {skip: process.platform !== 'darwin' && !process.env.SCAN_TO_MAKE_CAPTURE_PYTHON}, async t=>{
  const bytes=await readFile(new URL('./fixtures/touchup/photo.heic',import.meta.url));
  const modelAccess={projectWorker:()=>async (inv,options)=>{
    const jpeg=await readFile(join(inv.cwd,options.visionImage));
    assert.equal(options.visionImage,'spool.jpeg');
    assert.equal(jpeg.subarray(0,3).toString('hex'),'ffd8ff');
    return {exitCode:0,resultEvent:{structured_output:label}};
  }};
  const {service}=await setupHarness(t,{modelAccess});
  const result=await service.identifyFilament({bytes,type:'image/heic'});
  assert.equal(result.draft.finish,'Silk');
});

test('login CLI vision workers attach the image directly and expose no CAD or shell tools',async t=>{
  const {runProjectModel}=await import('../dist/project-worker.js');
  const {chmod}=await import('node:fs/promises');
  const root=await tempDir('spool-login-');
  t.after(()=>rm(root,{recursive:true,force:true}));
  const auth=join(root,'auth.json');
  await writeFile(auth,'{}');
  const bytes=Buffer.from([255,216,255,1,2,3]);
  const cli=join(root,'fixture-cli');
  await writeFile(cli,`#!${process.execPath}
const fs=require('node:fs'), assert=require('node:assert/strict');
const args=process.argv.slice(2);
const value=k=>args[args.indexOf(k)+1];
const answer=${JSON.stringify(label)};
if(args.includes('exec')){
  assert.equal(value('--sandbox'),'read-only');
  assert.ok(args.includes('features.shell_tool=false'));
  const schema=JSON.parse(fs.readFileSync(value('--output-schema'),'utf8'),(key,value)=>{
    assert.ok(!['$schema','minLength','maxLength','pattern','maxItems'].includes(key),key);
    return value;
  });
  assert.deepEqual(schema.required,Object.keys(schema.properties));
  assert.equal(schema.additionalProperties,false);
  assert.ok(schema.properties.vendor.anyOf.some(s=>s.type==='null'));
  assert.equal(schema.properties.warnings.anyOf.find(s=>s.type==='array').items.type,'string');
  assert.equal(schema.properties.material.type,'string');
  assert.equal(fs.readFileSync(value('--image')).toString('base64'),'${bytes.toString('base64')}');
  const fence=String.fromCharCode(96).repeat(3);
  fs.writeFileSync(value('-o'),fence+'json\\n'+JSON.stringify(answer)+'\\n'+fence);
}else{
  assert.equal(value('--tools'),'');
  assert.equal(value('--input-format'),'stream-json');
  const msg=JSON.parse(fs.readFileSync(0,'utf8')).message;
  assert.equal(msg.content[0].source.data,'${bytes.toString('base64')}');
  assert.match(msg.content[1].text,/Inland PETG - Copy/);
  for(let attempt=0;attempt<2;attempt++)
    console.log(JSON.stringify({type:'assistant',message:{content:[{type:'tool_use',name:'StructuredOutput'}]}}));
  console.log(JSON.stringify({type:'result',structured_output:answer}));
}`);
  await chmod(cli,0o700);
  for(const kind of ['codex-cli','claude-code']) {
    const modelAccess={projectWorker:()=>async (inv,options)=>runProjectModel({...inv,...options},{
      access:{kind},env:{HOME:root},codexAuthSource:auth,codexPath:cli,claudePath:cli,
    },options.signal)};
    const {service}=await setupHarness(t,{modelAccess});
    const result=await service.identifyFilament({bytes,type:'image/jpeg'});
    assert.equal(result.draft.finish,'Silk');
  }
});

test('Codex vision refuses malformed JSON and any tool start without blaming credentials',async t=>{
  const {runProjectModel}=await import('../dist/project-worker.js');
  const root=await tempDir('spool-codex-');
  t.after(()=>rm(root,{recursive:true,force:true}));
  const auth=join(root,'auth.json'),cli=join(root,'codex');
  await writeFile(auth,'{}');
  let run;
  const modelAccess={projectWorker:()=>async (inv,options)=>run=await runProjectModel({...inv,...options},{
    access:{kind:'codex-cli'},env:{HOME:root},codexAuthSource:auth,codexPath:cli,
  },options.signal)};
  const {service}=await setupHarness(t,{modelAccess});
  for(const tool of [false,true]){
    await writeFile(cli,`#!${process.execPath}
const args=process.argv;
require('node:fs').writeFileSync(args[args.indexOf('-o')+1],${JSON.stringify(tool?JSON.stringify(label):'{bad')});
if(${tool})console.log(JSON.stringify({type:'item.started',item:{type:'command_execution'}}));
`,{mode:0o700});
    await assert.rejects(service.identifyFilament({bytes:Buffer.from([255,216,255]),type:'image/jpeg'}),/read the spool label/);
    if(tool)assert.deepEqual(run.limit,{kind:'tool-calls',value:0});
    else assert.equal(run.exitCode,0);
  }
});

test('Anthropic label requests force finish and refuse another tool without a follow-up',async t=>{
  const {runProjectModel}=await import('../dist/project-worker.js');
  const cwd=await tempDir('spool-api-');
  t.after(()=>rm(cwd,{recursive:true,force:true}));
  await writeFile(join(cwd,'spool.jpeg'),Buffer.from([255,216,255]));
  const request={cwd,visionImage:'spool.jpeg',mcpConfig:{mcpServers:{}},args:['--tools','','Read the label']};
  const options={access:{kind:'api',provider:'anthropic',model:'fixture',keyEnv:'MODEL_SECRET'},env:{MODEL_SECRET:'fixture-key'}};
  const seen=[];
  t.mock.method(modelTransport,'request',async (_url,init)=>{
    seen.push(JSON.parse(init.body));
    return Response.json({content:[{type:'tool_use',id:'1',name:seen.length===1?'finish':'read_file',input:label}]});
  });
  const result=await runProjectModel(request,options);
  assert.equal(result.resultEvent.structured_output.finish,'Silk');
  assert.deepEqual(seen[0].tool_choice,{type:'tool',name:'finish'});
  assert.deepEqual(seen[0].tools.map(tool=>tool.name),['finish']);
  assert.ok((await runProjectModel(request,options)).resultEvent.is_error);
  assert.ok((await runProjectModel({...request,args:['Read the label']},options)).resultEvent.is_error);
  assert.equal(seen.length,2);
});

test('show and print the engine-selected profiles, reject stale or malformed choices',async t=>{
  const {service,store,runner,calls}=await setupHarness(t);
  const created=await store.create('Project A');
  await store.addFile(created.id,'current','model.stl',cubeStl());
  await store.update(created.id,o=>({...o,state:'ready',printerDestinationId:'h3c-1',
    current:{model:'current/model.stl',renders:[],summary:'Project B',engine:'code'}}));
  const [chosen]=await service.spareFilaments({save:{material:'PETG',colour:'#07ABC1',name:'Workshop teal',notes:'Do not send this note'}});
  const [second]= (await service.spareFilaments({save:{material:'PETG',colour:'#060709',name:'Another spool'}})).filter(s=>s.id!==chosen.id);
  let exclude=false;
  runner.feedCompatibility=async({loaded,sparesOnHand})=>{
    assert.equal(sparesOnHand.length,2);
    assert.equal(loaded[0].material,'PETG');
    assert.equal(JSON.stringify(sparesOnHand).includes('Do not send this note'),false);
    return {status:'feed_classes',indices:loaded.map((_,i)=>i||exclude?[]:[sparesOnHand.findIndex(s=>s.name===chosen.name)])};
  };
  for(const menu of [await service.printerFilaments('h3c-1'),await service.filamentMenu(created.id)]) {
    const rows=JSON.parse(JSON.stringify(menu)).filaments;
    assert.deepEqual(rows.find(s=>s.slot===32).compatibleLibraryIds,[chosen.id]);
    assert.deepEqual(rows.find(s=>s.slot!==32).compatibleLibraryIds,[]);
    assert.equal(JSON.stringify(rows).includes('Workshop teal'),false);
  }
  await service.estimate(created.id,{libraryFilamentId:chosen.id});
  assert.equal(calls.estimate.length,1);
  await assert.rejects(service.estimate(created.id,{libraryFilamentId:second.id}),/can’t be used/);
  exclude=true;
  await assert.rejects(service.estimate(created.id,{libraryFilamentId:chosen.id}),/can’t be used/);
  runner.feedCompatibility=async()=>({status:'feed_classes',indices:[[99]]});
  const fallback=await service.filamentMenu(created.id);
  assert.ok(fallback.filaments.length>0 && fallback.filaments.every(t=>t.compatibleLibraryIds.length===0));
  await assert.rejects(service.estimate(created.id,{libraryFilamentId:chosen.id}),/could not check library profiles/);
  assert.equal(calls.estimate.length,1);
});

test('exact material takes precedence over a generic preset for legacy printers',async()=>{
  const {matchPresetForMaterial}=await import('../dist/objects/filament-library.js');
  for(const [broad,exact] of [['PP','PP-CF'],['TPU','TPU-AMS'],['PC','PC-ABS'],['PLA','PLA Matte']]) {
    const presets=[{material:broad,source:'system',displayName:'Generic '+broad},{material:exact,source:'user',displayName:'Mine'}];
    assert.equal(matchPresetForMaterial(presets,exact),presets[1]);
  }
});

test('library compatibility uses strand size and tool flow without confusing them with nozzle diameter',async()=>{
  const {checkLibraryProfiles}=await import('../dist/objects/filament-library.js');
  const feeds=[{material:'TPU',nozzle:{diameter:.4,flow:'tpu285'}}];
  const saved=[{id:'6e205402-96f2-4492-89b8-aa05603b5913',material:'TPU',settings:{diameterMm:2.85}}];
  const runner={feedCompatibility:async q=>{
    assert.deepEqual(q.loaded,[{material:'TPU',toolFlow:'tpu285'}]);
    assert.equal(q.sparesOnHand[0].strandMm,2.85);
    return {status:'feed_classes',indices:[[0]]};
  }};
  const [filtered]=await checkLibraryProfiles(runner,feeds,saved);
  assert.deepEqual(filtered.compatibleLibraryIds,[saved[0].id]);
});
