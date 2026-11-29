// Small windows (docs/audit/e2e-round1.md #2): at the minimum window size the playlist header collapses to one line
// (title · play · shuffle · filter icon) so the list keeps its rows; the library / album page / stats stay usable.
// The viewport is emulated over CDP (the real window is never resized — it is hidden anyway).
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

/** Whole track rows that fit under the table header, and the playlist header's height. */
const table = (riff) => riff.eval(() => {
  const sc = document.querySelector('.tt-scroll'), head = document.querySelector('.tt-head'), row = document.querySelector('.tt-row');
  const visible = (sel) => { const el = document.querySelector(sel); return !!el && el.getClientRects().length > 0; };
  return {
    rows: (sc.clientHeight - head.offsetHeight) / (row?.offsetHeight ?? 38),
    header: document.querySelector('.pl-head').offsetHeight,
    meta: visible('.pl-meta'), title: visible('.pl-h1'), play: visible('.pl-play'), filter: visible('.pl-filter'),
    overflowX: document.documentElement.scrollWidth > window.innerWidth,
  };
});

test('playlist at 480×420 (the minimum window): one-line header, at least four rows', async ({ riff, assert, note }) => {
  await riff.eval(() => { const t = window.__riffTest; t.useSettings.getState().set({ density: 'medium' }); t.actions.openPlaylist('all'); });
  await riff.waitFor(() => document.querySelectorAll('.tt-row').length > 3);
  // the list at its top (a scrolled list folds the header to one line in any window — 82-lists-round6)
  await riff.eval(() => { document.querySelector('.tt-scroll').scrollTop = 0; });
  await riff.waitFor(() => !document.querySelector('.pl-head').hasAttribute('data-compact'));
  const big = await table(riff);
  assert.ok(big.meta, 'the full header (meta line) is shown in a normal window');

  const min = await atSize(riff, 480, 420, async () => { const t = await table(riff); await riff.screenshot('shots/size-480x420'); return t; });
  note('480×420', `${min.rows.toFixed(1)} rows, header ${min.header} px`);
  assert.ok(min.rows >= 4, `at least four rows are visible (${min.rows.toFixed(1)})`);
  assert.ok(min.header <= 56, `the header is one line (${min.header} px)`);
  assert.ok(min.title && min.play && min.filter, 'title, play button and filter stay reachable');
  assert.equal(min.meta, false, 'the meta line is folded away');
  assert.equal(min.overflowX, false, 'no horizontal overflow');

  const mid = await atSize(riff, 700, 500, async () => { const t = await table(riff); await riff.screenshot('shots/size-700x500'); return t; });
  note('700×500', `${mid.rows.toFixed(1)} rows`);
  assert.ok(mid.rows >= 6, `at least six rows at 700×500 (${mid.rows.toFixed(1)})`);

  // back to normal: the full header returns
  assert.ok((await table(riff)).meta, 'the header expands again in a tall window');
});

test('the folded filter still works at 480×420: Ctrl+F opens it, typing filters', async ({ riff, page, assert }) => {
  await atSize(riff, 480, 420, async () => {
    const before = await riff.eval(() => document.querySelector('.tt-scroll').getAttribute('aria-rowcount'));
    await riff.press('Ctrl+F');
    await riff.waitFor(() => document.activeElement?.matches('input[data-pl-filter]') && document.querySelector('.pl-filter').offsetWidth > 100);
    await page.keyboard.type('zzzzqqqq-no-such-track');
    await riff.waitFor(() => !!document.querySelector('.tt-empty'));
    await riff.press('Escape');
    await riff.waitFor((n) => document.querySelector('.tt-scroll').getAttribute('aria-rowcount') === n, { arg: before });
  });
});

test('library, album page and stats at 480×420 keep their content on screen', async ({ riff, assert, note }) => {
  await atSize(riff, 480, 420, async () => {
    await riff.eval(() => { const t = window.__riffTest; t.useUi.setState({ library: { artist: null, albumId: null } }); t.useSettings.getState().set({ view: 'library' }); });
    await riff.waitFor(() => document.querySelectorAll('.lib-card').length > 0);
    const grid = await riff.eval(() => {
      const card = document.querySelector('.lib-card .lib-card-art').getBoundingClientRect(), tr = document.querySelector('.tr').getBoundingClientRect();
      const title = document.querySelector('.tr-title').getBoundingClientRect(), duration = document.querySelector('.tr-dur').getBoundingClientRect();
      return { cardVisible: Math.min(card.bottom, tr.top) - card.top, pick: !!document.querySelector('.lib-artist-pick'),
        durationBelowTitle: duration.width > 0 && duration.top >= title.bottom && duration.right <= tr.right };
    });
    note('grid', `first cover: ${Math.round(grid.cardVisible)} px visible`);
    assert.ok(grid.cardVisible >= 120, 'the first album cover is (mostly) visible');
    assert.ok(grid.pick, 'the artist picker replaces the hidden artists column');
    assert.ok(grid.durationBelowTitle, 'total duration remains visible and the title has its own line');
    // the picker lists the artists (a menu). Click by coordinates once the view's entrance animation is over:
    // a locator click that starts while the view still slides in is retried by Playwright with a forced
    // scroll-into-view, and that scroll (delivered a frame after the click) closes the freshly opened menu —
    // as any scroll outside a menu does. This made the test fail two runs out of three.
    await riff.waitFor(() => document.querySelector('.main-view').getAnimations({ subtree: true }).every((a) => a.playState !== 'running'));
    const pick = await riff.eval(() => { const r = document.querySelector('.lib-artist-pick').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; });
    await riff.page.mouse.click(pick.x, pick.y);
    await riff.waitFor(() => document.querySelectorAll('.cm [role="menuitem"]').length > 1);
    await riff.press('Escape');

    // album page: at least one track row above the transport
    await riff.eval(() => { const t = window.__riffTest; const a = t.useLibrary.getState().albumList[0]; t.actions.openAlbum(a.id); });
    await riff.waitFor(() => document.querySelectorAll('.al-row').length > 0);
    const rowTop = await riff.eval(() => document.querySelector('.al-row').getBoundingClientRect().bottom <= document.querySelector('.tr').getBoundingClientRect().top);
    assert.ok(rowTop, 'the first album track is visible without scrolling');
    await riff.screenshot('shots/size-480x420-album');

    await riff.command('view.stats');
    await riff.waitFor(() => !!document.querySelector('.st'));
    assert.equal(await riff.eval(() => document.documentElement.scrollWidth > window.innerWidth), false, 'stats: no horizontal overflow');
  });
  await riff.eval(() => { const t = window.__riffTest; t.useUi.setState({ library: { artist: null, albumId: null } }); t.actions.openPlaylist('all'); });
});
