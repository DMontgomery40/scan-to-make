import {reapWorkerGroup} from './worker-group.js';
import {WorkerLines} from './worker-lines.js';
import {spawn} from 'node:child_process';
import {isAbsolute} from 'node:path';
import {ModelAccessChoiceSchema,type ModelAccessChoice} from './model-access-protocol.js';

export interface ModelWorkerResult {exitCode:number; stdout:string}
export interface ModelWorkerOptions {signal?:AbortSignal; timeoutMs?:number;onProgress?:(progress:import('./touchup/runner.js').TouchupProgress)=>void}
export type ModelWorker = (choice:ModelAccessChoice,args:string[],options:ModelWorkerOptions)=>Promise<ModelWorkerResult>;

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
