// Ctrl+K palette: find a track, jump to it; run a command from it.
import { test } from '../lib/test.mjs';

test('Ctrl+K finds a track and jumps to it', async ({ riff, page, assert, note }) => {
  // a track with a distinctive latin title that exists exactly once in the library
  const target = await riff.eval(() => {
    const tracks = [...window.__riffTest.useLibrary.getState().tracks.values()];
    const count = new Map();
    for (const t of tracks) count.set(t.title.toLowerCase(), (count.get(t.title.toLowerCase()) ?? 0) + 1);
    const t = tracks.find((x) => /^[A-Za-z]+( [A-Za-z]+){1,2}$/.test(x.title) && x.title.length >= 12 && count.get(x.title.toLowerCase()) === 1 && !x.missing);
    return t ? { id: t.id, title: t.title, artist: t.artist } : null;
  });
  assert.ok(target, 'found a uniquely titled track to search for');
  note('searching for', `${target.title} — ${target.artist}`);

  await riff.press('Ctrl+K');
  await riff.waitFor(() => window.__riffTest.useUi.getState().overlay === 'palette');
  await page.locator('.pal-input').waitFor();
  assert.equal(await riff.eval(() => document.activeElement?.className), 'pal-input', 'the palette input has focus');
  await riff.type(target.title.toLowerCase());
  await riff.waitFor((title) => document.querySelector('.pal-row .pal-primary')?.textContent === title, { arg: target.title });
  assert.equal((await page.locator('.pal-row .pal-primary').first().locator('mark').allTextContents()).join(''),
    target.title.replace(/ /g, ''), 'every query letter is highlighted with its original case');
  assert.equal(await riff.eval(() => document.querySelector('.pal-group')?.textContent), 'Треки', 'the Tracks group comes first');
  await riff.screenshot('shots/palette');

  await riff.press('Enter');
  await riff.waitFor(() => window.__riffTest.useUi.getState().overlay === null);
  assert.equal(await riff.eval(() => window.__riffTest.useUi.getState().reveal?.trackId), target.id, 'reveal points at the track');
  assert.equal(await riff.eval(() => window.__riffTest.useSettings.getState().view), 'playlist');
  // the row is scrolled into view and selected
  await riff.waitFor((title) => [...document.querySelectorAll('.tt-row.sel .c-title, .tt-row.playing .c-title')].some((e) => e.textContent.trim() === title), { arg: target.title });
  const visible = await riff.eval((title) => {
    const row = [...document.querySelectorAll('.tt-row')].find((r) => r.querySelector('.c-title')?.textContent.trim() === title);
    const sc = document.querySelector('.tt-scroll').getBoundingClientRect(), r = row.getBoundingClientRect();
    return r.top >= sc.top && r.bottom <= sc.bottom;
  }, target.title);
  assert.ok(visible, 'the revealed row is inside the visible part of the table');
});

test('Ctrl+K runs a command; Escape closes the palette', async ({ riff, page, assert }) => {
  await riff.press('Ctrl+K');
  await page.locator('.pal-input').waitFor();
  await riff.type('шпаргалка');
  await riff.waitFor(() => [...document.querySelectorAll('.pal-row .pal-primary')].some((e) => e.textContent === 'Шпаргалка горячих клавиш'));
  await page.locator('.pal-row', { hasText: 'Шпаргалка горячих клавиш' }).first().click();
  await riff.waitFor(() => window.__riffTest.useUi.getState().overlay === 'hotkeys');
  await page.locator('.hk').waitFor();
  await riff.press('Escape');
  await riff.waitFor(() => window.__riffTest.useUi.getState().overlay === null);

  await riff.press('Ctrl+K');
  await riff.waitFor(() => window.__riffTest.useUi.getState().overlay === 'palette');
  await riff.press('Escape');
  await riff.waitFor(() => window.__riffTest.useUi.getState().overlay === null);
  await riff.waitFor(() => !document.querySelector('.pal'));
});
