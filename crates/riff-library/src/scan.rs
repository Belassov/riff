//! Scanner pipeline (called by `Library::scan` / `Library::import_paths`):
//!
//! 1. **walk** roots (walkdir; on Windows metadata comes free with the directory listing) →
//!    audio files with mtime/size/ctime, `.cue` files, folder images per dir. Directories that
//!    fail to list and files whose metadata cannot be read are recorded in `Walked::failed`:
//!    whatever lies under them is *unknown* for this scan, never "deleted".
//! 2. **plan cues**: parse every `.cue` (cheap), keep "image" sheets (`cue::is_image_cue`),
//!    resolve their FILE entries to audio files. Several sheets for the same image → prefer
//!    valid UTF-8, then the one named like the image, then the shortest file name. Sheets that
//!    cannot be read (or read as nothing) are recorded in `CuePlans::held_cues`: the virtual
//!    tracks they produced earlier are left alone.
//! 3. **diff** against DB rows: a normal file is unchanged when its `cue_index = 0` row has the
//!    same mtime+size; an image is unchanged when its virtual rows have the same mtime+size,
//!    the same cue signature and the same set of TRACK numbers. `full = true` rereads everything.
//! 4. **read** changed files in parallel (rayon) with lofty → `TrackRow`s (1 per file, N per
//!    image). Embedded art is only probed when the folder (or album folder) has no image files.
//!    A read that fails for I/O reasons (`ReadStatus::Transient`) never replaces stored metadata
//!    and is retried by the next scan.
//! 5. **write** in one transaction (upsert keeps ids/stats), retire stale rows, handle vanished
//!    files: rows referenced by playlists or with stats are kept (`missing = 1` / out of the
//!    library), others are deleted. Roots that are offline are never treated as deleted.
//! 6. **albums**: `store::rebuild_albums`.
//!
//! All file-system access of steps 1–4 goes through [`ScanIo`], so tests can inject I/O errors.

use crate::covers::ImageEntry;
use crate::cue::{self, CueSheet, CueSpan};
use crate::store::TrackRow;
use crate::tags::{FileInfo, ReadStatus};
use crate::util::{self, key_under, path_key};
use rayon::prelude::*;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;

/// `tracks.file_mtime` of a row whose file could not be read (transient I/O error): never equal
/// to a real mtime, so the next scan reads the file again.
pub const RETRY_MTIME: i64 = -1;

/// The scanner's view of the file system. The default methods are the real thing; tests
/// override single methods to inject faults (`Library::set_scan_io`).
pub trait ScanIo: Send + Sync {
    /// Asked for every directory the walk is about to list; `Some(err)` = the listing failed.
    fn dir_error(&self, _dir: &Path) -> Option<std::io::Error> {
        None
    }
    /// Read a `.cue` file.
    fn read_cue(&self, path: &Path) -> std::io::Result<Vec<u8>> {
        std::fs::read(path)
    }
    /// Read tags + properties of an audio file.
    fn read_tags(&self, path: &Path, read_art: bool) -> (FileInfo, ReadStatus) {
        crate::tags::read_file_status(path, read_art)
    }
}

/// The real file system.
pub struct RealIo;
impl ScanIo for RealIo {}

#[derive(Debug, Clone)]
pub struct WalkFile {
    pub path: PathBuf,
    pub path_s: String,
    pub key: String,
    pub dir: String,
    pub mtime: i64,
    pub size: u64,
    pub ctime: i64,
}

impl WalkFile {
    pub fn from_path(p: &Path) -> Option<Self> {
        let (mtime, size, ctime) = util::file_stat(p)?;
        let path_s = p.to_string_lossy().into_owned();
        Some(WalkFile { key: path_key(&path_s), dir: util::parent_str(&path_s), path: p.to_path_buf(), path_s, mtime, size, ctime })
    }
}

#[derive(Debug, Default)]
pub struct Walked {
    pub audio: Vec<WalkFile>,
    pub cues: Vec<WalkFile>,
    /// dir key → images in that dir
    pub images: HashMap<String, Vec<ImageEntry>>,
    /// dir key → audio files in that dir
    pub audio_by_dir: HashMap<String, Vec<PathBuf>>,
    /// Roots that exist and were walked (path keys).
    pub walked_roots: Vec<String>,
    /// Path keys of directories that could not be listed and of files whose metadata could not
    /// be read. Nothing under them may be treated as deleted in this scan.
    pub failed: Vec<String>,
    /// Folders listed one by one (`add_dir_listing`, used by imports) — path keys.
    pub listed_dirs: HashSet<String>,
    /// The walk was cancelled (the result is incomplete and must not be used).
    pub cancelled: bool,
}

impl Walked {
    pub fn add_file(&mut self, p: &Path, mtime: i64, size: u64, ctime: i64) {
        let path_s = p.to_string_lossy().into_owned();
        let dir = util::parent_str(&path_s);
        if util::is_audio(p) {
            // Skip `.mp4` video containers so music videos / movies aren't indexed as audio tracks,
            // while keeping audio-only `.mp4` (Tidal FLAC-in-MP4 / AAC).
            if util::ext_lower(p) == "mp4" && crate::mp4box::probe(p).is_some_and(|m| m.has_video) {
                return;
            }
            self.audio_by_dir.entry(path_key(&dir)).or_default().push(p.to_path_buf());
            self.audio.push(WalkFile { key: path_key(&path_s), dir, path: p.to_path_buf(), path_s, mtime, size, ctime });
        } else if util::is_cue(p) {
            self.cues.push(WalkFile { key: path_key(&path_s), dir, path: p.to_path_buf(), path_s, mtime, size, ctime });
        } else if util::is_image(p) {
            self.images.entry(path_key(&dir)).or_default().push(ImageEntry { path: p.to_path_buf(), size, mtime });
        }
    }

    /// List one folder (non-recursive) into this structure (used by `import_paths`).
    pub fn add_dir_listing(&mut self, dir: &Path) {
        let key = path_key(&dir.to_string_lossy());
        let Ok(rd) = std::fs::read_dir(dir) else {
            self.failed.push(key);
            return;
        };
        self.listed_dirs.insert(key);
        for e in rd.flatten() {
            let p = e.path();
            if let Ok(m) = e.metadata() {
                if m.is_file() {
                    let mt = m.modified().map(util::to_ms).unwrap_or(0);
                    let ct = m.created().map(util::to_ms).unwrap_or(mt);
                    self.add_file(&p, mt, m.len(), ct);
                }
            }
        }
    }

    /// Is `key` (a file or folder path key) inside something that failed to enumerate?
    pub fn under_failed(&self, key: &str) -> bool {
        self.failed.iter().any(|f| key_under(key, f))
    }

    /// Was the folder `dir_key` enumerated completely in this run (so "no image listed" really
    /// means "no image there")? False for folders outside the walked roots, under a failed
    /// directory, or containing a failed directory.
    pub fn dir_covered(&self, dir_key: &str) -> bool {
        if self.failed.iter().any(|f| key_under(dir_key, f) || key_under(f, dir_key)) {
            return false;
        }
        self.listed_dirs.contains(dir_key) || self.walked_roots.iter().any(|r| key_under(dir_key, r))
    }
}

/// Walk roots recursively. `progress(files_found)` is called every ~500 files.
/// A root inside another root of the list is not walked twice. `cancel` aborts the walk
/// (`Walked::cancelled`).
pub fn walk(roots: &[String], io: &dyn ScanIo, cancel: &(dyn Fn() -> bool + Sync), progress: &(dyn Fn(u64) + Sync)) -> Walked {
    let mut w = Walked::default();
    let mut n = 0u64;
    let keys: Vec<String> = roots.iter().map(|r| path_key(r)).collect();
    for (i, root) in roots.iter().enumerate() {
        let rp = Path::new(root);
        if !rp.is_dir() {
            log::warn!("library root not available: {root}");
            continue;
        }
        w.walked_roots.push(keys[i].clone());
        // nested (or repeated) root: the outer one covers it
        if keys.iter().enumerate().any(|(j, k)| j != i && key_under(&keys[i], k) && (keys[i] != *k || j < i)) {
            continue;
        }
        let mut it = walkdir::WalkDir::new(rp).follow_links(false).into_iter();
        loop {
            if cancel() {
                w.cancelled = true;
                return w;
            }
            let e = match it.next() {
                None => break,
                Some(Ok(e)) => e,
                Some(Err(err)) => {
                    // A directory that cannot be listed (access denied, drive dropped mid-walk …).
                    // Without a path the whole root is in doubt.
                    let at = err.path().map(|p| path_key(&p.to_string_lossy())).unwrap_or_else(|| keys[i].clone());
                    log::warn!("scan: cannot list {at}: {err} — its tracks are left untouched this scan");
                    w.failed.push(at);
                    continue;
                }
            };
            if e.file_type().is_dir() {
                if let Some(err) = io.dir_error(e.path()) {
                    let at = path_key(&e.path().to_string_lossy());
                    log::warn!("scan: cannot list {at}: {err} — its tracks are left untouched this scan");
                    w.failed.push(at);
                    it.skip_current_dir();
                }
                continue;
            }
            if !e.file_type().is_file() {
                continue;
            }
            let p = e.path();
            let ext = util::ext_lower(p);
            if !(util::AUDIO_EXTS.contains(&ext.as_str()) || ext == "cue" || util::IMAGE_EXTS.contains(&ext.as_str())) {
                continue;
            }
            let m = match e.metadata() {
                Ok(m) => m,
                Err(err) => {
                    log::warn!("scan: cannot stat {}: {err} — left untouched this scan", p.display());
                    w.failed.push(path_key(&p.to_string_lossy()));
                    continue;
                }
            };
            let mt = m.modified().map(util::to_ms).unwrap_or(0);
            let ct = m.created().map(util::to_ms).unwrap_or(mt);
            w.add_file(p, mt, m.len(), ct);
            n += 1;
            if n.is_multiple_of(500) {
                progress(n);
            }
        }
    }
    progress(n);
    w
}

/// One image file split by a cue sheet.
#[derive(Debug, Clone)]
pub struct CuePlan {
    pub cue_path: String,
    /// "mtime:size" of the .cue (part of the unchanged check).
    pub cue_sig: String,
    pub sheet: Arc<CueSheet>,
    pub spans: Vec<CueSpan>,
}

#[derive(Debug, Default)]
pub struct CuePlans {
    /// image path key → plan
    pub by_image: HashMap<String, CuePlan>,
    pub sheets_total: usize,
    pub image_sheets: usize,
    pub unresolved: Vec<String>,
    /// Path keys of sheets that exist but could not be read, or read as nothing at all (empty /
    /// garbage — typically a file caught in the middle of being saved). An unreadable sheet is
    /// not a deleted sheet: virtual tracks made from it stay as they are until it reads again.
    pub held_cues: HashSet<String>,
}

pub fn plan_cues(w: &Walked, io: &dyn ScanIo) -> CuePlans {
    struct Cand {
        plan: CuePlan,
        rank: (bool, bool, usize),
    }
    let parsed: Vec<(WalkFile, Option<(CueSheet, bool)>)> = w
        .cues
        .par_iter()
        .map(|c| {
            let r = match io.read_cue(&c.path) {
                Ok(b) => {
                    let utf8 = b.starts_with(&[0xEF, 0xBB, 0xBF]) || std::str::from_utf8(&b).is_ok();
                    Some((cue::parse_cue(&cue::decode_cue_bytes(&b)), utf8))
                }
                Err(e) => {
                    log::warn!("scan: cannot read cue sheet {}: {e} — its tracks are left untouched this scan", c.path_s);
                    None
                }
            };
            (c.clone(), r)
        })
        .collect();
    let mut out = CuePlans { sheets_total: parsed.len(), ..Default::default() };
    let mut cands: HashMap<String, Cand> = HashMap::new();
    let empty: Vec<PathBuf> = vec![];
    for (c, r) in parsed {
        let Some((sheet, utf8)) = r else {
            out.held_cues.insert(c.key.clone());
            continue;
        };
        if sheet.files.is_empty() {
            // no FILE with a TRACK at all: empty or garbage, not a decision to stop splitting
            out.held_cues.insert(c.key.clone());
            continue;
        }
        if !cue::is_image_cue(&sheet) {
            continue;
        }
        out.image_sheets += 1;
        let sheet = Arc::new(sheet);
        let dir_audio = w.audio_by_dir.get(&path_key(&c.dir)).unwrap_or(&empty);
        let single = sheet.files.len() == 1;
        let mut any = false;
        for f in &sheet.files {
            let Some(img) = cue::resolve_file(&c.path, &f.name, single, dir_audio) else {
                out.unresolved.push(format!("{} → {}", c.path_s, f.name));
                continue;
            };
            any = true;
            let ik = path_key(&img.to_string_lossy());
            let cue_name = c.path.file_name().map(|n| n.to_string_lossy().len()).unwrap_or(0);
            let rank = (
                utf8,
                util::stem(&c.path).eq_ignore_ascii_case(&util::stem(&img)),
                usize::MAX - cue_name, // shorter name ranks higher
            );
            let plan = CuePlan {
                cue_path: c.path_s.clone(),
                cue_sig: format!("{}:{}:{}", c.mtime, c.size, cue::DECODER_VERSION),
                sheet: sheet.clone(),
                spans: cue::spans(f),
            };
            match cands.get(&ik) {
                Some(old) if old.rank >= rank => {}
                _ => {
                    cands.insert(ik, Cand { plan, rank });
                }
            }
        }
        if !any {
            log::warn!("cue sheet without resolvable image: {}", c.path_s);
        }
    }
    out.by_image = cands.into_iter().map(|(k, c)| (k, c.plan)).collect();
    out
}

/// A unit of tag-reading work.
#[derive(Debug, Clone)]
pub enum Job {
    Normal(WalkFile),
    Image(WalkFile, CuePlan),
}

impl Job {
    pub fn file(&self) -> &WalkFile {
        match self {
            Job::Normal(f) | Job::Image(f, _) => f,
        }
    }

    /// `cue_index` values of the rows this file should have: `{0}` for a normal file, the TRACK
    /// numbers for a cue image. Every other row of the path is stale.
    pub fn wanted(&self) -> HashSet<i64> {
        match self {
            Job::Normal(_) => HashSet::from([0]),
            Job::Image(_, p) => p.spans.iter().map(|s| s.track.number.max(1) as i64).collect(),
        }
    }
}

fn base_row(f: &WalkFile, info: &FileInfo, in_library: bool) -> TrackRow {
    TrackRow {
        path: f.path_s.clone(),
        path_key: f.key.clone(),
        cue_index: 0,
        dir: f.dir.clone(),
        duration: info.duration,
        codec: info.codec.clone(),
        lossless: info.lossless,
        sample_rate: info.sample_rate,
        bit_depth: info.bit_depth,
        channels: info.channels,
        bitrate: info.bitrate,
        has_art: info.has_art,
        // "added" ≈ when the file appeared in the folder (creation time), capped at now.
        added_at: f.ctime.min(util::now_ms()).max(0),
        in_library,
        file_mtime: f.mtime,
        file_size: f.size,
        ..Default::default()
    }
}

pub(crate) fn album_folder_name(dir: &str) -> String {
    util::dir_name(Path::new(&crate::albums::group_dir(dir)))
}

/// Disc number implied by a disc folder (`…\Album\CD 2` → 2) when tags have none.
fn folder_disc(dir: &str) -> Option<u32> {
    crate::albums::disc_number(&util::dir_name(Path::new(dir)))
}

/// Track number from a file name like `01 - Title`, `07. Title`, `3-05 Title` (disc-track).
pub fn filename_track_no(p: &Path) -> Option<u32> {
    let st = util::stem(p);
    let st = st.trim();
    let lead: String = st.chars().take_while(|c| c.is_ascii_digit()).collect();
    if lead.is_empty() || lead.len() > 3 {
        return None;
    }
    let rest = &st[lead.len()..];
    // "1-05 Title" → disc 1, track 5
    if let Some(r) = rest.strip_prefix('-') {
        let t: String = r.chars().take_while(|c| c.is_ascii_digit()).collect();
        if (1..=3).contains(&t.len()) && lead.len() == 1 {
            return t.parse().ok();
        }
    }
    if rest.is_empty() || rest.starts_with([' ', '.', '-', '_', ')']) {
        return lead.parse().ok().filter(|n| *n > 0);
    }
    None
}

/// Rows of one job plus how the read went.
#[derive(Debug, Clone)]
pub struct Built {
    pub rows: Vec<TrackRow>,
    pub status: ReadStatus,
}

/// Read tags and produce rows for one job. With `ReadStatus::Transient` the rows are fallback
/// placeholders (`file_mtime = RETRY_MTIME`): only good for a file that has no row yet.
pub fn build_rows(job: &Job, read_art: bool, in_library: bool, io: &dyn ScanIo) -> Built {
    let f = job.file();
    let (info, status) = io.read_tags(&f.path, read_art);
    let mut rows = match job {
        Job::Normal(f) => {
            let mut r = base_row(f, &info, in_library);
            r.title = info.title.clone().unwrap_or_else(|| util::stem(&f.path));
            r.artist = info.artist.clone().unwrap_or_default();
            r.album_artist = info.album_artist.clone().unwrap_or_default();
            r.album = info.album.clone().unwrap_or_else(|| album_folder_name(&f.dir));
            r.track_no = info.track_no.or_else(|| filename_track_no(&f.path));
            r.disc_no = info.disc_no.or_else(|| folder_disc(&f.dir));
            r.year = info.year;
            r.genre = info.genre.clone().unwrap_or_default();
            r.rg_track_gain = info.rg_track_gain;
            r.rg_album_gain = info.rg_album_gain;
            r.rg_track_peak = info.rg_track_peak;
            r.rg_album_peak = info.rg_album_peak;
            vec![r]
        }
        Job::Image(f, plan) => {
            let s = &plan.sheet;
            let total = info.duration;
            plan.spans
                .iter()
                .map(|sp| {
                    let mut r = base_row(f, &info, in_library);
                    let t = &sp.track;
                    r.cue_index = t.number.max(1) as i64;
                    r.cue_path = Some(plan.cue_path.clone());
                    r.cue_sig = Some(plan.cue_sig.clone());
                    r.cue_start = Some(sp.start);
                    r.cue_end = sp.end;
                    r.duration = (sp.end.unwrap_or(total) - sp.start).max(0.0);
                    r.title = t.title.clone().unwrap_or_else(|| format!("Track {:02}", t.number));
                    r.artist = t.performer.clone().or_else(|| s.performer.clone()).or_else(|| info.artist.clone()).unwrap_or_default();
                    r.album_artist = s.performer.clone().or_else(|| info.album_artist.clone()).unwrap_or_default();
                    r.album = s.title.clone().or_else(|| info.album.clone()).unwrap_or_else(|| album_folder_name(&f.dir));
                    r.track_no = Some(t.number);
                    r.disc_no = s.disc_no.or(info.disc_no).or_else(|| folder_disc(&f.dir));
                    r.year = s.date.as_deref().and_then(util::parse_year).or(info.year);
                    r.genre = s.genre.clone().or_else(|| info.genre.clone()).unwrap_or_default();
                    r.rg_track_gain = t.rg_track_gain;
                    r.rg_track_peak = t.rg_track_peak;
                    // The image's own "track" gain covers the whole image ≈ album gain.
                    r.rg_album_gain = s.rg_album_gain.or(info.rg_album_gain).or(info.rg_track_gain);
                    r.rg_album_peak = s.rg_album_peak.or(info.rg_album_peak).or(info.rg_track_peak);
                    r
                })
                .collect()
        }
    };
    if status == ReadStatus::Transient {
        for r in &mut rows {
            r.file_mtime = RETRY_MTIME;
        }
    }
    Built { rows, status }
}

/// Existing DB state of a path (all its rows).
#[derive(Debug, Clone)]
pub struct ExistingRow {
    pub id: i64,
    pub cue_index: i64,
    pub mtime: i64,
    pub size: i64,
    pub cue_sig: Option<String>,
    pub cue_path: Option<String>,
    pub cue_start: Option<f64>,
    pub missing: bool,
    pub in_library: bool,
    pub path: String,
    pub duration: f64,
}

/// Nothing to read for this file: every wanted row exists and matches the file (mtime + size, and
/// the cue signature for images), and every other row of the path is a retired leftover
/// (`in_library = 0`, kept only because a playlist or stats still reference it).
pub fn is_unchanged(job: &Job, rows: Option<&Vec<ExistingRow>>) -> bool {
    let Some(rows) = rows else { return false };
    let f = job.file();
    let same = |r: &ExistingRow| r.mtime == f.mtime && r.size == f.size as i64;
    let want = job.wanted();
    let have: HashSet<i64> = rows.iter().map(|r| r.cue_index).filter(|c| want.contains(c)).collect();
    if have.len() != want.len() {
        return false;
    }
    let sig = match job {
        Job::Normal(_) => None,
        Job::Image(_, plan) => Some(plan.cue_sig.as_str()),
    };
    rows.iter().all(|r| {
        if want.contains(&r.cue_index) {
            same(r) && (sig.is_none() || r.cue_sig.as_deref() == sig)
        } else {
            !r.in_library
        }
    })
}

/// Should embedded art be probed for files in `dir`? Only when neither the folder nor its
/// album folder has image files.
pub fn wants_embedded_art(images: &HashMap<String, Vec<ImageEntry>>, dir: &str) -> bool {
    let has = |d: &str| images.get(&path_key(d)).is_some_and(|v| v.iter().any(|i| i.size >= 1024));
    !(has(dir) || has(&crate::albums::group_dir(dir)))
}

/// Summary of one scan (also printed by `riff-scan`).
#[derive(Debug, Clone, Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScanReport {
    pub full: bool,
    pub audio_files: usize,
    pub unchanged: usize,
    pub read_files: usize,
    pub added: usize,
    pub updated: usize,
    pub removed: usize,
    pub marked_missing: usize,
    /// Files found at a new path and re-linked to their old row (stats/playlists kept).
    pub moved: usize,
    /// Stale rows that were kept because a playlist / stats reference them (out of the library).
    pub retired: usize,
    /// Directories that could not be listed + files that could not be stat'ed: everything under
    /// them was left untouched.
    pub walk_errors: usize,
    /// Files whose tags could not be read for I/O reasons (stored metadata kept; retried next scan).
    pub read_errors: usize,
    /// Files left exactly as they were because their cue sheet could not be read.
    pub held: usize,
    pub cue_sheets: usize,
    pub cue_image_sheets: usize,
    pub cue_images: usize,
    pub cue_tracks: usize,
    pub unresolved_cues: Vec<String>,
    pub tracks_total: usize,
    pub albums_total: usize,
    /// Album rows / track album ids written (0 = album view unchanged).
    pub albums_changed: usize,
    pub walk_ms: u64,
    pub read_ms: u64,
    pub write_ms: u64,
    pub albums_ms: u64,
    pub total_ms: u64,
}

impl ScanReport {
    /// Did this scan change anything the UI shows?
    pub fn changed(&self) -> bool {
        self.added + self.updated + self.removed + self.marked_missing + self.moved + self.retired + self.albums_changed > 0
    }
}

/// Returned (inside `anyhow::Error`) by a scan that was cancelled; nothing was written.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ScanCancelled;

impl std::fmt::Display for ScanCancelled {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("scan cancelled")
    }
}

impl std::error::Error for ScanCancelled {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn filename_numbers() {
        use super::filename_track_no as f;
        assert_eq!(f(Path::new("01 - Colors.wv")), Some(1));
        assert_eq!(f(Path::new("07. Title.flac")), Some(7));
        assert_eq!(f(Path::new("1-05 Title.flac")), Some(5));
        assert_eq!(f(Path::new("1999 - Album.flac")), None);
        assert_eq!(f(Path::new("Duality.m4a")), None);
    }

    fn file(mtime: i64) -> WalkFile {
        WalkFile { path: "x.flac".into(), path_s: "x.flac".into(), key: "x.flac".into(), dir: String::new(), mtime, size: 10, ctime: 0 }
    }

    fn row(cue_index: i64, mtime: i64, in_library: bool) -> ExistingRow {
        ExistingRow {
            id: cue_index + 1,
            cue_index,
            mtime,
            size: 10,
            cue_sig: None,
            cue_path: None,
            cue_start: None,
            missing: false,
            in_library,
            path: "x.flac".into(),
            duration: 1.0,
        }
    }

    #[test]
    fn unchanged_rules() {
        let job = Job::Normal(file(5));
        assert!(is_unchanged(&job, Some(&vec![row(0, 5, true)])));
        assert!(!is_unchanged(&job, Some(&vec![row(0, 6, true)])), "mtime differs");
        assert!(!is_unchanged(&job, None));
        // a failed read left the retry marker → read again
        assert!(!is_unchanged(&job, Some(&vec![row(0, RETRY_MTIME, true)])));
        // a live cue row next to the whole-file row is stale → needs work
        assert!(!is_unchanged(&job, Some(&vec![row(0, 5, true), row(2, 5, true)])));
        // … a retired one (kept for a playlist) is not
        assert!(is_unchanged(&job, Some(&vec![row(0, 5, true), row(2, 5, false)])));
        assert!(!is_unchanged(&job, Some(&vec![row(2, 5, false)])), "the wanted row is missing");
    }
}
