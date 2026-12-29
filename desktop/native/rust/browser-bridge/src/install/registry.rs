use super::{Registration, CONFLICT, WRITE};
use std::{
    ffi::OsString,
    os::windows::ffi::{OsStrExt, OsStringExt},
    path::{Path, PathBuf},
    ptr::null_mut,
};
use windows_sys::Win32::{
    Foundation::{ERROR_FILE_NOT_FOUND, ERROR_PATH_NOT_FOUND, ERROR_SUCCESS},
    System::Registry::{
        RegDeleteKeyW, RegGetValueW, RegSetKeyValueW, HKEY_CURRENT_USER, REG_SZ, RRF_RT_REG_SZ,
    },
};

#[cfg(test)]
pub(super) mod probe_tests;

fn vendor_key(item: &Registration) -> String {
    let family = if item.browser == "edge" {
        r"Microsoft\Edge"
    } else {
        r"Google\Chrome"
    };
    format!(r"Software\{family}\NativeMessagingHosts\{}", item.name)
}
fn key(item: &Registration) -> Vec<u16> {
    let path = vendor_key(item);
    // Test builds cannot resolve a production registry endpoint. This panics
    // without an active per-test fixture and never falls back to HKCU vendors.
    #[cfg(test)]
    let path = probe_tests::redirect(&path);
    wide(&path)
}
fn wide(raw: &str) -> Vec<u16> {
    raw.encode_utf16().chain(Some(0)).collect()
}

fn read(key: &[u16], name: &str) -> Result<Option<PathBuf>, String> {
    let mut storage = vec![0u16; 32768];
    let mut bytes = 65536;
    // SAFETY: HKCU only. Both inputs are NUL-terminated, storage holds bytes,
    // a REG_SZ read includes its terminating NUL. Nothing is executed.
    let status = unsafe {
        RegGetValueW(
            HKEY_CURRENT_USER,
            key.as_ptr(),
            wide(name).as_ptr(),
            RRF_RT_REG_SZ,
            null_mut(),
            storage.as_mut_ptr().cast(),
            &mut bytes,
        )
    };
    match status {
        ERROR_FILE_NOT_FOUND | ERROR_PATH_NOT_FOUND => Ok(None),
        ERROR_SUCCESS if bytes >= 2 && bytes % 2 == 0 => {
            storage.truncate(bytes as usize / 2 - 1);
            Ok(Some(PathBuf::from(OsString::from_wide(&storage))))
        }
        _ => Err(CONFLICT.into()),
    }
}
pub(super) fn registered(item: &Registration) -> Result<bool, String> {
    let k = key(item);
    match (read(&k, "")?, read(&k, "CodevalancheOwner")?) {
        (None, None) => Ok(false),
        (Some(path), Some(owner)) if path == item.path && owner == item.host => Ok(true),
        _ => Err(CONFLICT.into()),
    }
}
fn set(key: &[u16], name: &str, value: &Path) -> Result<(), String> {
    let data: Vec<u16> = value.as_os_str().encode_wide().chain(Some(0)).collect();
    let size = u32::try_from(data.len() * 2).map_err(|_| WRITE)?;
    // SAFETY: All buffers are NUL terminated, size includes that terminator.
    let result = unsafe {
        RegSetKeyValueW(
            HKEY_CURRENT_USER,
            key.as_ptr(),
            wide(name).as_ptr(),
            REG_SZ,
            data.as_ptr().cast(),
            size,
        )
    };
    if result == ERROR_SUCCESS {
        Ok(())
    } else {
        Err(WRITE.into())
    }
}
pub(super) fn write(item: &Registration) -> Result<(), String> {
    if registered(item)? {
        return Ok(());
    }
    let k = key(item);
    set(&k, "CodevalancheOwner", &item.host)?;
    if let Err(e) = set(&k, "", &item.path) {
        if read(&k, "")?.is_none() && read(&k, "CodevalancheOwner")?.as_ref() == Some(&item.host) {
            // SAFETY: Only our fixed HKCU subkey, in a failed fresh install.
            unsafe {
                RegDeleteKeyW(HKEY_CURRENT_USER, k.as_ptr());
            }
        }
        return Err(e);
    }
    Ok(())
}
pub(super) fn remove(item: &Registration) -> Result<(), String> {
    if !registered(item)? {
        return Ok(());
    }
    // SAFETY: only this installation's checked, fixed, non-recursive HKCU key.
    let status = unsafe { RegDeleteKeyW(HKEY_CURRENT_USER, key(item).as_ptr()) };
    if status == ERROR_SUCCESS {
        Ok(())
    } else {
        Err(WRITE.into())
    }
}
#[test]
fn separate_names_under_the_actual_vendor_keys() {
    for (browser, expected) in [
        (
            "chrome",
            r"Software\Google\Chrome\NativeMessagingHosts\com.codevalanche.browser",
        ),
        (
            "brave",
            r"Software\Google\Chrome\NativeMessagingHosts\com.codevalanche.browser.brave",
        ),
        (
            "edge",
            r"Software\Microsoft\Edge\NativeMessagingHosts\com.codevalanche.browser.edge",
        ),
    ] {
        let dir = tempfile::tempdir().unwrap();
        let item = Registration::at(browser, dir.path(), std::env::current_exe().unwrap()).unwrap();
        assert_eq!(vendor_key(&item), expected);
    }
}
