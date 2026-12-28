//! Tauri command adapters for the ten mobile-bridge methods.
//!
//! Contract: `lib/desktop/host-contract/codevalancheDesktopHostMobileBridgeSchemas.ts`.
//! Authority: `commands/authorities/mobile_bridge.rs`, which owns the custody
//! decisions and supervises the bridge runtime under `desktop/bridge/`.
//! `RUNTIME_AVAILABLE` keeps the renderer's capability declaration on the same
//! side of that boundary as the registration. This adapter never touches the
//! device registry or the audit chain — it only decides whether a request is
//! well-formed enough to reach them.
//!
//! Two properties are enforced on the way out because they are the ones a user
//! acts on: a device record must never carry its secret, and a partial
//! revocation must keep saying that access was removed even though push cleanup
//! failed. Collapsing the second into a plain failure would tell an owner their
//! phone still has access when it does not.
//!
//! A paired phone may use every companion route, like the Claude and ChatGPT
//! phone apps (owner, 11 Oct 2026): there is no writes switch and no per-device
//! rights to set. Unpairing is how a phone is stopped.

use crate::feature_flags::BridgeMode;
use serde_json::Value;

use super::validation::{exact_object, integer_in, Checked, Refusal};

mod audit;
mod results;
pub(crate) mod status;

use results::{
    has_exact_keys, is_device_id, is_device_rename, validate_approve_result, validate_device_list_result,
    validate_pairing_result, validate_rename_result, validate_revocation_result,
    validate_revoke_all_result,
};

pub const PATHS: &[&str] = &[
    "mobileBridge.approveDevice",
    "mobileBridge.disable",
    "mobileBridge.enable",
    "mobileBridge.getState",
    "mobileBridge.listDevices",
    "mobileBridge.openPairing",
    "mobileBridge.readAudit",
    "mobileBridge.renameDevice",
    "mobileBridge.revokeAllDevices",
    "mobileBridge.revokeDevice",
];

/// Whether this Tauri build owns a complete mobile-bridge runtime.
///
/// True since the shell gained one. The bar it had to clear was the existing iOS
/// wire protocol with TLS/SPKI pinning, per-device authentication, durable
/// revocation and the tamper-evident audit chain — and it clears it by OWNING
/// the runtime rather than pointing the renderer at the standalone CLI: the
/// shell mints the certificate, chooses the bind address, and kills the host on
/// exit. See `authorities::mobile_bridge`.
///
/// This constant and the `authorities.register(HostGroup::MobileBridge, …)` call
/// are read verbatim by `scripts/release/production-readiness.mjs`; they are one
/// fact and must not be flipped independently.
pub const RUNTIME_AVAILABLE: bool = true;

const DEVICE_ID_INVALID: &str = "device_id_invalid";
const DEVICE_NAME_INVALID: &str = "device_name_invalid";
const AUDIT_LIMIT_INVALID: &str = "audit_limit_invalid";
const REQUEST_INVALID: &str = "mobile_bridge_request_invalid";
const RESULT_INVALID: &str = "mobile_bridge_result_invalid";
const AUDIT_PAGE_FIELD: &str = "limit";
const MIN_AUDIT_ENTRIES: i64 = 1;
const MAX_AUDIT_ENTRIES: i64 = codevalanche_phone_bridge::audit::BRIDGE_AUDIT_READ_LIMIT as i64;
pub trait MobileBridgeAuthority {
    fn invoke(&self, path: &str, request: &Value) -> Value;
}

pub fn validate_request(path: &str, request: &Value) -> Checked<()> {
    match path {
        "mobileBridge.getState" if status::local_pc_request(request) => Ok(()),
        "mobileBridge.getState"
        | "mobileBridge.listDevices"
        | "mobileBridge.openPairing"
        // ENABLE AND DISABLE TAKE NOTHING. The decision is the call itself, so
        // there is no flag a caller could send that would make an enable mean
        // something else — and no shape a request can take that turns a status
        // poll into one.
        | "mobileBridge.enable"
        | "mobileBridge.disable"
        // "Revoke all others" names nothing: every device other than this PC.
        | "mobileBridge.revokeAllDevices" => super::validation::empty_request(request, REQUEST_INVALID),
        "mobileBridge.renameDevice" => {
            let object = exact_object(request, &["deviceId", "name"], &[], DEVICE_NAME_INVALID)?;
            if !object
                .get("deviceId")
                .and_then(Value::as_str)
                .is_some_and(is_device_id)
            {
                return Err(Refusal(DEVICE_ID_INVALID));
            }
            match object.get("name").and_then(Value::as_str) {
                Some(name) if is_device_rename(name) => Ok(()),
                _ => Err(Refusal(DEVICE_NAME_INVALID)),
            }
        }
        "mobileBridge.revokeDevice" | "mobileBridge.approveDevice" => {
            let object = exact_object(request, &["deviceId"], &[], DEVICE_ID_INVALID)?;
            match object.get("deviceId").and_then(Value::as_str) {
                Some(device_id) if is_device_id(device_id) => Ok(()),
                // The Electron handler turns a non-string into an empty string
                // and looks THAT up. Here it never reaches the registry.
                _ => Err(Refusal(DEVICE_ID_INVALID)),
            }
        }
        "mobileBridge.readAudit" => {
            let object = exact_object(request, &[AUDIT_PAGE_FIELD], &[], AUDIT_LIMIT_INVALID)?;
            integer_in(object, AUDIT_PAGE_FIELD, MIN_AUDIT_ENTRIES, MAX_AUDIT_ENTRIES, AUDIT_LIMIT_INVALID)?;
            Ok(())
        }
        _ => Err(Refusal(REQUEST_INVALID)),
    }
}

/// The phone companion preview flag's refusal (`crate::feature_flags`): the
/// same closed two-key envelope on every method.
fn is_feature_disabled_result(object: &serde_json::Map<String, Value>) -> bool {
    object.get("ok") == Some(&Value::Bool(false))
        && object.get("error")
            == Some(&Value::String(crate::feature_flags::FEATURE_DISABLED_ERROR.to_owned()))
        && has_exact_keys(object, &["ok", "error"], &[])
}

pub fn validate_response(path: &str, response: &Value) -> Checked<()> {
    validate_result(path, response, BridgeMode::Phone)
}

fn validate_result(path: &str, response: &Value, mode: BridgeMode) -> Checked<()> {
    let Some(object) = response.as_object() else {
        return Err(Refusal(RESULT_INVALID));
    };
    if is_feature_disabled_result(object) {
        return Ok(());
    }
    // Pairing and approval are host decisions. A remotePcs client response
    // cannot satisfy these contracts or decide admission to this host.
    let valid = match path {
        "mobileBridge.getState" => status::validate_state_result(object, mode == BridgeMode::Pcs),
        "mobileBridge.enable" => status::validate_access_result(object, true),
        "mobileBridge.disable" => status::validate_access_result(object, false),
        "mobileBridge.readAudit" => audit::validate_audit_result(object),
        "mobileBridge.openPairing" => validate_pairing_result(object),
        "mobileBridge.listDevices" => validate_device_list_result(object),
        "mobileBridge.renameDevice" => validate_rename_result(object),
        "mobileBridge.approveDevice" => validate_approve_result(object),
        "mobileBridge.revokeAllDevices" => validate_revoke_all_result(object),
        "mobileBridge.revokeDevice" => validate_revocation_result(object),
        _ => return Ok(()),
    };
    valid.then_some(()).ok_or(Refusal(RESULT_INVALID))
}

pub fn dispatch<A: MobileBridgeAuthority>(authority: &A, path: &str, request: &Value) -> Value {
    if let Err(refusal) = validate_request(path, request) {
        return refusal.to_value();
    }
    let response = authority.invoke(path, request);
    let mode = if status::local_pc_request(request) { BridgeMode::Pcs } else { BridgeMode::Phone };
    match validate_result(path, &response, mode) {
        Ok(()) => response,
        Err(refusal) => refusal.to_value(),
    }
}

#[cfg(test)]
mod tests;
