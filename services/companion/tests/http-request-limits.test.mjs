import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const distDir = process.env.COMPANION_TEST_DIST
  ? path.resolve(process.env.COMPANION_TEST_DIST)
  : path.resolve(path.dirname(new URL(import.meta.url).pathname), '../dist');

const { createObjectRoutes } = await import(pathToFileURL(path.join(distDir, 'objects/http.js')).href);
const { MAX_REQUEST_BYTES, parameters } = await import(pathToFileURL(path.join(distDir, 'local-control-protocol.js')).href);

const OBJECT_ID = '11111111-1111-4111-8111-111111111111';

function buildTwelveToolSelection() {
  const filaments = Array.from({ length: 12 }, (_, i) => ({
    slot: 28 + i,
    colour: i % 2 === 0 ? '#FFFFFF' : '#56B7E6',
    opacity: i % 2 === 0 ? 'translucent' : 'opaque',
    material: i % 2 === 0 ? 'PETG-TRANSLUCENT' : 'TPU-90A',
    name: `Tool ${i + 1} Calibrated Optical PETG / TPU 90A Production Spool Batch #${1000 + i}`,
    filamentId: i % 2 === 0 ? 'GFG01' : 'GFU03',
    destinationId: 'bambu-h3c-studio-primary-destination',
    label: `AMS-3H Dock ${i + 1}`,
    feed: i % 2 === 0 ? 'ams' : 'external',
    manualFeedNote: 'Verify external spool path tension and dry box humidity below 18% RH before starting print; maintain minimum bend radius. '.repeat(5),
    suggestion: 'Matched calibrated library spool for this tool slot based on optical clarity and shore hardness requirements from the design pass. '.repeat(5),
  }));
  return {
    destinationId: 'bambu-h3c-studio-primary-destination',
    filaments,
  };
}

function buildMultilingualLabAsk() {
  return {
    action: 'ask',
    destinationId: 'bambu-h3c-studio-primary-destination',
    printerToken: 'a'.repeat(64),
    question: '透明PETGとTPU90Aの多色造形における層間接着とオーバーハング速度の最適化について詳しく教えてください。'.repeat(80),
    followUp: '高温乾燥条件での収縮率と光学透明度の変化も確認したいです。'.repeat(8),
    reply: '65度で8時間乾燥したPETG-Translucentは20mm/s以下で高い透明度を維持します。'.repeat(12),
    history: Array.from({ length: 3 }, (_, i) => ({
      followUp: `質問${i + 1}: 層高と壁枚数の影響を教えてください。`.repeat(8),
      reply: `回答${i + 1}: 4壁・0.2mm層高が推奨されます。`.repeat(15),
    })),
  };
}

async function withServer(service, fn) {
  const routes = createObjectRoutes(service);
  const server = http.createServer(async (req, res) => {
    try {
      const handled = await routes.handle(req, res, async () => {}, (name) => {
        const value = req.headers[name];
        return Array.isArray(value) ? value[0] : value;
      });
      if (!handled && !res.writableEnded) {
        res.statusCode = 404;
        res.end();
      }
    } catch (error) {
      if (!res.writableEnded) {
        res.statusCode = 500;
        res.end(String(error));
      }
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    return await fn(baseUrl);
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
}

test('HTTP routes for estimate, estimate/cached, print, and filaments/lab accept valid >16 KiB payloads up to 64 KiB and preserve full structured fields', async () => {
  const calls = [];
  const selection = buildTwelveToolSelection();
  const printPayload = {
    filaments: selection.filaments,
    expectedDestinationId: selection.destinationId,
    checked: true,
    sliceSha256: 'b'.repeat(64),
  };
  const labAsk = buildMultilingualLabAsk();

  const estimateBytes = Buffer.byteLength(JSON.stringify(selection), 'utf8');
  const printBytes = Buffer.byteLength(JSON.stringify(printPayload), 'utf8');
  const labBytes = Buffer.byteLength(JSON.stringify(labAsk), 'utf8');

  assert.ok(estimateBytes > 16 * 1024 && estimateBytes <= MAX_REQUEST_BYTES, `expected 16KiB < estimateBytes (${estimateBytes}) <= 64KiB`);
  assert.ok(printBytes > 16 * 1024 && printBytes <= MAX_REQUEST_BYTES, `expected 16KiB < printBytes (${printBytes}) <= 64KiB`);
  assert.ok(labBytes > 16 * 1024 && labBytes <= MAX_REQUEST_BYTES, `expected 16KiB < labBytes (${labBytes}) <= 64KiB`);

  // Confirm parity with local-control schemas.
  assert.equal(parameters['objects.estimate'].safeParse({ ...selection, id: OBJECT_ID }).success, true);
  assert.equal(parameters['objects.cachedEstimate'].safeParse({ ...selection, id: OBJECT_ID }).success, true);
  assert.equal(parameters['objects.print'].safeParse({ ...printPayload, id: OBJECT_ID }).success, true);
  assert.equal(parameters['filaments.lab'].safeParse(labAsk).success, true);

  const service = {
    named: (o) => o,
    estimate: async (id, opts) => { calls.push({ route: 'estimate', id, opts }); return { seconds: 120 }; },
    cachedEstimate: async (id, opts) => { calls.push({ route: 'cachedEstimate', id, opts }); return { status: 'hit', estimate: { seconds: 120 } }; },
    print: async (id, opts) => {
      calls.push({ route: 'print', id, opts });
      return {
        id, title: 'Test', kind: 'copy', createdAt: 1, updatedAt: 1,
        inputs: { instructions: '', photos: [] }, passes: [],
      };
    },
    materialLab: async (opts) => { calls.push({ route: 'materialLab', opts }); return { ok: true }; },
  };

  await withServer(service, async (baseUrl) => {
    const post = (p, body) => fetch(`${baseUrl}${p}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-scan-device': 'phone-1' },
      body: JSON.stringify(body),
    });

    const rEst = await post(`/v1/objects/${OBJECT_ID}/estimate`, selection);
    assert.equal(rEst.status, 200, await rEst.text());

    const rCached = await post(`/v1/objects/${OBJECT_ID}/estimate/cached`, selection);
    assert.equal(rCached.status, 200, await rCached.text());

    const rPrint = await post(`/v1/objects/${OBJECT_ID}/print`, printPayload);
    assert.equal(rPrint.status, 200, await rPrint.text());

    const rLab = await post('/v1/filaments/lab', labAsk);
    assert.equal(rLab.status, 200, await rLab.text());
  });

  assert.equal(calls.length, 4);
  assert.equal(calls[0].route, 'estimate');
  assert.equal(calls[0].opts.filaments.length, 12);
  assert.equal(calls[0].opts.filaments[0].opacity, 'translucent');
  assert.equal(calls[0].opts.filaments[0].filamentId, 'GFG01');
  assert.equal(calls[0].opts.filaments[1].name, selection.filaments[1].name);
  assert.equal(calls[1].route, 'cachedEstimate');
  assert.equal(calls[1].opts.filaments.length, 12);
  assert.equal(calls[2].route, 'print');
  assert.equal(calls[2].opts.filaments.length, 12);
  assert.equal(calls[2].opts.sliceSha256, 'b'.repeat(64));
  assert.equal(calls[3].route, 'materialLab');
  assert.equal(calls[3].opts.history.length, 3);
});

test('HTTP routes still reject >64 KiB payloads (413), invalid schemas (400), and keep small unrelated endpoints at 16 KiB (413)', async () => {
  let handlerCalls = 0;
  const service = {
    estimate: async () => { handlerCalls++; return {}; },
    cachedEstimate: async () => { handlerCalls++; return {}; },
    print: async () => { handlerCalls++; return {}; },
    materialLab: async () => { handlerCalls++; return {}; },
    selectPrinter: async () => { handlerCalls++; return {}; },
  };

  await withServer(service, async (baseUrl) => {
    const postRaw = (p, raw) => fetch(`${baseUrl}${p}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: raw,
    });

    // 1. >64 KiB rejected with 413 on all four extended routes.
    const over64k = JSON.stringify({ pad: 'x'.repeat(MAX_REQUEST_BYTES + 128) });
    for (const p of [
      `/v1/objects/${OBJECT_ID}/estimate`,
      `/v1/objects/${OBJECT_ID}/estimate/cached`,
      `/v1/objects/${OBJECT_ID}/print`,
      '/v1/filaments/lab',
    ]) {
      const res = await postRaw(p, over64k);
      assert.equal(res.status, 413, `expected 413 for >64KiB on ${p}`);
      assert.equal((await res.json()).error?.code, 'too-large');
    }

    // 2. >16 KiB but <=64 KiB with invalid schema rejected with 400 (never reaches handler).
    const badSchema20k = JSON.stringify({ unknownField: 'x'.repeat(20 * 1024) });
    for (const p of [
      `/v1/objects/${OBJECT_ID}/estimate`,
      `/v1/objects/${OBJECT_ID}/estimate/cached`,
      `/v1/objects/${OBJECT_ID}/print`,
      '/v1/filaments/lab',
    ]) {
      const res = await postRaw(p, badSchema20k);
      assert.equal(res.status, 400, `expected 400 for invalid schema on ${p}`);
      assert.equal((await res.json()).error?.code, 'invalid-request');
    }

    // 3. Unrelated small endpoint keeps strict 16 KiB cap (413).
    const over16k = JSON.stringify({ destinationId: 'x'.repeat(17 * 1024) });
    const smallRes = await postRaw(`/v1/objects/${OBJECT_ID}/printer`, over16k);
    assert.equal(smallRes.status, 413);
    assert.equal((await smallRes.json()).error?.code, 'too-large');
  });

  assert.equal(handlerCalls, 0);
});
