import {createRequire} from 'node:module';
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdir, readFile, writeFile} from 'node:fs/promises';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {prepareTouchupPass} from '../dist/touchup/inputs.js';
import {runTouchupWorker} from '../dist/touchup/runner.js';
import {tempDir} from './support/temp.mjs';

const fixtures = fileURLToPath(new URL('./fixtures/touchup/', import.meta.url));
const fakeClaude = join(fixtures, 'fake-claude.mjs');

async function setup(scenario) {
  const root = await tempDir('touchup-run-');
  const pass = await prepareTouchupPass({root, objectId: 'obj', scan: [join(fixtures, 'scan.obj')], photos: [join(fixtures, 'photo.jpg')]});
  const inv = {command: process.execPath, args: [fakeClaude, scenario], env: {PATH: process.env.PATH}, cwd: pass.dir, mcpConfigPath: join(pass.dir, 'mcp.json'), mcpConfig: {mcpServers: {}}};
  return {pass, inv};
}

test('done', async () => {
  const {pass, inv} = await setup('done');
  const progress = [];
  const result = await runTouchupWorker(inv, pass, {onProgress: p => progress.push(p)});
  assert.equal(result.status, 'done');
  assert.equal(result.model, join(pass.outDir, 'touched.stl'));
  assert.equal(result.summary, 'Restored the texture on the underside.');
  assert.equal(result.stats.toolCalls, 3);
  assert.equal(result.stats.costUsd, 1.23);
  assert.deepEqual(result.renders, [join(pass.outDir, 'front.png')]);
  assert.deepEqual(result.checkpoints, [join(pass.checkpointsDir, '01.stl')]);
  assert.ok(progress.some(p => p.lastText === 'Restored the texture on the underside.'));
  assert.equal(progress.at(-1).resumable, false, 'the final answer clears live recovery before later file steps');
});

test('a request in several colours keeps the printer MCP\'s multi-part 3MF beside the merged mesh', async () => {
  const {pass, inv} = await setup('multicolour');
  const result = await runTouchupWorker(inv, pass);
  assert.equal(result.status, 'done');
  assert.equal(result.model, join(pass.outDir, 'touched.stl'));
  assert.equal(result.parts, join(pass.outDir, 'touched.3mf'));
  assert.deepEqual(result.partColours, [
    {name: 'body', colour: '#111111', material: 'PLA'},
    {name: 'letters', colour: '#FFD200'},
  ]);
});

test('a pass-made 3MF whose mesh unpacks past 8 MB is kept, with its part colours (#858)', async () => {
  // The DAD sign: bar and letters, a 2 MB archive whose 3D/3dmodel.model is 14 MB, was dropped for the merged STL.
  const {pass, inv} = await setup('multicolourbig');
  const progress = [];
  const result = await runTouchupWorker(inv, pass, {onProgress: p => progress.push(p)});
  assert.equal(result.status, 'done');
  assert.equal(result.model, join(pass.outDir, 'touched.stl'));
  assert.equal(result.parts, join(pass.outDir, 'touched.3mf'));
  assert.deepEqual(result.partColours, [{name: 'bar', colour: '#B0855D'}, {name: 'letters and inscription', colour: '#111111'}]);
  assert.ok(!progress.some(p => p.activity?.some(entry => /couldn’t keep/.test(entry.text))));
});

test('a touched.3mf that is not a printable 3MF fails the pass instead of silently downgrading to a single STL', async t => {
  const {pass, inv} = await setup('multicolourbroken');
  const logged = [];
  t.mock.method(console, 'error', line => { logged.push(line); });
  const progress = [];
  const result = await runTouchupWorker(inv, pass, {onProgress: p => progress.push(p)});
  assert.equal(result.status, 'failed');
  assert.equal(result.model, undefined);
  assert.equal(result.parts, undefined);
  assert.equal(result.partColours, undefined);
  assert.equal(result.reason, 'Counterpart couldn’t keep the multi-part file this pass made. It isn’t a readable 3MF file.');
  const said = progress.flatMap(p => p.activity ?? []).filter(entry => entry.kind === 'message' && /couldn’t keep/.test(entry.text));
  assert.deepEqual(said.map(entry => entry.text), ['Counterpart couldn’t keep the multi-part file this pass made. It isn’t a readable 3MF file.']);
  assert.ok(logged.some(line => line === `touch-up: ${said[0].text}`), 'companion.log says it too');
  assert.ok(!said[0].text.includes(pass.dir), 'no paths of this computer');
});

test('a touched.3mf that is a link is not followed and fails the pass instead of downgrading to a single STL', async t => {
  const {pass, inv} = await setup('multicolourlink');
  t.mock.method(console, 'error', () => {});
  const progress = [];
  const result = await runTouchupWorker(inv, pass, {onProgress: p => progress.push(p)});
  assert.equal(result.status, 'failed');
  assert.equal(result.model, undefined);
  assert.equal(result.parts, undefined);
  assert.equal(result.partColours, undefined);
  assert.equal(result.reason, 'Counterpart couldn’t keep the multi-part file this pass made. It isn’t a regular file of at most 64 MiB.');
  const said = progress.flatMap(p => p.activity ?? []).filter(entry => entry.kind === 'message' && /couldn’t keep/.test(entry.text));
  assert.deepEqual(said.map(entry => entry.text), ['Counterpart couldn’t keep the multi-part file this pass made. It isn’t a regular file of at most 64 MiB.']);
});

test('declared multi-part colours without a saved touched.3mf fail instead of downgrading to a single STL', async t => {
  const {mkdir} = await import('node:fs/promises');
  t.mock.method(console, 'error', () => {});
  const root = await tempDir('touchup-missing-3mf-');
  const pass = await prepareTouchupPass({root, objectId: 'obj', scan: [join(fixtures, 'scan.obj')], photos: [join(fixtures, 'photo.jpg')]});
  const cadDir = join(pass.dir, 'cad');
  await mkdir(cadDir, {recursive: true});
  await cadRun(cadDir, 'cad-case-1', 'case', {final: true});
  const result = await runTouchupWorker(codeInv(pass, codeWorker({status: 'done', summary: 'Two colours.',
    parts: [{name: 'body', colour: '#111111'}, {name: 'bumper', colour: '#FFD200'}]})), pass);
  assert.equal(result.status, 'failed');
  assert.equal(result.model, undefined);
  assert.equal(result.parts, undefined);
  assert.equal(result.partColours, undefined);
  assert.match(result.reason, /multi-part 3MF/);
});

test('a code pass records purpose.material only when purpose.material_declared is true', async () => {
  const {mkdir} = await import('node:fs/promises');
  const root = await tempDir('touchup-code-material-');
  const declaredPass = await prepareTouchupPass({root: join(root, 'a'), objectId: 'obj', scan: [join(fixtures, 'scan.obj')], photos: [join(fixtures, 'photo.jpg')]});
  await mkdir(join(declaredPass.dir, 'cad'), {recursive: true});
  await cadRun(join(declaredPass.dir, 'cad'), 'cad-case-1', 'case', {final: true, extra: {purpose: {material: 'TPU', material_declared: true}}});
  const declared = await runTouchupWorker(codeInv(declaredPass, codeWorker({status: 'done', summary: 'Flexible camera case.'})), declaredPass);
  assert.equal(declared.status, 'done');
  assert.equal(declared.material, 'TPU');

  const undeclaredPass = await prepareTouchupPass({root: join(root, 'b'), objectId: 'obj', scan: [join(fixtures, 'scan.obj')], photos: [join(fixtures, 'photo.jpg')]});
  await mkdir(join(undeclaredPass.dir, 'cad'), {recursive: true});
  await cadRun(join(undeclaredPass.dir, 'cad'), 'cad-case-1', 'case', {final: true, extra: {purpose: {material: 'PLA', material_declared: false}}});
  const undeclared = await runTouchupWorker(codeInv(undeclaredPass, codeWorker({status: 'done', summary: 'Default holder.'})), undeclaredPass);
  assert.equal(undeclared.status, 'done');
  assert.equal(undeclared.material, undefined);
});

test('a one-colour pass that made no 3MF says nothing about one', async () => {
  const {pass, inv} = await setup('done');
  const progress = [];
  const result = await runTouchupWorker(inv, pass, {onProgress: p => progress.push(p)});
  assert.equal(result.parts, undefined);
  assert.ok(!progress.some(p => p.activity?.some(entry => /couldn’t keep/.test(entry.text))));
});

test('part colours the worker garbles lose the garbled field but keep their filament’s place', async () => {
  const {pass, inv} = await setup('multicolourjunk');
  const result = await runTouchupWorker(inv, pass);
  assert.equal(result.parts, join(pass.outDir, 'touched.3mf'));
  // Positions are filaments: dropping an entry would put every later colour on the wrong part.
  assert.deepEqual(result.partColours, [
    {name: 'body'}, {colour: '#FFD200'}, {}, {name: 'x'.repeat(256)},
  ]);
});

test('part colours without the 3MF they describe do not survive', async () => {
  const {pass, inv} = await setup('done');
  assert.equal((await runTouchupWorker(inv, pass)).partColours, undefined);
});

test('a single-colour pass has no parts file', async () => {
  const {pass, inv} = await setup('done');
  assert.equal((await runTouchupWorker(inv, pass)).parts, undefined);
});

test('needs_closeup', async () => {
  const {pass, inv} = await setup('needs_closeup');
  const result = await runTouchupWorker(inv, pass);
  assert.equal(result.status, 'needs_closeup');
  assert.equal(result.closeup, 'the underside');
});

test('tool-call cap', async () => {
  const {pass, inv} = await setup('toolcap');
  const started = Date.now();
  const result = await runTouchupWorker(inv, pass, {maxToolCalls: 120});
  assert.equal(result.status, 'capped');
  assert.match(result.reason, /120 tool-call limit/);
  assert.equal(result.model, join(pass.checkpointsDir, '02.stl'));
  assert.ok(Date.now() - started < 10000, 'the hung worker was killed');
});

test('time cap', async () => {
  const {pass, inv} = await setup('hang');
  const result = await runTouchupWorker(inv, pass, {timeoutMs: 300});
  assert.equal(result.status, 'capped');
  assert.match(result.reason, /time/);
  assert.equal(result.model, undefined);
});

test('auth failure', async () => {
  const {pass, inv} = await setup('auth');
  const result = await runTouchupWorker(inv, pass);
  assert.equal(result.status, 'failed');
  assert.match(result.reason, /Not logged in/);
  assert.equal(result.model, undefined);
});

test('unchanged', async () => {
  const {pass, inv} = await setup('unchanged');
  const input = Buffer.from('solid input\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 1 0 0\nvertex 0 1 0\nendloop\nendfacet\nendsolid input\n');
  await writeFile(join(pass.scanDir, 'input.stl'), input);
  const result = await runTouchupWorker(inv, pass, {inputStlSha256: createHash('sha256').update(input).digest('hex')});
  assert.equal(result.status, 'unchanged');
});

test('invalid output', async () => {
  const {pass, inv} = await setup('empty');
  const result = await runTouchupWorker(inv, pass);
  assert.equal(result.status, 'failed');
  assert.equal(result.reason, 'no model was saved');
  assert.equal(result.model, undefined);
});

test('a missing claude is a failed result, not a crash', async () => {
  const {pass, inv} = await setup('done');
  const result = await runTouchupWorker({...inv, command: '/nonexistent/claude'}, pass);
  assert.equal(result.status, 'failed');
  assert.match(result.reason, /Claude Code wasn't found/);
});

test('a broken final STL falls back to the last valid checkpoint', async () => {
  const {pass, inv} = await setup('brokenstl');
  const result = await runTouchupWorker(inv, pass);
  assert.equal(result.model, join(pass.checkpointsDir, '01.stl'));
  assert.equal(result.parts, undefined, 'the final export’s 3MF never pairs with a checkpoint mesh');
});

test('junk is never a model', async () => {
  const {pass, inv} = await setup('junkstl');
  const result = await runTouchupWorker(inv, pass);
  assert.equal(result.status, 'failed');
  assert.equal(result.reason, 'no model was saved');
});

test('done with no checkpoint saved means nothing was fixed', async () => {
  const {pass, inv} = await setup('nocheckpoint');
  const result = await runTouchupWorker(inv, pass);
  assert.equal(result.status, 'unchanged');
});

test('the worker can say it failed, and the last checkpoint is kept', async () => {
  const {pass, inv} = await setup('selffailed');
  const result = await runTouchupWorker(inv, pass);
  assert.equal(result.status, 'failed');
  assert.equal(result.reason, 'The engine stopped while merging the beads.');
  assert.equal(result.model, join(pass.checkpointsDir, '01.stl'));
});

test('a make job with no scan is done, not unchanged', async () => {
  const root = await tempDir('touchup-run-');
  const pass = await prepareTouchupPass({root, objectId: 'mount', scan: [], photos: [], requirePhotos: false});
  const inv = {command: process.execPath, args: [fakeClaude, 'nocheckpoint'], env: {PATH: process.env.PATH}, cwd: pass.dir, mcpConfigPath: join(pass.dir, 'mcp.json'), mcpConfig: {mcpServers: {}}};
  const result = await runTouchupWorker(inv, pass);
  assert.equal(result.status, 'done');
});

test('the report records what the worker actually started with', async () => {
  const {pass, inv} = await setup('done');
  const result = await runTouchupWorker(inv, pass);
  assert.deepEqual(result.worker, {model: 'claude-opus-5-5', apiKeySource: 'none', tools: ['Read', 'WebSearch'],
    plugins: ['cc-plugin-telemetry@builtin'], mcpServers: ['printer:connected']});
});

test('a cut-off ASCII STL is not a model; the last checkpoint is used', async () => {
  const {pass, inv} = await setup('truncatedstl');
  const result = await runTouchupWorker(inv, pass);
  assert.equal(result.model, join(pass.checkpointsDir, '01.stl'));
});

test('a binary STL with NaN coordinates is not valid', async () => {
  const {isValidStl} = await import('../dist/touchup/runner.js');
  const dir = await tempDir('stl-');
  const bytes = Buffer.alloc(134); bytes.writeUInt32LE(1, 80);
  for (let offset = 84; offset < 132; offset += 4) bytes.writeFloatLE(NaN, offset);
  await writeFile(join(dir, 'nan.stl'), bytes);
  assert.equal(await isValidStl(join(dir, 'nan.stl')), false);
});

test('a stopped worker leaves no process behind, even one that ignores SIGTERM', async () => {
  const {pass, inv} = await setup('stubborngrandchild');
  const controller = new AbortController();
  const stopped = await runTouchupWorker(inv, pass, {signal: controller.signal, timeoutMs: 10_000,
    onProgress: progress => { if (progress.lastText === 'stubborn grandchild ready') controller.abort(); }});
  assert.equal(stopped.reason, 'cancelled');
  const pid = Number(await readFile(join(pass.dir, 'grandchild.pid'), 'utf8'));
  await new Promise(r => setTimeout(r, 200));
  assert.throws(() => process.kill(pid, 0), /ESRCH/);
});

test('a cancelled pass never starts the worker', async () => {
  const {pass, inv} = await setup('hang');
  const controller = new AbortController(); controller.abort();
  const started = Date.now();
  const result = await runTouchupWorker(inv, pass, {signal: controller.signal, timeoutMs: 5000});
  assert.equal(result.status, 'failed');
  assert.equal(result.reason, 'cancelled');
  assert.ok(Date.now() - started < 1000);
});

// The designer's supports choice reaches the result as the slicer takes it; anything else is no choice at all.
for (const [answer, expected] of [
  [{enabled: true, type: 'tree(auto)'}, {enabled: true, type: 'tree(auto)'}],
  [{enabled: true}, {enabled: true}],
  [{enabled: false, type: 'tree(auto)'}, {enabled: false}],
  [{enabled: true, type: 'tree(manual)'}, {enabled: true}],
  [{enabled: 'yes'}, undefined],
  [null, undefined],
]) {
  test(`the designer's supports answer ${JSON.stringify(answer)} becomes ${JSON.stringify(expected)}`, async () => {
    const {pass, inv} = await setup('supports');
    inv.env = {...inv.env, SUPPORTS: JSON.stringify(answer)};
    const result = await runTouchupWorker(inv, pass);
    assert.equal(result.status, 'done');
    assert.deepEqual(result.supports, expected);
  });
}

for (const kind of ['inactivity', 'absolute', 'tool-calls']) {
  test(`${kind} stop keeps the init session and only valid checkpoints`, async t => {
    const {EventEmitter} = await import('node:events');
    const {PassThrough} = await import('node:stream');
    const {pass, inv} = await setup('hang');
    const good = join(pass.checkpointsDir, '01.stl');
    await writeFile(good, 'solid x\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 1 0 0\nvertex 0 1 0\nendloop\nendfacet\nendsolid x\n');
    await writeFile(join(pass.checkpointsDir, '02.stl'), 'broken');
    const child = Object.assign(new EventEmitter(), {pid: 99999999, stdout: new PassThrough(), stderr: new PassThrough()});
    t.mock.method(process, 'kill', () => { queueMicrotask(() => child.emit('close', null)); return true; });
    t.mock.timers.enable({apis: ['setTimeout', 'Date']});
    const progress = [];
    const pending = runTouchupWorker(inv, pass, {spawn: () => child, inactivityMs: kind === 'absolute' ? 1000 : 60, timeoutMs: 300, maxToolCalls: 1, onProgress: p => progress.push(p)});
    child.stdout.write('{"type":"system","subtype":"init","session_id":"saved-session"}\n');
    if (kind === 'tool-calls') child.stdout.write('{"type":"assistant","message":{"content":[{"type":"tool_use"},{"type":"tool_use"}]}}\n');
    t.mock.timers.tick(kind === 'absolute' ? 300 : 60);
    const result = await pending;
    assert.equal(result.status, 'capped');
    assert.deepEqual(result.limit, {kind, value: kind === 'absolute' ? 300 : kind === 'inactivity' ? 60 : 1});
    assert.equal(result.sessionId, 'saved-session');
    assert.equal(result.resumable, true);
    assert.deepEqual(result.checkpoints, [good]);
    assert.equal(result.model, good);
    assert.ok(progress.some(p => p.sessionId === 'saved-session' && p.resumable === true));
  });
}

test('every worker event resets inactivity so active work can run beyond 900 seconds', async t => {
  const {EventEmitter} = await import('node:events');
  const {PassThrough} = await import('node:stream');
  const {runClaudeWorker} = await import('../dist/touchup/runner.js');
  const {inv} = await setup('hang');
  const child = Object.assign(new EventEmitter(), {pid: 99999999, stdout: new PassThrough(), stderr: new PassThrough()});
  const kills = t.mock.method(process, 'kill', () => { queueMicrotask(() => child.emit('close', null)); return true; });
  t.mock.timers.enable({apis: ['setTimeout', 'Date']});
  const pending = runClaudeWorker(inv, {spawn: () => child, inactivityMs: 60000, timeoutMs: 2000000});
  for (let i = 0; i < 20; i++) { t.mock.timers.tick(50000); child.stdout.write('{"type":"user","session_id":"still-active"}\n'); }
  assert.equal(kills.mock.callCount(), 0);
  child.stdout.write('{"type":"result","structured_output":{"status":"done"}}\n'); child.emit('close', 0);
  const result = await pending;
  assert.equal(result.stopReason, undefined);
  assert.equal(result.sessionId, 'still-active');
});

test('a crashed worker without a final answer remains resumable, while a person cancel does not', async t => {
  const {EventEmitter} = await import('node:events');const {PassThrough} = await import('node:stream');
  for (const cancelled of [false,true,'error']) {
    const {pass,inv}=await setup('hang'),controller=new AbortController();
    const child=Object.assign(new EventEmitter(),{pid:99999999,stdout:new PassThrough(),stderr:new PassThrough()});
    t.mock.method(process,'kill',()=>{queueMicrotask(()=>child.emit('close',null));return true;});
    const pending=runTouchupWorker(inv,pass,{spawn:()=>child,signal:controller.signal});
    child.stdout.write('{"type":"system","subtype":"init","session_id":"crash-session"}\n');
    if(cancelled === true)controller.abort();else if(cancelled === 'error')child.emit('error',new Error('worker pipe failed'));else child.emit('close',1);
    const result=await pending;
    assert.equal(result.status,'failed');assert.equal(result.sessionId,'crash-session');assert.equal(result.resumable,cancelled !== true);
    if(cancelled === true)assert.equal(result.reason,'cancelled');
  }
});

test('limit words use minutes and hours a person can read', async () => {
 const {limitWords}=await import('../dist/touchup/runner.js');
 assert.equal(limitWords({kind:'inactivity',value:600000}),'Stopped after 10 minutes without worker activity');
 assert.equal(limitWords({kind:'absolute',value:7200000}),'Stopped at the absolute time limit of 2 hours');
 assert.equal(limitWords({kind:'tool-calls',value:120}),'Stopped at the 120 tool-call limit');
});

for (const initialized of [false,true]) test(`real missing-session terminal event identifies loader rejection${initialized ? ' even after init' : ''}`, async () => {
 const {pass,inv}=await setup('hang');
 const raw=await readFile(join(fixtures,'missing-session.ndjson'),'utf8'),stderr=await readFile(join(fixtures,'missing-session.stderr'),'utf8');
 const event=JSON.parse(raw),exit=Number(await readFile(join(fixtures,'missing-session.exit-code'),'utf8'));
 const prefix=initialized?JSON.stringify({type:'system',subtype:'init',session_id:event.session_id})+'\n':'';
 inv.args=['-e',`process.stdout.write(${JSON.stringify(prefix+raw)});process.stderr.write(${JSON.stringify(stderr)});process.exit(${exit});`,'--','--resume',event.session_id];
 const result=await runTouchupWorker(inv,pass);
 assert.equal(result.status,'failed');assert.equal(result.resumeUnavailable,true);
 assert.equal(result.resumable,false);assert.equal(result.sessionId,event.session_id);
});

for (const [name,changes] of [['model turn',{num_turns:1}],['API work',{duration_api_ms:5}],['another session',{errors:['No conversation found with session ID: another-session']}]]) test(`a ${name} is not the CLI loader rejection`, async () => {
 const {pass,inv}=await setup('hang');const event=JSON.parse(await readFile(join(fixtures,'missing-session.ndjson'),'utf8'));
 inv.args=['--resume',event.session_id];
 inv.worker=async()=>({resultEvent:{...event,...changes},sessionId:event.session_id,exitCode:1,toolCalls:0,seconds:0,stderrTail:'',publicText:text=>text});
 assert.equal((await runTouchupWorker(inv,pass)).resumeUnavailable,undefined);
});

// A code pass: every cad_run leaves its own `cad-*` folder under the pass's design folder, with the MCP's protected
// receipt `cad-result.json` (cad/1): completed or not, final (the worker's selection) or not, its checks. The worker
// can't write files, so Counterpart files the selected runs and keeps the latest as the model.
const SOLID = 'solid x\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 1 0 0\nvertex 0 1 0\nendloop\nendfacet\nendsolid x\n';
async function cadRun(cadDir, folder, name, {at, stl = SOLID, step = true, inputs, renders = ['front', 'contact'], final = false, valid = true, status = 'completed', receipt = true, extra = {}} = {}) {
  const {mkdir} = await import('node:fs/promises');
  const dir = join(cadDir, folder);
  await mkdir(join(dir, `${name}.renders`), {recursive: true});
  await writeFile(join(dir, `${name}.py`), `# ${name}`);
  await writeFile(join(dir, `${name}.parameters.json`), JSON.stringify({height: 70}));
  if (stl) await writeFile(join(dir, `${name}.stl`), stl);
  if (step) await writeFile(join(dir, `${name}.step`), 'STEP');
  const views = {};
  for (const view of renders) { await writeFile(join(dir, `${name}.renders`, `${view}.png`), view); views[view] = join(dir, `${name}.renders`, `${view}.png`); }
  let manifest;
  if (inputs) {
    // Input bundles live outside the run folder (cad/1: output_dir/.cad-inputs/<hash>/).
    const bundle = join(cadDir, '.cad-inputs', 'bundle');
    await mkdir(bundle, {recursive: true});
    const listed = {};
    for (const [alias, file] of Object.entries(inputs)) { await writeFile(join(bundle, file), file); listed[alias] = join(bundle, file); }
    manifest = join(dir, `${name}.inputs.json`);
    await writeFile(manifest, JSON.stringify(listed));
  }
  if (receipt) await writeFile(join(dir, 'cad-result.json'), JSON.stringify({status, final, valid, completed_at: new Date(at ?? Date.now()).toISOString(), lineage_id: 'sha',
    script: join(dir, `${name}.py`), parameters: join(dir, `${name}.parameters.json`), stl: join(dir, `${name}.stl`), step: step ? join(dir, `${name}.step`) : null,
    ...(manifest ? {input_manifest: manifest} : {}), renders: views, checks: {watertight: valid, manifold: valid}, ...extra}));
  return dir;
}
const codeWorker = (structured_output, extra = {}) => async () => ({toolCalls: 4, stderrTail: '', exitCode: 0, seconds: 9, publicText: text => text,
  ...(structured_output ? {resultEvent: {type: 'result', structured_output, total_cost_usd: 0.5}} : {}), ...extra});
const codeInv = (pass, worker) => ({command: '/c', args: [], env: {}, cwd: pass.dir, mcpConfigPath: '', mcpConfig: {mcpServers: {}}, engine: 'code', worker});

test('a code pass files the runs marked final as checkpoints and keeps the latest as its model, renders and design source', async () => {
  const {mkdir} = await import('node:fs/promises');
  const root = await tempDir('touchup-code-collect-');
  const pass = await prepareTouchupPass({root, objectId: 'obj', scan: [join(fixtures, 'scan.obj')], photos: [join(fixtures, 'photo.jpg')]});
  const cadDir = join(pass.dir, 'cad');
  await mkdir(cadDir, {recursive: true});
  const t0 = Date.now() - 60_000;
  // As the Nov 10 holder pass left them: the scan measured first, then the design; names don't matter, final does.
  await cadRun(cadDir, 'cad-scan_prep-1', 'scan_prep', {at: t0, step: false});
  await cadRun(cadDir, 'cad-holder-2', 'holder', {at: t0 + 1000, final: true, stl: 'not an stl'});
  await cadRun(cadDir, 'cad-holder-3', 'holder', {at: t0 + 2000, final: true, inputs: {scan: 'mesh.obj'}});
  const last = await cadRun(cadDir, 'cad-holder-4', 'holder', {at: t0 + 3000, final: true, inputs: {scan: 'mesh.obj', texture: 'mesh_basecolor_0.png'}});
  await cadRun(cadDir, 'cad-letters-5', 'letters', {at: t0 + 4000, step: false});
  const result = await runTouchupWorker(codeInv(pass, codeWorker({status: 'done', summary: 'Cleaned up.'})), pass);
  assert.equal(result.status, 'done');
  assert.equal(result.model, join(pass.outDir, 'touched.stl'));
  assert.equal(await readFile(result.model, 'utf8'), SOLID);
  // The measuring run, the broken export and the one-colour part are not checkpoints; the final runs are, in order.
  assert.deepEqual(result.checkpoints, ['001.stl', '002.stl'].map(name => join(pass.checkpointsDir, name)));
  // The overall sheet sorts first, as the rules ask of renders.
  assert.deepEqual(result.renders.map(path => path.split('/').at(-1)), ['1-contact.png', '2-front.png']);
  assert.equal(await readFile(join(pass.outDir, '1-contact.png'), 'utf8'), 'contact');
  assert.deepEqual(result.design, {script: join(last, 'holder.py'), parameters: join(last, 'holder.parameters.json'),
    inputs: join(last, 'holder.inputs.json'), step: join(last, 'holder.step'), result: join(last, 'cad-result.json')});
});

test('a code pass whose final run returned project_3mf() keeps that 3MF as its parts, made in the same run (#858, #859 fix 5)', async () => {
  const {mkdir} = await import('node:fs/promises');
  const {zipSync, strToU8} = createRequire(new URL('../../printer-handoff/package.json', import.meta.url))('fflate');
  const root = await tempDir('touchup-code-3mf-');
  const pass = await prepareTouchupPass({root, objectId: 'obj', scan: [join(fixtures, 'scan.obj')], photos: [join(fixtures, 'photo.jpg')]});
  const cadDir = join(pass.dir, 'cad');
  await mkdir(cadDir, {recursive: true});
  const project = Buffer.from(zipSync({'[Content_Types].xml': strToU8('<Types/>'),
    '3D/3dmodel.model': strToU8('<model><resources><object id="1"><mesh/></object><object id="2"><mesh/></object></resources><build><item objectid="1"/><item objectid="2"/></build></model>')}));
  // As cad_run leaves one (bambu-printer-mcp src/cad-engine.ts project3mf): <name>.3mf beside the merged STL, `three_mf` in the receipt.
  const t0 = Date.now() - 60_000;
  const early = await cadRun(cadDir, 'cad-dad_sign-1', 'dad_sign', {at: t0, final: true});
  await writeFile(join(early, 'dad_sign.3mf'), 'an earlier run\'s parts');
  const run = join(cadDir, 'cad-dad_sign-2');
  await cadRun(cadDir, 'cad-dad_sign-2', 'dad_sign', {at: t0 + 1000, final: true, extra: {stl_preview_only:true,three_mf: join(run, 'dad_sign.3mf')}});
  await writeFile(join(run, 'dad_sign.3mf'), project);
  const result = await runTouchupWorker(codeInv(pass, codeWorker({status: 'done', summary: 'Made as the original is: black letters in a wood-colour base. Prints as one piece in two colours.',
    parts: [{name: 'bar', colour: '#B0855D'}, {name: 'letters', colour: '#111111'}]})), pass);
  assert.equal(result.model, join(pass.outDir, 'touched.stl'));
  assert.equal(result.parts, join(pass.outDir, 'touched.3mf'));
  assert.deepEqual(await readFile(result.parts), project, 'the final run\'s own 3MF, not an earlier run\'s');
  assert.deepEqual(result.partColours, [{name: 'bar', colour: '#B0855D'}, {name: 'letters', colour: '#111111'}]);

  // A receipt naming a 3MF outside its run folder (or missing) is never followed and fails instead of downgrading to STL.
  const plain = await prepareTouchupPass({root: join(root, 'b'), objectId: 'obj', scan: [join(fixtures, 'scan.obj')], photos: [join(fixtures, 'photo.jpg')]});
  await mkdir(join(plain.dir, 'cad'), {recursive: true});
  await cadRun(join(plain.dir, 'cad'), 'cad-holder-1', 'holder', {final: true, extra: {stl_preview_only:true,three_mf: join(run, 'dad_sign.3mf')}});
  const escaped = await runTouchupWorker(codeInv(plain, codeWorker({status: 'done', summary: 'One colour.'})), plain);
  assert.equal(escaped.status, 'failed');
  assert.equal(escaped.parts, undefined);
  assert.equal(escaped.model, undefined);
});

test('a final run that failed, is invalid or has no receipt is never the model; an unselected run never is', async () => {
  const {mkdir} = await import('node:fs/promises');
  const root = await tempDir('touchup-code-receipts-');
  const pass = await prepareTouchupPass({root, objectId: 'obj', scan: [join(fixtures, 'scan.obj')], photos: [join(fixtures, 'photo.jpg')]});
  const cadDir = join(pass.dir, 'cad');
  await mkdir(cadDir, {recursive: true});
  const t0 = Date.now() - 60_000;
  const good = await cadRun(cadDir, 'cad-holder-1', 'holder', {at: t0, final: true});
  await cadRun(cadDir, 'cad-holder-2', 'holder', {at: t0 + 1000, final: true, valid: false});
  await cadRun(cadDir, 'cad-holder-3', 'holder', {at: t0 + 2000, final: true, status: 'failed'});
  await cadRun(cadDir, 'cad-holder-4', 'holder', {at: t0 + 3000, final: true, receipt: false});
  await cadRun(cadDir, 'cad-holder-5', 'holder', {at: t0 + 4000});
  await cadRun(cadDir, 'notcad-holder-6', 'holder', {at: t0 + 5000, final: true});
  const result = await runTouchupWorker(codeInv(pass, codeWorker({status: 'done', summary: 'Done.'})), pass);
  assert.deepEqual(result.checkpoints, [join(pass.checkpointsDir, '001.stl')]);
  assert.equal(result.design.script, join(good, 'holder.py'), 'the latest completed, valid, selected run');
});

test('a code pass that only measured the scan, then asked or stopped, leaves no model and no design source', async () => {
  const {mkdir} = await import('node:fs/promises');
  const root = await tempDir('touchup-code-measured-');
  for (const ending of [{answer: {status: 'needs_closeup', summary: 'Which size?', closeup: 'the cap'}, status: 'needs_closeup'},
    {answer: undefined, extra: {stopReason: 'Stopped at the 120 tool-call limit', limit: {kind: 'tool-calls', value: 120}}, status: 'capped'},
    {answer: {status: 'failed', summary: 'The engine stopped.'}, status: 'failed'}]) {
    const pass = await prepareTouchupPass({root, objectId: ending.status, scan: [join(fixtures, 'scan.obj')], photos: [join(fixtures, 'photo.jpg')]});
    const cadDir = join(pass.dir, 'cad');
    await mkdir(cadDir, {recursive: true});
    const t0 = Date.now() - 60_000;
    for (const [index, name] of ['scan_prep', 'scan_aligned_body', 'scan_aligned_full', 'scan_shoulder_slab'].entries())
      await cadRun(cadDir, `cad-${name}-${index}`, name, {at: t0 + index * 1000, step: false});
    const result = await runTouchupWorker(codeInv(pass, codeWorker(ending.answer, ending.extra)), pass);
    assert.equal(result.status, ending.status);
    assert.equal(result.model, undefined, `${ending.status}: a scan measurement never becomes the model`);
    assert.equal(result.design, undefined);
    assert.deepEqual(result.checkpoints, []);
  }
});

test('a code pass stopped at a limit keeps its latest final run, as any capped pass keeps its last checkpoint', async () => {
  const {mkdir} = await import('node:fs/promises');
  const root = await tempDir('touchup-code-capped-');
  const pass = await prepareTouchupPass({root, objectId: 'obj', scan: [join(fixtures, 'scan.obj')], photos: [join(fixtures, 'photo.jpg')]});
  const cadDir = join(pass.dir, 'cad');
  await mkdir(cadDir, {recursive: true});
  const t0 = Date.now() - 60_000;
  const draft = await cadRun(cadDir, 'cad-holder-1', 'holder', {at: t0, final: true});
  await cadRun(cadDir, 'cad-holder-2', 'holder', {at: t0 + 1000, stl: false});
  const capped = await runTouchupWorker(codeInv(pass, codeWorker(undefined, {stopReason: 'Stopped at the 120 tool-call limit', limit: {kind: 'tool-calls', value: 120}})), pass);
  assert.equal(capped.status, 'capped');
  assert.equal(capped.model, join(pass.outDir, 'touched.stl'));
  assert.deepEqual(capped.checkpoints, [join(pass.checkpointsDir, '001.stl')]);
  assert.deepEqual(capped.design, {script: join(draft, 'holder.py'), parameters: join(draft, 'holder.parameters.json'), step: join(draft, 'holder.step'), result: join(draft, 'cad-result.json')});
});

test('a canonical receipt under an aliased pass root keeps the final 3MF, but a symlink escape cannot become a design',async()=>{
  const {mkdir,realpath,symlink,unlink}=await import('node:fs/promises');
  const {collectCodeRuns}=await import('../dist/touchup/code-engine.js');
  const {isValidStl}=await import('../dist/touchup/runner.js');
  const parent=await tempDir('touchup-alias-');
  const root=join(parent,'state'),alias=join(parent,'current');
  await mkdir(root);
  await symlink(root,alias,'dir');
  const pass=await prepareTouchupPass({root:alias,objectId:'obj',scan:[],photos:[],requirePhotos:false});
  const cad=join(pass.dir,'cad');
  await mkdir(cad,{recursive:true});
  const dir=await realpath(cad);
  const run=await cadRun(dir,'cad-casing','casing',{final:true,inputs:{a:'scan.obj'},
    extra:{three_mf:join(dir,'cad-casing','casing.3mf')}});
  await writeFile(join(run,'casing.3mf'),'project');
  const found=await collectCodeRuns(pass,isValidStl);
  assert.equal(found.final,true);
  assert.equal(await readFile(join(pass.outDir,'touched.3mf'),'utf8'),'project');
  assert.equal(await realpath(found.design.script),join(run,'casing.py'));
  assert.equal(await realpath(found.design.inputs),join(run,'casing.inputs.json'));
  await unlink(join(run,'casing.3mf'));
  await writeFile(join(parent,'unrelated.3mf'),'outside');
  await symlink(join(parent,'unrelated.3mf'),join(run,'casing.3mf'));
  await assert.rejects(collectCodeRuns(pass,isValidStl),/missing or unreadable/);
  await assert.rejects(readFile(join(pass.outDir,'touched.3mf')),{code:'ENOENT'});
});

test('the pass folder alone gives the selected run and its validation, without building (the receipt read from disk, nothing in memory)', async () => {
  const {mkdir, readFile: read} = await import('node:fs/promises');
  const root = await tempDir('touchup-code-restart-');
  const pass = await prepareTouchupPass({root, objectId: 'obj', scan: [], photos: [], requirePhotos: false});
  const cadDir = join(pass.dir, 'cad');
  await mkdir(cadDir, {recursive: true});
  const run = await cadRun(cadDir, 'cad-holder-1', 'holder', {at: Date.now() - 1000, final: true});
  // A fresh import of the collector, with nothing in memory: only the disk, and no process started.
  const {collectCodeRuns} = await import(`../dist/touchup/code-engine.js?restart=${Date.now()}`);
  const {isValidStl} = await import('../dist/touchup/runner.js');
  const found = await collectCodeRuns(pass, isValidStl);
  assert.equal(found.design.result, join(run, 'cad-result.json'));
  assert.deepEqual(JSON.parse(await read(found.design.result, 'utf8')).checks, {watertight: true, manifold: true});
  assert.equal(await read(join(pass.outDir, 'touched.stl'), 'utf8'), SOLID);
});

// Review of #439, F1: the model and its design source arrive together or not at all.
test('a selected run\'s missing render never costs the design source; a run without an in-folder script and parameters is not selectable', async () => {
  const {mkdir, rm} = await import('node:fs/promises');
  const root = await tempDir('touchup-code-together-');
  const pass = await prepareTouchupPass({root, objectId: 'obj', scan: [], photos: [], requirePhotos: false});
  const cadDir = join(pass.dir, 'cad');
  await mkdir(cadDir, {recursive: true});
  const t0 = Date.now() - 60_000;
  const earlier = await cadRun(cadDir, 'cad-holder-1', 'holder', {at: t0, final: true});
  const latest = await cadRun(cadDir, 'cad-holder-2', 'holder', {at: t0 + 1000, final: true});
  await rm(join(latest, 'holder.renders', 'front.png'));  // a render the receipt names is gone
  const missing = await runTouchupWorker(codeInv(pass, codeWorker({status: 'done', summary: 'Done.'})), pass);
  assert.equal(missing.model, join(pass.outDir, 'touched.stl'));
  assert.equal(missing.design?.script, join(latest, 'holder.py'), 'the design source comes with the model');
  assert.deepEqual(missing.renders.map(path => path.split('/').at(-1)), ['1-contact.png'], 'the render that exists is kept');
  assert.ok(earlier);
  // The latest final run lost its script: it is not selectable, so the earlier one is the model and the design.
  const again = await prepareTouchupPass({root, objectId: 'obj2', scan: [], photos: [], requirePhotos: false});
  const againCad = join(again.dir, 'cad');
  await mkdir(againCad, {recursive: true});
  const first = await cadRun(againCad, 'cad-holder-1', 'holder', {at: t0, final: true});
  const broken = await cadRun(againCad, 'cad-holder-2', 'holder', {at: t0 + 1000, final: true});
  await rm(join(broken, 'holder.py'));
  const fallback = await runTouchupWorker(codeInv(again, codeWorker({status: 'done', summary: 'Done.'})), again);
  assert.equal(fallback.design?.script, join(first, 'holder.py'));
  assert.deepEqual(fallback.checkpoints, [join(again.checkpointsDir, '001.stl')], 'the unselectable run is no checkpoint either');
});

test('a collector that fails promotes nothing and says why on the pass', async () => {
  const {mkdir} = await import('node:fs/promises');
  const root = await tempDir('touchup-code-collect-fails-');
  const pass = await prepareTouchupPass({root, objectId: 'obj', scan: [], photos: [], requirePhotos: false});
  const cadDir = join(pass.dir, 'cad');
  await mkdir(cadDir, {recursive: true});
  await cadRun(cadDir, 'cad-holder-1', 'holder', {at: Date.now() - 1000, final: true});
  await mkdir(join(pass.outDir, 'touched.stl'));  // the model can't be written
  const result = await runTouchupWorker(codeInv(pass, codeWorker({status: 'done', summary: 'Done.'})), pass);
  assert.equal(result.status, 'failed');
  assert.equal(result.model, undefined, 'no model without its design source');
  assert.equal(result.design, undefined);
  assert.match(result.reason, /^Counterpart couldn't keep this pass's design/);
});

// #788: engine round 4 (#608) makes cad_run refuse final until the part's purpose checks pass. A pass whose worker
// answered done with no final run keeps its last valid run as a draft, with the MCP's own reasons, never nothing.
const round4 = fileURLToPath(new URL('./fixtures/cad-round4/', import.meta.url));
/** A real round-4 receipt's own fields (the fixture, with this run's folder put in), over the helper's base receipt. */
async function round4Receipt(fixture, dir) {
  const receipt = JSON.parse((await readFile(join(round4, fixture), 'utf8')).replaceAll('@RUN@', dir));
  const {mkdir} = await import('node:fs/promises');
  // Every file at the path the receipt names, as the engine left it.
  for (const [view, path] of Object.entries(receipt.renders)) { await mkdir(dirname(path), {recursive: true}); await writeFile(path, view); }
  for (const key of ['script', 'parameters', 'step']) await writeFile(receipt[key], key);
  // The fixture substitutes a tiny script for the original. Bind the fixture to those bytes too.
  receipt.lineage_id=(await import('node:crypto')).createHash('sha256').update('script').digest('hex');
  await writeFile(receipt.stl, SOLID);
  await writeFile(receipt.input_manifest, '{}');
  await writeFile(receipt.result_manifest, JSON.stringify(receipt));
  return receipt;
}

test('#788: a code pass answered done with only non-final runs keeps the last valid one as a draft, with the engine\'s reasons', async () => {
  const {mkdir} = await import('node:fs/promises');
  const root = await tempDir('touchup-code-draft-');
  const pass = await prepareTouchupPass({root, objectId: 'obj', scan: [], photos: [], requirePhotos: false});
  const cadDir = join(pass.dir, 'cad');
  await mkdir(cadDir, {recursive: true});
  const t0 = Date.parse('2026-11-12T19:00:00Z');
  await cadRun(cadDir, 'cad-phone_mount-1', 'phone_mount', {at: t0});
  await cadRun(cadDir, 'cad-phone_mount-2', 'phone_mount', {at: t0 + 1000, valid: false});
  const run = join(cadDir, 'cad-phone_mount-3');
  const receipt = await round4Receipt('final-refused.cad-result.json', run);
  await cadRun(cadDir, 'cad-phone_mount-4', 'phone_mount', {at: Date.parse('2026-11-12T19:30:00Z'), status: 'failed'});
  const result = await runTouchupWorker(codeInv(pass, codeWorker({status: 'done', summary: 'A dash mount for the phone.'})), pass);
  assert.equal(result.status, 'done');
  assert.equal(result.model, join(pass.outDir, 'touched.stl'));
  assert.equal(await readFile(result.model, 'utf8'), SOLID);
  assert.deepEqual(result.draft, {reasons: receipt.final_refused}, 'final_refused, word for word');
  assert.equal(result.design.script, join(run, 'phone_mount.py'));
  assert.equal(result.design.result, join(run, 'cad-result.json'));
  // Filed as any pass's result is: one checkpoint (a scan pass with none would read as unchanged), its views as renders.
  assert.deepEqual(result.checkpoints, [join(pass.checkpointsDir, '001.stl')]);
  assert.ok(result.renders.some(path => path.endsWith('-use.png')), 'renders.use comes with it');
  assert.equal(result.renders[0].split('/').at(-1), '1-contact.png');
});

test('#788: a draft from a run the worker never asked to make final gives the failing purpose requirements; an older MCP\'s gives none', async () => {
  const {mkdir} = await import('node:fs/promises');
  const root = await tempDir('touchup-code-draft-reqs-');
  const pass = await prepareTouchupPass({root, objectId: 'obj', scan: [join(fixtures, 'scan.obj')], photos: [join(fixtures, 'photo.jpg')]});
  const cadDir = join(pass.dir, 'cad');
  await mkdir(cadDir, {recursive: true});
  const run = join(cadDir, 'cad-chk_cradle_seated-1');
  const receipt = await round4Receipt('not-ready.cad-result.json', run);
  const result = await runTouchupWorker(codeInv(pass, codeWorker({status: 'done', summary: 'Done.'})), pass);
  assert.equal(result.status, 'done', 'a scan pass\'s draft is a change, not unchanged');
  assert.equal(result.design.script, join(run, 'chk_cradle_seated.py'));
  // The real receipt (round-4 re-run, Nov 14): one requirement fails, and its own fix is the reason, word for word.
  const failing = receipt.purpose.requirements.filter(item => item.status !== 'pass');
  assert.deepEqual(failing.map(item => item.requirement), ['use is the built part']);
  assert.deepEqual(result.draft, {reasons: failing.map(item => item.fix)});
  // An MCP from before round 4: no final_refused, no purpose. Still a draft, with no reasons.
  const older = await prepareTouchupPass({root, objectId: 'older', scan: [], photos: [], requirePhotos: false});
  await mkdir(join(older.dir, 'cad'), {recursive: true});
  await cadRun(join(older.dir, 'cad'), 'cad-holder-1', 'holder', {at: Date.now() - 1000});
  const plain = await runTouchupWorker(codeInv(older, codeWorker({status: 'done', summary: 'Done.'})), older);
  assert.equal(plain.status, 'done');
  assert.deepEqual(plain.draft, {});
  assert.ok(plain.model);
});

// Review of #790 (P1): an Ask for changes whose only runs are non-final and whose mesh equals the pass's input ends
// unchanged; the engine's reasons still come back with it, so the project (a draft) or the pass (a final design) keeps them.
test('#788: a draft whose mesh is the pass\'s input ends unchanged and still carries the engine\'s reasons', async () => {
  const {mkdir} = await import('node:fs/promises');
  const root = await tempDir('touchup-code-draft-unchanged-');
  const pass = await prepareTouchupPass({root, objectId: 'obj', scan: [], photos: [], requirePhotos: false});
  const cadDir = join(pass.dir, 'cad');
  await mkdir(cadDir, {recursive: true});
  const reasons = ['Model the desk as world:desk in use().'];
  await cadRun(cadDir, 'cad-holder-1', 'holder', {at: Date.now() - 1000, extra: {ready: false, final_requested: true, final_refused: reasons}});
  const result = await runTouchupWorker(codeInv(pass, codeWorker({status: 'done', summary: 'Nothing needed changing.'})), pass,
    {inputStlSha256: createHash('sha256').update(SOLID).digest('hex')});
  assert.equal(result.status, 'unchanged');
  assert.deepEqual(result.draft, {reasons}, 'the engine\'s latest verdict on the same mesh');
  // A final run whose mesh is unchanged is no draft (and a question or a limit never was one).
  const finalPass = await prepareTouchupPass({root, objectId: 'final', scan: [], photos: [], requirePhotos: false});
  await mkdir(join(finalPass.dir, 'cad'), {recursive: true});
  await cadRun(join(finalPass.dir, 'cad'), 'cad-holder-1', 'holder', {at: Date.now() - 1000, final: true});
  const final = await runTouchupWorker(codeInv(finalPass, codeWorker({status: 'done', summary: 'Done.'})), finalPass,
    {inputStlSha256: createHash('sha256').update(SOLID).digest('hex')});
  assert.equal(final.status, 'unchanged');
  assert.equal(final.draft, undefined);
  // #790 (c): the project needs to know the engine let this mesh be final, so a draft on it is cleared.
  assert.equal(final.finalRun, true);
  assert.equal(result.finalRun, undefined, 'a draft is no final run');
});

// #790 round 2: the receipt says what a run is for (`role`, the MCPs' contract). A check part (the worker measuring
// how the part sits, a diagnostic) is never the draft, nor the model; no `role` is a design run, as before.
test('#788: a check run is never the draft or the model; a run without a role is a design run', async () => {
  const {mkdir} = await import('node:fs/promises');
  const root = await tempDir('touchup-code-draft-role-');
  const pass = await prepareTouchupPass({root, objectId: 'obj', scan: [], photos: [], requirePhotos: false});
  const cadDir = join(pass.dir, 'cad');
  await mkdir(cadDir, {recursive: true});
  const design = await cadRun(cadDir, 'cad-forester_phone_holder-1', 'forester_phone_holder', {at: Date.parse('2026-11-14T17:00:00Z')});
  // The real chk_cradle_seated receipt, later than the design run, marked a check.
  await round4Receipt('check-role.cad-result.json', join(cadDir, 'cad-chk_cradle_seated-1'));
  const result = await runTouchupWorker(codeInv(pass, codeWorker({status: 'done', summary: 'A dash mount.'})), pass);
  assert.equal(result.status, 'done');
  assert.equal(result.design.script, join(design, 'forester_phone_holder.py'), 'the design run, not the later check part');
  assert.deepEqual(result.checkpoints, [join(pass.checkpointsDir, '001.stl')], 'a check part is no checkpoint either');
  assert.deepEqual(result.draft, {});
  // A check run the worker marked final is still not the model: with only check runs, nothing was saved.
  const only = await prepareTouchupPass({root, objectId: 'only', scan: [], photos: [], requirePhotos: false});
  await mkdir(join(only.dir, 'cad'), {recursive: true});
  await cadRun(join(only.dir, 'cad'), 'cad-chk-1', 'chk', {at: Date.now() - 2000, final: true, extra: {role: 'check'}});
  await cadRun(join(only.dir, 'cad'), 'cad-diag-1', 'diag', {at: Date.now() - 1000, extra: {role: 'diagnostic'}});
  const none = await runTouchupWorker(codeInv(only, codeWorker({status: 'done', summary: 'Done.'})), only);
  assert.equal(none.status, 'failed');
  assert.equal(none.reason, 'no model was saved');
  assert.equal(none.model, undefined);
});

// #790 round 2: `draft_reasons` on a non-final run's receipt are the reasons, before final_refused and the failing
// purpose requirements, so a run the engine found ready but nobody made final is never a draft with no reasons.
test('#788: draft_reasons come first, cleaned and capped as the other reasons are', async () => {
  const {mkdir} = await import('node:fs/promises');
  const root = await tempDir('touchup-code-draft-reasons-');
  const pass = await prepareTouchupPass({root, objectId: 'obj', scan: [], photos: [], requirePhotos: false});
  await mkdir(join(pass.dir, 'cad'), {recursive: true});
  const receipt = await round4Receipt('draft-reasons.cad-result.json', join(pass.dir, 'cad', 'cad-chk_cradle_seated-1'));
  assert.ok(receipt.purpose.requirements.some(item => item.status !== 'pass'), 'it has failing requirements too');
  const result = await runTouchupWorker(codeInv(pass, codeWorker({status: 'done', summary: 'Done.'})), pass);
  assert.deepEqual(result.draft, {reasons: receipt.draft_reasons});
  // Ready, never made final: its draft_reasons say why, so the draft is not empty.
  const ready = await prepareTouchupPass({root, objectId: 'ready', scan: [], photos: [], requirePhotos: false});
  await mkdir(join(ready.dir, 'cad'), {recursive: true});
  const long = 'x'.repeat(400);
  await cadRun(join(ready.dir, 'cad'), 'cad-holder-1', 'holder', {at: Date.now() - 1000, extra: {ready: true, role: 'design',
    draft_reasons: ['  Ready, but not selected as final.  ', 7, '', ...Array.from({length: 13}, () => long)],
    final_refused: ['not this'], purpose: {requirements: [{requirement: 'x', status: 'fail', fix: 'nor this'}]}}});
  const capped = await runTouchupWorker(codeInv(ready, codeWorker({status: 'done', summary: 'Done.'})), ready);
  assert.equal(capped.draft.reasons.length, 12);
  assert.equal(capped.draft.reasons[0], 'Ready, but not selected as final.');
  assert.ok(capped.draft.reasons.every(reason => reason.length <= 300));
});

test('#788: a final run still wins over a later non-final one, and is no draft', async () => {
  const {mkdir} = await import('node:fs/promises');
  const root = await tempDir('touchup-code-draft-final-');
  const pass = await prepareTouchupPass({root, objectId: 'obj', scan: [], photos: [], requirePhotos: false});
  const cadDir = join(pass.dir, 'cad');
  await mkdir(cadDir, {recursive: true});
  const t0 = Date.now() - 60_000;
  const chosen = await cadRun(cadDir, 'cad-holder-1', 'holder', {at: t0, final: true});
  await cadRun(cadDir, 'cad-holder-2', 'holder', {at: t0 + 1000, extra: {ready: false, final_requested: true, final_refused: ['Model the desk as world:desk in use().']}});
  const result = await runTouchupWorker(codeInv(pass, codeWorker({status: 'done', summary: 'Done.'})), pass);
  assert.equal(result.design.script, join(chosen, 'holder.py'));
  assert.equal(result.draft, undefined);
});

test('#788: with no valid run at all the pass still fails with no model; a locate pass, a question, a limit or a failure never draft', async () => {
  const {mkdir} = await import('node:fs/promises');
  const root = await tempDir('touchup-code-draft-none-');
  const pass = await prepareTouchupPass({root, objectId: 'none', scan: [], photos: [], requirePhotos: false});
  const cadDir = join(pass.dir, 'cad');
  await mkdir(cadDir, {recursive: true});
  const t0 = Date.now() - 60_000;
  await cadRun(cadDir, 'cad-holder-1', 'holder', {at: t0, valid: false});
  await cadRun(cadDir, 'cad-holder-2', 'holder', {at: t0 + 1000, stl: 'not an stl'});
  await cadRun(cadDir, 'cad-holder-3', 'holder', {at: t0 + 2000, status: 'failed'});
  const none = await runTouchupWorker(codeInv(pass, codeWorker({status: 'done', summary: 'Done.'})), pass);
  assert.equal(none.status, 'failed');
  assert.equal(none.reason, 'no model was saved');
  assert.equal(none.model, undefined);
  assert.equal(none.draft, undefined);
  for (const ending of [{answer: {status: 'done', summary: 'It sits at the back.'}, opts: {locate: true}, status: 'done'},
    {answer: {status: 'needs_closeup', summary: 'Which size?', closeup: 'the cap'}, status: 'needs_closeup'},
    {answer: undefined, extra: {stopReason: 'Stopped at the 120 tool-call limit', limit: {kind: 'tool-calls', value: 120}}, status: 'capped'},
    {answer: {status: 'failed', summary: 'The engine stopped.'}, status: 'failed'}]) {
    const other = await prepareTouchupPass({root, objectId: ending.status + (ending.opts ? '-locate' : ''), scan: [], photos: [], requirePhotos: false});
    await mkdir(join(other.dir, 'cad'), {recursive: true});
    await cadRun(join(other.dir, 'cad'), 'cad-holder-1', 'holder', {at: t0});
    const result = await runTouchupWorker(codeInv(other, codeWorker(ending.answer, ending.extra)), other, ending.opts);
    assert.equal(result.status, ending.status);
    assert.equal(result.model, undefined, `${ending.status}${ending.opts ? ' (locate)' : ''}: no draft`);
    assert.equal(result.draft, undefined);
  }
});

// Review of #439, F6: the saved script keeps the extension the MCP gave it.
test('a saved code design keeps the script\'s own extension from the receipt', async () => {
  const {mkdir} = await import('node:fs/promises');
  const {copyDesign} = await import('../dist/touchup/code-engine.js');
  const root = await tempDir('touchup-code-ext-');
  await mkdir(join(root, 'run'), {recursive: true});
  await writeFile(join(root, 'run', 'holder.cad'), '# script');
  await writeFile(join(root, 'run', 'holder.parameters.json'), '{}');
  const copy = await copyDesign({script: join(root, 'run', 'holder.cad'), parameters: join(root, 'run', 'holder.parameters.json')}, join(root, 'saved'));
  assert.equal(copy.script, join(root, 'saved', 'touched.cad'));
  assert.equal(copy.parameters, join(root, 'saved', 'touched.parameters.json'));
});

test('a broken multipart 3MF never downgrades to a printable single-colour STL on failed, capped, or needs_closeup passes', async () => {
  const root = await tempDir('touchup-broken-3mf-');
  const stl = 'solid x\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 1 0 0\nvertex 0 1 0\nendloop\nendfacet\nendsolid x\n';
  for (const ending of [
    {name: 'failed', answer: {status: 'failed', summary: 'Could not finish.'}, expected: 'failed'},
    {name: 'needs_closeup', answer: {status: 'needs_closeup', summary: 'Need a photo.', closeup: 'the latch'}, expected: 'needs_closeup'},
    {name: 'capped', answer: undefined, extra: {stopReason: 'Stopped at the 120 tool-call limit'}, expected: 'failed'},
  ]) {
    const pass = await prepareTouchupPass({root, objectId: ending.name, scan: [], photos: [], requirePhotos: false});
    // The corrupt 3MF must belong to the selected receipt. Leftovers without
    // a selected run are ignored before model inspection.
    const parts = join(pass.dir, 'cad', 'cad-box-1', 'box.3mf');
    await cadRun(join(pass.dir, 'cad'), 'cad-box-1', 'box', {final:true,stl,extra:{three_mf:parts}});
    await writeFile(parts, Buffer.from('not-a-valid-zip-3mf'));
    const result = await runTouchupWorker(codeInv(pass, codeWorker(ending.answer, ending.extra)), pass);
    assert.equal(result.status, ending.expected, `${ending.name}: status`);
    assert.equal(result.model, undefined, `${ending.name}: must not leak fallback STL model`);
    assert.equal(result.parts, undefined, `${ending.name}: must not leak broken 3MF`);
  }
});

test("a draft's hash-checked installed frame can be viewed without approving the part",async()=>{
  const {createHash}=await import('node:crypto');
  const {collectCodeRuns}=await import('../dist/touchup/code-engine.js');
  const {isValidStl}=await import('../dist/touchup/runner.js');
  const root=await tempDir('draft-assembly-');
  for(const intact of [true,false]){
    const pass=await prepareTouchupPass({root,objectId:'obj-'+String(intact),scan:[],photos:[],requirePhotos:false});
    const cad=join(pass.dir,'cad'),folder=join(cad,'cad-holder'),mesh=join(folder,'holder.use.stl');
    const digest=createHash('sha256').update(SOLID).digest('hex');
    await cadRun(cad,'cad-holder','holder',{extra:{ready:true,role:'design',three_mf:join(folder,'holder.3mf'),
      use_stl:mesh,use_stl_sha256:intact?digest:'9'.repeat(64),draft_reasons:['Check the fit first.']}});
    await writeFile(join(folder,'holder.3mf'),'project');
    await writeFile(mesh,SOLID);
    const saved=await collectCodeRuns(pass,isValidStl,{draft:true});
    assert.deepEqual(saved.draft.reasons,['Check the fit first.']);
    assert.equal(saved.final,undefined);
    assert.equal(saved.assembly?.sha256,intact?digest:undefined);
    assert.equal(await readFile(join(pass.outDir,'touched.3mf'),'utf8'),'project');
  }
});

test('a long design stays active across 300 distinct operations and two hours by default',async t=>{
  const {EventEmitter}=await import('node:events');
  const {PassThrough}=await import('node:stream');
  const {runClaudeWorker}=await import('../dist/touchup/runner.js');
  const {inv}=await setup('hang');
  const child=Object.assign(new EventEmitter(),{pid:99999999,stdout:new PassThrough(),stderr:new PassThrough()});
  const kills=t.mock.method(process,'kill',()=>true);
  t.mock.timers.enable({apis:['setTimeout','Date']});
  const pending=runClaudeWorker(inv,{spawn:()=>child});
  for(let i=0;i<300;i++){
    child.stdout.write(JSON.stringify({type:'assistant',message:{content:[{type:'tool_use',name:'cad_run',input:{step:i}}]}})+'\n');
    t.mock.timers.tick(30000);
  }
  child.stdout.write('{"type":"result","structured_output":{"status":"done"}}\n');
  child.emit('close',0);
  const result=await pending;
  assert.equal(kills.mock.callCount(),0);
  assert.equal(result.stopReason,undefined);
  assert.equal(result.toolCalls,300);
});

test('a provider usage error after tool activity keeps the session resumable, but a complete answer does not',async()=>{
  for(const finished of [false,true]){
    const {pass,inv}=await setup('hang');
    inv.worker=async()=>({resultEvent:finished?{structured_output:{status:'done'}}:{is_error:true,result:'usage limit'},
      sessionId:'resume-project',exitCode:finished?0:1,toolCalls:112,seconds:1200,stderrTail:'',publicText:t=>t});
    const result=await runTouchupWorker(inv,pass);
    assert.equal(result.resumable,!finished);
  }
});


async function watchStream(t) {
  const {EventEmitter} = await import('node:events');
  const {PassThrough} = await import('node:stream');
  const {runClaudeWorker} = await import('../dist/touchup/runner.js');
  const {inv} = await setup('hang');
  const child = Object.assign(new EventEmitter(), {pid: 99999999, stdout: new PassThrough(), stderr: new PassThrough()});
  const kills = t.mock.method(process, 'kill', () => true);
  t.mock.timers.enable({apis: ['setTimeout','Date']});
  const pending = runClaudeWorker(inv, {spawn: () => child});
  const line = event => child.stdout.write(JSON.stringify(event)+'\n');
  const send = (type, block) => line({type, message:{content:[block]}});
  return {
    start: (id,script) => send('assistant',{type:'tool_use',id,name:'mcp__printer__cad_run',input:{script}}),
    finish: (id,content) => send('user',{type:'tool_result',tool_use_id:id,content}),
    think: signature => send('assistant',{type:'thinking',signature,thinking:''}),
    fragment: text => line({type:'stream_event',event:{type:'content_block_delta',delta:{type:'input_json_delta',partial_json:text}}}),
    done: () => line({type:'result',structured_output:{status:'done'}}),
    tick: minutes => t.mock.timers.tick(minutes*60_000),
    signals: () => kills.mock.calls.map(c=>c.arguments[1]),
    close: () => { child.emit('close',0); return pending; },
  };
}

test('progress watchdog keeps the long tool timer while a sibling call finishes',async t=>{
  const stream = await watchStream(t);
  stream.start('slow','one');
  stream.start('quick','two');
  stream.finish('quick','ok');
  stream.tick(15);
  stream.finish('slow','built');
  stream.done();
  assert.equal((await stream.close()).stopReason,undefined);
  assert.deepEqual(stream.signals(),[]);
});

test('progress watchdog grants a legitimate retry time to finish even with unchanged arguments',async t=>{
  const stream = await watchStream(t);
  stream.start('a','one');
  stream.finish('a','queue failure');
  stream.start('b','one');
  stream.tick(12);
  stream.finish('b','built');
  stream.done();
  assert.equal((await stream.close()).stopReason,undefined);
});

test('progress watchdog ignores run directory, clock, signature and ID churn in an identical loop',async t=>{
  const stream = await watchStream(t);
  for(let i=0; i<30 && !stream.signals().length; i++){
    stream.start('request-'+i,'one');
    stream.think('signature-'+i);
    stream.finish('request-'+i,JSON.stringify({status:'completed',valid:false,
      stl:'/p/cad/cad-box-'+String(i).padStart(6,'0')+'/part.stl',
      completed_at:new Date().toISOString(),queue_wait_ms:i*3,seconds:1.2+i,message:'wall too thin'}));
    stream.tick(1);
  }
  const result=await stream.close();
  assert.equal(result.limit?.kind,'inactivity');
  assert.equal(stream.signals()[0],'SIGTERM');
});

test('progress watchdog preserves a completed response even when the provider fails to exit',async t=>{
  const stream = await watchStream(t);
  stream.done();
  stream.tick(11);
  const result = await stream.close();
  assert.equal(result.stopReason,undefined);
  assert.equal(result.resultEvent?.structured_output?.status,'done');
  assert.ok(stream.signals().includes('SIGTERM'));
});


test('progress watchdog allows extended model work while output is arriving',async t=>{
  const stream=await watchStream(t);
  stream.start('a','first');stream.finish('a','friction ready');
  for(let i=0;i<3;i++){stream.tick(4);stream.think('signature-'+i);}
  stream.start('b','second');stream.finish('b','loaded');
  stream.done();
  assert.equal((await stream.close()).stopReason,undefined);
});
test('streaming frames are activity but cannot disguise a repeated tool and identical result',async t=>{
  const {WorkWatch}=await import('../dist/worker-progress.js');
  t.mock.timers.enable({apis:['setTimeout','Date']});
  let timedOut;
  const watch=new WorkWatch(undefined,ms=>timedOut=ms);
  for(let turn=0; turn<30&&!timedOut; turn++){
    watch.tool('start','api-response','waiting for model');
    for(let i=0; i<5; i++){
      t.mock.timers.tick(10_000);
      watch.tool('progress','api-response',turn*50+i);
      watch.message();
    }
    watch.tool('finish','api-response',[['cad_run',{script:'same'}]]);
    watch.tool('start','tool-'+turn,['cad_run',{script:'same'}]);
    t.mock.timers.tick(10_000);
    watch.tool('finish','tool-'+turn,['cad_run','same broken face']);
  }
  assert.ok(timedOut);
  watch.close();
});


test('two repeated inspections around a long generation are not a stalled design',async t=>{
  const stream=await watchStream(t);
  for (let i=0;i<3;i++) {
    stream.start(String(i),'front view');
    stream.finish(String(i),'same image');
    if(i===1)for(let j=0;j<4;j++){stream.tick(4);stream.think('sig-'+j);}
  }
  stream.start('new','reworked cover');stream.finish('new','ready');
  stream.done();
  assert.equal((await stream.close()).stopReason,undefined);
  assert.deepEqual(stream.signals(),[]);
});

test('silent generation gets the same allowance as API turns, partial input is activity only',async t=>{
  const stream=await watchStream(t);
  stream.start('a','prior');stream.finish('a','done');
  stream.tick(21);
  stream.fragment('{"script":"function ');
  stream.tick(20);
  stream.fragment('build(){ }"}');
  stream.start('b','next');stream.finish('b','done');
  stream.done();
  const run=await stream.close();
  assert.equal(run.stopReason,undefined);
  assert.equal(run.toolCalls,2);
  assert.deepEqual(stream.signals(),[]);
});

test('a truly silent model still surfaces the elapsed inactivity to the operator',async t=>{
  const stream=await watchStream(t);
  stream.tick(31);
  const run=await stream.close();
  assert.equal(run.limit?.kind,'inactivity');
  assert.match(run.stopReason,/30 minutes without worker activity/);
});

test('conflicting engine results cannot promote a refused or invalid check to final',async()=>{
  const {collectCodeRuns,codeStanding}=await import('../dist/touchup/code-engine.js');
  const {isValidStl}=await import('../dist/touchup/runner.js');
  for(const extra of [{ready:false},{ready:true,purpose:{ready:false}},{final_refused:['Fix the load.']},
    {purpose:{blocked:['Missing the desk.']}},{purpose:{requirements:[{requirement:'hold',status:'fail'}]}},
    {ready:true,purpose:{ready:true,requirements:[{requirement:'hold',status:'not_modelled'}]}}]){
    const pass=await prepareTouchupPass({root:await tempDir('conflict-'),objectId:'cup',scan:[],photos:[],requirePhotos:false});
    await cadRun(join(pass.dir,'cad'),'cad-cup','cup',{final:true,extra});
    const found=await collectCodeRuns(pass,isValidStl,{draft:true});
    assert.ok(found.draft);
    assert.equal(found.final,undefined);
    assert.equal((await codeStanding(found.design)).refused,true);
  }
});

test('a changed STL, STEP or 3MF cannot be passed off as checked, even as a draft',async()=>{
  const {collectCodeRuns}=await import('../dist/touchup/code-engine.js');
  const {isValidStl}=await import('../dist/touchup/runner.js');
  const pass=await prepareTouchupPass({root:await tempDir('changed-'),objectId:'cup',scan:[],photos:[],requirePhotos:false});
  const cad=join(pass.dir,'cad');
  await cadRun(cad,'cad-open','cup',{final:true,extra:{checks:{watertight:false}}});
  await cadRun(cad,'cad-script','cup',{final:true,extra:{lineage_id:'0'.repeat(64)}});
  await cadRun(cad,'cad-inputs','cup',{final:true,extra:{parameters_sha256:'0'.repeat(64)}});
  await cadRun(cad,'cad-mesh','cup',{final:true,extra:{stl_sha256:'0'.repeat(64)}});
  await cadRun(cad,'cad-wrong-step','cup',{final:true,extra:{step_sha256:'0'.repeat(64)}});
  await cadRun(cad,'cad-no-step','cup',{final:true,step:false,extra:{step_sha256:'0'.repeat(64)}});
  assert.deepEqual(await collectCodeRuns(pass,isValidStl,{draft:true}),{});
  const project=join(cad,'cad-project','cup.3mf');
  await cadRun(cad,'cad-project','cup',{final:true,extra:{three_mf:project,three_mf_sha256:'0'.repeat(64)}});
  await writeFile(project,'another file');
  await assert.rejects(collectCodeRuns(pass,isValidStl),/match/);
  for(const ext of ['stl','3mf'])await assert.rejects(readFile(join(pass.outDir,'touched.'+ext)),{code:'ENOENT'});
});


test('advisories cannot displace blocking requirements in stored draft reasons',async()=>{
  const {draftReasons}=await import('../dist/touchup/code-engine.js');
  const requirements=[{requirement:'capacity',status:'not_checked',says:'Capacity is unknown.'},
    {requirement:'rest',status:'not_modelled',fix:'Use coplanar feet.'}];
  assert.deepEqual(draftReasons({purpose:{requirements}}),['Use coplanar feet.']);
});

test('a withheld project or a display-only STL cannot become a printable draft, even on resume',async()=>{
  const {latestCodeCheckpoint,codeStanding}=await import('../dist/touchup/code-engine.js');
  const {isValidStl}=await import('../dist/touchup/runner.js');
  for (const extra of [{three_mf_withheld:true},{stl_preview_only:true}]) {
    const root=await tempDir('display-only-');
    const pass=await prepareTouchupPass({root:join(root,"passes"),objectId:'cup',scan:[],photos:[],requirePhotos:false});
    await cadRun(join(pass.dir,'cad'),'cad-holder-1','holder',{final:true,extra});
    await writeFile(join(pass.outDir,'touched.stl'),SOLID);
    const result=await runTouchupWorker(codeInv(pass,codeWorker({status:'done',summary:'Done.'})),pass);
    assert.equal(result.status,'failed');
    assert.match(result.reason,/preview/);
    assert.equal(result.model,undefined);
    assert.equal(result.parts,undefined);
    assert.deepEqual(result.checkpoints,[]);
    const editable=await latestCodeCheckpoint(root,pass.dir,isValidStl);
    assert.ok(editable?.script);
    assert.equal((await codeStanding(editable)).refused,true);
  }
});

test('resuming a code pass never reuses a previous attempt’s model, plates, views or extra checkpoints',async()=>{
  const root=await tempDir('resume-leftovers-');
  const pass=await prepareTouchupPass({root,objectId:'cup',scan:[],photos:[],requirePhotos:false});
  const worker=codeInv(pass,codeWorker({status:'done',summary:'Done.'}));
  await writeFile(join(pass.outDir,'touched.stl'),SOLID);
  await writeFile(join(pass.outDir,'touched.3mf'),'stale bytes');
  await writeFile(join(pass.outDir,'8-previous.png'),'stale view');
  await writeFile(join(pass.checkpointsDir,'008.stl'),SOLID);
  const noReceipt=await runTouchupWorker(worker,pass);
  assert.equal(noReceipt.status,'failed');
  assert.equal(noReceipt.model,undefined);
  assert.deepEqual(noReceipt.checkpoints,[]);
  assert.deepEqual(noReceipt.renders,[]);
  const run=join(pass.dir,'cad','cad-stand-1');
  const front=join(run,'stand.renders','front.png');
  await cadRun(join(pass.dir,'cad'),'cad-stand-1','stand',{final:true,renders:['front'],
    extra:{renders:{front, 'extra/view':front, metadata:join(run,'stand.parameters.json')}}});
  const current=await runTouchupWorker(worker,pass);
  assert.equal(current.status,'done',current.reason);
  assert.equal(current.parts,undefined);
  assert.deepEqual(current.checkpoints,[join(pass.checkpointsDir,'001.stl')]);
  assert.deepEqual(current.renders,[join(pass.outDir,'1-front.png')]);
});

test('a code pass collects studio showcase hero, exploded Inside view, and structured metadata while blocking outside paths',async()=>{
  const root=await tempDir('showcase-collect-');
  const pass=await prepareTouchupPass({root,objectId:'spinner',scan:[],photos:[],requirePhotos:false});
  const run=join(pass.dir,'cad','cad-spinner-1');
  const rendersDir=join(run,'spinner.renders');
  await mkdir(rendersDir,{recursive:true});
  const hero=join(rendersDir,'studio_hero.png');
  const exploded=join(rendersDir,'studio_exploded.png');
  await writeFile(hero,'hero-png');
  await writeFile(exploded,'exploded-png');
  await cadRun(join(pass.dir,'cad'),'cad-spinner-1','spinner',{final:true,renders:['front'],extra:{
    showcase:{
      part_count:3,
      parts:[{name:'Sun Gear',color:'#E0653B',material:'PLA',size_mm:[24,24,8],volume_cm3:2.4}],
      estimated_grams:42.5,
      grams_basis:'20% infill estimate',
      hardware:['2x M3x8 screws'],
      mechanisms:['rotary'],
      tagline:'Three-gear spinner.',
      how_it_works:['Turn the outer ring.'],
      highlight:{value:'3x',label:'gear ratio'},
      hero,
      exploded,
    },
  }});
  const worker=codeInv(pass,codeWorker({status:'done',summary:'Done.'}));
  const res=await runTouchupWorker(worker,pass);
  assert.equal(res.status,'done',res.reason);
  assert.equal(res.renders[0],join(pass.outDir,'0-hero.png'));
  assert.ok(res.renders.includes(join(pass.outDir,'exploded.png')));
  assert.equal(res.showcase?.partCount,3);
  assert.equal(res.showcase?.heroRender,'0-hero.png');
  assert.equal(res.showcase?.explodedRender,'exploded.png');
  assert.deepEqual(res.showcase?.highlight,{value:'3x',label:'gear ratio'});
  assert.deepEqual(res.showcase?.howItWorks,['Turn the outer ring.']);

  // Outside hero/exploded paths must be ignored, never copied
  const root2=await tempDir('showcase-escape-');
  const pass2=await prepareTouchupPass({root:root2,objectId:'esc',scan:[],photos:[],requirePhotos:false});
  await cadRun(join(pass2.dir,'cad'),'cad-esc-1','esc',{final:true,renders:['front'],extra:{
    showcase:{part_count:1,parts:[{name:'Body'}],hero:'/etc/hosts',exploded:'../../outside.png'},
  }});
  const res2=await runTouchupWorker(codeInv(pass2,codeWorker({status:'done',summary:'Done.'})),pass2);
  assert.equal(res2.status,'done',res2.reason);
  assert.equal(res2.showcase?.heroRender,undefined);
  assert.equal(res2.showcase?.explodedRender,undefined);
  assert.deepEqual(res2.renders,[join(pass2.outDir,'1-front.png')]);
});
