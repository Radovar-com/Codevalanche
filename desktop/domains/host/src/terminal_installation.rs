//! Receipted native terminal installation and the raw Windows user PATH.
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    fs,
    io::Write,
    path::{Path, PathBuf},
    sync::Arc,
};

pub trait UserPath: Send + Sync {
    fn read(&self) -> Result<String, String>;
    fn compare_exchange(&self, expected: &str, next: &str) -> Result<(), String>;
}
fn normalized(value: &str) -> String {
    value
        .trim()
        .trim_matches('"')
        .trim_end_matches(['\\', '/'])
        .to_lowercase()
}
pub fn edit_user_path(current: &str, entry: &str, add: bool) -> String {
    let exists = current
        .split(';')
        .any(|value| normalized(value) == normalized(entry));
    if add {
        if exists {
            current.into()
        } else if current.is_empty() {
            entry.into()
        } else {
            format!("{current};{entry}")
        }
    } else {
        current
            .split(';')
            .filter(|value| normalized(value) != normalized(entry))
            .collect::<Vec<_>>()
            .join(";")
    }
}
fn digest(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}
fn ordinary(path: &Path, directory: bool) -> bool {
    fs::symlink_metadata(path).is_ok_and(|metadata| {
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            if metadata.file_attributes() & 0x400 != 0 {
                return false;
            }
        }
        !metadata.file_type().is_symlink()
            && if directory {
                metadata.is_dir()
            } else {
                metadata.is_file()
            }
    })
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Manifest {
    version: u8,
    path_owned: bool,
    files: BTreeMap<String, String>,
}

pub struct TerminalInstallation {
    profile: PathBuf,
    executable: PathBuf,
    path: Arc<dyn UserPath>,
}
impl TerminalInstallation {
    pub fn profile(&self) -> &Path {
        &self.profile
    }
    pub fn new(
        profile: PathBuf,
        executable: PathBuf,
        path: Arc<dyn UserPath>,
    ) -> Result<Self, String> {
        if !profile.is_absolute() || !executable.is_absolute() {
            return Err("terminal_launcher_path_invalid".into());
        }
        Ok(Self {
            profile,
            executable,
            path,
        })
    }
    fn directory(&self) -> PathBuf {
        self.profile.join("terminal-bin")
    }
    fn manifest(&self) -> Result<Manifest, String> {
        let directory = self.directory();
        if !ordinary(&directory, true) {
            return Err("terminal_installation_invalid".into());
        }
        let manifest: Manifest = serde_json::from_slice(
            &fs::read(directory.join("installation.json"))
                .map_err(|_| "terminal_installation_invalid")?,
        )
        .map_err(|_| "terminal_installation_invalid")?;
        let expected: &[&str] = match manifest.version {
            1 => &["codevalanche.cmd", "codevalanche.mjs", "messages.json"],
            2 => &["codevalanche-terminal.exe", "codevalanche.cmd"],
            _ => return Err("terminal_installation_invalid".into()),
        };
        if manifest.files.len() != expected.len()
            || expected
                .iter()
                .any(|name| !manifest.files.contains_key(*name))
        {
            return Err("terminal_installation_invalid".into());
        }
        for (name, hash) in &manifest.files {
            let path = directory.join(name);
            if !ordinary(&path, false)
                || fs::read(path)
                    .map(|bytes| digest(&bytes) != *hash)
                    .unwrap_or(true)
            {
                return Err("terminal_installation_changed".into());
            }
        }
        Ok(manifest)
    }
    pub fn state(&self) -> (bool, bool) {
        if self.manifest().is_ok() {
            (true, true)
        } else {
            (false, fs::symlink_metadata(self.directory()).is_err())
        }
    }
    pub fn install(&self) -> Result<(), String> {
        let directory = self.directory();
        fs::create_dir(&directory).map_err(|_| "terminal_installation_invalid")?;
        let mut created: BTreeMap<String, Vec<u8>> = BTreeMap::new();
        let mut path_change: Option<(String, String)> = None;
        let result = (|| {
            crate::private_acl::secure_private_path(&directory, true)
                .map_err(|_| "terminal_installation_invalid")?;
            let current = self.path.read()?;
            let next = edit_user_path(&current, &directory.to_string_lossy(), true);
            path_change = Some((current.clone(), next.clone()));
            let executable = directory.join("codevalanche-terminal.exe");
            let quoted = |path: &Path| -> Result<String, String> {
                let value = path.to_string_lossy();
                if value.contains(['\r', '\n', '\0', '"']) {
                    Err("terminal_launcher_path_invalid".into())
                } else {
                    Ok(format!("\"{}\"", value.replace('%', "%%")))
                }
            };
            let launcher=format!("@echo off\r\nsetlocal DisableDelayedExpansion\r\nfor /f \"tokens=2 delims=:\" %%G in ('chcp') do set \"CODEVALANCHE_TERMINAL_CP=%%G\"\r\nchcp 65001 >nul\r\n{} --profile {} %*\r\nset \"CODEVALANCHE_TERMINAL_EXIT=%errorlevel%\"\r\nchcp %CODEVALANCHE_TERMINAL_CP% >nul\r\nexit /b %CODEVALANCHE_TERMINAL_EXIT%\r\n",quoted(&executable)?,quoted(&self.profile)?);
            let files = [
                (
                    "codevalanche-terminal.exe",
                    fs::read(&self.executable).map_err(|_| "terminal_console_unavailable")?,
                ),
                ("codevalanche.cmd", launcher.into_bytes()),
            ];
            for (name, bytes) in files {
                let path = directory.join(name);
                let mut file = codevalanche_fs_journal::atomic::create_new_handle(&path)
                    .map_err(|_| "terminal_installation_invalid")?;
                crate::private_acl::secure_private_path(&path, false)
                    .map_err(|_| "terminal_installation_invalid")?;
                file.write_all(&bytes)
                    .and_then(|_| file.sync_all())
                    .map_err(|_| "terminal_installation_invalid")?;
                created.insert(name.into(), bytes);
            }
            let manifest = Manifest {
                version: 2,
                path_owned: current != next,
                files: created
                    .iter()
                    .map(|(name, bytes)| (name.clone(), digest(bytes)))
                    .collect(),
            };
            let bytes =
                serde_json::to_vec(&manifest).map_err(|_| "terminal_installation_invalid")?;
            let path = directory.join("installation.json");
            let mut file = codevalanche_fs_journal::atomic::create_new_handle(&path)
                .map_err(|_| "terminal_installation_invalid")?;
            crate::private_acl::secure_private_path(&path, false)
                .map_err(|_| "terminal_installation_invalid")?;
            file.write_all(&bytes)
                .and_then(|_| file.sync_all())
                .map_err(|_| "terminal_installation_invalid")?;
            created.insert("installation.json".into(), bytes);
            if current != next {
                self.path.compare_exchange(&current, &next)?;
            }
            Ok(())
        })();
        if result.is_err() {
            if let Some((before, after)) = path_change.filter(|(before, after)| before != after) {
                if self.path.read().ok().as_deref() == Some(&after) {
                    let _ = self.path.compare_exchange(&after, &before);
                }
                if self.path.read().ok().as_deref() != Some(&before) {
                    return result;
                }
            }
            for (name, bytes) in created {
                let target = directory.join(name);
                if ordinary(&target, false)
                    && fs::read(&target).is_ok_and(|current| current == bytes)
                {
                    let _ = fs::remove_file(target);
                }
            }
            let _ = fs::remove_dir(directory);
        }
        result
    }
    pub fn remove(&self) -> Result<(), String> {
        let manifest = self.manifest()?;
        let directory = self.directory();
        let entries = fs::read_dir(&directory).map_err(|_| "terminal_installation_changed")?;
        for entry in entries {
            let name = entry
                .map_err(|_| "terminal_installation_changed")?
                .file_name()
                .to_string_lossy()
                .into_owned();
            if name != "installation.json" && !manifest.files.contains_key(&name) {
                return Err("terminal_installation_changed".into());
            }
        }
        if manifest.path_owned {
            let current = self.path.read()?;
            let next = edit_user_path(&current, &directory.to_string_lossy(), false);
            if current != next {
                self.path.compare_exchange(&current, &next)?;
            }
        }
        self.manifest()?;
        for name in manifest.files.keys() {
            fs::remove_file(directory.join(name)).map_err(|_| "terminal_installation_changed")?;
        }
        fs::remove_file(directory.join("installation.json"))
            .map_err(|_| "terminal_installation_changed")?;
        fs::remove_dir(directory).map_err(|_| "terminal_installation_changed")?;
        match fs::remove_file(self.profile.join("terminal-list.json")) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(_) => Err("terminal_installation_changed".into()),
        }
    }
}

/// The shell's PATH adapter uses the registry directly and preserves REG_SZ
/// versus REG_EXPAND_SZ. No shell command interprets a path or its expansions.
#[cfg(windows)]
pub struct WindowsUserPath;
#[cfg(windows)]
impl WindowsUserPath {
    fn read_raw() -> Result<(String, u32), String> {
        use windows_sys::Win32::System::Registry::*;
        let subkey: Vec<_> = "Environment\0".encode_utf16().collect();
        let name: Vec<_> = "Path\0".encode_utf16().collect();
        let mut kind = 0;
        let mut length = 0;
        let flags = RRF_RT_REG_SZ | RRF_RT_REG_EXPAND_SZ | RRF_NOEXPAND;
        let status = unsafe {
            RegGetValueW(
                HKEY_CURRENT_USER,
                subkey.as_ptr(),
                name.as_ptr(),
                flags,
                &mut kind,
                std::ptr::null_mut(),
                &mut length,
            )
        };
        if status == 2 {
            return Ok((String::new(), REG_EXPAND_SZ));
        }
        if status != 0 || length > 1024 * 1024 {
            return Err("terminal_path_unavailable".into());
        }
        let mut bytes = vec![0u16; (length as usize).div_ceil(2)];
        let status = unsafe {
            RegGetValueW(
                HKEY_CURRENT_USER,
                subkey.as_ptr(),
                name.as_ptr(),
                flags,
                &mut kind,
                bytes.as_mut_ptr().cast(),
                &mut length,
            )
        };
        if status != 0 {
            return Err("terminal_path_unavailable".into());
        }
        while bytes.last() == Some(&0) {
            bytes.pop();
        }
        Ok((String::from_utf16_lossy(&bytes), kind))
    }
}
#[cfg(windows)]
impl UserPath for WindowsUserPath {
    fn read(&self) -> Result<String, String> {
        Self::read_raw().map(|(text, _)| text)
    }
    fn compare_exchange(&self, expected: &str, next: &str) -> Result<(), String> {
        use windows_sys::Win32::{System::Registry::*, UI::WindowsAndMessaging::*};
        let (current, kind) = Self::read_raw()?;
        if current != expected {
            return Err("terminal_path_changed".into());
        }
        let subkey: Vec<_> = "Environment\0".encode_utf16().collect();
        let name: Vec<_> = "Path\0".encode_utf16().collect();
        let value: Vec<_> = next.encode_utf16().chain(Some(0)).collect();
        if unsafe {
            RegSetKeyValueW(
                HKEY_CURRENT_USER,
                subkey.as_ptr(),
                name.as_ptr(),
                kind,
                value.as_ptr().cast(),
                (value.len() * 2) as u32,
            )
        } != 0
        {
            return Err("terminal_path_unavailable".into());
        }
        let mut result = 0;
        unsafe {
            SendMessageTimeoutW(
                HWND_BROADCAST,
                WM_SETTINGCHANGE,
                0,
                subkey.as_ptr() as isize,
                SMTO_ABORTIFHUNG,
                2000,
                &mut result,
            );
        }
        Ok(())
    }
}
