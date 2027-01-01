import {reapWorkerGroup} from './worker-group.js';
import {WorkerLines} from './worker-lines.js';
import {spawn} from 'node:child_process';
import {isAbsolute} from 'node:path';
import {ControlFailure} from './local-control-protocol.js';
import {ModelAccessChoiceSchema,type ModelAccessChoice} from './model-access-protocol.js';

export interface ModelWorkerResult {exitCode:number; stdout:string}
export interface ModelWorkerOptions {signal?:AbortSignal; timeoutMs?:number;onProgress?:(progress:import('./touchup/runner.js').TouchupProgress)=>void}
export type ModelWorker = (choice:ModelAccessChoice,args:string[],options:ModelWorkerOptions)=>Promise<ModelWorkerResult>;
export interface ModelCredentialHelper {
  store(choice:Extract<ModelAccessChoice,{kind:'api'|'endpoint'}>,secret:string,signal?:AbortSignal):Promise<Extract<ModelAccessChoice,{kind:'api'|'endpoint'}>>;
  remove(reference:string,signal?:AbortSignal):Promise<void>;
}

/** Run the signed host helper's credential command. Secret crosses stdin only, never argv, env or disk. */
export function createModelCredentialHelper(executable:string|undefined):ModelCredentialHelper {
  const run = async (action:'store'|'remove', payload:unknown, signal?:AbortSignal):Promise<string> => {
    if (!executable || !isAbsolute(executable)) throw new ControlFailure('unavailable','Save API keys in Counterpart on your computer.');
    signal?.throwIfAborted();
    const env:NodeJS.ProcessEnv = {};
    for (const key of ['HOME','USER','XDG_RUNTIME_DIR','DBUS_SESSION_BUS_ADDRESS','LANG','TMPDIR']) {
      if (process.env[key]) env[key] = process.env[key];
    }
    const child = spawn(executable,['--model-credentials',action],{env,detached:true,stdio:['pipe','pipe','pipe']});
    const group = reapWorkerGroup(child);
    let terminating = false;
    const terminate = () => {
      if (terminating || !child.pid) return;
      terminating = true;
      group('SIGTERM');
    };
    const timer = setTimeout(terminate, 10000);
    signal?.addEventListener('abort', terminate, {once:true});
    const out:Buffer[] = [], err:Buffer[] = [];
    let outBytes = 0, errBytes = 0;
    child.stdout.on('data',(c:Buffer)=>{ if (outBytes < 65536) { out.push(c); outBytes += c.length; } });
    child.stderr.on('data',(c:Buffer)=>{ if (errBytes < 4096) { err.push(c); errBytes += c.length; } });
    child.stdin.on('error',()=>{});
    const exitCode = await new Promise<number>((resolve,reject)=>{
      child.once('error',()=>reject(new ControlFailure('unavailable','Save API keys in Counterpart on your computer.')));
      child.once('close',code=>resolve(code ?? 1));
      child.stdin.end(JSON.stringify(payload));
    }).finally(()=>{ clearTimeout(timer); signal?.removeEventListener('abort',terminate); });
    signal?.throwIfAborted();
    if (exitCode !== 0) {
      const reason = Buffer.concat(err).toString('utf8').trim().split('\n')[0]?.slice(0,240);
      throw new ControlFailure('unavailable', reason || 'Could not save the API key on this computer.');
    }
    return Buffer.concat(out).toString('utf8');
  };
  return {
    async store(choice, secret, signal) {
      const stdout = await run('store', {choice, secret}, signal);
      let parsed:unknown;
      try { parsed = JSON.parse(stdout); } catch { throw new ControlFailure('unavailable','Could not save the API key on this computer.'); }
      const saved = ModelAccessChoiceSchema.parse((parsed as {choice?:unknown})?.choice);
      if (saved.kind !== 'api' && saved.kind !== 'endpoint') throw new ControlFailure('unavailable','Could not save the API key on this computer.');
      return saved;
    },
    async remove(reference, signal) {
      await run('remove', {reference}, signal).catch(()=>{});
    },
  };
}

/** The signed app alone resolves Keychain references and launches ai-tweak-cli.
 * No API credential enters the companion process or the helper's arguments. */
export function createModelWorker(executable:string|undefined):ModelWorker {
  return async (choice,args,options) => {
    ModelAccessChoiceSchema.parse(choice);
    if (!executable || !isAbsolute(executable) || !['check','project'].includes(args[0] ?? '')) throw new Error('Model worker unavailable');
    options.signal?.throwIfAborted();
    // Reuse the bridge's allowlisted child environment pattern. Never inherit
    // printer tokens, provider keys or arbitrary operator environment variables.
    const env:NodeJS.ProcessEnv = {};
    if (!('keychainRef' in choice && choice.keychainRef)) for (const key of ['HOME','PATH','TMPDIR','LANG','SCAN_TO_MAKE_CLAUDE_PATH','SCAN_TO_MAKE_CODEX_PATH','SCAN_TO_MAKE_ANTIGRAVITY_PATH','SCAN_TO_MAKE_CAPTURE_PYTHON']) {
      if (process.env[key]) env[key] = process.env[key];
    }
    if (choice.kind === 'claude-code' || choice.kind === 'codex-cli') for (const key of ['CODEX_HOME','CLAUDE_CONFIG_DIR']) {
      if (process.env[key]) env[key] = process.env[key];
    }
    const child = spawn(executable,['--model-worker',...args],{env,detached:true,stdio:['pipe','pipe','ignore']});
    const group = reapWorkerGroup(child);
    let exceeded = false, bytes = 0, terminating = false;
    let settle:(code:number)=>void = () => {};
    const chunks:Buffer[] = [];
    let killTimer:NodeJS.Timeout|undefined;
    const terminate = () => {
      if (terminating || !child.pid) return;
      terminating = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort',terminate);
      group('SIGTERM');
      // ai-tweak gives its detached CLI descendants 3s to stop before KILL.
      // Keep the supervisor alive long enough to finish that cleanup.
      killTimer = setTimeout(() => {
        group('SIGKILL');
        // A faulty descendant must not hold the response open past escalation.
        child.stdin.destroy(); child.stdout.destroy(); settle(1);
      },10000);
    };
    // Project workers supervise inactivity inside the helper. A parent lifetime
    // would silently kill them even as new validated models are still arriving.
    const deadline = options.timeoutMs ?? (args[0] === 'check' ? 150000 : undefined);
    const timer = deadline === undefined ? undefined : setTimeout(() => { exceeded = true; terminate(); },deadline);
    options.signal?.addEventListener('abort',terminate,{once:true});
    const maxReply = 1024 * 1024;
    const records = new WorkerLines(maxReply);
    const keep = (chunk:Buffer) => {
      if (terminating) return;
      bytes += chunk.length;
      if (bytes > maxReply) { exceeded = true; terminate(); }
      else chunks.push(chunk);
    };
    const accept = (line:Buffer, terminated=true) => {
      if (terminating) return;
      let event;
      try { event = JSON.parse(line.toString('utf8')); } catch { /* Let the response parser report malformed JSON. */ }
      if (event?.type === 'progress') { options.onProgress?.(event.progress); return; }
      keep(line);
      if (terminated) keep(Buffer.from('\n'));
    };
    child.stdout.on('data',(chunk:Buffer) => {
      if (terminating) return;
      if (args[0] !== 'project') { keep(chunk); return; }
      if (!records.push(chunk, accept)) { exceeded = true; terminate(); }
    });
    child.stdin.on('error',() => {});
    const completion = new Promise<number>((resolve,reject) => {
      settle = resolve;
      child.once('error',() => reject(new Error('Model worker unavailable')));
      child.once('close',code => resolve(code ?? 1));
    });
    child.stdin.end(JSON.stringify(choice));
    if (options.signal?.aborted) terminate();
    try {
      const exitCode = await completion;
      options.signal?.throwIfAborted();
      const last = records.finish();
      if (last.length) accept(last,false);
      if (exceeded) throw new Error('Model worker limit exceeded');
      return {exitCode,stdout:Buffer.concat(chunks).toString('utf8')};
    } finally {
      clearTimeout(timer); if (killTimer) clearTimeout(killTimer);
      options.signal?.removeEventListener('abort',terminate);
    }
  };
}
