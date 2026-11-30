import { build } from 'esbuild';
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const common = { absWorkingDir: root, bundle: true, minify: true, write: false, logLevel: 'warning' };

// The host SDK pulls in zod, which is far larger than the card needs when bundled whole.
// Trim what the card never uses: every non-English locale (~300 KB minified), the optional
// JIT schema compiler and the JSON-Schema-to-zod converter. The card only validates host
// messages with the default parser, so these paths are never reached.
const zodDir = String.raw`zod[\\/]v4[\\/]`;
const stubs = [
  [new RegExp(zodDir + String.raw`locales[\\/]index\.js$`), `export { default as en } from './en.js';`],
  [
    new RegExp(zodDir + String.raw`core[\\/]compile\.js$`),
    `export const INVALID = Symbol.for('zod.compile.invalid');
export class ZodCompileAsyncError extends Error {}
export class ZodCompileUnsupportedError extends Error {}
const off = () => { throw new Error('schema compiler is not bundled in the task card'); };
export const compile = off, withParser = off, compileFn = off;`,
  ],
  [
    new RegExp(zodDir + String.raw`classic[\\/]from-json-schema\.js$`),
    `export const fromJSONSchema = () => { throw new Error('not bundled in the task card'); };`,
  ],
  // JSON Schema export is a server-side concern; the card never asks a schema for its JSON form.
  [new RegExp(zodDir + String.raw`core[\\/]json-schema-processors\.js$`), `export const allProcessors = {}, toJSONSchema = () => { throw new Error("not bundled in the task card"); };`],
  [
    new RegExp(zodDir + String.raw`core[\\/]to-json-schema\.js$`),
    `const off = () => { throw new Error('JSON Schema export is not bundled in the task card'); };
export const createToJSONSchemaMethod = () => off, createStandardJSONSchemaMethod = () => off;
export const extractDefs = off, finalize = off, initializeContext = off, processSchema = off, handleUnrepresentable = off;`,
  ],
];
const trimZod = {
  name: 'trim-zod',
  setup(b) {
    for (const [filter, contents] of stubs) {
      b.onLoad({ filter }, (a) => ({ contents, resolveDir: dirname(a.path), loader: 'js' }));
    }
    // zod probes the user agent of one hosting platform before enabling its JIT path. The card
    // never uses the JIT path, so drop the probe (and the vendor name it embeds) from the bundle.
    b.onLoad({ filter: new RegExp(zodDir + String.raw`core[\\/]util\.js$`) }, (a) => {
      const src = readFileSync(a.path, 'utf8');
      const probe = /navigator\?\.userAgent\?\.includes\("[A-Za-z]+"\)/;
      if (!probe.test(src)) throw new Error('trim-zod: the user-agent probe moved; update scripts/build.mjs');
      return { contents: src.replace(probe, 'false'), resolveDir: dirname(a.path), loader: 'js' };
    });
  },
};

const css = await build({ ...common, entryPoints: ['app/src/card.css'] });

// Fonts are separate hashed files in dist/static, loaded from the static base the serving side
// fills in (see app/src/staticBase.ts): Public Sans 400/600/700 and IBM Plex
// Mono 400, latin subset, woff2, from the @fontsource packages. They are under the SIL Open Font
// License 1.1, which every copy must carry: LICENSES/OFL-1.1.txt (the copyright lines and the
// license text, verbatim) is written in full into a comment next to the faces.
const FONTS = [
  ['Public Sans', 400, '@fontsource/public-sans/files/public-sans-latin-400-normal.woff2'],
  ['Public Sans', 600, '@fontsource/public-sans/files/public-sans-latin-600-normal.woff2'],
  ['Public Sans', 700, '@fontsource/public-sans/files/public-sans-latin-700-normal.woff2'],
  ['IBM Plex Mono', 400, '@fontsource/ibm-plex-mono/files/ibm-plex-mono-latin-400-normal.woff2'],
];
// The latin subset's range, as @fontsource publishes it.
const LATIN =
  'U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD';
const STATIC = '__FRONTIER_STATIC__';
const staticDir = join(root, 'dist/static');
// Start clean so a stale hashed file from an earlier build is never vendored.
rmSync(staticDir, { recursive: true, force: true });
mkdirSync(staticDir, { recursive: true });
const manifest = {};
/** Write `bytes` into dist/static as `<name>.<sha256:12>.<ext>` and record it in the manifest. */
function emitStatic(name, ext, bytes) {
  const file = `${name}.${createHash('sha256').update(bytes).digest('hex').slice(0, 12)}.${ext}`;
  writeFileSync(join(staticDir, file), bytes);
  manifest[name] = file;
  return file;
}
const FONT_NAMES = ['public-sans-400', 'public-sans-600', 'public-sans-700', 'ibm-plex-mono-400'];
const oflText = readFileSync(join(root, 'LICENSES/OFL-1.1.txt'));
emitStatic('OFL-1.1', 'txt', oflText);
const fontCss =
  `/*!\nFonts: Public Sans and IBM Plex Mono, served next to this card under the license below.\n\n${oflText.toString('utf8').replaceAll('*/', '* /')}*/` +
  FONTS.map(([family, weight, file], i) => {
    const out = emitStatic(FONT_NAMES[i], 'woff2', readFileSync(join(root, 'node_modules', file)));
    return `@font-face{font-family:'${family}';font-style:normal;font-weight:${weight};font-display:swap;src:url(${STATIC}/${out}) format('woff2');unicode-range:${LATIN}}`;
  }).join('');


// The file viewers (sheet, PDF, Word) are separate hashed files the card loads on demand; each
// is an IIFE that registers itself on window.__frontierViewers. They are never inlined in the card.
// minify drops the libraries' own header comments, so each viewer file starts with a /*! banner that
// names every bundled component with its license and copyright line, then the license texts once.
const VIEWERS = ['sheet', 'pdf', 'docx'];
const COMPONENTS = {
  sheet: [['SheetJS Community Edition (xlsx)', '0.20.3', 'Apache-2.0', 'Copyright (C) 2012-present SheetJS LLC']],
  pdf: [
    ['PDF.js (pdfjs-dist)', '4.10.38', 'Apache-2.0', 'Copyright 2024 Mozilla Foundation'],
    // pdf.worker.mjs inlines an Emscripten build of OpenJPEG (./external/openjpeg/openjpeg.js).
    ['OpenJPEG (Emscripten build, as inlined by PDF.js)', '', 'OpenJPEG-BSD-2-Clause', 'Copyright (c) 2002-2014, Universite catholique de Louvain (UCL), Belgium; and the other OpenJPEG authors, listed in the license text below'],
    ['Emscripten runtime (in the OpenJPEG build)', '', 'MIT', 'Copyright (c) 2010-2014 Emscripten authors, see AUTHORS file.'],
  ],
  docx: [
    ['mammoth', '1.13.0', 'BSD-2-Clause', 'Copyright (c) 2013, Michael Williamson'],
    ['@xmldom/xmldom', '0.8.6', 'MIT', 'Copyright 2019 - present Christopher J. Brody and other contributors; Copyright 2012 - 2017 @jindw <jindw@xidea.org> and other contributors'],
    ['base64-js', '1.5.1', 'MIT', 'Copyright (c) 2014 Jameson Little'],
    ['buffer', '4.9.1', 'MIT', 'Copyright (c) Feross Aboukhadijeh, and other contributors.'],
    ['dingbat-to-unicode', '1.0.2', 'BSD-2-Clause', 'Copyright (c) 2021, Michael Williamson'],
    ['ieee754', '1.1.8', 'BSD-3-Clause', 'Copyright (c) 2008, Fair Oaks Labs, Inc.'],
    ['isarray', '1.0.0', 'MIT', 'Copyright (c) 2013 Julian Gruber <julian@juliangruber.com>'],
    ['jszip', '3.7.1', 'MIT (chosen from MIT OR GPL-3.0-or-later)', 'Copyright (c) 2009-2016 Stuart Knightley, David Duponchel, Franz Buchinger, Antonio Afonso'],
    // Not a header entry of mammoth.browser.js: it sits inside jszip's module.
    ['pako (inside jszip)', '1.0.11', 'MIT AND Zlib', 'Copyright (C) 2014-2017 by Vitaly Puzrin and Andrei Tuputcyn; zlib: Copyright (C) 1995-2013 Jean-loup Gailly and Mark Adler', 'nested'],
    ['lop', '0.4.2', 'BSD-2-Clause', 'Copyright (c) 2013, Michael Williamson'],
    ['option', '0.2.4', 'BSD-2-Clause', 'Copyright (c) 2013, Michael Williamson'],
    ['process', '0.11.9', 'MIT', 'Copyright (c) 2013 Roman Shtylman <shtylman@gmail.com>'],
    ['underscore', '1.13.1', 'MIT', 'Copyright (c) 2009-2021 Jeremy Ashkenas, Julian Gonggrijp, and DocumentCloud and Investigative Reporters & Editors'],
    ['xmlbuilder', '10.0.0', 'MIT', 'Copyright (c) 2013 Ozgur Ozcitak'],
  ],
};
// The MCP SDK's license file (MIT and Apache-2.0 texts with its transition note) is 12 KB: it is served
// beside the card, unmodified, the way the font license is, and the card's banner points at it.
const MCP_LICENSE_FILE = emitStatic('MCP-LICENSE', 'txt', readFileSync(join(root, 'node_modules/@modelcontextprotocol/client/LICENSE')));
// License texts, each written once per file that needs it. The MIT and BSD files hold the
// permission text; the copyright lines are the ones listed above them.
const LICENSE_TEXT = {
  MIT: () => readFileSync(join(root, 'LICENSES/MIT.txt'), 'utf8'),
  'BSD-2-Clause': () => readFileSync(join(root, 'LICENSES/BSD-2-Clause.txt'), 'utf8'),
  'BSD-3-Clause': () => readFileSync(join(root, 'LICENSES/ieee754-BSD-3-Clause.txt'), 'utf8'),
  'OpenJPEG-BSD-2-Clause': () => readFileSync(join(root, 'LICENSES/OpenJPEG-BSD-2-Clause.txt'), 'utf8'),
  Zlib: () => readFileSync(join(root, 'LICENSES/Zlib.txt'), 'utf8'),
  'MCP-transition': () =>
    `The MCP SDK's license file (its MIT and Apache-2.0 texts and its transition note) is served beside this card, unmodified: ${STATIC}/${MCP_LICENSE_FILE}`,
  'Apache-2.0': (name) => readFileSync(join(root, 'node_modules', name === 'sheet' ? 'xlsx' : 'pdfjs-dist', 'LICENSE'), 'utf8'),
};
// The Word viewer's component list must match the module header of mammoth's browser build.
{
  const header = readFileSync(join(root, 'node_modules/mammoth/mammoth.browser.js'), 'utf8').split('\n')
    .map((l) => /^\/\/ Module: (.+)@([^@\s]+)$/.exec(l)).filter(Boolean).map((m) => `${m[1]}@${m[2]}`).sort();
  const listed = COMPONENTS.docx.filter((c) => c[4] !== 'nested').map((c) => `${c[0]}@${c[1]}`).sort();
  if (JSON.stringify(header) !== JSON.stringify(listed)) {
    throw new Error(`COMPONENTS.docx is out of date with mammoth.browser.js.\nheader: ${header.join(', ')}\nlisted: ${listed.join(', ')}`);
  }
}
/** A /*! banner naming every component in `parts` with its license and copyright line, then the
 *  license texts once. `name` picks the Apache-2.0 text (a viewer's own LICENSE file). */
function licenseBanner(parts, name, intro = 'Third-party components bundled in this file, unmodified:') {
  const ids = [...new Set(parts.flatMap(([, , lic]) => lic.match(/MCP-transition|Apache-2\.0|OpenJPEG-BSD-2-Clause|BSD-2-Clause|BSD-3-Clause|Zlib|MIT/g)))];
  const head = parts.map(([n, v, lic, c]) => `${n}${v ? ` ${v}` : ''}\nLicense: ${lic}\n${c}`).join('\n\n');
  const texts = ids.map((id) => `----- ${id} -----\n${LICENSE_TEXT[id](name).trim()}`).join('\n\n');
  const body = `${intro}\n\n${head}\n\n${texts}`;
  return `/*!\n${body.replaceAll('*/', '* /')}\n*/`;
}
const viewerBanner = (name) => licenseBanner(COMPONENTS[name], name);

// Every third-party package bundled into the card itself, whose notice must travel with every copy. The
// list is checked against esbuild's metafile after the build: a package bundled but not listed (or listed
// but no longer bundled) fails the build. 'nested' marks a library another package's build inlines.
// Top-level versions are the installed ones, and each copyright line must still be in the package's own
// license file (`check` overrides the text looked for).
const pkgDir = (n) => join(root, 'node_modules', n);
const installed = (n) => JSON.parse(readFileSync(join(pkgDir(n), 'package.json'), 'utf8')).version;
const licenseFile = (n) => readFileSync(join(pkgDir(n), readdirSync(pkgDir(n)).find((f) => /^licen[cs]e/i.test(f))), 'utf8');
// The MCP SDK packages share one license file, mid-transition: new and relicensed contributions are Apache-2.0,
// contributions not yet relicensed stay MIT, documentation other than specifications is CC-BY-4.0. (No literal "Apache-2.0" in the label:
// licenseBanner would then inline a 12 KB Apache text the file beside the card already carries.)
const MCP = 'MCP-transition (Apache License 2.0 for new and relicensed contributions, MIT for those not yet relicensed, CC-BY-4.0 for documentation other than specifications; the full file is served beside this card)';
const MCP_COPYRIGHT = 'Copyright (c) 2024-2025 Model Context Protocol a Series of LF Projects, LLC.';
const CARD_INTRO = 'Third-party components bundled in this file. The build minifies them and replaces zod modules the card '
  + 'never uses (non-English locales, the JIT schema compiler, JSON Schema conversion, a user-agent probe) with stubs:';
const CARD_COMPONENTS = [
  ['preact', installed('preact'), 'MIT', 'Copyright (c) 2015-present Jason Miller'],
  ['zod', installed('zod'), 'MIT', 'Copyright (c) 2025 Colin McDonnell'],
  ['valibot', installed('valibot'), 'MIT', 'Copyright (c) Fabian Hiller'],
  ['pkce-challenge', installed('pkce-challenge'), 'MIT',
    'Copyright (c) 2019 (the package license names no holder; its author is crouchcd)', { check: 'Copyright (c) 2019' }],
  ['@modelcontextprotocol/ext-apps', installed('@modelcontextprotocol/ext-apps'), MCP, MCP_COPYRIGHT],
  ['@modelcontextprotocol/client', installed('@modelcontextprotocol/client'), MCP, MCP_COPYRIGHT],
  ['@modelcontextprotocol/core', installed('@modelcontextprotocol/core'), MCP, MCP_COPYRIGHT],
  ['content-type (inlined in @modelcontextprotocol/client)', '1.0.5', 'MIT', 'Copyright (c) 2015 Douglas Christopher Wilson',
    { nested: '/content-type@1.0.5/' }],
  ['@cfworker/json-schema (inlined in @modelcontextprotocol/client)', '4.1.1', 'MIT',
    'Copyright (c) Jeremy Danyow (named as its author; the package ships no license file)', { nested: '/@cfworker+json-schema@4.1.1/' }],
];
{
  const clientDist = readdirSync(join(pkgDir('@modelcontextprotocol/client'), 'dist'))
    .filter((f) => f.endsWith('.mjs')).map((f) => readFileSync(join(pkgDir('@modelcontextprotocol/client'), 'dist', f), 'utf8')).join('\n');
  const mcpLicense = licenseFile('@modelcontextprotocol/client');
  for (const [n, , lic, copyright, opt = {}] of CARD_COMPONENTS) {
    if (opt.nested) {
      if (!clientDist.includes(opt.nested)) throw new Error(`CARD_COMPONENTS: ${n} is no longer inlined at that version`);
      continue;
    }
    const text = licenseFile(n);
    if (!text.includes(opt.check ?? copyright)) throw new Error(`CARD_COMPONENTS: the copyright line for ${n} no longer matches its license file`);
    if (lic === MCP && text !== mcpLicense) throw new Error(`CARD_COMPONENTS: ${n}'s license file differs from the client's`);
  }
}
for (const name of VIEWERS) {
  const r = await build({ ...common, entryPoints: [`app/viewers/${name}.ts`], format: 'iife', target: 'es2022',
    define: { 'process.env.NODE_ENV': '"production"' }, banner: { js: viewerBanner(name) } });
  emitStatic(`viewer-${name}`, 'js', Buffer.from(r.outputFiles[0].contents));
}

const js = await build({
  ...common,
  plugins: [trimZod],
  entryPoints: ['app/src/main.tsx'],
  format: 'iife',
  target: 'es2022',
  jsx: 'automatic',
  jsxImportSource: 'preact',
  // Not "unmodified": the card's bundle is minified and trimZod stubs out some zod modules.
  banner: { js: licenseBanner(CARD_COMPONENTS, 'card', CARD_INTRO) },
  metafile: true,
  define: {
    'process.env.NODE_ENV': '"production"',
    __VIEWER_FILES__: JSON.stringify(Object.fromEntries(VIEWERS.map((n) => [n, manifest[`viewer-${n}`]]))),
  },
});
{
  const bundled = new Set(Object.entries(Object.values(js.metafile.outputs)[0].inputs)
    .filter(([, i]) => i.bytesInOutput > 0)
    .map(([path]) => [...path.matchAll(/node_modules\/((?:@[^/]+\/)?[^/]+)/g)].at(-1)?.[1])
    .filter(Boolean));
  const listed = new Set(CARD_COMPONENTS.filter((c) => !c[4]?.nested).map((c) => c[0]));
  const diff = [...bundled].filter((n) => !listed.has(n)).concat([...listed].filter((n) => !bundled.has(n)));
  if (diff.length) throw new Error(`CARD_COMPONENTS is out of date with the card bundle: ${diff.join(', ')}`);
}
const jsText = js.outputFiles[0].text.replace(/<\/script/gi, '<\\/script');
const cssText = (fontCss + css.outputFiles[0].text).replace(/<\/style/gi, '<\\/style');
const html = readFileSync(join(root, 'app/index.html'), 'utf8')
  .replace('<!--CSS-->', () => `<style>${cssText}</style>`)
  .replace('<!--JS-->', () => `<script>${jsText}</script>`);

mkdirSync(join(root, 'dist'), { recursive: true });
const out = join(root, 'dist/task-card.html');
// Write then rename so a concurrent reader never sees a half-written file.
const tmp = `${out}.${process.pid}.tmp`;
writeFileSync(tmp, html);
renameSync(tmp, out);
writeFileSync(join(staticDir, 'manifest.json'), JSON.stringify(manifest, null, 1));
console.log(`dist/task-card.html ${Buffer.byteLength(html)} bytes; static files: ${Object.values(manifest).join(', ')}`);
