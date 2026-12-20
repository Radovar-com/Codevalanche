//! Item 23: telling Windows that `codevalanche://` belongs to this install.
//!
//! PER USER, BY THE APPLICATION, EVERY START. The key is
//! `HKCU\Software\Classes\codevalanche` — the per-user class root, which needs
//! no elevation and touches no other account. The application writes it
//! itself rather than the installer doing it once, because:
//!
//! * an installed 0.2.9426 updates to this build through its own staged
//!   installer, and a registration written at start covers that path with no
//!   installer change at all;
//! * the install directory is chosen per person, and the running executable is
//!   the one path that is certainly right;
//! * the signed feed can switch `deepLinks` off, and then this build REMOVES
//!   the registration it wrote, which is exactly the state before links
//!   existed. An installer-written key would outlive the switch.
//!
//! Only a PACKAGED build registers (a development binary must not take the
//! scheme from the installed app), and only when the key does not already say
//! exactly this, so a normal start writes nothing. The uninstaller removes the
//! key when it still points at the install being removed
//! (`installer-hooks.nsh`, `NSIS_HOOK_POSTUNINSTALL`).

use std::path::Path;

/// The per-user class key, under `HKEY_CURRENT_USER`.
pub const CLASS_KEY: &str = crate::install_identity::LINK_CLASS_KEY;

/// The values the key carries for `executable`: `(sub-key, value name, data)`,
/// with an empty value name meaning the key's default value.
pub fn registration_values(executable: &Path) -> Vec<(&'static str, &'static str, String)> {
    let exe = executable.display().to_string();
    vec![
        ("", "", "URL:Codevalanche".to_owned()),
        ("", "URL Protocol", String::new()),
        ("DefaultIcon", "", format!("\"{exe}\",0")),
        ("shell\\open\\command", "", open_command(executable)),
    ]
}

/// `"C:\…\Codevalanche.exe" "%1"` — the link always travels as ONE quoted
/// argument, so nothing in it can become a second argument or a switch.
pub fn open_command(executable: &Path) -> String {
    format!("\"{}\" \"%1\"", executable.display())
}

/// Register or unregister at start. Off the main thread; never fails a boot.
pub fn reconcile_at_start(user_data_path: &Path) {
    if crate::bootstrap::packaged_resources_dir().is_none() {
        return;
    }
    let Ok(executable) = std::env::current_exe() else {
        return;
    };
    let executable = dunce::simplified(&executable).to_path_buf();
    let disabled = super::feature_disabled(user_data_path, super::FEATURE_DEEP_LINKS);
    let outcome = if disabled {
        platform::unregister_if_ours(CLASS_KEY, &executable).map(|removed| if removed { "removed" } else { "absent" })
    } else {
        platform::register(CLASS_KEY, &executable).map(|written| if written { "written" } else { "current" })
    };
    match outcome {
        Ok(state) => crate::logging::info("url scheme", Some(serde_json::json!({ "state": state }))),
        Err(error) => crate::shell_log!(Warn, "url_scheme_failed:{error}"),
    }
}

#[cfg(windows)]
pub(crate) mod platform {
    use std::path::Path;

    use windows_sys::Win32::Foundation::ERROR_SUCCESS;
    use windows_sys::Win32::System::Registry::{
        RegCloseKey, RegCreateKeyExW, RegDeleteTreeW, RegGetValueW, RegSetValueExW, HKEY,
        HKEY_CURRENT_USER, KEY_READ, KEY_WRITE, REG_OPTION_NON_VOLATILE, REG_SZ, RRF_RT_REG_SZ,
    };

    fn wide(value: &str) -> Vec<u16> {
        value.encode_utf16().chain(std::iter::once(0)).collect()
    }

    fn join(root: &str, sub: &str) -> String {
        if sub.is_empty() {
            root.to_owned()
        } else {
            format!("{root}\\{sub}")
        }
    }

    /// The string value, or `None` when the key or value does not exist.
    pub fn read(key: &str, name: &str) -> Option<String> {
        let key_w = wide(key);
        let name_w = wide(name);
        let name_ptr = if name.is_empty() { std::ptr::null() } else { name_w.as_ptr() };
        let mut bytes: u32 = 0;
        // SAFETY: a null buffer asks only for the size, written into `bytes`.
        let status = unsafe {
            RegGetValueW(HKEY_CURRENT_USER, key_w.as_ptr(), name_ptr, RRF_RT_REG_SZ, std::ptr::null_mut(), std::ptr::null_mut(), &mut bytes)
        };
        if status != ERROR_SUCCESS {
            return None;
        }
        let mut buffer = vec![0u16; (bytes as usize).div_ceil(2) + 1];
        let mut size = (buffer.len() * 2) as u32;
        // SAFETY: `buffer` holds `size` bytes.
        let status = unsafe {
            RegGetValueW(HKEY_CURRENT_USER, key_w.as_ptr(), name_ptr, RRF_RT_REG_SZ, std::ptr::null_mut(), buffer.as_mut_ptr().cast(), &mut size)
        };
        if status != ERROR_SUCCESS {
            return None;
        }
        let end = buffer.iter().position(|unit| *unit == 0).unwrap_or(buffer.len());
        Some(String::from_utf16_lossy(&buffer[..end]))
    }

    fn write(key: &str, name: &str, data: &str) -> Result<(), String> {
        let key_w = wide(key);
        let mut handle: HKEY = std::ptr::null_mut();
        // SAFETY: every pointer is valid for the call; `handle` is closed below.
        let status = unsafe {
            RegCreateKeyExW(HKEY_CURRENT_USER, key_w.as_ptr(), 0, std::ptr::null(), REG_OPTION_NON_VOLATILE, KEY_READ | KEY_WRITE, std::ptr::null(), &mut handle, std::ptr::null_mut())
        };
        if status != ERROR_SUCCESS {
            return Err(format!("create:{status}"));
        }
        let name_w = wide(name);
        let data_w = wide(data);
        // SAFETY: `data_w` is NUL-terminated UTF-16 of the given byte length.
        let status = unsafe {
            RegSetValueExW(
                handle,
                if name.is_empty() { std::ptr::null() } else { name_w.as_ptr() },
                0,
                REG_SZ,
                data_w.as_ptr().cast(),
                (data_w.len() * 2) as u32,
            )
        };
        // SAFETY: `handle` came from RegCreateKeyExW above.
        unsafe { RegCloseKey(handle) };
        if status != ERROR_SUCCESS {
            return Err(format!("set:{status}"));
        }
        Ok(())
    }

    /// Write the registration under `root`; `Ok(false)` when it was already exact.
    pub fn register(root: &str, executable: &Path) -> Result<bool, String> {
        let values = super::registration_values(executable);
        let current = values
            .iter()
            .all(|(sub, name, data)| read(&join(root, sub), name).as_deref() == Some(data.as_str()));
        if current {
            return Ok(false);
        }
        for (sub, name, data) in &values {
            write(&join(root, sub), name, data)?;
        }
        Ok(true)
    }

    /// Remove the key under `root` only when its open command is this
    /// executable's: another install's registration is not this build's to take.
    pub fn unregister_if_ours(root: &str, executable: &Path) -> Result<bool, String> {
        let command = read(&join(root, "shell\\open\\command"), "");
        if !command.is_some_and(|command| command.eq_ignore_ascii_case(&super::open_command(executable))) {
            return Ok(false);
        }
        let key_w = wide(root);
        // SAFETY: a valid NUL-terminated key path under HKCU.
        let status = unsafe { RegDeleteTreeW(HKEY_CURRENT_USER, key_w.as_ptr()) };
        if status != ERROR_SUCCESS {
            return Err(format!("delete:{status}"));
        }
        // RegDeleteTreeW removes the values and sub-keys; the key itself goes too
        // on every supported Windows, but a leftover empty key is harmless.
        Ok(true)
    }

    /// Test cleanup only: remove a whole test root, then its parent if (and
    /// only if) nothing else is under it — `RegDeleteKeyW` refuses a key with
    /// sub-keys, so a concurrent test's root is never taken.
    #[cfg(test)]
    pub fn delete_test_root(root: &str, parent: &str) {
        use windows_sys::Win32::System::Registry::RegDeleteKeyW;
        let root_w = wide(root);
        let parent_w = wide(parent);
        // SAFETY: valid NUL-terminated key paths under HKCU.
        unsafe {
            RegDeleteTreeW(HKEY_CURRENT_USER, root_w.as_ptr());
            RegDeleteKeyW(HKEY_CURRENT_USER, parent_w.as_ptr());
        }
    }
}

#[cfg(not(windows))]
pub(crate) mod platform {
    use std::path::Path;

    // Other platforms register a scheme through their bundle (Info.plist on
    // macOS), which this lane does not change.
    pub fn register(_root: &str, _executable: &Path) -> Result<bool, String> {
        Ok(false)
    }

    pub fn unregister_if_ours(_root: &str, _executable: &Path) -> Result<bool, String> {
        Ok(false)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_link_is_one_quoted_argument() {
        let exe = Path::new("C:\\Users\\Ana Maria\\AppData\\Local\\Codevalanche\\Codevalanche.exe");
        assert_eq!(
            open_command(exe),
            "\"C:\\Users\\Ana Maria\\AppData\\Local\\Codevalanche\\Codevalanche.exe\" \"%1\""
        );
        let values = registration_values(exe);
        assert!(values.contains(&("", "URL Protocol", String::new())));
        assert!(values.contains(&("", "", "URL:Codevalanche".to_owned())));
        assert!(values.iter().any(|(sub, _, data)| *sub == "DefaultIcon" && data.ends_with("\",0")));
    }

    /// Against the real per-user registry, under a throwaway root that is not
    /// the class root, so the machine's real `codevalanche` key is never touched.
    #[cfg(windows)]
    #[test]
    fn register_is_idempotent_and_unregister_takes_only_its_own_key() {
        let test_root = format!("Software\\CodevalancheShellTest\\{}", uuid::Uuid::new_v4().simple());
        let root = format!("{test_root}\\codevalanche");
        let ours = Path::new("C:\\Program Files\\Codevalanche\\Codevalanche.exe");
        let theirs = Path::new("D:\\Other\\Codevalanche.exe");
        assert_eq!(platform::register(&root, ours), Ok(true));
        assert_eq!(platform::register(&root, ours), Ok(false), "a second start writes nothing");
        assert_eq!(
            platform::read(&format!("{root}\\shell\\open\\command"), "").as_deref(),
            Some(open_command(ours).as_str())
        );
        assert_eq!(platform::unregister_if_ours(&root, theirs), Ok(false), "not this build's key");
        assert!(platform::read(&format!("{root}\\shell\\open\\command"), "").is_some());
        assert_eq!(platform::unregister_if_ours(&root, ours), Ok(true));
        assert_eq!(platform::read(&format!("{root}\\shell\\open\\command"), ""), None);
        assert_eq!(platform::unregister_if_ours(&root, ours), Ok(false), "already gone");
        platform::delete_test_root(&test_root, "Software\\CodevalancheShellTest");
    }
}
