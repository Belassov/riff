//! `fs_write_guard`: the one place through which this crate creates, writes, renames or deletes
//! files. **Riff never modifies the music folder** — every mutating file operation of
//! riff-library goes through the wrappers below, and each of them refuses a target inside a
//! configured library root (debug builds additionally assert, so a new code path that tries is
//! caught by the tests).
//!
//! How a path is judged ([`check`]):
//! - every open [`crate::Library`] registers its own folders (the folder of `library.sqlite`, the
//!   cover cache, `custom_covers`) and its library roots (stored roots + the roots of the scan in
//!   flight) in a process-wide registry;
//! - a path inside a library root is refused, unless one of the library's own folders lies
//!   *deeper* than that root on the way to the path (a portable Riff living on the music drive:
//!   root `E:\`, data in `E:\Riff\data`). An own folder that *is* a root, or contains one, gives
//!   no such permission — a mis-configured cache dir can therefore never make the pruner delete
//!   music-folder images;
//! - anything else (a playlist exported to a folder the user picked) is allowed.
//!
//! Paths are compared lexically (absolute, `.`/`..` resolved, case-insensitive); links are not
//! resolved. The deleting wrappers only ever remove regular files (never a link, never a
//! directory tree).
//!
//! SQLite writes `library.sqlite` (+ `-wal`/`-shm`) itself; `Library::open` runs the same check on
//! that path before opening it.

use crate::util::{absolutize, key_under, path_key};
use parking_lot::RwLock;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

/// Which root list of a registration to replace.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RootSlot {
    /// The roots stored in the settings table.
    Stored,
    /// The roots of the scan in flight (may differ from the stored ones).
    Scan,
}

struct Registry {
    own: Vec<(u64, String)>,
    roots: Vec<(u64, RootSlot, String)>,
}

static REG: RwLock<Registry> = RwLock::new(Registry { own: Vec::new(), roots: Vec::new() });
static NEXT_ID: AtomicU64 = AtomicU64::new(1);
static TMP_SEQ: AtomicU64 = AtomicU64::new(0);

fn key_of(p: &Path) -> String {
    path_key(&absolutize(p).to_string_lossy())
}

/// One library's entry in the registry; dropping it removes the entry.
#[derive(Debug)]
pub struct Registration(u64);

impl Registration {
    /// Replace one of this library's root lists.
    pub fn set_roots(&self, slot: RootSlot, roots: &[String]) {
        let mut reg = REG.write();
        reg.roots.retain(|(id, s, _)| !(*id == self.0 && *s == slot));
        for r in roots {
            if !r.trim().is_empty() {
                reg.roots.push((self.0, slot, key_of(Path::new(r))));
            }
        }
    }
}

impl Drop for Registration {
    fn drop(&mut self) {
        let mut reg = REG.write();
        reg.own.retain(|(id, _)| *id != self.0);
        reg.roots.retain(|(id, _, _)| *id != self.0);
    }
}

/// Register a library's own folders (where it may write).
pub fn register(own_dirs: &[&Path]) -> Registration {
    let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
    let mut reg = REG.write();
    for d in own_dirs {
        reg.own.push((id, key_of(d)));
    }
    Registration(id)
}

fn depth(key: &str) -> usize {
    key.trim_end_matches('\\').len()
}

/// May this crate create / write / rename / delete `path`? See the module docs for the rule.
pub fn check(path: &Path) -> io::Result<()> {
    let key = key_of(path);
    let reg = REG.read();
    let own = reg.own.iter().filter(|(_, o)| key_under(&key, o)).map(|(_, o)| depth(o)).max();
    let root = reg.roots.iter().filter(|(_, _, r)| key_under(&key, r)).map(|(_, _, r)| depth(r)).max();
    match (own, root) {
        (_, None) => Ok(()),
        (Some(o), Some(r)) if o > r => Ok(()),
        _ => Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            format!("refusing to modify a file inside the music library (Riff never writes there): {}", path.display()),
        )),
    }
}

/// [`check`] + a debug assertion: internal code paths must never even try.
fn guard(path: &Path, op: &str) -> io::Result<()> {
    let r = check(path);
    debug_assert!(r.is_ok(), "fs_write_guard: {op} inside a library root: {}", path.display());
    if let Err(e) = &r {
        log::error!("fs_write_guard: {op} refused: {e}");
    }
    r
}

/// A temp-file name next to `path` that is unique per process, thread and call.
pub fn temp_sibling(path: &Path) -> PathBuf {
    let n = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let mut name = path.file_name().map(|s| s.to_os_string()).unwrap_or_default();
    name.push(format!(".tmp{}-{n}", std::process::id()));
    path.with_file_name(name)
}

pub fn create_dir_all(path: &Path) -> io::Result<()> {
    guard(path, "create_dir_all")?;
    std::fs::create_dir_all(path)
}

/// Plain (truncating) write.
pub fn write(path: &Path, bytes: &[u8]) -> io::Result<()> {
    guard(path, "write")?;
    std::fs::write(path, bytes)
}

/// Write to a temp file next to `path`, then rename it over `path`: readers never see a
/// half-written file. `sync = true` also flushes the data to disk before the rename, so a crash
/// or power cut leaves either the old or the new content (use it for files that matter; a
/// regenerable cache file can skip the flush).
pub fn write_via_temp(path: &Path, bytes: &[u8], sync: bool) -> io::Result<()> {
    use std::io::Write;
    guard(path, "write")?;
    let tmp = temp_sibling(path);
    let res = (|| {
        let mut f = std::fs::File::create(&tmp)?;
        f.write_all(bytes)?;
        if sync {
            f.sync_all()?;
        }
        drop(f);
        std::fs::rename(&tmp, path)
    })();
    if res.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    res
}

/// [`write_via_temp`] with the flush.
pub fn write_atomic(path: &Path, bytes: &[u8]) -> io::Result<()> {
    write_via_temp(path, bytes, true)
}

pub fn rename(from: &Path, to: &Path) -> io::Result<()> {
    guard(from, "rename (source)")?;
    guard(to, "rename (target)")?;
    std::fs::rename(from, to)
}

/// Copy `src` (anywhere, read-only) to `dst` (guarded).
pub fn copy(src: &Path, dst: &Path) -> io::Result<u64> {
    guard(dst, "copy (target)")?;
    std::fs::copy(src, dst)
}

/// Delete one regular file. Links, directories and anything else are refused (never followed).
pub fn remove_file(path: &Path) -> io::Result<()> {
    guard(path, "remove_file")?;
    let m = std::fs::symlink_metadata(path)?;
    if !m.file_type().is_file() {
        return Err(io::Error::new(io::ErrorKind::InvalidInput, format!("not a regular file: {}", path.display())));
    }
    std::fs::remove_file(path)
}

/// Delete the regular files directly inside `dir` for which `pred(file name)` holds. Never
/// recurses, never follows links, never removes the directory itself. Returns `(files, bytes)`.
pub fn remove_files_in(dir: &Path, pred: impl Fn(&str) -> bool) -> (usize, u64) {
    let (mut n, mut bytes) = (0usize, 0u64);
    if guard(dir, "remove files in").is_err() {
        return (0, 0);
    }
    let Ok(rd) = std::fs::read_dir(dir) else { return (0, 0) };
    for e in rd.flatten() {
        // DirEntry::file_type / metadata do not follow links
        let Ok(ft) = e.file_type() else { continue };
        if !ft.is_file() || ft.is_symlink() {
            continue;
        }
        let name = e.file_name().to_string_lossy().into_owned();
        if !pred(&name) {
            continue;
        }
        let len = e.metadata().map(|m| m.len()).unwrap_or(0);
        if remove_file(&dir.join(e.file_name())).is_ok() {
            n += 1;
            bytes += len;
        }
    }
    (n, bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rule() {
        let tmp = tempfile::tempdir().unwrap();
        let t = tmp.path();
        let reg = register(&[&t.join("data"), &t.join("data").join("covers")]);
        reg.set_roots(RootSlot::Stored, &[t.join("music").to_string_lossy().into_owned()]);
        assert!(check(&t.join("data").join("covers").join("a1-00000000-256.jpg")).is_ok());
        assert!(check(&t.join("elsewhere").join("list.m3u8")).is_ok(), "outside everything: allowed");
        assert!(check(&t.join("music").join("Album").join("cover.jpg")).is_err());
        assert!(check(&t.join("music")).is_err());
        assert!(check(&t.join("MUSIC").join("x").join("..").join("y.jpg")).is_err(), "case and `..` are normalized");
        // the scan slot is separate and replaceable
        reg.set_roots(RootSlot::Scan, &[t.join("other").to_string_lossy().into_owned()]);
        assert!(check(&t.join("other").join("f.txt")).is_err());
        assert!(check(&t.join("music").join("f.txt")).is_err());
        reg.set_roots(RootSlot::Scan, &[]);
        assert!(check(&t.join("other").join("f.txt")).is_ok());
        drop(reg);
        assert!(check(&t.join("music").join("Album").join("cover.jpg")).is_ok(), "unregistered on drop");
    }

    #[test]
    fn portable_data_dir_under_a_root_is_allowed_but_a_cache_that_is_a_root_is_not() {
        let tmp = tempfile::tempdir().unwrap();
        let t = tmp.path();
        // portable: root = the whole "drive", data dir inside it
        let reg = register(&[&t.join("drive").join("Riff").join("data")]);
        reg.set_roots(RootSlot::Stored, &[t.join("drive").to_string_lossy().into_owned()]);
        assert!(check(&t.join("drive").join("Riff").join("data").join("covers").join("x.jpg")).is_ok());
        assert!(check(&t.join("drive").join("Album").join("cover.jpg")).is_err());
        drop(reg);
        // mis-configuration: the cache dir IS the music folder, or contains it
        let reg = register(&[&t.join("m"), &t.join("up")]);
        reg.set_roots(RootSlot::Stored, &[t.join("m").to_string_lossy().into_owned(), t.join("up").join("music").to_string_lossy().into_owned()]);
        assert!(check(&t.join("m").join("cover.jpg")).is_err());
        assert!(check(&t.join("up").join("music").join("cover.jpg")).is_err());
        assert!(check(&t.join("up").join("covers").join("a.jpg")).is_ok());
    }

    #[test]
    fn remove_file_refuses_directories_and_only_listed_files_go() {
        let tmp = tempfile::tempdir().unwrap();
        let d = tmp.path().join("cache");
        std::fs::create_dir_all(d.join("sub")).unwrap();
        std::fs::write(d.join("a.jpg"), b"x").unwrap();
        std::fs::write(d.join("keep.txt"), b"x").unwrap();
        std::fs::write(d.join("sub").join("b.jpg"), b"x").unwrap();
        assert!(remove_file(&d.join("sub")).is_err());
        let (n, bytes) = remove_files_in(&d, |name| name.ends_with(".jpg"));
        assert_eq!((n, bytes), (1, 1));
        assert!(d.join("keep.txt").is_file() && d.join("sub").join("b.jpg").is_file() && !d.join("a.jpg").exists());
    }

    #[test]
    fn atomic_write_replaces_and_leaves_no_temp() {
        let tmp = tempfile::tempdir().unwrap();
        let p = tmp.path().join("f.bin");
        write_atomic(&p, b"one").unwrap();
        write_atomic(&p, b"two").unwrap();
        assert_eq!(std::fs::read(&p).unwrap(), b"two");
        assert_eq!(std::fs::read_dir(tmp.path()).unwrap().count(), 1);
    }

    /// The wrappers assert in debug builds: an internal write into a root is a bug, not an error.
    #[test]
    #[cfg(debug_assertions)]
    #[should_panic(expected = "fs_write_guard")]
    fn wrappers_assert_in_debug_builds() {
        let tmp = tempfile::tempdir().unwrap();
        let reg = register(&[&tmp.path().join("data")]);
        reg.set_roots(RootSlot::Stored, &[tmp.path().join("music").to_string_lossy().into_owned()]);
        let _ = write(&tmp.path().join("music").join("x.txt"), b"no");
    }
}
