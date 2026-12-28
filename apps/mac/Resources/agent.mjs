// Invoked only through the signed app's executable. No invitation or env secrets
// are written to stdout/stderr; auth CLI stdout is consumed by the app in memory.
import {existsSync, readFileSync, mkdirSync,writeFileSync,watch,statSync,accessSync,constants} from 'node:fs';
import {join, dirname, isAbsolute} from 'node:path';
import {homedir, userInfo} from 'node:os';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {spawn} from 'node:child_process';
const resources = dirname(fileURLToPath(import.meta.url));
const payload = join(resources, 'Payload');
const state = process.env.STM_STATE;
if (!state) process.exit(1);
const mode = process.argv[2];
process.umask(0o077);
if (existsSync(join(state, 'companion.env'))) process.loadEnvFile(join(state, 'companion.env'));
const env = {...process.env, PYTHONDONTWRITEBYTECODE:'1'};
const legacy = existsSync(join(state, 'app-migration.json')) ? JSON.parse(readFileSync(join(state, 'app-migration.json'), 'utf8')) : {};
const python = join(payload, 'python/bin/python3');
const source = join(payload, 'source');
Object.assign(env, {
  PATH: [join(payload, 'node/bin'),join(payload, 'python/bin'),...(legacy.workingDirectory ? [join(legacy.workingDirectory,'printers/bambu/bin'),join(legacy.workingDirectory,'printers/generic/bin')] : []),'/opt/homebrew/bin','/usr/local/bin','/usr/bin','/bin'].join(':'),
  SCAN_TO_MAKE_REMOTE_AUTH_DIR: join(state,'auth'),
  SCAN_TO_MAKE_CAPTURE_DIR: join(state,'capture'),
  // The app's signed runtime is responsible for printer LAN traffic too. This
  // pin overrides retained operator env; changing PATH alone misses absolute
  // Homebrew Node commands in existing printer-handoff.json files.
  SCAN_TO_MAKE_PRINTER_NODE: process.execPath,
  // Scans always convert in the app's own runtime: a retained environment has only what its release needed.
  SCAN_TO_MAKE_CONVERT_PYTHON: python,
  SCAN_TO_MAKE_CAPTURE_PYTHON: env.SCAN_TO_MAKE_CAPTURE_PYTHON || legacy.workerEnvironment?.SCAN_TO_MAKE_CAPTURE_PYTHON || python,
});
if (existsSync(join(state, 'tls/cert.pem'))) {
  env.SCAN_TO_MAKE_LAN_TLS_CERT = join(state, 'tls/cert.pem');
  env.SCAN_TO_MAKE_LAN_TLS_KEY = join(state, 'tls/key.pem');
}
// Optional cleanup workers are installed independently, never bundled/downloaded
// by this app. Preserve explicit paths from the existing launcher's environment.
for (const key of ['BLENDER','SCAN_TO_MAKE_SCAN_BLENDER','SCAN_TO_MAKE_SCAN_REPAIR_TOOL','SCAN_TO_MAKE_SCAN_CORRECT_TOOL']) {
  if (!env[key] && legacy.workerEnvironment?.[key]) env[key] = legacy.workerEnvironment[key];
}
const cli = join(source,'services/companion/dist/remote-auth-cli.js');

/** An executable file. Symlinks are kept as is: Claude's updater repoints ~/.local/bin/claude at each version. */
function runnable(path) {
  try { return isAbsolute(path) && statSync(path).isFile() && (accessSync(path, constants.X_OK), true); } catch { return false; }
}
/**
 * `command -v claude` in the user's login shell, as their Terminal would answer it. The shell starts
 * from a minimal environment (companion.env credentials never reach a profile), in its own process
 * group so a profile's background job can't hold it open past the deadline. Mirrors the companion's
 * loginShellPath (ai-tweak-cli.ts) instead of importing it: this runs before the companion, from
 * the app's own resources, and must keep working whatever the companion's internals look like.
 */
function loginShellClaude(home, signal, timeoutMs = 5000) {
  let account; try { account = userInfo(); } catch { /* no account record */ }
  const shell = [env.SHELL, account?.shell, '/bin/zsh'].find(value => value && isAbsolute(value));
  const user = env.USER || account?.username || '';
  const mark = '__SCAN_TO_MAKE_CLAUDE__';
  return new Promise(resolve => {
    let out = '', child, stopped = false;
    // Stop only this private probe's group, even on success. A shell
    // profile can leave a process holding the output pipe after shell exit.
    const stop = () => {
      if (stopped) return;
      stopped = true;
      if (child?.pid > 1) {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { /* empty */ }
      }
    };
    const cancel = () => { stop(); child.stdout.destroy(); };
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', cancel);
      stop();
      const parts = out.split(mark);
      resolve(parts.length >= 3 ? parts[1].trim() : undefined);
    };
    const timer = setTimeout(cancel, timeoutMs);
    try {
      child = spawn(shell, ['-ilc', `printf '%s' ${mark}; command -v claude; printf '%s' ${mark}`], {detached:true,
        env:{HOME:home, USER:user, LOGNAME:user, SHELL:shell, PATH:'/usr/bin:/bin:/usr/sbin:/sbin', TERM:'dumb'}, stdio:['ignore','pipe','ignore']});
    } catch { finish(); return; }
    child.stdout.setEncoding('utf8').on('data', chunk => { if (out.length < 65536) out += chunk; if (out.split(mark).length >= 3) cancel(); });
    signal.addEventListener('abort', cancel, {once:true});
    child.once('error', finish);
    child.once('exit', stop);
    child.once('close', finish);
  });
}
/**
 * Legacy installations without a model worker use Claude Code.
 * An explicit absolute path from
 * companion.env wins; a relative one would stop the companion starting, so it is replaced. Otherwise:
 * the login shell's claude, then the usual install places. Nothing found leaves objects off.
 */
async function findClaude(signal) {
  if (env.SCAN_TO_MAKE_CLAUDE_PATH && isAbsolute(env.SCAN_TO_MAKE_CLAUDE_PATH)) return;
  delete env.SCAN_TO_MAKE_CLAUDE_PATH;
  const home = env.HOME || homedir();
  const places = [await loginShellClaude(home, signal), join(home,'.local/bin/claude'), join(home,'.claude/local/claude'), '/opt/homebrew/bin/claude', '/usr/local/bin/claude'];
  const found = places.find(path => path && runnable(path));
  if (found) env.SCAN_TO_MAKE_CLAUDE_PATH = found;
}
// Waiting for migration or approval should not wake twice a second.
// Check again after subscribing, and retry if the directory is replaced.
function waitForActivation(signal) {
  const marker = join(state, 'app-agent-enabled');
  if (existsSync(marker)) return;
  return new Promise(resolve => {
    let watcher, timer, done = false;
    function finish() {
      done = true;
      clearTimeout(timer);
      watcher?.close();
      signal.removeEventListener('abort', finish);
      resolve();
    }
    function check() {
      if (existsSync(marker) || signal.aborted) finish();
    }
    function retry() {
      watcher?.close();
      clearTimeout(timer);
      if (!done) timer = setTimeout(subscribe, 500);
    }
    function subscribe() {
      try {
        watcher = watch(state, check);
        watcher.on('error', retry);
        timer = setTimeout(() => { watcher.close(); subscribe(); }, 30000);
      } catch { retry(); }
      check();
    }
    signal.addEventListener('abort', finish, {once:true});
    subscribe();
  });
}

async function serve() {
  const startup = new AbortController();
  const stop = () => startup.abort();
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  // Only the signed background supervisor owns this pipe. Closing a
  // window or quitting the foreground app has no effect on the server.
  if (process.argv[3] === '--owner-pipe') {
    process.stdin.once('end', stop);
    process.stdin.resume();
    process.stdin.unref();
  }
  await waitForActivation(startup.signal);
  if (startup.signal.aborted) return;
  // The signed worker resolves the selected login itself. Avoid a second
  // login shell (and probing Claude at all for Codex, Neon or Off).
  if (!env.SCAN_TO_MAKE_MODEL_WORKER) await findClaude(startup.signal);
  else if (!isAbsolute(env.SCAN_TO_MAKE_CLAUDE_PATH ?? '')) delete env.SCAN_TO_MAKE_CLAUDE_PATH;
  if (startup.signal.aborted) return;

  // Swift already supplied the two private log descriptors. Run the
  // server here instead of keeping a second Node VM just to forward signals.
  const entry = join(source,'services/companion/dist/companion-runtime.js');
  process.chdir(source);
  process.argv.splice(1, process.argv.length - 1, entry);
  delete process.env.SCAN_TO_MAKE_CLAUDE_PATH;
  Object.assign(process.env, env);
  try {
    const {serveCompanion} = await import(pathToFileURL(entry).href);
    if (!startup.signal.aborted) await serveCompanion(startup.signal);
  } finally {
    process.off('SIGTERM', stop);
    process.off('SIGINT', stop);
  }
}

// These private CLI invocations can start their own helpers (certificate
// generation uses OpenSSL). Own their groups until the group leader exits.
function command(args, timeout, stdout = 'ignore', executable = process.execPath) {
  return new Promise(resolve => {
    const child = spawn(executable, args, {env, cwd:source, detached:true, stdio:['ignore',stdout,'ignore']});
    let cancelled = false, owned = !!child.pid, settled = false;
    const kill = () => {
      if (owned) try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ }
    };
    const cancel = () => { cancelled = true; kill(); };
    const timer = setTimeout(cancel, timeout);
    process.on('SIGTERM', cancel);
    process.on('SIGINT', cancel);
    const finish = code => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      kill();
      owned = false;
      process.off('SIGTERM', cancel);
      process.off('SIGINT', cancel);
      if (cancelled) process.exit(1);
      resolve(code ?? 1);
    };
    child.once('error', () => { if (!child.pid) finish(1); });
    child.once('exit', finish);
    child.once('close', finish);
  });
}

if (mode === 'configure') {
  if (existsSync(join(state,'auth'))) process.exit(1);
  mkdirSync(state,{recursive:true,mode:0o700});
  const address = process.argv[3];
  const port = process.env.STM_TEST_PORT || '9077';
  if (await command(['-B',join(source,'deploy/companion/generate-lan-tls.py'),join(state,'tls'),address], 12_000, 'ignore', python)) process.exit(1);
  if (await command([cli,'init-lan',join(state,'auth'),`https://${address}:${port}`,join(state,'tls/cert.pem')], 6000)) process.exit(1);
  if (!existsSync(join(state,'companion.env'))) writeFileSync(join(state,'companion.env'),`SCAN_TO_MAKE_GENERATION_PORT=${port}\nMCP_TRANSPORT=stdio\n`,{mode:0o600,flag:'wx'});
} else if (mode === 'devices' || mode === 'pair-capture-and-printer-handoff') {
  const extra = process.argv.slice(3);
  if (mode === 'pair-capture-and-printer-handoff' && extra.length === 0) {
    // Migration retains the transport and its allowed identities. Only LAN
    // supports pairing without a login; older Tailscale stores omit transport.
    const {configuration} = JSON.parse(readFileSync(join(state,'auth/auth.json'), 'utf8'));
    if (configuration.transport !== 'lan') extra.push(configuration.allowedLogins[0]);
  }
  const args = [cli, mode, join(state,'auth'), ...extra];
  process.exit(await command(args, 18_000, 'inherit'));
} else if (mode === 'health') {
  // Cold startup includes the bounded login-shell lookup. Immediate connection
  // refusals must not exhaust readiness before that startup can finish.
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    const status = await command([join(source,'deploy/companion/healthcheck.mjs')], Math.max(1, deadline - Date.now()));
    if(status === 0) process.exit(0);
    await new Promise(r=>setTimeout(r,500));
  }
  process.exit(1);
} else if (mode === 'serve') {
  await serve();
} else process.exit(1);
