import test from 'node:test';
import assert from 'node:assert/strict';
import {rm, readdir, readFile, writeFile, mkdir} from 'node:fs/promises';
import {ObjectStore} from '../dist/objects/store.js';
import {ObjectService} from '../dist/objects/service.js';
import {runTouchup} from '../dist/touchup/touchup.js';
import {PrintGate} from '../dist/printing/print-gate.js';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {resolveMcpInstall, shellCommand, forcedCommand, mcpIdFor, installedVersion, findNpm} from '../dist/printing/mcp-install.js';
import {McpUpdater, McpOverrides, npmLookupSentence} from '../dist/printing/mcp-updates.js';
import {tempDir, tempDirSync} from './support/temp.mjs';

const HOME = '/Users/ada', APP = `${HOME}/Library/Application Support/Scan to Make`;
/** A fake Mac: files by path, directories implied, symlinks by realpath. */
function mac(files = {}, links = {}) {
  return {
    home: HOME, user: 'ada', appPrinters: `${APP}/printers`,
    readFile: path => files[path],
    // A staged npm install (`.counterpart-update-<uuid>`) has its package once npm ran.
    exists: path => path in files || (path in links && links[path] in files) || Object.keys(files).some(file => file.startsWith(path + '/')) || /\.counterpart-update-[0-9a-f-]+\/lib\/node_modules\/[^/]+\/package\.json$/.test(path),
    isDirectory: path => Object.keys(files).some(file => file.startsWith(path + '/')),
    realpath: path => links[path] ?? path,
  };
}
const bambu = (command, args = [], extra = {}) => ({backend: 'bambu-printer-mcp', process: {command, args, ...extra}});
const pkgJson = (version, name = 'bambu-printer-mcp') => JSON.stringify({name, version});

test('PRD §8.10: npx, a global npm prefix, the app\'s own copy and a git checkout are each recognised', () => {
  const env = mac({
    '/opt/homebrew/lib/node_modules/bambu-printer-mcp/package.json': pkgJson('1.1.44'),
    '/opt/homebrew/lib/node_modules/bambu-printer-mcp/dist/index.js': '',
    [`${APP}/printers/bambu/lib/node_modules/bambu-printer-mcp/package.json`]: pkgJson('1.1.46'),
    [`${APP}/printers/bambu/lib/node_modules/bambu-printer-mcp/dist/index.js`]: '',
    [`${HOME}/src/bambu-printer-mcp/package.json`]: pkgJson('1.2.0-dev'),
    [`${HOME}/src/bambu-printer-mcp/.git/HEAD`]: 'ref',
    [`${HOME}/src/bambu-printer-mcp/dist/index.js`]: '',
  }, {'/opt/homebrew/bin/bambu-printer-mcp': '/opt/homebrew/lib/node_modules/bambu-printer-mcp/dist/index.js'});
  assert.deepEqual(resolveMcpInstall(bambu('/usr/local/bin/npx', ['-y', 'bambu-printer-mcp@1.1.40']), env), {type: 'npx', pkg: 'bambu-printer-mcp', spec: 'bambu-printer-mcp@1.1.40', version: '1.1.40'});
  assert.deepEqual(resolveMcpInstall(bambu('npx', ['bambu-printer-mcp']), env), {type: 'npx', pkg: 'bambu-printer-mcp', spec: 'bambu-printer-mcp'});
  const global = resolveMcpInstall(bambu('/opt/homebrew/bin/bambu-printer-mcp'), env);
  assert.equal(global.type, 'global');
  assert.equal(global.prefix, '/opt/homebrew');
  assert.equal(installedVersion(global, env), '1.1.44');
  const viaNode = resolveMcpInstall(bambu('/opt/homebrew/bin/node', ['/opt/homebrew/lib/node_modules/bambu-printer-mcp/dist/index.js']), env);
  assert.deepEqual([viaNode.type, viaNode.prefix, viaNode.node], ['global', '/opt/homebrew', '/opt/homebrew/bin/node']);
  const app = resolveMcpInstall(bambu('/Applications/Scan to Make.app/Contents/Resources/Payload/node/bin/node', [`${APP}/printers/bambu/lib/node_modules/bambu-printer-mcp/dist/index.js`]), env);
  assert.deepEqual([app.type, app.prefix], ['app', `${APP}/printers/bambu`]);
  const checkout = resolveMcpInstall(bambu('node', ['dist/index.js'], {cwd: `${HOME}/src/bambu-printer-mcp`}), env);
  assert.deepEqual([checkout.type, checkout.dir], ['checkout', `${HOME}/src/bambu-printer-mcp`]);
  assert.equal(installedVersion(checkout, env), '1.2.0-dev');
  // One install, one id: two printers on the same global copy share it.
  assert.equal(mcpIdFor(global, bambu('/opt/homebrew/bin/bambu-printer-mcp')), mcpIdFor(viaNode, bambu('x')));
  assert.notEqual(mcpIdFor(global, bambu('x')), mcpIdFor(app, bambu('x')));
});

test('a wrapped ssh profile resolves through its remote command or the key\'s forced command in authorized_keys', () => {
  // David's stopgap, with a fake key.
  const forced = `cd /Users/ada/bambu-printer-mcp && MCP_TRANSPORT=stdio TMPDIR='${APP}/printer-handoff/runtime-tmp' exec '/Applications/Scan to Make.app/Contents/Resources/Payload/node/bin/node' '${APP}/printers/bambu-1.1.46/lib/node_modules/bambu-printer-mcp/dist/index.js'`;
  const authorized = `ssh-ed25519 AAAAother other@mac\nfrom="127.0.0.1,::1",restrict,command="${forced.replace(/"/g, '\\"')}" ssh-ed25519 AAAAstopgap printer@mac\n`;
  const env = mac({
    [`${HOME}/.ssh/authorized_keys`]: authorized,
    [`${HOME}/.ssh/printer_ed25519.pub`]: 'ssh-ed25519 AAAAstopgap printer@mac\n',
    [`${APP}/printers/bambu-1.1.46/lib/node_modules/bambu-printer-mcp/package.json`]: pkgJson('1.1.46'),
  });
  const profile = bambu('/usr/bin/ssh', ['-T', '-i', `${HOME}/.ssh/printer_ed25519`, '-o', 'BatchMode=yes', '-o', 'IdentitiesOnly=yes', 'ada@127.0.0.1']);
  const install = resolveMcpInstall(profile, env);
  assert.equal(install.type, 'app');
  assert.equal(install.prefix, `${APP}/printers/bambu-1.1.46`);
  assert.deepEqual(install.via, {kind: 'ssh', host: '127.0.0.1', from: 'authorized-keys', cwd: '/Users/ada/bambu-printer-mcp',
    env: {MCP_TRANSPORT: 'stdio', TMPDIR: `${APP}/printer-handoff/runtime-tmp`}});
  assert.equal(installedVersion(install, env), '1.1.46');
  // An explicit remote command wins.
  const remote = resolveMcpInstall(bambu('/usr/bin/ssh', ['127.0.0.1', 'npx', '-y', 'bambu-printer-mcp@1.1.45']), env);
  assert.deepEqual([remote.type, remote.spec, remote.via.from], ['npx', 'bambu-printer-mcp@1.1.45', 'remote-command']);
  // What Counterpart can't resolve, it says in plain words.
  assert.match(resolveMcpInstall(bambu('/usr/bin/ssh', ['-i', `${HOME}/.ssh/missing`, '127.0.0.1']), env).found, /missing, whose \.pub file isn't there/);
  assert.match(resolveMcpInstall(bambu('/usr/bin/ssh', ['printer.local']), env).found, /on printer\.local over ssh/);
  assert.match(resolveMcpInstall(bambu('/usr/bin/ssh', ['-i', `${HOME}/.ssh/printer_ed25519`, 'other@127.0.0.1']), env).found, /another account/);
  assert.match(resolveMcpInstall(bambu('/opt/tools/printer-wrapper.sh'), env).found, /printer-wrapper\.sh, which isn't an install of bambu-printer-mcp/);
});

test('shell command lines: quotes, escapes, cd and variables', () => {
  assert.deepEqual(shellCommand(`cd "/a b" && FOO=1 BAR='x y' exec node "dist/index.js" --flag`), {argv: ['node', 'dist/index.js', '--flag'], cwd: '/a b', env: {FOO: '1', BAR: 'x y'}});
  assert.deepEqual(shellCommand('env A=1 /usr/bin/node a\\ b.js'), {argv: ['/usr/bin/node', 'a b.js'], env: {A: '1'}});
  assert.equal(forcedCommand('command="echo \\"hi\\"" ssh-ed25519 KEY c', 'ssh-ed25519 KEY'), 'echo "hi"');
  assert.equal(forcedCommand('# command="x" ssh-ed25519 KEY', 'ssh-ed25519 KEY'), undefined);
});

/** A scripted updater: commands are recorded, sessions are fakes, versions come from a fake registry. */
async function updater(t, {profile, profiles, files = {}, links = {}, busy = () => false, latest: published = '1.1.50', fail, gate, failRename, installed = {}, connectFail, postinstall, installOutput = '', catalog, session: sessionFor, busyTimeoutMs, startTimeoutMs, inFlightWaitMs, journal = false, verify, otherWork} = {}) {
  // The registry: a version, or a function when a test publishes a newer one partway through.
  const registry = () => typeof published === 'function' ? published() : published;
  const root = await tempDir('mcp-updates-');
  t.after(() => rm(root, {recursive: true, force: true}));
  const env = mac({'/opt/homebrew/bin/npm': '', '/opt/homebrew/lib/node_modules/npm/bin/npm-cli.js': '', ...files}, {'/opt/homebrew/bin/npm': '/opt/homebrew/lib/node_modules/npm/bin/npm-cli.js', ...links});
  const readFile = env.readFile;
  env.readFile = path => {
    const staged = path.match(/\.counterpart-update-[0-9a-f-]+\/lib\/node_modules\/([^/]+)\/package\.json$/);
    return staged ? JSON.stringify({name: staged[1], version: installing ?? registry(), ...(postinstall ? {scripts: {postinstall}} : {})}) : readFile(path);
  };
  const commands = [], events = [], restarts = [], moves = [];
  let version = '1.1.46', installing;
  const session = sessionFor ? id => sessionFor(id, restarts) : id => ({
    restart: async config => { restarts.push({id, ...config}); },
    connect: async () => { if (connectFail?.(id)) throw new Error('spawn ENOENT'); return {server: {name: 'bambu-printer-mcp', version}, tools: []}; },
  });
  const overrides = new McpOverrides(join(root, 'overrides.json'));
  await overrides.load();
  const updates = new McpUpdater({
    ...(journal ? {journal: join(root, 'journal')} : {}), ...(verify ? {verify} : {}), ...(otherWork ? {otherWork} : {}),
    catalog, gate, fs: {rename: async (from, to) => { moves.push(['rename', from, to]); if (failRename && failRename(from, to)) throw new Error('EXDEV'); }, rm: async path => { moves.push(['rm', path]); }, mkdir: async () => undefined},
    destinations: () => profiles ?? [{id: 'p1s', config: profile}, {id: 'a1', config: profile}],
    env, overrides, session, busy: async id => busy(id), runningVersion: id => id in installed ? installed[id] : '1.1.46',
    emit: async event => { events.push(event); }, waitPollMs: 20, busyTimeoutMs, startTimeoutMs, inFlightWaitMs, node: '/Applications/Scan to Make.app/Contents/Resources/Payload/node/bin/node', path: '/usr/bin:/bin',
    run: async (command, args, options) => {
      commands.push([command, ...args, ...(options.cwd ? [`(in ${options.cwd})`] : [])].join(' '));
      if (args.includes('view')) { await new Promise(resolve => setTimeout(resolve, 5)); return {code: 0, output: `${registry()}\n`}; }
      if (args.includes('rev-parse')) return {code: 0, output: 'abc123\n'};
      if (fail && (typeof fail === 'function' ? fail(args) : args.join(' ').includes(fail))) return {code: 1, output: 'npm ERR! network'};
      if (args.includes('install')) installing = args.at(-1).split('@').at(-1);
      if (args.includes('install') || args.includes('pull')) version = installing ?? registry();
      return {code: 0, output: args.includes('install') ? installOutput : ''};
    },
  });
  const done = () => until(() => events.some(event => event.type === 'mcp.update.done' || event.type === 'mcp.update.failed'));
  return {updates, commands, events, restarts, overrides, moves, done, mcpId: updates.mcpId('p1s'), journalDir: join(root, 'journal')};
}
const until = async check => { for (let i = 0; i < 400; i++) { if (await check()) return; await new Promise(resolve => setTimeout(resolve, 5)); } throw new Error('timed out'); };

test('Update runs the matching update in that installation, restarts every session on it, and reports the new version', async t => {
  const prefix = `${APP}/printers/bambu-1.1.46`;
  const files = {[`${prefix}/lib/node_modules/bambu-printer-mcp/package.json`]: pkgJson('1.1.46'), [`${prefix}/lib/node_modules/bambu-printer-mcp/dist/index.js`]: ''};
  const node = '/Applications/Scan to Make.app/Contents/Resources/Payload/node/bin/node';
  const f = await updater(t, {profile: bambu(node, [`${prefix}/lib/node_modules/bambu-printer-mcp/dist/index.js`]), files});
  assert.equal(f.updates.mcpId('a1'), f.mcpId, 'both printers share the install');
  assert.equal(f.updates.version('p1s'), '1.1.46', 'the version Settings shows on that MCP\'s row');
  assert.equal(f.updates.version('nowhere'), undefined);
  const started = await f.updates.update(f.mcpId);
  assert.deepEqual(started, {mcpId: f.mcpId, state: 'started', fromVersion: '1.1.46', toVersion: '1.1.50'});
  await f.done();
  assert.equal(f.commands[0], '/opt/homebrew/bin/npm view bambu-printer-mcp version');
  // Installed beside the live copy, then swapped in: a failed install never touches what runs.
  const staging = f.commands[1].match(/--prefix (.+\/\.counterpart-update-[0-9a-f-]+) /)[1];
  assert.equal(f.commands[1], `${node} /opt/homebrew/lib/node_modules/npm/bin/npm-cli.js install --global --prefix ${staging} --allow-scripts=bambu-printer-mcp --ignore-scripts=false --foreground-scripts --loglevel=notice bambu-printer-mcp@1.1.50`);
  assert.ok(staging.startsWith(`${prefix}/`));
  const live = `${prefix}/lib/node_modules/bambu-printer-mcp`;
  assert.deepEqual(f.moves, [['rename', live, `${staging}/previous`], ['rename', `${staging}/lib/node_modules/bambu-printer-mcp`, live], ['rm', staging]]);
  assert.deepEqual(f.events.map(event => event.type), ['mcp.update.started', 'mcp.update.done']);
  assert.deepEqual(f.events[1].data, {mcpId: f.mcpId, fromVersion: '1.1.46', toVersion: '1.1.50'});
  assert.equal(f.restarts.length, 2, 'every session on that install restarts');
  // Already current: nothing runs.
  const again = await updater(t, {profile: bambu(node, [`${prefix}/lib/node_modules/bambu-printer-mcp/dist/index.js`]), files, latest: '1.1.46'});
  assert.equal((await again.updates.update(again.mcpId)).state, 'current');
  assert.equal(again.commands.length, 1);
});

test('npx moves the profile to the latest version; a checkout pulls and builds, and refuses local changes', async t => {
  const npx = await updater(t, {profile: bambu('/opt/homebrew/bin/npx', ['-y', 'bambu-printer-mcp@1.1.40'])});
  await npx.updates.update(npx.mcpId);
  await npx.done();
  assert.equal(npx.commands.length, 1, 'only the version check; npx fetches on the next start');
  assert.deepEqual(npx.restarts[0].process.args, ['-y', 'bambu-printer-mcp@1.1.50']);
  assert.deepEqual((await npx.overrides.get('p1s')).args, ['-y', 'bambu-printer-mcp@1.1.50']);
  const dir = `${HOME}/src/bambu-printer-mcp`;
  const files = {[`${dir}/package.json`]: pkgJson('1.1.46'), [`${dir}/.git/HEAD`]: '', [`${dir}/dist/index.js`]: ''};
  const checkout = await updater(t, {profile: bambu('/opt/homebrew/bin/node', [`${dir}/dist/index.js`]), files});
  await checkout.updates.update(checkout.mcpId);
  await checkout.done();
  assert.deepEqual(checkout.commands.slice(1).map(line => line.replace(/ -c .*? sh /, ' -c … sh ')), [
    `/bin/sh -c … sh ${dir}`, `git -C ${dir} rev-parse HEAD`, `git -C ${dir} pull --ff-only`, `/opt/homebrew/bin/npm ci (in ${dir})`, `/opt/homebrew/bin/npm run build (in ${dir})`]);
  // A build that fails after the pull goes back to the commit that was running.
  const broken = await updater(t, {profile: bambu('/opt/homebrew/bin/node', [`${dir}/dist/index.js`]), files, fail: 'run build'});
  await broken.updates.update(broken.mcpId);
  await broken.done();
  assert.equal(broken.events.at(-1).type, 'mcp.update.failed');
  assert.deepEqual(broken.commands.slice(-3), [`git -C ${dir} reset --hard abc123`, `/opt/homebrew/bin/npm ci (in ${dir})`, `/opt/homebrew/bin/npm run build (in ${dir})`]);
  const dirty = await updater(t, {profile: bambu('/opt/homebrew/bin/node', [`${dir}/dist/index.js`]), files, fail: 'status --porcelain'});
  await dirty.updates.update(dirty.mcpId);
  await dirty.done();
  assert.equal(dirty.events.at(-1).type, 'mcp.update.failed');
  assert.equal(dirty.commands.length, 2, 'nothing after the local-changes check');
});

test('an install Counterpart can\'t resolve says what it found and offers a fresh copy; a failure keeps the old version', async t => {
  const f = await updater(t, {profile: bambu('/opt/tools/printer-wrapper.sh', [], {env: {BAMBU_SERIAL: 'S'}})});
  const unresolved = await f.updates.update(f.mcpId);
  assert.equal(unresolved.state, 'unresolved');
  assert.match(unresolved.found, /printer-wrapper\.sh/);
  assert.equal(f.commands.length, 0);
  await f.updates.update(f.mcpId, {fresh: true});
  await f.done();
  assert.ok(f.commands.at(-1).includes(`install --global --prefix ${APP}/printers/bambu/.counterpart-update-`) && f.commands.at(-1).endsWith(' bambu-printer-mcp@1.1.50'));
  const override = await f.overrides.get('p1s');
  assert.deepEqual(override.args, [`${APP}/printers/bambu/lib/node_modules/bambu-printer-mcp/dist/index.js`]);
  assert.deepEqual(f.restarts[0].process.env, {BAMBU_SERIAL: 'S'}, 'the profile\'s own variables go with it');
  const failing = await updater(t, {profile: bambu('/opt/tools/printer-wrapper.sh'), fail: 'install'});
  await failing.updates.update(failing.mcpId, {fresh: true});
  await failing.done();
  const failed = failing.events.at(-1);
  assert.equal(failed.type, 'mcp.update.failed');
  assert.match(failed.data.log, /npm ERR! network/);
  assert.ok(Buffer.byteLength(failed.data.log) <= 4096);
  assert.equal(await failing.overrides.get('p1s'), undefined, 'the previous profile stays');
  assert.deepEqual(failing.moves.map(move => move[0]), ['rm'], 'nothing was swapped');
});

test('Update waits while Counterpart sends to that printer, then runs', async t => {
  let printing = true;
  const prefix = `${APP}/printers/bambu`;
  const f = await updater(t, {profile: bambu('/x/node', [`${prefix}/lib/node_modules/bambu-printer-mcp/dist/index.js`]),
    files: {[`${prefix}/lib/node_modules/bambu-printer-mcp/package.json`]: pkgJson('1.1.46')}, busy: id => id === 'a1' && printing});
  assert.equal((await f.updates.update(f.mcpId)).state, 'waiting');
  assert.equal((await f.updates.update(f.mcpId)).state, 'waiting', 'asking again reports the same update');
  assert.deepEqual(f.events.map(event => event.type), ['mcp.update.waiting']);
  assert.ok(f.commands.every(command => command.includes(' view ')), 'nothing is installed while it waits');
  printing = false;
  await until(() => f.events.some(event => event.type === 'mcp.update.done'));
  assert.equal(f.commands.filter(command => command.includes(' install ')).length, 1);
});

// Nov 6: Update pressed at 12:32 MST parked bambu-printer-mcp for 1.1.75; 1.1.76 was published while it waited, and
// pressing Update again only answered the parked update. Whatever it waits for, it installs the newest version.
test('a waiting update installs the version that is newest when it runs, not when it was pressed', async t => {
  let printing = true, published = '1.1.50';
  const prefix = `${APP}/printers/bambu`;
  const f = await updater(t, {profile: bambu('/x/node', [`${prefix}/lib/node_modules/bambu-printer-mcp/dist/index.js`]), latest: () => published,
    files: {[`${prefix}/lib/node_modules/bambu-printer-mcp/package.json`]: pkgJson('1.1.46')}, busy: () => printing});
  assert.deepEqual(await f.updates.update(f.mcpId), {mcpId: f.mcpId, state: 'waiting', fromVersion: '1.1.46', toVersion: '1.1.50'});
  published = '1.1.51';
  // Asking again while it waits answers at once, and asks npm in the background: the next answer names the newer version.
  await f.updates.update(f.mcpId);
  await until(async () => (await f.updates.update(f.mcpId)).toVersion === '1.1.51');
  published = '1.1.52';
  printing = false;
  await until(() => f.events.some(event => event.type === 'mcp.update.done'));
  const started = f.events.find(event => event.type === 'mcp.update.started'), done = f.events.find(event => event.type === 'mcp.update.done');
  assert.equal(started.data.toVersion, '1.1.52', 'npm is asked again when it runs');
  assert.equal(done.data.toVersion, '1.1.52');
  assert.ok(f.commands.some(command => command.endsWith('bambu-printer-mcp@1.1.52')), f.commands.join('\n'));
  assert.ok(!f.commands.some(command => /install .*bambu-printer-mcp@1\.1\.5[01]$/.test(command)), 'the version from when it was pressed is never installed');
});

// "every await on an MCP or npm child gets a bounded time, and a stuck one shows a sentence instead of a spinner"
test('an updated MCP that never restarts or connects ends the update with a sentence and the previous version back', async t => {
  const live = `${APP}/printers/bambu/lib/node_modules/bambu-printer-mcp`;
  for (const stuck of ['restart', 'connect', 'rollback']) {
    const forever = new Promise(() => undefined);
    const f = await updater(t, {profile: bambu('/x/node', [`${live}/dist/index.js`]), files: {[`${live}/package.json`]: pkgJson('1.1.46')}, startTimeoutMs: 40,
      session: (id, restarts) => ({
        // The session's own restart deadline ends a held restart with `cancelled`; these never end at all.
        restart: async (config, options) => {
          restarts.push({id, ...config});
          if ((stuck === 'restart' && restarts.length === 1) || (stuck === 'rollback' && restarts.length > 2)) return forever;
          assert.ok(options?.signal, 'every restart in an update has a deadline');
        },
        connect: async () => stuck !== 'restart' ? forever : {server: {version: '1.1.50'}},
      })});
    assert.equal((await f.updates.update(f.mcpId)).state, 'started');
    await f.done();
    const failed = f.events.at(-1);
    assert.equal(failed.type, 'mcp.update.failed', stuck);
    if (stuck === 'rollback') {
      // Switching back timed out too: the printer may still run the new version, so it never says it was put back.
      assert.doesNotMatch(failed.data.log, /put the previous version back\./);
      assert.match(failed.data.log, /didn't start within \d+ seconds\. Counterpart couldn't switch this printer's MCP back in time\./);
      assert.equal(failed.reason, "The previous version couldn't be put back, so these printers may not start their MCP. Install a fresh copy from Update.");
      continue;
    }
    assert.match(failed.data.log, /The updated bambu-printer-mcp didn't start within \d+ seconds, so Counterpart put the previous version back\./, stuck);
    assert.ok(f.moves.some(([kind, , to]) => kind === 'rename' && to === live), `${stuck}: the previous copy is put back`);
    assert.equal((await f.updates.update(f.mcpId)).state, 'started', `${stuck}: nothing stays reserved; the next Update is a new one`);
    await f.done();
  }
});

// David, Nov 6: "the printer being busy has nothing to do with a update for an mcp, and also, that print has nothing to
// do with counterpart right now it was printed by studio". Update runs at once while the printer prints; only
// Counterpart's own send, slice or design on that MCP holds it back, and only briefly.
test('a printing printer never holds Update back; Counterpart\'s own send does, briefly, then it runs or says why', async t => {
  const {inFlight} = await import('../dist/printing/mcp-updates.js');
  const prefix = `${APP}/printers/bambu`;
  const files = {[`${prefix}/lib/node_modules/bambu-printer-mcp/package.json`]: pkgJson('1.1.46')}, profile = bambu('/x/node', [`${prefix}/lib/node_modules/bambu-printer-mcp/dist/index.js`]);
  // The printer is printing a job from Bambu Studio: nothing Counterpart holds. The update starts at once.
  const idle = new PrintGate();
  const free = await updater(t, {profile, files, gate: idle, busy: inFlight(idle)});
  assert.equal((await free.updates.update(free.mcpId)).state, 'started');
  await free.done();
  assert.equal(free.events.at(-1).type, 'mcp.update.done');
  // Counterpart is sending to it: Update waits for the send, then runs.
  const sending = new PrintGate(), release = sending.hold('p1s');
  const sent = await updater(t, {profile, files, gate: sending, busy: inFlight(sending)});
  assert.equal((await sent.updates.update(sent.mcpId)).state, 'waiting');
  release();
  await sent.done();
  assert.deepEqual(sent.events.map(event => event.type), ['mcp.update.waiting', 'mcp.update.started', 'mcp.update.done']);
  // A send that doesn't finish in time: the update ends with a sentence, and nothing waits on.
  const stuck = new PrintGate();
  stuck.hold('a1');
  const held = await updater(t, {profile, files, gate: stuck, busy: inFlight(stuck), inFlightWaitMs: 100});
  assert.equal((await held.updates.update(held.mcpId)).state, 'waiting');
  await held.done();
  const failed = held.events.at(-1);
  assert.equal(failed.type, 'mcp.update.failed');
  assert.match(failed.data.log, /Counterpart was still sending, slicing or designing for this printer after 0 seconds, so it didn't update bambu-printer-mcp\. Try Update again when that finishes\./);
  assert.ok(!held.commands.some(command => command.includes(' install ')));
  assert.equal(stuck.updating('p1s'), false, 'no printer is left marked as updating');
});

test('a print check that never answers ends the update with a sentence, never a request that waits forever', async t => {
  const prefix = `${APP}/printers/bambu`;
  const files = {[`${prefix}/lib/node_modules/bambu-printer-mcp/package.json`]: pkgJson('1.1.46')}, profile = bambu('/x/node', [`${prefix}/lib/node_modules/bambu-printer-mcp/dist/index.js`]);
  const hangs = () => new Promise(() => undefined);
  // Out of time before the request is answered: the request says so.
  const soon = await updater(t, {profile, files, busyTimeoutMs: 30, busy: hangs});
  await assert.rejects(soon.updates.update(soon.mcpId), {code: 'unavailable', message: /couldn't check whether it is sending to this printer/});
  // Out of time after it was admitted (the check goes on under the update's reservation): the update ends with the sentence.
  const later = await updater(t, {profile, files, busyTimeoutMs: 400, busy: hangs});
  assert.equal((await later.updates.update(later.mcpId)).state, 'started');
  await later.done();
  assert.deepEqual(later.events.map(event => event.type), ['mcp.update.failed']);
  assert.match(later.events[0].data.log, /couldn't check whether it is sending to this printer/);
  assert.ok(!later.commands.some(command => command.includes(' install ')));
  assert.equal((await later.updates.update(later.mcpId)).state, 'started', 'nothing stays reserved');
});

/** Resolves once `pid` is no longer running: gone, or a zombie its new parent hasn't reaped yet (kill(pid, 0) still
 * succeeds on one). A fixed pause before checking failed under load (#690): the SIGKILLed orphan was a zombie for
 * longer than the pause. The bound is far below the 30 s the commands would otherwise run, so a process that was
 * never stopped still fails. */
async function stopped(pid, message) {
  const end = Date.now() + 5_000;
  for (;;) {
    try { process.kill(pid, 0); } catch (error) { if (error.code === 'ESRCH') return; throw error; }
    const state = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], {encoding: 'utf8'});
    if (state.status !== 0 || state.stdout.trim().startsWith('Z')) return;
    if (Date.now() > end) assert.fail(`${message}: pid ${pid} is still ${state.stdout.trim()}`);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

test('a command whose child keeps its output open still answers by its deadline, and its process group is stopped', async t => {
  const {runCommand} = await import('../dist/printing/mcp-updates.js');
  // npm exits, but a postinstall grandchild still holds stdout: execFile alone would wait for the grandchild.
  const started = Date.now();
  const exited = await runCommand('/bin/sh', ['-c', 'echo installed; (sleep 30) & echo "left:$!"; exit 0'], {env: process.env, timeoutMs: 60_000});
  assert.equal(exited.code, 0);
  assert.match(exited.output, /installed/);
  assert.ok(Date.now() - started < 15_000, 'answers within the grace after its own exit');
  await stopped(Number(exited.output.match(/left:(\d+)/)[1]), 'what it left running is stopped with it');
  // A character split between two writes reads whole. (From sh's printf, not a second node: under load node's own
  // start-up outlasted this deadline, which isn't what is tested here.)
  const split = await runCommand('/bin/sh', ['-c', "printf '\\342'; sleep 0.05; printf '\\202\\254'"], {env: process.env, timeoutMs: 10_000});
  assert.equal(split.output, '€');
  // A command that never exits answers at its deadline with a sentence, its group stopped. The shell writes its pid to a
  // file rather than its output: under load it may not have printed anything by the 200 ms deadline.
  const folder = await tempDir('run-command-');
  const pidFile = join(folder, 'pid');
  const hung = await runCommand('/bin/sh', ['-c', 'echo $$ > "$1"; sleep 30', 'sh', pidFile], {env: process.env, timeoutMs: 200});
  assert.notEqual(hung.code, 0);
  assert.match(hung.output, /sh was stopped \(SIG(TERM|KILL)\)\.|didn't finish within/);
  const pid = Number((await readFile(pidFile, 'utf8').catch(() => '')).trim());
  if (pid) await stopped(pid, 'stopped at its deadline'); // no pid: the shell was stopped before it could start anything
  assert.ok(Date.now() - started < 30_000);
});

test('npm is found beside the installation\'s node first, then on PATH and the usual places', () => {
  const env = mac({'/a/bin/npm': '', '/b/npm': '', '/opt/homebrew/bin/npm': ''});
  assert.equal(findNpm('/a/bin/node', env, '/b'), '/a/bin/npm');
  assert.equal(findNpm(undefined, env, '/b'), '/b/npm');
  assert.equal(findNpm(undefined, env, '/nowhere'), '/opt/homebrew/bin/npm');
});

test('the phone route, the Mac method, the capability flags, the printer list and the words agree', async t => {
  const {startCompanionServer} = await import('../dist/server.js');
  const {createControlDispatcher} = await import('../dist/local-control-services.js');
  const {McpUpdateError} = await import('../dist/printing/mcp-updates.js');
  const {PrinterDirectory} = await import('../dist/printing/directory.js');
  const {eventWords} = await import('../dist/events/words.js');
  const calls = [];
  const fake = {update: async (mcpId, options) => {
    calls.push([mcpId, options]);
    if (mcpId === 'mcp-0000000000000000') throw new McpUpdateError('not-found', 'No printer uses that MCP.');
    return {mcpId, state: 'started', fromVersion: '1.1.46', toVersion: '1.1.50'};
  }};
  const server = await startCompanionServer({port: 0, mcpUpdates: fake});
  t.after(() => server.close());
  const post = (path, body) => fetch(server.url + path, {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify(body)});
  const id = 'mcp-10cc07925221a48f';
  const ok = await post(`/v1/printers/mcp/${id}/update`, {fresh: true});
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), {update: {mcpId: id, state: 'started', fromVersion: '1.1.46', toVersion: '1.1.50'}});
  assert.deepEqual(calls[0], [id, {fresh: true}]);
  assert.equal((await post('/v1/printers/mcp/mcp-0000000000000000/update', {})).status, 404);
  assert.equal((await post(`/v1/printers/mcp/${id}/update`, {fresh: 'yes'})).status, 400);
  assert.equal((await fetch(server.url + '/healthz')).status, 200);
  assert.equal((await (await fetch(server.url + '/healthz')).json()).capabilities.mcpUpdates, true);
  const dispatch = createControlDispatcher({auth: {transport: 'lan', listDevices: async () => []}, companionVersion: 'test', mcpUpdates: fake});
  assert.deepEqual((await dispatch('printers.updateMcp', {mcpId: id})).update.state, 'started');
  assert.equal((await dispatch('status.get', {})).capabilities.mcpUpdates, true);
  await assert.rejects(dispatch('printers.updateMcp', {mcpId: 'mcp-0000000000000000'}), error => error.code === 'not-found' && /No printer uses that MCP/.test(error.message));
  // The list: every printer on the install carries its mcpId, and a newer version shows as an update.
  const catalog = {defaultDestinationId: 'p1s', destinations: [{id: 'p1s', name: 'Bambu Lab P1S', backend: 'bambu-printer-mcp', source: 'current'}],
    resolve: () => bambu('/x'), canonical: value => value};
  const directory = new PrinterDirectory(catalog, () => ({config: bambu('/x'), connect: async () => undefined}));
  directory.useVersions({mcpId: () => id, latestVersion: () => '1.1.50'});
  directory.connected('p1s', {server: {name: 'bambu-printer-mcp', version: '1.1.46'}, tools: ['get_printer_status', 'camera_snapshot', 'get_printer_filaments', 'pause_print', 'resume_print', 'cancel_print']
    .map(name => ({name, inputSchema: {type: 'object', properties: name === 'slice_stl' ? {} : {}}}))});
  const [listed] = directory.list().destinations;
  assert.equal(listed.mcpId, id);
  assert.equal(listed.capabilities.update.latestVersion, '1.1.50');
  const words = (type, data) => eventWords(type, data, {title: 'Counterpart', package: 'bambu-printer-mcp', printer: 'Bambu Lab P1S'});
  assert.equal(words('mcp.update.done', {mcpId: id, toVersion: '1.1.50'}).title, 'Updated bambu-printer-mcp to 1.1.50');
  assert.equal(words('mcp.update.waiting', {mcpId: id, fromVersion: '1.1.46', toVersion: '1.1.50'}).body, '1.1.46 to 1.1.50 · Bambu Lab P1S');
  assert.deepEqual([words('mcp.update.failed', {mcpId: id, fromVersion: '1.1.46'}).body, words('mcp.update.failed', {}).notify], ['1.1.46 is still in use. Try again, or install a fresh copy.', 'active']);
});

test('an event about the Mac has no projectId, and the log keeps it like any other', async t => {
  const {EventLog} = await import('../dist/events/log.js');
  const root = await tempDir('mcp-events-');
  t.after(() => rm(root, {recursive: true, force: true}));
  const log = await new EventLog(join(root, 'events.ndjson'), {context: async () => ({title: 'Counterpart'})}).open({prune: false});
  t.after(() => log.close());
  const event = await log.append({id: '00000000-0000-4000-8000-000000000099', type: 'mcp.update.done', data: {mcpId: 'mcp-10cc07925221a48f', toVersion: '1.1.50'}, detail: {package: 'bambu-printer-mcp'}});
  assert.equal('projectId' in event, false);
  assert.equal(event.title, 'Updated bambu-printer-mcp to 1.1.50');
  assert.deepEqual(log.page(0).events.map(item => item.type), ['mcp.update.done']);
});

test('one update per install at a time, and never while a print holds its printer or under a starting print', async t => {
  const {PrintGate} = await import('../dist/printing/print-gate.js');
  const gate = new PrintGate();
  const prefix = `${APP}/printers/bambu`;
  const files = {[`${prefix}/lib/node_modules/bambu-printer-mcp/package.json`]: pkgJson('1.1.46')};
  const f = await updater(t, {profile: bambu('/x/node', [`${prefix}/lib/node_modules/bambu-printer-mcp/dist/index.js`]), files, gate});
  // Two requests at once: one update.
  const [a, b] = await Promise.all([f.updates.update(f.mcpId), f.updates.update(f.mcpId)]);
  assert.deepEqual([a.state, b.state], ['started', 'started']);
  assert.throws(() => gate.hold('a1'), /software is updating/, 'no print starts while it updates');
  await f.done();
  assert.equal(f.events.filter(event => event.type === 'mcp.update.started').length, 1);
  assert.equal(f.commands.filter(line => line.includes(' install ')).length, 1);
  // A print that has started holds its printer: the update waits for it.
  const g = await updater(t, {profile: bambu('/x/node', [`${prefix}/lib/node_modules/bambu-printer-mcp/dist/index.js`]), files, gate});
  const release = gate.hold('p1s');
  assert.equal((await g.updates.update(g.mcpId)).state, 'waiting');
  release();
  await g.done();
  assert.equal(g.events.at(-1).type, 'mcp.update.done');
  const after = gate.hold('p1s'); after();
});

test('ids keep the two MCPs apart under one prefix; after an npx update the install reads as current; npx behind ssh is unresolved', async t => {
  const env = mac({'/opt/homebrew/lib/node_modules/bambu-printer-mcp/package.json': pkgJson('1.1.46'), '/opt/homebrew/lib/node_modules/mcp-3d-printer-server/package.json': pkgJson('1.0.0', 'mcp-3d-printer-server')});
  const generic = {backend: 'mcp-3d-printer-server', process: {command: '/opt/homebrew/bin/node', args: ['/opt/homebrew/lib/node_modules/mcp-3d-printer-server/dist/index.js']}};
  const one = resolveMcpInstall(bambu('/opt/homebrew/bin/node', ['/opt/homebrew/lib/node_modules/bambu-printer-mcp/dist/index.js']), env), two = resolveMcpInstall(generic, env);
  assert.equal(one.prefix, two.prefix);
  assert.notEqual(mcpIdFor(one, bambu('x')), mcpIdFor(two, generic));
  const npx = await updater(t, {profile: bambu('/opt/homebrew/bin/npx', ['-y', 'bambu-printer-mcp@1.1.40'])});
  await npx.updates.update(npx.mcpId);
  await npx.done();
  assert.equal(npx.updates.mcpId('p1s'), npx.mcpId, 'the id stays');
  assert.equal((await npx.updates.update(npx.mcpId)).state, 'current', 'it runs 1.1.50 now');
  const wrapped = await updater(t, {profile: bambu('/usr/bin/ssh', ['127.0.0.1', 'npx -y bambu-printer-mcp@1.1.40'])});
  const answer = await wrapped.updates.update(wrapped.mcpId);
  assert.equal(answer.state, 'unresolved');
  assert.match(answer.found, /run through ssh/);
});

test('review fixes: each printer keeps its own variables, a failed swap keeps the old copy, shared files lock together', async t => {
  const env = (host, serial) => ({MCP_TRANSPORT: 'stdio', BAMBU_PRINTER_HOST: host, BAMBU_PRINTER_SERIAL: serial});
  const wrapper = vars => bambu('/opt/tools/printer-wrapper.sh', [], {env: vars});
  // Two printers on one unresolved wrapper, each with its own printer: a fresh copy keeps each one's variables.
  const f = await updater(t, {profiles: [{id: 'p1s', config: wrapper(env('10.0.0.5', 'P1S1'))}, {id: 'x1c', config: wrapper(env('10.0.0.6', 'X1C1'))}]});
  await f.updates.update(f.mcpId, {fresh: true});
  await f.done();
  const byId = Object.fromEntries(f.restarts.map(entry => [entry.id, entry.process.env]));
  assert.deepEqual([byId.p1s.BAMBU_PRINTER_SERIAL, byId.x1c.BAMBU_PRINTER_SERIAL], ['P1S1', 'X1C1']);
  // The new copy can't be moved into place: the old one, already moved aside, goes back.
  const prefix = `${APP}/printers/bambu`, live = `${prefix}/lib/node_modules/bambu-printer-mcp`;
  const files = {[`${live}/package.json`]: pkgJson('1.1.46')};
  const g = await updater(t, {profile: bambu('/x/node', [`${live}/dist/index.js`]), files, failRename: (from, to) => to === live && from.includes('.counterpart-update-') && !from.endsWith('/previous')});
  await g.updates.update(g.mcpId);
  await g.done();
  assert.equal(g.events.at(-1).type, 'mcp.update.failed');
  const kept = g.moves.find(move => move[0] === 'rename' && move[1] === live)[2];
  assert.ok(g.moves.some(move => move[0] === 'rename' && move[1] === kept && move[2] === live), 'the previous copy is moved back');
  // Two different profiles moved to the same fresh copy: an update for one waits while the other prints.
  const {PrintGate} = await import('../dist/printing/print-gate.js');
  const gate = new PrintGate();
  const h = await updater(t, {gate, profiles: [{id: 'p1s', config: wrapper(env('10.0.0.5', 'P1S1'))}, {id: 'a1', config: bambu('/opt/other/wrapper.sh')}]});
  const fresh = `${APP}/printers/bambu/lib/node_modules/bambu-printer-mcp/dist/index.js`;
  await h.overrides.set('p1s', {command: '/node', args: [fresh]});
  await h.overrides.set('a1', {command: '/node', args: [fresh]});
  assert.notEqual(h.updates.mcpId('p1s'), h.updates.mcpId('a1'));
  const holding = gate.hold('a1');
  assert.equal((await h.updates.update(h.updates.mcpId('p1s'))).state, 'waiting', 'the other printer runs the same files');
  holding();
  await h.done();
});

test('review fixes: a checkout that cannot be put back says so; npx profiles pinned differently are not current', async t => {
  const dir = `${HOME}/src/bambu-printer-mcp`;
  const files = {[`${dir}/package.json`]: pkgJson('1.1.46'), [`${dir}/.git/HEAD`]: '', [`${dir}/dist/index.js`]: ''};
  let ci = 0;
  const f = await updater(t, {profile: bambu('/opt/homebrew/bin/node', [`${dir}/dist/index.js`]), files, fail: args => args[0] === 'ci' && ++ci >= 1});
  await f.updates.update(f.mcpId);
  await f.done();
  const failed = f.events.at(-1);
  assert.equal(failed.type, 'mcp.update.failed');
  assert.match(failed.data.log, /couldn't put the previous version back \(npm ci failed\)/);
  // One npx profile already on 1.1.50, another pinned to 1.1.40: the update isn't "current".
  const g = await updater(t, {latest: '1.1.50', installed: {}, profiles: [
    {id: 'p1s', config: bambu('/opt/homebrew/bin/npx', ['-y', 'bambu-printer-mcp@1.1.50'])},
    {id: 'a1', config: bambu('/opt/homebrew/bin/npx', ['-y', 'bambu-printer-mcp@1.1.40'])}]});
  assert.equal(g.updates.mcpId('p1s'), g.updates.mcpId('a1'));
  const answer = await g.updates.update(g.mcpId);
  assert.deepEqual([answer.state, answer.fromVersion], ['started', '1.1.40']);
  await g.done();
  assert.deepEqual((await g.overrides.get('a1')).args, ['-y', 'bambu-printer-mcp@1.1.50']);
});

test('review fixes, round two: fresh copies lock their users, stale overrides drop, npm notices, forced commands, wrapped npx', async t => {
  const {PrintGate} = await import('../dist/printing/print-gate.js');
  const gate = new PrintGate();
  const fresh = `${APP}/printers/bambu/lib/node_modules/bambu-printer-mcp/dist/index.js`;
  const other = bambu('/opt/other/wrapper.sh'), mine = bambu('/opt/tools/printer-wrapper.sh');
  // Printer a1 already runs the app's fresh copy; a fresh copy for p1s replaces those files, so it waits for a1's print.
  const f = await updater(t, {gate, profiles: [{id: 'p1s', config: mine}, {id: 'a1', config: other}]});
  await f.overrides.set('a1', {command: '/node', args: [fresh]}, other);
  const holding = gate.hold('a1');
  assert.equal((await f.updates.update(f.updates.mcpId('p1s'), {fresh: true})).state, 'waiting');
  holding();
  await f.done();
  assert.ok(f.restarts.some(entry => entry.id === 'a1'), 'the printer already on that copy restarts with the new files');
  // An npx pin made from an older profile is dropped when the profile changes; a Move to Counterpart's copy is not
  // (it never falls back to the route the profile wraps: "Move … to Counterpart's updated copy", Nov 6).
  await f.overrides.set('p1s', {command: '/opt/homebrew/bin/npx', args: ['-y', 'bambu-printer-mcp@1.1.50']}, bambu('/opt/tools/old-wrapper.sh'));
  assert.equal(f.updates.install('p1s').effective.process.command, '/opt/tools/printer-wrapper.sh');
  await f.overrides.set('p1s', {command: '/node', args: [fresh]}, bambu('/opt/tools/old-wrapper.sh'));
  assert.deepEqual(f.updates.install('p1s').effective.process.args, [fresh]);
  // npm's notice after the version doesn't hide it.
  const {McpUpdater, McpOverrides} = await import('../dist/printing/mcp-updates.js');
  const noisy = new McpUpdater({destinations: () => [], env: mac({'/opt/homebrew/bin/npm': ''}), overrides: new McpOverrides(join(tempDirSync('mcp-overrides-file-'), 'o.json')),
    session: () => undefined, busy: async () => false, runningVersion: () => undefined, node: '/n', path: '/nowhere',
    run: async () => ({code: 0, output: '1.1.50\nnpm notice New minor version of npm available!\n'})});
  assert.equal(await noisy.checkLatest('bambu-printer-mcp'), '1.1.50');
  // A key with a forced command runs that command, whatever the profile asks ssh to run.
  const forcedLine = `command="exec /x/node '${APP}/printers/bambu-1.1.46/lib/node_modules/bambu-printer-mcp/dist/index.js'" ssh-ed25519 AAAAkey me@mac\n`;
  const env = mac({[`${HOME}/.ssh/authorized_keys`]: forcedLine, [`${HOME}/.ssh/k.pub`]: 'ssh-ed25519 AAAAkey me@mac\n'});
  const wrapped = resolveMcpInstall(bambu('/usr/bin/ssh', ['-i', `${HOME}/.ssh/k`, '127.0.0.1', 'npx', '-y', 'bambu-printer-mcp@1.1.40']), env);
  assert.deepEqual([wrapped.type, wrapped.via.from], ['app', 'authorized-keys']);
  // A wrapped npx and a directly launched npx are separate installs.
  const direct = resolveMcpInstall(bambu('/opt/homebrew/bin/npx', ['-y', 'bambu-printer-mcp@1.1.40']), mac());
  const viaSsh = resolveMcpInstall(bambu('/usr/bin/ssh', ['127.0.0.1', 'npx', '-y', 'bambu-printer-mcp@1.1.40']), mac());
  assert.notEqual(mcpIdFor(direct, bambu('x')), mcpIdFor(viaSsh, bambu('x')));
});

test('review fixes, round three: one update per set of files, npx ranges, a slow npm, prereleases', async t => {
  // Two unrelated wrappers both asking for a fresh copy write the same app copy: the second waits.
  const f = await updater(t, {profiles: [{id: 'p1s', config: bambu('/opt/a/wrapper.sh')}, {id: 'a1', config: bambu('/opt/b/wrapper.sh')}]});
  const [one, two] = await Promise.all([f.updates.update(f.updates.mcpId('p1s'), {fresh: true}), f.updates.update(f.updates.mcpId('a1'), {fresh: true})]);
  assert.deepEqual([one.state, two.state].sort(), ['started', 'waiting']);
  await until(() => f.events.filter(event => event.type === 'mcp.update.done' || event.type === 'mcp.update.failed').length === 2);
  // npx with a range (@1): the running MCP's version decides, not the range.
  const g = await updater(t, {profile: bambu('/opt/homebrew/bin/npx', ['-y', 'bambu-printer-mcp@1']), installed: {p1s: '1.1.40', a1: '1.1.40'}});
  assert.deepEqual([(await g.updates.update(g.mcpId)).state, installedVersion(resolveMcpInstall(bambu('npx', ['bambu-printer-mcp@1']), mac()), mac())], ['started', undefined]);
  await g.done();
  // A slow npm is reported within the Mac app's 10 s, and the next tap uses the answer.
  const {McpUpdater, McpOverrides} = await import('../dist/printing/mcp-updates.js');
  let release;
  const slow = new McpUpdater({destinations: () => [{id: 'p1s', config: bambu('/opt/homebrew/bin/npx', ['-y', 'bambu-printer-mcp@1.1.40'])}], env: mac({'/opt/homebrew/bin/npm': ''}),
    overrides: new McpOverrides(join(tempDirSync('mcp-overrides-file-'), 'o-slow.json')), session: () => ({restart: async () => {}, connect: async () => ({server: {version: '1.1.50'}})}),
    busy: async () => false, runningVersion: () => '1.1.40', node: '/n', path: '/nowhere', lookupTimeoutMs: 30,
    run: async (_command, args) => args.includes('view') ? new Promise(resolve => { release = () => resolve({code: 0, output: '1.1.50\n'}); }) : {code: 0, output: ''}});
  const id = slow.mcpId('p1s');
  await assert.rejects(slow.update(id), /npm is slow to answer/);
  release();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal((await slow.update(id)).state, 'started');
  // Update asks npm again even with a fresh cached answer: a version published since is the one installed.
  let published = '1.1.50';
  const asks = new McpUpdater({destinations: () => [{id: 'p1s', config: bambu('/opt/homebrew/bin/npx', ['-y', 'bambu-printer-mcp@1.1.40'])}], env: mac({'/opt/homebrew/bin/npm': ''}),
    overrides: new McpOverrides(join(tempDirSync('mcp-overrides-file-'), 'o-fresh.json')), session: () => ({restart: async () => {}, connect: async () => ({server: {version: published}})}),
    busy: async () => false, runningVersion: () => '1.1.40', node: '/n', path: '/nowhere', lookupTimeoutMs: 200,
    run: async (_command, args) => args.includes('view') ? {code: 0, output: published + '\n'} : {code: 0, output: ''}});
  assert.equal(await asks.checkLatest('bambu-printer-mcp'), '1.1.50');
  published = '1.1.51';
  assert.equal((await asks.update(asks.mcpId('p1s'))).toVersion, '1.1.51', 'not the 1.1.50 cached a moment ago');
  // A release beats its prereleases.
  const {newerVersion} = await import('../dist/printing/directory.js');
  assert.deepEqual([newerVersion('1.2.0', '1.2.0-dev'), newerVersion('1.2.0-dev', '1.2.0'), newerVersion('1.2.0-beta.2', '1.2.0-beta.10'), newerVersion('1.2.1', '1.2.0'), newerVersion('1.2.0', '1.2.0')],
    [true, false, false, true, false]);
});

test('review fixes, round four: bare commands come from PATH, ::1 is this Mac, unknown npx versions are not current, every launch path runs the update', async t => {
  const entry = `${APP}/printers/bambu/lib/node_modules/bambu-printer-mcp/dist/index.js`;
  const env = mac({[entry]: '', [`${APP}/printers/bambu/lib/node_modules/bambu-printer-mcp/package.json`]: pkgJson('1.1.46'), '/opt/homebrew/bin/node': '',
    '/opt/homebrew/lib/node_modules/bambu-printer-mcp/dist/index.js': ''}, {'/opt/homebrew/bin/bambu-printer-mcp': '/opt/homebrew/lib/node_modules/bambu-printer-mcp/dist/index.js'});
  // A bare `node` after `cd` is whatever the shell finds, never <cwd>/node.
  const viaCd = resolveMcpInstall(bambu('/usr/bin/ssh', ['127.0.0.1', `cd /repo && node '${entry}'`]), env);
  assert.deepEqual([viaCd.type, viaCd.node], ['app', undefined]);
  const withPath = resolveMcpInstall(bambu('/usr/bin/ssh', ['127.0.0.1', `cd /repo && PATH=/opt/homebrew/bin node '${entry}'`]), env);
  assert.equal(withPath.node, '/opt/homebrew/bin/node');
  // Run directly: the profile's PATH, else the companion's.
  assert.equal(resolveMcpInstall(bambu('node', [entry], {cwd: '/repo', env: {PATH: '/usr/bin:/opt/homebrew/bin'}}), env).node, '/opt/homebrew/bin/node');
  assert.equal(resolveMcpInstall(bambu('node', [entry], {cwd: '/repo'}), {...env, path: '/opt/homebrew/bin'}).node, '/opt/homebrew/bin/node');
  const bin = resolveMcpInstall(bambu('bambu-printer-mcp', [], {cwd: '/repo'}), {...env, path: '/opt/homebrew/bin'});
  assert.deepEqual([bin.type, bin.prefix], ['global', '/opt/homebrew']);
  assert.match(resolveMcpInstall(bambu('bambu-printer-mcp', [], {cwd: '/repo'}), env).found, /bambu-printer-mcp, which isn't on the PATH/);
  // IPv6 loopback, bare or with a user, and the ssh:// form with a port, are this Mac.
  for (const destination of ['::1', 'ada@::1', 'ssh://[::1]:22', 'ssh://ada@127.0.0.1:2222', '[::1]']) {
    const install = resolveMcpInstall(bambu('/usr/bin/ssh', [destination, 'npx', '-y', 'bambu-printer-mcp@1.1.45']), env);
    assert.deepEqual([install.type, install.via?.host], ['npx', destination.includes('127.0.0.1') ? '127.0.0.1' : '::1'], destination);
  }
  // One npx printer pinned to the latest, one on a range that hasn't connected: not current; both move to the latest.
  const f = await updater(t, {latest: '2.0.0', installed: {p1s: '2.0.0', a1: undefined}, profiles: [
    {id: 'p1s', config: bambu('/opt/homebrew/bin/npx', ['-y', 'bambu-printer-mcp@2.0.0'])},
    {id: 'a1', config: bambu('/opt/homebrew/bin/npx', ['-y', 'bambu-printer-mcp@1'])}]});
  const answer = await f.updates.update(f.mcpId);
  assert.equal(answer.state, 'started');
  assert.equal(answer.fromVersion, undefined, 'the oldest version is not known');
  await f.done();
  assert.deepEqual((await f.overrides.get('a1')).args, ['-y', 'bambu-printer-mcp@2.0.0']);
  // Cleanup workers, the printer check and STL sizes read the profile through effective(): the update's command.
  const a1 = bambu('/opt/homebrew/bin/npx', ['-y', 'bambu-printer-mcp@1']);
  assert.deepEqual(f.updates.effective('a1', a1).process.args, ['-y', 'bambu-printer-mcp@2.0.0']);
  // A profile changed since the update is used as it is.
  const changed = bambu('/opt/homebrew/bin/npx', ['-y', 'bambu-printer-mcp@1.9.0']);
  assert.deepEqual(f.updates.effective('a1', changed), changed);
});

test('review fixes, round five: every printer on the files starts the new version first; a failed print check releases the printers', async t => {
  const prefix = `${APP}/printers/bambu`, live = `${prefix}/lib/node_modules/bambu-printer-mcp`;
  const files = {[`${live}/package.json`]: pkgJson('1.1.46'), [`${live}/dist/index.js`]: ''};
  // The second printer on the same copy can't start the new version: the update fails and the old copy goes back.
  const f = await updater(t, {profile: bambu('/x/node', [`${live}/dist/index.js`]), files, connectFail: id => id === 'a1'});
  await f.updates.update(f.mcpId);
  await f.done();
  assert.equal(f.events.at(-1).type, 'mcp.update.failed');
  const kept = f.moves.find(move => move[0] === 'rename' && move[1] === live)[2];
  const back = f.moves.findIndex(move => move[0] === 'rename' && move[1] === kept && move[2] === live);
  assert.ok(back >= 0, 'the previous copy is moved back');
  assert.ok(f.moves.slice(0, back).every(move => !(move[0] === 'rm' && move[1].includes('.counterpart-update-'))), 'nothing of the previous copy was removed first');
  // The print check fails: Update says so, and the printers aren't left marked as updating.
  const {PrintGate} = await import('../dist/printing/print-gate.js');
  const {McpUpdateError} = await import('../dist/printing/mcp-updates.js');
  const gate = new PrintGate();
  const g = await updater(t, {gate, profile: bambu('/opt/homebrew/bin/npx', ['-y', 'bambu-printer-mcp@1.1.40']), installed: {p1s: '1.1.40', a1: '1.1.40'},
    busy: () => { throw new Error('EIO: objects'); }});
  await assert.rejects(g.updates.update(g.mcpId), error => error instanceof McpUpdateError && error.code === 'unavailable' && /couldn't check whether it is sending to this printer/.test(error.message));
  assert.deepEqual([gate.updating('p1s'), gate.updating('a1')], [false, false]);
  gate.hold('p1s')();
  // The same while waiting: the update ends with mcp.update.failed, and a new request is a new update.
  let checks = 0;
  const gate2 = new PrintGate();
  const h = await updater(t, {gate: gate2, profile: bambu('/opt/homebrew/bin/npx', ['-y', 'bambu-printer-mcp@1.1.40']), installed: {p1s: '1.1.40', a1: '1.1.40'},
    busy: () => { checks++; if (checks <= 2) return true; throw new Error('EIO: objects'); }});
  assert.equal((await h.updates.update(h.mcpId)).state, 'waiting');
  await h.done();
  assert.equal(h.events.at(-1).type, 'mcp.update.failed');
  assert.match(h.events.at(-1).data.log, /couldn't check whether it is sending to this printer/);
  assert.deepEqual([gate2.updating('p1s'), gate2.updating('a1')], [false, false]);
  assert.equal(h.commands.filter(command => command.includes('install')).length, 0, 'nothing ran');
});

test('review fixes, round six: overrides written at the same time all reach the file', async t => {
  const root = await tempDir('mcp-overrides-');
  t.after(() => rm(root, {recursive: true, force: true}));
  const path = join(root, 'printers', 'overrides.json');
  const overrides = new McpOverrides(path);
  const ids = Array.from({length: 24}, (_, index) => `printer-${index}`);
  await Promise.all(ids.map(id => overrides.set(id, {command: '/node', args: [`/copy/${id}.js`]})));
  const reread = new McpOverrides(path);
  assert.deepEqual(Object.keys(await reread.load()).sort(), [...ids].sort());
  // Removing one and changing another at the same time keeps both changes.
  await Promise.all([overrides.set('printer-0', undefined), overrides.set('printer-1', {command: '/node', args: ['/copy/new.js']})]);
  const again = await new McpOverrides(path).load();
  assert.deepEqual([again['printer-0'], again['printer-1'].args], [undefined, ['/copy/new.js']]);
});

test('review fixes, round seven: a previous npm copy that cannot be put back is reported, not called "still in use"', async t => {
  const prefix = `${APP}/printers/bambu`, live = `${prefix}/lib/node_modules/bambu-printer-mcp`;
  const files = {[`${live}/package.json`]: pkgJson('1.1.46'), [`${live}/dist/index.js`]: ''};
  // The new copy can't start on a printer, and moving the previous one back fails too.
  const f = await updater(t, {profile: bambu('/x/node', [`${live}/dist/index.js`]), files, connectFail: () => true,
    failRename: (from, to) => to === live && from.endsWith('/previous')});
  await f.updates.update(f.mcpId);
  await f.done();
  const failed = f.events.at(-1);
  assert.equal(failed.type, 'mcp.update.failed');
  assert.match(failed.data.log, /couldn't put the previous version back\. It is kept in .*\/previous: move it to/);
  assert.match(failed.reason, /couldn't be put back/);
  const kept = f.moves.find(move => move[0] === 'rename' && move[1] === live)[2];
  assert.ok(!f.moves.some(move => move[0] === 'rm' && kept.startsWith(move[1] + '/')), 'the folder holding the previous copy is not removed');
  // The words: no "still in use" when it isn't.
  const {eventWords} = await import('../dist/events/words.js');
  const words = eventWords('mcp.update.failed', failed.data, {title: 'Counterpart', package: 'bambu-printer-mcp', reason: failed.reason});
  assert.doesNotMatch(words.body, /still in use/);
  assert.match(eventWords('mcp.update.failed', {mcpId: 'x', fromVersion: '1.1.46'}, {title: 'Counterpart', package: 'bambu-printer-mcp'}).body, /1\.1\.46 is still in use/);
});


test('updates wait for admitted design passes, their queue, and helper shutdown on the shared install', {timeout: 10_000}, async t => {
  const root = await tempDir('mcp-pass-reservation-');
  const gate = new PrintGate(), first = Promise.withResolvers(), second = Promise.withResolvers(), cleanup = Promise.withResolvers();
  const prefix = `${APP}/printers/bambu`, profile = bambu('/x/node', [`${prefix}/lib/node_modules/bambu-printer-mcp/dist/index.js`]);
  const f = await updater(t, {gate, profiles: [{id: 'current', config: profile}, {id: 'p1s', config: profile}],
    files: {[`${prefix}/lib/node_modules/bambu-printer-mcp/package.json`]: pkgJson('1.1.46')}});
  let runs = 0, stopping = false;
  const service = new ObjectService({store: new ObjectStore(join(root, 'objects')), handoff: profile, printGate: gate, claudePath: '/c',
    // Exercise the lifecycle of the explicitly selected editor, including its asynchronous shutdown.
    runTouchup: input => runTouchup({...input, preferredEngine: 'blender'}, {
      lockPath: join(root, 'blender.lock'), fusionLockPath: join(root, 'fusion.lock'), ensureBlender: async () => {}, resetScene: async () => {}, client: () => ({connect: async () => {}, hasTool: () => false, close: async () => {}}), guidance: async () => ({design: 'Plan the print.', slicing: 'Its slicer orients it.'}), 
      run: async () => { runs++; await (runs === 1 ? first.promise : second.promise); return {status: 'failed', reason: 'test result', renders: [], checkpoints: [], stats: {seconds: 1, toolCalls: 0}}; },
      stopBlender: async () => { stopping = true; await cleanup.promise; },
    }),
  });
  const a = await service.create('Make a small hook.'), b = await service.create('Make another hook.');
  t.after(async () => { first.resolve(); second.resolve(); cleanup.resolve(); await Promise.all([service.settled(a.id), service.settled(b.id)]); await rm(root, {recursive: true, force: true}); });
  await service.start(a.id); await until(() => runs === 1);
  await service.start(b.id);
  assert.equal((await f.updates.update(f.mcpId)).state, 'waiting', 'design pass reserves the same install as its printer');
  first.resolve(); await until(() => runs === 2);
  assert.equal(gate.held('current'), true, 'queued pass retains the install when the first finishes');
  assert.equal(f.commands.some(command => command.includes(' install ')), false);
  second.resolve(); await until(() => stopping);
  assert.equal(gate.held('current'), true, 'shutdown still needs the MCP executable');
  assert.equal(f.commands.some(command => command.includes(' install ')), false);
  cleanup.resolve(); await service.settled(b.id); await f.done();
  assert.equal(gate.held('current'), false);
  assert.equal(f.commands.filter(command => command.includes(' install ')).length, 1);
});

test('an update reserves the install before its async busy check, so a correction cannot start under it', {timeout: 10_000}, async t => {
  const root = await tempDir('mcp-pass-admission-');
  t.after(() => rm(root, {recursive: true, force: true}));
  const gate = new PrintGate(), checking = Promise.withResolvers();
  const profile = bambu('/opt/homebrew/bin/npx', ['-y', 'bambu-printer-mcp@1.1.40']);
  const f = await updater(t, {gate, profiles: [{id: 'current', config: profile}, {id: 'p1s', config: profile}], busy: () => checking.promise});
  let calls = 0;
  const store = new ObjectStore(join(root, 'objects'));
  const service = new ObjectService({store, handoff: profile, printGate: gate, claudePath: '/c', runTouchup: async () => { calls++; throw new Error('must not start'); }});
  const object = await service.create('Make a hook.');
  await store.update(object.id, o => ({...o, state: 'failed'}));
  const updating = f.updates.update(f.mcpId);
  t.after(async () => { checking.resolve(false); await updating; await f.done(); });
  await until(() => gate.updating('current'));
  await assert.rejects(service.correct(object.id, 'Make it wider.'), /software is updating/);
  assert.equal(calls, 0);
  assert.equal((await service.get(object.id)).state, 'failed', 'no pass was admitted or added');
  assert.equal((await service.get(object.id)).passes.length, 0);
});

test('slow printer admission returns an accepted update before client deadlines while preserving the print reservation', {timeout: 5000}, async t => {
  const gate = new PrintGate(), busy = Promise.withResolvers();
  let f;
  t.after(async () => { busy.resolve(false); await f?.done(); });
  f = await updater(t, {gate, profile: bambu('/opt/homebrew/bin/node', ['/opt/homebrew/lib/node_modules/bambu-printer-mcp/dist/index.js']), files: {
    '/opt/homebrew/lib/node_modules/bambu-printer-mcp/package.json': pkgJson('1.1.40'),
    '/opt/homebrew/lib/node_modules/bambu-printer-mcp/dist/index.js': '',
  }, busy: () => busy.promise});
  let deadline;
  const result = await Promise.race([f.updates.update(f.mcpId), new Promise(resolve => { deadline = setTimeout(() => resolve('client-timeout'), 1000); })])
    .finally(() => clearTimeout(deadline));
  assert.notEqual(result, 'client-timeout', 'a busy check must not spend the remaining RPC deadline');
  assert.equal(result.state, 'started');
  assert.equal(gate.updating('p1s'), true);
  assert.throws(() => gate.hold('p1s'), /software is updating/);
  assert.deepEqual(await f.updates.update(f.mcpId), result, 'a second tap observes the admitted update');
  assert.equal(f.commands.some(command => command.includes(' install ')), false, 'no files change before the safety check answers');
  busy.resolve(false);
  await f.done();
  assert.equal(f.events.at(-1).type, 'mcp.update.done');
  assert.equal(f.commands.filter(command => command.includes(' install ')).length, 1);
  assert.equal(gate.updating('p1s'), false);
});

test('a slow admitted printer check reports failure by event and releases its reservation without installing', {timeout: 5000}, async t => {
  const gate = new PrintGate(), busy = Promise.withResolvers();
  let f;
  t.after(async () => { busy.reject(new Error('printer unavailable')); await f?.done(); });
  f = await updater(t, {gate, profile: bambu('/opt/homebrew/bin/node', ['/opt/homebrew/lib/node_modules/bambu-printer-mcp/dist/index.js']), files: {
    '/opt/homebrew/lib/node_modules/bambu-printer-mcp/package.json': pkgJson('1.1.40'),
    '/opt/homebrew/lib/node_modules/bambu-printer-mcp/dist/index.js': '',
  }, busy: () => busy.promise});
  let deadline;
  const result = await Promise.race([f.updates.update(f.mcpId), new Promise(resolve => { deadline = setTimeout(() => resolve('client-timeout'), 1000); })])
    .finally(() => clearTimeout(deadline));
  assert.notEqual(result, 'client-timeout');
  busy.reject(new Error('printer unavailable'));
  await f.done();
  assert.equal(f.events.at(-1).type, 'mcp.update.failed');
  assert.match(f.events.at(-1).data.log, /couldn't check whether it is sending to this printer/);
  assert.equal(gate.updating('p1s'), false);
  assert.equal(f.commands.some(command => command.includes(' install ')), false);
  gate.hold('p1s')();
});


test('a delayed busy answer queues an already admitted update until printing finishes', {timeout: 5000}, async t => {
  const gate = new PrintGate(), checking = Promise.withResolvers();
  let busy = true, firstCheck = true, f;
  t.after(async () => { busy = false; checking.resolve(false); await f?.done(); });
  f = await updater(t, {gate, profile: bambu('/opt/homebrew/bin/npx', ['-y', 'bambu-printer-mcp@1.1.40']), busy: () => {
    if (firstCheck) return checking.promise;
    return busy;
  }});
  const accepted = await f.updates.update(f.mcpId);
  assert.equal(accepted.state, 'started');
  firstCheck = false;
  checking.resolve(true);
  await until(() => f.events.some(event => event.type === 'mcp.update.waiting'));
  assert.equal((await f.updates.update(f.mcpId)).state, 'waiting');
  assert.equal(f.restarts.length, 0, 'no MCP restarts while the printer is busy');
  busy = false;
  await f.done();
  assert.equal(f.events.filter(event => event.type === 'mcp.update.started').length, 1);
  assert.equal(f.events.at(-1).type, 'mcp.update.done');
  assert.equal(gate.updating('p1s'), false);
});

test('Download installs only that package into the app\'s own copy (staged, then swapped in) and reports it by the app copy\'s id', async t => {
  const {appMcpId} = await import('../dist/printing/mcp-install.js');
  const f = await updater(t, {profiles: []});
  const started = await f.updates.download('mcp-3d-printer-server');
  const id = appMcpId('mcp-3d-printer-server', {appPrinters: `${APP}/printers`});
  assert.deepEqual(started, {mcpId: id, state: 'started', toVersion: '1.1.50'});
  // A second tap while it runs gets the same download.
  assert.deepEqual(await f.updates.download('mcp-3d-printer-server'), started);
  await f.done();
  const prefix = `${APP}/printers/generic`;
  const staging = f.commands[1].match(/--prefix (.+\/\.counterpart-update-[0-9a-f-]+) /)[1];
  assert.ok(staging.startsWith(`${prefix}/`));
  assert.match(f.commands[1], / install --global --prefix .+ mcp-3d-printer-server@1\.1\.50$/);
  assert.equal(f.commands.filter(line => line.includes(' install ')).length, 1, 'one install, of that package only');
  assert.ok(!f.commands.some(line => line.includes('bambu-printer-mcp')), 'never the other MCP');
  assert.deepEqual(f.moves.filter(move => move[0] === 'rename'), [['rename', `${staging}/lib/node_modules/mcp-3d-printer-server`, `${prefix}/lib/node_modules/mcp-3d-printer-server`]]);
  assert.deepEqual(f.events.map(event => [event.type, event.package, event.data.mcpId]), [['mcp.update.started', 'mcp-3d-printer-server', id], ['mcp.update.done', 'mcp-3d-printer-server', id]]);
  // A failed npm install leaves nothing behind and says so.
  const broken = await updater(t, {profiles: [], fail: 'install'});
  await broken.updates.download('bambu-printer-mcp');
  await broken.done();
  assert.equal(broken.events.at(-1).type, 'mcp.update.failed');
  assert.match(broken.events.at(-1).data.log, /npm ERR! network/);
  assert.ok(!broken.moves.some(move => move[0] === 'rename'), 'nothing swapped in');
  assert.ok(broken.moves.some(move => move[0] === 'rm' && /\.counterpart-update-/.test(move[1])), 'the staging folder is removed');
});

test('Update of the app\'s own copy before any printer uses it (Linux, no printer added) asks npm now, then updates that copy like Download', async t => {
  const {appMcpId} = await import('../dist/printing/mcp-install.js');
  const prefix = `${APP}/printers/bambu`;
  const files = {[`${prefix}/lib/node_modules/bambu-printer-mcp/package.json`]: pkgJson('1.1.46'), [`${prefix}/lib/node_modules/bambu-printer-mcp/dist/index.js`]: ''};
  const id = appMcpId('bambu-printer-mcp', {appPrinters: `${APP}/printers`});
  const f = await updater(t, {profiles: [], files});
  // Nov 5: Settings showed "Installed 1.1.55 · Latest 1.1.59" and Update answered "No printer uses that MCP."
  const started = await f.updates.update(id);
  assert.deepEqual(started, {mcpId: id, state: 'started', fromVersion: '1.1.46', toVersion: '1.1.50'});
  await f.done();
  assert.equal(f.commands[0], '/opt/homebrew/bin/npm view bambu-printer-mcp version');
  assert.match(f.commands[1], / install --global --prefix .+\/\.counterpart-update-[0-9a-f-]+ .+ bambu-printer-mcp@1\.1\.50$/);
  assert.ok(!f.commands.some(line => line.includes('mcp-3d-printer-server')), 'never the other MCP');
  assert.deepEqual(f.moves.filter(move => move[0] === 'rename').at(-1)?.[2], `${prefix}/lib/node_modules/bambu-printer-mcp`);
  assert.deepEqual(f.events.map(event => [event.type, event.data.mcpId]), [['mcp.update.started', id], ['mcp.update.done', id]]);
  assert.equal(f.restarts.length, 0, 'no printer session to restart');
  // Already the latest: says so and installs nothing; a minute-old answer isn't reused for Update.
  const current = await updater(t, {profiles: [], files, latest: '1.1.46'});
  assert.deepEqual(await current.updates.update(id), {mcpId: id, state: 'current', fromVersion: '1.1.46', toVersion: '1.1.46'});
  assert.equal(current.commands.filter(line => line.includes(' install ')).length, 0);
  // Another install's id with no printers is still refused, and the other package's app copy is its own id.
  await assert.rejects(f.updates.update('mcp-0000000000000000'), /No printer uses that MCP/);
  assert.notEqual(appMcpId('mcp-3d-printer-server', {appPrinters: `${APP}/printers`}), id);
});

test('Settings → Printers lists both MCPs; any copy this Mac has (a printer\'s, the app\'s, an earlier app copy, a folder) counts as installed', async t => {
  const {PrinterSetup} = await import('../dist/printing/setup.js');
  const node = '/Applications/Scan to Make.app/Contents/Resources/Payload/node/bin/node';
  const legacy = `${APP}/printers/bambu-1.1.46`;
  // A copy counts when Counterpart can start it: its dist/index.js is there (an npx profile has none until npx runs).
  const env = mac({[`${legacy}/lib/node_modules/bambu-printer-mcp/package.json`]: pkgJson('1.1.46'),
    [`${legacy}/lib/node_modules/bambu-printer-mcp/dist/index.js`]: '', [`${HOME}/mcp-3D-printer-server/dist/index.js`]: ''});
  const downloads = [];
  const setup = (configs, folders = []) => new PrinterSetup({env, configs: () => configs, folders: async () => folders,
    list: path => path === `${APP}/printers` ? ['bambu-1.1.46', 'profiles'] : [], latestVersion: pkg => pkg === 'bambu-printer-mcp' ? '1.1.50' : '1.2.17',
    download: async pkg => { downloads.push(pkg); return {mcpId: 'mcp-0000000000000000', state: 'started', toVersion: '1.2.17'}; }});
  const nothing = await setup([]).mcps();
  assert.deepEqual(nothing.packages.map(item => [item.package, item.label, item.installed]), [['bambu-printer-mcp', 'bambu-printer-mcp', true], ['mcp-3d-printer-server', 'mcp-3D-printer-server', false]]);
  assert.equal(nothing.packages[0].description, 'Bambu Lab printers');
  assert.match(nothing.packages[1].description, /Prusa, Klipper, OctoPrint, Duet, Repetier, Creality/);
  assert.deepEqual(nothing.packages[0].installs, [{kind: 'app', path: legacy, version: '1.1.46'}]);
  assert.equal(nothing.packages[0].latestVersion, '1.1.50');
  // Download installs only the missing one; one already here is never installed again.
  assert.deepEqual(await setup([]).installMcp('mcp-3d-printer-server'), {update: {mcpId: 'mcp-0000000000000000', state: 'started', toVersion: '1.2.17'}});
  assert.deepEqual(await setup([]).installMcp('bambu-printer-mcp'), {installed: true, package: 'bambu-printer-mcp'});
  assert.deepEqual(downloads, ['mcp-3d-printer-server']);
  // A clone in the home folder is a copy too; a printer's npx profile is listed.
  const folder = await setup([], [{dir: `${HOME}/mcp-3D-printer-server`, package: 'mcp-3d-printer-server', version: '1.2.17', hasEnv: true}]).mcps();
  assert.deepEqual(folder.packages[1].installs, [{kind: 'folder', path: `${HOME}/mcp-3D-printer-server`, version: '1.2.17'}]);
  assert.equal(folder.packages[1].installed, true);
  const npx = await setup([{id: 'x', config: {backend: 'mcp-3d-printer-server', process: {command: '/opt/homebrew/bin/npx', args: ['-y', 'mcp-3d-printer-server@1.2.10']}}}]).mcps();
  assert.deepEqual(npx.packages[1].installs, [{kind: 'npx', path: 'mcp-3d-printer-server@1.2.10', version: '1.2.10'}]);
  assert.equal(npx.packages[1].version, undefined, 'a requested npx pin is not an installed version');
  assert.equal(npx.packages[1].installed, false, 'listed, but Download is offered: Check and Add need a copy Counterpart can start');
  void node;
});

test('Settings reports the installed app package version rather than a newer discovered worktree', async () => {
  const {PrinterSetup} = await import('../dist/printing/setup.js');
  const prefix = `${APP}/printers/bambu`;
  const checkout = `${HOME}/wt/bambu-unreleased`;
  const env = mac({
    [`${prefix}/lib/node_modules/bambu-printer-mcp/package.json`]: pkgJson('1.1.61'),
    [`${prefix}/lib/node_modules/bambu-printer-mcp/dist/index.js`]: '',
    [`${checkout}/package.json`]: pkgJson('1.1.64'),
    [`${checkout}/dist/index.js`]: '',
  });
  const setup = new PrinterSetup({env, configs: () => [],
    list: path => path === env.appPrinters ? ['bambu'] : [],
    folders: async () => [{dir: checkout, package: 'bambu-printer-mcp', version: '1.1.64', hasEnv: false}],
    latestVersion: () => '1.1.63',
  });
  const card = (await setup.mcps()).packages.find(item => item.package === 'bambu-printer-mcp');
  assert.equal(card.installed, true);
  assert.equal(card.version, '1.1.61');
  assert.equal(card.latestVersion, '1.1.63');
});

test('Settings never borrows a worktree version when the selected app copy has no package manifest', async () => {
  const {PrinterSetup} = await import('../dist/printing/setup.js');
  for (const [pkg, folder] of [['bambu-printer-mcp', 'bambu'], ['mcp-3d-printer-server', 'generic']]) {
    const prefix = `${APP}/printers/${folder}`, checkout = `${HOME}/wt/${pkg}`;
    const files = {[`${prefix}/lib/node_modules/${pkg}/dist/index.js`]: '',
      [`${checkout}/package.json`]: pkgJson('9.0.0', pkg), [`${checkout}/dist/index.js`]: ''};
    const env = mac(files);
    const setup = new PrinterSetup({env, configs: () => [], list: () => [folder],
      folders: async () => [{dir: checkout, package: pkg, version: '9.0.0', hasEnv: false}]});
    const card = (await setup.mcps()).packages.find(item => item.package === pkg);
    assert.equal(card.installed, true);
    assert.equal(card.version, undefined, `${pkg}: unknown on disk must stay unknown`);
    assert.equal(card.installs[0].path, prefix, 'the displayed location belongs to the selected copy');
    files[`${prefix}/lib/node_modules/${pkg}/package.json`] = pkgJson('1.0.0', pkg);
    assert.equal((await setup.mcps()).packages.find(item => item.package === pkg).version, '1.0.0',
      'the next Settings refresh reads the version now on disk, without restarting the companion');
  }
});

test('findMcpFolders finds a built copy of either MCP two levels into the home folder, and skips protected and hidden folders', async t => {
  const {findMcpFolders} = await import('../dist/printing/setup.js');
  const {mkdir, writeFile} = await import('node:fs/promises');
  const home = await tempDir('mcp-home-');
  t.after(() => rm(home, {recursive: true, force: true}));
  const copy = async (dir, name, env = true) => {
    await mkdir(join(home, dir, 'dist'), {recursive: true});
    await writeFile(join(home, dir, 'package.json'), JSON.stringify({name, version: '1.2.17'}));
    await writeFile(join(home, dir, 'dist', 'index.js'), '');
    if (env) await writeFile(join(home, dir, '.env'), 'PRINTER_TYPE=bambu\n');
  };
  await copy('mcp-3D-printer-server', 'mcp-3d-printer-server');
  await copy('fleet/bambu-printer-mcp', 'bambu-printer-mcp', false);
  await copy('Documents/bambu-printer-mcp', 'bambu-printer-mcp');
  await copy('.hidden/bambu-printer-mcp', 'bambu-printer-mcp');
  await copy('a/b/bambu-printer-mcp', 'bambu-printer-mcp');
  await copy('other', 'left-pad');
  const found = (await findMcpFolders(home)).sort((a, b) => a.dir.localeCompare(b.dir));
  assert.deepEqual(found, [
    {dir: join(home, 'fleet/bambu-printer-mcp'), package: 'bambu-printer-mcp', version: '1.2.17', hasEnv: false},
    {dir: join(home, 'mcp-3D-printer-server'), package: 'mcp-3d-printer-server', version: '1.2.17', hasEnv: true},
  ]);
});

test('review fix (#295): a printer listed after start (Add, a Printer MCP choice) starts on its saved override, as at start', async t => {
  const fresh = `${APP}/printers/bambu/lib/node_modules/bambu-printer-mcp/dist/index.js`;
  const profiles = [];
  const f = await updater(t, {profiles});
  profiles.push({id: 'later', config: bambu('/opt/tools/wrapper.sh')});
  await f.overrides.set('later', {command: '/node', args: [fresh]}, profiles[0].config);
  await f.updates.applyOverride('later');
  assert.deepEqual(f.restarts.map(entry => [entry.id, entry.process.args]), [['later', [fresh]]]);
  await f.updates.applyOverride('unknown');
  assert.equal(f.restarts.length, 1, 'an unknown or override-free destination is left alone');
});


test('npm script policy: Update and Download authorize only the selected MCP and refuse a skipped postinstall', async t => {
  for (const pkg of ['bambu-printer-mcp', 'mcp-3d-printer-server']) {
    for (const download of [false, true]) {
      const prefix = `${APP}/printers/${pkg}`;
      const profile = {backend: pkg, process: {command: '/usr/bin/node', args: [`${prefix}/lib/node_modules/${pkg}/dist/index.js`]}};
      const files = {[`${prefix}/lib/node_modules/${pkg}/package.json`]: pkgJson('1.1.46', pkg)};
      for (const ran of [false, true]) {
        const f = await updater(t, {profile, files, postinstall: 'node setup.mjs',
          installOutput: ran ? `> ${pkg}@1.1.50 postinstall\n> node setup.mjs\n` : 'install-scripts: setup was skipped'});
        if (download) await f.updates.download(pkg); else await f.updates.update(f.mcpId);
        await f.done();
        const install = f.commands.find(command => command.includes(' install '));
        assert.ok(install.includes(`--allow-scripts=${pkg} --ignore-scripts=false --foreground-scripts --loglevel=notice`));
        assert.ok(!install.includes('dangerously-allow-all'));
        assert.equal(f.events.at(-1).type, ran ? 'mcp.update.done' : 'mcp.update.failed');
        if (!ran) {
          assert.equal(f.moves.filter(move => move[0] === 'rename').length, 0, 'skipped setup never swaps the working copy');
          assert.match(f.events.at(-1).data.log, /required setup/);
        }
      }
    }
  }
});

test('review fix (#295): removing the last printer on an install while its Update waits ends the update, not the companion', {timeout: 5000}, async t => {
  const gate = new PrintGate();
  const profile = bambu('/opt/homebrew/bin/npx', ['-y', 'bambu-printer-mcp@1.1.40']);
  const profiles = [{id: 'p1s', config: profile}, {id: 'a1', config: profile}];
  let busy = true;
  const rejections = [];
  const onRejection = reason => { rejections.push(reason); };
  process.on('unhandledRejection', onRejection);
  t.after(() => { process.off('unhandledRejection', onRejection); });
  const f = await updater(t, {gate, profiles, busy: () => busy});
  const mcpId = f.mcpId;
  assert.equal((await f.updates.update(mcpId)).state, 'waiting');
  profiles.splice(0, profiles.length);
  busy = false;
  await f.done();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(rejections, []);
  assert.equal(f.events.at(-1).type, 'mcp.update.failed');
  assert.match(f.events.at(-1).data.log, /No printer uses this MCP any more/);
  assert.equal(f.commands.some(command => command.includes(' install ')), false);
  assert.equal(f.restarts.length, 0);
  assert.equal(gate.updating('p1s'), false);
  assert.equal(gate.updating('a1'), false);
  // A later Update of the same install is refused as having no printers, not stuck behind the first.
  await assert.rejects(f.updates.update(mcpId), /No printer uses that MCP/);
});

test('review fix (#295): removing the printers while an admitted Update checks them releases them and ends the update', {timeout: 5000}, async t => {
  const gate = new PrintGate(), checking = Promise.withResolvers();
  const profile = bambu('/opt/homebrew/bin/npx', ['-y', 'bambu-printer-mcp@1.1.40']);
  const profiles = [{id: 'p1s', config: profile}, {id: 'a1', config: profile}];
  const f = await updater(t, {gate, profiles, busy: () => checking.promise});
  const accepted = await f.updates.update(f.mcpId);
  assert.equal(accepted.state, 'started');
  assert.equal(gate.updating('p1s'), true, 'held while its printers are checked');
  profiles.splice(0, profiles.length);
  checking.resolve(false);
  await f.done();
  assert.equal(f.events.at(-1).type, 'mcp.update.failed');
  assert.match(f.events.at(-1).data.log, /No printer uses this MCP any more/);
  assert.equal(f.commands.some(command => command.includes(' install ')), false);
  assert.equal(gate.updating('p1s'), false);
  assert.equal(gate.updating('a1'), false);
});

test('npm script policy: Update and Download authorize only the selected MCP and refuse a skipped postinstall', async t => {
  for (const pkg of ['bambu-printer-mcp', 'mcp-3d-printer-server']) {
    for (const download of [false, true]) {
      const prefix = `${APP}/printers/${pkg}`;
      const profile = {backend: pkg, process: {command: '/usr/bin/node', args: [`${prefix}/lib/node_modules/${pkg}/dist/index.js`]}};
      const files = {[`${prefix}/lib/node_modules/${pkg}/package.json`]: pkgJson('1.1.46', pkg)};
      for (const ran of [false, true]) {
        const f = await updater(t, {profile, files, postinstall: 'node setup.mjs',
          installOutput: ran ? `> ${pkg}@1.1.50 postinstall\n> node setup.mjs\n` : 'install-scripts: setup was skipped'});
        if (download) await f.updates.download(pkg); else await f.updates.update(f.mcpId);
        await f.done();
        const install = f.commands.find(command => command.includes(' install '));
        assert.ok(install.includes(`--allow-scripts=${pkg} --ignore-scripts=false --foreground-scripts --loglevel=notice`), 'a user\'s loglevel=silent would hide the postinstall banner');
        assert.ok(!install.includes('dangerously-allow-all'));
        assert.equal(f.events.at(-1).type, ran ? 'mcp.update.done' : 'mcp.update.failed');
        if (!ran) {
          assert.equal(f.moves.filter(move => move[0] === 'rename').length, 0, 'skipped setup never swaps the working copy');
          assert.match(f.events.at(-1).data.log, /required setup/);
        }
      }
    }
  }
});

test('Settings lists a non-selected printer profile using a checkout beside Counterpart’s newer copy', async () => {
  const {PrinterSetup} = await import('../dist/printing/setup.js');
  const pkg = 'mcp-3d-printer-server', dir = `${HOME}/mcp-3D-printer-server`, prefix = `${APP}/printers/generic`;
  const config = {backend: pkg, process: {command: '/node', args: [`${dir}/dist/index.js`]}};
  const env = mac({[`${dir}/.git/HEAD`]: 'afcf378', [`${dir}/package.json`]: pkgJson('1.2.25', pkg), [`${dir}/dist/index.js`]: '',
    [`${prefix}/lib/node_modules/${pkg}/package.json`]: pkgJson('1.2.45', pkg), [`${prefix}/lib/node_modules/${pkg}/dist/index.js`]: ''});
  let effective = config;
  const setup = new PrinterSetup({env, configs: () => [{id: 'other-profile', config}], effective: () => effective,
    list: () => ['generic'], catalog: () => ({canonical: () => 'selected', destinations: [{id: 'selected', name: 'Bambu Lab P1S'}]})});
  const card = (await setup.mcps()).packages.find(p => p.package === pkg);
  assert.equal(card.uses[0].printer, 'Bambu Lab P1S');
  assert.equal(card.uses[0].version, '1.2.25');
  assert.equal(card.uses[0].path, dir);
  assert.equal(card.uses[0].canMove, true);
  assert.equal(card.appCopy.version, '1.2.45');
  const originalId = card.uses[0].mcpId;
  effective = {...config, process: {command: '/node', args: [`${prefix}/lib/node_modules/${pkg}/dist/index.js`]}};
  const moved = (await setup.mcps()).packages.find(p => p.package === pkg);
  assert.equal(moved.uses[0].version, '1.2.45');
  assert.equal(moved.uses[0].canMove, false);
  assert.equal(moved.uses[0].mcpId, originalId);
});

test('explicitly moving a checkout to Counterpart’s updated copy preserves the checkout and printer settings', async t => {
  const dir = `${HOME}/mcp-3D-printer-server`, pkg = 'mcp-3d-printer-server';
  const profile = {backend: pkg, process: {command: '/node', args: [`${dir}/dist/index.js`], cwd: dir, env: {PRINTER_HOST: '192.0.2.1'}}};
  const f = await updater(t, {profiles: [{id: 'p1s', config: profile}], latest: '1.2.45', files: {
    [`${dir}/package.json`]: pkgJson('1.2.25', pkg), [`${dir}/dist/index.js`]: '', [`${dir}/.git/HEAD`]: 'afcf378',
  }});
  assert.equal(await f.overrides.get('p1s'), undefined);
  assert.deepEqual(f.commands, [], 'reading the install never switches or updates it');
  await f.updates.update(f.mcpId, {fresh: true});
  await f.done();
  assert.equal(f.events.at(-1).type, 'mcp.update.done');
  assert.ok(f.commands.every(command => !command.includes(`(in ${dir})`) && !command.includes('git ')), 'no checkout command');
  assert.ok(f.moves.every(move => move.slice(1).every(path => !path.startsWith(dir))), 'no checkout file moves');
  const effective = f.updates.effective('p1s', profile);
  assert.deepEqual(effective.process.args, [`${APP}/printers/generic/lib/node_modules/${pkg}/dist/index.js`]);
  assert.equal(effective.process.cwd, dir);
  assert.equal(effective.process.env.PRINTER_HOST, '192.0.2.1');
});

test('Settings → Printers follow-up: a Move to Counterpart’s copy never falls back to the ssh forced command it replaced', async t => {
  // David's P1S, Nov 6: ssh → authorized_keys command="… printers/bambu-1.1.46 …" (1.1.65), moved to Counterpart's copy.
  const node = '/Applications/Scan to Make.app/Contents/Resources/Payload/node/bin/node';
  const stale = `${APP}/printers/bambu-1.1.46`, own = `${APP}/printers/bambu/lib/node_modules/bambu-printer-mcp`;
  const forced = `cd /Users/ada/bambu-printer-mcp && MCP_TRANSPORT=stdio TMPDIR='${APP}/printer-handoff/runtime-tmp' exec '${node}' '${stale}/lib/node_modules/bambu-printer-mcp/dist/index.js'`;
  const files = {
    [`${HOME}/.ssh/authorized_keys`]: `restrict,command="${forced.replace(/"/g, '\\"')}" ssh-ed25519 AAAAstopgap printer@mac\n`,
    [`${HOME}/.ssh/printer_ed25519.pub`]: 'ssh-ed25519 AAAAstopgap printer@mac\n',
    [`${stale}/lib/node_modules/bambu-printer-mcp/package.json`]: pkgJson('1.1.65'),
    [`${own}/package.json`]: pkgJson('1.1.69'), [`${own}/dist/index.js`]: '',
  };
  const ssh = (...extra) => bambu('/usr/bin/ssh', ['-T', '-i', `${HOME}/.ssh/printer_ed25519`, '-o', 'BatchMode=yes', ...extra, 'ada@127.0.0.1'], {cwd: '/Users/ada/bambu-printer-mcp', env: {MCP_TRANSPORT: 'stdio'}});
  let profile = ssh();
  const f = await updater(t, {profiles: [{id: 'current', get config() { return profile; }}], latest: '1.1.69', files});
  assert.equal(f.updates.install('current').install.prefix, stale);
  await f.updates.update(f.updates.mcpId('current'), {fresh: true});
  await f.done();
  assert.equal(f.events.at(-1).type, 'mcp.update.done');
  assert.deepEqual(f.updates.effective('current', profile).process.args, [`${own}/dist/index.js`]);
  // The profile changes (here an ssh option; the Mac rewrites printer-handoff.json): the Move is made again from it.
  profile = ssh('-o', 'IdentitiesOnly=yes');
  const after = f.updates.effective('current', profile);
  assert.equal(after.process.command, node);
  assert.deepEqual(after.process.args, [`${own}/dist/index.js`], 'never the forced command\'s bambu-1.1.46');
  assert.equal(after.process.cwd, '/Users/ada/bambu-printer-mcp');
  assert.equal(after.process.env.TMPDIR, `${APP}/printer-handoff/runtime-tmp`, 'started the way the forced command started it');
  assert.equal(f.updates.install('current').install.prefix, `${APP}/printers/bambu`);
  // At start (and for a printer listed later) it is saved again for the changed profile and that session runs it.
  f.restarts.length = 0;
  await f.updates.applyOverrides();
  assert.deepEqual(f.overrides.peek('current', profile).args, [`${own}/dist/index.js`]);
  assert.deepEqual(f.restarts.map(entry => [entry.id, entry.process.args[0]]), [['current', `${own}/dist/index.js`]]);
  // A changed MCP is a different package: the Move doesn't carry over to it.
  assert.equal(f.updates.effective('current', {...profile, backend: 'mcp-3d-printer-server'}).process.command, '/usr/bin/ssh');
});

test('Settings → Printers follow-up: each Move names its printer, MCP and copy, in the order the uses are listed; an older copy says so', async () => {
  const {PrinterSetup} = await import('../dist/printing/setup.js');
  const bambuDir = `${HOME}/bambu-printer-mcp`, genericDir = `${HOME}/mcp-3D-printer-server`;
  const stale = `${APP}/printers/bambu-1.1.46`, own = `${APP}/printers/bambu`;
  const env = mac({
    [`${stale}/lib/node_modules/bambu-printer-mcp/package.json`]: pkgJson('1.1.65'), [`${stale}/lib/node_modules/bambu-printer-mcp/dist/index.js`]: '',
    [`${own}/lib/node_modules/bambu-printer-mcp/package.json`]: pkgJson('1.1.69'), [`${own}/lib/node_modules/bambu-printer-mcp/dist/index.js`]: '',
    [`${genericDir}/.git/HEAD`]: 'x', [`${genericDir}/package.json`]: pkgJson('1.2.25', 'mcp-3d-printer-server'), [`${genericDir}/dist/index.js`]: '',
    [`${bambuDir}/.git/HEAD`]: 'x', [`${bambuDir}/package.json`]: pkgJson('1.1.60'), [`${bambuDir}/dist/index.js`]: '',
  });
  const run = (entry, backend = 'bambu-printer-mcp') => ({backend, process: {command: '/node', args: [entry]}});
  // Listed order: zz-current (the stale app copy), then aa-checkout. Sorting by id or mcpId must not reorder them.
  const configs = [
    {id: 'zz-current', config: run(`${stale}/lib/node_modules/bambu-printer-mcp/dist/index.js`)},
    {id: 'aa-checkout', config: run(`${bambuDir}/dist/index.js`)},
    {id: 'generic', config: run(`${genericDir}/dist/index.js`, 'mcp-3d-printer-server')},
    {id: 'moved', config: run(`${own}/lib/node_modules/bambu-printer-mcp/dist/index.js`)},
  ];
  const setup = new PrinterSetup({env, configs: () => configs, list: () => ['bambu', 'bambu-1.1.46'],
    catalog: () => ({canonical: () => 'p1s', destinations: [{id: 'p1s', name: 'Bambu Lab P1S'}]})});
  const {packages} = await setup.mcps();
  const card = packages.find(p => p.package === 'bambu-printer-mcp'), generic = packages.find(p => p.package === 'mcp-3d-printer-server');
  assert.deepEqual(card.uses.map(use => use.words), [
    'Bambu Lab P1S uses Counterpart’s older copy at ~/Library/Application Support/Scan to Make/printers/bambu-1.1.46 (1.1.65), older than Counterpart’s copy (1.1.69).',
    'Bambu Lab P1S uses your copy at ~/bambu-printer-mcp (1.1.60), older than Counterpart’s copy (1.1.69). Runs from a folder you manage, so Counterpart doesn\'t update it by itself.',
    'Bambu Lab P1S uses Counterpart’s copy (1.1.69).',
  ]);
  assert.deepEqual(card.uses.map(use => use.managed), [false, false, true]);
  assert.deepEqual(card.moves.map(move => move.mcpId), [card.uses[0].mcpId, card.uses[1].mcpId], 'screen order, not id order');
  assert.deepEqual(card.moves.map(move => move.title), [
    'Move Bambu Lab P1S (bambu-printer-mcp, Counterpart’s older copy at ~/Library/Application Support/Scan to Make/printers/bambu-1.1.46) to Counterpart’s updated copy',
    'Move Bambu Lab P1S (bambu-printer-mcp, your copy at ~/bambu-printer-mcp) to Counterpart’s updated copy',
  ]);
  // The other MCP's profile for the same printer reads differently from both.
  assert.deepEqual(generic.moves.map(move => move.title), ['Move Bambu Lab P1S (mcp-3D-printer-server, your copy at ~/mcp-3D-printer-server) to Counterpart’s updated copy']);
  assert.equal(new Set([...card.moves, ...generic.moves].map(move => move.title)).size, 3);
});

/** David's P1S before its Moves (Nov 6): one profile on each MCP, both on an older copy. Shared with every client's tests. */
async function twoProfileMoves() {
  const {PrinterSetup} = await import('../dist/printing/setup.js');
  const stale = `${APP}/printers/bambu-1.1.46`, own = `${APP}/printers/bambu`, generic = `${APP}/printers/generic`, dir = `${HOME}/mcp-3D-printer-server`;
  const env = mac({
    [`${stale}/lib/node_modules/bambu-printer-mcp/package.json`]: pkgJson('1.1.65'), [`${stale}/lib/node_modules/bambu-printer-mcp/dist/index.js`]: '',
    [`${own}/lib/node_modules/bambu-printer-mcp/package.json`]: pkgJson('1.1.69'), [`${own}/lib/node_modules/bambu-printer-mcp/dist/index.js`]: '',
    [`${generic}/lib/node_modules/mcp-3d-printer-server/package.json`]: pkgJson('1.2.50', 'mcp-3d-printer-server'), [`${generic}/lib/node_modules/mcp-3d-printer-server/dist/index.js`]: '',
    [`${dir}/.git/HEAD`]: 'x', [`${dir}/package.json`]: pkgJson('1.2.25', 'mcp-3d-printer-server'), [`${dir}/dist/index.js`]: '',
  });
  const configs = [
    {id: 'current', config: {backend: 'bambu-printer-mcp', process: {command: '/node', args: [`${stale}/lib/node_modules/bambu-printer-mcp/dist/index.js`]}}},
    {id: 'counterpart-a07c6f7d-5399-4d71-94e4-07824c4d1b82', config: {backend: 'mcp-3d-printer-server', process: {command: '/node', args: [`${dir}/dist/index.js`]}}},
  ];
  const setup = new PrinterSetup({env, configs: () => configs, list: () => ['bambu', 'bambu-1.1.46', 'generic'], latestVersion: pkg => pkg === 'bambu-printer-mcp' ? '1.1.69' : '1.2.50',
    catalog: () => ({canonical: () => 'current', destinations: [{id: 'current', name: 'Bambu Lab P1S'}]})});
  return (await setup.mcps()).packages;
}

test('Settings → Printers follow-up: the shared two-profile fixture is what the companion lists', async () => {
  const {readFile, writeFile} = await import('node:fs/promises');
  const path = new URL('../../../packages/contracts/fixtures/mcp-printer-moves.json', import.meta.url);
  // WRITE_FIXTURES=1 writes it again after a deliberate change.
  if (process.env.WRITE_FIXTURES === '1') await writeFile(path, JSON.stringify({packages: await twoProfileMoves()}, null, 2) + '\n');
  assert.deepEqual(await twoProfileMoves(), JSON.parse(await readFile(path, 'utf8')).packages);
});

/**
 * #775 (David, Nov 12: "messy af looking, double entries, confusing wording"): Settings → Printer software's row data.
 * One P1S with two profiles, both on Counterpart's copy; mcp-3D used by nothing. `latest` per package; `own` puts the
 * P1S's second profile on a checkout of its own. Shared with every client's tests as `mcp-printer-software-*.json`.
 */
async function printerSoftware({latest = {'bambu-printer-mcp': '1.1.94', 'mcp-3d-printer-server': '1.2.76'}, own = false, ownOnly = false, noAppCopy = false, catalogName = 'P1S', nameOf} = {}) {
  const {PrinterSetup} = await import('../dist/printing/setup.js');
  const bambuOwn = `${APP}/printers/bambu`, generic = `${APP}/printers/generic`, dir = `${HOME}/bambu-printer-mcp`;
  const env = mac({
    ...(noAppCopy ? {} : {[`${bambuOwn}/lib/node_modules/bambu-printer-mcp/package.json`]: pkgJson('1.1.94'), [`${bambuOwn}/lib/node_modules/bambu-printer-mcp/dist/index.js`]: ''}),
    [`${generic}/lib/node_modules/mcp-3d-printer-server/package.json`]: pkgJson('1.2.76', 'mcp-3d-printer-server'), [`${generic}/lib/node_modules/mcp-3d-printer-server/dist/index.js`]: '',
    ...(own || ownOnly || noAppCopy ? {[`${dir}/.git/HEAD`]: 'x', [`${dir}/package.json`]: pkgJson('1.1.80'), [`${dir}/dist/index.js`]: ''} : {}),
  });
  const managed = {backend: 'bambu-printer-mcp', process: {command: '/node', args: [`${bambuOwn}/lib/node_modules/bambu-printer-mcp/dist/index.js`]}};
  const checkout = {backend: 'bambu-printer-mcp', process: {command: '/node', args: [`${dir}/dist/index.js`]}};
  const configs = ownOnly || noAppCopy ? [{id: 'counterpart-p1s-lan', config: checkout}] : [
    {id: 'current', config: managed},
    {id: 'counterpart-p1s-lan', config: own ? {backend: 'bambu-printer-mcp', process: {command: '/node', args: [`${dir}/dist/index.js`]}} : {...managed, process: {...managed.process, env: {BAMBU_MODE: 'lan'}}}},
  ];
  const setup = new PrinterSetup({env, configs: () => configs, list: () => noAppCopy ? ['generic'] : ['bambu', 'generic'], latestVersion: pkg => latest[pkg],
    catalog: () => ({canonical: () => 'p1s', destinations: [{id: 'p1s', name: catalogName}]}), ...(nameOf ? {nameOf} : {})});
  return (await setup.mcps()).packages;
}

test('#775 + #766: "Used by" and the own-copy line name a printer as the printer list does, so an unnamed P1S reads as its MCP names it', async () => {
  // David's P1S has no name of his own: the catalog calls it "Your printer", and the printer list shows the MCP's
  // display name instead (#766). Printer software must say the same, not "Used by Your printer".
  const nameOf = id => id === 'p1s' || id === 'current' || id === 'counterpart-p1s-lan' ? 'Bambu Lab P1S' : undefined;
  const [bambu] = await printerSoftware({own: true, catalogName: 'Your printer', nameOf});
  assert.deepEqual(bambu.usedBy, ['Bambu Lab P1S']);
  assert.equal(bambu.moves[0].words, 'Bambu Lab P1S also runs your own copy (1.1.80)');
  assert.ok(bambu.uses.every(use => use.printer === 'Bambu Lab P1S' && use.words.startsWith('Bambu Lab P1S uses ')), 'older clients\' lines too');
  // Without the printer list (an older wiring, a test), the catalog's name is used as before.
  const [plain] = await printerSoftware({catalogName: 'Your printer'});
  assert.deepEqual(plain.usedBy, ['Your printer']);
});

test('#834 placeholder: a Mac with no printer added never says Counterpart\'s copy is "Used by current"; a real printer on `current` still is', async () => {
  // Clean-Mac run, Nov 15: Printer software read "Used by current" on a fresh Mac. `current` there is only the host's
  // built-in placeholder (the catalog's `placeholder`), which the printer list never lists, so it uses nothing.
  const {PrinterSetup} = await import('../dist/printing/setup.js');
  const own = `${APP}/printers/bambu`;
  const env = mac({[`${own}/lib/node_modules/bambu-printer-mcp/package.json`]: pkgJson('1.1.95'), [`${own}/lib/node_modules/bambu-printer-mcp/dist/index.js`]: ''});
  const configs = [{id: 'current', config: {backend: 'bambu-printer-mcp', process: {command: '/node', args: [`${own}/lib/node_modules/bambu-printer-mcp/dist/index.js`]}}}];
  const software = async catalog => (await new PrinterSetup({env, configs: () => configs, list: () => ['bambu'], latestVersion: () => '1.1.95', catalog: () => catalog}).mcps()).packages;
  const [fresh] = await software({canonical: id => id, destinations: [], placeholder: true});
  assert.deepEqual(fresh.usedBy, [], 'no printer uses it yet');
  assert.deepEqual(fresh.uses, [], 'no "current uses Counterpart’s copy" line');
  assert.deepEqual(fresh.moves, []);
  assert.equal(fresh.installed, true, 'the copy itself is still listed as installed');
  assert.ok(!JSON.stringify(fresh).includes('current'), 'the placeholder\'s id appears nowhere');
  // David's Mac: `current` is his real P1S (migrated, not the placeholder): it is listed by its name, as before.
  const [real] = await software({canonical: id => id, destinations: [{id: 'current', name: 'Bambu Lab P1S'}], placeholder: false});
  assert.deepEqual(real.usedBy, ['Bambu Lab P1S']);
  assert.ok(real.uses[0].words.startsWith('Bambu Lab P1S uses '));
});

test('#775: two profiles of one printer give one "Used by" name; nothing newer is up to date with no update; no other copy', async () => {
  const [bambu, generic] = await printerSoftware();
  assert.deepEqual(bambu.usedBy, ['P1S'], 'one P1S, not one per profile');
  assert.equal(bambu.uses.length, 2, 'both profiles are still listed for older clients');
  assert.equal(bambu.upToDate, true);
  assert.equal(bambu.available, undefined, 'nothing newer: no Update');
  assert.deepEqual(bambu.moves, []);
  assert.deepEqual(generic.usedBy, [], 'no printer uses mcp-3D-printer-server');
  assert.equal(generic.upToDate, true);
});

test('#775: a newer published version is "available"; a package npm has never answered for says neither available nor up to date', async () => {
  const [bambu, generic] = await printerSoftware({latest: {'bambu-printer-mcp': '1.1.95'}});
  assert.equal(bambu.available, '1.1.95');
  assert.equal(bambu.upToDate, undefined);
  assert.equal(generic.available, undefined, 'npm didn\'t answer for it: no Update');
  assert.equal(generic.upToDate, undefined, 'and no claim that it is up to date');
  assert.equal(generic.canCheck, true);
  assert.equal(bambu.canCheck, undefined);
});

test('#775: a printer with one profile on Counterpart\'s copy and one on its own: "Used by P1S" and "P1S also runs your own copy", a reason, and the Move', async () => {
  const [bambu] = await printerSoftware({own: true});
  assert.deepEqual(bambu.usedBy, ['P1S'], 'the profile on Counterpart\'s copy');
  assert.equal(bambu.moves.length, 1);
  const [move] = bambu.moves;
  assert.equal(move.mcpId, bambu.uses[1].mcpId);
  assert.deepEqual(move.printers, ['P1S']);
  assert.equal(move.words, 'P1S also runs your own copy (1.1.80)');
  assert.equal(move.reason, 'Runs from a folder you manage, so Counterpart doesn\'t update it by itself.', 'Q9: why it isn\'t kept current');
  assert.ok(move.title.startsWith('Move P1S'), 'the title stays for clients that predate #775');
});

test('#775 review: a printer whose only profile runs its own copy is not "Used by" Counterpart\'s copy', async () => {
  const [bambu] = await printerSoftware({ownOnly: true});
  assert.deepEqual(bambu.usedBy, [], '"No printer uses it yet" beside Counterpart\'s version');
  assert.deepEqual(bambu.moves.map(move => move.words), ['P1S runs your own copy (1.1.80)']);
});

test('#775 review (#320): an install with only a hand-built copy still offers Update when a newer version is published', async () => {
  const [bambu] = await printerSoftware({noAppCopy: true, latest: {'bambu-printer-mcp': '1.1.95'}});
  assert.equal(bambu.appCopy, undefined, 'no copy of Counterpart\'s own');
  assert.equal(bambu.version, '1.1.80');
  assert.equal(bambu.available, '1.1.95', 'Update installs Counterpart\'s own copy (appMcpId)');
  assert.equal(bambu.upToDate, undefined);
});

test('#775: the shared printer-software fixtures are what the companion lists', async () => {
  const {readFile, writeFile} = await import('node:fs/promises');
  const cases = {
    'mcp-printer-software-current.json': () => printerSoftware(),
    'mcp-printer-software-offline.json': () => printerSoftware({latest: {'mcp-3d-printer-server': '1.2.76'}}),
    'mcp-printer-software-update.json': () => printerSoftware({latest: {'bambu-printer-mcp': '1.1.95', 'mcp-3d-printer-server': '1.2.76'}}),
    'mcp-printer-software-own-copy.json': () => printerSoftware({own: true}),
  };
  for (const [name, make] of Object.entries(cases)) {
    const path = new URL(`../../../packages/contracts/fixtures/${name}`, import.meta.url);
    if (process.env.WRITE_FIXTURES === '1') await writeFile(path, JSON.stringify({packages: await make()}, null, 2) + '\n');
    assert.deepEqual(await make(), JSON.parse(await readFile(path, 'utf8')).packages, name);
  }
});

test('checking again after npm was offline retries the lookup without installing anything (#778)', async t => {
  const {PrinterSetup} = await import('../dist/printing/setup.js');
  const requests = [];
  let online = false;
  const updates = new McpUpdater({destinations: () => [], env: mac({'/opt/homebrew/bin/npm': ''}),
    overrides: new McpOverrides(join(tempDirSync('mcp-overrides-file-'), 'o.json')),
    session: () => undefined, busy: async () => false, runningVersion: () => undefined, node: '/n', path: '/nowhere',
    run: async (_command, args) => {
      requests.push(args);
      return online ? {code: 0, output: '1.1.70\n'} : {code: 1, output: 'offline'};
    }});
  const setup = new PrinterSetup({env: mac(), configs: () => [], list: () => [],
    latestVersion: (pkg, options) => updates.latestVersionSettled(pkg, options)});
  const first = (await setup.mcps()).packages;
  assert.ok(first.every(p => !p.latestVersion && !p.upToDate && !p.available));
  online = true;
  await setup.mcps();
  assert.equal(requests.length, first.length, 'passive refreshes keep the cooldown');
  const second = (await setup.mcps({retry:true})).packages;
  assert.ok(second.every(p => p.latestVersion === '1.1.70'));
  await setup.mcps({retry:true});
  assert.deepEqual(requests, first.concat(first).map(p => ['view', p.package, 'version']));
});

test('Settings → Printers follow-up: opening Settings waits briefly for the npm check it starts, so a new version shows on this visit', async t => {
  const {PrinterSetup} = await import('../dist/printing/setup.js');
  let answer = '1.1.68', delay = 20;
  const updates = new McpUpdater({destinations: () => [], env: mac({'/opt/homebrew/bin/npm': ''}), overrides: new McpOverrides(join(tempDirSync('mcp-overrides-file-'), 'o.json')),
    session: () => undefined, busy: async () => false, runningVersion: () => undefined, node: '/n', path: '/nowhere',
    run: async (_command, args) => { await new Promise(resolve => setTimeout(resolve, delay)); return {code: 0, output: `${answer}\n`}; }});
  const setup = new PrinterSetup({env: mac(), configs: () => [], list: () => [], latestVersion: (pkg, options) => updates.latestVersionSettled(pkg, options)});
  const first = (await setup.mcps()).packages.find(p => p.package === 'bambu-printer-mcp');
  assert.equal(first.latestVersion, '1.1.68', 'the first visit already shows what npm said');
  // A slow npm doesn't hold Settings past the wait: the last answer shows, and the check keeps going.
  answer = '1.1.69'; delay = 200;
  const started = Date.now();
  assert.equal(await updates.latestVersionSettled('bambu-printer-mcp', {view: true, waitMs: 1}), '1.1.68');
  assert.equal(await updates.latestVersionSettled('bambu-printer-mcp', {view: true, waitMs: 30}), '1.1.68', 'a check already running is not asked twice');
  assert.ok(Date.now() - started < 150);
  await updates.checkLatest('bambu-printer-mcp');
  assert.equal(updates.latestVersion('bambu-printer-mcp'), '1.1.69');
});

test('updating the app copy finds overridden users and waits for their print before restarting them', async t => {
  const dir = `${HOME}/src/bambu`, entry = `${APP}/printers/bambu/lib/node_modules/bambu-printer-mcp/dist/index.js`;
  const profile = bambu('/node', [`${dir}/dist/index.js`]);
  let printing = true;
  const f = await updater(t, {profiles: [{id: 'p1s', config: profile}], busy: () => printing, files: {
    [`${dir}/package.json`]: pkgJson('1.1.46'), [`${dir}/.git/HEAD`]: 'ref', [`${dir}/dist/index.js`]: '',
    [entry]: '', [entry.replace('dist/index.js', 'package.json')]: pkgJson('1.1.47'),
  }});
  await f.overrides.set('p1s', {command: '/node', args: [entry]}, profile);
  const {appMcpId} = await import('../dist/printing/mcp-install.js');
  const id = appMcpId('bambu-printer-mcp', mac());
  assert.equal((await f.updates.update(id)).state, 'waiting');
  assert.equal(f.moves.length, 0);
  printing = false;
  await f.done();
  assert.equal(f.events.at(-1).type, 'mcp.update.done');
  assert.deepEqual(f.restarts.map(item => item.id), ['p1s']);
});

test('the updater addresses hidden catalog profiles and reserves their selected printer too', async t => {
  const {loadPrinterCatalog} = await import('../dist/objects/printers.js');
  const {mkdir, writeFile} = await import('node:fs/promises');
  const home = await tempDir('hidden-update-');
  t.after(() => rm(home, {recursive: true, force: true}));
  const dir = join(home, 'mcp-3D-printer-server'), pkg = 'mcp-3d-printer-server';
  await mkdir(dir);
  const settings = 'PRINTER_HOST=192.0.2.1\nBAMBU_SERIAL=01P00A123456789\nBAMBU_MODEL=p1s\n';
  await writeFile(join(home, '.env'), settings);
  await writeFile(join(dir, '.env'), settings + 'PRINTER_TYPE=bambu\n');
  const profile = {backend: pkg, process: {command: '/node', args: [`${dir}/dist/index.js`], cwd: dir}};
  const configPath = join(home, 'mcp.json');
  await writeFile(configPath, JSON.stringify({mcpServers: {generic: profile.process}}));
  const catalog = await loadPrinterCatalog(bambu('/node', [], {cwd: home}), {homeDirectory: home, sourcePaths: [configPath]});
  const hidden = catalog.entries().find(entry => entry.backend === pkg);
  assert.ok(hidden);
  assert.notEqual(catalog.canonical(hidden.id), hidden.id, 'the second MCP profile is hidden behind the selected one');
  const gate = new PrintGate(), selected = catalog.canonical(hidden.id), release = gate.hold(selected);
  const f = await updater(t, {catalog: () => catalog, gate, profiles: catalog.destinations.map(item => ({id: item.id, config: catalog.resolve(item.id)})), files: {
    [`${dir}/package.json`]: pkgJson('1.2.25', pkg), [`${dir}/.git/HEAD`]: 'ref', [`${dir}/dist/index.js`]: '',
  }, latest: '1.2.45'});
  const id = f.updates.mcpId(hidden.id);
  assert.ok(id, 'the same catalog wiring used in production exposes the hidden profile to Update');
  assert.equal((await f.updates.update(id, {fresh: true})).state, 'waiting');
  assert.equal(f.moves.length, 0);
  release();
  await f.done();
  assert.equal(f.events.at(-1).type, 'mcp.update.done');
  assert.ok(await f.overrides.get(hidden.id));
  assert.deepEqual(f.restarts.map(item => item.id), [hidden.id]);
  assert.equal(gate.updating(selected), false);
});


test('paired update and move require settings scope and retain the desktop print exclusion', async t => {
  const {RemoteAuthStore} = await import('../dist/remote-auth.js');
  const {startCompanionServer} = await import('../dist/server.js');
  const {request} = await import('node:http');
  const {readFile} = await import('node:fs/promises');
  const forwarded = JSON.parse(await readFile(new URL('./fixtures/tailscale-serve-v1.94.2.json', import.meta.url), 'utf8')).expected;
  for (const fresh of [false, true]) {
    const dir = fresh ? `${HOME}/src/bambu-printer-mcp` : `${APP}/printers/bambu/lib/node_modules/bambu-printer-mcp`;
    const gate = new PrintGate(), release = gate.hold('p1s');
    t.after(release);
    const f = await updater(t, {gate, profile: bambu('node', [dir + '/dist/index.js']), files: {
      [dir + '/package.json']: pkgJson('1.1.46'), [dir + '/dist/index.js']: '',
      ...(fresh ? {[dir + '/.git/HEAD']: 'ref'} : {}),
    }});
    const root = await tempDir('paired-mcp-auth-');
    t.after(() => rm(root, {recursive: true, force: true}));
    const auth = await RemoteAuthStore.create(join(root, 'auth'), {host: 'companion.example-tail.ts.net', allowedLogins: ['alice@example.test']});
    const phone = async scopes => {
      const {code} = await auth.createPairing('alice@example.test', scopes);
      return auth.exchange('alice@example.test', {code, deviceName: 'Test phone'});
    };
    const server = await startCompanionServer({port: 0, remoteAuth: auth, mcpUpdates: f.updates});
    t.after(() => server.close());
    const post = credential => new Promise((resolve, reject) => {
      const req = request(server.url + `/v1/printers/mcp/${f.mcpId}/update`, {method: 'POST', headers: {
        ...forwarded, authorization: `Bearer ${credential.token}`, 'x-scan-device': credential.deviceId, 'content-type': 'application/json',
      }}, response => {
        const chunks = []; response.on('data', chunk => chunks.push(chunk));
        response.on('end', () => resolve({status: response.statusCode, body: JSON.parse(Buffer.concat(chunks).toString())}));
      }); req.on('error', reject); req.end(JSON.stringify({fresh}));
    });
    for (const scopes of [['projects:read'], ['printer-handoff:use']]) {
      assert.equal((await post(await phone(scopes))).status, 403, `${scopes} cannot ${fresh ? 'move' : 'update'}`);
    }
    assert.deepEqual(f.commands, [], 'refused requests cannot even start a registry check');
    const allowed = await post(await phone(['projects:write']));
    assert.equal(allowed.status, 200);
    assert.equal(allowed.body.update.state, 'waiting');
    assert.equal(f.commands.some(command => command.includes(' install ') || command.includes(' pull ')), false);
    assert.deepEqual(f.restarts, [], 'no process restarts while a desktop print owns the guard');
    release(); await f.done();
    assert.equal(f.events.at(-1).type, 'mcp.update.done');
    assert.ok(f.restarts.length > 0);
    if (fresh) assert.equal(f.commands.some(command => command.startsWith('git ')), false, 'moving never edits the checkout');
  }
});

/**
 * A Mac whose files really move, and a companion that can be started again over them: `boot()` is one companion
 * process (its own updater and memory) on the shared disk, journal, overrides and event log. A step named in `hang`
 * never returns, and `kill()` then stops that companion touching anything (its own timers may still fire in the test
 * process): together, what a companion killed at that step looks like to the next one.
 */
async function restartable(t, {profile, npx = false, latest = '1.1.50', busy = () => false, inFlightWaitMs, startedDelayMs = 0} = {}) {
  const root = await tempDir('mcp-update-journal-');
  // A killed companion that was waiting for an MCP to restart still has its start timer in this process; when it
  // fires, that companion records its failed update. The folder goes only after that, so nothing is written into it later.
  let lingersUntil = 0;
  t.after(async () => {
    await new Promise(resolve => setTimeout(resolve, Math.max(0, lingersUntil - Date.now())));
    await rm(root, {recursive: true, force: true});
  });
  const node = '/Applications/Scan to Make.app/Contents/Resources/Payload/node/bin/node';
  const prefix = `${APP}/printers/bambu-1.1.46`, live = `${prefix}/lib/node_modules/bambu-printer-mcp`;
  const files = {'/opt/homebrew/bin/npm': '', '/opt/homebrew/lib/node_modules/npm/bin/npm-cli.js': '',
    [`${live}/package.json`]: pkgJson('1.1.46'), [`${live}/dist/index.js`]: ''};
  const env = mac(files, {'/opt/homebrew/bin/npm': '/opt/homebrew/lib/node_modules/npm/bin/npm-cli.js'});
  const readFile = env.readFile;
  env.readFile = path => /\.counterpart-update-[0-9a-f-]+\/lib\/node_modules\/[^/]+\/package\.json$/.test(path) ? pkgJson(latest) : readFile(path);
  const under = path => Object.keys(files).filter(file => file === path || file.startsWith(path + '/'));
  const events = [], never = new Promise(() => undefined);
  const config = profile ?? (npx ? bambu('/usr/local/bin/npx', ['-y', 'bambu-printer-mcp@1.1.46']) : bambu(node, [`${live}/dist/index.js`]));
  const boot = ({hang = {}, failRename, verify} = {}) => {
    const moves = [];
    // `parked`: this companion has reached the step `hang` stops it at. Kill it only then: a killed companion here is
    // still running in this process, and its journal writes (unlike its file moves, overrides and events) aren't stopped,
    // so killing it earlier lets it write a journal after the next start has recovered (the Nov 10 flake).
    let dead = false, parked = false;
    if (hang.restart) lingersUntil = Date.now() + 5000; // two start waits: the new copy, then the one put back
    const saved = new McpOverrides(join(root, 'overrides.json'));
    const overrides = new Proxy(saved, {get: (target, key) => key === 'set' ? (...args) => dead ? Promise.resolve() : target.set(...args)
      : typeof target[key] === 'function' ? target[key].bind(target) : target[key]});
    const updates = new McpUpdater({
      journal: join(root, 'journal'), env, overrides, node, path: '/usr/bin:/bin', waitPollMs: 20, inFlightWaitMs, startTimeoutMs: 2000, ...(verify ? {verify} : {}),
      fs: {
        rename: async (from, to) => {
          if (dead) return;
          if (hang.rename?.(from, to)) await never;
          if (failRename?.(from, to)) throw new Error('EXDEV');
          moves.push(['rename', from, to]);
          const moved = under(from);
          // npm's staged copy isn't in the fake disk until it is moved into place.
          if (!moved.length && from.includes('.counterpart-update-')) { files[`${to}/package.json`] = pkgJson(latest); files[`${to}/dist/index.js`] = ''; }
          for (const file of moved) { files[to + file.slice(from.length)] = files[file]; delete files[file]; }
        },
        rm: async path => { if (dead) return; if (hang.rm?.(path)) await never; moves.push(['rm', path]); for (const file of under(path)) delete files[file]; },
        mkdir: async () => undefined,
      },
      destinations: () => [{id: 'p1s', config}],
      session: () => ({restart: async () => { if (hang.restart) { parked = true; await never; } }, connect: async () => ({server: {name: 'bambu-printer-mcp', version: latest}, tools: []})}),
      busy: async id => busy(id), runningVersion: () => '1.1.46',
      // `startedDelayMs`: a companion slow between admitting an update and starting it (its `started` event is the first step).
      emit: async event => { if (event.type === 'mcp.update.started' && startedDelayMs) await new Promise(resolve => setTimeout(resolve, startedDelayMs)); if (!dead) events.push(event); },
      run: async (command, args) => {
        if (args.includes('view')) return {code: 0, output: `${latest}\n`};
        if (args.includes('install') && hang.install) { parked = true; await never; }
        return {code: 0, output: ''};
      },
    });
    return {updates, overrides, moves, parked: () => parked, kill: () => { dead = true; }};
  };
  const journals = async () => (await readdir(join(root, 'journal')).catch(() => [])).filter(name => name.endsWith('.json'));
  const version = () => files[`${live}/package.json`] && JSON.parse(files[`${live}/package.json`]).version;
  const staging = () => Object.keys(files).filter(file => file.includes('.counterpart-update-'));
  return {boot, events, files, live, journals, version, staging, journalDir: join(root, 'journal')};
}

test('a companion restarted between the two moves of an update puts the previous copy back and tells every client', async t => {
  const f = await restartable(t);
  const first = f.boot({hang: {rename: (from, to) => to === f.live}});
  const mcpId = first.updates.mcpId('p1s');
  assert.equal((await first.updates.update(mcpId)).state, 'started');
  // The previous copy has been set aside and the new one never arrived: there is no live MCP.
  await until(() => first.moves.some(move => move[0] === 'rename' && move[1] === f.live));
  assert.equal(f.version(), undefined, 'no live copy at the moment the companion dies');
  assert.equal((await f.journals()).length, 1, 'the update is written down');
  first.kill();
  const second = f.boot();
  await second.updates.applyOverrides();
  assert.equal(f.version(), '1.1.46', 'the previous copy is live again');
  assert.deepEqual(f.staging(), [], 'nothing of the staged install is left');
  assert.deepEqual(await f.journals(), []);
  const failed = f.events.filter(event => event.type === 'mcp.update.failed');
  assert.equal(failed.length, 1);
  assert.deepEqual([failed[0].data.mcpId, failed[0].data.fromVersion, failed[0].data.toVersion], [mcpId, '1.1.46', '1.1.50']);
  assert.match(failed[0].data.log, /restarted while it was updating bambu-printer-mcp, so it put the previous version back\. Try Update again\./);
  assert.equal(failed[0].reason, undefined);
  // Starting once more finds nothing to do and says nothing.
  await f.boot().updates.applyOverrides();
  assert.equal(f.events.filter(event => event.type === 'mcp.update.failed').length, 1);
});

test('a restart at any other point of an update leaves the previous version in use and ends the update with a sentence', async t => {
  for (const [point, hang, sentence, startedDelayMs] of [
    ['during npm install', {install: true}, /before anything changed\. The previous version is still in use/, 0],
    // The Nov 10 flake, every time: a companion slow to start the install it admitted is still killed only once it is there.
    ['during npm install, started slowly', {install: true}, /before anything changed\. The previous version is still in use/, 30],
    // The new copy is live but never proved it starts: the previous one comes back, as a failed start does.
    ['while the MCP restarts on the new copy', {restart: true}, /so it put the previous version back/, 0],
  ]) {
    const f = await restartable(t, {startedDelayMs});
    const first = f.boot({hang});
    await first.updates.update(first.updates.mcpId('p1s'));
    await until(async () => first.parked() && (await f.journals()).length === 1);
    first.kill();
    await f.boot().updates.applyOverrides();
    // Longer than the slow start above: what is checked is what stays, not a moment before a late write.
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(f.version(), '1.1.46', point);
    assert.deepEqual(f.staging(), [], point);
    assert.deepEqual(await f.journals(), [], point);
    assert.match(f.events.findLast(event => event.type === 'mcp.update.failed').data.log, sentence, point);
  }
});

test('a restart while an update waits for Counterpart\'s own work ends that wait for every client', async t => {
  const f = await restartable(t, {busy: () => true, inFlightWaitMs: 60_000});
  const first = f.boot();
  assert.equal((await first.updates.update(first.updates.mcpId('p1s'))).state, 'waiting');
  assert.equal((await f.journals()).length, 1);
  first.kill();
  await f.boot().updates.applyOverrides();
  assert.deepEqual(f.events.map(event => event.type), ['mcp.update.waiting', 'mcp.update.failed']);
  assert.match(f.events[1].data.log, /before anything changed/);
  assert.equal(f.version(), '1.1.46');
});

test('a restart after an npx profile was repointed puts its saved override back', async t => {
  const f = await restartable(t, {npx: true});
  const first = f.boot({hang: {restart: true}});
  await first.overrides.load();
  await first.updates.update(first.updates.mcpId('p1s'));
  await until(() => first.overrides.saved('p1s')?.args.includes('bambu-printer-mcp@1.1.50'));
  first.kill();
  const second = f.boot();
  await second.updates.applyOverrides();
  assert.equal(second.overrides.saved('p1s'), undefined, 'the profile runs what it ran before the update');
  assert.deepEqual(await f.journals(), []);
  assert.match(f.events.findLast(event => event.type === 'mcp.update.failed').data.log, /restarted while it was updating/);
});

test('an update that ends by itself leaves no journal, and a restore that fails keeps it for the next start', async t => {
  const done = await restartable(t);
  const ok = done.boot();
  await ok.updates.update(ok.updates.mcpId('p1s'));
  await until(() => done.events.some(event => event.type === 'mcp.update.done'));
  assert.deepEqual(await done.journals(), []);
  assert.equal(done.version(), '1.1.50');

  const f = await restartable(t);
  const first = f.boot({hang: {rename: (from, to) => to === f.live}});
  await first.updates.update(first.updates.mcpId('p1s'));
  await until(() => first.moves.some(move => move[0] === 'rename' && move[1] === f.live));
  first.kill();
  // The disk refuses the move back: the journal and the kept copy stay, and the client is told where it is.
  await f.boot({failRename: () => true}).updates.applyOverrides();
  assert.equal((await f.journals()).length, 1);
  const failed = f.events.findLast(event => event.type === 'mcp.update.failed');
  assert.match(failed.data.log, /couldn't put the previous version back\. It is kept in .*\/previous: move it to/);
  assert.match(failed.reason, /previous version couldn't be put back/);
  assert.ok(f.staging().some(file => file.includes('/previous/')), 'the previous copy is still on disk');
  // The next start, on a disk that works, finishes the job.
  await f.boot().updates.applyOverrides();
  assert.equal(f.version(), '1.1.46');
  assert.deepEqual(await f.journals(), []);
});

test('Update of the app\'s own unused copy that fails after setting the copy aside puts it back', async t => {
  const f = await restartable(t);
  const prefix = `${APP}/printers/bambu`, live = `${prefix}/lib/node_modules/bambu-printer-mcp`;
  f.files[`${live}/package.json`] = pkgJson('1.1.46'); f.files[`${live}/dist/index.js`] = '';
  const c = f.boot({failRename: (from, to) => to === live && !from.endsWith('/previous')});
  const update = await c.updates.download('bambu-printer-mcp', {update: true});
  await until(() => f.events.some(event => event.type === 'mcp.update.failed' && event.data.mcpId === update.mcpId));
  assert.equal(JSON.parse(f.files[`${live}/package.json`]).version, '1.1.46', 'the copy that was there is there again');
  assert.deepEqual(await f.journals(), []);
});

test('a file in the journal folder that is not a journal never stops the companion starting, and is met only once', async t => {
  const bad = {
    'foreign.json': JSON.stringify({hello: 'world'}),
    'truncated.json': '{"version": 1, "mcpId": "global:/opt/homebrew:bambu-printer-mcp", "pkg": "bambu-printer-mcp", "phase": "chang',
    // Another build's idea of version 1: a kind this build doesn't know, and a swap with no paths.
    'unknown-kind.json': JSON.stringify({version: 1, mcpId: 'app:x', pkg: 'bambu-printer-mcp', phase: 'changing', change: {kind: 'docker', image: 'x'}, overrides: {}}),
    'no-paths.json': JSON.stringify({version: 1, mcpId: 'app:y', pkg: 'mcp-3d-printer-server', phase: 'changing', change: {kind: 'npm', hadLive: true}, overrides: {}}),
    'bad-overrides.json': JSON.stringify({version: 1, mcpId: 'app:z', pkg: 'bambu-printer-mcp', phase: 'changing', change: {kind: 'none'}, overrides: {p1s: {command: 5}}}),
    'escaping-paths.json': JSON.stringify({version: 1, mcpId: 'app:w', pkg: 'bambu-printer-mcp', phase: 'changing', change: {kind: 'npm', staging: '/Users/ada', live: '/Users/ada/Documents', kept: '/Users/ada/previous', hadLive: true}, overrides: {}}),
  };
  const f = await restartable(t);
  await mkdir(f.journalDir, {recursive: true});
  for (const [name, text] of Object.entries(bad)) await writeFile(join(f.journalDir, name), text);
  const c = f.boot();
  await c.updates.applyOverrides();
  assert.deepEqual(c.moves, [], 'nothing on the Mac is moved or removed because of a file that could not be read');
  assert.equal(f.version(), '1.1.46');
  assert.deepEqual(await f.journals(), [], 'none is read as a journal again');
  const kept = (await readdir(f.journalDir)).filter(name => name.includes('.unreadable-'));
  assert.equal(kept.length, Object.keys(bad).length, 'each is kept on disk for a person to read');
  // One that names an MCP is said once to every client; one that names nothing is only logged.
  const said = f.events.filter(event => event.type === 'mcp.update.failed');
  assert.deepEqual(said.map(event => event.data.mcpId).sort(), ['app:w', 'app:x', 'app:y', 'app:z']);
  assert.ok(said.every(event => /couldn't read, so it changed nothing/.test(event.data.log)));
  await f.boot().updates.applyOverrides();
  assert.equal(f.events.filter(event => event.type === 'mcp.update.failed').length, 4, 'the next start says nothing more');
});

test('two updates cut short at once are both undone', async t => {
  const f = await restartable(t);
  const first = f.boot({hang: {rename: (from, to) => to === f.live}});
  await first.updates.update(first.updates.mcpId('p1s'));
  await until(() => first.moves.some(move => move[0] === 'rename' && move[1] === f.live));
  first.kill();
  // A second install's journal beside it: admitted, nothing changed.
  await writeFile(join(f.journalDir, '0000.json'), JSON.stringify({version: 1, mcpId: 'app:other', pkg: 'mcp-3d-printer-server', phase: 'admitted', toVersion: '1.2.60'}));
  await f.boot().updates.applyOverrides();
  assert.equal(f.version(), '1.1.46');
  assert.deepEqual(await f.journals(), []);
  const failed = f.events.filter(event => event.type === 'mcp.update.failed');
  assert.deepEqual(failed.map(event => event.package).sort(), ['bambu-printer-mcp', 'mcp-3d-printer-server']);
});

test('a companion killed during recovery itself finishes the recovery at the next start', async t => {
  const f = await restartable(t);
  const first = f.boot({hang: {rename: (from, to) => to === f.live}});
  await first.updates.update(first.updates.mcpId('p1s'));
  await until(() => first.moves.some(move => move[0] === 'rename' && move[1] === f.live));
  first.kill();
  // The second companion dies while moving the previous copy back.
  const second = f.boot({hang: {rename: (from, to) => to === f.live}});
  void second.updates.applyOverrides();
  await new Promise(resolve => setTimeout(resolve, 30));
  second.kill();
  assert.equal(f.version(), undefined, 'still no live copy');
  assert.equal((await f.journals()).length, 1, 'and still written down');
  await f.boot().updates.applyOverrides();
  assert.equal(f.version(), '1.1.46');
  assert.deepEqual(await f.journals(), []);
});

test('a finished update is never undone at the next start, even when its journal could not be removed', async t => {
  // Killed after the update said it was done, while removing the previous copy: the journal on disk says ended.
  const f = await restartable(t);
  const first = f.boot({hang: {rm: path => path.includes('.counterpart-update-')}});
  await first.updates.update(first.updates.mcpId('p1s'));
  await until(async () => (await f.journals()).length === 1 && JSON.parse(await readFile(join(f.journalDir, (await f.journals())[0]), 'utf8')).phase === 'ended');
  first.kill();
  assert.equal(f.version(), '1.1.50');
  const before = f.events.length;
  await f.boot().updates.applyOverrides();
  assert.equal(f.version(), '1.1.50', 'the new copy stays');
  assert.deepEqual(f.staging(), [], 'the leftover previous copy is cleared');
  assert.deepEqual(await f.journals(), []);
  assert.equal(f.events.length, before, 'and nothing is said: the update had not failed');

  // A first download with no earlier copy, finished, whose journal was left behind: the good copy is not deleted.
  const g = await restartable(t);
  const prefix = `${APP}/printers/generic`, live = `${prefix}/lib/node_modules/mcp-3d-printer-server`;
  g.files[`${live}/package.json`] = pkgJson('1.2.60', 'mcp-3d-printer-server');
  await mkdir(g.journalDir, {recursive: true});
  await writeFile(join(g.journalDir, 'left.json'), JSON.stringify({version: 1, mcpId: 'app:generic', pkg: 'mcp-3d-printer-server', phase: 'ended', outcome: 'done'}));
  await g.boot().updates.applyOverrides();
  assert.ok(g.files[`${live}/package.json`], 'still installed');
  assert.deepEqual(await g.journals(), []);
});

test('a first copy cut short is removed and says so, never that a previous version was put back', async t => {
  const f = await restartable(t);
  const prefix = `${APP}/printers/generic`, live = `${prefix}/lib/node_modules/mcp-3d-printer-server`, staging = `${prefix}/.counterpart-update-0a0a0a0a-0000-4000-8000-000000000000`;
  f.files[`${live}/package.json`] = pkgJson('1.2.60', 'mcp-3d-printer-server');
  await mkdir(f.journalDir, {recursive: true});
  await writeFile(join(f.journalDir, 'first.json'), JSON.stringify({version: 1, mcpId: 'app:generic', pkg: 'mcp-3d-printer-server', phase: 'changing',
    change: {kind: 'npm', staging, live, kept: `${staging}/previous`, hadLive: false}, overrides: {}}));
  await f.boot().updates.applyOverrides();
  assert.equal(f.files[`${live}/package.json`], undefined);
  const log = f.events.at(-1).data.log;
  assert.match(log, /removed the new copy, which had not started yet\. There was no earlier copy/);
  assert.doesNotMatch(log, /put the previous version back/);
});

test('a checkout whose own undo fails keeps its journal, with the commit it was at, and the next start says so again', async t => {
  const dir = `${HOME}/src/bambu-printer-mcp`;
  const files = {[`${dir}/package.json`]: pkgJson('1.1.46'), [`${dir}/.git/HEAD`]: '', [`${dir}/dist/index.js`]: ''};
  let ci = 0;
  const f = await updater(t, {journal: true, profile: bambu('/opt/homebrew/bin/node', [`${dir}/dist/index.js`]), files, fail: args => args[0] === 'ci' && ++ci >= 1});
  await f.updates.update(f.mcpId);
  await f.done();
  assert.match(f.events.at(-1).data.log, /couldn't put the previous version back \(npm ci failed\)/);
  const names = (await readdir(f.journalDir)).filter(name => name.endsWith('.json'));
  assert.equal(names.length, 1, 'the half-built checkout is still written down');
  const journal = JSON.parse(await readFile(join(f.journalDir, names[0]), 'utf8'));
  assert.deepEqual(journal.change, {kind: 'checkout', dir, head: 'abc123'});
  await f.updates.recover();
  assert.match(f.events.at(-1).data.log, /may be half built \(it was at commit abc123\)\. Press Update again to finish it\./);
  assert.deepEqual((await readdir(f.journalDir)).filter(name => name.endsWith('.json')), [], 'said once more, then cleared');
  // A checkout update that fails and IS put back leaves nothing.
  const ok = await updater(t, {journal: true, profile: bambu('/opt/homebrew/bin/node', [`${dir}/dist/index.js`]), files, fail: 'pull'});
  await ok.updates.update(ok.mcpId);
  await ok.done();
  assert.deepEqual((await readdir(ok.journalDir).catch(() => [])).filter(name => name.endsWith('.json')), []);
});

// ---------------------------------------------------------------------------
// Q9: Keep printer software up to date. An automatic update is the same journaled install as Update, run to its end.

const appCopy = () => {
  const prefix = `${APP}/printers/bambu-1.1.46`, live = `${prefix}/lib/node_modules/bambu-printer-mcp`;
  const node = '/Applications/Scan to Make.app/Contents/Resources/Payload/node/bin/node';
  return {prefix, live, profile: bambu(node, [`${live}/dist/index.js`]), files: {[`${live}/package.json`]: pkgJson('1.1.46'), [`${live}/dist/index.js`]: ''}};
};

test('Q9: an automatic update installs the newer version, proves the new copy answers counterpart/1 first, and says so only afterwards', async t => {
  const copy = appCopy(), checked = [];
  let f;
  const verify = async (config, version) => { checked.push({config, version, restartsBefore: f.restarts.length}); return undefined; };
  f = await updater(t, {profile: copy.profile, files: copy.files, verify, journal: true});
  assert.deepEqual(f.updates.autoTargets(), [{mcpId: f.mcpId, pkg: 'bambu-printer-mcp', fromVersion: '1.1.46'}], 'both printers share one copy: one target');
  const outcome = await f.updates.autoUpdate(f.mcpId, '1.1.50');
  assert.deepEqual(outcome, {state: 'done', fromVersion: '1.1.46', toVersion: '1.1.50'}, 'it runs to its end before answering');
  // The same staged install and swap as Update.
  assert.ok(f.commands.some(line => / install --global --prefix .+\.counterpart-update-[0-9a-f-]+ .*bambu-printer-mcp@1\.1\.50$/.test(line)));
  assert.ok(f.moves.some(move => move[0] === 'rename' && move[2] === copy.live), 'the new copy swapped in');
  // The new copy answered counterpart/1, started on its own, before any printer was moved to it.
  assert.equal(checked.length, 1);
  assert.deepEqual(checked[0].config.process.args, [`${copy.live}/dist/index.js`]);
  assert.equal(checked[0].version, '1.1.50');
  assert.equal(checked[0].restartsBefore, 0, 'checked before the printers restart on it');
  assert.ok(f.restarts.length >= 2, 'then every printer on it restarts on the new version');
  // Told afterwards, never before: no started or waiting event, one done saying from which version to which.
  assert.deepEqual(f.events.map(event => event.type), ['mcp.update.done']);
  assert.deepEqual([f.events[0].data.fromVersion, f.events[0].data.toVersion], ['1.1.46', '1.1.50']);
  assert.equal(f.events[0].reason, 'Updated automatically from 1.1.46. Your printers use 1.1.50 now.');
  const {eventWords} = await import('../dist/events/words.js');
  const words = eventWords('mcp.update.done', f.events[0].data, {title: 'Counterpart', package: 'bambu-printer-mcp', reason: f.events[0].reason});
  assert.deepEqual([words.title, words.body], ['Updated bambu-printer-mcp to 1.1.50', 'Updated automatically from 1.1.46. Your printers use 1.1.50 now.']);
  assert.deepEqual(await readdir(f.journalDir).catch(() => []), [], 'nothing left to undo');
  // Pressing Update still says what it always said.
  assert.equal(eventWords('mcp.update.done', {mcpId: f.mcpId, toVersion: '1.1.50'}, {title: 'Counterpart', package: 'bambu-printer-mcp'}).body, 'Your printers use it now.');
});

test('Q9: a new copy that fails the counterpart/1 check is put back by itself, and the person hears once what was tried', async t => {
  const f = await restartable(t);
  const companion = f.boot({verify: async () => "didn't answer Counterpart's contract (counterpart/1)."});
  const mcpId = companion.updates.mcpId('p1s');
  const outcome = await companion.updates.autoUpdate(mcpId, '1.1.50');
  assert.equal(outcome.state, 'reverted');
  assert.match(outcome.why, /didn't answer Counterpart's contract/);
  assert.equal(f.version(), '1.1.46', 'the previous copy is live again');
  assert.deepEqual(f.staging(), [], 'the new copy is gone');
  assert.deepEqual(await f.journals(), []);
  assert.deepEqual(f.events.map(event => event.type), ['mcp.update.failed'], 'one event, afterwards');
  assert.deepEqual([f.events[0].data.fromVersion, f.events[0].data.toVersion], ['1.1.46', '1.1.50']);
  assert.match(f.events[0].reason, /^Counterpart tried 1\.1\.50 by itself and put 1\.1\.46 back: The updated bambu-printer-mcp didn't answer Counterpart's contract \(counterpart\/1\)\. It won't try 1\.1\.50 again by itself\./);
  assert.match(f.events[0].data.log, /didn't answer Counterpart's contract/, 'and why, in its log');
});

test('Q9: a new copy that fails to start is put back by itself and said', async t => {
  const f = await restartable(t);
  const companion = f.boot({verify: async () => { throw new Error('spawn ENOENT'); }});
  const outcome = await companion.updates.autoUpdate(companion.updates.mcpId('p1s'), '1.1.50');
  assert.equal(outcome.state, 'reverted');
  assert.equal(f.version(), '1.1.46');
  assert.match(f.events.at(-1).reason, /put 1\.1\.46 back: The updated bambu-printer-mcp didn't start \(spawn ENOENT\)\./);
  // A printer session that can't connect to the new copy is the same: put back.
  const copy = appCopy();
  const g = await updater(t, {profile: copy.profile, files: copy.files, connectFail: () => true, startTimeoutMs: 500, verify: async () => undefined});
  const second = await g.updates.autoUpdate(g.mcpId, '1.1.50');
  assert.equal(second.state, 'reverted');
  assert.deepEqual(g.events.map(event => event.type), ['mcp.update.failed']);
  assert.match(g.events[0].reason, /put 1\.1\.46 back: spawn ENOENT\. It won't try/);
});

test('Q9: a companion restarted in the middle of an automatic update puts the previous copy back at its next start', async t => {
  const f = await restartable(t);
  const first = f.boot({hang: {rename: (from, to) => to === f.live}, verify: async () => undefined});
  const mcpId = first.updates.mcpId('p1s');
  void first.updates.autoUpdate(mcpId, '1.1.50');
  await until(() => first.moves.some(move => move[0] === 'rename' && move[1] === f.live));
  assert.equal(f.version(), undefined, 'killed with no live copy');
  assert.equal((await f.journals()).length, 1, 'the automatic update is journaled like Update');
  first.kill();
  await f.boot().updates.applyOverrides();
  assert.equal(f.version(), '1.1.46');
  assert.deepEqual(f.staging(), []);
  assert.deepEqual(await f.journals(), []);
  assert.match(f.events.at(-1).data.log, /so it put the previous version back/);
});

test('Q9: an automatic update never waits and touches nothing while Counterpart is working; it runs once the work ends', async t => {
  const copy = appCopy(), gate = new PrintGate();
  const f = await updater(t, {profile: copy.profile, files: copy.files, gate, verify: async () => undefined, journal: true});
  const release = gate.hold('a1');
  assert.deepEqual(await f.updates.autoUpdate(f.mcpId, '1.1.50'), {state: 'busy'});
  assert.ok(!f.commands.some(line => line.includes(' install ')), 'nothing installed');
  assert.deepEqual(f.events, [], 'nothing said');
  assert.deepEqual(await readdir(f.journalDir).catch(() => []), [], 'nothing left in the journal');
  assert.equal(f.updates.busy(), false, 'and nothing held');
  release();
  assert.equal((await f.updates.autoUpdate(f.mcpId, '1.1.50')).state, 'done');
  // Already current: nothing to do.
  assert.deepEqual(await f.updates.autoUpdate(f.mcpId, '1.1.46'), {state: 'current'});
});

test('Q9: an npm install that fails before anything changed is quiet, and said once when asked to report', async t => {
  const copy = appCopy();
  const f = await updater(t, {profile: copy.profile, files: copy.files, fail: 'install', verify: async () => assert.fail('nothing to check')});
  const quiet = await f.updates.autoUpdate(f.mcpId, '1.1.50');
  assert.equal(quiet.state, 'failed');
  assert.deepEqual(f.events, [], 'quiet');
  assert.ok(!f.moves.some(move => move[0] === 'rename'), 'nothing moved');
  const told = await f.updates.autoUpdate(f.mcpId, '1.1.50', {report: true});
  assert.equal(told.state, 'failed');
  assert.deepEqual(f.events.map(event => event.type), ['mcp.update.failed']);
  assert.match(f.events[0].reason, /couldn't install 1\.1\.50 by itself after several tries, so 1\.1\.46 is still in use/);
  assert.match(f.events[0].data.log, /npm ERR! network/);
});

test('Q9: Counterpart\'s own copy is kept current wherever it runs, ssh included; a copy the person manages, one on another computer, or one it can\'t tell is never touched, and its row says why', async t => {
  const ada = 'ssh-ed25519 AAAAstopgap printer@mac\n', key = `${HOME}/.ssh/printer_ed25519`;
  const viaSsh = bambu('/usr/bin/ssh', ['-T', '-i', key, 'ada@127.0.0.1']);
  const forcedTo = command => ({[`${HOME}/.ssh/authorized_keys`]: `from="127.0.0.1",restrict,command="${command}" ${ada}`, [`${key}.pub`]: ada});
  const appCopy = `${APP}/printers/bambu-1.1.46/lib/node_modules/bambu-printer-mcp`;
  const globalCopy = '/opt/homebrew/lib/node_modules/bambu-printer-mcp';
  const checkoutDir = `${HOME}/src/bambu-printer-mcp`;
  const cases = {
    // The Nov 6 forced command on this Mac, running a copy Counterpart installed: updated in place, route unchanged.
    'Counterpart’s copy through ssh': {profile: viaSsh, files: {...forcedTo(`exec '/node' '${appCopy}/dist/index.js'`),
      [`${appCopy}/package.json`]: pkgJson('1.1.46'), [`${appCopy}/dist/index.js`]: ''}},
    // The person's global install reached through ssh: moving it would change how the printer is reached.
    'a global install through ssh': {profile: viaSsh, files: {...forcedTo(`exec '/node' '${globalCopy}/dist/index.js'`),
      [`${globalCopy}/package.json`]: pkgJson('1.1.44'), [`${globalCopy}/dist/index.js`]: ''},
      words: /Runs through ssh from an install you manage, so Counterpart doesn't update it by itself\.$/},
    'a global install on another computer': {profile: bambu('/usr/bin/ssh', ['ada@printer.local', 'bambu-printer-mcp']),
      words: /Runs on another computer \(printer\.local\), so Counterpart doesn't update it by itself\.$/},
    'a checkout on another computer': {profile: bambu('/usr/bin/ssh', ['ada@printer.local', 'cd src/bambu-printer-mcp && node dist/index.js']),
      words: /Runs on another computer \(printer\.local\), so Counterpart doesn't update it by itself\.$/},
    'a checkout on this Mac': {profile: bambu('/usr/bin/node', ['dist/index.js'], {cwd: checkoutDir}), files: {[`${checkoutDir}/package.json`]: pkgJson('1.1.40'),
      [`${checkoutDir}/.git/HEAD`]: 'ref', [`${checkoutDir}/dist/index.js`]: '', '/usr/bin/node': ''},
      words: /\(1\.1\.40\)\. Runs from a folder you manage, so Counterpart doesn't update it by itself\.$/},
    'npx inside ssh': {profile: bambu('/usr/bin/ssh', ['127.0.0.1', 'npx', '-y', 'bambu-printer-mcp@1.1.45']),
      words: /Runs through an ssh command that starts it with npx, which Counterpart can't change, so it doesn't update it by itself\.$/},
    'an install Counterpart can’t tell': {profile: bambu('/opt/tools/printer-wrapper.sh'), files: {'/opt/tools/printer-wrapper.sh': ''},
      words: /Counterpart can't tell how this was installed, so it doesn't update it by itself\.$/},
  };
  const {PrinterSetup} = await import('../dist/printing/setup.js');
  const row = async (profile, files = {}) => {
    const setup = new PrinterSetup({env: mac(files), configs: () => [{id: 'p1s', config: profile}], list: () => [],
      catalog: () => ({canonical: () => 'p1s', destinations: [{id: 'p1s', name: 'Bambu Lab P1S'}]})});
    return (await setup.mcps()).packages.find(item => item.package === 'bambu-printer-mcp').uses[0].words;
  };
  for (const [name, {profile, files = {}, words}] of Object.entries(cases)) {
    const checked = [];
    const f = await updater(t, {profile, files, verify: async config => { checked.push(config.process.args); }});
    if (!words) {
      assert.equal(f.updates.autoTargets().length, 1, name);
      assert.deepEqual(await f.updates.autoUpdate(f.mcpId, '1.1.50'), {state: 'done', fromVersion: '1.1.46', toVersion: '1.1.50'}, name);
      assert.ok(f.commands.some(line => line.includes(`--prefix ${APP}/printers/bambu-1.1.46/.counterpart-update-`)), `${name}: installed into Counterpart's copy`);
      assert.deepEqual(checked, [[`${appCopy}/dist/index.js`]], `${name}: the new copy answered counterpart/1 first`);
      assert.equal(f.overrides.saved('p1s'), undefined, `${name}: the printer is still reached the same way`);
      assert.ok(f.restarts.every(config => config.process.command === '/usr/bin/ssh'), `${name}: restarted through its ssh command`);
      assert.equal(f.events.at(-1).reason, 'Updated automatically from 1.1.46. Your printers use 1.1.50 now.');
      assert.doesNotMatch(await row(profile, files), /by itself/, `${name}: its row has no reason`);
      continue;
    }
    assert.deepEqual(f.updates.autoTargets(), [], name);
    assert.deepEqual(await f.updates.autoUpdate(f.mcpId, '1.1.50'), {state: 'skipped'}, name);
    assert.ok(!f.commands.some(line => line.includes(' install ') || line.includes(' pull')), `${name}: nothing ran`);
    assert.deepEqual(f.moves, [], `${name}: no file moved`);
    assert.equal(f.overrides.saved('p1s'), undefined, `${name}: no printer moved`);
    assert.deepEqual(f.events, [], `${name}: nothing said`);
    assert.deepEqual(checked, [], name);
    assert.match(await row(profile, files), words, `${name}: its row says why`);
  }
  // A global install started directly has no such sentence: it is kept current (its printers move to Counterpart's copy).
  assert.doesNotMatch(await row(bambu('/opt/homebrew/bin/node', [`${globalCopy}/dist/index.js`]), {[`${globalCopy}/package.json`]: pkgJson('1.1.44'), [`${globalCopy}/dist/index.js`]: ''}), /by itself/);
  // An npx profile Counterpart pins itself is its own: updated, and the pinned version is what is checked.
  const pinned = [];
  const npx = await updater(t, {profile: bambu('/usr/local/bin/npx', ['-y', 'bambu-printer-mcp@1.1.46']), verify: async config => { pinned.push(config.process); }});
  assert.equal(npx.updates.autoTargets().length, 1);
  assert.equal((await npx.updates.autoUpdate(npx.mcpId, '1.1.50')).state, 'done');
  assert.deepEqual(pinned, [{command: '/usr/local/bin/npx', args: ['-y', 'bambu-printer-mcp@1.1.50']}]);
  // A pin whose check fails is put back to the version it was.
  const failing = await updater(t, {profile: bambu('/usr/local/bin/npx', ['-y', 'bambu-printer-mcp@1.1.46']), verify: async () => "didn't answer Counterpart's contract (counterpart/1)."});
  assert.equal((await failing.updates.autoUpdate(failing.mcpId, '1.1.50')).state, 'reverted');
  assert.equal(failing.overrides.saved('p1s'), undefined, 'no pin left on the failed version');
});

/**
 * The person's global npm install of bambu-printer-mcp (1.1.44), on a real disk, run by one printer. npm is a stand-in
 * that writes the package it is asked for; every other file operation is the updater's own.
 */
async function globalOnDisk(t, {verify = async () => undefined, gate, latest = '1.1.50'} = {}) {
  const {hostEnvironment} = await import('../dist/printing/mcp-install.js');
  const {createHash} = await import('node:crypto');
  const {realpath} = await import('node:fs/promises');
  // The real path, as on a Mac (a temp folder may sit behind /var → /private/var).
  const root = await realpath(await tempDir('mcp-global-move-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  const node = join(root, 'node', 'bin', 'node'), global = join(root, 'global'), globalPkg = join(global, 'lib', 'node_modules', 'bambu-printer-mcp');
  await mkdir(join(root, 'node', 'bin'), {recursive: true});
  await writeFile(node, ''); await writeFile(join(root, 'node', 'bin', 'npm'), '');
  await mkdir(join(globalPkg, 'dist'), {recursive: true});
  await writeFile(join(globalPkg, 'package.json'), pkgJson('1.1.44'));
  await writeFile(join(globalPkg, 'dist', 'index.js'), "// the person's own copy, also used by another MCP client\n");
  const env = {...hostEnvironment(join(root, 'data')), home: join(root, 'home')};
  const appLive = join(env.appPrinters, 'bambu', 'lib', 'node_modules', 'bambu-printer-mcp');
  const profile = bambu(node, [join(globalPkg, 'dist', 'index.js')], {env: {PRINTER_HOST: '192.0.2.1'}});
  const commands = [], events = [], restarts = [], checked = [];
  const overrides = new McpOverrides(join(root, 'overrides.json'));
  await overrides.load();
  const updates = new McpUpdater({
    journal: join(root, 'journal'), env, overrides, node, path: '/usr/bin:/bin', gate,
    verify: async (config, version) => { checked.push({args: config.process.args, version, restartsBefore: restarts.length}); return verify(config, version); },
    destinations: () => [{id: 'p1s', config: profile}],
    session: () => ({restart: async config => { restarts.push(config); }, connect: async () => ({server: {name: 'bambu-printer-mcp', version: latest}, tools: []})}),
    busy: async () => false, runningVersion: () => '1.1.44', emit: async event => { events.push(event); },
    run: async (command, args) => {
      commands.push([command, ...args].join(' '));
      if (args.includes('view')) return {code: 0, output: `${latest}\n`};
      if (args.includes('install')) {
        const prefix = args[args.indexOf('--prefix') + 1], version = args.at(-1).split('@').at(-1);
        const dir = join(prefix, 'lib', 'node_modules', 'bambu-printer-mcp');
        await mkdir(join(dir, 'dist'), {recursive: true});
        await writeFile(join(dir, 'package.json'), pkgJson(version));
        await writeFile(join(dir, 'dist', 'index.js'), `// Counterpart's copy ${version}\n`);
      }
      return {code: 0, output: ''};
    },
  });
  // Every file of the global install, by path, with its bytes' hash.
  const tree = async () => Object.fromEntries(await Promise.all((await readdir(global, {recursive: true, withFileTypes: true}))
    .filter(entry => entry.isFile()).map(async entry => {
      const file = join(entry.parentPath ?? entry.path, entry.name);
      return [file, createHash('sha256').update(await readFile(file)).digest('hex')];
    })));
  const appVersion = async () => JSON.parse(await readFile(join(appLive, 'package.json'), 'utf8').catch(() => 'null'))?.version;
  return {updates, env, root, global, profile, node, appLive, commands, events, restarts, checked, overrides, tree, appVersion, mcpId: updates.mcpId('p1s')};
}

test('Q9: a printer on a global npm install is moved to Counterpart\'s own copy when idle; the global install is byte-identical afterwards', async t => {
  const f = await globalOnDisk(t);
  assert.deepEqual(f.updates.autoTargets(), [{mcpId: f.mcpId, pkg: 'bambu-printer-mcp', fromVersion: '1.1.44', move: true}]);
  const before = await f.tree();
  assert.equal(Object.keys(before).length, 2);
  const outcome = await f.updates.autoUpdate(f.mcpId, '1.1.50');
  assert.deepEqual(outcome, {state: 'done', fromVersion: '1.1.44', toVersion: '1.1.50'});
  assert.deepEqual(await f.tree(), before, 'the global install is not touched, upgraded or removed');
  assert.ok(f.commands.every(line => !line.includes(f.global)), 'no command ran in the global install');
  assert.equal(await f.appVersion(), '1.1.50', "Counterpart's own copy is installed at the newest version");
  // The new copy answered counterpart/1 on its own before the printer was moved to it.
  assert.deepEqual(f.checked, [{args: [join(f.appLive, 'dist', 'index.js')], version: '1.1.50', restartsBefore: 0}]);
  // The printer runs Counterpart's copy, started the way its own profile started (its own variables).
  const effective = f.updates.effective('p1s', f.profile);
  assert.deepEqual([effective.process.command, effective.process.args], [f.node, [join(f.appLive, 'dist', 'index.js')]]);
  assert.equal(effective.process.env.PRINTER_HOST, '192.0.2.1');
  assert.deepEqual(f.restarts.map(config => config.process.args), [[join(f.appLive, 'dist', 'index.js')]]);
  // Said once, afterwards.
  assert.deepEqual(f.events.map(event => event.type), ['mcp.update.done']);
  assert.equal(f.events[0].reason, 'Counterpart now runs its own copy of bambu-printer-mcp (1.1.50) so it can keep it up to date. Your other install was not changed.');
  // From now on it is Counterpart's copy that is kept current, in place.
  assert.deepEqual(f.updates.autoTargets(), [{mcpId: f.mcpId, pkg: 'bambu-printer-mcp', fromVersion: '1.1.50'}]);
  assert.deepEqual(await f.updates.autoUpdate(f.mcpId, '1.1.50'), {state: 'current'});
});

test('Q9: while Counterpart is working, the move of a global-install printer is deferred and touches nothing', async t => {
  const {McpAutoUpdater, companionBusy} = await import('../dist/printing/mcp-auto-update.js');
  const gate = new PrintGate();
  const f = await globalOnDisk(t, {gate});
  const before = await f.tree();
  const auto = new McpAutoUpdater({enabled: () => true, targets: () => f.updates.autoTargets(), latest: pkg => f.updates.checkLatest(pkg),
    update: (id, latest, options) => f.updates.autoUpdate(id, latest, options),
    busy: () => companionBusy({gate, updates: f.updates, printers: () => [{id: 'p1s', name: 'P1S'}], printing: async () => false})});
  const release = gate.hold('p1s');
  assert.deepEqual(await auto.runOnce(), {state: 'deferred', why: 'Counterpart is sending, slicing or designing'});
  // Even asked directly, the updater itself refuses while the printer is held.
  assert.deepEqual(await f.updates.autoUpdate(f.mcpId, '1.1.50'), {state: 'busy'});
  assert.ok(!f.commands.some(line => line.includes(' install ')), 'nothing installed');
  assert.equal(await f.appVersion(), undefined, "no copy of Counterpart's made");
  assert.equal(f.overrides.saved('p1s'), undefined, 'the printer stays on the global install');
  assert.deepEqual(f.events, []);
  assert.deepEqual(await f.tree(), before);
  release();
  const ran = await auto.runOnce();
  assert.equal(ran.results[0].outcome.state, 'done', 'it moves once the work ends');
  assert.deepEqual(await f.tree(), before);
});

test('Q9: a moved copy that fails the counterpart/1 check leaves the printer on the global install, is said once and not tried again for that version', async t => {
  const {McpAutoUpdater} = await import('../dist/printing/mcp-auto-update.js');
  const f = await globalOnDisk(t, {verify: async () => "didn't answer Counterpart's contract (counterpart/1)."});
  const before = await f.tree();
  const statePath = join(f.root, 'data', 'printers', 'auto-update.json');
  const scheduler = () => new McpAutoUpdater({enabled: () => true, targets: () => f.updates.autoTargets(), latest: pkg => f.updates.checkLatest(pkg),
    update: (id, latest, options) => f.updates.autoUpdate(id, latest, options), busy: async () => undefined, statePath});
  const first = await scheduler().runOnce();
  assert.equal(first.results[0].outcome.state, 'reverted');
  assert.equal(f.overrides.saved('p1s'), undefined, 'the printer stays on the global install');
  assert.deepEqual(f.updates.effective('p1s', f.profile), f.profile, 'exactly as before');
  assert.deepEqual(await f.tree(), before);
  assert.equal(await f.appVersion(), undefined, 'the new copy, which nothing used before, is removed');
  assert.deepEqual(f.events.map(event => event.type), ['mcp.update.failed'], 'said once');
  assert.match(f.events[0].reason, /^Counterpart tried to move these printers to its own copy of bambu-printer-mcp 1\.1\.50 by itself, and they stay on your install, unchanged: The updated bambu-printer-mcp didn't answer Counterpart's contract \(counterpart\/1\)\. It won't try 1\.1\.50 again by itself\./);
  // Not tried again for that version: on the next run, or after a restart.
  assert.deepEqual(await scheduler().runOnce(), {state: 'current'});
  assert.equal(f.checked.length, 1);
  assert.equal(f.events.length, 1);
});

test('Q9: with the switch off, a global-install printer is not moved and npm is not asked', async t => {
  const {McpAutoUpdater} = await import('../dist/printing/mcp-auto-update.js');
  const f = await globalOnDisk(t);
  const before = await f.tree();
  const auto = new McpAutoUpdater({enabled: () => false, targets: () => f.updates.autoTargets(), latest: pkg => f.updates.checkLatest(pkg),
    update: (id, latest, options) => f.updates.autoUpdate(id, latest, options), busy: async () => undefined});
  assert.deepEqual(await auto.runOnce(), {state: 'off'});
  assert.deepEqual(f.commands, []);
  assert.equal(f.overrides.saved('p1s'), undefined);
  assert.equal(await f.appVersion(), undefined);
  assert.deepEqual(await f.tree(), before);
  // Off is today's behaviour: Move is still a button that works.
  await f.updates.update(f.mcpId, {fresh: true});
  await until(() => f.events.some(event => event.type === 'mcp.update.done'));
  assert.deepEqual(await f.tree(), before);
  assert.equal(f.events.at(-1).reason, undefined, 'Move says what it always said');
});

test('Q9: Counterpart\'s own copy with no printer yet is kept up to date too, through the same check', async t => {
  const {appMcpId} = await import('../dist/printing/mcp-install.js');
  const live = `${APP}/printers/generic/lib/node_modules/mcp-3d-printer-server`, checked = [];
  const f = await updater(t, {profiles: [], files: {[`${live}/package.json`]: pkgJson('1.1.40', 'mcp-3d-printer-server'), [`${live}/dist/index.js`]: ''},
    verify: async config => { checked.push(config.process.args); }});
  const id = appMcpId('mcp-3d-printer-server', {appPrinters: `${APP}/printers`});
  assert.deepEqual(f.updates.autoTargets(), [{mcpId: id, pkg: 'mcp-3d-printer-server', fromVersion: '1.1.40'}]);
  const outcome = await f.updates.autoUpdate(id, '1.1.50');
  assert.equal(outcome.state, 'done');
  assert.deepEqual(checked, [[`${live}/dist/index.js`]]);
  // (This fake disk doesn't move files, so the copy still reads 1.1.40 afterwards: the version said is the copy's own.)
  assert.deepEqual(f.events.map(event => [event.type, event.data.mcpId, event.data.fromVersion]), [['mcp.update.done', id, '1.1.40']]);
  assert.match(f.events[0].reason, /^Updated automatically from 1\.1\.40\./);
  const broken = await updater(t, {profiles: [], files: {[`${live}/package.json`]: pkgJson('1.1.40', 'mcp-3d-printer-server'), [`${live}/dist/index.js`]: ''},
    verify: async () => "didn't answer Counterpart's contract (counterpart/1)."});
  assert.equal((await broken.updates.autoUpdate(id, '1.1.50')).state, 'reverted');
  assert.deepEqual(broken.events.map(event => event.type), ['mcp.update.failed']);
});

test('Q9: the schedule over the real updater: off does nothing, busy defers without touching anything, idle installs', async t => {
  const {McpAutoUpdater, companionBusy} = await import('../dist/printing/mcp-auto-update.js');
  const copy = appCopy(), gate = new PrintGate();
  const f = await updater(t, {profile: copy.profile, files: copy.files, gate, verify: async () => undefined});
  let on = false;
  const auto = new McpAutoUpdater({enabled: () => on, targets: () => f.updates.autoTargets(), latest: pkg => f.updates.checkLatest(pkg),
    update: (id, latest, options) => f.updates.autoUpdate(id, latest, options),
    busy: () => companionBusy({gate, updates: f.updates, printers: () => [{id: 'p1s', name: 'P1S'}, {id: 'a1', name: 'A1'}], printing: async () => false})});
  assert.deepEqual(await auto.runOnce(), {state: 'off'});
  assert.deepEqual(f.commands, [], 'off: npm is not even asked');
  on = true;
  const release = gate.hold('current');
  assert.deepEqual(await auto.runOnce(), {state: 'deferred', why: 'Counterpart is sending, slicing or designing'});
  assert.ok(!f.commands.some(line => line.includes(' install ')));
  release();
  const ran = await auto.runOnce();
  assert.equal(ran.state, 'ran');
  assert.equal(ran.results[0].outcome.state, 'done');
  assert.deepEqual(f.events.map(event => event.type), ['mcp.update.done']);
});

test('Q9: an Update in progress makes the updater busy, so an automatic one waits for it; it is idle again when the Update ends', async t => {
  const f = await restartable(t);
  const first = f.boot({hang: {install: true}});
  assert.equal(first.updates.busy(), false);
  const mcpId = first.updates.mcpId('p1s');
  assert.equal((await first.updates.update(mcpId)).state, 'started');
  assert.equal(first.updates.busy(), true, 'Update is installing');
  assert.deepEqual(await first.updates.autoUpdate(mcpId, '1.1.50'), {state: 'busy'});
  first.kill();
  const second = f.boot();
  await second.updates.applyOverrides();
  assert.equal((await second.updates.update(mcpId)).state, 'started');
  await until(() => f.events.some(event => event.type === 'mcp.update.done'));
  assert.equal(second.updates.busy(), false);
});

test('review F2: an automatic update refuses work that starts between the idle check and the claim (a design pass anywhere, Add printer…), touching nothing', async t => {
  const {McpAutoUpdater, companionBusy, settingUp} = await import('../dist/printing/mcp-auto-update.js');
  const copy = appCopy(), gate = new PrintGate();
  let setupWorking = false, startInGap;
  const setup = {working: () => setupWorking};
  const f = await updater(t, {profile: copy.profile, files: copy.files, gate, journal: true, verify: async () => undefined, otherWork: () => settingUp({setup})});
  const auto = new McpAutoUpdater({enabled: () => true, targets: () => f.updates.autoTargets(), latest: pkg => f.updates.checkLatest(pkg),
    // The idle check has said idle; the work starts before the install claims its printers.
    update: (id, latest, options) => { startInGap?.(); return f.updates.autoUpdate(id, latest, options); },
    busy: () => companionBusy({gate, updates: f.updates, setup, printers: () => [], printing: async () => false})});
  const untouched = async () => {
    assert.ok(!f.commands.some(line => line.includes(' install ')), 'nothing installed');
    assert.deepEqual(f.moves, [], 'no file moved');
    assert.deepEqual(f.restarts, [], 'no printer restarted');
    assert.deepEqual(f.events, [], 'nothing said');
    assert.deepEqual(await readdir(f.journalDir).catch(() => []), [], 'no journal left');
    assert.equal(gate.updating('p1s') || gate.updating('a1'), false, 'no printer left marked');
    assert.equal(f.updates.busy(), false, 'nothing held');
  };
  // A design pass holds `current`, which is not one of this install's printers (p1s, a1): Update alone would go ahead.
  let release;
  startInGap = () => { release = gate.hold('current'); };
  assert.deepEqual(await auto.runOnce(), {state: 'deferred', why: 'Counterpart started working on it'});
  await untouched();
  release();
  startInGap = () => { setupWorking = true; };
  assert.equal((await auto.runOnce()).state, 'deferred', 'Add printer… starting in the gap is refused too');
  await untouched();
  setupWorking = false; startInGap = undefined;
  assert.equal((await auto.runOnce()).results[0].outcome.state, 'done', 'once the work ends, the update runs');
  // Settings → Printers reading each MCP, and Remove, count as setting up a printer.
  const {PrinterSetup} = await import('../dist/printing/setup.js');
  const real = new PrinterSetup({env: mac({}), configs: () => [], list: () => [], catalog: () => ({canonical: id => id, destinations: []})});
  const reading = real.mcps();
  assert.equal(real.working(), true, 'reading the MCPs for Settings');
  await reading;
  const removing = real.remove('not-added-here').catch(() => undefined);
  assert.equal(real.working(), true, 'Remove');
  await removing;
  await until(() => !real.working());
});

test('review F4: a restart in the middle of an automatic update records that version for the schedule; a manual Update cut short is not recorded', async t => {
  const f = await restartable(t);
  const first = f.boot({hang: {rename: (from, to) => to === f.live}, verify: async () => undefined});
  const mcpId = first.updates.mcpId('p1s');
  void first.updates.autoUpdate(mcpId, '1.1.50');
  await until(() => first.moves.some(move => move[0] === 'rename' && move[1] === f.live));
  first.kill();
  const second = f.boot();
  await second.updates.applyOverrides();
  assert.equal(f.version(), '1.1.46', 'the previous copy is back');
  assert.deepEqual(second.updates.recoveredAutoUpdates(), [{mcpId, toVersion: '1.1.50'}]);
  assert.deepEqual(second.updates.recoveredAutoUpdates(), [], 'given once');
  const g = await restartable(t);
  const manual = g.boot({hang: {rename: (from, to) => to === g.live}});
  await manual.updates.update(manual.updates.mcpId('p1s'));
  await until(() => manual.moves.some(move => move[0] === 'rename' && move[1] === g.live));
  manual.kill();
  const after = g.boot();
  await after.updates.applyOverrides();
  assert.equal(g.version(), '1.1.46');
  assert.deepEqual(after.updates.recoveredAutoUpdates(), [], 'Update is the person asking: nothing recorded');
});

test('review F6: an automatic npx update checks the pinned version before it saves the pin; a pin that fails is never saved', async t => {
  let f;
  const seen = [];
  f = await updater(t, {profile: bambu('/usr/local/bin/npx', ['-y', 'bambu-printer-mcp@1.1.46']),
    verify: async config => { seen.push({args: config.process.args, saved: f.overrides.saved('p1s')}); }});
  assert.equal((await f.updates.autoUpdate(f.mcpId, '1.1.50')).state, 'done');
  assert.deepEqual(seen, [{args: ['-y', 'bambu-printer-mcp@1.1.50'], saved: undefined}], 'checked while no pin was saved');
  assert.deepEqual(f.overrides.saved('p1s').args, ['-y', 'bambu-printer-mcp@1.1.50'], 'then pinned');
  const g = await updater(t, {profile: bambu('/usr/local/bin/npx', ['-y', 'bambu-printer-mcp@1.1.46']), verify: async () => "didn't answer Counterpart's contract (counterpart/1)."});
  const written = [], set = g.overrides.set.bind(g.overrides);
  g.overrides.set = (id, value, config) => { written.push(value); return set(id, value, config); };
  assert.equal((await g.updates.autoUpdate(g.mcpId, '1.1.50')).state, 'reverted', 'said and not tried again, as before');
  assert.ok(written.every(value => !value?.args?.includes('bambu-printer-mcp@1.1.50')), 'the failed version was never saved as a pin');
  assert.deepEqual(g.events.map(event => event.type), ['mcp.update.failed']);
});

test('review F7: a copy whose version can\'t be read isn\'t updated by itself, and its row says so', async t => {
  const node = '/Applications/Scan to Make.app/Contents/Resources/Payload/node/bin/node';
  const live = `${APP}/printers/bambu/lib/node_modules/bambu-printer-mcp`, profile = bambu(node, [`${live}/dist/index.js`]);
  // No package.json, and the running MCP hasn't said its version.
  const f = await updater(t, {profile, files: {[`${live}/dist/index.js`]: ''}, installed: {p1s: undefined, a1: undefined}});
  assert.deepEqual(f.updates.autoTargets(), [{mcpId: f.mcpId, pkg: 'bambu-printer-mcp'}], 'no version to compare');
  assert.equal(f.updates.autoReason('p1s'), "Counterpart can't read which version this is, so it doesn't update it by itself.");
  const {PrinterSetup} = await import('../dist/printing/setup.js');
  const setup = new PrinterSetup({env: mac({[`${live}/dist/index.js`]: ''}), configs: () => [{id: 'p1s', config: profile}], list: () => [],
    autoReason: id => f.updates.autoReason(id), catalog: () => ({canonical: () => 'p1s', destinations: [{id: 'p1s', name: 'Bambu Lab P1S'}]})});
  const words = (await setup.mcps()).packages.find(item => item.package === 'bambu-printer-mcp').uses[0].words;
  assert.match(words, /\(version unknown\)\. Counterpart can't read which version this is, so it doesn't update it by itself\.$/);
  // Once the version is known, nothing is said.
  const known = await updater(t, {profile, files: {[`${live}/dist/index.js`]: '', [`${live}/package.json`]: pkgJson('1.1.46')}});
  assert.equal(known.updates.autoReason('p1s'), undefined);
});

// #826: a clean Mac has no Node.js. The app's own npm (beside its node, from the same Node.js release) is used first,
// run by that node, for both the latest-version lookup and Download; and a failure says what really failed.
test('#826: the app\'s own npm, run by its node, is used before PATH, Homebrew and nvm; a missing npm or registry says so', async t => {
  const PAYLOAD = '/Applications/Scan to Make.app/Contents/Resources/Payload/node';
  const node = `${PAYLOAD}/bin/node`, bundledCli = `${PAYLOAD}/lib/node_modules/npm/bin/npm-cli.js`;
  // The app's npm is a launcher (realpath is itself), so its npm-cli.js is found by the release layout.
  const everywhere = {[`${PAYLOAD}/bin/npm`]: '#!/bin/sh\n', [bundledCli]: '', '/b/npm': '', '/opt/homebrew/bin/npm': '', [`${HOME}/.nvm/versions/node/v22.1.0/bin/npm`]: ''};
  const updaterWith = (files, run) => {
    const commands = [], events = [];
    const updates = new McpUpdater({destinations: () => [], env: mac(files), overrides: new McpOverrides(join(tempDirSync('mcp-826-'), 'o.json')),
      session: () => undefined, busy: async () => false, runningVersion: () => undefined, node, path: '/b',
      fs: {rename: async () => undefined, rm: async () => undefined, mkdir: async () => undefined},
      emit: async event => { events.push(event); },
      run: async (command, args, options) => { commands.push({line: [command, ...args].join(' '), env: options.env}); return run(command, args); }});
    return {updates, commands, events};
  };
  const ok = async (_command, args) => args.includes('view') ? {code: 0, output: '1.1.94\n'} : {code: 0, output: ''};
  // The lookup: the app's own npm, run by the app's own node (no shebang, no PATH needed).
  const f = updaterWith(everywhere, ok);
  assert.equal(await f.updates.checkLatest('bambu-printer-mcp'), '1.1.94');
  assert.equal(f.commands[0].line, `${node} ${bundledCli} view bambu-printer-mcp version`);
  assert.deepEqual(f.commands[0].env.PATH.split(':').slice(0, 2), [`${PAYLOAD}/lib/node_modules/npm/bin`, `${PAYLOAD}/bin`],
    'npm\'s children find the app\'s npm, then the app\'s node');
  // Download installs with the same npm and node.
  await f.updates.download('bambu-printer-mcp');
  await until(() => f.events.some(event => event.type === 'mcp.update.done' || event.type === 'mcp.update.failed'));
  assert.match(f.commands.at(-1).line, new RegExp(`^${node.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} ${bundledCli.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} install --global `));

  // No npm anywhere: Download says npm is missing, never the internet.
  const none = updaterWith({}, ok);
  const missing = await none.updates.download('bambu-printer-mcp').then(() => undefined, error => error);
  assert.ok(missing, 'Download is refused');
  assert.match(missing.message, /couldn't find npm/i);
  assert.doesNotMatch(missing.message, /internet/i);
  assert.equal(none.commands.length, 0, 'nothing ran');

  // The registry doesn't answer: that is what it says.
  const offline = updaterWith(everywhere, async () => ({code: 1, output: 'npm error code ENOTFOUND\nnpm error request to https://registry.npmjs.org/bambu-printer-mcp failed, reason: getaddrinfo ENOTFOUND registry.npmjs.org\n'}));
  const unreachable = await offline.updates.download('bambu-printer-mcp').then(() => undefined, error => error);
  assert.match(unreachable.message, /couldn't reach the npm registry/i);
  assert.match(unreachable.message, /internet connection/i);

  // npm answers with another error: its own words, not the internet.
  const notFound = updaterWith(everywhere, async () => ({code: 1, output: 'npm error code E404\nnpm error 404 Not Found - GET https://registry.npmjs.org/bambu-printer-mcp - Not found\n'}));
  const refused = await notFound.updates.download('bambu-printer-mcp').then(() => undefined, error => error);
  assert.match(refused.message, /npm error 404 Not Found/);
  assert.doesNotMatch(refused.message, /internet/i);

  // npm can't be started at all (review F3): as runCommand really answers, never by throwing. A spawn error, and the
  // app's npm-cli.js missing (node exits 1 with a module stack), both say to reinstall, not npm's last stack line.
  const missingCli = `node:internal/modules/cjs/loader:1386\n  throw err;\n  ^\n\nError: Cannot find module '${bundledCli}'\n    at Function._resolveFilename (node:internal/modules/cjs/loader:1383:15)\n    at node:internal/main/run_main_module:36:49 {\n  code: 'MODULE_NOT_FOUND',\n  requireStack: []\n}\n\nNode.js v24.22.2\n`;
  for (const output of [`spawn ${node} EACCES`, `spawn ${node} ENOENT`, missingCli]) {
    const broken = updaterWith(everywhere, async () => ({code: 1, output}));
    const unstartable = await broken.updates.download('bambu-printer-mcp').then(() => undefined, error => error);
    assert.match(unstartable.message, /couldn't run npm/i, output);
    assert.match(unstartable.message, /Reinstall Counterpart/, output);
    assert.doesNotMatch(unstartable.message, /internet|Node\.js v24|requireStack/i, output);
  }
  // A package that isn't npm's own CLI missing is npm's own words, as before.
  assert.doesNotMatch(npmLookupSentence('bambu-printer-mcp', 1, "Error: Cannot find module 'semver'\n  code: 'MODULE_NOT_FOUND'\n"), /Reinstall/);

  // A later answer clears the earlier failure.
  let fail = true;
  const flaky = updaterWith(everywhere, async (_command, args) => fail ? {code: 1, output: 'npm error code ETIMEDOUT\n'} : ok(_command, args));
  assert.equal(await flaky.updates.checkLatest('bambu-printer-mcp'), undefined);
  fail = false;
  assert.equal(await flaky.updates.checkLatest('bambu-printer-mcp'), '1.1.94');
  assert.equal(flaky.updates.latestVersion('bambu-printer-mcp'), '1.1.94');
});

test('#826: npm-cli.js is found through a symlink (Homebrew) or beside a launcher (the app, Linux)', async () => {
  const {npmCli} = await import('../dist/printing/mcp-install.js');
  const brew = mac({'/opt/homebrew/bin/npm': '', '/opt/homebrew/lib/node_modules/npm/bin/npm-cli.js': ''}, {'/opt/homebrew/bin/npm': '/opt/homebrew/lib/node_modules/npm/bin/npm-cli.js'});
  assert.equal(npmCli('/opt/homebrew/bin/npm', brew), '/opt/homebrew/lib/node_modules/npm/bin/npm-cli.js');
  const app = mac({'/p/node/bin/npm': '', '/p/node/lib/node_modules/npm/bin/npm-cli.js': ''});
  assert.equal(npmCli('/p/node/bin/npm', app), '/p/node/lib/node_modules/npm/bin/npm-cli.js');
  assert.equal(npmCli('/b/npm', mac({'/b/npm': ''})), undefined);
});

// Review F10: a copy installed under an old node is updated by the app's npm run by that node. Bare `npm` in a lifecycle
// script is the app's (its folder is first on PATH, before that node's), and npm refusing the old node is one sentence.
test('review F10: the app\'s npm leads PATH for an old node\'s copy, and npm refusing that node says Node.js needs updating', async () => {
  const PAYLOAD = '/Applications/Scan to Make.app/Contents/Resources/Payload/node';
  const node = `${PAYLOAD}/bin/node`, bundledCli = `${PAYLOAD}/lib/node_modules/npm/bin/npm-cli.js`;
  const live = '/usr/local/lib/node_modules/bambu-printer-mcp';
  const files = {[`${PAYLOAD}/bin/npm`]: '#!/bin/sh\n', [bundledCli]: '', '/usr/local/bin/node': '', '/usr/local/bin/npm': '',
    [`${live}/package.json`]: pkgJson('1.1.46'), [`${live}/dist/index.js`]: ''};
  const run = (engine) => {
    const commands = [], events = [];
    const updates = new McpUpdater({destinations: () => [{id: 'p1s', config: bambu('/usr/local/bin/node', [`${live}/dist/index.js`])}],
      env: mac(files), overrides: new McpOverrides(join(tempDirSync('mcp-f10-'), 'o.json')),
      session: () => ({restart: async () => undefined, connect: async () => ({server: {name: 'bambu-printer-mcp', version: '1.1.50'}, tools: []})}),
      busy: async () => false, runningVersion: () => '1.1.46', node, path: '/usr/bin:/bin', waitPollMs: 20,
      fs: {rename: async () => undefined, rm: async () => undefined, mkdir: async () => undefined},
      emit: async event => { events.push(event); },
      run: async (command, args, options) => {
        commands.push({line: [command, ...args].join(' '), env: options.env});
        if (args.includes('view')) return {code: 0, output: '1.1.50\n'};
        if (args.includes('install') && engine) return {code: 1, output: engine};
        return {code: 0, output: ''};
      }});
    return {updates, commands, events};
  };
  const ok = run();
  await ok.updates.update(ok.updates.mcpId('p1s'));
  await until(() => ok.events.some(event => event.type === 'mcp.update.done' || event.type === 'mcp.update.failed'));
  const install = ok.commands.find(command => / install --global /.test(command.line));
  assert.ok(install.line.startsWith(`/usr/local/bin/node ${bundledCli} install --global `), install.line);
  const path = install.env.PATH.split(':');
  assert.deepEqual(path.slice(0, 2), [`${PAYLOAD}/lib/node_modules/npm/bin`, '/usr/local/bin'], 'bare npm in a script is the app\'s; node is still that copy\'s');
  assert.ok(path.indexOf(`${PAYLOAD}/bin`) > path.indexOf('/usr/local/bin'), 'the app\'s node never wins over the copy\'s (native parts)');

  for (const refusal of [
    'npm v11.6.2 does not support Node.js v18.19.0. This version of npm supports the following node versions: `^20.17.0 || >=22.9.0`. You can find the latest version at https://nodejs.org/.\n',
    'ERROR: npm v11.6.2 is known not to run on Node.js v16.20.2.  This version of npm supports the following node versions: `^20.17.0 || >=22.9.0`.\n',
    'npm error code EBADENGINE\nnpm error engine Unsupported engine\nnpm error engine Not compatible with your version of node/npm: bambu-printer-mcp@1.1.50\nnpm error notsup Required: {"node":">=20"}\nnpm error notsup Actual:   {"npm":"11.6.2","node":"v18.19.0"}\n',
  ]) {
    const old = run(refusal);
    await old.updates.update(old.updates.mcpId('p1s'));
    await until(() => old.events.some(event => event.type === 'mcp.update.failed'));
    const said = old.events.find(event => event.type === 'mcp.update.failed').data.log.trim().split('\n').at(-1);
    assert.match(said, /^This printer software needs a newer Node\.js than the one it runs on here/, refusal);
    assert.match(said, /\/usr\/local\/bin\/node/, 'which node');
  }
});

test('#826: the app\'s own npm comes first, before npm beside another node, PATH, Homebrew and nvm (--allow-scripts needs its version)', () => {
  const app = '/Applications/Scan to Make.app/Contents/Resources/Payload/node/bin/node';
  const env = mac({[`${app.slice(0, -'node'.length)}npm`]: '', '/opt/homebrew/bin/npm': '', '/b/npm': ''});
  assert.equal(findNpm('/opt/homebrew/bin/node', env, '/b', app), `${app.slice(0, -'node'.length)}npm`);
  assert.equal(findNpm(undefined, env, '/b', app), `${app.slice(0, -'node'.length)}npm`);
  // Without the app's npm (a development companion), the old order stands.
  assert.equal(findNpm('/opt/homebrew/bin/node', mac({'/opt/homebrew/bin/npm': '', '/b/npm': ''}), '/b', app), '/opt/homebrew/bin/npm');
});

test('#826: Update of the app\'s copy run by another node still installs with the app\'s own npm', async t => {
  const PAYLOAD = '/Applications/Scan to Make.app/Contents/Resources/Payload/node';
  const prefix = `${APP}/printers/bambu`;
  const files = {[`${prefix}/lib/node_modules/bambu-printer-mcp/package.json`]: pkgJson('1.1.46'), [`${prefix}/lib/node_modules/bambu-printer-mcp/dist/index.js`]: '',
    [`${PAYLOAD}/bin/npm`]: '', [`${PAYLOAD}/lib/node_modules/npm/bin/npm-cli.js`]: '', '/opt/homebrew/bin/node': ''};
  const f = await updater(t, {profile: bambu('/opt/homebrew/bin/node', [`${prefix}/lib/node_modules/bambu-printer-mcp/dist/index.js`]), files});
  await f.updates.update(f.mcpId);
  await f.done();
  assert.equal(f.commands[0], `${PAYLOAD}/bin/node ${PAYLOAD}/lib/node_modules/npm/bin/npm-cli.js view bambu-printer-mcp version`);
  assert.match(f.commands[1], new RegExp(`^/opt/homebrew/bin/node ${PAYLOAD.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/lib/node_modules/npm/bin/npm-cli\\.js install --global `),
    'the MCP\'s own node runs the app\'s npm, so native parts match the node that runs it');
});

test('#826: a checkout run by another node builds with the app\'s npm under that node, so native parts match it', async t => {
  const PAYLOAD = '/Applications/Scan to Make.app/Contents/Resources/Payload/node';
  const dir = `${HOME}/src/bambu-printer-mcp`, cli = `${PAYLOAD}/lib/node_modules/npm/bin/npm-cli.js`;
  const files = {[`${dir}/package.json`]: pkgJson('1.1.46'), [`${dir}/.git/HEAD`]: '', [`${dir}/dist/index.js`]: '', [`${PAYLOAD}/bin/npm`]: '', [cli]: ''};
  const checkout = await updater(t, {profile: bambu('/opt/homebrew/bin/node', [`${dir}/dist/index.js`]), files});
  await checkout.updates.update(checkout.mcpId);
  await checkout.done();
  assert.deepEqual(checkout.commands.slice(-2), [`/opt/homebrew/bin/node ${cli} ci (in ${dir})`, `/opt/homebrew/bin/node ${cli} run build (in ${dir})`]);
  // A build that fails goes back the same way.
  const broken = await updater(t, {profile: bambu('/opt/homebrew/bin/node', [`${dir}/dist/index.js`]), files, fail: 'run build'});
  await broken.updates.update(broken.mcpId);
  await broken.done();
  assert.deepEqual(broken.commands.slice(-2), [`/opt/homebrew/bin/node ${cli} ci (in ${dir})`, `/opt/homebrew/bin/node ${cli} run build (in ${dir})`]);
});

test('an idle Mac relaunch holds a first download too, even with no printer ids (#838)', async t => {
  const gate = new PrintGate();
  const f = await updater(t, {profiles: [], gate});
  assert.equal(gate.prepareRestart(), true);
  assert.throws(() => gate.hold('current'), /Counterpart is restarting/);
  await assert.rejects(f.updates.download('bambu-printer-mcp'), /restarting/);
  assert.equal(f.updates.busy(), false);
});

test('closing the updater reaps npm and its helper without waiting for the lookup deadline', async t => {
  const {runCommand} = await import('../dist/printing/mcp-updates.js');
  const dir = await tempDir('owned-npm-'), file = join(dir, 'started');
  let notify;
  const started = new Promise(resolve => { notify = resolve; });
  const updater = new McpUpdater({
    destinations: () => [], env: mac({'/opt/homebrew/bin/npm': ''}), overrides: new McpOverrides(join(dir,'o.json')),
    session: () => undefined, busy: async () => false, runningVersion: () => undefined, node: '/n', path: '/nowhere',
    run: async (_command, _args, options) => {
      const result = runCommand('/bin/sh', ['-c', 'sleep 6 & echo "$$ $!" > "$1"; wait', 'sh', file],
        {...options, env: {PATH:'/usr/bin:/bin'}, timeoutMs: 7000});
      notify();
      return result;
    },
  });
  t.after(() => updater.close());
  const lookup = updater.checkLatest('bambu-printer-mcp');
  await started;
  let pids;
  for (let tries = 0; tries < 200 && !pids; tries++) {
    pids = await readFile(file,'utf8').catch(() => undefined);
    if (!pids) await new Promise(resolve => setTimeout(resolve,10));
  }
  assert.match(pids, /^\d+ \d+\s*$/);
  const then = Date.now();
  await updater.close();
  assert.equal(await lookup, undefined);
  assert.ok(Date.now() - then < 4000, 'shutdown cancels the in-flight lookup');
  for (const pid of pids.trim().split(' ')) await stopped(Number(pid), 'owned child');
  assert.notEqual((await runCommand('/bin/sh', ['-c','exit 0'], {
    env:{}, timeoutMs:1000, signal:AbortSignal.abort(),
  })).code, 0);
});
