import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp, mkdir, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {aiTweakInternals, modelAccessFromEnv} from '../dist/ai-tweak.js';
import {collectCodeRuns} from '../dist/touchup/code-engine.js';
import {systemRules} from '../dist/touchup/invocation.js';

test('Pass 2: Claude Code and Anthropic API honor configured model and reasoningEffort', () => {
  const claudeEnv = modelAccessFromEnv({
    SCAN_TO_MAKE_AI_ACCESS: 'claude-code',
    SCAN_TO_MAKE_AI_MODEL: 'claude-sonnet-4-6',
    SCAN_TO_MAKE_AI_EFFORT: 'high',
  });
  assert.deepEqual(claudeEnv, {kind: 'claude-code', model: 'claude-sonnet-4-6', reasoningEffort: 'high'});

  const apiAccess = modelAccessFromEnv({
    SCAN_TO_MAKE_AI_ACCESS: 'api',
    SCAN_TO_MAKE_AI_PROVIDER: 'anthropic',
    SCAN_TO_MAKE_AI_KEY_ENV: 'MY_ANTHROPIC_KEY',
    SCAN_TO_MAKE_AI_MODEL: 'claude-opus-4-6',
    SCAN_TO_MAKE_AI_EFFORT: 'max',
  });
  const plan = aiTweakInternals.plan(
    apiAccess,
    {access: apiAccess, claudePath: '/usr/local/bin/claude', env: {HOME: '/tmp/h', MY_ANTHROPIC_KEY: 'sk-ant-test'}},
    '/tmp/bin', '/tmp/t', '/tmp/c', '/tmp/p',
  );
  assert.equal(plan.cli, 'claude');
  const args = plan.args('/tmp/last', 'hello');
  assert.equal(args[args.indexOf('--model') + 1], 'claude-opus-4-6');
  assert.equal(args[args.indexOf('--effort') + 1], 'max');
  assert.equal(plan.env.ANTHROPIC_API_KEY, 'sk-ant-test');
});

test('Pass 2: collectCodeRuns refuses receipts marked final:true when the MCP refused readiness via ready:false or final_refused', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'stm-pass2-refused-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const cadDir = join(dir, 'cad');
  const outDir = join(dir, 'out');
  const checkpointsDir = join(dir, 'checkpoints');

  async function writeRun(name, patch) {
    const runDir = join(cadDir, name);
    await mkdir(runDir, {recursive: true});
    await mkdir(outDir, {recursive: true});
    await mkdir(checkpointsDir, {recursive: true});
    const stl = join(runDir, 'model.stl');
    const script = join(runDir, 'script.py');
    const parameters = join(runDir, 'params.json');
    await writeFile(stl, Buffer.alloc(84));
    await writeFile(script, 'P = {}\ndef build(): pass\n');
    await writeFile(parameters, '{}');
    const receipt = {
      status: 'completed',
      final: true,
      valid: true,
      ready: true,
      completed_at: '2026-12-30T00:00:00Z',
      stl,
      script,
      parameters,
      ...patch,
    };
    await writeFile(join(runDir, 'cad-result.json'), JSON.stringify(receipt));
  }

  for (const [tag, patch] of [
    ['not-ready', {ready: false}],
    ['final-refused', {final_refused: ['Put every body on or above Z = 0: below_bed']}],
  ]) {
    await rm(cadDir, {recursive: true, force: true});
    await rm(outDir, {recursive: true, force: true});
    await rm(checkpointsDir, {recursive: true, force: true});
    await writeRun(`cad-${tag}`, patch);
    const collected = await collectCodeRuns({dir, outDir, checkpointsDir}, async () => true);
    assert.equal(collected.final, undefined, `${tag} must not be selected as final`);
  }

  await rm(cadDir, {recursive: true, force: true});
  await rm(outDir, {recursive: true, force: true});
  await rm(checkpointsDir, {recursive: true, force: true});
  await writeRun('cad-ok', {ready: true});
  const ok = await collectCodeRuns({dir, outDir, checkpointsDir}, async () => true);
  assert.equal(ok.final, true, 'ready receipt should be accepted as final');
});

test('Pass 2: CORE_RULES in touchup invocation defaults to print orientation on Z=0', () => {
  const prompt = systemRules({kind: 'fit', engine: 'code', request: true}, {design: 'D', slicing: 'S', cad: 'C'});
  assert.match(prompt, /orientation it should print on the bed/i);
  assert.match(prompt, /plate at Z = 0/i);
});
