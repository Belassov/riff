// Stage 3 & 4 overhaul E2E: Ctrl+K 2-step pickers, Library Genres/Folders & sort dir,
// playlist structured filter + optional columns + Shift+Click secondary sort, custom EQ presets, sleep after album.
import { test } from '../lib/test.mjs';

test('Ctrl+K 2-step picker: opens Style picker, Esc steps back, picking applies style', async ({ riff, page, assert }) => {
  const before = await riff.eval(() => window.__riffTest.useSettings.getState().style);
  const target = before === 'vinyl' ? 'swiss' : 'vinyl';
  const targetName = target === 'vinyl' ? 'Vinyl' : 'Swiss';

  await riff.press('Ctrl+K');
  await page.locator('.pal-input').waitFor();
  await page.locator('.pal-input').fill('Стиль');
  const styleRow = page.locator('.pal-row', { hasText: /Стиль…/ }).first();
  await styleRow.waitFor();
  await styleRow.click();

  await page.locator('.pal-pill').waitFor();
  assert.ok((await page.locator('.pal-pill').innerText()).includes('Стиль'), 'picker pill shown');
  // Esc from picker returns to main palette instead of closing it
  await riff.press('Escape');
  await riff.waitFor(() => !document.querySelector('.pal-pill') && !!document.querySelector('.pal'));

  // Re-enter picker and choose target style
  await page.locator('.pal-input').fill('Стиль');
  await page.locator('.pal-row', { hasText: /Стиль…/ }).first().click();
  await page.locator('.pal-pill').waitFor();
  await page.locator('.pal-row', { hasText: new RegExp(`^${targetName}`) }).first().click();
  await riff.waitFor((st) => window.__riffTest.useSettings.getState().style === st && document.documentElement.dataset.style === st, { arg: target });
  await riff.waitFor(() => window.__riffTest.useUi.getState().overlay === null);

  await riff.eval((st) => window.__riffTest.useSettings.getState().set({ style: st }), before);
  await riff.waitFor((st) => document.documentElement.dataset.style === st, { arg: before });
});

test('library modes: Genres and Folders browse, sort direction flip, Play found', async ({ riff, page, assert }) => {
  await riff.eval(() => {
    const r = window.__riffTest;
    r.useUi.setState((s) => ({ filter: { ...s.filter, 'lib:albums': '' }, library: { mode: 'albums', artist: null, albumId: null } }));
    r.useSettings.getState().set({ view: 'library', albumSort: 'artist', albumSortDir: 1 });
  });
  await riff.waitFor(() => document.querySelectorAll('.lib-card').length > 0);
  const firstAsc = await riff.eval(() => Number(document.querySelector('.lib-card')?.dataset.aid));

  // Flip sort direction
  await page.locator('.lib-sort-dir').click();
  await riff.waitFor(() => window.__riffTest.useSettings.getState().albumSortDir === -1);
  const firstDesc = await riff.eval(() => Number(document.querySelector('.lib-card')?.dataset.aid));
  assert.notEqual(firstDesc, firstAsc, 'reversing album sort changes the first card');
  await page.locator('.lib-sort-dir').click();
  await riff.waitFor(() => window.__riffTest.useSettings.getState().albumSortDir === 1);

  // Genres mode
  await page.locator('.lib-modes [role="tab"]').nth(1).click();
  await riff.waitFor(() => window.__riffTest.useUi.getState().library.mode === 'genres');
  await riff.waitFor(() => document.querySelectorAll('.lib-genre-card').length > 0);
  await page.locator('.lib-genre-card').first().click();
  await riff.waitFor(() => window.__riffTest.useUi.getState().library.genre != null && document.querySelectorAll('.al-row').length > 0);

  // Folders mode
  await page.locator('.lib-modes [role="tab"]').nth(2).click();
  await riff.waitFor(() => window.__riffTest.useUi.getState().library.mode === 'folders');
  await riff.waitFor(() => document.querySelectorAll('.lib-folder-row, .al-row').length > 0);

  // Back to albums
  await page.locator('.lib-modes [role="tab"]').nth(0).click();
  await riff.waitFor(() => window.__riffTest.useUi.getState().library.mode === 'albums');
});

test('playlist power tools: structured filter is:lossless, format column, Shift+Click secondary sort', async ({ riff, page, assert }) => {
  const beforeCols = await riff.eval(() => ({ ...window.__riffTest.useSettings.getState().columns }));
  await riff.eval(() => {
    const r = window.__riffTest;
    r.useSettings.getState().set({ view: 'playlist', filterHighlight: false, sorts: {}, columns: { ...r.useSettings.getState().columns, format: true } });
    r.useUi.setState((s) => ({ filter: { ...s.filter, all: '' } }));
    r.actions.openPlaylist('all');
  });
  await riff.waitFor(() => document.querySelectorAll('.tt-row .c-fmt').length > 0);

  const totalCount = await riff.eval(() => Number(document.querySelector('[role="grid"][aria-rowcount]')?.getAttribute('aria-rowcount') ?? 0) - 1);
  const losslessCount = await riff.eval(() => {
    const { allIds, tracks } = window.__riffTest.useLibrary.getState();
    return allIds.filter((id) => tracks.get(id)?.lossless).length;
  });
  try {
    await page.locator('input[data-pl-filter]').fill('is:lossless');
    await riff.waitFor((n) => Number(document.querySelector('[role="grid"][aria-rowcount]')?.getAttribute('aria-rowcount') ?? 0) - 1 === n, { arg: losslessCount });
    assert.ok(losslessCount <= totalCount, 'structured filter narrows tracks');
    await page.locator('input[data-pl-filter]').fill('');
    await riff.waitFor((n) => Number(document.querySelector('[role="grid"][aria-rowcount]')?.getAttribute('aria-rowcount') ?? 0) - 1 === n, { arg: totalCount });

    // Primary sort by artist, Shift+Click secondary sort by title
    await page.locator('.tt-head [data-col="artist"] .tt-h').click();
    await riff.waitFor(() => window.__riffTest.useSettings.getState().sorts.all?.key === 'artist');
    await page.locator('.tt-head [data-col="title"] .tt-h').click({ modifiers: ['Shift'] });
    await riff.waitFor(() => window.__riffTest.useSettings.getState().sorts.all?.then?.key === 'title');
  } finally {
    await riff.eval((cols) => {
      document.activeElement?.blur?.();
      window.__riffTest.useUi.setState((s) => ({ filter: { ...s.filter, all: '' } }));
      window.__riffTest.useSettings.getState().set({ columns: cols, sorts: {} });
    }, beforeCols);
  }
});

test('custom EQ preset: save, apply and delete in EQ modal', async ({ riff, page, assert }) => {
  const before = await riff.eval(() => window.__riffTest.api.getEq());
  await riff.press('Ctrl+E');
  await page.locator('.eq').waitFor();

  await page.locator('.eq-chip-add').click();
  const input = page.locator('.dlg input');
  await input.waitFor();
  await input.fill('E2E Custom');
  await riff.press('Enter');
  await riff.waitFor(() => !!window.__riffTest.useSettings.getState().customEqPresets['E2E Custom']);
  const userChip = page.locator('.eq-chip-user', { hasText: /^E2E Custom$/ });
  await userChip.waitFor();

  // Switch away, then back to the custom preset
  await page.locator('.eq-chip', { hasText: /^Flat$/ }).click();
  await userChip.click();
  await riff.waitFor(() => window.__riffTest.useEq.getState().eq.preset === 'E2E Custom');

  // Delete the custom preset
  await page.locator('.eq-chip-wrap', { hasText: 'E2E Custom' }).locator('.eq-chip-del').click({ force: true });
  await riff.waitFor(() => !window.__riffTest.useSettings.getState().customEqPresets['E2E Custom']);

  await riff.eval((eq) => window.__riffTest.useEq.getState().set(eq), before);
  await riff.press('Escape');
  await riff.waitFor(() => window.__riffTest.useUi.getState().overlay === null);
});

test('sleep timer: end of current album arms stopAfterCurrent on last album track and cancels', async ({ riff, assert }) => {
  const album = await riff.eval(() => {
    const a = window.__riffTest.useLibrary.getState().albumList.find((x) => x.trackIds.length >= 2);
    return a ? { id: a.id, title: a.title, trackIds: a.trackIds } : null;
  });
  assert.ok(album, 'found a multi-track album');
  await riff.eval(async (a) => {
    const { api, actions } = window.__riffTest;
    await api.setShuffle(false);
    await api.setRepeat('off');
    await api.setQueue([]);
    await actions.playTracks(a.trackIds, a.trackIds.length - 1, `album:${a.id}`, a.title);
  }, album);
  await riff.waitFor(() => window.__riffTest.usePlayer.getState().status === 'playing', { timeout: 10_000 });

  await riff.eval(() => window.__riffTest.api.sleepAfterAlbum());
  await riff.poll(() => riff.eval(() => window.__riffTest.api.getSleepTimer()), (s) => s.afterAlbum === true, { what: 'sleepAfterAlbum active' });
  await riff.poll(() => riff.eval(() => window.__riffTest.usePlayer.getState().stopAfterCurrent), Boolean, { what: 'stopAfterCurrent armed on last track of album' });

  await riff.eval(() => window.__riffTest.api.sleepCancel());
  await riff.poll(() => riff.eval(() => window.__riffTest.api.getSleepTimer()), (s) => !s.afterAlbum && s.endsAt == null, { what: 'sleep cancelled' });
  await riff.eval(() => window.__riffTest.api.pause());
});
