// Engine behaviour through the real IPC: auto-advance, play counts, stop-after-current, queue order, rapid skips.
// Play counts follow the scrobble rule (>= 50 % of the track or 4 min really listened, counted when the play ends):
// starting a track or skipping through it does not make it "played". The counting itself is covered in
// 40-library-tools.mjs (a short track heard to its end).
import { test } from '../lib/test.mjs';

const P = (riff) => riff.eval(() => {
  const s = window.__riffTest.usePlayer.getState();
  return { status: s.status, id: s.trackId, pos: s.status === 'playing' ? s.position + (Date.now() - s.positionAt) / 1000 : s.position, dur: s.duration, idx: s.context?.index ?? null, src: s.context?.sourceId ?? null, queue: s.queue, err: s.lastError, stopAfter: s.stopAfterCurrent };
});
const track = (riff, id) => riff.eval((i) => { const t = window.__riffTest.useLibrary.getState().tracks.get(i); return t ? { title: t.title, playCount: t.playCount } : null; }, id);
/** Start the first normal playlist (≥ 20 tracks) from its first track, shuffle/repeat off. */
async function startPlaylist(riff) {
  const pl = await riff.eval(async () => {
    const { api, usePlaylists, actions } = window.__riffTest;
    await api.setShuffle(false); await api.setRepeat('off'); await api.setQueue([]); await api.setStopAfterCurrent(false);
    const p = usePlaylists.getState().list.find((x) => x.kind === 'normal' && x.trackIds.length >= 20);
    await actions.playTracks(p.trackIds, 0, p.id, p.name);
    return { id: p.id, trackIds: p.trackIds };
  });
  await riff.poll(() => P(riff), (p) => p.status === 'playing' && p.id === pl.trackIds[0] && p.dur > 0, { what: 'first track of the playlist playing', timeout: 10_000 });
  return pl;
}

test('auto-advance at the end of a track; tracks that were only started or skipped through are not counted as played', async ({ riff, page, assert, note }) => {
  const pl = await startPlaylist(riff);
  const [first, next] = pl.trackIds;
  const before = { first: await track(riff, first), next: await track(riff, next) };
  const a = await P(riff);
  await riff.eval((d) => window.__riffTest.api.seek(d - 3), a.dur);
  const b = await riff.poll(() => P(riff), (p) => p.id === next && p.status === 'playing' && p.pos > 0.5, { what: 'the next track playing by itself', timeout: 15_000 });
  assert.equal(b.idx, 1);
  assert.equal(b.err, null);
  assert.ok(b.pos < 6, `the next track starts from its beginning (pos ${b.pos.toFixed(1)})`);
  // the first track was heard for ~3 s, the next one has only just started: neither is a play yet
  await riff.sleep(800); // (a wrongly counted play would have arrived as `library:patch` by now)
  const now = { first: await track(riff, first), next: await track(riff, next) };
  if (a.dur > 20) assert.equal(now.first.playCount, before.first.playCount, 'a track skipped to its last seconds is not counted as played');
  assert.equal(now.next.playCount, before.next.playCount, 'a track that has just started is not counted as played');
  const after = now.next;
  note('auto-advanced to', `${after.title} (plays stay ${before.first.playCount} / ${before.next.playCount})`);
  // the UI followed (the playing row may be outside the virtual window only if the playlist is not shown)
  await riff.click(`.sb-item[data-pid="${pl.id}"]`);
  await riff.waitFor((title) => document.querySelector('.tt-row.playing .c-title')?.textContent.trim() === title, { arg: after.title });
  assert.ok((await page.locator('.tr-title').innerText()).includes(after.title));
});

test('stop after current (Ctrl+Shift+S) stops at the end of the track', async ({ riff, page, assert }) => {
  await startPlaylist(riff);
  await page.locator('.tt-scroll').focus();
  await riff.press('Ctrl+Shift+S');
  await riff.waitFor(() => window.__riffTest.usePlayer.getState().stopAfterCurrent === true);
  await page.locator('.tr-stopafter').waitFor();
  const a = await P(riff);
  await riff.eval((d) => window.__riffTest.api.seek(d - 2.5), a.dur);
  const b = await riff.poll(() => P(riff), (p) => p.status !== 'playing', { what: 'playback stopped', timeout: 15_000 });
  assert.equal(b.id, a.id, 'still on the same track');
  assert.equal(b.stopAfter, false, 'the flag resets itself');
  await riff.waitFor(() => !document.querySelector('.tr-stopafter'));
  // Space starts it again
  await riff.press('Space');
  await riff.poll(() => P(riff), (p) => p.status === 'playing' && p.id === a.id, { what: 'playing again after Space', timeout: 10_000 });
});

test('queued tracks play before the context continues', async ({ riff, assert }) => {
  const pl = await startPlaylist(riff);
  const queued = pl.trackIds.slice(10, 12);
  await riff.eval((ids) => window.__riffTest.api.enqueue(ids), queued);
  await riff.poll(() => P(riff), (p) => p.queue.length === 2, { what: '2 tracks queued' });
  const seq = [];
  for (const expect of [queued[0], queued[1], pl.trackIds[1]]) {
    await riff.press('Ctrl+ArrowRight');
    const p = await riff.poll(() => P(riff), (x) => x.id === expect && x.status === 'playing', { what: `track ${expect} after next (got so far: ${seq.join(', ')})`, timeout: 10_000 });
    seq.push(p.id);
  }
  assert.deepEqual(seq, [queued[0], queued[1], pl.trackIds[1]]);
  assert.equal((await P(riff)).queue.length, 0);
});

test('12 rapid skips land on the right track without errors', async ({ riff, assert }) => {
  const pl = await startPlaylist(riff);
  for (let i = 0; i < 12; i++) await riff.press('Ctrl+ArrowRight');
  const p = await riff.poll(() => P(riff), (x) => x.idx === 12 && x.status === 'playing' && x.pos > 0.3, { what: 'track #13 playing', timeout: 15_000 });
  assert.equal(p.id, pl.trackIds[12]);
  assert.equal(p.err, null);
  await riff.eval(() => window.__riffTest.api.pause());
});
