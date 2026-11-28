// Round-4 Rust closer: seams between the engine, the library and the glue that only the real app can show.
//   · exit: a scan thread stuck in a directory read and a teardown that hangs do not keep the process around
//   · analysis pass ↔ engine: a gain measured for the playing track applies at once; ONE coherent progress counter
//   · startup error flow: «Начать с новой базой» keeps the two newest unreadable databases, not all of them
//   · engine restart ↔ history: the play that was running when the engine died is still counted — once
//
// Scratch music (generated WAV files) under .e2e/ and empty data folders — nothing here touches E:\music or the
// copy of the live library.
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { E2E_DIR, isInside } from '../lib/paths.mjs';
import { test } from '../lib/test.mjs';

const SCRATCH = join(E2E_DIR, `rust4-${process.pid}`);

function writeWav(path, secs, hz) {
  const rate = 22050, n = Math.round(rate * secs);
  const b = Buffer.alloc(44 + n * 2);
  b.write('RIFF', 0); b.writeUInt32LE(36 + n * 2, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * 2, 28);
  b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(Math.sin((2 * Math.PI * hz * i) / rate) * 9000), 44 + i * 2);
  writeFileSync(path, b);
}

/** `albums` folders with `perAlbum` tracks of `secs` seconds each; returns the music root. */
function makeMusic(name, albums, perAlbum, secs) {
  const root = join(SCRATCH, name);
  rmSync(root, { recursive: true, force: true });
  for (let a = 1; a <= albums; a++) {
    const dir = join(root, `Artist ${a} - Album ${a}`);
    mkdirSync(dir, { recursive: true });
    for (let t = 1; t <= perAlbum; t++) writeWav(join(dir, `0${t} Track ${a}${t}.wav`), secs, 180 + a * 70 + t * 20);
  }
  return root;
}

const invoke = (riff, cmd, args) => riff.eval(([c, a]) => window.__TAURI_INTERNALS__.invoke(c, a), [cmd, args ?? {}]);
const session = (riff) => { const l = riff.log(); return l.slice(l.map((x) => x.msg.startsWith('---- Riff')).lastIndexOf(true)); };
const P = (riff) => riff.eval(() => { const s = window.__riffTest.usePlayer.getState(); return { status: s.status, id: s.trackId, loading: s.loading, pos: s.status === 'playing' && !s.loading ? s.position + (Date.now() - s.positionAt) / 1000 : s.position, bitPerfect: s.output?.bitPerfect ?? null, err: s.lastError }; });
/** Track ids in path order once the scan has delivered `n` tracks. */
const tracksInOrder = async (riff, n) => {
  await riff.waitFor((want) => window.__riffTest.useLibrary.getState().tracks.size === want, { timeout: 30_000, arg: n }).catch(async () => {
    throw new Error(`library has ${await riff.eval(() => window.__riffTest.useLibrary.getState().tracks.size)} tracks, expected ${n}`);
  });
  return riff.eval(() => [...window.__riffTest.useLibrary.getState().tracks.values()].sort((a, b) => a.path.localeCompare(b.path)).map((t) => t.id));
};
const dropScratch = (name) => { const d = join(SCRATCH, name); if (isInside(d, E2E_DIR)) rmSync(d, { recursive: true, force: true }); };

// ------------------------------------------------------------------------------------------------ exit

test('exit: a scan stuck in a directory read and a stalled teardown do not keep the process around', async ({ assert, launch, note }) => {
  const music = makeMusic('exit', 1, 2, 2);
  // every directory listing takes 30 s and cannot be interrupted; after the orderly shutdown the main thread hangs
  // for 12 s (stand-ins for a busy disk and a window / WebView2 teardown that does not come back)
  let riff = await launch({ data: 'empty', keep: true, env: { RIFF_TEST_SLOW_DIR_MS: '30000', RIFF_TEST_EXIT_STALL_MS: '12000' } });
  const dir = riff.app.dataDir;
  const errors = [];
  try {
    await riff.eval((root) => window.__riffTest.api.setLibraryRoots([root]), music);
    await riff.poll(() => session(riff).some((l) => /every directory listing of a scan takes 30000 ms/.test(l.msg)), Boolean, { what: 'slow scan hook active' });
    await riff.sleep(400);
    assert.equal(await riff.eval(() => window.__riffTest.useLibrary.getState().tracks.size), 0, 'the scan is still in its first directory read');
    // the last thing the user did
    const made = await riff.eval(() => window.__riffTest.api.createPlaylist('e2e-exit-while-scanning', []).then((p) => p.id));
    errors.push(...await riff.takeErrors());

    const exited = new Promise((r) => riff.app.child.once('exit', (code) => r(code)));
    const t0 = Date.now();
    riff.page.evaluate(() => window.__TAURI_INTERNALS__.invoke('test_quit')).catch(() => {});
    const code = await Promise.race([exited, riff.sleep(20_000).then(() => 'timeout')]);
    const exitMs = Date.now() - t0;
    await riff.close({ keep: true });
    const log = session(riff);
    const done = log.find((l) => /^shutdown: done in \d+ ms/.test(l.msg));
    const backendMs = done ? Number(/in (\d+) ms/.exec(done.msg)[1]) : null;
    note('exit', `process gone after ${exitMs} ms (exit code ${code}); backend shutdown ${backendMs} ms; ${log.filter((l) => /^shutdown:|^exit:|scan cancelled/.test(l.msg)).map((l) => l.msg).join(' | ')}`);
    assert.equal(code, 0, 'the app exited by itself, with the exit code of an orderly shutdown');
    assert.ok(done, 'the orderly shutdown ran to its end');
    assert.ok(backendMs < 2000, `the shutdown did not wait for the scan thread (${backendMs} ms)`);
    assert.ok(!log.some((l) => /scan cancelled/.test(l.msg)), 'the scan thread never came back — and nobody waited for it');
    assert.ok(log.some((l) => /^exit: still running 1500 ms after the orderly shutdown/.test(l.msg)), 'the exit watchdog ended the process');
    // shutdown (≈ 0.2 s) + 1.5 s grace; far below the 12 s the teardown would have taken
    assert.ok(exitMs < 6000, `the process was gone after ${exitMs} ms`);
    assert.deepEqual(log.filter((l) => /did not finish/.test(l.msg)).map((l) => l.msg), [], 'no shutdown step timed out');

    // next start: nothing to repair, the last edit is there
    riff = await launch({ data: dir });
    assert.equal(await invoke(riff, 'get_startup_error'), null);
    assert.ok(!session(riff).some((l) => /did not shut down cleanly/.test(l.msg)), 'the next start does not have to check the database');
    assert.ok(await riff.eval((id) => window.__riffTest.usePlaylists.getState().list.some((p) => p.id === id), made), 'the playlist created just before the exit survived');
    errors.push(...await riff.takeErrors());
    assert.deepEqual(errors, [], 'no page errors');
  } finally {
    await riff.close({ keep: false }).catch(() => {});
    if (isInside(dir, E2E_DIR) && dir !== E2E_DIR) rmSync(dir, { recursive: true, force: true });
    dropScratch('exit');
  }
}, { ownInstance: true, timeout: 150_000 });

// ------------------------------------------------------------------------------------------------ analysis ↔ engine

test('analysis: a gain measured for the playing track applies at once; the progress is one counter that never stands still', async ({ assert, launch, note }) => {
  const music = makeMusic('analysis', 2, 2, 90); // 90 s tracks: the first one is still playing when the pass ends
  const total = 4;
  const riff = await launch({ data: 'empty' });
  try {
    await riff.eval((root) => window.__riffTest.api.setLibraryRoots([root]), music);
    const ids = await tracksInOrder(riff, total);
    // bit-perfect chain: exclusive, ReplayGain on (no tags yet → unity gain), every other stage off
    await riff.eval(async (list) => {
      const { api, useEq, useSettings, actions } = window.__riffTest;
      useSettings.getState().set({ autoEqMode: 'off' });
      useEq.getState().set({ enabled: false });
      await api.setAudioSettings({ ...(await api.getAudioSettings()), mode: 'exclusive', replayGain: 'track', rgPreamp: 0, rgPreampNoTags: 0, crossfadeMs: 0, autoContinue: false });
      await api.setShuffle(false); await api.setRepeat('off'); await api.setQueue([]);
      await api.setVolume(1); await api.setMuted(false);
      window.__an = [];
      api.on('library:analyze', (p) => window.__an.push(p));
      await actions.playTracks(list, 0, 'e2e-analysis', 'E2E анализ');
    }, ids);
    await riff.poll(() => P(riff), (p) => p.status === 'playing' && p.id === ids[0] && p.bitPerfect === true, { what: 'playing bit-perfect (no gain yet)', timeout: 15_000 });
    const before = await riff.eval(() => window.__riffTest.api.getAnalyzeProgress());
    assert.deepEqual([before.running, before.done, before.total, before.spectraDone, before.spectraTotal], [false, 0, total, 0, total], 'nothing analysed yet');
    assert.deepEqual([before.loudnessDone, before.loudnessTotal], [0, total], 'no ReplayGain tags: every track needs its loudness measured');

    // pass 1: loudness + spectra in one decode per file
    await riff.eval(() => window.__riffTest.api.analyzeLoudness(false));
    const end1 = await riff.poll(() => riff.eval(() => window.__riffTest.api.getAnalyzeProgress()), (p) => !p.running && p.done === total, { what: 'first pass finished', timeout: 90_000, interval: 250 });
    assert.deepEqual([end1.done, end1.total, end1.spectraDone, end1.loudnessDone, end1.loudnessTotal], [total, total, total, total, total]);
    assert.ok(end1.curves >= 0);
    // … the playing track got its gain while it played: the library has it, and the engine applies it (not unity
    // any more → no longer bit-perfect) without a new track having started
    await riff.poll(() => riff.eval((id) => window.__riffTest.useLibrary.getState().tracks.get(id)?.rgTrackGain ?? null, ids[0]), (g) => typeof g === 'number', { what: 'computed gain in the library store' });
    const p1 = await riff.poll(() => P(riff), (p) => p.bitPerfect === false, { what: 'the engine applies the new gain to the playing track', timeout: 10_000 });
    assert.equal(p1.status, 'playing');
    assert.equal(p1.id, ids[0], 'still the same track — the gain was not picked up by a track change');
    assert.equal(p1.err, null);
    const ev1 = await riff.eval(() => window.__an.splice(0));
    const running1 = ev1.filter((e) => e.running && e.phase === 'tracks');
    note('pass 1', `${ev1.length} events; done: ${running1.map((e) => e.done).join(' → ')} → ${end1.done} of ${end1.total}`);
    assert.ok(running1.length >= 1, 'progress events while decoding');
    for (let i = 0; i < ev1.length; i++) {
      assert.equal(ev1[i].total, total, 'total = every library track');
      assert.ok(ev1[i].done <= ev1[i].total);
      if (i) assert.ok(ev1[i].done >= ev1[i - 1].done, `done never runs backwards (${ev1[i - 1].done} → ${ev1[i].done})`);
    }

    // pass 2: spectra only («перемерить спектры»). The loudness counter stands still at "all done" — the overall one
    // starts over and counts the files as they are decoded again.
    await riff.eval(() => window.__riffTest.api.recomputeAutoEq(true));
    await riff.poll(() => riff.eval(() => window.__an.some((e) => e.running)), Boolean, { what: 'second pass started', timeout: 30_000, interval: 100 });
    const end2 = await riff.poll(() => riff.eval(() => window.__riffTest.api.getAnalyzeProgress()), (p) => !p.running && p.done === total && p.spectraDone === total, { what: 'second pass finished', timeout: 90_000, interval: 250 });
    const ev2 = await riff.eval(() => window.__an.splice(0));
    const running2 = ev2.filter((e) => e.running && e.phase === 'tracks');
    note('pass 2 (spectra only)', `done: ${running2.map((e) => e.done).join(' → ')} → ${end2.done}; loudness ${[...new Set(ev2.map((e) => `${e.loudnessDone}/${e.loudnessTotal}`))].join(', ')}`);
    assert.ok(running2.length >= 1 && running2[0].done < total, `the overall counter starts below the total (${running2[0]?.done})`);
    assert.ok(ev2.every((e) => e.loudnessDone === total && e.loudnessTotal === total), 'the loudness counter does not move in a spectra-only pass');
    for (let i = 1; i < running2.length; i++) assert.ok(running2[i].done >= running2[i - 1].done, 'done grows');
    assert.deepEqual([end2.done, end2.total], [total, total]);
    assert.deepEqual(await riff.takeErrors(), [], 'no page errors');
  } finally {
    await riff.close();
    dropScratch('analysis');
  }
}, { ownInstance: true, timeout: 240_000 });

// ------------------------------------------------------------------------------------------------ startup error flow

test('startup error: «Начать с новой базой» keeps the two newest unreadable databases and removes older ones', async ({ assert, launch, note }) => {
  const GARBAGE = 'not an SQLite database — '.repeat(50);
  const riff = await launch({
    data: 'empty',
    prepare: (dir) => {
      writeFileSync(join(dir, 'library.sqlite'), GARBAGE);
      // left behind by earlier resets (the oldest with its sidecars), plus things that only look similar
      for (const n of ['library.sqlite.bad-100', 'library.sqlite.bad-100-wal', 'library.sqlite.bad-100-shm', 'library.sqlite.bad-150', 'library.sqlite.bad-200', 'library.sqlite.bad-200-wal']) writeFileSync(join(dir, n), `old ${n}`);
      for (const n of ['library.sqlite.bad-note.txt', 'audio.json.corrupt-100']) writeFileSync(join(dir, n), 'keep me');
    },
  });
  const dir = riff.app.dataDir;
  try {
    const err = await invoke(riff, 'get_startup_error');
    assert.equal(err?.kind, 'database');
    assert.equal(err.canReset, true);
    // through the screen, like the user: «Начать с новой базой» → confirm → the app boots
    await riff.page.locator('[data-act="reset"]').click();
    await riff.page.locator('[data-act="reset-confirm"]').click();
    await riff.waitFor(() => !!window.__riffTest?.useLibrary && window.__riffTest.bootMs > 0, { timeout: 30_000 });
    assert.equal(await invoke(riff, 'get_startup_error'), null, 'the reset brought the backend up');
    const left = readdirSync(dir).filter((n) => n.startsWith('library.sqlite.bad-')).sort();
    note('kept', left);
    const fresh = left.filter((n) => /^library\.sqlite\.bad-\d{6,}/.test(n) && !/-(wal|shm)$/.test(n));
    assert.equal(fresh.length, 1, 'the database that just failed was moved aside');
    assert.equal(readFileSync(join(dir, fresh[0]), 'utf8'), GARBAGE, '… unchanged');
    assert.ok(left.includes('library.sqlite.bad-200') && left.includes('library.sqlite.bad-200-wal'), 'the previous one is kept with its sidecar');
    assert.ok(!left.some((n) => /bad-1(00|50)/.test(n)), 'older copies are gone, sidecars included');
    assert.ok(left.includes('library.sqlite.bad-note.txt') && existsSync(join(dir, 'audio.json.corrupt-100')), 'files that only look similar are not touched');
    assert.equal(readFileSync(join(dir, 'library.sqlite')).subarray(0, 15).toString(), 'SQLite format 3');
    assert.ok(riff.log().some((l) => /removed an old unreadable database copy/.test(l.msg)), 'logged');
    assert.deepEqual(await riff.takeErrors(), [], 'no page errors');
  } finally {
    await riff.close();
  }
}, { ownInstance: true, timeout: 120_000 });

// ------------------------------------------------------------------------------------------------ engine restart ↔ history

test('engine restart: the play that was running when the engine died is counted once, by the new engine', async ({ assert, launch, note }) => {
  const music = makeMusic('restart', 1, 2, 7);
  const riff = await launch({ data: 'empty' });
  try {
    await riff.eval((root) => window.__riffTest.api.setLibraryRoots([root]), music);
    const [a, b] = await tracksInOrder(riff, 2);
    const counts = () => riff.eval(([x, y]) => { const t = window.__riffTest.useLibrary.getState().tracks; return [t.get(x).playCount, t.get(y).playCount]; }, [a, b]);
    const plays = () => riff.eval(() => window.__riffTest.api.historyStats('all').then((s) => s.totalPlays));
    assert.deepEqual(await counts(), [0, 0]);
    await riff.eval(async (list) => {
      const { api, actions } = window.__riffTest;
      await api.setAudioSettings({ ...(await api.getAudioSettings()), crossfadeMs: 0, autoContinue: false });
      await api.setShuffle(false); await api.setRepeat('off'); await api.setQueue([]);
      await actions.playTracks(list, 0, 'e2e-restart', 'E2E перезапуск');
    }, [a, b]);
    const playing = await riff.poll(() => P(riff), (p) => p.status === 'playing' && p.id === a && p.pos > 1.2, { what: 'first track audible for a second', timeout: 15_000 });

    // the engine thread ends for good; the glue notices, shows the truth and keeps the session
    await invoke(riff, 'test_fault', { point: 'engine' });
    await riff.poll(() => invoke(riff, 'get_engine_status'), (s) => s.alive === false, { what: 'engine reported dead', timeout: 10_000 });
    const dead = await P(riff);
    assert.notEqual(dead.status, 'playing');
    assert.equal(dead.id, a);
    assert.equal(await plays(), 0, 'a second of a seven-second track is not a play');

    // a new engine: same track, paused where it stopped; the old engine's handle is gone for the glue
    assert.equal((await invoke(riff, 'restart_engine')).alive, true);
    const restored = await riff.poll(() => P(riff), (p) => p.status === 'paused' && p.id === a && p.err === null, { what: 'session restored on the new engine', timeout: 10_000 });
    note('positions', `died at ≈ ${playing.pos.toFixed(2)} s, restored at ${restored.pos.toFixed(2)} s`);
    assert.ok(restored.pos >= 1.0 && restored.pos < 6.5, `restored inside the track (${restored.pos.toFixed(2)} s)`);
    assert.deepEqual(await counts(), [0, 0], 'restoring is not a play');

    // play on: the rest of the track is heard on the new engine → with the second before the crash it is a play
    await riff.eval(() => window.__riffTest.api.play());
    await riff.poll(() => P(riff), (p) => p.status === 'playing' && p.id === b, { what: 'the next track follows by itself', timeout: 20_000, interval: 100 });
    const c = await riff.poll(counts, (v) => v[0] === 1, { what: 'play count of the first track', timeout: 5000 });
    assert.deepEqual(c, [1, 0]);
    assert.equal(await riff.poll(plays, (n) => n === 1, { what: 'one history row', timeout: 5000 }), 1);
    // … and nothing counts twice (a late event of the dead engine, a second tracker session)
    await riff.sleep(1200);
    await riff.eval(() => window.__riffTest.api.stop());
    await riff.sleep(600);
    assert.deepEqual(await counts(), [1, 0], 'the second track was stopped after a second: not a play');
    assert.equal(await plays(), 1);
    assert.equal((await invoke(riff, 'get_engine_status')).alive, true);
    assert.deepEqual(await riff.takeErrors(), [], 'no page errors');
  } finally {
    await riff.close();
    dropScratch('restart');
    try { if (existsSync(SCRATCH) && readdirSync(SCRATCH).length === 0) rmSync(SCRATCH, { recursive: true, force: true }); } catch { /* scratch */ }
  }
}, { ownInstance: true, timeout: 150_000 });
