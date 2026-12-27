//! The device methods the desktop shell calls (`listDevices`, `revokeDevice`,
//! `renameDevice`, `revokeAllDevices` in `desktop/bridge/host.mjs`, rename and
//! revoke-all from opus/dispozitive-17d), answering the exact JSON the shell's
//! validators (`desktop/src-tauri/src/commands/mobile_bridge.rs`) accept.
//! `devices` is `None` while the bridge is not ready.
use serde::Serialize;
use serde_json::{json, Value};

use super::hooks::PushTokenRevoker;
use super::live::{BridgeDevices, RenameOutcome, RevokeOutcome};
use super::record::{is_device_id, PublicDevice};

#[derive(Serialize)]
pub struct DeviceApproved {
    pub ok: bool,
}

#[derive(Serialize)]
pub struct DeviceRenamed {
    pub ok: bool,
    pub name: String,
}

#[derive(Serialize)]
pub struct DevicesListed<Row = PublicDevice> {
    pub ok: bool,
    pub devices: Vec<Row>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceRemoved<Count = usize> {
    pub ok: bool,
    pub device_count: Count,
    pub push_token_removed: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceAlreadyRemoved<Count = usize> {
    pub ok: bool,
    pub device_count: Count,
    pub access_already_revoked: bool,
    pub push_token_removed: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DevicesRemoved {
    pub ok: bool,
    pub device_count: usize,
    pub revoked_count: usize,
    pub push_tokens_removed: usize,
}

fn not_ready() -> Value {
    json!({ "ok": false, "error": "bridge_not_ready" })
}

/// `{ok:true, devices:[...]}`.
pub fn host_list_devices(devices: Option<&BridgeDevices>) -> Value {
    match devices {
        None => not_ready(),
        Some(devices) => json!(DevicesListed { ok: true, devices: devices.list_devices() }),
    }
}

fn revoke_push_token(push: Option<&dyn PushTokenRevoker>, device_id: &str) -> bool {
    push.is_some_and(|push| push.revoke(device_id).unwrap_or(false))
}

/// Revoke one device and drop its push token. A device already gone answers
/// `accessAlreadyRevoked` (the token is still dropped).
pub fn host_revoke_device(devices: Option<&BridgeDevices>, device_id: &Value, push: Option<&dyn PushTokenRevoker>) -> Value {
    let Some(devices) = devices else { return not_ready() };
    let Some(device_id) = device_id.as_str().filter(|id| !id.is_empty()) else {
        return json!({ "ok": false, "error": "device_id_invalid" });
    };
    match devices.revoke_device(device_id) {
        Err(_) => json!({ "ok": false, "error": "device_registry_revoke_failed" }),
        Ok(RevokeOutcome::Revoked { device_count }) => {
            let push_token_removed = revoke_push_token(push, device_id);
            json!(DeviceRemoved { ok: true, device_count, push_token_removed })
        }
        Ok(RevokeOutcome::NotFound) => {
            let device_count = devices.device_count();
            let push_token_removed = revoke_push_token(push, device_id);
            json!(DeviceAlreadyRemoved { ok: true, device_count, access_already_revoked: true, push_token_removed })
        }
    }
}

/// The owner's name for a paired device. Works with the transport off.
pub fn host_rename_device(devices: Option<&BridgeDevices>, device_id: &Value, name: &Value) -> Value {
    let Some(devices) = devices else { return not_ready() };
    let Some(device_id) = device_id.as_str().filter(|id| is_device_id(id)) else {
        return json!({ "ok": false, "error": "device_id_invalid" });
    };
    match devices.rename_device(device_id, name) {
        Ok(RenameOutcome::Renamed { name }) => json!(DeviceRenamed { ok: true, name }),
        Ok(RenameOutcome::NameInvalid) => json!({ "ok": false, "error": "device_name_invalid" }),
        Ok(RenameOutcome::NotFound) => json!({ "ok": false, "error": "device_not_found" }),
        Err(_) => json!({ "ok": false, "error": "device_registry_rename_failed" }),
    }
}

/// "Revoke all others": counts only, never the ids. Push cleanup that fails
/// does not undo the revocation; it is reported as a count.
pub fn host_revoke_all_devices(devices: Option<&BridgeDevices>, push: Option<&dyn PushTokenRevoker>) -> Value {
    let Some(devices) = devices else { return not_ready() };
    match devices.revoke_all_devices() {
        Err(_) => json!({ "ok": false, "error": "device_registry_revoke_failed" }),
        Ok(outcome) => {
            let removed = outcome.revoked_device_ids.iter().filter(|id| revoke_push_token(push, id)).count();
            json!(DevicesRemoved {
                ok: true,
                device_count: outcome.device_count,
                revoked_count: outcome.revoked_device_ids.len(),
                push_tokens_removed: removed,
            })
        }
    }
}
