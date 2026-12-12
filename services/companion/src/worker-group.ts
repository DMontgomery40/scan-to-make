import type {ChildProcess} from 'node:child_process';

/**
 * Only for a one-job worker spawned with detached:true (its own POSIX
 * process group). Never attach to a shared printer session or an app opened
 * by the user. A helper can inherit stdout, so waiting for 'close' before
 * reaping it can deadlock. At 'exit' the leader is done with its cleanup.
 * Don't save a PID to signal later, when it might belong to another job.
 */
export function reapWorkerGroup(child: ChildProcess): (signal: NodeJS.Signals) => void {
  if (process.platform === 'win32' || !child.pid || child.pid <= 1) return () => {};
  const group = child.pid;
  let owned = true;
  const send = (signal: NodeJS.Signals) => {
    if (owned) try { process.kill(-group, signal); } catch { /* empty */ }
  };
  child.once('exit', () => {
    send('SIGKILL');
    owned = false; // A late abort or escalation timer no longer owns this ID.
  });
  return send;
}

/** Stop admitting work before signalling private helpers. Keep each owner
 * alive until the children it already started have drained. */
export class WorkerLifetime {
  readonly #owner = new AbortController();
  readonly #active = new Set<Promise<unknown>>();

  get closed(): boolean { return this.#owner.signal.aborted; }

  async run<T>(job: (signal: AbortSignal) => Promise<T>, caller?: AbortSignal): Promise<T> {
    const signal = caller ? AbortSignal.any([caller, this.#owner.signal]) : this.#owner.signal;
    signal.throwIfAborted();
    const work = job(signal);
    this.#active.add(work);
    try { return await work; }
    finally { this.#active.delete(work); }
  }

  async close(): Promise<void> {
    this.#owner.abort();
    await Promise.allSettled(this.#active);
  }
}
