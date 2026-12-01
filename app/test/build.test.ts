import { readdirSync, readFileSync, statSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/** `s` as a literal inside a RegExp: every metacharacter escaped, the backslash included. */
const escapeRegExp = (s: string) => s.replace(/[\\^$.*+?()[\]{}|/-]/g, '\\$&');

/** The text of the build's one inline `<tag>` element, found by plain string search (no HTML regex):
 * from the first opening tag to the first closing tag after it (where an HTML parser ends the element
 * too; the bundle's own code may mention the tag, so only the markup around the block is checked),
 * with no other such element before or after it. */
function inlineBlock(html: string, tag: 'script' | 'style'): string {
  const open = `<${tag}>`;
  const close = `</${tag}>`;
  const at = html.indexOf(open);
  expect(at).toBeGreaterThanOrEqual(0);
  const end = html.indexOf(close, at + open.length);
  expect(end).toBeGreaterThan(at);
  expect(html.slice(0, at).toLowerCase()).not.toContain(`<${tag}`);
  expect(html.slice(end + close.length).toLowerCase()).not.toContain(`<${tag}`);
  return html.slice(at + open.length, end);
}

describe('single-file build', () => {
  it('produces one self-contained HTML file within the size budget', () => {
    const f = 'dist/task-card.html';
    const html = readFileSync(f, 'utf8');
    expect(html.startsWith('<!doctype html>')).toBe(true);
    expect(statSync(f).size).toBeLessThanOrEqual(524288);
    expect(html).not.toMatch(/<script[^>]*\ssrc/i);
    expect(html).not.toMatch(/<link\s/i);
    expect(html).toContain('id="root"');
  });

  // No frame the card holds may navigate: this stops a previewed HTML page from leaving with data in
  // its URL (location.href, a meta refresh, a clicked link), which the frame's own CSP does not govern.
  it("sets frame-src 'none' exactly once, in the head, before any script", () => {
    const html = readFileSync('dist/task-card.html', 'utf8');
    const meta = `<meta http-equiv="Content-Security-Policy" content="frame-src 'none'">`;
    expect(html.split(meta)).toHaveLength(2);
    const at = html.indexOf(meta);
    expect(at).toBeGreaterThan(html.indexOf('<head>'));
    expect(at).toBeLessThan(html.indexOf('</head>'));
    expect(at).toBeLessThan(html.search(/<script/i));
  });

  it('loads the fonts from the static base, keeps the font notice, and writes the font files', () => {
    const html = readFileSync('dist/task-card.html', 'utf8');
    expect(html).not.toMatch(/data:font\//);
    expect(html).toContain('data-static="__FRONTIER_STATIC__"');
    const manifest = JSON.parse(readFileSync('dist/static/manifest.json', 'utf8')) as Record<string, string>;
    for (const [name, w] of [['public-sans-400', 400], ['public-sans-600', 600], ['public-sans-700', 700]] as const) {
      expect(manifest[name]).toMatch(new RegExp(`^${escapeRegExp(name)}\\.[0-9a-f]{12}\\.woff2$`));
      expect(html).toMatch(new RegExp(`font-family:'Public Sans';font-style:normal;font-weight:${w};[^}]*url\\(__FRONTIER_STATIC__/${escapeRegExp(manifest[name]!)}\\)`));
      expect(statSync(`dist/static/${manifest[name]}`).size).toBeGreaterThan(1000);
    }
    expect(manifest['ibm-plex-mono-400']).toMatch(/^ibm-plex-mono-400\.[0-9a-f]{12}\.woff2$/);
    expect(manifest['OFL-1.1']).toMatch(/^OFL-1\.1\.[0-9a-f]{12}\.txt$/);
    const ofl = readFileSync('LICENSES/OFL-1.1.txt', 'utf8');
    expect(html).toContain(ofl.split('\n')[0]);
    // OFL 1.1 condition 2: every copy carries the copyright lines and the license text.
    expect(html).toContain(ofl);
    expect(html).toContain('SIL OPEN FONT LICENSE Version 1.1');
    expect(html).toContain('PERMISSION & CONDITIONS');
    expect(html).toContain('Copyright 2015 The Public Sans Project Authors');
    expect(html).toContain('Copyright 2017 IBM Corp.');
    const css = inlineBlock(html, 'style');
    expect(css).not.toMatch(/url\((?!__FRONTIER_STATIC__\/)/);
  });

  // MIT: every copy carries the copyright line and the permission notice; Apache-2.0: recipients get a copy of
  // the license. Minifying drops the libraries' own headers, so the card's script opens with a /*! banner
  // naming every bundled library (build.mjs checks the list against the bundle), with the MIT text; the MCP
  // SDK's 12 KB license file is served beside the card, unmodified, and the banner points at it.
  it('opens the card script with the notice of every bundled library, and serves the MCP license beside it', () => {
    const html = readFileSync('dist/task-card.html', 'utf8');
    const js = inlineBlock(html, 'script');
    expect(js.startsWith('/*!')).toBe(true);
    const banner = js.slice(0, js.indexOf('*/'));
    // The card's bundle is minified and partly stubbed, so its banner must not call it unmodified.
    expect(banner.split('\n')[1]).toMatch(/^Third-party components bundled in this file\. The build minifies them/);
    expect(banner).toContain('Apache License 2.0 for new and relicensed contributions, MIT for those not yet relicensed');
    expect(banner).toContain('CC-BY-4.0 for documentation other than specifications');
    const version = (n: string) => (JSON.parse(readFileSync(`node_modules/${n}/package.json`, 'utf8')) as { version: string }).version;
    const mcp = 'Copyright (c) 2024-2025 Model Context Protocol a Series of LF Projects, LLC.';
    const top: [string, string][] = [
      ['preact', 'Copyright (c) 2015-present Jason Miller'],
      ['zod', 'Copyright (c) 2025 Colin McDonnell'],
      ['valibot', 'Copyright (c) Fabian Hiller'],
      ['pkce-challenge', 'Copyright (c) 2019'],
      ['@modelcontextprotocol/ext-apps', mcp],
      ['@modelcontextprotocol/client', mcp],
      ['@modelcontextprotocol/core', mcp],
    ];
    const notices = readFileSync('THIRD_PARTY_NOTICES.md', 'utf8');
    for (const [n, copyright] of top) {
      // Plain string checks: the name and version line, a License line, then the copyright line.
      const head = `${n} ${version(n)}\nLicense: `;
      const at = banner.indexOf(head);
      expect(at, n).toBeGreaterThanOrEqual(0);
      const licenseEnd = banner.indexOf('\n', at + head.length);
      expect(licenseEnd, n).toBeGreaterThan(at + head.length);
      expect(banner.startsWith(copyright, licenseEnd + 1), n).toBe(true);
      // A version bump must update THIRD_PARTY_NOTICES.md too.
      expect(notices, n).toContain(`${n} ${version(n)}`);
    }
    expect(banner).toContain('content-type (inlined in @modelcontextprotocol/client) 1.0.5\nLicense: MIT\nCopyright (c) 2015 Douglas Christopher Wilson');
    expect(banner).toContain('@cfworker/json-schema (inlined in @modelcontextprotocol/client) 4.1.1\nLicense: MIT\nCopyright (c) Jeremy Danyow');
    expect(banner).toContain(readFileSync('LICENSES/MIT.txt', 'utf8').trim());
    const manifest = JSON.parse(readFileSync('dist/static/manifest.json', 'utf8')) as Record<string, string>;
    expect(manifest['MCP-LICENSE']).toMatch(/^MCP-LICENSE\.[0-9a-f]{12}\.txt$/);
    expect(readFileSync(`dist/static/${manifest['MCP-LICENSE']}`, 'utf8')).toBe(readFileSync('node_modules/@modelcontextprotocol/client/LICENSE', 'utf8'));
    expect(banner).toContain(`__FRONTIER_STATIC__/${manifest['MCP-LICENSE']}`);
    expect(banner).not.toContain('TERMS AND CONDITIONS FOR USE'); // the Apache text is beside the card, not in it
  });

  // Any new runtime URL (a new dependency, a hard-coded endpoint) must be reviewed and added here.
  it('contains only the known library URL constants', () => {
    const html = readFileSync('dist/task-card.html', 'utf8');
    const found = [...new Set(html.match(/https?:\/\/[^"'`\\\s)<>,;]*/g) ?? [])].sort();
    expect(found).toEqual([
      'http://[${e}]',
      'http://json-schema.org/draft/2019-09/schema',
      'http://www.w3.org/1998/Math/MathML',
      'http://www.w3.org/1999/xhtml',
      'http://www.w3.org/2000/svg',
      'https://*.example.com',
      'https://github.com/cfworker',
      'https://github.com/uswds/public-sans',
      'https://json-schema.org/draft/2019-09/schema',
      'https://openfontlicense.org',
    ]);
  });

  // The browser frame feed and the host report derive their URLs from the task's view url: the
  // route paths are in the bundle, no host is (the whitelist above stays unchanged).
  it('builds the browser and host-report URLs from the view url, with no hard-coded host', () => {
    const html = readFileSync('dist/task-card.html', 'utf8');
    expect(html).toContain('/browser/frame');
    expect(html).toContain('/v1/connect/host-report');
    expect(html).not.toMatch(/https:\/\/[a-z0-9.-]*parallelfrontier/i);
  });

  it('writes the viewers as separate hashed files, none inlined, and no stray static files', () => {
    const html = readFileSync('dist/task-card.html', 'utf8');
    const manifest = JSON.parse(readFileSync('dist/static/manifest.json', 'utf8')) as Record<string, string>;
    for (const n of ['sheet', 'pdf', 'docx']) {
      expect(manifest[`viewer-${n}`]).toMatch(new RegExp(`^viewer-${escapeRegExp(n)}\\.[0-9a-f]{12}\\.js$`));
    }
    expect(html).not.toContain('__frontierViewers=');
    // The card loads the viewers by these hashed names (__VIEWER_FILES__), so each is in the card.
    for (const n of ['sheet', 'pdf', 'docx']) expect(html, n).toContain(manifest[`viewer-${n}`]);
    const listed = new Set([...Object.values(manifest), 'manifest.json']);
    for (const f of readdirSync('dist/static')) expect(listed.has(f), f).toBe(true);
  });

  it('starts every viewer file with a notice banner naming each bundled component', () => {
    const manifest = JSON.parse(readFileSync('dist/static/manifest.json', 'utf8')) as Record<string, string>;
    const want: Record<string, string[]> = {
      sheet: ['SheetJS Community Edition', 'Apache-2.0', 'SheetJS LLC', 'Apache License'],
      pdf: ['PDF.js', 'Apache-2.0', 'Mozilla Foundation', 'Apache License', 'OpenJPEG', 'Universite catholique de Louvain', 'Emscripten'],
      docx: ['mammoth', '@xmldom/xmldom', 'base64-js', 'buffer', 'dingbat-to-unicode', 'ieee754', 'isarray', 'jszip', 'pako', 'lop', 'option',
        'process', 'underscore', 'xmlbuilder', 'Permission is hereby granted', 'Redistribution and use', 'Neither the name of Fair Oaks Labs', 'Zlib'],
    };
    for (const [n, names] of Object.entries(want)) {
      const js = readFileSync(`dist/static/${manifest[`viewer-${n}`]}`, 'utf8');
      expect(js.startsWith('/*!'), n).toBe(true);
      const banner = js.slice(0, js.indexOf('*/'));
      for (const c of names) expect(banner, `${n}: ${c}`).toContain(c);
    }
  });
});
