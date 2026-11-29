import { test } from '../lib/test.mjs';

// Count whole rows inside the scroll viewport. The virtualizer also mounts rows beyond its edges.
const queueLayout = (riff) => riff.eval(() => {
  const body = document.querySelector('.np-body');
  const viewport = body.getBoundingClientRect();
  const rows = [...body.querySelectorAll('[data-qrow]')].filter((row) => {
    const rect = row.getBoundingClientRect();
    return rect.top >= viewport.top - 0.5 && rect.bottom <= viewport.bottom + 0.5;
  });
  return { rows: rows.length, height: body.clientHeight, cover: document.querySelector('.np-cover')?.offsetWidth ?? 0 };
});

async function selectCover(riff, label) {
  await riff.command('view.layout');
  await riff.page.getByRole('radiogroup', { name: 'Обложка в правой панели', exact: true }).getByRole('radio', { name: label, exact: true }).click();
  await riff.press('Escape');
  await riff.page.locator('.drawer').waitFor({ state: 'hidden' });
}

test('small and hidden covers give the queue more visible rows', async ({ riff, page, assert, note }) => {
  const count = await riff.eval(async () => {
    const { api, useLibrary, useSettings } = window.__riffTest;
    const s = useSettings.getState();
    s.set({ panels: { ...s.panels, right: true, cover: 'big' }, rightTab: 'queue', uiZoom: 1, animations: false });
    await api.pause();
    const ids = useLibrary.getState().allIds.slice(0, 40);
    await api.setQueue(ids);
    return ids.length;
  });
  await riff.waitFor((n) => window.__riffTest.usePlayer.getState().queue.length === n, { arg: count });
  await page.locator('.np-qrow').first().waitFor();
  const big = await riff.poll(() => queueLayout(riff), (layout) => layout.cover > 96 && layout.rows > 0, { what: 'large cover and queue rows' });
  await selectCover(riff, 'Маленькая');
  const small = await riff.poll(() => queueLayout(riff), (layout) => layout.cover === 96 && layout.rows > big.rows, { what: '96 px cover and additional queue rows' });
  await selectCover(riff, 'Нет');
  const off = await riff.poll(() => queueLayout(riff), (layout) => layout.cover === 0 && layout.rows > big.rows, { what: 'queue rows with the cover hidden' });
  assert.ok(off.height >= small.height && off.rows >= small.rows, 'hiding the cover keeps at least as much room as the small cover');
  note('whole queue rows', `large ${big.rows}, small ${small.rows}, hidden ${off.rows}`);
});

test('queue header totals all entries and shuffle preserves them, including repeats', async ({ riff, page, assert }) => {
  const { ids, minutes } = await riff.eval(async () => {
    const { api, useLibrary, useSettings } = window.__riffTest;
    const s = useSettings.getState();
    s.set({ panels: { ...s.panels, right: true }, rightTab: 'queue' });
    const tracks = [...useLibrary.getState().tracks.values()].filter((t) => t.duration > 0).slice(0, 7);
    tracks.push(tracks[0]);
    const ids = tracks.map((t) => t.id);
    await api.pause();
    await api.setQueue(ids);
    return { ids, minutes: Math.round(tracks.reduce((sum, t) => sum + t.duration, 0) / 60) };
  });
  const duration = minutes < 60 ? `${minutes} мин` : `${Math.floor(minutes / 60)} ч ${minutes % 60} мин`;
  const header = page.getByRole('tab', { name: `Очередь · ${ids.length} · ${duration}`, exact: true });
  await header.waitFor();
  await page.getByRole('button', { name: 'Перемешать очередь', exact: true }).click();
  const shuffled = await riff.poll(() => riff.eval(async () => (await window.__riffTest.api.getPlayerState()).queue),
    (queue) => queue.length === ids.length && queue.some((id, i) => id !== ids[i]), { what: 'shuffled backend queue' });
  assert.deepEqual(shuffled.toSorted((a, b) => a - b), ids.toSorted((a, b) => a - b));
  await riff.waitFor((ids) => {
    const rows = document.querySelectorAll('[data-qrow]');
    return rows.length > 0 && [...rows].every((row) => row.dataset.qkey.split('#')[0] === String(ids[Number(row.dataset.qi)]));
  }, { arg: shuffled });
  await header.waitFor();
});

const waitSize = (riff, width, height) => riff.poll(() => riff.windowSize(),
  (size) => size.width === width && size.height === height, { what: `window ${width}×${height}` });

test('mini opens as a 420×88 strip and resizes when the variant changes', async ({ riff, page, assert }) => {
  const full = await riff.windowSize();
  await riff.command('view.layout');
  const advanced = page.locator('.drawer .set-adv-head');
  if (await advanced.getAttribute('aria-expanded') === 'false') await advanced.click();
  await page.getByRole('radiogroup', { name: 'Мини-плеер', exact: true }).getByRole('radio', { name: 'Полоса', exact: true }).click();
  await riff.press('Escape');
  await riff.command('view.mini');
  await page.locator('.mini-strip').waitFor();
  await waitSize(riff, 420, 88);

  await riff.press('Ctrl+K');
  await page.locator('.pal-input').fill('Мини-плеер: карточка');
  await page.getByRole('option', { name: /Мини-плеер: карточка/ }).click();
  await waitSize(riff, 400, 330);
  assert.equal(await page.locator('.toasts').count(), 0, 'the mini card keeps its controls clear');
  await riff.command('view.miniVariant.strip');
  await waitSize(riff, 420, 88);
  assert.equal(await page.locator('.toasts').count(), 0, 'the strip keeps its controls clear');
  await page.locator('.mini-expand').click();
  await waitSize(riff, full.width, full.height);
});
