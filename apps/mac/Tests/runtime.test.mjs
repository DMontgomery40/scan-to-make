import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, mkdir, copyFile, writeFile, readFile, realpath, rm, chmod} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawn, spawnSync} from 'node:child_process';
import {once} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';

/** A login shell whose PATH is `path`, running the agent's own command (`-ilc <script>`) after `before`. */
async function fakeShell(root, path, before = '') {
  const shell = join(root, 'fake-shell');
  await writeFile(shell, `#!/bin/sh\nPATH='${path}'; export PATH\nexec /bin/sh -c "${before}$2"\n`);
  await chmod(shell, 0o755);
  return shell;
}
async function fakeClaude(path) {
  await mkdir(join(path, '..'), {recursive:true});
  await writeFile(path, '#!/bin/sh\n');
  await chmod(path, 0o755);
  return path;
}

async function runAgent(t, workerEnvironment = {}, configuration = '', prepare = async () => ({})) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'stm-runtime-')));
  t.after(() => rm(root, {recursive:true, force:true}));
  const resources = join(root, 'Resources');
  const state = join(root, 'private state');
  const server = join(resources, 'Payload/source/services/companion/dist');
  await mkdir(server, {recursive:true});
  await mkdir(state);
  await copyFile(new URL('../Resources/agent.mjs', import.meta.url), join(resources, 'agent.mjs'));
  await writeFile(join(state, 'app-agent-enabled'), '');
  await writeFile(join(state, 'app-migration.json'), JSON.stringify({workerEnvironment}));
  if (configuration) await writeFile(join(state, 'companion.env'), configuration);
  await writeFile(join(server, 'companion-runtime.js'), `
    exports.serveCompanion = () => require('node:fs').writeFileSync(require('node:path').join(process.env.STM_STATE, 'receipt.json'),
      JSON.stringify(Object.fromEntries(Object.entries(process.env).filter(([key]) =>
        key.startsWith('SCAN_TO_MAKE_') || key === 'BLENDER'))));
  `);
  // Hermetic: this Mac's own HOME, login shell and Claude never leak into the result.
  const home = join(root, 'home');
  await mkdir(home);
  const extra = {SHELL:await fakeShell(root, join(root, 'empty')), ...await prepare({root, home})};
  const result = spawnSync(process.execPath, [join(resources, 'agent.mjs'), 'serve'], {
    env:{STM_STATE:state, PATH:process.env.PATH, HOME:home, ...extra}, timeout:10000, encoding:'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  return {env:JSON.parse(await readFile(join(state, 'receipt.json'), 'utf8')), resources, state, root, home};
}

test('fresh agent uses bundled Python without inventing optional worker paths', async t => {
  const {env, resources, state} = await runAgent(t);
  assert.equal(env.SCAN_TO_MAKE_CAPTURE_PYTHON, join(resources, 'Payload/python/bin/python3'));
  assert.equal(env.SCAN_TO_MAKE_CONVERT_PYTHON, join(resources, 'Payload/python/bin/python3'));
  assert.equal(env.SCAN_TO_MAKE_CAPTURE_DIR, join(state, 'capture'));
  assert.equal(env.SCAN_TO_MAKE_SCAN_REPAIR_TOOL, undefined);
  assert.equal(env.SCAN_TO_MAKE_SCAN_BLENDER, undefined);
});

test('app-owned printer runtime cannot be redirected by retained companion.env', async t => {
  const {env}=await runAgent(t,{},'SCAN_TO_MAKE_PRINTER_NODE=/opt/homebrew/bin/node\n');
  assert.equal(env.SCAN_TO_MAKE_PRINTER_NODE,process.execPath);
});

test('migrated agent preserves external worker executables and Python', async t => {
  const paths = {
    SCAN_TO_MAKE_CAPTURE_PYTHON:'/external worker/.venv/bin/python3',
    SCAN_TO_MAKE_SCAN_REPAIR_TOOL:'/external worker/repair.py',
    SCAN_TO_MAKE_SCAN_CORRECT_TOOL:'/external worker/correct.py',
    SCAN_TO_MAKE_SCAN_BLENDER:'/Applications/Blender.app/Contents/MacOS/Blender',
    BLENDER:'/Applications/Blender.app/Contents/MacOS/Blender',
  };
  const {env, resources} = await runAgent(t, paths);
  for (const [key, value] of Object.entries(paths)) assert.equal(env[key], value);
  // Made for an older release, that Python lacks what this one's converter reads scans with.
  assert.equal(env.SCAN_TO_MAKE_CONVERT_PYTHON, join(resources, 'Payload/python/bin/python3'));
});

test('retained companion.env cannot redirect the scan converter from the app\'s own Python', async t => {
  const {env, resources} = await runAgent(t, {}, 'SCAN_TO_MAKE_CONVERT_PYTHON=/old/python3\nSCAN_TO_MAKE_CAPTURE_PYTHON=/chosen/python3\n');
  assert.equal(env.SCAN_TO_MAKE_CONVERT_PYTHON, join(resources, 'Payload/python/bin/python3'));
  assert.equal(env.SCAN_TO_MAKE_CAPTURE_PYTHON, '/chosen/python3');
});

test('explicit companion configuration overrides migrated worker paths', async t => {
  const {env} = await runAgent(t, {
    SCAN_TO_MAKE_CAPTURE_PYTHON:'/old/python3', SCAN_TO_MAKE_SCAN_REPAIR_TOOL:'/old/repair.py',
  }, 'SCAN_TO_MAKE_CAPTURE_PYTHON=/chosen/python3\nSCAN_TO_MAKE_SCAN_REPAIR_TOOL=/chosen/repair.py\n');
  assert.equal(env.SCAN_TO_MAKE_CAPTURE_PYTHON, '/chosen/python3');
  assert.equal(env.SCAN_TO_MAKE_SCAN_REPAIR_TOOL, '/chosen/repair.py');
});

test('objects get the Claude Code the user runs in their login shell', async t => {
  let claude;
  const {env} = await runAgent(t, {}, '', async ({root, home}) => {
    claude = await fakeClaude(join(root, 'shell bin/claude'));
    await fakeClaude(join(home, '.local/bin/claude'));
    return {SHELL:await fakeShell(root, join(root, 'shell bin'))};
  });
  assert.equal(env.SCAN_TO_MAKE_CLAUDE_PATH, claude, 'the shell decides which installed claude is the user\'s');
});

for (const place of ['.local/bin/claude', '.claude/local/claude']) {
  test(`objects find Claude Code in ~/${place} when the login shell has none`, async t => {
    let claude;
    const {env} = await runAgent(t, {}, '', async ({root, home}) => {
      claude = await fakeClaude(join(home, place));
      // An alias is not a path the companion can run.
      return {SHELL:await fakeShell(root, join(root, 'empty'), "alias claude='npx claude'; ")};
    });
    assert.equal(env.SCAN_TO_MAKE_CLAUDE_PATH, claude);
  });
}

test('an explicit absolute Claude path wins; a relative one is never passed on', async t => {
  const chosen = await runAgent(t, {}, 'SCAN_TO_MAKE_CLAUDE_PATH=/chosen/claude\n', async ({home}) => {
    await fakeClaude(join(home, '.local/bin/claude'));
    return {};
  });
  assert.equal(chosen.env.SCAN_TO_MAKE_CLAUDE_PATH, '/chosen/claude');
  const relative = await runAgent(t, {}, 'SCAN_TO_MAKE_CLAUDE_PATH=claude\n', async ({home}) => {
    await fakeClaude(join(home, '.local/bin/claude'));
    return {};
  });
  assert.equal(relative.env.SCAN_TO_MAKE_CLAUDE_PATH, join(relative.home, '.local/bin/claude'));
});

test('without Claude Code installed, objects stay off instead of getting a broken path', async t => {
  if (['/opt/homebrew/bin/claude', '/usr/local/bin/claude'].some(path => existsSync(path))) {
    t.skip('this Mac has a system-wide claude');
    return;
  }
  const {env} = await runAgent(t);
  assert.equal(env.SCAN_TO_MAKE_CLAUDE_PATH, undefined);
});

for (const transport of ['tailscale', undefined, 'lan']) {
  test(`bundled pairing preserves the retained ${transport ?? 'default Tailscale'} login`, async t => {
    const {resources, state} = await runAgent(t);
    const auth = join(state, 'auth');
    await mkdir(auth);
    const bytes = JSON.stringify({version:2, configuration:{transport, allowedLogins:['owner@example.test', 'other@example.test']}});
    await writeFile(join(auth, 'auth.json'), bytes);
    // Exercise the actual app-owned agent invocation, including the CLI boundary.
    await writeFile(join(resources, 'Payload/source/services/companion/dist/remote-auth-cli.js'), `
      const args = process.argv.slice(2);
      const expected = ${JSON.stringify(transport === 'lan' ? [] : ['owner@example.test'])};
      require('node:assert/strict').deepEqual(args, ['pair-capture-and-printer-handoff', process.env.SCAN_TO_MAKE_REMOTE_AUTH_DIR, ...expected]);
      process.stdout.write(JSON.stringify({accepted:true}));
    `);
    const result = spawnSync(process.execPath, [join(resources, 'agent.mjs'), 'pair-capture-and-printer-handoff'], {
      env:{STM_STATE:state, PATH:process.env.PATH}, timeout:5000, encoding:'utf8',
    });
    assert.equal(result.status, 0, 'bundled pairing must supply the retained transport login');
    assert.deepEqual(JSON.parse(result.stdout), {accepted:true});
    assert.equal(result.stderr, '');
    assert.equal(await readFile(join(auth, 'auth.json'), 'utf8'), bytes);
  });
}

test('pairing activity uses the selected module and private stdin without printing the code', async t => {
  const root = await mkdtemp(join(tmpdir(), 'stm-pairing-'));
  t.after(() => rm(root, {recursive:true, force:true}));
  const module = join(root, 'selected auth module.mjs');
  const code = 'a'.repeat(32);
  await writeFile(module, `
    import {readFile} from 'node:fs/promises';
    export class RemoteAuthStore {
      static async open(directory) {
        const state = JSON.parse(await readFile(directory + '/state.json','utf8'));
        return {isPairingActive: async code => code === state.code};
      }
    }
  `);
  const run = input => spawnSync(process.execPath, [
    new URL('../Resources/pairing-active.mjs', import.meta.url).pathname, module, root,
  ], {input, encoding:'utf8', timeout:5000});
  await writeFile(join(root,'state.json'),JSON.stringify({code}));
  const payload = `scantomake://pair?v=1&c=${code}`;
  const active = run(payload);
  assert.equal(active.status,0);
  assert.equal(active.stdout,'true');
  assert.equal(active.stderr,'');
  await writeFile(join(root,'state.json'),JSON.stringify({code:null}));
  const consumed = run(payload);
  assert.equal(consumed.status,0);
  assert.equal(consumed.stdout,'false');
  assert.equal(consumed.stderr,'');
  const invalid = run('invalid-secret-fixture');
  assert.equal(invalid.status,1);
  assert.equal(invalid.stdout,'');
  assert.equal(invalid.stderr,'');
});

test('startup health waits for the companion rather than failing after five immediate connection refusals', async t => {
  const root=await realpath(await mkdtemp(join(tmpdir(),'stm-health-')));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const resources=join(root,'Resources'),state=join(root,'state');
  const probes=join(resources,'Payload/source/deploy/companion');
  await mkdir(probes,{recursive:true});await mkdir(state);
  await copyFile(new URL('../Resources/agent.mjs',import.meta.url),join(resources,'agent.mjs'));
  await writeFile(join(probes,'healthcheck.mjs'),`import fs from 'node:fs';import path from 'node:path';const file=path.join(process.env.STM_STATE,'attempts');const n=fs.existsSync(file)?Number(fs.readFileSync(file)):0;fs.writeFileSync(file,String(n+1));process.exit(n<5?1:0);`);
  const result=spawnSync(process.execPath,[join(resources,'agent.mjs'),'health'],{env:{STM_STATE:state,HOME:root,PATH:process.env.PATH},timeout:20000,encoding:'utf8'});
  assert.equal(result.status,0,'a background companion may take longer than five immediate connection refusals to start');
  assert.equal(Number(await readFile(join(state,'attempts'),'utf8')),6);
});

async function eventually(check) {
  for (let i = 0; i < 200; i++) {
    if (await check()) return;
    await delay(10);
  }
  assert.fail('owned fixture did not settle');
}

// A disposable login shell and server. No LaunchAgent registration, real
// shell profile, network listener, auth, printer or installed copy is used.
async function supervise(t, {enabled = true, login = '', server} = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'stm-supervisor-')));
  const path = name => join(root, name);
  const dist = path('Payload/source/services/companion/dist');
  await mkdir(dist, {recursive:true});
  await copyFile(new URL('../Resources/agent.mjs', import.meta.url), path('agent.mjs'));
  await writeFile(join(dist, 'companion-runtime.js'), server ?? `
    const fs = require('node:fs'), root = process.env.STM_STATE;
    const timer = setTimeout(() => process.exit(2), 6000);
    exports.serveCompanion = signal => new Promise(resolve => {
      signal.addEventListener('abort', () => { clearTimeout(timer); fs.writeFileSync(root+'/closed', 'yes'); resolve(); });
      fs.writeFileSync(root+'/ready', String(process.pid));
    });
  `);
  const shell = await fakeShell(root, root);
  if (login) await writeFile(shell, '#!/bin/sh\n'+login+'\n');
  const enable = () => writeFile(path('app-agent-enabled'), '');
  if (enabled) await enable();
  const child = spawn(process.execPath, [path('agent.mjs'), 'serve', '--owner-pipe'], {
    env:{STM_STATE:root, HOME:root, SHELL:shell, PATH:'/usr/bin:/bin'}, stdio:['pipe','ignore','ignore'],
  });
  const closed = once(child, 'close');
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    await closed;
    await rm(root, {recursive:true, force:true});
  });
  return {child, path, enable, async wait() {
    await eventually(() => child.exitCode !== null || child.signalCode !== null);
    return (await closed)[0];
  }};
}

test('approval wakes the agent, one Node serves, and owner EOF drains it', async t => {
  const {child, path, enable, wait} = await supervise(t, {enabled:false});
  await delay(120);
  assert.equal(existsSync(path('ready')), false);
  await enable();
  await eventually(() => existsSync(path('ready')));
  assert.equal(Number(await readFile(path('ready'))), child.pid);
  child.stdin.end();
  assert.equal(await wait(), 0);
  assert.ok(existsSync(path('closed')));
});

test('owner EOF during migration releases the approval watcher without binding', async t => {
  const {child, path, wait} = await supervise(t, {enabled:false});
  child.stdin.end();
  assert.equal(await wait(), 0);
  assert.equal(existsSync(path('ready')), false);
});

for (const cancelled of [false, true]) {
  test(`login shell descendants are reaped on ${cancelled ? 'shutdown' : 'successful discovery'}`, async t => {
    const {child, path, wait} = await supervise(t, {login:`
      /bin/sleep 5 &
      echo "$!" > "$HOME/descendant"
      ${cancelled ? 'wait' : 'printf __SCAN_TO_MAKE_CLAUDE____SCAN_TO_MAKE_CLAUDE__'}
    `});
    await eventually(() => existsSync(path('descendant')));
    if (cancelled) child.kill('SIGTERM');
    else {
      await eventually(() => existsSync(path('ready')));
      child.kill('SIGTERM');
    }
    assert.equal(await wait(), 0);
    assert.equal(existsSync(path('ready')), !cancelled);
    const pid = Number(await readFile(path('descendant')));
    await eventually(() => {
      try { process.kill(pid, 0); return false; } catch (error) { return error.code === 'ESRCH'; }
    });
  });
}

test('agent startup failure exits nonzero even with the owner pipe open', async t => {
  const {wait} = await supervise(t, {server:'throw new Error("fixture")'});
  assert.equal(await wait(), 1);
});

test('cancelling the short-lived auth command closes the inherited output pipe', async t => {
  const {resources, state} = await runAgent(t);
  const receipt = join(state, 'probe');
  await writeFile(join(resources, 'Payload/source/services/companion/dist/remote-auth-cli.js'), `
    require('node:fs').writeFileSync(${JSON.stringify(receipt)}, String(process.pid));
    setTimeout(() => {}, 5000);
  `);
  const child = spawn(process.execPath, [join(resources,'agent.mjs'),'devices'], {
    env:{STM_STATE:state,HOME:state,PATH:'/usr/bin:/bin'}, stdio:['ignore','pipe','ignore'],
  });
  const closed = once(child, 'close');
  t.after(() => { if (child.exitCode === null) child.kill('SIGTERM'); });
  await eventually(() => existsSync(receipt));
  const pid = Number(await readFile(receipt));
  child.kill('SIGTERM');
  await eventually(() => child.stdout.destroyed);
  assert.equal((await closed)[0], 1);
  assert.throws(() => process.kill(pid,0), {code:'ESRCH'});
});

test('owner loss while importing the server prevents any service from starting', async t => {
  const {child, path, wait} = await supervise(t, {server:`
    import fs from 'node:fs';
    const root = process.env.STM_STATE;
    fs.writeFileSync(root+'/loading', '');
    await new Promise(resolve => setTimeout(resolve, 150));
    export function serveCompanion() { throw Error('owner already gone'); }
  `});
  await eventually(() => existsSync(path('loading')));
  child.stdin.end();
  assert.equal(await wait(), 0);
});

test('configure responds to a shutdown during certificate generation and reaps the helper', async t => {
  const {resources, state} = await runAgent(t);
  const helper = join(resources, 'Payload/python/bin/python3');
  await mkdir(join(helper, '..'), {recursive:true});
  const receipt = join(state,'python-ready');
  await writeFile(helper, '#!/bin/sh\necho $$ > "$STM_STATE/python-ready"\nexec /bin/sleep 8\n', {mode:0o755});
  const child = spawn(process.execPath,[join(resources,'agent.mjs'),'configure','localhost'],
    {env:{STM_STATE:state,HOME:state,PATH:'/usr/bin:/bin'}, stdio:'ignore'});
  const closed = once(child,'close');
  await eventually(() => existsSync(receipt));
  const pid = Number(await readFile(receipt));
  child.kill('SIGTERM');
  await closed;
  assert.throws(() => process.kill(pid,0), {code:'ESRCH'});
  assert.equal(existsSync(join(state,'auth')), false);
});

test('the signed model worker owns login selection without starting an extra shell per launch', async t => {
  const {env,root}=await runAgent(t,{},'SCAN_TO_MAKE_CLAUDE_PATH=relative\n',async ({root})=>({
    SCAN_TO_MAKE_MODEL_WORKER:'/opt/Counterpart',
    SHELL:await fakeShell(root,join(root,'empty'),"/usr/bin/touch '"+join(root,'unexpected')+"'; "),
  }));
  assert.equal(env.SCAN_TO_MAKE_CLAUDE_PATH,undefined);
  await assert.rejects(readFile(join(root,'unexpected')),{code:'ENOENT'});
});
