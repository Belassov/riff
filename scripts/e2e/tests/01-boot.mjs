// Safety gate of the test mode (start-up timing lives in 10-startup-timing.mjs, run after the exe is warm).
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { E2E_DIR, EXE } from '../lib/paths.mjs';
import { test } from '../lib/test.mjs';

const cleanEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(RIFF_|WEBVIEW2_)/i.test(k)));

test('test mode refuses to start without an isolated data dir', async ({ assert }) => {
  // RIFF_AUDIO=null as a second line of defence: even a broken gate must not open the audio device.
  const run = (extra) => spawnSync(EXE, [], { env: { ...cleanEnv(), RIFF_TEST_MODE: '1', RIFF_AUDIO: 'null', ...extra }, encoding: 'utf8', timeout: 15_000 });

  const unset = run({});
  assert.equal(unset.status, 2, `no RIFF_DATA_DIR: expected exit code 2, got ${unset.status} (${unset.signal ?? ''}) ${unset.stderr}`);
  assert.match(unset.stderr, /refused to start/);

  // a folder that merely looks like a release install (never the real one)
  const fake = join(E2E_DIR, 'guard', 'release', 'Riff', 'data');
  const inRelease = run({ RIFF_DATA_DIR: fake });
  assert.equal(inRelease.status, 2, `release data dir: expected exit code 2, got ${inRelease.status} ${inRelease.stderr}`);
  assert.match(inRelease.stderr, /release folder/);
  assert.ok(!existsSync(fake), 'the refused data dir must not have been created');
}, { ownInstance: true });
