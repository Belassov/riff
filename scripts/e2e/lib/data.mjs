// Test data dirs: Riff/.e2e/data-<n>/. The live data dir (release/Riff/data) is only read.
import { copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { assertSafeDataDir, E2E_DIR, isInside, LIVE_DATA } from './paths.mjs';

/** Atomically allocate `.e2e/<prefix>-<n>/` (mkdir without `recursive` fails if it exists). */
export function allocDir(prefix) {
  mkdirSync(E2E_DIR, { recursive: true });
  const used = readdirSync(E2E_DIR).map((n) => (n.startsWith(prefix + '-') ? Number(n.slice(prefix.length + 1)) : NaN)).filter(Number.isInteger);
  for (let n = Math.max(0, ...used) + 1; ; n++) {
    const dir = join(E2E_DIR, `${prefix}-${n}`);
    try { mkdirSync(dir); return dir; } catch (e) { if (e.code !== 'EEXIST') throw e; }
  }
}

const alive = (pid) => { if (!Number.isInteger(pid) || pid <= 0) return false; try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

/** Chromium keeps `<user data>/lockfile` (delete-on-close) for as long as the browser process runs. */
const profileBusyFile = (dir) => join(dir, 'EBWebView', 'lockfile');
function waitGone(file, ms) {
  const end = Date.now() + ms;
  while (existsSync(file)) {
    if (Date.now() > end) return false;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50); // sync sleep
  }
  return true;
}

/**
 * WebView2 user-data folder for one test instance, from a pool of reusable profiles
 * (.e2e/webview/profile-<k>). A brand-new profile costs 1–6 s of WebView2 start-up; a reused one
 * starts like the user's real install. One instance per profile at a time: `profile-<k>.lock`
 * holds the PIDs using it (harness + app) and is ignored once both are gone.
 * State that survives in a profile: HTTP cache (cover thumbnails) and localStorage (only the
 * transport's "remaining time" choice) — use `fresh: true` for a throw-away profile.
 */
export function acquireWebviewProfile({ fresh = false } = {}) {
  if (fresh) { const dir = allocDir('webview-fresh'); return { dir, setAppPid() {}, release() { try { removeOwnedDir(dir); } catch { /* WebView2 may still hold it; scratch */ } } }; }
  const root = join(E2E_DIR, 'webview');
  mkdirSync(root, { recursive: true });
  for (let k = 1; ; k++) {
    const dir = join(root, `profile-${k}`), lock = `${dir}.lock`;
    const take = () => { try { writeFileSync(lock, String(process.pid), { flag: 'wx' }); return true; } catch (e) { if (e.code === 'EEXIST') return false; throw e; } };
    if (!take()) {
      let pids = [];
      try { pids = readFileSync(lock, 'utf8').split(/\s+/).map(Number); } catch { /* released meanwhile */ }
      if (pids.some(alive)) continue;
      rmSync(lock, { force: true }); // stale: its harness and app are gone
      if (!take()) continue;
    }
    mkdirSync(dir, { recursive: true });
    // the previous instance's WebView2 browser process may still be exiting; it holds this file while it lives
    if (!waitGone(profileBusyFile(dir), 8000)) { rmSync(lock, { force: true }); continue; }
    return {
      dir,
      setAppPid(pid) { try { writeFileSync(lock, `${process.pid} ${pid}`); } catch { /* lock is advisory */ } },
      release() { waitGone(profileBusyFile(dir), 5000); rmSync(lock, { force: true }); },
    };
  }
}

const sig = (p) => { const s = statSync(p); return `${s.size}:${s.mtimeMs}`; };

/**
 * Copy a (possibly open, WAL-mode) SQLite database without touching the source.
 *
 * Only plain reads of `library.sqlite` and `library.sqlite-wal` — no SQLite connection to the
 * source, so no locks and no -shm writes in the live dir. The -shm file is deliberately NOT
 * copied: it is a cache of the WAL index and SQLite rebuilds it when the copy is first opened
 * (a stale copy of it would be the only way to get a wrong result).
 * Consistency: db + wal copied while the db file did not change (= no checkpoint ran in between)
 * is a valid snapshot — WAL appends during the copy are either complete transactions or ignored
 * (checksums / missing commit frame). If the db file changed, copy again.
 */
export function copySqlite(srcDb, dstDb) {
  for (let attempt = 1; ; attempt++) {
    const before = sig(srcDb);
    copyFileSync(srcDb, dstDb);
    const wal = srcDb + '-wal';
    rmSync(dstDb + '-wal', { force: true });
    rmSync(dstDb + '-shm', { force: true });
    if (existsSync(wal)) copyFileSync(wal, dstDb + '-wal');
    if (sig(srcDb) === before) return attempt;
    if (attempt >= 5) throw new Error(`could not get a stable copy of ${srcDb} (it keeps changing)`);
  }
}

/** Sanity-check a copied library db (also folds the WAL in). Returns the track count, or null if node:sqlite is unavailable. */
export async function checkLibraryDb(dbPath) {
  let sqlite;
  try { sqlite = await import('node:sqlite'); } catch { return null; }
  const db = new sqlite.DatabaseSync(dbPath);
  try {
    const ok = db.prepare('PRAGMA quick_check').get();
    const verdict = ok && Object.values(ok)[0];
    if (verdict !== 'ok') throw new Error(`copied library db failed quick_check: ${verdict}`);
    return Number(Object.values(db.prepare('SELECT count(*) FROM tracks').get())[0]);
  } finally {
    db.close();
  }
}

/**
 * Prepare the data dir for a test instance.
 *   'copy-of-live'  → new .e2e/data-<n>/ with library.sqlite(+wal), ui.json, audio.json copied from
 *                     the live install. Cover thumbnails are NOT copied (392 MB) — the app
 *                     regenerates them on demand from the music files (read-only).
 *   'empty'         → new empty .e2e/data-<n>/ (first-run state).
 *   'copy:<dir>'    → new .e2e/data-<n>/ with the same files copied from another data dir.
 *   '<dir>'         → use that directory as it is (must not be the live or the dev data dir); kept on close.
 * `customCovers: true` also copies custom_covers/ (1.4 GB for the live library — slow).
 * Returns { dir, owned, tracks } — `owned` dirs are deleted by close() unless keep is set.
 */
export async function prepareData(data = 'copy-of-live', { customCovers = false } = {}) {
  if (data === 'empty') return { dir: allocDir('data'), owned: true, tracks: 0 };
  if (data === 'copy-of-live' || data.startsWith('copy:')) {
    const src = data === 'copy-of-live' ? LIVE_DATA : data.slice(5);
    if (!existsSync(join(src, 'library.sqlite'))) throw new Error(`no library.sqlite in ${src}`);
    const dir = allocDir('data');
    if (isInside(dir, src)) throw new Error('test data dir ended up inside the source dir');
    copySqlite(join(src, 'library.sqlite'), join(dir, 'library.sqlite'));
    for (const f of ['ui.json', 'audio.json']) if (existsSync(join(src, f))) copyFileSync(join(src, f), join(dir, f));
    // The UI language comes from the harness (RIFF_TEST_LANG, Russian by default), never from the copied settings.
    dropUiLanguage(join(dir, 'ui.json'));
    // downloaded headphone profiles are tiny and audio.json may reference one
    if (existsSync(join(src, 'headphones', 'profiles'))) cpSync(join(src, 'headphones', 'profiles'), join(dir, 'headphones', 'profiles'), { recursive: true });
    if (customCovers && existsSync(join(src, 'custom_covers'))) cpSync(join(src, 'custom_covers'), join(dir, 'custom_covers'), { recursive: true });
    const tracks = await checkLibraryDb(join(dir, 'library.sqlite'));
    return { dir, owned: true, tracks };
  }
  const dir = assertSafeDataDir(data);
  mkdirSync(dir, { recursive: true });
  return { dir, owned: false, tracks: null };
}

/** Remove `language` from a ui.json copy: the instance then follows RIFF_TEST_LANG (see riff.mjs launch). */
function dropUiLanguage(file) {
  if (!existsSync(file)) return;
  try {
    const ui = JSON.parse(readFileSync(file, 'utf8'));
    if (ui && typeof ui === 'object' && 'language' in ui) { delete ui.language; writeFileSync(file, JSON.stringify(ui)); }
  } catch { /* unreadable copy: the app copes with it like with the original */ }
}

/** Delete a harness-owned dir (only ever something inside .e2e/). */
export function removeOwnedDir(dir) {
  if (!isInside(dir, E2E_DIR) || dir === E2E_DIR) throw new Error(`not a harness dir: ${dir}`);
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
