// Seekbar peaks after a track change (bug seen in fullscreen: the waveform stayed a flat line after «next»).
// - quick skips over tracks without cached peaks: the work for skipped tracks is dropped, the track that stays
//   gets its waveform within a few seconds;
// - while a track plays, the next one's peaks are computed ahead of time: after «next» it is drawn at once.
import { test } from '../lib/test.mjs';

/** Columns of the waveform canvas painted taller than a flat bar (the playhead is ~2 columns). */
const tallColumns = (riff, sel) => riff.eval((s) => {
  const c = document.querySelector(s);
  if (!c || !c.width) return -1;
  const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
  let n = 0;
  for (let x = 0; x < c.width; x += 3) {
    let top = -1, bot = -1;
    for (let y = 0; y < c.height; y++) if (d[(y * c.width + x) * 4 + 3] > 40) { if (top < 0) top = y; bot = y; }
    if (top >= 0 && bot - top > 8) n++;
  }
  return n;
}, sel);

/** Tracks ≥ 90 s never played (peaks are computed when a track is shown, so these have none cached), spread over
 *  the library. */
const uncachedTracks = (riff, n) => riff.eval((n) => {
  const all = [...window.__riffTest.useLibrary.getState().tracks.values()]
    .filter((x) => x.duration > 90 && !x.playCount && !x.lastPlayed).sort((a, b) => a.id - b.id);
  const out = [];
  for (let i = 3; i < all.length && out.length < n; i += Math.max(1, Math.floor(all.length / (n + 1)))) out.push(all[i].id);
  return out;
}, n);

test('fullscreen: quick skips — the waveform of the track that stays is drawn, the next one is prefetched', async ({ riff, assert, note }) => {
  const ids = await uncachedTracks(riff, 6);
  assert.ok(ids.length >= 6, 'tracks to play');
  await riff.eval(() => window.__riffTest.useSettings.setState({ animations: true }));
  await riff.command('view.nowPlaying');
  await riff.waitFor(() => !!document.querySelector('.npf-wave .wf-canvas'));
  const SEL = '.npf-wave .wf-canvas';

  // the copied live settings may have shuffle on: the skips below walk the list in order
  await riff.eval(() => window.__riffTest.api.setShuffle(false));
  await riff.eval((ids) => window.__riffTest.api.playContext({ sourceId: 'search', sourceName: 'e2e', trackIds: ids, index: 0 }), ids);
  await riff.waitFor(() => window.__riffTest.usePlayer.getState().status === 'playing', { timeout: 15_000 });
  // three quick skips while the peaks of the first tracks are still being computed
  for (let i = 0; i < 3; i++) { await riff.eval(() => window.__riffTest.api.next()); await riff.sleep(120); }
  await riff.poll(() => riff.player(), (s) => s.trackId === ids[3], { what: 'the fourth track current', timeout: 15_000 });
  const t0 = Date.now();
  await riff.poll(() => tallColumns(riff, SEL), (n) => n > 40, { what: 'waveform of the track that stayed', timeout: 12_000 });
  note('drawn after skips', `${Date.now() - t0} ms`);

  // the next track's peaks are computed while this one plays (≈2.5 s after its own are on screen)
  await riff.sleep(6000);
  await riff.eval(() => window.__riffTest.api.next());
  await riff.poll(() => riff.player(), (s) => s.trackId === ids[4], { what: 'the fifth track current', timeout: 15_000 });
  const t1 = Date.now();
  await riff.poll(() => tallColumns(riff, SEL), (n) => n > 40, { what: 'prefetched waveform drawn', timeout: 3_000, interval: 50 });
  note('prefetched, drawn after next', `${Date.now() - t1} ms`);

  await riff.eval(() => window.__riffTest.api.pause());
  await riff.press('Escape');
  assert.deepEqual(await riff.takeErrors(), [], 'no page errors');
});

test('a slow peaks computation for a skipped track is dropped: the track that stays is not stuck behind it', async ({ launch, assert, note }) => {
  // every decoded buffer of a peaks computation takes 12 ms longer (a busy disk / CPU, as when the bug was seen)
  const riff = await launch({ env: { RIFF_TEST_PEAKS_SLOW_MS: '12' } });
  try {
    const ids = await uncachedTracks(riff, 4);
    await riff.command('view.nowPlaying');
    await riff.waitFor(() => !!document.querySelector('.npf-wave .wf-canvas'));
    const SEL = '.npf-wave .wf-canvas';
    const play = (i) => riff.eval((a) => window.__riffTest.api.playContext({ sourceId: 'search', sourceName: 'e2e', trackIds: a.ids, index: a.i }), { ids, i });
    // a slow computation in flight, then a jump to another uncached track
    await play(1);
    await riff.sleep(400);
    const t = Date.now();
    await play(3);
    await riff.poll(() => riff.player(), (s) => s.trackId === ids[3], { what: 'jumped', timeout: 15_000 });
    await riff.poll(() => tallColumns(riff, SEL), (n) => n > 40, { what: 'waveform after the jump', timeout: 60_000, interval: 100 });
    const after = Date.now() - t;
    // the skipped track's work was dropped, not finished: its peaks are not in the cache (asking now computes them
    // again — slow — instead of answering at once; before the fix it was finished and cached behind the user's back)
    const t2 = Date.now();
    await riff.eval((id) => window.__riffTest.api.getWaveform(id, true).catch(() => null), ids[1]);
    const again = Date.now() - t2;
    note('timings', `waveform after the jump ${after} ms; the skipped track asked again: ${again} ms`);
    assert.ok(again > 300, `the skipped track's computation was dropped (asked again: ${again} ms)`);
    await riff.eval(() => window.__riffTest.api.pause());
    assert.deepEqual(await riff.takeErrors(), [], 'no page errors');
  } finally {
    await riff.close();
  }
}, { ownInstance: true, timeout: 180_000 });
