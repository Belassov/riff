// Test data dirs: Riff/.e2e/data-<n>/. The live data dir (release/Riff/data) is only read.
import { copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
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

/** Delete a harness-owned dir (only ever something inside .e2e/). */
export function removeOwnedDir(dir) {
  if (!isInside(dir, E2E_DIR) || dir === E2E_DIR) throw new Error(`not a harness dir: ${dir}`);
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
