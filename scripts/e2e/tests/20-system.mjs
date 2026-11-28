// Windows integration («Система» tab, src-tauri/src/system.rs): settings contract + data/system.json,
// the tab itself, taskbar thumbnail buttons (real ITaskbarList3 + window subclass), close-to-tray,
// the Explorer drag overlay.
//
// The shared instance is SHOWN (a taskbar button only exists for a visible window; it is not
// activated) and may use the taskbar and a tray icon: RIFF_TEST_ALLOW=taskbar,tray. Global hotkeys,
// autostart, notifications and Discord stay gated off — they would touch the user's session.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchOptions, test } from '../lib/test.mjs';

launchOptions({ show: true, env: { RIFF_TEST_ALLOW: 'taskbar,tray' } });

const PS1 = join(dirname(fileURLToPath(import.meta.url)), '..', 'lib', 'win32.ps1');
/** Win32 helper restricted to the test instance's own window (see lib/win32.ps1). */
const win = (...args) => execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', PS1, ...args.map(String)], { encoding: 'utf8' }).trim();

const WM_CLOSE = 0x0010, WM_COMMAND = 0x0111;
// wParam of a thumbnail-button click: MAKEWPARAM(button id, THBN_CLICKED) — ids from os/taskbar.rs
const thumb = (id) => (0x1800 << 16) | id;
const BTN_PREV = 0xa1f1, BTN_PLAY = 0xa1f2, BTN_NEXT = 0xa1f3;

test('system settings: quiet defaults, live apply, persisted in system.json', async ({ riff, assert }) => {
  const s = await riff.eval(() => window.__riffTest.api.getSystemSettings());
  for (const k of ['globalHotkeys', 'closeToTray', 'minimizeToTray', 'trackNotifications', 'discord', 'autostart']) assert.equal(s[k], false, `${k} is off by default`);
  assert.equal(s.taskbarProgress, true);
  assert.equal(s.globalKeys.playPause, 'Ctrl+Alt+P');
  assert.equal(s.globalKeys.love, '');

  const st = await riff.eval(() => window.__riffTest.api.getSystemStatus());
  assert.equal(st.active, false, 'a test instance reports itself as not applying system features');
  assert.equal(st.discord, 'off');

  // global hotkeys are gated off here: switching them on registers nothing and reports nothing
  const after = await riff.eval((cur) => window.__riffTest.api.setSystemSettings({ ...cur, globalHotkeys: true, taskbarProgress: false }), s);
  assert.deepEqual(after.hotkeyErrors, {});
  const file = JSON.parse(readFileSync(join(riff.app.dataDir, 'system.json'), 'utf8'));
  assert.equal(file.globalHotkeys, true);
  assert.equal(file.taskbarProgress, false);
  await riff.eval((cur) => window.__riffTest.api.setSystemSettings(cur), s);
  assert.equal((await riff.eval(() => window.__riffTest.api.getSystemSettings())).globalHotkeys, false);
});

test('«Система» tab: renders every feature, a switch reaches the backend', async ({ riff, page, assert }) => {
  await riff.command('view.settingsSystem');
  // the combos are listed only while «Глобальные клавиши» is on (off = one row); gated off in a test instance,
  // so switching it on registers nothing
  const keys = page.getByRole('switch', { name: /Глобальные клавиши/ });
  await keys.waitFor();
  assert.equal(await page.locator('.sys-key-row').count(), 0, 'no combos listed while the feature is off');
  await keys.click();
  await page.locator('.sys-keys').waitFor();
  assert.equal(await page.locator('.sys-key-row').count(), 7, 'seven global actions');
  await keys.click();
  await page.locator('.sys-keys').waitFor({ state: 'detached' });
  await riff.poll(() => riff.eval(() => window.__riffTest.api.getSystemSettings()), (v) => v.globalHotkeys === false, { what: 'globalHotkeys switched back off' });
  assert.ok(await page.locator('.set-warn').count(), 'test-instance notice is shown');
  await page.getByRole('switch', { name: /Закрывать в трей/ }).click();
  await riff.poll(() => riff.eval(() => window.__riffTest.api.getSystemSettings()), (v) => v.closeToTray === true, { what: 'closeToTray saved by the backend' });
  await riff.screenshot('shots/system-tab');
  await riff.press('Escape');
  await riff.waitFor(() => window.__riffTest.useUi.getState().overlay === null);
});

test('Explorer drag overlay follows the files:drag event', async ({ riff, page, assert }) => {
  const emit = (payload) => riff.eval((p) => window.__TAURI_INTERNALS__.invoke('plugin:event|emit', { event: 'files:drag', payload: p }), payload);
  await emit({ active: true, count: 3 });
  await page.locator('.drop-ov').waitFor();
  assert.match(await page.locator('.drop-ov-title').innerText(), /Отпустите, чтобы добавить в/i);
  await riff.screenshot('shots/drop-overlay');
  await emit({ active: false, count: 0 });
  await page.locator('.drop-ov').waitFor({ state: 'detached' });
});

test('taskbar: thumbnail buttons are added and their clicks drive the player', async ({ riff, assert, note }) => {
  await riff.poll(() => riff.log().some((l) => /taskbar: thumbnail buttons added/.test(l.msg)), Boolean, { timeout: 15_000, what: '«taskbar: thumbnail buttons added» in riff.log' });
  const hwnd = Number(win('find', riff.app.pid));
  assert.ok(hwnd > 0, 'test window found');
  note('hwnd', hwnd);

  const ids = await riff.eval(async () => {
    const t = window.__riffTest;
    const trackIds = [...t.useLibrary.getState().tracks.values()].filter((x) => !x.missing).slice(0, 5).map((x) => x.id);
    await t.api.playContext({ sourceId: 'e2e', sourceName: 'E2E', trackIds, index: 0 });
    return trackIds;
  });
  assert.ok(ids.length >= 2, 'library has tracks');
  await riff.waitFor(() => window.__riffTest.usePlayer.getState().status === 'playing', { timeout: 15_000 });

  // (each `win` call starts PowerShell: seconds on a busy machine → generous timeouts)
  win('post', hwnd, WM_COMMAND, thumb(BTN_PLAY));
  await riff.waitFor(() => window.__riffTest.usePlayer.getState().status === 'paused', { timeout: 10_000 });
  // «next» also resumes playback
  win('post', hwnd, WM_COMMAND, thumb(BTN_NEXT));
  await riff.waitFor((first) => { const p = window.__riffTest.usePlayer.getState(); return p.trackId !== first && p.status === 'playing'; }, { arg: ids[0], timeout: 15_000 });
  // «previous» more than 3 s into a track restarts it (deterministic, however slow PowerShell is)
  const pos = () => riff.eval(() => window.__riffTest.api.getPlayerState().then((p) => ({ id: p.trackId, at: p.position })));
  const second = (await riff.poll(pos, (p) => p.at > 3.3, { timeout: 15_000, interval: 200, what: 'position > 3.3 s' })).id;
  win('post', hwnd, WM_COMMAND, thumb(BTN_PREV));
  await riff.poll(pos, (p) => p.id === second && p.at < 3, { timeout: 15_000, interval: 100, what: 'track restarted by «previous»' });
  win('post', hwnd, WM_COMMAND, thumb(BTN_PLAY));
  await riff.waitFor(() => window.__riffTest.usePlayer.getState().status === 'paused', { timeout: 10_000 });
  assert.ok(!riff.log().some((l) => l.level !== 'INFO' && /taskbar/.test(l.msg)), 'no taskbar warnings in riff.log');
});

// Last. `IsWindowVisible` cannot be asserted here: a test instance is shown behind the windowing
// library's back (ShowWindow without activation, testmode.rs), so its own "visible" flag is still
// false and `hide()` is a no-op. What the test proves: WM_CLOSE no longer quits the app and the
// hide-to-tray path ran (it marks the one-time hint). Real hiding (close + minimize) was checked by
// hand once (window shown through Tauri: WM_CLOSE and SC_MINIMIZE both hid it, IPC stayed alive).
test('tray: with «Закрывать в трей» the ✕ does not quit the app', async ({ riff, assert }) => {
  const hwnd = Number(win('find', riff.app.pid));
  const settings = () => riff.eval(() => window.__riffTest.api.getSystemSettings());
  assert.equal((await settings()).closeToTray, true, 'switched on by the tab test');
  assert.equal((await settings()).trayHintShown, false);
  win('post', hwnd, WM_CLOSE, 0);
  await riff.poll(settings, (v) => v.trayHintShown === true, { timeout: 15_000, interval: 200, what: 'hide-to-tray path (trayHintShown)' });
  assert.equal(riff.app.child.exitCode, null, 'the process is still running');
  assert.equal(await riff.eval(() => window.__riffTest.usePlayer.getState().status), 'paused');
  // in the tray nothing renders: WebView2 was told (SetIsVisible(false); round6-perf ★1). The page itself still says
  // «visible» here — Playwright's focus emulation keeps an attached page visible; 84-hidden-window.mjs checks that part.
  await riff.poll(() => riff.log().some((l) => /webview: hidden \(tray/.test(l.msg)), Boolean, { timeout: 5000, what: '«webview: hidden (tray…)» in riff.log' });
  // without the setting the same message closes the app for real — not sent here (the harness owns shutdown)
  await riff.eval(async () => { const a = window.__riffTest.api; await a.setSystemSettings({ ...(await a.getSystemSettings()), closeToTray: false }); });
});
