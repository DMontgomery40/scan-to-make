import {randomUUID} from 'node:crypto';
import {readFile, readdir, rename, rm, writeFile} from 'node:fs/promises';
import {join} from 'node:path';

// A hash-only client can return to an old sheet after its preview has been evicted, even after
// a restart. Keep the printer identities for each distinct file independently of the eight large
// preview files. The project owns this small index. It contains no paths or printer credentials.
export const MAX_SHOWN_RECIPES = 8;
type Index = Record<string, string[]>;

async function bindings(project: string): Promise<Index> {
  try {
    return JSON.parse(await readFile(join(project, 'preview-printers.json'), 'utf8')) as Index;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  // A pre-upgrade recipe included the destination, but its metadata didn't. Keep it until
  // a fresh estimate proves the exact same recipe for that printer.
  const index: Index = {};
  for (const name of await readdir(join(project, 'slices', 'shown'))) {
    const match = /^([a-f0-9]{64})\.([a-f0-9]{64})\.json$/.exec(name);
    if (match) (index[match[1]!] ??= []).push('legacy/' + match[2]);
  }
  // At the eviction limit a hash-only request may name a sheet that disappeared before this upgrade.
  // Its destination cannot be reconstructed from the surviving recipes.
  if (Object.values(index).flat().length >= MAX_SHOWN_RECIPES) index.unknownHistory = [];
  return index;
}

/** Serialize with each project's preview writes, before adding a record or evicting an older one. */
export async function bindPreview(project: string, hash: string, printer: string, legacyRecipe: string) {
  const index = await bindings(project);
  const prior = index[hash] ?? [];
  if (prior.includes(printer) && !prior.includes('legacy/' + legacyRecipe)) return;
  index[hash] = [...new Set([...prior.filter(item => item !== 'legacy/' + legacyRecipe), printer])];
  const temp = join(project, randomUUID() + '.tmp');
  try {
    await writeFile(temp, JSON.stringify(index), {mode: 0o600, flag: 'wx'});
    await rename(temp, join(project, 'preview-printers.json'));
  } finally { await rm(temp, {force: true}); }
}

export async function previewIdentifiesPrinter(project: string, hash: string, printer: string) {
  const index = await bindings(project);
  if (index.unknownHistory) return 'needs-printer';
  const found = index[hash];
  return found?.length === 1 && found[0] === printer;
}
