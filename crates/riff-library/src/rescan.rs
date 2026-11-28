//! `Library::scan` / `rescan` / `import_paths`: the write side of the scanner pipeline (see
//! `scan.rs` for the walk / plan / read side) and moved-file detection.
//!
//! Rules that protect the user's data (playlists, play counts, ♥, overrides):
//! - **Unknown is not deleted.** Rows under a directory that failed to list, rows of a file whose
//!   metadata or tags could not be read, and virtual tracks of an image whose cue sheet could not
//!   be read are left exactly as they are for this scan. A row is only treated as vanished when
//!   the walk did not see its file AND a direct look confirms the file is not there.
//! - **Every automatic deletion goes through `store::retire_tracks`**: a row that a playlist,
//!   stats or an override reference is never deleted — it is marked `missing` (file gone) or
//!   taken out of the library view (`in_library = 0`: stale cue track, file outside the roots)
//!   and comes back with the same id when it is wanted again.
//! - File-system calls (existence checks) are made before the write transaction, never inside it.

use crate::scan::{self, ExistingRow, Job, ScanCancelled, ScanIo, Walked, RETRY_MTIME};
use crate::store::{self, ArtScope};
use crate::tags::ReadStatus;
use crate::util::{self, key_under, path_key};
use crate::{cue, fsguard, progress_of, Library, ScanReport};
use anyhow::Result;
use rayon::prelude::*;
use riff_core::{ScanPhase, ScanProgress, TrackId};
use rusqlite::{params, OptionalExtension};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Instant;

/// Two cue positions closer than this are the same INDEX (1 frame = 1/75 s).
const CUE_START_EPS: f64 = 0.01;

/// Library setting: the one-time re-read of duration-0 rows through ffmpeg has run (`ffprobe.rs`).
const PROBE_RETRY_KEY: &str = "ffprobe_retry";
const PROBE_RETRY_DONE: &str = "1";

fn ext_of(key: &str) -> String {
    Path::new(key).extension().map(|e| e.to_string_lossy().into_owned()).unwrap_or_default()
}

/// What identifies a recording when its file shows up at another path.
#[derive(Debug, Clone, PartialEq)]
struct Ident {
    title: String,
    artist: String,
    album: String,
    /// The album is the folder-name fallback (no album tag) → it changes with the folder.
    album_fallback: bool,
    mtime: i64,
    /// Title/artist look like real tags (not the file-name fallback).
    tagged: bool,
}

impl Ident {
    fn new(title: &str, artist: &str, album: &str, dir: &str, path: &str, mtime: i64) -> Self {
        let n = |s: &str| s.trim().to_lowercase();
        let (title, artist, album) = (n(title), n(artist), n(album));
        Ident {
            tagged: !artist.is_empty() || title != n(&util::stem(Path::new(path))),
            album_fallback: album == n(&scan::album_folder_name(dir)),
            title,
            artist,
            album,
            mtime,
        }
    }

    fn of_row(r: &store::TrackRow) -> Self {
        Ident::new(&r.title, &r.artist, &r.album, &r.dir, &r.path, r.file_mtime)
    }

    fn of_db(conn: &rusqlite::Connection, id: TrackId) -> Result<Option<Self>> {
        Ok(conn
            .prepare_cached("SELECT title, artist, album, dir, path, file_mtime FROM tracks WHERE id=?1")?
            .query_row([id], |r| {
                Ok(Ident::new(
                    &r.get::<_, String>(0)?,
                    &r.get::<_, String>(1)?,
                    &r.get::<_, String>(2)?,
                    &r.get::<_, String>(3)?,
                    &r.get::<_, String>(4)?,
                    r.get(5)?,
                ))
            })
            .optional()?)
    }

    /// Same recording? With real tags: title and artist equal, and the album too unless one side
    /// only has the folder-name fallback. Without tags there is nothing to compare, so the file
    /// itself must be untouched: equal modification time (renames, moves and Explorer copies keep
    /// it; an unrelated file of the same length does not have it).
    fn same(&self, other: &Ident) -> bool {
        if self.tagged != other.tagged {
            return false;
        }
        if self.tagged {
            self.title == other.title && self.artist == other.artist && (self.album_fallback || other.album_fallback || self.album == other.album)
        } else {
            self.mtime > 0 && self.mtime == other.mtime
        }
    }
}

/// Moved/renamed file detection. A new path (no DB row) whose single whole-file row is about to
/// be written takes over a vanished row (file really gone, under a root that was walked) when
/// - extension and byte size are equal and the duration differs by < 1 s, **and**
/// - it is the same recording by [`Ident::same`] (tags equal when there are tags, else equal
///   mtime) — size + duration alone match unrelated WAV/DSF files of the same length, **and**
/// - the match is unique in both directions; across two different library roots additionally
///   nothing else with that size + extension may have vanished or appeared.
///
/// The old row's path is rewritten in place, so the following upsert updates it and the track
/// keeps its id, play count, loved flag and playlist membership. Returns the old path keys.
fn relink_moved(
    tx: &rusqlite::Transaction,
    rows: &[store::TrackRow],
    existing: &HashMap<String, Vec<ExistingRow>>,
    gone: &HashSet<&str>,
    root_keys: &[String],
) -> Result<HashSet<String>> {
    let mut moved = HashSet::new();
    // (size, ext) → vanished candidates
    let mut cands: HashMap<(i64, String), Vec<(&String, &ExistingRow)>> = HashMap::new();
    for (k, rs) in existing {
        if !gone.contains(k.as_str()) || rs.len() != 1 || rs[0].cue_index != 0 || !rs[0].in_library {
            continue;
        }
        cands.entry((rs[0].size, ext_of(k))).or_default().push((k, &rs[0]));
    }
    if cands.is_empty() {
        return Ok(moved);
    }
    let new_rows: Vec<&store::TrackRow> = rows
        .iter()
        .filter(|r| r.cue_index == 0 && r.file_mtime != RETRY_MTIME && !existing.contains_key(&r.path_key))
        .collect();
    let mut per_sig: HashMap<(i64, String), usize> = HashMap::new();
    for r in &new_rows {
        *per_sig.entry((r.file_size as i64, ext_of(&r.path_key))).or_default() += 1;
    }
    let root_of = |k: &str| root_keys.iter().position(|r| key_under(k, r));
    let mut idents: HashMap<TrackId, Option<Ident>> = HashMap::new();
    // new row → its single matching candidate; candidate → number of new rows claiming it
    let mut pairs: Vec<(&store::TrackRow, &String, &ExistingRow)> = Vec::new();
    let mut claims: HashMap<TrackId, usize> = HashMap::new();
    for r in new_rows {
        let sig = (r.file_size as i64, ext_of(&r.path_key));
        let Some(list) = cands.get(&sig) else { continue };
        let me = Ident::of_row(r);
        let mut hits: Vec<(&String, &ExistingRow)> = Vec::new();
        for (k, e) in list {
            if (e.duration - r.duration).abs() >= 1.0 {
                continue;
            }
            let old = match idents.entry(e.id) {
                std::collections::hash_map::Entry::Occupied(o) => o.into_mut(),
                std::collections::hash_map::Entry::Vacant(v) => v.insert(Ident::of_db(tx, e.id)?),
            };
            if old.as_ref().is_some_and(|old| old.same(&me)) {
                hits.push((*k, *e));
            }
        }
        for (_, e) in &hits {
            *claims.entry(e.id).or_default() += 1;
        }
        if let [(k, e)] = hits[..] {
            pairs.push((r, k, e));
        }
    }
    let mut st = tx.prepare_cached("UPDATE tracks SET path=?2, path_key=?3, missing=0 WHERE id=?1")?;
    for (r, old_key, e) in pairs {
        if claims.get(&e.id) != Some(&1) {
            continue; // two new files could both be this one (identical copies): ambiguous
        }
        if root_of(old_key) != root_of(&r.path_key) {
            let sig = (r.file_size as i64, ext_of(&r.path_key));
            if per_sig.get(&sig) != Some(&1) || cands.get(&sig).map(|l| l.len()) != Some(1) {
                log::info!("not re-linking across library roots (not unique): {} → {}", e.path, r.path);
                continue;
            }
        }
        st.execute(params![e.id, r.path, r.path_key])?;
        log::info!("moved: {} → {}", e.path, r.path);
        moved.insert(old_key.clone());
    }
    Ok(moved)
}

/// The other half of move detection: a copy-then-delete (or a move the watcher saw as two
/// scans). The copy was indexed by an earlier scan as an ordinary new track without stats; now
/// the original — a row with playlist entries / plays / ♥ — vanishes. Instead of leaving the
/// original `missing` forever next to a stat-less twin, the original takes over the copy's path
/// (same rules as [`relink_moved`]) and the twin row is dropped. Returns the old path keys.
fn merge_into_copies(
    tx: &rusqlite::Transaction,
    existing: &HashMap<String, Vec<ExistingRow>>,
    seen: &HashSet<&str>,
    gone: &HashSet<&str>,
    skip: &HashSet<String>,
    precious: &HashSet<TrackId>,
    root_keys: &[String],
) -> Result<HashSet<String>> {
    let mut merged = HashSet::new();
    // vanished rows worth saving: whole-file, in the library, precious
    let lost: Vec<(&String, &ExistingRow)> = existing
        .iter()
        .filter(|(k, rs)| {
            gone.contains(k.as_str()) && !skip.contains(k.as_str()) && rs.len() == 1 && rs[0].cue_index == 0 && rs[0].in_library && precious.contains(&rs[0].id)
        })
        .map(|(k, rs)| (k, &rs[0]))
        .collect();
    if lost.is_empty() {
        return Ok(merged);
    }
    let mut lost_per_sig: HashMap<(i64, String), usize> = HashMap::new();
    for (k, e) in &lost {
        *lost_per_sig.entry((e.size, ext_of(k))).or_default() += 1;
    }
    // present whole-file rows without anything to lose, by (size, ext)
    let mut copies: HashMap<(i64, String), Vec<(&String, &ExistingRow)>> = HashMap::new();
    for (k, rs) in existing {
        if !seen.contains(k.as_str()) || rs.len() != 1 || rs[0].cue_index != 0 || !rs[0].in_library || rs[0].missing || precious.contains(&rs[0].id) {
            continue;
        }
        let sig = (rs[0].size, ext_of(k));
        if lost_per_sig.contains_key(&sig) {
            copies.entry(sig).or_default().push((k, &rs[0]));
        }
    }
    let root_of = |k: &str| root_keys.iter().position(|r| key_under(k, r));
    let mut pairs: Vec<(&String, &ExistingRow, &ExistingRow)> = Vec::new();
    let mut claims: HashMap<TrackId, usize> = HashMap::new();
    for (old_key, e) in &lost {
        let sig = (e.size, ext_of(old_key));
        let Some(list) = copies.get(&sig) else { continue };
        let Some(me) = Ident::of_db(tx, e.id)? else { continue };
        let mut hits: Vec<&ExistingRow> = Vec::new();
        for (_, x) in list {
            if (x.duration - e.duration).abs() < 1.0 && Ident::of_db(tx, x.id)?.is_some_and(|c| c.same(&me)) {
                hits.push(*x);
            }
        }
        for x in &hits {
            *claims.entry(x.id).or_default() += 1;
        }
        if let [x] = hits[..] {
            if root_of(old_key) != root_of(&path_key(&x.path)) && (lost_per_sig.get(&sig) != Some(&1) || list.len() != 1) {
                continue;
            }
            pairs.push((old_key, e, x));
        }
    }
    let mut take = tx.prepare_cached("UPDATE tracks SET path=?2, path_key=?3, dir=?4, missing=0, in_library=1 WHERE id=?1")?;
    for (old_key, e, x) in pairs {
        if claims.get(&x.id) != Some(&1) {
            continue;
        }
        // the twin has nothing to lose (not precious) → drop it, then the original moves in
        store::delete_tracks(tx, &[x.id])?;
        take.execute(params![e.id, x.path, path_key(&x.path), util::parent_str(&x.path)])?;
        log::info!("moved (found as an existing copy): {} → {}", e.path, x.path);
        merged.insert(old_key.clone());
    }
    Ok(merged)
}

/// A cue sheet was edited so that TRACK numbers shifted (a track removed or inserted): rows are
/// keyed by `(path, TRACK number)`, so updating in place would hand every later track's id — and
/// with it playlist entries, play counts and ♥ — to a different piece of music. Rows therefore
/// follow their audio: an old row whose INDEX 01 position still exists in the new sheet under
/// another number is renumbered before the upsert. A row that sits on a number that is needed
/// and whose own position is gone is parked on a negative `cue_index` (never a TRACK number);
/// the stale-row pass then retires it like any other stale row.
fn follow_cue_renumbering(tx: &rusqlite::Transaction, rows: &[ExistingRow], plan: &scan::CuePlan) -> Result<()> {
    let old: Vec<&ExistingRow> = rows.iter().filter(|r| r.cue_index != 0).collect();
    if old.is_empty() {
        return Ok(());
    }
    // new TRACK number → the old row that holds the same audio position (each row used once)
    let mut target: HashMap<TrackId, i64> = HashMap::new();
    let mut taken: HashSet<i64> = HashSet::new();
    for sp in &plan.spans {
        let j = sp.track.number.max(1) as i64;
        if !taken.insert(j) {
            continue; // duplicate TRACK number in the sheet
        }
        let close = |r: &&&ExistingRow| r.cue_start.is_some_and(|s| (s - sp.start).abs() < CUE_START_EPS) && !target.contains_key(&r.id);
        // prefer the row that already has this number
        let hit = old.iter().filter(close).find(|r| r.cue_index == j).or_else(|| old.iter().find(close));
        if let Some(r) = hit {
            target.insert(r.id, j);
        }
    }
    let movers: Vec<(&ExistingRow, i64)> = old.iter().filter_map(|r| target.get(&r.id).filter(|j| **j != r.cue_index).map(|j| (*r, *j))).collect();
    if movers.is_empty() {
        return Ok(());
    }
    let wanted: HashSet<i64> = movers.iter().map(|m| m.1).collect();
    // rows in the way: on a number a mover needs, and not keeping that number themselves
    let displaced: Vec<&ExistingRow> = old.iter().filter(|r| wanted.contains(&r.cue_index) && target.get(&r.id) != Some(&r.cue_index)).copied().collect();
    let mut park = tx.prepare_cached("UPDATE tracks SET cue_index=-id WHERE id=?1")?;
    for r in displaced.iter().copied().chain(movers.iter().map(|m| m.0)) {
        park.execute([r.id])?;
    }
    let mut set = tx.prepare_cached("UPDATE tracks SET cue_index=?2 WHERE id=?1")?;
    for (r, j) in &movers {
        set.execute(params![r.id, j])?;
        log::info!("cue renumbered: {} track {} → {} (id {} kept)", r.path, r.cue_index, j, r.id);
    }
    Ok(())
}

/// Does this image have live virtual tracks whose cue sheet could not be read in this scan
/// (read error, empty/garbage content, or its folder failed to list)?
fn cue_held(rows: &[ExistingRow], plans: &scan::CuePlans, walked: &Walked) -> bool {
    rows.iter().any(|r| {
        r.cue_index != 0
            && r.in_library
            && r.cue_path.as_deref().is_some_and(|p| {
                let k = path_key(p);
                plans.held_cues.contains(&k) || walked.under_failed(&k)
            })
    })
}

impl Library {
    // ------------------------------------------------------------ scan

    /// Replace the scanner's file-system access (fault injection in tests; the default is the
    /// real file system).
    #[doc(hidden)]
    pub fn set_scan_io(&self, io: Arc<dyn ScanIo>) {
        *self.scan_io.write() = io;
    }

    /// Ask the scan in flight to stop. It returns `Err` carrying [`ScanCancelled`] and writes
    /// nothing (a scan only writes in its last step). No effect when no scan is running.
    pub fn cancel_scan(&self) {
        self.cancel.store(true, Ordering::SeqCst);
    }

    /// Incremental (or full) scan of the stored roots.
    pub fn rescan(&self, full: bool, progress: impl Fn(ScanProgress) + Sync) -> Result<ScanReport> {
        let roots = self.roots()?;
        self.scan(&roots, full, progress)
    }

    /// Scan `roots` (also used as the in-library set: tracks outside them leave the library).
    /// `full = true` rereads tags of every file; otherwise only new/changed files are read.
    /// Blocks the calling thread (run it on a worker thread); reads stay available meanwhile.
    pub fn scan(&self, roots: &[String], full: bool, progress: impl Fn(ScanProgress) + Sync) -> Result<ScanReport> {
        self.scan_cancellable(roots, full, progress, None)
    }

    /// [`Library::scan`] with an extra cancel flag owned by the caller (the watcher's stop flag).
    pub fn scan_cancellable(
        &self,
        roots: &[String],
        full: bool,
        progress: impl Fn(ScanProgress) + Sync,
        stop: Option<&AtomicBool>,
    ) -> Result<ScanReport> {
        let _guard = self.scan_lock.lock();
        self.cancel.store(false, Ordering::SeqCst);
        let cancelled = || self.cancel.load(Ordering::Relaxed) || stop.is_some_and(|s| s.load(Ordering::Relaxed));
        let io = self.scan_io.read().clone();
        let io: &dyn ScanIo = &*io;
        // the roots of this scan are protected by the write guard even when they are not stored yet
        self.guard.set_roots(fsguard::RootSlot::Scan, roots);
        let t0 = Instant::now();
        let mut rep = ScanReport { full, ..Default::default() };
        progress(progress_of(ScanPhase::Walking, 0, 0, None));
        let walked = scan::walk(roots, io, &cancelled, &|n| progress(progress_of(ScanPhase::Walking, n, 0, None)));
        if walked.cancelled {
            return Err(ScanCancelled.into());
        }
        let plans = scan::plan_cues(&walked, io);
        rep.walk_ms = t0.elapsed().as_millis() as u64;
        rep.audio_files = walked.audio.len();
        rep.walk_errors = walked.failed.len();
        rep.cue_sheets = plans.sheets_total;
        rep.cue_image_sheets = plans.image_sheets;
        rep.cue_images = plans.by_image.len();
        rep.unresolved_cues = plans.unresolved.clone();
        let root_keys: Vec<String> = roots.iter().map(|r| path_key(r)).collect();

        // existing rows
        let existing = self.existing_rows()?;
        // Rows that a version without the ffmpeg fallback (ffprobe.rs) left at duration 0 — files
        // its tag reader could not parse — are read once more, by the first scan that has ffmpeg
        // at hand. Once: what ffmpeg cannot read either stays as it is until the file changes.
        let retry_zero = !full && crate::ffprobe::ffmpeg_path().is_some() && self.get_setting(PROBE_RETRY_KEY)?.as_deref() != Some(PROBE_RETRY_DONE);

        // diff
        let mut jobs: Vec<Job> = Vec::new();
        let mut revive: Vec<i64> = Vec::new();
        // files that need no read, with the rows they want (their other rows are leftovers)
        let mut settled: Vec<(&str, HashSet<i64>)> = Vec::new();
        let mut seen: HashSet<&str> = HashSet::with_capacity(walked.audio.len());
        for f in &walked.audio {
            seen.insert(f.key.as_str());
            let ex = existing.get(&f.key);
            let plan = plans.by_image.get(&f.key);
            if plan.is_none() && ex.is_some_and(|rows| cue_held(rows, &plans, &walked)) {
                // The cue sheet of this image exists but could not be read: an unreadable sheet
                // is not a deleted sheet. Its virtual tracks stay untouched for this scan.
                rep.held += 1;
                continue;
            }
            let job = match plan {
                Some(p) => Job::Image(f.clone(), p.clone()),
                None => Job::Normal(f.clone()),
            };
            let retry = retry_zero && matches!(job, Job::Normal(_)) && ex.is_some_and(|rows| rows.iter().any(|r| r.cue_index == 0 && r.in_library && r.duration <= 0.0));
            if !full && !retry && scan::is_unchanged(&job, ex) {
                rep.unchanged += 1;
                let want = job.wanted();
                for r in ex.into_iter().flatten() {
                    if want.contains(&r.cue_index) && (r.missing || !r.in_library) {
                        revive.push(r.id);
                    }
                }
                // more rows than wanted → it carries leftovers to look at in the write phase
                if ex.is_some_and(|rows| rows.len() > want.len()) {
                    settled.push((f.key.as_str(), want));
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
        let built: Vec<Option<scan::Built>> = jobs
            .par_iter()
            .map(|j| {
                if cancelled() {
                    return None;
                }
                let art = scan::wants_embedded_art(&walked.images, &j.file().dir);
                let r = scan::build_rows(j, art, true, io);
                let d = done.fetch_add(1, Ordering::Relaxed) + 1;
                if d.is_multiple_of(25) || d == total {
                    progress(progress_of(ScanPhase::Reading, d, total, Some(j.file().path_s.clone())));
                }
                Some(r)
            })
            .collect();
        if cancelled() || built.iter().any(|b| b.is_none()) {
            return Err(ScanCancelled.into());
        }
        rep.read_files = jobs.len();
        rep.read_ms = t1.elapsed().as_millis() as u64;

        // What gets written. A file whose read failed for I/O reasons keeps its stored rows
        // untouched (retried next scan); a NEW file gets placeholder rows that are retried.
        let mut flat: Vec<store::TrackRow> = Vec::new();
        let mut processed: Vec<&Job> = Vec::new();
        for (j, b) in jobs.iter().zip(built) {
            let Some(b) = b else { continue };
            if b.status == ReadStatus::Transient {
                rep.read_errors += 1;
                log::warn!("scan: cannot read {} — stored data kept, retried on the next scan", j.file().path_s);
                if existing.contains_key(&j.file().key) || !j.file().path.is_file() {
                    continue;
                }
            }
            flat.extend(b.rows);
            processed.push(j);
        }

        // Rows whose file the walk did not see. Before anything is concluded, look for the file
        // itself — outside the write transaction: `gone` = really not there.
        let unseen: Vec<(&str, &str)> = existing
            .iter()
            .filter(|(k, rs)| !seen.contains(k.as_str()) && !rs.is_empty())
            .map(|(k, rs)| (k.as_str(), rs[0].path.as_str()))
            .collect();
        let gone: HashSet<&str> = unseen.par_iter().filter(|(_, p)| !Path::new(p).is_file()).map(|(k, _)| *k).collect();
        // … and of those, the ones under a walked root whose enumeration did not fail.
        let vanished: HashSet<&str> = gone
            .iter()
            .copied()
            .filter(|k| walked.walked_roots.iter().any(|r| key_under(k, r)) && !walked.under_failed(k))
            .collect();

        // write
        let t2 = Instant::now();
        {
            let mut conn = self.writer();
            let tx = conn.transaction()?;
            let precious = store::precious_ids(&tx)?;
            // cue sheets whose TRACK numbers shifted: ids follow the audio
            for j in &processed {
                if let (Job::Image(_, plan), Some(ex)) = (j, existing.get(&j.file().key)) {
                    follow_cue_renumbering(&tx, ex, plan)?;
                }
            }
            // moved/renamed files take over their old row (keeps id, stats, playlist membership)
            let mut moved = relink_moved(&tx, &flat, &existing, &vanished, &root_keys)?;
            let (a, u) = store::upsert_tracks(&tx, &flat)?;
            rep.added = a;
            rep.updated = u;
            // Stale rows of files that are present: rows of the path that the file no longer
            // wants (cue added / removed / shortened). Never a plain delete — see retire_tracks.
            let mut stale: Vec<i64> = Vec::new();
            {
                let mut rows_of = tx.prepare_cached("SELECT id, cue_index FROM tracks WHERE path_key=?1")?;
                for j in &processed {
                    let want = j.wanted();
                    let rows: Vec<(i64, i64)> =
                        rows_of.query_map([&j.file().key], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<rusqlite::Result<_>>()?;
                    stale.extend(rows.into_iter().filter(|(_, c)| !want.contains(c)).map(|(id, _)| id));
                }
            }
            for (key, want) in &settled {
                // leftovers of unchanged files (kept earlier for a playlist that may be gone by now)
                stale.extend(existing.get(*key).into_iter().flatten().filter(|r| !want.contains(&r.cue_index)).map(|r| r.id));
            }
            let (deleted, retired) = store::retire_tracks(&tx, &stale, &precious)?;
            rep.removed += deleted;
            rep.retired += retired;
            {
                // kept leftovers belong to files that are present: they are not "missing"
                let mut present = tx.prepare_cached("UPDATE tracks SET missing=0 WHERE id=?1 AND missing=1")?;
                for id in stale.iter().filter(|id| precious.contains(id)) {
                    present.execute([id])?;
                }
            }
            {
                let mut st = tx.prepare_cached("UPDATE tracks SET missing=0, in_library=1 WHERE id=?1")?;
                for id in &revive {
                    st.execute([id])?;
                }
            }
            // a precious row whose file is gone while an identical stat-less copy is present
            let merged = merge_into_copies(&tx, &existing, &seen, &vanished, &moved, &precious, &root_keys)?;
            moved.extend(merged);
            rep.moved = moved.len();
            // vanished files / files outside roots
            let mut del: Vec<i64> = Vec::new();
            let mut out_of_roots: Vec<i64> = Vec::new();
            {
                let mut miss = tx.prepare_cached("UPDATE tracks SET missing=?2 WHERE id=?1")?;
                for (key, rs) in &existing {
                    let key = key.as_str();
                    if seen.contains(key) || moved.contains(key) {
                        continue;
                    }
                    if walked.under_failed(key) {
                        continue; // its folder could not be listed: unknown, whatever a stat says
                    }
                    let is_gone = gone.contains(key);
                    for r in rs {
                        if r.in_library {
                            if walked.walked_roots.iter().any(|w| key_under(key, w)) {
                                if !vanished.contains(key) {
                                    // Not listed, but either its directory failed to enumerate or
                                    // the file is in fact there: unknown, not deleted.
                                    continue;
                                }
                                if precious.contains(&r.id) {
                                    if !r.missing {
                                        miss.execute(params![r.id, true])?;
                                        rep.marked_missing += 1;
                                    }
                                } else {
                                    del.push(r.id);
                                }
                            } else if !root_keys.iter().any(|w| key_under(key, w)) {
                                out_of_roots.push(r.id);
                            } // else: root offline → leave untouched
                        } else if is_gone && !precious.contains(&r.id) {
                            del.push(r.id);
                        } else if is_gone != r.missing {
                            miss.execute(params![r.id, is_gone])?;
                        }
                    }
                }
            }
            store::delete_tracks(&tx, &del)?;
            rep.removed += del.len();
            // no longer under any root: precious rows stay as out-of-library tracks
            let (deleted, _) = store::retire_tracks(&tx, &out_of_roots, &precious)?;
            rep.removed += deleted;
            rep.write_ms = t2.elapsed().as_millis() as u64;
            let t3 = Instant::now();
            let covered = |k: &str| walked.dir_covered(k);
            (rep.albums_total, rep.albums_changed) = store::rebuild_albums(&tx, &ArtScope { images: &walked.images, covered: &covered })?;
            rep.albums_ms = t3.elapsed().as_millis() as u64;
            if retry_zero || (full && crate::ffprobe::ffmpeg_path().is_some()) {
                crate::db::set_setting(&tx, PROBE_RETRY_KEY, Some(PROBE_RETRY_DONE))?; // (a full scan reread everything)
            }
            tx.commit()?;
            rep.tracks_total = conn.query_row("SELECT COUNT(*) FROM tracks", [], |r| r.get::<_, i64>(0))? as usize;
            rep.cue_tracks = conn.query_row("SELECT COUNT(*) FROM tracks WHERE cue_index>0", [], |r| r.get::<_, i64>(0))? as usize;
        }
        self.invalidate();
        *self.auto_eq.write() = None; // overrides of deleted rows are gone
        self.maintain();
        rep.total_ms = t0.elapsed().as_millis() as u64;
        progress(progress_of(ScanPhase::Done, total, total, None));
        log::info!(
            "scan done: {} files, {} read, {} unchanged, +{} ~{} -{} ({} ms){}",
            rep.audio_files,
            rep.read_files,
            rep.unchanged,
            rep.added,
            rep.updated,
            rep.removed,
            rep.total_ms,
            if rep.walk_errors + rep.read_errors + rep.held > 0 {
                format!("; left untouched: {} unlistable dirs/files, {} unreadable files, {} images with an unreadable cue", rep.walk_errors, rep.read_errors, rep.held)
            } else {
                String::new()
            }
        );
        Ok(rep)
    }

    fn existing_rows(&self) -> Result<HashMap<String, Vec<ExistingRow>>> {
        let conn = self.reader();
        let mut st = conn.prepare(
            "SELECT id, path_key, cue_index, file_mtime, file_size, cue_sig, missing, in_library, path, duration, cue_path, cue_start
             FROM tracks",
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
                cue_path: r.get(10)?,
                cue_start: r.get(11)?,
            });
        }
        Ok(out)
    }

    pub(crate) fn ids_for_key(&self, key: &str) -> Result<Vec<(TrackId, i64)>> {
        let conn = self.reader();
        let mut st = conn.prepare_cached("SELECT id, cue_index FROM tracks WHERE path_key=?1 ORDER BY cue_index")?;
        let v = st.query_map([key], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<rusqlite::Result<_>>()?;
        Ok(v)
    }

    /// Expand dropped paths into audio files in order (folders recursively, sorted by path;
    /// a `.cue` expands to the files it references). Each file once.
    pub(crate) fn expand_paths(paths: &[PathBuf]) -> Vec<PathBuf> {
        let mut out: Vec<PathBuf> = Vec::new();
        let mut known: HashSet<String> = HashSet::new();
        let mut push = |p: PathBuf, out: &mut Vec<PathBuf>| {
            if known.insert(path_key(&p.to_string_lossy())) {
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
                files.sort_by_cached_key(|f| f.to_string_lossy().to_lowercase());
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
        let io = self.scan_io.read().clone();
        let io: &dyn ScanIo = &*io;
        let mut w = Walked::default();
        let mut dirs: Vec<PathBuf> = files.iter().filter_map(|f| f.parent().map(|d| d.to_path_buf())).collect();
        dirs.sort();
        dirs.dedup();
        for d in &dirs {
            w.add_dir_listing(d);
        }
        let plans = scan::plan_cues(&w, io);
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
        let built: Vec<(&Job, scan::Built)> = jobs
            .par_iter()
            .map(|j| {
                let art = scan::wants_embedded_art(&w.images, &j.file().dir);
                let in_lib = root_keys.iter().any(|r| key_under(&j.file().key, r));
                (j, scan::build_rows(j, art, in_lib, io))
            })
            .collect();
        // A file that cannot be read right now is not indexed with made-up metadata: files
        // outside the roots are never rescanned, so nothing would ever correct it. Dropping or
        // importing it again later works.
        let mut rows: Vec<store::TrackRow> = Vec::new();
        let mut done: Vec<&Job> = Vec::new();
        for (j, b) in built {
            if b.status == ReadStatus::Transient {
                log::warn!("import: cannot read {} — skipped", j.file().path_s);
                continue;
            }
            rows.extend(b.rows);
            done.push(j);
        }
        {
            let mut conn = self.writer();
            let tx = conn.transaction()?;
            let precious = store::precious_ids(&tx)?;
            store::upsert_tracks(&tx, &rows)?;
            // rows of the path that the file does not want (it turned out to be a CUE image → its
            // whole-file row; or the other way round): retired, never plainly deleted
            let mut stale: Vec<i64> = Vec::new();
            {
                let mut rows_of = tx.prepare_cached("SELECT id, cue_index FROM tracks WHERE path_key=?1")?;
                for j in &done {
                    let want = j.wanted();
                    let v: Vec<(i64, i64)> =
                        rows_of.query_map([&j.file().key], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<rusqlite::Result<_>>()?;
                    stale.extend(v.into_iter().filter(|(_, c)| !want.contains(c)).map(|(id, _)| id));
                }
            }
            store::retire_tracks(&tx, &stale, &precious)?;
            // Only the listed folders were looked at: every other album keeps its art as stored.
            let covered = |k: &str| w.dir_covered(k);
            store::rebuild_albums(&tx, &ArtScope { images: &w.images, covered: &covered })?;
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
            // negative cue_index = a parked leftover (see follow_cue_renumbering): never returned
            out.extend(ids.into_iter().filter(|(_, c)| if has_cue { *c > 0 } else { *c == 0 }).map(|(id, _)| id));
        }
        Ok(out)
    }
}
