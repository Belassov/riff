// What must survive a restart: session (track, position, volume — always paused), UI settings, playlists.
// Also the first-run state with an empty data dir, and a file that disappeared from disk.
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { E2E_DIR, isInside } from '../lib/paths.mjs';
import { test } from '../lib/test.mjs';

const P = (riff) => riff.eval(() => { const s = window.__riffTest.usePlayer.getState(); return { status: s.status, id: s.trackId, pos: s.status === 'playing' ? s.position + (Date.now() - s.positionAt) / 1000 : s.position, idx: s.context?.index ?? null, src: s.context?.sourceId ?? null, volume: s.volume, err: s.lastError }; });

test('session, settings and playlists survive a restart', async ({ assert, launch, note }) => {
  let riff = await launch({ data: 'copy-of-live', keep: true });
  const dir = riff.app.dataDir;
  let errors = [];
  try {
    const pl = await riff.eval(async () => {
      const { api, usePlaylists, useSettings, actions } = window.__riffTest;
      const p = usePlaylists.getState().list.find((x) => x.kind === 'normal' && x.trackIds.length >= 10);
      actions.openPlaylist(p.id);
      await actions.playTracks(p.trackIds, 3, p.id, p.name);
      useSettings.getState().set({ style: 'vinyl', mode: 'light', density: 'compact' });
      await api.createPlaylist('e2e-persist', p.trackIds.slice(0, 3));
      return { id: p.id, track: p.trackIds[3] };
    });
    await riff.poll(() => P(riff), (p) => p.status === 'playing' && p.id === pl.track, { what: 'playing', timeout: 10_000 });
    await riff.eval(() => window.__riffTest.api.seek(61));
    await riff.eval(() => window.__riffTest.api.setVolume(0.42));
    await riff.poll(() => P(riff), (p) => p.pos >= 61.5 && Math.abs(p.volume - 0.42) < 0.001, { what: 'seeked + volume set' });
    const before = await P(riff);
    errors = await riff.takeErrors();
    await riff.close({ keep: true }); // clean exit → session + ui.json flushed

    riff = await launch({ data: dir });
    const after = await P(riff);
    note('session', `track ${before.id} @ ${before.pos.toFixed(1)} s playing → track ${after.id} @ ${after.pos.toFixed(1)} s ${after.status}`);
    assert.equal(after.id, before.id, 'same track');
    assert.equal(after.status, 'paused', 'a restored session never starts playing by itself');
    assert.ok(Math.abs(after.pos - before.pos) < 4, `position restored (${before.pos.toFixed(1)} → ${after.pos.toFixed(1)})`);
    assert.equal(after.idx, 3);
    assert.equal(after.src, pl.id);
    assert.ok(Math.abs(after.volume - 0.42) < 0.001, 'volume restored');
    const ui = await riff.eval(() => { const s = window.__riffTest.useSettings.getState(); return { style: s.style, mode: s.mode, density: s.density, active: window.__riffTest.useUi.getState().activePlaylistId, dom: `${document.documentElement.dataset.style}/${document.documentElement.dataset.mode}`, persisted: window.__riffTest.usePlaylists.getState().list.find((p) => p.name === 'e2e-persist')?.trackIds.length ?? null }; });
    assert.deepEqual({ style: ui.style, mode: ui.mode, density: ui.density }, { style: 'vinyl', mode: 'light', density: 'compact' }, 'look restored');
    assert.equal(ui.dom, 'vinyl/light', 'theme applied to the document');
    assert.equal(ui.active, pl.id, 'the open playlist is reopened');
    assert.equal(ui.persisted, 3, 'the created playlist is still there with its tracks');
    // resume continues from the restored position
    await riff.press('Space');
    const resumed = await riff.poll(() => P(riff), (p) => p.status === 'playing' && p.pos > after.pos + 0.5, { what: 'resumed', timeout: 10_000 });
    assert.ok(resumed.pos < after.pos + 8, 'continues where it stopped');
    errors.push(...await riff.takeErrors());
    assert.deepEqual(errors, [], 'no page errors in either run');
  } finally {
    await riff.close({ keep: false }).catch(() => {});
    if (isInside(dir, E2E_DIR) && dir !== E2E_DIR) rmSync(dir, { recursive: true, force: true });
  }
}, { ownInstance: true, timeout: 120_000 });

test('first run with an empty data dir: onboarding screen, every hotkey is harmless', async ({ assert, launch, note }) => {
  const riff = await launch({ data: 'empty' });
  try {
    const st = await riff.eval(() => ({ tracks: window.__riffTest.useLibrary.getState().tracks.size, roots: window.__riffTest.useLibrary.getState().roots, playlists: window.__riffTest.usePlaylists.getState().list.map((p) => p.id), text: document.querySelector('#root').innerText }));
    assert.equal(st.tracks, 0);
    assert.deepEqual(st.roots, []);
    assert.ok(st.playlists.includes('all'), 'auto playlists exist');
    assert.ok(st.text.includes('Выбрать папку'), 'the first-run call to action is shown');
    await riff.screenshot('shots/first-run');
    // nothing to play, nothing selected: none of these may throw or open a native dialog
    for (const k of ['Space', 'Ctrl+ArrowRight', 'Ctrl+ArrowLeft', 'ArrowRight', 'Ctrl+J', 'Enter', 'Delete', 'Ctrl+A', 'Ctrl+Z', 'Ctrl+Y', 'Ctrl+B', 'F2', 'Escape', 'Ctrl+E', 'Escape', 'Ctrl+Shift+L', 'Escape', 'Ctrl+,', 'Escape', 'F1', 'Escape', 'Ctrl+K', 'Escape', 'Ctrl+2', 'Ctrl+F', 'Escape', 'Backspace', 'Ctrl+1']) await riff.press(k);
    await riff.press('Ctrl+M');
    await riff.poll(() => riff.windowSize(), (s) => s.width === 400, { what: 'mini mode with nothing playing' });
    await riff.screenshot('shots/first-run-mini');
    await riff.press('Ctrl+M');
    await riff.poll(() => riff.windowSize(), (s) => s.width > 400, { what: 'back from mini' });
    // «Выбрать папку»: the native picker is replaced in test mode (no RIFF_TEST_PICK_FOLDER = cancelled)
    await riff.clickText('Выбрать папку');
    await riff.sleep(400);
    assert.deepEqual(await riff.eval(() => window.__riffTest.useLibrary.getState().roots), [], 'cancelled picker changes nothing');
    const p = await riff.player();
    assert.equal(p.status, 'stopped');
    assert.equal(p.trackId, null);
    const errors = await riff.takeErrors();
    assert.deepEqual(errors, [], 'no page errors');
    const warns = riff.log().filter((l) => l.level !== 'INFO');
    note('backend warnings', warns.length ? warns.map((w) => w.msg) : 'none');
    assert.deepEqual(warns.filter((w) => w.level === 'ERROR'), [], 'no backend errors');
  } finally {
    await riff.close();
  }
}, { ownInstance: true, timeout: 120_000 });

test('a file that vanished from disk is flagged and skipped, playback goes on', async ({ assert, launch, note }) => {
  let victim = null;
  const riff = await launch({
    data: 'copy-of-live',
    // point the 2nd track of the first normal playlist at a file that does not exist (in the COPY of the db)
    prepare: async (dir) => {
      const { DatabaseSync } = await import('node:sqlite');
      const db = new DatabaseSync(join(dir, 'library.sqlite'));
      try {
        const pl = db.prepare("SELECT id FROM playlists WHERE kind = 'normal' ORDER BY position LIMIT 1").get();
        const row = db.prepare('SELECT pi.track_id AS id, t.title AS title FROM playlist_items pi JOIN tracks t ON t.id = pi.track_id WHERE pi.playlist_id = ? ORDER BY pi.pos LIMIT 1 OFFSET 1').get(pl.id);
        const gone = String.raw`E:\music\__riff_e2e_missing__\gone.flac`; // never created — E:\music is read-only for us
        db.prepare('UPDATE tracks SET path = ?, path_key = ?, file_size = 12345, file_mtime = 1 WHERE id = ?').run(gone, gone.toLowerCase(), row.id);
        victim = { id: row.id, title: row.title, pl: pl.id };
      } finally { db.close(); }
      // The copied session carries the live player's play mode: with shuffle on, «the next track» is not row 2
      // (the steps below count rows). Start in playlist order; the shuffled case is checked at the end.
      const af = join(dir, 'audio.json');
      if (existsSync(af)) {
        const a = JSON.parse(readFileSync(af, 'utf8'));
        if (a.player) { a.player.shuffle = false; a.player.repeat = 'off'; }
        writeFileSync(af, JSON.stringify(a));
      }
    },
  });
  try {
    // the startup rescan notices
    await riff.poll(() => riff.eval((id) => window.__riffTest.useLibrary.getState().tracks.get(id)?.missing === true, victim.id), Boolean, { what: 'track marked missing after the startup scan', timeout: 20_000 });
    await riff.click(`.sb-item[data-pid="${victim.pl}"]`);
    await riff.waitFor(() => document.querySelectorAll('.tt-row').length > 3);
    assert.ok(await riff.page.locator('.tt-row.missing[data-i="1"] .c-warn').count(), 'the row shows the «file not found» mark');

    // double-click it: no crash, the engine reports the error and plays the next track
    await riff.page.locator('.tt-row[data-i="1"] .c-title').dblclick();
    // the failure reaches the user (e2e-round1 #1): a toast naming the track, with «Потерянные файлы» (round 6 #17: no «Показать в Проводнике» for a file that is gone)
    const toasts = await riff.poll(() => riff.eval(() => window.__riffTest.useUi.getState().toasts.map((t) => ({ text: t.text, action: t.action?.label ?? null }))),
      (l) => l.some((t) => /не найден/i.test(t.text)), { what: 'a «file not found» toast', timeout: 15_000, interval: 100 });
    const said = toasts.find((t) => /не найден/i.test(t.text));
    note('toast', said);
    assert.ok(said.text.includes(victim.title), `the toast names the track: ${said.text}`);
    assert.equal(said.action, 'Потерянные файлы');
    assert.equal(await riff.page.locator('.tr-alert').count(), 0, 'a missing file is not a device problem: no transport bar');
    const p = await riff.poll(() => riff.player(), (s) => s.status === 'playing' && s.trackId !== victim.id && s.context?.index === 2, { what: 'the next track playing instead', timeout: 15_000 });
    note('engine error', p.lastError);
    assert.ok(p.lastError && /не удалось|не найден|not found|ошибка/i.test(p.lastError), 'the engine reported why');

    // gapless run from track 1 into the missing one → skipped as well
    await riff.page.locator('.tt-row[data-i="0"] .c-title').dblclick();
    const first = await riff.poll(() => riff.player(), (s) => s.status === 'playing' && s.context?.index === 0 && s.duration > 0, { what: 'first track playing', timeout: 10_000 });
    await riff.eval((d) => window.__riffTest.api.seek(d - 3), first.duration);
    await riff.poll(() => riff.player(), (s) => s.status === 'playing' && s.context?.index === 2, { what: 'skipped over the missing track at the end of the previous one', timeout: 20_000 });

    // shuffle on: double-click the missing track → it is skipped to another track of the shuffled order
    await riff.eval(() => window.__riffTest.api.setShuffle(true));
    await riff.page.locator('.tt-row[data-i="0"] .c-title').dblclick(); // a user play clears the last error
    await riff.poll(() => riff.player(), (s) => s.shuffle === true && s.status === 'playing' && s.context?.index === 0 && s.lastErrorTrackId == null, { what: 'shuffle on, row 0 playing' });
    await riff.page.locator('.tt-row[data-i="1"] .c-title').dblclick();
    const sh = await riff.poll(() => riff.player(), (s) => s.status === 'playing' && !s.loading && s.trackId !== victim.id && s.context?.index !== 1 && s.lastErrorTrackId === victim.id,
      { what: 'shuffle: the missing track skipped', timeout: 15_000 });
    note('shuffle', `skipped to row ${sh.context.index}`);
    assert.deepEqual(await riff.takeErrors(), [], 'no page errors');
  } finally {
    await riff.close();
  }
}, { ownInstance: true, timeout: 120_000 });
