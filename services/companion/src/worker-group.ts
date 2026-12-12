import type {ChildProcess} from 'node:child_process';

/**
 * Only for a one-job worker spawned with detached:true (its own POSIX
 * process group). Never attach to a shared printer session or an app opened
 * by the user. A helper can inherit stdout, so waiting for 'close' before
 * reaping it can deadlock. At 'exit' the leader is done with its cleanup.
 * Don't save a PID to signal later, when it might belong to another job.
 */
export function reapWorkerGroup(child: ChildProcess): void {
  if (process.platform === 'win32' || !child.pid || child.pid <= 1) return;
  const group = child.pid;
  child.once('exit', () => {
    try { process.kill(-group, 'SIGKILL'); } catch { /* group already empty */ }
  });
}
