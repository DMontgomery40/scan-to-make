import {lstat, readdir, rm} from 'node:fs/promises';
import {join} from 'node:path';

export const DEFAULT_DOOR_COPIES_KEEP = 10;
export const DEFAULT_DOOR_COPIES_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Computes the latest modification time across a directory and all its real descendants
 * (never following symlinks). Fails closed (returns Infinity) if any descendant cannot be read.
 */
async function latestActivityMs(dirPath: string, rootMtimeMs: number): Promise<number> {
  let latest = rootMtimeMs;
  const stack = [dirPath];
  while (stack.length > 0) {
    const current = stack.pop()!;
    let entries: string[];
    try {
      entries = await readdir(current);
    } catch {
      return Number.POSITIVE_INFINITY;
    }
    for (const name of entries) {
      const child = join(current, name);
      const info = await lstat(child).catch(() => undefined);
      if (!info) return Number.POSITIVE_INFINITY;
      if (info.mtimeMs > latest) latest = info.mtimeMs;
      if (info.isDirectory() && !info.isSymbolicLink()) stack.push(child);
    }
  }
  return latest;
}

/**
 * Safely prunes old `open-*` editor copies in `<data root>/door-copies`, keeping at least
 * `keepCount` newest entries and removing older real directories whose latest descendant
 * activity is beyond `maxAgeMs`. Never follows symlinks or deletes entries outside a private
 * user-owned directory.
 */
export async function pruneDoorCopies(
  directory: string,
  options: {keepCount?: number; maxAgeMs?: number; now?: () => number} = {},
): Promise<{removed: string[]; kept: number}> {
  const keepCount = Math.max(0, options.keepCount ?? DEFAULT_DOOR_COPIES_KEEP);
  const maxAgeMs = Math.max(0, options.maxAgeMs ?? DEFAULT_DOOR_COPIES_MAX_AGE_MS);
  const now = (options.now ?? Date.now)();
  const rootInfo = await lstat(directory).catch(() => undefined);
  if (
    !rootInfo
    || !rootInfo.isDirectory()
    || rootInfo.isSymbolicLink()
    || (process.getuid && rootInfo.uid !== process.getuid())
    || (rootInfo.mode & 0o077) !== 0
  ) {
    return {removed: [], kept: 0};
  }
  const names = (await readdir(directory).catch(() => [])).filter(name => name.startsWith('open-'));
  const candidates: {name: string; path: string; activityMs: number}[] = [];
  for (const name of names) {
    const full = join(directory, name);
    const info = await lstat(full).catch(() => undefined);
    if (!info || !info.isDirectory() || info.isSymbolicLink()) continue;
    const activityMs = await latestActivityMs(full, info.mtimeMs);
    candidates.push({name, path: full, activityMs});
  }
  candidates.sort((a, b) => b.activityMs - a.activityMs || b.name.localeCompare(a.name));
  const expired = candidates.slice(keepCount).filter(item =>
    Number.isFinite(item.activityMs) && (maxAgeMs === 0 || now - item.activityMs >= maxAgeMs));
  const removed: string[] = [];
  for (const item of expired) {
    const latest = await lstat(item.path).catch(() => undefined);
    if (!latest || !latest.isDirectory() || latest.isSymbolicLink()) continue;
    const recheckedActivity = await latestActivityMs(item.path, latest.mtimeMs);
    if (!Number.isFinite(recheckedActivity) || (maxAgeMs > 0 && now - recheckedActivity < maxAgeMs)) continue;
    await rm(item.path, {recursive: true, force: true}).catch(() => undefined);
    removed.push(item.name);
  }
  return {removed, kept: candidates.length - removed.length};
}
