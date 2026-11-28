//! Scanner pipeline (called by `Library::scan` / `Library::import_paths`):
//!
//! 1. **walk** roots (walkdir; on Windows metadata comes free with the directory listing) →
//!    audio files with mtime/size/ctime, `.cue` files, folder images per dir.
//! 2. **plan cues**: parse every `.cue` (cheap), keep "image" sheets (`cue::is_image_cue`),
//!    resolve their FILE entries to audio files. Several sheets for the same image → prefer
//!    valid UTF-8, then the one named like the image, then the shortest file name.
//! 3. **diff** against DB rows: a normal file is unchanged when its `cue_index = 0` row has the
//!    same mtime+size; an image is unchanged when its virtual rows have the same mtime+size,
//!    the same cue signature and the same set of TRACK numbers. `full = true` rereads everything.
//! 4. **read** changed files in parallel (rayon) with lofty → `TrackRow`s (1 per file, N per
//!    image). Embedded art is only probed when the folder (or album folder) has no image files.
//! 5. **write** in one transaction (upsert keeps ids/stats), drop stale rows, handle vanished
//!    files: rows referenced by playlists or with stats → `missing = 1`, others are deleted.
//!    Roots that are offline (folder missing) are never treated as deleted.
//! 6. **albums**: `store::rebuild_albums`.

use crate::covers::ImageEntry;
use crate::cue::{self, CueSheet, CueSpan};
use crate::store::TrackRow;
use crate::tags::{read_file, FileInfo};
use crate::util::{self, path_key};
use rayon::prelude::*;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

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
}

impl Walked {
    pub fn add_file(&mut self, p: &Path, mtime: i64, size: u64, ctime: i64) {
        let path_s = p.to_string_lossy().into_owned();
        let dir = util::parent_str(&path_s);
        if util::is_audio(p) {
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
        let Ok(rd) = std::fs::read_dir(dir) else { return };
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
}

/// Walk roots recursively. `progress(files_found)` is called every ~500 files.
pub fn walk(roots: &[String], progress: &(dyn Fn(u64) + Sync)) -> Walked {
    let mut w = Walked::default();
    let mut n = 0u64;
    for root in roots {
        let rp = Path::new(root);
        if !rp.is_dir() {
            log::warn!("library root not available: {root}");
            continue;
        }
        w.walked_roots.push(path_key(root));
        for e in walkdir::WalkDir::new(rp).follow_links(false).into_iter().filter_map(|e| e.ok()) {
            if !e.file_type().is_file() {
                continue;
            }
            let p = e.path();
            let ext = util::ext_lower(p);
            if !(util::AUDIO_EXTS.contains(&ext.as_str()) || ext == "cue" || util::IMAGE_EXTS.contains(&ext.as_str())) {
                continue;
            }
            let Ok(m) = e.metadata() else { continue };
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
}

pub fn plan_cues(w: &Walked) -> CuePlans {
    struct Cand {
        plan: CuePlan,
        rank: (bool, bool, usize),
    }
    let parsed: Vec<(WalkFile, Option<(CueSheet, bool)>)> = w
        .cues
        .par_iter()
        .map(|c| {
            let r = std::fs::read(&c.path).ok().map(|b| {
                let utf8 = b.starts_with(&[0xEF, 0xBB, 0xBF]) || std::str::from_utf8(&b).is_ok();
                (cue::parse_cue(&cue::decode_cue_bytes(&b)), utf8)
            });
            (c.clone(), r)
        })
        .collect();
    let mut out = CuePlans { sheets_total: parsed.len(), ..Default::default() };
    let mut cands: HashMap<String, Cand> = HashMap::new();
    let empty: Vec<PathBuf> = vec![];
    for (c, r) in parsed {
        let Some((sheet, utf8)) = r else { continue };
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
                cue_sig: format!("{}:{}", c.mtime, c.size),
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

fn album_folder_name(dir: &str) -> String {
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

/// Read tags and produce rows for one job.
pub fn build_rows(job: &Job, read_art: bool, in_library: bool) -> Vec<TrackRow> {
    let f = job.file();
    let info = read_file(&f.path, read_art);
    match job {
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
    }
}

/// Existing DB state of a path (all its rows).
#[derive(Debug, Clone)]
pub struct ExistingRow {
    pub id: i64,
    pub cue_index: i64,
    pub mtime: i64,
    pub size: i64,
    pub cue_sig: Option<String>,
    pub missing: bool,
    pub in_library: bool,
    pub path: String,
    pub duration: f64,
}

pub fn is_unchanged(job: &Job, rows: Option<&Vec<ExistingRow>>) -> bool {
    let Some(rows) = rows else { return false };
    let f = job.file();
    let same = |r: &ExistingRow| r.mtime == f.mtime && r.size == f.size as i64;
    match job {
        Job::Normal(_) => rows.len() == 1 && rows[0].cue_index == 0 && same(&rows[0]),
        Job::Image(_, plan) => {
            let mut want: Vec<i64> = plan.spans.iter().map(|s| s.track.number.max(1) as i64).collect();
            want.sort();
            let mut have: Vec<i64> = rows.iter().map(|r| r.cue_index).collect();
            have.sort();
            want == have && rows.iter().all(|r| same(r) && r.cue_sig.as_deref() == Some(plan.cue_sig.as_str()))
        }
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn filename_numbers() {
        use super::filename_track_no as f;
        use std::path::Path;
        assert_eq!(f(Path::new("01 - Colors.wv")), Some(1));
        assert_eq!(f(Path::new("07. Title.flac")), Some(7));
        assert_eq!(f(Path::new("1-05 Title.flac")), Some(5));
        assert_eq!(f(Path::new("1999 - Album.flac")), None);
        assert_eq!(f(Path::new("Duality.m4a")), None);
    }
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
        self.added + self.updated + self.removed + self.marked_missing + self.moved + self.albums_changed > 0
    }
}
