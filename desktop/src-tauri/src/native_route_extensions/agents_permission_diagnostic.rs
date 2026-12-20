//! Bounded observation of the native permission catalog handler's response.
//! The outer ingress can still refuse a request before or after dispatch.
//! Its existing `native_route_refused` log covers that boundary, including
//! capacity expiry (504) and `native_route_unavailable` refusals (503).
use codevalanche_agent_runtime::http::{metadata::service::MetadataResponse, AgentRequest};
use codevalanche_ai_connections::harness::{classify_selection, trim_ecma};
use serde_json::{json, Value};

const MAX_DIAGNOSTIC_JSON_BYTES: usize = 4096;
const REASONS: &[&str] = &[
    "workspace_root_required",
    "workspace_root_not_authorized",
    "codevalanche_agent_run_caller_required",
    "native_workspace_unavailable",
    "native_metadata_unavailable",
    "native_metadata_invalid",
    "native_metadata_harness_unavailable",
    "native_metadata_launch_unavailable",
    "native_metadata_containment_unverified",
    "native_command_metadata_unavailable",
    "native_connection_unavailable",
    "exact_native_account_unavailable",
    "native_account_home_missing",
    "native_account_home_stale",
    "native_account_credentials_stale",
    "native_credentials_stale",
    "native_credential_generation_missing",
    "native_executable_unavailable",
    "native_executable_stale",
    "native_path_unrepresentable",
    "permission_binding_unavailable",
    "permission_binding_changed",
    "permission_cache_unavailable",
    "permission_discovery_busy",
    "permission_discovery_cancelled",
    "permission_discovery_superseded",
    "permission_discovery_unavailable",
    "codex_permissions_unavailable",
    "claude_permission_discovery_unavailable",
    "gemini_permission_discovery_unavailable",
    // The Codex account binding's own codes (FN-2's `codex_home`).
    "codex_cli_not_signed_in",
    "native_codex_home_unavailable",
];

/// A fixed code name from the runtime's sources: this list, or the table of
/// every code a run can fail with. Anything else (a value that is not one of
/// our names) is logged as `other`.
fn known_reason(code: &str) -> Option<&'static str> {
    REASONS.iter().copied().find(|known| *known == code).or_else(|| {
        codevalanche_agent_runtime::runtime::failure_classes::TABLE
            .iter()
            .map(|(known, _)| *known)
            .find(|known| *known == code)
    })
}

fn bounded_json(bytes: &[u8]) -> Value {
    if bytes.len() > MAX_DIAGNOSTIC_JSON_BYTES {
        return Value::Null;
    }
    serde_json::from_slice(bytes).unwrap_or(Value::Null)
}

pub(super) fn refusal(request: &AgentRequest, response: &MetadataResponse) -> Option<Value> {
    if request.method != "GET"
        || request.path != "/api/codevalanche-desktop/permissions"
        || !(400..600).contains(&response.status)
        || request
            .query
            .get("part")
            .is_some_and(|part| part == "harness-mode")
    {
        return None;
    }
    let query = |key: &str| {
        request
            .query
            .get(key)
            .map(|value| trim_ecma(value))
            .unwrap_or("")
    };
    let choice = bounded_json(query("modelChoice").as_bytes());
    let model = classify_selection(query("modelId"));
    // The modelChoice payload is observed here only. The permission owner
    // still resolves the actual metadata binding from its own route inputs.
    let driver = match choice["driverId"]
        .as_str()
        .or_else(|| model.qualified_driver())
    {
        Some("codex") => "codex",
        Some("anthropic-cli") => "anthropic-cli",
        Some("gemini") => "gemini",
        Some("creator-local") => "creator-local",
        Some("zai-plan") => "zai-plan",
        Some(_) => "other",
        None => "none",
    };
    let harness = match query("harnessId") {
        "codex" => "codex",
        "claude-code" => "claude-code",
        "gemini-cli" => "gemini-cli",
        "zcode" => "zcode",
        "" => "none",
        _ => "other",
    };
    let connection = query("connectionId");
    let connection_class = if connection.is_empty() {
        "none"
    } else if connection.starts_with("cvconn_") {
        "configured"
    } else if connection.len() == 32
        && connection
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    {
        "legacy_hex"
    } else {
        "other"
    };
    let payload = bounded_json(&response.body);
    let reason = payload["error"]
        .as_str()
        .and_then(known_reason)
        .unwrap_or("other");
    Some(json!({
        "phase": "native_handler_response",
        "status": response.status,
        "driver": driver,
        "harness": harness,
        "connectionClass": connection_class,
        "sourceReferencePresent": choice["options"]["nativeSourceRef"].as_str().is_some_and(|value| !value.is_empty()),
        "boot": request.query.get("boot").is_some_and(|boot| boot == "1"),
        "reason": reason,
    }))
}
