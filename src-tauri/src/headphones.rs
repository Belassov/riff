//! Headphone correction glue: persisted settings (audio.json → `headphones`), A/B bypass, the
//! AutoEQ results index (online search, cached in data/headphones/index.md), profile download
//! (data/headphones/profiles/*.json) and import of a local ParametricEQ.txt / Equalizer APO config.
//!
//! The DSP lives in riff-engine (`dsp::headphone`); this file only decides *what* the engine gets:
//! `enabled && !bypass` → the profile's parametric EQ, otherwise `None`.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, SystemTime};

use parking_lot::Mutex;
use riff_core::i18n::{tr, tr_args};
use riff_core::{HeadphoneProfile, HeadphoneSearchResult, HeadphoneSettings};
use riff_engine::dsp::headphone::{bundled_profile, parse_apo, parse_autoeq_csv, BUNDLED, DEFAULT_PROFILE};
use riff_engine::Player;
use tauri::{AppHandle, State};

use crate::state::AppState;

type S<'a> = State<'a, Arc<AppState>>;
type R<T> = Result<T, String>;

const RESULTS_BASE: &str = "https://raw.githubusercontent.com/jaakkopasanen/AutoEq/master/results/";
const INDEX_MAX_AGE: Duration = Duration::from_secs(7 * 24 * 3600);
const SEARCH_LIMIT: usize = 60;

fn e<E: std::fmt::Display>(err: E) -> String {
    format!("{err:#}")
}

#[derive(Clone)]
struct IndexEntry {
    /// Results path as URL-encoded in INDEX.md (`oratory1990/over-ear/Beyerdynamic%20DT%20770%20Pro`).
    id: String,
    name: String,
    source: String,
    rig: Option<String>,
    form: String,
    /// Normalized "name source" + the same without spaces (for "dt770" ↔ "DT 770").
    hay: String,
    hay_tight: String,
}

pub struct Headphones {
    settings: Mutex<HeadphoneSettings>,
    bypass: AtomicBool,
    index: Mutex<Option<Arc<Vec<IndexEntry>>>>,
}

impl Headphones {
    /// Saved settings; a missing profile gets the bundled DT 770 PRO preselected (still off).
    pub fn new(mut saved: HeadphoneSettings) -> Headphones {
        if saved.profile.is_none() {
            saved.profile = bundled_profile(DEFAULT_PROFILE);
        }
        saved.strength = clamp01(saved.strength, 1.0);
        saved.bass_strength = clamp01(saved.bass_strength, 1.0);
        Headphones { settings: Mutex::new(saved), bypass: AtomicBool::new(false), index: Mutex::new(None) }
    }

    pub fn settings(&self) -> HeadphoneSettings {
        self.settings.lock().clone()
    }

    /// Push the effective state to the engine.
    pub fn apply(&self, player: &Player) {
        let s = self.settings.lock().clone();
        let on = s.enabled && !self.bypass.load(Ordering::Relaxed);
        player.set_headphone_strength(s.strength, s.bass_strength);
        player.set_headphone_eq(if on { s.profile.map(|p| p.eq) } else { None });
        // crossfeed is its own switch: independent of the correction on/off and of A/B
        player.set_crossfeed(s.crossfeed);
    }
}

fn clamp01(v: f32, dflt: f32) -> f32 {
    if v.is_finite() {
        v.clamp(0.0, 1.0)
    } else {
        dflt
    }
}

fn dir() -> PathBuf {
    riff_core::paths::headphones_dir()
}

fn profile_cache_path(id: &str) -> PathBuf {
    // by characters: `String::truncate(150)` panics when byte 150 is inside a multi-byte character
    let name: String = percent_decode(id).chars().map(|c| if c.is_alphanumeric() { c } else { '_' }).take(150).collect();
    dir().join("profiles").join(format!("{name}.json"))
}

/// A results path from the AutoEQ index: `source/form/Model` segments, nothing that could walk
/// out of `results/` on the host (`..`, absolute paths, another scheme, a query).
fn valid_profile_id(id: &str) -> bool {
    let decoded = percent_decode(id);
    !id.is_empty()
        && id.len() <= 400
        && !decoded.chars().any(|c| c.is_control() || c == '\\')
        && !decoded.contains("://")
        && decoded.split('/').all(|seg| !seg.is_empty() && seg != "." && seg != "..")
}

fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        let hex = |c: u8| (c as char).to_digit(16);
        if b[i] == b'%' && i + 2 < b.len() {
            if let (Some(h), Some(l)) = (hex(b[i + 1]), hex(b[i + 2])) {
                out.push((h * 16 + l) as u8);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// INDEX.md hrefs are mostly encoded already; make the few raw specials URL-safe.
fn url_path(id: &str) -> String {
    id.replace('#', "%23").replace('?', "%3F").replace('+', "%2B")
}

fn normalize(s: &str) -> String {
    s.to_lowercase()
        .replace(['ω', 'Ω'], " ohm")
        .replace(" ом", " ohm") // i18n-ok: search input matching (a Russian user types «250 ом»)
        .replace("ом", " ohm") // i18n-ok: same
        .chars()
        .map(|c| if c.is_alphanumeric() { c } else { ' ' })
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

/// `- [Name](./source/form dir/Name%20Enc) by Source on Rig`
fn parse_index(md: &str) -> Vec<IndexEntry> {
    let mut out = Vec::with_capacity(9000);
    for line in md.lines() {
        let Some(l) = line.strip_prefix("- [") else { continue };
        let Some(sep) = l.find("](./") else { continue };
        let name = l[..sep].trim().to_string();
        let rest = &l[sep + 4..];
        let Some(end) = rest.find(") by ") else { continue };
        let id = rest[..end].trim_end_matches('/').to_string();
        let tail = rest[end + 5..].trim();
        let (source, rig) = match tail.split_once(" on ") {
            Some((s, r)) => (s.trim().to_string(), Some(r.trim().to_string())),
            None => (tail.to_string(), None),
        };
        let form_dir = percent_decode(id.split('/').nth(1).unwrap_or("")).to_lowercase();
        let form = ["over-ear", "in-ear", "earbud"].iter().find(|f| form_dir.contains(**f)).map_or("", |f| *f).to_string();
        let hay = normalize(&format!("{name} {source}"));
        let hay_tight = hay.replace(' ', "");
        out.push(IndexEntry { id, name, source, rig, form, hay, hay_tight });
    }
    out
}

fn http() -> &'static reqwest::Client {
    static C: std::sync::OnceLock<reqwest::Client> = std::sync::OnceLock::new();
    C.get_or_init(|| {
        reqwest::Client::builder()
            .user_agent("Riff-music-player")
            .timeout(Duration::from_secs(25))
            .connect_timeout(Duration::from_secs(10))
            .https_only(true) // also for redirects: never downgraded to plain http
            .build()
            .expect("http client")
    })
}

/// The whole AutoEQ index is ≈ 1 MB; a profile or a response curve a few KB.
const INDEX_MAX_BYTES: usize = 8 << 20;
const PROFILE_MAX_BYTES: usize = 1 << 20;
// the real index (≈ 1 MB, ~9000 entries) and a profile fit with room to spare
const _: () = assert!(INDEX_MAX_BYTES >= 4 << 20 && PROFILE_MAX_BYTES >= 256 << 10);

/// Append a body chunk, refusing to grow past `max` (a wrong / hostile server must not be able
/// to make the app buffer an endless response).
fn push_capped(body: &mut Vec<u8>, chunk: &[u8], max: usize) -> anyhow::Result<()> {
    if body.len() + chunk.len() > max {
        anyhow::bail!(too_big(max));
    }
    body.extend_from_slice(chunk);
    Ok(())
}

fn too_big(max: usize) -> String {
    tr_args("headphones.responseTooBig", "the server's response is larger than {kb} KB", &[("kb", &(max / 1024))])
}

/// GET `url` as text, at most `max` bytes. `None` = 404.
async fn fetch_text(url: &str, max: usize) -> anyhow::Result<Option<String>> {
    let r = http().get(url).send().await?;
    if r.status() == reqwest::StatusCode::NOT_FOUND {
        return Ok(None);
    }
    let mut r = r.error_for_status()?;
    if r.content_length().is_some_and(|n| n > max as u64) {
        anyhow::bail!(too_big(max));
    }
    let mut body = Vec::new();
    while let Some(chunk) = r.chunk().await? {
        push_capped(&mut body, &chunk, max)?;
    }
    Ok(Some(String::from_utf8_lossy(&body).into_owned()))
}

impl Headphones {
    async fn index(&self) -> anyhow::Result<Arc<Vec<IndexEntry>>> {
        let loaded = self.index.lock().clone(); // guard dropped here: never held across an await
        if let Some(i) = loaded {
            return Ok(i);
        }
        let path = dir().join("index.md");
        let age = std::fs::metadata(&path).and_then(|m| m.modified()).ok().and_then(|t| SystemTime::now().duration_since(t).ok());
        let cached = std::fs::read_to_string(&path).ok();
        let fresh = age.is_some_and(|a| a < INDEX_MAX_AGE);
        let text = if let (Some(c), true) = (&cached, fresh) {
            c.clone()
        } else {
            match fetch_text(&format!("{RESULTS_BASE}INDEX.md"), INDEX_MAX_BYTES).await {
                Ok(Some(t)) if t.contains("](./") => {
                    let _ = std::fs::create_dir_all(dir());
                    if let Err(err) = crate::window::write_atomic(&path, t.as_bytes()) {
                        log::warn!("headphones: index cache write: {err}");
                    }
                    t
                }
                other => match cached {
                    Some(c) => {
                        log::warn!("headphones: index refresh failed ({:?}), using the cached copy", other.err());
                        c
                    }
                    None => match other {
                        Err(err) => anyhow::bail!(tr_args(
                            "headphones.indexFailed",
                            "couldn't load the AutoEQ headphone list: {error}",
                            &[("error", &format!("{err:#}"))]
                        )),
                        _ => anyhow::bail!(tr("headphones.indexUnavailable", "the AutoEQ headphone list is unavailable")),
                    },
                },
            }
        };
        let idx = Arc::new(parse_index(&text));
        log::info!("headphones: AutoEQ index {} entries", idx.len());
        *self.index.lock() = Some(idx.clone());
        Ok(idx)
    }
}

fn search(idx: &[IndexEntry], query: &str) -> Vec<HeadphoneSearchResult> {
    let q = normalize(query);
    let toks: Vec<&str> = q.split_whitespace().collect();
    if toks.is_empty() {
        return Vec::new();
    }
    let mut hits: Vec<(i32, &IndexEntry)> = idx
        .iter()
        .filter(|e| toks.iter().all(|t| e.hay.contains(t) || e.hay_tight.contains(t)))
        .map(|e| {
            let name = normalize(&e.name);
            let mut score = 0;
            if name == q {
                score += 50;
            }
            if name.starts_with(&q) || name.split(' ').skip(1).collect::<Vec<_>>().join(" ").starts_with(&q) {
                score += 10;
            }
            score += match e.source.as_str() {
                "oratory1990" => 6,
                "crinacle" => 3,
                "Rtings" | "Innerfidelity" => 1,
                _ => 0,
            };
            score -= (name.len() as i32 / 12).min(5); // shorter (base model) names first
            (score, e)
        })
        .collect();
    hits.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.name.cmp(&b.1.name)));
    hits.into_iter()
        .take(SEARCH_LIMIT)
        .map(|(_, e)| HeadphoneSearchResult {
            id: e.id.clone(),
            name: e.name.clone(),
            source: e.source.clone(),
            rig: e.rig.clone(),
            form: e.form.clone(),
            cached: profile_cache_path(&e.id).is_file(),
        })
        .collect()
}

fn bundled_hits(query: &str) -> Vec<HeadphoneSearchResult> {
    let q = normalize(query);
    let toks: Vec<&str> = q.split_whitespace().collect();
    BUNDLED
        .iter()
        .filter(|b| {
            let hay = normalize(&format!("{} {}", b.name, b.source));
            let tight = hay.replace(' ', "");
            !toks.is_empty() && toks.iter().all(|t| hay.contains(t) || tight.contains(t))
        })
        .map(|b| HeadphoneSearchResult {
            id: format!("bundled:{}", b.key),
            name: b.name.into(),
            source: tr_args("headphones.bundledSource", "{source} · built-in", &[("source", &b.source)]),
            rig: None,
            form: "over-ear".into(),
            cached: true,
        })
        .collect()
}

/// Import a local Equalizer APO / AutoEQ file (+ the sibling AutoEQ CSV if present).
fn import_file(path: &Path) -> anyhow::Result<HeadphoneProfile> {
    // an EQ config is a few hundred bytes; never slurp whatever file the path points at
    if std::fs::metadata(path)?.len() > 1 << 20 {
        anyhow::bail!(tr("headphones.fileTooBig", "the file is too large for an equalizer profile"));
    }
    let text = std::fs::read_to_string(path)?;
    let eq = parse_apo(&text)?;
    let stem = path.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
    let name = stem.trim_end_matches(" ParametricEQ").trim_end_matches("ParametricEQ").trim().to_string();
    let csv = path.with_file_name(format!("{name}.csv"));
    // (same size rule for the optional response curve next to it)
    let small = std::fs::metadata(&csv).is_ok_and(|m| m.is_file() && m.len() <= PROFILE_MAX_BYTES as u64);
    let curve = if small { std::fs::read_to_string(&csv).ok().and_then(|t| parse_autoeq_csv(&t)) } else { None };
    Ok(HeadphoneProfile {
        id: format!("file:{}", path.display()),
        // saved with the profile (headphones settings): stays in the language of the import
        name: if name.is_empty() { tr("headphones.importedName", "Imported profile") } else { name },
        source: tr("headphones.fileSource", "file"),
        eq,
        curve,
    })
}

// ---------------- commands ----------------

#[tauri::command]
pub fn get_headphone_settings(st: S<'_>) -> HeadphoneSettings {
    st.headphones.settings()
}

#[tauri::command]
pub fn set_headphone_settings(st: S<'_>, settings: HeadphoneSettings) {
    let mut s = settings;
    s.strength = clamp01(s.strength, 1.0);
    s.bass_strength = clamp01(s.bass_strength, 1.0);
    if s.profile.as_ref().is_some_and(|p| p.eq.filters.is_empty()) {
        s.profile = None;
    }
    *st.headphones.settings.lock() = s;
    st.headphones.apply(&st.player);
    // persisted by the session saver (≤ 3 s) and on exit — not here: this runs on the UI thread
    // once per tick of the strength slider, and a save is a serialize + fsync + rename
    st.dirty.store(true, Ordering::Relaxed);
}

/// A/B: temporarily bypass the correction (not persisted).
#[tauri::command]
pub fn set_headphone_bypass(st: S<'_>, on: bool) {
    st.headphones.bypass.store(on, Ordering::Relaxed);
    st.headphones.apply(&st.player);
}

#[tauri::command]
pub async fn search_headphone_profiles(st: S<'_>, query: String) -> R<Vec<HeadphoneSearchResult>> {
    let hp = st.inner().clone();
    let mut out = bundled_hits(&query);
    let idx = hp.headphones.index().await.map_err(e)?;
    let q = query.clone();
    let found = tauri::async_runtime::spawn_blocking(move || search(&idx, &q)).await.map_err(e)?;
    out.extend(found);
    Ok(out)
}

#[tauri::command]
pub async fn download_headphone_profile(st: S<'_>, id: String) -> R<HeadphoneProfile> {
    if let Some(key) = id.strip_prefix("bundled:") {
        return bundled_profile(key).ok_or_else(|| tr_args("headphones.noBundled", "no built-in profile {key}", &[("key", &key)]));
    }
    if !valid_profile_id(&id) {
        return Err(tr("headphones.badId", "invalid profile id"));
    }
    let cache = profile_cache_path(&id);
    if let Some(p) = std::fs::read(&cache).ok().and_then(|b| serde_json::from_slice::<HeadphoneProfile>(&b).ok()) {
        return Ok(p);
    }
    let entry = st.headphones.index().await.ok().and_then(|i| i.iter().find(|x| x.id == id).cloned());
    let last = id.rsplit('/').next().unwrap_or(&id).to_string();
    let base = format!("{RESULTS_BASE}{}/{}", url_path(&id), url_path(&last));
    let apo = fetch_text(&format!("{base}%20ParametricEQ.txt"), PROFILE_MAX_BYTES)
        .await
        .map_err(|err| tr_args("headphones.downloadFailed", "couldn't download the profile: {error}", &[("error", &format!("{err:#}"))]))?
        .ok_or_else(|| tr("headphones.noParametric", "this model has no parametric AutoEQ profile"))?;
    let eq = parse_apo(&apo).map_err(e)?;
    let curve = match fetch_text(&format!("{base}.csv"), PROFILE_MAX_BYTES).await {
        Ok(Some(t)) => parse_autoeq_csv(&t),
        _ => None,
    };
    let decoded = percent_decode(&id);
    let p = HeadphoneProfile {
        id: format!("autoeq:{id}"),
        name: entry.as_ref().map_or_else(|| percent_decode(&last), |x| x.name.clone()),
        source: entry.map_or_else(|| decoded.split('/').next().unwrap_or("AutoEQ").to_string(), |x| x.source),
        eq,
        curve,
    };
    let _ = std::fs::create_dir_all(cache.parent().unwrap());
    if let Ok(bytes) = serde_json::to_vec(&p) {
        if let Err(err) = crate::window::write_atomic(&cache, &bytes) {
            log::warn!("headphones: cache {}: {err}", cache.display());
        }
    }
    Ok(p)
}

/// `path = None` opens a file dialog; `Ok(None)` = cancelled.
#[tauri::command]
pub async fn import_headphone_profile(app: AppHandle, path: Option<String>) -> R<Option<HeadphoneProfile>> {
    let path = match path {
        Some(p) => Some(PathBuf::from(p)),
        // test mode: no native dialog (answer from RIFF_TEST_PICK_FILE, see testmode.rs)
        None if crate::testmode::enabled() => crate::testmode::dialog_answer("RIFF_TEST_PICK_FILE").map(PathBuf::from),
        None => {
            use tauri_plugin_dialog::DialogExt;
            let (tx, rx) = std::sync::mpsc::channel();
            app.dialog()
                .file()
                .set_title(tr("headphones.importTitle", "Correction profile (ParametricEQ.txt / Equalizer APO)"))
                .add_filter("Equalizer APO / AutoEQ", &["txt", "cfg"])
                .pick_file(move |p| {
                    let _ = tx.send(p.and_then(|p| p.into_path().ok()));
                });
            tauri::async_runtime::spawn_blocking(move || rx.recv().ok().flatten()).await.map_err(e)?
        }
    };
    let Some(path) = path else { return Ok(None) };
    tauri::async_runtime::spawn_blocking(move || import_file(&path).map(Some).map_err(e)).await.map_err(e)?
}

#[cfg(test)]
mod tests {
    use super::*;

    const MD: &str = "# Index\n\n- [Beyerdynamic DT 770 Pro](./oratory1990/over-ear/Beyerdynamic%20DT%20770%20Pro) by oratory1990\n\
- [Beyerdynamic DT 770 Pro (250 Ohm)](./crinacle/GRAS%2043AG-7%20over-ear/Beyerdynamic%20DT%20770%20Pro%20(250%20Ohm)) by crinacle on GRAS 43AG-7\n\
- [1MORE Aero (ANC Off)](./HypetheSonics/GRAS%20RA0045%20in-ear/1MORE%20Aero%20(ANC%20Off)) by HypetheSonics on GRAS RA0045\n\
- [Sennheiser HD 600](./oratory1990/over-ear/Sennheiser%20HD%20600) by oratory1990\n";

    #[test]
    fn index_parse_and_search() {
        let idx = parse_index(MD);
        assert_eq!(idx.len(), 4);
        assert_eq!(idx[1].id, "crinacle/GRAS%2043AG-7%20over-ear/Beyerdynamic%20DT%20770%20Pro%20(250%20Ohm)");
        assert_eq!(idx[1].rig.as_deref(), Some("GRAS 43AG-7"));
        assert_eq!(idx[1].form, "over-ear");
        assert_eq!(idx[2].name, "1MORE Aero (ANC Off)");
        assert_eq!(idx[2].form, "in-ear");
        let r = search(&idx, "dt770");
        assert_eq!(r.len(), 2);
        assert_eq!(r[0].source, "oratory1990", "oratory1990 ranks first");
        let r = search(&idx, "DT 770 250 Ом");
        assert_eq!(r.len(), 1);
        assert_eq!(r[0].source, "crinacle");
        assert!(search(&idx, "hd600")[0].name.contains("HD 600"));
        assert!(search(&idx, "  ").is_empty());
        assert_eq!(bundled_hits("dt 770").len(), 2);
        assert_eq!(percent_decode("a%20b%28c%29"), "a b(c)");
    }

    #[test]
    fn downloads_are_size_capped() {
        let mut body = Vec::new();
        push_capped(&mut body, &[0u8; 600], 1000).unwrap();
        assert!(push_capped(&mut body, &[0u8; 600], 1000).is_err(), "an endless response is cut off");
        assert_eq!(body.len(), 600, "nothing past the cap is buffered");
        push_capped(&mut body, &[0u8; 400], 1000).unwrap();
    }

    #[test]
    fn profile_ids_cannot_leave_the_results_folder() {
        assert!(valid_profile_id("oratory1990/over-ear/Beyerdynamic%20DT%20770%20Pro"));
        assert!(valid_profile_id("crinacle/GRAS%2043AG-7%20over-ear/Beyerdynamic%20DT%20770%20Pro%20(250%20Ohm)"));
        for bad in ["", "../../README.md", "a/%2e%2e/b", "a/../b", "/etc/passwd", "a//b", "https://evil.example/x", r"a\..\b", "a/b\n"] {
            assert!(!valid_profile_id(bad), "{bad:?}");
        }
        // a long non-ASCII name must not panic (byte 150 inside a character)
        let long = "я".repeat(200);
        let p = profile_cache_path(&long);
        assert_eq!(p.file_stem().unwrap().to_string_lossy().chars().count(), 150);
    }

    #[test]
    fn import_parses_file_and_sibling_csv() {
        let d = std::env::temp_dir().join(format!("riff-hp-{}", std::process::id()));
        std::fs::create_dir_all(&d).unwrap();
        let f = d.join("My Phones ParametricEQ.txt");
        std::fs::write(&f, "Preamp: -2 dB\nFilter 1: ON PK Fc 1000 Hz Gain 2 dB Q 1.0\n").unwrap();
        let mut csv = String::from("frequency,raw,target\n");
        for i in 0..20 {
            csv.push_str(&format!("{},{},0\n", 20.0 * 1.5f32.powi(i), i as f32 * 0.1));
        }
        std::fs::write(d.join("My Phones.csv"), csv).unwrap();
        let p = import_file(&f).unwrap();
        assert_eq!(p.name, "My Phones");
        assert_eq!(p.eq.filters.len(), 1);
        assert!(p.curve.is_some());
        assert!(import_file(&d.join("missing.txt")).is_err());
        let _ = std::fs::remove_dir_all(d);
    }
}
