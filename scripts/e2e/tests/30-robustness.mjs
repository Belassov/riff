// Robustness of the Tauri glue (docs/audit/round2-rust.md → src-tauri/src/{lifecycle,recover,persist,paths_guard}.rs, os/webview.rs):
//   - the app starts even when library.sqlite cannot be opened: a blocking error screen with retry / fresh database
//   - a truncated settings file never resets everything silently: .bak fallback, the bad file is preserved
//   - the window is not a browser: F5 / Ctrl+R cannot reload it (also where the UI's own key handler is not running)
//   - the playlist export can never write into a music folder
//   - a panic in a worker thread is logged and contained; a dead audio engine can be restarted
//   - Windows logoff / shutdown (WM_ENDSESSION) still saves the session
//
// Nothing here touches the live library or E:\music: the instances run on an empty data dir or a copy, and the
// "library root" of the export test is a scratch folder under .e2e/.
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { E2E_DIR, ROOT } from '../lib/paths.mjs';
import { launchOptions, test } from '../lib/test.mjs';

const SCRATCH = join(E2E_DIR, `robust-${process.pid}`);
const MUSIC = join(SCRATCH, 'Music'), OUT = join(SCRATCH, 'Out');
const PICKED = join(OUT, 'picked by dialog.m3u8');
const GARBAGE = 'this is not an SQLite database — '.repeat(40);

launchOptions({ data: 'empty', env: { RIFF_TEST_PICK_SAVE: PICKED } });

const invoke = (riff, cmd, args) => riff.eval(([c, a]) => window.__TAURI_INTERNALS__.invoke(c, a), [cmd, args ?? {}]);
/** Error text of a backend call that must fail (null = it succeeded). */
const invokeError = (riff, cmd, args) => riff.eval(async ([c, a]) => { try { await window.__TAURI_INTERNALS__.invoke(c, a); return null; } catch (e) { return String(e); } }, [cmd, args ?? {}]);
const files = (dir, prefix) => readdirSync(dir).filter((n) => n.startsWith(prefix)).sort();
const logHas = (riff, re) => riff.log().some((l) => re.test(l.msg));
const rawLog = (riff) => (existsSync(join(riff.app.dataDir, 'riff.log')) ? readFileSync(join(riff.app.dataDir, 'riff.log'), 'utf8') : '');
/** The app booted for real (stores + first paint), not just the startup error screen. */
const waitBooted = (riff, timeout = 30_000) => riff.waitFor(() => !!window.__riffTest?.useLibrary && window.__riffTest.bootMs > 0, { timeout });
const bootId = (riff) => riff.eval(() => window.__bootId ?? null);
const markBoot = (riff) => riff.eval(() => { window.__bootId = Math.random().toString(36).slice(2); return window.__bootId; });
const RELOAD_KEYS = ['F5', 'Ctrl+R', 'Ctrl+Shift+R', 'Ctrl+F5', 'Shift+F5'];

// ------------------------------------------------------------------------------------------------ shared instance (empty data)

// What this can and cannot prove. Key events sent over CDP (and WM_KEYDOWN posted to the WebView2 windows of the
// hidden test window — both were tried) never reach the browser's accelerator handling, with or without the
// lock-down, so the native F5 path cannot be exercised here without taking the keyboard focus on the user's desktop.
// Checked instead: (1) the page-level path — F5 / Ctrl+R arriving as ordinary key events do not reload;
// (2) WebView2 itself reports the accelerator keys as disabled after os/webview.rs ran (values read back).
test('F5 / Ctrl+R do not reload the app; the browser lock-down is applied; interface zoom still works', async ({ riff, assert, note }) => {
  const id = await markBoot(riff);
  for (const k of RELOAD_KEYS) { await riff.press(k); await riff.sleep(250); assert.equal(await bootId(riff), id, `${k} must not reload the page`); }
  assert.equal(await riff.eval(() => performance.getEntriesByType('navigation')[0]?.type), 'navigate', 'never reloaded');
  const hardened = riff.log().find((l) => /^webview\[main\]: hardened/.test(l.msg));
  note('webview', hardened?.msg ?? 'no log line');
  assert.ok(hardened, 'os/webview.rs ran');
  for (const part of ['accelerator keys', 'context menu', 'status bar', 'zoom control', 'pinch zoom', 'swipe navigation', 'autofill']) assert.ok(hardened.msg.includes(part), `lock-down includes: ${part}`);
  assert.ok(/read back: accelerator keys off, status bar off, zoom control off/.test(hardened.msg), 'WebView2 reports the browser keys, status bar and zoom control as disabled');
  assert.ok(/browser keys \+ menu off/.test(hardened.msg), 'release build: browser keys and menu are off');
  // «Масштаб интерфейса» uses the webview's programmatic zoom — it must survive IsZoomControlEnabled = false
  const before = await riff.windowSize();
  await invoke(riff, 'plugin:webview|set_webview_zoom', { value: 1.25 });
  const zoomed = await riff.poll(() => riff.windowSize(), (s) => Math.abs(s.width - before.width / 1.25) < 3, { what: 'layout width at 125 % zoom' });
  await invoke(riff, 'plugin:webview|set_webview_zoom', { value: 1 });
  await riff.poll(() => riff.windowSize(), (s) => Math.abs(s.width - before.width) < 2, { what: 'zoom back to 100 %' });
  note('zoom', `${before.width} px → ${zoomed.width} px at 125 % → back`);
});

test('playlist export: never into a library folder, playlist files only, path from the native save dialog', async ({ riff, page, assert, note }) => {
  mkdirSync(join(MUSIC, 'Album'), { recursive: true });
  mkdirSync(OUT, { recursive: true });
  writeFileSync(join(OUT, 'notes.txt'), 'keep me');
  await riff.eval((root) => window.__riffTest.api.setLibraryRoots([root]), MUSIC);
  await riff.waitFor((root) => window.__riffTest.useLibrary.getState().roots.includes(root), { arg: MUSIC });
  const exp = (path) => invokeError(riff, 'export_playlist', { id: 'all', path, trackIds: null });

  // inside the library root: directly, in a sub-folder, in another letter case, through `..`
  for (const p of [join(MUSIC, 'a.m3u8'), join(MUSIC, 'Album', 'a.m3u8'), join(MUSIC.toUpperCase(), 'ALBUM', 'A.M3U8'), `${OUT}\\..\\Music\\a.m3u8`, `${MUSIC.replace(/\\/g, '/')}/b.m3u`]) {
    const err = await exp(p);
    assert.ok(err && err.includes('папку библиотеки'), `refused (${p}): ${err}`);
  }
  assert.deepEqual(readdirSync(MUSIC), ['Album'], 'nothing was written into the library root');
  assert.deepEqual(readdirSync(join(MUSIC, 'Album')), [], 'nothing was written into its sub-folder');
  // not a playlist file / folder missing / relative path
  assert.ok((await exp(join(OUT, 'notes.txt'))).includes('.m3u8'), 'an existing non-playlist file is never overwritten');
  assert.equal(readFileSync(join(OUT, 'notes.txt'), 'utf8'), 'keep me');
  assert.ok((await exp(join(OUT, 'song.flac'))).includes('.m3u8'));
  assert.ok((await exp(join(OUT, 'missing-folder', 'a.m3u8'))).includes('Папка не найдена'));
  assert.ok(await exp('a.m3u8'), 'a relative path is refused');

  // a normal export works, is complete (BOM + header) and leaves no temp file
  const written = await riff.eval((p) => window.__riffTest.api.exportPlaylist('all', p), join(OUT, 'ok.m3u8'));
  note('written', written);
  assert.equal(written.toLowerCase(), join(OUT, 'ok.m3u8').toLowerCase(), 'resolves with the path written');
  const bytes = readFileSync(join(OUT, 'ok.m3u8'));
  assert.deepEqual([...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
  assert.ok(bytes.subarray(3).toString('utf8').startsWith('#EXTM3U'));
  assert.deepEqual(readdirSync(OUT).sort(), ['notes.txt', 'ok.m3u8'], 'no temp file left behind');

  // the UI path: sidebar menu → «Экспорт .m3u8…» → save dialog (answered from RIFF_TEST_PICK_SAVE in a test instance)
  assert.equal(await riff.eval(() => window.__riffTest.api.pickSavePath('whatever.m3u8')), PICKED);
  // (the library is empty here, so the sidebar does not list the built-in playlists: open «Все треки»'s menu directly)
  await riff.eval(() => window.__riffTest.useUi.setState({ menu: { kind: 'playlist', playlistId: 'all', x: 120, y: 120 } }));
  await riff.clickText('Экспорт .m3u8…');
  await riff.poll(() => existsSync(PICKED), Boolean, { what: 'the file chosen in the save dialog' });
  await riff.waitFor(() => window.__riffTest.useUi.getState().toasts.some((t) => t.text.includes('picked by dialog.m3u8')));
  await riff.eval(() => window.__riffTest.api.setLibraryRoots([]));
});

test('a panic in the scan thread is logged with a backtrace and does not block later scans', async ({ riff, assert, note }) => {
  await riff.eval(() => { window.__scanDone = 0; window.__riffTest.api.on('library:scan', (p) => { if (p.phase === 'done') window.__scanDone++; }); });
  const panics = () => riff.log().filter((l) => /thread 'riff-scan' panicked .*test fault: scan/.test(l.msg)).length;
  // (a scan may still be running from the previous test: ask again until one starts and hits the fault)
  const scanUntil = (n) => riff.poll(async () => { await riff.eval(() => window.__riffTest.api.rescan(false)); return panics(); }, (c) => c >= n, { what: `${n} scan panic(s) in riff.log`, timeout: 15_000, interval: 300 });
  await invoke(riff, 'test_fault', { point: 'scan' });
  await scanUntil(1);
  assert.ok(logHas(riff, /library scan: recovered from a panic/), 'contained');
  const raw = rawLog(riff);
  note('panic line', riff.log().find((l) => /riff-scan' panicked/.test(l.msg))?.msg);
  assert.ok(/\n\s+\d+: /.test(raw.slice(raw.indexOf("thread 'riff-scan' panicked"))), 'a backtrace follows the panic line');
  await riff.waitFor(() => window.__scanDone >= 1); // the UI is told the scan is over
  // The "scanning" flag was cleared: a later scan really runs. A stuck flag would make every rescan a silent
  // no-op — then this second fault would never fire.
  await invoke(riff, 'test_fault', { point: 'scan' });
  await scanUntil(2);
  // and without a fault a scan completes normally
  const done = await riff.eval(() => window.__scanDone);
  await riff.poll(async () => { await riff.eval(() => window.__riffTest.api.rescan(false)); return riff.eval(() => window.__scanDone); }, (c) => c > done, { what: 'a normal scan after the panics', timeout: 15_000, interval: 300 });
  assert.equal(panics(), 2, 'the fault is one-shot');
});

test('a dead audio engine is reported and «Перезапустить» brings it back', async ({ riff, page, assert, note }) => {
  await riff.eval(() => window.__riffTest.api.setVolume(0.5));
  await riff.poll(() => riff.player(), (p) => Math.abs(p.volume - 0.5) < 0.001, { what: 'volume 0.5 (engine alive)' });
  assert.equal((await invoke(riff, 'get_engine_status')).alive, true);
  // The engine survives single panics by itself; `test_fault('engine')` ends its thread for good
  // (`Player::is_alive()` false) — what the glue's watchdog has to notice.
  await invoke(riff, 'test_fault', { point: 'engine' });
  await riff.poll(() => invoke(riff, 'get_engine_status'), (s) => s.alive === false, { what: 'engine reported dead', timeout: 10_000 });
  await page.locator('[data-engine-down]').waitFor({ timeout: 5000 });
  assert.ok((await page.locator('[data-engine-down]').innerText()).includes('Аудиодвижок остановился'));
  const dead = await riff.player();
  note('state while dead', `${dead.status}, lastError: ${dead.lastError}`);
  assert.notEqual(dead.status, 'playing', 'the UI does not pretend to play');
  assert.equal(dead.lastError, 'Аудиодвижок остановился');
  assert.ok(logHas(riff, /audio engine stopped/), 'logged');
  await riff.screenshot('shots/engine-down');
  await riff.eval(() => window.__riffTest.api.setVolume(0.2)); // a dead engine ignores commands
  await riff.sleep(300);
  assert.ok(Math.abs((await riff.player()).volume - 0.5) < 0.001, 'transport commands are no-ops while it is down');

  await page.locator('[data-engine-down] button').click();
  await page.locator('[data-engine-down]').waitFor({ state: 'detached', timeout: 10_000 });
  assert.equal((await invoke(riff, 'get_engine_status')).alive, true);
  assert.ok(logHas(riff, /audio engine restarted/));
  await riff.poll(() => riff.player(), (s) => Math.abs(s.volume - 0.5) < 0.001 && s.lastError === null, { what: 'the new engine keeps the volume and clears the error', timeout: 10_000 });
  await riff.eval(() => window.__riffTest.api.setVolume(0.37));
  const p = await riff.poll(() => riff.player(), (s) => Math.abs(s.volume - 0.37) < 0.001, { what: 'the new engine obeys', timeout: 10_000 });
  assert.equal(p.lastError, null);
  assert.equal(p.output?.deviceName ?? 'Null output', 'Null output');
  rmSync(SCRATCH, { recursive: true, force: true }); // last test of the shared instance: drop the scratch folders
});

// ------------------------------------------------------------------------------------------------ own instances

test('corrupt library.sqlite: the app starts with an error screen; «Начать с новой базой» keeps the bad file', async ({ launch, assert, note }) => {
  const riff = await launch({ data: 'empty', prepare: (dir) => { writeFileSync(join(dir, 'library.sqlite'), GARBAGE); writeFileSync(join(dir, 'library.sqlite-wal'), 'stale wal'); } });
  const dir = riff.app.dataDir;
  try {
    const err = await riff.eval(() => window.__riffTest.startupError);
    note('error', err);
    assert.equal(err.kind, 'database');
    assert.equal(err.reason, 'corrupt');
    assert.ok(err.message.includes('повреждён'), err.message);
    assert.ok(/not a database/i.test(err.detail), err.detail);
    assert.equal(err.canReset, true);
    assert.deepEqual(await invoke(riff, 'get_startup_error'), err);
    const text = await riff.page.locator('[data-startup-error="database"]').innerText();
    for (const s of ['Библиотека не открывается', 'library.sqlite', 'Повторить', 'Открыть папку данных', 'Начать с новой базой']) assert.ok(text.includes(s), `screen shows: ${s}`);
    assert.ok(riff.log().some((l) => l.level === 'ERROR' && /startup failed \(database\/corrupt\)/.test(l.msg)), 'logged');
    await riff.screenshot('shots/startup-error');

    // the rest of the backend is not there, but nothing crashes: commands fail, covers are 404
    assert.ok(await invokeError(riff, 'get_library'), 'library commands fail cleanly');
    assert.equal(await riff.eval(() => fetch('http://riff.localhost/cover/x?s=64').then((r) => r.status)), 404);

    // «Открыть папку данных» is a logged no-op in a test instance; «Повторить» fails again (same file)
    await riff.page.locator('[data-act="folder"]').click();
    await riff.poll(() => logHas(riff, /open_data_folder/), Boolean, { what: 'open_data_folder' });
    await riff.page.locator('[data-act="retry"]').click();
    await riff.waitFor(() => document.querySelector('.se-note')?.textContent.includes('Не получилось'));
    assert.equal(readFileSync(join(dir, 'library.sqlite'), 'utf8'), GARBAGE, 'a failed retry leaves the file alone');

    // fresh database: confirm step first, then the app boots into the first-run state
    await riff.page.locator('[data-act="reset"]').click();
    assert.ok((await riff.page.locator('.se-confirm').innerText()).includes('.bad-'), 'says where the old file goes');
    await riff.screenshot('shots/startup-error-confirm');
    await riff.page.locator('[data-act="reset-confirm"]').click();
    await waitBooted(riff);
    assert.equal(await invoke(riff, 'get_startup_error'), null);
    const st = await riff.eval(() => ({ tracks: window.__riffTest.useLibrary.getState().tracks.size, playlists: window.__riffTest.usePlaylists.getState().list.map((p) => p.id), text: document.querySelector('#root').innerText }));
    assert.equal(st.tracks, 0);
    assert.ok(st.playlists.includes('all') && st.text.includes('Выбрать папку'), 'first-run screen');
    assert.equal(await riff.eval(() => document.querySelector('[data-startup-error]')), null, 'the error screen is gone');
    // the unreadable file is kept next to the new one; the new file is a real database
    const bad = files(dir, 'library.sqlite.bad-');
    note('kept', bad);
    assert.equal(bad.filter((n) => !/-(wal|shm)$/.test(n)).length, 1);
    assert.equal(readFileSync(join(dir, bad.find((n) => !/-(wal|shm)$/.test(n))), 'utf8'), GARBAGE);
    // the stale -wal must not sit next to the new database (it would be replayed into it): SQLite drops it when
    // the failed open closes, otherwise it is moved aside with the file (unit test in lifecycle.rs)
    assert.ok(!existsSync(join(dir, 'library.sqlite-wal')) || readFileSync(join(dir, 'library.sqlite-wal'), 'utf8') !== 'stale wal', 'no stale -wal next to the new database');
    assert.equal(readFileSync(join(dir, 'library.sqlite')).subarray(0, 15).toString(), 'SQLite format 3');
    // and the new backend works end to end
    const pl = await riff.eval(() => window.__riffTest.api.createPlaylist('after reset', []));
    assert.equal(pl.name, 'after reset');
    // (the browser logs this test's own 404 probe of the cover protocol)
    assert.deepEqual((await riff.takeErrors()).filter((e) => !/status of 404/.test(e.msg)), [], 'no page errors');
  } finally {
    await riff.close();
  }
}, { ownInstance: true, timeout: 120_000 });

test('corrupt library.sqlite with a pre-migration backup: «Восстановить из резервной копии» brings the library back', async ({ launch, assert, note }) => {
  const BAK = 'library.sqlite.pre-v5-20260101-120000.bak'; // the name riff-library gives its backups
  const riff = await launch({
    data: 'copy-of-live',
    prepare: (dir) => {
      copyFileSync(join(dir, 'library.sqlite'), join(dir, BAK)); // (the harness has already folded the WAL into the copy)
      for (const side of ['-wal', '-shm']) rmSync(join(dir, `library.sqlite${side}`), { force: true });
      writeFileSync(join(dir, 'library.sqlite'), GARBAGE);
    },
  });
  const dir = riff.app.dataDir;
  try {
    const err = await riff.eval(() => window.__riffTest.startupError);
    assert.equal(err.reason, 'corrupt');
    assert.equal(err.backup, BAK, 'the newest backup is offered');
    const text = await riff.page.locator('[data-startup-error="database"]').innerText();
    assert.ok(text.includes('Восстановить из резервной копии') && text.includes(BAK), 'the screen offers the backup');
    await riff.page.locator('[data-act="restore"]').click();
    const confirm = await riff.page.locator('.se-confirm').innerText();
    assert.ok(confirm.includes('.bad-') && confirm.includes('01.01.2026'), `the confirm step says what happens: ${confirm}`);
    await riff.screenshot('shots/startup-error-restore');
    await riff.page.locator('[data-act="restore-confirm"]').click();
    await waitBooted(riff, 60_000);
    assert.equal(await invoke(riff, 'get_startup_error'), null);
    const tracks = await riff.eval(() => window.__riffTest.useLibrary.getState().tracks.size);
    note('restored', `${tracks} tracks (the copy had ${riff.app.dbTracks})`);
    assert.ok(tracks > 1000 && (riff.app.dbTracks == null || tracks === riff.app.dbTracks), 'the library is back');
    assert.ok((await riff.eval(() => window.__riffTest.usePlaylists.getState().list.filter((p) => p.kind === 'normal').length)) > 0, 'playlists are back');
    assert.equal(files(dir, 'library.sqlite.bad-').filter((n) => !/-(wal|shm)$/.test(n)).length, 1, 'the unreadable file was kept');
    assert.ok(existsSync(join(dir, BAK)), 'the backup itself stays');
    assert.ok(logHas(riff, /library database restored from/), 'logged');
    assert.deepEqual(await riff.takeErrors(), [], 'no page errors');
  } finally {
    await riff.close();
  }
}, { ownInstance: true, timeout: 180_000 });

test('startup error screen: «Повторить» starts the app once the file is usable again', async ({ launch, assert }) => {
  const riff = await launch({ data: 'empty', prepare: (dir) => writeFileSync(join(dir, 'library.sqlite'), GARBAGE) });
  try {
    assert.equal((await riff.eval(() => window.__riffTest.startupError)).kind, 'database');
    rmSync(join(riff.app.dataDir, 'library.sqlite')); // "the other program let go of it"
    await riff.page.locator('[data-act="retry"]').click();
    await waitBooted(riff);
    assert.equal(await invoke(riff, 'get_startup_error'), null);
    assert.ok((await riff.eval(() => document.querySelector('#root').innerText)).includes('Выбрать папку'));
    assert.deepEqual(files(riff.app.dataDir, 'library.sqlite.bad-'), [], 'nothing was moved aside by a retry');
    assert.deepEqual(await riff.takeErrors(), [], 'no page errors');
  } finally {
    await riff.close();
  }
}, { ownInstance: true, timeout: 120_000 });

const AUDIO_JSON = JSON.stringify({
  audio: { deviceId: null, mode: 'shared', replayGain: 'track', rgPreamp: -2.5, rgPreventClip: true, gapless: true, crossfadeMs: 1500 },
  eq: { enabled: true, preamp: -1, bands: [4, 3, 2, 0, 0, 0, 0, 1, 2, 3], preset: 'Rock' },
  player: null,
});

test('truncated audio.json: boots with defaults and keeps the bad file; with a .bak the previous settings come back', async ({ launch, assert, note }) => {
  const cut = AUDIO_JSON.slice(0, 90);
  // 1. no backup → defaults
  let riff = await launch({ data: 'empty', prepare: (dir) => writeFileSync(join(dir, 'audio.json'), cut) });
  try {
    const s = await riff.eval(async () => ({ eq: await window.__riffTest.api.getEq(), audio: await window.__riffTest.api.getAudioSettings() }));
    assert.deepEqual({ preset: s.eq.preset, enabled: s.eq.enabled, bands: s.eq.bands.length }, { preset: 'Flat', enabled: false, bands: 10 });
    assert.deepEqual({ rg: s.audio.replayGain, xf: s.audio.crossfadeMs }, { rg: 'album', xf: 0 });
    const kept = files(riff.app.dataDir, 'audio.json.corrupt-');
    note('kept (no backup)', kept);
    assert.equal(kept.length, 1, 'the unreadable file is preserved');
    assert.equal(readFileSync(join(riff.app.dataDir, kept[0]), 'utf8'), cut, 'byte for byte');
    assert.ok(riff.log().some((l) => l.level === 'WARN' && /audio\.json is not valid JSON/.test(l.msg)), 'logged');
    // the saver may write a new audio.json now — the preserved copy is not touched by it
    await riff.eval(() => window.__riffTest.api.setVolume(0.3));
    await riff.poll(() => existsSync(join(riff.app.dataDir, 'audio.json')), Boolean, { what: 'a fresh audio.json from the session saver', timeout: 10_000 });
    assert.equal(readFileSync(join(riff.app.dataDir, kept[0]), 'utf8'), cut);
    assert.deepEqual(await riff.takeErrors(), [], 'no page errors');
  } finally {
    await riff.close();
  }
  // 2. with a backup → the previous good settings
  riff = await launch({ data: 'empty', prepare: (dir) => { writeFileSync(join(dir, 'audio.json'), cut); writeFileSync(join(dir, 'audio.json.bak'), AUDIO_JSON); } });
  try {
    const s = await riff.eval(async () => ({ eq: await window.__riffTest.api.getEq(), audio: await window.__riffTest.api.getAudioSettings() }));
    assert.deepEqual({ preset: s.eq.preset, enabled: s.eq.enabled, b0: s.eq.bands[0] }, { preset: 'Rock', enabled: true, b0: 4 });
    assert.deepEqual({ rg: s.audio.replayGain, xf: s.audio.crossfadeMs, pre: s.audio.rgPreamp }, { rg: 'track', xf: 1500, pre: -2.5 });
    assert.equal(s.audio.shuffleMode, 'random', 'a field the old file did not have gets its default');
    assert.equal(files(riff.app.dataDir, 'audio.json.corrupt-').length, 1);
    assert.ok(riff.log().some((l) => /audio\.json: restored from .*audio\.json\.bak/.test(l.msg)), 'logged');
    assert.deepEqual(await riff.takeErrors(), [], 'no page errors');
  } finally {
    await riff.close();
  }
}, { ownInstance: true, timeout: 180_000 });

test('Windows logoff / shutdown (WM_ENDSESSION): session, UI state and log are flushed, then the process exits', async ({ launch, assert, note }) => {
  const riff = await launch({ data: 'copy-of-live', keep: true });
  const dir = riff.app.dataDir;
  try {
    const want = await riff.eval(async () => {
      const { usePlaylists, useSettings, actions } = window.__riffTest;
      const p = usePlaylists.getState().list.find((x) => x.kind === 'normal' && x.trackIds.length >= 5);
      await actions.playTracks(p.trackIds, 2, p.id, p.name);
      useSettings.getState().set({ density: 'compact' });
      return { track: p.trackIds[2], src: p.id };
    });
    await riff.poll(() => riff.player(), (p) => p.status === 'playing' && p.trackId === want.track, { what: 'playing', timeout: 15_000 });
    await riff.eval(() => window.__riffTest.api.seek(47));
    await riff.eval(() => window.__riffTest.api.setVolume(0.41));
    await riff.poll(() => riff.player(), (p) => p.position >= 47 && Math.abs(p.volume - 0.41) < 0.001, { what: 'seek + volume applied' });
    await riff.eval(() => window.__TAURI_INTERNALS__.invoke('save_ui_state', { state: (() => { const { loaded: _l, set: _s, reset: _r, ...data } = window.__riffTest.useSettings.getState(); return data; })() }));

    // What Windows sends to every top-level window at logoff: WM_QUERYENDSESSION, then WM_ENDSESSION(TRUE).
    // The one that acts on it is the event loop's own (hidden) top-level window — tao handles WM_ENDSESSION
    // there: LoopDestroyed (→ RunEvent::Exit → lifecycle::shutdown), then it exits the process.
    const ps1 = join(ROOT, 'scripts', 'e2e', 'lib', 'winmsg.ps1');
    const ps = (...a) => execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps1, ...a.map(String)], { encoding: 'utf8' }).trim();
    const hwnd = Number(ps('class', riff.app.pid, 'Tao Thread Event Target'));
    assert.ok(hwnd > 0, "the event loop's window of the test instance");
    const exited = new Promise((r) => riff.app.child.once('exit', (code) => r(code)));
    ps('post', hwnd, 0x0011, 0, 0);
    ps('post', hwnd, 0x0016, 1, 0);
    const code = await Promise.race([exited, new Promise((r) => setTimeout(() => r('timeout'), 15_000))]);
    note('exit code', code);
    assert.equal(code, 0, 'the app exits by itself after WM_ENDSESSION');

    const log = readFileSync(join(dir, 'riff.log'), 'utf8');
    const line = (re) => log.split(/\r?\n/).find((l) => re.test(l));
    note('shutdown', [line(/shutdown: session saved/), line(/shutdown: done/)].map((l) => l?.trim()));
    assert.ok(line(/shutdown: begin/) && line(/shutdown: session saved/) && line(/shutdown: done in \d+ ms/), 'orderly shutdown ran to the end');
    const ms = Number(/shutdown: done in (\d+) ms/.exec(log)[1]);
    assert.ok(ms < 4000, `within the logoff budget (${ms} ms)`);
    const audio = JSON.parse(readFileSync(join(dir, 'audio.json'), 'utf8'));
    assert.equal(audio.player.trackId, want.track, 'the playing track is in the saved session');
    assert.equal(audio.player.context.sourceId, want.src);
    assert.ok(audio.player.position >= 47 && audio.player.position < 60, `position saved (${audio.player.position})`);
    assert.ok(Math.abs(audio.player.volume - 0.41) < 0.001, 'volume saved');
    const ui = JSON.parse(readFileSync(join(dir, 'ui.json'), 'utf8'));
    assert.equal(ui.density, 'compact', 'the pending UI state was flushed');
  } finally {
    await riff.close({ keep: false }).catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
}, { ownInstance: true, timeout: 120_000 });
