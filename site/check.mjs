// Static checks for the docs site (site/public). Run: node site/check.mjs
import {readFileSync, existsSync, readdirSync} from 'node:fs';
import {join, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), 'public');
const failures = [];
// Outside links and images: fonts, the printer MCP servers' docs sites (Counterpart's printing backend), their npm and
// GitHub pages, and the two starter projects (their MakerWorld pages and the scan rig's preview image, which the apps load
// from the same address).
const PUBLIC = /^https:\/\/(fonts\.(googleapis|gstatic)\.com(\/|$)|dmontgomery40\.github\.io\/(bambu-printer-mcp|mcp-3D-printer-server)\/|www\.npmjs\.com\/package\/(bambu-printer-mcp|mcp-3d-printer-server)$|github\.com\/DMontgomery40\/(bambu-printer-mcp|mcp-3D-printer-server|scan-to-make)(\/issues(\/new\/choose)?)?$|makerworld\.com\/en\/models\/(1531561|198362-vernier-caliper-ruler-two-lengths#profileId-232006)$)/;
const RELEASE_LINKS = new Set([
  'https://github.com/DMontgomery40/scan-to-make/releases/download/v2.0-beta.8/Counterpart-202611170622.zip',
  'https://github.com/DMontgomery40/scan-to-make/releases/download/v2.0-beta.8/Counterpart-android.apk',
  'https://github.com/DMontgomery40/scan-to-make/releases/download/v2.0-beta.8/Counterpart-linux-amd64.deb',
  'https://github.com/DMontgomery40/scan-to-make/releases/download/v2.0-beta.8/Counterpart-linux-x86_64.AppImage',
  'https://github.com/DMontgomery40/scan-to-make/releases/tag/v2.0-beta.8',
  'https://github.com/DMontgomery40/scan-to-make/releases/download/v2.0-beta.7/Counterpart-202611151935.zip',
  'https://github.com/DMontgomery40/scan-to-make/releases/download/v2.0-beta.7/Counterpart-android.apk',
  'https://github.com/DMontgomery40/scan-to-make/releases/download/v2.0-beta.7/Counterpart-linux-amd64.deb',
  'https://github.com/DMontgomery40/scan-to-make/releases/download/v2.0-beta.7/Counterpart-linux-x86_64.AppImage',
  'https://github.com/DMontgomery40/scan-to-make/releases/tag/v2.0-beta.7',
  'https://github.com/DMontgomery40/scan-to-make/releases/download/v2.0-beta.6/Counterpart-android.apk',
  'https://github.com/DMontgomery40/scan-to-make/releases/download/v2.0-beta.6/Counterpart-linux-amd64.deb',
  'https://github.com/DMontgomery40/scan-to-make/releases/download/v2.0-beta.6/Counterpart-linux-x86_64.AppImage',
  'https://github.com/DMontgomery40/scan-to-make/releases/tag/v2.0-beta.6',
]);
const fail = message => failures.push(message);
const pages = readdirSync(root).filter(name => name.endsWith('.html'));
const ids = Object.fromEntries(pages.map(page => [page, new Set([...readFileSync(join(root, page), 'utf8').matchAll(/\sid="([^"]+)"/g)].map(m => m[1]))]));

// Links the iPhone app opens (CounterpartKit Seams.swift, SettingsView.swift) and the reporting guide must keep working.
for (const [page, id] of [['help.html', 'scan'], ['help.html', 'setup'], ['help.html', 'report'], ['help.html', 'privacy']]) {
  if (!ids[page]?.has(id)) fail(`the app links to ${page}#${id}, which is missing`);
}

for (const page of pages) {
  const html = readFileSync(join(root, page), 'utf8');
  if (!/<html lang="en">/.test(html)) fail(`${page}: no lang`);
  if (!/<title>[^<]+<\/title>/.test(html)) fail(`${page}: no title`);
  if (!/<meta name="description" content="[^"]+">/.test(html)) fail(`${page}: no description`);
  if (page !== '404.html' && (html.match(/<h1[\s>]/g) ?? []).length !== 1) fail(`${page}: needs exactly one h1`);
  if (/Scan to Make/.test(html)) fail(`${page}: still says Scan to Make`);
  for (const [, href] of html.matchAll(/href="([^"]+)"/g)) {
    if (/^(https?:|mailto:)/.test(href)) {
      if (!/^https:\/\/(testflight\.apple\.com\/join\/S4tExVzp$|github\.com\/DMontgomery40\/scan-to-make\/(blob\/30e3afdd\/deploy\/companion\/README\.md|releases\/download\/v2\.0-beta\.6\/Counterpart-202611061933\.zip)|fonts\.(googleapis|gstatic)\.com|dmontgomery40\.github\.io\/(bambu-printer-mcp|mcp-3D-printer-server)\/|makerworld\.com\/en\/models\/1531561)/.test(href) && !PUBLIC.test(href) && !RELEASE_LINKS.has(href)) fail(`${page}: outside link not on the public list: ${href}`);
      continue;
    }
    const [file, hash] = href.replace(/^\//, '').split('#');
    const target = file === '' || file === './' ? (file === '' && !href.startsWith('/') ? page : 'index.html') : file;
    if (!existsSync(join(root, target))) { fail(`${page}: missing file ${href}`); continue; }
    if (hash && !ids[target]?.has(hash)) fail(`${page}: missing anchor ${href}`);
  }
  for (const [tag] of html.matchAll(/<img\b[^>]*>/g)) {
    const src = tag.match(/src="([^"]*)"/)?.[1];
    if (src && /^https:/.test(src)) { if (!PUBLIC.test(src)) fail(`${page}: outside image not on the public list: ${src}`); }
    else if (src && !existsSync(join(root, src.replace(/^\//, '')))) fail(`${page}: missing image ${src}`);
    if (!/\salt="/.test(tag)) fail(`${page}: image without alt: ${src}`);
    if (src && !/width="\d+" height="\d+"/.test(tag)) fail(`${page}: image without width and height: ${src}`);
  }
  // Link previews (X, iMessage, Slack, Discord): every page but the 404 carries the full Open Graph and X card set, and
  // its card image is a local 1200x630 PNG matching the declared size.
  if (page !== '404.html') {
    const meta = Object.fromEntries([...html.matchAll(/<meta (?:property|name)="((?:og|twitter):[^"]+)" content="([^"]*)">/g)].map(m => [m[1], m[2]]));
    for (const key of ['og:type', 'og:site_name', 'og:url', 'og:title', 'og:description', 'og:image', 'og:image:width', 'og:image:height', 'og:image:alt', 'twitter:card', 'twitter:title', 'twitter:description', 'twitter:image', 'twitter:image:alt']) {
      if (!meta[key]) fail(`${page}: no ${key}`);
    }
    if (meta['twitter:card'] && meta['twitter:card'] !== 'summary_large_image') fail(`${page}: twitter:card is ${meta['twitter:card']}`);
    if (meta['og:url'] && !/^https:\/\/counterpart\.dtmont\.com\//.test(meta['og:url'])) fail(`${page}: og:url is off the site: ${meta['og:url']}`);
    if (meta['twitter:image'] !== meta['og:image']) fail(`${page}: twitter:image and og:image differ`);
    if (meta['og:image']) {
      const file = meta['og:image'].match(/^https:\/\/counterpart\.dtmont\.com\/(.+\.png)$/)?.[1];
      if (!file) fail(`${page}: og:image is not a PNG on the site: ${meta['og:image']}`);
      else if (!existsSync(join(root, file))) fail(`${page}: og:image missing ${file}`);
      else {
        const png = readFileSync(join(root, file));
        const [width, height] = [png.readUInt32BE(16), png.readUInt32BE(20)];
        if (width !== 1200 || height !== 630 || meta['og:image:width'] !== String(width) || meta['og:image:height'] !== String(height)) fail(`${page}: ${file} is ${width}x${height}; the card needs 1200x630 and matching og:image size`);
      }
    }
  }
  for (const [, controls] of html.matchAll(/aria-controls="([^"]+)"/g)) if (!ids[page].has(controls)) fail(`${page}: tab controls missing ${controls}`);
}

// Every text colour pair meets WCAG AA (4.5:1) in both palettes.
const css = readFileSync(join(root, 'styles.css'), 'utf8');
const palette = block => Object.fromEntries([...block.matchAll(/--([a-z-]+):\s*(#[0-9a-f]{6})/g)].map(m => [m[1], m[2]]));
const light = palette(css.slice(css.indexOf(':root {'), css.indexOf('@media (prefers-color-scheme: dark)')));
const dark = {...light, ...palette(css.slice(css.indexOf('@media (prefers-color-scheme: dark)'), css.indexOf('* { box-sizing')))};
const luminance = hex => {
  const [r, g, b] = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255).map(c => c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const ratio = (a, b) => { const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
for (const [name, colours] of [['light', light], ['dark', dark]]) {
  for (const text of ['ink', 'ink-soft', 'orange-ink']) for (const ground of ['bed', 'sheet']) {
    const value = ratio(colours[text], colours[ground]);
    if (value < 4.5) fail(`${name}: ${text} on ${ground} is ${value.toFixed(2)}:1`);
  }
  // The Compare table's tinted Counterpart column holds text too.
  for (const text of ['ink', 'ink-soft', 'orange-ink']) {
    const value = ratio(colours[text], colours['orange-wash']);
    if (value < 4.5) fail(`${name}: ${text} on orange-wash is ${value.toFixed(2)}:1`);
  }
  // Its yes / partly / no marks are graphics: 3:1 against the page and the sheet, and the check against its disc.
  for (const mark of ['yes', 'partly', 'no']) for (const ground of ['bed', 'sheet', 'orange-wash']) {
    const value = ratio(colours[mark], colours[ground]);
    if (value < 3) fail(`${name}: the ${mark} mark on ${ground} is ${value.toFixed(2)}:1`);
  }
  const glyph = ratio(colours['yes-glyph'], colours['yes']);
  if (glyph < 3) fail(`${name}: the check on the yes mark is ${glyph.toFixed(2)}:1`);
  const button = ratio('#ffffff', colours['button']);
  if (button < 4.5) fail(`${name}: white on the orange button is ${button.toFixed(2)}:1`);
}

if (failures.length) { console.error(failures.map(line => `✗ ${line}`).join('\n')); process.exit(1); }
console.log(`site: ${pages.length} pages pass`);
