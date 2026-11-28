// Paths + the safety rules of the E2E harness. Everything the harness writes lives in Riff/.e2e/
// (gitignored) or target/e2e/. The user's live instance (release/Riff/) is only ever READ.
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
/** Harness scratch space: data-<n>/ (test data dirs), dist/ (frontend bundle), shots, webview profiles. */
export const E2E_DIR = join(ROOT, '.e2e');
export const DIST_DIR = join(E2E_DIR, 'dist');
export const TARGET_DIR = join(ROOT, 'target', 'e2e');
/** `RIFF_E2E_EXE` = run the suite against another build of the test exe (an agent's own cargo target dir,
 *  e.g. target/wos/e2e/riff.exe) — accepted only inside Riff/target/, so it can never be the live install. */
const exeOverride = process.env.RIFF_E2E_EXE ? resolve(process.env.RIFF_E2E_EXE) : null;
if (exeOverride && !isInside(exeOverride, join(ROOT, 'target'))) throw new Error(`RIFF_E2E_EXE must be inside ${join(ROOT, 'target')}: ${exeOverride}`);
export const EXE = exeOverride ?? join(TARGET_DIR, 'e2e', 'riff.exe');
/** The user's live portable install — read-only for agents, never launched or killed. */
export const LIVE_DIR = join(ROOT, 'release', 'Riff');
export const LIVE_DATA = join(LIVE_DIR, 'data');

export function isInside(child, parent) {
  const rel = relative(resolve(parent), resolve(child));
  return rel === '' || (!rel.startsWith('..') && !rel.includes(':') && !rel.startsWith(sep + sep));
}

/** Throws unless `dir` is an acceptable data dir for a test instance. */
export function assertSafeDataDir(dir) {
  const abs = resolve(dir);
  if (isInside(abs, join(ROOT, 'release')) || abs.split(/[\\/]/).some((p) => p.toLowerCase() === 'release')) {
    throw new Error(`refusing to use a data dir inside a release folder: ${abs}`);
  }
  if (isInside(abs, join(ROOT, 'data'))) throw new Error(`refusing to use the dev data dir (Riff/data): ${abs}`);
  if (/^e:[\\/]music/i.test(abs)) throw new Error(`refusing to use the music library as a data dir: ${abs}`);
  return abs;
}
