// The music folder disappears (USB drive unplugged, network share offline) while the background
// analysis pass is about to run. A failed analysis is normally remembered as «done, do not retry
// until the file changes» — for files that are merely not reachable right now that would switch
// ReplayGain / Auto-EQ off for the whole library for good. The pass must leave such tracks
// pending, end by itself (no spinning on the same albums), and analyse them once they are back.
//
// Scratch music folder with generated WAV files under .e2e/ — nothing here touches E:\music.
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { E2E_DIR, isInside } from '../lib/paths.mjs';
import { test } from '../lib/test.mjs';

const SCRATCH = join(E2E_DIR, `offline-${process.pid}`);
const MUSIC = join(SCRATCH, 'Music');
const ALBUMS = 4, PER_ALBUM = 2;
const FILES = [];

/**
 * Make every music file unreachable (`away`) or bring it back — by renaming the files: folders
 * under the project are held open by file watchers of other tools (dev servers, editors), files
 * are not. Nothing in the app is told (a test instance started with stored roots has no folder
 * watcher), exactly like a drive that silently went away.
 */
async function unplug(riff, away) {
  for (const f of FILES) {
    const [from, to] = away ? [f, `${f}.away`] : [`${f}.away`, f];
    await riff.poll(async () => { try { renameSync(from, to); return true; } catch (e) { if (!['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) throw e; return false; } }, Boolean, { what: `${from} to be free to rename`, timeout: 8000, interval: 100 });
  }
}

function writeWav(path, secs, hz) {
  const rate = 22050, n = Math.round(rate * secs);
  const b = Buffer.alloc(44 + n * 2);
  b.write('RIFF', 0); b.writeUInt32LE(36 + n * 2, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * 2, 28);
  b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(Math.sin((2 * Math.PI * hz * i) / rate) * 9000), 44 + i * 2);
  writeFileSync(path, b);
}

test('files that are unreachable during the analysis pass stay pending and are analysed when they are back', async ({ assert, launch, note }) => {
  rmSync(SCRATCH, { recursive: true, force: true });
  for (let a = 1; a <= ALBUMS; a++) {
    mkdirSync(join(MUSIC, `Artist ${a} - Album ${a}`), { recursive: true });
    for (let t = 1; t <= PER_ALBUM; t++) {
      FILES.push(join(MUSIC, `Artist ${a} - Album ${a}`, `0${t} Track.wav`));
      writeWav(FILES.at(-1), 4, 200 + a * 60 + t * 15);
    }
  }
  const total = ALBUMS * PER_ALBUM;
  // 1. make the library (no analysis). Setting the roots starts the folder watcher, which keeps
  //    the folder open — so the "unplug" below happens in a second run: a test instance that
  //    starts with stored roots watches nothing.
  let riff = await launch({ data: 'empty', keep: true });
  const dir = riff.app.dataDir;
  const progress = () => riff.eval(() => window.__riffTest.api.getAnalyzeProgress());
  const session = () => { const l = riff.log(); return l.slice(l.map((x) => x.msg.startsWith('---- Riff')).lastIndexOf(true)); };
  const said = (re) => session().filter((l) => re.test(l.msg));
  try {
    await riff.eval((root) => window.__riffTest.api.setLibraryRoots([root]), MUSIC);
    await riff.poll(() => riff.eval(() => window.__riffTest.useLibrary.getState().tracks.size), (n) => n === total, { what: `${total} scanned tracks`, timeout: 30_000 });
    assert.deepEqual(await riff.takeErrors(), [], 'no page errors');
    await riff.close({ keep: true });

    // 2. start again with the analysis pass on; "unplug" after the startup scan and before the
    //    pass starts (it waits until 15 s after the process started)
    riff = await launch({ data: dir, analyze: true });
    await riff.poll(() => said(/^scan done/).length, Boolean, { what: 'the startup scan', timeout: 10_000 });
    await unplug(riff, true);
    assert.deepEqual(said(/^analysis: .*not reachable/), [], 'the pass has not run yet');

    const stopped = await riff.poll(() => said(/^analysis: the music files are not reachable/), (l) => l.length > 0, { what: 'the pass noticing that the library is offline', timeout: 45_000, interval: 250 });
    note('offline', stopped[0].msg);
    const idle = await riff.poll(progress, (p) => !p.running, { what: 'the pass ending by itself', timeout: 10_000 });
    assert.deepEqual([idle.done, idle.spectraDone, idle.total, idle.spectraTotal], [0, 0, total, total], 'nothing was marked as analysed');
    const tried = said(/^analysis: \d+ of \d+ files of album \d+ are not reachable/).length;
    assert.equal(tried, 3, 'gave up after three albums in a row instead of grinding through the whole library');
    assert.deepEqual(said(/^auto-eq: [1-9]/), [], 'no curves from nothing');

    // "plug it back in" and let a pass run (what the next scan / start does)
    await unplug(riff, false);
    await riff.eval(() => window.__riffTest.api.analyzeLoudness(false));
    const done = await riff.poll(progress, (p) => !p.running && p.done === total && p.spectraDone === total, { what: 'every track analysed after the files came back', timeout: 60_000, interval: 250 });
    note('analysed', `${done.done}/${done.total} loudness, ${done.spectraDone}/${done.spectraTotal} spectra, ${done.curves} curves`);
    const gains = await riff.eval(async () => (await window.__riffTest.api.getLibrary()).tracks.filter((t) => typeof t.rgTrackGain === 'number').length);
    assert.equal(gains, total, 'every track got its computed ReplayGain');
    assert.deepEqual(riff.log().filter((l) => l.level === 'ERROR').map((l) => l.msg), [], 'no backend errors');
    assert.deepEqual(await riff.takeErrors(), [], 'no page errors');
  } finally {
    await riff.close();
    if (isInside(dir, E2E_DIR) && dir !== E2E_DIR) rmSync(dir, { recursive: true, force: true });
    rmSync(SCRATCH, { recursive: true, force: true });
  }
}, { ownInstance: true, timeout: 180_000 });
