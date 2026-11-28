// Library tools on the real backend (null audio, real time): listening history (listened-time tracker →
// `plays` → stats), the «Статистика» page, smart playlists (rule builder, storage, .m3u8 export),
// duplicate finder, missing files. Runs on a copy of the live library: also proves the v4 migration.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { launchOptions, test } from '../lib/test.mjs';

// The default data is a copy of the LIVE library, which by now has real listening history (rows in `plays`).
// These tests prove the history from an empty start, so the copy's history is cleared before the app starts
// (play counters on the tracks stay: the tests compare those against baselines).
launchOptions({
  prepare: async (dir) => {
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(join(dir, 'library.sqlite'));
    try { db.exec('DELETE FROM plays'); } finally { db.close(); }
  },
});

const stats = (riff, range = 'all') => riff.eval((r) => window.__riffTest.api.historyStats(r), range);
const player = (riff) => riff.eval(() => { const s = window.__riffTest.usePlayer.getState(); return { status: s.status, trackId: s.trackId }; });
let shortId = null, shortDur = 0, longId = null;

test('history starts empty on the migrated copy of the live library', async ({ riff, assert, note }) => {
  const s = await stats(riff);
  assert.equal(s.totalPlays, 0, 'no history yet');
  assert.equal(s.plays, 0);
  assert.equal(s.heat.length, 168, '7 × 24 grid');
  assert.equal(s.firstPlayAt, null);
  const migrated = riff.log().filter((l) => /library db migrated to v\d+/.test(l.msg)).map((l) => l.msg);
  note('migrations run on the copy', migrated.length ? migrated : 'none (the live DB is already at the latest schema)');
  assert.equal(await riff.eval(() => window.__riffTest.useSettings.getState().historyEnabled), true, 'history is on by default');
});

test('a track heard to the end is recorded with its listened time; a skipped one is not', async ({ riff, assert, note }) => {
  const pick = await riff.eval(() => {
    const { useLibrary } = window.__riffTest; const { allIds, tracks } = useLibrary.getState();
    let short = null, long = null;
    for (const id of allIds) {
      const t = tracks.get(id); if (!t || t.missing || t.cueStart !== undefined) continue;
      if (t.duration >= 4 && (!short || t.duration < short.duration)) short = t;
      if (!long && t.duration > 150) long = t;
    }
    return short && long ? { short: short.id, dur: short.duration, title: `${short.artist} — ${short.title}`, long: long.id } : null;
  });
  assert.ok(pick, 'a short and a long track exist');
  note('shortest track', `${pick.title} · ${pick.dur.toFixed(1)} s`);
  assert.ok(pick.dur <= 45, `the library has a track ≤ 45 s to listen to the end (shortest: ${pick.dur.toFixed(1)} s)`);
  shortId = pick.short; shortDur = pick.dur; longId = pick.long;
  const playCounts = () => riff.eval(({ short, long }) => { const t = window.__riffTest.useLibrary.getState().tracks; return [t.get(short).playCount, t.get(long).playCount]; }, pick);
  const countsBefore = await playCounts();

  await riff.eval(async ({ short, long }) => {
    const { api, actions } = window.__riffTest;
    await api.setShuffle(false); await api.setRepeat('off'); await api.setQueue([]);
    await actions.playTracks([short, long], 0, 'e2e-history', 'E2E история');
  }, pick);
  await riff.poll(() => player(riff), (p) => p.status === 'playing' && p.trackId === pick.short, { timeout: 10_000, what: 'short track playing' });
  // natural end → gapless transition to the long track ends the play of the short one
  await riff.poll(() => player(riff), (p) => p.trackId === pick.long, { timeout: pick.dur * 1000 + 15_000, interval: 200, what: 'next track after the natural end' });
  const s = await riff.poll(() => stats(riff), (v) => v.totalPlays === 1, { timeout: 5000, what: 'one history row' });
  note('recorded', `${s.seconds.toFixed(1)} s listened of ${pick.dur.toFixed(1)} s`);
  assert.equal(s.plays, 1);
  assert.equal(s.topTracks[0]?.trackId, pick.short, 'the short track is the top track');
  assert.equal(s.topTracks[0]?.plays, 1);
  assert.ok(Math.abs(s.seconds - pick.dur) < 2.5, `listened ${s.seconds.toFixed(2)} s ≈ duration ${pick.dur.toFixed(2)} s`);
  assert.equal(s.tracks, 1);
  assert.equal(s.streak, 1, 'listened today');
  assert.ok(Math.abs(s.heat.reduce((a, b) => a + b, 0) - s.seconds) < 1e-6, 'the listened time is in exactly one weekday × hour cell');
  assert.ok(s.topArtists.length === 1 && s.topAlbums.length <= 1);
  const week = await stats(riff, 'week');
  assert.equal(week.plays, 1);
  assert.equal(week.newTracks, 1, 'first play ever → «новое за период»');

  // 1.5 s of a long track, then stop: far below 50 % / 4 min → no row
  await riff.sleep(1500);
  await riff.eval(() => window.__riffTest.api.stop());
  await riff.sleep(800);
  assert.equal((await stats(riff)).totalPlays, 1, 'a skipped track is not recorded');
  // play counts follow the same rule as the history: the track heard to its end is +1 (it reaches the store as
  // `library:patch`, no reload), the one that was started and stopped after 1.5 s is not "played"
  const counts = await riff.poll(playCounts, (c) => c[0] === countsBefore[0] + 1, { timeout: 5000, what: 'play count of the finished track +1' });
  assert.deepEqual(counts, [countsBefore[0] + 1, countsBefore[1]], `play counts ${countsBefore} → ${counts}`);
});

test('«Статистика» page shows the totals and plays the top list', async ({ riff, page, assert }) => {
  await riff.command('view.stats');
  await riff.waitFor(() => document.querySelectorAll('.st-tile').length === 6 && document.querySelectorAll('.st-row').length >= 3);
  assert.equal(await riff.eval(() => window.__riffTest.useSettings.getState().view), 'stats');
  assert.equal((await page.locator('.st-tile-n').nth(1).innerText()).trim(), '1', 'one play');
  assert.ok(await page.locator('.sb-foot-link.on').count(), 'sidebar footer link is active');
  assert.equal(await page.locator('.hd-tab.active').count(), 0, 'no header tab is active on the stats page');
  await riff.screenshot('shots/stats');
  // range chips
  await page.getByRole('radio', { name: '7 дней' }).click();
  await riff.waitFor(() => document.querySelector('.st') && !document.querySelector('.st').hasAttribute('data-loading'));
  assert.ok((await page.locator('.st').innerText()).includes('Новое за период'.toUpperCase()) || (await page.locator('.st').innerText()).includes('Новое за период'), 'week view has «новое за период»');
  // click the top track → plays it; the page refreshes after the play is recorded
  await page.locator('.st-sec', { hasText: 'Треки' }).locator('.st-row').first().click();
  await riff.poll(() => player(riff), (p) => p.status === 'playing' && p.trackId === shortId, { timeout: 10_000, what: 'top track playing' });
  await riff.poll(() => player(riff), (p) => p.status !== 'playing' || p.trackId !== shortId, { timeout: shortDur * 1000 + 15_000, interval: 200, what: 'top track finished' });
  await riff.poll(() => stats(riff), (v) => v.totalPlays === 2, { timeout: 5000, what: 'second history row' });
  await riff.waitFor(() => document.querySelectorAll('.st-tile-n')[1]?.textContent.trim() === '2', { timeout: 5000 });
  await riff.eval(() => window.__riffTest.api.stop());
});

test('history off: nothing is recorded; clear empties the stats', async ({ riff, page, assert }) => {
  await riff.command('history.toggle');
  await riff.waitFor(() => window.__riffTest.useSettings.getState().historyEnabled === false);
  await riff.waitFor(() => !!document.querySelector('.st-note'));
  const playCount = () => riff.eval((id) => window.__riffTest.useLibrary.getState().tracks.get(id).playCount, shortId);
  const countBefore = await playCount();
  await riff.eval((id) => window.__riffTest.actions.playTracks([id], 0, 'e2e-history', 'E2E история'), shortId);
  await riff.poll(() => player(riff), (p) => p.status === 'playing', { timeout: 10_000, what: 'playing' });
  await riff.poll(() => player(riff), (p) => p.status !== 'playing', { timeout: shortDur * 1000 + 15_000, interval: 200, what: 'track finished' });
  // the play count does not depend on the history switch — only the history rows do
  await riff.poll(playCount, (n) => n === countBefore + 1, { timeout: 5000, what: 'play counted while the history is off' });
  await riff.sleep(500);
  assert.equal((await stats(riff)).totalPlays, 2, 'no row while history is off');
  await page.locator('.st-note').getByRole('button', { name: 'Включить' }).click();
  await riff.waitFor(() => window.__riffTest.useSettings.getState().historyEnabled === true);

  await riff.command('history.clear');
  await page.locator('.dlg').getByRole('button', { name: 'Очистить' }).click();
  await riff.poll(() => stats(riff), (v) => v.totalPlays === 0, { timeout: 5000, what: 'history cleared' });
  // no history rows left: the empty state — «Истории пока нет», or (play counters exist, as here) «История ведётся с …»
  await riff.waitFor(() => !!document.querySelector('.st-empty, .st-start'));
  const count = await riff.eval((id) => window.__riffTest.useLibrary.getState().tracks.get(id).playCount, shortId);
  assert.ok(count >= 3, `play counts survive clearing the history (${count})`);
});

test('smart playlist: builder → stored rule → live contents → edit → export → delete', async ({ riff, page, assert, note }) => {
  await riff.command('view.playlists');
  const before = await riff.eval(() => window.__riffTest.usePlaylists.getState().list.length);
  await page.locator('.sb-add').click();
  await page.getByRole('menuitem', { name: /Умный плейлист/ }).click();
  await riff.waitFor(() => !!document.querySelector('.sm'));
  await page.getByRole('button', { name: 'Hi-Res', exact: true }).click();
  await page.locator('#sm-name').fill('E2E умный');
  const expected = await riff.eval(() => { const { allIds, tracks } = window.__riffTest.useLibrary.getState(); return allIds.filter((id) => { const t = tracks.get(id); return t.codec.startsWith('DSD') || ((t.bitDepth ?? 0) > 16 && t.sampleRate > 88000); }).length; });
  await riff.waitFor((n) => document.querySelector('.sm-count-n')?.textContent.replace(/\D/g, '') === String(n), { arg: expected });
  await riff.screenshot('shots/smart-builder');
  await page.getByRole('button', { name: 'Создать' }).click();
  const p = await riff.poll(() => riff.eval(() => { const l = window.__riffTest.usePlaylists.getState().list; const x = l[l.length - 1]; return { id: x.id, name: x.name, kind: x.kind, rule: x.rule, n: l.length, active: window.__riffTest.useUi.getState().activePlaylistId }; }),
    (v) => v.n === before + 1 && v.name === 'E2E умный' && v.active === v.id, { what: 'smart playlist created and opened' });
  note('smart playlist', `${p.rule} → ${expected} tracks`);
  assert.equal(p.kind, 'auto');
  assert.ok(p.rule.startsWith('smart:{'), p.rule);
  assert.equal(p.active, p.id, 'opened after creating');
  // the backend stored it (not just the UI store)
  const stored = await riff.eval((id) => window.__riffTest.api.getPlaylists().then((l) => l.find((x) => x.id === id)), p.id);
  assert.equal(stored.rule, p.rule);
  assert.deepEqual(stored.trackIds, [], 'no stored items — contents are computed');
  assert.ok((await page.locator(`.sb-item[data-pid="${p.id}"] .sb-meta`).innerText()).includes('умный'), 'sidebar marks it as a smart playlist');
  if (expected > 0) await riff.waitFor((n) => document.querySelectorAll('.tt-row').length >= Math.min(5, n), { arg: expected });

  // edit the rules from the playlist menu: limit to 7 tracks
  // (the new playlist is last in the sidebar: scroll it into view first and let the scroll settle — the context
  // menu closes on any scroll outside it, so the click's own auto-scroll would close the menu it has just opened)
  // Click by coordinates: a locator click that is retried (item still animating in) re-scrolls with a forced alignment.
  await page.locator(`.sb-item[data-pid="${p.id}"]`).scrollIntoViewIfNeeded();
  await riff.waitFor((id) => { const el = document.querySelector(`.sb-item[data-pid="${id}"]`); return !!el && el.getAnimations({ subtree: true }).every((a) => a.playState !== 'running'); }, { arg: p.id });
  const at = await riff.eval((id) => new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(() => { const r = document.querySelector(`.sb-item[data-pid="${id}"]`).getBoundingClientRect(); res({ x: r.left + r.width / 2, y: r.top + r.height / 2 }); }))), p.id);
  await page.mouse.click(at.x, at.y, { button: 'right' });
  await page.getByRole('menuitem', { name: /Изменить правила/ }).click();
  await riff.waitFor(() => !!document.querySelector('.sm'));
  await page.locator('.sm input[aria-label="Лимит"]').fill('7');
  await page.getByRole('button', { name: 'Сохранить' }).click();
  const want = Math.min(7, expected);
  await riff.poll(() => riff.eval((id) => window.__riffTest.api.getPlaylists().then((l) => l.find((x) => x.id === id)?.rule), p.id), (r) => /"limit":\{"n":7/.test(r ?? ''), { what: 'rule updated in the backend' });
  await riff.waitFor(({ id, n }) => document.querySelector(`.sb-item[data-pid="${id}"] .sb-meta`)?.textContent.startsWith(`${n} `), { arg: { id: p.id, n: want } });

  // export: the UI passes the resolved ids; a plain export of a smart playlist is refused by the backend
  const out = join(riff.app.dataDir, 'e2e-smart.m3u8');
  const ids = await riff.eval(async ({ id, path }) => {
    const { api, useLibrary } = window.__riffTest;
    // what the playlist shows: the first 7 hi-res tracks in library order
    const { allIds, tracks } = useLibrary.getState();
    const hi = allIds.filter((x) => { const t = tracks.get(x); return t.codec.startsWith('DSD') || ((t.bitDepth ?? 0) > 16 && t.sampleRate > 88000); }).slice(0, 7);
    await api.exportPlaylist(id, path, hi);
    let refused = false; try { await api.exportPlaylist(id, path + '.plain'); } catch { refused = true; }
    return { hi, refused };
  }, { id: p.id, path: out });
  assert.ok(ids.refused, 'export without ids is refused for smart playlists');
  assert.ok(existsSync(out), 'm3u8 written');
  const text = readFileSync(out, 'utf8');
  assert.ok(text.includes('#PLAYLIST:E2E умный'), 'playlist name in the file');
  assert.equal(text.split(/\r?\n/).filter((l) => l.startsWith('#EXTINF:')).length, ids.hi.length, 'one entry per resolved track');
  assert.ok(!existsSync(out + '.plain'));

  // built-in auto playlists cannot be turned into smart ones
  const builtIn = await riff.eval(() => window.__riffTest.api.setPlaylistRule('all', 'smart:{"v":1,"match":"all","conditions":[]}').then(() => 'ok', (e) => String(e)));
  assert.ok(/not a smart playlist/.test(builtIn), builtIn);

  await riff.eval((id) => window.__riffTest.api.deletePlaylist(id), p.id);
  await riff.poll(() => riff.eval(() => window.__riffTest.usePlaylists.getState().list.length), (n) => n === before, { what: 'smart playlist deleted' });
  await riff.eval(() => window.__riffTest.actions.openPlaylist('all'));
});

test('duplicate finder lists groups (best copy first) and only edits playlists', async ({ riff, page, assert, note }) => {
  const groups = await riff.eval(() => window.__riffTest.api.findDuplicates(false));
  const same = await riff.eval(() => window.__riffTest.api.findDuplicates(true));
  note('duplicates in the live library', `${groups.length} groups (${same.length} inside one album)`);
  assert.ok(same.length <= groups.length);
  await riff.command('library.duplicates');
  await riff.waitFor(() => !!document.querySelector('.dup'));
  if (!groups.length) {
    await riff.waitFor(() => !!document.querySelector('.dup-empty-t'));
  } else {
    await riff.waitFor(() => document.querySelectorAll('.dup-group').length > 0);
    await riff.screenshot('shots/duplicates');
    // every group: ≥ 2 present tracks of one artist; lossless never ranks below lossy
    const bad = await riff.eval((gs) => {
      const tracks = window.__riffTest.useLibrary.getState().tracks; const out = [];
      for (const g of gs) {
        const ts = g.tracks.map((x) => tracks.get(x.id));
        if (ts.length < 2 || ts.some((t) => !t || t.missing)) out.push('bad group');
        else if (!ts[0].lossless && ts.some((t) => t.lossless)) out.push(`lossy first: ${ts[0].title}`);
      }
      return out;
    }, groups);
    assert.deepEqual(bad, []);
    // a worse copy in a playlist → «Убрать худшие из плейлистов» swaps it for the best copy; Ctrl+Z restores
    const g = groups[0];
    const plId = await riff.eval(async (worse) => { const p = await window.__riffTest.api.createPlaylist('E2E дубликаты', [worse]); await window.__riffTest.usePlaylists.getState().load(); return p.id; }, g.tracks[1].id);
    await riff.waitFor(() => !!document.querySelector('.dup-swap'));
    await page.locator('.dup-swap').first().click();
    await riff.poll(() => riff.eval((id) => window.__riffTest.usePlaylists.getState().byId(id).trackIds, plId), (v) => v.length === 1 && v[0] === g.tracks[0].id, { what: 'worse copy replaced by the best one' });
    await riff.eval(() => window.__riffTest.commands.runCommand('playlist.undo'));
    await riff.poll(() => riff.eval((id) => window.__riffTest.usePlaylists.getState().byId(id).trackIds, plId), (v) => v[0] === g.tracks[1].id, { what: 'undo restores the playlist' });
    await riff.eval((id) => window.__riffTest.api.deletePlaylist(id), plId);
  }
  await riff.press('Escape');
});

test('missing files tool opens (the live copy has none) and never removes present tracks', async ({ riff, page, assert }) => {
  const missing = await riff.eval(() => [...window.__riffTest.useLibrary.getState().tracks.values()].filter((t) => t.missing && t.id >= 0).length);
  await riff.command('library.missing');
  await riff.waitFor(() => !!document.querySelector('.dup'));
  assert.equal(await page.locator('.miss-row').count() > 0, missing > 0);
  const total = await riff.eval(() => window.__riffTest.useLibrary.getState().tracks.size);
  const removed = await riff.eval((id) => window.__riffTest.api.removeMissingTracks([id, 987654321]), shortId);
  assert.equal(removed, 0, 'a present track and an unknown id are not removed');
  assert.equal(await riff.eval(() => window.__riffTest.useLibrary.getState().tracks.size), total);
  await riff.press('Escape');
  // settings → Библиотека has the tools block
  await riff.command('view.settingsLibrary');
  await riff.waitFor(() => [...document.querySelectorAll('.set-body .label')].some((l) => l.textContent.includes('История и инструменты')));
  await riff.press('Escape');
});
