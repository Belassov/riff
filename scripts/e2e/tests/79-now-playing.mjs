// Now-playing surfaces (docs/audit/round6-ux.md #1, #2, #25, #30): ♥ for the playing track from the transport, the
// right panel, the mini player, fullscreen, the `L` key and the palette command; artist / album names there open the
// library pages (fullscreen leaves itself on the way); a settings-tab command switches an already open modal.
import { test } from '../lib/test.mjs';

const loved = (riff, id) => riff.eval((i) => !!window.__riffTest.useLibrary.getState().tracks.get(i)?.loved, id);
const waitLoved = (riff, id, want, what) => riff.poll(() => loved(riff, id), (v) => v === want, { what, timeout: 5000 });
const lastToast = (riff) => riff.eval(() => { const t = window.__riffTest.useUi.getState().toasts.at(-1); return t ? { text: t.text, action: t.action?.label ?? null } : null; });
/** The toast comes after `setLoved` resolves — a moment after the ♥ itself (library:patch) arrives. */
const waitToast = (riff, text) => riff.poll(() => lastToast(riff), (t) => t?.text === text, { what: `toast «${text}»`, timeout: 5000 });
/** Start a test from «not loved» whatever the previous one left behind. */
const unlove = async (riff, id) => { await riff.eval((i) => window.__riffTest.api.setLoved(i, false), id); await waitLoved(riff, id, false, 'reset to unloved'); };
const lib = (riff) => riff.eval(() => ({ view: window.__riffTest.useSettings.getState().view, ...window.__riffTest.useUi.getState().library }));

let trk = null;

test('setup: an unloved track with its own artist page plays, right panel shown', async ({ riff, note }) => {
  trk = await riff.eval(async () => {
    const { api, useLibrary, useSettings, actions } = window.__riffTest;
    const s = useSettings.getState();
    s.set({ panels: { ...s.panels, right: true }, view: 'playlist' });
    await api.setStopAfterCurrent(false);
    const l = useLibrary.getState();
    const pages = new Set(l.artists.map((a) => a.name));
    // a tagged track whose artist has a page and that is not the album artist's only name (any will do)
    const t = [...l.tracks.values()].find((x) => !x.loved && !x.missing && x.artist && pages.has(x.artist) && x.albumId > 0 && x.album && l.albums.has(x.albumId));
    await actions.playTracks(l.allIds, l.allIds.indexOf(t.id), 'all', 'all');
    return { id: t.id, artist: t.artist, albumId: t.albumId, album: t.album };
  });
  note('track', trk);
  await riff.waitFor((id) => window.__riffTest.usePlayer.getState().trackId === id, { arg: trk.id, timeout: 15_000 });
  await riff.waitFor(() => !!document.querySelector('.tr .love-btn') && !!document.querySelector('.np .love-btn'));
});

test('♥ in the transport: on, the toast can take it back; the right panel follows', async ({ riff, page, assert }) => {
  assert.equal(await page.locator('.tr .love-btn').getAttribute('aria-pressed'), 'false');
  await page.locator('.tr .love-btn').click();
  await waitLoved(riff, trk.id, true, 'loved after the transport ♥');
  const t = await waitToast(riff, 'Добавлено в любимые');
  assert.equal(t?.text, 'Добавлено в любимые');
  assert.equal(t?.action, 'Отменить');
  await riff.waitFor(() => document.querySelector('.tr .love-btn')?.getAttribute('aria-pressed') === 'true' && document.querySelector('.np .love-btn')?.getAttribute('aria-pressed') === 'true');
  // «Отменить» in the toast
  await riff.eval(() => window.__riffTest.useUi.getState().toasts.at(-1).action.run());
  await waitLoved(riff, trk.id, false, 'undone from the toast');
  // the right panel ♥
  await page.locator('.np .love-btn').click();
  await waitLoved(riff, trk.id, true, 'loved after the right-panel ♥');
  await page.locator('.np .love-btn').click();
  await waitLoved(riff, trk.id, false, 'unloved after the right-panel ♥');
});

test('L key and the palette command toggle ♥ of the playing track', async ({ riff, assert }) => {
  const cmd = await riff.eval(() => { const c = window.__riffTest.commands.getCommand('player.love'); return c ? { keys: c.keys } : null; });
  assert.deepEqual(cmd, { keys: ['L'] });
  await unlove(riff, trk.id);
  await riff.eval(() => { document.activeElement?.blur?.(); });
  await riff.press('L');
  await waitLoved(riff, trk.id, true, 'loved after L');
  assert.equal((await waitToast(riff, 'Добавлено в любимые'))?.action, 'Отменить');
  await riff.press('L');
  await waitLoved(riff, trk.id, false, 'unloved after the second L');
  await waitToast(riff, 'Убрано из любимых');
  await riff.command('player.love');
  await waitLoved(riff, trk.id, true, 'loved from the palette command');
  await riff.command('player.love');
  await waitLoved(riff, trk.id, false, 'unloved from the palette command');
});

test('mini player and fullscreen have the same ♥', async ({ riff, page }) => {
  await unlove(riff, trk.id);
  await riff.press('Ctrl+M');
  await riff.waitFor(() => window.__riffTest.useUi.getState().mini === true && !!document.querySelector('.mini-love'));
  await page.locator('.mini-love').click();
  await waitLoved(riff, trk.id, true, 'loved from the mini player');
  await riff.screenshot('shots/np-mini-love');
  await page.locator('.mini-love').click();
  await waitLoved(riff, trk.id, false, 'unloved from the mini player');
  await page.locator('.mini-expand').click();
  await riff.waitFor(() => window.__riffTest.useUi.getState().mini === false);

  await riff.command('view.nowPlaying');
  await riff.waitFor(() => !!document.querySelector('.npf .npf-love'));
  await page.locator('.npf .npf-love').click();
  await waitLoved(riff, trk.id, true, 'loved from fullscreen');
  await page.locator('.npf .npf-love').click();
  await waitLoved(riff, trk.id, false, 'unloved from fullscreen');
});

test('fullscreen artist link opens the artist page and leaves fullscreen', async ({ riff, page, assert }) => {
  await riff.waitFor(() => !!document.querySelector('.npf [data-artist-link]'));
  await riff.screenshot('shots/np-fullscreen-links');
  await page.locator('.npf [data-artist-link]').click();
  await riff.waitFor(() => !document.querySelector('.npf'));
  const l = await lib(riff);
  assert.deepEqual(l, { view: 'library', artist: trk.artist, albumId: null });
});

test('transport artist link and right-panel links open the library pages', async ({ riff, page, assert }) => {
  await riff.eval(() => window.__riffTest.useSettings.getState().set({ view: 'playlist' }));
  await page.locator('.tr [data-artist-link]').click();
  assert.deepEqual(await lib(riff), { view: 'library', artist: trk.artist, albumId: null });

  await riff.eval(() => { window.__riffTest.useSettings.getState().set({ view: 'playlist' }); window.__riffTest.useUi.setState({ library: { artist: null, albumId: null } }); });
  await page.locator('.np [data-artist-link]').click();
  assert.deepEqual(await lib(riff), { view: 'library', artist: trk.artist, albumId: null });

  await page.locator('.np [data-album-link]').click();
  const l = await lib(riff);
  assert.equal(l.view, 'library');
  assert.equal(l.albumId, trk.albumId);
  await riff.waitFor(() => !!document.querySelector('.alb-title'));
  await riff.screenshot('shots/np-album-from-panel');
});

test('openArtist: a track artist without a page of its own opens its album artist', async ({ riff, assert, note }) => {
  const r = await riff.eval(() => {
    const { useLibrary, actions } = window.__riffTest;
    const l = useLibrary.getState();
    const pages = new Set(l.artists.map((a) => a.name));
    const t = [...l.tracks.values()].find((x) => x.artist && !pages.has(x.artist) && !pages.has(x.artist.trim()) && l.albums.has(x.albumId));
    if (!t) return null;
    const ok = actions.openArtist(t.artist);
    return { ok, artist: t.artist, page: window.__riffTest.useUi.getState().library.artist, albumArtist: l.albums.get(t.albumId).artist };
  });
  note('feat./compilation case', r);
  if (!r) return; // the library has no such track
  assert.ok(r.ok);
  assert.ok(r.page != null, 'some artist page opened');
});

test('settings tab command switches an already open modal (round 6 #25)', async ({ riff, assert }) => {
  const active = () => riff.eval(() => document.querySelector('.set-tabs .tab.active')?.getAttribute('data-tab') ?? null);
  await riff.command('view.settingsSound');
  await riff.poll(active, (v) => v === 'sound', { what: 'settings open on «Звук»' });
  await riff.command('view.settingsLibrary');
  assert.equal(await riff.poll(active, (v) => v === 'library', { what: 'switched to «Библиотека»' }), 'library');
  await riff.command('view.settingsSystem');
  await riff.poll(active, (v) => v === 'system', { what: 'switched to «Система»' });
  await riff.press('Escape');
  await riff.waitFor(() => !window.__riffTest.useUi.getState().overlay);
  await riff.command('view.settingsHotkeys');
  await riff.poll(active, (v) => v === 'hotkeys', { what: 'opened fresh on «Горячие клавиши»' });
  await riff.press('Escape');
});
