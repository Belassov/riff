// Listening features on the real backend (null audio): crossfeed, radio by track, auto-continue with
// similar tracks, smart / album shuffle, queue → playlist.
import { test } from '../lib/test.mjs';

const player = (riff) => riff.eval(() => { const s = window.__riffTest.usePlayer.getState(); return { status: s.status, trackId: s.trackId, queue: s.queue, shuffle: s.shuffle, output: s.output, context: s.context && { sourceId: s.context.sourceId, sourceName: s.context.sourceName, trackIds: s.context.trackIds, index: s.context.index } }; });
const meta = (riff, ids) => riff.eval((list) => list.map((id) => { const t = window.__riffTest.useLibrary.getState().tracks.get(id); return t ? { id, artist: (t.artist || t.albumArtist).trim().toLowerCase(), albumId: t.albumId, trackNo: t.trackNo ?? 0, discNo: t.discNo ?? 1 } : { id, artist: '', albumId: 0, trackNo: 0, discNo: 1 }; }), ids);
const audio = (riff) => riff.eval(() => window.__riffTest.api.getAudioSettings());
/** A normal playlist with at least `n` tracks. */
const somePlaylist = (riff, n) => riff.eval((min) => { const p = window.__riffTest.usePlaylists.getState().list.find((x) => x.kind === 'normal' && x.trackIds.length >= min); return p ? { id: p.id, name: p.name, trackIds: p.trackIds } : null; }, n);

test('crossfeed: Выкл → Сильный → Выкл flips bit-perfect and is persisted with the headphone settings', async ({ riff, assert }) => {
  await riff.eval(async () => {
    const { api, useSettings, usePlaylists, useEq, useHeadphones, actions } = window.__riffTest;
    useSettings.getState().set({ autoEqMode: 'off' });
    useEq.getState().set({ enabled: false });
    await api.setAudioSettings({ ...(await api.getAudioSettings()), mode: 'exclusive', replayGain: 'off', shuffleMode: 'random', autoContinue: false });
    // the copied live session may have shuffle / repeat on: with repeat «all» a context never runs out (no auto-continue)
    await api.setShuffle(false);
    await api.setRepeat('off');
    await api.setVolume(1);
    await api.setMuted(false);
    await useHeadphones.getState().load();
    if (useHeadphones.getState().s?.enabled) useHeadphones.getState().setEnabled(false);
    const pl = usePlaylists.getState().list.find((p) => p.kind === 'normal' && p.trackIds.length >= 3);
    await actions.playTracks(pl.trackIds, 0, pl.id, pl.name);
  });
  await riff.waitFor(() => window.__riffTest.usePlayer.getState().status === 'playing', { timeout: 10_000 });
  // the copied live data may have crossfeed on (the default is off — unit-tested): start from «Выкл» explicitly
  await riff.command('headphones.crossfeed.off');
  const saved = await riff.poll(() => riff.eval(() => window.__riffTest.api.getHeadphoneSettings()), (s) => s.crossfeed === 'off', { what: 'crossfeed off' });
  assert.equal(saved.crossfeed, 'off', 'crossfeed off');
  await riff.poll(() => player(riff), (p) => p.output?.bitPerfect === true, { what: 'bit-perfect with every DSP stage off' });

  await riff.command('headphones.crossfeed.strong');
  await riff.poll(() => player(riff), (p) => p.output?.bitPerfect === false, { what: 'not bit-perfect with crossfeed on' });
  await riff.poll(() => riff.eval(() => window.__riffTest.api.getHeadphoneSettings()), (s) => s.crossfeed === 'strong', { what: 'backend stored crossfeed' });

  await riff.command('headphones.crossfeed.off');
  await riff.poll(() => player(riff), (p) => p.output?.bitPerfect === true, { what: 'bit-perfect again' });
});

test('radio by track: a 50-track mix starting with the seed, artist-diverse', async ({ riff, assert, note }) => {
  const seed = (await player(riff)).trackId;
  assert.ok(seed > 0, 'a library track is playing');
  await riff.command('player.radio');
  const p = await riff.poll(() => player(riff), (s) => s.context?.sourceId === `radio:${seed}`, { timeout: 15_000, what: 'radio context' });
  const ids = p.context.trackIds;
  note('radio', `${ids.length} tracks, «${p.context.sourceName}»`);
  assert.equal(ids[0], seed, 'starts with the seed');
  assert.equal(p.trackId, seed);
  assert.ok(p.context.sourceName.startsWith('Радио: '), p.context.sourceName);
  assert.ok(ids.length > 5 && ids.length <= 50, `${ids.length} tracks`);
  assert.equal(new Set(ids).size, ids.length, 'no duplicates');
  const m = await meta(riff, ids);
  for (let i = 1; i < m.length; i++) assert.ok(!(m[i].albumId > 0 && m[i].albumId === m[i - 1].albumId), `same album back-to-back at ${i}`);
  for (let i = 2; i < m.length; i++) assert.ok(!(m[i].artist && m[i].artist === m[i - 1].artist && m[i].artist === m[i - 2].artist), `three in a row by ${m[i].artist} at ${i}`);
  // the backend query itself
  const again = await riff.eval((id) => window.__riffTest.api.similarTracks([id], 10, []), seed);
  assert.ok(again.length > 0 && !again.includes(seed));
});

test('auto-continue: a context that runs out is extended with similar tracks («→ радио»)', async ({ riff, assert, note }) => {
  const seed = (await player(riff)).trackId;
  assert.equal((await audio(riff)).autoContinue, false, 'off by default');
  // off: a one-track context stays as it is
  await riff.eval((id) => window.__riffTest.api.playContext({ sourceId: 'e2e-one', sourceName: 'E2E', trackIds: [id], index: 0 }), seed);
  await riff.poll(() => player(riff), (s) => s.context?.sourceId === 'e2e-one' && s.status === 'playing', { timeout: 10_000, what: 'one-track context playing' });
  await new Promise((r) => setTimeout(r, 600));
  assert.equal((await player(riff)).context.trackIds.length, 1, 'nothing appended while the setting is off');

  // on (while the last track is playing): the backend appends right away
  await riff.command('player.autoContinue');
  const p = await riff.poll(() => player(riff), (s) => s.context?.trackIds.length > 1, { timeout: 15_000, what: 'context extended' });
  note('auto-continue', `+${p.context.trackIds.length - 1} tracks → «${p.context.sourceName}»`);
  assert.equal((await audio(riff)).autoContinue, true);
  assert.equal(p.context.sourceId, 'e2e-one');
  assert.equal(p.context.sourceName, 'E2E → радио');
  assert.equal(p.context.trackIds[0], seed);
  assert.equal(new Set(p.context.trackIds).size, p.context.trackIds.length);
  assert.equal(p.trackId, seed, 'the playing track is not interrupted');
  // next → the first appended track
  await riff.eval(() => window.__riffTest.api.next());
  await riff.poll(() => player(riff), (s) => s.trackId === p.context.trackIds[1] && s.status === 'playing', { timeout: 10_000, what: 'continues with the appended track' });

  // and off again (default) for the tests that follow
  await riff.command('player.autoContinue');
  await riff.poll(() => audio(riff), (a) => a.autoContinue === false, { what: 'setting off again' });
});

test('smart shuffle: no artist twice in a row; album shuffle: whole albums in order', async ({ riff, assert, note }) => {
  const pl = await somePlaylist(riff, 30);
  assert.ok(pl, 'a playlist with 30+ tracks');
  const walk = async (steps) => {
    const seen = [(await player(riff)).trackId];
    for (let i = 0; i < steps; i++) {
      const before = seen[seen.length - 1];
      await riff.eval(() => window.__riffTest.api.next());
      const s = await riff.poll(() => player(riff), (x) => x.trackId !== before && x.status === 'playing', { timeout: 10_000, what: `track ${i + 2}` });
      seen.push(s.trackId);
    }
    return seen;
  };

  await riff.command('player.shuffleMode.smart');
  await riff.poll(() => audio(riff), (a) => a.shuffleMode === 'smart', { what: 'smart mode stored' });
  await riff.eval(async (p) => { const { api, actions } = window.__riffTest; await api.setShuffle(true); await actions.playTracks(p.trackIds, 0, p.id, p.name); }, pl);
  await riff.poll(() => player(riff), (s) => s.context?.sourceId === pl.id && s.status === 'playing', { timeout: 10_000, what: 'playlist playing shuffled' });
  const smart = await meta(riff, await walk(14));
  const all = await meta(riff, pl.trackIds);
  const per = new Map(); for (const t of all) per.set(t.artist, (per.get(t.artist) ?? 0) + 1);
  const max = Math.max(...per.values());
  note('smart shuffle', `${smart.length} tracks, ${new Set(smart.map((t) => t.artist)).size} artists; playlist: ${all.length} tracks, biggest artist ${max}`);
  assert.equal(new Set(smart.map((t) => t.id)).size, smart.length, 'no repeats');
  if (max <= Math.floor(all.length / 2)) {
    for (let i = 1; i < smart.length; i++) assert.ok(smart[i].artist !== smart[i - 1].artist, `«${smart[i].artist}» twice in a row at ${i}`);
  }

  await riff.command('player.shuffleMode.albums');
  await riff.poll(() => audio(riff), (a) => a.shuffleMode === 'albums', { what: 'album mode stored' });
  // a context made of three whole albums, listed interleaved
  const albums = await riff.eval(() => [...window.__riffTest.useLibrary.getState().albums.values()].filter((a) => a.trackIds.length >= 3 && a.trackIds.length <= 6).slice(0, 3).map((a) => a.trackIds));
  assert.equal(albums.length, 3, 'three small albums in the library');
  const mixed = []; for (let i = 0; i < 6; i++) for (const a of albums) if (a[i] != null) mixed.push(a[i]);
  await riff.eval((ids) => window.__riffTest.api.playContext({ sourceId: 'e2e-albums', sourceName: 'E2E albums', trackIds: ids, index: 0 }), mixed);
  await riff.poll(() => player(riff), (s) => s.context?.sourceId === 'e2e-albums' && s.status === 'playing', { timeout: 10_000, what: 'album context playing' });
  const order = await meta(riff, await walk(mixed.length - 1));
  note('album shuffle', order.map((t) => `${t.albumId}#${t.trackNo}`).join(' '));
  assert.equal(new Set(order.map((t) => t.id)).size, mixed.length, 'every track once');
  // albums are contiguous; inside an album the order follows disc / track number
  const runs = []; for (const t of order) { const last = runs[runs.length - 1]; if (last && last[0].albumId === t.albumId) last.push(t); else runs.push([t]); }
  assert.equal(runs.length, 3, 'three contiguous albums');
  for (const run of runs.slice(1)) for (let i = 1; i < run.length; i++) assert.ok(run[i].discNo * 1000 + run[i].trackNo >= run[i - 1].discNo * 1000 + run[i - 1].trackNo, 'album order');

  // back to defaults
  await riff.command('player.shuffleMode.random');
  await riff.eval(() => window.__riffTest.api.setShuffle(false));
  await riff.poll(() => audio(riff), (a) => a.shuffleMode === 'random', { what: 'random mode restored' });
});

test('queue → playlist saves the queue in order', async ({ riff, page, assert }) => {
  const ids = await riff.eval(() => window.__riffTest.useLibrary.getState().allIds.slice(20, 23));
  await riff.eval((q) => window.__riffTest.api.setQueue(q), ids);
  await riff.poll(() => player(riff), (s) => s.queue.length === 3, { what: 'queue of 3' });
  await riff.command('queue.saveAsPlaylist');
  await page.locator('.dlg input').waitFor();
  await page.locator('.dlg input').fill('E2E очередь');
  await riff.press('Enter');
  const created = await riff.poll(() => riff.eval(() => window.__riffTest.api.getPlaylists()), (list) => list.some((p) => p.name === 'E2E очередь'), { what: 'playlist created' });
  const p = created.find((x) => x.name === 'E2E очередь');
  assert.deepEqual(p.trackIds, ids, 'same tracks, same order');
  assert.equal((await player(riff)).queue.length, 3, 'the queue itself is untouched');
  await riff.eval(async (id) => { await window.__riffTest.api.deletePlaylist(id); await window.__riffTest.usePlaylists.getState().load(); await window.__riffTest.api.setQueue([]); await window.__riffTest.api.stop(); }, p.id);
});
