//! `devices.json`: load and save, as `loadDeviceRegistry` / `saveDeviceRegistry`
//! in `desktop/bridge/server.mjs`.
use std::path::Path;

use serde_json::Value;

use super::durable::{is_missing_fs_error, write_file_atomic_durable};
use super::record::{DeviceRecord, Registry};
use super::text::parse_js_json;

/// Parse registry bytes. Missing, corrupt or wrongly shaped ⇒ no devices
/// (fail closed: the worst case is "pair again", never "trust an unknown
/// device"); a single malformed record is skipped, the rest survive.
pub fn parse_device_registry(bytes: &[u8]) -> Registry {
    parse_whole_registry(bytes).unwrap_or_default()
}

/// None when the file as a whole is not a registry.
fn parse_whole_registry(bytes: &[u8]) -> Option<Registry> {
    let parsed = parse_js_json(bytes)?;
    let devices = parsed.as_object()?.get("devices").and_then(Value::as_array)?;
    Some(Registry { devices: devices.iter().filter_map(DeviceRecord::from_json).collect() })
}

/// What `devices.json` holds.
pub(crate) enum RegistryFile {
    Absent,
    /// It was read, and it is not a registry.
    Damaged,
    Read(Registry),
}

/// Read the registry. Loading is a READ: a skipped record is never written
/// back, so whatever put it there can still be inspected. A failed read is an
/// error, never "no devices": an empty list in its place would be saved over
/// the paired devices.
pub(crate) fn read_device_registry(path: &Path) -> std::io::Result<RegistryFile> {
    match std::fs::read(path) {
        Ok(bytes) => Ok(parse_whole_registry(&bytes).map_or(RegistryFile::Damaged, RegistryFile::Read)),
        Err(error) if is_missing_fs_error(&error) => Ok(RegistryFile::Absent),
        Err(error) => Err(error),
    }
}

/// The devices of a registry nobody is about to save.
pub fn load_device_registry(path: &Path) -> Registry {
    match read_device_registry(path) {
        Ok(RegistryFile::Read(registry)) => registry,
        _ => Registry::default(),
    }
}

/// Move a damaged registry out of the way of the first save.
pub(crate) fn keep_damaged_registry(path: &Path, now_ms: i64) -> std::io::Result<()> {
    let mut name = path.as_os_str().to_owned();
    name.push(format!(".damaged-{now_ms}"));
    match codevalanche_fs_atomic::atomic::move_entry(path, name.as_ref()) {
        Err(error) if !is_missing_fs_error(&error) => Err(error),
        _ => Ok(()),
    }
}

/// `JSON.stringify(registry, null, 2)`.
pub fn registry_to_json(registry: &Registry) -> String {
    serde_json::to_string_pretty(registry).expect("a registry always serializes")
}

/// Persist the registry atomically and durably, owner-only where the
/// platform has modes (Node's `{ mode: 0o600 }`).
pub fn save_device_registry(path: &Path, registry: &Registry) -> std::io::Result<()> {
    write_file_atomic_durable(path, registry_to_json(registry).as_bytes())
}
