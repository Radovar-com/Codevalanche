//! Validate the host's audit page as one chain, including partial reads.
use super::{has_exact_keys, is_count, is_device_id, Value, JS_MAX_SAFE_INTEGER, MAX_AUDIT_ENTRIES};

fn is_lower_hex_64(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
}

fn validate_audit_entry(value: &Value) -> bool {
    let Some(entry) = value.as_object() else {
        return false;
    };
    if !has_exact_keys(
        entry,
        &[
            "schema",
            "at",
            "deviceId",
            "routeId",
            "outcome",
            "previousHash",
            "sha256",
        ],
        &["runId", "decision", "operationId"],
    ) || entry.get("schema").and_then(Value::as_str)
        != Some("codevalanche-mobile-bridge-audit-v1")
        || !is_count(entry.get("at"))
        || !entry
            .get("deviceId")
            .and_then(Value::as_str)
            .is_some_and(|id| id.is_empty() || is_device_id(id))
        || !entry
            .get("routeId")
            .and_then(Value::as_str)
            .is_some_and(|route| route.len() <= 128)
        || !entry
            .get("outcome")
            .and_then(Value::as_str)
            .is_some_and(|outcome| {
                [
                    "device_paired",
                    "device_revoked",
                    "scopes_changed",
                    "write_relayed",
                    "write_detached",
                    "write_refused",
                    "write_unknown",
                    "replay_refused",
                    "writes_gate_changed",
                    // A PC the owner allowed on this PC (phase 2, 18 Dec 2026).
                    "device_approved",
                ]
                .contains(&outcome)
            })
        || !entry
            .get("sha256")
            .and_then(Value::as_str)
            .is_some_and(is_lower_hex_64)
    {
        return false;
    }
    match entry.get("previousHash") {
        Some(Value::Null) => {}
        Some(Value::String(hash)) if hash.is_empty() || is_lower_hex_64(hash) => {}
        _ => return false,
    }
    for optional in ["runId", "decision"] {
        if entry.get(optional).is_some_and(|value| {
            !value
                .as_str()
                .is_some_and(|text| !text.is_empty() && text.len() <= 128 && !text.contains('\0'))
        }) {
            return false;
        }
    }
    if entry.get("operationId").is_some_and(|value| {
        !value.as_str().is_some_and(|text| {
            !text.is_empty()
                && text.len() <= 128
                && text.bytes().all(|byte| {
                    byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'.' | b':' | b'-')
                })
        })
    }) {
        return false;
    }
    true
}

pub(super) fn validate_audit_result(object: &serde_json::Map<String, Value>) -> bool {
    let Some(ok) = object.get("ok").and_then(Value::as_bool) else {
        return false;
    };
    if !object.contains_key("entries") {
        return !ok
            && has_exact_keys(object, &["ok", "error"], &[])
            && object
                .get("error")
                .and_then(Value::as_str)
                .is_some_and(|error| {
                    [
                        "unauthorized_sender",
                        "bridge_not_ready",
                        "audit_unreadable",
                        "audit_chain_invalid",
                    ]
                    .contains(&error)
                });
    }
    let Some(entries) = object.get("entries").and_then(Value::as_array) else {
        return false;
    };
    let Some(total) = object.get("total").and_then(Value::as_u64) else {
        return false;
    };
    if total > JS_MAX_SAFE_INTEGER
        || entries.len() > MAX_AUDIT_ENTRIES as usize
        || total < entries.len() as u64
        || !entries.iter().all(validate_audit_entry)
    {
        return false;
    }
    if ok {
        if !has_exact_keys(object, &["ok", "entries", "total", "chainValid"], &[])
            || object.get("chainValid") != Some(&Value::Bool(true))
            || (entries.is_empty() && total != 0)
        {
            return false;
        }
        let start_index = total - entries.len() as u64;
        for (index, entry) in entries.iter().enumerate() {
            let previous = entry.get("previousHash");
            if start_index + index as u64 == 0 {
                if previous != Some(&Value::Null) {
                    return false;
                }
            } else if !previous
                .and_then(Value::as_str)
                .is_some_and(is_lower_hex_64)
            {
                return false;
            }
            if index > 0 && previous != entries[index - 1].get("sha256") {
                return false;
            }
        }
        return true;
    }
    if object.get("error").and_then(Value::as_str) == Some("audit_unreadable") {
        return has_exact_keys(
            object,
            &["ok", "error", "entries", "total", "chainValid"],
            &[],
        ) && entries.is_empty()
            && total == 0
            && object.get("chainValid") == Some(&Value::Bool(false));
    }
    has_exact_keys(
        object,
        &[
            "ok",
            "entries",
            "total",
            "chainValid",
            "corruptIndex",
            "error",
        ],
        &[],
    ) && object.get("error").and_then(Value::as_str) == Some("audit_chain_invalid")
        && object.get("chainValid") == Some(&Value::Bool(false))
        && object
            .get("corruptIndex")
            .and_then(Value::as_u64)
            .is_some_and(|index| index <= JS_MAX_SAFE_INTEGER && index < total)
}
