//! One-time import from the old foobar2000-based player ("F2K Custom"). READ-ONLY on the source.
//!
//! Source layout (`f2k_root` = `C:\VibePrograms\F2K Custom`, or its `f2k_custom` profile dir):
//! - `playlists/NN_<id>.m3u8`                         16 curated playlists (absolute paths)
//! - `foobar2000/profile/f2k_custom/curated_playlists/seed.json`
//!   `{version, playlists:[{id, name, category, eqPreset, description, paths}]}`
//!   → playlist names + Auto-EQ preset bindings, matched by `<id>` (file name minus `NN_`)
//! - `.../f2k_custom/album_covers/*.png`  + `index.json` `{version, byKey, bySlug}`
//! - `.../f2k_custom/artist_covers/*.png` + `index.json` `{version, byArtist, slugMap}`
//!
//! Covers are copied into `custom_covers/album_covers` and `custom_covers/artist_covers`.
//! Guarded by setting `f2k_imported` (idempotent: a second call returns `skipped = true`).
//! Run a scan first so playlist paths map to existing track ids (unknown files that exist are
//! indexed on the fly, as out-of-library tracks if they are outside the roots).

use crate::Library;
use anyhow::{anyhow, Result};
use std::collections::HashMap;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct F2kPlaylistReport {
    pub id: String,
    pub name: String,
    pub eq_preset: Option<String>,
    pub entries: usize,
    pub matched: usize,
    pub not_found: Vec<String>,
}

#[derive(Debug, Clone, Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct F2kImportReport {
    pub skipped: bool,
    pub playlists: Vec<F2kPlaylistReport>,
    pub entries_total: usize,
    pub matched_total: usize,
    pub album_covers: usize,
    pub artist_covers: usize,
    /// Time spent pre-generating 1024 px JPEG masters of the custom covers.
    pub masters_ms: u64,
}

/// Locate (`root` with `playlists/`, profile dir with `curated_playlists/`).
fn locate(root: &Path) -> Result<(Option<PathBuf>, PathBuf)> {
    let candidates = [root.join("foobar2000").join("profile").join("f2k_custom"), root.to_path_buf()];
    let profile = candidates
        .into_iter()
        .find(|p| p.join("curated_playlists").is_dir() || p.join("album_covers").is_dir())
        .ok_or_else(|| anyhow!("F2K profile not found under {}", root.display()))?;
    let pl = [root.join("playlists"), profile.join("playlists")].into_iter().find(|p| p.is_dir());
    Ok((pl, profile))
}

/// Copy `*.png|*.jpg|*.webp` + `index.json` from `src` into `dst`. Returns image count.
fn copy_covers(src: &Path, dst: &Path) -> Result<usize> {
    if !src.is_dir() {
        return Ok(0);
    }
    crate::fsguard::create_dir_all(dst)?;
    let mut n = 0;
    for e in std::fs::read_dir(src)?.flatten() {
        let p = e.path();
        if !p.is_file() {
            continue;
        }
        let name = e.file_name().to_string_lossy().to_lowercase();
        let is_img = name.ends_with(".png") || name.ends_with(".jpg") || name.ends_with(".webp");
        if is_img || name == "index.json" {
            crate::fsguard::copy(&p, &dst.join(e.file_name()))?;
            if is_img {
                n += 1;
            }
        }
    }
    Ok(n)
}

impl Library {
    /// Pre-generate the JPEG masters of all custom covers (4 threads). Returns elapsed ms.
    pub fn prepare_custom_masters(&self) -> u64 {
        use rayon::prelude::*;
        let t = std::time::Instant::now();
        let cc = &self.paths().custom_covers;
        let mut files: Vec<PathBuf> = Vec::new();
        for sub in ["album_covers", "artist_covers"] {
            if let Ok(rd) = std::fs::read_dir(cc.join(sub)) {
                files.extend(rd.flatten().map(|e| e.path()).filter(|p| crate::util::is_image(p)));
            }
        }
        if let Ok(pool) = rayon::ThreadPoolBuilder::new().num_threads(4).build() {
            let cache = self.paths().covers_cache.clone();
            pool.install(|| {
                files.par_iter().for_each(|f| {
                    let _ = crate::covers::custom_master(&cache, f);
                })
            });
        }
        t.elapsed().as_millis() as u64
    }

    /// Import curated playlists (+ EQ bindings) and stylized covers from F2K Custom.
    pub fn import_f2k(&self, f2k_root: &Path) -> Result<F2kImportReport> {
        if self.get_setting("f2k_imported")?.is_some() {
            return Ok(F2kImportReport { skipped: true, ..Default::default() });
        }
        let (pl_dir, profile) = locate(f2k_root)?;
        let mut rep = F2kImportReport::default();

        // seed.json: id → (name, eqPreset)
        let mut seed: HashMap<String, (String, Option<String>)> = HashMap::new();
        if let Ok(b) = std::fs::read(profile.join("curated_playlists").join("seed.json")) {
            let v: serde_json::Value = serde_json::from_slice(&b)?;
            for p in v.get("playlists").and_then(|x| x.as_array()).into_iter().flatten() {
                if let (Some(id), Some(name)) = (p.get("id").and_then(|x| x.as_str()), p.get("name").and_then(|x| x.as_str())) {
                    let eq = p.get("eqPreset").and_then(|x| x.as_str()).map(|s| s.to_string());
                    seed.insert(id.to_string(), (name.to_string(), eq));
                }
            }
        }

        // covers first (so the snapshot built afterwards already sees them)
        let cc = &self.paths().custom_covers;
        rep.album_covers = copy_covers(&profile.join("album_covers"), &cc.join("album_covers"))?;
        rep.artist_covers = copy_covers(&profile.join("artist_covers"), &cc.join("artist_covers"))?;
        self.reload_custom_covers();
        rep.masters_ms = self.prepare_custom_masters();

        // playlists
        if let Some(dir) = pl_dir {
            let mut files: Vec<PathBuf> = std::fs::read_dir(&dir)?
                .flatten()
                .map(|e| e.path())
                .filter(|p| matches!(crate::util::ext_lower(p).as_str(), "m3u8" | "m3u"))
                .collect();
            files.sort();
            for f in files {
                let stem = crate::util::stem(&f);
                let id = stem.split_once('_').filter(|(n, _)| n.chars().all(|c| c.is_ascii_digit())).map(|x| x.1).unwrap_or(&stem);
                let (name, eq) = match seed.get(id) {
                    Some((n, e)) => (Some(n.clone()), e.clone()),
                    None => (None, None),
                };
                // One unreadable playlist must not abort the import: the `f2k_imported` flag below
                // would stay unset and every later start would import the earlier ones again.
                let (pl, st) = match self.import_m3u(&f, name.as_deref(), eq.as_deref()) {
                    Ok(x) => x,
                    Err(e) => {
                        log::warn!("f2k import: playlist {} skipped: {e:#}", f.display());
                        continue;
                    }
                };
                rep.entries_total += st.entries;
                rep.matched_total += st.matched;
                rep.playlists.push(F2kPlaylistReport {
                    id: id.to_string(),
                    name: pl.name,
                    eq_preset: pl.eq_preset,
                    entries: st.entries,
                    matched: st.matched,
                    not_found: st.not_found,
                });
            }
        }
        self.set_setting("f2k_imported", Some(&crate::util::now_ms().to_string()))?;
        Ok(rep)
    }
}
