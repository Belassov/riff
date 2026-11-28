//! Rules for paths that arrive from the webview. The playlist export is the only write whose
//! target is not inside the data directory, so it is the one place that could ever write into a
//! music folder or over someone's file — [`export_target`] makes that impossible:
//!   - absolute path, `.m3u8` / `.m3u` only (so an existing target can only be a playlist),
//!   - the folder must exist (resolved with `canonicalize`: `..`, junctions and symlinks are
//!     followed before anything is compared),
//!   - never inside a library root — Riff does not write into music folders, ever,
//!   - never over a directory, and a symlink is judged by what it points at.

use std::path::{Component, Path, PathBuf, Prefix};

/// Lexical clean-up: `/` → `\`, `.` dropped, `..` folded. No file system access.
pub fn normalize(p: &Path) -> PathBuf {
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

/// `\\?\C:\x` → `C:\x`, `\\?\UNC\srv\share\x` → `\\srv\share\x` (what `canonicalize` returns on
/// Windows vs. what users, the library roots and Explorer use).
fn strip_verbatim(p: PathBuf) -> PathBuf {
    let mut comps = p.components();
    let Some(Component::Prefix(pre)) = comps.next() else { return p };
    let head: PathBuf = match pre.kind() {
        Prefix::VerbatimDisk(d) => PathBuf::from(format!("{}:", d as char)),
        Prefix::VerbatimUNC(server, share) => PathBuf::from(format!(r"\\{}\{}", server.to_string_lossy(), share.to_string_lossy())),
        _ => return p,
    };
    let mut out = head;
    for c in comps {
        out.push(c.as_os_str());
    }
    out
}

/// Real location when the path exists (links resolved), otherwise the lexical form.
fn resolve(p: &Path) -> PathBuf {
    match std::fs::canonicalize(p) {
        Ok(c) => strip_verbatim(c),
        Err(_) => normalize(p),
    }
}

fn parts(p: &Path) -> Vec<String> {
    p.components()
        .filter(|c| !matches!(c, Component::RootDir | Component::CurDir))
        .map(|c| c.as_os_str().to_string_lossy().to_lowercase())
        .collect()
}

/// Is `child` the same as, or below, `parent`? Component-wise, case-insensitive (NTFS).
pub fn is_inside(child: &Path, parent: &Path) -> bool {
    let (c, p) = (parts(child), parts(parent));
    !p.is_empty() && c.len() >= p.len() && c[..p.len()] == p[..]
}

fn is_playlist_ext(p: &Path) -> bool {
    p.extension().and_then(|e| e.to_str()).is_some_and(|e| e.eq_ignore_ascii_case("m3u8") || e.eq_ignore_ascii_case("m3u"))
}

/// Where a playlist export may be written: the resolved target path, or a user-facing reason
/// (Russian) why not. `roots` = the library's music folders.
pub fn export_target(path: &str, roots: &[String]) -> Result<PathBuf, String> {
    let raw = Path::new(path.trim());
    if path.trim().is_empty() || path.chars().any(|c| c.is_control()) || !raw.is_absolute() {
        return Err("Укажите полный путь к файлу плейлиста".into());
    }
    if !is_playlist_ext(raw) {
        return Err("Экспорт возможен только в файл .m3u8 или .m3u".into());
    }
    let (Some(dir), Some(name)) = (raw.parent(), raw.file_name()) else {
        return Err("Укажите полный путь к файлу плейлиста".into());
    };
    let dir = match std::fs::canonicalize(dir) {
        Ok(d) if d.is_dir() => strip_verbatim(d),
        _ => return Err(format!("Папка не найдена: {}", dir.display())),
    };
    let mut target = dir.join(name);
    if let Ok(meta) = std::fs::symlink_metadata(&target) {
        if meta.is_dir() {
            return Err(format!("{} — это папка", target.display()));
        }
        if meta.file_type().is_symlink() {
            // judged (and written) where the link points
            target = resolve(&target);
            if !is_playlist_ext(&target) || target.is_dir() {
                return Err("Экспорт возможен только в файл .m3u8 или .m3u".into());
            }
        }
    }
    for root in roots.iter().filter(|r| !r.trim().is_empty()) {
        if is_inside(&target, &resolve(Path::new(root))) {
            return Err(format!("Нельзя сохранить плейлист в папку библиотеки ({root}): Riff ничего не записывает в папки с музыкой. Выберите другое место."));
        }
    }
    Ok(target)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("riff-paths-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(d.join("Music").join("Album")).unwrap();
        std::fs::create_dir_all(d.join("Docs")).unwrap();
        d
    }

    #[test]
    fn lexical_helpers() {
        assert_eq!(normalize(Path::new(r"C:\a\.\b\..\c")), PathBuf::from(r"C:\a\c"));
        assert_eq!(normalize(Path::new("C:/a/b/")), PathBuf::from(r"C:\a\b"));
        assert!(is_inside(Path::new(r"E:\Music\Album\x.m3u8"), Path::new(r"e:\music")));
        assert!(is_inside(Path::new(r"E:\music"), Path::new(r"E:\music\")));
        assert!(!is_inside(Path::new(r"E:\music2\x.m3u8"), Path::new(r"E:\music")), "prefix of a name is not a parent");
        assert!(!is_inside(Path::new(r"D:\music\x.m3u8"), Path::new(r"E:\music")));
        assert!(!is_inside(Path::new(r"E:\x"), Path::new("")));
        #[cfg(windows)]
        {
            assert_eq!(strip_verbatim(PathBuf::from(r"\\?\C:\a\b")), PathBuf::from(r"C:\a\b"));
            assert_eq!(strip_verbatim(PathBuf::from(r"\\?\UNC\nas\share\a")), PathBuf::from(r"\\nas\share\a"));
            assert_eq!(strip_verbatim(PathBuf::from(r"C:\a")), PathBuf::from(r"C:\a"));
        }
    }

    #[test]
    fn export_never_lands_in_a_library_root() {
        let d = tmp("export");
        let roots = vec![d.join("Music").to_string_lossy().into_owned()];
        let s = |p: PathBuf| p.to_string_lossy().into_owned();
        let ok = export_target(&s(d.join("Docs").join("My list.m3u8")), &roots).unwrap();
        assert!(ok.ends_with("Docs/My list.m3u8") || ok.ends_with(r"Docs\My list.m3u8"));
        assert!(!ok.to_string_lossy().starts_with(r"\\?\"), "plain path, not a verbatim one");
        assert!(export_target(&s(d.join("Docs").join("list.M3U")), &roots).is_ok());
        // inside the root: directly, in a sub-folder, in another case, through `..`
        for p in [d.join("Music").join("a.m3u8"), d.join("Music").join("Album").join("a.m3u8"), d.join("Docs").join("..").join("Music").join("a.m3u8")] {
            let e = export_target(&s(p.clone()), &roots).unwrap_err();
            assert!(e.contains("папку библиотеки"), "{p:?}: {e}");
        }
        #[cfg(windows)]
        assert!(export_target(&s(d.join("MUSIC").join("album").join("A.M3U8")).to_uppercase(), &roots).unwrap_err().contains("папку библиотеки"));
        // not a playlist, folder missing, relative, a directory in the way
        assert!(export_target(&s(d.join("Docs").join("song.flac")), &roots).unwrap_err().contains(".m3u8"));
        assert!(export_target(&s(d.join("Docs").join("list")), &roots).unwrap_err().contains(".m3u8"));
        assert!(export_target(&s(d.join("Nope").join("a.m3u8")), &roots).unwrap_err().contains("Папка не найдена"));
        assert!(export_target("list.m3u8", &roots).is_err());
        assert!(export_target("", &roots).is_err());
        std::fs::create_dir_all(d.join("Docs").join("dir.m3u8")).unwrap();
        assert!(export_target(&s(d.join("Docs").join("dir.m3u8")), &roots).unwrap_err().contains("папка"));
        // an existing playlist may be replaced; a root that does not exist (offline drive) still protects its path
        std::fs::write(d.join("Docs").join("old.m3u8"), "x").unwrap();
        assert!(export_target(&s(d.join("Docs").join("old.m3u8")), &roots).is_ok());
        let offline = vec![s(d.join("Docs").join("Gone"))];
        assert!(export_target(&s(d.join("Docs").join("a.m3u8")), &offline).is_ok());
        assert!(export_target(&s(d.join("Docs").join("a.m3u8")), &[s(d.join("Docs"))]).is_err());
        let _ = std::fs::remove_dir_all(d);
    }
}
