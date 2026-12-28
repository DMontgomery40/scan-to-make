#!/usr/bin/env node
// Turns a built source tree into what the Mac and Linux apps carry:
//   node scripts/bundle.mjs          after `npm run build`: the companion and its packages become one set of shared files
//   node scripts/bundle.mjs --slim   after `npm prune --omit=dev`: removes the code those files replace
// The companion otherwise loads about 600 files at startup, among them several copies of the same zod. Every path in
// ENTRIES keeps working, because the apps and the companion itself start or import those files by path.
import {existsSync, realpathSync} from 'node:fs';
import {readFile, readdir, rm, rmdir, writeFile} from 'node:fs/promises';
import {dirname, join, relative} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';

const ROOT = realpathSync(fileURLToPath(new URL('../../../', import.meta.url)));
const COMPANION = 'services/companion/dist', BUNDLE = `${COMPANION}/bundle`;
const PACKAGES = ['packages/contracts', 'services/project', 'services/printer-handoff', 'services/companion'];
/** Files something outside the bundle runs or imports by path, besides each package's own exports. */
export const ENTRIES = [
  // Started as their own process.
  'server-cli', 'remote-auth-cli', 'ai-tweak-cli', 'project-mcp-cli', 'pairing-page-cli', 'scan-printable-cli',
  'touchup-cli', 'touchup/fusion-worker-cli', 'model-access-worker',
  // Imported by the Mac app's agent, the Linux host, and deploy/companion.
  'companion-runtime', 'lan-addresses', 'lan-transport',
].map(name => `${COMPANION}/${name}.js`);

async function entries(root) {
  const exported = await Promise.all(PACKAGES.map(async name => {
    const manifest = JSON.parse(await readFile(join(root, name, 'package.json'), 'utf8'));
    return Object.values(manifest.exports).map(value => join(name, value.import));
  }));
  return [...new Set([...ENTRIES, ...exported.flat()])].sort();
}
const bundled = name => name.replace(/^packages\//, '').replace(/^services\//, '').replace('/dist/', '-').replace(/\.js$/, '').replaceAll('/', '-');

/** The installed package that holds file. */
async function owner(file) {
  for (let dir = dirname(file); dir !== dirname(dir); dir = dirname(dir)) {
    const text = await readFile(join(dir, 'package.json'), 'utf8').catch(() => undefined);
    const manifest = text && JSON.parse(text);
    if (manifest?.name && manifest.version) return {dir, ...manifest};
  }
  throw new Error(`No package.json owns ${file}`);
}

/** Each workspace package installs its own zod. One copy serves them all when the version is the same and it has no dependencies. */
function shareIdenticalPackages() {
  const first = new Map();
  return {name: 'share-identical-packages', setup(build) {
    build.onResolve({filter: /^[^./]/}, async ({path, kind, resolveDir, importer, pluginData}) => {
      if (pluginData?.shared || path.startsWith('node:')) return undefined;
      const found = await build.resolve(path, {kind, resolveDir, importer, pluginData: {...pluginData, shared: true}});
      if (found.external || found.errors.length || found.namespace !== 'file' || !found.path.includes('/node_modules/')) return found;
      const {dir, name, version, dependencies = {}} = await owner(found.path);
      if (Object.keys(dependencies).length) return found;
      const key = `${name}@${version}`;
      if (!first.has(key)) first.set(key, dir);
      return {...found, path: join(first.get(key), relative(dir, found.path))};
    });
  }};
}

/** Modules move into one folder, so each one's import.meta.url is written as the path it was compiled to. */
const keepModulePaths = root => ({name: 'keep-module-paths', setup(build) {
  build.onLoad({filter: /\.m?js$/}, async ({path}) => {
    const text = await readFile(path, 'utf8');
    if (!text.includes('import.meta.url')) return undefined;
    const name = relative(root, path);
    if (name.includes('node_modules/')) throw new Error(`${name} reads files beside itself, which a bundle would break.`);
    return {contents: text.replaceAll('import.meta.url', `new URL(${JSON.stringify(relative(BUNDLE, name))}, import.meta.url).href`), loader: 'js'};
  });
}});

/**
 * Node.js gives import() of a CommonJS package its named exports; esbuild's split bundle gives only the default one.
 * This adds the names Node.js finds, so a lazy import works the same here as in development.
 */
const keepCommonJsNames = {name: 'keep-commonjs-names', setup(build) {
  build.onResolve({filter: /^[^./]/}, async ({path, kind, resolveDir, importer, pluginData}) => {
    if (kind !== 'dynamic-import' || pluginData?.named || path.startsWith('node:')) return undefined;
    const found = await build.resolve(path, {kind, resolveDir, importer, pluginData: {...pluginData, named: true}});
    if (found.external || found.errors.length || !found.path.includes('/node_modules/')) return found;
    const loaded = await import(pathToFileURL(found.path));
    const names = Object.keys(loaded).filter(name => name !== 'default' && name !== 'module.exports');
    const commonJs = loaded.default != null && names.every(name => loaded.default[name] === loaded[name]);
    return commonJs ? {path: found.path, namespace: 'commonjs-names', pluginData: names} : found;
  });
  build.onLoad({filter: /.*/, namespace: 'commonjs-names'}, ({path, pluginData: names}) => ({
    contents: `import module from ${JSON.stringify(path)};\nexport default module;\n${names.map(name => `export const ${name} = module[${JSON.stringify(name)}];`).join('\n')}\n`,
    resolveDir: dirname(path),
  }));
}};

/** also: more compiled files to keep at their path. The apps need none; it lets the whole test suite run on bundled code. */
export async function bundle(root = ROOT, also = []) {
  root = realpathSync(root); // esbuild names files by their real path (macOS: /var is /private/var)
  const {build} = await import('esbuild');
  const names = [...new Set([...await entries(root), ...also])];
  await rm(join(root, BUNDLE), {recursive: true, force: true});
  const {metafile} = await build({
    absWorkingDir: root,
    entryPoints: Object.fromEntries(names.map(name => [bundled(name), name])),
    outdir: join(root, BUNDLE), entryNames: '[name]', chunkNames: '[name]-[hash]',
    bundle: true, splitting: true, format: 'esm', platform: 'node', target: 'node24',
    // Names are kept, so a stack trace still says which function failed. Licence texts stay in node_modules.
    minifyWhitespace: true, minifySyntax: true, legalComments: 'none',
    // Bundled CommonJS packages still require Node.js built-ins.
    banner: {js: 'import{createRequire as __createRequire}from"node:module";const require=__createRequire(import.meta.url);'},
    plugins: [keepModulePaths(root), keepCommonJsNames, shareIdenticalPackages()],
    metafile: true, logLevel: 'warning',
  });
  for (const name of names) {
    const file = `${BUNDLE}/${bundled(name)}.js`, from = relative(dirname(name), file);
    const specifier = JSON.stringify(from.startsWith('.') ? from : `./${from}`);
    const hasDefault = metafile.outputs[file].exports.includes('default');
    await writeFile(join(root, name), `export * from ${specifier};\n${hasDefault ? `export {default} from ${specifier};\n` : ''}`);
  }
  return {names, metafile};
}

const LICENCE = /^(?:licen[cs]e|copying|notice|copyright)/i;
/** Leaves, of each package, the bundle and the files in ENTRIES; of each dependency, its package.json and licence. */
export async function slim(root = ROOT) {
  root = realpathSync(root);
  if (!existsSync(join(root, BUNDLE))) throw new Error('Bundle the companion before removing the code it replaces.');
  const kept = new Set((await entries(root)).map(name => join(root, name)));
  const sweep = async (directory, keep) => {
    for (const entry of await readdir(directory, {withFileTypes: true})) {
      const path = join(directory, entry.name);
      // Links between the workspace packages stay; .bin holds links to dependencies' own commands.
      if (entry.isDirectory()) await (entry.name === '.bin' ? rm(path, {recursive: true}) : sweep(path, keep));
      else if (!entry.isSymbolicLink() && !keep(path, entry.name)) await rm(path);
    }
    if (!(await readdir(directory)).length) await rmdir(directory);
  };
  for (const name of PACKAGES) {
    const folder = join(root, name);
    for (const source of ['src', 'scripts']) await rm(join(folder, source), {recursive: true, force: true});
    await sweep(join(folder, 'dist'), path => path.startsWith(join(root, BUNDLE) + '/') || kept.has(path));
    if (existsSync(join(folder, 'node_modules'))) await sweep(join(folder, 'node_modules'), (_, file) => file === 'package.json' || LICENCE.test(file));
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [option, ...rest] = process.argv.slice(2);
  if (rest.length || (option !== undefined && option !== '--slim')) throw new Error('usage: bundle.mjs [--slim]');
  if (option) await slim();
  else {
    const {names, metafile} = await bundle();
    console.log(`Bundled ${Object.keys(metafile.inputs).length} files into ${Object.keys(metafile.outputs).length}, behind ${names.length} entry files.`);
  }
}
