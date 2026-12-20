//! The device methods the desktop shell calls (`listDevices`, `revokeDevice`,
//! `renameDevice`, `revokeAllDevices` in `desktop/bridge/host.mjs`, rename and
//! revoke-all from opus/dispozitive-17d), answering the exact JSON the shell's
//! validators (`desktop/src-tauri/src/commands/mobile_bridge.rs`) accept.
//! `devices` is `None` while the bridge is not ready.
use serde_json::{json, Value};

use super::hooks::PushTokenRevoker;
use super::live::{BridgeDevices, RenameOutcome, RevokeOutcome};
use super::record::is_device_id;

fn not_ready() -> Value {
    json!({ "ok": false, "error": "bridge_not_ready" })
}

/// `{ok:true, devices:[...]}`.
pub fn host_list_devices(devices: Option<&BridgeDevices>) -> Value {
    match devices {
        None => not_ready(),
        Some(devices) => json!({ "ok": true, "devices": devices.list_devices() }),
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
            json!({ "ok": true, "deviceCount": device_count, "pushTokenRemoved": push_token_removed })
        }
        Ok(RevokeOutcome::NotFound) => {
            let device_count = devices.device_count();
            let push_token_removed = revoke_push_token(push, device_id);
            json!({ "ok": true, "deviceCount": device_count, "accessAlreadyRevoked": true, "pushTokenRemoved": push_token_removed })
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
        Ok(RenameOutcome::Renamed { name }) => json!({ "ok": true, "name": name }),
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
            json!({
                "ok": true,
                "deviceCount": outcome.device_count,
                "revokedCount": outcome.revoked_device_ids.len(),
                "pushTokensRemoved": removed,
            })
        }
    }
}
