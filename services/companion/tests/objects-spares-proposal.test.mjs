import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtemp, mkdir, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

import {ObjectService, InvalidStateError} from '../dist/objects/service.js';
import {ObjectStore} from '../dist/objects/store.js';
import {HandoffBundleStore, InMemoryElicitationRelay} from '@scan-to-make/printer-handoff';

const STL_BYTES = Buffer.from('solid part\nendsolid part\n');

function makeHarness(root, {
  printerId = 'h3c-1',
  printerName = 'Bambu Lab H3C',
  proposeFilaments,
  spares = [],
  selection = {},
} = {}) {
  const store = new ObjectStore(join(root, 'objects'));
  const bundles = new HandoffBundleStore(join(root, 'bundles'));
  const relay = new InMemoryElicitationRelay({timeoutMs: 5000});
  const estimateCalls = [];
  let printCalls = 0;

  const runner = {
    backend: 'bambu-printer-mcp',
    serverVersion: async () => '1.2.99',
    proposeFilaments,
    lookupEstimate: async () => undefined,
    estimate: async ({selection: sel, slicer}) => {
      estimateCalls.push({selection: sel, slicer});
      const bytes = Buffer.from(JSON.stringify({sel, slicer}));
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      return {
        estimate: {seconds: 900, grams: 18},
        settings: {layers: 100, layerHeightMm: 0.2, infillPercent: 15, wallLoops: 2},
        sliced: {bytes, extension: '.3mf', sha256},
        previewSupported: true,
      };
    },
    runBundle: async () => {
      printCalls++;
      return {result: {dispatch: {jobName: 'unexpected-print'}}};
    },
  };

  const services = {store: bundles, relay, runner, selection};
  const printers = {
    capabilities: () => ({
      contract: 'counterpart/1',
      server: {name: 'bambu-printer-mcp', version: '1.2.99'},
      filaments: 'ams',
      quality: true,
      strength: true,
      copies: true,
      layerPauses: true,
      multiColour: true,
    }),
    lastReport: () => ({state: 'idle'}),
    session: () => undefined,
    record() {},
    refresh: async () => {},
    printing: async () => false,
    list: () => ({defaultDestinationId: printerId, destinations: []}),
  };
  const printerCatalog = {
    defaultDestinationId: printerId,
    canonical: id => id,
    choiceKey: () => `serial:${printerId}`,
    destinations: [{id: printerId, name: printerName, backend: 'bambu-printer-mcp', source: 'current', origin: 'printer-handoff'}],
    resolve: id => id === printerId ? {backend: 'bambu-printer-mcp', process: {command: '/usr/bin/true'}} : undefined,
  };
  const settings = {
    spares: async () => spares,
  };
  const service = new ObjectService({
    store,
    events: {emit: async () => {}},
    runTouchup: async () => { throw new Error('not used'); },
    stlInfo: async () => undefined,
    claudePath: '/c',
    handoff: {backend: 'bambu-printer-mcp', process: {command: '/usr/bin/true'}},
    printers,
    printerCatalog,
    settings,
    print: {services, destinations: new Map([[printerId, services]])},
  });
  return {service, store, estimateCalls, getPrintCalls: () => printCalls};
}

async function createDesignedStl(store, material) {
  const object = await store.create(`Part in ${material}`);
  await mkdir(join(store.dir(object.id), 'current'), {recursive: true});
  await writeFile(join(store.dir(object.id), 'current', 'model.stl'), STL_BYTES);
  await store.update(object.id, o => ({
    ...o,
    state: 'ready',
    current: {model: 'current/model.stl', renders: [], material},
  }));
  return store.get(object.id);
}

const BAMBU_PETG_TRAY = {
  slot: 0,
  label: '1-1 · 0.4 mm standard',
  name: 'Bambu PETG Translucent',
  colour: '#ECECEC80',
  opacity: 'translucent',
  material: 'PETG',
  filamentId: 'GFG01',
  nameSource: 'rfid',
  profileSource: 'rfid',
  feed: 'ams',
  sliceable: true,
  nozzle: {diameter: 0.4, flow: 'standard'},
  profile: '/profiles/Bambu PETG Translucent @BBL H3C 0.4 nozzle.json',
};

const INLAND_CLEAR_TRAY = {
  slot: 1,
  label: '2-1 · 0.4 mm standard',
  name: 'Inland PETG Translucent Clear',
  colour: '#FFFFFF80',
  opacity: 'translucent',
  material: 'PETG',
  filamentId: 'GFG99',
  nameSource: 'manual',
  feed: 'ams',
  sliceable: true,
  nozzle: {diameter: 0.4, flow: 'standard'},
  profile: '/profiles/Generic PETG @BBL H3C 0.4 nozzle.json',
};

const INLAND_CLEAR_SPARE = {
  id: 'spare-inland-clear',
  name: 'PETG Translucent Clear',
  vendor: 'Inland',
  material: 'PETG',
  colour: '#FFFFFF80',
  opacity: 'translucent',
  source: 'manual',
  basePreset: 'Generic PETG @BBL H3C',
  settings: {diameterMm: 1.75, nozzleTemp: 245, bedTemp: 70},
};

const EXT_8_UNAVAILABLE = {
  slot: 248,
  label: '8-Ext',
  feed: 'external',
  reason: 'No filament is set for the external spool 8-Ext. Set its 2.85 mm TPU on the printer or in Bambu Studio, then refresh the spools.',
};

test('H3C unloaded on-hand spare: previews with load-required profile, never substitutes Bambu PETG or blames 8-Ext, and blocks print', async () => {
  const root = await mkdtemp(join(tmpdir(), 'spares-h3c-unloaded-'));
  try {
    const {service, store, estimateCalls, getPrintCalls} = makeHarness(root, {
      spares: [INLAND_CLEAR_SPARE],
      proposeFilaments: async () => ({
        contract: 'counterpart/1',
        trays: [BAMBU_PETG_TRAY],
        unavailable: [EXT_8_UNAVAILABLE],
        proposal: [],
        single: {
          reason: 'choose',
          note: 'The printer does not report a inland petg translucent clear spool on this feed. Load one or choose another material.',
          needsChoice: true,
        },
        problems: [{
          code: 'material-not-loaded',
          message: 'The printer does not report a inland petg translucent clear spool on this feed. Load one or choose another material.',
        }],
      }),
    });
    const object = await createDesignedStl(store, 'inland petg translucent clear');

    // cachedEstimate succeeds cleanly (miss, not conflict).
    const cached = await service.cachedEstimate(object.id, {});
    assert.equal(cached.status, 'miss');

    // filamentMenu lists loaded trays without auto-suggesting Bambu PETG, and explains load is required.
    const menu = await service.filamentMenu(object.id);
    assert.equal(menu.filaments.length, 1);
    assert.equal(menu.filaments[0].suggested, undefined);
    assert.match(menu.notice ?? '', /Load required before printing.*Inland PETG Translucent Clear/);

    // estimate slices with the spare's custom profile on a 1.75 mm nozzle, no amsSlots, and marks spoolNote load-required.
    const est = await service.estimate(object.id, {});
    assert.equal(estimateCalls.length, 1);
    assert.equal(estimateCalls[0].selection?.amsSlots, undefined);
    assert.equal(estimateCalls[0].selection?.useAms, undefined);
    assert.equal(estimateCalls[0].selection?.nozzleDiameterMm, 0.4);
    assert.equal(estimateCalls[0].slicer?.customFilaments?.[0]?.name, 'Inland PETG Translucent Clear');
    assert.deepEqual(estimateCalls[0].slicer?.filamentNozzles, [{diameter: 0.4, flow: 'standard'}]);
    assert.match(est.spoolNote ?? '', /Load required before printing.*Inland PETG Translucent Clear/);

    // print refuses fail-closed: never dispatches an unloaded spare or substitutes Bambu PETG.
    await assert.rejects(
      () => service.print(object.id, {sliceSha256: est.sliceSha256}),
      (err) => err instanceof InvalidStateError && /Load required.*Inland PETG Translucent Clear/i.test(err.message),
    );
    assert.equal(getPrintCalls(), 0);
  } finally {
    await rm(root, {recursive: true, force: true});
  }
});

test('H3C loaded in AMS slot 1: active loaded spool wins preferentially over library spare with no load-required prompt', async () => {
  const root = await mkdtemp(join(tmpdir(), 'spares-h3c-loaded-'));
  try {
    const {service, store, estimateCalls} = makeHarness(root, {
      spares: [INLAND_CLEAR_SPARE],
      proposeFilaments: async () => ({
        contract: 'counterpart/1',
        trays: [BAMBU_PETG_TRAY, INLAND_CLEAR_TRAY],
        unavailable: [EXT_8_UNAVAILABLE],
        proposal: [],
        mapping: [{index: 1, slot: 1}],
        single: {
          proposedSlot: 1,
          selectedSlot: 1,
          reason: 'requested-material',
          note: '2-1 · 0.4 mm standard · Inland PETG Translucent Clear matches the material you requested.',
          needsChoice: false,
          profile: INLAND_CLEAR_TRAY.profile,
          colour: INLAND_CLEAR_TRAY.colour,
          opacity: 'translucent',
          selection: {material: 'PETG', useAms: true, amsSlots: [1], autoMatchAms: false},
        },
        problems: [],
      }),
    });
    const object = await createDesignedStl(store, 'inland petg translucent clear');
    const est = await service.estimate(object.id, {});
    assert.equal(estimateCalls.length, 1);
    assert.deepEqual(estimateCalls[0].selection?.amsSlots, [1]);
    assert.equal(estimateCalls[0].selection?.useAms, true);
    assert.doesNotMatch(est.spoolNote ?? '', /Load required/i);
  } finally {
    await rm(root, {recursive: true, force: true});
  }
});

test('proposal labels use the design library snapshot, excluding notes, profile settings and measurements', async t => {
  const root=await mkdtemp(join(tmpdir(),'library-labels-'));
  const spare={...INLAND_CLEAR_SPARE,notes:'workshop memo',observations:[{test:'gauge'}],filamentId:'GFG99'};
  const calls=[];
  const {service,store}=makeHarness(root,{spares:[spare],proposeFilaments:async input=>{
    calls.push(input);
    return {contract:'counterpart/1',trays:[INLAND_CLEAR_TRAY],proposal:[],problems:[],
      single:{proposedSlot:1,selectedSlot:1,needsChoice:false,reason:'requested-material',note:'The loaded profile matches.',selection:{material:'PETG'}}};
  }});
  t.after(async()=>{await service.close();await rm(root,{recursive:true,force:true})});
  const object=await createDesignedStl(store,'Inland PETG Translucent Clear');
  await service.filamentMenu(object.id);
  const projected=JSON.parse(JSON.stringify(calls[0])).libraryLabels;
  assert.deepEqual(projected,[{name:spare.name,material:spare.material,colour:spare.colour,vendor:spare.vendor,
    source:spare.source,basePreset:spare.basePreset,opacity:spare.opacity,filamentId:spare.filamentId,strandMm:1.75}]);
});

test('ambiguous similar spares in library require confirmation instead of silently picking one', async () => {
  const root = await mkdtemp(join(tmpdir(), 'spares-ambiguous-'));
  try {
    const dupA = {...INLAND_CLEAR_SPARE, id: 'spare-1'};
    const dupB = {...INLAND_CLEAR_SPARE, id: 'spare-2', settings: {diameterMm: 1.75, nozzleTemp: 250, bedTemp: 75}};
    const {service, store} = makeHarness(root, {
      spares: [dupA, dupB],
      proposeFilaments: async () => ({
        contract: 'counterpart/1',
        trays: [BAMBU_PETG_TRAY],
        proposal: [],
        single: {reason: 'choose', note: 'Not loaded.', needsChoice: true},
        problems: [{code: 'material-not-loaded', message: 'Not loaded.'}],
      }),
    });
    const object = await createDesignedStl(store, 'inland petg translucent clear');

    await assert.rejects(
      () => service.cachedEstimate(object.id, {}),
      (err) => err instanceof InvalidStateError && /Multiple Filament Library spools match/i.test(err.message),
    );
    const menu = await service.filamentMenu(object.id);
    assert.match(menu.notice ?? '', /Multiple Filament Library spools match/i);
  } finally {
    await rm(root, {recursive: true, force: true});
  }
});

test('non-H3C (P1S) different family (ABS) unloaded spare previews as load-required and rejects 2.85 mm gauge', async () => {
  const root = await mkdtemp(join(tmpdir(), 'spares-p1s-abs-'));
  try {
    const p1sPla = {
      slot: 0,
      label: 'AMS A1',
      name: 'Bambu PLA Basic',
      colour: '#FFFFFF',
      material: 'PLA',
      filamentId: 'GFA00',
      nameSource: 'rfid',
      profileSource: 'rfid',
      feed: 'ams',
      sliceable: true,
      profile: '/profiles/Bambu PLA Basic @BBL P1S 0.4 nozzle.json',
    };
    const absSpare = {
      id: 'spare-abs',
      name: 'PolyLite ABS Black',
      vendor: 'Polymaker',
      material: 'ABS',
      colour: '#111111',
      opacity: 'opaque',
      source: 'manual',
      basePreset: 'Generic ABS @BBL P1S',
      settings: {diameterMm: 1.75, nozzleTemp: 260, bedTemp: 100},
    };
    const tpu285Spare = {
      id: 'spare-tpu-285',
      name: 'TPU 75A (2.85mm)',
      vendor: 'Bambu',
      material: 'TPU',
      colour: '#222222',
      opacity: 'opaque',
      source: 'manual',
      settings: {diameterMm: 2.85, nozzleTemp: 230, bedTemp: 35},
    };
    const {service, store, estimateCalls} = makeHarness(root, {
      printerId: 'p1s-1',
      printerName: 'Bambu Lab P1S',
      spares: [absSpare, tpu285Spare],
      proposeFilaments: async () => ({
        contract: 'counterpart/1',
        trays: [p1sPla],
        proposal: [],
        single: {reason: 'choose', note: 'Not loaded.', needsChoice: true},
        problems: [{code: 'material-not-loaded', message: 'Not loaded.'}],
      }),
    });

    const absObj = await createDesignedStl(store, 'polymaker polylite abs black');
    const est = await service.estimate(absObj.id, {});
    assert.equal(estimateCalls.length, 1);
    assert.equal(estimateCalls[0].selection?.material, 'ABS');
    assert.equal(estimateCalls[0].selection?.amsSlots, undefined);
    assert.equal(estimateCalls[0].slicer?.customFilaments?.[0]?.name, 'Polymaker PolyLite ABS Black');
    assert.match(est.spoolNote ?? '', /Load required before printing.*Polymaker PolyLite ABS Black/);

    await assert.rejects(
      () => service.print(absObj.id, {sliceSha256: est.sliceSha256}),
      (err) => err instanceof InvalidStateError && /Load required/i.test(err.message),
    );

    // 2.85 mm spare on 1.75 mm-only P1S must fail closed even on preview (gauge provenance).
    const tpuObj = await createDesignedStl(store, 'bambu tpu 75a (2.85mm)');
    await assert.rejects(
      () => service.estimate(tpuObj.id, {}),
      (err) => err instanceof InvalidStateError && /2\.85 mm.*1\.75 mm/i.test(err.message),
    );
  } finally {
    await rm(root, {recursive: true, force: true});
  }
});
