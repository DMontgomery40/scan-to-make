import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdir, readFile, symlink, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {deflateRawSync} from 'node:zlib';
import {
  DESIGN_SLICES_PARENT_FILE,
  designSliceKey,
  designSlicesPath,
  parseDesignSlices,
  readDesignSlicesForFile,
  resolveDesignSliceReceiptChain,
} from '../dist/touchup/design-slices.js';
import {prepareTouchupPass} from '../dist/touchup/inputs.js';
import {runTouchupWorker} from '../dist/touchup/runner.js';
import {runTouchup} from '../dist/touchup/touchup.js';
import {tempDir} from './support/temp.mjs';

const fixtures = fileURLToPath(new URL('./fixtures/touchup/', import.meta.url));

function binaryStl(scale = 1) {
  const buf = Buffer.alloc(84 + 50);
  buf.writeUInt32LE(1, 80);
  buf.writeFloatLE(0, 84 + 12);
  buf.writeFloatLE(0, 84 + 16);
  buf.writeFloatLE(0, 84 + 20);
  buf.writeFloatLE(10 * scale, 84 + 24);
  buf.writeFloatLE(0, 84 + 28);
  buf.writeFloatLE(0, 84 + 32);
  buf.writeFloatLE(0, 84 + 36);
  buf.writeFloatLE(10 * scale, 84 + 40);
  buf.writeFloatLE(0, 84 + 44);
  return buf;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) {
    c ^= b;
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}

function minimalZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, data] of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const raw = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
    const comp = deflateRawSync(raw);
    const crc = crc32(raw);
    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(comp.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(local, 30);
    locals.push(local, comp);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(comp.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);
    centrals.push(central);
    offset += local.length + comp.length;
  }
  const centralBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBuf, eocd]);
}

function minimal3mf() {
  const modelXml = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<model unit="millimeter" xml:lang="en-US" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">',
    '  <resources><object id="1" type="model"><mesh>',
    '    <vertices><vertex x="0" y="0" z="0"/><vertex x="10" y="0" z="0"/><vertex x="0" y="10" z="0"/><vertex x="0" y="0" z="10"/></vertices>',
    '    <triangles><triangle v1="0" v2="1" v3="2"/><triangle v1="0" v2="1" v3="3"/><triangle v1="1" v2="2" v3="3"/><triangle v1="2" v2="0" v3="3"/></triangles>',
    '  </mesh></object></resources>',
    '  <build><item objectid="1"/></build>',
    '</model>',
  ].join('\n');
  const rels = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">',
    '  <Relationship Target="/3D/3dmodel.model" Id="rel0" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/>',
    '</Relationships>',
  ].join('\n');
  const contentTypes = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">',
    '  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>',
    '  <Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/>',
    '</Types>',
  ].join('\n');
  return minimalZip([
    ['[Content_Types].xml', contentTypes],
    ['_rels/.rels', rels],
    ['3D/3dmodel.model', modelXml],
  ]);
}

const sha256Hex = buf => createHash('sha256').update(buf).digest('hex');

async function writeCadRun(cadDir, folder, {stlBytes, threeMfBytes, final = true}) {
  const dir = join(cadDir, folder);
  await mkdir(dir, {recursive: true});
  const stl = join(dir, 'part.stl');
  const script = join(dir, 'design.py');
  const parameters = join(dir, 'parameters.json');
  await writeFile(stl, stlBytes);
  await writeFile(script, 'def build(p): pass\n');
  await writeFile(parameters, '{}');
  let three_mf;
  if (threeMfBytes) {
    three_mf = join(dir, 'part.3mf');
    await writeFile(three_mf, threeMfBytes);
  }
  await writeFile(join(dir, 'cad-result.json'), JSON.stringify({
    status: 'completed',
    valid: true,
    final,
    completed_at: '2026-12-29T00:00:00Z',
    stl,
    script,
    parameters,
    ...(three_mf ? {three_mf} : {}),
  }));
  return {stl, three_mf};
}

function scopedCodeInv(pass, answer, envOverride, stopReason) {
  const stockPath = join(pass.dir, 'pass-stock.json');
  return {
    command: process.execPath,
    args: [],
    env: {PATH: process.env.PATH},
    cwd: pass.dir,
    engine: 'code',
    mcpConfigPath: join(pass.dir, 'mcp.json'),
    mcpConfig: {
      mcpServers: {
        printer: {
          command: 'node',
          args: [],
          env: envOverride ?? {COUNTERPART_DESIGN_PASS: 'code', COUNTERPART_PASS_STOCK: stockPath},
        },
      },
    },
    worker: async () => ({
      toolCalls: 2,
      stderrTail: '',
      exitCode: 0,
      seconds: 1,
      publicText: t => t,
      ...(stopReason ? {stopReason} : {}),
      resultEvent: {
        type: 'result',
        is_error: false,
        structured_output: answer,
      },
    }),
  };
}

const mockCodeClient = () => ({
  connect: async () => undefined,
  close: async () => undefined,
  hasTool: name => name === 'cad_status' || name === 'cad_run',
  getTool: () => ({inputSchema: {}, outputSchema: {properties: {three_mf: {}, three_mf_project: {}}}}),
  callTool: async () => ({content: [{type: 'text', text: JSON.stringify({ready: true})}]}),
});

test('parseDesignSlices keeps latest per plate, retains empty slicer:{} as reset, validates machine, and rejects invalid/extra keys', () => {
  const hashA = 'a'.repeat(64);
  const hashB = 'b'.repeat(64);
  const ndjson = [
    // Non-matching model hash ignored
    JSON.stringify({version: 1, sourceSha256: hashB, plateIndex: 0, slicer: {wallLoops: 6}}),
    // Earlier experiment on plate 0 for P1S (later replaced by case-equivalent p1s)
    JSON.stringify({version: 1, sourceSha256: hashA, plateIndex: 0, slicer: {wallLoops: 2, strength: 'strong'}, machine: {model: 'P1S', nozzleDiameterMm: 0.4}}),
    // Latest on plate 0 replaces earlier completely and records machine
    JSON.stringify({version: 1, sourceSha256: hashA.toUpperCase(), slicer: {wallLoops: 4, layerHeightMm: 0.2, enableSupport: false}, machine: {model: 'p1s', nozzleDiameterMm: 0.4}}),
    // Plate 1 set then cleared by empty slicer:{} (kept as empty {} to signal explicit reset!)
    JSON.stringify({version: 1, sourceSha256: hashA, plateIndex: 1, slicer: {wallLoops: 5}}),
    JSON.stringify({version: 1, sourceSha256: hashA, plateIndex: 1, slicer: {}, machine: {}}),
    // Plate 2 valid with processIntent and partial machine
    JSON.stringify({version: 1, sourceSha256: hashA, plateIndex: 2, slicer: {sparseInfillDensity: '25%', quality: 'fine', supportType: 'tree(auto)', processIntent: {goals: ['shell-strength'], direction_deg: 45}}, machine: {model: 'Bambu Lab A1'}}),
    // Malformed / wrong version / forbidden keys / invalid machine harmlessly skipped
    '{not json',
    JSON.stringify({version: 2, sourceSha256: hashA, plateIndex: 0, slicer: {wallLoops: 1}}),
    JSON.stringify({version: 1, sourceSha256: hashA, plateIndex: 0, slicer: {wallLoops: 1, profile: '/etc/passwd'}}),
    JSON.stringify({version: 1, sourceSha256: hashA, plateIndex: 0, extraTop: true, slicer: {wallLoops: 1}}),
    JSON.stringify({version: 1, sourceSha256: hashA, plateIndex: 0, slicer: {wallLoops: 0}}),
    JSON.stringify({version: 1, sourceSha256: hashA, plateIndex: 0, slicer: {wallLoops: 1}, machine: {serial: '01P00A123456'}}),
    JSON.stringify({version: 1, sourceSha256: hashA, plateIndex: 0, slicer: {wallLoops: 1}, machine: {nozzleDiameterMm: 9.9}}),
    JSON.stringify({version: 1, sourceSha256: hashA, plateIndex: 0, slicer: {wallLoops: 1}, machine: {model: 'bad/path'}}),
  ].join('\n');

  const parsed = parseDesignSlices(ndjson, hashA);
  assert.deepEqual(parsed, [
    {sourceSha256: hashA, plateIndex: 0, slicer: {wallLoops: 4, layerHeightMm: 0.2, enableSupport: false}, machine: {model: 'p1s', nozzleDiameterMm: 0.4}},
    {sourceSha256: hashA, plateIndex: 1, slicer: {}},
    {sourceSha256: hashA, plateIndex: 2, slicer: {sparseInfillDensity: '25%', quality: 'fine', supportType: 'tree(auto)', processIntent: {goals: ['shell-strength'], direction_deg: 45}}, machine: {model: 'Bambu Lab A1'}},
  ]);

  // No matching record returns undefined (distinct from explicit empty slicer:{})
  assert.equal(parseDesignSlices(ndjson, 'c'.repeat(64)), undefined);
});

test('newest rows always win past line limit and 1 MiB byte tail window', async () => {
  const dir = await tempDir('design-slices-tail-');
  const stlPath = join(dir, 'model.stl');
  const stlBytes = binaryStl(5);
  await writeFile(stlPath, stlBytes);
  const hash = sha256Hex(stlBytes);

  // Over 4,096 lines: old wallLoops:2 at start must NEVER beat wallLoops:6 at end
  const manyLines = [
    JSON.stringify({version: 1, sourceSha256: hash, plateIndex: 0, slicer: {wallLoops: 2}}),
    ...Array.from({length: 4200}, () => JSON.stringify({version: 1, sourceSha256: '0'.repeat(64), plateIndex: 0, slicer: {wallLoops: 1}})),
    JSON.stringify({version: 1, sourceSha256: hash, plateIndex: 0, slicer: {wallLoops: 6}}),
  ].join('\n');
  assert.deepEqual(parseDesignSlices(manyLines, hash), [
    {sourceSha256: hash, plateIndex: 0, slicer: {wallLoops: 6}},
  ]);

  // Over 1 MiB file: tail window still picks up the latest line without letting old rows win
  const hugePath = join(dir, 'huge.ndjson');
  const fillerLine = JSON.stringify({version: 1, sourceSha256: '0'.repeat(64), plateIndex: 0, slicer: {wallLoops: 1}}) + '\n';
  const count = Math.ceil((1024 * 1024 + 4096) / fillerLine.length);
  const oldHead = JSON.stringify({version: 1, sourceSha256: hash, plateIndex: 0, slicer: {wallLoops: 2}}) + '\n';
  const latestTail = JSON.stringify({version: 1, sourceSha256: hash, plateIndex: 0, slicer: {wallLoops: 7}}) + '\n';
  await writeFile(hugePath, oldHead + fillerLine.repeat(count) + latestTail);
  assert.deepEqual(await readDesignSlicesForFile(hugePath, stlPath), [
    {sourceSha256: hash, plateIndex: 0, slicer: {wallLoops: 7}},
  ]);
});

test('readDesignSlicesForFile handles absence, symlinks, and directories harmlessly', async () => {
  const dir = await tempDir('design-slices-bounds-');
  const stlPath = join(dir, 'model.stl');
  const stlBytes = binaryStl();
  await writeFile(stlPath, stlBytes);

  assert.equal(await readDesignSlicesForFile(join(dir, 'missing.ndjson'), stlPath), undefined);

  const realReceipt = join(dir, 'real.ndjson');
  await writeFile(realReceipt, JSON.stringify({version: 1, sourceSha256: sha256Hex(stlBytes), plateIndex: 0, slicer: {wallLoops: 4}}) + '\n');
  const linkPath = join(dir, 'link.ndjson');
  await symlink(realReceipt, linkPath);
  assert.equal(await readDesignSlicesForFile(linkPath, stlPath), undefined, 'symlinks are never followed');

  const subDir = join(dir, 'as-dir.ndjson');
  await mkdir(subDir);
  assert.equal(await readDesignSlicesForFile(subDir, stlPath), undefined);
});

test('runTouchupWorker attaches matching designSlices on done AND unchanged passes (STL and 3MF), ignores model processSuggested', async () => {
  const root = await tempDir('design-slices-worker-');

  // 1. Unchanged STL follow-up that only changed slicer settings
  const unchangedPass = await prepareTouchupPass({root: join(root, 'unchanged'), objectId: 'obj', scan: [join(fixtures, 'scan.obj')], photos: [join(fixtures, 'photo.jpg')]});
  const stlBytes = binaryStl(2);
  await writeCadRun(join(unchangedPass.dir, 'cad'), 'cad-1', {stlBytes});
  await writeFile(designSlicesPath(join(unchangedPass.dir, 'pass-stock.json')), JSON.stringify({
    version: 1, sourceSha256: sha256Hex(stlBytes), plateIndex: 0, slicer: {wallLoops: 4, layerHeightMm: 0.2}, machine: {model: 'x1c', nozzleDiameterMm: 0.4},
  }) + '\n', {mode: 0o600});

  const unchangedResult = await runTouchupWorker(scopedCodeInv(unchangedPass, {
    status: 'done',
    summary: 'Increased to 4 walls.',
    processSuggested: true, // model-supplied flag must be ignored
  }), unchangedPass, {inputStlSha256: sha256Hex(stlBytes)});
  assert.equal(unchangedResult.status, 'unchanged');
  assert.equal(unchangedResult.processSuggested, undefined);
  assert.deepEqual(unchangedResult.designSlices, [
    {sourceSha256: sha256Hex(stlBytes), plateIndex: 0, slicer: {wallLoops: 4, layerHeightMm: 0.2}, machine: {model: 'x1c', nozzleDiameterMm: 0.4}},
  ]);

  // 2. Adopted multi-part 3MF case (matches result.parts, NOT result.model)
  const mfPass = await prepareTouchupPass({root: join(root, 'mf'), objectId: 'obj', scan: [join(fixtures, 'scan.obj')], photos: [join(fixtures, 'photo.jpg')]});
  const mfBytes = minimal3mf();
  await writeCadRun(join(mfPass.dir, 'cad'), 'cad-1', {stlBytes, threeMfBytes: mfBytes});
  await writeFile(designSlicesPath(join(mfPass.dir, 'pass-stock.json')), [
    JSON.stringify({version: 1, sourceSha256: sha256Hex(stlBytes), plateIndex: 0, slicer: {wallLoops: 9}}),
    JSON.stringify({version: 1, sourceSha256: sha256Hex(mfBytes), plateIndex: 0, slicer: {wallLoops: 4, sparseInfillDensity: '30%'}}),
    JSON.stringify({version: 1, sourceSha256: sha256Hex(mfBytes), plateIndex: 1, slicer: {}}),
  ].join('\n') + '\n', {mode: 0o600});

  const mfResult = await runTouchupWorker(scopedCodeInv(mfPass, {status: 'done', summary: 'Two-plate 3MF.'}), mfPass);
  assert.equal(mfResult.status, 'done');
  assert.ok(mfResult.parts);
  assert.deepEqual(mfResult.designSlices, [
    {sourceSha256: sha256Hex(mfBytes), plateIndex: 0, slicer: {wallLoops: 4, sparseInfillDensity: '30%'}},
    {sourceSha256: sha256Hex(mfBytes), plateIndex: 1, slicer: {}},
  ]);
});

test('no designSlices carryover on locate, designerCopy (archive), unscoped, capped, or failed runs', async () => {
  const root = await tempDir('design-slices-scope-');
  const stlBytes = binaryStl(3);

  for (const [label, env, locate, status, stopReason] of [
    ['locate', {COUNTERPART_DESIGN_PASS: 'locate', COUNTERPART_PASS_STOCK: ''}, true, 'done', undefined],
    ['archive', {COUNTERPART_DESIGN_PASS: 'archive', COUNTERPART_PASS_STOCK: 'placeholder'}, false, 'done', undefined],
    ['unscoped', {}, false, 'done', undefined],
    ['failed', {COUNTERPART_DESIGN_PASS: 'code', COUNTERPART_PASS_STOCK: 'placeholder'}, false, 'failed', undefined],
    ['capped', {COUNTERPART_DESIGN_PASS: 'code', COUNTERPART_PASS_STOCK: 'placeholder'}, false, 'done', 'Stopped at the 5 tool-call limit'],
  ]) {
    const pass = await prepareTouchupPass({root: join(root, label), objectId: 'obj', scan: [join(fixtures, 'scan.obj')], photos: [join(fixtures, 'photo.jpg')]});
    await writeCadRun(join(pass.dir, 'cad'), 'cad-1', {stlBytes});
    const stockPath = join(pass.dir, 'pass-stock.json');
    const resolvedEnv = {...env};
    if (resolvedEnv.COUNTERPART_PASS_STOCK === 'placeholder') resolvedEnv.COUNTERPART_PASS_STOCK = stockPath;
    await writeFile(designSlicesPath(stockPath), JSON.stringify({
      version: 1, sourceSha256: sha256Hex(stlBytes), plateIndex: 0, slicer: {wallLoops: 4},
    }) + '\n');
    const result = await runTouchupWorker(scopedCodeInv(pass, {status, summary: label}, resolvedEnv, stopReason), pass, {locate});
    assert.equal(result.designSlices, undefined, `${label} must not emit designSlices`);
  }
});

test('runTouchup merges resumed pass receipt per plate, blocks nested/cross-project resume paths, and flags processSuggested only when auto-applied', async () => {
  const root = await tempDir('design-slices-resume-');
  const stlBytes = binaryStl(4);
  const hash = sha256Hex(stlBytes);
  const lockPath = join(root, 'code.lock');
  const handoff = {backend: 'bambu-printer-mcp', process: {command: 'node', args: []}};

  // Create a genuine sibling prior pass dir under <root>/obj/prior-pass
  const priorPassDir = join(root, 'obj', 'prior-pass');
  await mkdir(priorPassDir, {recursive: true});
  await writeFile(designSlicesPath(join(priorPassDir, 'pass-stock.json')), [
    JSON.stringify({version: 1, sourceSha256: hash, plateIndex: 0, slicer: {wallLoops: 4}, machine: {model: 'p1s', nozzleDiameterMm: 0.4}}),
    JSON.stringify({version: 1, sourceSha256: hash, plateIndex: 1, slicer: {wallLoops: 5}}),
  ].join('\n') + '\n', {mode: 0o600});

  // 1. Resumed pass: does not re-slice plate 0, resets plate 1 with empty {}, auto-applies suggestedProcess -> processSuggested:true
  const resumed = await runTouchup({
    root,
    objectId: 'obj',
    scan: [],
    photos: [],
    handoff,
    claudePath: process.execPath,
    instructions: 'Continue strong bracket.',
    kind: 'fit',
    resume: {sessionId: 'sess-1', passDir: priorPassDir, engine: 'code'},
  }, {
    client: mockCodeClient,
    codeLockPath: lockPath,
    guidance: async () => ({
      design: 'Design rules',
      cad: 'CAD rules',
      slicing: 'Slicing rules',
      scoped: true,
      suggestedProcess: {goals: ['shell-strength']},
    }),
    run: async (_inv, pass) => {
      const model = join(pass.outDir, 'touched.stl');
      await writeFile(model, stlBytes);
      // New pass resets plate 1; plate 0 comes from resumed prior pass
      await writeFile(designSlicesPath(join(pass.dir, 'pass-stock.json')), JSON.stringify({
        version: 1, sourceSha256: hash, plateIndex: 1, slicer: {},
      }) + '\n', {mode: 0o600});
      return {status: 'done', sessionId: 'sess-1', model, renders: [], checkpoints: [], stats: {seconds: 1, toolCalls: 1}};
    },
  });

  assert.equal(resumed.status, 'done');
  assert.deepEqual(resumed.processIntent, {goals: ['shell-strength']});
  assert.equal(resumed.processSuggested, true);
  assert.deepEqual(resumed.designSlices, [
    {sourceSha256: hash, plateIndex: 0, slicer: {wallLoops: 4}, machine: {model: 'p1s', nozzleDiameterMm: 0.4}},
    {sourceSha256: hash, plateIndex: 1, slicer: {}},
  ]);

  // 2. Worker supplies its own processIntent (and tries to spoof processSuggested:true) -> processSuggested is omitted
  const explicit = await runTouchup({
    root,
    objectId: 'obj',
    scan: [],
    photos: [],
    handoff,
    claudePath: process.execPath,
    instructions: 'Explicit process.',
    kind: 'fit',
  }, {
    client: mockCodeClient,
    codeLockPath: lockPath,
    guidance: async () => ({
      design: 'Design rules',
      cad: 'CAD rules',
      slicing: 'Slicing rules',
      scoped: true,
      suggestedProcess: {goals: ['shell-strength']},
    }),
    run: async (_inv, pass) => {
      const model = join(pass.outDir, 'touched.stl');
      await writeFile(model, stlBytes);
      return {
        status: 'done',
        model,
        processIntent: {goals: ['gyroid-infill']},
        processSuggested: true,
        renders: [],
        checkpoints: [],
        stats: {seconds: 1, toolCalls: 1},
      };
    },
  });
  assert.deepEqual(explicit.processIntent, {goals: ['gyroid-infill']});
  assert.equal(explicit.processSuggested, undefined);

  // 3. Nested stale handoff path outside direct sibling passes is rejected
  const nestedStaleDir = join(root, 'obj', 'nested', 'stale-pass');
  await mkdir(nestedStaleDir, {recursive: true});
  await writeFile(designSlicesPath(join(nestedStaleDir, 'pass-stock.json')), JSON.stringify({
    version: 1, sourceSha256: hash, plateIndex: 0, slicer: {wallLoops: 8},
  }) + '\n');

  const blockedNested = await runTouchup({
    root,
    objectId: 'obj',
    scan: [],
    photos: [],
    handoff,
    claudePath: process.execPath,
    instructions: 'Should not read nested stale pass.',
    kind: 'fit',
    resume: {sessionId: 'sess-2', passDir: nestedStaleDir, engine: 'code'},
  }, {
    client: mockCodeClient,
    codeLockPath: lockPath,
    guidance: async () => ({design: 'd', cad: 'c', slicing: 's', scoped: true}),
    run: async (_inv, pass) => {
      const model = join(pass.outDir, 'touched.stl');
      await writeFile(model, stlBytes);
      return {status: 'unchanged', sessionId: 'sess-2', model, renders: [], checkpoints: [], stats: {seconds: 1, toolCalls: 1}};
    },
  });
  assert.equal(blockedNested.status, 'unchanged');
  assert.equal(blockedNested.designSlices, undefined);
  assert.equal(sha256Hex(await readFile(blockedNested.model)), hash);
});

test('designSliceKey and per-(plate, machine) reduction keep comparison slices isolated and preserve stable update order', () => {
  assert.equal(
    designSliceKey({plateIndex: 0, machine: {model: 'P1S', nozzleDiameterMm: 0.4}}),
    designSliceKey({plateIndex: 0, machine: {model: ' p1s ', nozzleDiameterMm: 0.4000}}),
  );
  assert.equal(
    designSliceKey({plateIndex: 0, machine: undefined}),
    designSliceKey({plateIndex: 0, machine: {model: undefined, nozzleDiameterMm: undefined}}),
  );
  assert.equal(
    designSliceKey({plateIndex: 0, machine: {model: null, nozzleDiameterMm: null}}),
    designSliceKey({plateIndex: 0}),
  );

  const hash = 'd'.repeat(64);
  const ndjson = [
    // P1S 0.4mm: 4 walls
    JSON.stringify({version: 1, sourceSha256: hash, plateIndex: 0, slicer: {wallLoops: 4}, machine: {model: 'P1S', nozzleDiameterMm: 0.4}}),
    // Comparison slice on H2D 0.4mm: 3 walls (must NOT erase P1S)
    JSON.stringify({version: 1, sourceSha256: hash, plateIndex: 0, slicer: {wallLoops: 3}, machine: {model: 'h2d', nozzleDiameterMm: 0.4}}),
    // Refused/reset H2D slice (slicer:{}) clears ONLY H2D, leaving P1S intact
    JSON.stringify({version: 1, sourceSha256: hash, plateIndex: 0, slicer: {}, machine: {model: 'H2D', nozzleDiameterMm: 0.4}}),
    // Case-only update on P1S replaces in place (no duplicate) and moves P1S to latest update position
    JSON.stringify({version: 1, sourceSha256: hash, plateIndex: 0, slicer: {wallLoops: 5}, machine: {model: 'p1s', nozzleDiameterMm: 0.4}}),
    // Unbound (no machine) slice on plate 0 stays distinct from P1S and H2D
    JSON.stringify({version: 1, sourceSha256: hash, plateIndex: 0, slicer: {layerHeightMm: 0.16}}),
  ].join('\n');

  const parsed = parseDesignSlices(ndjson, hash);
  assert.deepEqual(parsed, [
    {sourceSha256: hash, plateIndex: 0, slicer: {}, machine: {model: 'H2D', nozzleDiameterMm: 0.4}},
    {sourceSha256: hash, plateIndex: 0, slicer: {wallLoops: 5}, machine: {model: 'p1s', nozzleDiameterMm: 0.4}},
    {sourceSha256: hash, plateIndex: 0, slicer: {layerHeightMm: 0.16}},
  ]);
});

test('multi-hop resume chain carries receipts across two stopped passes with no new slice/model and blocks cycles/symlinks', async () => {
  const root = await tempDir('design-slices-multihop-');
  const stlBytes = binaryStl(6);
  const hash = sha256Hex(stlBytes);
  const lockPath = join(root, 'code.lock');
  const handoff = {backend: 'bambu-printer-mcp', process: {command: 'node', args: []}};
  const guidance = async () => ({design: 'd', cad: 'c', slicing: 's', scoped: true});

  // Pass 1: slices with 4 walls (P1S) and 3 walls (H2D), then hits step limit (capped)
  const pass1 = await runTouchup({
    root, objectId: 'obj', scan: [], photos: [], handoff, claudePath: process.execPath, instructions: 'Strong part', kind: 'fit',
  }, {
    client: mockCodeClient, codeLockPath: lockPath, guidance,
    run: async (_inv, pass) => {
      await writeFile(designSlicesPath(join(pass.dir, 'pass-stock.json')), [
        JSON.stringify({version: 1, sourceSha256: hash, plateIndex: 0, slicer: {wallLoops: 4}, machine: {model: 'p1s', nozzleDiameterMm: 0.4}}),
        JSON.stringify({version: 1, sourceSha256: hash, plateIndex: 0, slicer: {wallLoops: 3}, machine: {model: 'h2d', nozzleDiameterMm: 0.4}}),
      ].join('\n') + '\n', {mode: 0o600});
      return {status: 'capped', sessionId: 'sess-hop', renders: [], checkpoints: [], stats: {seconds: 1, toolCalls: 5}};
    },
  });
  assert.equal(pass1.status, 'capped');
  assert.equal(pass1.designSlices, undefined, 'capped pass never emits designSlices');

  // Pass 2: resumes from pass 1, stops again (capped) with NO new slice and NO model yet
  const pass2 = await runTouchup({
    root, objectId: 'obj', scan: [], photos: [], handoff, claudePath: process.execPath, instructions: 'Strong part', kind: 'fit',
    resume: {sessionId: 'sess-hop', passDir: pass1.passDir, engine: 'code'},
  }, {
    client: mockCodeClient, codeLockPath: lockPath, guidance,
    run: async () => ({status: 'capped', sessionId: 'sess-hop', renders: [], checkpoints: [], stats: {seconds: 1, toolCalls: 5}}),
  });
  assert.equal(pass2.status, 'capped');
  assert.equal(pass2.designSlices, undefined);

  // Pass 3: resumes from pass 2, finishes done with same model bytes and NO new slice (plus optional reset on H2D only)
  const pass3 = await runTouchup({
    root, objectId: 'obj', scan: [], photos: [], handoff, claudePath: process.execPath, instructions: 'Strong part', kind: 'fit',
    resume: {sessionId: 'sess-hop', passDir: pass2.passDir, engine: 'code'},
  }, {
    client: mockCodeClient, codeLockPath: lockPath, guidance,
    run: async (_inv, pass) => {
      const model = join(pass.outDir, 'touched.stl');
      await writeFile(model, stlBytes);
      await writeFile(designSlicesPath(join(pass.dir, 'pass-stock.json')), JSON.stringify({
        version: 1, sourceSha256: hash, plateIndex: 0, slicer: {}, machine: {model: 'h2d', nozzleDiameterMm: 0.4},
      }) + '\n', {mode: 0o600});
      return {status: 'done', sessionId: 'sess-hop', model, renders: [], checkpoints: [], stats: {seconds: 1, toolCalls: 1}};
    },
  });
  assert.equal(pass3.status, 'done');
  assert.deepEqual(pass3.designSlices, [
    {sourceSha256: hash, plateIndex: 0, slicer: {wallLoops: 4}, machine: {model: 'p1s', nozzleDiameterMm: 0.4}},
    {sourceSha256: hash, plateIndex: 0, slicer: {}, machine: {model: 'h2d', nozzleDiameterMm: 0.4}},
  ]);

  // Cycle & symlink escape guards on resolveDesignSliceReceiptChain
  const cycRoot = join(root, 'cycles');
  const dirA = join(cycRoot, 'pass-a');
  const dirB = join(cycRoot, 'pass-b');
  const dirC = join(cycRoot, 'pass-c');
  await Promise.all([mkdir(dirA, {recursive: true}), mkdir(dirB, {recursive: true}), mkdir(dirC, {recursive: true})]);
  await writeFile(join(dirA, DESIGN_SLICES_PARENT_FILE), JSON.stringify({version: 1, parent: 'pass-b'}));
  await writeFile(join(dirB, DESIGN_SLICES_PARENT_FILE), JSON.stringify({version: 1, parent: 'pass-a'}));
  const chain = await resolveDesignSliceReceiptChain(dirC, dirB);
  assert.equal(chain.length, 3, 'cycle terminates cleanly with [pass-a, pass-b, pass-c]');

  // Symlinked parent link file is ignored (O_NOFOLLOW)
  const dirD = join(cycRoot, 'pass-d');
  const dirE = join(cycRoot, 'pass-e');
  await Promise.all([mkdir(dirD, {recursive: true}), mkdir(dirE, {recursive: true})]);
  await symlink(join(dirB, DESIGN_SLICES_PARENT_FILE), join(dirD, DESIGN_SLICES_PARENT_FILE));
  const noFollowChain = await resolveDesignSliceReceiptChain(dirE, dirD);
  assert.equal(noFollowChain.length, 2, 'symlinked parent breadcrumb is not followed');
});
