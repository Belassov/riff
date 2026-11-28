//! Windows toast notifications (WinRT `ToastNotificationManager`) for a portable, unpackaged app.
//!
//! An unpackaged process needs an AppUserModelID Windows knows: it is registered under
//! `HKCU\Software\Classes\AppUserModelId\<id>` (display name + icon) the first time a toast is
//! needed and removed by `unregister_app` when every notification feature is off again.
//! Toasts are silent, replace each other (one tag) and expire from the notification centre.

use std::path::Path;

pub const APP_ID: &str = "dev.miko.riff";

fn app_key(app_id: &str) -> String {
    format!(r"Software\Classes\AppUserModelId\{app_id}")
}

pub fn xml_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 8);
    for c in s.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            // control characters are not allowed in XML 1.0
            c if (c as u32) < 0x20 && c != '\t' && c != '\n' && c != '\r' => out.push(' '),
            c => out.push(c),
        }
    }
    out
}

/// Toast payload: up to three text lines (empty ones are skipped), an optional square image
/// shown instead of the app logo, no sound.
pub fn toast_xml(lines: &[&str], image: Option<&Path>) -> String {
    let mut x = String::from(r#"<toast duration="short"><visual><binding template="ToastGeneric">"#);
    if let Some(p) = image {
        x.push_str(&format!(r#"<image placement="appLogoOverride" src="{}"/>"#, xml_escape(&p.to_string_lossy())));
    }
    for l in lines.iter().map(|l| l.trim()).filter(|l| !l.is_empty()).take(3) {
        x.push_str(&format!("<text>{}</text>", xml_escape(l)));
    }
    x.push_str(r#"</binding></visual><audio silent="true"/></toast>"#);
    x
}

/// Make the app id known to Windows (idempotent).
pub fn register_app(app_id: &str, display_name: &str, icon: Option<&Path>) -> Result<(), String> {
    use super::registry;
    let key = app_key(app_id);
    if registry::get_string(&key, "DisplayName").as_deref() != Some(display_name) {
        registry::set_string(&key, "DisplayName", display_name)?;
    }
    if let Some(icon) = icon {
        let icon = icon.to_string_lossy();
        if registry::get_string(&key, "IconUri").as_deref() != Some(&*icon) {
            registry::set_string(&key, "IconUri", &icon)?;
        }
    }
    Ok(())
}

/// Remove the registration (notification features switched off).
pub fn unregister_app(app_id: &str) {
    if let Err(e) = super::registry::delete_tree(&app_key(app_id)) {
        log::warn!("toast: unregister: {e}");
    }
}

#[cfg(windows)]
mod imp {
    use parking_lot::Mutex;
    use windows::core::{IInspectable, Interface, HSTRING};
    use windows::Data::Xml::Dom::XmlDocument;
    use windows::Foundation::{DateTime, IReference, PropertyValue, TypedEventHandler};
    use windows::UI::Notifications::{NotificationSetting, ToastNotification, ToastNotificationManager, ToastNotifier};

    /// The toast on screen / in the notification centre (kept alive so its click handler works).
    static LAST: Mutex<Option<ToastNotification>> = Mutex::new(None);

    fn expiry(secs_from_now: u64) -> windows::core::Result<IReference<DateTime>> {
        let unix = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
        // Windows FILETIME epoch (1601) in 100 ns ticks
        let ticks = (unix + secs_from_now + 11_644_473_600) as i64 * 10_000_000;
        PropertyValue::CreateDateTime(DateTime { UniversalTime: ticks })?.cast()
    }

    /// Why Windows would not show this notifier's toasts (`None` = it would).
    fn blocked(notifier: &ToastNotifier) -> windows::core::Result<Option<String>> {
        Ok(match notifier.Setting()? {
            NotificationSetting::Enabled => None,
            NotificationSetting::DisabledForApplication => {
                Some(riff_core::i18n::tr("notifications.offForRiff", "Riff notifications are turned off in Windows settings"))
            }
            NotificationSetting::DisabledForUser => Some(riff_core::i18n::tr("notifications.offForUser", "notifications are turned off in Windows settings")),
            _ => Some(riff_core::i18n::tr("notifications.blockedByPolicy", "notifications are blocked by a system policy")),
        })
    }

    /// Can toasts of `app_id` be shown right now? `Err` = the user-facing reason why not.
    pub fn check(app_id: &str) -> Result<(), String> {
        let r = (|| blocked(&ToastNotificationManager::CreateToastNotifierWithId(&HSTRING::from(app_id))?))();
        match r {
            Ok(None) => Ok(()),
            Ok(Some(why)) => Err(why),
            Err(e) => Err(e.message()),
        }
    }

    /// Show (or replace) the toast `tag` of `app_id`. `on_click` runs on a WinRT thread when the user clicks it.
    pub fn show(app_id: &str, xml: &str, tag: &str, expire_secs: u64, on_click: Option<Box<dyn Fn() + Send + 'static>>) -> Result<(), String> {
        let run = || -> windows::core::Result<Result<(), String>> {
            let notifier = ToastNotificationManager::CreateToastNotifierWithId(&HSTRING::from(app_id))?;
            if let Some(why) = blocked(&notifier)? {
                return Ok(Err(why));
            }
            let doc = XmlDocument::new()?;
            doc.LoadXml(&HSTRING::from(xml))?;
            let toast = ToastNotification::CreateToastNotification(&doc)?;
            toast.SetTag(&HSTRING::from(tag))?;
            toast.SetGroup(&HSTRING::from("riff"))?;
            if let Ok(t) = expiry(expire_secs) {
                let _ = toast.SetExpirationTime(&t);
            }
            if let Some(cb) = on_click {
                toast.Activated(&TypedEventHandler::<ToastNotification, IInspectable>::new(move |_, _| {
                    cb();
                    Ok(())
                }))?;
            }
            notifier.Show(&toast)?;
            *LAST.lock() = Some(toast);
            Ok(Ok(()))
        };
        match run() {
            Ok(r) => r,
            Err(e) => Err(e.message()),
        }
    }

    /// Remove our toasts from the screen and the notification centre.
    pub fn clear(app_id: &str) {
        *LAST.lock() = None;
        let r = (|| -> windows::core::Result<()> { ToastNotificationManager::History()?.ClearWithId(&HSTRING::from(app_id)) })();
        if let Err(e) = r {
            log::debug!("toast: clear: {}", e.message());
        }
    }

    /// How many of our toasts Windows currently keeps (on screen or in the notification centre).
    #[cfg(test)]
    pub fn history_len(app_id: &str) -> Result<u32, String> {
        (|| -> windows::core::Result<u32> { ToastNotificationManager::History()?.GetHistoryWithId(&HSTRING::from(app_id))?.Size() })().map_err(|e| e.message())
    }
}

#[cfg(windows)]
pub use imp::{check, clear, show};

#[cfg(not(windows))]
pub fn show(_app_id: &str, _xml: &str, _tag: &str, _expire_secs: u64, _on_click: Option<Box<dyn Fn() + Send + 'static>>) -> Result<(), String> {
    Err("not supported on this OS".into())
}
#[cfg(not(windows))]
pub fn clear(_app_id: &str) {}
#[cfg(not(windows))]
pub fn check(_app_id: &str) -> Result<(), String> {
    Err("not supported on this OS".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn xml_is_escaped_and_silent() {
        let x = toast_xml(&["AC/DC — \"T.N.T.\" <live> & more", "", "  Album  ", "4th line", "5th"], Some(Path::new(r"C:\Riff data\toast\a&b.jpg")));
        assert!(x.starts_with("<toast"));
        assert!(x.contains(r#"<audio silent="true"/>"#));
        assert!(x.contains("<text>AC/DC — &quot;T.N.T.&quot; &lt;live&gt; &amp; more</text>"));
        assert!(x.contains("<text>Album</text>"), "trimmed");
        assert_eq!(x.matches("<text>").count(), 3, "empty lines skipped, at most three lines");
        assert!(x.contains(r#"src="C:\Riff data\toast\a&amp;b.jpg""#));
        assert!(!toast_xml(&["a"], None).contains("<image"));
        assert_eq!(xml_escape("a\u{1}b\tc"), "a b\tc");
    }

    /// Really shows one silent toast on this desktop (and removes it again) to prove that the
    /// registry-registered app id is accepted by Windows. Run by hand:
    /// `cargo test -p riff real_toast -- --ignored --nocapture`
    #[cfg(windows)]
    #[test]
    #[ignore = "shows a real Windows notification"]
    fn real_toast_roundtrip() {
        let id = "dev.miko.riff.selftest";
        let dir = std::env::temp_dir().join(format!("riff-toast-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let icon = dir.join("riff.png");
        std::fs::write(&icon, include_bytes!("../../icons/128x128.png")).unwrap();
        register_app(id, "Riff (self-test)", Some(&icon)).unwrap();
        if let Err(why) = check(id) {
            // nothing can be shown on this machine; the reason is what the settings tab displays
            println!("skipped — Windows would not show it: {why}");
            unregister_app(id);
            let _ = std::fs::remove_dir_all(&dir);
            return;
        }
        imp::clear(id);
        let xml = toast_xml(&["Riff: проверка уведомлений", "Это сообщение исчезнет само"], Some(&icon));
        let shown = show(id, &xml, "selftest", 30, None);
        std::thread::sleep(std::time::Duration::from_millis(1500));
        let len = imp::history_len(id);
        println!("show: {shown:?}, history: {len:?}");
        imp::clear(id);
        std::thread::sleep(std::time::Duration::from_millis(300));
        let after = imp::history_len(id);
        unregister_app(id);
        let _ = std::fs::remove_dir_all(&dir);
        assert_eq!(shown, Ok(()));
        assert_eq!(len, Ok(1), "Windows kept the toast for this app id");
        assert_eq!(after, Ok(0), "cleared");
    }
}
