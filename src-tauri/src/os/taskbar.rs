//! Windows taskbar integration for the main window:
//!   - thumbnail toolbar (the buttons under the window preview): Previous · Play/Pause · Next,
//!     icons drawn at runtime (white on a dark taskbar, dark on a light one);
//!   - progress indicator on the taskbar button (green = playing, yellow = paused).
//!
//! Threading: `ITaskbarList3` and the window subclass belong to the window's (main) thread. All
//! functions here must be called on that thread — on any other thread they find no state and do
//! nothing (the state is a `thread_local`). `system.rs` dispatches via `run_on_main_thread`.

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ThumbButton {
    Previous,
    PlayPause,
    Next,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Progress {
    /// No indicator (stopped, or the setting is off).
    None,
    /// 0..1, green.
    Playing(f32),
    /// 0..1, yellow.
    Paused(f32),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Glyph {
    Previous,
    Play,
    Pause,
    Next,
}

/// Is the point inside the glyph? Coordinates in the unit square (y down).
fn glyph_hit(g: Glyph, x: f32, y: f32) -> bool {
    let tri = |a: (f32, f32), b: (f32, f32), c: (f32, f32)| {
        let s = |p: (f32, f32), q: (f32, f32)| (x - q.0) * (p.1 - q.1) - (p.0 - q.0) * (y - q.1);
        let (d1, d2, d3) = (s(a, b), s(b, c), s(c, a));
        !((d1 < 0.0 || d2 < 0.0 || d3 < 0.0) && (d1 > 0.0 || d2 > 0.0 || d3 > 0.0))
    };
    let rect = |x0: f32, x1: f32, y0: f32, y1: f32| x >= x0 && x <= x1 && y >= y0 && y <= y1;
    match g {
        Glyph::Play => tri((0.30, 0.16), (0.30, 0.84), (0.86, 0.50)),
        Glyph::Pause => rect(0.24, 0.43, 0.18, 0.82) || rect(0.57, 0.76, 0.18, 0.82),
        Glyph::Next => tri((0.16, 0.20), (0.16, 0.80), (0.66, 0.50)) || rect(0.70, 0.83, 0.20, 0.80),
        Glyph::Previous => glyph_hit(Glyph::Next, 1.0 - x, y),
    }
}

/// Anti-aliased coverage mask (`size`×`size`, row-major, 0..255) of a transport glyph.
pub fn glyph_mask(g: Glyph, size: usize) -> Vec<u8> {
    const SS: usize = 4; // 4×4 supersampling
    let mut out = vec![0u8; size * size];
    if size == 0 {
        return out;
    }
    let step = 1.0 / (size * SS) as f32;
    for py in 0..size {
        for px in 0..size {
            let mut hits = 0usize;
            for sy in 0..SS {
                for sx in 0..SS {
                    let x = ((px * SS + sx) as f32 + 0.5) * step;
                    let y = ((py * SS + sy) as f32 + 0.5) * step;
                    hits += glyph_hit(g, x, y) as usize;
                }
            }
            out[py * size + px] = (hits * 255 / (SS * SS)) as u8;
        }
    }
    out
}

/// Mask + colour → premultiplied BGRA pixels (what a 32-bit icon DIB wants).
pub fn premultiplied_bgra(mask: &[u8], rgb: (u8, u8, u8)) -> Vec<u8> {
    let mut out = Vec::with_capacity(mask.len() * 4);
    for &a in mask {
        let m = |c: u8| ((c as u16 * a as u16 + 127) / 255) as u8;
        out.extend_from_slice(&[m(rgb.2), m(rgb.1), m(rgb.0), a]);
    }
    out
}

/// 0..1 → the `(completed, total)` pair for `SetProgressValue`.
pub fn progress_units(fraction: f32) -> (u64, u64) {
    let f = if fraction.is_finite() { fraction.clamp(0.0, 1.0) } else { 0.0 };
    ((f * 1000.0).round() as u64, 1000)
}

#[cfg(windows)]
mod imp {
    use super::*;
    use std::cell::RefCell;
    use std::rc::Rc;

    use windows::core::w;
    use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, WPARAM};
    use windows::Win32::Graphics::Gdi::{CreateBitmap, CreateDIBSection, DeleteObject, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS};
    use windows::Win32::System::Com::{CoCreateInstance, CLSCTX_INPROC_SERVER};
    use windows::Win32::UI::Shell::{
        DefSubclassProc, ITaskbarList3, RemoveWindowSubclass, SetWindowSubclass, TaskbarList, TBPF_NOPROGRESS, TBPF_NORMAL, TBPF_PAUSED, THBF_ENABLED,
        THB_FLAGS, THB_ICON, THB_TOOLTIP, THUMBBUTTON,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        CreateIconIndirect, DestroyIcon, GetSystemMetrics, RegisterWindowMessageW, HICON, ICONINFO, SM_CXSMICON, WM_COMMAND, WM_NCDESTROY, WM_SETTINGCHANGE,
    };

    const SUBCLASS_ID: usize = 0x5249_4646; // "RIFF"
    const THBN_CLICKED: u32 = 0x1800;
    const ID_PREV: u32 = 0xA1F1;
    const ID_PLAY: u32 = 0xA1F2;
    const ID_NEXT: u32 = 0xA1F3;

    /// An owned icon handle (destroyed on drop).
    struct Icon(HICON);
    impl Drop for Icon {
        fn drop(&mut self) {
            // SAFETY: the handle came from CreateIconIndirect and is destroyed exactly once.
            unsafe {
                let _ = DestroyIcon(self.0);
            }
        }
    }

    struct Icons {
        light: bool,
        prev: Icon,
        play: Icon,
        pause: Icon,
        next: Icon,
    }

    struct Bar {
        hwnd: HWND,
        list: ITaskbarList3,
        icons: Option<Icons>,
        on_click: Rc<dyn Fn(ThumbButton)>,
        playing: bool,
        progress: Progress,
        /// `ThumbBarAddButtons` succeeded for the current taskbar button.
        added: bool,
        created_msg: u32,
    }

    thread_local! {
        static BAR: RefCell<Option<Bar>> = const { RefCell::new(None) };
    }

    /// Windows «app mode»: 1 = light taskbar/flyouts. Missing value (old Windows 10) = dark.
    fn system_light_theme() -> bool {
        crate::os::registry::get_dword(r"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize", "SystemUsesLightTheme") == Some(1)
    }

    fn make_icon(g: Glyph, size: i32, rgb: (u8, u8, u8)) -> Option<Icon> {
        let n = size as usize;
        let pixels = premultiplied_bgra(&glyph_mask(g, n), rgb);
        let bi = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: size,
                biHeight: -size, // top-down
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                ..Default::default()
            },
            ..Default::default()
        };
        // SAFETY: CreateDIBSection gives a `size`×`size` 32-bit buffer (n*n*4 bytes) that stays
        // valid until the bitmap is deleted; exactly that many bytes are copied into it. All GDI
        // objects created here are deleted before returning.
        unsafe {
            let mut bits: *mut core::ffi::c_void = std::ptr::null_mut();
            let color = CreateDIBSection(None, &bi, DIB_RGB_COLORS, &mut bits, None, 0).ok()?;
            if bits.is_null() {
                let _ = DeleteObject(color.into());
                return None;
            }
            std::ptr::copy_nonoverlapping(pixels.as_ptr(), bits.cast::<u8>(), pixels.len());
            // 1-bpp AND mask (all zero: the alpha channel decides); rows are WORD-aligned
            let mask_bits = vec![0u8; n.div_ceil(16) * 2 * n];
            let mask = CreateBitmap(size, size, 1, 1, Some(mask_bits.as_ptr().cast()));
            let info = ICONINFO { fIcon: true.into(), xHotspot: 0, yHotspot: 0, hbmMask: mask, hbmColor: color };
            let icon = CreateIconIndirect(&info);
            let _ = DeleteObject(color.into());
            let _ = DeleteObject(mask.into());
            icon.ok().map(Icon)
        }
    }

    fn make_icons(light: bool) -> Option<Icons> {
        // SAFETY: no preconditions.
        let size = unsafe { GetSystemMetrics(SM_CXSMICON) }.clamp(16, 64);
        let rgb = if light { (0x1a, 0x1a, 0x1a) } else { (0xff, 0xff, 0xff) };
        Some(Icons {
            light,
            prev: make_icon(Glyph::Previous, size, rgb)?,
            play: make_icon(Glyph::Play, size, rgb)?,
            pause: make_icon(Glyph::Pause, size, rgb)?,
            next: make_icon(Glyph::Next, size, rgb)?,
        })
    }

    fn tip(text: &str) -> [u16; 260] {
        let mut t = [0u16; 260];
        for (i, c) in text.encode_utf16().take(259).enumerate() {
            t[i] = c;
        }
        t
    }

    impl Bar {
        fn buttons(&self) -> Option<[THUMBBUTTON; 3]> {
            let ic = self.icons.as_ref()?;
            let b = |id: u32, icon: &Icon, text: &str| THUMBBUTTON {
                dwMask: THB_ICON | THB_TOOLTIP | THB_FLAGS,
                iId: id,
                iBitmap: 0,
                hIcon: icon.0,
                szTip: tip(text),
                dwFlags: THBF_ENABLED,
            };
            use riff_core::i18n::tr;
            Some([
                b(ID_PREV, &ic.prev, &tr("taskbar.prev", "Previous")),
                if self.playing {
                    b(ID_PLAY, &ic.pause, &tr("taskbar.pause", "Pause"))
                } else {
                    b(ID_PLAY, &ic.play, &tr("taskbar.play", "Play"))
                },
                b(ID_NEXT, &ic.next, &tr("taskbar.next", "Next")),
            ])
        }

        /// (Re)create the buttons for a (new) taskbar button, or refresh them.
        fn sync_buttons(&mut self, recreated: bool) {
            let Some(btns) = self.buttons() else { return };
            if recreated {
                self.added = false;
            }
            // SAFETY: `hwnd` is the live window this bar was installed on; the icons outlive the call.
            unsafe {
                if !self.added {
                    match self.list.ThumbBarAddButtons(self.hwnd, &btns) {
                        Ok(()) => {
                            self.added = true;
                            log::info!("taskbar: thumbnail buttons added");
                        }
                        // already there (e.g. added before the message arrived) → just refresh
                        Err(e) => match self.list.ThumbBarUpdateButtons(self.hwnd, &btns) {
                            Ok(()) => self.added = true,
                            Err(_) => log::info!("taskbar: buttons not added yet ({})", e.message()),
                        },
                    }
                } else if let Err(e) = self.list.ThumbBarUpdateButtons(self.hwnd, &btns) {
                    log::warn!("taskbar: update buttons: {}", e.message());
                }
            }
        }

        fn sync_progress(&self) {
            // SAFETY: plain COM calls on the thread that created the object, live window handle.
            unsafe {
                let r = match self.progress {
                    Progress::None => self.list.SetProgressState(self.hwnd, TBPF_NOPROGRESS),
                    Progress::Playing(f) | Progress::Paused(f) => {
                        let (done, total) = progress_units(f);
                        let paused = matches!(self.progress, Progress::Paused(_));
                        // a paused bar at 0 would be invisible → keep a sliver so the yellow shows
                        let done = if paused { done.max(total / 50) } else { done };
                        self.list
                            .SetProgressValue(self.hwnd, done, total)
                            .and_then(|()| self.list.SetProgressState(self.hwnd, if paused { TBPF_PAUSED } else { TBPF_NORMAL }))
                    }
                };
                if let Err(e) = r {
                    // once is enough: a failing shell call would otherwise repeat every second
                    static WARNED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
                    if !WARNED.swap(true, std::sync::atomic::Ordering::Relaxed) {
                        log::warn!("taskbar: progress: {}", e.message());
                    }
                }
            }
        }

        fn refresh_theme(&mut self) {
            let light = system_light_theme();
            if self.icons.as_ref().is_some_and(|i| i.light == light) {
                return;
            }
            let fresh = make_icons(light);
            if fresh.is_none() {
                log::warn!("taskbar: could not create the button icons");
                return;
            }
            // show the new icons first, then drop (destroy) the old ones
            let old = std::mem::replace(&mut self.icons, fresh);
            if self.added {
                self.sync_buttons(false);
            }
            drop(old);
        }
    }

    /// Run `f` on the bar unless it is absent or already borrowed (re-entrant message).
    fn with_bar<R>(f: impl FnOnce(&mut Bar) -> R) -> Option<R> {
        BAR.with(|b| b.try_borrow_mut().ok().and_then(|mut g| g.as_mut().map(f)))
    }

    unsafe extern "system" fn subclass_proc(hwnd: HWND, msg: u32, wparam: WPARAM, lparam: LPARAM, _id: usize, _data: usize) -> LRESULT {
        // A panic must never cross the FFI boundary.
        let handled = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            if msg == WM_COMMAND && ((wparam.0 >> 16) & 0xffff) as u32 == THBN_CLICKED {
                let button = match (wparam.0 & 0xffff) as u32 {
                    ID_PREV => Some(ThumbButton::Previous),
                    ID_PLAY => Some(ThumbButton::PlayPause),
                    ID_NEXT => Some(ThumbButton::Next),
                    _ => None,
                };
                if let Some(b) = button {
                    // clone the callback out so no borrow is held while user code runs
                    if let Some(cb) = with_bar(|bar| bar.on_click.clone()) {
                        cb(b);
                    }
                    return true;
                }
            } else if msg == WM_SETTINGCHANGE {
                with_bar(|bar| bar.refresh_theme());
            } else if msg == WM_NCDESTROY {
                BAR.with(|b| {
                    if let Ok(mut g) = b.try_borrow_mut() {
                        *g = None;
                    }
                });
                // SAFETY: removing our own subclass from the window being destroyed.
                unsafe {
                    let _ = RemoveWindowSubclass(hwnd, Some(subclass_proc), SUBCLASS_ID);
                }
            } else if msg != 0 && with_bar(|bar| bar.created_msg == msg).unwrap_or(false) {
                // «TaskbarButtonCreated»: the shell (re)created our button → (re)add everything.
                with_bar(|bar| {
                    bar.sync_buttons(true);
                    bar.sync_progress();
                });
            }
            false
        }))
        .unwrap_or(false);
        if handled {
            return LRESULT(0);
        }
        // SAFETY: forwarding the unmodified message down the subclass chain.
        unsafe { DefSubclassProc(hwnd, msg, wparam, lparam) }
    }

    /// Attach the thumbnail toolbar + progress to `hwnd`. Call once, on the window's thread.
    pub fn install(hwnd: isize, on_click: impl Fn(ThumbButton) + 'static) -> Result<(), String> {
        if BAR.with(|b| b.borrow().is_some()) {
            return Ok(());
        }
        let hwnd = HWND(hwnd as *mut _);
        // SAFETY: COM is initialised on the UI thread by the windowing runtime; the subclass
        // procedure is a plain function that lives for the whole process.
        unsafe {
            let list: ITaskbarList3 = CoCreateInstance(&TaskbarList, None, CLSCTX_INPROC_SERVER).map_err(|e| format!("TaskbarList: {}", e.message()))?;
            list.HrInit().map_err(|e| format!("ITaskbarList3::HrInit: {}", e.message()))?;
            let created_msg = RegisterWindowMessageW(w!("TaskbarButtonCreated"));
            let icons = make_icons(system_light_theme());
            if icons.is_none() {
                log::warn!("taskbar: could not create the button icons");
            }
            let mut bar = Bar { hwnd, list, icons, on_click: Rc::new(on_click), playing: false, progress: Progress::None, added: false, created_msg };
            if !SetWindowSubclass(hwnd, Some(subclass_proc), SUBCLASS_ID, 0).as_bool() {
                return Err("SetWindowSubclass failed".into());
            }
            // Works only when the taskbar button already exists; otherwise the message adds them.
            bar.sync_buttons(false);
            BAR.with(|b| *b.borrow_mut() = Some(bar));
        }
        Ok(())
    }

    /// Switch the middle button between «play» and «pause».
    pub fn set_playing(playing: bool) {
        with_bar(|bar| {
            if bar.playing != playing {
                bar.playing = playing;
                if bar.added {
                    bar.sync_buttons(false);
                }
            }
        });
    }

    pub fn set_progress(p: Progress) {
        with_bar(|bar| {
            if bar.progress != p {
                bar.progress = p;
                bar.sync_progress();
            }
        });
    }

    /// Re-send the buttons so their tooltips follow a UI language switch.
    pub fn relabel() {
        with_bar(|bar| {
            if bar.added {
                bar.sync_buttons(false);
            }
        });
    }
}

#[cfg(windows)]
pub use imp::{install, relabel, set_playing, set_progress};

#[cfg(not(windows))]
mod imp {
    use super::*;
    pub fn install(_hwnd: isize, _on_click: impl Fn(ThumbButton) + 'static) -> Result<(), String> {
        Ok(())
    }
    pub fn set_playing(_playing: bool) {}
    pub fn set_progress(_p: Progress) {}
    pub fn relabel() {}
}
#[cfg(not(windows))]
pub use imp::{install, relabel, set_playing, set_progress};

#[cfg(test)]
mod tests {
    use super::*;

    fn at(mask: &[u8], size: usize, x: usize, y: usize) -> u8 {
        mask[y * size + x]
    }

    #[test]
    fn glyphs_are_drawn_inside_the_icon() {
        for size in [16usize, 20, 24, 32] {
            for g in [Glyph::Previous, Glyph::Play, Glyph::Pause, Glyph::Next] {
                let m = glyph_mask(g, size);
                assert_eq!(m.len(), size * size);
                // corners empty, a decent amount of ink, nothing touching the edge rows
                for (x, y) in [(0, 0), (size - 1, 0), (0, size - 1), (size - 1, size - 1)] {
                    assert_eq!(at(&m, size, x, y), 0, "{g:?} {size}px corner");
                }
                let ink = m.iter().filter(|a| **a > 127).count();
                assert!(ink * 100 >= size * size * 15, "{g:?} {size}px: too little ink ({ink})");
                assert!(m[..size].iter().all(|a| *a == 0) && m[size * (size - 1)..].iter().all(|a| *a == 0), "{g:?} {size}px touches top/bottom");
            }
        }
    }

    #[test]
    fn glyph_shapes() {
        let s = 32;
        let play = glyph_mask(Glyph::Play, s);
        assert_eq!(at(&play, s, 14, 16), 255, "play: solid centre");
        assert_eq!(at(&play, s, 26, 6), 0, "play: empty top right");
        let pause = glyph_mask(Glyph::Pause, s);
        assert_eq!(at(&pause, s, 16, 16), 0, "pause: gap between the bars");
        assert_eq!(at(&pause, s, 10, 16), 255);
        assert_eq!(at(&pause, s, 21, 16), 255);
        // previous is the mirror image of next
        let (next, prev) = (glyph_mask(Glyph::Next, s), glyph_mask(Glyph::Previous, s));
        for y in 0..s {
            for x in 0..s {
                assert_eq!(at(&next, s, x, y), at(&prev, s, s - 1 - x, y));
            }
        }
        // anti-aliased: some partially covered pixels exist
        assert!(play.iter().any(|a| *a > 0 && *a < 255));
    }

    #[test]
    fn pixels_are_premultiplied_bgra() {
        assert_eq!(premultiplied_bgra(&[0, 255, 128], (255, 128, 0)), vec![0, 0, 0, 0, 0, 128, 255, 255, 0, 64, 128, 128]);
    }

    #[test]
    fn progress_is_clamped() {
        assert_eq!(progress_units(0.0), (0, 1000));
        assert_eq!(progress_units(0.5), (500, 1000));
        assert_eq!(progress_units(7.0), (1000, 1000));
        assert_eq!(progress_units(-1.0), (0, 1000));
        assert_eq!(progress_units(f32::NAN), (0, 1000));
    }
}
