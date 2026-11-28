//! Durable settings files (`audio.json`, `system.json`, `ui.json`, `window.json`).
//!
//! Writing ([`write_settings`]): temp file → `sync_all` → the previous file becomes `<name>.bak`
//! → the temp file is renamed over the name (atomic replace on NTFS). A power cut or a pulled
//! USB stick leaves either the new file, or no file plus an intact `.bak`.
//!
//! Reading ([`read_json`], [`load`]): the file, else its `.bak`, else nothing. A file that is not
//! JSON at all is moved aside to `<name>.corrupt-<unix secs>` before anything can overwrite it
//! (the newest [`KEEP_CORRUPT`] are kept); a file that parses but has fields that do not fit is
//! loaded field by field (`riff_core::lenient`) and a copy is kept the same way.

use std::io::Write;
use std::path::{Path, PathBuf};

use parking_lot::Mutex;
use serde::de::DeserializeOwned;
use serde::Serialize;
use serde_json::Value;

/// How many `<name>.corrupt-*` copies are kept per settings file.
const KEEP_CORRUPT: usize = 3;

/// Writers are serialized: two saves of the same file must not interleave their temp files.
static WRITE_LOCK: Mutex<()> = Mutex::new(());

fn with_suffix(path: &Path, suffix: &str) -> PathBuf {
    let mut s = path.as_os_str().to_owned();
    s.push(suffix);
    PathBuf::from(s)
}

/// `audio.json` → `audio.json.bak`.
pub fn bak_path(path: &Path) -> PathBuf {
    with_suffix(path, ".bak")
}

/// Rename with a few retries: an antivirus / indexer may hold the target open for a moment.
fn rename_retry(from: &Path, to: &Path) -> std::io::Result<()> {
    for attempt in 0..3 {
        if std::fs::rename(from, to).is_ok() {
            return Ok(());
        }
        std::thread::sleep(std::time::Duration::from_millis(15 << attempt));
    }
    std::fs::rename(from, to)
}

fn write_impl(path: &Path, bytes: &[u8], keep_bak: bool) -> std::io::Result<()> {
    let _g = WRITE_LOCK.lock();
    if let Some(d) = path.parent() {
        std::fs::create_dir_all(d)?;
    }
    let tmp = with_suffix(path, ".tmp");
    let written = std::fs::File::create(&tmp).and_then(|mut f| {
        f.write_all(bytes)?;
        f.sync_all() // the data must be on disk before the rename makes it the settings file
    });
    if let Err(e) = written {
        // full disk / pulled drive: the settings file itself is untouched; do not leave half a
        // temp file behind (on a full disk it would hold the very space the next try needs)
        let _ = std::fs::remove_file(&tmp);
        return Err(e);
    }
    if keep_bak && std::fs::metadata(path).is_ok_and(|m| m.is_file() && m.len() > 0) {
        // The previous version becomes the backup (a rename: no data is copied). A crash right
        // here leaves no settings file at all — the loader then falls back to the `.bak`.
        if let Err(e) = rename_retry(path, &bak_path(path)) {
            log::warn!("{}: could not keep a backup: {e}", path.display());
        }
    }
    rename_retry(&tmp, path).inspect_err(|_| {
        let _ = std::fs::remove_file(&tmp);
    })
}

/// Atomic, fsynced write without a backup (caches: AutoEQ index, downloaded profiles).
pub fn write_atomic(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    write_impl(path, bytes, false)
}

/// Atomic, fsynced write of a settings file; the previous version is kept as `<name>.bak`.
pub fn write_settings(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    write_impl(path, bytes, true)
}

fn unix_secs() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

/// A free `<path>.<tag>-<unix secs>` name (two in the same second get `-1`, `-2` …).
pub fn stamped_path(path: &Path, tag: &str) -> PathBuf {
    let base = with_suffix(path, &format!(".{tag}-{}", unix_secs()));
    let mut p = base.clone();
    let mut n = 0;
    while p.exists() {
        n += 1;
        p = with_suffix(&base, &format!("-{n}"));
    }
    p
}

/// Delete all but the newest `keep` siblings named `<file name>.corrupt-*`.
fn prune_corrupt(path: &Path, keep: usize) {
    let (Some(dir), Some(name)) = (path.parent(), path.file_name().and_then(|n| n.to_str())) else { return };
    let prefix = format!("{name}.corrupt-");
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    let mut found: Vec<(std::time::SystemTime, PathBuf)> = rd
        .flatten()
        .filter(|e| e.file_name().to_str().is_some_and(|n| n.starts_with(&prefix)))
        .filter_map(|e| Some((e.metadata().ok()?.modified().ok()?, e.path())))
        .collect();
    found.sort_by_key(|f| std::cmp::Reverse(f.0)); // newest first
    for (_, p) in found.into_iter().skip(keep) {
        let _ = std::fs::remove_file(p);
    }
}

/// Put an unreadable settings file out of harm's way: `<name>.corrupt-<ts>`. `moved` = rename it
/// (the name becomes free, so the next save cannot rotate the bad file into `.bak`); otherwise
/// a copy is taken and the file stays.
pub fn preserve_corrupt(path: &Path, moved: bool) -> Option<PathBuf> {
    let to = stamped_path(path, "corrupt");
    let r = if moved { std::fs::rename(path, &to).or_else(|_| std::fs::copy(path, &to).map(|_| ())) } else { std::fs::copy(path, &to).map(|_| ()) };
    match r {
        Ok(()) => {
            log::warn!("{}: kept as {}", path.display(), to.display());
            prune_corrupt(path, KEEP_CORRUPT);
            Some(to)
        }
        Err(e) => {
            log::warn!("{}: could not keep a copy of the unreadable file: {e}", path.display());
            None
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Source {
    /// The settings file itself.
    Main,
    /// The file was missing or unreadable; its `.bak` was used.
    Backup,
    /// Neither exists / parses → defaults.
    Missing,
}

fn parse(bytes: &[u8]) -> Result<Value, String> {
    // UTF-8 BOM from a hand edit in Notepad is fine
    let bytes = bytes.strip_prefix(b"\xEF\xBB\xBF").unwrap_or(bytes);
    serde_json::from_slice::<Value>(bytes).map_err(|e| e.to_string())
}

/// The settings file as JSON — from the file, or from its backup when the file is missing,
/// truncated, zero-filled or otherwise not JSON (that file is preserved as `.corrupt-<ts>`).
pub fn read_json(path: &Path) -> (Option<Value>, Source) {
    match std::fs::read(path) {
        Ok(bytes) => match parse(&bytes) {
            Ok(v) => return (Some(v), Source::Main),
            Err(e) => {
                log::warn!("{} is not valid JSON ({e}; {} bytes)", path.display(), bytes.len());
                preserve_corrupt(path, true);
            }
        },
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => log::warn!("{}: cannot read: {e}", path.display()),
    }
    let bak = bak_path(path);
    match std::fs::read(&bak) {
        Ok(bytes) => match parse(&bytes) {
            Ok(v) => {
                log::warn!("{}: restored from {}", path.display(), bak.display());
                (Some(v), Source::Backup)
            }
            Err(e) => {
                log::warn!("{} is not valid JSON either ({e})", bak.display());
                (None, Source::Missing)
            }
        },
        Err(_) => (None, Source::Missing),
    }
}

/// Fields of a parsed file did not fit: log them and keep a copy of the file (once per load).
pub fn report_dropped(path: &Path, src: Source, dropped: &[String]) {
    if dropped.is_empty() {
        return;
    }
    log::warn!("{}: ignored fields that do not fit (defaults used): {}", path.display(), dropped.join(", "));
    let bak = bak_path(path);
    preserve_corrupt(if src == Source::Backup { &bak } else { path }, false);
}

/// Load a settings struct tolerantly: defaults for a missing file, the backup for a broken one,
/// field-by-field for fields that do not fit.
pub fn load<T: DeserializeOwned + Serialize + Default>(path: &Path) -> T {
    let (v, src) = read_json(path);
    let Some(v) = v else { return T::default() };
    let (t, dropped) = riff_core::lenient::from_value::<T>(&v);
    report_dropped(path, src, &dropped);
    t
}

#[cfg(test)]
mod tests {
    use super::*;
    use riff_core::{AudioSettings, OutputMode, ReplayGainMode, SystemSettings};

    fn tmp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("riff-persist-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    fn corrupt_files(dir: &Path, name: &str) -> Vec<PathBuf> {
        let mut v: Vec<_> = std::fs::read_dir(dir).unwrap().flatten().map(|e| e.path()).filter(|p| p.file_name().unwrap().to_str().unwrap().starts_with(&format!("{name}.corrupt-"))).collect();
        v.sort();
        v
    }

    #[test]
    fn write_keeps_one_backup_and_no_temp_file() {
        let d = tmp("write");
        let p = d.join("audio.json");
        write_settings(&p, b"{\"v\":1}").unwrap();
        assert!(!bak_path(&p).exists(), "nothing to back up on the first write");
        write_settings(&p, b"{\"v\":2}").unwrap();
        write_settings(&p, b"{\"v\":3}").unwrap();
        assert_eq!(std::fs::read(&p).unwrap(), b"{\"v\":3}");
        assert_eq!(std::fs::read(bak_path(&p)).unwrap(), b"{\"v\":2}", "the previous version");
        assert!(!with_suffix(&p, ".tmp").exists());
        // caches: no backup
        let c = d.join("index.md");
        write_atomic(&c, b"a").unwrap();
        write_atomic(&c, b"b").unwrap();
        assert!(!bak_path(&c).exists());
        let _ = std::fs::remove_dir_all(d);
    }

    /// The temp file cannot be written (full disk, a folder in its place): the save fails, the
    /// settings file and its backup stay exactly as they were.
    #[test]
    fn failed_write_leaves_the_settings_file_alone() {
        let d = tmp("fail");
        let p = d.join("audio.json");
        write_settings(&p, br#"{"v":1}"#).unwrap();
        write_settings(&p, br#"{"v":2}"#).unwrap();
        std::fs::create_dir(d.join("audio.json.tmp")).unwrap();
        assert!(write_settings(&p, br#"{"v":3}"#).is_err());
        assert_eq!(std::fs::read(&p).unwrap(), br#"{"v":2}"#);
        assert_eq!(std::fs::read(bak_path(&p)).unwrap(), br#"{"v":1}"#);
        // the obstacle gone → the next save works again
        std::fs::remove_dir(d.join("audio.json.tmp")).unwrap();
        write_settings(&p, br#"{"v":3}"#).unwrap();
        assert_eq!(std::fs::read(&p).unwrap(), br#"{"v":3}"#);
        assert!(!d.join("audio.json.tmp").exists());
        let _ = std::fs::remove_dir_all(d);
    }

    #[test]
    fn truncated_file_falls_back_to_the_backup_and_is_preserved() {
        let d = tmp("trunc");
        let p = d.join("system.json");
        let good = SystemSettings { close_to_tray: true, discord_app_id: "123".into(), ..Default::default() };
        write_settings(&p, &serde_json::to_vec(&good).unwrap()).unwrap();
        write_settings(&p, &serde_json::to_vec(&SystemSettings { minimize_to_tray: true, ..good.clone() }).unwrap()).unwrap();
        // power cut: the newest file is cut in half
        let full = std::fs::read(&p).unwrap();
        std::fs::write(&p, &full[..full.len() / 2]).unwrap();
        let (v, src) = read_json(&p);
        assert_eq!(src, Source::Backup);
        assert!(v.is_some());
        let back: SystemSettings = load(&p); // (second load: the main file is gone now → backup again)
        assert_eq!(back, good, "the previous good version");
        let kept = corrupt_files(&d, "system.json");
        assert_eq!(kept.len(), 1, "the unreadable file is kept, not overwritten");
        assert_eq!(std::fs::read(&kept[0]).unwrap(), &full[..full.len() / 2]);
        assert!(!p.exists(), "moved aside: the next save cannot rotate it into .bak");
        // the next save does not lose the good backup's content either
        write_settings(&p, &serde_json::to_vec(&back).unwrap()).unwrap();
        assert_eq!(load::<SystemSettings>(&p), good);
        let _ = std::fs::remove_dir_all(d);
    }

    #[test]
    fn zero_filled_or_empty_without_backup_gives_defaults() {
        let d = tmp("zero");
        let p = d.join("audio.json");
        std::fs::write(&p, [0u8; 64]).unwrap();
        assert_eq!(load::<AudioSettings>(&p), AudioSettings::default());
        assert_eq!(corrupt_files(&d, "audio.json").len(), 1);
        std::fs::write(&p, b"").unwrap();
        assert_eq!(read_json(&p), (None, Source::Missing));
        assert_eq!(read_json(&d.join("nope.json")), (None, Source::Missing));
        assert_eq!(corrupt_files(&d, "audio.json").len(), 2);
        let _ = std::fs::remove_dir_all(d);
    }

    #[test]
    fn wrong_fields_keep_the_rest_and_a_copy() {
        let d = tmp("fields");
        let p = d.join("audio.json");
        std::fs::write(&p, "\u{feff}{\"mode\":\"exclusive\",\"replayGain\":\"quantum\",\"crossfadeMs\":900,\"new\":1}").unwrap();
        let a: AudioSettings = load(&p);
        assert_eq!((a.mode, a.crossfade_ms, a.replay_gain), (OutputMode::Exclusive, 900, ReplayGainMode::Album));
        assert!(p.exists(), "still the settings file");
        assert_eq!(corrupt_files(&d, "audio.json").len(), 1, "copy kept before the next save overwrites it");
        let _ = std::fs::remove_dir_all(d);
    }

    #[test]
    fn only_the_newest_corrupt_copies_are_kept() {
        let d = tmp("prune");
        let p = d.join("ui.json");
        for i in 0..6 {
            std::fs::write(&p, format!("garbage {i}")).unwrap();
            assert_eq!(read_json(&p).1, Source::Missing);
        }
        assert_eq!(corrupt_files(&d, "ui.json").len(), KEEP_CORRUPT);
        let _ = std::fs::remove_dir_all(d);
    }
}
