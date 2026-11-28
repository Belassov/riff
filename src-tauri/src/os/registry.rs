//! Tiny safe wrapper over the HKEY_CURRENT_USER registry hive (string / DWORD values only).
//! Riff is portable; the registry is touched only by opt-in Windows integration features
//! (autostart, toast notifications) and removed again when they are switched off.

#[cfg(windows)]
mod imp {
    use windows::core::{HSTRING, PCWSTR};
    use windows::Win32::Foundation::{ERROR_FILE_NOT_FOUND, ERROR_SUCCESS, WIN32_ERROR};
    use windows::Win32::System::Registry::{
        RegCloseKey, RegCreateKeyExW, RegDeleteKeyValueW, RegDeleteTreeW, RegGetValueW, RegSetValueExW, HKEY, HKEY_CURRENT_USER, KEY_SET_VALUE,
        REG_OPTION_NON_VOLATILE, REG_SZ, RRF_RT_REG_DWORD, RRF_RT_REG_SZ,
    };

    fn check(e: WIN32_ERROR, what: &str) -> Result<(), String> {
        if e == ERROR_SUCCESS {
            Ok(())
        } else {
            Err(format!("{what}: {}", windows::core::Error::from(e.to_hresult()).message()))
        }
    }

    /// `HKCU\<subkey>\<name>` = `value` (REG_SZ). The key is created when missing.
    pub fn set_string(subkey: &str, name: &str, value: &str) -> Result<(), String> {
        let mut key = HKEY::default();
        let sub = HSTRING::from(subkey);
        // SAFETY: valid NUL-terminated strings, `key` receives an owned handle closed below.
        let e = unsafe { RegCreateKeyExW(HKEY_CURRENT_USER, &sub, None, PCWSTR::null(), REG_OPTION_NON_VOLATILE, KEY_SET_VALUE, None, &mut key, None) };
        check(e, "RegCreateKeyEx")?;
        let wide: Vec<u16> = value.encode_utf16().chain(std::iter::once(0)).collect();
        let bytes: Vec<u8> = wide.iter().flat_map(|w| w.to_le_bytes()).collect();
        let e = unsafe { RegSetValueExW(key, &HSTRING::from(name), None, REG_SZ, Some(&bytes)) };
        unsafe {
            let _ = RegCloseKey(key);
        }
        check(e, "RegSetValueEx")
    }

    /// `None` when the key/value does not exist (or is not a string).
    pub fn get_string(subkey: &str, name: &str) -> Option<String> {
        let (sub, name) = (HSTRING::from(subkey), HSTRING::from(name));
        let mut len = 0u32;
        // SAFETY: first call asks for the size, second fills a buffer of that size.
        let e = unsafe { RegGetValueW(HKEY_CURRENT_USER, &sub, &name, RRF_RT_REG_SZ, None, None, Some(&mut len)) };
        if e != ERROR_SUCCESS || len == 0 {
            return None;
        }
        let mut buf = vec![0u16; (len as usize).div_ceil(2)];
        let e = unsafe { RegGetValueW(HKEY_CURRENT_USER, &sub, &name, RRF_RT_REG_SZ, None, Some(buf.as_mut_ptr().cast()), Some(&mut len)) };
        if e != ERROR_SUCCESS {
            return None;
        }
        let end = buf.iter().position(|c| *c == 0).unwrap_or(buf.len());
        Some(String::from_utf16_lossy(&buf[..end]))
    }

    pub fn get_dword(subkey: &str, name: &str) -> Option<u32> {
        let (mut v, mut len) = (0u32, 4u32);
        // SAFETY: `v` is a 4-byte buffer, `len` says so.
        let e = unsafe {
            RegGetValueW(HKEY_CURRENT_USER, &HSTRING::from(subkey), &HSTRING::from(name), RRF_RT_REG_DWORD, None, Some((&mut v as *mut u32).cast()), Some(&mut len))
        };
        (e == ERROR_SUCCESS).then_some(v)
    }

    /// Remove one value; a missing key/value is not an error.
    pub fn delete_value(subkey: &str, name: &str) -> Result<(), String> {
        let e = unsafe { RegDeleteKeyValueW(HKEY_CURRENT_USER, &HSTRING::from(subkey), &HSTRING::from(name)) };
        if e == ERROR_FILE_NOT_FOUND {
            return Ok(());
        }
        check(e, "RegDeleteKeyValue")
    }

    /// Remove a key with everything below it; a missing key is not an error.
    pub fn delete_tree(subkey: &str) -> Result<(), String> {
        if subkey.trim_matches('\\').is_empty() {
            return Err("refusing to delete the hive root".into());
        }
        let e = unsafe { RegDeleteTreeW(HKEY_CURRENT_USER, &HSTRING::from(subkey)) };
        if e == ERROR_FILE_NOT_FOUND {
            return Ok(());
        }
        check(e, "RegDeleteTree")
    }
}

#[cfg(windows)]
pub use imp::*;

#[cfg(not(windows))]
mod imp {
    pub fn set_string(_: &str, _: &str, _: &str) -> Result<(), String> {
        Err("not supported on this OS".into())
    }
    pub fn get_string(_: &str, _: &str) -> Option<String> {
        None
    }
    pub fn get_dword(_: &str, _: &str) -> Option<u32> {
        None
    }
    pub fn delete_value(_: &str, _: &str) -> Result<(), String> {
        Ok(())
    }
    pub fn delete_tree(_: &str) -> Result<(), String> {
        Ok(())
    }
}
#[cfg(not(windows))]
pub use imp::*;

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    #[test]
    fn string_roundtrip_in_a_scratch_key() {
        let key = format!(r"Software\RiffTest-{}", std::process::id());
        assert_eq!(get_string(&key, "v"), None);
        set_string(&key, "v", r#""C:\Program Files\Riff\Riff.exe" --minimized"#).unwrap();
        assert_eq!(get_string(&key, "v").as_deref(), Some(r#""C:\Program Files\Riff\Riff.exe" --minimized"#));
        set_string(&key, "v", "Привет").unwrap();
        assert_eq!(get_string(&key, "v").as_deref(), Some("Привет"));
        assert_eq!(get_dword(&key, "v"), None, "not a DWORD");
        delete_value(&key, "v").unwrap();
        delete_value(&key, "v").unwrap(); // already gone → still ok
        assert_eq!(get_string(&key, "v"), None);
        delete_tree(&key).unwrap();
        delete_tree(&key).unwrap();
        assert!(delete_tree("").is_err());
    }
}
