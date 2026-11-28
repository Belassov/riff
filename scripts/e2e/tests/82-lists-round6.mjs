// Round 6 — track lists and the track menu:
//   · «Курсор следует за воспроизведением» moves the cursor to the new track and brings it into view
//   · Q / Shift+Q / Ctrl+C / Ctrl+Shift+C act on the selection, only with the focus in the list
//   · the playlist header folds to one line while the list is scrolled and unfolds at the top
//   · selection summary in the header, Esc drops a multi-row selection
//   · «Слушать» becomes «Пауза / Продолжить» while this playlist plays
//   · «Добавить в плейлист ▸» filters as you type, recently used playlists come first
//   · a filter hit through a hidden column shows that field on the row
import { test } from '../lib/test.mjs';

const T = (key, vars) => `window.__riffTest.i18n.t(${JSON.stringify(key)}, ${JSON.stringify(vars ?? {})})`;
const tr = (riff, key, vars) => riff.eval(T(key, vars));

/** Open «Все треки» with an empty filter, the list scrolled to the top. */
async function openAll(riff) {
  await riff.eval(() => {
    const r = window.__riffTest;
    r.useUi.setState((s) => ({ filter: { ...s.filter, all: '' }, menu: null, overlay: null }));
    if (r.useSettings.getState().filterHighlight) r.useSettings.getState().set({ filterHighlight: false });
    r.actions.openPlaylist('all');
  });
  await riff.waitFor(() => document.querySelectorAll('.tt-row').length > 10);
  await riff.eval(() => { document.querySelector('.tt-scroll').scrollTop = 0; });
}
test('cursor follows playback: the playing row comes into view and gets the cursor (setting on)', async ({ riff, assert }) => {
  await openAll(riff);
  await riff.eval(() => window.__riffTest.useSettings.getState().set({ followPlayback: true }));
  // list scrolled far away from the first rows, without any user input in it (that would pause following for 10 s)
  await riff.eval(() => { document.querySelector('.tt-scroll').scrollTop = 40 * 36 * 20; });
  await riff.eval(async () => {
    const r = window.__riffTest;
    await r.actions.playPlaylist('all', false);
  });
  await riff.waitFor(() => window.__riffTest.usePlayer.getState().trackId != null, { timeout: 10_000 });
  // (the session may have come back on that very track — then nothing changed; the next track surely does)
  await riff.eval(() => { document.querySelector('.tt-scroll').scrollTop = 40 * 36 * 20; });
  const was = await riff.eval(() => window.__riffTest.usePlayer.getState().trackId);
  await riff.eval(() => window.__riffTest.api.next());
  await riff.waitFor((w) => window.__riffTest.usePlayer.getState().trackId !== w, { timeout: 8000, arg: was });
  // the cursor row is the playing row, and it is inside the scroller's viewport
  await riff.waitFor(() => {
    const sc = document.querySelector('.tt-scroll'); const row = document.querySelector('.tt-row.cur');
    if (!sc || !row || row.getAttribute('aria-current') !== 'true') return false;
    const a = sc.getBoundingClientRect(), b = row.getBoundingClientRect();
    return b.top >= a.top && b.bottom <= a.bottom + 1;
  }, { timeout: 8000 });
  // next track: the cursor moves along
  const before = await riff.eval(() => document.querySelector('.tt-row.cur')?.dataset.i);
  await riff.eval(() => window.__riffTest.api.next());
  await riff.waitFor((b) => { const row = document.querySelector('.tt-row.cur'); return !!row && row.dataset.i !== b && row.getAttribute('aria-current') === 'true'; }, { timeout: 8000, arg: before });
  // off: a track change leaves the cursor where it is
  await riff.eval(() => window.__riffTest.useSettings.getState().set({ followPlayback: false }));
  const cur = await riff.eval(() => document.querySelector('.tt-row.cur')?.dataset.i);
  await riff.eval(() => window.__riffTest.api.next());
  await riff.waitFor((c) => document.querySelector('.tt-row.playing')?.dataset.i !== c, { timeout: 8000, arg: cur });
  assert.equal(await riff.eval(() => document.querySelector('.tt-row.cur')?.dataset.i), cur, 'setting off: the cursor stays');
  await riff.eval(() => window.__riffTest.api.pause());
});

test('Q / Shift+Q queue the selection, Ctrl+C / Ctrl+Shift+C copy names / paths — only with the focus in the list', async ({ riff, page, assert }) => {
  await openAll(riff);
  await riff.eval(async () => {
    await window.__riffTest.api.setQueue([]);
    // capture the clipboard (the hidden test window may not own the system clipboard)
    window.__clip = [];
    navigator.clipboard.writeText = async (s) => { window.__clip.push(s); };
  });
  // the commands are in the registry (help and the hotkeys tab derive from it)
  const keys = await riff.eval(() => ['list.enqueue', 'list.playNext', 'list.copy', 'list.copyPaths'].map((id) => window.__riffTest.commands.getCommand(id)?.keys?.[0]));
  assert.deepEqual(keys, ['Q', 'Shift+Q', 'Ctrl+C', 'Ctrl+Shift+C']);

  await page.locator('.tt-row[data-i="0"] .c-title').click();
  await riff.press('Q');
  await riff.waitFor(() => window.__riffTest.usePlayer.getState().queue.length === 1, { timeout: 4000 });
  const q1 = (await riff.player()).queue;
  // Shift+Q on row 1: to the front of the queue
  await page.locator('.tt-row[data-i="1"] .c-title').click();
  await riff.press('Shift+Q');
  await riff.waitFor(() => window.__riffTest.usePlayer.getState().queue.length === 2, { timeout: 4000 });
  const q2 = (await riff.player()).queue;
  assert.equal(q2[1], q1[0], 'Q put row 0 at the end, Shift+Q put row 1 in front of it');

  // Ctrl+C: «Artist — Title» of the selection, one per line
  await page.locator('.tt-row[data-i="2"] .c-title').click({ modifiers: ['Shift'] });
  await riff.press('Ctrl+C');
  await riff.waitFor(() => window.__clip.length === 1);
  const names = await riff.eval(() => window.__clip[0].split('\r\n'));
  const expect = await riff.eval(() => [1, 2].map((i) => {
    const row = document.querySelector(`.tt-row[data-i="${i}"]`);
    const a = row.querySelector('.c-artist').textContent.trim(), t = row.querySelector('.c-title').textContent.trim();
    return a && a !== '—' ? `${a} — ${t}` : t;
  }));
  assert.deepEqual(names, expect, 'two lines, artist — title');
  await riff.press('Ctrl+Shift+C');
  await riff.waitFor(() => window.__clip.length === 2);
  const paths = await riff.eval(() => window.__clip[1].split('\r\n'));
  assert.equal(paths.length, 2);
  assert.ok(paths.every((p) => /^[a-z]:\\/i.test(p)), `file paths: ${paths[0]}`);

  // focus in the filter field: Q is a letter, nothing is queued
  await page.locator('input[data-pl-filter]').focus();
  await riff.press('Q');
  await riff.eval(() => new Promise((r) => setTimeout(r, 200)));
  assert.equal((await riff.player()).queue.length, 2, 'Q in the filter field types');
  await page.locator('input[data-pl-filter]').fill('');
  await riff.eval(() => document.querySelector('input[data-pl-filter]').blur());
  // the hotkeys help lists them
  await riff.press('F1');
  await riff.waitFor(() => !!document.querySelector('.hk'));
  const help = await riff.eval(() => document.querySelector('.hk').textContent);
  const title = await tr(riff, 'playlist.cmd.enqueue');
  assert.ok(help.includes(title), `help lists «${title}»`);
  await riff.press('Escape');
  await riff.eval(() => window.__riffTest.api.setQueue([]));
});

test('the playlist header folds to one line while the list is scrolled and unfolds at the top', async ({ riff, assert }) => {
  await openAll(riff);
  await riff.waitFor(() => { const h = document.querySelector('.pl-head'); return !!h && !h.hasAttribute('data-compact'); });
  const tall = await riff.eval(() => document.querySelector('.pl-head').offsetHeight);
  await riff.eval(() => { document.querySelector('.tt-scroll').scrollTop = 600; });
  await riff.waitFor(() => document.querySelector('.pl-head').hasAttribute('data-compact'), { timeout: 4000 });
  await riff.eval(() => new Promise((r) => setTimeout(r, 300))); // the glide is over
  const short = await riff.eval(() => document.querySelector('.pl-head').offsetHeight);
  assert.ok(short < tall - 30, `folded header is one line: ${tall} → ${short} px`);
  assert.equal(await riff.eval(() => getComputedStyle(document.querySelector('.pl-meta')).display), 'none', 'meta line hidden');
  await riff.screenshot('shots/r6-header-folded');
  // back to the top → full header
  await riff.eval(() => { document.querySelector('.tt-scroll').scrollTop = 0; });
  await riff.waitFor(() => !document.querySelector('.pl-head').hasAttribute('data-compact'), { timeout: 4000 });
  // motion off: still folds (instantly)
  await riff.eval(() => window.__riffTest.useSettings.getState().set({ animations: false }));
  await riff.eval(() => { document.querySelector('.tt-scroll').scrollTop = 900; });
  await riff.waitFor(() => document.querySelector('.pl-head').hasAttribute('data-compact'), { timeout: 4000 });
  await riff.eval(() => { document.querySelector('.tt-scroll').scrollTop = 0; });
  await riff.waitFor(() => !document.querySelector('.pl-head').hasAttribute('data-compact'), { timeout: 4000 });
  await riff.eval(() => window.__riffTest.useSettings.getState().set({ animations: true }));
});

test('selection summary in the header; Esc drops the multi-row selection', async ({ riff, page, assert }) => {
  await openAll(riff);
  await page.locator('.tt-row[data-i="0"] .c-title').click();
  await page.locator('.tt-row[data-i="3"] .c-title').click({ modifiers: ['Shift'] });
  await riff.waitFor(() => !!document.querySelector('.pl-selsum'));
  const text = await riff.eval(() => document.querySelector('.pl-selsum').textContent);
  assert.ok(/4/.test(text) && text.includes('Esc'), `summary: ${text}`);
  await riff.press('Escape');
  await riff.waitFor(() => !document.querySelector('.pl-selsum'));
  assert.equal(await riff.eval(() => document.querySelectorAll('.tt-row.sel').length), 1, 'the cursor row stays selected');
});

test('«Слушать» turns into «Пауза / Продолжить» while this playlist plays', async ({ riff, page, assert }) => {
  await openAll(riff);
  await riff.eval(() => window.__riffTest.actions.playPlaylist('all', false));
  await riff.waitFor(() => document.querySelector('.pl-play')?.dataset.state === 'playing', { timeout: 8000 });
  assert.equal(await riff.eval(() => document.querySelector('.pl-play span').textContent), await tr(riff, 'playlist.header.pause'));
  await page.locator('.pl-play').click();
  await riff.waitFor(() => window.__riffTest.usePlayer.getState().status !== 'playing', { timeout: 4000 });
  await riff.waitFor(() => document.querySelector('.pl-play')?.dataset.state === 'paused');
  // right-click: «Слушать с начала»
  await page.locator('.pl-play').click({ button: 'right' });
  await riff.waitFor(() => !!document.querySelector('.cm-layer .cm-item'));
  assert.equal(await riff.eval(() => document.querySelector('.cm-layer .cm-item').textContent.trim()), await tr(riff, 'playlist.header.fromStart'));
  await riff.press('Escape');
  // another playlist open → plain «Слушать»
  const other = await riff.eval(() => window.__riffTest.usePlaylists.getState().list.find((p) => p.id !== 'all')?.id);
  if (other) {
    await riff.eval((id) => window.__riffTest.actions.openPlaylist(id), other);
    await riff.waitFor(() => !!document.querySelector('.pl-play') && document.querySelector('.pl-play').dataset.state === undefined);
  }
});

test('«Добавить в плейлист ▸»: type to filter, Enter adds, the playlist is listed first next time', async ({ riff, page, assert }) => {
  const name = `zzE2E target ${Date.now() % 100000}`;
  const pid = await riff.eval(async (n) => {
    const r = window.__riffTest; const p = await r.api.createPlaylist(n, []); await r.usePlaylists.getState().load(); return p.id;
  }, name);
  await openAll(riff);
  await page.locator('.tt-row[data-i="0"] .c-title').click({ button: 'right' });
  await riff.waitFor(() => !!document.querySelector('.cm-layer'));
  const label = await tr(riff, 'overlays.menu.addToPlaylist');
  await page.locator('.cm-layer .cm-item', { hasText: label }).first().hover();
  // the submenu opens with its filter field focused
  await riff.waitFor(() => document.activeElement?.matches?.('input[data-cm-filter]'), { timeout: 4000 });
  await riff.type('zze2e');
  await riff.waitFor((n) => { const items = [...document.querySelectorAll('.cm-sub .cm-item')].map((b) => b.textContent.trim()); return items.length >= 1 && items[0].startsWith(n); }, { arg: name });
  const shown = await riff.eval(() => [...document.querySelectorAll('.cm-sub .cm-item')].map((b) => b.textContent.trim()));
  const newPl = await tr(riff, 'overlays.menu.newPlaylist');
  assert.deepEqual(shown, [name, newPl], 'only the match + «Новый плейлист…»');
  await riff.press('Enter');
  await riff.waitFor((id) => (window.__riffTest.usePlaylists.getState().byId(id)?.trackIds.length ?? 0) === 1, { arg: pid, timeout: 5000 });
  assert.equal(await riff.eval(() => window.__riffTest.useSettings.getState().recentPlaylists[0]), pid, 'remembered as recent');
  assert.equal(await riff.eval(() => window.__riffTest.useUi.getState().menu), null, 'menu closed');
  // reopen: with more than six playlists the recent one heads the list under «Недавние»
  await page.locator('.tt-row[data-i="1"] .c-title').click({ button: 'right' });
  await riff.waitFor(() => !!document.querySelector('.cm-layer'));
  await page.locator('.cm-layer .cm-item', { hasText: label }).first().hover();
  await riff.waitFor(() => !!document.querySelector('.cm-sub .cm-item'));
  const first = await riff.eval(() => document.querySelector('.cm-sub .cm-item').textContent.trim());
  assert.equal(first, name, 'recent playlist first');
  // Esc clears the filter text first, then closes the submenu; nothing was typed → closes
  await riff.press('Escape');
  await riff.waitFor(() => !document.querySelector('.cm-sub'));
  assert.ok(await riff.eval(() => !!window.__riffTest.useUi.getState().menu), 'root menu still open');
  // the other new items are there
  const items = await riff.eval(() => [...document.querySelectorAll('.cm-layer .cm-item')].map((b) => b.textContent.trim()));
  for (const k of ['playlist.menu.stopAfter', 'playlist.menu.copy']) {
    const l = await tr(riff, k);
    assert.ok(items.some((x) => x.startsWith(l)), `menu has «${l}»`);
  }
  await riff.press('Escape');
  await riff.eval(async (id) => { const r = window.__riffTest; await r.api.deletePlaylist(id); await r.usePlaylists.getState().load(); }, pid);
});

test('a filter hit through a hidden column shows that field on the row', async ({ riff, assert }) => {
  await openAll(riff);
  // a track whose album has a word that is neither in its artist nor in its title
  const pick = await riff.eval(() => {
    const r = window.__riffTest; const lib = r.useLibrary.getState();
    const norm = (s) => s.toLowerCase();
    const inAll = new Set(r.usePlaylists.getState().byId('all') ? lib.allIds : []);
    for (const t of lib.tracks.values()) {
      if (t.id < 0 || !t.album || !inAll.has(t.id)) continue;
      const w = t.album.split(/\s+/).find((x) => /^[a-z]{5,}$/i.test(x) && !norm(t.artist + ' ' + t.title).includes(norm(x)));
      const tw = t.title.split(/\s+/).find((x) => /^[a-z]{4,}$/i.test(x));
      if (w && tw) return { id: t.id, word: w.toLowerCase(), query: `${tw.toLowerCase()} ${w.toLowerCase()}` };
    }
    return null;
  });
  assert.ok(pick, 'a suitable track');
  await riff.eval(() => { const s = window.__riffTest.useSettings.getState(); s.set({ columns: { ...s.columns, album: false } }); });
  // title word (on screen) + album word (hidden): few rows, the picked one among them
  await riff.eval((q) => { window.__riffTest.useUi.setState((s) => ({ filter: { ...s.filter, all: q } })); }, pick.query);
  // the pane reads the filter at mount: re-open it
  const other = await riff.eval(() => window.__riffTest.usePlaylists.getState().list.find((p) => p.id !== 'all').id);
  await riff.eval((id) => window.__riffTest.actions.openPlaylist(id), other);
  await riff.waitFor((id) => window.__riffTest.useUi.getState().activePlaylistId === id, { arg: other });
  await riff.eval(() => window.__riffTest.actions.openPlaylist('all'));
  await riff.waitFor(() => !!document.querySelector('.tt-row .c-why'), { timeout: 5000 });
  const why = await riff.eval(() => { const el = document.querySelector('.tt-row .c-why'); return { text: el.textContent, mark: el.querySelector('mark')?.textContent, title: el.title }; });
  assert.ok(why.text.includes('·'), `row explains: ${why.text}`);
  assert.equal((why.mark ?? '').toLowerCase(), pick.word, 'the matched part is marked');
  // album column shown again → no explanation needed
  await riff.eval(() => { const s = window.__riffTest.useSettings.getState(); s.set({ columns: { ...s.columns, album: true } }); });
  await riff.waitFor(() => !document.querySelector('.tt-row .c-why') || document.querySelector('.tt-scroll').clientWidth < 720, { timeout: 4000 });
  await riff.eval(() => window.__riffTest.useUi.setState((s) => ({ filter: { ...s.filter, all: '' } })));
});
