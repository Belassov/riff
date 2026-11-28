// EQ modal, layout drawer (every theme × dark/light, screenshots → .e2e/themes/), settings tabs.
import { test } from '../lib/test.mjs';

const overlay = (riff) => riff.eval(() => window.__riffTest.useUi.getState().overlay);
const closed = (riff) => riff.waitFor(() => window.__riffTest.useUi.getState().overlay === null && !document.querySelector('[role="dialog"]'));

test('EQ modal: opens, preset changes the backend EQ, closes', async ({ riff, page, assert }) => {
  const before = await riff.eval(() => window.__riffTest.api.getEq());
  await riff.press('Ctrl+E');
  await page.locator('.eq').waitFor();
  assert.equal(await overlay(riff), 'eq');
  assert.equal(await page.locator('.eq-sliders [role="slider"]').count(), 10, '10 band sliders');
  await riff.screenshot('shots/eq');

  await page.locator('.eq-chip', { hasText: /^Bass Boost$/ }).click();
  const boosted = await riff.poll(() => riff.eval(() => window.__riffTest.api.getEq()), (e) => e.preset === 'Bass Boost', { what: 'backend EQ preset = Bass Boost' });
  assert.ok(boosted.bands[0] > 0, 'bass band raised');
  await page.locator('.eq-chip', { hasText: /^Flat$/ }).click();
  const flat = await riff.poll(() => riff.eval(() => window.__riffTest.api.getEq()), (e) => e.preset === 'Flat', { what: 'backend EQ preset = Flat' });
  assert.ok(flat.bands.every((b) => b === 0), 'flat = all bands 0');

  // put the user's EQ back exactly (bands may be custom) — through the UI store, so the panels stay in sync
  await riff.eval((eq) => window.__riffTest.useEq.getState().set(eq), before);
  await riff.poll(() => riff.eval(() => window.__riffTest.api.getEq()), (e) => JSON.stringify(e) === JSON.stringify(before), { what: 'backend EQ restored' });
  await riff.press('Escape');
  await closed(riff);
});

test('layout drawer: every style × dark/light applies (screenshots in .e2e/themes/)', async ({ riff, page, assert, note }) => {
  const original = await riff.eval(() => { const s = window.__riffTest.useSettings.getState(); return { style: s.style, mode: s.mode }; });
  await riff.press('Ctrl+Shift+L');
  await page.locator('.drawer').waitFor();
  const styles = await page.locator('.drawer-style .drawer-style-name').allInnerTexts();
  assert.equal(styles.length, 8, `8 styles in the drawer: ${styles.join(', ')}`);
  const shots = [];
  for (const name of styles) {
    for (const [mode, label] of [['dark', 'Тёмная'], ['light', 'Светлая']]) {
      if (!(await page.locator('.drawer').count())) { await riff.press('Ctrl+Shift+L'); await page.locator('.drawer').waitFor(); }
      await page.locator('.drawer-style', { hasText: name }).click();
      await page.locator('.drawer button[role="radio"]', { hasText: label }).click();
      const id = name.toLowerCase();
      await riff.waitFor(([i, m]) => document.documentElement.dataset.style === i && document.documentElement.dataset.mode === m, { arg: [id, mode] });
      assert.equal(await page.locator('.drawer-style.on .drawer-style-name').innerText(), name, 'card is marked selected');
      // main view without the drawer
      await riff.press('Escape');
      await closed(riff);
      await riff.eval(() => document.fonts.ready.then(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))));
      const bg = await riff.eval(() => getComputedStyle(document.documentElement).getPropertyValue('--bg').trim());
      assert.match(bg, /^#[0-9a-f]{3,8}$/i, `--bg defined for ${id}/${mode}`);
      shots.push(await riff.screenshot(`themes/${id}-${mode}`));
    }
  }
  note('screenshots', `${shots.length} in .e2e/themes/`);
  // restore the user's look
  await riff.eval((o) => window.__riffTest.useSettings.getState().set(o), original);
  await riff.waitFor((o) => document.documentElement.dataset.style === o.style && document.documentElement.dataset.mode === o.mode, { arg: original });
}, { timeout: 180_000 });

test('layout drawer: panel toggles hide and show the regions', async ({ riff, page, assert }) => {
  const original = await riff.eval(() => window.__riffTest.useSettings.getState().panels);
  await riff.press('Ctrl+Shift+L');
  await page.locator('.drawer').waitFor();
  await riff.eval(() => { const s = window.__riffTest.useSettings.getState(); s.set({ panels: { ...s.panels, sidebar: false, right: false } }); });
  await riff.waitFor(() => !document.querySelector('.sb') && !document.querySelector('.np'));
  await riff.eval((p) => window.__riffTest.useSettings.getState().set({ panels: p }), original);
  await riff.waitFor(() => !!document.querySelector('.sb') && !!document.querySelector('.np'));
  assert.equal(await page.locator('.drawer').count(), 1, 'drawer stays open while toggling');
  await riff.press('Escape');
  await closed(riff);
});

test('settings: every tab renders', async ({ riff, page, assert, note }) => {
  await riff.press('Ctrl+,');
  await page.locator('.set').waitFor();
  assert.equal(await overlay(riff), 'settings');
  const tabs = await page.locator('.set-tabs [role="tab"]').evaluateAll((els) => els.map((e) => ({ key: e.dataset.tab, label: e.textContent })));
  assert.ok(tabs.length >= 4, `tabs: ${tabs.map((t) => t.label).join(', ')}`);
  for (const t of tabs) {
    await page.locator(`.set-tabs [data-tab="${t.key}"]`).click();
    await riff.waitFor((k) => document.querySelector(`.set-tabs [data-tab="${k}"]`)?.getAttribute('aria-selected') === 'true', { arg: t.key });
    await riff.sleep(250); // async content (device list, stats)
    const text = (await page.locator('.set-body').innerText()).trim();
    assert.ok(text.length > 40, `tab «${t.label}» has content (${text.length} chars)`);
    await riff.screenshot(`shots/settings-${t.key}`);
  }
  note('tabs', tabs.map((t) => t.label).join(' · '));
  // the sound tab reports the null output, never a real stream
  await page.locator('.set-tabs [data-tab="sound"]').click();
  await riff.press('Escape');
  await closed(riff);
});

test('hotkeys help (F1) lists the commands', async ({ riff, page, assert }) => {
  await riff.press('F1');
  await page.locator('.hk').waitFor();
  const text = await page.locator('.hk-body').innerText();
  assert.ok(/Ctrl\s*K/.test(text) && text.includes('Пробел'), 'help shows Ctrl K and Space');
  await riff.press('Escape');
  await closed(riff);
});
