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

use base64::Engine as _;
use crate::feature_flags::BridgeMode;
use serde_json::Value;

use super::validation::{exact_object, integer_in, Checked, Refusal};

mod audit;
mod status;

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
/// `BRIDGE_AUDIT_READ_LIMIT` in desktop/bridge/audit.mjs.
const MAX_AUDIT_ENTRIES: i64 = 200;
const JS_MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;
pub trait MobileBridgeAuthority {
    fn invoke(&self, path: &str, request: &Value) -> Value;
}

/// `dev_` plus 8 random bytes as lower hex.
fn is_device_id(value: &str) -> bool {
    value.strip_prefix("dev_").is_some_and(|digest| {
        digest.len() == 16
            && digest
                .bytes()
                .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
    })
}

/// The owner's rename, as `normalizeDeviceRename` in desktop/bridge/pairing.mjs
/// accepts it: already trimmed, 1..64 UTF-16 units, no control characters
/// (NUL included) and no bidirectional overrides or isolates. A Rust `str` is
/// always well-formed, so the lone-surrogate refusal is the JSON parser's.
fn is_device_rename(value: &str) -> bool {
    !value.is_empty()
        && value.trim() == value
        && value.encode_utf16().count() <= 64
        && !value.chars().any(|character| {
            character.is_control()
                || matches!(character, '\u{202A}'..='\u{202E}' | '\u{2066}'..='\u{2069}')
        })
}

fn has_exact_keys(
    object: &serde_json::Map<String, Value>,
    required: &[&str],
    optional: &[&str],
) -> bool {
    required.iter().all(|key| object.contains_key(*key))
        && object
            .keys()
            .all(|key| required.contains(&key.as_str()) || optional.contains(&key.as_str()))
}

fn is_count(value: Option<&Value>) -> bool {
    value
        .and_then(Value::as_u64)
        .is_some_and(|number| number <= JS_MAX_SAFE_INTEGER)
}

fn is_https_endpoint(value: &Value) -> bool {
    let Some(raw) = value.as_str() else {
        return false;
    };
    if raw.is_empty() || raw.len() > 2_048 {
        return false;
    }
    url::Url::parse(raw).is_ok_and(|parsed| {
        parsed.scheme() == "https" && parsed.username().is_empty() && parsed.password().is_none()
    })
}

fn is_https_endpoints(value: Option<&Value>, allow_empty: bool) -> bool {
    let Some(entries) = value.and_then(Value::as_array) else {
        return false;
    };
    entries.len() <= 32
        && (allow_empty || !entries.is_empty())
        && entries.iter().all(is_https_endpoint)
}

fn validate_pairing_result(object: &serde_json::Map<String, Value>) -> bool {
    if object.get("ok") == Some(&Value::Bool(false)) {
        return has_exact_keys(object, &["ok", "error"], &[])
            && object
                .get("error")
                .and_then(Value::as_str)
                .is_some_and(|error| {
                    [
                        "unauthorized_sender",
                        "bridge_not_ready",
                        "remote_relay_not_configured",
                        "remote_relay_unavailable",
                        "lan_pairing_requires_tls",
                        "lan_pairing_envelope_unavailable",
                        "lan_pairing_no_network",
                        "lan_pairing_nonce_unavailable",
                        "lan_pairing_envelope_invalid",
                    ]
                    .contains(&error)
                });
    }
    // `pairingKey` (phase 2, several PCs): the SAME envelope as one line,
    // `cva-pair:` + base64url of `qrPayload`, present only while PCs may pair.
    if !has_exact_keys(
        object,
        &["ok", "code", "expiresAt", "endpoints", "qrPayload"],
        &["pairingKey"],
    ) || object.get("ok") != Some(&Value::Bool(true))
        || !object
            .get("code")
            .and_then(Value::as_str)
            .is_some_and(|code| code.len() == 6 && code.bytes().all(|byte| byte.is_ascii_digit()))
        || !is_count(object.get("expiresAt"))
        || !is_https_endpoints(object.get("endpoints"), false)
    {
        return false;
    }
    let Some(payload) = object.get("qrPayload").and_then(Value::as_str) else {
        return false;
    };
    if payload.is_empty() || payload.len() > 8_192 {
        return false;
    }
    if object.get("pairingKey").is_some_and(|key| {
        key.as_str()
            != Some(
                format!(
                    "cva-pair:{}",
                    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(payload.as_bytes())
                )
                .as_str(),
            )
    }) {
        return false;
    }
    let Ok(envelope) = serde_json::from_str::<Value>(payload) else {
        return false;
    };
    let Some(envelope) = envelope.as_object() else {
        return false;
    };
    has_exact_keys(
        envelope,
        &[
            "v",
            "bridgeId",
            "tls",
            "endpoints",
            "nonce",
            "code",
            "expiresAt",
        ],
        // Added by the host only while the companion relay is connected
        // (desktop/bridge/host.mjs); the phone's parseCompanionRelayQrDescriptor
        // reads exactly this shape.
        // `hostName` (the PC's name for "connecting to …", 17 Dec 2026) is
        // optional; older phones ignore it.
        &["relay", "hostName"],
    ) && envelope.get("relay").is_none_or(is_relay_qr_descriptor)
        && envelope.get("hostName").is_none_or(|name| {
            // 1–64 characters, nothing that looks like an address (no IP,
            // host:port, URL, `/`, `\\`, `@`), no control/bidi characters.
            name.as_str().is_some_and(|name| {
                let count = name.chars().count();
                (1..=64).contains(&count)
                    && name.trim() == name
                    && !name.chars().all(|ch| ch.is_ascii_digit() || ch == '.')
                    && !name.chars().any(|ch| {
                        ch.is_control()
                            || matches!(ch, '/' | '\\' | '@' | ':' | '\u{200e}' | '\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}' | '\u{2028}' | '\u{2029}')
                    })
            })
        })
        && envelope.get("v").and_then(Value::as_u64) == Some(3)
        && envelope.get("code") == object.get("code")
        && envelope.get("expiresAt") == object.get("expiresAt")
        && envelope.get("endpoints") == object.get("endpoints")
        && envelope
            .get("nonce")
            .and_then(Value::as_str)
            .is_some_and(|nonce| {
                nonce.len() == 64
                    && nonce
                        .bytes()
                        .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
            })
        && envelope
            .get("bridgeId")
            .and_then(Value::as_str)
            .is_some_and(|id| {
                id.len() == 16
                    && id
                        .bytes()
                        .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
            })
        && envelope
            .get("tls")
            .and_then(Value::as_object)
            .is_some_and(|tls| {
                let Some(pin) = tls.get("spkiSha256").and_then(Value::as_str) else {
                    return false;
                };
                let Ok(decoded) = base64::engine::general_purpose::STANDARD.decode(pin) else {
                    return false;
                };
                let bridge_id = decoded
                    .iter()
                    .take(8)
                    .map(|byte| format!("{byte:02x}"))
                    .collect::<String>();
                has_exact_keys(tls, &["spkiSha256"], &[])
                    && decoded.len() == 32
                    && envelope.get("bridgeId").and_then(Value::as_str) == Some(bridge_id.as_str())
            })
}

/// `{v:1,url,roomId,pairDeviceId,epoch}`: the QR relay route the phone parses
/// (Codevalanche-Mobil companionRelayContext.ts). `url` is the canonical
/// `wss://<relay>/v1/companion-relay/<roomId>` and nothing else.
fn is_relay_qr_descriptor(value: &Value) -> bool {
    let id = |value: Option<&Value>| {
        value.and_then(Value::as_str).is_some_and(|id| {
            (1..=128).contains(&id.len())
                && id.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
        })
    };
    let Some(relay) = value.as_object() else {
        return false;
    };
    if !has_exact_keys(relay, &["v", "url", "roomId", "pairDeviceId", "epoch"], &[])
        || relay.get("v").and_then(Value::as_u64) != Some(1)
        || !id(relay.get("roomId"))
        || !id(relay.get("pairDeviceId"))
        || !relay
            .get("epoch")
            .and_then(Value::as_u64)
            .is_some_and(|epoch| (1..=9_007_199_254_740_991).contains(&epoch))
    {
        return false;
    }
    let (Some(raw), Some(room)) = (
        relay.get("url").and_then(Value::as_str),
        relay.get("roomId").and_then(Value::as_str),
    ) else {
        return false;
    };
    raw.len() <= 2048
        && !raw.contains('#')
        && url::Url::parse(raw).is_ok_and(|url| {
            url.scheme() == "wss"
                && url.username().is_empty()
                && url.password().is_none()
                && url.query().is_none()
                && url.path() == format!("/v1/companion-relay/{room}")
                && url.as_str() == raw
        })
}

fn validate_device_list_result(object: &serde_json::Map<String, Value>) -> bool {
    if object.get("ok") == Some(&Value::Bool(false)) {
        return has_exact_keys(object, &["ok", "error"], &[])
            && matches!(
                object.get("error").and_then(Value::as_str),
                Some("unauthorized_sender" | "bridge_not_ready")
            );
    }
    if object.get("ok") != Some(&Value::Bool(true))
        || !has_exact_keys(object, &["ok", "devices"], &[])
    {
        return false;
    }
    let Some(devices) = object.get("devices").and_then(Value::as_array) else {
        return false;
    };
    devices.len() <= 256
        && devices.iter().all(|device| {
            let Some(device) = device.as_object() else {
                return false;
            };
            // Owner, 12 Oct 2026: the phone's real platform, when the bridge
            // learned it (its HTTP client, or its push registration).
            has_exact_keys(
                device,
                &["deviceId", "name", "createdAt", "lastSeenAt"],
                &["platform", "deviceKind", "approval", "matchNumber"],
            )
                && device.get("platform").is_none_or(|platform| {
                    matches!(platform.as_str(), Some("android" | "ios"))
                })
                // What the record says the device is; an unclassified old
                // record carries no kind rather than a guessed one.
                && device.get("deviceKind").is_none_or(|kind| {
                    matches!(kind.as_str(), Some("phone" | "browser" | "pc"))
                })
                // A PC waiting for the owner's approval: both keys or neither,
                // and only on a PC. The match number is 4 decimal digits.
                && match (device.get("approval"), device.get("matchNumber")) {
                    (None, None) => true,
                    (Some(approval), Some(number)) => {
                        approval.as_str() == Some("pending")
                            && device.get("deviceKind").and_then(Value::as_str) == Some("pc")
                            && number.as_str().is_some_and(|number| {
                                number.len() == 4 && number.bytes().all(|byte| byte.is_ascii_digit())
                            })
                    }
                    _ => false,
                }
                && device
                .get("deviceId")
                .and_then(Value::as_str)
                .is_some_and(is_device_id)
                && device
                    .get("name")
                    .and_then(Value::as_str)
                    .is_some_and(|name| {
                        !name.is_empty()
                            && name.encode_utf16().count() <= 64
                            && !name.contains('\0')
                    })
                && is_count(device.get("createdAt"))
                && is_count(device.get("lastSeenAt"))
        })
}

fn is_closed_failure(object: &serde_json::Map<String, Value>, errors: &[&str]) -> bool {
    object.get("ok") == Some(&Value::Bool(false))
        && has_exact_keys(object, &["ok", "error"], &[])
        && object
            .get("error")
            .and_then(Value::as_str)
            .is_some_and(|error| errors.contains(&error))
}

/// Devices screen: the name the bridge saved, or a closed refusal.
fn validate_rename_result(object: &serde_json::Map<String, Value>) -> bool {
    const ERRORS: &[&str] = &[
        "unauthorized_sender",
        "bridge_not_ready",
        "device_id_invalid",
        "device_name_invalid",
        "device_not_found",
        "device_registry_rename_failed",
    ];
    if object.get("ok") == Some(&Value::Bool(true)) {
        return has_exact_keys(object, &["ok", "name"], &[])
            && object
                .get("name")
                .and_then(Value::as_str)
                .is_some_and(is_device_rename);
    }
    is_closed_failure(object, ERRORS)
}

/// "Allow" on a PC waiting for approval: nothing but the answer.
fn validate_approve_result(object: &serde_json::Map<String, Value>) -> bool {
    const ERRORS: &[&str] = &[
        "unauthorized_sender",
        "bridge_not_ready",
        "device_id_invalid",
        "device_not_found",
        "device_registry_approve_failed",
    ];
    if object.get("ok") == Some(&Value::Bool(true)) {
        return has_exact_keys(object, &["ok"], &[]);
    }
    is_closed_failure(object, ERRORS)
}

/// "Revoke all others": counts only, never the ids of what was removed.
fn validate_revoke_all_result(object: &serde_json::Map<String, Value>) -> bool {
    const ERRORS: &[&str] = &[
        "unauthorized_sender",
        "bridge_not_ready",
        "device_registry_revoke_failed",
    ];
    if object.get("ok") == Some(&Value::Bool(true)) {
        return has_exact_keys(
            object,
            &["ok", "deviceCount", "revokedCount", "pushTokensRemoved"],
            &[],
        ) && is_count(object.get("deviceCount"))
            && is_count(object.get("revokedCount"))
            && is_count(object.get("pushTokensRemoved"));
    }
    is_closed_failure(object, ERRORS)
}

fn validate_revocation_result(object: &serde_json::Map<String, Value>) -> bool {
    const ERRORS: &[&str] = &[
        "unauthorized_sender",
        "bridge_not_ready",
        "device_id_invalid",
        "device_not_found",
        "device_registry_revoke_failed",
        "push_token_store_unavailable",
        "push_token_revoke_failed",
    ];
    if object.get("ok") == Some(&Value::Bool(true)) {
        if has_exact_keys(object, &["ok", "deviceCount", "pushTokenRemoved"], &[]) {
            return is_count(object.get("deviceCount"))
                && object
                    .get("pushTokenRemoved")
                    .and_then(Value::as_bool)
                    .is_some();
        }
        return has_exact_keys(
            object,
            &[
                "ok",
                "deviceCount",
                "accessAlreadyRevoked",
                "pushTokenRemoved",
            ],
            &[],
        ) && is_count(object.get("deviceCount"))
            && object.get("accessAlreadyRevoked") == Some(&Value::Bool(true))
            && object
                .get("pushTokenRemoved")
                .and_then(Value::as_bool)
                .is_some();
    }
    if object.get("ok") != Some(&Value::Bool(false)) {
        return false;
    }
    if has_exact_keys(
        object,
        &["ok", "error", "accessRevoked", "deviceCount"],
        &[],
    ) {
        return object.get("accessRevoked") == Some(&Value::Bool(true))
            && is_count(object.get("deviceCount"))
            && object
                .get("error")
                .and_then(Value::as_str)
                .is_some_and(|error| ERRORS.contains(&error));
    }
    has_exact_keys(object, &["ok", "error"], &[])
        && object
            .get("error")
            .and_then(Value::as_str)
            .is_some_and(|error| ERRORS.contains(&error))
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
            let object = exact_object(request, &["limit"], &[], AUDIT_LIMIT_INVALID)?;
            integer_in(object, "limit", 1, MAX_AUDIT_ENTRIES, AUDIT_LIMIT_INVALID)?;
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
        "mobileBridge.getState" => status::validate_state_result(object, mode),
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
mod tests {
    use super::*;
    use serde_json::json;

    struct StubAuthority(Value);

    impl MobileBridgeAuthority for StubAuthority {
        fn invoke(&self, _path: &str, _request: &Value) -> Value {
            self.0.clone()
        }
    }

    const DEVICE_ID: &str = "dev_0123456789abcdef";

    #[test]
    fn the_phone_companion_refusal_passes_on_every_method_and_only_exactly() {
        let refusal = json!({ "ok": false, "error": "feature_disabled" });
        for (path, request) in [
            ("mobileBridge.getState", Value::Null),
            ("mobileBridge.openPairing", Value::Null),
            ("mobileBridge.listDevices", Value::Null),
            ("mobileBridge.revokeDevice", json!({ "deviceId": "dev_0123456789abcdef" })),
            ("mobileBridge.readAudit", json!({ "limit": 5 })),
            ("mobileBridge.enable", Value::Null),
            ("mobileBridge.disable", Value::Null),
        ] {
            assert_eq!(dispatch(&StubAuthority(refusal.clone()), path, &request), refusal, "{path}");
        }
        let widened = json!({ "ok": false, "error": "feature_disabled", "extra": 1 });
        assert!(!is_feature_disabled_result(widened.as_object().expect("object")));
        let truthful = json!({ "ok": true, "error": "feature_disabled" });
        assert!(!is_feature_disabled_result(truthful.as_object().expect("object")));
    }

    #[test]
    fn the_adapter_covers_all_ten_mobile_bridge_methods() {
        assert_eq!(PATHS.len(), 10);
    }

    #[test]
    fn the_writes_switch_and_scope_grants_are_gone() {
        for path in ["mobileBridge.setWrites", "mobileBridge.setScopes"] {
            assert!(!PATHS.contains(&path), "{path} is still served");
            assert_eq!(
                validate_request(path, &json!({ "enabled": true }))
                    .unwrap_err()
                    .code(),
                REQUEST_INVALID
            );
        }
    }

    #[test]
    fn a_device_id_the_host_would_have_coerced_never_reaches_the_registry() {
        assert!(validate_request(
            "mobileBridge.revokeDevice",
            &json!({ "deviceId": DEVICE_ID })
        )
        .is_ok());
        for hostile in [
            json!({ "deviceId": 7 }),
            json!({ "deviceId": "" }),
            json!({ "deviceId": "dev_ZZZZ" }),
            json!({ "deviceId": "dev_0123456789ABCDEF" }),
            json!({}),
        ] {
            assert!(
                validate_request("mobileBridge.revokeDevice", &hostile).is_err(),
                "accepted {hostile}"
            );
        }
    }

    #[test]
    fn the_audit_limit_is_refused_rather_than_clamped() {
        assert!(validate_request("mobileBridge.readAudit", &json!({ "limit": 50 })).is_ok());
        for hostile in [
            json!({ "limit": 0 }),
            json!({ "limit": 201 }),
            json!({ "limit": "50" }),
            json!({ "limit": 1.5 }),
            json!({}),
        ] {
            assert!(
                validate_request("mobileBridge.readAudit", &hostile).is_err(),
                "accepted {hostile}"
            );
        }
    }

    #[test]
    fn a_device_secret_never_reaches_the_renderer() {
        let honest = json!({
            "ok": true,
            "devices": [{
                "deviceId": DEVICE_ID, "name": "Owner phone",
                "createdAt": 1, "lastSeenAt": 2
            }]
        });
        assert_eq!(
            dispatch(
                &StubAuthority(honest.clone()),
                "mobileBridge.listDevices",
                &Value::Null
            ),
            honest
        );
        let leaking = json!({
            "ok": true,
            "devices": [{
                "deviceId": DEVICE_ID, "name": "Owner phone",
                "createdAt": 1, "lastSeenAt": 2, "secret": "deadbeef"
            }]
        });
        assert_eq!(
            dispatch(
                &StubAuthority(leaking),
                "mobileBridge.listDevices",
                &Value::Null
            )["ok"],
            json!(false)
        );
    }

    #[test]
    fn a_paired_phone_may_carry_its_platform_and_only_a_known_one() {
        let list = |device: Value| json!({ "ok": true, "devices": [device] });
        for platform in ["android", "ios"] {
            let honest = list(json!({
                "deviceId": DEVICE_ID, "name": "Phone",
                "createdAt": 1, "lastSeenAt": 2, "platform": platform
            }));
            assert_eq!(
                dispatch(&StubAuthority(honest.clone()), "mobileBridge.listDevices", &Value::Null),
                honest,
                "{platform}"
            );
        }
        for platform in [json!("windows"), json!(""), json!(null), json!(1), json!(["ios"])] {
            let refused = list(json!({
                "deviceId": DEVICE_ID, "name": "Phone",
                "createdAt": 1, "lastSeenAt": 2, "platform": platform
            }));
            assert_eq!(
                dispatch(&StubAuthority(refused), "mobileBridge.listDevices", &Value::Null)["ok"],
                json!(false),
                "{platform}"
            );
        }
        let user_agent = list(json!({
            "deviceId": DEVICE_ID, "name": "Phone", "createdAt": 1, "lastSeenAt": 2,
            "platform": "ios", "userAgent": "Codevalanche/1 CFNetwork/1494 Darwin/23.4.0"
        }));
        assert_eq!(
            dispatch(&StubAuthority(user_agent), "mobileBridge.listDevices", &Value::Null)["ok"],
            json!(false),
            "a raw User-Agent never reaches the renderer"
        );
    }

    #[test]
    fn a_partial_revocation_keeps_saying_access_was_removed() {
        let partial = json!({
            "ok": false, "error": "push_token_store_unavailable",
            "accessRevoked": true, "deviceCount": 0
        });
        assert_eq!(
            dispatch(
                &StubAuthority(partial.clone()),
                "mobileBridge.revokeDevice",
                &json!({ "deviceId": DEVICE_ID })
            ),
            partial
        );
        let misleading = json!({
            "ok": false, "error": "push_token_store_unavailable",
            "accessRevoked": false, "deviceCount": 0
        });
        assert_eq!(
            dispatch(
                &StubAuthority(misleading),
                "mobileBridge.revokeDevice",
                &json!({ "deviceId": DEVICE_ID })
            )["ok"],
            json!(false)
        );
    }

    #[test]
    fn an_ok_audit_read_may_not_admit_a_broken_chain() {
        let broken_but_ok = json!({ "ok": true, "entries": [], "total": 0, "chainValid": false });
        assert_eq!(
            dispatch(
                &StubAuthority(broken_but_ok),
                "mobileBridge.readAudit",
                &json!({ "limit": 10 })
            )["ok"],
            json!(false)
        );
        let honest_break = json!({
            "ok": false, "entries": [], "total": 3, "chainValid": false,
            "corruptIndex": 1, "error": "audit_chain_invalid"
        });
        assert_eq!(
            dispatch(
                &StubAuthority(honest_break.clone()),
                "mobileBridge.readAudit",
                &json!({ "limit": 10 })
            ),
            honest_break
        );
        assert!(validate_response(
            "mobileBridge.readAudit",
            &json!({ "ok": false, "error": "C:\\private\\audit.json" })
        )
        .is_err());
    }

    #[test]
    fn a_healthy_audit_read_requires_genesis_and_continuous_links() {
        let first = json!({
            "schema": "codevalanche-mobile-bridge-audit-v1", "at": 1,
            "deviceId": DEVICE_ID, "routeId": "device-management",
            "outcome": "scopes_changed", "previousHash": null,
            "sha256": "a".repeat(64)
        });
        let second = json!({
            "schema": "codevalanche-mobile-bridge-audit-v1", "at": 2,
            "deviceId": DEVICE_ID, "routeId": "device-management",
            "outcome": "scopes_changed", "previousHash": "a".repeat(64),
            "sha256": "b".repeat(64)
        });
        let healthy = json!({
            "ok": true, "entries": [first.clone(), second.clone()],
            "total": 2, "chainValid": true
        });
        assert!(validate_response("mobileBridge.readAudit", &healthy).is_ok());

        for previous_hash in [Value::Null, json!(""), json!("c".repeat(64))] {
            let mut broken = second.clone();
            broken["previousHash"] = previous_hash;
            let response = json!({
                "ok": true, "entries": [first.clone(), broken],
                "total": 2, "chainValid": true
            });
            assert!(validate_response("mobileBridge.readAudit", &response).is_err());
        }

        let mut wrong_entry = first.clone();
        wrong_entry["previousHash"] = json!("a".repeat(64));
        let wrong_genesis = json!({
            "ok": true, "entries": [wrong_entry], "total": 1, "chainValid": true
        });
        assert!(validate_response("mobileBridge.readAudit", &wrong_genesis).is_err());
    }

    #[test]
    fn a_pairing_qr_may_carry_the_connected_relay_route_in_the_phone_shape() {
        let pin = base64::engine::general_purpose::STANDARD.encode([7u8; 32]);
        let bridge_id = "0707070707070707";
        let nonce = "a".repeat(64);
        let envelope = |relay: Option<Value>| {
            let mut qr = json!({
                "v": 3, "bridgeId": bridge_id, "tls": {"spkiSha256": pin},
                "endpoints": ["https://192.168.1.10:7788"], "nonce": nonce,
                "code": "123456", "expiresAt": 1_800_000_000_000u64
            });
            if let Some(relay) = relay { qr["relay"] = relay; }
            json!({
                "ok": true, "code": "123456", "expiresAt": 1_800_000_000_000u64,
                "endpoints": ["https://192.168.1.10:7788"], "qrPayload": qr.to_string()
            })
        };
        let room = "R".repeat(43);
        let relay = json!({"v": 1, "url": format!("wss://relay.example/v1/companion-relay/{room}"),
            "roomId": room, "pairDeviceId": "pair_abc", "epoch": 1});
        assert!(validate_response("mobileBridge.openPairing", &envelope(None)).is_ok());
        assert!(validate_response("mobileBridge.openPairing", &envelope(Some(relay.clone()))).is_ok());
        let named = |name: Value| {
            let mut result = envelope(None);
            let mut qr: Value = serde_json::from_str(result["qrPayload"].as_str().unwrap()).unwrap();
            qr["hostName"] = name;
            result["qrPayload"] = json!(qr.to_string());
            result
        };
        assert!(validate_response("mobileBridge.openPairing", &named(json!("Studio-PC"))).is_ok());
        assert!(validate_response("mobileBridge.openPairing", &named(json!("x".repeat(64)))).is_ok());
        for bad in [json!(""), json!(7), json!("x".repeat(65)), json!("a\nb"), json!("a\u{202e}b"), json!(" pad"),
                    json!("192.168.1.5"), json!("pc:7788"), json!("https://pc"), json!("a/b"), json!("a\\b"), json!("me@pc")] {
            assert!(validate_response("mobileBridge.openPairing", &named(bad)).is_err());
        }
        let mut wrong = Vec::new();
        for (key, bad) in [
            ("url", json!("wss://relay.example/v1/companion-relay/other")),
            ("url", json!(format!("https://relay.example/v1/companion-relay/{room}"))),
            ("url", json!(format!("wss://relay.example/v1/companion-relay/{room}?t=1"))),
            ("epoch", json!(0)),
            ("pairDeviceId", json!("bad id")),
            ("v", json!(2)),
            ("hostToken", json!("x")),
        ] {
            let mut hostile = relay.clone();
            hostile[key] = bad;
            wrong.push(hostile);
        }
        for hostile in wrong {
            assert!(validate_response("mobileBridge.openPairing", &envelope(Some(hostile))).is_err());
        }
    }

    #[test]
    fn state_reports_connected_relay_and_refuses_invented_transports() {
        let state = json!({
            "ok": true, "status": "ready", "accessEnabled": true,
            "delegation": "local-owner", "port": 7788,
            "accessActivation": { "temporary": false, "expiresAt": null },
            "endpoints": ["https://192.168.1.10:7788"], "deviceCount": 1,
            "lastAuditAt": null, "transport": "lan_relay", "boundHost": "0.0.0.0",
            "pairing": "available"
        });
        assert!(validate_response("mobileBridge.getState", &state).is_ok());
        for invented in ["remote", "relay", "unconfigured", ""] {
            let mut hostile = state.clone();
            hostile["transport"] = json!(invented);
            assert!(validate_response("mobileBridge.getState", &hostile).is_err());
        }
    }

    #[test]
    fn state_and_pairing_results_require_complete_https_only_envelopes() {
        let state = json!({
            "ok": true, "status": "ready", "accessEnabled": true,
            "delegation": "local-owner", "port": 7788,
            "accessActivation": { "temporary": false, "expiresAt": null },
            "endpoints": ["https://192.168.1.10:7788"], "deviceCount": 0,
            "lastAuditAt": null, "transport": "lan", "boundHost": "0.0.0.0",
            "pairing": "available"
        });
        assert!(validate_response("mobileBridge.getState", &state).is_ok());
        let mut insecure_state = state.clone();
        insecure_state["endpoints"] = json!(["http://192.168.1.10:7788"]);
        let mut loopback_pairing = state.clone();
        loopback_pairing["boundHost"] = json!("127.0.0.1");
        loopback_pairing["endpoints"] = json!([]);
        // The owner's decision and the delegation are required fields: a state
        // that omits either leaves the card guessing from `status` alone, which
        // is exactly the conflation this separation removes.
        let mut no_decision = state.clone();
        no_decision.as_object_mut().expect("state").remove("accessEnabled");
        let mut invented_delegation = state.clone();
        invented_delegation["delegation"] = json!("account");
        for hostile in [
            insecure_state,
            loopback_pairing,
            no_decision,
            invented_delegation,
            json!({ "status": "ready", "ok": true }),
        ] {
            assert!(
                validate_response("mobileBridge.getState", &hostile).is_err(),
                "accepted hostile state {hostile}"
            );
        }

        // A disabled bridge is not a failed one: `ok` stays true and no remedy
        // is presented. A blocked one is the reverse.
        let mut disabled = state.clone();
        disabled["status"] = json!("disabled");
        disabled["accessEnabled"] = json!(false);
        disabled["boundHost"] = json!("127.0.0.1");
        disabled["endpoints"] = json!([]);
        disabled["pairing"] = json!("requires_tls");
        assert!(validate_response("mobileBridge.getState", &disabled).is_ok());
        let mut disabled_with_error = disabled.clone();
        disabled_with_error["error"] = json!("port_in_use");
        assert!(validate_response("mobileBridge.getState", &disabled_with_error).is_err());

        let mut blocked = disabled.clone();
        blocked["status"] = json!("blocked");
        blocked["accessEnabled"] = json!(true);
        blocked["ok"] = json!(false);
        blocked["error"] = json!("port_in_use");
        assert!(validate_response("mobileBridge.getState", &blocked).is_ok());
        let mut blocked_claiming_ok = blocked.clone();
        blocked_claiming_ok["ok"] = json!(true);
        assert!(validate_response("mobileBridge.getState", &blocked_claiming_ok).is_err());

        let pairing = json!({
            "ok": true, "code": "004213", "expiresAt": 1_772_000_200_000_i64,
            "endpoints": ["https://192.168.1.10:7788"],
            "qrPayload": concat!(
                "{\"v\":3,\"bridgeId\":\"0000000000000000\",",
                "\"tls\":{\"spkiSha256\":\"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=\"},",
                "\"endpoints\":[\"https://192.168.1.10:7788\"],",
                "\"nonce\":\"0000000000000000000000000000000000000000000000000000000000000000\",",
                "\"code\":\"004213\",\"expiresAt\":1772000200000}"
            )
        });
        assert!(validate_response("mobileBridge.openPairing", &pairing).is_ok());
        let mut inconsistent = pairing.clone();
        inconsistent["qrPayload"] = json!(pairing["qrPayload"]
            .as_str()
            .expect("payload")
            .replace("0000000000000000", "ffffffffffffffff"));
        assert!(validate_response("mobileBridge.openPairing", &inconsistent).is_err());
        let insecure = json!({
            "ok": true, "code": "004213", "expiresAt": 1_772_000_200_000_i64,
            "endpoints": ["http://192.168.1.10:7788"], "qrPayload": "{\"v\":3}"
        });
        assert!(validate_response("mobileBridge.openPairing", &insecure).is_err());
    }

    /// The two access commands take NOTHING and answer a two-shape envelope.
    ///
    /// A caller that could smuggle a field into `enable` would have a second
    /// way to say what enabling means; an answer whose `accessEnabled` did not
    /// match the direction asked for would leave the card and the transport
    /// disagreeing about whether remote access is on.
    #[test]
    fn the_access_commands_take_nothing_and_must_state_the_decision_they_made() {
        for path in ["mobileBridge.enable", "mobileBridge.disable"] {
            // `noArgs` in desktop-host-bridge.js sends exactly `null`.
            assert!(validate_request(path, &Value::Null).is_ok(), "{path}");
            for hostile in [
                json!({}),
                json!({ "force": true }),
                json!({ "enabled": true }),
                json!(1),
            ] {
                assert!(
                    validate_request(path, &hostile).is_err(),
                    "{path} accepted {hostile}"
                );
            }
        }

        assert!(
            validate_response("mobileBridge.enable", &json!({ "ok": true, "accessEnabled": true }))
                .is_ok()
        );
        assert!(validate_response(
            "mobileBridge.disable",
            &json!({ "ok": true, "accessEnabled": false })
        )
        .is_ok());
        // An enable that reported the feature as off — or said nothing at all.
        assert!(validate_response(
            "mobileBridge.enable",
            &json!({ "ok": true, "accessEnabled": false })
        )
        .is_err());
        assert!(validate_response("mobileBridge.enable", &json!({ "ok": true })).is_err());
        assert!(validate_response(
            "mobileBridge.disable",
            &json!({ "ok": false, "error": "access_settings_persist_failed" })
        )
        .is_ok());
        assert!(validate_response(
            "mobileBridge.disable",
            &json!({ "ok": false, "error": "something_invented" })
        )
        .is_err());
    }

    #[test]
    fn a_rename_reaches_the_registry_only_with_a_device_id_and_a_clean_name() {
        assert!(PATHS.contains(&"mobileBridge.renameDevice"));
        assert!(validate_request(
            "mobileBridge.renameDevice",
            &json!({ "deviceId": DEVICE_ID, "name": "Kitchen iPad" })
        )
        .is_ok());
        let emoji_limit = "\u{1F4F1}".repeat(32);
        assert!(validate_request(
            "mobileBridge.renameDevice",
            &json!({ "deviceId": DEVICE_ID, "name": emoji_limit })
        )
        .is_ok());
        for hostile in [
            json!({ "deviceId": DEVICE_ID, "name": "" }),
            json!({ "deviceId": DEVICE_ID, "name": "   " }),
            json!({ "deviceId": DEVICE_ID, "name": " padded " }),
            json!({ "deviceId": DEVICE_ID, "name": "a".repeat(65) }),
            json!({ "deviceId": DEVICE_ID, "name": "\u{1F4F1}".repeat(33) }),
            json!({ "deviceId": DEVICE_ID, "name": "tab\there" }),
            json!({ "deviceId": DEVICE_ID, "name": "nul\u{0}" }),
            json!({ "deviceId": DEVICE_ID, "name": "c1\u{85}" }),
            json!({ "deviceId": DEVICE_ID, "name": "rtl\u{202E}x" }),
            json!({ "deviceId": DEVICE_ID, "name": "iso\u{2066}x" }),
            json!({ "deviceId": DEVICE_ID, "name": 7 }),
            json!({ "deviceId": "dev_ZZZZ", "name": "fine" }),
            json!({ "deviceId": DEVICE_ID }),
            json!({ "deviceId": DEVICE_ID, "name": "fine", "extra": true }),
        ] {
            assert!(
                validate_request("mobileBridge.renameDevice", &hostile).is_err(),
                "accepted {hostile}"
            );
        }
        assert!(
            validate_response("mobileBridge.renameDevice", &json!({ "ok": true, "name": "Kitchen iPad" })).is_ok()
        );
        for error in [
            "unauthorized_sender",
            "bridge_not_ready",
            "device_id_invalid",
            "device_name_invalid",
            "device_not_found",
            "device_registry_rename_failed",
        ] {
            assert!(
                validate_response("mobileBridge.renameDevice", &json!({ "ok": false, "error": error })).is_ok(),
                "{error}"
            );
        }
        for hostile in [
            json!({ "ok": true }),
            json!({ "ok": true, "name": "" }),
            json!({ "ok": true, "name": "x", "secret": "deadbeef" }),
            json!({ "ok": false, "error": "something_invented" }),
        ] {
            assert!(
                validate_response("mobileBridge.renameDevice", &hostile).is_err(),
                "accepted {hostile}"
            );
        }
    }

    #[test]
    fn revoking_every_device_takes_nothing_and_reports_counts_only() {
        assert!(PATHS.contains(&"mobileBridge.revokeAllDevices"));
        assert!(validate_request("mobileBridge.revokeAllDevices", &Value::Null).is_ok());
        assert!(validate_request("mobileBridge.revokeAllDevices", &json!({ "keep": DEVICE_ID })).is_err());
        assert!(validate_response(
            "mobileBridge.revokeAllDevices",
            &json!({ "ok": true, "deviceCount": 0, "revokedCount": 2, "pushTokensRemoved": 1 })
        )
        .is_ok());
        for error in ["unauthorized_sender", "bridge_not_ready", "device_registry_revoke_failed"] {
            assert!(validate_response(
                "mobileBridge.revokeAllDevices",
                &json!({ "ok": false, "error": error })
            )
            .is_ok());
        }
        for hostile in [
            json!({ "ok": true, "deviceCount": 0, "revokedCount": 2 }),
            json!({ "ok": true, "deviceCount": -1, "revokedCount": 2, "pushTokensRemoved": 0 }),
            json!({ "ok": true, "deviceCount": 0, "revokedCount": 2, "pushTokensRemoved": 0, "revokedDeviceIds": [] }),
            json!({ "ok": false, "error": "device_not_found" }),
        ] {
            assert!(
                validate_response("mobileBridge.revokeAllDevices", &hostile).is_err(),
                "accepted {hostile}"
            );
        }
    }

    #[test]
    fn a_listed_device_accepts_only_a_known_kind() {
        for kind in ["phone", "browser", "pc"] {
            let listed = json!({ "ok": true, "devices": [{
                "deviceId": DEVICE_ID, "name": "Owner phone", "createdAt": 1, "lastSeenAt": 2, "deviceKind": kind
            }] });
            assert!(validate_response("mobileBridge.listDevices", &listed).is_ok(), "{kind}");
        }
        for kind in [json!("legacy"), json!("tablet"), json!(1)] {
            let listed = json!({ "ok": true, "devices": [{
                "deviceId": DEVICE_ID, "name": "Owner phone", "createdAt": 1, "lastSeenAt": 2, "deviceKind": kind
            }] });
            assert!(validate_response("mobileBridge.listDevices", &listed).is_err(), "{kind}");
        }
    }
}
