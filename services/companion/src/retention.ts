import {lstat, readdir, rm} from 'node:fs/promises';
import {join} from 'node:path';

export const DEFAULT_DOOR_COPIES_KEEP = 10;
export const DEFAULT_DOOR_COPIES_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Safely prunes old `open-*` editor copies in `<data root>/door-copies`, keeping at least
 * `keepCount` newest entries and removing older real directories beyond `maxAgeMs`.
 * Never follows symlinks or deletes entries outside a private user-owned directory.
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
  const candidates: {name: string; path: string; mtimeMs: number}[] = [];
  for (const name of names) {
    const full = join(directory, name);
    const info = await lstat(full).catch(() => undefined);
    if (!info || !info.isDirectory() || info.isSymbolicLink()) continue;
    candidates.push({name, path: full, mtimeMs: info.mtimeMs});
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));
  const expired = candidates.slice(keepCount).filter(item => maxAgeMs === 0 || now - item.mtimeMs >= maxAgeMs);
  const removed: string[] = [];
  for (const item of expired) {
    const latest = await lstat(item.path).catch(() => undefined);
    if (!latest || !latest.isDirectory() || latest.isSymbolicLink()) continue;
    await rm(item.path, {recursive: true, force: true}).catch(() => undefined);
    removed.push(item.name);
  }
  return {removed, kept: candidates.length - removed.length};
}
