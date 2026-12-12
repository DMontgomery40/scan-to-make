import {selectedText} from './selected-text.js';
import type {ProjectWorker} from '../touchup/runner.js';
import {execFile} from 'node:child_process';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {promisify} from 'node:util';
import {isolatedClaudeEnv} from '../touchup/invocation.js';

const SCHEMA = {type: 'object', additionalProperties: false, required: ['title'],
  properties: {title: {type: 'string', maxLength: 40, description: 'Two to four words naming the thing, like "Mic mount"'}}};

/**
 * A short title for a request ("Mic mount"), from the user's own Claude login
 * with a small, fast model. Best effort: undefined on any failure.
 */
export async function generateTitle(request: string, claudePath: string, opts: {timeoutMs?: number;worker?:ProjectWorker;signal?:AbortSignal} = {}): Promise<string | undefined> {
  let dir: string | undefined;
  try {
    opts.signal?.throwIfAborted();
    const prompt = `Name the thing this request is for in two to four plain words, title case only on the first word (for example "Mic mount" or "Shelf bracket"). Request:\n\n${request.slice(0, 2000)}`;
    if(opts.worker){
      const answer=await selectedText(opts.worker,prompt,SCHEMA,opts.timeoutMs??45000,opts.signal) as {title?:unknown}|undefined;
      return typeof answer?.title==='string'&&answer.title.trim()?answer.title.trim().slice(0,40):undefined;
    }
    dir = await mkdtemp(join(tmpdir(), 'stm-title-'));
    const {stdout} = await promisify(execFile)(claudePath, ['-p', '--model', 'claude-sonnet-5-5', '--tools', '', '--strict-mcp-config', '--disable-slash-commands',
      '--setting-sources', '', '--settings', '{"disableAllHooks":true}', '--json-schema', JSON.stringify(SCHEMA), '--output-format', 'json', prompt],
      {cwd: dir, signal:opts.signal, env: isolatedClaudeEnv(process.env), timeout: opts.timeoutMs ?? 45_000, maxBuffer: 1024 * 1024});
    const title = (JSON.parse(stdout) as {structured_output?: {title?: unknown}}).structured_output?.title;
    return typeof title === 'string' && title.trim() ? title.trim().slice(0, 40) : undefined;
  } catch { return undefined; }
  finally { if (dir) await rm(dir, {recursive: true, force: true}).catch(() => undefined); }
}
