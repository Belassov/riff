// Upgrade path: a data folder exactly as Riff 0.1.0 left it (library.sqlite at schema v3, audio.json /
// ui.json without the newer fields, a Spotify login on disk with the section switched off) opened by
// the current build.
//
// How the fixture is made (no old binary needed, nothing copied from the live install):
//   1. a scratch music folder with generated WAV files (.e2e/upgrade-<pid>/Music) is scanned by the
//      current build on an empty data dir → a real library with real rows, a playlist, ♥, play counts;
//   2. the database is rewritten in the shipped v3 layout: the SQL of migrations v1–v3 is taken
//      verbatim from crates/riff-library/src/db.rs (they are frozen) and every row is copied over,
//      ids included; `plays`, AUTOINCREMENT and the newer settings do not exist in it;
//   3. the JSON files are cut back to what 0.1.0 wrote.
// Then the app is started on it twice: the first start must migrate (with a backup), the second
// must find nothing to do.
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { E2E_DIR, isInside, ROOT } from '../lib/paths.mjs';
import { test } from '../lib/test.mjs';

const SCRATCH = join(E2E_DIR, `upgrade-${process.pid}`);
const MUSIC = join(SCRATCH, 'Music');
/** Play count the "old" library has for the track that is playing in the saved session. */
const PLAYS_BEFORE = 7;

/** 16-bit mono PCM WAV with a sine (no tags: title = file name, album = folder). */
function writeWav(path, secs, hz) {
  const rate = 22050, n = Math.round(rate * secs);
  const b = Buffer.alloc(44 + n * 2);
  b.write('RIFF', 0); b.writeUInt32LE(36 + n * 2, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * 2, 28);
  b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(Math.sin((2 * Math.PI * hz * i) / rate) * 9000), 44 + i * 2);
  writeFileSync(path, b);
}

function makeMusic() {
  rmSync(SCRATCH, { recursive: true, force: true });
  const albums = { 'Alpha - First': ['01 One', '02 Two', '03 Three', '04 Four'], 'Beta - Second': ['01 Red', '02 Green', '03 Blue'] };
  let hz = 220;
  for (const [album, titles] of Object.entries(albums)) {
    mkdirSync(join(MUSIC, album), { recursive: true });
    for (const t of titles) writeWav(join(MUSIC, album, `${t}.wav`), 12, (hz += 55));
  }
  return Object.values(albums).flat().length;
}

/** The frozen SQL of the first `n` schema migrations, straight from riff-library. */
function shippedMigrations(n) {
  const src = readFileSync(join(ROOT, 'crates', 'riff-library', 'src', 'db.rs'), 'utf8');
  const list = src.slice(src.indexOf('const MIGRATIONS'));
  const out = [...list.matchAll(/r#"([\s\S]*?)"#/g)].slice(0, n).map((m) => m[1]);
  if (out.length !== n || !/CREATE TABLE tracks/.test(out[0])) throw new Error('could not read the migrations from db.rs');
  return out;
}

/** Rewrite `db` (current schema, cleanly closed) as a schema-v3 database with the same rows and ids. */
function downgradeToV3(sqlite, db) {
  const v3 = `${db}.v3`;
  rmSync(v3, { force: true });
  const out = new sqlite.DatabaseSync(v3);
  try {
    for (const sql of shippedMigrations(3)) out.exec(sql);
    out.exec(`ATTACH DATABASE '${db.replace(/'/g, "''")}' AS cur`);
    for (const t of ['tracks', 'albums', 'playlists', 'playlist_items', 'waveforms', 'settings', 'album_eq', 'eq_overrides']) {
      const cols = out.prepare(`PRAGMA main.table_info(${t})`).all().map((c) => c.name).join(', ');
      out.exec(`INSERT INTO main.${t} (${cols}) SELECT ${cols} FROM cur.${t}`);
    }
    // settings 0.1.0 never wrote
    out.exec("DELETE FROM main.settings WHERE key IN ('dirty', 'auto_eq_curves_ver', 'history_enabled')");
    out.exec('DETACH DATABASE cur');
    out.exec('PRAGMA user_version = 3');
  } finally { out.close(); }
  for (const f of [db, `${db}-wal`, `${db}-shm`]) rmSync(f, { force: true });
  renameSync(v3, db);
}

/** What must be identical before and after the migration. */
function dbFacts(sqlite, db) {
  const d = new sqlite.DatabaseSync(db, { readOnly: true });
  try {
    const all = (q) => d.prepare(q).all();
    const one = (q) => Object.values(d.prepare(q).get())[0];
    const tables = all("SELECT name FROM sqlite_master WHERE type = 'table'").map((r) => r.name);
    const digest = (rows) => createHash('sha1').update(JSON.stringify(rows, (_k, v) => (v instanceof Uint8Array ? Buffer.from(v).toString('hex') : typeof v === 'bigint' ? String(v) : v))).digest('hex').slice(0, 16);
    return {
      version: Number(one('PRAGMA user_version')),
      check: one('PRAGMA quick_check'),
      tables,
      tracks: digest(all('SELECT id, path, path_key, cue_index, title, artist, album, album_id, duration, play_count, last_played, loved, added_at, missing, file_mtime, file_size FROM tracks ORDER BY id')),
      albums: digest(all('SELECT id, key, title, artist, track_ids FROM albums ORDER BY id')),
      playlists: digest(all('SELECT id, name, kind, rule, eq_preset, position FROM playlists ORDER BY id')),
      items: digest(all('SELECT playlist_id, pos, track_id FROM playlist_items ORDER BY playlist_id, pos')),
      nTracks: Number(one('SELECT count(*) FROM tracks')),
      nItems: Number(one('SELECT count(*) FROM playlist_items')),
      plays: tables.includes('plays') ? Number(one('SELECT count(*) FROM plays')) : null,
      autoincrement: /AUTOINCREMENT/i.test(one("SELECT sql FROM sqlite_master WHERE name = 'tracks'")),
      dirty: all("SELECT value FROM settings WHERE key = 'dirty'")[0]?.value ?? null,
    };
  } finally { d.close(); }
}

const P = (riff) => riff.eval(() => { const s = window.__riffTest.usePlayer.getState(); return { status: s.status, id: s.trackId, pos: s.status === 'playing' ? s.position + (Date.now() - s.positionAt) / 1000 : s.position, volume: s.volume, repeat: s.repeat, src: s.context?.sourceId ?? null, n: s.context?.trackIds.length ?? 0 }; });
const libFacts = (riff) => riff.eval(async () => {
  const { api, useLibrary } = window.__riffTest;
  const tracks = [...useLibrary.getState().tracks.values()].sort((a, b) => a.id - b.id).map((t) => `${t.id}|${t.path}|${t.playCount}|${t.loved ? 1 : 0}`);
  const playlists = (await api.getPlaylists()).map((p) => `${p.id}|${p.kind}|${p.name}|${p.trackIds.join(',')}`);
  return { tracks, playlists };
});
/** riff.log lines of the most recent start only (the log is appended across runs). */
const lastSession = (riff) => { const l = riff.log(); return l.slice(l.map((x) => x.msg.startsWith('---- Riff')).lastIndexOf(true)); };
const backups = (dir) => readdirSync(dir).filter((n) => /^library\.sqlite\.pre-v\d+-.*\.bak$/.test(n)).sort();

test('a 0.1.0 data folder (schema v3) is upgraded in place: backup, nothing lost, second start does nothing', async ({ assert, launch, note }) => {
  let sqlite;
  try { sqlite = await import('node:sqlite'); } catch { note('skipped', 'node:sqlite is not available in this Node'); return; }
  const count = makeMusic();
  let dir = null;
  let riff = null;
  const errors = [];
  try {
    // ---- 1. a real library made by the current build
    riff = await launch({ data: 'empty', keep: true });
    dir = riff.app.dataDir;
    await riff.eval((root) => window.__riffTest.api.setLibraryRoots([root]), MUSIC);
    await riff.poll(() => riff.eval(() => window.__riffTest.useLibrary.getState().tracks.size), (n) => n === count, { what: `${count} scanned tracks`, timeout: 30_000 });
    const made = await riff.eval(async () => {
      const { api, actions, useLibrary } = window.__riffTest;
      const ids = [...useLibrary.getState().tracks.values()].sort((a, b) => a.path.localeCompare(b.path)).map((t) => t.id);
      const pl = await api.createPlaylist('Старый плейлист', [ids[4], ids[0], ids[2], ids[0]]);
      await api.setLoved(ids[1], true);
      await api.setLoved(ids[5], true);
      await api.setEq({ enabled: true, preamp: -1.5, bands: [4, 3, 1, -1, -2, -1, 1, 3, 4, 4], preset: 'Rock' });
      await api.setAudioSettings({ ...(await api.getAudioSettings()), mode: 'exclusive', crossfadeMs: 1500, replayGain: 'auto', rgPreamp: 10 });
      await api.setRepeat('all');
      await api.setVolume(0.65);
      await actions.playTracks(pl.trackIds, 1, pl.id, pl.name);
      return { ids, pl: pl.id, cur: pl.trackIds[1] };
    });
    await riff.poll(() => P(riff), (p) => p.status === 'playing' && p.id === made.cur && p.pos > 2.2, { what: '2 s of position', timeout: 15_000 });
    await riff.eval(() => window.__riffTest.api.pause());
    const before = { player: await riff.poll(() => P(riff), (p) => p.status === 'paused', { what: 'paused' }), playlists: (await libFacts(riff)).playlists };
    errors.push(...await riff.takeErrors());
    await riff.close({ keep: true });

    // ---- 2. make it a 0.1.0 data folder
    const db = join(dir, 'library.sqlite');
    {
      // play counts as a week of use left them (0.1.0 counted every start of a track)
      const d = new sqlite.DatabaseSync(db);
      try {
        const set = d.prepare('UPDATE tracks SET play_count = ?, last_played = ? WHERE id = ?');
        set.run(PLAYS_BEFORE, 1795860000000, made.cur);
        set.run(2, 1795850000000, made.ids[3]);
        before.tracks = d.prepare('SELECT id, path, play_count, loved FROM tracks ORDER BY id').all().map((t) => `${t.id}|${t.path}|${t.play_count}|${t.loved ? 1 : 0}`);
      } finally { d.close(); }
    }
    const current = dbFacts(sqlite, db);
    downgradeToV3(sqlite, db);
    const v3 = dbFacts(sqlite, db);
    assert.equal(v3.version, 3);
    assert.ok(!v3.tables.includes('plays') && !v3.tables.includes('sqlite_sequence') && !v3.autoincrement, 'the fixture has the shipped v3 layout');
    assert.deepEqual([v3.tracks, v3.albums, v3.playlists, v3.items], [current.tracks, current.albums, current.playlists, current.items], 'fixture rows = the rows the app wrote');
    for (const f of readdirSync(dir)) if (/\.bak$|^system\.json|^riff\.log/.test(f)) rmSync(join(dir, f), { force: true });
    const audioPath = join(dir, 'audio.json');
    const audio = JSON.parse(readFileSync(audioPath, 'utf8'));
    delete audio.audio.shuffleMode; delete audio.audio.autoContinue;
    delete audio.headphones.crossfeed;
    for (const k of ['lastErrorKind', 'lastErrorTrackId', 'lastErrorPath', 'loading']) delete audio.player[k];
    audio.player.status = 'playing'; // 0.1.0 was usually closed (or killed) while playing
    writeFileSync(audioPath, JSON.stringify(audio));
    // ui.json with only the keys 0.1.0 knew; Spotify switched off — with a login still on disk
    writeFileSync(join(dir, 'ui.json'), JSON.stringify({ animations: true, autoEqMode: 'off', autoEqStrength: 0.6, columns: { album: true, no: true, year: true }, customCovers: false, density: 'compact', hotkeys: {}, lastPlaylistId: made.pl, mode: 'light', panels: { cover: true, right: true, sidebar: true, viz: true }, rightTab: 'eq', rightWidth: 460, sidebarWidth: 400, spotifyEnabled: false, spotifyList: 'saved', style: 'riso', view: 'playlist', wavePulse: 'strong' }, null, 2));
    writeFileSync(join(dir, 'window.json'), '{"x":-8,"y":-8,"width":2560,"height":1369,"maximized":true,"miniX":-1394,"miniY":562}');
    mkdirSync(join(dir, 'spotify'), { recursive: true });
    const token = JSON.stringify({ access_token: 'e2e-not-a-real-token', refresh_token: 'e2e-not-a-real-refresh', expires_at: 1, scope: 'user-library-read' });
    writeFileSync(join(dir, 'spotify', 'token.json'), token);
    const filesBefore = readdirSync(dir).sort();

    // ---- 3. first start of the new build
    riff = await launch({ data: dir });
    assert.equal(await riff.eval(() => window.__riffTest.api.getStartupError()), null, 'no startup error');
    const log1 = lastSession(riff);
    const said = (re) => log1.some((l) => re.test(l.msg));
    assert.ok(said(/backup before migration to v4/), 'a backup was made before migrating');
    assert.ok(said(/migrated to v4/) && said(/migrated to v5/), 'migrated v3 → v5');
    const bak = backups(dir);
    assert.equal(bak.length, 1, `one backup file: ${bak}`);
    // (looked at through a copy: the backup is a WAL-mode database, opening it — even read-only —
    // would put -shm / -wal files next to it in the data folder)
    copyFileSync(join(dir, bak[0]), join(SCRATCH, 'backup-copy.sqlite'));
    const bakFacts = dbFacts(sqlite, join(SCRATCH, 'backup-copy.sqlite'));
    assert.equal(bakFacts.version, 3, 'the backup is the database as it was (v3)');
    assert.equal(bakFacts.check, 'ok');
    assert.deepEqual([bakFacts.tracks, bakFacts.playlists, bakFacts.items], [v3.tracks, v3.playlists, v3.items], 'the backup holds every row');

    await riff.poll(() => riff.eval(() => window.__riffTest.useLibrary.getState().tracks.size), (n) => n === count, { what: 'library loaded' });
    const after = await libFacts(riff);
    assert.deepEqual(after.tracks, before.tracks, 'tracks: same ids, paths, play counts, ♥');
    assert.deepEqual(after.playlists, before.playlists, 'playlists: same ids, names, order, items (duplicates included)');
    const p = await P(riff);
    note('session', `${before.player.id} @ ${before.player.pos.toFixed(1)} s → ${p.id} @ ${p.pos.toFixed(1)} s ${p.status}`);
    assert.equal(p.status, 'paused', 'a session saved as "playing" is restored paused');
    assert.equal(p.id, made.cur);
    assert.ok(Math.abs(p.pos - before.player.pos) < 4, 'position restored');
    assert.deepEqual([p.volume, p.repeat, p.src, p.n], [0.65, 'all', made.pl, 4], 'volume, repeat and the play context');
    const cfg = await riff.eval(async () => { const { api, useSettings } = window.__riffTest; const s = useSettings.getState(); const hp = await api.getHeadphoneSettings(); return { audio: await api.getAudioSettings(), eq: await api.getEq(), hp: { enabled: hp.enabled, crossfeed: hp.crossfeed }, ui: [s.style, s.mode, s.density, s.spotifyEnabled, s.lastPlaylistId], dom: `${document.documentElement.dataset.style}/${document.documentElement.dataset.mode}`, sys: await api.getSystemSettings() }; });
    assert.deepEqual([cfg.audio.mode, cfg.audio.crossfadeMs, cfg.audio.replayGain, cfg.audio.rgPreamp], ['exclusive', 1500, 'auto', 10], 'audio settings carried over');
    assert.deepEqual([cfg.audio.shuffleMode, cfg.audio.autoContinue], ['random', false], 'new audio settings start at their quiet defaults');
    assert.deepEqual([cfg.eq.enabled, cfg.eq.preset, cfg.eq.preamp, cfg.eq.bands[0]], [true, 'Rock', -1.5, 4], 'EQ carried over');
    assert.deepEqual(cfg.hp, { enabled: false, crossfeed: 'off' }, 'headphone correction stays off');
    assert.deepEqual(cfg.ui, ['riso', 'light', 'compact', false, made.pl], 'look and layout carried over');
    assert.equal(cfg.dom, 'riso/light');
    assert.ok(!cfg.sys.globalHotkeys && !cfg.sys.closeToTray && !cfg.sys.trackNotifications && !cfg.sys.discord && !cfg.sys.autostart, 'every new Windows integration is off after an upgrade');

    // Spotify: switched off → not even looked at
    assert.ok(/отключ/i.test(await riff.eval(async () => { try { await window.__TAURI_INTERNALS__.invoke('spotify_status'); return 'on'; } catch (e) { return String(e); } })), 'the Spotify backend is disabled');

    // the new history works on the migrated database: listen to more than half of a 12 s track, then move on
    await riff.press('Space');
    await riff.poll(() => P(riff), (s) => s.status === 'playing' && s.id === made.cur && s.pos > before.player.pos + 6.5, { what: 'listened for 6.5 s more', timeout: 20_000 });
    await riff.eval(() => window.__riffTest.api.next());
    const stats = await riff.poll(() => riff.eval(() => window.__riffTest.api.historyStats('all')), (s) => s.plays >= 1, { what: 'a history row for the finished play', timeout: 10_000 });
    // … and that play (not the mere start of the next track) is what moves the old play count on
    const counts = await riff.poll(() => riff.eval(() => [...window.__riffTest.useLibrary.getState().tracks.values()].map((t) => `${t.id}:${t.playCount}`).filter((x) => !x.endsWith(':0')).sort()),
      (c) => c.includes(`${made.cur}:${PLAYS_BEFORE + 1}`), { what: `play count ${PLAYS_BEFORE} → ${PLAYS_BEFORE + 1}`, timeout: 5000 });
    assert.deepEqual(counts, [`${made.cur}:${PLAYS_BEFORE + 1}`, `${made.ids[3]}:2`].sort(), 'only the track that was really listened to gained a play');
    note('history', `${stats.plays} play(s), ${stats.seconds.toFixed(1)} s; play counts ${counts.join(', ')}`);
    await riff.eval(() => window.__riffTest.api.pause());
    errors.push(...await riff.takeErrors());
    const closing = Date.now();
    await riff.close({ keep: true });
    note('exit', `${Date.now() - closing} ms`);

    const migrated = dbFacts(sqlite, db);
    assert.equal(migrated.version, 5);
    assert.equal(migrated.check, 'ok');
    assert.ok(migrated.autoincrement && migrated.tables.includes('plays') && migrated.tables.includes('sqlite_sequence'), 'v5 layout');
    assert.equal(migrated.dirty, '0', 'clean shutdown recorded');
    assert.deepEqual([migrated.albums, migrated.playlists, migrated.items, migrated.nTracks], [v3.albums, v3.playlists, v3.items, v3.nTracks], 'albums, playlists and their items are byte-identical after the migration');
    assert.ok(migrated.plays >= 1, 'the play was written');
    assert.equal(readFileSync(join(dir, 'spotify', 'token.json'), 'utf8'), token, 'the stored Spotify login was not touched');
    assert.deepEqual(readdirSync(join(dir, 'spotify')), ['token.json'], 'nothing was created in data/spotify');
    assert.ok(!riff.log().some((l) => l.target.startsWith('riff_spotify') || l.target.startsWith('librespot')), 'no Spotify activity in the log');
    assert.equal(readFileSync(join(dir, 'window.json'), 'utf8').includes('"miniX":-1394'), true, 'window.json is left alone by a test instance');
    const added = readdirSync(dir).sort().filter((f) => !filesBefore.includes(f));
    note('new files in data/', added);
    assert.deepEqual(added.filter((f) => !/^(audio\.json\.bak|ui\.json\.bak|riff\.log|library\.sqlite(-wal|-shm|\.pre-v4-.*\.bak))$/.test(f)), [], 'only the expected files appeared');

    // ---- 4. second start: nothing to migrate, no second backup, same data
    riff = await launch({ data: dir });
    const log2 = lastSession(riff);
    assert.ok(!log2.some((l) => /migrated to|backup before migration|did not shut down cleanly/.test(l.msg)), `second start is quiet: ${log2.filter((l) => /library db/.test(l.msg)).map((l) => l.msg)}`);
    assert.deepEqual(backups(dir), bak, 'no second backup');
    await riff.poll(() => riff.eval(() => window.__riffTest.useLibrary.getState().tracks.size), (n) => n === count, { what: 'library loaded' });
    const again = await libFacts(riff);
    assert.deepEqual(again.playlists, before.playlists);
    assert.deepEqual(again.tracks.map((t) => t.split('|').slice(0, 2).join('|')), before.tracks.map((t) => t.split('|').slice(0, 2).join('|')), 'same ids and paths');
    assert.equal((await P(riff)).status, 'paused');
    errors.push(...await riff.takeErrors());
    assert.deepEqual(errors, [], 'no page errors in any run');
    assert.deepEqual(riff.log().filter((l) => l.level === 'ERROR'), [], 'no backend errors in any run');
  } finally {
    if (riff) await riff.close({ keep: false }).catch(() => {});
    if (dir && isInside(dir, E2E_DIR) && dir !== E2E_DIR) rmSync(dir, { recursive: true, force: true });
    rmSync(SCRATCH, { recursive: true, force: true });
  }
}, { ownInstance: true, timeout: 180_000 });
