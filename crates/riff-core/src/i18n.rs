//! Text the backend shows itself (tray menu, Windows toasts, taskbar buttons, dialog titles, error messages) in
//! the UI language. The UI owns the language and the dictionaries (src/i18n, namespace `backend`): at boot and on
//! every switch it calls `set_ui_language(lang, strings)` with the flat strings of that namespace (English filled
//! in). Until then — and in CLI tools / tests — every call returns its inline English default.
//!
//! Call sites: `tr("tray.quit", "Quit")`, `tr_args("export.dirMissing", "Folder not found: {dir}", &[("dir", &d)])`,
//! `tr_n("autoeq.albums", n, "{n} album", "{n} albums")`. The key + English default must match
//! `src/i18n/locales/en/backend.ts` (checked by src/i18n/i18n.test.ts, which reads the Rust sources).
//! Nothing is persisted here.

use std::collections::HashMap;
use std::fmt::Display;
use std::sync::RwLock;

struct Dict {
    lang: String,
    strings: HashMap<String, String>,
}

static DICT: RwLock<Option<Dict>> = RwLock::new(None);

/// Language + strings from the UI (`set_ui_language` command).
pub fn set_language(lang: &str, strings: HashMap<String, String>) {
    let mut d = DICT.write().unwrap_or_else(|e| e.into_inner());
    *d = Some(Dict { lang: lang.to_string(), strings });
}

/// The UI language code ("en" until the UI has reported one).
pub fn lang() -> String {
    DICT.read().unwrap_or_else(|e| e.into_inner()).as_ref().map_or_else(|| "en".to_string(), |d| d.lang.clone())
}

fn lookup(key: &str) -> Option<String> {
    DICT.read().unwrap_or_else(|e| e.into_inner()).as_ref().and_then(|d| d.strings.get(key).cloned())
}

/// The string `key` in the UI language; `en` until the UI has sent its dictionary.
pub fn tr(key: &str, en: &str) -> String {
    lookup(key).unwrap_or_else(|| en.to_string())
}

/// `tr` + `{name}` placeholders.
pub fn tr_args(key: &str, en: &str, args: &[(&str, &dyn Display)]) -> String {
    fill(tr(key, en), args)
}

/// A counted message (`{n}` = the count): the plural form of the UI language (`key.one` / `key.few` / … as the
/// UI sends them), English one/other by default.
pub fn tr_n(key: &str, n: i64, one_en: &str, other_en: &str, args: &[(&str, &dyn Display)]) -> String {
    let lang = lang();
    let cat = plural_category(&lang, n);
    let s = lookup(&format!("{key}.{cat}"))
        .or_else(|| lookup(&format!("{key}.other")))
        .unwrap_or_else(|| if n == 1 { one_en.to_string() } else { other_en.to_string() });
    let s = s.replace("{n}", &n.to_string());
    fill(s, args)
}

fn fill(mut s: String, args: &[(&str, &dyn Display)]) -> String {
    for (name, v) in args {
        s = s.replace(&format!("{{{name}}}"), &v.to_string());
    }
    s
}

/// CLDR plural category of an integer for the supported languages (the same as `Intl.PluralRules` gives the UI).
pub fn plural_category(lang: &str, n: i64) -> &'static str {
    let n = n.unsigned_abs();
    let primary = lang.split(['-', '_']).next().unwrap_or("en");
    match primary {
        "ru" | "uk" => {
            let (m10, m100) = (n % 10, n % 100);
            if m10 == 1 && m100 != 11 {
                "one"
            } else if (2..=4).contains(&m10) && !(12..=14).contains(&m100) {
                "few"
            } else {
                "many"
            }
        }
        "fr" | "pt" => if n <= 1 { "one" } else { "other" },
        "zh" | "ja" => "other",
        _ => if n == 1 { "one" } else { "other" },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plural_rules_match_cldr() {
        let ru: Vec<_> = [1, 2, 5, 11, 21, 22, 25, 111, 0].iter().map(|n| plural_category("ru", *n)).collect();
        assert_eq!(ru, ["one", "few", "many", "many", "one", "few", "many", "many", "many"]);
        assert_eq!(plural_category("en", 1), "one");
        assert_eq!(plural_category("en", 0), "other");
        assert_eq!(plural_category("fr", 0), "one");
        assert_eq!(plural_category("pt-BR", 1), "one");
        assert_eq!(plural_category("ja", 1), "other");
    }

    #[test]
    fn defaults_then_ui_strings() {
        // One test owns the global (tests run in parallel threads).
        assert_eq!(tr("x.quit", "Quit"), "Quit");
        assert_eq!(tr_n("x.albums", 3, "{n} album", "{n} albums", &[]), "3 albums");
        let mut m = HashMap::new();
        m.insert("x.quit".to_string(), "Выход".to_string());
        m.insert("x.albums.few".to_string(), "{n} альбома".to_string());
        m.insert("x.albums.many".to_string(), "{n} альбомов".to_string());
        m.insert("x.hello".to_string(), "Привет, {who}".to_string());
        set_language("ru", m);
        assert_eq!(tr("x.quit", "Quit"), "Выход");
        assert_eq!(tr_n("x.albums", 3, "{n} album", "{n} albums", &[]), "3 альбома");
        assert_eq!(tr_n("x.albums", 5, "{n} album", "{n} albums", &[]), "5 альбомов");
        assert_eq!(tr_args("x.hello", "Hi, {who}", &[("who", &"Мико")]), "Привет, Мико");
        assert_eq!(tr("x.missing", "Fallback"), "Fallback");
        set_language("en", HashMap::new());
    }
}
