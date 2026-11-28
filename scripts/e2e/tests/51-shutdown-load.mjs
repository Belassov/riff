// Exit while everything is busy: playback running, the background analysis pass decoding an album,
// a full rescan reading tags, and the user's last edits (a new playlist, a ♥) only milliseconds old.
// The app must be gone quickly (no step waits for the busy threads), the edits and the session must
// be on disk, the database must be sound, and the next start must not need a repair.
//
// Runs on a copy of the live library (reads E:\music only: tags + decoding). When that library is
// already fully analysed the analysis part is skipped (noted) — the rescan still provides the load.
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { E2E_DIR, isInside } from '../lib/paths.mjs';
import { test } from '../lib/test.mjs';

const P = (riff) => riff.eval(() => { const s = window.__riffTest.usePlayer.getState(); return { status: s.status, id: s.trackId, pos: s.status === 'playing' ? s.position + (Date.now() - s.positionAt) / 1000 : s.position, src: s.context?.sourceId ?? null }; });
const lastSession = (riff) => { const l = riff.log(); return l.slice(l.map((x) => x.msg.startsWith('---- Riff')).lastIndexOf(true)); };

test('quitting under load is fast and loses nothing', async ({ assert, launch, note }) => {
  let riff = await launch({ data: 'copy-of-live', analyze: true, keep: true });
  const dir = riff.app.dataDir;
  const errors = [];
  try {
    // playback (null device, real-time paced)
    const pl = await riff.eval(async () => {
      const { actions, usePlaylists, useLibrary } = window.__riffTest;
      const p = usePlaylists.getState().list.find((x) => x.kind === 'normal' && x.trackIds.length >= 10);
      const lib = useLibrary.getState();
      const i = Math.max(0, p.trackIds.findIndex((id) => (lib.tracks.get(id)?.duration ?? 0) >= 120)); // long enough to seek to 0:42
      await actions.playTracks(p.trackIds, i, p.id, p.name);
      return { id: p.id, track: p.trackIds[i], ids: p.trackIds.slice(0, 5), tracks: lib.tracks.size, unloved: p.trackIds.find((id) => !lib.tracks.get(id)?.loved) };
    });
    await riff.poll(() => P(riff), (p) => p.status === 'playing' && p.id === pl.track && p.pos > 1, { what: 'playing', timeout: 15_000 });

    // background analysis: starts 15 s after the process did (when anything is left to analyse)
    const progress = () => riff.eval(() => window.__riffTest.api.getAnalyzeProgress());
    const first = await progress();
    const pending = first.total - first.done > 0 || first.spectraTotal - first.spectraDone > 0;
    let analysing = false;
    if (pending) {
      analysing = await riff.poll(progress, (p) => p.running && p.phase === 'tracks', { what: 'analysis pass decoding', timeout: 40_000, interval: 250 }).then(() => true, () => false);
    }
    note('analysis', pending ? (analysing ? `running (${first.done}/${first.total} loudness, ${first.spectraDone}/${first.spectraTotal} spectra)` : 'pending but did not start in 40 s') : 'nothing left to analyse — skipped');

    // full rescan: quit while it is reading tags
    await riff.eval(() => { window.__scanSeen = []; window.__riffTest.api.on('library:scan', (p) => window.__scanSeen.push(p.phase)); });
    await riff.eval(() => window.__riffTest.api.rescan(true));
    await riff.poll(() => riff.eval(() => window.__scanSeen.length), (n) => n >= 2, { what: 'scan progress events', timeout: 20_000, interval: 25 });

    // the last things the user did
    const made = await riff.eval(async ([ids, unloved]) => {
      const { api } = window.__riffTest;
      const p = await api.createPlaylist('e2e-shutdown-under-load', ids);
      if (unloved != null) await api.setLoved(unloved, true);
      await api.seek(42);
      return p.id;
    }, [pl.ids, pl.unloved ?? null]);
    await riff.poll(() => P(riff), (p) => p.pos >= 42 && p.pos < 50, { what: 'seeked' });
    const scanPhases = await riff.eval(() => [...new Set(window.__scanSeen)]);
    const scanning = !scanPhases.includes('done');
    note('scan at exit', scanning ? `in flight (${scanPhases.join(', ')})` : `already finished (${scanPhases.join(', ')})`);
    errors.push(...await riff.takeErrors());

    // quit and time it: from the request to the process being gone
    const exited = new Promise((r) => riff.app.child.once('exit', (code) => r(code)));
    const t0 = Date.now();
    riff.page.evaluate(() => window.__TAURI_INTERNALS__.invoke('test_quit')).catch(() => {});
    const code = await Promise.race([exited, riff.sleep(15_000).then(() => 'timeout')]);
    const exitMs = Date.now() - t0;
    await riff.close({ keep: true });
    const log = lastSession(riff);
    const done = log.find((l) => /^shutdown: done in \d+ ms/.test(l.msg));
    const backendMs = done ? Number(/in (\d+) ms/.exec(done.msg)[1]) : null;
    note('exit', `process gone after ${exitMs} ms (exit code ${code}); backend shutdown ${backendMs} ms; ${log.filter((l) => /^shutdown:|scan cancelled/.test(l.msg)).map((l) => l.msg).join(' | ')}`);
    assert.equal(code, 0, 'the app exited by itself');
    assert.ok(done, 'the orderly shutdown ran to its end');
    assert.ok(backendMs < 2000, `backend shutdown took ${backendMs} ms`);
    // The process itself normally ends ~0.1 s later. Once in ~25 runs on a machine saturated by
    // other test instances it lingered for 7.6 s after a 0.16 s backend shutdown. Since round 4
    // the shutdown ends by releasing the single-instance lock and arming a 1.5 s exit watchdog
    // (lifecycle.rs; `71-rust-round4.mjs` shows it cutting a stalled teardown short), so a
    // teardown that hangs in user mode cannot do that any more. What no process can cut short
    // is one of its own threads sitting inside a kernel call (a directory read on a saturated
    // disk): Windows ends the process when that call returns. Hence still the loose bound here —
    // everything is on disk by then and a relaunch is a fresh start; a real hang still fails.
    const forced = log.some((l) => /^exit: still running/.test(l.msg));
    if (exitMs > 2000 || forced) note('slow process exit', `${exitMs} ms after a ${backendMs} ms backend shutdown${forced ? ' (ended by the exit watchdog)' : ''}`);
    assert.ok(exitMs < 15_000, `the process was gone after ${exitMs} ms`);
    assert.deepEqual(log.filter((l) => /did not finish/.test(l.msg)).map((l) => l.msg), [], 'no shutdown step timed out');
    assert.deepEqual(log.filter((l) => l.level === 'ERROR').map((l) => l.msg), [], 'no backend errors');

    // the database on disk, before anything opens it again
    let db = null;
    try {
      const { DatabaseSync } = await import('node:sqlite');
      const d = new DatabaseSync(join(dir, 'library.sqlite'), { readOnly: true });
      try {
        const one = (q, ...a) => Object.values(d.prepare(q).get(...a))[0];
        db = { check: one('PRAGMA quick_check'), tracks: Number(one('SELECT count(*) FROM tracks')), dirty: one("SELECT value FROM settings WHERE key = 'dirty'"), items: Number(one('SELECT count(*) FROM playlist_items WHERE playlist_id = ?', made)) };
      } finally { d.close(); }
    } catch (e) { note('db check skipped', String(e)); }
    if (db) {
      note('db', db);
      assert.equal(db.check, 'ok');
      assert.equal(db.tracks, pl.tracks, 'the cancelled full rescan removed nothing');
      assert.equal(db.items, pl.ids.length, 'the playlist created just before the exit is in the database');
      assert.equal(db.dirty, '0', 'the shutdown was recorded as clean');
    }

    // next start: no repair, everything is there
    riff = await launch({ data: dir });
    const log2 = lastSession(riff);
    assert.equal(await riff.eval(() => window.__riffTest.api.getStartupError()), null);
    assert.ok(!log2.some((l) => /did not shut down cleanly/.test(l.msg)), 'the next start does not have to check the database');
    const back = await riff.eval(([id, unloved]) => {
      const { usePlaylists, useLibrary } = window.__riffTest;
      return { n: usePlaylists.getState().list.find((p) => p.id === id)?.trackIds.length ?? null, loved: unloved == null ? null : useLibrary.getState().tracks.get(unloved)?.loved, tracks: useLibrary.getState().tracks.size };
    }, [made, pl.unloved ?? null]);
    assert.equal(back.n, pl.ids.length, 'the new playlist survived');
    if (pl.unloved != null) assert.equal(back.loved, true, 'the ♥ survived');
    assert.equal(back.tracks, pl.tracks);
    const p = await P(riff);
    note('session', `track ${p.id} @ ${p.pos.toFixed(1)} s ${p.status}`);
    assert.equal(p.status, 'paused');
    assert.equal(p.id, pl.track, 'same track');
    assert.equal(p.src, pl.id);
    assert.ok(p.pos >= 41 && p.pos < 60, `position from just before the exit (${p.pos.toFixed(1)} s)`);
    errors.push(...await riff.takeErrors());
    assert.deepEqual(errors, [], 'no page errors');
  } finally {
    await riff.close({ keep: false }).catch(() => {});
    if (isInside(dir, E2E_DIR) && dir !== E2E_DIR) rmSync(dir, { recursive: true, force: true });
  }
}, { ownInstance: true, timeout: 180_000 });
