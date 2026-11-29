// Round-3 product QA regressions (real data): things that looked fine in the browser mock and broke in the real app.
import { test } from '../lib/test.mjs';

/** Run `fn` with the page laid out at width × height (CSS px), then restore the real viewport. */
async function atSize(riff, width, height, fn) {
  const cdp = await riff.page.context().newCDPSession(riff.page);
  await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 0, mobile: false });
  try {
    await riff.waitFor(([w, h]) => window.innerWidth === w && window.innerHeight === h, { arg: [width, height] });
    return await fn();
  } finally {
    await cdp.send('Emulation.clearDeviceMetricsOverride');
    await cdp.detach().catch(() => {});
  }
}
const palette = (riff) => riff.eval(() => ({
  groups: [...document.querySelectorAll('.pal-group')].map((g) => g.textContent),
  rows: [...document.querySelectorAll('.pal-list .pal-row .pal-primary')].map((r) => r.textContent),
  empty: !!document.querySelector('.pal-empty'),
}));

test('palette: a command typed by its first letters is the first row; scattered letters match nothing', async ({ riff, page, assert, note }) => {
  await riff.press('Ctrl+K');
  await page.locator('.pal-input').waitFor();
  // «экв» is the start of «Эквалайзер и Авто-EQ»; its layout twin ("'rd") used to put tracks like «… Rd.» above it
  await riff.type('экв');
  await riff.waitFor(() => [...document.querySelectorAll('.pal-row .pal-primary')].some((e) => e.textContent.startsWith('Эквалайзер')));
  const eq = await palette(riff);
  note('«экв»', eq.rows.slice(0, 3));
  assert.equal(eq.groups[0], 'Команды', 'the command group comes first');
  assert.ok(eq.rows[0].startsWith('Эквалайзер'), `first row: ${eq.rows[0]}`);
  await riff.press('Enter');
  await riff.waitFor(() => window.__riffTest.useUi.getState().overlay === 'eq');
  await riff.press('Escape');
  await riff.waitFor(() => window.__riffTest.useUi.getState().overlay === null);

  // «кино» is not in this library: it must not "find" «КоррекцИя НаушникОв» (letters scattered over a title)
  const hasKino = await riff.eval(() => [...window.__riffTest.useLibrary.getState().tracks.values()].some((t) => /кино/i.test(`${t.title} ${t.artist} ${t.album}`)));
  await riff.press('Ctrl+K');
  await page.locator('.pal-input').waitFor();
  await riff.type('кино');
  await riff.waitFor(() => document.querySelector('.pal-input')?.value === 'кино' && (!!document.querySelector('.pal-empty') || document.querySelectorAll('.pal-row').length > 0));
  const kino = await palette(riff);
  note('«кино»', kino.rows.slice(0, 4));
  assert.ok(!kino.rows.some((r) => /Коррекция наушников|Стиль:/.test(r)), `no scattered-letter command hits: ${kino.rows.join(' · ')}`);
  if (!hasKino) assert.ok(kino.empty, 'nothing in the library matches → «Ничего не найдено»');
  await riff.press('Escape');
  await riff.waitFor(() => window.__riffTest.useUi.getState().overlay === null);
});

test('wide side panels (400 + 460 px) in a 1100 px window: the track table keeps 460 px, the title stays readable', async ({ riff, page, assert, note }) => {
  await riff.eval(() => { const t = window.__riffTest; t.useSettings.getState().set({ sidebarWidth: 400, rightWidth: 460, panels: { sidebar: true, right: true, cover: 'big', viz: true } }); t.actions.openPlaylist('all'); });
  await atSize(riff, 1100, 700, async () => {
    await riff.waitFor(() => document.querySelectorAll('.tt-row').length > 3);
    // the table drops «Альбом» / «Год» a moment later (ResizeObserver on the main area): measure the settled layout
    await riff.waitFor(() => document.querySelector('.app-main').offsetWidth <= 470 && !document.querySelector('.tt-row .c-year') && !document.querySelector('.tt-row .c-album'));
    const w = await riff.eval(() => ({
      side: document.querySelector('.app-sidebar').offsetWidth, main: document.querySelector('.app-main').offsetWidth, right: document.querySelector('.app-right').offsetWidth,
      title: Math.max(...[...document.querySelectorAll('.tt-row .c-title')].map((e) => e.offsetWidth)),
      overflowX: document.documentElement.scrollWidth > window.innerWidth,
    }));
    note('1100×700', w);
    assert.ok(w.main >= 460, `main area ${w.main} px`);
    assert.ok(w.side >= 190 && w.right >= 280, 'the panels keep their minimum widths');
    assert.ok(w.title >= 90, `title column ${w.title} px (was 14 px: «F…»)`);
    assert.equal(w.overflowX, false, 'no horizontal overflow');
    await riff.screenshot('shots/size-1100x700-wide-panels');

    // dragging the splitter starts from the width on screen and follows the pointer 1:1
    const sp = await page.locator('.splitter').first().boundingBox();
    await page.mouse.move(sp.x, 400); await page.mouse.down(); await page.mouse.move(sp.x - 30, 400, { steps: 5 }); await page.mouse.up();
    const after = await riff.poll(() => riff.eval(() => ({ side: document.querySelector('.app-sidebar').offsetWidth, right: document.querySelector('.app-right').offsetWidth, saved: window.__riffTest.useSettings.getState().sidebarWidth })),
      (a) => a.saved === a.side, { what: 'saved width = visible width after the drag' });
    assert.ok(Math.abs(after.side - (w.side - 30)) <= 2, `sidebar followed the pointer: ${w.side} → ${after.side}`);
    assert.ok(Math.abs(after.right - w.right) <= 1, `the other panel did not move: ${w.right} → ${after.right}`);
  });
  await riff.eval(() => window.__riffTest.useSettings.getState().set({ sidebarWidth: 236, rightWidth: 320 }));
});

test('album Auto-EQ panel words its reasons in «дБ»; the EQ modal labels bands «1 кГц»', async ({ riff, page, assert, note }) => {
  const album = await riff.eval(async () => {
    const t = window.__riffTest;
    for (const a of t.useLibrary.getState().albumList) {
      const info = await t.api.getAlbumAutoEq(a.id).catch(() => null);
      if (info?.reasons?.some((r) => /dB/.test(r))) return { id: a.id, title: a.title, reasons: info.reasons };
    }
    return null;
  });
  if (album) {
    note('album', `${album.title}: ${album.reasons.join(', ')}`);
    await riff.eval((id) => { const t = window.__riffTest; t.useUi.setState({ overlay: 'albumEq', albumEqId: id, menu: null }); }, album.id);
    await page.locator('.aeq-reasons .badge').first().waitFor();
    const badges = await riff.eval(() => [...document.querySelectorAll('.aeq-reasons .badge')].map((b) => b.textContent));
    assert.ok(badges.length > 0 && badges.every((b) => !/dB/.test(b)) && badges.some((b) => /\d дБ\)/.test(b)), `badges: ${badges.join(' · ')}`);
    await riff.press('Escape');
    await riff.waitFor(() => window.__riffTest.useUi.getState().overlay === null);
  } else note('album', 'no analysed album with a correction in this copy — badge check skipped');

  await riff.command('view.eq');
  await page.locator('.eq-freq').first().waitFor();
  const freqs = await riff.eval(() => [...document.querySelectorAll('.eq-row .eq-freq')].map((e) => e.innerText.trim()).filter((s) => /Гц/.test(s)));
  note('bands', freqs);
  assert.ok(freqs.includes('31 Гц') && freqs.includes('1 кГц') && freqs.includes('16 кГц'), `band labels: ${freqs.join(' · ')}`);
  assert.ok(!freqs.some((f) => /\dkГц|\dk /.test(f)), 'no «1kГц»');
  await riff.press('Escape');
  await riff.waitFor(() => window.__riffTest.useUi.getState().overlay === null);
});

test('multi-disc album page: «Диск N» dividers, rows still map to the right tracks', async ({ riff, page, assert, note }) => {
  const album = await riff.eval(() => {
    const l = window.__riffTest.useLibrary.getState();
    for (const a of l.albumList) {
      const discs = a.trackIds.map((id) => l.tracks.get(id)?.discNo || 1);
      const first2 = discs.findIndex((d) => d !== discs[0]);
      if (first2 > 0 && a.trackIds.length <= 60 && !a.trackIds.some((id) => l.tracks.get(id)?.missing)) return { id: a.id, title: a.title, n: a.trackIds.length, discs: new Set(discs).size, first2, id2: a.trackIds[first2] };
    }
    return null;
  });
  if (!album) { note('album', 'no multi-disc album in this copy — skipped'); return; }
  note('album', `${album.title}: ${album.discs} discs, ${album.n} tracks`);
  await riff.eval((id) => window.__riffTest.actions.openAlbum(id), album.id);
  await riff.waitFor((n) => document.querySelectorAll('.al-row').length === n, { arg: album.n });
  const labels = await riff.eval(() => [...document.querySelectorAll('.alb-disc')].map((d) => d.textContent));
  assert.equal(labels.length, album.discs, `dividers: ${labels.join(', ')}`);
  assert.equal(labels[0], 'Диск 1');
  // the first row of disc 2 plays the right track (dividers must not shift the row index)
  await page.locator(`.al-row[data-i="${album.first2}"] .c-title`).dblclick();
  await riff.waitFor((id) => window.__riffTest.usePlayer.getState().trackId === id, { arg: album.id2, timeout: 10_000 });
  await riff.screenshot('shots/album-discs');
  await riff.eval(() => window.__riffTest.api.pause());
  await riff.eval(() => { const t = window.__riffTest; t.useUi.setState({ library: { artist: null, albumId: null } }); t.actions.openPlaylist('all'); });
});

test('«Что нового»: every item opens something real; Esc puts the card away', async ({ riff, page, assert, note }) => {
  await riff.command('app.whatsNew');
  await page.locator('.wn').waitFor();
  const items = await riff.eval(() => [...document.querySelectorAll('.wn-item')].map((li) => ({ title: li.querySelector('.wn-item-t').textContent, open: !!li.querySelector('.wn-open') })));
  note('items', items.length);
  // (the card shows the newest release only: 0.3.0 has 5 items — the count is not the point, the links are)
  assert.ok(items.length >= 3, `${items.length} items`);
  assert.ok(items.every((i) => i.open), `items without a working «Открыть»: ${items.filter((i) => !i.open).map((i) => i.title).join(', ') || '—'}`);
  assert.ok(items.every((i) => i.title.trim().length > 0 && !/^whatsnew\./.test(i.title)), `every item has a translated title: ${items.map((i) => i.title).join(' | ')}`);
  await riff.press('Escape');
  await page.locator('.wn').waitFor({ state: 'detached' });
  assert.equal(await riff.eval(() => window.__riffTest.useSettings.getState().lastSeenVersion !== null), true, 'the release is remembered as seen');
});

test('state toasts replace each other (A/B twice → one toast); radio never suggests unreadable files', async ({ riff, assert, note }) => {
  await riff.eval(() => window.__riffTest.useHeadphones.getState().load());
  const hasProfile = await riff.eval(() => !!window.__riffTest.useHeadphones.getState().s?.profile);
  if (hasProfile) {
    await riff.eval(() => window.__riffTest.useHeadphones.getState().setEnabled(true));
    await riff.waitFor(() => window.__riffTest.useHeadphones.getState().s.enabled === true);
    await riff.eval(() => window.__riffTest.useUi.setState({ toasts: [] }));
    await riff.press('Ctrl+B');
    await riff.waitFor(() => window.__riffTest.useHeadphones.getState().bypass === true);
    await riff.press('Ctrl+B');
    await riff.waitFor(() => window.__riffTest.useHeadphones.getState().bypass === false);
    // the A/B toast comes once the backend has confirmed the switch
    const abToasts = () => riff.eval(() => window.__riffTest.useUi.getState().toasts.map((t) => t.text).filter((t) => t.startsWith('A/B:')));
    await riff.poll(abToasts, (l) => l.length > 0, { what: 'an A/B toast' });
    await riff.eval(() => new Promise((r) => setTimeout(r, 150)));
    const toasts = await riff.eval(() => window.__riffTest.useUi.getState().toasts.map((t) => t.text));
    note('toasts', toasts);
    assert.equal(toasts.filter((t) => t.startsWith('A/B:')).length, 1, `one A/B toast: ${toasts.join(' | ')}`);
    await riff.eval(() => window.__riffTest.useHeadphones.getState().setEnabled(false));
  }
  const radio = await riff.eval(async () => {
    const t = window.__riffTest, l = t.useLibrary.getState();
    const seed = [...l.tracks.values()].find((x) => x.duration > 60 && !x.missing);
    const ids = await t.api.similarTracks([seed.id], 200, []);
    return { n: ids.length, zero: ids.filter((id) => !(l.tracks.get(id)?.duration > 0)).length, inLibrary: [...l.tracks.values()].filter((x) => !(x.duration > 0)).length };
  });
  note('radio', radio);
  assert.equal(radio.zero, 0, 'no zero-duration (unreadable) tracks among the suggestions');
});
