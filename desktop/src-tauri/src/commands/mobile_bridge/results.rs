//! What the phone bridge may answer the shell with. The phone bridge's own
//! tests compile this same file, so host and shell can't drift apart.
use base64::Engine as _;
use serde_json::Value;

const HOST_DISPLAY_LENGTH: std::ops::RangeInclusive<usize> = 1..=64;
pub const JS_MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;
const MAX_LISTED_DEVICES: usize = 256;
const MAX_ENDPOINTS: usize = 32;
const MAX_ENDPOINT_BYTES: usize = 2_048;
const MAX_QR_PAYLOAD_BYTES: usize = 8_192;
const RENAME_ERRORS: &[&str] = &[
    "unauthorized_sender",
    "bridge_not_ready",
    "device_id_invalid",
    "device_name_invalid",
    "device_not_found",
    "device_registry_rename_failed",
];
const APPROVE_ERRORS: &[&str] = &[
    "unauthorized_sender",
    "bridge_not_ready",
    "device_id_invalid",
    "device_not_found",
    "device_registry_approve_failed",
];
const REVOKE_ALL_ERRORS: &[&str] = &[
    "unauthorized_sender",
    "bridge_not_ready",
    "device_registry_revoke_failed",
];
const REVOKE_ERRORS: &[&str] = &[
    "unauthorized_sender",
    "bridge_not_ready",
    "device_id_invalid",
    "device_not_found",
    "device_registry_revoke_failed",
    "push_token_store_unavailable",
    "push_token_revoke_failed",
];
const PAIRING_ERRORS: &[&str] = &[
    "unauthorized_sender",
    "bridge_not_ready",
    "remote_relay_not_configured",
    "remote_relay_unavailable",
    "lan_pairing_requires_tls",
    "lan_pairing_envelope_unavailable",
    "lan_pairing_no_network",
    "lan_pairing_nonce_unavailable",
    "lan_pairing_envelope_invalid",
];

/// `dev_` plus 8 random bytes as lower hex.
pub fn is_device_id(value: &str) -> bool {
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
pub fn is_device_rename(value: &str) -> bool {
    !value.is_empty()
        && value.trim() == value
        && value.encode_utf16().count() <= 64
        && !value.chars().any(|character| {
            character.is_control()
                || matches!(character, '\u{202A}'..='\u{202E}' | '\u{2066}'..='\u{2069}')
        })
}

pub fn has_exact_keys(
    object: &serde_json::Map<String, Value>,
    required: &[&str],
    optional: &[&str],
) -> bool {
    required.iter().all(|key| object.contains_key(*key))
        && object
            .keys()
            .all(|key| required.contains(&key.as_str()) || optional.contains(&key.as_str()))
}

pub fn is_count(value: Option<&Value>) -> bool {
    value
        .and_then(Value::as_u64)
        .is_some_and(|number| number <= JS_MAX_SAFE_INTEGER)
}

fn is_https_endpoint(value: &Value) -> bool {
    let Some(raw) = value.as_str() else {
        return false;
    };
    if raw.is_empty() || raw.len() > MAX_ENDPOINT_BYTES {
        return false;
    }
    url::Url::parse(raw).is_ok_and(|parsed| {
        parsed.scheme() == "https" && parsed.username().is_empty() && parsed.password().is_none()
    })
}

pub fn is_https_endpoints(value: Option<&Value>, allow_empty: bool) -> bool {
    let Some(entries) = value.and_then(Value::as_array) else {
        return false;
    };
    entries.len() <= MAX_ENDPOINTS
        && (allow_empty || !entries.is_empty())
        && entries.iter().all(is_https_endpoint)
}

pub fn validate_pairing_result(object: &serde_json::Map<String, Value>) -> bool {
    if object.get("ok") == Some(&Value::Bool(false)) {
        return has_exact_keys(object, &["ok", "error"], &[])
            && object
                .get("error")
                .and_then(Value::as_str)
                .is_some_and(|error| PAIRING_ERRORS.contains(&error));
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
    if payload.is_empty() || payload.len() > MAX_QR_PAYLOAD_BYTES {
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
                HOST_DISPLAY_LENGTH.contains(&count)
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

pub fn validate_device_list_result(object: &serde_json::Map<String, Value>) -> bool {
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
    devices.len() <= MAX_LISTED_DEVICES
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
pub fn validate_rename_result(object: &serde_json::Map<String, Value>) -> bool {
    if object.get("ok") == Some(&Value::Bool(true)) {
        return has_exact_keys(object, &["ok", "name"], &[])
            && object
                .get("name")
                .and_then(Value::as_str)
                .is_some_and(is_device_rename);
    }
    is_closed_failure(object, RENAME_ERRORS)
}

/// "Allow" on a PC waiting for approval: nothing but the answer.
pub fn validate_approve_result(object: &serde_json::Map<String, Value>) -> bool {
    if object.get("ok") == Some(&Value::Bool(true)) {
        return has_exact_keys(object, &["ok"], &[]);
    }
    is_closed_failure(object, APPROVE_ERRORS)
}

/// "Revoke all others": counts only, never the ids of what was removed.
pub fn validate_revoke_all_result(object: &serde_json::Map<String, Value>) -> bool {
    if object.get("ok") == Some(&Value::Bool(true)) {
        return has_exact_keys(
            object,
            &["ok", "deviceCount", "revokedCount", "pushTokensRemoved"],
            &[],
        ) && is_count(object.get("deviceCount"))
            && is_count(object.get("revokedCount"))
            && is_count(object.get("pushTokensRemoved"));
    }
    is_closed_failure(object, REVOKE_ALL_ERRORS)
}

pub fn validate_revocation_result(object: &serde_json::Map<String, Value>) -> bool {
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
                .is_some_and(|error| REVOKE_ERRORS.contains(&error));
    }
    has_exact_keys(object, &["ok", "error"], &[])
        && object
            .get("error")
            .and_then(Value::as_str)
            .is_some_and(|error| REVOKE_ERRORS.contains(&error))
}
