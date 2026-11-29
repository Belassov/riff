// Round 6 — library and sidebar:
//   · the artist page has «Слушать / Перемешать / В очередь / ⋯» (albums oldest → newest, tracks in order)
//   · album grid: the same card size in «Все альбомы» and on an artist page; size S / M / L («Оформление»); sort menu
//   · album page rows show the track artist when it is not the album artist (compilations)
//   · album card menu: Перемешать, Перейти к исполнителю, Показать в Проводнике, «Свойства»
//   · «+» → «Недавно слушал» makes the smart playlist in one click (a second click opens the same one)
//   · tracks dropped on the empty sidebar space make a new playlist
//   · playlist menu: «Дублировать», «Сделать обычным плейлистом» (+ undo), «Сохранить как обычный плейлист»
import { test } from '../lib/test.mjs';

const T = (key, vars) => `window.__riffTest.i18n.t(${JSON.stringify(key)}, ${JSON.stringify(vars ?? {})})`;
const tr = (riff, key, vars) => riff.eval(T(key, vars));

/** Library view, «Все альбомы» or one artist, no album open, empty album filter. */
async function showLibrary(riff, artist = null) {
  await riff.eval((a) => {
    const r = window.__riffTest;
    r.useUi.setState((s) => ({ menu: null, overlay: null, filter: { ...s.filter, 'lib:albums': '' }, library: { artist: a, albumId: null } }));
    r.useSettings.getState().set({ view: 'library' });
  }, artist);
  await riff.waitFor(() => document.querySelectorAll('.lib-card').length > 0);
}
const clickMenu = async (page, label) => page.locator('.cm-item', { hasText: label }).first().click();
const firstCardWidth = (riff) => riff.eval(() => Math.round(document.querySelector('.lib-card').getBoundingClientRect().width));

test('artist page: Слушать plays the artist album by album (oldest first), Перемешать / В очередь / ⋯ are there', async ({ riff, page, assert }) => {
  const artist = await riff.eval(() => {
    const { artists, albums } = window.__riffTest.useLibrary.getState();
    const years = (a) => new Set(a.albumIds.map((id) => albums.get(id)?.year).filter(Boolean)).size;
    return artists.filter((a) => a.name && a.albumIds.length >= 2 && years(a) >= 2).sort((a, b) => b.albumIds.length - a.albumIds.length)[0]?.name ?? null;
  });
  assert.ok(artist, 'an artist with albums of two different years');
  await showLibrary(riff, artist);
  await riff.screenshot('shots/library6-artist');
  const buttons = await page.locator('.lib-artist-actions .btn').count();
  assert.equal(buttons, 4, 'Слушать, Перемешать, В очередь, ⋯');

  const expected = await riff.eval((name) => {
    const { artists, albums } = window.__riffTest.useLibrary.getState();
    const list = artists.find((a) => a.name === name).albumIds.map((id) => albums.get(id));
    list.sort((a, b) => (a.year ?? 9999) - (b.year ?? 9999) || a.title.localeCompare(b.title));
    return list.flatMap((a) => a.trackIds);
  }, artist);
  await riff.eval(() => window.__riffTest.api.setShuffle(false));
  await page.locator('.lib-artist-actions .btn-primary').click();
  const ctx = await riff.poll(() => riff.eval(() => window.__riffTest.usePlayer.getState().context), (c) => c?.sourceId === `artist:${artist}`, { what: 'artist context playing' });
  assert.equal(ctx.sourceName, artist);
  const ids = await riff.eval(() => window.__riffTest.api.getPlayerState().then((s) => s.context?.trackIds ?? null));
  if (ids) assert.deepEqual(ids, expected, 'albums oldest → newest, tracks in album order');
  await riff.eval(() => window.__riffTest.api.stop());

  // В очередь: every track of the artist goes to the queue
  await riff.eval(() => window.__riffTest.api.setQueue([]));
  await page.locator('.lib-artist-actions .btn').nth(2).click();
  await riff.poll(() => riff.eval(() => window.__riffTest.usePlayer.getState().queue.length), (n) => n === expected.length, { what: 'artist queued' });
  await riff.eval(() => window.__riffTest.api.setQueue([]));

  // ⋯ → the artist menu: play next, artist radio, add to playlist
  await page.locator('.lib-artist-actions .alb-more').click();
  await page.locator('.cm').waitFor();
  const items = await page.locator('.cm-item').allInnerTexts();
  for (const key of ['overlays.menu.playNext', 'library.menu.artistRadio', 'overlays.menu.addToPlaylist']) {
    const label = await tr(riff, key);
    assert.ok(items.some((x) => x.includes(label)), `artist menu has «${label}»: ${items.join(' | ')}`);
  }
  await riff.press('Escape');
  await riff.waitFor(() => !document.querySelector('.cm'));
  // right-click on the artist in the artists column (shown when the main area is ≥ 640 px) opens the same menu
  const col = page.locator(`.lib-artist[data-artist="${artist.replace(/"/g, '\\"')}"]`);
  if (await col.count()) {
    await col.click({ button: 'right' });
    await page.locator('.cm-title', { hasText: artist }).waitFor();
    await riff.press('Escape');
  }
});

test('album grid: one card size for «Все альбомы» and an artist page; S / M / L; the drawer row', async ({ riff, page, assert, note }) => {
  await riff.eval(() => window.__riffTest.useSettings.getState().set({ albumCardSize: 'm' }));
  await showLibrary(riff, null);
  const all = await firstCardWidth(riff);
  const small = await riff.eval(() => window.__riffTest.useLibrary.getState().artists.find((a) => a.name && a.albumIds.length === 1)?.name ?? null);
  assert.ok(small, 'an artist with one album (no scroll bar on that page)');
  await showLibrary(riff, small);
  const one = await firstCardWidth(riff);
  note(`card width: all albums ${all} px, one-album artist ${one} px`);
  assert.ok(Math.abs(all - one) <= 1, `same card size: ${all} vs ${one}`);
  assert.equal(await page.locator('.lib-tools').count(), 0, 'one album needs no sort or filter');
  await page.locator('.lib-head .lib-back').click();
  await riff.waitFor(() => window.__riffTest.useUi.getState().library.artist === null && !!document.querySelector('.lib-sort'));

  const widths = {};
  for (const size of ['s', 'm', 'l']) {
    await riff.eval((s) => window.__riffTest.useSettings.getState().set({ albumCardSize: s }), size);
    await riff.eval(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    widths[size] = await firstCardWidth(riff);
  }
  note(`S / M / L: ${widths.s} / ${widths.m} / ${widths.l} px`);
  // (at some widths two neighbouring sizes land on the same column count — S and L never do)
  assert.ok(widths.s <= widths.m && widths.m <= widths.l && widths.s < widths.l, `S ≤ M ≤ L, S < L: ${JSON.stringify(widths)}`);

  // The library section of the appearance drawer owns the album card size.
  await riff.command('view.layout');
  const row = page.locator('[data-row="albumCards"]');
  await row.waitFor();
  assert.equal(await row.locator('[role="radio"]').count(), 3);
  await row.locator('[role="radio"]').nth(0).click();
  await riff.waitFor(() => window.__riffTest.useSettings.getState().albumCardSize === 's');
  await riff.eval(() => window.__riffTest.useUi.setState({ overlay: null }));
  await riff.eval(() => window.__riffTest.useSettings.getState().set({ albumCardSize: 'm' }));
});

test('album grid sort: menu next to the filter, palette commands, first card follows', async ({ riff, page, assert }) => {
  await showLibrary(riff, null);
  await page.locator('.lib-sort').click();
  await clickMenu(page, await tr(riff, 'library.sort.year'));
  await riff.waitFor(() => window.__riffTest.useSettings.getState().albumSort === 'year');
  const firstYear = await riff.poll(() => riff.eval(() => {
    const id = Number(document.querySelector('.lib-card')?.dataset.aid);
    return window.__riffTest.useLibrary.getState().albums.get(id)?.year ?? null;
  }), (y) => y != null, { what: 'first card has a year' });
  const maxYear = await riff.eval(() => Math.max(...window.__riffTest.useLibrary.getState().albumList.map((a) => a.year ?? 0)));
  assert.equal(firstYear, maxYear, 'newest year first');
  assert.ok((await page.locator('.lib-sort').innerText()).includes(await tr(riff, 'library.sort.year')), 'the button says the order');

  await riff.command('library.sort.added');
  const newest = await riff.eval(() => {
    const { albumList, tracks } = window.__riffTest.useLibrary.getState();
    let best = null, at = -1;
    for (const a of albumList) { const m = Math.max(...a.trackIds.map((id) => tracks.get(id)?.addedAt ?? 0)); if (m > at) { at = m; best = a.id; } }
    return best;
  });
  await riff.waitFor((id) => Number(document.querySelector('.lib-card')?.dataset.aid) === id, { arg: newest });
  await riff.command('library.sort.artist');
  await riff.waitFor((id) => Number(document.querySelector('.lib-card')?.dataset.aid) === id, { arg: await riff.eval(() => window.__riffTest.useLibrary.getState().albumList[0].id) });
});

test('album page: the track artist is shown next to the title when it differs from the album artist', async ({ riff, page, assert, note }) => {
  const found = await riff.eval(() => {
    const { albumList, tracks } = window.__riffTest.useLibrary.getState();
    const norm = (s) => s.trim().toLocaleLowerCase();
    for (const a of albumList) {
      const other = a.trackIds.filter((id) => { const t = tracks.get(id); return t && t.artist.trim() && norm(t.artist) !== norm(a.artist); });
      if (other.length && other.length < a.trackIds.length) return { id: a.id, other: other.length, n: a.trackIds.length, artist: tracks.get(other[0]).artist };
    }
    for (const a of albumList) {
      const other = a.trackIds.filter((id) => { const t = tracks.get(id); return t && t.artist.trim() && norm(t.artist) !== norm(a.artist); });
      if (other.length) return { id: a.id, other: other.length, n: a.trackIds.length, artist: tracks.get(other[0]).artist };
    }
    return null;
  });
  if (!found) { note('no album with a different track artist in this library — skipped'); return; }
  await riff.eval((id) => window.__riffTest.actions.openAlbum(id), found.id);
  await riff.waitFor((n) => document.querySelectorAll('.al-row').length === n, { arg: found.n });
  assert.equal(await page.locator('.al-row .al-t-artist').count(), found.other, 'one artist label per differing track');
  assert.ok((await page.locator('.al-row .al-t-artist').allInnerTexts()).includes(found.artist));
  await riff.screenshot('shots/library6-compilation');
});

test('album card menu: Перемешать, Перейти к исполнителю, Показать в Проводнике, Свойства', async ({ riff, page, assert }) => {
  await showLibrary(riff, null);
  const card = page.locator('.lib-card').first();
  const albumId = Number(await card.getAttribute('data-aid'));
  await card.click({ button: 'right' });
  await page.locator('.cm').waitFor();
  const items = await page.locator('.cm-item').allInnerTexts();
  for (const key of ['overlays.menu.shuffle', 'library.menu.goToArtist', 'overlays.menu.reveal', 'overlays.menu.props']) {
    const label = await tr(riff, key);
    assert.ok(items.some((x) => x.trim().startsWith(label)), `album menu has «${label}»: ${items.join(' | ')}`);
  }
  const oldLabel = await tr(riff, 'overlays.menu.firstTrackProps');
  assert.ok(!items.some((x) => x.includes(oldLabel)), 'no «Свойства первого трека»');
  await clickMenu(page, await tr(riff, 'library.menu.goToArtist'));
  const artist = await riff.eval((id) => window.__riffTest.useLibrary.getState().albums.get(id).artist, albumId);
  await riff.waitFor((a) => window.__riffTest.useUi.getState().library.artist === a && window.__riffTest.useUi.getState().library.albumId == null, { arg: artist });
});

let recentId = null;
test('«+» → «Недавно слушал»: one click makes the smart playlist; a second click opens the same one', async ({ riff, page, assert, note }) => {
  await riff.eval(() => window.__riffTest.actions.openPlaylist('all'));
  const before = await riff.eval(() => window.__riffTest.usePlaylists.getState().list.length);
  await page.locator('.sb-add').click();
  await clickMenu(page, await tr(riff, 'smart.tpl.recentName'));
  await riff.waitFor((n) => window.__riffTest.usePlaylists.getState().list.length === n + 1, { arg: before });
  recentId = await riff.eval(() => window.__riffTest.useUi.getState().activePlaylistId);
  const p = await riff.eval((id) => window.__riffTest.usePlaylists.getState().byId(id), recentId);
  assert.equal(p.kind, 'auto');
  assert.ok(p.rule.startsWith('smart:') && p.rule.includes('lastPlayed'), p.rule);
  assert.equal(p.name, await tr(riff, 'smart.tpl.recentName'));
  // contents: played within 30 days, newest play first, ≤ 200
  // contents: what the rule asks for (played within 30 days, ≤ 200) = the rows of the open table
  const want = await riff.eval(() => [...window.__riffTest.useLibrary.getState().tracks.values()].filter((t) => t.lastPlayed && t.lastPlayed >= Date.now() - 30 * 86400000).slice(0, 200).length);
  // (± a day at the 30-day edge: the rule counts whole days back)
  const rows = await riff.poll(() => riff.eval(() => Number(document.querySelector('[role="grid"][aria-rowcount]')?.getAttribute('aria-rowcount') ?? 0) - 1), (n) => n >= 0, { what: 'the table is up' });
  note(`«Недавно слушал»: ${rows} rows, ${want} tracks played in the last 30 days`);
  assert.ok(rows <= 200 && Math.abs(rows - Math.min(want, 200)) <= 5, `rows ${rows} ≈ min(${want}, 200)`);

  await riff.eval(() => window.__riffTest.actions.openPlaylist('all'));
  await page.locator('.sb-add').click();
  await clickMenu(page, await tr(riff, 'smart.tpl.recentName'));
  await riff.waitFor((id) => window.__riffTest.useUi.getState().activePlaylistId === id, { arg: recentId });
  assert.equal(await riff.eval(() => window.__riffTest.usePlaylists.getState().list.length), before + 1, 'no twin');
});

test('tracks dropped on the empty sidebar space make a new playlist', async ({ riff, page, assert }) => {
  await riff.eval(() => { window.__riffTest.useUi.setState((s) => ({ filter: { ...s.filter, all: '' } })); window.__riffTest.actions.openPlaylist('all'); });
  await riff.waitFor(() => document.querySelectorAll('.tt-row').length > 3);
  await riff.eval(() => document.querySelector('.sb-drop').scrollIntoView({ block: 'end' }));
  await riff.eval(() => { document.querySelector('.tt-scroll').scrollTop = 0; });
  await riff.waitFor(() => !!document.querySelector('.tt-row[data-i="1"]'));
  // back at the top the folded header opens again (a short FLIP): measure the row once it has stopped moving
  const rowBox = () => page.locator('.tt-row[data-i="1"] .c-title').boundingBox();
  let row = await rowBox();
  await riff.poll(async () => { const b = await rowBox(); const same = b && row && b.y === row.y && b.x === row.x; row = b; return same; }, (v) => v, { what: 'the row settled', interval: 120 });
  const zone = await page.locator('.sb-drop').boundingBox();
  assert.ok(zone && zone.height >= 40, `drop zone is there: ${JSON.stringify(zone)}`);
  const before = await riff.eval(() => window.__riffTest.usePlaylists.getState().list.length);
  await page.mouse.move(row.x + 20, row.y + row.height / 2);
  await page.mouse.down();
  await page.mouse.move(row.x + 60, row.y + row.height / 2 + 10, { steps: 4 });
  await page.mouse.move(zone.x + zone.width / 2, zone.y + zone.height / 2, { steps: 8 });
  await riff.waitFor(() => !!document.querySelector('.sb-drop[data-drop-over] .sb-drop-t'));
  const hint = await page.locator('.sb-drop-t').innerText();
  await riff.screenshot('shots/library6-drop');
  assert.ok(hint.includes(await tr(riff, 'sidebar.dropNew', { tracks: '' }).then((s) => s.trim().split(' ')[0])), `hint: ${hint}`);
  await page.mouse.up();
  const input = page.locator('.dlg input');
  await input.waitFor();
  await input.fill('Drop test');
  await riff.press('Enter');
  await riff.waitFor((n) => window.__riffTest.usePlaylists.getState().list.length === n + 1, { arg: before });
  const p = await riff.eval(() => window.__riffTest.usePlaylists.getState().list.find((x) => x.name === 'Drop test'));
  assert.equal(p.kind, 'normal');
  assert.equal(p.trackIds.length, 1);
});

test('playlist menu: Дублировать, Сделать обычным плейлистом (+ undo), Сохранить как обычный плейлист', async ({ riff, page, assert }) => {
  const menuFor = (id) => riff.eval((pid) => window.__riffTest.useUi.setState({ menu: { kind: 'playlist', playlistId: pid, x: 300, y: 200 } }), id);
  const list = () => riff.eval(() => window.__riffTest.usePlaylists.getState().list.map((p) => ({ id: p.id, name: p.name, kind: p.kind, rule: p.rule ?? null, trackIds: p.trackIds })));

  // duplicate a normal playlist: right below it, same tracks
  const src = await riff.eval(async () => {
    const r = window.__riffTest; const ids = r.useLibrary.getState().allIds.slice(3, 8);
    const p = await r.api.createPlaylist('Dup source', ids); await r.usePlaylists.getState().load(); return { id: p.id, ids };
  });
  await menuFor(src.id);
  await clickMenu(page, await tr(riff, 'sidebar.menu.duplicate'));
  const copyName = await tr(riff, 'sidebar.copyName', { name: 'Dup source' });
  const after = await riff.poll(() => list(riff), (l) => l.some((p) => p.name === copyName), { what: 'copy in the list' });
  const at = after.findIndex((p) => p.id === src.id);
  assert.equal(after[at + 1].name, copyName, 'the copy sits right below the original');
  assert.deepEqual(after[at + 1].trackIds, src.ids);

  // freeze the «Недавно слушал» smart playlist, then undo from the toast
  assert.ok(recentId, 'needs the smart playlist from the «+» test');
  const rule = (await list()).find((p) => p.id === recentId).rule;
  await riff.eval((id) => window.__riffTest.actions.openPlaylist(id), recentId);
  await menuFor(recentId);
  await clickMenu(page, await tr(riff, 'sidebar.menu.freeze'));
  const frozen = await riff.poll(() => list(), (l) => l.find((p) => p.id === recentId)?.kind === 'normal', { what: 'frozen' });
  const fp = frozen.find((p) => p.id === recentId);
  assert.equal(fp.rule, null);
  const saved = await riff.eval((id) => window.__riffTest.api.getPlaylists().then((l) => l.find((p) => p.id === id)), recentId);
  assert.equal(saved.kind, 'normal', 'backend has it as a normal playlist');
  assert.deepEqual(saved.trackIds, fp.trackIds);
  await page.locator('.toast .toast-btn', { hasText: await tr(riff, 'common.action.undo') }).last().click();
  await riff.poll(() => list(), (l) => { const p = l.find((x) => x.id === recentId); return p?.kind === 'auto' && p.rule === rule; }, { what: 'rules back after undo' });

  // built-in: a dated snapshot
  const builtin = (await list()).find((p) => p.id === 'all') ? 'all' : (await list()).find((p) => p.kind === 'auto' && !String(p.rule).startsWith('smart:')).id;
  const want = await riff.eval((id) => {
    const r = window.__riffTest; const p = r.usePlaylists.getState().byId(id);
    return { name: p.name };
  }, builtin);
  const n0 = (await list()).length;
  await menuFor(builtin);
  await clickMenu(page, await tr(riff, 'sidebar.menu.snapshot'));
  const snap = await riff.poll(() => list(), (l) => l.length === n0 + 1, { what: 'snapshot created' });
  const sp = snap[snap.length - 1];
  assert.equal(sp.kind, 'normal');
  assert.ok(sp.name.startsWith(`${want.name} · `), sp.name);
  assert.ok(sp.trackIds.length > 0, 'snapshot has the tracks');
  // the built-in one offers no «Дублировать» / «Сделать обычным»
  await menuFor(builtin);
  const items = await page.locator('.cm-item').allInnerTexts();
  const dup = await tr(riff, 'sidebar.menu.duplicate'), freeze = await tr(riff, 'sidebar.menu.freeze');
  assert.ok(!items.some((x) => x.includes(dup) || x.includes(freeze)), items.join(' | '));
  await riff.press('Escape');
});
