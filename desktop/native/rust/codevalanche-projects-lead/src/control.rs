//! `validateCodevalancheProjectsControlEvent` and
//! `validateCodevalancheRunLeaseGrantPayload`: the project domain of the
//! agent journal's whole-log validation. Rules, order and strings are Node's.
use crate::canonical::{control_stream_id, is_control_kind};
use crate::js;
use serde_json::Value;

/// `ProjectControlCursor`: what a valid record leaves for the next one.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Cursor {
    pub revision: f64,
    pub controller_term: f64,
}
/// A valid record's cursor plus its operation identity.
#[derive(Debug, Clone, PartialEq)]
pub struct Accepted {
    pub cursor: Cursor,
    pub operation_id: String,
    pub request_hash: String,
}
/// `{ errors, record? }`: the record is returned only when there is no error.
pub fn validate_event(
    event: &Value,
    previous: Option<Cursor>,
    operation_seen: impl Fn(&str) -> bool,
) -> (Vec<String>, Option<Accepted>) {
    let mut errors = Vec::new();
    let kind = event.get("kind").and_then(Value::as_str).unwrap_or("");
    if !is_control_kind(kind) {
        return (vec!["mixed_native_project_domain".into()], None);
    }
    let seq = js::to_string_opt(event.get("seq"));
    if !matches!(event.get("payloadV"), Some(v) if v.as_f64() == Some(1.0)) {
        errors.push(format!(
            "unsupported_payload_version:{kind}:{}",
            js::to_string_opt(event.get("payloadV"))
        ));
    }
    if !js::truthy(event.get("ts")) {
        errors.push(format!("missing_ts:{seq}"));
    }
    if previous.is_none() && kind != "project.created" {
        errors.push("first_event_must_be_project_created".into());
    }
    if previous.is_some() && kind == "project.created" {
        errors.push("duplicate_project_created".into());
    }
    let record = match event.get("payload") {
        Some(v @ (Value::Object(_) | Value::Array(_))) => v,
        _ => {
            errors.push("project_control_invalid_payload".into());
            return (errors, None);
        }
    };
    match control_stream_id(record.get("scope")) {
        Ok(id) if event.get("runId").and_then(Value::as_str) == Some(id.as_str()) => {}
        Ok(_) => errors.push("project_control_scope_mismatch".into()),
        Err(_) => errors.push("project_control_invalid_scope".into()),
    }
    for (field, name) in [
        ("revision", "revision"),
        ("expectedRevision", "expectedRevision"),
        ("controllerTerm", "controllerTerm"),
        ("expectedControllerTerm", "expectedControllerTerm"),
    ] {
        let v = record.get(field);
        if !js::safe_integer(v) || v.and_then(Value::as_f64).is_some_and(|x| x < 0.0) {
            errors.push(format!("project_control_invalid_{name}"));
        }
    }
    let prim = |k: &str| js::Prim::of(record.get(k));
    if !prim("expectedRevision").strict_eq(&js::Prim::Num(previous.map_or(0.0, |p| p.revision))) {
        errors.push("project_control_stale_revision".into());
    }
    if !prim("revision").strict_eq(&js::plus_one(record.get("expectedRevision"))) {
        errors.push("project_control_invalid_revision".into());
    }
    if !prim("expectedControllerTerm").strict_eq(&js::Prim::Num(previous.map_or(0.0, |p| p.controller_term))) {
        errors.push("project_control_stale_term".into());
    }
    let term = prim("controllerTerm");
    let term_ok = match previous {
        Some(p) => {
            term.strict_eq(&js::Prim::Num(p.controller_term))
                || term.strict_eq(&js::Prim::Num(p.controller_term + 1.0))
        }
        None => term.strict_eq(&js::Prim::Num(1.0)),
    };
    if !term_ok {
        errors.push("project_control_invalid_term".into());
    }
    let operation = record.get("operationId");
    if !js::nonempty(operation) {
        errors.push("project_control_invalid_operation".into());
    } else if operation_seen(operation.and_then(Value::as_str).unwrap_or_default()) {
        errors.push("project_control_duplicate_operation".into());
    }
    let hash_ok = record
        .get("requestHash")
        .and_then(Value::as_str)
        .is_some_and(|h| h.len() == 64 && h.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')));
    if !hash_ok {
        errors.push("project_control_invalid_request_hash".into());
    }
    if !matches!(record.get("data"), Some(Value::Object(_))) {
        errors.push("project_control_data_not_json".into());
    }
    if let Some(grant) = record.get("leaseGrant") {
        errors.extend(lease_grant_errors(grant, &seq));
        if grant.get("reason").and_then(Value::as_str) != Some("takeover") || previous.is_none() {
            errors.push("project_control_invalid_lease_takeover".into());
        }
    }
    if !errors.is_empty() {
        return (errors, None);
    }
    let number = |k: &str| record[k].as_f64().unwrap_or_default();
    (
        errors,
        Some(Accepted {
            cursor: Cursor { revision: number("revision"), controller_term: number("controllerTerm") },
            operation_id: record["operationId"].as_str().unwrap_or_default().to_owned(),
            request_hash: record["requestHash"].as_str().unwrap_or_default().to_owned(),
        }),
    )
}
/// `validateCodevalancheRunLeaseGrantPayload(payload, seq)`.
pub fn lease_grant_errors(grant: &Value, seq: &str) -> Vec<String> {
    if !matches!(grant, Value::Object(_) | Value::Array(_)) {
        return vec![format!("invalid_codevalanche_run_lease_grant:{seq}")];
    }
    let mut errors = Vec::new();
    for (key, code) in [
        ("ownerId", "missing_lease_owner"),
        ("acquiredAt", "missing_lease_acquired_at"),
        ("heartbeatAt", "missing_lease_heartbeat_at"),
        ("expiresAt", "missing_lease_expires_at"),
    ] {
        if !js::nonempty(grant.get(key)) {
            errors.push(format!("{code}:{seq}"));
        }
    }
    let reason = grant.get("reason");
    let reason_text = if js::truthy(reason) { js::to_string_opt(reason) } else { String::new() };
    if !["acquired", "renewed", "takeover"].contains(&reason_text.as_str()) {
        errors.push(format!("invalid_lease_reason:{seq}"));
    }
    if reason.and_then(Value::as_str) == Some("takeover") && !js::nonempty(grant.get("previousOwnerId")) {
        errors.push(format!("missing_takeover_previous_owner:{seq}"));
    }
    errors
}
