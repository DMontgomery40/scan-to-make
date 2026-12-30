import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdir, rm, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {zipSync} from '../../printer-handoff/node_modules/fflate/esm/index.mjs';
import {HandoffBundleStore, InMemoryElicitationRelay} from '@scan-to-make/printer-handoff';
import {ObjectStore} from '../dist/objects/store.js';
import {ObjectService} from '../dist/objects/service.js';
import {proposingRunner} from './support/mcp-filaments.mjs';
import {tempDir} from './support/temp.mjs';

const STL_A = Buffer.from('solid a\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 2 0 0\nvertex 0 2 0\nendloop\nendfacet\nendsolid a\n' + ' '.repeat(40));
const THREE_MF = Buffer.from(zipSync({
  '[Content_Types].xml': Buffer.from('<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/></Types>'),
  '3D/3dmodel.model': Buffer.from('<?xml version="1.0" encoding="UTF-8"?><model unit="millimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"><resources><object id="1" type="model"><mesh><vertices><vertex x="0" y="0" z="0"/><vertex x="10" y="0" z="0"/><vertex x="0" y="10" z="0"/><vertex x="0" y="0" z="10"/></vertices><triangles><triangle v1="0" v2="1" v3="2"/><triangle v1="0" v2="1" v3="3"/><triangle v1="0" v2="2" v3="3"/><triangle v1="1" v2="2" v3="3"/></triangles></mesh></object></resources><build><item objectid="1"/></build></model>'),
}));
const PNG_1X1 = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
).toString('base64');

const INVENTORY = {
  current_slot: 0,
  trays: [
    {slot: 0, loaded: true, tray_color: '77EDD7FF', tray_type: 'PETG', tray_info_idx: 'GFG01', spool_name: 'Bambu PETG Translucent Teal', label: 'A1', resolved_profile_path: '/profiles/petg-teal.json'},
    {slot: 1, loaded: true, tray_color: '56B7E6FF', tray_type: 'TPU', tray_info_idx: 'GFU01', spool_name: 'Bambu TPU 90A Blue', label: 'A2', resolved_profile_path: '/profiles/tpu-90a.json'},
  ],
};

const until = async (check, timeoutMs = 2000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const v = await check();
    if (v) return v;
    await new Promise(r => setTimeout(r, 10));
  }
  throw new Error('timed out waiting for condition');
};

function makeHarness(root, opts = {}) {
  const store = new ObjectStore(join(root, 'objects'));
  const bundles = new HandoffBundleStore(join(root, 'bundles'));
  const relay = new InMemoryElicitationRelay({timeoutMs: 5000});
  const counts = {slice: 0, print: 0, aborted: 0};
  const handoff = {backend: 'bambu-printer-mcp', process: {command: process.execPath, args: []}};
  let releaseSlice;
  let sliceStarted;
  const sliceGate = opts.holdSlice ? new Promise(r => { releaseSlice = r; }) : undefined;
  const startedPromise = new Promise(r => { sliceStarted = r; });

  const runner = proposingRunner({
    backend: 'bambu-printer-mcp',
    filaments: async () => opts.ambiguous
      ? {current_slot: 0, trays: [{slot: 0, loaded: true, tray_color: 'FF0000FF', tray_type: 'PLA', tray_info_idx: 'GFA00', spool_name: 'Red PLA', label: 'A1', resolved_profile_path: '/profiles/red.json'}]}
      : INVENTORY,
    modelPlates: async () => ({
      plates: [{
        index: 0,
        name: 'Plate 1',
        objects: ['Shell'],
        sliced: false,
        filaments: opts.multipart ? [{index: 1, colour: '#77EDD7', material: 'PETG'}, {index: 2, colour: '#56B7E6', material: 'TPU'}] : [],
      }],
    }),
    estimate: async args => {
      counts.slice++;
      sliceStarted?.();
      if (sliceGate) {
        await new Promise((resolve, reject) => {
          const onAbort = () => { counts.aborted++; reject(Object.assign(new Error('aborted'), {name: 'AbortError'})); };
          if (args.signal?.aborted) { onAbort(); return; }
          args.signal?.addEventListener('abort', onAbort, {once: true});
          sliceGate.then(() => { args.signal?.removeEventListener('abort', onAbort); resolve(); });
        });
      }
      const bytes = Buffer.from(`sliced-${counts.slice}-${JSON.stringify(args.selection ?? {})}`);
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      return {
        estimate: {seconds: 1200, grams: 42},
        settings: {layerHeightMm: 0.2, infillPercent: 15, wallLoops: 2, layers: 100},
        sliced: {bytes, extension: '.3mf', sha256},
        preview: {
          sha256,
          views: [
            {name: 'top', label: 'Top', png: PNG_1X1, width: 1, height: 1},
            {name: 'bed_side', label: 'Side', png: PNG_1X1, width: 1, height: 1},
          ],
        },
      };
    },
    print: async () => { counts.print++; throw new Error('must never auto-dispatch'); },
  });

  if (opts.mixedFeeds) {
    const propose = runner.proposeFilaments.bind(runner);
    runner.proposeFilaments = async input => {
      const p = await propose(input);
      return {...p, mixedFeeds: true, trays: p.trays.map(tray =>
        tray.slot === 1 ? {...tray, feed:'external'} : tray)};
    };
  }

  const catalog = {
    defaultDestinationId: opts.noPrinter ? undefined : 'h3c',
    destinations: opts.noPrinter ? [] : [{id: 'h3c', name: 'H3C', backend: 'bambu-printer-mcp', state: 'ready'}],
    canonical: id => id,
    resolve: () => handoff,
  };
  const destinations = new Map(opts.noPrinter ? [] : [['h3c', {runner, store: bundles, relay, selection: {model: 'h3c'}}]]);
  const service = new ObjectService({
    store,
    handoff,
    printerCatalog: catalog,
    printers: {
      capabilities: () => ({quality: true, strength: true, copies: true, layerPauses: true, filaments: 'ams', multiColour: true, customFilaments: true, missing: []}),
      state: () => 'ready',
    },
    print: {services: destinations.get('h3c'), destinations},
    stlInfo: async () => ({sizeMm: [40, 40, 20], triangles: 12}),
    title: async () => 'Prewarm Shell',
    runTouchup: opts.runTouchup,
  });
  return {service, store, counts, startedPromise, releaseSlice: () => releaseSlice?.()};
}

for (const mixedFeeds of [false, true]) test(
  `multi-material Ready warms the exact preview and the sheet joins in flight (mixedFeeds=${mixedFeeds})`, async t => {
  const root = await tempDir('ready-prewarm-join-');
  t.after(() => rm(root, {recursive: true, force: true, maxRetries: 10, retryDelay: 20}));

  let passNum = 0;
  const h = makeHarness(root, {
    multipart: true,
    mixedFeeds,
    holdSlice: true,
    runTouchup: async input => {
      passNum++;
      const passDir = join(input.root, `pass-${passNum}`);
      await mkdir(join(passDir, 'out'), {recursive: true});
      const stl = join(passDir, 'out', 'touched.stl');
      const mf = join(passDir, 'out', 'touched.3mf');
      await writeFile(stl, STL_A);
      await writeFile(mf, THREE_MF);
      return {
        status: 'done',
        summary: 'Multi-material shell ready',
        engine: 'code',
        model: stl,
        parts: mf,
        partColours: [{name: 'Shell', colour: '#77EDD7', material: 'PETG Translucent'}, {name: 'Pad', colour: '#56B7E6', material: 'TPU 90A'}],
        processIntent: {goals: ['clear-through'], clear_slots:[1]},
        renders: [],
        checkpoints: [],
        stats: {seconds: 5, toolCalls: 2},
        passDir,
      };
    },
  });
  t.after(() => h.service.close());

  const created = await h.service.create('Make a clear-through shell with TPU pads', 'fit', undefined, undefined, 'h3c');
  await h.service.start(created.id);
  const ready = await h.service.settled(created.id);
  assert.equal(ready.state, 'ready');

  // Background prewarm automatically starts slicing the exact live-spool recipe.
  await until(() => h.counts.slice > 0);
  assert.equal(h.counts.slice, 1);
  assert.equal(h.counts.print, 0, 'never auto-dispatches');

  // User opens PrintSheet while prewarm is still running: colourMapping -> cachedEstimate sees "running", estimate joins!
  const mapping = await h.service.colourMapping(created.id);
  const chosenTrays = mapping.filaments.map(f => mapping.trays.find(tr => tr.slot === f.slot));
  assert.equal(!!mapping.mixedFeeds, mixedFeeds);
  assert.deepEqual(chosenTrays.map(t => t.feed), mixedFeeds ? ['ams', 'external'] : ['ams', 'ams']);
  const req = {destinationId: 'h3c', copies: 1, filaments: chosenTrays, filamentsModelVersion: mapping.modelVersion, clientId: 'mac-sheet'};

  const mid = await h.service.cachedEstimate(created.id, req);
  assert.equal(mid.status, 'running', 'PrintSheet sees in-flight background prewarm');

  const joining = h.service.estimate(created.id, req);
  h.releaseSlice();
  const est = await joining;
  assert.ok(est.sliceSha256);
  assert.equal(h.counts.slice, 1, 'PrintSheet joined the exact same slice with 0 duplicate slicer runs');

  // Reopen / cachedEstimate immediately hits the persisted verified receipt.
  const hit = await h.service.cachedEstimate(created.id, req);
  assert.equal(hit.status, 'hit');
  assert.equal(hit.estimate.sliceSha256, est.sliceSha256);
  assert.equal(h.counts.slice, 1);
});

test('no prewarm when spools are guessed/ambiguous, or plain single-material has no intent, or on startup reopen', async t => {
  const root = await tempDir('ready-prewarm-skip-');
  t.after(() => rm(root, {recursive: true, force: true, maxRetries: 10, retryDelay: 20}));

  // 1. Ambiguous / guessed spools -> 0 prewarm slices.
  const h1 = makeHarness(join(root, 'ambig'), {
    multipart: true,
    ambiguous: true,
    runTouchup: async input => {
      const passDir = join(input.root, 'pass-1');
      await mkdir(join(passDir, 'out'), {recursive: true});
      const stl = join(passDir, 'out', 'touched.stl');
      const mf = join(passDir, 'out', 'touched.3mf');
      await writeFile(stl, STL_A);
      await writeFile(mf, THREE_MF);
      return {status: 'done', summary: 'Done', engine: 'code', model: stl, parts: mf, renders: [], checkpoints: [], stats: {seconds: 2, toolCalls: 1}, passDir};
    },
  });
  t.after(() => h1.service.close());
  const p1 = await h1.service.create('Two-color box', 'fit', undefined, undefined, 'h3c');
  await h1.service.start(p1.id);
  await h1.service.settled(p1.id);
  await new Promise(r => setTimeout(r, 80));
  assert.equal(h1.counts.slice, 0, 'never guesses spools for prewarm');

  // 2. Single-material with NO material/process/defaults intent -> 0 prewarm slices.
  const h2 = makeHarness(join(root, 'nointent'), {
    multipart: false,
    runTouchup: async input => {
      const passDir = join(input.root, 'pass-1');
      await mkdir(join(passDir, 'out'), {recursive: true});
      const stl = join(passDir, 'out', 'touched.stl');
      await writeFile(stl, STL_A);
      return {status: 'done', summary: 'Plain clip', engine: 'code', model: stl, renders: [], checkpoints: [], stats: {seconds: 2, toolCalls: 1}, passDir};
    },
  });
  t.after(() => h2.service.close());
  const p2 = await h2.service.create('Plain clip', 'fit', undefined, undefined, 'h3c');
  await h2.service.start(p2.id);
  await h2.service.settled(p2.id);
  await new Promise(r => setTimeout(r, 80));
  assert.equal(h2.counts.slice, 0, 'no prewarm cost when project has no material or print intent');

  // 3. Startup resume() on an already-ready project triggers 0 prewarm slices (no startup herd).
  await h2.service.resume();
  await new Promise(r => setTimeout(r, 50));
  assert.equal(h2.counts.slice, 0, 'no startup herd on resume()');
});

test('in-flight ready prewarm is cancelled cleanly when a new revision starts', async t => {
  const root = await tempDir('ready-prewarm-cancel-');
  t.after(() => rm(root, {recursive: true, force: true, maxRetries: 10, retryDelay: 20}));

  let passNum = 0;
  const h = makeHarness(root, {
    multipart: true,
    holdSlice: true,
    runTouchup: async input => {
      passNum++;
      const passDir = join(input.root, `pass-${passNum}`);
      await mkdir(join(passDir, 'out'), {recursive: true});
      const stl = join(passDir, 'out', 'touched.stl');
      const mf = join(passDir, 'out', 'touched.3mf');
      await writeFile(stl, STL_A);
      await writeFile(mf, THREE_MF);
      return {
        status: 'done',
        summary: `Revision ${passNum}`,
        engine: 'code',
        model: stl,
        parts: mf,
        partColours: [{name: 'Shell', colour: '#77EDD7', material: 'PETG Translucent'}, {name: 'Pad', colour: '#56B7E6', material: 'TPU 90A'}],
        renders: [],
        checkpoints: [],
        stats: {seconds: 3, toolCalls: 1},
        passDir,
      };
    },
  });
  t.after(() => h.service.close());

  const created = await h.service.create('Make a shell', 'fit', undefined, undefined, 'h3c');
  await h.service.start(created.id);
  await h.service.settled(created.id);
  await h.startedPromise;
  assert.equal(h.counts.slice, 1);

  // Starting a revision cancels the obsolete v1 prewarm immediately.
  await h.service.correct(created.id, 'Make the walls thicker');
  await until(() => h.counts.aborted >= 1);
  assert.equal(h.counts.aborted, 1, 'obsolete prewarm aborted when revision started');
  h.releaseSlice();
  await h.service.settled(created.id);
});

test('background-warmed slice is never accepted as shown by print until a visible sheet observes it, then prints with zero extra slices', async t => {
  const root = await tempDir('ready-prewarm-shown-');
  t.after(() => rm(root, {recursive: true, force: true, maxRetries: 10, retryDelay: 20}));

  const h = makeHarness(root, {
    multipart: true,
    runTouchup: async input => {
      const passDir = join(input.root, 'pass-1');
      await mkdir(join(passDir, 'out'), {recursive: true});
      const stl = join(passDir, 'out', 'touched.stl');
      const mf = join(passDir, 'out', 'touched.3mf');
      await writeFile(stl, STL_A);
      await writeFile(mf, THREE_MF);
      return {
        status: 'done',
        summary: 'Multi-material shell ready',
        engine: 'code',
        model: stl,
        parts: mf,
        partColours: [{name: 'Shell', colour: '#77EDD7', material: 'PETG Translucent'}, {name: 'Pad', colour: '#56B7E6', material: 'TPU 90A'}],
        renders: [],
        checkpoints: [],
        stats: {seconds: 3, toolCalls: 1},
        passDir,
      };
    },
  });
  t.after(() => h.service.close());

  const created = await h.service.create('Make a clear shell', 'fit', undefined, undefined, 'h3c');
  await h.service.start(created.id);
  await h.service.settled(created.id);
  await h.startedPromise;

  // Wait for the background warm slice to finish writing into slices/warm (never slices/shown).
  const {readdir} = await import('node:fs/promises');
  const warmDir = join(root, 'objects', created.id, 'slices', 'warm');
  const shownDir = join(root, 'objects', created.id, 'slices', 'shown');
  const warmedName = await until(async () => {
    const names = await readdir(warmDir).catch(() => []);
    return names.find(name => name.endsWith('.json'));
  });
  const warmedSha = warmedName.slice(0, 64);
  assert.deepEqual(await readdir(shownDir).catch(() => []), [], 'background warm never writes into slices/shown');

  // Background alone must NOT record a user resume selection.
  const mappingBefore = await h.service.colourMapping(created.id);
  assert.equal(mappingBefore.resume, undefined, 'unobserved background warm does not record preview selection');
  const chosenTrays = mappingBefore.filaments.map(f => mappingBefore.trays.find(tr => tr.slot === f.slot));
  const req = {destinationId: 'h3c', copies: 1, filaments: chosenTrays, filamentsModelVersion: mappingBefore.modelVersion};

  // Printing the warmed sha directly BEFORE a visible sheet observes it MUST be refused.
  await assert.rejects(
    h.service.print(created.id, {...req, sliceSha256: warmedSha}),
    /Open Print to see what will print/,
    'background-warmed slice is refused by print until observed on a visible sheet',
  );
  assert.equal(h.counts.print, 0);

  // Opening Print via cachedEstimate hits the warmed file (0 extra slices) and promotes it to slices/shown.
  const hit = await h.service.cachedEstimate(created.id, {...req, clientId: 'mac-sheet'});
  assert.equal(hit.status, 'hit');
  assert.equal(hit.estimate.sliceSha256, warmedSha);
  assert.equal(h.counts.slice, 1, 'visible cachedEstimate reused background-warmed slice with 0 extra slices');
  assert.ok((await readdir(shownDir)).some(name => name.startsWith(warmedSha)), 'visible cachedEstimate promoted warm slice into slices/shown');

  // After being observed on a visible sheet, the preview selection is recorded.
  const mappingAfter = await h.service.colourMapping(created.id);
  assert.ok(mappingAfter.resume, 'visible sheet observation records preview selection');
});

test('user estimate with different choices cancels an in-flight obsolete background prewarm', async t => {
  const root = await tempDir('ready-prewarm-override-');
  t.after(() => rm(root, {recursive: true, force: true, maxRetries: 10, retryDelay: 20}));

  const h = makeHarness(root, {
    multipart: true,
    holdSlice: true,
    runTouchup: async input => {
      const passDir = join(input.root, 'pass-1');
      await mkdir(join(passDir, 'out'), {recursive: true});
      const stl = join(passDir, 'out', 'touched.stl');
      const mf = join(passDir, 'out', 'touched.3mf');
      await writeFile(stl, STL_A);
      await writeFile(mf, THREE_MF);
      return {
        status: 'done',
        summary: 'Multi-material shell ready',
        engine: 'code',
        model: stl,
        parts: mf,
        partColours: [{name: 'Shell', colour: '#77EDD7', material: 'PETG Translucent'}, {name: 'Pad', colour: '#56B7E6', material: 'TPU 90A'}],
        renders: [],
        checkpoints: [],
        stats: {seconds: 3, toolCalls: 1},
        passDir,
      };
    },
  });
  t.after(() => h.service.close());

  const created = await h.service.create('Make a shell', 'fit', undefined, undefined, 'h3c');
  await h.service.start(created.id);
  await h.service.settled(created.id);
  await h.startedPromise;
  assert.equal(h.counts.slice, 1);

  const mapping = await h.service.colourMapping(created.id);
  const chosenTrays = mapping.filaments.map(f => mapping.trays.find(tr => tr.slot === f.slot));
  // User requests fine quality (different recipe from standard background prewarm).
  const userReq = h.service.estimate(created.id, {
    destinationId: 'h3c',
    quality: 'fine',
    filaments: chosenTrays,
    filamentsModelVersion: mapping.modelVersion,
    clientId: 'mac-sheet',
  });
  await until(() => h.counts.aborted >= 1);
  assert.equal(h.counts.aborted, 1, 'obsolete background prewarm aborted when user requested different settings');
  h.releaseSlice();
  const est = await userReq;
  assert.equal(est.quality, 'fine');
});

test('prewarm waits for parts meshing and bails with zero extra modelPlates or slices if the model file is replaced mid-read', async t => {
  const root = await tempDir('ready-prewarm-swap-');
  t.after(() => rm(root, {recursive: true, force: true, maxRetries: 10, retryDelay: 20}));

  const store = new ObjectStore(join(root, 'objects'));
  const bundles = new HandoffBundleStore(join(root, 'bundles'));
  const relay = new InMemoryElicitationRelay({timeoutMs: 5000});
  const handoff = {backend: 'bambu-printer-mcp', process: {command: process.execPath, args: []}};
  let listings = 0;
  let slices = 0;
  let releaseParts;
  let partsStarted;
  const partsGate = new Promise(r => { releaseParts = r; });
  const partsEntered = new Promise(r => { partsStarted = r; });
  let swap = true;

  const runner = proposingRunner({
    backend: 'bambu-printer-mcp',
    filaments: async () => INVENTORY,
    modelParts: async ({outputDir}) => {
      partsStarted();
      await partsGate;
      const stlPath = join(outputDir, 'Shell.stl');
      await writeFile(stlPath, STL_A);
      return {
        skipped: [],
        parts: [
          {id: '1/1', name: 'Shell', filament: 1, colour: '#77EDD7', stlPath},
          {id: '2/1', name: 'Pad', filament: 2, colour: '#56B7E6', stlPath},
        ],
      };
    },
    modelPlates: async ({modelPath}) => {
      listings++;
      if (swap) {
        swap = false;
        // Overwrite the exact same relative path while MCP is reading it.
        await writeFile(modelPath, Buffer.from('replaced-model-bytes-same-path'));
      }
      return {
        plates: [{
          index: 0,
          name: 'Plate 1',
          objects: ['Shell', 'Pad'],
          sliced: false,
          filaments: [{index: 1, name: 'Shell', colour: '#77EDD7', material: 'PETG'}, {index: 2, name: 'Pad', colour: '#56B7E6', material: 'TPU'}],
          parts: [{name: 'Shell', filament: 1, object: 1}, {name: 'Pad', filament: 2, object: 2}],
        }],
      };
    },
    estimate: async () => {
      slices++;
      const bytes = Buffer.from('unexpected-slice');
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      return {estimate: {seconds: 60, grams: 1}, settings: {}, sliced: {bytes, extension: '.3mf', sha256}};
    },
  });

  const catalog = {
    defaultDestinationId: 'h3c',
    destinations: [{id: 'h3c', name: 'H3C', backend: 'bambu-printer-mcp', state: 'ready'}],
    canonical: id => id,
    resolve: () => handoff,
  };
  const destinations = new Map([['h3c', {runner, store: bundles, relay, selection: {model: 'h3c'}}]]);
  const service = new ObjectService({
    store,
    handoff,
    printerCatalog: catalog,
    printers: {
      capabilities: () => ({quality: true, strength: true, copies: true, layerPauses: true, filaments: 'ams', multiColour: true, customFilaments: true, missing: []}),
      state: () => 'ready',
    },
    print: {services: destinations.get('h3c'), destinations},
    stlInfo: async () => ({sizeMm: [40, 40, 20], triangles: 12}),
    title: async () => 'Swap Race Shell',
    runTouchup: async input => {
      const passDir = join(input.root, 'pass-1');
      await mkdir(join(passDir, 'out'), {recursive: true});
      const stl = join(passDir, 'out', 'touched.stl');
      const mf = join(passDir, 'out', 'touched.3mf');
      await writeFile(stl, STL_A);
      await writeFile(mf, THREE_MF);
      return {
        status: 'done',
        summary: 'Ready',
        engine: 'code',
        model: stl,
        parts: mf,
        partColours: [{name: 'Shell', colour: '#77EDD7', material: 'PETG'}, {name: 'Pad', colour: '#56B7E6', material: 'TPU'}],
        renders: [],
        checkpoints: [],
        stats: {seconds: 2, toolCalls: 1},
        passDir,
      };
    },
  });
  t.after(() => service.close());

  const created = await service.create('Make a shell', 'fit', undefined, undefined, 'h3c');
  await service.start(created.id);
  await service.settled(created.id);

  // While parts meshing is blocked, prewarm must NOT race ahead and call modelPlates.
  await partsEntered;
  await new Promise(r => setTimeout(r, 40));
  assert.equal(listings, 0, 'prewarm waits for pass parts job before reading modelPlates');

  releaseParts();
  await service.partsMeshed();
  await new Promise(r => setTimeout(r, 60));

  assert.equal(listings, 1, 'only the single parts modelPlates call ran; prewarm did not re-read replaced file');
  assert.equal(slices, 0, 'prewarm never slices a model whose bytes changed on disk at the same relative path');
});

test('an explicit manual loading step still prevents warming when the printer accepts mixed feeds', async t => {
  const root = await tempDir('ready-prewarm-manual-hw-');
  t.after(() => rm(root, {recursive: true, force: true, maxRetries: 10, retryDelay: 20}));

  // 1. Hardware mismatch: external manual-feed spool only -> prewarm skips cleanly.
  const store1 = new ObjectStore(join(root, 'hw', 'objects'));
  const bundles1 = new HandoffBundleStore(join(root, 'hw', 'bundles'));
  const relay1 = new InMemoryElicitationRelay({timeoutMs: 5000});
  const handoff = {backend: 'bambu-printer-mcp', process: {command: process.execPath, args: []}};
  let hwSlices = 0;
  const hwRunner = proposingRunner({
    backend: 'bambu-printer-mcp',
    filaments: async () => ({
      current_slot: 0,
      trays: [
        {slot: 0, loaded: true, tray_color: '77EDD7FF', tray_type: 'PETG', tray_info_idx: 'GFG01', spool_name: 'PETG', label: 'A1', resolved_profile_path: '/p/petg.json'},
        {slot: 254, loaded: true, feed: 'external', tray_color: '56B7E6FF', tray_type: 'TPU', tray_info_idx: 'GFU01', spool_name: 'TPU 90A', label: 'External', resolved_profile_path: '/p/tpu.json', manual_feed_note: 'Load TPU 90A on external spool'},
      ],
    }),
    modelPlates: async () => ({
      plates: [{index: 0, name: 'Plate 1', objects: ['Shell'], sliced: false, filaments: [{index: 1, colour: '#77EDD7', material: 'PETG'}, {index: 2, colour: '#56B7E6', material: 'TPU'}]}],
    }),
    estimate: async () => { hwSlices++; throw new Error('must not prewarm a manual feed'); },
  });
  const propose = hwRunner.proposeFilaments.bind(hwRunner);
  hwRunner.proposeFilaments = async input => {
    const p = await propose(input);
    return {...p, mixedFeeds: true, trays: p.trays.map(tray =>
      tray.slot === 254 ? {...tray, manualFeedNote: 'Load on the external spool'} : tray)};
  };
  const catalog = {
    defaultDestinationId: 'h3c',
    destinations: [{id: 'h3c', name: 'H3C', backend: 'bambu-printer-mcp', state: 'ready'}],
    canonical: id => id,
    resolve: () => handoff,
  };
  const dest1 = new Map([['h3c', {runner: hwRunner, store: bundles1, relay: relay1, selection: {model: 'h3c'}}]]);
  const svc1 = new ObjectService({
    store: store1,
    handoff,
    printerCatalog: catalog,
    printers: {
      capabilities: () => ({quality: true, strength: true, copies: true, layerPauses: true, filaments: 'ams', multiColour: true, customFilaments: true, missing: []}),
      state: () => 'ready',
    },
    print: {services: dest1.get('h3c'), destinations: dest1},
    stlInfo: async () => ({sizeMm: [40, 40, 20], triangles: 12}),
    title: async () => 'Manual Feed Shell',
    runTouchup: async input => {
      const passDir = join(input.root, 'pass-1');
      await mkdir(join(passDir, 'out'), {recursive: true});
      const stl = join(passDir, 'out', 'touched.stl');
      const mf = join(passDir, 'out', 'touched.3mf');
      await writeFile(stl, STL_A);
      await writeFile(mf, THREE_MF);
      return {status: 'done', summary: 'Ready', engine: 'code', model: stl, parts: mf, partColours: [{name: 'Shell', colour: '#77EDD7', material: 'PETG'}, {name: 'Pad', colour: '#56B7E6', material: 'TPU'}], renders: [], checkpoints: [], stats: {seconds: 2, toolCalls: 1}, passDir};
    },
  });
  t.after(() => svc1.close());
  const p1 = await svc1.create('Shell with external TPU', 'fit', undefined, undefined, 'h3c');
  await svc1.start(p1.id);
  await svc1.settled(p1.id);
  await new Promise(r => setTimeout(r, 80));
  const mapping = await svc1.colourMapping(p1.id);
  assert.equal(mapping.mixedFeeds, true);
  assert.ok(mapping.trays.some(t => t.manualFeedNote));
  assert.equal(hwSlices, 0, 'a manual load has to be confirmed in the sheet');
});
