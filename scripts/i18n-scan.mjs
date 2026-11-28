// Finds user-visible text that is still hard-coded: Cyrillic outside comments in TS/TSX and Rust sources.
//   node scripts/i18n-scan.mjs                 every source file the guard covers (exit 1 when something is found)
//   node scripts/i18n-scan.mjs src/features/x  only these files / folders
// Same rules as the unit test src/i18n/noCyrillic.test.ts. A line that legitimately contains Cyrillic (a keyboard
// layout table, data matching) carries the marker comment `i18n-ok` with a reason.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CYR = /[Ѐ-ӿ]/;

/** Source with comments blanked out (strings, template literals and regex literals kept). Lines stay where they are. */
export function stripComments(src, rust = false) {
  let out = '';
  let i = 0;
  const n = src.length;
  let prev = ''; // last significant code char (regex vs division)
  while (i < n) {
    const c = src[i], d = src[i + 1];
    if (c === '/' && d === '/') { while (i < n && src[i] !== '\n') { out += ' '; i++; } continue; }
    if (c === '/' && d === '*') {
      let depth = 0;
      while (i < n) {
        if (src[i] === '/' && src[i + 1] === '*') { depth++; out += '  '; i += 2; continue; }
        if (src[i] === '*' && src[i + 1] === '/') { depth--; out += '  '; i += 2; if (!rust || depth === 0) break; continue; }
        out += src[i] === '\n' ? '\n' : ' '; i++;
      }
      continue;
    }
    if (rust && c === 'r' && (d === '"' || d === '#') && !/\w/.test(src[i - 1] ?? '')) {
      // raw string r"…" / r#"…"#
      const m = /^r(#*)"/.exec(src.slice(i, i + 12));
      if (m) {
        const end = src.indexOf(`"${m[1]}`, i + m[0].length);
        const stop = end < 0 ? n : end + 1 + m[1].length;
        out += src.slice(i, stop); i = stop; prev = '"'; continue;
      }
    }
    if (c === '"' || c === '\'' || c === '`') {
      // Rust: 'a' is a char, but 'a (lifetime) is not a string — only treat ' as a quote when it closes soon.
      if (rust && c === '\'') {
        const close = src.indexOf('\'', i + 1);
        const body = close > 0 ? src.slice(i + 1, close) : '';
        if (close < 0 || body.length > 4 || /\n/.test(body)) { out += c; prev = c; i++; continue; }
      }
      const q = c; out += c; i++;
      while (i < n && src[i] !== q) {
        if (src[i] === '\\') { out += src[i] + (src[i + 1] ?? ''); i += 2; continue; }
        out += src[i]; i++;
      }
      out += src[i] ?? ''; i++; prev = q; continue;
    }
    if (!rust && c === '/' && (prev === '' || '(,=:[!&|?{};+-*%<>~^'.includes(prev))) {
      // regex literal
      out += c; i++;
      let cls = false;
      while (i < n && src[i] !== '\n') {
        const e = src[i];
        if (e === '\\') { out += e + (src[i + 1] ?? ''); i += 2; continue; }
        if (e === '[') cls = true; else if (e === ']') cls = false; else if (e === '/' && !cls) break;
        out += e; i++;
      }
      out += src[i] ?? ''; i++; prev = '/'; continue;
    }
    out += c;
    if (!/\s/.test(c)) prev = c;
    i++;
  }
  return out;
}

/** [{ line, text }] of the lines with Cyrillic outside comments and without an `i18n-ok` marker. */
export function findCyrillic(src, rust = false) {
  let body = src;
  if (rust) {
    // Rust unit tests sit at the end of a file under #[cfg(test)]: test data, not UI.
    // (only a test module with a body: `#[cfg(test)] mod x;` declarations can come early in a file)
    const m = /^\s*#\[cfg\((?:all\()?test\b[^\]]*\]\s*(?:pub(?:\([^)]*\))?\s+)?mod\s+\w+\s*\{/m.exec(body);
    if (m) body = body.slice(0, m.index);
  }
  const code = stripComments(body, rust).split('\n');
  const raw = body.split('\n');
  const hits = [];
  code.forEach((l, i) => { if (CYR.test(l) && !/i18n-ok/.test(raw[i])) hits.push({ line: i + 1, text: raw[i].trim().slice(0, 160) }); });
  return hits;
}

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) { if (!['node_modules', 'target', 'vendor'].includes(name)) walk(p, out); }
    else out.push(p);
  }
  return out;
}

/** Files the guard covers (relative paths with forward slashes). */
export function guardedFiles() {
  const ts = walk(join(ROOT, 'src')).filter((p) => /\.(ts|tsx)$/.test(p));
  const rs = [...walk(join(ROOT, 'src-tauri', 'src')), ...walk(join(ROOT, 'crates'))].filter((p) => p.endsWith('.rs'));
  return [...ts, ...rs].map((p) => relative(ROOT, p).split(sep).join('/')).filter((p) => !excluded(p));
}

/** Not UI text: the dictionaries themselves, the browser mock (demo data), tests, CLI tools, test-only Rust files. */
export function excluded(p) {
  return p.startsWith('src/i18n/')
    || /^src\/api\/mock[^/]*\.ts$/.test(p)
    || /\.test\.tsx?$/.test(p)
    || /(^|\/)(tests|[a-z_]+_tests)\.rs$/.test(p)
    || /\/src\/bin\//.test(p)
    || /\/tests\//.test(p);
}

export function scanFiles(files) {
  const found = [];
  for (const f of files) {
    const src = readFileSync(join(ROOT, f), 'utf8');
    for (const h of findCyrillic(src, f.endsWith('.rs'))) found.push({ file: f, ...h });
  }
  return found;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const args = process.argv.slice(2).map((a) => a.replace(/\\/g, '/').replace(/\/$/, ''));
  const files = guardedFiles().filter((f) => !args.length || args.some((a) => f === a || f.startsWith(`${a}/`)));
  const found = scanFiles(files);
  for (const h of found) console.log(`${h.file}:${h.line}: ${h.text}`);
  console.log(`${found.length} line(s) with hard-coded Cyrillic in ${new Set(found.map((h) => h.file)).size} file(s)`);
  process.exit(found.length ? 1 : 0);
}
