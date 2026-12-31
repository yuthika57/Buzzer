#!/usr/bin/env node
// Leftover-colour check.
//
// Finds raw colours that should be semantic tokens: Tailwind palette utilities
// (bg-slate-800, hover:text-white, ...), arbitrary colour values, hex/rgb()/hsl()
// literals, named colours in style objects, literal JSX colour attributes,
// index.html colour literals, and palette classes inside CSS @apply.
//
//   node scripts/check-colors.mjs            blocking: exit 1 if anything is found
//   node scripts/check-colors.mjs --report   report-only: list hits, always exit 0
//   node scripts/check-colors.mjs --quiet    totals per app only
//
// A line containing `check-colors: allow` is skipped (for third-party props that
// genuinely need a literal colour; give the reason in the comment).
// CSS files are otherwise exempt: that is where tokens are defined.

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const APPS = ['host', 'player', 'admin'];
const SKIP_DIRS = new Set(['node_modules', 'dist', '.vite', 'coverage']);

const PALETTE =
  'slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose|white|black';
// Longer alternatives first so `ring-offset` wins over `ring`, `border-t` over `border`.
const UTILITY =
  'ring-offset|border-[xytrbl]|border|bg|text|ring|outline|from|via|to|fill|stroke|divide|placeholder|accent|decoration|shadow|caret';
// Anchored at a class boundary (start, whitespace, quote, or the `:` ending a variant),
// optionally `!` (important) and `-` (negative). A plain \b would treat the hyphen in
// `bg-accent-cyan` as a boundary and flag the token class `accent-cyan`.
const PALETTE_CLASS = new RegExp(
  `(?:^|[\\s'"\`:])!?-?(?:${UTILITY})-(?:${PALETTE})(?=$|[-/\\s'"\`])`,
);
const ARBITRARY = /-\[(?:#|rgba?\(|hsla?\()/;
const HEX = /(?:^|[\s'"`(,:])#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})(?=$|[\s'"`),;])/;
const COLOR_FN = /\b(?:rgba?|hsla?)\(/;
const NAMED =
  'red|white|black|blue|green|yellow|orange|purple|pink|gray|grey|silver|gold|navy|teal|maroon|lime|aqua|cyan|magenta|brown|violet|indigo';
const STYLE_NAMED = new RegExp(
  `\\b(?:color|background|backgroundColor|borderColor|fill|stroke|outlineColor)\\s*:\\s*['"\`](?:${NAMED})['"\`]`,
);
const JSX_ATTR = /\b(?:fill|stroke|color|bgColor|fgColor)\s*=\s*["']([^"']*)["']/g;
const JSX_ATTR_OK = /^(?:currentColor|none|var\(--[\w-]+\))$/;
const HTML_THEME_COLOR = /<meta[^>]+name=["']theme-color["']/i;
const HTML_STYLE = new RegExp(
  `style=["'][^"']*(?:#[0-9a-fA-F]{3,8}\\b|\\b(?:rgba?|hsla?)\\(|:\\s*(?:${NAMED})\\b)`,
  'i',
);

function scanLine(line, kind) {
  if (line.includes('check-colors: allow')) return [];
  const hits = [];
  if (kind === 'css') {
    if (line.includes('@apply') && PALETTE_CLASS.test(line)) hits.push('@apply palette class');
    return hits;
  }
  if (kind === 'html') {
    if (HTML_THEME_COLOR.test(line)) hits.push('theme-color meta');
    if (HTML_STYLE.test(line)) hits.push('inline style colour');
    if (PALETTE_CLASS.test(line)) hits.push('palette class');
    return hits;
  }
  if (PALETTE_CLASS.test(line)) hits.push('palette class');
  if (ARBITRARY.test(line)) hits.push('arbitrary colour value');
  if (HEX.test(line)) hits.push('hex literal');
  if (COLOR_FN.test(line)) hits.push('rgb()/hsl() literal');
  if (STYLE_NAMED.test(line)) hits.push('named colour in style');
  for (const m of line.matchAll(JSX_ATTR)) {
    if (!JSX_ATTR_OK.test(m[1].trim())) { hits.push(`literal ${m[0].split('=')[0].trim()}=`); break; }
  }
  return hits;
}

// The pattern is the riskiest part of the check, so it tests itself before every run.
function selfTest() {
  const cases = [
    // [line, kind, shouldFlag]
    ['className="bg-accent-cyan"', 'ts', false],
    ['className="hover:bg-accent-lime-soft"', 'ts', false],
    ['className="text-ink"', 'ts', false],
    ['className="bg-surface-muted text-ink-muted border-edge"', 'ts', false],
    ['className="accent-brand outline-ink ring-offset-canvas"', 'ts', false],
    ['className="bg-slate-800"', 'ts', true],
    ['className="p-2 hover:text-white"', 'ts', true],
    ['"border-red-500/50"', 'ts', true],
    ['`${on ? "bg-indigo-600" : ""}`', 'ts', true],
    ['className="ring-offset-slate-900"', 'ts', true],
    ['className="border-t-slate-700"', 'ts', true],
    ['className="!text-black"', 'ts', true],
    ['className="accent-indigo-500"', 'ts', true],
    ['className="bg-[#123456]"', 'ts', true],
    ["const c = '#fbbf24';", 'ts', true],
    ["const href = '#add';", 'ts', true], // valid hex chars: use the allow marker if real
    ["const s = 'Question #12';", 'ts', false],
    ['ctx.fillStyle = "rgba(0,0,0,.5)";', 'ts', true],
    ["style={{ color: 'white' }}", 'ts', true],
    ['<path fill="currentColor" />', 'ts', false],
    ['<path fill="none" stroke="var(--edge)" />', 'ts', false],
    ['<QRCodeSVG bgColor="#fff" />', 'ts', true],
    ['<QRCodeSVG bgColor="#fff" /> {/* check-colors: allow (QR must be white) */}', 'ts', false],
    ['const label = "white flag";', 'ts', false],
    ['@apply bg-slate-800 rounded;', 'css', true],
    ['@apply bg-surface rounded;', 'css', false],
    ['  --map-ocean: #10243b;', 'css', false],
    ['<meta name="theme-color" content="#0f172a">', 'html', true],
    ['<body style="background: white">', 'html', true],
    ['<div id="root"></div>', 'html', false],
  ];
  const failures = cases.filter(([line, kind, flag]) => (scanLine(line, kind).length > 0) !== flag);
  for (const [line, kind, flag] of failures) {
    console.error(`self-test FAILED (${kind}, expected ${flag ? 'flag' : 'no flag'}): ${line}`);
  }
  return failures.length === 0;
}

function walk(dir, out) {
  let entries;
  try { entries = readdirSync(dir); } catch { return out; }
  for (const name of entries) {
    if (SKIP_DIRS.has(name)) continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}

function kindOf(file) {
  if (/\.test\.tsx?$/.test(file)) return null;
  if (/\.tsx?$/.test(file)) return 'ts';
  if (/\.css$/.test(file)) return 'css';
  return null;
}

function collect() {
  // frontend/shared holds code imported by the apps (T8 media UI, map timing), so it is
  // scanned too and reported as its own group.
  const groups = [...APPS, 'shared'];
  const files = [];
  for (const group of groups) {
    const base = group === 'shared' ? join(ROOT, 'frontend', 'shared') : join(ROOT, 'frontend', group, 'src');
    for (const f of walk(base, [])) {
      const kind = kindOf(f);
      if (kind) files.push({ group, file: f, kind });
    }
    if (group !== 'shared') files.push({ group, file: join(ROOT, 'frontend', group, 'index.html'), kind: 'html' });
  }
  return files;
}

const args = new Set(process.argv.slice(2));
const report = args.has('--report');
const quiet = args.has('--quiet');

if (!selfTest()) {
  console.error('check-colors: the pattern self-test failed; fix the script before trusting its output.');
  process.exit(2);
}

const totals = {};
let total = 0;
for (const { group, file, kind } of collect()) {
  let text;
  try { text = readFileSync(file, 'utf8'); } catch { continue; }
  text.split(/\r?\n/).forEach((line, i) => {
    const hits = scanLine(line, kind);
    if (!hits.length) return;
    totals[group] = (totals[group] ?? 0) + 1;
    total += 1;
    if (!quiet) {
      const rel = relative(ROOT, file).split(sep).join('/');
      console.log(`${rel}:${i + 1}: ${hits.join(', ')}: ${line.trim().slice(0, 140)}`);
    }
  });
}

const summary = Object.entries(totals).map(([g, n]) => `${g} ${n}`).join(', ') || 'none';
console.log(`\ncheck-colors: ${total} line(s) with raw colours (${summary}).`);
if (total > 0 && !report) {
  console.log('Replace them with theme tokens (see src/index.css).');
  process.exit(1);
}
