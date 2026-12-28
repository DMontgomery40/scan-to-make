// What the Mac and Linux apps carry (scripts/bundle.mjs): the same companion, in shared files.
import assert from 'node:assert/strict';
import {execFile, execFileSync, spawn} from 'node:child_process';
import {constants} from 'node:fs';
import {access, cp, mkdir, mkdtemp, readFile, readdir, rm, symlink} from 'node:fs/promises';
import {connect, createServer} from 'node:net';
import {tmpdir} from 'node:os';
import {basename, join, sep} from 'node:path';
import {after, before, test} from 'node:test';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {promisify} from 'node:util';
import {bundle, slim} from '../scripts/bundle.mjs';

const repo = fileURLToPath(new URL('../../../', import.meta.url)), run = promisify(execFile);
const packages = ['packages/contracts', 'services/project', 'services/printer-handoff', 'services/companion'];
const buildOnly = new Set(['typescript', 'esbuild', '@esbuild', '@types', '.bin']);
let home, shipped, names, metafile;

before(async () => {
  home = await mkdtemp(join(tmpdir(), 'stm-ship-')); // short: a control socket's path is limited
  shipped = join(home, 'source');
  for (const name of packages) for (const part of ['package.json', 'package-lock.json', 'dist', 'node_modules']) {
    if (await access(join(repo, name, part)).then(() => true, () => false)) await cp(join(repo, name, part), join(shipped, name, part), {
      recursive: true, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE,
      filter: path => !(path.includes(`${sep}node_modules${sep}`) && buildOnly.has(basename(path))),
    });
  }
  const starters = 'packages/CounterpartKit';
  await symlink(join(repo, starters), join(shipped, starters));
  ({names, metafile} = await bundle(shipped));
  await slim(shipped);
});
after(() => rm(home, {recursive: true, force: true}));

const files = async folder => (await readdir(folder, {recursive: true, withFileTypes: true}))
  .filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name));

test('every compiled file the Mac and Linux apps name is still there', async () => {
  const named = new Map(), code = /\.(?:swift|mjs|js|py|sh|rs|ts|tsx)$|Dockerfile$/;
  for (const folder of ['apps/mac/AgentKit', 'apps/mac/App', 'apps/mac/Resources', 'apps/linux/scripts', 'apps/linux/src-tauri', 'tools/linux-host']) {
    for (const file of [...await files(join(repo, folder)), join(repo, 'deploy/companion/healthcheck.mjs')]) {
      if (!code.test(file) || /[\\/](?:node_modules|target)[\\/]/.test(file)) continue;
      const text = await readFile(file, 'utf8');
      for (const [path] of text.matchAll(/(?:services\/(?:companion|project|printer-handoff)|packages\/contracts)\/dist\/[\w./-]+\.js/g)) named.set(path, file);
      // The Linux host's paths.rs joins the folder itself.
      if (file.endsWith('.rs')) for (const [, name] of text.matchAll(/\bcompanion\("([\w./-]+\.js)"\)/g)) named.set(`services/companion/dist/${name}`, file);
    }
  }
  assert.ok(named.has('services/companion/dist/server-cli.js') && named.has('services/companion/dist/companion-runtime.js') && named.has('services/companion/dist/lan-addresses.js'));
  for (const [path, file] of named) assert.ok(names.includes(path), `${file} uses ${path}: add it to ENTRIES in scripts/bundle.mjs`);
});

test('every file the companion opens beside its own code is still there', async () => {
  const found = [];
  for (const name of packages) for (const file of await files(join(repo, name, 'dist'))) {
    if (!file.endsWith('.js') || file.includes(`${sep}bundle${sep}`)) continue;
    for (const [, path] of (await readFile(file, 'utf8')).matchAll(/new URL\(\s*['"`](\.\.?\/[^'"`]+)['"`]\s*,\s*import\.meta\.url/g)) {
      const target = fileURLToPath(new URL(path, pathToFileURL(file))).slice(repo.length);
      found.push(target);
      // dist and node_modules are the only folders slimming touches, besides sources and build scripts.
      if (target.includes('/dist/')) assert.ok(names.includes(target), `${file} opens ${target}: add it to ENTRIES in scripts/bundle.mjs`);
      else assert.doesNotMatch(target, /\/(?:src|scripts|node_modules)\//, `${file} opens ${target}, which the apps don't carry`);
    }
  }
  assert.ok(found.includes('services/companion/dist/project-mcp-cli.js') && found.includes('services/companion/python/capture_convert.py'), found.join('\n'));
});

test('each entry file exports exactly what it did', async () => {
  // Command files run when imported, so those are compared by running them, below.
  const library = names.filter(name => !/(?:-cli|-worker)\.js$/.test(name));
  assert.ok(library.length > 20);
  const list = "const out={};for(const p of process.argv.slice(2))out[p]=Object.keys(await import(process.argv[1]+p)).sort();console.log(JSON.stringify(out))";
  const exported = async root => JSON.parse((await run(process.execPath, ['--input-type=module', '-e', list, pathToFileURL(root + '/').href, ...library], {maxBuffer: 1 << 24})).stdout);
  assert.deepEqual(await exported(shipped), await exported(repo.replace(/\/$/, '')));
});

test('one copy of zod serves every package, and dependencies leave only their name and licence', async () => {
  const copies = new Set(Object.keys(metafile.inputs).flatMap(path => /^(?:.*\/)?node_modules\/zod(?=\/)/.exec(path) ?? []));
  assert.equal(copies.size, 1, [...copies].join('\n'));
  const left = (await files(shipped)).filter(path => path.includes(`${sep}node_modules${sep}`));
  assert.ok(left.some(path => path.endsWith('zod/LICENSE')));
  assert.deepEqual(left.filter(path => /\.(?:[cm]?js|ts|map|node)$/.test(path)), []);
  assert.deepEqual((await files(shipped)).filter(path => path.endsWith('.d.ts')), []);
});

test('the slimmed companion bundle stays within its shipped size limits', () => {
  const checker = join(repo, 'scripts/package_size_limits.py');
  execFileSync('python3', [checker, 'companion-source', shipped], {stdio: 'pipe'});
  execFileSync('python3', [checker, 'companion-bundle', join(shipped, 'services/companion/dist/bundle')], {stdio: 'pipe'});
});

test('the shipped server starts, signs in and answers', async t => {
  const dist = join(shipped, 'services/companion/dist'), data = join(home, 'd');
  await mkdir(join(data, 'capture'), {recursive: true, mode: 0o700});
  execFileSync(process.execPath, [join(dist, 'remote-auth-cli.js'), 'init', join(data, 'auth'), 'companion.example.ts.net', 'owner@example.com'], {stdio: 'ignore'});
  const port = await new Promise(resolve => { const probe = createServer().listen(0, '127.0.0.1', () => { const {port} = probe.address(); probe.close(() => resolve(port)); }); });
  const server = spawn(process.execPath, [join(dist, 'server-cli.js')], {cwd: data, stdio: ['ignore', 'pipe', 'pipe'], env: {
    PATH: process.env.PATH, HOME: data, TMPDIR: data, SCAN_TO_MAKE_REMOTE_AUTH_DIR: join(data, 'auth'), SCAN_TO_MAKE_CAPTURE_DIR: join(data, 'capture'),
    SCAN_TO_MAKE_GENERATION_PORT: String(port), SCAN_TO_MAKE_CONTROL_SOCKET: join(data, 'c.sock'),
  }});
  t.after(() => server.kill('SIGKILL'));
  let output = '';
  for (const stream of [server.stdout, server.stderr]) stream.on('data', text => { output += text; });
  const listening = () => new Promise(resolve => { const socket = connect(port, '127.0.0.1', () => { socket.destroy(); resolve(true); }).on('error', () => resolve(false)); });
  for (const end = Date.now() + 20_000; !await listening();) {
    assert.ok(server.exitCode === null && Date.now() < end, output);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  const refused = await fetch(`http://127.0.0.1:${port}/v1/objects`);
  assert.ok([400, 401, 403, 421].includes(refused.status), `${refused.status} ${await refused.text()}`);
  const stopped = new Promise(resolve => server.once('exit', code => resolve(code)));
  server.kill('SIGTERM');
  assert.equal(await stopped, 0, output);
});
