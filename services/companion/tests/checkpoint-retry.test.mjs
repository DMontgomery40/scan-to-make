import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir, mkdtemp, readFile, rm, symlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ObjectStore} from '../dist/objects/store.js';
import {ObjectService} from '../dist/objects/service.js';
import {canRetryPass, endPass, passCheckpoint, passResume} from '../dist/objects/pass-end.js';
import {latestCodeCheckpoint} from '../dist/touchup/code-engine.js';
import {isValidStl} from '../dist/touchup/runner.js';
import {tempDir} from './support/temp.mjs';

const VALID_STL = [
  'solid box',
  '  facet normal 0 0 1',
  '    outer loop',
  '      vertex 0 0 0',
  '      vertex 10 0 0',
  '      vertex 0 10 0',
  '    endloop',
  '  endfacet',
  'endsolid box',
].join('\n');

async function writeCadRun(passDir, name, opts = {}) {
  const runDir = join(passDir, 'cad', name);
  await mkdir(runDir, {recursive: true});
  const stl = join(runDir, 'part.stl');
  const script = join(runDir, 'part.py');
  const parameters = join(runDir, 'part.parameters.json');
  await writeFile(stl, opts.stl ?? VALID_STL);
  await writeFile(script, opts.script ?? 'def build(p): return p\n');
  await writeFile(parameters, JSON.stringify(opts.parameters ?? {wall_mm: 2.4}));
  const receipt = {
    status: opts.status ?? 'completed',
    valid: opts.valid ?? true,
    final: opts.final ?? false,
    ...(opts.role ? {role: opts.role} : {}),
    completed_at: opts.completedAt ?? '2026-12-29T00:00:00.000Z',
    stl,
    script,
    parameters,
  };
  await writeFile(join(runDir, 'cad-result.json'), JSON.stringify(receipt));
  return {runDir, stl, script, parameters, manifest: join(runDir, 'cad-result.json')};
}

function makeService(store, runTouchup) {
  return new ObjectService({
    store,
    handoff: {backend: 'bambu-printer-mcp', process: {command: process.execPath, args: []}},
    stlInfo: async () => ({sizeMm: [10, 10, 10], triangles: 1}),
    runTouchup,
    title: async () => 'Checkpoint Bracket',
  });
}

test('latestCodeCheckpoint rejects out-of-root paths, symlinks to unrelated projects, and role=check probes', async t => {
  const root = await tempDir('ckpt-guard-');
  const other = await tempDir('ckpt-other-');
  t.after(async () => {
    await rm(root, {recursive: true, force: true});
    await rm(other, {recursive: true, force: true});
  });

  const otherPass = join(other, 'passes', 'pass-1');
  await writeCadRun(otherPass, 'cad-001', {final: false});
  // Direct out-of-root passDir is rejected.
  assert.equal(await latestCodeCheckpoint(root, otherPass, isValidStl), undefined);

  // Symlink inside <project>/passes pointing to another project is rejected.
  await mkdir(join(root, 'passes'), {recursive: true});
  const escaped = join(root, 'passes', 'escape');
  await symlink(otherPass, escaped);
  assert.equal(await latestCodeCheckpoint(root, escaped, isValidStl), undefined);

  // Explicit role="check" probe inside the right project is rejected.
  const probePass = join(root, 'passes', 'pass-probe');
  await writeCadRun(probePass, 'cad-probe', {final: false, role: 'check'});
  assert.equal(await latestCodeCheckpoint(root, probePass, isValidStl), undefined);

  // Valid role="design" draft run inside <project>/passes succeeds.
  const okPass = join(root, 'passes', 'pass-ok');
  const run = await writeCadRun(okPass, 'cad-draft-1', {final: false, script: '# draft v1\n', parameters: {w: 42}});
  const found = await latestCodeCheckpoint(root, okPass, isValidStl);
  assert.ok(found);
  assert.equal(found.script, run.script);
  assert.equal(found.parameters, run.parameters);
  assert.equal(found.result, run.manifest);
});

test('non-session failed pass with verified final:false draft enables explicit Retry without promoting partial evidence', async t => {
  const root = await tempDir('ckpt-retry-');
  t.after(() => rm(root, {recursive: true, force: true, maxRetries: 10, retryDelay: 20}));
  const store = new ObjectStore(root);
  const calls = [];

  const service = makeService(store, async input => {
    calls.push(input);
    const passDir = join(input.root, `pass-${calls.length}`);
    await mkdir(join(passDir, 'out'), {recursive: true});
    input.onProgress?.({seconds: 1, toolCalls: 2, passDir});
    if (calls.length === 1) {
      // Non-session worker writes a verified draft (final: false) and then fails (e.g. API/Codex error).
      await writeCadRun(passDir, 'cad-001', {final: false, script: '# verified draft\n', parameters: {depth_mm: 18}});
      return {
        status: 'failed',
        reason: 'Selected model returned HTTP 503.',
        resumable: false,
        engine: 'code',
        renders: [],
        checkpoints: [],
        stats: {seconds: 12, toolCalls: 2},
        passDir,
      };
    }
    // Retry receives the staged checkpoint design and preserves the original brief.
    const outStl = join(passDir, 'out', 'touched.stl');
    await writeFile(outStl, VALID_STL);
    return {
      status: 'done',
      summary: 'Finished from checkpoint',
      engine: 'code',
      model: outStl,
      renders: [],
      checkpoints: [],
      stats: {seconds: 8, toolCalls: 3},
      passDir,
    };
  });

  const created = await service.create('Make a curved wall bracket with 2 mm walls', 'fit');
  await service.start(created.id);
  const afterFail = await service.settled(created.id);

  assert.equal(afterFail.state, 'failed', 'final:false draft must never be promoted to ready');
  assert.equal(afterFail.current, undefined, 'no partial evidence promoted to current design');
  assert.equal(canRetryPass(afterFail), true, 'Retry is offered for non-session failed pass with verified CAD checkpoint');
  assert.equal(calls.length, 1, 'no automatic retry launched');
  assert.equal(passResume(afterFail.passes.at(-1)), undefined, 'no CLI session');
  assert.ok(passCheckpoint(afterFail.passes.at(-1)), 'checkpoint recovery descriptor present');

  // Explicit Retry starts a new pass with the verified draft script + parameters and original brief.
  await service.start(created.id);
  const afterRetry = await service.settled(created.id);
  assert.equal(afterRetry.state, 'ready');
  assert.equal(calls.length, 2);
  assert.equal(calls[1].resume, undefined);
  assert.equal(calls[1].instructions, 'Make a curved wall bracket with 2 mm walls');
  assert.ok(calls[1].design && 'script' in calls[1].design);
  assert.equal(await readFile(calls[1].design.script, 'utf8'), '# verified draft\n');
  assert.deepEqual(JSON.parse(await readFile(calls[1].design.parameters, 'utf8')), {depth_mm: 18});
});

test('launcher exception after writing a valid CAD checkpoint still offers Retry and stages checkpoint', async t => {
  const root = await tempDir('ckpt-throw-');
  t.after(() => rm(root, {recursive: true, force: true, maxRetries: 10, retryDelay: 20}));
  const store = new ObjectStore(root);
  const calls = [];

  const service = makeService(store, async input => {
    calls.push(input);
    const passDir = join(input.root, `pass-${calls.length}`);
    await mkdir(join(passDir, 'out'), {recursive: true});
    input.onProgress?.({seconds: 1, toolCalls: 1, passDir});
    if (calls.length === 1) {
      await writeCadRun(passDir, 'cad-001', {final: false, script: '# before crash\n', parameters: {r: 5}});
      throw new Error('launcher crashed unexpectedly');
    }
    const outStl = join(passDir, 'out', 'touched.stl');
    await writeFile(outStl, VALID_STL);
    return {status: 'done', summary: 'Recovered after throw', engine: 'code', model: outStl, renders: [], checkpoints: [], stats: {seconds: 4, toolCalls: 1}, passDir};
  });

  const created = await service.create('Make a clip', 'fit');
  await service.start(created.id);
  const failed = await service.settled(created.id);
  assert.equal(failed.state, 'failed');
  assert.equal(canRetryPass(failed), true);

  await service.start(created.id);
  const done = await service.settled(created.id);
  assert.equal(done.state, 'ready');
  assert.equal(await readFile(calls[1].design.script, 'utf8'), '# before crash\n');
});

test('closed/reopened app recovers interrupted non-session checkpoint without auto-retrying', async t => {
  const root = await tempDir('ckpt-reopen-');
  t.after(() => rm(root, {recursive: true, force: true, maxRetries: 10, retryDelay: 20}));
  const store1 = new ObjectStore(root);
  const service1 = makeService(store1, async () => { throw new Error('unused'); });
  const created = await service1.create('Make a stand', 'fit');
  const passDir = join(store1.dir(created.id), 'passes', 'pass-interrupted');
  await writeCadRun(passDir, 'cad-001', {final: false, script: '# pre-restart draft\n', parameters: {angle: 15}});
  const startedAtMs = Date.now() - 5000;
  await store1.update(created.id, o => ({
    ...o,
    state: 'touching-up',
    passes: [{startedAtMs, resumable: false, trigger: 'new', engine: 'code', dir: passDir}],
  }));

  // Simulate app restart: recoverInterrupted() then new ObjectService.resume().
  const store2 = new ObjectStore(root);
  await store2.recoverInterrupted();
  const calls = [];
  const service2 = makeService(store2, async input => {
    calls.push(input);
    const outDir = join(input.root, 'pass-after-reopen', 'out');
    await mkdir(outDir, {recursive: true});
    const outStl = join(outDir, 'touched.stl');
    await writeFile(outStl, VALID_STL);
    return {status: 'done', summary: 'Resumed after reopen', engine: 'code', model: outStl, renders: [], checkpoints: [], stats: {seconds: 5, toolCalls: 2}, passDir: join(input.root, 'pass-after-reopen')};
  });
  await service2.resume();

  assert.equal(calls.length, 0, 'reopening app must never auto-retry');
  const reopened = await service2.get(created.id);
  assert.equal(reopened.state, 'failed');
  assert.equal(reopened.passes.at(-1)?.status, 'interrupted');
  assert.equal(canRetryPass(reopened), true);

  await service2.start(created.id);
  const done = await service2.settled(created.id);
  assert.equal(done.state, 'ready');
  assert.equal(await readFile(calls[0].design.script, 'utf8'), '# pre-restart draft\n');
});

test('cancelled pass is never resumed, and a new user correction never revives a stale failed checkpoint', {timeout: 30_000}, async t => {
  const root = await tempDir('ckpt-stale-');
  t.after(() => rm(root, {recursive: true, force: true, maxRetries: 10, retryDelay: 20}));
  const store = new ObjectStore(root);
  const calls = [];
  let readyToCancel, releasePass;
  const checkpointWritten = new Promise(resolve => { readyToCancel = resolve; });

  let correctionScriptSeen;
  const service = makeService(store, async input => {
    calls.push(input);
    const passDir = join(input.root, `pass-${calls.length}`);
    await mkdir(join(passDir, 'out'), {recursive: true});
    input.onProgress?.({seconds: 1, toolCalls: 1, passDir});
    if (calls.length === 1) {
      // Initial design v1 completes with its own immutable design source.
      const run = await writeCadRun(passDir, 'cad-v1', {final: true, script: '# design v1\n', parameters: {h: 10}});
      const outStl = join(passDir, 'out', 'touched.stl');
      await writeFile(outStl, VALID_STL);
      return {
        status: 'done',
        summary: 'Design v1',
        engine: 'code',
        model: outStl,
        design: {script: run.script, parameters: run.parameters, result: run.manifest},
        renders: [],
        checkpoints: [],
        stats: {seconds: 5, toolCalls: 1},
        passDir,
      };
    }
    if (calls.length === 2) {
      // Revision pass fails after writing a draft checkpoint.
      await writeCadRun(passDir, 'cad-rev-draft', {final: false, script: '# failed taller draft\n', parameters: {h: 20}});
      return {status: 'failed', reason: 'HTTP 503', resumable: false, engine: 'code', renders: [], checkpoints: [], stats: {seconds: 5, toolCalls: 1}, passDir};
    }
    if (calls.length === 3) {
      // A new user correction ("make wider") must start from immutable design v1, NOT the stale failed taller draft.
      correctionScriptSeen = await readFile(input.design.script, 'utf8');
      const outStl = join(passDir, 'out', 'touched.stl');
      await writeFile(outStl, VALID_STL);
      return {status: 'done', summary: 'Design v2', engine: 'code', model: outStl, renders: [], checkpoints: [], stats: {seconds: 5, toolCalls: 1}, passDir};
    }
    // Pass 4: cancelled mid-run after writing a checkpoint.
    await writeCadRun(passDir, 'cad-cancelled', {final: false, script: '# cancelled draft\n', parameters: {h: 99}});
    await new Promise(resolve => {
      releasePass = resolve;
      if (input.signal?.aborted) resolve();
      else input.signal?.addEventListener('abort', resolve, {once: true});
      readyToCancel();
    });
    return {status: 'failed', reason: 'cancelled', resumable: false, engine: 'code', renders: [], checkpoints: [], stats: {seconds: 2, toolCalls: 1}, passDir};
  });

  const created = await service.create('Make a spacer', 'fit');
  await service.start(created.id);
  const v1 = await service.settled(created.id);
  assert.equal(v1.state, 'ready');

  await service.correct(created.id, 'Make it taller');
  const revFailed = await service.settled(created.id);
  assert.equal(revFailed.state, 'failed');
  assert.equal(canRetryPass(revFailed), true);

  // User sends a DIFFERENT correction instead of retrying the failed one.
  await service.correct(created.id, 'Make it wider instead');
  const v2 = await service.settled(created.id);
  assert.equal(v2.state, 'ready');
  assert.equal(correctionScriptSeen, '# design v1\n', 'new correction must use immutable prior design, never stale failed draft');

  // Cancelled pass never resumes.
  await service.correct(created.id, 'Try a third change');
  // The fourth write can take longer than a timer on a busy worker.
  // Wait until the fake is actually listening for cancellation.
  await checkpointWritten;
  const cancelled = await service.cancelPass(created.id);
  releasePass?.();
  await service.settled(created.id);
  assert.equal(cancelled.passes.at(-1)?.status, 'cancelled');
  assert.equal(cancelled.passes.at(-1)?.resumable, false);
  assert.equal(canRetryPass(cancelled), false);
});

test('Claude session continuity is preserved separately from checkpoint recovery', () => {
  const closed = endPass(
    {startedAtMs: 1, sessionId: 'sess-1', sessionCwd: '/tmp/cwd', dir: '/tmp/pass', engine: 'code'},
    {status: 'failed', resumable: true},
    2,
  );
  assert.equal(closed.resumable, true);
  assert.deepEqual(passResume(closed), {sessionId: 'sess-1', passDir: '/tmp/pass', sessionCwd: '/tmp/cwd', engine: 'code'});
  assert.equal(passCheckpoint(closed), undefined, 'session pass uses passResume, not checkpoint-only recovery');
});

for (const attemptedCalls of [0, 2]) test(`Retry keeps the prior session or checkpoint after ${attemptedCalls} calls without a newer checkpoint`, async t => {
  const root = await tempDir('ckpt-repeat-');
  t.after(() => rm(root, {recursive: true, force: true, maxRetries: 10, retryDelay: 20}));
  const store = new ObjectStore(root);

  // A rate-limited retry can inspect the model without creating a new checkpoint.
  const claudeCalls = [];
  const claudeService = makeService(store, async input => {
    claudeCalls.push(input);
    const passDir = join(input.root, `claude-pass-${claudeCalls.length}`);
    await mkdir(join(passDir, 'out'), {recursive: true});
    if (claudeCalls.length === 1) {
      return {status: 'failed', reason: 'Usage limit reached', resumable: true, sessionId: 'sess-claude-1', sessionCwd: passDir, engine: 'code', renders: [], checkpoints: [], stats: {seconds: 10, toolCalls: 4}, passDir};
    }
    if (claudeCalls.length === 2) {
      // No new session.
      return {status: 'failed', reason: 'Still at usage limit', resumable: false, engine: 'code', renders: [], checkpoints: [], stats: {seconds: 1, toolCalls: attemptedCalls}, passDir};
    }
    const outStl = join(passDir, 'out', 'touched.stl');
    await writeFile(outStl, VALID_STL);
    return {status: 'done', summary: 'Finished on 3rd attempt', engine: 'code', model: outStl, renders: [], checkpoints: [], stats: {seconds: 5, toolCalls: 2}, passDir};
  });
  const pClaude = await claudeService.create('Make a bracket', 'fit');
  await claudeService.start(pClaude.id);
  const f1 = await claudeService.settled(pClaude.id);
  assert.equal(canRetryPass(f1), true);
  await claudeService.start(pClaude.id);
  const f2 = await claudeService.settled(pClaude.id);
  assert.equal(f2.state, 'failed');
  assert.equal(canRetryPass(f2), true, 'early failed Retry must keep Retry available');
  assert.equal(passResume(f2.passes.at(-1))?.sessionId, 'sess-claude-1', 'carried forward original Claude session');
  await claudeService.start(pClaude.id);
  const doneClaude = await claudeService.settled(pClaude.id);
  assert.equal(doneClaude.state, 'ready');
  assert.equal(claudeCalls[2].resume?.sessionId, 'sess-claude-1');

  // Part B: Non-session provider fails early on Retry 1 (no new CAD run) -> Retry 2 still stages pass 1 checkpoint!
  const apiCalls = [];
  const apiService = makeService(store, async input => {
    apiCalls.push(input);
    const passDir = join(input.root, `api-pass-${apiCalls.length}`);
    await mkdir(join(passDir, 'out'), {recursive: true});
    input.onProgress?.({seconds: 1, toolCalls: attemptedCalls, passDir});
    if (apiCalls.length === 1) {
      await writeCadRun(passDir, 'cad-001', {final: false, script: '# api draft v1\n', parameters: {mm: 12}});
      return {status: 'failed', reason: 'HTTP 503', resumable: false, engine: 'code', renders: [], checkpoints: [], stats: {seconds: 8, toolCalls: 2}, passDir};
    }
    if (apiCalls.length === 2) {
      // No new CAD run.
      return {status: 'failed', reason: 'Still 503', resumable: false, engine: 'code', renders: [], checkpoints: [], stats: {seconds: 1, toolCalls: attemptedCalls}, passDir};
    }
    const outStl = join(passDir, 'out', 'touched.stl');
    await writeFile(outStl, VALID_STL);
    return {status: 'done', summary: 'API recovered on retry 2', engine: 'code', model: outStl, renders: [], checkpoints: [], stats: {seconds: 4, toolCalls: 1}, passDir};
  });
  const pApi = await apiService.create('Make a clip', 'fit');
  await apiService.start(pApi.id);
  await apiService.settled(pApi.id);
  await apiService.start(pApi.id);
  const apiF2 = await apiService.settled(pApi.id);
  assert.equal(apiF2.state, 'failed');
  assert.equal(canRetryPass(apiF2), true, 'early failed non-session Retry keeps Retry available');
  await apiService.start(pApi.id);
  const doneApi = await apiService.settled(pApi.id);
  assert.equal(doneApi.state, 'ready');
  assert.equal(await readFile(apiCalls[2].design.script, 'utf8'), '# api draft v1\n');
});

test('#10: Claude pass whose launcher throws falls back to verified in-root CAD checkpoint instead of losing Retry', async t => {
  const root = await tempDir('ckpt-claude-throw-');
  t.after(() => rm(root, {recursive: true, force: true, maxRetries: 10, retryDelay: 20}));
  const store = new ObjectStore(root);
  const calls = [];
  const service = makeService(store, async input => {
    calls.push(input);
    const passDir = join(input.root, `pass-${calls.length}`);
    await mkdir(join(passDir, 'out'), {recursive: true});
    // Claude emitted a sessionId and wrote a verified CAD draft before the launcher threw.
    input.onProgress?.({seconds: 1, toolCalls: 2, sessionId: 'sess-thrown', sessionCwd: passDir, passDir, resumable: true});
    if (calls.length === 1) {
      await writeCadRun(passDir, 'cad-001', {final: false, script: '# claude draft before throw\n', parameters: {wall: 3}});
      throw new Error('Claude launcher crashed');
    }
    const outStl = join(passDir, 'out', 'touched.stl');
    await writeFile(outStl, VALID_STL);
    return {status: 'done', summary: 'Recovered via checkpoint', engine: 'code', model: outStl, renders: [], checkpoints: [], stats: {seconds: 4, toolCalls: 1}, passDir};
  });

  const created = await service.create('Make a hinge', 'fit');
  await service.start(created.id);
  const failed = await service.settled(created.id);
  assert.equal(failed.state, 'failed');
  assert.equal(canRetryPass(failed), true, 'Claude pass that threw with a verified CAD run offers Retry');
  assert.equal(passResume(failed.passes.at(-1)), undefined, 'thrown pass does not try to --resume its dead CLI session');
  assert.ok(passCheckpoint(failed.passes.at(-1)), 'falls back to verified CAD checkpoint');

  await service.start(created.id);
  const done = await service.settled(created.id);
  assert.equal(done.state, 'ready');
  assert.equal(calls[1].resume, undefined);
  assert.equal(await readFile(calls[1].design.script, 'utf8'), '# claude draft before throw\n');
});
