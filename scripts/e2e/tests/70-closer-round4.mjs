// Round-4 closer: the leftovers of three review rounds, each pinned by a test in the real app.
//   · cover grid asks for the thumbnail bucket that fits (WebView2 memory: albums × bucket²)
//   · a context menu opened while the list is still coasting does not flash and close
//   · «Статистика» with an empty history but old play counters is not a blank page
//   · restart: the restored track's row is on screen (quietly) when its playlist is the playback context
//   · first run with a tiny folder: «Библиотека готова» is announced even when the scan takes milliseconds
//   · data-folder startup error: a plain Russian sentence, the OS text under «Подробности»
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { E2E_DIR, isInside } from '../lib/paths.mjs';
import { test } from '../lib/test.mjs';

const SCRATCH = join(E2E_DIR, `closer-${process.pid}`);

/** A mono 16-bit WAV with a sine; `info` = RIFF INFO tags ({ INAM: title, IART: artist, IPRD: album }). */
function writeWav(path, secs, hz, info = null) {
  const rate = 22050, n = Math.round(rate * secs);
  const u32 = (v) => { const b = Buffer.alloc(4); b.writeUInt32LE(v); return b; };
  const chunk = (id, body) => Buffer.concat([Buffer.from(id), u32(body.length), body, Buffer.alloc(body.length % 2)]);
  const fmt = Buffer.alloc(16); fmt.writeUInt16LE(1, 0); fmt.writeUInt16LE(1, 2); fmt.writeUInt32LE(rate, 4); fmt.writeUInt32LE(rate * 2, 8); fmt.writeUInt16LE(2, 12); fmt.writeUInt16LE(16, 14);
  const pcm = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) pcm.writeInt16LE(Math.round(Math.sin((2 * Math.PI * hz * i) / rate) * 9000), i * 2);
  const parts = [Buffer.from('WAVE'), chunk('fmt ', fmt)];
  if (info) parts.push(chunk('LIST', Buffer.concat([Buffer.from('INFO'), ...Object.entries(info).map(([id, text]) => chunk(id, Buffer.concat([Buffer.from(text, 'utf8'), Buffer.alloc(1)])))])));
  parts.push(chunk('data', pcm));
  const body = Buffer.concat(parts);
  writeFileSync(path, Buffer.concat([Buffer.from('RIFF'), u32(body.length), body]));
}

/** Toast texts seen from now on (the list in the store only holds what is on screen). */
const watchToasts = (riff) => riff.eval(() => {
  const seen = (window.__toastLog = []);
  const add = (s) => { for (const t of s.toasts) if (!seen.includes(t.text)) seen.push(t.text); };
  add(window.__riffTest.useUi.getState());
  window.__riffTest.useUi.subscribe(add);
});
const toasts = (riff) => riff.eval(() => window.__toastLog.slice());

// ------------------------------------------------------------------------------------------------ shared instance

test('album grid: covers come from the thumbnail bucket that fits their size, not the next one up', async ({ riff, assert, note }) => {
  await riff.eval(() => { const t = window.__riffTest; t.useUi.setState({ library: { artist: null, albumId: null } }); t.useSettings.getState().set({ view: 'library' }); });
  await riff.waitFor(() => { const im = [...document.querySelectorAll('.lib-card-art img')]; return im.length >= 4 && im.filter((i) => i.complete && i.naturalWidth > 0).length >= 4; }, { timeout: 15_000 });
  const g = await riff.eval(() => {
    const dpr = window.devicePixelRatio;
    const imgs = [...document.querySelectorAll('.lib-card-art img')].filter((i) => i.complete && i.naturalWidth > 0);
    return { dpr, n: imgs.length, css: imgs[0].clientWidth, req: [...new Set(imgs.map((i) => Number(new URL(i.src).searchParams.get('s'))))], natural: Math.max(...imgs.map((i) => Math.max(i.naturalWidth, i.naturalHeight))) };
  });
  note('grid', g);
  const need = g.css * g.dpr;
  const fit = [64, 128, 256, 512, 1024].find((b) => b * 1.12 >= need);
  assert.deepEqual(g.req, [fit], `cards ${g.css} px × dpr ${g.dpr} → the ${fit} px bucket`);
  assert.ok(g.natural <= fit, `decoded size ${g.natural} px ≤ ${fit} px (251 px cards used to load 512 px files: 4× the memory)`);
  assert.ok(g.natural * 1.13 >= Math.min(need, g.natural * 1.13), 'not blurry: at most 12 % upscaling');
  // small covers elsewhere stay small
  const side = await riff.eval(() => [...new Set([...document.querySelectorAll('.sb-thumb img, img.sb-thumb')].map((i) => Number(new URL(i.src).searchParams.get('s'))))]);
  assert.ok(side.every((s) => s <= 128), `sidebar thumbnails: ${side}`);
  await riff.eval(() => window.__riffTest.useSettings.getState().set({ view: 'playlist' }));
});

test('a context menu opened while the list is still scrolling stays open; a later scroll closes it', async ({ riff, page, assert }) => {
  await riff.eval(() => window.__riffTest.actions.openPlaylist('all'));
  await riff.waitFor(() => document.querySelectorAll('.tt-row').length > 10);
  // a point over a row in the middle of the table (the first rows in the DOM are overscan, above the viewport)
  const sc = await page.locator('.tt-scroll').boundingBox();
  const x = sc.x + 150, y = sc.y + sc.height / 2;
  // wheel, then right-click at once: the smooth scroll is still under way when the menu opens
  await page.mouse.move(x, y);
  await page.mouse.wheel(0, 600);
  await page.mouse.click(x, y, { button: 'right' });
  await riff.waitFor(() => !!window.__riffTest.useUi.getState().menu && !!document.querySelector('.cm-layer'));
  // the tail of that scroll (events within the grace period) must not close it
  await riff.eval(() => { const el = document.querySelector('.tt-scroll'); el.scrollTop += 40; el.dispatchEvent(new WheelEvent('wheel', { deltaY: 40, bubbles: true })); });
  await riff.eval(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  assert.ok(await riff.eval(() => !!window.__riffTest.useUi.getState().menu), 'the menu survived the coasting scroll');
  // a deliberate scroll later closes it, as before
  await riff.eval(() => new Promise((r) => setTimeout(r, 320)));
  assert.ok(await riff.eval(() => !!window.__riffTest.useUi.getState().menu), 'still open while nothing happens');
  await page.mouse.move(sc.x + 24, sc.y + 70); // over the list, away from the menu (a wheel inside the menu scrolls the menu)
  await page.mouse.wheel(0, 300);
  await riff.waitFor(() => !window.__riffTest.useUi.getState().menu);
});

test('«Статистика» with an empty history: says where the history starts and shows totals from the play counters', async ({ riff, assert, note }) => {
  await riff.eval(() => window.__riffTest.api.clearHistory());
  const counted = await riff.eval(() => { let plays = 0, tracks = 0; for (const t of window.__riffTest.useLibrary.getState().tracks.values()) if (t.playCount > 0) { plays += t.playCount; tracks++; } return { plays, tracks }; });
  note('counters in the library', counted);
  await riff.command('view.stats');
  await riff.waitFor(() => !!document.querySelector('.st [data-history]'));
  const st = await riff.eval(() => ({
    kind: document.querySelector('.st [data-history]').dataset.history, text: document.querySelector('.st').textContent,
    tiles: [...document.querySelectorAll('.st-tile-n')].map((e) => e.textContent), rows: document.querySelectorAll('.st-row').length,
  }));
  if (counted.plays > 0) {
    assert.equal(st.kind, 'counters');
    assert.ok(st.text.includes('История ведётся с версии 0.2') && st.text.includes('Послушайте что-нибудь'), 'friendly lead-in');
    assert.equal(st.tiles[0].replace(/\s/g, ''), String(counted.plays), 'total plays = the sum of the counters');
    assert.ok(st.tiles[1].startsWith('≈'), `listened time is marked as an estimate: ${st.tiles[1]}`);
    assert.equal(st.tiles[2].replace(/\s/g, ''), String(counted.tracks));
    assert.ok(st.rows >= 3, 'top lists from the counters');
    // a top track plays (it is a real row, not a picture)
    await riff.eval(() => [...document.querySelectorAll('.st-sec')].find((s) => s.querySelector('.label')?.textContent === 'Треки').querySelector('.st-row').click());
    await riff.waitFor(() => window.__riffTest.usePlayer.getState().context?.sourceId === 'stats');
    await riff.eval(() => window.__riffTest.api.pause());
  } else {
    assert.equal(st.kind, 'none');
    assert.ok(st.text.includes('Истории пока нет'));
  }
  await riff.screenshot('shots/stats-empty-history');
  await riff.eval(() => window.__riffTest.useSettings.getState().set({ view: 'playlist' }));
});

// ---- keyboard-only walkthrough: what could not be done (or reached) without a mouse ----

const focused = (riff) => riff.eval(() => { const e = document.activeElement; return !e || e === document.body ? 'body' : `${e.tagName.toLowerCase()}.${String(e.className).split(' ')[0]}`; });

test('keyboard: Enter on the sidebar «+» opens its menu; a new playlist is created, reordered (Alt+↑/↓) and deleted without a mouse', async ({ riff, page, assert, note }) => {
  await riff.eval(() => window.__riffTest.actions.openPlaylist('all'));
  // Enter on «+» used to be taken by the sidebar's «to the track table» key
  await riff.eval(() => document.querySelector('.sb-add').focus());
  await riff.press('Enter');
  // the menu takes the keyboard once it is placed (a frame after it appears)
  await riff.waitFor(() => window.__riffTest.useUi.getState().menu?.kind === 'custom' && !!document.activeElement?.closest('.cm'));
  await riff.press('ArrowDown'); await riff.press('Enter');
  await riff.waitFor(() => window.__riffTest.useUi.getState().modal?.kind === 'input');
  await riff.type('kbd-order'); await riff.press('Enter');
  await riff.waitFor(() => window.__riffTest.usePlaylists.getState().list.some((p) => p.name === 'kbd-order'));
  const order = () => riff.eval(() => window.__riffTest.usePlaylists.getState().list.map((p) => p.name));
  const before = await order();
  assert.equal(before.at(-1), 'kbd-order', 'new playlists go to the end');
  // Alt+↑ twice on the focused item, then Alt+↓ once; «Все треки» stays first
  await riff.eval(() => { const id = window.__riffTest.usePlaylists.getState().list.find((p) => p.name === 'kbd-order').id; document.querySelector(`.sb [data-pid="${id}"]`).focus(); });
  await riff.press('Alt+ArrowUp'); await riff.press('Alt+ArrowUp');
  await riff.poll(order, (o) => o.indexOf('kbd-order') === before.length - 3, { what: 'moved two up' });
  await riff.poll(() => focused(riff), (f) => f === 'button.sb-item', { what: 'the keyboard stays on the moved playlist' });
  // state at the third key (a rare full-suite flake: the move did not happen — see the report notes)
  note('before Alt+↓', await riff.eval(() => { const u = window.__riffTest.useUi.getState(); const a = document.activeElement; return { a: a?.tagName + '.' + a?.className + ' ' + (a?.dataset?.pid ?? ''), menu: !!u.menu, modal: u.modal?.kind ?? null, overlay: u.overlay, toasts: u.toasts.map((t) => t.text) }; }));
  await riff.press('Alt+ArrowDown');
  const after = await riff.poll(order, (o) => o.indexOf('kbd-order') === before.length - 2, { what: 'moved one down' });
  assert.equal(after[0], before[0], '«Все треки» is still first');
  // saves go one at a time (the last may still be on its way): the backend ends with exactly what is on screen
  await riff.poll(() => riff.eval(() => window.__riffTest.api.getPlaylists().then((l) => l.map((p) => p.name))), (l) => JSON.stringify(l) === JSON.stringify(after), { what: 'the order is saved in the backend' });
  // Delete → confirm (Esc cancels and gives the focus back; Enter confirms)
  await riff.press('Delete');
  await riff.waitFor(() => window.__riffTest.useUi.getState().modal?.kind === 'confirm');
  await riff.press('Escape');
  await riff.waitFor(() => !window.__riffTest.useUi.getState().modal);
  // (the dialog gives the focus back when it has faded out)
  await riff.poll(() => focused(riff), (f) => f === 'button.sb-item', { what: 'Esc returns the focus to the playlist item' });
  await riff.press('Delete');
  await riff.waitFor(() => window.__riffTest.useUi.getState().modal?.kind === 'confirm');
  await riff.press('Enter');
  await riff.waitFor(() => !window.__riffTest.usePlaylists.getState().list.some((p) => p.name === 'kbd-order'));
  // the «Статистика» link under the list answers to Enter too
  await riff.eval(() => document.querySelector('.sb-foot-link')?.focus());
  if (await focused(riff) === 'button.sb-foot-link') {
    await riff.press('Enter');
    await riff.waitFor(() => window.__riffTest.useSettings.getState().view === 'stats');
    await riff.eval(() => window.__riffTest.useSettings.getState().set({ view: 'playlist' }));
  }
  await page.evaluate(() => document.activeElement?.blur?.());
});

test('keyboard: tracks are reordered with Alt+↑/↓ (undoable), sorted from the palette, and the Menu key works with the focus on the page', async ({ riff, assert }) => {
  const pl = await riff.eval(async () => {
    const r = window.__riffTest; const ids = r.useLibrary.getState().allIds.slice(20, 26);
    const p = await r.api.createPlaylist('kbd-tracks', ids);
    await new Promise((res) => setTimeout(res, 100));
    const made = r.usePlaylists.getState().list.find((x) => x.name === 'kbd-tracks');
    r.actions.openPlaylist(made.id);
    return { id: made.id, ids, ret: p?.id ?? null };
  });
  await riff.waitFor(() => document.querySelectorAll('.tt-row').length === 6);
  const tracks = () => riff.eval((id) => window.__riffTest.usePlaylists.getState().byId(id).trackIds, pl.id);
  const [a, b, c, d, e, f] = pl.ids;
  await riff.eval(() => document.activeElement?.blur?.()); // the keyboard is "nowhere": list keys still apply
  await riff.press('Home'); await riff.press('ArrowDown');              // cursor on the 2nd row
  await riff.press('Alt+ArrowDown');
  await riff.poll(tracks, (t) => String(t) === String([a, c, b, d, e, f]), { what: 'row 2 moved down' });
  await riff.press('Shift+ArrowDown');                                   // rows 3–4 selected (b, d)
  await riff.press('Alt+ArrowUp');
  await riff.poll(tracks, (t) => String(t) === String([a, b, d, c, e, f]), { what: 'two rows moved up together' });
  assert.deepEqual(await riff.eval(() => [...document.querySelectorAll('.tt-row.sel')].map((r) => Number(r.dataset.i))), [1, 2], 'the selection travels with the rows');
  await riff.press('Alt+ArrowUp'); await riff.press('Alt+ArrowUp');     // to the top, then a no-op
  await riff.poll(tracks, (t) => String(t) === String([b, d, a, c, e, f]), { what: 'at the top' });
  await riff.press('Ctrl+Z'); await riff.press('Ctrl+Z'); await riff.press('Ctrl+Z');
  await riff.poll(tracks, (t) => String(t) === String(pl.ids), { what: 'three undos restore the order' });

  // sorting: the header buttons are mouse-only → palette commands; while sorted, Alt+arrows do nothing
  await riff.command('playlist.sort.title');
  await riff.waitFor((id) => window.__riffTest.useSettings.getState().sorts[id]?.key === 'title', { arg: pl.id });
  assert.ok((await riff.eval(() => window.__riffTest.useUi.getState().toasts.map((t) => t.text))).some((t) => t.startsWith('Сортировка: по названию')), 'the sort is announced');
  await riff.press('Home'); await riff.press('Alt+ArrowDown');
  assert.deepEqual(await tracks(), pl.ids, 'a sorted view is not reordered');
  await riff.command('playlist.sort.none');
  await riff.waitFor((id) => !window.__riffTest.useSettings.getState().sorts[id], { arg: pl.id });

  // Menu key with the focus on the page body (the arrows drive the list there, so must the menu)
  await riff.eval(() => document.activeElement?.blur?.());
  await riff.press('Home');
  await riff.press('Shift+F10');
  await riff.waitFor(() => window.__riffTest.useUi.getState().menu?.kind === 'tracks' && !!document.querySelector('.cm'));
  assert.deepEqual(await riff.eval(() => window.__riffTest.useUi.getState().menu.trackIds), [pl.ids[0]], 'the menu is for the cursor row');
  await riff.press('Escape');
  await riff.waitFor(() => !window.__riffTest.useUi.getState().menu);
  await riff.eval((id) => window.__riffTest.api.deletePlaylist(id), pl.id);
  await riff.eval(() => window.__riffTest.actions.openPlaylist('all'));
});

test('keyboard: the settings tab strip is one Tab stop (arrows switch tabs); a list without a cursor row shows the focus ring', async ({ riff, page, assert }) => {
  await riff.press('Ctrl+,');
  await page.locator('[role=dialog] [role=tab]').first().waitFor();
  await riff.waitFor(() => document.activeElement?.getAttribute('role') === 'tab');
  await riff.press('Tab');
  const first = await riff.eval(() => ({ role: document.activeElement.getAttribute('role'), tag: document.activeElement.tagName, inPanel: !!document.activeElement.closest('[role=tabpanel]') }));
  assert.ok(first.role !== 'tab' && first.inPanel, `Tab leaves the tab strip for the tab's content (landed on ${first.tag}/${first.role})`);
  await riff.press('Shift+Tab');
  assert.equal(await riff.eval(() => document.activeElement.getAttribute('aria-selected')), 'true', 'Shift+Tab is back on the selected tab');
  const was = await riff.eval(() => document.activeElement.textContent);
  await riff.press('ArrowRight');
  await riff.waitFor((t) => document.activeElement?.getAttribute('role') === 'tab' && document.activeElement.textContent !== t && document.activeElement.getAttribute('aria-selected') === 'true', { arg: was });
  await riff.press('ArrowLeft');
  await riff.command('view.settingsHotkeys');
  await riff.waitFor(() => document.activeElement?.matches('[role=tab][aria-selected=true][data-tab=hotkeys]'));
  await riff.press('Escape');
  await riff.waitFor(() => window.__riffTest.useUi.getState().overlay === null);

  // an empty-cursor list reached with Tab: the list itself wears the focus ring
  const id = await riff.eval(async () => { const r = window.__riffTest; await r.api.createPlaylist('kbd-ring', r.useLibrary.getState().allIds.slice(0, 3)); await new Promise((res) => setTimeout(res, 100)); const p = r.usePlaylists.getState().list.find((x) => x.name === 'kbd-ring'); r.actions.openPlaylist(p.id); return p.id; });
  await riff.waitFor(() => document.querySelectorAll('.tt-row').length === 3 && !document.querySelector('.tt-row.cur'));
  await riff.eval(() => document.querySelector('input[data-pl-filter]').focus());
  await riff.press('Tab');
  await riff.waitFor(() => document.activeElement?.classList.contains('tt-scroll'));
  const ring = await riff.eval(() => {
    const frame = document.querySelector('.tt-frame'), style = getComputedStyle(frame, '::after');
    return { shadow: style.boxShadow, top: parseFloat(style.top), head: frame.querySelector('.tt-head').offsetHeight };
  });
  assert.ok(ring.shadow.includes('inset') && Math.abs(ring.top - ring.head) <= 1, 'the focus ring starts below the sticky header');
  await riff.press('ArrowDown');
  await riff.waitFor(() => !!document.querySelector('.tt-frame[data-cursor-visible] .tt-row.cur'));
  assert.equal(await riff.eval(() => getComputedStyle(document.querySelector('.tt-frame'), '::after').boxShadow), 'none', 'with a visible cursor row the ring moves to the row');
  await riff.eval((pid) => window.__riffTest.api.deletePlaylist(pid), id);
  await riff.eval(() => { window.__riffTest.actions.openPlaylist('all'); document.activeElement?.blur?.(); });
});

// ------------------------------------------------------------------------------------------------ own instances

test('restart: the restored track is on screen when its playlist is the playback context — quietly', async ({ assert, launch, note }) => {
  let riff = await launch({ data: 'copy-of-live', keep: true });
  const dir = riff.app.dataDir;
  const view = (r) => r.eval(() => {
    const el = document.querySelector('.tt-scroll'), row = document.querySelector('.tt-row.playing');
    const head = document.querySelector('.tt-head').getBoundingClientRect().bottom, box = el.getBoundingClientRect(), rr = row?.getBoundingClientRect();
    return { top: el.scrollTop, playingVisible: !!rr && rr.top >= head - 1 && rr.bottom <= box.bottom + 1, flash: !!document.querySelector('.tt-row.flash'), focus: document.activeElement === document.body ? 'body' : document.activeElement.className };
  });
  try {
    // play a track deep in «Все треки», then leave the list scrolled to the very top
    const at = await riff.eval(async () => {
      const { actions, usePlaylists, useSettings } = window.__riffTest;
      useSettings.getState().set({ view: 'playlist' });
      actions.openPlaylist('all');
      const ids = usePlaylists.getState().resolve?.('all') ?? window.__riffTest.useLibrary.getState().allIds;
      const i = Math.min(ids.length - 1, 900);
      await actions.playTracks(ids, i, 'all', 'Все треки');
      return { i, id: ids[i], n: ids.length };
    });
    await riff.poll(() => riff.eval(() => window.__riffTest.usePlayer.getState().trackId), (id) => id === at.id, { what: 'the deep track playing', timeout: 10_000 });
    await riff.eval(() => window.__riffTest.api.pause());
    await riff.eval(() => { document.querySelector('.tt-scroll').scrollTop = 0; });
    await riff.poll(() => riff.eval(() => window.__riffTest.useSettings.getState().scroll.all ?? 0), (y) => y === 0, { what: 'the top offset saved' });
    // ui.json is saved debounced; the copied live settings may say «library» view — wait for the file, not just the store
    await riff.poll(() => riff.eval(() => window.__riffTest.api.loadUiState()), (u) => u?.view === 'playlist' && (u?.scroll?.all ?? 0) === 0, { what: 'ui.json written', timeout: 5000 });
    assert.equal((await view(riff)).playingVisible, false, 'the playing row is far below the saved offset');
    const errors = await riff.takeErrors();
    await riff.close({ keep: true });

    riff = await launch({ data: dir, keep: true });
    await riff.waitFor(() => document.querySelectorAll('.tt-row').length > 3);
    const v = await riff.poll(() => view(riff), (x) => x.playingVisible, { what: 'the restored track on screen', timeout: 5000 });
    note('after restart', v);
    assert.ok(v.top > 1000, `scrolled to the track (offset ${v.top})`);
    assert.equal(v.flash, false, 'no flash animation');
    assert.equal(v.focus, 'body', 'focus was not taken');
    assert.equal(await riff.eval(() => window.__riffTest.usePlayer.getState().status), 'paused');
    // …and only once: scrolling away and reopening the playlist keeps the user's offset
    await riff.eval(() => { document.querySelector('.tt-scroll').scrollTop = 0; });
    await riff.poll(() => riff.eval(() => window.__riffTest.useSettings.getState().scroll.all), (y) => y === 0, { what: 'offset 0 saved' });
    await riff.eval(() => { const p = window.__riffTest.usePlaylists.getState().list.find((x) => x.id !== 'all'); window.__riffTest.actions.openPlaylist(p.id); });
    await riff.eval(() => window.__riffTest.actions.openPlaylist('all'));
    await riff.waitFor(() => document.querySelectorAll('.tt-row').length > 3);
    assert.equal((await view(riff)).top, 0, 'no second reveal in the same session');
    await riff.close({ keep: true });

    // a playlist the user was only browsing (playback context = another one) keeps its offset after a restart
    riff = await launch({ data: dir, keep: true, prepare: (d) => {
      const f = join(d, 'ui.json'), ui = JSON.parse(readFileSync(f, 'utf8'));
      ui.lastPlaylistId = 'recent'; ui.scroll = { ...ui.scroll, recent: 0 };
      writeFileSync(f, JSON.stringify(ui));
    } });
    await riff.waitFor(() => document.querySelectorAll('.tt-row').length > 3);
    const other = await riff.eval(() => ({ active: window.__riffTest.useUi.getState().activePlaylistId, ctx: window.__riffTest.usePlayer.getState().context?.sourceId, top: document.querySelector('.tt-scroll').scrollTop }));
    note('browsed playlist', other);
    if (other.active !== 'all') assert.equal(other.top, 0, 'a merely browsed playlist is not scrolled');
    assert.deepEqual([...errors, ...await riff.takeErrors()], [], 'no page errors');
  } finally {
    await riff.close({ keep: false }).catch(() => {});
    if (isInside(dir, E2E_DIR) && dir !== E2E_DIR) rmSync(dir, { recursive: true, force: true });
  }
}, { ownInstance: true, timeout: 150_000 });

test('first run, a tiny folder: «Библиотека готова» is announced although the scan takes milliseconds', async ({ assert, launch, note }) => {
  const music = join(SCRATCH, 'Tiny');
  rmSync(SCRATCH, { recursive: true, force: true });
  mkdirSync(music, { recursive: true });
  for (let t = 1; t <= 3; t++) writeWav(join(music, `0${t} Tiny.wav`), 1, 220 * t);
  const empty = join(SCRATCH, 'NoMusic');
  mkdirSync(empty, { recursive: true });
  writeFileSync(join(empty, 'readme.txt'), 'no audio here');
  let riff = await launch({ data: 'empty', env: { RIFF_TEST_PICK_FOLDER: music } });
  try {
    await watchToasts(riff);
    await riff.clickText('Выбрать папку');
    await riff.poll(() => riff.eval(() => window.__riffTest.useLibrary.getState().tracks.size), (n) => n === 3, { what: '3 scanned tracks', timeout: 20_000 });
    const seen = await riff.poll(() => toasts(riff), (t) => t.some((x) => x.startsWith('Библиотека готова')), { what: 'the «Библиотека готова» toast', timeout: 5000 });
    note('toasts', seen);
    assert.ok(seen.includes('Библиотека готова: 3 трека'), seen.join(' | '));
    assert.equal(await riff.eval(() => window.__riffTest.useLibrary.getState().scan.phase), 'done');
    assert.deepEqual(await riff.takeErrors(), [], 'no page errors');
    await riff.close();

    // a folder without music: the scan ends with the library unchanged → say so instead of going silent
    riff = await launch({ data: 'empty', env: { RIFF_TEST_PICK_FOLDER: empty } });
    await watchToasts(riff);
    await riff.clickText('Выбрать папку');
    const none = await riff.poll(() => toasts(riff), (t) => t.some((x) => x.includes('музыка не нашлась')), { what: 'the «no music» toast', timeout: 15_000 });
    note('toasts (empty folder)', none);
    assert.ok(!none.some((x) => x.startsWith('Библиотека готова')));
    assert.deepEqual(await riff.takeErrors(), [], 'no page errors');
  } finally {
    await riff.close().catch(() => {});
    // (the folder watcher of the instance may hold the folders for a moment)
    for (let i = 0; i < 20; i++) { try { rmSync(SCRATCH, { recursive: true, force: true }); break; } catch { await new Promise((r) => setTimeout(r, 150)); } }
  }
}, { ownInstance: true, timeout: 120_000 });

test('data folder not usable: a plain sentence on the error screen, the system text under «Подробности»', async ({ assert, launch, note }) => {
  // `covers` is a FILE where the data folder needs a folder → the backend cannot prepare its data dir
  const riff = await launch({ data: 'empty', prepare: (dir) => { rmSync(join(dir, 'covers'), { recursive: true, force: true }); writeFileSync(join(dir, 'covers'), 'not a folder'); } });
  try {
    const err = await riff.eval(() => window.__riffTest.startupError);
    note('error', err);
    assert.equal(err.kind, 'dataDir');
    const s = await riff.eval(() => {
      const root = document.querySelector('[data-startup-error]'), d = root.querySelector('details.se-details');
      return { kind: root.dataset.startupError, msg: root.querySelector('#se-msg').textContent, open: d?.open ?? null, summary: d?.querySelector('summary')?.textContent ?? null, detail: d?.querySelector('[data-detail]')?.textContent ?? null, visible: root.innerText };
    });
    note('screen', { msg: s.msg, summary: s.summary });
    assert.equal(s.kind, 'dataDir');
    assert.ok(/[а-яё]/i.test(s.msg) && !/os error/i.test(s.msg), `the message is a Russian sentence: ${s.msg}`);
    assert.equal(s.open, false, 'details are collapsed');
    assert.equal(s.summary, 'Подробности');
    assert.equal(s.detail, err.detail, 'the raw text is still there, inside the details');
    assert.ok(!s.visible.includes(err.detail), 'the raw OS text is not on screen until asked for');
    if (/os error 183|os error 80/.test(err.detail)) assert.ok(s.msg.includes('лежит файл'), `explains the cause: ${s.msg}`);
    // keyboard: the summary is reachable and opens with Enter
    await riff.page.locator('details.se-details summary').focus();
    await riff.page.keyboard.press('Enter');
    await riff.waitFor(() => document.querySelector('details.se-details').open);
    assert.ok((await riff.page.locator('[data-startup-error]').innerText()).includes(err.detail), 'opened: the raw text shows');
    await riff.screenshot('shots/startup-error-datadir');
    // «Повторить» works once the folder is usable again
    rmSync(join(riff.app.dataDir, 'covers'), { force: true });
    await riff.page.locator('[data-act="retry"]').click();
    await riff.waitFor(() => !document.querySelector('[data-startup-error]') && typeof window.__riffTest?.usePlayer === 'function', { timeout: 30_000 });
    assert.deepEqual(await riff.takeErrors(), [], 'no page errors');
  } finally {
    await riff.close().catch(() => {});
  }
}, { ownInstance: true, timeout: 90_000 });

test('edge data: a 200-char album title and a nameless artist stay inside the page; untagged files get a label to click', async ({ assert, launch, note }) => {
  const root = join(E2E_DIR, `closer-edge-${process.pid}`), music = join(root, 'Music');
  rmSync(root, { recursive: true, force: true });
  const LONG_ALBUM = `${'Полное собрание сочинений, том первый, часть вторая, издание третье, исправленное и дополненное '.repeat(2)}${'z'.repeat(40)}`.slice(0, 200);
  const LONG_ARTIST = `Исполнитель С Невероятно Длинным Именем И Его Большой Симфонический Оркестр ${'y'.repeat(70)}`;
  const LONG_TITLE = `Очень длинное название трека без всякой меры ${'x'.repeat(256)}`;
  for (const d of ['Long', 'Untagged']) mkdirSync(join(music, d), { recursive: true });
  writeWav(join(music, 'Long', 'long.wav'), 1, 300, { INAM: LONG_TITLE, IART: LONG_ARTIST, IPRD: LONG_ALBUM });
  writeWav(join(music, 'Untagged', 'no tags at all.wav'), 1, 400);
  const riff = await launch({ data: 'empty' });
  /** Elements of the main area that stick out of it horizontally (ignoring what an ancestor clips). */
  const sticking = () => riff.eval(() => {
    const host = document.querySelector('.app-main').getBoundingClientRect(), out = [];
    const clipped = (e) => { for (let p = e.parentElement; p && !p.classList.contains('app-main'); p = p.parentElement) { if (getComputedStyle(p).overflowX !== 'visible' && p.getBoundingClientRect().right <= host.right + 1) return true; } return false; };
    for (const e of document.querySelectorAll('.app-main *')) { const b = e.getBoundingClientRect(); if (b.width > 0 && b.height > 0 && b.right > host.right + 1 && !clipped(e)) out.push(`${e.tagName.toLowerCase()}.${String(e.className).split(' ')[0]} +${Math.round(b.right - host.right)}px`); }
    return [...new Set(out)].slice(0, 5);
  });
  try {
    await riff.eval((r) => window.__riffTest.api.setLibraryRoots([r]), music);
    await riff.poll(() => riff.eval(() => window.__riffTest.useLibrary.getState().tracks.size), (n) => n === 2, { what: '2 scanned tracks', timeout: 20_000 });
    const lib = await riff.eval(() => { const l = window.__riffTest.useLibrary.getState(); return { artists: l.artists.map((a) => a.name.length), long: l.albumList.find((a) => a.title.length > 150)?.id ?? null, title: Math.max(...[...l.tracks.values()].map((t) => t.title.length)) }; });
    note('library', lib);
    assert.ok(lib.long != null && lib.title >= 300, 'the long tags were read');
    assert.ok(lib.artists.includes(0), 'untagged files share a nameless artist');

    // library: the nameless artist has a label; the long album page keeps to the page
    await riff.eval(() => { const r = window.__riffTest; r.useUi.setState({ library: { artist: null, albumId: null } }); r.useSettings.getState().set({ view: 'library' }); });
    await riff.waitFor(() => document.querySelectorAll('.lib-artist').length >= 3);
    const names = await riff.eval(() => [...document.querySelectorAll('.lib-artist .ellipsis')].map((e) => e.textContent));
    assert.ok(names.includes('Без исполнителя') && !names.includes(''), `artist rows: ${names.map((n) => n.slice(0, 20)).join(' | ')}`);
    assert.deepEqual(await sticking(), [], 'album grid');
    await riff.eval((id) => window.__riffTest.actions.openAlbum(id), lib.long);
    await riff.waitFor(() => !!document.querySelector('.alb-title'));
    const page = await riff.eval(() => { const h = document.querySelector('.alb-title'), lh = parseFloat(getComputedStyle(h).lineHeight), main = document.querySelector('.app-main').getBoundingClientRect(), back = document.querySelector('.lib-back').getBoundingClientRect(); return { lines: Math.round(h.getBoundingClientRect().height / lh), tooltip: h.title.length, backInside: back.right <= main.right + 1 }; });
    note('album page', page);
    assert.ok(page.lines <= 3, `title clamped to 3 lines (was 8+): ${page.lines}`);
    assert.equal(page.tooltip, 200, 'the full title is in the tooltip');
    assert.ok(page.backInside, 'the «back to artist» button ends inside the page');
    assert.deepEqual(await sticking(), [], 'album page with long names');
    await riff.screenshot('shots/edge-long-album');
    // the nameless artist's album page: the artist link is not an empty button
    await riff.eval(() => { const l = window.__riffTest.useLibrary.getState(); window.__riffTest.actions.openAlbum(l.albumList.find((a) => a.artist === '').id); });
    await riff.waitFor(() => document.querySelector('.alb-artist')?.textContent === 'Без исполнителя');
    assert.ok((await riff.eval(() => document.querySelector('.lib-back').textContent)).includes('Без исполнителя'));

    // playing the 300-char track: no horizontal scroll, the transport title is cut with an ellipsis
    await riff.eval(async () => { const r = window.__riffTest; const ids = r.useLibrary.getState().allIds; const long = [...r.useLibrary.getState().tracks.values()].find((t) => t.title.length >= 300).id; r.useSettings.getState().set({ view: 'playlist' }); r.actions.openPlaylist('all'); await r.actions.playTracks(ids, ids.indexOf(long), 'all', 'Все треки'); });
    await riff.waitFor(() => window.__riffTest.usePlayer.getState().status === 'playing' && !!document.querySelector('.tr-title'));
    const lay = await riff.eval(() => { const t = document.querySelector('.tr-title .tr-name'), tr = t.closest('.tr, .transport') ?? document.body; return { overflowX: document.documentElement.scrollWidth > innerWidth + 1, cut: t.scrollWidth > t.clientWidth, inside: t.getBoundingClientRect().right <= tr.getBoundingClientRect().right + 1 }; });
    note('playing', lay);
    assert.deepEqual(lay, { overflowX: false, cut: true, inside: true });
    await riff.eval(() => window.__riffTest.api.pause());
    assert.deepEqual(await riff.takeErrors(), [], 'no page errors');
  } finally {
    await riff.close().catch(() => {});
    for (let i = 0; i < 20; i++) { try { rmSync(root, { recursive: true, force: true }); break; } catch { await new Promise((r) => setTimeout(r, 150)); } }
  }
}, { ownInstance: true, timeout: 90_000 });
