// UI language (src/i18n): first-run detection from the OS language (RIFF_TEST_LANG stands in for Windows),
// unsupported → English, a switch in Settings → System applies at once and survives a restart, «System default»
// goes back to detection, the backend follows (tray / toasts / errors: `set_ui_language` in riff.log).
// Screenshots of the main window + settings per language → .e2e/shots/i18n-<lang>-{main,settings}.png.
import { rmSync } from 'node:fs';
import { E2E_DIR, isInside } from '../lib/paths.mjs';
import { test } from '../lib/test.mjs';

const LANG = (riff) => riff.eval(() => ({
  lang: window.__riffTest.i18n.getLang(),
  html: document.documentElement.lang,
  setting: window.__riffTest.useSettings.getState().language,
}));
/** Is `key` rendered in the page in the current language? */
const shows = (riff, key) => riff.eval((k) => document.body.innerText.includes(window.__riffTest.i18n.t(k)), key);
const backendLang = (riff) => [...riff.log()].reverse().find((l) => /^ui language: /.test(l.msg))?.msg.split(' ')[2] ?? null;

test('first run: the system language is detected (German → de), the onboarding screen follows it', async ({ assert, launch, note }) => {
  const riff = await launch({ data: 'empty', env: { RIFF_TEST_LANG: 'de-DE' } });
  try {
    const l = await LANG(riff);
    assert.deepEqual(l, { lang: 'de', html: 'de', setting: null }, 'German, following the system (setting null)');
    assert.deepEqual(await riff.eval(() => window.__riffTest.api.getSystemLocale()), ['de-DE'], 'backend reports RIFF_TEST_LANG');
    // German is not translated yet → English strings (per-key fallback), never raw keys
    assert.ok(await shows(riff, 'library.empty.chooseButton'), 'onboarding button in the UI language');
    assert.ok(await riff.eval(() => !!document.querySelector('.lib-empty [data-lang-select]')), 'language picker on the first-run screen');
    await riff.poll(() => backendLang(riff), (v) => v === 'de', { what: 'backend got the language' });
    note('onboarding', await riff.eval(() => document.querySelector('.lib-empty')?.innerText.replace(/\s+/g, ' ').slice(0, 120)));
    await riff.screenshot('shots/i18n-first-run-de');
    assert.deepEqual(await riff.takeErrors(), [], 'no page errors');
  } finally { await riff.close().catch(() => {}); }
}, { ownInstance: true, timeout: 90_000 });

test('unsupported system language (Korean) → English', async ({ assert, launch }) => {
  const riff = await launch({ data: 'empty', env: { RIFF_TEST_LANG: 'ko-KR' } });
  try {
    assert.deepEqual(await LANG(riff), { lang: 'en', html: 'en', setting: null });
    assert.ok(await riff.eval(() => document.body.innerText.includes('Choose folder')), 'English onboarding');
    assert.deepEqual(await riff.takeErrors(), [], 'no page errors');
  } finally { await riff.close().catch(() => {}); }
}, { ownInstance: true, timeout: 90_000 });

test('switch to Russian in Settings → System: instant, persists after a restart; «System default» returns to detection', async ({ assert, launch, note }) => {
  let riff = await launch({ data: 'copy-of-live', keep: true, env: { RIFF_TEST_LANG: 'en-US' } });
  const dir = riff.app.dataDir;
  try {
    assert.equal((await LANG(riff)).lang, 'en', 'English system → English UI');
    assert.ok(await riff.eval(() => document.body.innerText.includes('Playlists')), 'English header');
    await riff.eval(() => { window.__i18nMarker = 1; }); // a reload would drop it
    await riff.command('view.settingsSystem');
    await riff.waitFor(() => !!document.querySelector('.set [data-lang-select]'));
    assert.ok(await riff.eval(() => document.querySelector('.set-sec')?.contains(document.querySelector('[data-lang-select]'))), 'language is the first section of System');
    await riff.page.selectOption('.set [data-lang-select]', 'ru');
    await riff.waitFor(() => window.__riffTest.i18n.getLang() === 'ru' && document.body.innerText.includes('Плейлисты'));
    assert.equal(await riff.eval(() => window.__i18nMarker), 1, 'applied without a reload');
    assert.ok(await shows(riff, 'common.lang.label'), 'settings re-rendered in Russian («Язык»)');
    assert.equal((await LANG(riff)).setting, 'ru', 'saved as the setting');
    await riff.poll(() => riff.eval(() => window.__riffTest.api.loadUiState()), (u) => u?.language === 'ru', { what: 'written to ui.json (debounced save)' });
    await riff.poll(() => backendLang(riff), (v) => v === 'ru', { what: 'backend switched' });
    await riff.press('Escape');
    await riff.waitFor(() => window.__riffTest.useUi.getState().overlay == null);
    // the palette finds the command by its English name in the Russian UI too
    await riff.press('Ctrl+K');
    await riff.type('language');
    await riff.waitFor(() => [...document.querySelectorAll('[role="option"], .pal-item, .pal-row')].some((e) => e.textContent.includes('Язык…')) || document.body.innerText.includes('Язык…'));
    note('palette', '«language» → «Язык…» in the Russian UI');
    await riff.press('Escape');
    const errors = await riff.takeErrors();
    await riff.close({ keep: true });

    riff = await launch({ data: dir, keep: true, env: { RIFF_TEST_LANG: 'en-US' } });
    assert.deepEqual(await LANG(riff), { lang: 'ru', html: 'ru', setting: 'ru' }, 'Russian after a restart although the system is English');
    assert.ok(await riff.eval(() => document.body.innerText.includes('Плейлисты')), 'Russian header after restart');
    // back to «System default» → English (the system)
    await riff.command('view.settingsSystem');
    await riff.waitFor(() => !!document.querySelector('.set [data-lang-select]'));
    await riff.page.selectOption('.set [data-lang-select]', '');
    await riff.waitFor(() => window.__riffTest.i18n.getLang() === 'en');
    assert.equal((await LANG(riff)).setting, null, 'setting cleared');
    assert.ok(await riff.eval(() => document.body.innerText.includes('Playlists')), 'English again');
    errors.push(...await riff.takeErrors());
    assert.deepEqual(errors, [], 'no page errors in either run');
  } finally {
    await riff.close({ keep: false }).catch(() => {});
    if (isInside(dir, E2E_DIR) && dir !== E2E_DIR) rmSync(dir, { recursive: true, force: true });
  }
}, { ownInstance: true, timeout: 150_000 });

test('every language: main window + settings render, screenshots', async ({ assert, launch, note }) => {
  const riff = await launch({ data: 'copy-of-live', env: { RIFF_TEST_LANG: 'en-US' } });
  try {
    const langs = await riff.eval(() => window.__riffTest.i18n.LANGS.map((l) => l.code));
    for (const code of langs) {
      await riff.eval((c) => window.__riffTest.useSettings.getState().set({ language: c }), code);
      await riff.waitFor((c) => window.__riffTest.i18n.getLang() === c && document.documentElement.lang === c, { arg: code });
      await riff.eval(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      await riff.screenshot(`shots/i18n-${code}-main`);
      await riff.command('view.settingsSystem');
      await riff.waitFor(() => !!document.querySelector('.set [data-lang-select]'));
      await riff.screenshot(`shots/i18n-${code}-settings`);
      // no raw keys on screen («settings.sound.…» = a key nobody has)
      const raw = await riff.eval(() => (document.body.innerText.match(/\b(?:common|settings|player|playlist|overlays|header|library|app)\.[a-z]\w*\.\w+/g) ?? []).slice(0, 5));
      assert.deepEqual(raw, [], `${code}: no untranslated keys on screen`);
      await riff.press('Escape');
      await riff.waitFor(() => window.__riffTest.useUi.getState().overlay == null);
    }
    note('languages', langs.join(' '));
    await riff.eval(() => window.__riffTest.useSettings.getState().set({ language: null }));
    assert.deepEqual(await riff.takeErrors(), [], 'no page errors');
  } finally { await riff.close().catch(() => {}); }
}, { ownInstance: true, timeout: 240_000 });
