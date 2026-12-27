//! Tauri command adapters for safe reset, secrets and sidecar state.
//!
//! Contract: `lib/desktop/host-contract/codevalancheDesktopHostSecurityStateSchemas.ts`.
//! Injected authorities, all unchanged:
//!   * `safe-reset.cjs` — the plan/apply authority. The adapter never deletes
//!     anything and never builds a plan; it forwards a request and refuses an
//!     apply whose confirmed plan id is not a plan id.
//!   * `secrets-ipc.cjs` — the encrypted local store. Write-only by design: the
//!     adapter refuses any answer that carries a secret VALUE back.
//!   * `sidecar-runtime.cjs` — the supervised sidecar's own state.
//!
//! The apply path is the one place where an adapter bug is destructive, so its
//! binding is checked twice: the request must name a 64-hex plan id, and the
//! report must be for the plan that was confirmed.

use serde_json::Value;

#[path = "connections_contract.rs"]
mod connections_contract;

use super::validation::{
    array_field, bounded_string, empty_request, enum_field, exact_object,
    is_canonical_absolute_path, Checked, Refusal,
};

pub const PATHS: &[&str] = &[
    "safeReset.apply",
    "safeReset.preview",
    "secrets.connectionActivate",
    "secrets.connectionCreate",
    "secrets.connectionDelete",
    "secrets.connectionDiscard",
    "secrets.connectionPrepare",
    "secrets.connectionsList",
    "secrets.delete",
    "secrets.list",
    "secrets.set",
    "sidecar.getState",
    "sidecar.onEvent",
];

const REQUEST_INVALID: &str = "safe_reset_request_invalid";
const SECRET_REQUEST_INVALID: &str = "unknown_provider";
const RESULT_INVALID: &str = "security_state_result_invalid";
/// `MAX_RESET_SELECTED_PATHS` in the contract module.
const MAX_SELECTED_PATHS: usize = 500;
const MAX_SECRET_VALUE: usize = 8_192;

/// The providers a key may be saved for are the KEY STORE's list
/// (`authorities::secrets_store::PROVIDER_ENV_VARS`), never a second copy here:
/// a private list of 8 refused Groq and Meta keys after the store grew to 10
/// (RS-01, audit 26 Sep).
fn is_known_provider(provider: &str) -> bool {
    super::authorities::secrets_store::is_provider_id(provider)
}

// Wire ceiling for diagnostic counters, independent of the supervisor policy.
const MAX_SIDECAR_RESTARTS: i64 = 100;
const SIDECAR_STATUSES: &[&str] = &["starting", "healthy", "restarting", "dead", "stopped"];
const SIDECAR_REASONS: &[&str] = &[
    "startup",
    "ready",
    "process_exit",
    "provider_secret_change",
    "restart_limit_reached",
    "restart_failed",
    "shutdown",
    "runtime_failure",
];
const PROXY_STATES: &[&str] = &[
    "authenticated",
    "ready",
    "unauthenticated",
    "stopped",
    "unknown",
];
const IDENTITY_MODES: &[&str] = &["local_owner", "accounts", "unknown"];
const SESSION_STATES: &[&str] = &["present", "absent", "unknown"];
const SIDECAR_ERRORS: &[&str] = &[
    "unauthorized_sender",
    "sidecar_state_unavailable",
    "host_authority_unavailable",
];

pub trait SecurityStateAuthority {
    fn invoke(&self, path: &str, request: &Value) -> Value;
}

fn is_plan_id(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
}

fn validate_selected_paths(object: &serde_json::Map<String, Value>) -> Checked<()> {
    let entries = array_field(
        object,
        "selectedProjectPaths",
        MAX_SELECTED_PATHS,
        REQUEST_INVALID,
    )?;
    let mut seen: Vec<String> = Vec::with_capacity(entries.len());
    for entry in entries {
        let Some(text) = entry.as_str() else {
            return Err(Refusal(REQUEST_INVALID));
        };
        if !is_canonical_absolute_path(text) {
            return Err(Refusal(REQUEST_INVALID));
        }
        // Windows path identity: the same directory named twice is one target,
        // and a caller that sends it twice is a caller who miscounted.
        let identity = text.replace('/', "\\").to_lowercase();
        if seen.contains(&identity) {
            return Err(Refusal(REQUEST_INVALID));
        }
        seen.push(identity);
    }
    Ok(())
}

pub fn validate_request(path: &str, request: &Value) -> Checked<()> {
    if connections_contract::is_path(path) {
        return connections_contract::validate_request(path, request);
    }
    match path {
        "secrets.list" | "sidecar.getState" | "sidecar.onEvent" => {
            empty_request(request, REQUEST_INVALID)
        }
        "safeReset.preview" => {
            let object = exact_object(request, &["selectedProjectPaths"], &[], REQUEST_INVALID)?;
            validate_selected_paths(object)
        }
        "safeReset.apply" => {
            let object = exact_object(
                request,
                &["selectedProjectPaths", "confirmedPlanId"],
                &[],
                REQUEST_INVALID,
            )?;
            validate_selected_paths(object)?;
            match object.get("confirmedPlanId").and_then(Value::as_str) {
                // An apply with no plan behind it is a delete nobody previewed.
                Some(plan_id) if is_plan_id(plan_id) => Ok(()),
                _ => Err(Refusal(REQUEST_INVALID)),
            }
        }
        "secrets.set" => {
            let object = exact_object(
                request,
                &["providerId", "value"],
                &[],
                SECRET_REQUEST_INVALID,
            )?;
            match object.get("providerId").and_then(Value::as_str) {
                Some(provider) if is_known_provider(provider) => {}
                _ => return Err(Refusal(SECRET_REQUEST_INVALID)),
            }
            let value = bounded_string(object, "value", MAX_SECRET_VALUE, "empty_secret")?;
            // The store trims before it writes; a key that only becomes valid
            // after trimming is not the key the user pasted.
            if value.trim() != value {
                return Err(Refusal("empty_secret"));
            }
            Ok(())
        }
        "secrets.delete" => {
            // The preload sends the provider id BARE on this channel.
            match request.as_str() {
                Some(provider) if is_known_provider(provider) => Ok(()),
                _ => Err(Refusal(SECRET_REQUEST_INVALID)),
            }
        }
        _ => Err(Refusal(REQUEST_INVALID)),
    }
}

pub fn validate_response(path: &str, request: &Value, response: &Value) -> Checked<()> {
    if connections_contract::is_path(path) {
        return connections_contract::validate_response(path, request, response);
    }
    let Some(object) = response.as_object() else {
        return Err(Refusal(RESULT_INVALID));
    };
    match path {
        "safeReset.apply" => {
            if object.get("ok").and_then(Value::as_bool) != Some(true) {
                return Ok(());
            }
            let report = object
                .get("report")
                .and_then(Value::as_object)
                .ok_or(Refusal(RESULT_INVALID))?;
            let confirmed = request
                .get("confirmedPlanId")
                .and_then(Value::as_str)
                .unwrap_or_default();
            // The report must be for the plan the user confirmed. A report for a
            // different plan describes deletions nobody approved.
            if report.get("planId").and_then(Value::as_str) != Some(confirmed) {
                return Err(Refusal(RESULT_INVALID));
            }
            Ok(())
        }
        "secrets.set" | "secrets.delete" | "secrets.list" => {
            // Write-only bridge: a key value has never come back and never will.
            if response_mentions_secret_value(response) {
                return Err(Refusal(RESULT_INVALID));
            }
            Ok(())
        }
        "sidecar.getState" | "sidecar.onEvent" => {
            if object.contains_key("ok") {
                let failure = exact_object(response, &["ok", "error"], &[], RESULT_INVALID)?;
                if failure.get("ok").and_then(Value::as_bool) != Some(false) {
                    return Err(Refusal(RESULT_INVALID));
                }
                enum_field(failure, "error", SIDECAR_ERRORS, RESULT_INVALID)?;
                return Ok(());
            }
            let object = exact_object(
                response,
                &[
                    "status",
                    "restartAttempt",
                    "maxRestarts",
                    "reason",
                    "proxyState",
                    "identityMode",
                    "sessionState",
                ],
                &[],
                RESULT_INVALID,
            )?;
            enum_field(object, "status", SIDECAR_STATUSES, RESULT_INVALID)?;
            enum_field(object, "reason", SIDECAR_REASONS, RESULT_INVALID)?;
            enum_field(object, "proxyState", PROXY_STATES, RESULT_INVALID)?;
            enum_field(object, "identityMode", IDENTITY_MODES, RESULT_INVALID)?;
            enum_field(object, "sessionState", SESSION_STATES, RESULT_INVALID)?;
            let attempt = object.get("restartAttempt").and_then(Value::as_i64);
            let maximum = object.get("maxRestarts").and_then(Value::as_i64);
            match (attempt, maximum) {
                // A state reporting more restarts than its own ceiling is a
                // state the restart limit is no longer governing.
                (Some(attempt), Some(maximum)) if attempt >= 0 && attempt <= maximum && maximum <= MAX_SIDECAR_RESTARTS => Ok(()),
                _ => Err(Refusal(RESULT_INVALID)),
            }
        }
        _ => Ok(()),
    }
}

/// A secret ref (`codevalanche-secret://<provider>`) is metadata and is allowed.
/// A `value`, `secret` or `apiKey` field is the thing this bridge exists to keep
/// on one side of the boundary.
fn response_mentions_secret_value(value: &Value) -> bool {
    match value {
        Value::Object(object) => {
            object
                .keys()
                .any(|key| matches!(key.as_str(), "value" | "secret" | "apiKey" | "plaintext"))
                || object.values().any(response_mentions_secret_value)
        }
        Value::Array(entries) => entries.iter().any(response_mentions_secret_value),
        _ => false,
    }
}

pub fn dispatch<A: SecurityStateAuthority>(authority: &A, path: &str, request: &Value) -> Value {
    if let Err(refusal) = validate_request(path, request) {
        return refusal.to_value();
    }
    let response = authority.invoke(path, request);
    match validate_response(path, request, &response) {
        Ok(()) => response,
        Err(refusal) => refusal.to_value(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    struct StubAuthority(Value);

    impl SecurityStateAuthority for StubAuthority {
        fn invoke(&self, _path: &str, _request: &Value) -> Value {
            self.0.clone()
        }
    }

    fn plan_id() -> String {
        "a".repeat(64)
    }

    #[test]
    fn the_adapter_covers_all_seven_security_state_methods() {
        // Six instance operations extend the seven existing security-state methods.
        assert_eq!(PATHS.len(), 13);
    }

    #[test]
    fn connections_requests_bind_an_instance_without_allowing_policy_or_reference_injection() {
        let id = "cvconn_123e4567-e89b-42d3-a456-426614174000";
        let request = json!({"connectionId":id,"expectedRevision":0,"expectedActivationId":null,
            "patch":{"enabledForNewRuns":true},"secret":{"operation":"set","value":"synthetic-only"}});
        assert!(validate_request("secrets.connectionPrepare", &request).is_ok());
        for bad in [
            json!({"connectionId":id,"expectedRevision":0,"expectedActivationId":null,"patch":{"policyId":"ambient"},"secret":{"operation":"preserve"}}),
            json!({"connectionId":id,"expectedRevision":0,"expectedActivationId":null,"patch":{},"secret":{"operation":"set","value":"***"}}),
            json!({"connectionId":id,"expectedRevision":0,"expectedActivationId":null,"patch":{},"secret":{"operation":"preserve","credentialRef":{"credentialId":"foreign","version":"one"}}}),
            json!({"connectionId":"openai","expectedRevision":0,"expectedActivationId":null,"patch":{},"secret":{"operation":"clear"}}),
        ] { assert!(validate_request("secrets.connectionPrepare", &bad).is_err(), "accepted {bad}"); }
    }

    #[test]
    fn connections_response_refuses_raw_errors_and_cross_instance_receipts() {
        let id = "cvconn_123e4567-e89b-42d3-a456-426614174000";
        let request = json!({"connectionId":id,"expectedRevision":0,"expectedActivationId":null,"patch":{},"secret":{"operation":"preserve"}});
        let good = json!({"ok":true,"connectionId":id,"mutationId":"mutation_one","baseRevision":0,"preparedRevision":1});
        assert!(validate_response("secrets.connectionPrepare", &request, &good).is_ok());
        for bad in [
            json!({"ok":false,"error":"Bearer must-not-cross"}),
            json!({"ok":false,"error":"connection_store_invalid","detail":"must-not-cross"}),
            json!({"ok":true,"connectionId":"cvconn_223e4567-e89b-42d3-a456-426614174000","mutationId":"mutation_one","baseRevision":0,"preparedRevision":1}),
            json!({"ok":true,"connectionId":id,"mutationId":"mutation_one","baseRevision":0,"preparedRevision":1,"plaintext":"must-not-cross"}),
        ] { assert!(validate_response("secrets.connectionPrepare", &request, &bad).is_err(), "accepted {bad}"); }
    }

    #[test]
    fn connections_future_config_metadata_is_visible_without_a_false_active_binding() {
        let row=json!({"connectionId":"cvconn_123e4567-e89b-42d3-a456-426614174000","providerId":"openai","label":"Future config","configRevision":9,"credentialRef":null,"activation":null,"configurationState":"unsupported_version","mutationState":"idle","createdAt":"2026-10-20T00:00:00Z","updatedAt":"2026-10-20T00:00:00Z"});
        assert!(validate_response("secrets.connectionsList",&Value::Null,&json!({"ok":true,"connections":[row.clone()]})).is_ok());
        for (field,value) in [("configurationState",json!("current")),("credentialRef",json!({"credentialId":"foreign","version":"one"})),("activation",json!({"policyId":"future"})),("privateConfig",json!({"secret":"must-not-cross"}))]{
            let mut hostile=row.clone();hostile[field]=value;
            assert!(validate_response("secrets.connectionsList",&Value::Null,&json!({"ok":true,"connections":[hostile]})).is_err(),"accepted wrong {field}");
        }
    }

    #[test]
    fn an_apply_with_no_confirmed_plan_never_reaches_the_authority() {
        assert!(validate_request(
            "safeReset.apply",
            &json!({ "selectedProjectPaths": ["C:\\work\\repo"], "confirmedPlanId": plan_id() })
        )
        .is_ok());
        for hostile in [
            json!({ "selectedProjectPaths": [], "confirmedPlanId": "" }),
            json!({ "selectedProjectPaths": [], "confirmedPlanId": "not-a-plan" }),
            json!({ "selectedProjectPaths": [], "confirmedPlanId": "A".repeat(64) }),
            json!({ "selectedProjectPaths": [] }),
            json!({ "selectedProjectPaths": ["C:\\work\\..\\Windows"], "confirmedPlanId": plan_id() }),
            json!({ "selectedProjectPaths": ["C:\\work", "C:/WORK"], "confirmedPlanId": plan_id() }),
            json!({ "selectedProjectPaths": ["relative"], "confirmedPlanId": plan_id() }),
        ] {
            assert!(
                validate_request("safeReset.apply", &hostile).is_err(),
                "accepted {hostile}"
            );
        }
    }

    #[test]
    fn a_report_for_a_different_plan_is_refused() {
        let request = json!({ "selectedProjectPaths": [], "confirmedPlanId": plan_id() });
        let honest = json!({
            "ok": true,
            "report": { "schemaVersion": 1, "planId": plan_id(), "completed": true,
                        "removed": [], "preserved": [], "refused": [] }
        });
        assert_eq!(
            dispatch(&StubAuthority(honest.clone()), "safeReset.apply", &request),
            honest
        );
        let other_plan = json!({
            "ok": true,
            "report": { "schemaVersion": 1, "planId": "b".repeat(64), "completed": true,
                        "removed": [], "preserved": [], "refused": [] }
        });
        assert_eq!(
            dispatch(&StubAuthority(other_plan), "safeReset.apply", &request)["ok"],
            json!(false)
        );
    }

    /// RS-01 (audit 26 Sep): the gatekeeper kept its own list of 8 providers
    /// while the key store (and the Studio) grew to 10, so a Groq key (dictation)
    /// or a Meta key was refused as `unknown_provider` before the store ran.
    #[test]
    fn every_provider_the_key_store_accepts_passes_the_gatekeeper() {
        for (provider, _) in crate::commands::authorities::secrets_store::PROVIDER_ENV_VARS {
            assert!(
                validate_request("secrets.set", &json!({ "providerId": provider, "value": "k-1" }))
                    .is_ok(),
                "secrets.set refused {provider}"
            );
            assert!(
                validate_request("secrets.delete", &json!(provider)).is_ok(),
                "secrets.delete refused {provider}"
            );
        }
    }

    #[test]
    fn the_secret_bridge_stays_write_only() {
        assert!(validate_request(
            "secrets.set",
            &json!({ "providerId": "anthropic", "value": "sk-live" })
        )
        .is_ok());
        assert!(validate_request("secrets.delete", &json!("anthropic")).is_ok());
        for hostile in [
            json!({ "providerId": "unknown", "value": "x" }),
            json!({ "providerId": "anthropic", "value": " sk-live " }),
            json!({ "providerId": "anthropic", "value": "" }),
            json!({ "providerId": "anthropic" }),
            json!({ "providerId": "anthropic", "value": "x", "echo": true }),
        ] {
            assert!(
                validate_request("secrets.set", &hostile).is_err(),
                "accepted {hostile}"
            );
        }
        for hostile in [
            json!("constructor"),
            json!({ "providerId": "anthropic" }),
            Value::Null,
        ] {
            assert!(
                validate_request("secrets.delete", &hostile).is_err(),
                "accepted {hostile}"
            );
        }

        let leaking =
            json!({ "ok": true, "secrets": [{ "providerId": "anthropic", "value": "sk-live" }] });
        assert_eq!(
            dispatch(&StubAuthority(leaking), "secrets.list", &Value::Null)["ok"],
            json!(false)
        );
        let metadata_only = json!({
            "ok": true,
            "secrets": [{
                "providerId": "anthropic", "envVar": "ANTHROPIC_API_KEY",
                "ref": { "uri": "codevalanche-secret://anthropic", "backend": "encrypted_local" },
                "createdAt": Value::Null
            }]
        });
        assert_eq!(
            dispatch(
                &StubAuthority(metadata_only.clone()),
                "secrets.list",
                &Value::Null
            ),
            metadata_only
        );
    }

    #[test]
    fn a_sidecar_state_past_its_own_restart_ceiling_is_refused() {
        let honest = json!({
            "status": "healthy", "restartAttempt": 1, "maxRestarts": 3, "reason": "ready",
            "proxyState": "authenticated", "identityMode": "accounts", "sessionState": "present"
        });
        assert_eq!(
            dispatch(
                &StubAuthority(honest.clone()),
                "sidecar.getState",
                &Value::Null
            ),
            honest
        );
        for hostile in [
            json!({ "status": "healthy", "restartAttempt": 4, "maxRestarts": 3, "reason": "ready" }),
            json!({ "status": "exploded", "restartAttempt": 0, "maxRestarts": 3, "reason": "ready" }),
            json!({ "status": "healthy", "restartAttempt": -1, "maxRestarts": 3, "reason": "ready" }),
            json!({
                "status": "healthy", "restartAttempt": 0, "maxRestarts": 0, "reason": "sidecar_running",
                "proxyState": "authenticated", "identityMode": "accounts", "sessionState": "present"
            }),
            json!({
                "status": "healthy", "restartAttempt": 0, "maxRestarts": 0, "reason": "ready",
                "proxyState": "authenticated", "identityMode": "accounts", "sessionState": "present",
                "launchToken": "must-not-cross"
            }),
        ] {
            assert_eq!(
                dispatch(
                    &StubAuthority(hostile.clone()),
                    "sidecar.getState",
                    &Value::Null
                )["ok"],
                json!(false),
                "accepted {hostile}"
            );
        }
        // The sender refusal keeps its own shape.
        let refusal = json!({ "ok": false, "error": "unauthorized_sender" });
        assert_eq!(
            dispatch(
                &StubAuthority(refusal.clone()),
                "sidecar.getState",
                &Value::Null
            ),
            refusal
        );
        for leaking_error in ["Bearer must-not-cross", "abcdef0123456789abcdef0123456789"] {
            let refused = dispatch(
                &StubAuthority(json!({ "ok": false, "error": leaking_error })),
                "sidecar.getState",
                &Value::Null,
            );
            assert_eq!(refused["error"], json!(RESULT_INVALID));
        }
    }
}
