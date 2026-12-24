import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {readFile, writeFile, readdir, mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {tempDir} from './support/temp.mjs';
import {createScanRunner} from '../dist/scan-processing-runner.js';
import {macReconstructRunner, macScanToStl, macQualifiedReconstructRunner, linuxReconstructRunner, reconstructionReadiness, resetReconstructionReadiness, stopReadinessProbes} from '../dist/objects/reconstruct.js';
import {macDrawPicture} from '../dist/objects/pictures.js';
import {ObjectService} from '../dist/objects/service.js';
import {ObjectStore} from '../dist/objects/store.js';
import {createModelWorker} from '../dist/model-access-worker.js';
import {runClaudeWorker} from '../dist/touchup/runner.js';

const alive = pid => {
  try { process.kill(pid, 0); return true; } catch (error) { if (error.code === 'ESRCH') return false; throw error; }
};
async function until(fn, timeout = 3000) {
  const deadline = Date.now() + timeout;
  do { if (await fn()) return; await delay(10); } while (Date.now() < deadline);
  assert.fail('worker did not settle');
}

// Only these two fixture PIDs belong to this work. The sibling must survive.
// The descendant can retain a pipe (no close event after its parent exits) or
// close it (the owner must still reap the group after a normal/failed exit).
async function fixture(t, mode, pipe = false) {
  const root = await tempDir('mac-workers-'), file = join(root, 'pids'), helper = join(root, 'worker');
  const sibling = spawn(process.execPath, ['-e', 'setTimeout(()=>{},15000)'], {stdio:'ignore'});
  const closed = once(sibling,'close');
  t.after(async () => { sibling.kill('SIGKILL'); await closed; });
  await writeFile(helper, `#!${process.execPath}
    const fs = require('node:fs');
    const child = require('node:child_process').spawn(process.execPath,
      ['-e', 'process.on("SIGTERM",()=>{}); setTimeout(()=>{},6000)'],
      {stdio:${pipe ? "'inherit'" : "'ignore'"}});
    child.unref();
    if(process.env.COUNTERPART_REBUILD_PREFIX)fs.mkdirSync(process.env.COUNTERPART_REBUILD_PREFIX+'-'+process.pid);
    if(process.argv[2]==='picture')fs.writeFileSync(process.argv[3], 'partial');
    if('${mode}'==='graceful'){
      process.on('SIGTERM',()=>setTimeout(()=>{fs.writeFileSync(${JSON.stringify(join(root,'stopped'))},'drained');process.exit(1)},80));
      setTimeout(()=>{},6000)
    }
    else if('${mode}'==='wait'){process.on('SIGTERM',()=>{});setTimeout(()=>{},6000)}
    else {console.log('{"done":"ok"}');process.exitCode='${mode}'==='error'?2:0}
    // ready() can trigger SIGTERM as soon as this file appears. Install handlers first.
    fs.writeFileSync(${JSON.stringify(file)},JSON.stringify([process.pid,child.pid]));
  `, {mode:0o700});
  const ids = async () => JSON.parse(await readFile(file, 'utf8'));
  // The fixture self-expires on failure. Never signal a PID from disk.
  t.after(async () => {
    const pids = await ids().catch(() => []);
    await until(() => !pids.some(alive), 7000);
  });
  return {root, helper, ready: () => until(() => ids().catch(() => false)), check: async () => {
    const pids = await ids();
    await until(() => !pids.some(alive), 1000);
    assert.ok(alive(sibling.pid), 'unrelated process stopped');
    assert.ok(!(await readdir(root)).some(name => name.startsWith('counterpart-rebuild-')));
  }};
}

for (const mode of ['done','error']) {
  test(`design worker ${mode} reaps its own remaining helpers`, async t => {
    const {root, helper, check} = await fixture(t, mode);
    const result = await runClaudeWorker({command:helper, args:[], cwd:root, env:{}, mcpConfig:{mcpServers:{}}}, {});
    assert.equal(result.exitCode, mode==='done'?0:2);
    await check();
  });
  test(`model helper ${mode} reaps a descendant retaining stdout`, async t => {
    const {helper, check} = await fixture(t, mode, true);
    const result = await createModelWorker(helper)({kind:'none'}, ['check'], {timeoutMs:2500});
    assert.equal(result.exitCode, mode==='done'?0:2);
    await check();
  });
}

for (const task of ['rebuild','stl']) {
  test(`cancelled ${task} stops writers before returning and cleans its scratch folder`, async t => {
    const {helper, root, ready, check} = await fixture(t, 'wait');
    const controller = new AbortController(), signal = controller.signal;
    const pending = task === 'rebuild'
      ? macReconstructRunner(helper, root)({photosDir:root, output:join(root,'out'), masksDir:root, signal})
      : macScanToStl(helper)('input',join(root,'out'), {signal});
    await ready();
    controller.abort();
    await assert.rejects(pending, {name:'AbortError'});
    await check();
  });
}

test('companion shutdown stops active and queued gallery work and removes partial pictures', async t => {
  const {helper, root, ready, check} = await fixture(t, 'wait');
  const store = new ObjectStore(root);
  for (let i=0;i<2;i++) {
    const {id} = await store.create('test');
    await mkdir(join(store.dir(id),'current'));
    await writeFile(join(store.dir(id),'current','model.stl'), 'fixture');
    await store.update(id, o => ({...o, current:{model:'current/model.stl', renders:[]}}));
  }
  const objects = new ObjectService({store, drawPicture:macDrawPicture(helper)});
  const list = await objects.list();
  await ready();
  await objects.close();
  await check();
  for (const object of list) {
    assert.deepEqual(await readdir(join(store.dir(object.id),'pictures')).catch(()=>[]), []);
    assert.equal((await store.get(object.id)).pictureStates, undefined);
  }
});

test('Mac qualification abort waits for the writer and releases inherited pipes', async t => {
  const {helper, root, ready, check} = await fixture(t, 'wait', true);
  const controller = new AbortController();
  await writeFile(join(root, 'apple-raw.usdz'), 'finished');
  const pending = macQualifiedReconstructRunner(null, helper)({
    scaleQualificationRequired:true, workDir:root, output:join(root,'result'), signal:controller.signal,
  });
  await ready();
  controller.abort();
  await assert.rejects(pending, {name:'AbortError'});
  await check();
});

test('Mac launch probe reaps retained stdout before its deadline', {timeout:3000}, async t => {
  const {helper, check} = await fixture(t, 'done', true);
  t.after(resetReconstructionReadiness);
  const result = await reconstructionReadiness('darwin', {
    SCAN_TO_MAKE_MAC_RECONSTRUCT:helper, SCAN_TO_MAKE_LINUX_RECONSTRUCT:helper,
  });
  assert.equal(result.ok, false);
  await check();
});

test('a finished scan tool cannot leave a retained pipe until the job deadline', async t => {
  const {helper, root, check} = await fixture(t, 'done', true);
  const runner = createScanRunner({python:helper, blender:helper, toolPath:helper, timeoutMs:2000});
  await runner.run('measure', 'fixture', join(root,'out'), 'sidecar', new AbortController().signal);
  await check();
});

for (const platform of ['darwin','linux']) test('shutdown stops a readiness check while leaving its sibling alone on '+platform, {timeout:3000}, async t => {
  const {helper, ready, check} = await fixture(t, 'wait', true);
  t.after(resetReconstructionReadiness);
  const pending = reconstructionReadiness(platform, {
    SCAN_TO_MAKE_MAC_RECONSTRUCT:helper, SCAN_TO_MAKE_LINUX_RECONSTRUCT:helper,
  });
  await ready();
  await stopReadinessProbes();
  assert.equal((await pending).ok, false);
  await check();
});

test('Linux samples cancellation waits for its controller and removes a writer holding stdout', {timeout:4000}, async t => {
  const {helper, root, ready, check} = await fixture(t, 'graceful', true);
  const controller = new AbortController();
  const pending = linuxReconstructRunner(helper)({
    photosDir:root, masksDir:root, output:join(root,'out.usdz'), signal:controller.signal,
  });
  await ready();
  controller.abort();
  await assert.rejects(pending, {name:'AbortError'});
  assert.equal(await readFile(join(root, 'stopped'), 'utf8'), 'drained');
  await check();
});
