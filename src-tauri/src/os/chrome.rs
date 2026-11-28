//! Native Windows 11 title bar colours (DWM) so the OS caption matches the active theme.

#[cfg(windows)]
pub fn set_window_chrome(hwnd: isize, caption: &str, text: &str, border: &str, dark: bool) {
    use windows::Win32::Foundation::{COLORREF, HWND};
    use windows::Win32::Graphics::Dwm::{
        DwmSetWindowAttribute, DWMWA_BORDER_COLOR, DWMWA_CAPTION_COLOR, DWMWA_TEXT_COLOR, DWMWA_USE_IMMERSIVE_DARK_MODE,
    };
    let hwnd = HWND(hwnd as *mut _);
    let set = |attr, v: u32| unsafe {
        let _ = DwmSetWindowAttribute(hwnd, attr, &v as *const u32 as *const _, 4);
    };
    set(DWMWA_USE_IMMERSIVE_DARK_MODE, dark as u32);
    if let Some(c) = parse_hex(caption) {
        set(DWMWA_CAPTION_COLOR, COLORREF(c).0);
    }
    if let Some(c) = parse_hex(text) {
        set(DWMWA_TEXT_COLOR, COLORREF(c).0);
    }
    if let Some(c) = parse_hex(border) {
        set(DWMWA_BORDER_COLOR, COLORREF(c).0);
    }
}

/// Win11 rounded corners for a frameless window (mini player); `false` = system default.
#[cfg(windows)]
pub fn set_round_corners(hwnd: isize, round: bool) {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::Graphics::Dwm::{DwmSetWindowAttribute, DWMWA_WINDOW_CORNER_PREFERENCE, DWMWCP_DEFAULT, DWMWCP_ROUND};
    let pref = if round { DWMWCP_ROUND } else { DWMWCP_DEFAULT };
    // fails harmlessly on Windows 10 (attribute unknown there)
    unsafe {
        let _ = DwmSetWindowAttribute(HWND(hwnd as *mut _), DWMWA_WINDOW_CORNER_PREFERENCE, &pref as *const _ as *const _, 4);
    }
}

#[cfg(not(windows))]
pub fn set_round_corners(_hwnd: isize, _round: bool) {}

#[cfg(not(windows))]
pub fn set_window_chrome(_hwnd: isize, _caption: &str, _text: &str, _border: &str, _dark: bool) {}

/// "#rrggbb" / "#rgb" → COLORREF 0x00BBGGRR.
pub fn parse_hex(s: &str) -> Option<u32> {
    let h = s.trim().trim_start_matches('#');
    let (r, g, b) = match h.len() {
        6 => (
            u8::from_str_radix(&h[0..2], 16).ok()?,
            u8::from_str_radix(&h[2..4], 16).ok()?,
            u8::from_str_radix(&h[4..6], 16).ok()?,
        ),
        3 => {
            let p = |i: usize| u8::from_str_radix(&h[i..i + 1], 16).ok().map(|v| v * 17);
            (p(0)?, p(1)?, p(2)?)
        }
        _ => return None,
    };
    Some((b as u32) << 16 | (g as u32) << 8 | r as u32)
}

#[cfg(test)]
mod tests {
    #[test]
    fn hex() {
        assert_eq!(super::parse_hex("#e3242b"), Some(0x2b24e3));
        assert_eq!(super::parse_hex("#fff"), Some(0xffffff));
        assert_eq!(super::parse_hex("rgba(0,0,0,1)"), None);
    }
}
