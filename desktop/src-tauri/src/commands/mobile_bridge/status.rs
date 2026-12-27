//! The host's transport state, activation deadline and access decisions.
//! This is not a client presence check or a device approval.
use super::results::{has_exact_keys, is_count, is_https_endpoints};
use serde_json::Value;

/// The closed refusal vocabulary of the two access commands.
const ACCESS_ERRORS: &[&str] = &[
    "unauthorized_sender",
    "access_settings_persist_failed",
    "access_change_failed",
    "bridge_not_ready",
];

/// `disabled` is the owner's decision, `blocked` a transport that could not
/// come up under a standing one, `stopping`/`stopped` the teardown states.
const STATUSES: &[&str] = &["disabled", "stopped", "starting", "ready", "stopping", "blocked", "error"];
/// The statuses a person has to act on: `ok` is false and an error is named.
const FAILED_STATUSES: &[&str] = &["blocked", "error"];
/// Which account the bridge may act for: this install's own identity, or none
/// under Accounts, where the session-gated routes would refuse it.
const DELEGATIONS: &[&str] = &["local-owner", "unavailable"];
const TRANSPORTS: &[&str] = &["lan", "lan_relay"];
const PAIRING_STATES: &[&str] = &["available", "requires_tls"];

pub const STATE_ERRORS: &[&str] = &[
    "invalid_configuration",
    "port_in_use",
    "bridge_module_missing",
    "registry_unreadable",
    "remote_relay_unavailable",
    "unknown",
];
const STATE_ERROR_DETAILS: &[&str] = &[
    "bridge_tls_options_invalid",
    "bridge_tls_material_unreadable",
    "bridge_start_failed",
    "bridge_request_failed",
    "node_runtime_unresolved",
    "bridge_host_absent",
    "host_lock_poisoned",
    "host_unavailable",
    "host_spawn_failed",
    "host_write_failed",
    "host_timeout",
    "host_exited",
    "host_frame_invalid",
    "host_cancelled",
    "shell_stopping",
];

/// `accessActivation`: a trial with a deadline, or a durable decision with none.
///
/// A trial requires a standing decision. "Off, and expiring" is not a state the
/// authority can be in, and a card that rendered it would show a countdown over
/// a transport nobody enabled.
fn validate_access_activation(value: Option<&Value>, access_enabled: bool) -> bool {
    let Some(Value::Object(activation)) = value else {
        return false;
    };
    if !has_exact_keys(activation, &["temporary", "expiresAt"], &[]) {
        return false;
    }
    match activation.get("temporary") {
        Some(Value::Bool(true)) => access_enabled && is_count(activation.get("expiresAt")),
        Some(Value::Bool(false)) => activation.get("expiresAt") == Some(&Value::Null),
        _ => false,
    }
}

/// The one scope a state read may name: this PC's own bridge to other PCs.
const STATE_SCOPE: &str = "local_pc";

pub fn local_pc_request(value: &Value) -> bool {
    value.as_object().is_some_and(|request| {
        request.len() == 1 && request.get("scope").and_then(Value::as_str) == Some(STATE_SCOPE)
    })
}

pub fn validate_state_result(object: &serde_json::Map<String, Value>, local_pcs: bool) -> bool {
    if object.get("ok") == Some(&Value::Bool(false))
        && object.get("error") == Some(&Value::String("unauthorized_sender".to_owned()))
    {
        return has_exact_keys(object, &["ok", "error"], &[]);
    }
    let required = [
        "ok",
        "status",
        // THE OWNER'S DECISION IS A FIELD, NOT AN INFERENCE. `status` describes
        // the transport; this describes whether remote access was chosen. A
        // blocked transport under a standing decision and a transport that is
        // simply off are different things to show and to offer.
        "accessEnabled",
        // WHETHER THAT DECISION IS A TRIAL, AND WHEN IT RUNS OUT. `enable` with
        // nothing paired is the owner trying the feature; the authority gives it
        // the pairing window and expires it itself. A field, not an inference:
        // "on with no device paired" is also what a revoked last phone looks
        // like, and that decision is durable.
        "accessActivation",
        // Which account the bridge may speak for — see the authority's
        // `delegation()`. Stated so the card can say "protected operations are
        // not available for this account" instead of promising a usable link.
        "delegation",
        "port",
        "endpoints",
        "deviceCount",
        "lastAuditAt",
        "transport",
        "boundHost",
        "pairing",
    ];
    if !has_exact_keys(object, &required, &["error", "errorDetail"]) {
        return false;
    }
    let Some(status) = object.get("status").and_then(Value::as_str) else {
        return false;
    };
    if object.get("accessEnabled").and_then(Value::as_bool).is_none()
        || !object
            .get("delegation")
            .and_then(Value::as_str)
            .is_some_and(|delegation| DELEGATIONS.contains(&delegation))
        || !validate_access_activation(
            object.get("accessActivation"),
            object.get("accessEnabled") == Some(&Value::Bool(true)),
        )
    {
        return false;
    }
    let failed = FAILED_STATUSES.contains(&status);
    if !STATUSES.contains(&status)
        || object.get("ok").and_then(Value::as_bool) != Some(!failed)
        || !object
            .get("port")
            .and_then(Value::as_u64)
            .is_some_and(|port| (1..=65_535).contains(&port))
        || !is_count(object.get("deviceCount"))
        || !object
            .get("transport")
            .and_then(Value::as_str)
            .is_some_and(|transport| TRANSPORTS.contains(&transport))
        || !(object.get("lastAuditAt") == Some(&Value::Null) || is_count(object.get("lastAuditAt")))
    {
        return false;
    }
    let bound = object.get("boundHost").and_then(Value::as_str);
    let pairing = object.get("pairing").and_then(Value::as_str);
    if !matches!(bound, Some("127.0.0.1" | "0.0.0.0"))
        || !pairing.is_some_and(|pairing| PAIRING_STATES.contains(&pairing))
        || !is_https_endpoints(object.get("endpoints"), true)
    {
        return false;
    }
    let endpoints_empty = object
        .get("endpoints")
        .and_then(Value::as_array)
        .is_some_and(Vec::is_empty);
    if status != "ready" && !endpoints_empty {
        return false;
    }
    // The PC listener (several PCs, phone access off) sits on 127.0.0.1 and
    // advertises nothing until a pairing window is open or a PC is paired;
    // on the LAN it must say so exactly as the phone listener does. A phone
    // listener read through this scope satisfies the same rule.
    if local_pcs {
        if bound == Some("127.0.0.1") && !endpoints_empty {
            return false;
        }
        if bound == Some("0.0.0.0") && (status != "ready" || pairing != Some("available") || endpoints_empty) {
            return false;
        }
    } else if pairing == Some("available")
        && (status != "ready" || bound != Some("0.0.0.0") || endpoints_empty)
    {
        return false;
    }
    if pairing == Some("requires_tls") && (!endpoints_empty || bound != Some("127.0.0.1")) {
        return false;
    }
    // An error belongs to exactly the two statuses that carry one: the terminal
    // `error` and the reversible `blocked`. A `disabled` bridge is not a failed
    // one and must not present a remedy.
    match object.get("error") {
        Some(Value::String(error))
            if failed && STATE_ERRORS.contains(&error.as_str()) => {}
        None if !failed => {}
        _ => return false,
    }
    match object.get("errorDetail") {
        Some(Value::String(detail))
            if object.contains_key("error") && STATE_ERROR_DETAILS.contains(&detail.as_str()) => {}
        None => {}
        _ => return false,
    }
    true
}

/// A success MUST state the decision it just made, in the direction it was
/// asked for.
///
/// The renderer switches the whole card on this value, so an `enable` that
/// answered `accessEnabled: false` (or said nothing) would leave the UI and the
/// transport disagreeing about whether remote access is on — which is exactly
/// the class of drift this lot exists to remove.
pub fn validate_access_result(object: &serde_json::Map<String, Value>, enabling: bool) -> bool {
    match object.get("ok").and_then(Value::as_bool) {
        Some(true) => {
            has_exact_keys(object, &["ok", "accessEnabled"], &[])
                && object.get("accessEnabled") == Some(&Value::Bool(enabling))
        }
        Some(false) => {
            has_exact_keys(object, &["ok", "error"], &[])
                && object
                    .get("error")
                    .and_then(Value::as_str)
                    .is_some_and(|error| ACCESS_ERRORS.contains(&error))
        }
        _ => false,
    }
}
