import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdir, readdir, readFile, rm, writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {join} from 'node:path';
import {zipSync} from '../../printer-handoff/node_modules/fflate/esm/index.mjs';
import {HandoffBundleStore, InMemoryElicitationRelay, PrinterMcpError} from '@scan-to-make/printer-handoff';
import {ObjectStore} from '../dist/objects/store.js';
import {ObjectService, InvalidStateError, SlicerRefusedError} from '../dist/objects/service.js';
import {methodDeadlineMs} from '../dist/local-control.js';
import {createControlDispatcher} from '../dist/local-control-services.js';
import {createObjectRoutes} from '../dist/objects/http.js';
import {proposingRunner} from './support/mcp-filaments.mjs';
import {tempDir} from './support/temp.mjs';

const STL_A = Buffer.from('solid a\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 2 0 0\nvertex 0 2 0\nendloop\nendfacet\nendsolid a\n' + ' '.repeat(40));
const STL_A_V2 = Buffer.from('solid a2\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 4 0 0\nvertex 0 4 0\nendloop\nendfacet\nendsolid a2\n' + ' '.repeat(40));

function makeMinimal3mf(extra = {}) {
  return Buffer.from(zipSync({
    '[Content_Types].xml': Buffer.from('<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/></Types>'),
    '3D/3dmodel.model': Buffer.from('<?xml version="1.0" encoding="UTF-8"?><model unit="millimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"><resources><object id="1" type="model"><mesh><vertices><vertex x="0" y="0" z="0"/><vertex x="10" y="0" z="0"/><vertex x="0" y="10" z="0"/><vertex x="0" y="0" z="10"/></vertices><triangles><triangle v1="0" v2="1" v3="2"/><triangle v1="0" v2="1" v3="3"/><triangle v1="0" v2="2" v3="3"/><triangle v1="1" v2="2" v3="3"/></triangles></mesh></object></resources><build><item objectid="1"/></build></model>'),
    ...extra,
  }));
}

const THREE_MF_MULTI = makeMinimal3mf();
const THREE_MF_PRESLICED = makeMinimal3mf({'Metadata/plate_1.gcode': Buffer.from('; total layer number: 10\nG28\nG1 X1 Y1 E1\n')});

// Valid 1x1 PNG (matches PrinterHandoffRunner's PNG header + IHDR check).
const PNG_1X1 = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
).toString('base64');

const INVENTORY = {
  current_slot: 0,
  trays: [
    {slot: 0, loaded: true, tray_color: '1A1A1AFF', tray_type: 'PLA', tray_info_idx: 'GFA00', spool_name: 'Black PLA', label: 'A1', resolved_profile_path: '/profiles/black.json'},
    {slot: 1, loaded: true, tray_color: 'E53935FF', tray_type: 'PLA', tray_info_idx: 'GFA01', spool_name: 'Red PLA', label: 'A2', resolved_profile_path: '/profiles/red.json'},
    {slot: 2, loaded: true, tray_color: '1E88E5FF', tray_type: 'PETG', tray_info_idx: 'GFG00', spool_name: 'Blue PETG', label: 'A3', resolved_profile_path: '/profiles/blue.json'},
  ],
};
const spoolChoice = (tray, destinationId = 'p1s') => ({
  destinationId, slot: tray.slot, feed: 'ams', label: tray.label,
  material: tray.tray_type, colour: `#${tray.tray_color.slice(0, 6)}`, name: tray.spool_name, filamentId: tray.tray_info_idx,
});

const CONFIRM_SCHEMA = {
  type: 'object',
  properties: {confirmed: {type: 'boolean', title: 'Confirm print', default: false}},
  required: ['confirmed'],
};

/**
 * Harness simulating the production runner with `lookupEstimate` backed by an MCP content+profile+config+binary cache.
 * Every profile content edit, configured slicer change (`templateName`), or slicer binary update changes the MCP cache key.
 */
function makeHarness(root, options = {}) {
  const store = new ObjectStore(join(root, 'objects'));
  const bundles = new HandoffBundleStore(join(root, 'bundles'));
  const relay = new InMemoryElicitationRelay({timeoutMs: 5000});
  const counts = options.counts ?? {sliceStl: 0, lookup: 0, inspect: 0, print: 0};
  const mcpCache = options.mcpCache ?? new Map();
  const state = options.state ?? {
    serverVersion: '1.2.99',
    backend: 'bambu-printer-mcp',
    choiceKey: 'serial:01P00A000000001',
    profileContent: 'nozzle_temp=220',
    slicerBinaryVersion: 'BambuStudio-2.8.0',
    configuredSlicer: undefined,
    supportsCacheOnly: true,
    slicerWarning: undefined,
    refuseSlice: undefined,
    insertPlan: undefined,
    sliceDelayMs: 0,
    plateCount: 2,
    preslicedModels: new Set(),
  };

  function mcpCacheKey(modelBytes, selection, slicer) {
    // Models the real MCP sliceCacheKey: model bytes, plate, slicer args, configured slicer, profile contents, binary, server.
    // Intentionally excludes AMS slot routing (amsSlots/amsMapping) so moving the same filament to another slot hits cache.
    const {amsSlots: _slots, amsMapping: _map, ...sliceSelection} = selection ?? {};
    return createHash('sha256').update(JSON.stringify({
      modelHash: createHash('sha256').update(modelBytes).digest('hex'),
      selection: sliceSelection,
      slicer: {...(state.configuredSlicer ?? {}), ...(slicer ?? {})},
      profileContent: state.profileContent,
      slicerBinaryVersion: state.slicerBinaryVersion,
      backend: state.backend,
      serverVersion: state.serverVersion,
    })).digest('hex');
  }

  function makeEstimatePayload(modelBytes, selection, slicer, alreadySliced) {
    const cacheKey = mcpCacheKey(modelBytes, selection, slicer);
    const payload = alreadySliced
      ? modelBytes
      : Buffer.from(JSON.stringify({cacheKey}));
    const sha256 = createHash('sha256').update(payload).digest('hex');
    const plateIndex = selection?.plateIndex ?? 0;
    const insertPlan = state.insertPlan ? {...state.insertPlan, plate: plateIndex + 1} : undefined;
    return {
      cacheKey,
      result: {
        ...(options.recipeProof?{sliceRecipe:{sha256:cacheKey,scope:options.recipeProof}}:{}),
        estimate: {seconds: 1800 + plateIndex * 300, grams: 24.5 + plateIndex * 5},
        settings: {layerHeightMm: 0.2, infillPercent: 15, wallLoops: 2, layers: 120},
        ...(state.slicerWarning ? {slicerWarning: state.slicerWarning} : {}),
        ...(insertPlan ? {insertPlan} : {}),
        sliced: {bytes: payload, extension: '.3mf', sha256, ...(state.slicerWarning ? {slicerWarning: state.slicerWarning} : {})},
        preview: {
          sha256,
          views: [
            {name: 'top', label: 'Top view', png: PNG_1X1, width: 1, height: 1},
            {name: 'bed_side', label: 'Side view', png: PNG_1X1, width: 1, height: 1},
          ],
        },
        previewSupported: true,
      },
    };
  }

  const fakeSession = {
    hasTool: name => name === 'slice_stl',
    getTool: () => ({
      name: 'slice_stl',
      inputSchema: {properties: state.supportsCacheOnly ? {cache_only: {type: 'boolean'}} : {}},
    }),
  };

  const runner = proposingRunner({
    get backend() { return state.backend; },
    session: fakeSession,
    filaments: async () => options.inventory ?? INVENTORY,
    modelPlates: async ({modelPath}) => {
      const bytes = await readFile(modelPath);
      const hash = createHash('sha256').update(bytes).digest('hex');
      if (state.preslicedModels.has(hash)) {
        return {
          plates: [{
            index: 0, name: 'Pre-sliced Plate', objects: ['Part'], sliced: true,
            filaments: [{index: 1, name: 'Body', colour: '#1A1A1A', material: 'PLA'}],
          }],
          projectFilaments: [{index: 1, name: 'Body', colour: '#1A1A1A', material: 'PLA'}],
        };
      }
      if (state.plateCount > 2) {
        return {
          plates: Array.from({length: state.plateCount}, (_, i) => ({
            index: i, name: `Plate ${i + 1}`, objects: [`Part ${i + 1}`], sliced: false,
            filaments: [{index: 1, name: 'Body', colour: '#1A1A1A', material: 'PLA'}],
          })),
          projectFilaments: [{index: 1, name: 'Body', colour: '#1A1A1A', material: 'PLA'}],
        };
      }
      return {
        plates: [
          {index: 0, name: 'Plate 1', objects: ['Base', 'Trim'], sliced: false,
            filaments: [{index: 1, name: 'Base', colour: '#1A1A1A', material: 'PLA'}, {index: 2, name: 'Trim', colour: '#E53935', material: 'PLA'}]},
          {index: 1, name: 'Plate 2', objects: ['Lid'], sliced: false,
            filaments: [{index: 1, name: 'Lid', colour: '#1E88E5', material: 'PETG'}]},
        ],
        projectFilaments: [
          {index: 1, name: 'Base', colour: '#1A1A1A', material: 'PLA'},
          {index: 2, name: 'Trim', colour: '#E53935', material: 'PLA'},
        ],
      };
    },
    ownProcess: async () => false,
    ...(options.recipeProof?{resolveRecipe:async ({stlPath,selection,slicer})=>{
      if(state.checkError)throw state.checkError;
      return {sha256:mcpCacheKey(await readFile(stlPath),selection,slicer),scope:options.recipeProof};
    }}:{}),
    lookupEstimate: async ({stlPath, selection, slicer}) => {
      if(state.checkError)throw state.checkError;
      counts.lookup++;
      if (!state.supportsCacheOnly) return undefined;
      const modelBytes = await readFile(stlPath);
      const cacheKey = mcpCacheKey(modelBytes, selection, slicer);
      const hit = mcpCache.get(cacheKey);
      if (!hit) return undefined;
      return structuredClone(hit);
    },
    estimate: async ({stlPath, selection, slicer}) => {
      if (state.sliceDelayMs) await new Promise(r => setTimeout(r, state.sliceDelayMs));
      const modelBytes = await readFile(stlPath);
      const modelHash = createHash('sha256').update(modelBytes).digest('hex');
      const alreadySliced = state.preslicedModels.has(modelHash);
      if (state.refuseSlice) {
        throw new PrinterMcpError('slicer-error', undefined, state.refuseSlice);
      }
      if (!alreadySliced) counts.sliceStl++;
      counts.inspect++;
      const {cacheKey, result} = makeEstimatePayload(modelBytes, selection, slicer, alreadySliced);
      if (!alreadySliced) mcpCache.set(cacheKey, structuredClone(result));
      return result;
    },
    runBundle: async (bundleStore, id, runOpts = {}) => {
      if (!runOpts.presliced) counts.sliceStl++;
      counts.inspect++;
      if (runOpts.presliced?.slicerWarning) {
        const go = await relay.request({
          method: 'elicitation/create',
          params: {
            mode: 'form',
            message: runOpts.presliced.slicerWarning,
            requestedSchema: {
              type: 'object',
              required: ['confirmed'],
              properties: {confirmed: {type: 'boolean', title: 'Print anyway', default: false}},
            },
          },
        }, {bundleId: id});
        if (go.action !== 'accept' || go.content?.confirmed !== true) {
          throw new PrinterMcpError('slicer-warning-declined', undefined, runOpts.presliced.slicerWarning);
        }
      }
      const confirm = await relay.request({
        method: 'elicitation/create',
        params: {mode: 'form', message: 'Confirm print on P1S?', requestedSchema: CONFIRM_SCHEMA},
      }, {bundleId: id});
      if (confirm.action !== 'accept' || confirm.content?.confirmed !== true) {
        throw new Error('declined');
      }
      await runOpts.beforePrint?.();
      counts.print++;
      await bundleStore.setStatus(id, 'printed');
      return {result: {dispatch: {jobName: 'test-job', taskId: `task-${counts.print}`}}};
    },
  });

  const services = {store: bundles, relay, runner};
  const printers = {
    capabilities: () => ({
      contract: 'counterpart/1',
      server: {name: state.backend, version: state.serverVersion},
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
    list: () => ({defaultDestinationId: 'p1s', destinations: []}),
  };
  const printerCatalog = {
    defaultDestinationId: 'p1s',
    canonical: id => id,
    choiceKey: () => state.choiceKey,
    destinations: [{id: 'p1s', name: 'Bambu Lab P1S', backend: state.backend, source: 'current', origin: 'printer-handoff'}],
    resolve: id => id === 'p1s' ? {
      backend: state.backend,
      process: {command: '/usr/bin/true'},
      ...(state.configuredSlicer ? {slicer: state.configuredSlicer} : {}),
    } : undefined,
  };
  const service = new ObjectService({
    store,
    events: {emit: async () => {}},
    runTouchup: async () => { throw new Error('not used'); },
    stlInfo: async () => undefined,
    claudePath: '/c',
    handoff: {backend: state.backend, process: {command: '/usr/bin/true'}},
    printers,
    printerCatalog,
    print: {services, destinations: new Map([['p1s', services]])},
  });

  /** Simulates a CAD design pass slicing the model into the MCP's cache without creating any UI receipt. */
  function seedCadPassSlice(modelBytes, selection, slicer) {
    const {cacheKey, result} = makeEstimatePayload(modelBytes, selection, slicer, false);
    mcpCache.set(cacheKey, structuredClone(result));
    return result;
  }

  return {service, store, bundles, relay, runner, counts, state, mcpCache, seedCadPassSlice};
}

async function createStlProject(store, bytes = STL_A) {
  const object = await store.create('Bracket');
  await mkdir(join(store.dir(object.id), 'current'), {recursive: true});
  await writeFile(join(store.dir(object.id), 'current', 'model.stl'), bytes);
  await store.update(object.id, o => ({...o, state: 'ready', current: {model: 'current/model.stl', renders: []}}));
  return store.get(object.id);
}

async function create3mfProject(store, bytes, plates) {
  const object = await store.create('Multicolor assembly');
  await mkdir(join(store.dir(object.id), 'current'), {recursive: true});
  await writeFile(join(store.dir(object.id), 'current', 'model.3mf'), bytes);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  await store.update(object.id, o => ({
    ...o,
    kind: 'published',
    state: 'ready',
    current: {model: 'current/model.3mf', renders: []},
    files: {current: 'current/model.3mf', receipts: [{name: 'model.3mf', path: 'current/model.3mf', format: '3mf', sha256, byteLength: bytes.length, plates}]},
    publishedSelection: {fileIndex: 0, plateIndex: plates[0].index, sliced: plates[0].sliced},
  }));
  return store.get(object.id);
}

async function waitForConfirmation(service, id) {
  for (let i = 0; i < 200; i++) {
    const o = await service.get(id);
    if (o.printConfirmation) return o.printConfirmation;
    await new Promise(r => setTimeout(r, 10));
  }
  throw new Error('timed out waiting for confirmation');
}

async function approveAllConfirmations(service, id, expectedCount = 1) {
  const seen = [];
  for (let n = 0; n < expectedCount; n++) {
    const q = await waitForConfirmation(service, id);
    seen.push(q.message);
    await service.answerPrintConfirmation(id, q.id, {action: 'accept', content: {confirmed: true}});
    if (n + 1 < expectedCount) {
      for (let i = 0; i < 200; i++) {
        const o = await service.get(id);
        if (!o.printConfirmation || o.printConfirmation.id !== q.id) break;
        await new Promise(r => setTimeout(r, 10));
      }
    }
  }
  await service.settled(id);
  return seen;
}

test('cold slice -> warm reopen -> companion restart -> repeat print -> duplicate concurrent calls reuse verified slice with 0 redundant slices', async t => {
  const root = await tempDir('slice-reuse-core-');
  const h1 = makeHarness(root);
  t.after(() => h1.service.close());

  const projectA = await createStlProject(h1.store, STL_A);
  const spool = spoolChoice(INVENTORY.trays[0]);
  const req = {destinationId: 'p1s', quality: 'standard', strength: 'standard', filament: spool};

  // Cold: cachedEstimate misses with 0 slice calls.
  assert.deepEqual(await h1.service.cachedEstimate(projectA.id, req), {status: 'miss', estimate: null});
  assert.equal(h1.counts.sliceStl, 0);

  // Cold estimate: slices once.
  const cold = await h1.service.estimate(projectA.id, req);
  assert.ok(cold.sliceSha256);
  assert.equal(cold.preview?.sha256, cold.sliceSha256);
  assert.equal(h1.counts.sliceStl, 1);

  // Warm reopen: hits via lookupEstimate with 0 new slices.
  const warmCached = await h1.service.cachedEstimate(projectA.id, req);
  assert.equal(warmCached.status, 'hit');
  assert.equal(warmCached.estimate?.sliceSha256, cold.sliceSha256);
  const warmEst = await h1.service.estimate(projectA.id, req);
  assert.equal(warmEst.sliceSha256, cold.sliceSha256);
  assert.equal(h1.counts.sliceStl, 1);

  // Print using shown slice: 0 new slices.
  await h1.service.print(projectA.id, {quality: 'standard', strength: 'standard', filament: spool, sliceSha256: cold.sliceSha256, expectedDestinationId: 'p1s'});
  await approveAllConfirmations(h1.service, projectA.id, 1);
  assert.equal(h1.counts.sliceStl, 1);
  assert.equal(h1.counts.print, 1);

  // Companion restart: brand-new ObjectService sharing disk store + MCP cache.
  await h1.store.update(projectA.id, o => ({...o, state: 'printed', print: {...o.print, uncertain: undefined}}));
  await h1.service.close();
  const h2 = makeHarness(root, {counts: h1.counts, state: h1.state, mcpCache: h1.mcpCache});
  t.after(() => h2.service.close());

  const afterRestart = await h2.service.cachedEstimate(projectA.id, req);
  assert.equal(afterRestart.status, 'hit');
  assert.equal(afterRestart.estimate?.sliceSha256, cold.sliceSha256);
  assert.equal(h2.counts.sliceStl, 1);

  // Repeat print ("Print Again") after restart: 0 new slices!
  await h2.service.print(projectA.id, {quality: 'standard', strength: 'standard', filament: spool, sliceSha256: afterRestart.estimate.sliceSha256, expectedDestinationId: 'p1s'});
  await approveAllConfirmations(h2.service, projectA.id, 1);
  assert.equal(h2.counts.sliceStl, 1);
  assert.equal(h2.counts.print, 2);

  // Concurrent duplicate requests on a new setting ("strong"): only 1 slice_stl call!
  h2.state.sliceDelayMs = 40;
  const strongReq = {...req, strength: 'strong'};
  const [dup1, dup2] = await Promise.all([
    h2.service.estimate(projectA.id, strongReq),
    h2.service.estimate(projectA.id, strongReq),
  ]);
  assert.equal(dup1.sliceSha256, dup2.sliceSha256);
  assert.notEqual(dup1.sliceSha256, cold.sliceSha256);
  assert.equal(h2.counts.sliceStl, 2);
});

test('CAD-pass slice in MCP cache is discovered on first PrintSheet open (0 UI receipts, 0 new slices) and dispatched', async t => {
  const root = await tempDir('slice-reuse-cad-handoff-');
  const h = makeHarness(root);
  t.after(() => h.service.close());

  const project = await createStlProject(h.store, STL_A);
  const spool = spoolChoice(INVENTORY.trays[0]);
  const req = {destinationId: 'p1s', quality: 'standard', strength: 'standard', filament: spool};

  // Seed MCP cache as if the CAD pass just sliced this exact model + filament (no UI receipt exists on disk!).
  const cadSeeded = h.seedCadPassSlice(
    STL_A,
    {material: 'PLA', useAms: true, autoMatchAms: false},
    {loadFilaments: '/profiles/black.json', filamentColours: '#1A1A1A'},
  );
  // First PrintSheet open calls cachedEstimate: discovers CAD slice via lookupEstimate with 0 slice_stl calls!
  const hit = await h.service.cachedEstimate(project.id, req);
  assert.equal(hit.status, 'hit');
  assert.equal(hit.estimate?.sliceSha256, cadSeeded.sliced.sha256);
  assert.equal(h.counts.sliceStl, 0);

  // User clicks Print immediately -> dispatches verified CAD slice with 0 slice_stl calls!
  await h.service.print(project.id, {quality: 'standard', strength: 'standard', filament: spool, sliceSha256: hit.estimate.sliceSha256, expectedDestinationId: 'p1s'});
  await approveAllConfirmations(h.service, project.id, 1);
  assert.equal(h.counts.sliceStl, 0);
  assert.equal(h.counts.print, 1);
});

test('stale profile contents, configured slicer (templateName), and slicer binary changes across restart refuse reuse and dispatch', async t => {
  const root = await tempDir('slice-reuse-stale-invalidation-');
  const h1 = makeHarness(root);
  t.after(() => h1.service.close());

  const project = await createStlProject(h1.store, STL_A);
  const spool = spoolChoice(INVENTORY.trays[0]);
  const req = {destinationId: 'p1s', quality: 'standard', strength: 'standard', filament: spool};

  const cold = await h1.service.estimate(project.id, req);
  assert.equal(h1.counts.sliceStl, 1);
  await h1.service.close();

  // 1. Profile content edited from 220 to 250 °C at the same path + restart -> miss AND print refused!
  h1.state.profileContent = 'nozzle_temp=250';
  const h2 = makeHarness(root, {counts: h1.counts, state: h1.state, mcpCache: h1.mcpCache});
  t.after(() => h2.service.close());
  assert.deepEqual(await h2.service.cachedEstimate(project.id, req), {status: 'miss', estimate: null});
  await assert.rejects(
    h2.service.print(project.id, {quality: 'standard', strength: 'standard', filament: spool, sliceSha256: cold.sliceSha256, expectedDestinationId: 'p1s'}),
    InvalidStateError,
  );
  assert.equal(h2.counts.print, 0);

  // Restore profile, change configured slicer templateName -> miss AND print refused!
  h2.state.profileContent = 'nozzle_temp=220';
  h2.state.configuredSlicer = {templateName: 'custom-strength-template'};
  assert.deepEqual(await h2.service.cachedEstimate(project.id, req), {status: 'miss', estimate: null});
  await assert.rejects(
    h2.service.print(project.id, {quality: 'standard', strength: 'standard', filament: spool, sliceSha256: cold.sliceSha256, expectedDestinationId: 'p1s'}),
    InvalidStateError,
  );
  assert.equal(h2.counts.print, 0);

  // Restore configuredSlicer, bump slicer binary version (e.g. Bambu Studio update) -> miss AND print refused!
  h2.state.configuredSlicer = undefined;
  h2.state.slicerBinaryVersion = 'BambuStudio-2.9.0';
  assert.deepEqual(await h2.service.cachedEstimate(project.id, req), {status: 'miss', estimate: null});
  await assert.rejects(
    h2.service.print(project.id, {quality: 'standard', strength: 'standard', filament: spool, sliceSha256: cold.sliceSha256, expectedDestinationId: 'p1s'}),
    InvalidStateError,
  );
  assert.equal(h2.counts.print, 0);
});

test('reopening mid-slice returns status running and joins without a second slice; two clients never cancel each other', async t => {
  const root = await tempDir('slice-reuse-running-clients-');
  const h = makeHarness(root);
  t.after(() => h.service.close());

  const project = await createStlProject(h.store, STL_A);
  const spool = spoolChoice(INVENTORY.trays[0]);
  h.state.sliceDelayMs = 80;

  // Client 1 starts slicing standard.
  const reqA = {destinationId: 'p1s', quality: 'standard', strength: 'standard', filament: spool, clientId: 'mac-sheet-1'};
  const pA = h.service.estimate(project.id, reqA);

  // Wait until slice is in-flight.
  await new Promise(r => setTimeout(r, 20));
  const midSlice = await h.service.cachedEstimate(project.id, {destinationId: 'p1s', quality: 'standard', strength: 'standard', filament: spool, clientId: 'mac-sheet-2'});
  assert.deepEqual(midSlice, {status: 'running', estimate: null});

  // Client 2 independently requests "strong" on the same project & printer — must NOT cancel Client 1!
  const reqB = {destinationId: 'p1s', quality: 'standard', strength: 'strong', filament: spool, clientId: 'phone-sheet-2'};
  const [resA, resB] = await Promise.all([pA, h.service.estimate(project.id, reqB)]);
  assert.ok(resA.sliceSha256);
  assert.ok(resB.sliceSha256);
  assert.notEqual(resA.sliceSha256, resB.sliceSha256);
  assert.equal(h.counts.sliceStl, 2);
});

test('9-plate project preserves latest slice per plate under LRU eviction (0 redundant slices on second pass)', async t => {
  const root = await tempDir('slice-reuse-nine-plates-');
  const h1 = makeHarness(root);
  h1.state.plateCount = 9;
  t.after(() => h1.service.close());

  const plates = Array.from({length: 9}, (_, i) => ({index: i, name: `Plate ${i + 1}`, sliced: false}));
  const project = await create3mfProject(h1.store, THREE_MF_MULTI, plates);
  const spool = spoolChoice(INVENTORY.trays[0]);

  const hashes = [];
  for (let i = 0; i < 9; i++) {
    await h1.service.selectPlate(project.id, 0, i);
    const map = await h1.service.colourMapping(project.id);
    const est = await h1.service.estimate(project.id, {destinationId: 'p1s', filaments: [spool], filamentsModelVersion: map.modelVersion});
    hashes.push(est.sliceSha256);
  }
  assert.equal(h1.counts.sliceStl, 9);

  // Restart and walk all 9 plates again: all 9 must hit with 0 new slices!
  await h1.service.close();
  const h2 = makeHarness(root, {counts: h1.counts, state: h1.state, mcpCache: h1.mcpCache});
  t.after(() => h2.service.close());

  for (let i = 0; i < 9; i++) {
    await h2.service.selectPlate(project.id, 0, i);
    const map = await h2.service.colourMapping(project.id);
    const hit = await h2.service.cachedEstimate(project.id, {destinationId: 'p1s', filaments: [spool], filamentsModelVersion: map.modelVersion});
    assert.equal(hit.status, 'hit', `plate ${i} should still be cached`);
    assert.equal(hit.estimate?.sliceSha256, hashes[i]);
  }
  assert.equal(h2.counts.sliceStl, 9);
});

test('3 concurrent estimate calls after a sliced file goes missing on disk trigger only 1 replacement slice', async t => {
  const root = await tempDir('slice-reuse-missing-file-');
  const h = makeHarness(root);
  t.after(() => h.service.close());

  const project = await createStlProject(h.store, STL_A);
  const spool = spoolChoice(INVENTORY.trays[0]);
  const req = {destinationId: 'p1s', quality: 'standard', strength: 'standard', filament: spool};

  await h.service.estimate(project.id, req);
  assert.equal(h.counts.sliceStl, 1);

  // Simulate both the disk artifact and MCP cache disappearing.
  h.mcpCache.clear();
  const shownDir = join(h.store.dir(project.id), 'slices', 'shown');
  for (const f of await readdir(shownDir)) await rm(join(shownDir, f), {force: true});

  h.state.sliceDelayMs = 40;
  const [r1, r2, r3] = await Promise.all([
    h.service.estimate(project.id, req),
    h.service.estimate(project.id, req),
    h.service.estimate(project.id, req),
  ]);
  assert.equal(r1.sliceSha256, r2.sliceSha256);
  assert.equal(r2.sliceSha256, r3.sliceSha256);
  assert.equal(h.counts.sliceStl, 2);
});

test('older MCP without cache_only returns miss on cachedEstimate and still prints brand-new estimates without degradation', async t => {
  const root = await tempDir('slice-reuse-legacy-mcp-');
  const h = makeHarness(root);
  h.state.supportsCacheOnly = false;
  t.after(() => h.service.close());

  const project = await createStlProject(h.store, STL_A);
  const spool = spoolChoice(INVENTORY.trays[0]);
  const req = {destinationId: 'p1s', quality: 'standard', strength: 'standard', filament: spool};

  assert.deepEqual(await h.service.cachedEstimate(project.id, req), {status: 'miss', estimate: null});
  const fresh = await h.service.estimate(project.id, req);
  assert.equal(h.counts.sliceStl, 1);

  // Printing the brand-new estimate works seamlessly even though lookupEstimate returns undefined on older MCPs.
  await h.service.print(project.id, {quality: 'standard', strength: 'standard', filament: spool, sliceSha256: fresh.sliceSha256, expectedDestinationId: 'p1s'});
  await approveAllConfirmations(h.service, project.id, 1);
  assert.equal(h.counts.print, 1);
});

test('pre-sliced 3MF (plate.sliced === true) never calls slice_stl on cold, warm, restart, or print', async t => {
  const root = await tempDir('slice-reuse-presliced-');
  const h1 = makeHarness(root);
  t.after(() => h1.service.close());

  const hash = createHash('sha256').update(THREE_MF_PRESLICED).digest('hex');
  h1.state.preslicedModels.add(hash);
  const project = await create3mfProject(h1.store, THREE_MF_PRESLICED, [{index: 0, name: 'Pre-sliced Plate', sliced: true}]);
  const mapping = await h1.service.colourMapping(project.id);
  const req = {
    destinationId: 'p1s',
    filaments: [spoolChoice(INVENTORY.trays[0])],
    filamentsModelVersion: mapping.modelVersion,
  };

  // Cold estimate on pre-sliced 3MF: 0 slice_stl calls, 1 inspect.
  const cold = await h1.service.estimate(project.id, req);
  assert.ok(cold.sliceSha256);
  assert.equal(h1.counts.sliceStl, 0);
  assert.equal(h1.counts.inspect, 1);

  // Print pre-sliced 3MF after restart: still 0 slice_stl calls!
  await h1.service.close();
  const h2 = makeHarness(root, {counts: h1.counts, state: h1.state, mcpCache: h1.mcpCache});
  t.after(() => h2.service.close());

  await h2.service.print(project.id, {
    filaments: req.filaments,
    filamentsModelVersion: req.filamentsModelVersion,
    sliceSha256: cold.sliceSha256,
    expectedDestinationId: 'p1s',
  });
  await approveAllConfirmations(h2.service, project.id, 1);
  assert.equal(h2.counts.sliceStl, 0);
  assert.equal(h2.counts.print, 1);
});

test('multicolor 2-plate 3MF + inserts + pauses: reuse across plates/restarts and strict invalidation on changes', async t => {
  const root = await tempDir('slice-reuse-multi-inserts-');
  const h1 = makeHarness(root);
  t.after(() => h1.service.close());

  h1.state.insertPlan = {
    version: 1,
    verified: true,
    plate: 1,
    title: 'Magnet drop-in guide',
    steps: [{layer: 12, mapPng: PNG_1X1, title: 'Insert 6x3 mm magnet', detail: 'Drop magnet with N pole up before resuming.'}],
  };

  const projectB = await create3mfProject(h1.store, THREE_MF_MULTI, [
    {index: 0, name: 'Plate 1', sliced: false},
    {index: 1, name: 'Plate 2', sliced: false},
  ]);

  const map0 = await h1.service.colourMapping(projectB.id);
  const spools0 = [spoolChoice(INVENTORY.trays[0]), spoolChoice(INVENTORY.trays[1])];
  const reqPlate0 = {
    destinationId: 'p1s',
    filaments: spools0,
    filamentsModelVersion: map0.modelVersion,
    pauseBeforeLayers: [12],
  };

  const est0 = await h1.service.estimate(projectB.id, reqPlate0);
  assert.equal(h1.counts.sliceStl, 1);
  assert.equal(est0.insertPlan?.title, 'Magnet drop-in guide');

  await h1.service.selectPlate(projectB.id, 0, 1);
  const map1 = await h1.service.colourMapping(projectB.id);
  const reqPlate1 = {
    destinationId: 'p1s',
    filaments: [spoolChoice(INVENTORY.trays[2])],
    filamentsModelVersion: map1.modelVersion,
  };
  assert.deepEqual(await h1.service.cachedEstimate(projectB.id, reqPlate1), {status: 'miss', estimate: null});
  const est1 = await h1.service.estimate(projectB.id, reqPlate1);
  assert.equal(h1.counts.sliceStl, 2);
  assert.notEqual(est1.sliceSha256, est0.sliceSha256);
  const same = await h1.service.cachedEstimate(projectB.id, {...reqPlate1, pauseBeforeLayers: []});
  assert.equal(same.status, 'hit');
  assert.equal(same.estimate?.sliceSha256, est1.sliceSha256);
  assert.equal(same.estimate?.insertPlan?.steps[0]?.layer, 12);
  assert.deepEqual(same.estimate.insertPlan, est1.insertPlan);
  assert.equal(h1.counts.sliceStl, 2);

  await h1.service.selectPlate(projectB.id, 0, 0);
  await h1.service.close();
  const h2 = makeHarness(root, {counts: h1.counts, state: h1.state, mcpCache: h1.mcpCache});
  t.after(() => h2.service.close());

  const warm0 = await h2.service.cachedEstimate(projectB.id, reqPlate0);
  assert.equal(warm0.status, 'hit');
  assert.equal(warm0.estimate?.sliceSha256, est0.sliceSha256);
  assert.deepEqual(warm0.estimate?.insertPlan, est0.insertPlan);
  assert.equal(h2.counts.sliceStl, 2);

  assert.deepEqual(await h2.service.cachedEstimate(projectB.id, {...reqPlate0, pauseBeforeLayers: [12, 24]}), {status: 'miss', estimate: null});
  await h2.service.estimate(projectB.id, {...reqPlate0, pauseBeforeLayers: [12, 24]});
  assert.equal(h2.counts.sliceStl, 3);

  const swappedSpools = [spoolChoice(INVENTORY.trays[1]), spoolChoice(INVENTORY.trays[0])];
  assert.deepEqual(await h2.service.cachedEstimate(projectB.id, {...reqPlate0, filaments: swappedSpools}), {status: 'miss', estimate: null});
  await h2.service.estimate(projectB.id, {...reqPlate0, filaments: swappedSpools});
  assert.equal(h2.counts.sliceStl, 4);
});

test('preserves slicer warnings & approval semantics across restart, never caches refusals, and invalidates on provenance/model changes', async t => {
  const root = await tempDir('slice-reuse-safety-');
  const h1 = makeHarness(root);
  t.after(() => h1.service.close());

  const project = await createStlProject(h1.store, STL_A);
  const spool = spoolChoice(INVENTORY.trays[0]);
  const req = {destinationId: 'p1s', quality: 'standard', strength: 'standard', filament: spool};

  h1.state.refuseSlice = 'Floating cantilever detected.';
  await assert.rejects(h1.service.estimate(project.id, req), SlicerRefusedError);
  assert.deepEqual(await h1.service.cachedEstimate(project.id, req), {status: 'miss', estimate: null});
  h1.state.refuseSlice = undefined;

  h1.state.slicerWarning = 'Overhangs may need support.';
  const warned = await h1.service.estimate(project.id, req);
  assert.equal(warned.slicerWarning, 'Overhangs may need support.');
  const slicesAfterWarn = h1.counts.sliceStl;
  await h1.service.close();

  const h2 = makeHarness(root, {counts: h1.counts, state: h1.state, mcpCache: h1.mcpCache});
  t.after(() => h2.service.close());
  const cachedWarned = await h2.service.cachedEstimate(project.id, req);
  assert.equal(cachedWarned.status, 'hit');
  assert.equal(cachedWarned.estimate?.slicerWarning, 'Overhangs may need support.');
  assert.equal(h2.counts.sliceStl, slicesAfterWarn);

  await h2.service.print(project.id, {quality: 'standard', strength: 'standard', filament: spool, sliceSha256: cachedWarned.estimate.sliceSha256, expectedDestinationId: 'p1s'});
  const prompts = await approveAllConfirmations(h2.service, project.id, 2);
  assert.equal(prompts[0], 'Overhangs may need support.');
  assert.equal(h2.counts.sliceStl, slicesAfterWarn);

  h2.state.serverVersion = '1.3.0';
  assert.deepEqual(await h2.service.cachedEstimate(project.id, req), {status: 'miss', estimate: null});
  h2.state.serverVersion = '1.2.99';
  assert.equal((await h2.service.cachedEstimate(project.id, req)).status, 'hit');

  h2.state.backend = 'mcp-3d-printer-server';
  assert.deepEqual(await h2.service.cachedEstimate(project.id, req), {status: 'miss', estimate: null});
  h2.state.backend = 'bambu-printer-mcp';
  assert.equal((await h2.service.cachedEstimate(project.id, req)).status, 'hit');

  await writeFile(join(h2.store.dir(project.id), 'current', 'model.stl'), STL_A_V2);
  assert.deepEqual(await h2.service.cachedEstimate(project.id, req), {status: 'miss', estimate: null});
  const v2 = await h2.service.estimate(project.id, req);
  assert.notEqual(v2.sliceSha256, warned.sliceSha256);
  assert.equal(h2.counts.sliceStl, slicesAfterWarn + 1);
});

test('HTTP /v1/objects/:id/estimate/cached and local-control objects.cachedEstimate return status + estimate', async t => {
  const root = await tempDir('slice-reuse-transport-');
  const h = makeHarness(root);
  t.after(() => h.service.close());

  const project = await createStlProject(h.store, STL_A);
  const spool = spoolChoice(INVENTORY.trays[0]);

  const dispatch = createControlDispatcher({
    auth: {transport: 'local', listDevices: async () => [], removeDevice: async () => false},
    objects: h.service,
  });
  const missLocal = await dispatch('objects.cachedEstimate', {id: project.id, destinationId: 'p1s', quality: 'standard', strength: 'standard', filament: spool});
  assert.deepEqual(missLocal, {status: 'miss', estimate: null});
  assert.equal(h.counts.sliceStl, 0);

  const routes = createObjectRoutes(h.service);
  const server = createServer((req, res) => void routes.handle(req, res, async () => {}, name => {
    const value = req.headers[name.toLowerCase()];
    return Array.isArray(value) ? value[0] : value;
  }));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections?.(); server.close(resolve); }));
  const {port} = server.address();
  const base = `http://127.0.0.1:${port}`;
  const body = JSON.stringify({destinationId: 'p1s', quality: 'standard', strength: 'standard', filament: spool});

  const missHttp = await fetch(`${base}/v1/objects/${project.id}/estimate/cached`, {method: 'POST', headers: {'content-type': 'application/json'}, body});
  assert.equal(missHttp.status, 200);
  assert.deepEqual(await missHttp.json(), {status: 'miss', estimate: null});
  assert.equal(h.counts.sliceStl, 0);

  const coldHttp = await fetch(`${base}/v1/objects/${project.id}/estimate`, {method: 'POST', headers: {'content-type': 'application/json'}, body});
  assert.equal(coldHttp.status, 200);
  const cold = await coldHttp.json();
  assert.equal(h.counts.sliceStl, 1);

  const hitLocal = await dispatch('objects.cachedEstimate', {id: project.id, destinationId: 'p1s', quality: 'standard', strength: 'standard', filament: spool});
  assert.equal(hitLocal.status, 'hit');
  assert.equal(hitLocal.estimate?.sliceSha256, cold.sliceSha256);
  const hitHttp = await fetch(`${base}/v1/objects/${project.id}/estimate/cached`, {method: 'POST', headers: {'content-type': 'application/json'}, body});
  assert.equal(hitHttp.status, 200);
  const hitJson = await hitHttp.json();
  assert.equal(hitJson.status, 'hit');
  assert.equal(hitJson.estimate?.sliceSha256, cold.sliceSha256);
  assert.equal(h.counts.sliceStl, 1);

  // The companion sends [] when a previous manual pause has been cleared.
  // A caller that round-trips these controls must also be able to open the saved preview.
  const {resume} = await h.service.filamentMenu(project.id);
  assert.deepEqual(resume?.pauseBeforeLayers, []);
  const restored = {destinationId: 'p1s', filament: spool, ...resume};
  for (const suffix of ['estimate/cached', 'estimate']) {
    const replay = await fetch(`${base}/v1/objects/${project.id}/${suffix}`, {
      method: 'POST', headers: {'content-type':'application/json'}, body: JSON.stringify(restored),
    });
    assert.equal(replay.status, 200, suffix);
    const result = await replay.json();
    assert.equal((result.estimate ?? result).sliceSha256, cold.sliceSha256);
  }
  const {parameters} = await import('../dist/local-control-protocol.js');
  const options = {id: project.id, filament: spool, ...resume};
  for (const method of ['objects.cachedEstimate', 'objects.estimate', 'objects.print']) {
    const request = method === 'objects.print' ? {...options, expectedDestinationId:'p1s', sliceSha256:cold.sliceSha256} : {...options, destinationId:'p1s'};
    assert.doesNotThrow(() => parameters[method].parse(request));
    for (const invalid of [[1],[2.5],[100001],Array(17).fill(2)]) {
      assert.equal(parameters[method].safeParse({...request,pauseBeforeLayers:invalid}).success, false);
    }
  }
  const restoredHit = await dispatch('objects.cachedEstimate', {...options, destinationId:'p1s'});
  assert.equal(restoredHit.estimate?.sliceSha256, cold.sliceSha256);
  assert.equal(h.counts.sliceStl, 1);
});

test('local-control deadlines for objects.cachedEstimate and objects.print exceed 120s verification budget (#3)', () => {
  assert.ok((methodDeadlineMs('objects.cachedEstimate', {}) ?? 0) >= 135_000);
  assert.ok((methodDeadlineMs('objects.print', {}) ?? 0) >= 135_000);
});

test('shared in-flight slice is NOT aborted when one client switches settings while another client still waits (#5)', async t => {
  const root = await tempDir('slice-reuse-shared-waiters-');
  const h = makeHarness(root);
  t.after(() => h.service.close());

  const project = await createStlProject(h.store, STL_A);
  const spool = spoolChoice(INVENTORY.trays[0]);
  h.state.sliceDelayMs = 80;

  // Client A and Client B share the exact same in-flight slice ("standard").
  const pA = h.service.estimate(project.id, {destinationId: 'p1s', quality: 'standard', strength: 'standard', filament: spool, clientId: 'mac-win-1'});
  const pB = h.service.estimate(project.id, {destinationId: 'p1s', quality: 'standard', strength: 'standard', filament: spool, clientId: 'mac-win-2'});

  // Mid-slice, Client A switches settings to "strong". Client B MUST still receive "standard" without EstimateSupersededError!
  await new Promise(r => setTimeout(r, 20));
  const pA2 = h.service.estimate(project.id, {destinationId: 'p1s', quality: 'standard', strength: 'strong', filament: spool, clientId: 'mac-win-1'});

  const [resA, resB, resA2] = await Promise.all([pA, pB, pA2]);
  assert.ok(resB.sliceSha256, 'Client B must receive the shared standard slice without being cancelled');
  assert.equal(resA.sliceSha256, resB.sliceSha256);
  assert.ok(resA2.sliceSha256);
  assert.notEqual(resA2.sliceSha256, resB.sliceSha256);
  assert.equal(h.counts.sliceStl, 2, 'only 1 slice for standard + 1 slice for strong');
});

test('a preview reopens with the chosen roll and settings after a restart, without sending the older version’s spool or slicing again', async t => {
  const root=await tempDir('preview-selection-');
  const inventory=structuredClone(INVENTORY);
  const base=inventory.trays[0];
  const first={...base,slot:7,label:'B4',spool_name:'Green',tray_color:'3CAB47FF',tray_info_idx:'SAME'};
  const second={...first,slot:9,label:'C2',spool_name:'Sand',tray_color:'D5CA9FFF'};
  inventory.trays.push(first,second);
  const h=makeHarness(root,{inventory});
  t.after(()=>h.service.close());
  const {id}=await createStlProject(h.store);
  const historical={...spoolChoice(base),filamentId:'GONE'};
  const {slot,colour,material,filamentId}=historical;
  await h.store.update(id,o=>({...o,print:{destinationId:'p1s',bundleId:'old',
    versionId:'c7f28ff2-eefd-47d4-b323-7c9f2c6a3afd',spoolDecision:{reason:'chosen',chosen:{slot,colour,material,filamentId,index:1}}}}));
  const start=await h.service.filamentMenu(id);
  assert.equal(start.notice,undefined);
  assert.ok(start.filaments.some(t=>t.suggested));
  const picked=start.filaments.find(t=>t.slot===second.slot);
  const settings={quality:'fine',strength:'strong',copies:2,pauseBeforeLayers:[4,7]};
  const req={destinationId:'p1s',filament:picked,...settings};
  const initial=await h.service.estimate(id,req);
  assert.ok(initial.preview);
  await h.service.close();
  const r=makeHarness(root,{counts:h.counts,state:h.state,mcpCache:h.mcpCache,inventory});
  t.after(()=>r.service.close());
  const menu=await r.service.filamentMenu(id);
  assert.deepEqual(menu.resume,settings);
  assert.equal(menu.notice,undefined);
  const restored=menu.filaments.find(t=>t.suggested);
  assert.equal(restored.slot,second.slot);
  const lookup=await r.service.cachedEstimate(id,{destinationId:'p1s',filament:restored,...menu.resume});
  assert.equal(lookup.status,'hit');
  assert.equal(lookup.estimate.sliceSha256,initial.sliceSha256);
  assert.equal(r.counts.sliceStl,1);
  second.tray_color='FACC07FF';
  const replaced=await r.service.filamentMenu(id);
  assert.equal(replaced.resume,undefined);
  assert.equal(replaced.notice,undefined);
  assert.ok(!replaced.filaments.some(t=>t.suggested),'no silent replacement');
  await assert.rejects(r.service.estimate(id,req),/chosen spool changed/i);
  second.tray_color='D5CA9FFF';
  await writeFile(join(r.store.dir(id),'current','model.stl'),Buffer.concat([STL_A,Buffer.from(' ')]));
  const changed=await r.service.filamentMenu(id);
  assert.equal(changed.resume,undefined);
  assert.equal(changed.notice,undefined);
  assert.notEqual(changed.filaments.find(t=>t.suggested)?.slot,second.slot);
  assert.equal(r.counts.sliceStl,1);
});


test('the saved file survives cache eviction and a local restart, but not a changed input or printer',async t=>{
  const root=await tempDir('receipt-local-');
  const h=makeHarness(root,{recipeProof:'local'});
  t.after(()=>h.service.close());
  const {id}=await createStlProject(h.store);
  const req={destinationId:'p1s',filament:spoolChoice(INVENTORY.trays[0]),copies:1};
  const a=await h.service.estimate(id,req);
  const r=makeHarness(root,{recipeProof:'local',counts:h.counts,state:h.state});
  t.after(()=>r.service.close());
  const b=await r.service.cachedEstimate(id,req);
  assert.equal(b.status,'hit');
  assert.equal(b.estimate.sliceSha256,a.sliceSha256);
  assert.deepEqual(b.estimate.preview,a.preview);
  assert.equal((await r.service.estimate(id,req)).slicedAt,a.slicedAt);
  assert.equal(r.counts.sliceStl,1);
  for(const key of ['profileContent','choiceKey','slicerBinaryVersion','serverVersion']){
    const prev=r.state[key];
    r.state[key]+='x';
    assert.equal((await r.service.cachedEstimate(id,req)).status,'miss',key);
    r.state[key]=prev;
  }
  const fail=new PrinterMcpError('tool-failed',undefined,'transport closed');
  fail.incomplete=true;
  r.state.checkError=fail;
  await assert.rejects(r.service.print(id,{filament:req.filament,copies:1,sliceSha256:a.sliceSha256,expectedDestinationId:'p1s'}), /Couldn’t check the saved slice/);
  assert.equal(r.counts.print,0);
  const c=await r.service.estimate(id,req);
  assert.ok(c.sliceSha256);
  assert.equal(r.counts.sliceStl,2,'a failed probe should not stop a fresh estimate');
  r.state.checkError=undefined;
  await r.service.print(id,{filament:req.filament,copies:1,sliceSha256:c.sliceSha256,expectedDestinationId:'p1s'});
  assert.equal(r.counts.sliceStl,2);
});

test('save the verified artifact and report success if just the control history is unavailable',async t=>{
  const root=await tempDir('no-sheet-write-');
  const h=makeHarness(root,{recipeProof:'local'});
  t.after(()=>h.service.close());
  const {id}=await createStlProject(h.store);
  const req={destinationId:'p1s',filament:spoolChoice(INVENTORY.trays[0]),copies:1};
  await writeFile(join(h.store.dir(id),'print-sheet'),'not a directory');
  const a=await h.service.estimate(id,req);
  assert.ok(a.sliceSha256);
  h.mcpCache.clear();
  const b=await h.service.cachedEstimate(id,req);
  assert.equal(b.status,'hit');
  assert.equal(b.estimate.sliceSha256,a.sliceSha256);
  assert.equal(h.counts.sliceStl,1);
});

test('a saved default copy count never becomes an explicit one or masks an override', async t => {
  const root = await tempDir('copies-reopen-');
  const h = makeHarness(root);
  h.state.configuredSlicer = {repetitions: 3};
  t.after(() => h.service.close());
  const {id} = await createStlProject(h.store);
  const req = {destinationId:'p1s', filament:spoolChoice(INVENTORY.trays[0])};
  const first = await h.service.estimate(id, req);
  const inherited = (await h.service.filamentMenu(id)).resume;
  assert.ok(inherited);
  assert.equal(inherited.copies, undefined, 'retain the profile default');
  assert.equal((await h.service.cachedEstimate(id,{...req,...inherited})).estimate?.sliceSha256,first.sliceSha256);
  assert.equal((await h.service.cachedEstimate(id,{...req,copies:1})).status,'miss');
  const one = await h.service.estimate(id, {...req,copies:1});
  const explicit = (await h.service.filamentMenu(id)).resume;
  assert.equal(explicit.copies,1);
  assert.notEqual(first.sliceSha256,one.sliceSha256);
  assert.equal((await h.service.cachedEstimate(id,{...req,...explicit})).estimate?.sliceSha256,one.sliceSha256);
  assert.equal(h.counts.sliceStl,2);
});

test('pre-receipt projects recover the exact matching tray without blessing an unverifiable toolpath',async t=>{
  const root=await tempDir('pre-receipt-');
  const inventory=structuredClone(INVENTORY);
  const next={...inventory.trays[0],slot:9,label:'R4',tray_color:'AACD83FF'};
  inventory.trays.push(next);
  const h=makeHarness(root,{inventory});
  t.after(()=>h.service.close());
  const {id}=await createStlProject(h.store);
  const controls={quality:'fine',strength:'standard',copies:1};
  const req={...controls,destinationId:'p1s',filament:spoolChoice(next)};
  const a=await h.service.estimate(id,req);
  const folder=h.store.dir(id),dir=join(folder,'slices','shown');
  const name=(await readdir(dir)).find(f=>f.startsWith(a.sliceSha256)&&f.endsWith('.json'));
  const {extension,shape:{recipe,destinationId}}=JSON.parse(await readFile(join(dir,name),'utf8'));
  await writeFile(join(dir,name),JSON.stringify({extension,shape:{recipe,destinationId,previewed:true,previewSupported:true}}));
  await rm(join(folder,'print-sheet'),{recursive:true});
  const r=makeHarness(root,{inventory,recipeProof:'local'});
  t.after(()=>r.service.close());
  const m=await r.service.filamentMenu(id);
  assert.equal(m.filaments.find(f=>f.suggested)?.slot,next.slot);
  assert.deepEqual(m.resume,{...controls,pauseBeforeLayers:[]});
  assert.equal((await r.service.cachedEstimate(id,req)).status,'miss');
  assert.equal(r.counts.sliceStl,0);
  // Same slot, same grade, a different colour. No old choice is recovered.
  next.tray_color='54482AFF';
  assert.equal((await r.service.filamentMenu(id)).resume,undefined);
  next.tray_color='AACD83FF';
  await writeFile(join(dir,a.sliceSha256+extension),'changed');
  assert.equal((await r.service.filamentMenu(id)).resume,undefined);
});

// The Mac, iOS and Android clients send only the chosen spool identity.
// They correctly omit display information like the feeder and the slot label.
function wireSpool({slot,colour,material,name,filamentId,destinationId,opacity,manualFeedNote}) {
  return {slot,colour,material,name,filamentId,destinationId,...(opacity?{opacity}:{}),
    ...(manualFeedNote?{manualFeedNote}:{})};
}

test('multipart preview restores controls and non-default slots across a native request, restart and old receipts', async t => {
  const root=await tempDir('multipart-saved-');
  const h=makeHarness(root,{recipeProof:'durable'});
  t.after(()=>h.service.close());
  const {id}=await create3mfProject(h.store,THREE_MF_MULTI,[
    {index:0,name:'Plate 1',objects:['Base','Trim'],sliced:false},
    {index:1,name:'Plate 2',objects:['Lid'],sliced:false},
  ]);
  const menu=await h.service.colourMapping(id);
  const controls={quality:'fine',strength:'strong',pauseBeforeLayers:[5],copies:1};
  const request={destinationId:'p1s',filamentsModelVersion:menu.modelVersion,
    filaments:[menu.trays[0],menu.trays[2]].map(wireSpool),...controls};
  const cold=await h.service.estimate(id,{...request,clientId:'phone'});
  await h.service.close();
  const r=makeHarness(root,{recipeProof:'durable',counts:h.counts,state:h.state,mcpCache:h.mcpCache});
  t.after(()=>r.service.close());
  const directory=join(r.store.dir(id),'print-sheet');
  const file=join(directory,(await readdir(directory)).find(f=>f.endsWith('.json')));
  const receipt=JSON.parse(await readFile(file,'utf8'));
  async function reopens() {
    const restored=await r.service.colourMapping(id);
    assert.deepEqual(restored.filaments.map(x=>x.slot),[0,2]);
    assert.deepEqual(restored.resume,controls);
    const cached=await r.service.cachedEstimate(id,{...request,clientId:'mac',...restored.resume});
    assert.equal(cached.status,'hit');
    assert.equal(cached.estimate.sliceSha256,cold.sliceSha256);
    assert.equal(r.counts.sliceStl,1);
  }
  await reopens();
  assert.deepEqual(receipt.selected.map(x=>x.feed),[menu.trays[0].feed,menu.trays[2].feed]);
  for (const x of receipt.selected) delete x.feed;
  await writeFile(file,JSON.stringify(receipt));
  await reopens();
  receipt.selected[0].feed='external';
  await writeFile(file,JSON.stringify(receipt));
  assert.equal((await r.service.colourMapping(id)).resume,undefined,'a known feed change must not restore');
  delete receipt.selected[0].feed;
  receipt.selected[1].filamentId='replaced';
  await writeFile(file,JSON.stringify(receipt));
  assert.equal((await r.service.colourMapping(id)).resume,undefined,'older receipts must still match live stock');
});

test('a stale saved choice cannot hide a pre-sliced plate’s actual material requirement',async t=>{
  const inventory=structuredClone(INVENTORY);
  const root=await tempDir('sliced-inventory-');
  const h=makeHarness(root,{inventory});
  t.after(()=>h.service.close());
  h.state.preslicedModels.add(createHash('sha256').update(THREE_MF_PRESLICED).digest('hex'));
  const plate=[{index:0,name:'Pre-sliced Plate',objects:['Part'],sliced:true}];
  const {id}=await create3mfProject(h.store,THREE_MF_PRESLICED,plate);
  const control=await create3mfProject(h.store,THREE_MF_PRESLICED,plate);
  const menu=await h.service.colourMapping(id);
  const choice={destinationId:'p1s',filamentsModelVersion:menu.modelVersion,
    filaments:menu.filaments.map(row=>menu.trays.find(tray=>tray.slot===row.slot)).map(wireSpool)};
  await h.service.estimate(id,choice);
  for(const tray of inventory.trays) Object.assign(tray,{tray_type:'PETG',tray_info_idx:'GFG00'});
  const read=async key => h.service.colourMapping(key).then(m=>m.problem,error=>error.message);
  const expected=await read(control.id);
  assert.match(expected,/PLA/);
  assert.equal(await read(id),expected);
  await assert.rejects(h.service.estimate(id,choice));
  assert.equal(h.counts.sliceStl,0);
});

// Design evidence follows the exact file, machine and plate. A recalculated recipe
// must survive process restarts without changing what the sheet actually prints.
test('use structural settings on the designed model through reopen and print, with independent sheet overrides', async t => {
  const root = await tempDir('slice-reuse-process-');
  t.after(() => rm(root, {recursive: true, force: true}));
  const h = makeHarness(root);
  const {id} = await createStlProject(h.store, STL_A);
  const digest = bytes => createHash('sha256').update(bytes).digest('hex');
  const spool = spoolChoice(INVENTORY.trays[0]);
  const req = {destinationId:'p1s', quality:'standard', strength:'standard', filament:spool};
  const structural = {layerHeightMm:0.16, wallLoops:5, sparseInfillDensity:'42%', enableSupport:false};
  const records = [ {version:1, sourceSha256:digest(STL_A), plateIndex:1, slicer:{wallLoops:7}},
    {version:1, sourceSha256:digest(STL_A), plateIndex:0, slicer:structural} ];
  const save = async designSlices => h.store.update(id, o => ({...o,current:{...o.current,designSlices,
    designPrinterKey:digest(h.state.choiceKey),processIntent:{goals:['smooth-top']}}}));
  await save(records);
  const watch = runner => {
    const seen = [], run = runner.estimate;
    runner.estimate = input => {seen.push(input.slicer);return run.call(runner,input);};
    return seen;
  };
  const seen = watch(h.runner);
  const first = await h.service.estimate(id,req);
  const profile = {loadFilaments:'/profiles/black.json',filamentColours:'#1A1A1A',processIntent:{goals:['smooth-top']}};
  assert.deepEqual(seen[0],{...profile,...structural});
  await h.service.estimate(id,{...req,quality:'fine'});
  assert.deepEqual(seen.at(-1),{...profile,quality:'fine',wallLoops:5,sparseInfillDensity:'42%',enableSupport:false});
  await h.service.estimate(id,{...req,strength:'strong'});
  assert.deepEqual(seen.at(-1),{...profile,strength:'strong',designMinimums:{wall_loops:5,sparse_infill_density:'42%'},layerHeightMm:0.16,enableSupport:false});
  await h.service.close();
  const next=makeHarness(root,{state:h.state,mcpCache:h.mcpCache});
  const hit=await next.service.cachedEstimate(id,req);
  assert.equal(hit.status,'hit');
  assert.equal(hit.estimate.sliceSha256,first.sliceSha256);
  assert.equal(next.counts.sliceStl,0);
  await save(records.map(r=>({...r,slicer:{...r.slicer,wallLoops:6}})));
  assert.equal((await next.service.cachedEstimate(id,req)).status,'miss');
  const send={quality:'standard',strength:'standard',filament:spool,sliceSha256:first.sliceSha256,expectedDestinationId:'p1s'};
  await assert.rejects(next.service.print(id,send));
  assert.equal(next.counts.print,0);
  await save(records);
  await next.service.print(id,send);
  await approveAllConfirmations(next.service,id,1);
  assert.equal(next.counts.print,1);
  assert.equal(next.counts.sliceStl,0);
  await next.service.close();
});

test('changing source bytes or the actual printer drops recorded design process defaults',async t=>{
  const root=await tempDir('slice-reuse-process-stale-');
  t.after(()=>rm(root,{recursive:true,force:true}));
  const h=makeHarness(root);
  const {id}=await createStlProject(h.store,STL_A);
  const choices={destinationId:'p1s',quality:'standard',strength:'standard',filament:spoolChoice(INVENTORY.trays[0])};
  const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
  const designPrinterKey=digest(h.state.choiceKey);
  await h.store.update(id,o=>({...o,current:{...o.current,designPrinterKey,
    designSlices:[{version:1,sourceSha256:digest(STL_A),plateIndex:0,slicer:{wallLoops:6}}]}}));
  const estimate=h.runner.estimate, observed=[];
  h.runner.estimate=input=>{observed.push(input.slicer.wallLoops);return estimate.call(h.runner,input);};
  await h.service.estimate(id,choices);
  await writeFile(join(h.store.dir(id),'current','model.stl'),STL_A_V2);
  await h.service.estimate(id,choices);
  await writeFile(join(h.store.dir(id),'current','model.stl'),STL_A);
  h.state.choiceKey='serial:different-printer';
  await h.service.estimate(id,choices);
  assert.deepEqual(observed,[6,undefined,undefined]);
  await h.service.close();
});

test('the MCP resolves competing processes for an implicit nozzle, including a changed server default',async t=>{
  const root=await tempDir('slice-default-nozzle-');
  t.after(()=>rm(root,{recursive:true,force:true}));
  const h=makeHarness(root);
  t.after(()=>h.service.close());
  const {id}=await createStlProject(h.store,STL_A);
  const req={destinationId:'p1s',quality:'standard',strength:'standard',filament:spoolChoice(INVENTORY.trays[0])};
  const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
  const row=(nozzleDiameterMm,wallLoops)=>({version:1,sourceSha256:digest(STL_A),plateIndex:0,
    machine:{model:'p1s',nozzleDiameterMm},slicer:{wallLoops}});
  await h.store.update(id,o=>({...o,current:{...o.current,designPrinterKey:digest(h.state.choiceKey),
    designSlices:[row(0.4,4),row(0.6,3)]}}));
  const seen=[],estimate=h.runner.estimate;
  h.runner.estimate=input=>{seen.push(input.slicer.wallLoops);return estimate.call(h.runner,input);};
  const original=h.runner.session.getTool;
  let diameter='0.4';
  h.runner.session.getTool=name=>{
    const tool=original(name);
    tool.inputSchema.properties.nozzle_diameter={type:'string',default:diameter};
    return tool;
  };
  await h.service.estimate(id,req);
  assert.equal(seen.at(-1),4);
  diameter='0.6';
  await h.service.estimate(id,req);
  assert.equal(seen.at(-1),3);
  diameter='invalid';
  await h.service.estimate(id,req);
  assert.equal(seen.at(-1),undefined);
  // A server default never claims that an unrelated nozzle is installed.
  diameter='0.8';
  await h.store.update(id,o=>({...o,current:{...o.current,designSlices:[row(0.6,8)]}}));
  await h.service.estimate(id,req);
  assert.equal(seen.at(-1),undefined);
});
