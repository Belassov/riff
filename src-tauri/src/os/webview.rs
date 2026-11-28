//! WebView2 hardening: the app window is a web view, but it must not behave like a browser.
//!
//! Release builds (and the `e2e` profile, which inherits release):
//!   - browser accelerator keys off (`AreBrowserAcceleratorKeysEnabled`): F5 / Ctrl+R / Ctrl+Shift+R
//!     reload, Ctrl+P print, Ctrl+F / F3 / Ctrl+G find, Ctrl+± / Ctrl+0 zoom, F12 / Ctrl+Shift+I
//!     devtools, F7 caret browsing, Ctrl+U, Alt+←/→ … — a reload would throw away the UI state
//!     mid-listening. Text editing keys (Ctrl+C/V/X/A/Z, Home/End …) are not affected, and the
//!     UI's own hotkeys still arrive as ordinary key events;
//!   - the browser context menu («Назад / Обновить / Сохранить как / Печать») never shows; in an
//!     editable field the default menu is kept but reduced to the editing commands
//!     (undo, redo, cut, copy, paste, select all). The UI's own menus are unaffected: when the
//!     page handles `contextmenu` (preventDefault) WebView2 does not raise the event at all.
//!
//! All builds: no status bar (link URLs in the corner), no Ctrl+wheel / pinch zoom (the UI's
//! «Масштаб интерфейса» uses the programmatic webview zoom, which keeps working), no swipe
//! navigation, no autofill / password-save popups. Debug builds keep the accelerator keys and
//! the full context menu (Inspect, F12).
//!
//! Escape hatch for debugging a release build: `RIFF_BROWSER_KEYS=1` keeps the browser keys and
//! menus. The applied values are read back from WebView2 and logged (`webview[main]: hardened …`).

/// Menu entries that stay in the default context menu of an editable field (WebView2 names).
#[cfg(windows)]
const EDIT_COMMANDS: [&str; 7] = ["undo", "redo", "cut", "copy", "paste", "pasteAndMatchStyle", "selectAll"];

/// Is this build/process locked down (browser keys + browser menu off)?
pub fn locked_down() -> bool {
    !cfg!(debug_assertions) && !std::env::var("RIFF_BROWSER_KEYS").is_ok_and(|v| v == "1")
}

/// Apply the settings to a window's web view. Call once per window, on the main thread.
pub fn harden(w: &tauri::WebviewWindow) {
    #[cfg(windows)]
    {
        let lock = locked_down();
        let label = w.label().to_string();
        let r = w.with_webview(move |pw| match unsafe { imp::apply(&pw.controller(), lock) } {
            Ok(done) => log::info!("webview[{label}]: hardened ({done}; browser keys + menu {})", if lock { "off" } else { "kept" }),
            Err(e) => log::warn!("webview[{label}]: hardening failed: {e}"),
        });
        if let Err(e) = r {
            log::warn!("webview: {e}");
        }
    }
    #[cfg(not(windows))]
    let _ = w;
}

/// Tell WebView2 whether the window can be seen (AGENTS.md §3 «hidden window = no rendering»).
/// Hiding/minimizing the native window alone does not reach Chromium (wry calls
/// `SetIsVisible` only from its own `Webview::hide/show`): the page stayed `visible`, rAF ran at
/// the display rate and the viz stream kept flowing — half a core in the tray. With
/// `visible = false` Chromium sets `document.hidden`, stops rAF and painting and throttles timers.
/// `low_memory` (hidden to the tray) also asks WebView2 to trim its caches
/// (`ICoreWebView2_19::SetMemoryUsageTargetLevel`, a no-op on older runtimes). Any thread.
pub fn set_visible(w: &tauri::WebviewWindow, visible: bool, low_memory: bool) {
    #[cfg(windows)]
    {
        let r = w.with_webview(move |pw| {
            if let Err(e) = unsafe { imp::set_visible(&pw.controller(), visible, low_memory) } {
                log::warn!("webview: visibility {visible}: {e}");
            }
        });
        if let Err(e) = r {
            log::warn!("webview: {e}");
        }
    }
    #[cfg(not(windows))]
    let _ = (w, visible, low_memory);
}

#[cfg(windows)]
mod imp {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        ICoreWebView2, ICoreWebView2ContextMenuRequestedEventArgs, ICoreWebView2Controller, ICoreWebView2Settings3, ICoreWebView2Settings4,
        ICoreWebView2Settings5, ICoreWebView2Settings6, ICoreWebView2_11, ICoreWebView2_19, COREWEBVIEW2_CONTEXT_MENU_ITEM_KIND,
        COREWEBVIEW2_CONTEXT_MENU_ITEM_KIND_SEPARATOR, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL,
    };
    use webview2_com::{take_pwstr, ContextMenuRequestedEventHandler};
    use windows::core::{Interface, Result, BOOL, PWSTR};

    /// Visibility first when hiding, memory level first when showing (the page wakes up with its
    /// normal budget).
    pub unsafe fn set_visible(controller: &ICoreWebView2Controller, visible: bool, low_memory: bool) -> Result<()> {
        let level = |low: bool| -> Result<()> {
            match controller.CoreWebView2()?.cast::<ICoreWebView2_19>() {
                Ok(w) => w.SetMemoryUsageTargetLevel(if low { COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW } else { COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL }),
                Err(_) => Ok(()), // runtime < 114
            }
        };
        if visible {
            level(false)?;
            controller.SetIsVisible(true)
        } else {
            controller.SetIsVisible(false)?;
            level(low_memory)
        }
    }

    /// Returns a short list of what was applied (older WebView2 runtimes lack the newer interfaces).
    pub unsafe fn apply(controller: &ICoreWebView2Controller, lock: bool) -> Result<String> {
        let webview = controller.CoreWebView2()?;
        let settings = webview.Settings()?;
        let mut done = vec!["status bar", "zoom control"];
        settings.SetIsStatusBarEnabled(false)?;
        settings.SetIsZoomControlEnabled(false)?;
        // (DevTools: off in release builds already — Tauri without the `devtools` feature)
        if let Ok(s3) = settings.cast::<ICoreWebView2Settings3>() {
            if lock {
                s3.SetAreBrowserAcceleratorKeysEnabled(false)?;
                done.push("accelerator keys");
            }
        }
        if let Ok(s4) = settings.cast::<ICoreWebView2Settings4>() {
            s4.SetIsPasswordAutosaveEnabled(false)?;
            s4.SetIsGeneralAutofillEnabled(false)?;
            done.push("autofill");
        }
        if let Ok(s5) = settings.cast::<ICoreWebView2Settings5>() {
            s5.SetIsPinchZoomEnabled(false)?;
            done.push("pinch zoom");
        }
        if let Ok(s6) = settings.cast::<ICoreWebView2Settings6>() {
            s6.SetIsSwipeNavigationEnabled(false)?;
            done.push("swipe navigation");
        }
        if lock {
            match context_menu(&webview) {
                Ok(()) => done.push("context menu"),
                // no ICoreWebView2_11 (runtime < 104): no per-target control → no browser menu at all
                Err(_) => {
                    settings.SetAreDefaultContextMenusEnabled(false)?;
                    done.push("context menu (all)");
                }
            }
        }
        // Read the values back: what WebView2 reports is what it enforces (the log line is the
        // record — real key presses cannot be simulated in the hidden E2E window).
        let onoff = |r: Option<bool>| match r {
            Some(true) => "on",
            Some(false) => "off",
            None => "n/a",
        };
        let keys = settings.cast::<ICoreWebView2Settings3>().ok().and_then(|s3| {
            let mut b = BOOL(1);
            s3.AreBrowserAcceleratorKeysEnabled(&mut b).ok().map(|()| b.as_bool())
        });
        let get = |f: &dyn Fn(&mut BOOL) -> Result<()>| {
            let mut b = BOOL(1);
            f(&mut b).ok().map(|()| b.as_bool())
        };
        let status = get(&|b| settings.IsStatusBarEnabled(b));
        let zoom = get(&|b| settings.IsZoomControlEnabled(b));
        Ok(format!("{}; read back: accelerator keys {}, status bar {}, zoom control {}", done.join(", "), onoff(keys), onoff(status), onoff(zoom)))
    }

    /// Editable target → the default menu with editing commands only; anything else → no menu.
    unsafe fn context_menu(webview: &ICoreWebView2) -> Result<()> {
        let wv11 = webview.cast::<ICoreWebView2_11>()?;
        let handler = ContextMenuRequestedEventHandler::create(Box::new(|_wv, args: Option<ICoreWebView2ContextMenuRequestedEventArgs>| {
            let Some(args) = args else { return Ok(()) };
            let mut editable = BOOL(0);
            args.ContextMenuTarget()?.IsEditable(&mut editable)?;
            if !editable.as_bool() {
                return args.SetHandled(true); // handled = WebView2 shows nothing
            }
            let items = args.MenuItems()?;
            let mut count = 0u32;
            items.Count(&mut count)?;
            // back to front: indices stay valid while removing
            for i in (0..count).rev() {
                let item = items.GetValueAtIndex(i)?;
                let mut kind = COREWEBVIEW2_CONTEXT_MENU_ITEM_KIND::default();
                item.Kind(&mut kind)?;
                let mut name = PWSTR::null();
                item.Name(&mut name)?;
                let name = take_pwstr(name);
                if kind != COREWEBVIEW2_CONTEXT_MENU_ITEM_KIND_SEPARATOR && !super::EDIT_COMMANDS.contains(&name.as_str()) {
                    items.RemoveValueAtIndex(i)?;
                }
            }
            // separators left at the end or doubled up (back to front), then a leading one
            let is_sep = |i: u32| -> Result<bool> {
                let mut kind = COREWEBVIEW2_CONTEXT_MENU_ITEM_KIND::default();
                items.GetValueAtIndex(i)?.Kind(&mut kind)?;
                Ok(kind == COREWEBVIEW2_CONTEXT_MENU_ITEM_KIND_SEPARATOR)
            };
            items.Count(&mut count)?;
            let mut after_is_sep_or_end = true;
            for i in (0..count).rev() {
                let sep = is_sep(i)?;
                if sep && after_is_sep_or_end {
                    items.RemoveValueAtIndex(i)?;
                } else {
                    after_is_sep_or_end = sep;
                }
            }
            items.Count(&mut count)?;
            if count > 0 && is_sep(0)? {
                items.RemoveValueAtIndex(0)?;
                count -= 1;
            }
            if count == 0 {
                return args.SetHandled(true); // nothing useful left: no empty menu
            }
            Ok(())
        }));
        let mut token = 0i64;
        wv11.add_ContextMenuRequested(&handler, &mut token)
    }
}
