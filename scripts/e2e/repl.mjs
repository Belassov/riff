// Manual poking at a test instance (for agents and humans). `npm run e2e:repl -- <flags>`
//
//   Start / stop
//     --start                 launch a test instance in the background, print { pid, port, dataDir }, return
//     (no action flags)       launch in the foreground and keep it open until Ctrl+C
//     --stop                  kill the instance started earlier (only if that PID is the test exe)
//     --status                is it running? prints the instance record
//   Launch options (with --start / foreground)
//     --data <copy-of-live|empty|copy:<dir>|<dir>>   default copy-of-live
//     --show                  show the window (not activated); default hidden
//     --analyze               keep background analysis        --keep   keep the data dir after stop
//   One-shots against the running instance — executed in the order given, combine freely:
//     --eval "<js>"           expression or statements (may `await`, `return`); `riff` = test handle
//                             (riff.usePlayer / useUi / useSettings / useLibrary / usePlaylists / api / actions / commands)
//     --press "Ctrl+K"        key combo            --type "text"       type into the focused element
//     --click "text"          click by visible text  --dblclick "text"
//     --css "<selector>"      click by CSS selector
//     --cmd <command id>      run a registry command (e.g. view.eq)
//     --wait <ms>             pause                --shot <name>       screenshot → .e2e/<name>.png
//     --errors                print page errors collected so far
//     --log [n]               print the last n (default 40) lines of the instance's riff.log
//   --name <id>               several instances side by side (default "default")
//
// Example:  npm run e2e:repl -- --start
//           npm run e2e:repl -- --press Ctrl+K --type queen --wait 300 --shot shots/palette --press Escape
//           npm run e2e:repl -- --eval "riff.usePlayer.getState().status"
//           npm run e2e:repl -- --stop
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { removeOwnedDir } from './lib/data.mjs';
import { E2E_DIR, isInside } from './lib/paths.mjs';
import { attach, isTestBuildProcess, killTestInstance, launch } from './lib/riff.mjs';

const argv = process.argv.slice(2);
const ACTIONS = new Set(['--eval', '--press', '--type', '--click', '--dblclick', '--css', '--cmd', '--wait', '--shot', '--errors', '--log']);
const flag = (n) => argv.includes(n);
const opt = (n, d) => { const i = argv.indexOf(n); return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : d; };
const name = opt('--name', 'default');
const recordFile = join(E2E_DIR, `repl-${name}.json`);
const readRecord = () => (existsSync(recordFile) ? JSON.parse(readFileSync(recordFile, 'utf8')) : null);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const isTestExe = isTestBuildProcess;

function liveRecord() {
  const rec = readRecord();
  if (!rec) return null;
  if (!isTestExe(rec.pid)) { rmSync(recordFile, { force: true }); return null; }
  return rec;
}

if (flag('--help') || flag('-h')) {
  console.log(readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').filter((l) => l.startsWith('//')).map((l) => l.slice(3)).join('\n'));
  process.exit(0);
}

if (flag('--status')) {
  const rec = liveRecord();
  console.log(rec ? JSON.stringify({ running: true, ...rec }, null, 2) : JSON.stringify({ running: false }));
  process.exit(0);
}

if (flag('--stop')) {
  const rec = readRecord();
  if (!rec) { console.log('no instance record'); process.exit(0); }
  console.log(`pid ${rec.pid}: ${killTestInstance(rec.pid)}`);
  // the foreground/--serve process removes its own dirs when it notices; clean up if it is gone too
  await sleep(1500);
  if (!rec.keep) for (const d of [rec.dataOwned ? rec.dataDir : null]) {
    if (d && isInside(d, E2E_DIR) && existsSync(d)) { try { removeOwnedDir(d); } catch { /* still locked: scratch, ignore */ } }
  }
  rmSync(recordFile, { force: true });
  process.exit(0);
}

if (flag('--start')) {
  if (liveRecord()) { console.log(JSON.stringify({ alreadyRunning: true, ...readRecord() }, null, 2)); process.exit(0); }
  rmSync(recordFile, { force: true });
  const pass = argv.filter((a) => a !== '--start');
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), ...pass, '--serve'], { detached: true, stdio: 'ignore', windowsHide: true });
  child.unref();
  for (let i = 0; i < 1200; i++) { // up to 2 min: launches are ~1 s, but 10–40 s under heavy load
    await sleep(100);
    const rec = readRecord();
    if (rec?.error) { console.error(`launch failed: ${rec.error}`); rmSync(recordFile, { force: true }); process.exit(1); }
    if (rec) { console.log(JSON.stringify(rec, null, 2)); process.exit(0); }
  }
  console.error('timed out waiting for the instance');
  process.exit(1);
}

const actions = argv.filter((a) => ACTIONS.has(a));
if (!actions.length) {
  // ---- server: launch and keep open ----
  if (liveRecord()) { console.error(`instance "${name}" is already running (pid ${readRecord().pid}); use --stop or --name <other>`); process.exit(1); }
  mkdirSync(E2E_DIR, { recursive: true });
  let riff;
  try {
    riff = await launch({ data: opt('--data', 'copy-of-live'), show: flag('--show'), analyze: flag('--analyze'), keep: flag('--keep') });
  } catch (e) {
    if (flag('--serve')) writeFileSync(recordFile, JSON.stringify({ error: String(e.message ?? e) }));
    throw e;
  }
  const boot = await riff.bootTiming();
  const rec = { name, pid: riff.app.pid, port: riff.app.port, endpoint: riff.app.endpoint, dataDir: riff.app.dataDir, dataOwned: riff.app.dataOwned, webviewDir: riff.app.webviewDir, spawnedAt: riff.app.spawnedAt, harnessPid: process.pid, keep: flag('--keep'), firstPaintMs: boot.firstPaint };
  await riff.browser.close(); // disconnect only; one-shots attach on their own
  writeFileSync(recordFile, JSON.stringify(rec, null, 2));
  if (!flag('--serve')) {
    console.log(JSON.stringify(rec, null, 2));
    console.log(`\nRiff [TEST] is running (CDP ${rec.endpoint}). In another shell:\n  npm run e2e:repl -- --eval "riff.usePlayer.getState().status"\n  npm run e2e:repl -- --shot shots/now\n  npm run e2e:repl -- --stop\nCtrl+C here stops it too.`);
  }
  await new Promise((r) => riff.app.child.once('exit', r));
  rmSync(recordFile, { force: true });
  await riff.close();
  process.exit(0);
}

// ---- one-shots ----
const rec = liveRecord();
if (!rec) { console.error(`no running instance "${name}" — start one: npm run e2e:repl -- --start`); process.exit(1); }
const riff = await attach(rec);
let failed = false;
try {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!ACTIONS.has(a)) continue;
    const v = argv[i + 1];
    if (a === '--eval') {
      const out = await riff.page.evaluate(async (code) => {
        let f;
        try { f = new Function('riff', `return (async () => (${code}\n))()`); } catch { f = new Function('riff', `return (async () => {${code}\n})()`); }
        const r = await f(window.__riffTest);
        const seen = new WeakSet();
        const json = JSON.stringify(r, (_k, x) => {
          if (typeof x === 'function') return `[fn ${x.name}]`;
          if (x instanceof Map) return { $map: [...x.entries()].slice(0, 50), size: x.size };
          if (x instanceof Set) return { $set: [...x].slice(0, 50), size: x.size };
          if (x instanceof Element) return `<${x.tagName.toLowerCase()} class="${x.className}">`;
          if (x && typeof x === 'object') { if (seen.has(x)) return '[circular]'; seen.add(x); }
          return x;
        }, 2);
        return json === undefined ? 'undefined' : json;
      }, v);
      console.log(out);
      i++;
    } else if (a === '--press') { await riff.press(v); i++; }
    else if (a === '--type') { await riff.type(v); i++; }
    else if (a === '--click') { await riff.clickText(v, { timeout: 5000 }); i++; }
    else if (a === '--dblclick') { await riff.dblclickText(v, { timeout: 5000 }); i++; }
    else if (a === '--css') { await riff.click(v, { timeout: 5000 }); i++; }
    else if (a === '--cmd') { await riff.command(v); i++; }
    else if (a === '--wait') { await sleep(Number(v) || 0); i++; }
    else if (a === '--shot') { console.log(await riff.screenshot(v)); i++; }
    else if (a === '--errors') console.log(JSON.stringify(await riff.takeErrors(), null, 2));
    else if (a === '--log') {
      const n = /^\d+$/.test(v ?? '') ? Number(v) : 40;
      console.log(riff.log().slice(-n).map((l) => `${String(l.ms).padStart(8)} ${l.level.padEnd(5)} ${l.target}: ${l.msg}`).join('\n'));
    }
  }
} catch (e) {
  failed = true;
  console.error(String(e.stack ?? e));
} finally {
  await riff.close();
}
process.exit(failed ? 1 : 0);
