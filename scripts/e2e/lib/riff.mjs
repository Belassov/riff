// E2E driver: launch an isolated Riff test instance and drive it over CDP (WebView2 remote debugging).
//
//   import { launch } from './lib/riff.mjs';
//   const riff = await launch({ data: 'copy-of-live' });     // or 'empty' | 'copy:<dir>' | '<dir>'
//   await riff.press('Ctrl+K'); await riff.page.keyboard.type('queen');
//   await riff.screenshot('shots/palette');                   // → Riff/.e2e/shots/palette.png
//   const status = await riff.eval('riff.usePlayer.getState().status');
//   await riff.close();
//
// SAFETY (see AGENTS.md §5 «E2E (real app)»): the instance runs with RIFF_TEST_MODE=1 (no
// single-instance hand-off, no tray/SMTC, hidden window), its own data dir under Riff/.e2e/ and the
// Null audio backend. The harness only ever kills processes it spawned itself (by PID of its own
// child, or — for `repl --stop` — after verifying the PID's image path is the test exe).
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import net from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { chromium } from 'playwright-core';
import { acquireWebviewProfile, prepareData, removeOwnedDir } from './data.mjs';
import { assertSafeDataDir, E2E_DIR, EXE, isInside, ROOT } from './paths.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Children spawned by this process and still running (killed on exit so nothing is orphaned). */
const running = new Map();
function killChild(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  // /T: the WebView2 helper processes are children of the test exe. Our own PID, still alive → safe.
  spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
}
process.on('exit', () => { for (const c of running.values()) killChild(c); });
for (const sigName of ['SIGINT', 'SIGTERM', 'SIGBREAK']) process.on(sigName, () => process.exit(130));

function freePort() {
  return new Promise((ok, fail) => {
    const srv = net.createServer();
    srv.once('error', fail);
    srv.listen(0, '127.0.0.1', () => { const { port } = srv.address(); srv.close(() => ok(port)); });
  });
}

/** Image path of a running process (null if it is gone). Used before killing a PID we did not spawn in this process. */
export function processPath(pid) {
  try {
    const out = execFileSync('powershell.exe', ['-NoProfile', '-Command', `(Get-Process -Id ${Number(pid)} -ErrorAction Stop).Path`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    return out.trim() || null;
  } catch { return null; }
}

/** Is this PID a test build of Riff (an exe inside Riff/target/ — never the live install in release/)? */
export function isTestBuildProcess(pid) {
  const p = processPath(pid);
  return !!p && /(^|[\\/])riff\.exe$/i.test(p) && isInside(p, join(ROOT, 'target'));
}

/** Kill a test instance started by another harness process — only if that PID really is a test exe. */
export function killTestInstance(pid) {
  const p = processPath(pid);
  if (!p) return 'gone';
  if (!isTestBuildProcess(pid)) return `refused: pid ${pid} is ${p}, not a test exe under ${join(ROOT, 'target')}`;
  spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
  return 'killed';
}

const KEY_ALIASES = { ctrl: 'Control', control: 'Control', shift: 'Shift', alt: 'Alt', esc: 'Escape', del: 'Delete', space: 'Space', enter: 'Enter', return: 'Enter', plus: '+' };
/** 'Ctrl+Shift+L' (the app's own hotkey notation) → Playwright's 'Control+Shift+l'. */
export function toPlaywrightCombo(combo) {
  return combo.split('+').map((k) => KEY_ALIASES[k.toLowerCase()] ?? (k.length === 1 ? k.toLowerCase() : k)).join('+');
}

function parseLog(text) {
  const out = [];
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(\d+)\s+(INFO|WARN|ERROR|DEBUG|TRACE)\s+(\S+): (.*)$/.exec(line);
    if (m) out.push({ ms: Number(m[1]), level: m[2], target: m[3], msg: m[4] });
  }
  return out;
}

/** Helpers shared by `launch()` and `attach()`. */
function makeHelpers(browser, page, app) {
  const cdpErrors = [];
  page.on('console', (m) => { if (m.type() === 'error') cdpErrors.push({ kind: 'console.error', msg: m.text(), src: 'cdp' }); });
  page.on('pageerror', (e) => cdpErrors.push({ kind: 'pageerror', msg: e.stack || String(e), src: 'cdp' }));
  let errorsSeen = 0, cdpSeen = 0;

  const riff = {
    browser, page, app,

    /** Evaluate in the page. `expr` = function or string; the test handle is `riff` / `__riffTest`. */
    eval: (expr, arg) => page.evaluate(expr, arg),
    /** Wait until a page-side function/expression is truthy (polled every 50 ms; rAF-free). */
    waitFor: (expr, { timeout = 5000, arg } = {}) => page.waitForFunction(expr, arg, { timeout, polling: 50 }),
    /** Poll a Node-side async probe until `ok(value)`; returns the value. Throws with the last value on timeout. */
    async poll(probe, ok = Boolean, { timeout = 5000, interval = 50, what = 'condition' } = {}) {
      const end = Date.now() + timeout;
      let v;
      for (;;) {
        v = await probe();
        if (ok(v)) return v;
        if (Date.now() > end) throw new Error(`timed out after ${timeout} ms waiting for ${what}; last value: ${JSON.stringify(v)}`);
        await sleep(interval);
      }
    },
    sleep,

    /** Key combo in the app's notation: 'Ctrl+K', 'Space', 'Ctrl+Shift+L', 'Escape', 'F2'. */
    press: (combo) => page.keyboard.press(toPlaywrightCombo(combo)),
    type: (text, opts) => page.keyboard.type(text, opts),
    click: (selector, opts) => page.locator(selector).first().click(opts),
    dblclick: (selector, opts) => page.locator(selector).first().dblclick(opts),
    clickText: (text, { exact = false, ...opts } = {}) => page.getByText(text, { exact }).first().click(opts),
    dblclickText: (text, { exact = false, ...opts } = {}) => page.getByText(text, { exact }).first().dblclick(opts),
    clickRole: (role, name, opts) => page.getByRole(role, name == null ? {} : { name }).first().click(opts),
    /** Run a registry command by id (same path as hotkeys / Ctrl+K): riff.command('view.eq'). */
    command: (id) => page.evaluate((i) => { const c = window.__riffTest.commands.getCommand(i); if (!c) throw new Error('no such command: ' + i); window.__riffTest.commands.runCommand(i); }, id),
    /** JSON-safe snapshot of a store: riff.state('usePlayer'), riff.state('useUi'). Functions dropped, Map/Set → sizes. */
    state: (store) => page.evaluate((name) => {
      const s = window.__riffTest[name]?.getState();
      if (!s) throw new Error('no such store: ' + name);
      return JSON.parse(JSON.stringify(s, (_k, v) => (v instanceof Map ? { $map: v.size } : v instanceof Set ? { $set: v.size } : typeof v === 'function' ? undefined : Array.isArray(v) && v.length > 200 ? { $array: v.length } : v)));
    }, store),
    player: () => riff.state('usePlayer'),
    /** Window client size in CSS px + device pixel ratio. */
    windowSize: () => page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight, dpr: window.devicePixelRatio })),

    /** PNG → Riff/.e2e/<name>.png (name may contain folders: 'themes/kinetic-dark'). Returns the path. */
    async screenshot(name, opts = {}) {
      const path = join(E2E_DIR, name.endsWith('.png') ? name : `${name}.png`);
      mkdirSync(dirname(path), { recursive: true });
      await page.screenshot({ path, ...opts });
      return path;
    },

    /** Errors since the last call: page-side collector (from the first script line) + CDP console/pageerror. */
    async takeErrors() {
      let inPage = [];
      try { inPage = await page.evaluate(() => window.__riffTestErrors ?? []); } catch { /* page gone */ }
      const fresh = inPage.slice(errorsSeen).map((e) => ({ ...e, src: 'page' }));
      errorsSeen = inPage.length;
      // CDP-only entries (failed resource loads etc.); console.error / exceptions are already in the page list
      const known = new Set(inPage.map((e) => e.msg));
      const extra = cdpErrors.slice(cdpSeen).filter((e) => !known.has(e.msg) && ![...known].some((k) => k.includes(e.msg) || e.msg.includes(k)));
      cdpSeen = cdpErrors.length;
      return [...fresh, ...extra];
    },

    /** riff.log of the test data dir, parsed: [{ ms, level, target, msg }] (ms since process start). */
    log() {
      const p = join(app.dataDir, 'riff.log');
      return existsSync(p) ? parseLog(readFileSync(p, 'utf8')) : [];
    },
    /** Startup breakdown: backend `startup:` lines + page timings, all in ms since the process was spawned. */
    async bootTiming() {
      const t = await page.evaluate(() => ({
        timeOrigin: performance.timeOrigin,
        bootMs: window.__riffTest?.bootMs ?? 0,
        fcp: performance.getEntriesByType('paint').find((e) => e.name === 'first-contentful-paint')?.startTime ?? null,
        domInteractive: performance.getEntriesByType('navigation')[0]?.domInteractive ?? null,
      }));
      const lines = riff.log();
      const at = (re) => lines.find((l) => re.test(l.msg))?.ms ?? null;
      const snap = lines.find((l) => /^snapshot ready/.test(l.msg));
      const fromSpawn = (pageMs) => (pageMs == null || app.spawnedAt == null ? null : Math.round(t.timeOrigin + pageMs - app.spawnedAt));
      return {
        // backend (ms since process start, from riff.log)
        setupBegins: at(/^startup: setup begins/),
        libraryPlayerReady: at(/^startup: library \+ player ready/),
        setupDone: at(/^startup: setup done/),
        snapshotReady: snap?.ms ?? null,
        snapshot: snap?.msg ?? null,
        uiScriptRunning: at(/^startup: UI script running/),
        // page (ms since the harness spawned the process)
        navigationStart: fromSpawn(0),
        domInteractive: fromSpawn(t.domInteractive),
        firstContentfulPaint: fromSpawn(t.fcp),
        /** App rendered with library + playlists + player loaded, 2 frames later (when the real app shows its window). */
        firstPaint: fromSpawn(t.bootMs),
        cdpReady: app.cdpReadyAt != null && app.spawnedAt != null ? app.cdpReadyAt - app.spawnedAt : null,
      };
    },
  };
  return riff;
}

async function findPage(browser, timeout) {
  const end = Date.now() + timeout;
  for (;;) {
    const pages = browser.contexts().flatMap((c) => c.pages());
    const page = pages.find((p) => /^https?:\/\/tauri\.localhost\//.test(p.url())) ?? null;
    if (page) return page;
    if (Date.now() > end) throw new Error(`no app page over CDP (pages: ${pages.map((p) => p.url()).join(', ') || 'none'})`);
    await sleep(50);
  }
}

/**
 * Launch a test instance.
 *   data     'copy-of-live' (default) | 'empty' | 'copy:<dir>' | '<dir>'   (see lib/data.mjs)
 *   audio    'null' — the only allowed value: the harness never opens an audio device
 *   show     show the window (without activating it) — default hidden; WebView2 renders either way
 *   analyze  keep the automatic background loudness/spectrum analysis (off by default: CPU + nondeterminism)
 *   keep     keep the data dir after close() (default: delete harness-owned dirs; RIFF_E2E_KEEP=1 keeps too)
 *   freshProfile  throw-away WebView2 profile instead of a pooled warm one (slower start, no cached covers/localStorage)
 *   prepare  async (dataDir) => {…} — runs after the data dir is ready and before the app starts
 *            (edit the copied library.sqlite / ui.json / audio.json to stage a scenario)
 *   timeout  ms for the app to come up (default 90 s: a launch normally takes ~1 s, but under heavy
 *            CPU load / right after a rebuild WebView2 start-up has been seen to take 10–80 s;
 *            RIFF_E2E_LAUNCH_TIMEOUT=<ms> changes the default)
 *   realVisibility  connect without Playwright's focus emulation (`noDefaults`): by default Playwright keeps an
 *            attached page "visible + focused" even when WebView2 is told it is hidden — tests of the hidden-window
 *            path (84-hidden-window.mjs) need the real `document.visibilityState`
 *   env      extra environment variables (e.g. { RIFF_TEST_PICK_FOLDER: dir, RIFF_TEST_ALLOW: 'taskbar' });
 *            args: extra command line arguments (e.g. files to open)
 * Returns the helper object (see makeHelpers) + close().
 */
export async function launch({ data = 'copy-of-live', audio = 'null', show = false, analyze = false, keep = !!process.env.RIFF_E2E_KEEP, customCovers = false, freshProfile = false, realVisibility = false, prepare = null, env = {}, args = [], timeout = Number(process.env.RIFF_E2E_LAUNCH_TIMEOUT) || 90000 } = {}) {
  if (audio !== 'null') throw new Error('E2E harness: audio must be "null" (the harness never opens an audio device)');
  if (!existsSync(EXE)) throw new Error(`test exe not found: ${EXE}\n  build it first: npm run e2e:build`);
  const d = await prepareData(data, { customCovers });
  let profile = null;
  const dropData = () => { if (d.owned) { try { removeOwnedDir(d.dir); } catch { /* scratch */ } } };
  try {
    assertSafeDataDir(d.dir);
    if (prepare) await prepare(d.dir);
    profile = acquireWebviewProfile({ fresh: freshProfile });
  } catch (e) { dropData(); throw e; }
  const webviewDir = profile.dir;
  const port = await freePort();

  // never inherit RIFF_* switches from the caller's shell — everything is set explicitly
  const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(RIFF_|WEBVIEW2_)/i.test(k)));
  const childEnv = {
    // UI language: the suites assert Russian texts, so a test instance pretends the OS is Russian unless the
    // test passes its own RIFF_TEST_LANG (80-i18n.mjs). Copied ui.json files lose `language` (data.mjs).
    RIFF_TEST_LANG: 'ru',
    ...base, ...env,
    RIFF_TEST_MODE: '1', RIFF_DATA_DIR: d.dir, RIFF_AUDIO: 'null',
    ...(analyze ? { RIFF_TEST_ANALYZE: '1' } : {}),
    ...(show ? { RIFF_TEST_SHOW: '1' } : {}),
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}`,
    WEBVIEW2_USER_DATA_FOLDER: webviewDir,
  };
  const spawnedAt = Date.now();
  const child = spawn(EXE, args, { cwd: dirname(EXE), env: childEnv, stdio: ['ignore', 'ignore', 'pipe'] });
  if (child.pid === undefined) { // could not start at all (exe locked by a running build, missing dll …)
    const err = await new Promise((r) => child.once('error', r));
    profile.release(); dropData();
    throw new Error(`could not start ${EXE}: ${err.message}`);
  }
  child.on('error', () => {}); // later errors (kill races) are reported through exit codes
  running.set(child.pid, child);
  profile.setAppPid(child.pid);
  let stderr = '';
  child.stderr.on('data', (b) => { stderr = (stderr + b.toString()).slice(-20000); });
  const exited = new Promise((r) => child.once('exit', (code, signal) => { running.delete(child.pid); r({ code, signal }); }));

  const app = { pid: child.pid, port, endpoint: `http://127.0.0.1:${port}`, dataDir: d.dir, dataOwned: d.owned, dbTracks: d.tracks, webviewDir, exe: EXE, spawnedAt, cdpReadyAt: null, child, stderr: () => stderr };

  const cleanup = async ({ keep: keepNow = keep, page = null } = {}) => {
    // ask the app to exit by itself (WebView2 releases its profile at once); kill our child if it does not
    if (page && child.exitCode === null) {
      page.evaluate(() => window.__TAURI_INTERNALS__.invoke('test_quit')).catch(() => {});
      await Promise.race([exited, sleep(3000)]);
    }
    killChild(child);
    await Promise.race([exited, sleep(5000)]);
    profile.release();
    if (d.owned && !keepNow) { try { removeOwnedDir(d.dir); } catch { /* a helper process may hold a file for a moment; .e2e is scratch */ } }
  };

  try {
    // 1. the DevTools endpoint comes up when WebView2 starts
    const end = Date.now() + timeout;
    for (;;) {
      if (child.exitCode !== null) throw new Error(`test instance exited early (code ${child.exitCode})${stderr ? `: ${stderr.trim()}` : ''}`);
      try { if ((await fetch(`${app.endpoint}/json/version`)).ok) break; } catch { /* not listening yet */ }
      if (Date.now() > end) throw new Error(`CDP endpoint ${app.endpoint} did not come up in ${timeout} ms`);
      await sleep(25);
    }
    app.cdpReadyAt = Date.now();
    const browser = await chromium.connectOverCDP(app.endpoint, realVisibility ? { noDefaults: true } : {});
    const page = await findPage(browser, timeout);
    // 2. the UI finished booting (library, playlists, player loaded; first frames painted)
    await page.waitForFunction(() => window.__riffTest && window.__riffTest.bootMs > 0, null, { timeout, polling: 25 });
    const riff = makeHelpers(browser, page, app);
    let closed = false;
    riff.close = async (opts) => {
      if (closed) return;
      closed = true;
      await cleanup({ ...opts, page });
      try { await browser.close(); } catch { /* disconnect only — never closes the app by itself */ }
    };
    return riff;
  } catch (e) {
    await cleanup({ keep: false });
    throw e;
  }
}

/** Attach to an already running test instance by its CDP port (repl one-shots). `close()` only disconnects. */
export async function attach({ port, dataDir = null, pid = null, spawnedAt = null }) {
  const endpoint = `http://127.0.0.1:${port}`;
  const browser = await chromium.connectOverCDP(endpoint);
  const page = await findPage(browser, 5000);
  const riff = makeHelpers(browser, page, { pid, port, endpoint, dataDir, exe: EXE, spawnedAt, cdpReadyAt: null });
  riff.close = async () => { try { await browser.close(); } catch { /* already gone */ } };
  return riff;
}
