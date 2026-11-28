//! Row-level DB operations shared by scan / import / snapshot:
//! - `TrackRow` + `upsert_tracks` (insert or update by `(path_key, cue_index)`, keeping id and stats)
//! - `retire_tracks` — the only path through which scans / imports drop rows: rows that a
//!   playlist, stats or an override reference (`precious_ids`) are kept out of the library instead
//!   of being deleted
//! - `delete_tracks` (unconditional; also drops playlist items, waveforms and track overrides,
//!   unlinks history rows)
//! - `rebuild_albums` (regroup all present tracks, diff-write `albums`, fix `tracks.album_id`;
//!   folder art only for folders that were enumerated in this run — `ArtScope`)
//! - `load_snapshot` (tracks + albums → `LibrarySnapshot`)

use crate::albums::{group_albums, AlbumInput};
use crate::covers::{pick_folder_art, pick_front, CustomCovers, ImageEntry};
use crate::util::{fnv64, path_key};
use anyhow::Result;
use riff_core::{Album, LibrarySnapshot, Track, TrackId};
use rusqlite::{params, Connection, OptionalExtension};
use std::collections::HashMap;
use std::path::Path;

/// Everything the scanner writes for one track row.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct TrackRow {
    pub path: String,
    pub path_key: String,
    pub cue_index: i64,
    pub cue_path: Option<String>,
    pub cue_sig: Option<String>,
    pub cue_start: Option<f64>,
    pub cue_end: Option<f64>,
    pub dir: String,
    pub title: String,
    pub artist: String,
    pub album_artist: String,
    pub album: String,
    pub track_no: Option<u32>,
    pub disc_no: Option<u32>,
    pub year: Option<i32>,
    pub genre: String,
    pub duration: f64,
    pub codec: String,
    pub lossless: bool,
    pub sample_rate: u32,
    pub bit_depth: Option<u32>,
    pub channels: u32,
    pub bitrate: Option<u32>,
    pub has_art: bool,
    pub rg_track_gain: Option<f32>,
    pub rg_album_gain: Option<f32>,
    pub rg_track_peak: Option<f32>,
    pub rg_album_peak: Option<f32>,
    pub added_at: i64,
    pub in_library: bool,
    pub file_mtime: i64,
    pub file_size: u64,
}

/// Insert or update rows by `(path_key, cue_index)`. Ids, stats and analysis results of existing
/// rows are kept; loudness / spectrum / waveform are dropped only when the audio really changed
/// (file mtime or size, or the cue bounds). Returns `(added, updated)`.
pub fn upsert_tracks(conn: &Connection, rows: &[TrackRow]) -> Result<(usize, usize)> {
    let mut exists =
        conn.prepare_cached("SELECT id, file_mtime, file_size, cue_start, cue_end FROM tracks WHERE path_key=?1 AND cue_index=?2")?;
    let mut st = conn.prepare_cached(
        "INSERT INTO tracks (path, path_key, cue_index, cue_path, cue_sig, cue_start, cue_end, dir, title, artist,
            album_artist, album, track_no, disc_no, year, genre, duration, codec, lossless, sample_rate, bit_depth,
            channels, bitrate, has_art, rg_track_gain, rg_album_gain, rg_track_peak, rg_album_peak, added_at,
            in_library, file_mtime, file_size, missing)
         VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19,?20,?21,?22,?23,?24,?25,?26,?27,?28,?29,?30,?31,?32,0)
         ON CONFLICT(path_key, cue_index) DO UPDATE SET
            path=excluded.path, cue_path=excluded.cue_path, cue_sig=excluded.cue_sig, cue_start=excluded.cue_start,
            cue_end=excluded.cue_end, dir=excluded.dir, title=excluded.title, artist=excluded.artist,
            album_artist=excluded.album_artist, album=excluded.album, track_no=excluded.track_no,
            disc_no=excluded.disc_no, year=excluded.year, genre=excluded.genre, duration=excluded.duration,
            codec=excluded.codec, lossless=excluded.lossless, sample_rate=excluded.sample_rate,
            bit_depth=excluded.bit_depth, channels=excluded.channels, bitrate=excluded.bitrate,
            has_art=excluded.has_art, rg_track_gain=excluded.rg_track_gain, rg_album_gain=excluded.rg_album_gain,
            rg_track_peak=excluded.rg_track_peak, rg_album_peak=excluded.rg_album_peak,
            in_library=max(tracks.in_library, excluded.in_library),
            loudness_at=CASE WHEN tracks.file_mtime=excluded.file_mtime AND tracks.file_size=excluded.file_size
                AND tracks.cue_start IS excluded.cue_start AND tracks.cue_end IS excluded.cue_end
                THEN tracks.loudness_at ELSE NULL END,
            spectrum_ver=CASE WHEN tracks.file_mtime=excluded.file_mtime AND tracks.file_size=excluded.file_size
                AND tracks.cue_start IS excluded.cue_start AND tracks.cue_end IS excluded.cue_end
                THEN tracks.spectrum_ver ELSE NULL END,
            file_mtime=excluded.file_mtime, file_size=excluded.file_size, missing=0",
    )?;
    let mut wf = conn.prepare_cached("DELETE FROM waveforms WHERE track_id=?1")?;
    let (mut added, mut updated) = (0, 0);
    type Old = (i64, i64, i64, Option<f64>, Option<f64>);
    for r in rows {
        let old: Option<Old> = exists
            .query_row(params![r.path_key, r.cue_index], |x| Ok((x.get(0)?, x.get(1)?, x.get(2)?, x.get(3)?, x.get(4)?)))
            .optional()?;
        st.execute(params![
            r.path,
            r.path_key,
            r.cue_index,
            r.cue_path,
            r.cue_sig,
            r.cue_start,
            r.cue_end,
            r.dir,
            r.title,
            r.artist,
            r.album_artist,
            r.album,
            r.track_no,
            r.disc_no,
            r.year,
            r.genre,
            r.duration,
            r.codec,
            r.lossless,
            r.sample_rate,
            r.bit_depth,
            r.channels,
            r.bitrate,
            r.has_art,
            r.rg_track_gain,
            r.rg_album_gain,
            r.rg_track_peak,
            r.rg_album_peak,
            r.added_at,
            r.in_library,
            r.file_mtime,
            r.file_size as i64,
        ])?;
        match old {
            Some((id, mtime, size, cs, ce)) => {
                updated += 1;
                // the audio changed → the waveform is stale (a re-read of an unchanged file keeps it)
                if mtime != r.file_mtime || size != r.file_size as i64 || cs != r.cue_start || ce != r.cue_end {
                    wf.execute([id])?;
                }
            }
            None => added += 1,
        }
    }
    Ok((added, updated))
}

/// Delete tracks together with everything that hangs off them, in the caller's transaction:
/// playlist items, waveform, track-level Auto-EQ override (loudness and spectrum are columns of
/// the row). History rows (`plays`) are kept but unlinked (`track_id = 0`): the listened time
/// still counts. Ids are never handed out again (AUTOINCREMENT, migration v5), so nothing that
/// still holds a deleted id — a saved queue, an analysis job in flight — can hit another track.
///
/// This is the *unconditional* delete (explicit user action, or rows already known not to be
/// precious). Automatic clean-up goes through [`retire_tracks`].
pub fn delete_tracks(conn: &Connection, ids: &[TrackId]) -> Result<()> {
    let mut a = conn.prepare_cached("DELETE FROM tracks WHERE id=?1")?;
    let mut b = conn.prepare_cached("DELETE FROM playlist_items WHERE track_id=?1")?;
    let mut c = conn.prepare_cached("DELETE FROM waveforms WHERE track_id=?1")?;
    let mut d = conn.prepare_cached("UPDATE plays SET track_id=0 WHERE track_id=?1")?;
    let mut e = conn.prepare_cached("DELETE FROM eq_overrides WHERE kind='track' AND id=?1")?;
    for id in ids {
        a.execute([id])?;
        b.execute([id])?;
        c.execute([id])?;
        d.execute([id])?;
        e.execute([id])?;
    }
    Ok(())
}

/// The one path through which the scanner / importer drops rows it no longer wants (stale cue
/// tracks, a whole-file row of a file that became a cue image, vanished files …).
/// Rows in `precious` are **never deleted**: they only leave the library view (`in_library = 0`)
/// and stay resolvable for the playlists / stats / overrides that reference them — whether their
/// file is `missing` is tracked separately. Everything else is deleted with its dependents.
/// Returns `(deleted, retired)` (`retired` counts rows whose state changed).
pub fn retire_tracks(conn: &Connection, ids: &[TrackId], precious: &std::collections::HashSet<TrackId>) -> Result<(usize, usize)> {
    let mut retire = conn.prepare_cached("UPDATE tracks SET in_library=0 WHERE id=?1 AND in_library=1")?;
    let mut del: Vec<TrackId> = Vec::new();
    let mut retired = 0;
    for id in ids {
        if precious.contains(id) {
            retired += retire.execute([id])?;
        } else {
            del.push(*id);
        }
    }
    delete_tracks(conn, &del)?;
    Ok((del.len(), retired))
}

/// Track ids that must survive automatic deletion: referenced by a playlist, carrying stats
/// (play count, ♥), or carrying a track-level Auto-EQ override.
pub fn precious_ids(conn: &Connection) -> Result<std::collections::HashSet<TrackId>> {
    let mut st = conn.prepare(
        "SELECT DISTINCT track_id FROM playlist_items
         UNION SELECT id FROM tracks WHERE play_count>0 OR loved=1
         UNION SELECT id FROM eq_overrides WHERE kind='track'",
    )?;
    let v = st.query_map([], |r| r.get::<_, i64>(0))?.collect::<rusqlite::Result<_>>()?;
    Ok(v)
}

/// List images of one folder (used when the walk did not cover it).
pub fn list_dir_images(dir: &Path) -> Vec<ImageEntry> {
    let Ok(rd) = std::fs::read_dir(dir) else { return vec![] };
    rd.filter_map(|e| e.ok())
        .filter_map(|e| {
            let p = e.path();
            if !crate::util::is_image(&p) {
                return None;
            }
            let m = e.metadata().ok()?;
            m.is_file().then(|| ImageEntry { path: p, size: m.len(), mtime: m.modified().map(crate::util::to_ms).unwrap_or(0) })
        })
        .collect()
}

#[derive(Debug, Clone, PartialEq)]
struct AlbumRowDb {
    id: i64,
    title: String,
    artist: String,
    year: Option<i32>,
    dir: String,
    art_path: Option<String>,
    art_track: Option<String>,
    cover_key: String,
    track_ids: String,
}

/// What a run knows about folder images (see [`rebuild_albums`]).
pub struct ArtScope<'a> {
    /// dir key → images found there in this run.
    pub images: &'a HashMap<String, Vec<ImageEntry>>,
    /// Was this folder (path key) enumerated completely in this run? Then a folder without an
    /// entry in `images` really has no images. Folders that were not looked at (an import that
    /// listed only the dropped files' folders, an offline root, a directory that failed to list)
    /// answer `false`.
    pub covered: &'a (dyn Fn(&str) -> bool + 'a),
}

/// Regroup all present tracks into albums.
///
/// Folder art is only re-decided for albums whose folders were enumerated in this run
/// (`scope.covered`). An existing album whose folders were *not* looked at keeps its stored
/// `art_path` / `art_track` / `cover_key` — importing one outside file, a root that is offline or
/// a sub-folder that failed to list must not make covers disappear. Only a NEW album in such a
/// folder gets its folder listed on demand (a few `read_dir` calls, not one per album).
///
/// Album rows whose tracks are all `missing` are kept (so the album returns with the same id,
/// cover key and Auto-EQ override when the files come back); a row nothing points at any more
/// is deleted together with its computed curve and override.
/// Returns `(albums, changed)` where `changed` counts album rows/track album ids written.
pub fn rebuild_albums(conn: &Connection, scope: &ArtScope) -> Result<(usize, usize)> {
    let images = scope.images;
    let mut inputs = Vec::new();
    let mut cur_album: HashMap<TrackId, i64> = HashMap::new();
    let mut track_sig: HashMap<String, (i64, i64)> = HashMap::new();
    {
        let mut st = conn.prepare(
            "SELECT id, path, dir, title, artist, album_artist, album, disc_no, track_no, year, has_art, album_id,
                    file_mtime, file_size
             FROM tracks WHERE missing=0",
        )?;
        let mut rows = st.query([])?;
        while let Some(r) = rows.next()? {
            let id: i64 = r.get(0)?;
            let path: String = r.get(1)?;
            cur_album.insert(id, r.get(11)?);
            track_sig.insert(path.clone(), (r.get(12)?, r.get(13)?));
            inputs.push(AlbumInput {
                id,
                path,
                dir: r.get(2)?,
                title: r.get(3)?,
                artist: r.get(4)?,
                album_artist: r.get(5)?,
                album: r.get(6)?,
                disc_no: r.get(7)?,
                track_no: r.get(8)?,
                year: r.get(9)?,
                has_art: r.get(10)?,
            });
        }
    }
    let groups = group_albums(&inputs);

    let mut existing: HashMap<String, AlbumRowDb> = HashMap::new();
    {
        let mut st = conn.prepare("SELECT id, key, title, artist, year, dir, art_path, art_track, cover_key, track_ids FROM albums")?;
        let mut rows = st.query([])?;
        while let Some(r) = rows.next()? {
            existing.insert(
                r.get(1)?,
                AlbumRowDb {
                    id: r.get(0)?,
                    title: r.get(2)?,
                    artist: r.get(3)?,
                    year: r.get(4)?,
                    dir: r.get(5)?,
                    art_path: r.get(6)?,
                    art_track: r.get(7)?,
                    cover_key: r.get(8)?,
                    track_ids: r.get(9)?,
                },
            );
        }
    }

    // parent dir key → child dir keys that contain images (for artwork sub-folders)
    let mut children: HashMap<String, Vec<String>> = HashMap::new();
    for k in images.keys() {
        if let Some(p) = Path::new(k).parent() {
            children.entry(p.to_string_lossy().into_owned()).or_default().push(k.clone());
        }
    }
    let mut listed: HashMap<String, Vec<ImageEntry>> = HashMap::new();
    let mut imgs_of = |dir: &str| -> Vec<ImageEntry> {
        let k = path_key(dir);
        if let Some(v) = images.get(&k) {
            return v.clone();
        }
        if (scope.covered)(&k) {
            return vec![]; // enumerated in this run: it has no images
        }
        listed.entry(k).or_insert_with(|| list_dir_images(Path::new(dir))).clone()
    };

    let mut ins = conn.prepare_cached(
        "INSERT INTO albums(key, title, artist, year, dir, art_path, art_track, cover_key, track_ids) VALUES(?1,?2,?3,?4,?5,?6,?7,'',?8)",
    )?;
    let mut upd = conn.prepare_cached(
        "UPDATE albums SET title=?2, artist=?3, year=?4, dir=?5, art_path=?6, art_track=?7, cover_key=?8, track_ids=?9 WHERE id=?1",
    )?;
    let mut set_album = conn.prepare_cached("UPDATE tracks SET album_id=?2 WHERE id=?1")?;
    let mut keep_keys = std::collections::HashSet::new();
    let mut changed = 0usize;
    for g in &groups {
        let known = existing.get(&g.key);
        // Were all folders of this album enumerated in this run?
        let covered = (scope.covered)(&path_key(&g.dir)) && g.dirs.iter().all(|d| (scope.covered)(&path_key(d)));
        // `None` = not looked at in this run → the stored art stands; else (folder image, art track)
        let decided: Option<(Option<ImageEntry>, Option<String>)> = match known {
            Some(_) if !covered => None,
            _ => {
                // folder art: album folder first, then disc folders
                let mut art: Option<ImageEntry> = pick_folder_art(&imgs_of(&g.dir)).cloned();
                if art.is_none() {
                    for d in &g.dirs {
                        if let Some(a) = pick_folder_art(&imgs_of(d)) {
                            art = Some(a.clone());
                            break;
                        }
                    }
                }
                if art.is_none() && g.art_track.is_none() {
                    // artwork sub-folders (Covers/, Artwork/, Scans/ …) of the album folder (walk data only)
                    let mut subs: Vec<&String> = children.get(&path_key(&g.dir)).map(|v| v.iter().collect()).unwrap_or_default();
                    subs.sort();
                    for sk in subs {
                        if let Some(a) = images.get(sk).and_then(|v| pick_front(v)) {
                            art = Some(a.clone());
                            break;
                        }
                    }
                }
                let art_track = if art.is_none() { g.art_track.clone() } else { None };
                Some((art, art_track))
            }
        };
        // (art_path, art_track, cover key to keep as is)
        let (art_path, art_track, keep_key): (Option<String>, Option<String>, Option<String>) = match (&decided, known) {
            (None, Some(e)) => (e.art_path.clone(), e.art_track.clone(), Some(e.cover_key.clone())),
            (Some((art, at)), _) => (art.as_ref().map(|a| a.path.to_string_lossy().into_owned()), at.clone(), None),
            (None, None) => (None, None, None),
        };
        let sig = match &decided {
            Some((Some(a), _)) => fnv64(&[a.path.to_string_lossy().as_bytes(), &a.size.to_le_bytes(), &a.mtime.to_le_bytes()]),
            Some((None, Some(t))) => {
                let (m, s) = track_sig.get(t).copied().unwrap_or((0, 0));
                fnv64(&[t.as_bytes(), &m.to_le_bytes(), &s.to_le_bytes()])
            }
            _ => fnv64(&[g.key.as_bytes()]),
        };
        let ids_s = g.track_ids.iter().map(|i| i.to_string()).collect::<Vec<_>>().join(",");
        keep_keys.insert(g.key.clone());
        let id = match known {
            Some(e) => e.id,
            None => {
                changed += 1;
                ins.execute(params![g.key, g.title, g.artist, g.year, g.dir, art_path, art_track, ids_s])?;
                conn.last_insert_rowid()
            }
        };
        let row = AlbumRowDb {
            id,
            title: g.title.clone(),
            artist: g.artist.clone(),
            year: g.year,
            dir: g.dir.clone(),
            art_path,
            art_track,
            cover_key: keep_key.unwrap_or_else(|| format!("a{id}-{:08x}", (sig ^ (sig >> 32)) as u32)),
            track_ids: ids_s,
        };
        if existing.get(&g.key) != Some(&row) {
            changed += 1;
            upd.execute(params![
                row.id,
                row.title,
                row.artist,
                row.year,
                row.dir,
                row.art_path,
                row.art_track,
                row.cover_key,
                row.track_ids
            ])?;
        }
        for t in &g.track_ids {
            if cur_album.get(t) != Some(&id) {
                changed += 1;
                set_album.execute(params![t, id])?;
            }
        }
    }
    // Albums without present tracks: a row that track rows (all `missing` by now) still point at
    // is kept — it is not part of the snapshot, and the album gets the same id, cover key and
    // override back when its files return. A row nothing points at is deleted with its
    // dependents (computed curve, user override); its id is never handed out again.
    let mut referenced = conn.prepare_cached("SELECT 1 FROM tracks WHERE album_id=?1 LIMIT 1")?;
    let mut del = conn.prepare_cached("DELETE FROM albums WHERE id=?1")?;
    let mut del_eq = conn.prepare_cached("DELETE FROM album_eq WHERE album_id=?1")?;
    let mut del_ov = conn.prepare_cached("DELETE FROM eq_overrides WHERE kind<>'track' AND id=?1")?;
    for (k, e) in &existing {
        if keep_keys.contains(k) || referenced.exists([e.id])? {
            continue;
        }
        changed += 1;
        del.execute([e.id])?;
        del_eq.execute([e.id])?;
        del_ov.execute([e.id])?;
    }
    Ok((groups.len(), changed))
}

/// Cover key of an album whose art comes from a custom cover file: base key + `-c` + hash of the
/// file identity (path, size, mtime).
pub fn custom_cover_key(base: &str, file: &Path) -> String {
    let (m, s, _) = crate::util::file_stat(file).unwrap_or((0, 0, 0));
    let h = fnv64(&[file.to_string_lossy().to_lowercase().as_bytes(), &s.to_le_bytes(), &m.to_le_bytes()]);
    format!("{base}-c{:08x}", (h ^ (h >> 32)) as u32)
}

/// True when a cover key was produced by [`custom_cover_key`].
pub fn is_custom_cover_key(key: &str) -> bool {
    key.rsplit_once('-').is_some_and(|(_, tail)| tail.len() == 9 && tail.starts_with('c') && tail[1..].chars().all(|c| c.is_ascii_hexdigit()))
}

/// Per-album info used for covers.
#[derive(Debug, Clone)]
pub struct AlbumArtInfo {
    pub title: String,
    pub artist: String,
    pub art_path: Option<String>,
    pub art_track: Option<String>,
}

pub fn album_art_info(conn: &Connection, id: i64) -> Result<Option<AlbumArtInfo>> {
    Ok(conn
        .query_row("SELECT title, artist, art_path, art_track FROM albums WHERE id=?1", [id], |r| {
            Ok(AlbumArtInfo { title: r.get(0)?, artist: r.get(1)?, art_path: r.get(2)?, art_track: r.get(3)? })
        })
        .optional()?)
}

/// ReplayGain columns fall back to the computed loudness (`rg_calc_*`) when the file has no tags.
pub const TRACK_COLS: &str = "id, path, cue_start, cue_end, title, artist, album_artist, album, album_id, track_no,
    disc_no, year, genre, duration, codec, lossless, sample_rate, bit_depth, channels, bitrate,
    COALESCE(rg_track_gain, rg_calc_track_gain), COALESCE(rg_album_gain, rg_calc_album_gain),
    COALESCE(rg_track_peak, rg_calc_track_peak), COALESCE(rg_album_peak, rg_calc_album_peak),
    play_count, last_played, added_at, loved, missing, in_library";

/// Map a row selected with `TRACK_COLS` to a Track (cover_key filled by the caller).
pub fn track_from_row(r: &rusqlite::Row) -> rusqlite::Result<(Track, bool)> {
    Ok((
        Track {
            id: r.get(0)?,
            path: r.get(1)?,
            cue_start: r.get(2)?,
            cue_end: r.get(3)?,
            title: r.get(4)?,
            artist: r.get(5)?,
            album_artist: r.get(6)?,
            album: r.get(7)?,
            album_id: r.get(8)?,
            track_no: r.get(9)?,
            disc_no: r.get(10)?,
            year: r.get(11)?,
            genre: r.get(12)?,
            duration: r.get(13)?,
            codec: r.get(14)?,
            lossless: r.get(15)?,
            sample_rate: r.get(16)?,
            bit_depth: r.get(17)?,
            channels: r.get(18)?,
            bitrate: r.get(19)?,
            cover_key: None,
            rg_track_gain: r.get(20)?,
            rg_album_gain: r.get(21)?,
            rg_track_peak: r.get(22)?,
            rg_album_peak: r.get(23)?,
            play_count: r.get(24)?,
            last_played: r.get(25)?,
            added_at: r.get(26)?,
            loved: r.get(27)?,
            missing: r.get(28)?,
        },
        r.get::<_, bool>(29)?,
    ))
}

/// Build the full snapshot. Albums only list present in-library tracks; albums without any are
/// omitted. All track rows (also out-of-library imports and missing files) are included so
/// playlists can resolve them. `custom` = custom covers index when the setting is on.
pub fn load_snapshot(conn: &Connection, roots: Vec<String>, custom: Option<&CustomCovers>) -> Result<LibrarySnapshot> {
    // albums → cover keys
    struct A {
        album: Album,
        has_art: bool,
        ids: String,
    }
    let mut albums: HashMap<i64, A> = HashMap::new();
    {
        let mut st = conn.prepare("SELECT id, title, artist, year, art_path, art_track, cover_key, track_ids FROM albums")?;
        let mut rows = st.query([])?;
        while let Some(r) = rows.next()? {
            let id: i64 = r.get(0)?;
            let title: String = r.get(1)?;
            let artist: String = r.get(2)?;
            let art_path: Option<String> = r.get(4)?;
            let art_track: Option<String> = r.get(5)?;
            let ck: String = r.get(6)?;
            // A custom cover gets its own key (`<key>-c<hash of file>`) so toggling the setting or
            // replacing the file changes the URL (thumbnails are served `immutable`).
            let custom_file = custom.and_then(|c| c.lookup(&artist, &title));
            let has_art = custom_file.is_some() || art_path.is_some() || art_track.is_some();
            let ck = match &custom_file {
                Some(p) => custom_cover_key(&ck, p),
                None => ck,
            };
            albums.insert(
                id,
                A {
                    album: Album { id, title, artist, year: r.get(3)?, cover_key: has_art.then_some(ck), track_ids: vec![] },
                    has_art,
                    ids: r.get(7)?,
                },
            );
        }
    }
    let mut tracks = Vec::with_capacity(10_000);
    let mut present: HashMap<TrackId, ()> = HashMap::with_capacity(10_000);
    {
        let mut st = conn.prepare(&format!("SELECT {TRACK_COLS} FROM tracks ORDER BY id"))?;
        let mut rows = st.query([])?;
        while let Some(r) = rows.next()? {
            let (mut t, in_lib) = track_from_row(r)?;
            if let Some(a) = albums.get(&t.album_id) {
                if a.has_art {
                    t.cover_key = a.album.cover_key.clone();
                }
            }
            if in_lib && !t.missing {
                present.insert(t.id, ());
            }
            tracks.push(t);
        }
    }
    let mut out_albums: Vec<Album> = albums
        .into_values()
        .filter_map(|mut a| {
            a.album.track_ids =
                a.ids.split(',').filter_map(|s| s.parse::<i64>().ok()).filter(|id| present.contains_key(id)).collect();
            (!a.album.track_ids.is_empty()).then_some(a.album)
        })
        .collect();
    out_albums.sort_by_key(|a| a.id);
    Ok(LibrarySnapshot { tracks, albums: out_albums, roots })
}
