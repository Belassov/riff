// `npm run e2e` — run the E2E suite against the real Tauri app (test instance, never the live one).
//
//   npm run e2e                          all of scripts/e2e/tests/*.mjs
//   npm run e2e -- --grep <text|re:regex|/regex/>   only tests whose "file › name" matches (text = case-insensitive substring)
//   npm run e2e -- --list                list tests            --bail   stop at the first failure
//   npm run e2e -- --show                show the test window  --keep   keep the test data dirs
//   npm run e2e -- --no-warmup           skip the throw-away launch that absorbs the first-run cost of a new exe
//
// Results: console + .e2e/report.json; a screenshot of every failure in .e2e/failures/.
// Build the exe first: `npm run e2e:build` (the runner refuses to start without it and warns if sources are newer).
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { E2E_DIR, EXE, ROOT } from './lib/paths.mjs';
import { launch } from './lib/riff.mjs';
import { beginFile } from './lib/test.mjs';

const argv = process.argv.slice(2);
const flag = (n) => argv.includes(n);
const opt = (n) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };
const grepArg = opt('--grep');
// regex forms: /re/flags, or re:<re> (Git Bash rewrites arguments that start with "/" into Windows paths)
const grep = grepArg == null ? null : grepArg.startsWith('re:') ? new RegExp(grepArg.slice(3), 'i') : /^\/.*\/[a-z]*$/.test(grepArg) ? new RegExp(grepArg.slice(1, grepArg.lastIndexOf('/')), grepArg.slice(grepArg.lastIndexOf('/') + 1)) : new RegExp(grepArg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
const DEFAULT_TIMEOUT = 60_000;

if (!existsSync(EXE)) { console.error(`✗ test exe not found: ${EXE}\n  build it first: npm run e2e:build`); process.exit(1); }

// stale build warning: any UI / Rust source newer than the exe
function newestMtime(dir) {
  let newest = 0;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name === 'target' || e.name === 'gen' || e.name.startsWith('.')) continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) newest = Math.max(newest, newestMtime(p));
    else if (/\.(rs|ts|tsx|css|toml|json|html)$/.test(e.name)) newest = Math.max(newest, statSync(p).mtimeMs);
  }
  return newest;
}
const srcTime = Math.max(...['src', 'src-tauri', 'crates'].map((d) => newestMtime(join(ROOT, d))));
if (srcTime > statSync(EXE).mtimeMs) console.warn('! sources are newer than the test exe — run `npm run e2e:build` to test the current code\n');

// ---- collect ----
const testsDir = join(ROOT, 'scripts', 'e2e', 'tests');
const files = [];
for (const f of readdirSync(testsDir).filter((n) => n.endsWith('.mjs')).sort()) {
  const reg = beginFile();
  await import(pathToFileURL(join(testsDir, f)).href);
  const file = basename(f, '.mjs');
  const tests = reg.tests.filter((t) => !grep || grep.test(`${file} › ${t.name}`));
  if (tests.length) files.push({ file, tests, launch: reg.launch });
}
const total = files.reduce((n, f) => n + f.tests.length, 0);
if (flag('--list')) { for (const f of files) for (const t of f.tests) console.log(`${f.file} › ${t.name}`); process.exit(0); }
if (!total) { console.error('no tests match'); process.exit(1); }

const launchWith = (o) => launch({ show: flag('--show'), keep: flag('--keep'), ...o });
const slug = (s) => s.toLowerCase().replace(/[^a-z0-9а-яё]+/gi, '-').replace(/^-|-$/g, '').slice(0, 80);
const withTimeout = (p, ms, what) => { let t; return Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => rej(new Error(`${what} timed out after ${ms} ms`)), ms); })]).finally(() => clearTimeout(t)); };

// ---- warm-up: the first start of a freshly built exe can take 5–25 s (antivirus scan); don't charge a test for it ----
if (!flag('--no-warmup')) {
  const t = Date.now();
  try { const w = await launch({ data: 'empty', timeout: 90_000 }); await w.close(); console.log(`· warm-up launch ${Date.now() - t} ms\n`); }
  catch (e) { console.error(`✗ warm-up launch failed: ${e.message}`); process.exit(1); }
}

// ---- run ----
const results = [];
let failed = 0, bailed = false;
const started = Date.now();
for (const f of files) {
  if (bailed) break;
  console.log(`\n${f.file}`);
  let riff = null;
  const ensure = async () => (riff ??= await launchWith(f.launch));
  for (const t of f.tests) {
    if (bailed) break;
    const notes = {};
    let t0 = Date.now();
    let error = null, pageErrors = [], shot = null;
    try {
      const ctx = { assert, note: (k, v) => { notes[k] = v; }, launch: launchWith, sleep: (ms) => new Promise((r) => setTimeout(r, ms)) };
      if (!t.ownInstance) {
        if (!riff) { // launch outside the test's own time; boot errors still fail the first test
          const tl = Date.now();
          await ensure();
          console.log(`  · instance up in ${Date.now() - tl} ms (first paint ${(await riff.bootTiming()).firstPaint} ms, data ${basename(riff.app.dataDir)})`);
        }
        ctx.riff = riff; ctx.page = riff.page;
      }
      t0 = Date.now();
      await withTimeout(Promise.resolve(t.fn(ctx)), t.timeout ?? DEFAULT_TIMEOUT, 'test');
    } catch (e) { error = e; }
    if (riff && !t.ownInstance) {
      try { pageErrors = await riff.takeErrors(); } catch { /* instance gone */ }
      if (riff.app.child.exitCode !== null && !error) error = new Error(`the app exited during the test (code ${riff.app.child.exitCode}): ${riff.app.stderr().trim().slice(-2000)}`);
      if (error || pageErrors.length) { try { shot = await withTimeout(riff.screenshot(`failures/${f.file}__${slug(t.name)}`), 10_000, 'failure screenshot'); } catch { /* best effort */ } }
    }
    const ok = !error && !pageErrors.length;
    const ms = Date.now() - t0;
    results.push({ file: f.file, name: t.name, ok, ms, notes, error: error ? String(error.stack ?? error) : null, pageErrors, screenshot: shot });
    console.log(`  ${ok ? '✓' : '✗'} ${t.name} (${ms} ms)`);
    for (const [k, v] of Object.entries(notes)) console.log(`      ${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`);
    if (!ok) {
      failed++;
      if (error) console.log(`      ${String(error.stack ?? error).split('\n').slice(0, 12).join('\n      ')}`);
      for (const e of pageErrors) console.log(`      page ${e.kind}: ${e.msg.split('\n').slice(0, 6).join('\n        ')}`);
      if (shot) console.log(`      screenshot: ${shot}`);
      if (flag('--bail')) bailed = true;
      // a dead instance cannot serve the rest of the file → start a new one for the next test
      if (riff && riff.app.child.exitCode !== null) { await riff.close().catch(() => {}); riff = null; }
    }
  }
  if (riff) await riff.close().catch((e) => console.log(`  ! close: ${e.message}`));
}

mkdirSync(E2E_DIR, { recursive: true });
const report = { at: new Date().toISOString(), exe: EXE, exeBuilt: statSync(EXE).mtime.toISOString(), totalMs: Date.now() - started, passed: results.length - failed, failed, results };
writeFileSync(join(E2E_DIR, 'report.json'), JSON.stringify(report, null, 2));
console.log(`\n${failed ? '✗' : '✓'} ${results.length - failed}/${results.length} passed${results.length < total ? ` (${total - results.length} not run)` : ''} in ${((Date.now() - started) / 1000).toFixed(1)} s — report: ${join(E2E_DIR, 'report.json')}`);
process.exit(failed ? 1 : 0);
