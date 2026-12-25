//! The owner's relay config file `<profile>/mobile-bridge/companion-relay-owner.json`
//! (beside the device registry). Port of `readCompanionRelayOwnerConfig` and
//! `ensureCompanionRelayOwnerConfig` of `companionRelayOwner.mjs`.
//!
//! First start provisions a private derived room once: 32 fresh random bytes
//! as host token, room id derived from it. An existing file (including an
//! owner's `{"enabled":false}` or a legacy room) is never rewritten. The host
//! token is never logged: `OwnerRelayConfig`'s Debug redacts it.

use super::crypto::{b64, is_id};
use super::stores::derive_companion_relay_room_id;
use crate::registry::durable::write_file_atomic_durable;
use rand::RngCore;
use serde_json::Value;
use std::fs;
use std::io::{ErrorKind, Read};
use std::path::{Path, PathBuf};

pub const COMPANION_RELAY_OWNER_CONFIG_FILE: &str = "companion-relay-owner.json";
/// Compiled in, never renderer/HTTP/env input.
pub const COMPANION_RELAY_PUBLIC_ORIGIN: &str = "wss://codevalanche-companion-relay.codevalanche.workers.dev";
pub const COMPANION_RELAY_EPOCHS_FILE: &str = "companion-relay-epochs.sqlite";
pub const COMPANION_RELAY_COUNTERS_FILE: &str = "companion-relay-counters.sqlite";

#[derive(Clone, PartialEq, Eq)]
pub struct OwnerRelayConfig {
    pub url: String,
    pub room_id: String,
    pub host_token: String,
}

impl std::fmt::Debug for OwnerRelayConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("OwnerRelayConfig").field("url", &self.url).field("room_id", &self.room_id).field("host_token", &"<redacted>").finish()
    }
}

pub const OWNER_CONFIG_INVALID: &str = "companion_relay_owner_config_invalid";

pub fn owner_config_path(registry_path: &Path) -> PathBuf {
    registry_path.parent().unwrap_or(Path::new(".")).join(COMPANION_RELAY_OWNER_CONFIG_FILE)
}

fn host_token_ok(value: &str) -> bool {
    value.len() == 43 && value.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// `wss:` URL whose canonical spelling is exactly `value` and whose path is
/// `/v1/companion-relay/<roomId>`.
pub fn relay_url_ok(value: &str, room_id: &str, canonical: bool) -> bool {
    let Ok(url) = url::Url::parse(value) else { return false };
    url.scheme() == "wss"
        && url.username().is_empty()
        && url.password().is_none()
        && url.query().is_none()
        && url.fragment().is_none()
        && !value.contains('#')
        && url.path() == format!("/v1/companion-relay/{room_id}")
        && (!canonical || (value.len() <= 2048 && url.as_str() == value))
}

#[cfg(windows)]
fn hard_links(file: &fs::File) -> std::io::Result<u32> {
    use std::os::windows::io::AsRawHandle;
    #[repr(C)]
    #[allow(non_snake_case)]
    struct ByHandleFileInformation {
        dwFileAttributes: u32,
        ftCreationTime: [u32; 2],
        ftLastAccessTime: [u32; 2],
        ftLastWriteTime: [u32; 2],
        dwVolumeSerialNumber: u32,
        nFileSizeHigh: u32,
        nFileSizeLow: u32,
        nNumberOfLinks: u32,
        nFileIndexHigh: u32,
        nFileIndexLow: u32,
    }
    #[link(name = "kernel32")]
    extern "system" {
        fn GetFileInformationByHandle(handle: *mut std::ffi::c_void, info: *mut ByHandleFileInformation) -> i32;
    }
    let mut info = std::mem::MaybeUninit::<ByHandleFileInformation>::zeroed();
    // SAFETY: a valid open handle and a correctly laid-out output struct.
    let ok = unsafe { GetFileInformationByHandle(file.as_raw_handle() as *mut _, info.as_mut_ptr()) };
    if ok == 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(unsafe { info.assume_init() }.nNumberOfLinks)
}

#[cfg(unix)]
fn hard_links(file: &fs::File) -> std::io::Result<u32> {
    use std::os::unix::fs::MetadataExt;
    Ok(file.metadata()?.nlink() as u32)
}

/// `Ok(None)`: absent or `{"enabled":false}` or `enabled:false`. Refuses links,
/// aliases (hard links), oversized files, extra fields and non-canonical URLs.
pub fn read_companion_relay_owner_config(registry_path: &Path) -> Result<Option<OwnerRelayConfig>, &'static str> {
    let file = owner_config_path(registry_path);
    let before = match fs::symlink_metadata(&file) {
        Ok(m) => m,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(OWNER_CONFIG_INVALID),
    };
    if !before.is_file() || before.file_type().is_symlink() || before.len() > 8192 {
        return Err(OWNER_CONFIG_INVALID);
    }
    let handle = fs::File::open(&file).map_err(|_| OWNER_CONFIG_INVALID)?;
    if hard_links(&handle).map_err(|_| OWNER_CONFIG_INVALID)? != 1 {
        return Err(OWNER_CONFIG_INVALID);
    }
    let mut text = String::new();
    (&handle).take(8193).read_to_string(&mut text).map_err(|_| OWNER_CONFIG_INVALID)?;
    let after = fs::symlink_metadata(&file).map_err(|_| OWNER_CONFIG_INVALID)?;
    if !after.is_file() || after.file_type().is_symlink() || hard_links(&handle).map_err(|_| OWNER_CONFIG_INVALID)? != 1 {
        return Err(OWNER_CONFIG_INVALID);
    }
    let value: Value = serde_json::from_str(&text).map_err(|_| OWNER_CONFIG_INVALID)?;
    let Value::Object(fields) = &value else { return Err(OWNER_CONFIG_INVALID) };
    if fields.len() == 1 && fields.get("enabled") == Some(&Value::Bool(false)) {
        return Ok(None);
    }
    let mut keys: Vec<&str> = fields.keys().map(String::as_str).collect();
    keys.sort_unstable();
    if keys != ["enabled", "hostToken", "roomId", "url"] {
        return Err(OWNER_CONFIG_INVALID);
    }
    let (Some(enabled), Some(room_id), Some(host_token), Some(url)) = (
        fields["enabled"].as_bool(),
        fields["roomId"].as_str(),
        fields["hostToken"].as_str(),
        fields["url"].as_str(),
    ) else {
        return Err(OWNER_CONFIG_INVALID);
    };
    if !is_id(room_id) || !host_token_ok(host_token) || !relay_url_ok(url, room_id, true) {
        return Err(OWNER_CONFIG_INVALID);
    }
    Ok(enabled.then(|| OwnerRelayConfig { url: url.into(), room_id: room_id.into(), host_token: host_token.into() }))
}

/// Provision the owner file once. Returns whether a file was created. A bad
/// origin returns `Ok(false)`; an existing file is never touched.
pub fn ensure_companion_relay_owner_config(registry_path: &Path, origin: &str) -> Result<bool, &'static str> {
    ensure_with_random(registry_path, origin, |bytes| rand::rngs::OsRng.fill_bytes(bytes))
}

pub fn ensure_with_random(registry_path: &Path, origin: &str, random: impl FnOnce(&mut [u8; 32])) -> Result<bool, &'static str> {
    if origin.is_empty() {
        return Ok(false);
    }
    let Ok(base) = url::Url::parse(origin) else { return Ok(false) };
    if base.scheme() != "wss" || !base.username().is_empty() || base.password().is_some() || base.path() != "/" || base.query().is_some() || base.fragment().is_some() {
        return Ok(false);
    }
    let file = owner_config_path(registry_path);
    if fs::symlink_metadata(&file).is_ok() && !was_cut_short(&file) {
        return Ok(false);
    }
    let mut bytes = [0u8; 32];
    random(&mut bytes);
    let host_token = b64(&bytes);
    if !host_token_ok(&host_token) {
        return Err(OWNER_CONFIG_INVALID);
    }
    let room_id = derive_companion_relay_room_id(&host_token).map_err(|_| OWNER_CONFIG_INVALID)?;
    let origin = base.origin().ascii_serialization();
    let url = format!("{origin}/v1/companion-relay/{room_id}");
    // Same key order as the Node writer.
    let text = format!(
        "{{\"enabled\":true,\"url\":{},\"roomId\":{},\"hostToken\":{}}}",
        serde_json::to_string(&url).unwrap(),
        serde_json::to_string(&room_id).unwrap(),
        serde_json::to_string(&host_token).unwrap()
    );
    if let Some(parent) = file.parent() {
        fs::create_dir_all(parent).map_err(|_| "companion_relay_owner_provision_unavailable")?;
    }
    // Whole or not at all: a file cut short would keep the relay off for good.
    write_file_atomic_durable(&file, text.as_bytes()).map_err(|_| "companion_relay_owner_provision_unavailable")?;
    Ok(true)
}

/// A first write that never got its bytes: empty, or only the zeros a power
/// cut leaves. No owner's choice is in it. Anything else is kept.
fn was_cut_short(file: &Path) -> bool {
    let small = fs::symlink_metadata(file).is_ok_and(|meta| meta.is_file() && meta.len() <= 8192);
    small && fs::read(file).is_ok_and(|bytes| bytes.iter().all(|byte| *byte == 0))
}
