// Shuffle look-ahead: with shuffle on, the right panel's «Очередь» tab lists the tracks that really
// come next (the engine's promise `PlayerState.upNext`), for every shuffle flavour — and `next`
// plays exactly them. Double-click on such a row plays from there without reshuffling.
import { test } from '../lib/test.mjs';

const state = (riff) => riff.eval(() => { const s = window.__riffTest.usePlayer.getState(); return { status: s.status, trackId: s.trackId, queue: s.queue, shuffle: s.shuffle, upNext: s.upNext, ctxLen: s.context?.trackIds.length ?? 0 }; });
/** What the «Далее» rows show: [upNext index, text]. */
const rows = (riff) => riff.eval(() => [...document.querySelectorAll('.np-nrow')].map((r) => [Number(r.dataset.upnext), r.querySelector('.ellipsis')?.textContent?.trim() ?? '']));
const label = (riff, id) => riff.eval((i) => { const t = window.__riffTest.useLibrary.getState().tracks.get(i); return t ? (t.artist ? `${t.artist} — ${t.title}` : t.title) : '—'; }, id); // lib/format.ts artistTitle

test('setup: a long playlist plays, queue tab open', async ({ riff }) => {
  await riff.eval(async () => {
    const { api, usePlaylists, actions } = window.__riffTest;
    await api.setAudioSettings({ ...(await api.getAudioSettings()), shuffleMode: 'random', autoContinue: false });
    await api.setShuffle(false);
    await api.setRepeat('off');
    await api.setQueue([]);
    const pl = usePlaylists.getState().list.find((p) => p.kind === 'normal' && p.trackIds.length >= 30);
    await actions.playTracks(pl.trackIds, 0, pl.id, pl.name);
  });
  await riff.waitFor(() => window.__riffTest.usePlayer.getState().status === 'playing', { timeout: 15_000 });
  await riff.command('view.rightQueue');
  await riff.waitFor(() => document.querySelectorAll('.np-nrow').length >= 3);
});

for (const mode of ['random', 'smart', 'albums']) {
  test(`shuffle ${mode}: «Далее» shows ≥ 3 upcoming tracks and next plays them in that order`, async ({ riff, assert, note }) => {
    await riff.command(`player.shuffleMode.${mode}`);
    await riff.poll(() => riff.eval(() => window.__riffTest.api.getAudioSettings()), (a) => a.shuffleMode === mode, { what: `shuffle mode ${mode}` });
    if (!(await state(riff)).shuffle) await riff.command('player.shuffle');
    await riff.poll(() => state(riff), (s) => s.shuffle && s.upNext.length >= 5, { what: 'shuffle on with a promise' });
    assert.ok(!(await riff.eval(() => document.querySelector('.np-queue')?.textContent ?? '')).includes('случайно'), 'no «следующий трек выбирается случайно» note any more');

    for (let step = 0; step < 4; step++) {
      // wait for the rows to follow the store (one render)
      const s = await state(riff);
      const shown = await riff.poll(() => rows(riff), (r) => r.length >= 3 && r.every(([i], k) => i === k), { what: 'three or more «Далее» rows' });
      assert.ok(shown.length >= 3, `${mode}: ${shown.length} rows`);
      for (const [i, text] of shown) assert.equal(text, await label(riff, s.upNext[i]), `${mode} step ${step}: row ${i} shows upNext[${i}]`);
      const expected = s.upNext[0];
      await riff.command('player.next');
      const after = await riff.poll(() => state(riff), (t) => t.trackId !== s.trackId, { what: `next after step ${step}` });
      assert.equal(after.trackId, expected, `${mode} step ${step}: next played the first «Далее» row`);
      assert.deepEqual(after.upNext.slice(0, s.upNext.length - 1), s.upNext.slice(1), `${mode} step ${step}: the rest of the promise stands`);
    }
    if (mode === 'random') await riff.screenshot('shots/shuffle-upnext');
    note(mode, '4 × next matched the announced «Далее» rows');
  });
}

test('double-click on a «Далее» row plays from there, keeps the queue and the order', async ({ riff, page, assert }) => {
  const queued = (await state(riff)).upNext.length ? await riff.eval(() => window.__riffTest.useLibrary.getState().allIds[0]) : null;
  await riff.eval((id) => window.__riffTest.api.setQueue([id]), queued);
  const s = await riff.poll(() => state(riff), (t) => t.queue.length === 1 && t.upNext.length >= 6, { what: 'one queued track + promise' });
  await riff.poll(() => rows(riff), (r) => r.length >= 3 && r[0][0] === 1, { what: 'rows after the queue entry' });
  const target = s.upNext[3]; // third «Далее» row (index 0 is the queued track)
  await page.locator('.np-nrow[data-upnext="3"]').dblclick();
  const t = await riff.poll(() => state(riff), (x) => x.trackId === target, { what: 'the double-clicked row plays' });
  assert.deepEqual(t.queue, [queued], 'the queue stays');
  assert.deepEqual(t.upNext.slice(0, 3), [queued, s.upNext[4], s.upNext[5]], 'the promise goes on from there (no reshuffle)');
  await riff.eval(async () => { const { api } = window.__riffTest; await api.setQueue([]); await api.setShuffle(false); await api.stop(); });
});
