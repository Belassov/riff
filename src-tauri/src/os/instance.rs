//! The running Riff instance, seen from a second process — before Tauri (and its single-instance
//! plugin) starts in it.
//!
//! - [`quit_running`] is `Riff.exe --quit`: hand `--quit` to the running instance the way the
//!   single-instance plugin forwards arguments, then WAIT until that process is gone, so an update
//!   script can replace `Riff.exe` right after the command returns. Through the plugin the second
//!   process exited at once, while the first one still had its orderly shutdown (≤ ≈8 s) ahead.
//! - [`other_instance_running`]: a second launch must not rotate the running instance's
//!   `riff.log` (logging.rs) — it only appends its few lines before handing over.
//!
//! Names follow `tauri-plugin-single-instance` 2.x on Windows (`<identifier>-sim` mutex, a
//! `<identifier>-sic` / `-siw` message window, WM_COPYDATA with `dwData` 1543 = cwd and arguments
//! separated by NUL); the test below pins the identifier to `tauri.conf.json`.

/// `identifier` from tauri.conf.json (the plugin builds its names from it; no `semver` feature).
#[allow(dead_code)]
const APP_ID: &str = "dev.miko.riff";

#[cfg(windows)]
mod imp {
    use std::time::{Duration, Instant};

    use windows::core::HSTRING;
    use windows::Win32::Foundation::{CloseHandle, HWND, LPARAM, WAIT_OBJECT_0, WPARAM};
    use windows::Win32::System::Threading::{OpenMutexW, OpenProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE, SYNCHRONIZATION_SYNCHRONIZE};
    use windows::Win32::UI::WindowsAndMessaging::{FindWindowW, GetWindowThreadProcessId, SendMessageTimeoutW, SMTO_NORMAL, WM_COPYDATA};

    use super::APP_ID;

    /// The plugin's payload tag: cwd + arguments separated by NUL.
    const DATA_NUL: usize = 1543;

    /// `COPYDATASTRUCT` (winuser.h) — declared here instead of pulling in another `windows` feature.
    #[repr(C)]
    struct CopyData {
        dw_data: usize,
        cb_data: u32,
        lp_data: *const u8,
    }

    pub fn other_instance_running() -> bool {
        // SAFETY: a valid NUL-terminated name; the handle (if any) is closed right away.
        match unsafe { OpenMutexW(SYNCHRONIZATION_SYNCHRONIZE, false, &HSTRING::from(format!("{APP_ID}-sim"))) } {
            Ok(h) => {
                let _ = unsafe { CloseHandle(h) };
                true
            }
            Err(_) => false,
        }
    }

    fn find_window() -> Option<HWND> {
        let class = HSTRING::from(format!("{APP_ID}-sic"));
        let name = HSTRING::from(format!("{APP_ID}-siw"));
        // SAFETY: valid NUL-terminated strings.
        unsafe { FindWindowW(&class, &name) }.ok().filter(|h| !h.is_invalid())
    }

    pub fn quit_running(limit: Duration) -> bool {
        // like the plugin: the first instance publishes the mutex before its message window exists
        let mut hwnd = None;
        for _ in 0..40 {
            hwnd = find_window();
            if hwnd.is_some() || !other_instance_running() {
                break;
            }
            std::thread::sleep(Duration::from_millis(25));
        }
        let Some(hwnd) = hwnd else {
            return !other_instance_running(); // nothing running = nothing to wait for
        };
        let mut pid = 0u32;
        // SAFETY: `hwnd` came from FindWindowW; `pid` is a valid out pointer.
        unsafe { GetWindowThreadProcessId(hwnd, Some(&mut pid)) };
        // SAFETY: plain OpenProcess; the handle is closed below. Opened BEFORE the hand-off, so the
        // wait cannot miss the exit (or hit a reused pid).
        let process = if pid != 0 { unsafe { OpenProcess(PROCESS_SYNCHRONIZE, false, pid) }.ok() } else { None };

        let mut data = std::env::current_dir().unwrap_or_default().to_string_lossy().into_owned();
        for a in std::env::args_os().take(1) {
            data.push('\0');
            data.push_str(&a.to_string_lossy());
        }
        data.push_str("\0--quit");
        let cds = CopyData { dw_data: DATA_NUL, cb_data: data.len() as u32, lp_data: data.as_ptr() };
        let t = Instant::now();
        // SAFETY: `cds` and `data` outlive the synchronous call.
        let sent = unsafe { SendMessageTimeoutW(hwnd, WM_COPYDATA, WPARAM(0), LPARAM(&cds as *const CopyData as isize), SMTO_NORMAL, 10_000, None) };
        if sent.0 == 0 {
            if let Some(p) = process {
                let _ = unsafe { CloseHandle(p) };
            }
            return false;
        }
        let Some(p) = process else { return false };
        let left = limit.saturating_sub(t.elapsed());
        // SAFETY: a handle we own, closed right after.
        let gone = unsafe { WaitForSingleObject(p, left.as_millis().min(u32::MAX as u128) as u32) } == WAIT_OBJECT_0;
        let _ = unsafe { CloseHandle(p) };
        gone
    }
}

/// Another (non-test) Riff instance holds the single-instance lock. Always false off Windows.
pub fn other_instance_running() -> bool {
    #[cfg(windows)]
    return imp::other_instance_running();
    #[cfg(not(windows))]
    false
}

/// `Riff.exe --quit`: ask the running instance to exit and wait (≤ `limit`) until its process is
/// gone. `Some(true)` = gone or none was running, `Some(false)` = still there / could not be
/// reached, `None` = not supported here (the plugin path in lib.rs then handles `--quit`).
pub fn quit_running(limit: std::time::Duration) -> Option<bool> {
    #[cfg(windows)]
    return Some(imp::quit_running(limit));
    #[cfg(not(windows))]
    {
        let _ = limit;
        None
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn app_id_matches_tauri_conf() {
        let conf: serde_json::Value = serde_json::from_str(include_str!("../../tauri.conf.json")).unwrap();
        assert_eq!(conf["identifier"].as_str(), Some(super::APP_ID), "single-instance names derive from the identifier");
    }
}
