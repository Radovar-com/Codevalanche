//! `devices.json`: load and save, as `loadDeviceRegistry` / `saveDeviceRegistry`
//! in `desktop/bridge/server.mjs`.
use std::path::Path;

use serde_json::Value;

use super::durable::write_file_atomic_durable;
use super::record::{DeviceRecord, Registry};
use super::text::parse_js_json;

/// Parse registry bytes. Missing, corrupt or wrongly shaped ⇒ no devices
/// (fail closed: the worst case is "pair again", never "trust an unknown
/// device"); a single malformed record is skipped, the rest survive.
pub fn parse_device_registry(bytes: &[u8]) -> Registry {
    let Some(parsed) = parse_js_json(bytes) else {
        return Registry::default();
    };
    let Some(devices) = parsed.as_object().and_then(|object| object.get("devices")).and_then(Value::as_array) else {
        return Registry::default();
    };
    Registry { devices: devices.iter().filter_map(DeviceRecord::from_json).collect() }
}

/// Load the registry. Loading is a READ: a skipped record is never written
/// back, so whatever put it there can still be inspected.
pub fn load_device_registry(path: &Path) -> Registry {
    match std::fs::read(path) {
        Ok(bytes) => parse_device_registry(&bytes),
        Err(_) => Registry::default(),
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
