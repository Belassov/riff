//! riff-library — Riff's music library backend: scanner (walkdir + lofty, parallel via rayon),
//! CUE sheets (virtual tracks), SQLite store (WAL), albums, playlists (+ M3U import/export),
//! cover thumbnails, play stats, waveform cache, F2K import, filesystem watcher.
//!
//! Entry point: [`Library`] (`Send + Sync`, share it as `Arc<Library>`).
//! - Writes go through one writer connection (`Mutex<Connection>`); reads use a second
//!   connection, so WAL lets `snapshot()`/`playlists()` run while a scan is writing.
//! - A scan reads tags without holding any DB lock; it only locks the writer for the final
//!   transaction. Only one scan runs at a time (`scan_lock`).
//! - `snapshot()` is cached (`Arc<LibrarySnapshot>`); structural changes invalidate it, while
//!   `set_loved`/`record_play` patch it in place.
//! - The library never emits UI events itself: the Tauri glue emits `library:changed` /
//!   `playlists:changed` after calling mutating methods.
//!
//! Module map: `db` (schema/migrations) · `scan` (walk/plan/read) · `store` (row writes, albums,
//! snapshot) · `cue` · `tags` · `albums` · `covers` · `playlists` · `f2k` · `watch` · `util` ·
//! `loudness` (computed ReplayGain) · `autoeq` (spectra → per-album tonal-balance curves).
//! See README.md for the schema and pipelines.

pub mod albums;
pub mod autoeq;
pub mod covers;
pub mod cue;
pub mod db;
pub mod f2k;
pub mod loudness;
pub mod mp4box;
pub mod playlists;
pub mod scan;
pub mod store;
pub mod tags;
pub mod util;
pub mod watch;

#[cfg(test)]
pub(crate) mod testutil;

pub use autoeq::{AnalysisJob, AnalysisTrack, AutoEqPick, TrackSpectrum};
pub use f2k::{F2kImportReport, F2kPlaylistReport};
pub use loudness::{LoudnessJob, LoudnessTrack, TrackLoudness};
pub use playlists::M3uImportStats;
pub use scan::ScanReport;
pub use watch::RootWatcher;

use anyhow::{anyhow, Result};
use covers::{ArtSource, CustomCovers};
use parking_lot::{Mutex, RwLock};
use rayon::prelude::*;
use riff_core::{LibrarySnapshot, Playlist, PlaylistId, ScanPhase, ScanProgress, Track, TrackDetails, TrackId};
use rusqlite::{params, Connection, OptionalExtension};
use scan::{ExistingRow, Job, Walked};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Instant;
use util::{key_under, path_key};

/// Where the library keeps its files. `Default` = riff_core::paths (portable data dir).
#[derive(Debug, Clone)]
pub struct LibraryPaths {
    pub db: PathBuf,
    pub covers_cache: PathBuf,
    pub custom_covers: PathBuf,
}

impl Default for LibraryPaths {
    fn default() -> Self {
        LibraryPaths {
            db: riff_core::paths::library_db(),
            covers_cache: riff_core::paths::covers_cache_dir(),
            custom_covers: riff_core::paths::custom_covers_dir(),
        }
    }
}

impl LibraryPaths {
    /// Everything inside one folder (tests, `riff-scan --db`).
    pub fn in_dir(dir: &Path) -> Self {
        LibraryPaths { db: dir.join("library.sqlite"), covers_cache: dir.join("covers"), custom_covers: dir.join("custom_covers") }
    }
}

/// What the audio engine needs to play a track.
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TrackSource {
    pub id: TrackId,
    pub path: PathBuf,
    /// CUE virtual track bounds (seconds in the image file). `cue_end = None` → play to EOF.
    pub cue_start: Option<f64>,
    pub cue_end: Option<f64>,
    pub duration: f64,
    pub codec: String,
    pub sample_rate: u32,
    pub rg_track_gain: Option<f32>,
    pub rg_album_gain: Option<f32>,
    pub rg_track_peak: Option<f32>,
    pub rg_album_peak: Option<f32>,
}

type SnapPair = (Arc<LibrarySnapshot>, Arc<HashMap<TrackId, usize>>);

struct SnapCache {
    snap: Arc<LibrarySnapshot>,
    index: Arc<HashMap<TrackId, usize>>,
}

pub struct Library {
    paths: LibraryPaths,
    write: Mutex<Connection>,
    read: Mutex<Connection>,
    snap: RwLock<Option<SnapCache>>,
    gen: AtomicU64,
    build_lock: Mutex<()>,
    scan_lock: Mutex<()>,
    custom: RwLock<Arc<CustomCovers>>,
    custom_on: AtomicBool,
    art_memo: Mutex<HashMap<(String, bool), Option<ArtSource>>>,
    /// Auto-EQ curves + overrides for the resolver (lazy; dropped on change).
    auto_eq: RwLock<Option<Arc<autoeq::AutoEqCache>>>,
}

/// Moved/renamed file detection. A new path (no DB row) whose single whole-file row is about to
/// be written takes over a vanished row (path gone, under a root that was walked) when the
/// extension and byte size are equal and the duration differs by < 1 s — unique matches only.
/// The old row's path is rewritten in place, so the following upsert updates it and the track
/// keeps its id, play count, loved flag and playlist membership. Returns the old path keys.
fn relink_moved(
    tx: &rusqlite::Transaction,
    rows: &[store::TrackRow],
    existing: &HashMap<String, Vec<ExistingRow>>,
    seen: &HashSet<&str>,
    walked_roots: &[String],
) -> Result<HashSet<String>> {
    let mut moved = HashSet::new();
    let ext = |k: &str| Path::new(k).extension().map(|e| e.to_string_lossy().into_owned()).unwrap_or_default();
    // (size, ext) → vanished candidates
    let mut cands: HashMap<(i64, String), Vec<(&String, &ExistingRow)>> = HashMap::new();
    for (k, rs) in existing {
        if seen.contains(k.as_str()) || rs.len() != 1 || rs[0].cue_index != 0 || !rs[0].in_library {
            continue;
        }
        if !walked_roots.iter().any(|r| key_under(k, r)) || Path::new(&rs[0].path).exists() {
            continue;
        }
        cands.entry((rs[0].size, ext(k))).or_default().push((k, &rs[0]));
    }
    if cands.is_empty() {
        return Ok(moved);
    }
    // count new rows per (size, ext) so ambiguous groups (e.g. two identical copies) are skipped
    let new_rows: Vec<&store::TrackRow> =
        rows.iter().filter(|r| r.cue_index == 0 && !existing.contains_key(&r.path_key)).collect();
    let mut per_sig: HashMap<(i64, String), usize> = HashMap::new();
    for r in &new_rows {
        *per_sig.entry((r.file_size as i64, ext(&r.path_key))).or_default() += 1;
    }
    let mut st = tx.prepare_cached("UPDATE tracks SET path=?2, path_key=?3, missing=0 WHERE id=?1")?;
    for r in new_rows {
        let sig = (r.file_size as i64, ext(&r.path_key));
        if per_sig.get(&sig) != Some(&1) {
            continue;
        }
        let Some(list) = cands.get(&sig) else { continue };
        let m: Vec<&(&String, &ExistingRow)> = list.iter().filter(|(_, e)| (e.duration - r.duration).abs() < 1.0).collect();
        if let [(old_key, e)] = m[..] {
            st.execute(params![e.id, r.path, r.path_key])?;
            log::info!("moved: {} → {}", e.path, r.path);
            moved.insert((*old_key).clone());
        }
    }
    Ok(moved)
}

fn progress_of(phase: ScanPhase, done: u64, total: u64, current: Option<String>) -> ScanProgress {
    ScanProgress { phase, done, total, current_path: current }
}

impl Library {
    /// Open (or create) the library at the default portable location.
    pub fn open_default() -> Result<Self> {
        Self::open(LibraryPaths::default())
    }

    /// Open (or create + migrate) a library. Creates the built-in auto playlists on first run.
    pub fn open(paths: LibraryPaths) -> Result<Self> {
        let write = db::open(&paths.db, true)?;
        let read = db::open(&paths.db, false)?;
        playlists::ensure_auto_playlists(&write)?;
        let custom_on = db::get_setting(&write, "custom_covers")?.map(|v| v != "0" && v != "false").unwrap_or(true);
        let custom = Arc::new(CustomCovers::load(&paths.custom_covers));
        Ok(Library {
            paths,
            write: Mutex::new(write),
            read: Mutex::new(read),
            snap: RwLock::new(None),
            gen: AtomicU64::new(1),
            build_lock: Mutex::new(()),
            scan_lock: Mutex::new(()),
            custom: RwLock::new(custom),
            custom_on: AtomicBool::new(custom_on),
            art_memo: Mutex::new(HashMap::new()),
            auto_eq: RwLock::new(None),
        })
    }

    pub fn paths(&self) -> &LibraryPaths {
        &self.paths
    }

    fn invalidate(&self) {
        self.gen.fetch_add(1, Ordering::SeqCst);
        *self.snap.write() = None;
        self.art_memo.lock().clear();
    }

    // ------------------------------------------------------------ settings & roots

    pub fn get_setting(&self, key: &str) -> Result<Option<String>> {
        db::get_setting(&self.read.lock(), key)
    }

    /// Set (`Some`) or delete (`None`) a setting. `custom_covers` = "1"/"0" toggles stylized covers.
    pub fn set_setting(&self, key: &str, value: Option<&str>) -> Result<()> {
        db::set_setting(&self.write.lock(), key, value)?;
        if key == "custom_covers" {
            self.custom_on.store(value.map(|v| v != "0" && v != "false").unwrap_or(true), Ordering::SeqCst);
            self.invalidate();
        }
        Ok(())
    }

    /// Library roots (folders being indexed).
    pub fn roots(&self) -> Result<Vec<String>> {
        Ok(self.get_setting("roots")?.and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default())
    }

    /// Replace the roots. Does not scan — call `rescan` afterwards.
    pub fn set_roots(&self, roots: &[String]) -> Result<()> {
        let mut clean: Vec<String> = Vec::new();
        for r in roots {
            let r = r.trim().trim_end_matches(['\\', '/']).to_string();
            let r = if r.ends_with(':') { format!("{r}\\") } else { r };
            if !r.is_empty() && !clean.iter().any(|c| path_key(c) == path_key(&r)) {
                clean.push(r);
            }
        }
        db::set_setting(&self.write.lock(), "roots", Some(&serde_json::to_string(&clean)?))?;
        self.invalidate();
        Ok(())
    }

    fn under_roots(&self, key: &str, root_keys: &[String]) -> bool {
        let _ = self;
        root_keys.iter().any(|r| key_under(key, r))
    }

    // ------------------------------------------------------------ scan

    /// Incremental (or full) scan of the stored roots.
    pub fn rescan(&self, full: bool, progress: impl Fn(ScanProgress) + Sync) -> Result<ScanReport> {
        let roots = self.roots()?;
        self.scan(&roots, full, progress)
    }

    /// Scan `roots` (also used as the in-library set: tracks outside them leave the library).
    /// `full = true` rereads tags of every file; otherwise only new/changed files are read.
    /// Blocks the calling thread (run it on a worker thread); reads stay available meanwhile.
    pub fn scan(&self, roots: &[String], full: bool, progress: impl Fn(ScanProgress) + Sync) -> Result<ScanReport> {
        let _guard = self.scan_lock.lock();
        let t0 = Instant::now();
        let mut rep = ScanReport { full, ..Default::default() };
        progress(progress_of(ScanPhase::Walking, 0, 0, None));
        let walked = scan::walk(roots, &|n| progress(progress_of(ScanPhase::Walking, n, 0, None)));
        let plans = scan::plan_cues(&walked);
        rep.walk_ms = t0.elapsed().as_millis() as u64;
        rep.audio_files = walked.audio.len();
        rep.cue_sheets = plans.sheets_total;
        rep.cue_image_sheets = plans.image_sheets;
        rep.cue_images = plans.by_image.len();
        rep.unresolved_cues = plans.unresolved.clone();
        let root_keys: Vec<String> = roots.iter().map(|r| path_key(r)).collect();

        // existing rows
        let existing = self.existing_rows()?;

        // diff
        let mut jobs: Vec<Job> = Vec::new();
        let mut revive: Vec<i64> = Vec::new();
        let mut seen: HashSet<&str> = HashSet::with_capacity(walked.audio.len());
        for f in &walked.audio {
            seen.insert(f.key.as_str());
            let job = match plans.by_image.get(&f.key) {
                Some(p) => Job::Image(f.clone(), p.clone()),
                None => Job::Normal(f.clone()),
            };
            let ex = existing.get(&f.key);
            if !full && scan::is_unchanged(&job, ex) {
                rep.unchanged += 1;
                for r in ex.into_iter().flatten() {
                    if r.missing || !r.in_library {
                        revive.push(r.id);
                    }
                }
            } else {
                jobs.push(job);
            }
        }

        // read tags in parallel
        let t1 = Instant::now();
        let total = jobs.len() as u64;
        let done = AtomicU64::new(0);
        progress(progress_of(ScanPhase::Reading, 0, total, None));
        let rows: Vec<Vec<store::TrackRow>> = jobs
            .par_iter()
            .map(|j| {
                let art = scan::wants_embedded_art(&walked.images, &j.file().dir);
                let r = scan::build_rows(j, art, true);
                let d = done.fetch_add(1, Ordering::Relaxed) + 1;
                if d.is_multiple_of(25) || d == total {
                    progress(progress_of(ScanPhase::Reading, d, total, Some(j.file().path_s.clone())));
                }
                r
            })
            .collect();
        rep.read_files = jobs.len();
        rep.read_ms = t1.elapsed().as_millis() as u64;

        // write
        let t2 = Instant::now();
        {
            let mut conn = self.write.lock();
            let tx = conn.transaction()?;
            let flat: Vec<store::TrackRow> = rows.into_iter().flatten().collect();
            // moved/renamed files take over their old row (keeps id, stats, playlist membership)
            let moved = relink_moved(&tx, &flat, &existing, &seen, &walked.walked_roots)?;
            rep.moved = moved.len();
            let (a, u) = store::upsert_tracks(&tx, &flat)?;
            rep.added = a;
            rep.updated = u;
            // stale rows of re-read paths (cue added/removed/changed)
            let mut stale: Vec<i64> = Vec::new();
            for j in &jobs {
                let Some(ex) = existing.get(&j.file().key) else { continue };
                match j {
                    Job::Normal(_) => stale.extend(ex.iter().filter(|r| r.cue_index != 0).map(|r| r.id)),
                    Job::Image(_, p) => {
                        let want: HashSet<i64> = p.spans.iter().map(|s| s.track.number.max(1) as i64).collect();
                        stale.extend(ex.iter().filter(|r| !want.contains(&r.cue_index)).map(|r| r.id));
                    }
                }
            }
            store::delete_tracks(&tx, &stale)?;
            rep.removed += stale.len();
            {
                let mut st = tx.prepare_cached("UPDATE tracks SET missing=0, in_library=1 WHERE id=?1")?;
                for id in &revive {
                    st.execute([id])?;
                }
            }
            // vanished files / files outside roots
            let precious = store::precious_ids(&tx)?;
            let mut del: Vec<i64> = Vec::new();
            {
                let mut miss = tx.prepare_cached("UPDATE tracks SET missing=?2 WHERE id=?1")?;
                let mut out_lib = tx.prepare_cached("UPDATE tracks SET in_library=0 WHERE id=?1")?;
                for (key, rs) in &existing {
                    if seen.contains(key.as_str()) || moved.contains(key.as_str()) {
                        continue;
                    }
                    for r in rs {
                        if r.in_library {
                            if self.under_roots(key, &walked.walked_roots) {
                                if precious.contains(&r.id) {
                                    if !r.missing {
                                        miss.execute(params![r.id, true])?;
                                        rep.marked_missing += 1;
                                    }
                                } else {
                                    del.push(r.id);
                                }
                            } else if !self.under_roots(key, &root_keys) {
                                if precious.contains(&r.id) {
                                    out_lib.execute([r.id])?;
                                } else {
                                    del.push(r.id);
                                }
                            } // else: root offline → leave untouched
                        } else {
                            let exists = Path::new(&r.path).is_file();
                            if !exists && !precious.contains(&r.id) {
                                del.push(r.id);
                            } else if exists == r.missing {
                                miss.execute(params![r.id, !exists])?;
                            }
                        }
                    }
                }
            }
            store::delete_tracks(&tx, &del)?;
            rep.removed += del.len();
            rep.write_ms = t2.elapsed().as_millis() as u64;
            let t3 = Instant::now();
            (rep.albums_total, rep.albums_changed) = store::rebuild_albums(&tx, &walked.images)?;
            rep.albums_ms = t3.elapsed().as_millis() as u64;
            tx.commit()?;
            rep.tracks_total = conn.query_row("SELECT COUNT(*) FROM tracks", [], |r| r.get::<_, i64>(0))? as usize;
            rep.cue_tracks = conn.query_row("SELECT COUNT(*) FROM tracks WHERE cue_index>0", [], |r| r.get::<_, i64>(0))? as usize;
        }
        self.invalidate();
        rep.total_ms = t0.elapsed().as_millis() as u64;
        progress(progress_of(ScanPhase::Done, total, total, None));
        log::info!(
            "scan done: {} files, {} read, {} unchanged, +{} ~{} -{} ({} ms)",
            rep.audio_files,
            rep.read_files,
            rep.unchanged,
            rep.added,
            rep.updated,
            rep.removed,
            rep.total_ms
        );
        Ok(rep)
    }

    fn existing_rows(&self) -> Result<HashMap<String, Vec<ExistingRow>>> {
        let conn = self.read.lock();
        let mut st = conn.prepare(
            "SELECT id, path_key, cue_index, file_mtime, file_size, cue_sig, missing, in_library, path, duration FROM tracks",
        )?;
        let mut out: HashMap<String, Vec<ExistingRow>> = HashMap::new();
        let mut rows = st.query([])?;
        while let Some(r) = rows.next()? {
            out.entry(r.get(1)?).or_default().push(ExistingRow {
                id: r.get(0)?,
                cue_index: r.get(2)?,
                mtime: r.get(3)?,
                size: r.get(4)?,
                cue_sig: r.get(5)?,
                missing: r.get(6)?,
                in_library: r.get(7)?,
                path: r.get(8)?,
                duration: r.get(9)?,
            });
        }
        Ok(out)
    }

    fn ids_for_key(&self, key: &str) -> Result<Vec<(TrackId, i64)>> {
        let conn = self.read.lock();
        let mut st = conn.prepare_cached("SELECT id, cue_index FROM tracks WHERE path_key=?1 ORDER BY cue_index")?;
        let v = st.query_map([key], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<rusqlite::Result<_>>()?;
        Ok(v)
    }

    /// Expand dropped paths into audio files in order (folders recursively, sorted by path;
    /// a `.cue` expands to the files it references).
    fn expand_paths(paths: &[PathBuf]) -> Vec<PathBuf> {
        let mut out: Vec<PathBuf> = Vec::new();
        let push = |p: PathBuf, out: &mut Vec<PathBuf>| {
            let k = path_key(&p.to_string_lossy());
            if !out.iter().any(|x| path_key(&x.to_string_lossy()) == k) {
                out.push(p);
            }
        };
        for p in paths {
            let p = util::absolutize(p);
            if p.is_dir() {
                let mut files: Vec<PathBuf> = walkdir::WalkDir::new(&p)
                    .sort_by_file_name()
                    .into_iter()
                    .filter_map(|e| e.ok())
                    .filter(|e| e.file_type().is_file() && util::is_audio(e.path()))
                    .map(|e| e.into_path())
                    .collect();
                files.sort_by_key(|f| f.to_string_lossy().to_lowercase());
                for f in files {
                    push(f, &mut out);
                }
            } else if util::is_cue(&p) {
                let Ok(sheet) = cue::read_cue(&p) else { continue };
                let mut w = Walked::default();
                if let Some(d) = p.parent() {
                    w.add_dir_listing(d);
                }
                let dir_audio: Vec<PathBuf> = w.audio.iter().map(|f| f.path.clone()).collect();
                for f in &sheet.files {
                    if let Some(img) = cue::resolve_file(&p, &f.name, sheet.files.len() == 1, &dir_audio) {
                        push(img, &mut out);
                    }
                }
            } else if util::is_audio(&p) && p.is_file() {
                push(p, &mut out);
            }
        }
        out
    }

    /// Index specific files (not yet in the DB). Tracks outside the roots get `in_library = 0`.
    fn index_files(&self, files: &[PathBuf]) -> Result<usize> {
        if files.is_empty() {
            return Ok(0);
        }
        let mut w = Walked::default();
        let mut dirs: Vec<PathBuf> = files.iter().filter_map(|f| f.parent().map(|d| d.to_path_buf())).collect();
        dirs.sort();
        dirs.dedup();
        for d in &dirs {
            w.add_dir_listing(d);
        }
        let plans = scan::plan_cues(&w);
        let root_keys: Vec<String> = self.roots()?.iter().map(|r| path_key(r)).collect();
        let jobs: Vec<Job> = files
            .iter()
            .filter_map(|f| {
                let wf = scan::WalkFile::from_path(f)?;
                Some(match plans.by_image.get(&wf.key) {
                    Some(p) => Job::Image(wf, p.clone()),
                    None => Job::Normal(wf),
                })
            })
            .collect();
        let rows: Vec<store::TrackRow> = jobs
            .par_iter()
            .flat_map_iter(|j| {
                let art = scan::wants_embedded_art(&w.images, &j.file().dir);
                let in_lib = self.under_roots(&j.file().key, &root_keys);
                scan::build_rows(j, art, in_lib)
            })
            .collect();
        {
            let mut conn = self.write.lock();
            let tx = conn.transaction()?;
            store::upsert_tracks(&tx, &rows)?;
            // a file that turned out to be a CUE image must not keep a whole-file row
            for j in &jobs {
                if let Job::Image(f, _) = j {
                    let ids: Vec<i64> = tx
                        .prepare_cached("SELECT id FROM tracks WHERE path_key=?1 AND cue_index=0")?
                        .query_map([&f.key], |r| r.get(0))?
                        .collect::<rusqlite::Result<_>>()?;
                    store::delete_tracks(&tx, &ids)?;
                }
            }
            store::rebuild_albums(&tx, &w.images)?;
            tx.commit()?;
        }
        self.invalidate();
        Ok(rows.len())
    }

    /// Files/folders dropped from Explorer → indexed if new → track ids in drop order.
    ///
    /// Decision: files outside the library roots are indexed with `in_library = false`: they are
    /// part of `snapshot().tracks` (so playlists/queue can show and play them) but not of any
    /// album, so they don't appear in the library view or the "all" auto playlist. A later scan
    /// that covers them (roots changed) turns them into normal library tracks with the same ids.
    pub fn import_paths(&self, paths: &[PathBuf]) -> Result<Vec<TrackId>> {
        let files = Self::expand_paths(paths);
        let mut new_files = Vec::new();
        for f in &files {
            if self.ids_for_key(&path_key(&f.to_string_lossy()))?.is_empty() {
                new_files.push(f.clone());
            }
        }
        self.index_files(&new_files)?;
        let mut out = Vec::new();
        for f in &files {
            let ids = self.ids_for_key(&path_key(&f.to_string_lossy()))?;
            let has_cue = ids.iter().any(|(_, c)| *c > 0);
            out.extend(ids.into_iter().filter(|(_, c)| !has_cue || *c > 0).map(|(id, _)| id));
        }
        Ok(out)
    }

    // ------------------------------------------------------------ snapshot & tracks

    fn root_list(&self) -> Vec<String> {
        self.roots().unwrap_or_default()
    }

    /// Snapshot version: changes whenever the snapshot content changes (invalidation or in-place
    /// patch). The glue uses it to cache the serialized JSON.
    pub fn generation(&self) -> u64 {
        self.gen.load(Ordering::SeqCst)
    }

    fn cache(&self) -> Result<SnapPair> {
        if let Some(c) = self.snap.read().as_ref() {
            return Ok((c.snap.clone(), c.index.clone()));
        }
        let _b = self.build_lock.lock();
        if let Some(c) = self.snap.read().as_ref() {
            return Ok((c.snap.clone(), c.index.clone()));
        }
        let gen = self.gen.load(Ordering::SeqCst);
        let custom = self.custom.read().clone();
        let roots = self.root_list();
        let snap = {
            let conn = self.read.lock();
            store::load_snapshot(&conn, roots, self.custom_on.load(Ordering::SeqCst).then_some(&*custom))?
        };
        let index: HashMap<TrackId, usize> = snap.tracks.iter().enumerate().map(|(i, t)| (t.id, i)).collect();
        let (snap, index) = (Arc::new(snap), Arc::new(index));
        if self.gen.load(Ordering::SeqCst) == gen {
            *self.snap.write() = Some(SnapCache { snap: snap.clone(), index: index.clone() });
        }
        Ok((snap, index))
    }

    /// Full library snapshot (cached; cheap to call repeatedly).
    pub fn snapshot(&self) -> Result<Arc<LibrarySnapshot>> {
        Ok(self.cache()?.0)
    }

    pub fn track(&self, id: TrackId) -> Result<Option<Track>> {
        let (s, idx) = self.cache()?;
        Ok(idx.get(&id).map(|i| s.tracks[*i].clone()))
    }

    /// Patch one cached track in place (no full rebuild).
    fn patch_track(&self, id: TrackId, f: impl FnOnce(&mut Track)) {
        let mut g = self.snap.write();
        // Also makes a snapshot being built concurrently (from pre-patch rows) not get cached.
        self.gen.fetch_add(1, Ordering::SeqCst);
        if let Some(c) = g.as_mut() {
            if let Some(i) = c.index.get(&id).copied() {
                f(&mut Arc::make_mut(&mut c.snap).tracks[i]);
            }
        }
    }

    /// Everything the engine needs to open the track.
    pub fn resolve_source(&self, id: TrackId) -> Result<Option<TrackSource>> {
        Ok(self.track(id)?.map(|t| TrackSource {
            id,
            path: PathBuf::from(&t.path),
            cue_start: t.cue_start,
            cue_end: t.cue_end,
            duration: t.duration,
            codec: t.codec,
            sample_rate: t.sample_rate,
            rg_track_gain: t.rg_track_gain,
            rg_album_gain: t.rg_album_gain,
            rg_track_peak: t.rg_track_peak,
            rg_album_peak: t.rg_album_peak,
        }))
    }

    /// Track + all raw tags (re-read from the file) + file size/mtime.
    pub fn track_details(&self, id: TrackId) -> Result<TrackDetails> {
        let track = self.track(id)?.ok_or_else(|| anyhow!("track not found: {id}"))?;
        let p = Path::new(&track.path);
        let mut tags = tags::read_raw_tags(p);
        let (cue_path, cue_index): (Option<String>, i64) = self.read.lock().query_row(
            "SELECT cue_path, cue_index FROM tracks WHERE id=?1",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        if let Some(c) = cue_path {
            tags.insert("CUESHEET_FILE".into(), vec![c]);
            tags.insert("CUESHEET_TRACK".into(), vec![cue_index.to_string()]);
        }
        let (mtime, size, _) = util::file_stat(p).unwrap_or((0, 0, 0));
        Ok(TrackDetails { track, tags, file_size: size, modified_at: mtime })
    }

    pub fn set_loved(&self, id: TrackId, loved: bool) -> Result<()> {
        self.write.lock().execute("UPDATE tracks SET loved=?2 WHERE id=?1", params![id, loved])?;
        self.patch_track(id, |t| t.loved = loved);
        Ok(())
    }

    /// Count a play: `play_count += 1`, `last_played = now`.
    pub fn record_play(&self, id: TrackId) -> Result<()> {
        let now = util::now_ms();
        self.write.lock().execute("UPDATE tracks SET play_count=play_count+1, last_played=?2 WHERE id=?1", params![id, now])?;
        self.patch_track(id, |t| {
            t.play_count += 1;
            t.last_played = Some(now);
        });
        Ok(())
    }

    // ------------------------------------------------------------ waveforms

    pub fn get_waveform(&self, id: TrackId) -> Result<Option<Vec<f32>>> {
        let b: Option<Vec<u8>> =
            self.read.lock().query_row("SELECT peaks FROM waveforms WHERE track_id=?1", [id], |r| r.get(0)).optional()?;
        Ok(b.map(|b| b.as_chunks::<4>().0.iter().map(|c| f32::from_le_bytes([c[0], c[1], c[2], c[3]])).collect()))
    }

    pub fn put_waveform(&self, id: TrackId, peaks: &[f32]) -> Result<()> {
        let b: Vec<u8> = peaks.iter().flat_map(|v| v.to_le_bytes()).collect();
        self.write.lock().execute(
            "INSERT INTO waveforms(track_id, peaks) VALUES(?1,?2) ON CONFLICT(track_id) DO UPDATE SET peaks=excluded.peaks",
            params![id, b],
        )?;
        Ok(())
    }

    // ------------------------------------------------------------ covers

    /// Which source a cover key resolves to (memoized; respects the `custom_covers` setting).
    /// The key itself says whether it is a custom cover (`…-c<hash>`, see
    /// `store::custom_cover_key`), so a URL always maps to the same image.
    pub fn cover_source(&self, key: &str) -> Option<ArtSource> {
        let custom_on = store::is_custom_cover_key(key);
        let mk = (key.to_string(), custom_on);
        if let Some(v) = self.art_memo.lock().get(&mk) {
            return v.clone();
        }
        let id: i64 = key.strip_prefix('a')?.split('-').next()?.parse().ok()?;
        let info = store::album_art_info(&self.read.lock(), id).ok().flatten();
        let src = info.and_then(|i| {
            let custom = if custom_on { self.custom.read().lookup(&i.artist, &i.title).map(ArtSource::Custom) } else { None };
            custom.or(i.art_path.map(|p| ArtSource::File(p.into()))).or(i.art_track.map(|p| ArtSource::Embedded(p.into())))
        });
        self.art_memo.lock().insert(mk, src.clone());
        src
    }

    /// Cover thumbnail for `cover_key` at ≥ `size` px (bucketed, cached on disk).
    /// Returns `(mime, bytes)`; `None` = no art (UI draws a placeholder).
    pub fn cover_bytes(&self, key: &str, size: u32) -> Option<(String, Vec<u8>)> {
        let src = self.cover_source(key)?;
        covers::cached_thumb(&self.paths.covers_cache, key, &src, size).map(|b| ("image/jpeg".to_string(), b))
    }

    /// Pre-generate `size` thumbnails for every album cover (e.g. after a scan, on a background
    /// thread; report as `ScanPhase::Covers`). Uses at most 4 threads (huge scans need RAM).
    pub fn warm_covers(&self, size: u32, progress: impl Fn(ScanProgress) + Sync) -> Result<usize> {
        let keys: Vec<String> = self.snapshot()?.albums.iter().filter_map(|a| a.cover_key.clone()).collect();
        let total = keys.len() as u64;
        let done = AtomicU64::new(0);
        let pool = rayon::ThreadPoolBuilder::new().num_threads(4).build()?;
        let ok = pool.install(|| {
            keys.par_iter()
                .filter(|k| {
                    let r = self.cover_bytes(k, size).is_some();
                    let d = done.fetch_add(1, Ordering::Relaxed) + 1;
                    progress(progress_of(ScanPhase::Covers, d, total, None));
                    r
                })
                .count()
        });
        progress(progress_of(ScanPhase::Done, total, total, None));
        Ok(ok)
    }

    /// Delete cached thumbnails whose album cover key is gone (art changed → new key, album
    /// removed) plus leftover temp files, so `covers/` does not grow forever.
    /// Returns `(files, bytes)` removed. Custom-cover masters (`covers/custom/`) are kept.
    pub fn prune_cover_cache(&self) -> Result<(usize, u64)> {
        let valid: HashSet<String> = {
            let c = self.read.lock();
            let mut st = c.prepare("SELECT cover_key FROM albums")?;
            let v = st.query_map([], |r| r.get::<_, String>(0))?.collect::<rusqlite::Result<_>>()?;
            v
        };
        let (mut n, mut bytes) = (0usize, 0u64);
        let Ok(rd) = std::fs::read_dir(&self.paths.covers_cache) else { return Ok((0, 0)) };
        for e in rd.flatten() {
            let name = e.file_name().to_string_lossy().into_owned();
            let Ok(m) = e.metadata() else { continue };
            if !m.is_file() {
                continue;
            }
            // `<a12-deadbeef>[-c1234abcd][-c]-<bucket>.jpg` → base key = first two '-' parts
            let base: String = name.splitn(3, '-').take(2).collect::<Vec<_>>().join("-");
            let stale = name.contains(".tmp") || (name.ends_with(".jpg") && !valid.contains(&base));
            if stale && std::fs::remove_file(e.path()).is_ok() {
                n += 1;
                bytes += m.len();
            }
        }
        if n > 0 {
            log::info!("cover cache: removed {n} stale files ({} KB)", bytes / 1024);
        }
        Ok((n, bytes))
    }

    /// Reload the custom covers index (after files in `custom_covers/` changed).
    pub fn reload_custom_covers(&self) {
        *self.custom.write() = Arc::new(CustomCovers::load(&self.paths.custom_covers));
        let _ = std::fs::remove_dir_all(self.paths.covers_cache.join("custom"));
        if let Ok(rd) = std::fs::read_dir(&self.paths.covers_cache) {
            for e in rd.flatten() {
                if e.file_name().to_string_lossy().contains("-c-") {
                    let _ = std::fs::remove_file(e.path());
                }
            }
        }
        self.invalidate();
    }

    // ------------------------------------------------------------ playlists

    pub fn playlists(&self) -> Result<Vec<Playlist>> {
        playlists::list(&self.read.lock())
    }

    pub fn create_playlist(&self, name: &str, track_ids: &[TrackId]) -> Result<Playlist> {
        let mut c = self.write.lock();
        let tx = c.transaction()?;
        let p = playlists::create(&tx, name, track_ids, None)?;
        tx.commit()?;
        Ok(p)
    }

    pub fn rename_playlist(&self, id: &str, name: &str) -> Result<()> {
        playlists::rename(&self.write.lock(), id, name)
    }

    pub fn delete_playlist(&self, id: &str) -> Result<()> {
        playlists::delete(&self.write.lock(), id)
    }

    pub fn set_playlist_tracks(&self, id: &str, track_ids: &[TrackId]) -> Result<()> {
        let mut c = self.write.lock();
        let tx = c.transaction()?;
        playlists::set_tracks(&tx, id, track_ids)?;
        tx.commit()?;
        Ok(())
    }

    pub fn set_playlist_order(&self, ids: &[PlaylistId]) -> Result<()> {
        let mut c = self.write.lock();
        let tx = c.transaction()?;
        playlists::set_order(&tx, ids)?;
        tx.commit()?;
        Ok(())
    }

    pub fn set_playlist_eq_preset(&self, id: &str, preset: Option<&str>) -> Result<()> {
        playlists::set_eq_preset(&self.write.lock(), id, preset)
    }

    /// Import `.m3u`/`.m3u8` files as new playlists (unknown files are indexed on the fly).
    pub fn import_playlist_files(&self, paths: &[PathBuf]) -> Result<Vec<Playlist>> {
        paths.iter().map(|p| self.import_m3u(p, None, None).map(|x| x.0)).collect()
    }

    /// Import one playlist file. `name`/`eq_preset` override what the file says.
    pub fn import_m3u(&self, path: &Path, name: Option<&str>, eq_preset: Option<&str>) -> Result<(Playlist, M3uImportStats)> {
        let text = playlists::decode_playlist_bytes(&std::fs::read(path)?);
        let m = playlists::parse_m3u(&text, path.parent().unwrap_or(Path::new(".")));
        let mut stats = M3uImportStats { entries: m.entries.len(), ..Default::default() };
        // index files that exist but are unknown
        let mut unknown = Vec::new();
        for e in &m.entries {
            if self.ids_for_key(&path_key(&e.path.to_string_lossy()))?.is_empty() && e.path.is_file() {
                unknown.push(e.path.clone());
            }
        }
        stats.indexed = unknown.len();
        self.import_paths(&unknown)?;
        let mut ids = Vec::new();
        for e in &m.entries {
            let rows = self.ids_for_key(&path_key(&e.path.to_string_lossy()))?;
            if rows.is_empty() {
                stats.not_found.push(e.path.to_string_lossy().into_owned());
                continue;
            }
            stats.matched += 1;
            match e.cue_index {
                Some(ci) => ids.extend(rows.iter().filter(|r| r.1 == ci).map(|r| r.0)),
                None => match rows.iter().find(|r| r.1 == 0) {
                    Some(r) => ids.push(r.0),
                    None => ids.extend(rows.iter().map(|r| r.0)),
                },
            }
        }
        let name = name
            .map(|s| s.to_string())
            .or(m.name.clone())
            .unwrap_or_else(|| util::stem(path));
        let pl = {
            let mut c = self.write.lock();
            let tx = c.transaction()?;
            let p = playlists::create(&tx, &name, &ids, eq_preset)?;
            tx.commit()?;
            p
        };
        Ok((pl, stats))
    }

    /// Write a playlist (normal or auto) as `.m3u8`.
    pub fn export_playlist(&self, id: &str, path: &Path) -> Result<()> {
        let pl = playlists::get(&self.read.lock(), id)?.ok_or_else(|| anyhow!("playlist not found: {id}"))?;
        let (snap, idx) = self.cache()?;
        let ids = match pl.kind {
            riff_core::PlaylistKind::Normal => pl.track_ids.clone(),
            riff_core::PlaylistKind::Auto => playlists::auto_rule_ids(&snap, pl.rule.as_deref().unwrap_or("")),
        };
        let tracks: Vec<Track> = ids.iter().filter_map(|i| idx.get(i).map(|x| snap.tracks[*x].clone())).collect();
        let cue_idx: HashMap<TrackId, i64> = {
            let conn = self.read.lock();
            let mut st = conn.prepare("SELECT id, cue_index FROM tracks WHERE cue_index>0")?;
            let v = st.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<rusqlite::Result<_>>()?;
            v
        };
        let text = playlists::format_m3u8(&pl.name, &tracks, |t| cue_idx.get(&t.id).copied());
        let mut bytes = vec![0xEF, 0xBB, 0xBF];
        bytes.extend_from_slice(text.as_bytes());
        std::fs::write(path, bytes)?;
        Ok(())
    }
}

#[cfg(test)]
mod tests;
