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
    // Strip the Windows verbatim prefix if present (`\\?\C:\x` → `C:\x`, `\\?\UNC\srv\share` → `\\srv\share`).
    if let Some(rest) = s.strip_prefix("\\\\?\\") {
        s = match rest.get(..4) {
            Some(p) if p.eq_ignore_ascii_case("UNC\\") => format!("\\\\{}", &rest[4..]),
            _ => rest.to_string(),
        };
    }
    s.to_lowercase()
}

/// Decode `%XX` escapes (URL paths). Works on bytes, so a `%` followed by anything that is not
/// two hex digits — including multi-byte characters — is kept as is. Invalid UTF-8 produced by
/// the escapes is replaced, never a panic.
pub fn percent_decode(s: &str) -> String {
    fn hex(b: u8) -> Option<u8> {
        match b {
            b'0'..=b'9' => Some(b - b'0'),
            b'a'..=b'f' => Some(b - b'a' + 10),
            b'A'..=b'F' => Some(b - b'A' + 10),
            _ => None,
        }
    }
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            if let (Some(h), Some(l)) = (hex(b[i + 1]), hex(b[i + 2])) {
                out.push(h << 4 | l);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Leaves Windows *background mode* (`THREAD_MODE_BACKGROUND_BEGIN`: lowest CPU priority and very
/// low I/O priority) for as long as the guard lives, and re-enters it afterwards — only when the
/// calling thread really was in that mode; otherwise it does nothing.
///
/// Every library lock (writer / reader connection, snapshot build) is taken under this guard:
/// the mutexes have no priority inheritance, so a background-mode thread (the glue's analysis
/// pass) holding one while it is starved of CPU or disk would stall playback bookkeeping, ♥,
/// playlist edits and the scan behind it.
pub struct Foreground(bool);

impl Foreground {
    pub fn enter() -> Self {
        Foreground(prio::leave_background())
    }

    /// The calling thread was in background mode (and is not while this guard lives).
    pub fn was_background(&self) -> bool {
        self.0
    }
}

impl Drop for Foreground {
    fn drop(&mut self) {
        if self.0 {
            prio::enter_background();
        }
    }
}

#[cfg(windows)]
pub(crate) mod prio {
    use std::ffi::c_void;

    #[link(name = "kernel32")]
    extern "system" {
        fn GetCurrentThread() -> *mut c_void;
        fn SetThreadPriority(thread: *mut c_void, priority: i32) -> i32;
    }
    const THREAD_MODE_BACKGROUND_BEGIN: i32 = 0x0001_0000;
    const THREAD_MODE_BACKGROUND_END: i32 = 0x0002_0000;

    /// `true` = the thread was in background mode and has left it.
    pub fn leave_background() -> bool {
        // SAFETY: plain Win32 calls on the current thread's pseudo handle; END fails (returns 0,
        // ERROR_THREAD_MODE_NOT_BACKGROUND) when the thread is not in background mode.
        unsafe { SetThreadPriority(GetCurrentThread(), THREAD_MODE_BACKGROUND_END) != 0 }
    }

    pub fn enter_background() -> bool {
        // SAFETY: as above.
        unsafe { SetThreadPriority(GetCurrentThread(), THREAD_MODE_BACKGROUND_BEGIN) != 0 }
    }
}

#[cfg(not(windows))]
pub(crate) mod prio {
    pub fn leave_background() -> bool {
        false
    }
    pub fn enter_background() -> bool {
        false
    }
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
        assert_eq!(path_key("\\\\?\\C:\\Music\\a.flac"), "c:\\music\\a.flac");
        assert_eq!(path_key("\\\\?\\UNC\\Server\\Share\\a.flac"), "\\\\server\\share\\a.flac");
        assert_eq!(path_key("\\\\Server\\Share\\a.flac"), "\\\\server\\share\\a.flac");
    }

    #[test]
    fn percent_decoding_never_panics() {
        assert_eq!(percent_decode("C:/x%20y/c.flac"), "C:/x y/c.flac");
        // `%` followed by multi-byte characters (used to slice the &str at a non-boundary and panic)
        assert_eq!(percent_decode("C:/music/100%aя.flac"), "C:/music/100%aя.flac");
        assert_eq!(percent_decode("D:/音楽/100%日本.mp3"), "D:/音楽/100%日本.mp3");
        assert_eq!(percent_decode("%D0%9F%D1%80%D0%B8%D0%B2%D0%B5%D1%82"), "Привет");
        assert_eq!(percent_decode("100%"), "100%");
        assert_eq!(percent_decode("%4"), "%4");
        assert_eq!(percent_decode("%zz%41"), "%zzA");
        assert_eq!(percent_decode("%FF"), "\u{fffd}");
    }

    /// The guard leaves background mode only when the thread is in it, and puts it back.
    #[test]
    #[cfg(windows)]
    fn foreground_guard_restores_background_mode() {
        std::thread::spawn(|| {
            assert!(!Foreground::enter().was_background(), "a normal thread: nothing to do");
            assert!(prio::enter_background());
            {
                let g = Foreground::enter();
                assert!(g.was_background());
                assert!(!Foreground::enter().was_background(), "nested guard is a no-op");
                assert!(!prio::leave_background(), "not in background mode while the guard lives");
            }
            assert!(prio::leave_background(), "back in background mode after the guard");
        })
        .join()
        .unwrap();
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
