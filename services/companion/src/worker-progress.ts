import {createHash} from 'node:crypto';
import {PROJECT_TOOL_TIMEOUT_MS} from '@scan-to-make/printer-handoff';
export {PROJECT_TOOL_TIMEOUT_MS};
// A sustained sequence of identical calls and results has a shorter
// observation window than a single silent inference or computation.
export const PROJECT_IDLE_MS = 10 * 60_000;
const MIN_CONSECUTIVE_REPEATS = 5;

export type ToolActivity = (phase:'start'|'progress'|'finish'|'waiting'|'received', id:string, evidence:unknown)=>void;

// Only strip execution metadata from a result. The input, including any IDs,
// filenames, time intervals or dimensions supplied by the designer, is exact.
const volatile = /^(?:completed_at|started_at|created_at|elapsed_ms|elapsed_s|duration_ms|queue_wait_ms|runtime_ms|seconds|lineage_id|run_id|request_id|tool_use_id|timestamp_ms)$/;
function stableResult(value:unknown, depth=0):unknown {
  if (depth > 32) return value;
  if (typeof value === 'string') {
    const raw=value.trim().replace(/^Structured result:\s*/,'');
    if (raw.length <= 4*1024*1024 && ((raw.startsWith('{') && raw.endsWith('}')) || (raw.startsWith('[') && raw.endsWith(']')))) {
      try { return stableResult(JSON.parse(raw),depth+1); } catch { /* Ordinary text. */ }
    }
    // Keep the output names and errors while dropping mkdtemp's random suffix.
    return value.replace(/([\\/]cad[\\/]cad-(?:[^\\/ \n"]*-)?)\w{6}(?=[\\/])/g,'$1<run>');
  }
  if (Array.isArray(value)) return value.map(v=>stableResult(v,depth+1));
  if (!value || typeof value!=='object') return value;
  const entries=Object.entries(value).filter(([key])=>!volatile.test(key));
  return Object.fromEntries(entries.map(([key,item])=>[key,stableResult(item,depth+1)]));
}

function fingerprint(value:unknown) {
  return createHash('sha256').update(JSON.stringify(value) ?? '').digest('hex');
}

/** A pass has no cumulative deadline. A slow but responsive model is
 * distinct from a tool loop. Record activity for the former, and compare
 * completed request/result pairs for the latter. Never stop a useful call
 * because an unrelated call finished first. */
export class WorkWatch {
  private timer?:NodeJS.Timeout;
  private readonly recent = new Set<string>();
  private readonly active = new Map<string, string>();
  private repeatedSince?: number;
  private repeats = 0;
  private closed = false;

  constructor(private readonly idle:number|undefined, private readonly onIdle:(ms:number,repeated?:boolean)=>void) {
    this.arm();
  }

  readonly tool:ToolActivity = (phase,id,evidence) => {
    if (this.closed) return;
    if (phase==='waiting') this.active.set(id,'');
    else if (phase==='received') this.active.delete(id);
    else if (phase==='start') {
      this.active.set(id,fingerprint(evidence));
    } else if (phase==='finish') {
      const request=this.active.get(id);
      this.active.delete(id);
      if (request) {
        const pair=fingerprint([request,stableResult(evidence)]);
        if (!this.recent.has(pair)) {
          this.repeatedSince=undefined;
          this.repeats=0;
          if (this.recent.size>=64) this.recent.delete(this.recent.keys().next().value!);
          this.recent.add(pair);
        } else {
          const now=Date.now();
          this.repeatedSince ??= now;
          const window=this.idle??PROJECT_IDLE_MS;
          this.repeats++;
          if (!this.active.size && this.repeats>=MIN_CONSECUTIVE_REPEATS && now-this.repeatedSince>=window) {
            this.close();
            this.onIdle(window,true);
            return;
          }
        }
      }
    }
    this.arm();
  };

  message() {this.arm();}

  private arm() {
    if (this.closed) return;
    // The same silence policy applies to native and API generation. Give
    // actual MCP calls time to return their own diagnostic on a timeout.
    const ms=this.idle ?? (this.active.size ? PROJECT_TOOL_TIMEOUT_MS + 15_000 : PROJECT_TOOL_TIMEOUT_MS);
    clearTimeout(this.timer);
    this.timer=setTimeout(()=>{this.close();this.onIdle(ms);},ms);
  }

  close() {
    this.closed=true;
    clearTimeout(this.timer);
    this.recent.clear();
    this.active.clear();
  }
}
