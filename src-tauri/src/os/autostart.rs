//! «Запускать вместе с Windows»: a value under `HKCU\…\CurrentVersion\Run` that starts this exe
//! with `--minimized` (hidden in the tray). Riff is portable, so the entry is rewritten on every
//! start while the setting is on (the folder may have moved) and deleted when it is switched off.

use std::path::Path;

use super::registry;

pub const RUN_KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";
pub const VALUE_NAME: &str = "Riff";
pub const MINIMIZED_FLAG: &str = "--minimized";

/// The command line stored in the Run key.
pub fn command_line(exe: &Path) -> String {
    format!("\"{}\" {MINIMIZED_FLAG}", exe.display())
}

/// Was this process started by the Run entry (or by hand with `--minimized`)?
pub fn started_minimized() -> bool {
    std::env::args().skip(1).any(|a| a == MINIMIZED_FLAG)
}

/// Make the registry match `enabled` for `exe` under `key`/`name`. Returns whether it changed.
pub fn sync_in(key: &str, name: &str, enabled: bool, exe: &Path) -> Result<bool, String> {
    let cur = registry::get_string(key, name);
    if enabled {
        let want = command_line(exe);
        if cur.as_deref() == Some(want.as_str()) {
            return Ok(false);
        }
        registry::set_string(key, name, &want)?;
        Ok(true)
    } else {
        if cur.is_none() {
            return Ok(false);
        }
        registry::delete_value(key, name)?;
        Ok(true)
    }
}

/// Apply the setting for the running exe.
pub fn sync(enabled: bool) -> Result<(), String> {
    let exe = std::env::current_exe().map_err(|e| format!("current exe: {e}"))?;
    if sync_in(RUN_KEY, VALUE_NAME, enabled, &exe)? {
        log::info!("autostart: {}", if enabled { format!("registered {}", exe.display()) } else { "removed".into() });
    }
    Ok(())
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    #[test]
    fn run_entry_follows_the_setting_and_the_exe_path() {
        let key = format!(r"Software\RiffTest-autostart-{}", std::process::id());
        let a = Path::new(r"C:\Apps\Riff portable\Riff.exe");
        let b = Path::new(r"D:\Riff\Riff.exe");
        assert_eq!(command_line(a), r#""C:\Apps\Riff portable\Riff.exe" --minimized"#);
        assert_eq!(sync_in(&key, "Riff", false, a), Ok(false), "nothing to remove");
        assert_eq!(sync_in(&key, "Riff", true, a), Ok(true));
        assert_eq!(registry::get_string(&key, "Riff"), Some(command_line(a)));
        assert_eq!(sync_in(&key, "Riff", true, a), Ok(false), "already up to date");
        assert_eq!(sync_in(&key, "Riff", true, b), Ok(true), "moved folder → path refreshed");
        assert_eq!(registry::get_string(&key, "Riff"), Some(command_line(b)));
        assert_eq!(sync_in(&key, "Riff", false, b), Ok(true));
        assert_eq!(registry::get_string(&key, "Riff"), None);
        registry::delete_tree(&key).unwrap();
    }
}
