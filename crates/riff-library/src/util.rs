//! Small shared helpers: path keys, time conversion, F2K slugs, short random ids, hashing,
//! numeric parsing of tag strings. No I/O except metadata time helpers.

use std::collections::hash_map::RandomState;
use std::hash::{BuildHasher, Hash, Hasher};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

/// Audio extensions the scanner indexes (lowercase, no dot).
pub const AUDIO_EXTS: &[&str] = &[
    "flac", "m4a", "mp4", "alac", "aac", "mp3", "ogg", "oga", "opus", "wav", "aif", "aiff", "wv", "ape", "dsf",
    "dff", "wma", "tta", "mpc",
];
/// Image extensions considered as folder art.
pub const IMAGE_EXTS: &[&str] = &["jpg", "jpeg", "png", "webp", "bmp", "gif"];

pub fn ext_lower(p: &Path) -> String {
    p.extension().and_then(|e| e.to_str()).map(|e| e.to_ascii_lowercase()).unwrap_or_default()
}
pub fn is_audio(p: &Path) -> bool {
    AUDIO_EXTS.contains(&ext_lower(p).as_str())
}
pub fn is_image(p: &Path) -> bool {
    IMAGE_EXTS.contains(&ext_lower(p).as_str())
}
pub fn is_cue(p: &Path) -> bool {
    ext_lower(p) == "cue"
}

/// Case-insensitive, separator-normalized key used for path identity (Windows paths are
/// case-insensitive). `C:/Music/A.flac` and `c:\music\a.FLAC` map to the same key.
pub fn path_key(p: &str) -> String {
    let mut s = p.replace('/', "\\");
    while s.len() > 3 && s.ends_with('\\') {
        s.pop();
    }
    // Strip Windows verbatim prefix if present.
    if let Some(rest) = s.strip_prefix("\\\\?\\") {
        s = rest.to_string();
    }
    s.to_lowercase()
}

/// True when `child` (a path key) is inside `root` (a path key) or equal to it.
pub fn key_under(child: &str, root: &str) -> bool {
    if child == root {
        return true;
    }
    let root = root.trim_end_matches('\\');
    child.len() > root.len() && child.starts_with(root) && child.as_bytes()[root.len()] == b'\\'
}

/// Parent directory as a string (empty when none).
pub fn parent_str(p: &str) -> String {
    Path::new(p).parent().map(|d| d.to_string_lossy().into_owned()).unwrap_or_default()
}

pub fn to_ms(t: SystemTime) -> i64 {
    t.duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

pub fn now_ms() -> i64 {
    riff_core::now_ms()
}

/// `(mtime_ms, size, created_ms)` of a file. Missing values become 0.
pub fn file_stat(p: &Path) -> Option<(i64, u64, i64)> {
    let m = std::fs::metadata(p).ok()?;
    if !m.is_file() {
        return None;
    }
    let mt = m.modified().map(to_ms).unwrap_or(0);
    let ct = m.created().map(to_ms).unwrap_or(mt);
    Some((mt, m.len(), ct))
}

/// F2K slug rule: lowercase, `&`/`+` → " and ", runs of non `[a-z0-9]` → `_`, trimmed.
pub fn slugify(name: &str) -> String {
    let s = name.trim().to_lowercase().replace(['&', '+'], " and ");
    let mut out = String::with_capacity(s.len());
    let mut pending_us = false;
    for c in s.chars() {
        if c.is_ascii_lowercase() || c.is_ascii_digit() {
            if pending_us && !out.is_empty() {
                out.push('_');
            }
            pending_us = false;
            out.push(c);
        } else {
            pending_us = true;
        }
    }
    out
}

/// F2K album slug `<slug(artist)>__<slug(album)>`, max 115 chars.
pub fn album_slug(artist: &str, album: &str) -> String {
    let mut s = format!("{}__{}", slugify(artist), slugify(album));
    if s.len() > 115 {
        s.truncate(115);
        while s.ends_with('_') {
            s.pop();
        }
    }
    s
}

static ID_COUNTER: AtomicU64 = AtomicU64::new(0);

/// Short random id (8 chars, base36) for playlists.
pub fn short_id() -> String {
    let mut h = RandomState::new().build_hasher();
    now_ms().hash(&mut h);
    ID_COUNTER.fetch_add(1, Ordering::Relaxed).hash(&mut h);
    std::thread::current().id().hash(&mut h);
    let mut v = h.finish();
    const A: &[u8] = b"0123456789abcdefghijklmnopqrstuvwxyz";
    let mut s = String::with_capacity(8);
    for _ in 0..8 {
        s.push(A[(v % 36) as usize] as char);
        v /= 36;
    }
    s
}

/// Stable 64-bit FNV-1a hash (does not change between runs/versions — used in cover keys).
pub fn fnv64(parts: &[&[u8]]) -> u64 {
    let mut h: u64 = 0xcbf29ce484222325;
    for p in parts {
        for b in p.iter() {
            h ^= *b as u64;
            h = h.wrapping_mul(0x100000001b3);
        }
        h ^= 0xff;
        h = h.wrapping_mul(0x100000001b3);
    }
    h
}

/// Parse a leading float from tag text such as `"-6.54 dB"` or `"+1.2"`.
pub fn parse_lead_f32(s: &str) -> Option<f32> {
    let s = s.trim();
    let end = s
        .char_indices()
        .find(|(i, c)| !(c.is_ascii_digit() || *c == '.' || *c == ',' || ((*c == '-' || *c == '+') && *i == 0)))
        .map(|(i, _)| i)
        .unwrap_or(s.len());
    s[..end].replace(',', ".").parse::<f32>().ok().filter(|v| v.is_finite())
}

/// Leading integer (`"3/12"` → 3).
pub fn parse_lead_u32(s: &str) -> Option<u32> {
    let d: String = s.trim().chars().take_while(|c| c.is_ascii_digit()).collect();
    d.parse().ok()
}

/// First 4-digit year in a date string (`"2003-05-01"`, `"May 2003"`).
pub fn parse_year(s: &str) -> Option<i32> {
    let b = s.as_bytes();
    let mut i = 0;
    while i + 4 <= b.len() {
        if b[i..i + 4].iter().all(|c| c.is_ascii_digit()) && (i + 4 == b.len() || !b[i + 4].is_ascii_digit()) {
            let y: i32 = s[i..i + 4].parse().ok()?;
            if (1000..=2999).contains(&y) {
                return Some(y);
            }
        }
        while i < b.len() && b[i].is_ascii_digit() {
            i += 1;
        }
        i += 1;
    }
    None
}

/// File stem as String.
pub fn stem(p: &Path) -> String {
    p.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default()
}

/// Folder name of a directory path.
pub fn dir_name(p: &Path) -> String {
    p.file_name().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default()
}

/// Make an absolute, lexically normalized path (`.`/`..` resolved; no canonicalize — keeps
/// drive letters and avoids `\\?\` prefixes).
pub fn absolutize(p: &Path) -> PathBuf {
    let abs = if p.is_absolute() {
        p.to_path_buf()
    } else {
        std::env::current_dir().map(|d| d.join(p)).unwrap_or_else(|_| p.to_path_buf())
    };
    normalize(&abs)
}

/// Lexically resolve `.` and `..` components.
pub fn normalize(p: &Path) -> PathBuf {
    use std::path::Component;
    let mut out = PathBuf::new();
    for c in p.components() {
        match c {
            Component::CurDir => {}
            Component::ParentDir => {
                if !out.pop() {
                    out.push("..");
                }
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn slugs() {
        assert_eq!(slugify("The Chemical Brothers & Beck"), "the_chemical_brothers_and_beck");
        assert_eq!(slugify("  12 Stones "), "12_stones");
        assert_eq!(album_slug("10 Years", "(How to Live) as Ghosts"), "10_years__how_to_live_as_ghosts");
        assert_eq!(slugify("Potter's Field"), "potter_s_field");
    }

    #[test]
    fn keys() {
        assert_eq!(path_key("E:/Music/A.FLAC"), "e:\\music\\a.flac");
        assert!(key_under("e:\\music\\a\\b.flac", "e:\\music"));
        assert!(!key_under("e:\\musicx\\b.flac", "e:\\music"));
        assert!(key_under("e:\\music\\b.flac", "e:\\"));
    }

    #[test]
    fn numbers() {
        assert_eq!(parse_lead_f32("-6.54 dB"), Some(-6.54));
        assert_eq!(parse_lead_f32("+1,5 dB"), Some(1.5));
        assert_eq!(parse_lead_u32("3/12"), Some(3));
        assert_eq!(parse_year("2003-05-01"), Some(2003));
        assert_eq!(parse_year("\"1999\""), Some(1999));
        assert_eq!(parse_year("12"), None);
    }
}
