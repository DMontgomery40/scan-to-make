import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {runTouchup, chooseEngine, printerDesignGuidance, slicingGuidanceUnavailable, slicingGuidanceUnreachable} from '../dist/touchup/touchup.js';
import {prepareTouchupPass} from '../dist/touchup/inputs.js';
import {CaptureConversionError, publicConversionReason} from '../dist/capture-converter.js';
import {systemRules, RULE_SECTIONS, TOUCHUP_RESULT_SCHEMA, buildTouchupInvocation} from '../dist/touchup/invocation.js';
import {runTouchupWorker} from '../dist/touchup/runner.js';
import {passEstimate, PassTimings, STAGE_DEFAULT_SEC} from '../dist/touchup/stages.js';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {tempDir, tempDirSync} from './support/temp.mjs';

const fixtures = fileURLToPath(new URL('./fixtures/touchup/', import.meta.url));
const handoff = {backend: 'bambu-printer-mcp', process: {command: '/usr/bin/true'}};
const text = value => ({content: [{type: 'text', text: JSON.stringify(value)}]});
const error = message => ({isError: true, content: [{type: 'text', text: message}]});
function bridge(results, tools = ['blender_mcp_status', 'blender_mcp_call', 'fusion_mcp_status', 'fusion_mcp_new_design', 'fusion_mcp_call', 'fusion_mcp_export']) {
  const calls = [];
  return {calls, client: () => ({
    async connect() {}, async close() {},
    hasTool: name => tools.includes(name),
    getTool: name => ({name, inputSchema: {type: "object", properties: {bind_document: {type: "boolean"}}}}),
    async callTool(name, args) { calls.push({name, args}); return (typeof results[name] === 'function' ? results[name](args) : results[name]) ?? text(name === "fusion_mcp_new_design" ? {document_binding: 1, document_id: "owned-token"} : {}); },
  })};
}

test('a pass reads both of the printer MCP\'s prompts, fdm_design and fdm_slicing, and an MCP without prompts gives none', async t => {
  const root = await tempDir('touchup-guidance-');
  const fixture = fileURLToPath(new URL('../../printer-handoff/tests/fixtures/fixture-printer-server.mjs', import.meta.url));
  const config = env => ({backend: 'bambu-printer-mcp', process: {command: process.execPath, args: [fixture, 'bambu', join(root, 'calls.jsonl')], cwd: root, env},
    timeouts: {connectMs: 5000, toolMs: 5000, elicitationMs: 5000}});
  assert.deepEqual(await printerDesignGuidance(config({HANDOFF_FIXTURE_PROMPTS: '1'})), {
    printer: {inventory:'unknown'},
    design: 'Design the finished object the user wants, with the manufacturing plan as part of the design.',
    slicing: 'How this printer MCP slices. Its slicer is the fixture slicer.'});
  assert.deepEqual(await printerDesignGuidance(config({})), {});
  assert.deepEqual(await printerDesignGuidance(config({HANDOFF_FIXTURE_PROMPTS:'legacy'})), {},
    'an undeclared set of prompts cannot silently choose the pass rules');
  const latest = await printerDesignGuidance(config({HANDOFF_FIXTURE_PROMPTS:'renamed'}));
  assert.equal(latest.design, 'MAKE IT FIT');
  assert.equal(latest.slicing, 'PLAN THE SLICE');
  assert.equal(latest.cad, 'CHECK THE MODEL');
  assert.equal(latest.onDemandTool, 'design_guidance');
  for (const engine of ['code','fusion']) {
    const rules = systemRules({engine,kind:'fit',request:true},latest);
    assert.equal(rules.includes('CHECK THE MODEL'), engine === 'code');
    assert.match(rules, /design_guidance/);
    assert.match(rules, /fit_today.*the box meets the lid/);
    assert.match(rules, /bending_today.*the clip has to flex/);
    assert.doesNotMatch(rules, /fdm_design|fdm_slicing|fdm_multicolor|cad_design/);
    assert.equal(rules.split('PLAN THE SLICE').length, 2);
  }
});

test('a pass doesn\'t start when the printer MCP serves no fdm_slicing: Update it in Settings → Printers', async () => {
  const log = [];
  const code = bridge({cad_status: cadStatus(true)}, CAD_TOOLS);
  const root = await tempDir('touchup-engine-');
  const base = {root, objectId: 'obj', scan: [], photos: [], handoff, claudePath: '/c', instructions: 'A hook for a 25 mm rail', kind: 'fit'};
  const deps = guidance => ({
    fusionLockPath: join(tempDirSync('touchup-engine-fusion-'), 'fusion.lock'),
    client: code.client, codeLockPath: join(root, 'code.lock'),
    prepare: args => prepareTouchupPass(args),
    guidance: async () => { log.push('guidance'); return typeof guidance === 'function' ? guidance() : guidance; },
    run: async (inv, pass) => { log.push('run'); return {status: 'done', model: join(pass.outDir, 'touched.stl'), renders: [], checkpoints: [], stats: {seconds: 1, toolCalls: 1}}; },
  });
  // An MCP older than fdm_slicing: the slicer facts the app no longer carries would be missing, so nothing runs.
  const older = await runTouchup(base, deps({design: 'Plan the print as part of the design.'}));
  assert.equal(older.status, 'failed');
  assert.equal(older.reason, slicingGuidanceUnavailable('bambu-printer-mcp'));
  assert.match(older.reason, /^Update bambu-printer-mcp in Settings → Printers/);
  assert.deepEqual(log, ['guidance'], 'the worker never started');
  assert.equal(slicingGuidanceUnavailable('mcp-3d-printer-server').startsWith('Update mcp-3D-printer-server in Settings → Printers'), true);
  // An MCP that couldn't be reached gives no guidance: one more try, then the pass refuses rather than design
  // without the slicer rules (R24-003). The words say it's a connection problem, not an old MCP.
  log.length = 0;
  const unreachable = await runTouchup(base, deps(undefined));
  assert.equal(unreachable.status, 'failed');
  assert.equal(unreachable.reason, slicingGuidanceUnreachable('bambu-printer-mcp'));
  assert.doesNotMatch(unreachable.reason, /^Update /);
  assert.deepEqual(log, ['guidance', 'guidance'], 'tried twice, and the worker never started');
  // A blip: the second try answers, so the pass runs with the guidance.
  log.length = 0;
  let calls = 0;
  const blip = await runTouchup(base, deps(() => (++calls === 1 ? undefined : {design: 'Plan the print.', slicing: 'Its slicer orients it.', cad: 'Design guidance.'})));
  assert.equal(blip.status, 'done');
  assert.deepEqual(log, ['guidance', 'guidance', 'run']);
});

test('only an explicit Fusion project may start the bridge, and failures do not start another app', async () => {
  const input = {handoff, kind: 'fit', preferredEngine: 'fusion'};
  const ok = bridge({fusion_mcp_status: text({configured: true, connected: true})});
  assert.deepEqual(await chooseEngine(input, ok), {engine: 'fusion', documentId: 'owned-token'});
  assert.deepEqual(ok.calls.map(c => c.name), ['fusion_mcp_status', 'fusion_mcp_new_design']);
  assert.deepEqual(ok.calls[0].args, {launch: true, timeout_ms: 90000});
  const blocked = bridge({fusion_mcp_status: text({configured: true, connected: true}), fusion_mcp_new_design: error('No active design')});
  await assert.rejects(chooseEngine(input, blocked), /No active design/);
  await assert.rejects(chooseEngine(input, bridge({fusion_mcp_status: text({configured: true, connected: false, error: 'Fusion is not running'})})), /Fusion is not running/);
  await assert.rejects(chooseEngine(input, bridge({fusion_mcp_status: text({configured: false, connected: false})})), /Set up Fusion/);
  await assert.rejects(chooseEngine(input, bridge({}, ['blender_mcp_status', 'blender_mcp_call'])), /cannot connect to Fusion/);
  await assert.rejects(chooseEngine(input, bridge({fusion_mcp_status: error('bridge timed out')})), /bridge timed out/);
});

test('a Fusion pass prepares, reads the guidance and runs, in that order', async () => {
  const log = [];
  const fusion = bridge({fusion_mcp_status: text({configured: true, connected: true})});
  const root = await tempDir('touchup-engine-');
  const stages = [];
  const result = await runTouchup({root, objectId: 'obj', scan: [], photos: [], handoff, claudePath: '/c', instructions: 'A hook for a 25 mm rail', kind: 'fit', preferredEngine: 'fusion',
    onStage: (stage, engine) => stages.push([stage, engine])}, {
    fusionLockPath: join(tempDirSync('touchup-engine-fusion-'), 'fusion.lock'),
    client: fusion.client,
    prepare: async args => { log.push('prepare'); return prepareTouchupPass(args); },
    guidance: async config => { log.push('guidance'); assert.equal(config, handoff, 'the guidance comes from the configured printer MCP'); return {design: 'Plan the print as part of the design.', slicing: 'Its slicer orients it.'}; },
    run: async (inv, pass) => { log.push('run'); assert.match(inv.args.join(' '), /fusion_mcp_export/);
      // The service's pass kind reaches the rules: a new design's sections, never a scan cleanup's.
      assert.ok(inv.args[inv.args.indexOf('--append-system-prompt') + 1].includes(RULE_SECTIONS.newDesign));
      assert.equal(inv.args[inv.args.indexOf('--append-system-prompt') + 1].includes(RULE_SECTIONS.captured), false);
      assert.match(inv.args[inv.args.indexOf('--append-system-prompt') + 1], /Manufacturing guidance from the printer MCP:\nPlan the print as part of the design\.\n\nHow the printer MCP slices:\nIts slicer orients it\.$/); return {status: 'done', model: join(pass.outDir, 'touched.stl'), renders: [], checkpoints: [], stats: {seconds: 1, toolCalls: 1}}; },
  });
  assert.deepEqual(log, ['prepare', 'guidance', 'run']);
  assert.equal(result.engine, 'fusion');
  assert.deepEqual(stages, [['preparing', 'fusion'], ['working', 'fusion']]);
});

test('the worker is told its engine, and a later change starts from the Fusion design\'s parameters', async () => {
  const code = systemRules({kind: 'fit', engine: 'code', request: true}), fusion = systemRules({kind: 'fit', engine: 'fusion', request: true});
  assert.match(fusion, /named user parameter/);
  assert.match(fusion, /in Fusion through the printer MCP/);
  assert.doesNotMatch(code, /in Fusion through the printer MCP/);
  // No engine named is the design engine, and nothing sends a worker to Blender.
  assert.equal(systemRules({kind: 'fit', request: true}), code);
  for (const rules of [code, fusion, systemRules({kind: 'copy'})]) assert.doesNotMatch(rules, /Blender|blender_mcp/);
  const root = await tempDir('touchup-engine-inv-');
  const pass = await prepareTouchupPass({root, objectId: 'o', scan: [], photos: [], requirePhotos: false});
  const inv = buildTouchupInvocation({pass, printer: handoff.process, claudePath: '/c', instructions: 'A hook', note: 'Make it 1 mm wider', currentModel: true,
    engine: 'fusion', documentId: 'owned-token', handoff, design: {f3d: '/p/current/design.f3d', parameters: '/p/current/parameters.json'}});
  assert.match(inv.args.at(-1), /parametric Fusion design: \/p\/current\/design\.f3d \(its parameters: \/p\/current\/parameters\.json\)/);
  for (const field of ['title', 'changes', 'ask']) assert.ok(TOUCHUP_RESULT_SCHEMA.properties[field], field);
});

function fakeWorker(answer, message) {
  return () => {
    const child = new EventEmitter();
    child.pid = undefined;
    child.stdout = new PassThrough(); child.stderr = new PassThrough();
    setImmediate(() => {
      if (message) child.stdout.write(JSON.stringify({type: 'assistant', message: {content: [{type: 'text', text: message}]}}) + '\n');
      child.stdout.end(JSON.stringify({type: 'result', structured_output: answer}) + '\n');
      setImmediate(() => child.emit('close', 0));
    });
    return child;
  };
}

test('the worker\'s title, what-changed list and Ask are checked before anyone sees them', async () => {
  const root = await tempDir('touchup-engine-worker-');
  const pass = await prepareTouchupPass({root, objectId: 'o', scan: [], photos: [], requirePhotos: false});
  await writeFile(join(pass.outDir, 'touched.stl'), 'solid x\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 1 0 0\nvertex 0 1 0\nendloop\nendfacet\nendsolid x\n');
  await writeFile(join(pass.outDir, 'touched.f3d'), 'f3d');
  const inv = {command: '/c', args: [], env: {}, cwd: pass.dir, mcpConfigPath: '', mcpConfig: {mcpServers: {printer: {command: '/x', args: [], env: {API_KEY: 'secret-key-value'}}}}};
  const result = await runTouchupWorker(inv, pass, {spawn: fakeWorker({status: 'done', summary: 'Made it.', title: 'Mic mount.',
    changes: [{tag: 'added', text: 'Two 4 mm holes'}, {tag: 'estimated', text: 'Pole 25 mm', toleranceMm: 1}, {tag: 'guessed', text: 'bad tag'}, {tag: 'changed', text: 'uses secret-key-value'}],
    ask: {question: 'Can you photograph the clip?', photo: '../../etc/photo-03.jpg', region: {x: 0.1, y: 0.2, width: 2, height: 0.3}}})});
  assert.equal(result.title, 'Mic mount');
  assert.deepEqual(result.changes, [{tag: 'added', text: 'Two 4 mm holes'}, {tag: 'estimated', text: 'Pole 25 mm', toleranceMm: 1}, {tag: 'changed', text: 'uses [redacted]'}]);
  assert.deepEqual(result.ask, {question: 'Can you photograph the clip?', photo: 'photo-03.jpg'}, 'a region outside the picture is dropped');
  assert.deepEqual(result.design, {f3d: join(pass.outDir, 'touched.f3d')});
});

test('pass estimates come from real stage times on this Mac, with defaults until there are some', async () => {
  const root = await tempDir('touchup-engine-timings-');
  const timings = new PassTimings(join(root, 'pass-timings.json'));
  assert.deepEqual(await timings.typical('fit', 'code'), STAGE_DEFAULT_SEC.fit);
  for (const seconds of [100, 300, 200]) await timings.record('fit', 'code', 'working', seconds);
  assert.equal((await timings.typical('fit', 'code')).working, 200);
  assert.equal((await new PassTimings(join(root, 'pass-timings.json')).typical('fit', 'code')).working, 200, 'kept on disk');
  const typical = {building: 300, preparing: 20, working: 200, saving: 10};
  const now = 1_000_000;
  assert.deepEqual(passEstimate([{id: 'preparing', words: '', startedAtMs: now - 5000, typicalSec: 20}], ['preparing', 'working', 'saving'], typical, now), {remainingSec: 225, endsAtMs: now + 225_000});
  // An overrunning stage never reads as nothing left.
  assert.ok(passEstimate([{id: 'working', words: '', startedAtMs: now - 900_000, typicalSec: 200}], ['preparing', 'working', 'saving'], typical, now).remainingSec > 40);
});

test('a pass past its typical time reads what passes that ran this long went on to take (#859)', async () => {
  const root = await tempDir('touchup-engine-overrun-');
  const timings = new PassTimings(join(root, 'pass-timings.json'));
  // The DAD sign, Nov 16: "Designing it · about 4 min" from these, then "about 1 min" for as long as it ran.
  const working = [3, 5, 18, 30, 35, 41, 66, 226, 258, 343, 384, 442, 792, 1836, 3869];
  for (const seconds of working) await timings.record('fit', 'code', 'working', seconds);
  const history = await timings.samples('fit', 'code');
  assert.deepEqual(history.working, working);
  const typical = {building: 300, preparing: 20, working: 226, saving: 10}, plan = ['preparing', 'working', 'saving'], now = 10_000_000;
  const at = seconds => passEstimate([{id: 'working', words: '', startedAtMs: now - seconds * 1000, typicalSec: 226}], plan, typical, now, history).remainingSec;
  assert.equal(at(60), 166 + 10, 'within its typical time, it counts down as before');
  // 15 minutes in: the passes that took longer than that took 1836 s and 3869 s; their median is 2852.5 s.
  assert.equal(at(900), Math.round(2852.5 - 900) + 10);
  // Past every recorded time, half as long again as it has taken so far: never "about 1 min" an hour in.
  assert.equal(at(4000), 2000 + 10);
  // With no history, the same rule, never less than before.
  assert.equal(passEstimate([{id: 'working', words: '', startedAtMs: now - 900_000, typicalSec: 200}], plan, typical, now).remainingSec, 450 + 10);
});

test('design passes hold Fusion across processes from opening the document to the end of the worker', async () => {
  const {acquireEngineLock} = await import('../dist/touchup/touchup.js');
  const fusionLockPath = join(tempDirSync('touchup-engine-fusion2-'), 'fusion.lock');
  const other = await acquireEngineLock(fusionLockPath); // another companion holds Fusion
  const fusion = bridge({fusion_mcp_status: text({configured: true, connected: true})});
  const root = await tempDir('touchup-engine-');
  let ran = false;
  const pass = runTouchup({root, objectId: 'obj', scan: [], photos: [], handoff, claudePath: '/c', instructions: 'A hook', kind: 'fit', preferredEngine: 'fusion'}, {
    fusionLockPath,
    client: fusion.client, prepare: args => prepareTouchupPass(args), guidance: async () => ({design: 'Plan the print.', slicing: 'Its slicer orients it.'}), 
    run: async (inv, p) => { ran = true; return {status: 'done', model: join(p.outDir, 'touched.stl'), renders: [], checkpoints: [], stats: {seconds: 1, toolCalls: 1}}; },
  });
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(fusion.calls.length, 0, 'no new design while another process has Fusion');
  await other();
  await pass;
  assert.equal(ran, true);
});

test('Fusion selection requires a bound identity and imports the prior archive before the worker', async () => {
  const bound = bridge({fusion_mcp_status: text({configured: true, connected: true}), fusion_mcp_new_design: text({document_binding: 1, document_id: 'owned-token'})});
  const selected = await chooseEngine({handoff, kind: 'fit', preferredEngine: 'fusion', design: {f3d: '/project/model.f3d'}}, bound);
  assert.deepEqual(selected, {engine: 'fusion', documentId: 'owned-token'});
  assert.deepEqual(bound.calls.at(-1).args, {bind_document: true, source_f3d: '/project/model.f3d'});
  const legacy = bridge({fusion_mcp_status: text({configured: true, connected: true}), fusion_mcp_new_design: text({document: 'Untitled'})});
  await assert.rejects(chooseEngine({handoff, kind: 'fit', preferredEngine: 'fusion'}, legacy), /document binding/);
});

test('Fusion worker config carries the binding independently of configured SSH arguments', async () => {
  const {readFile} = await import('node:fs/promises');
  const pass = await prepareTouchupPass({root: await tempDir('fusion-config-'), objectId: 'p', scan: [], photos: [], requirePhotos: false});
  const ssh = {...handoff, process: {command: '/usr/bin/ssh', args: ['-i', '/configured/key', 'localhost', 'forced-printer']}};
  const invocation = buildTouchupInvocation({pass, printer: ssh.process, handoff: ssh, claudePath: '/claude', engine: 'fusion', documentId: 'trusted-document'});
  const entry = invocation.mcpConfig.mcpServers.printer;
  assert.equal(entry.command, process.execPath);
  assert.match(entry.args[0], /fusion-worker-cli\.js$/);
  const binding = JSON.parse(await readFile(entry.args[1], 'utf8'));
  assert.deepEqual(binding, {handoff: ssh, documentId: 'trusted-document'});
  assert.throws(() => buildTouchupInvocation({pass, printer: ssh.process, claudePath: '/claude', engine: 'fusion'}), /binding/);
});

for (const outcome of [
  {status: 'done', archive: 'valid', closed: ['verification-token', 'owned-token']},
  {status: 'unchanged', archive: 'valid', closed: ['verification-token', 'owned-token']},
  {status: 'done', archive: 'valid', closeFailure: 'verification-token', closed: ['verification-token']},
  {status: 'done', archive: 'valid', closeFailure: 'owned-token', closed: ['verification-token', 'owned-token']},
  {status: 'failed', archive: 'valid', closed: []},
  {status: 'capped', archive: 'valid', closed: []},
  {status: 'done', archive: undefined, closed: []},
  {status: 'done', archive: 'empty', closed: [], rejected: true},
  {status: 'done', archive: 'truncated', closed: [], rejected: true},
  {status: 'done', archive: 'valid', returnedId: 'owned-token', closed: [], rejected: true},
]) test(`Fusion archive validation ${JSON.stringify(outcome)}`, async () => {
  const root = await tempDir('fusion-owned-lifecycle-');
  const fusion = bridge({
    fusion_mcp_status: text({configured: true, connected: true}),
    fusion_mcp_new_design: args => args.source_f3d
      ? outcome.archive === 'truncated' ? error('The archive could not be imported') : text({document_binding: 1, document_id: outcome.returnedId ?? 'verification-token'})
      : text({document_binding: 1, document_id: 'owned-token'}),
    fusion_mcp_call: args => args.document_id === outcome.closeFailure ? error('close refused') : text({}),
  });
  const result = await runTouchup({root, objectId: 'o', scan: [], photos: [], instructions: 'A small box', handoff, claudePath: '/claude', kind: 'fit', preferredEngine: 'fusion'}, {
    client: fusion.client, fusionLockPath: join(root, 'fusion.lock'), guidance: async () => ({design: 'Plan the print.', slicing: 'Its slicer orients it.'}), 
    run: async (_inv, pass) => {
      const f3d = join(pass.outDir, 'touched.f3d');
      if (outcome.archive) await writeFile(f3d, outcome.archive === 'empty' ? '' : outcome.archive);
      return {status: outcome.status, model: join(pass.outDir, 'touched.stl'), ...(outcome.archive ? {design: {f3d}} : {}), renders: [], checkpoints: [], stats: {seconds: 1, toolCalls: 1}};
    },
  });
  assert.equal(result.status, outcome.rejected ? 'failed' : outcome.status);
  const close = fusion.calls.filter(call => call.name === 'fusion_mcp_call' && call.args.tool_name === 'close_document');
  assert.deepEqual(close.map(call => call.args.document_id), outcome.closed);
  if (outcome.rejected) { assert.equal(result.design, undefined); assert.match(result.reason, /archive.*original.*open/i); }
  if (outcome.closeFailure) assert.match(result.note, /document.*open/i);
  if (outcome.closed.length) assert.deepEqual(fusion.calls.find(call => call.name === 'fusion_mcp_new_design' && call.args.source_f3d)?.args,
    {bind_document: true, source_f3d: result.design.f3d});
});

test('bound Fusion workers redact configured credentials without receiving them in their environment', async () => {
  const root = await tempDir('fusion-redaction-');
  const pass = await prepareTouchupPass({root, objectId: 'o', scan: [], photos: [], requirePhotos: false});
  const secret = 'private-printer-credential';
  const config = {...handoff, process: {...handoff.process, env: {ACCESS_CODE: secret}}};
  const inv = buildTouchupInvocation({pass, printer: config.process, handoff: config, claudePath: '/claude', engine: 'fusion', documentId: 'owned-token', instructions: 'A cube'});
  assert.ok(!JSON.stringify(inv.env).includes(secret));
  assert.ok(!JSON.stringify(inv.mcpConfig).includes(secret));
  const progress = [];
  const result = await runTouchupWorker(inv, pass, {spawn: fakeWorker({status: 'needs_closeup', summary: `Message ${secret}`, closeup: `Closeup ${secret}`, changes: [{tag: 'changed', text: `Used ${secret}`}], ask: {question: `Explain ${secret}`}}, `Progress ${secret}`), onProgress: value => progress.push(value)});
  assert.ok(!JSON.stringify({result, progress}).includes(secret));
  assert.match(result.summary, /\[redacted\]/);
  assert.equal(progress[0].lastText, 'Progress [redacted]');
  assert.equal(result.changes[0].text, 'Used [redacted]');
  assert.equal(result.ask.question, 'Explain [redacted]');
  assert.equal(result.closeup, 'Closeup [redacted]');
  const failed = await runTouchupWorker(inv, pass, {spawn: fakeWorker({status: 'failed', summary: `Failure ${secret}`})});
  assert.equal(failed.reason, 'Failure [redacted]');
});

// One engine: the printer MCP's code design engine (cad/1) is chosen whenever it is there and set up. A failed check
// cannot open a desktop application.
const CAD_TOOLS = ['cad_status', 'cad_setup', 'cad_run', 'cad_check_fit'];
const LEGACY_TOOLS = ['blender_mcp_status', 'blender_mcp_call', 'fusion_mcp_status', 'fusion_mcp_new_design', 'fusion_mcp_call', 'fusion_mcp_export'];
const cadStatus = (ready, configured = ready) => ({structuredContent: {configured, ready, python: configured ? '/cad/python' : null, build123d: '0.13.0', platform: 'darwin'}, content: []});

test('automatic design stays on code, including a saved Fusion archive and an explicit code preference', async () => {
  for (const kind of ['copy', 'fit']) {
    for (const extra of [{}, {preferredEngine: 'code'}, {design: {f3d: '/saved/legacy.f3d'}}, {design: {script: '/p/model.py', parameters: '/p/parameters.json'}}]) {
      const ready = bridge({cad_status: cadStatus(true)}, [...CAD_TOOLS, ...LEGACY_TOOLS]);
      assert.deepEqual(await chooseEngine({handoff, kind, ...extra}, ready), {engine: 'code'});
      assert.deepEqual(ready.calls.map(call => call.name), ['cad_status']);
    }
  }
  const designer = bridge({cad_status: cadStatus(true)}, [...CAD_TOOLS, ...LEGACY_TOOLS]);
  await assert.rejects(chooseEngine({handoff, kind: 'copy', designerCopy: true}, designer), /Update .*3MF/);
  assert.deepEqual(designer.calls, [], 'missing archive support must not launch an editor');
});

test('a native 3MF edit keeps the working archive, checks the original settings and refuses a rebuilt project', async () => {
  const root = await tempDir('touchup-designer-code-');
  const working = join(root, 'working.3mf'), original = join(root, 'designer.3mf');
  await writeFile(working, 'existing edits'); await writeFile(original, 'original project');
  const {readFile} = await import('node:fs/promises');
  const request = {root, objectId: 'o', handoff, kind: 'copy', designerCopy: true, scan: [working, original],
    photos: [], claudePath: '/c', instructions: 'Change the logo'};
  const calls = [];
  let changedSettings = false, ready = true;
  const client = () => ({
    connect: async () => {}, close: async () => {},
    hasTool: name => [...CAD_TOOLS, ...LEGACY_TOOLS, 'get_slice_settings'].includes(name),
    getTool: name => ({name, outputSchema: {type:'object', properties:{three_mf:{type:'string'}, three_mf_project:{type:'object'}}}}),
    callTool: async (name, args) => {
      calls.push(name);
      if (name === 'cad_status') return cadStatus(ready);
      if (name === 'cad_setup') { assert.deepEqual(args, {install: true}); return {isError: true, structuredContent: {status: 'error', code: 'cad-failed', message: 'No room left.'}, content: []}; }
      assert.equal(name, 'get_slice_settings');
      const bad = changedSettings && args.source_path.endsWith('touched.3mf');
      return text({summary: {layer_height: bad ? 0.2 : 0.12}, raw_key_count: 420});
    },
  });
  const deps = {client, codeLockPath: join(root, 'code.lock'),
    guidance: async () => ({design: 'D', slicing: 'S', cad: 'Edit with project_3mf("kit").'}),
    run: async (inv, pass) => {
      assert.equal(inv.engine, 'code');
      const rules = inv.args[inv.args.indexOf('--append-system-prompt') + 1];
      assert.match(rules, /working 3MF project as a declared input/);
      assert.match(rules, /other parts, plate placement, painted colours, print settings/);
      assert.doesNotMatch(rules, /write the whole project.*out\/touched|Export the merged mesh/);
      assert.deepEqual(await Promise.all(pass.scanPaths.map(path => readFile(path, 'utf8'))), ['existing edits', 'original project']);
      for (const path of pass.scanPaths) assert.ok(inv.args.at(-1).includes(path));
      const parts = join(pass.outDir, 'touched.3mf');
      await writeFile(parts, 'edited project');
      return {status: 'done', model: join(pass.outDir, 'touched.stl'), parts, design: {script: '/work/script.py', parameters: '/work/p.json'},
        renders: [], checkpoints: [], stats: {seconds: 1, toolCalls: 1}};
    }};
  const edited = await runTouchup(request, deps);
  assert.equal(edited.status, 'done');
  assert.equal(edited.engine, 'code');
  assert.ok(edited.parts.endsWith('touched.3mf'));
  assert.deepEqual(calls, ['cad_status', ...Array(4).fill('get_slice_settings')]);
  changedSettings = true;
  const rebuilt = await runTouchup(request, deps);
  assert.equal(rebuilt.status, 'failed');
  assert.equal(rebuilt.model, undefined);
  assert.equal(rebuilt.parts, undefined);
  assert.equal(rebuilt.design, undefined);
  ready = false; calls.length = 0;
  await assert.rejects(runTouchup(request, deps), /engine isn't ready: No room left. Check it in Settings/);
  assert.deepEqual(calls, ['cad_status', 'cad_status', 'cad_setup'], 'it tried to set the engine up, and no pass ran');
  assert.equal(await readFile(working, 'utf8'), 'existing edits');
  assert.equal(await readFile(original, 'utf8'), 'original project');
});

test('an unavailable, unverified or slow code engine never opens Fusion, even for a fit', async () => {
  const root = await tempDir('touchup-code-refused-');
  for (const kind of ['fit', 'copy']) {
    for (const answer of [undefined, cadStatus(false), cadStatus(false, true), error('no response'), () => { throw new Error('timed out'); }]) {
      const check = bridge({cad_status: answer, fusion_mcp_status: text({configured: true, connected: true})},
        answer ? [...CAD_TOOLS, ...LEGACY_TOOLS] : LEGACY_TOOLS);
      const stages = [];
      await assert.rejects(runTouchup({root, objectId: 'o', handoff, kind, photos: [], scan: [], claudePath: '/c',
        instructions: 'A hook', onStage: (...args) => stages.push(args)}, {...check, codeLockPath: join(root, 'code.lock'),
        run: async () => assert.fail('worker started')}),
        answer ? /engine isn't ready.*Settings/ : /Update .* in Settings/);
      assert.deepEqual(stages, [['preparing', 'code']]);
      // Told that it isn't there, it sets the engine up first, and stops only when that fails too. When its state
      // can't be read it installs nothing: the person may have taken it out.
      const told = answer?.structuredContent?.ready === false;
      assert.deepEqual(check.calls.map(call => call.name), !answer ? [] : ['cad_status', 'cad_status', ...(told ? ['cad_setup'] : [])]);
    }
  }
});

test('the first design on a computer without the engine sets it up and goes on; an engine the person took out stays out', async () => {
  const root = await tempDir('touchup-first-design-');
  const pass = {root, objectId: 'o', handoff, kind: 'copy', photos: [], scan: [], claudePath: '/c', instructions: 'A hook'};
  const start = (status, setup) => {
    const calls = [];
    const client = () => ({connect: async () => {}, close: async () => {}, hasTool: name => CAD_TOOLS.includes(name),
      callTool: async (name, args, options) => {
        calls.push([name, args]);
        if (name === 'cad_status') return status();
        assert.ok(options.onProgress && options.signal, 'an install can take minutes');
        return setup();
      }});
    const run = async () => { calls.push(['design']); return {status: 'done', model: '/m.stl', design: {script: '/s.py', parameters: '/p.json'}, renders: [], checkpoints: [], stats: {seconds: 1, toolCalls: 1}}; };
    return {calls, deps: {client, run, codeLockPath: join(root, 'code.lock'), guidance: async () => ({design: 'D', slicing: 'S', cad: 'C'})}};
  };
  let ready = false;
  const fresh = start(() => cadStatus(ready), () => { ready = true; return cadStatus(true); });
  assert.equal((await runTouchup(pass, fresh.deps)).status, 'done');
  assert.deepEqual(fresh.calls, [['cad_status', {}], ['cad_status', {}], ['cad_setup', {install: true}], ['design']]);
  // Settings, or another pass, set it up while this one waited for its turn: it isn't set up twice.
  let reads = 0;
  const waited = start(() => cadStatus(++reads > 1), () => assert.fail('set up twice'));
  assert.equal((await runTouchup(pass, waited.deps)).status, 'done');
  const out = start(() => ({structuredContent: {configured: false, ready: false, removed: true}, content: []}), () => assert.fail('put back without being asked'));
  await assert.rejects(runTouchup(pass, out.deps), /You took the code design engine out.*Set it up again in Settings/);
  assert.deepEqual(out.calls, [['cad_status', {}]]);
});

test('a code pass reads readiness and all design prompts on the same connection', async () => {
  const root = await tempDir('touchup-one-connection-');
  const calls = [];
  const info = {contract: 'counterpart/1', server: {name: 'fixture', version: '1'},
    printer: {kind: 'bambu', host: '127.0.0.1'},
    capabilities: {progress: true, layers: true, camera: 'none', filaments: 'ams', pause: true, resume: true,
      cancel: true, print3mf: true, gcode: false, partMeshes: true},
    designPrompts: {design: 'model_now', slicing: 'slice_now', cad: 'cad_now', onDemandTool: 'design_guidance',
      onDemand: [{name: 'check_loads', when: 'the bracket holds weight'}]}};
  const client = () => ({
    connect: async () => { calls.push('connect'); }, close: async () => { calls.push('close'); },
    hasTool: name => [...CAD_TOOLS, 'counterpart_printer_info', 'design_guidance'].includes(name),
    getTool: name => ({name, inputSchema: {type: 'object', properties: {configured_only: {type: 'boolean'}}}}),
    callTool: async (name, args) => {
      calls.push(name);
      if (name === 'cad_status') return cadStatus(true);
      assert.equal(name, 'counterpart_printer_info');
      assert.equal(args.configured_only, true);
      return text(info);
    },
    prompt: async name => { calls.push(name); return 'INSTRUCTION_' + name; },
  });
  const result = await runTouchup({root, objectId: 'o', handoff, kind: 'fit', photos: [], scan: [], claudePath: '/c',
    instructions: 'A bracket', design: {f3d: '/saved/legacy.f3d'}}, {client, codeLockPath: join(root, 'code.lock'),
    run: async (inv, pass) => {
      assert.equal(inv.engine, 'code');
      const rules = inv.args[inv.args.indexOf('--append-system-prompt') + 1];
      for (const name of ['model_now', 'slice_now', 'cad_now', 'check_loads']) assert.ok(rules.includes(name), name);
      assert.doesNotMatch(inv.args.join(' '), /legacy\.f3d/);
      return {status: 'done', model: join(pass.outDir, 'touched.stl'), renders: [], checkpoints: [], stats: {seconds: 1, toolCalls: 1}};
    }});
  assert.equal(result.status, 'done');
  assert.deepEqual(calls, ['connect', 'cad_status', 'counterpart_printer_info', 'model_now', 'slice_now', 'cad_now', 'close']);
});

test('a project whose passes ran on Blender moves to the code engine while the MCP re-checks itself after an update (#609)', async () => {
  const {CAD_STATUS_TIMEOUT_MS} = await import('../dist/touchup/code-engine.js');
  const {cadCalls} = await import('../dist/cad-settings.js');
  // The under desk screw", in a project whose eight passes ran on Blender; the pass ran on Blender and said the
  // engine "isn't set up". The first cad_status after an MCP update that changed the engine re-runs its confined
  // round trip (bambu-printer-mcp 1.1.90: 14–22 s measured, and it waits up to 25 s for a busy engine), and a caller
  // that gives up cancels it.
  const RECHECK_MS = 22_000;
  const deadlines = [];
  const rechecking = () => ({
    async connect() {}, async close() {},
    hasTool: name => [...CAD_TOOLS, ...LEGACY_TOOLS].includes(name),
    getTool: name => ({name, inputSchema: {type: 'object', properties: {bind_document: {type: 'boolean'}}}}),
    async callTool(name, _args, options = {}) {
      if (name !== 'cad_status') return text(name === 'fusion_mcp_new_design' ? {document_binding: 1, document_id: 'owned-token'} : {configured: true, connected: true});
      deadlines.push(options.timeoutMs);
      if (!(options.timeoutMs >= RECHECK_MS)) throw new Error(`cad_status timed out after ${options.timeoutMs} ms`);
      return cadStatus(true);
    },
  });
  // A change to a Blender-made model: no saved design, no project engine of its own.
  for (const kind of ['fit', 'copy']) assert.deepEqual(await chooseEngine({handoff, kind}, {client: rechecking}), {engine: 'code'}, kind);
  // The pass waits as long for cad_status as Settings' own row does.
  const settings = cadCalls(() => handoff, () => rechecking());
  assert.equal((await settings.status()).status.ready, true);
  assert.ok(deadlines.length >= 3 && deadlines.every(ms => ms === CAD_STATUS_TIMEOUT_MS), `one deadline for every cad_status read: ${deadlines}`);
});

test('a pass on one engine never resumes a session from another: a Blender attempt\'s next request on the code engine starts fresh (#609)', async () => {
  const root = await tempDir('touchup-resume-engine-');
  const previous = join(root, 'passes', 'pass', 'previous');
  await mkdir(join(previous, 'out', 'checkpoints'), {recursive: true});
  const invocations = [];
  const deps = ready => ({
    fusionLockPath: join(root, 'fusion.lock'), codeLockPath: join(root, 'code.lock'),
    client: bridge({cad_status: cadStatus(ready)}, [...CAD_TOOLS, ...LEGACY_TOOLS]).client,
    guidance: async () => ({design: 'D', slicing: 'S', cad: 'MCP CAD PROMPT'}),
    run: async (inv, pass) => { invocations.push(inv); return {status: 'done', sessionId: 'new', model: join(pass.outDir, 'touched.stl'), renders: [], checkpoints: [], stats: {seconds: 1, toolCalls: 1}}; },
  });
  const request = resume => ({root, objectId: 'pass', scan: [], photos: [], handoff, claudePath: '/c', instructions: 'A hanger', note: 'Use the new design engine so that this comes with the under desk screw', kind: 'fit', resume});
  // The Blender attempt stopped at a limit; the code engine is ready now.
  const moved = await runTouchup(request({sessionId: 'blender-session', passDir: previous, engine: 'blender'}), deps(true));
  assert.equal(moved.engine, 'code');
  const cold = invocations.at(-1);
  assert.equal(cold.args.includes('--resume'), false, 'a code pass never continues a Blender session');
  assert.doesNotMatch(cold.args.at(-1), /Continue from where you stopped/);
  assert.match(cold.args.at(-1), /Use the new design engine so that this comes with the under desk screw/, 'the new request still reaches the worker');
  assert.equal(moved.resume, undefined);
  // The same engine still continues its own session, and a pass saved before passes recorded their engine does too.
  for (const resume of [{sessionId: 'own-session', passDir: previous, engine: 'code'}, {sessionId: 'own-session', passDir: previous}]) {
    const same = await runTouchup(request(resume), deps(true));
    assert.equal(same.engine, 'code');
    assert.deepEqual(invocations.at(-1).args.slice(invocations.at(-1).args.indexOf('--resume'), invocations.at(-1).args.indexOf('--resume') + 2), ['--resume', 'own-session']);
    assert.match(invocations.at(-1).args.at(-1), /Continue from where you stopped/);
  }
});

test('a pass offers only its own engine\'s tools and says which engine it is on: no cad_* outside a code pass (#609)', async () => {
  const root = await tempDir('touchup-engine-tools-');
  const pass = await prepareTouchupPass({root: join(root, 'passes'), objectId: 'pass', scan: [], photos: [], requirePhotos: false});
  const printer = {command: '/usr/bin/node', args: ['/mcp/index.js']};
  const disallowed = inv => inv.args[inv.args.indexOf('--disallowedTools') + 1];
  const rules = inv => inv.args[inv.args.indexOf('--append-system-prompt') + 1];
  // Nov 11: a pass on another engine ran cad_setup twice and about twenty cad_run calls hunting for a folder the engine
  // would write to. A Fusion pass has no cad_* tools at all (Claude Code 2.1.322 drops them from the tool list).
  const fusion = buildTouchupInvocation({pass, printer, claudePath: '/c', kind: 'fit', engine: 'fusion', documentId: 'doc', handoff, instructions: 'A hanger'});
  assert.equal(disallowed(fusion), 'mcp__printer__cad_*,mcp__printer__blender_mcp_*');
  assert.match(rules(fusion), /This pass runs on Fusion/);
  const located = buildTouchupInvocation({pass, printer, claudePath: '/c', locate: true});
  assert.equal(disallowed(located), 'mcp__printer__blender_mcp_*,mcp__printer__fusion_mcp_*');
  // A code pass has the code engine's tools and its design folder, and none of the MCP's Blender or Fusion tools.
  const code = buildTouchupInvocation({pass, printer, claudePath: '/c', kind: 'fit', engine: 'code', instructions: 'A hanger', guidance: {design: 'D', slicing: 'S', cad: 'MCP CAD PROMPT'}});
  assert.equal(disallowed(code), 'mcp__printer__blender_mcp_*,mcp__printer__fusion_mcp_*');
  assert.match(rules(code), /This pass runs on the printer MCP's code design engine/);
  assert.match(code.args.at(-1), /- Design folder \(output_dir for every cad_run\): /);
  assert.equal(code.args.some(arg => arg.includes('mcp__printer__cad_')), false);
  // A resumed attempt whose session is gone starts cold with the same tools.
  const runs = [];
  const result = await runTouchup({root, objectId: 'pass', scan: [], photos: [], handoff, claudePath: '/c', instructions: 'A hanger', note: 'Taller', kind: 'fit',
    resume: {sessionId: 'gone', passDir: pass.dir, engine: 'code'}}, {
    codeLockPath: join(root, 'code.lock'),
    client: bridge({cad_status: cadStatus(true)}, CAD_TOOLS).client, guidance: async () => ({design: 'D', slicing: 'S', cad: 'MCP CAD PROMPT'}),
    run: async (inv, made) => { runs.push(inv.args); return runs.length === 1
      ? {status: 'failed', resumeUnavailable: true, renders: [], checkpoints: [], stats: {seconds: 0, toolCalls: 0}}
      : {status: 'done', model: join(made.outDir, 'touched.stl'), renders: [], checkpoints: [], stats: {seconds: 1, toolCalls: 1}}; },
  });
  assert.equal(result.resume?.outcome, 'cold-start');
  assert.equal(runs[1].includes('--resume'), false);
  assert.equal(runs[1][runs[1].indexOf('--disallowedTools') + 1], 'mcp__printer__blender_mcp_*,mcp__printer__fusion_mcp_*');
});

test('the composed rules for a code pass: the MCP\'s cad_design prompt plus only Counterpart\'s own sections, with no other engine or script-format words', () => {
  const guidance = {design: 'MCP DESIGN GUIDANCE', slicing: 'MCP SLICING GUIDANCE', cad: 'MCP CAD PROMPT'};
  const fit = systemRules({kind: 'fit', engine: 'code', request: true}, guidance);
  const copy = systemRules({kind: 'copy', engine: 'code'}, guidance);
  for (const [name, rules] of [['fit', fit], ['copy', copy]]) {
    assert.match(rules, /The printer MCP's code design engine/, name);
    assert.ok(rules.includes('MCP CAD PROMPT'), `${name}: the MCP's own engine prompt is included as served`);
    assert.ok(rules.indexOf('MCP CAD PROMPT') < rules.indexOf('MCP DESIGN GUIDANCE'), `${name}: the engine prompt comes before the manufacturing guidance`);
    assert.doesNotMatch(rules, /Blender|blender_mcp|fusion_mcp|Fusion/, `${name}: no other engine is named`);
    // What the script looks like and which libraries it uses is the MCP's to say (AGENTS.md: the app staples onto the MCPs).
    assert.doesNotMatch(rules.replace('MCP CAD PROMPT', ''), /build123d|trimesh|manifold|load_scan|def build|\bP = \{|numpy|scipy|\.py\b/, `${name}: no script-format knowledge`);
    assert.doesNotMatch(rules, /\(01\.stl, 02\.stl/, `${name}: Counterpart keeps every run as a checkpoint itself`);
    assert.match(rules, /mark the run of the whole model you select as the result so far final/, `${name}: the worker marks the selected run final`);
    assert.match(rules, /Never mark final a run that measures or prepares the scan/, `${name}: measuring runs never become the model`);
    assert.match(rules, /orientation it should print on the bed/, `${name}: exported in print orientation`);
  }
  assert.ok(fit.includes(RULE_SECTIONS.newDesign) && fit.includes(RULE_SECTIONS.fitSizes));
  assert.equal(fit.includes(RULE_SECTIONS.captured), false);
  assert.match(fit, /cad_check_fit/, 'a fit can check itself against the scan');
  assert.doesNotMatch(fit, /out\/touched\.stl/, 'a code worker writes no files itself: the touched run is the whole model');
  // #859 fix 5: a code pass makes its colour parts in the model's own run, never one re-run per colour.
  assert.match(fit, /same cad_run as the model: build\(\) in the run you mark final returns project_3mf\(\)/, 'several colours come from the final run');
  assert.match(fit, /Counterpart keeps it as out\/touched\.3mf/, 'and still end as the 3MF');
  assert.match(systemRules({kind: 'fit', engine: 'fusion', request: true}), /counterpart_make_3mf into out\/touched\.3mf/, 'Fusion still combines one STL per colour');
  assert.match(systemRules({kind: 'fit', engine: 'fusion', request: true}), /Still export the whole model to out\/touched\.stl\./);
  // How to prepare the reference and that a fit check never resizes a measured interface are the MCP's (cad_design).
  assert.doesNotMatch(fit.replace('MCP CAD PROMPT', ''), /never rescale|as information|never to choose a size/i, 'no sentence duplicates the MCP\'s cad_design prompt');
  // The captured-object rules stay Counterpart's, and apply to a code cleanup pass.
  assert.ok(copy.includes(RULE_SECTIONS.captured));
  assert.match(copy, /First say what the object is/);
  assert.match(copy, /tagged assumed, or estimated with toleranceMm/);
  assert.match(copy, /Organic and handmade surfaces/);
  assert.match(systemRules({kind: 'copy', engine: 'fusion'}), /\(01\.stl, 02\.stl, …\)/);
});

test('a code cleanup pass names the converted scan with its units and up axis, and the MCP may write only inside the project\'s passes', async () => {
  const root = await tempDir('touchup-code-inv-');
  const source = join(root, 'source');
  await mkdir(source, {recursive: true});
  for (const name of ['mesh.obj', 'mesh.mtl', 'mesh_basecolor_0.png']) await writeFile(join(source, name), name);
  const pass = await prepareTouchupPass({root: join(root, 'passes'), objectId: 'pass', scan: ['mesh.obj', 'mesh.mtl', 'mesh_basecolor_0.png'].map(name => join(source, name)), photos: [], requirePhotos: false});
  const printer = {command: '/usr/bin/node', args: ['/mcp/index.js'], env: {CAD_OUTPUT_DIRS: '/users/own/designs', BAMBU_TOKEN: 'secret'}};
  const inv = buildTouchupInvocation({pass, printer, claudePath: '/c', kind: 'copy', engine: 'code', scanFrame: {unitMetres: 1, upAxis: 'Y'},
    guidance: {design: 'D', slicing: 'S', cad: 'MCP CAD PROMPT'}});
  const prompt = inv.args.at(-1);
  assert.match(prompt, /- Scan: .*mesh\.obj, .*mesh\.mtl, .*mesh_basecolor_0\.png/);
  assert.match(prompt, /1 unit is 1 metre and \+Y is up/);
  assert.match(prompt, new RegExp(`- Design folder \\(output_dir for every cad_run\\): ${join(pass.dir, 'cad').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  assert.doesNotMatch(prompt, /Checkpoints folder/, 'every cad_run is a checkpoint; Counterpart files them');
  assert.doesNotMatch(prompt, /get_stl_info/);
  const env = inv.mcpConfig.mcpServers.printer.env;
  assert.equal(env.CAD_OUTPUT_DIRS, ['/users/own/designs', join(root, 'passes', 'pass')].join(':'), 'the person\'s own roots stay, and this project\'s passes are added');
  assert.equal(env.BAMBU_TOKEN, 'secret', 'the printer MCP is otherwise unchanged');
  // A Fusion pass writes no CAD roots.
  const fusion = buildTouchupInvocation({pass, printer, claudePath: '/c', kind: 'copy', engine: 'fusion', documentId: 'doc', handoff});
  assert.equal(fusion.mcpConfig.mcpServers.printer.env?.CAD_OUTPUT_DIRS === undefined || fusion.mcpConfig.mcpServers.printer.env.CAD_OUTPUT_DIRS === '/users/own/designs', true);
  // A change to a code design starts from its saved script and parameters.
  const change = buildTouchupInvocation({pass, printer, claudePath: '/c', kind: 'fit', engine: 'code', instructions: 'A holder', note: 'Make it 1 mm taller', currentModel: true,
    design: {script: join(pass.dir, 'design', 'touched.py'), parameters: join(pass.dir, 'design', 'touched.parameters.json')}});
  assert.match(change.args.at(-1), new RegExp(`The current design is a code design: ${join(pass.dir, 'design', 'touched.py').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\(its parameters: .*touched\\.parameters\\.json\\)`));
  assert.match(change.args.at(-1), /code design guidance says for an edit/);
});

test('a code pass never touches a desktop app: it converts the capture, reads cad_design, and a change starts from the saved design', async () => {
  const {readFile} = await import('node:fs/promises');
  const root = await tempDir('touchup-code-pass-');
  const usdz = join(root, 'scan.usdz');
  await writeFile(usdz, 'usdz');
  const ready = bridge({cad_status: cadStatus(true)}, [...CAD_TOOLS, ...LEGACY_TOOLS]);
  const log = [], stages = [];
  const deps = {
    fusionLockPath: join(root, 'fusion.lock'), codeLockPath: join(root, 'code.lock'),
    client: ready.client,
    convertCapture: async (source, out) => {
      log.push(`convert ${source.split('/').at(-1)}`);
      const files = [];
      for (const name of ['mesh.obj', 'mesh.mtl', 'mesh_basecolor_0.png']) { await writeFile(join(out, name), name); files.push(join(out, name)); }
      return {files, frame: {unitMetres: 1, upAxis: 'Y'}};
    },
    guidance: async () => { log.push('guidance'); return {design: 'D', slicing: 'S', cad: 'MCP CAD PROMPT'}; },
    run: async (inv, pass) => {
      log.push('run');
      const rules = inv.args[inv.args.indexOf('--append-system-prompt') + 1];
      assert.ok(rules.includes('MCP CAD PROMPT'));
      assert.doesNotMatch(rules, /Blender/);
      assert.match(inv.args.at(-1), /mesh\.obj.*1 unit is 1 metre and \+Y is up/);
      assert.doesNotMatch(inv.args.at(-1), /scan\.usdz/, 'the worker gets the converted mesh, which the engine can read');
      assert.equal(inv.engine, 'code');
      return {status: 'done', model: join(pass.outDir, 'touched.stl'), renders: [], checkpoints: [], stats: {seconds: 1, toolCalls: 1}};
    },
  };
  const result = await runTouchup({root, objectId: 'obj', scan: [usdz], photos: [], handoff, claudePath: '/c', instructions: 'Clean it up', kind: 'copy',
    onStage: (stage, engine) => stages.push([stage, engine])}, deps);
  assert.equal(result.engine, 'code');
  assert.deepEqual(log, ['convert scan.usdz', 'guidance', 'run'], 'no desktop app is started');
  assert.deepEqual(stages, [['preparing', 'code'], ['working', 'code']]);
  assert.equal(ready.calls.some(call => call.name.startsWith('fusion_') || call.name.startsWith('blender_')), false);

  // An MCP that has the engine but serves no cad_design prompt is one to update: nothing runs.
  log.length = 0;
  const noPrompt = await runTouchup({root, objectId: 'obj', scan: [usdz], photos: [], handoff, claudePath: '/c', instructions: 'Clean it up', kind: 'copy'},
    {...deps, guidance: async () => ({design: 'D', slicing: 'S'})});
  assert.equal(noPrompt.status, 'failed');
  assert.match(noPrompt.reason, /^Update bambu-printer-mcp in Settings → Printers/);
  assert.equal(log.includes('run'), false);

  // Conversion failures stop before the worker, even if both desktop bridges are available.
  log.length = 0;
  await assert.rejects(runTouchup({root, objectId: 'obj', scan: [usdz], photos: [], handoff, claudePath: '/c', instructions: 'Make it fit', kind: 'fit'},
    {...deps, convertCapture: async () => { throw new Error('Capture conversion failed or was unqualified'); }}), /couldn't read this scan/);
  assert.deepEqual(log, []);
  assert.ok(ready.calls.every(call => call.name === 'cad_status'));

  // A change to a code design: its script, parameters and input snapshots are copied into the pass, and the
  // copy's inputs list points at the copies (the saved design itself is never written to).
  const saved = join(root, 'project', 'current', 'design');
  await mkdir(join(saved, 'inputs'), {recursive: true});
  await writeFile(join(saved, 'touched.py'), 'script');
  await writeFile(join(saved, 'touched.parameters.json'), '{"cup_h":70}');
  await writeFile(join(saved, 'inputs', 'mesh.obj'), 'mesh');
  await writeFile(join(saved, 'touched.inputs.json'), JSON.stringify({scan: join(saved, 'inputs', 'mesh.obj')}));
  const model = join(root, 'model.stl');
  await writeFile(model, 'solid x\nendsolid x\n');
  let copied;
  await runTouchup({root, objectId: 'obj', scan: [model], photos: [], handoff, claudePath: '/c', instructions: 'A holder', note: 'Make it 1 mm taller', currentModel: true, kind: 'fit',
    design: {script: join(saved, 'touched.py'), parameters: join(saved, 'touched.parameters.json'), inputs: join(saved, 'touched.inputs.json')}},
  {...deps, guidance:async()=>({design:'D',cad:'C',slicing:'S',scoped:true,revisionSource:true}), run: async (inv, pass) => {
    const design = join(pass.dir, 'design');
    assert.equal(inv.mcpConfig.mcpServers.printer.env.COUNTERPART_PASS_SOURCE,join(design,'touched.py'));
    assert.match(inv.args.at(-1),/cad_read_source/);
    assert.doesNotMatch(inv.args.at(-1),/cup_h/,'only fetch source on demand');
    copied = {script: await readFile(join(design, 'touched.py'), 'utf8'), parameters: await readFile(join(design, 'touched.parameters.json'), 'utf8'),
      inputs: JSON.parse(await readFile(join(design, 'touched.inputs.json'), 'utf8')), mesh: await readFile(join(design, 'inputs', 'mesh.obj'), 'utf8')};
    assert.deepEqual(copied.inputs, {scan: join(design, 'inputs', 'mesh.obj')});
    assert.match(inv.args.at(-1), new RegExp(`code design: ${join(design, 'touched.py').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
    return {status: 'done', model: join(pass.outDir, 'touched.stl'), renders: [], checkpoints: [], stats: {seconds: 1, toolCalls: 1}};
  }});
  assert.deepEqual({...copied, inputs: undefined}, {script: 'script', parameters: '{"cup_h":70}', inputs: undefined, mesh: 'mesh'});
  assert.equal(await readFile(join(saved, 'touched.inputs.json'), 'utf8'), JSON.stringify({scan: join(saved, 'inputs', 'mesh.obj')}));
});

// #852: David's DAD scan (200.9 MB, rebuilt on his Mac) went to a hung Fusion, then failed 8 × 30 s later, and the
// reason the code engine passed it over was never said. A Mac with neither Fusion nor Blender was told to install Blender.
test('a scan the code engine can\'t read says why first, and never sends anyone to install an app for it (#852)', async () => {
  const root = await tempDir('touchup-unreadable-');
  const usdz = join(root, 'scan.usdz');
  await writeFile(usdz, 'usdz');
  const ready = bridge({cad_status: cadStatus(true), fusion_mcp_status: text({configured: false, connected: false})}, [...CAD_TOOLS, ...LEGACY_TOOLS]);
  const log = [];
  const result = runTouchup({root, objectId: 'obj', scan: [usdz], photos: [], handoff, claudePath: '/c', instructions: 'A replica', kind: 'copy',
    onProgress: progress => { for (const entry of progress.activity ?? []) log.push(`activity ${entry.text}`); }}, {
    fusionLockPath: join(root, 'fusion.lock'), codeLockPath: join(root, 'code.lock'), client: ready.client,
    convertCapture: async () => { throw new CaptureConversionError('Capture conversion failed or was unqualified', '/Root/Mesh: invalid topology', 'failed'); },
    run: async () => { log.push('run'); throw new Error('no worker runs'); }});
  // It fails the way a pass that couldn't start does (the service records it never resumable: canRetryCleanup false).
  const failure = await result.then(() => undefined, error => error);
  assert.ok(failure instanceof Error, 'the pass fails');
  assert.match(failure.message, /^The code design engine couldn't read this scan/);
  assert.match(failure.message, /invalid topology/, 'with the converter\'s own reason');
  assert.doesNotMatch(failure.message, /blender|Install/i, 'never "install …" for a scan the code engine should read');
  assert.match(log[0], /^activity The code design engine couldn't read this scan.*invalid topology/, 'the real cause is said before any other engine starts');
  assert.equal(log.includes('run'), false);
});

test('an explicitly requested but unresponsive Fusion stops without starting a second app or design', async () => {
  const root = await tempDir('touchup-fusion-hung-');
  const stuck = bridge({fusion_mcp_status: text({configured: true, connected: false, addinReachable: true, fusionRunning: true})});
  await assert.rejects(runTouchup({root, objectId: 'obj', scan: [], photos: [], handoff, claudePath: '/c',
    instructions: 'A holder', kind: 'fit', preferredEngine: 'fusion'}, {
    fusionLockPath: join(root, 'fusion.lock'), client: stuck.client,
    run: async () => assert.fail('worker started')}),
    {message: "Fusion isn't responding on your Mac. Restart Fusion, then Try Again."});
  assert.deepEqual(stuck.calls.map(call => call.name), ['fusion_mcp_status']);
});

test('failed fit and copy conversions never name a file on this computer (review of #853, P2-2, P2-4)', async () => {
  const root = await tempDir('touchup-unreadable-bridge-');
  const usdz = join(root, 'scan.usdz');
  await writeFile(usdz, 'usdz');
  const ready = bridge({cad_status: cadStatus(true)}, [...CAD_TOOLS, ...LEGACY_TOOLS]);
  const where = '/Users/david/Library/Application Support/Scan to Make/capture/objects/b8/scan/scan.usdz';
  const activity = [];
  for (const kind of ['fit', 'copy']) {
    const failure = await runTouchup({root, objectId: 'obj', scan: [usdz], photos: [], handoff, claudePath: '/c', instructions: 'A replica', kind,
      onProgress: progress => activity.push(...(progress.activity ?? []).map(entry => entry.text))}, {
      fusionLockPath: join(root, 'fusion.lock'), codeLockPath: join(root, 'code.lock'), client: ready.client,
      convertCapture: async () => { throw new CaptureConversionError('Capture conversion failed or was unqualified', `could not open USD stage: ${where}`, 'failed'); },
      run: async () => { throw new Error('no worker runs'); }}).then(() => undefined, error => error);
    assert.match(failure.message, /^The code design engine couldn't read this scan \(it couldn't be converted: could not open USD stage: <file>\)/);
    assert.doesNotMatch(failure.message, /Users|david|Application Support|blender|Blender/i);
  }
  assert.ok(activity.length >= 2 && activity.every(line => !/\/Users|~\//.test(line)), 'nor does the activity');
  // A USD prim path says where in the scan, so it stays; every kind of file path goes.
  assert.equal(publicConversionReason('/Root/Mesh: invalid topology'), '/Root/Mesh: invalid topology');
  assert.equal(publicConversionReason("unresolved dependencies: ['/private/var/folders/x/y.png', '~/scan.usdz']"), "unresolved dependencies: ['<file>', '<file>']");
  assert.equal(publicConversionReason('dependency outside source: /home/tester/scans/a.usdz'), 'dependency outside source: <file>');
});

test('resume and cold fallback use the current printer, with private labels only in the data block and identical spares grouped',async()=>{
  const root=await tempDir('touchup-printer-context-');
  const {client}=bridge({cad_status:cadStatus(true)},CAD_TOOLS);
  const printer={model:'H3C',inventory:'reported',observedAt:new Date().toISOString(),tools:[{id:19,diameterMm:0.6,slot:31}],
    loaded:[{slot:31,material:'PLA',name:'Wood',feed:'ams',colour:'#3F231C'}]};
  const spare={material:'TPU',name:'Soft blue',colour:'#5599CC'};
  const attempts=[];
  const result=await runTouchup({root,objectId:'shoe',scan:[],photos:[],handoff,claudePath:'/c',instructions:'An insert',kind:'fit',note:'Add tread',
    resume:{sessionId:'gone',passDir:root,engine:'code'},readSpares:async()=>[spare,{...spare,colour:'#1199CC'},spare]}, {
    client,codeLockPath:join(root,'code.lock'),guidance:async()=>({design:'D',slicing:'S',cad:'C',printer}),
    run:async(inv,pass)=>{
      attempts.push(inv.args.slice());
      return attempts.length===1 ? {status:'failed',resumeUnavailable:true,stats:{seconds:0,toolCalls:0},renders:[],checkpoints:[]}
        : {status:'done',model:join(pass.outDir,'touched.stl'),renders:[],checkpoints:[],stats:{seconds:1,toolCalls:1}};
    },
  });
  assert.equal(result.resume?.outcome,'cold-start');
  assert.deepEqual(attempts.map(args=>args.includes('--resume')),[true,false]);
  for (const args of attempts) {
    const rules=args[args.indexOf('--append-system-prompt')+1], prompt=args.at(-1);
    assert.match(rules,/Spares require loading/);
    assert.doesNotMatch(rules,/Soft blue|#3F231C|#5599CC/);
    assert.match(prompt,/Add tread/);
    assert.equal(prompt.match(/Current printer and filament inventory/g).length,1);
    assert.deepEqual(JSON.parse(prompt.split('\n').at(-1)),{printer,sparesOnHand:[{material:'TPU',name:'Soft blue',colours:['#5599CC','#1199CC']}]});
  }
});

test('a queued design refreshes expired tools and the cold retry cannot reuse an expired spool or deleted spare',async()=>{
  const root=await tempDir('touchup-wait-');
  const {client}=bridge({cad_status:cadStatus(true)},CAD_TOOLS);
  const base={model:'H3C',configuredNozzleMm:0.4,volumeMm:[330,320,325]};
  const stale={...base,inventory:'reported',observedAt:new Date(Date.now()-60_000).toISOString(),
    loaded:[{slot:28,material:'ABS',colour:'#123456',feed:'ams'}],tools:[{id:16,diameterMm:0.6}]};
  const fresh={...base,inventory:'reported',observedAt:new Date().toISOString(),loaded:[{slot:32,material:'PLA',feed:'ams'}]};
  let reads=0;
  const received=[];
  await runTouchup({root,objectId:'insert',scan:[],photos:[],handoff,claudePath:'/c',instructions:'An insert',kind:'fit',
    resume:{sessionId:'gone',passDir:root,engine:'code'},readSpares:async()=>received.length?[]:[{material:'TPU',colour:'#436277'}]},{
    client,codeLockPath:join(root,'code.lock'),guidance:async()=>({design:'D',slicing:'S',cad:'C',printer:++reads===2?fresh:stale}),
    run:async(inv,pass)=>{
      received.push(JSON.parse(inv.args.at(-1).split('\n').at(-1)));
      return received.length===1 ? {status:'failed',resumeUnavailable:true,stats:{seconds:0,toolCalls:0},renders:[],checkpoints:[]}
        : {status:'done',model:join(pass.outDir,'touched.stl'),renders:[],checkpoints:[],stats:{seconds:1,toolCalls:1}};
    }
  });
  assert.deepEqual(received[0].printer,fresh);
  assert.equal(received[0].sparesOnHand[0].material,'TPU');
  assert.deepEqual(received[1],{printer:{...base,inventory:'unknown'},sparesOnHand:[]});
});

test('unbounded design work with or without extended verification keeps the intended process',async()=>{
  const root=await tempDir('touchup-verification-');
  const suggestedProcess={goals:['clear-through']};
  const {client}=bridge({cad_status:cadStatus(true)},CAD_TOOLS);
  for(const [extendedVerification,processIntent] of [[false,undefined],[true,undefined],[true,{goals:['diffuser']}]]){
    let budget;
    const result=await runTouchup({root,objectId:'assembly',scan:[],photos:[],handoff,claudePath:'/c',instructions:'A window',kind:'fit'},{
      client,codeLockPath:join(root,'code.lock'),
      guidance:async()=>({design:'D',slicing:'S',cad:'C',extendedVerification,suggestedProcess}),
      run:async(_inv,pass,options)=>{
        budget=options.maxToolCalls;
        return {status:'done',model:join(pass.outDir,'touched.stl'),renders:[],checkpoints:[],stats:{seconds:1,toolCalls:1},processIntent};
      }
    });
    assert.equal(budget,undefined);
    assert.deepEqual(result.processIntent,processIntent??suggestedProcess);
  }
});
