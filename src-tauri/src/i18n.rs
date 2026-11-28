//! UI language glue (the dictionaries live in the UI: src/i18n; the lookup table in `riff_core::i18n`).
//!   get_system_locale  the user's Windows UI languages in preference order (`GetUserPreferredUILanguages`,
//!                      `GetUserDefaultLocaleName` as a fallback); test mode: `RIFF_TEST_LANG` overrides it
//!   set_ui_language    the UI language in use + its `backend` strings → tray menu, taskbar buttons, toasts,
//!                      dialog titles and error messages follow it at once. Nothing is persisted here.

use std::collections::HashMap;

use tauri::AppHandle;

/// Windows UI languages, most preferred first (BCP 47 names: "de-DE").
#[tauri::command]
pub fn get_system_locale() -> Vec<String> {
    if crate::testmode::enabled() {
        // test mode: E2E checks the detection with a pretend OS language (scripts/e2e/tests/80-i18n.mjs)
        if let Ok(v) = std::env::var("RIFF_TEST_LANG") {
            return v.split([',', ';']).map(str::trim).filter(|s| !s.is_empty()).map(String::from).collect();
        }
    }
    os_languages()
}

#[tauri::command]
pub fn set_ui_language(app: AppHandle, lang: String, strings: HashMap<String, String>) {
    log::info!("ui language: {lang} ({} backend strings)", strings.len());
    riff_core::i18n::set_language(&lang, strings);
    crate::media::relabel_tray();
    crate::system::on_language_changed(&app);
}

#[cfg(windows)]
fn os_languages() -> Vec<String> {
    use windows::core::PWSTR;
    use windows::Win32::Globalization::{GetUserDefaultLocaleName, GetUserPreferredUILanguages, MUI_LANGUAGE_NAME};
    let mut out = Vec::new();
    let (mut count, mut len) = (0u32, 0u32);
    // SAFETY: the first call only asks for the buffer size; the second writes at most `len` UTF-16 units into `buf`.
    unsafe {
        if GetUserPreferredUILanguages(MUI_LANGUAGE_NAME, &mut count, None, &mut len).is_ok() && len > 0 {
            let mut buf = vec![0u16; len as usize];
            if GetUserPreferredUILanguages(MUI_LANGUAGE_NAME, &mut count, Some(PWSTR(buf.as_mut_ptr())), &mut len).is_ok() {
                // a double-NUL-terminated list of NUL-separated names
                out.extend(buf.split(|c| *c == 0).filter(|s| !s.is_empty()).map(String::from_utf16_lossy));
            }
        }
        if out.is_empty() {
            let mut buf = [0u16; 85];
            let n = GetUserDefaultLocaleName(&mut buf);
            if n > 1 {
                out.push(String::from_utf16_lossy(&buf[..n as usize - 1]));
            }
        }
    }
    out
}

#[cfg(not(windows))]
fn os_languages() -> Vec<String> {
    std::env::var("LANG").ok().map(|l| l.split('.').next().unwrap_or("").replace('_', "-")).filter(|l| !l.is_empty()).into_iter().collect()
}
