// Library → playlist → playback (null audio, real time) → transport.
import { test } from '../lib/test.mjs';

/** Interpolated position, same formula as the UI's getPosition(). */
const position = (riff) => riff.eval(() => {
  const s = window.__riffTest.usePlayer.getState();
  const p = s.status === 'playing' ? s.position + (Date.now() - s.positionAt) / 1000 : s.position;
  return Math.max(0, Math.min(s.duration || 0, p));
});
const titleOf = (riff, id) => riff.eval((i) => window.__riffTest.useLibrary.getState().tracks.get(i)?.title ?? null, id);

test('library loads (> 4000 tracks) and the sidebar lists the playlists', async ({ riff, assert, note }) => {
  const lib = await riff.eval(() => { const l = window.__riffTest.useLibrary.getState(); return { loaded: l.loaded, tracks: l.tracks.size, albums: l.albumList.length, artists: l.artists.length, roots: l.roots }; });
  note('library', lib);
  assert.ok(lib.loaded, 'library store loaded');
  assert.ok(lib.tracks > 4000, `tracks: ${lib.tracks}`);
  assert.ok(lib.albums > 100, `albums: ${lib.albums}`);
  const playlists = await riff.eval(() => window.__riffTest.usePlaylists.getState().list.map((p) => ({ id: p.id, name: p.name, kind: p.kind })));
  assert.ok(playlists.some((p) => p.id === 'all'), '«Все треки» exists');
  assert.ok(playlists.filter((p) => p.kind === 'normal').length >= 1, 'at least one normal playlist');
  assert.equal(await riff.page.locator('.sb-item[data-pid]').count(), playlists.length, 'every playlist has a sidebar item');
  // the null backend, not a device: the harness must never play through the user's DAC
  const log = riff.log().map((l) => l.msg);
  assert.ok(log.some((m) => /null output/.test(m)), 'riff.log confirms the null audio backend');
  assert.ok(log.some((m) => /\[TEST MODE\]/.test(m)), 'riff.log confirms test mode');
});

test('opens a playlist from the sidebar', async ({ riff, assert }) => {
  const pl = await riff.eval(() => window.__riffTest.usePlaylists.getState().list.find((p) => p.kind === 'normal' && p.trackIds.length >= 10));
  assert.ok(pl, 'a normal playlist with ≥ 10 tracks exists in the live data');
  await riff.click(`.sb-item[data-pid="${pl.id}"]`);
  await riff.waitFor((id) => window.__riffTest.useUi.getState().activePlaylistId === id, { arg: pl.id });
  await riff.waitFor((name) => document.querySelector('.pl-h1')?.getAttribute('title') === name, { arg: pl.name });
  await riff.waitFor(() => document.querySelectorAll('.tt-row').length >= 5);
  assert.equal(await riff.eval(() => window.__riffTest.useSettings.getState().view), 'playlist');
  assert.ok(await riff.page.locator(`.sb-item.on[data-pid="${pl.id}"]`).count(), 'sidebar item is marked active');
});

test('double-click plays the track; position, time text and waveform advance', async ({ riff, page, assert, note }) => {
  const row = page.locator('.tt-row[data-i="2"]');
  const rowTitle = (await row.locator('.c-title').innerText()).trim();
  await row.locator('.c-title').dblclick();
  // (`loading`: the engine already says "playing" while the source is still being opened — no output yet)
  await riff.waitFor(() => { const s = window.__riffTest.usePlayer.getState(); return s.status === 'playing' && !s.loading && !!s.output; }, { timeout: 10_000 });
  const s = await riff.player();
  assert.equal(s.output?.deviceName, 'Null output', 'playing through the null backend');
  assert.equal(await titleOf(riff, s.trackId), rowTitle, 'the double-clicked row is the playing track');
  assert.equal(s.lastError, null);
  await riff.waitFor(() => !!document.querySelector('.tt-row.playing'));
  assert.equal((await page.locator('.tt-row.playing .c-title').innerText()).trim(), rowTitle, 'row is marked as playing');
  assert.ok((await page.locator('.tr-title').innerText()).includes(rowTitle), 'transport shows the title');

  // real-time null output: ~2 s of audio in 2 s of wall clock
  const wave = () => riff.eval(() => document.querySelector('.tr-wave .wf-canvas').toDataURL());
  const p0 = await position(riff), w0 = await wave(), t0 = Date.now();
  await riff.sleep(2000);
  const p1 = await position(riff), w1 = await wave(), dt = (Date.now() - t0) / 1000;
  note('position advance', `${(p1 - p0).toFixed(2)} s in ${dt.toFixed(2)} s`);
  assert.ok(Math.abs(p1 - p0 - dt) < 0.6, `position advanced ${(p1 - p0).toFixed(2)} s in ${dt.toFixed(2)} s`);
  assert.notEqual(w0, w1, 'waveform canvas repainted (progress moved)');
  const drawn = await riff.eval(() => { const c = document.querySelector('.tr-wave .wf-canvas'); const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data; let n = 0; for (let i = 3; i < d.length; i += 4) if (d[i]) n++; return n; });
  assert.ok(drawn > 1000, `waveform has peaks drawn (${drawn} px)`);
  const shown = (await page.locator('.tr-pos').innerText()).trim();
  assert.match(shown, /^\d+:\d\d$/);
  const [m, sec] = shown.split(':').map(Number);
  assert.ok(Math.abs(m * 60 + sec - p1) <= 2, `time text ${shown} matches position ${p1.toFixed(1)}`);
  // a backend state event arrived while playing (the viz stream is on)
  assert.ok(await riff.eval(() => document.querySelector('.np-spectrum, .np-viz canvas') != null), 'spectrum is shown');
  await riff.screenshot('shots/playing');
});

test('pause, seek and next', async ({ riff, page, assert }) => {
  // pause with Space
  await page.locator('.tt-scroll').focus();
  await riff.press('Space');
  await riff.waitFor(() => window.__riffTest.usePlayer.getState().status === 'paused');
  const a = await position(riff);
  await riff.sleep(700);
  assert.ok(Math.abs((await position(riff)) - a) < 0.05, 'position does not move while paused');

  // +5 s with →
  await riff.press('ArrowRight');
  await riff.poll(() => position(riff), (p) => Math.abs(p - (a + 5)) < 0.5, { what: 'seek +5 s' });

  // click the middle of the waveform
  const dur = (await riff.player()).duration;
  const box = await page.locator('.tr-wave').boundingBox();
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await riff.poll(() => position(riff), (p) => Math.abs(p - dur / 2) < dur * 0.03 + 1, { what: `seek to the middle (${(dur / 2).toFixed(0)} s)` });

  // resume, then next track (Ctrl+→) = the next one in the play context
  await riff.eval(() => window.__riffTest.api.setShuffle(false));
  await riff.press('Space');
  await riff.waitFor(() => window.__riffTest.usePlayer.getState().status === 'playing');
  const before = await riff.eval(() => { const s = window.__riffTest.usePlayer.getState(); return { id: s.trackId, next: s.context.trackIds[s.context.index + 1] }; });
  await riff.press('Ctrl+ArrowRight');
  await riff.waitFor((id) => window.__riffTest.usePlayer.getState().trackId === id, { arg: before.next, timeout: 10_000 });
  await riff.waitFor(() => window.__riffTest.usePlayer.getState().status === 'playing', { timeout: 10_000 });
  const p = await riff.poll(() => position(riff), (v) => v > 0.3 && v < 8, { what: 'the next track playing from its start', timeout: 10_000 });
  assert.ok(p < 8);
  assert.equal((await page.locator('.tt-row.playing .c-title').innerText()).trim(), await titleOf(riff, before.next), 'playing mark moved to the next row');

  // previous (Ctrl+←) within the first 3 s goes back to the track before (later it restarts the track)
  await riff.eval(() => window.__riffTest.api.seek(0));
  await riff.press('Ctrl+ArrowLeft');
  await riff.waitFor((id) => window.__riffTest.usePlayer.getState().trackId === id, { arg: before.id, timeout: 10_000 });

  // the transport buttons work too
  await page.locator('.tr-play').click();
  await riff.waitFor(() => window.__riffTest.usePlayer.getState().status === 'paused');
});
