// Tiny test registry for scripts/e2e/tests/*.mjs (run by scripts/e2e/run.mjs).
//
//   import { test, launchOptions } from '../lib/test.mjs';
//   launchOptions({ data: 'copy-of-live' });          // optional; per file (default: copy-of-live)
//   test('plays on double-click', async ({ riff, page, assert, note }) => { … });
//   test('boot', async ({ launch, note }) => { … }, { ownInstance: true });   // launches/closes its own instances
//
// All tests of a file share ONE app instance, in order (state carries over, like a user session);
// a new file = a fresh instance with a fresh copy of the data. A test fails when it throws, times
// out (default 60 s) or when the page logged an error (console.error / exception / rejection).
let current = null;

export function beginFile() { current = { tests: [], launch: { data: 'copy-of-live' } }; return current; }
export function test(name, fn, opts = {}) {
  if (!current) throw new Error('test() must be called from a file run by scripts/e2e/run.mjs');
  current.tests.push({ name, fn, ...opts });
}
/** Launch options for the instance shared by this file's tests (see launch() in lib/riff.mjs). */
export function launchOptions(opts) {
  if (!current) throw new Error('launchOptions() must be called from a file run by scripts/e2e/run.mjs');
  current.launch = { ...current.launch, ...opts };
}
