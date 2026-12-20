//! Quota request identity, replay policy and legacy format normalization.
use serde_json::Value;
use sha2::{Digest, Sha256};

pub fn checkpoint_id(workspace_id: &str, logical_scope_id: &str) -> String {
    let mut hash = Sha256::new();
    hash.update(workspace_id.as_bytes());
    hash.update([0]);
    hash.update(logical_scope_id.as_bytes());
    format!("csq_{:.40}", format!("{:x}", hash.finalize()))
}

pub fn resume_policy(
    exact_continuation: bool,
    prompt_accepted: bool,
    partial_output: bool,
    exact_request: bool,
    before: &Value,
    after: &Value,
) -> &'static str {
    if exact_continuation {
        return "continue_exact_inflight";
    }
    if exact_request
        && !prompt_accepted
        && !partial_output
        && before["status"] == "available"
        && after["status"] == "available"
        && before["sha256"].is_string()
        && before["sha256"] == after["sha256"]
    {
        "redispatch_same_request"
    } else {
        "user_review_required"
    }
}

pub fn canonical_request(value: &Value) -> Value {
    fn normalize(format: &str) -> Option<String> {
        let known = [
            "workspace-subscription-quota-checkpoint/v1",
            "workspace-subscription-quota-pointer/v1",
            "workspace-subscription-quota-event/v1",
            "workspace-subscription-quota-wal/v1",
            "workspace-subscription-quota-anchor/v1",
            "workspace-subscription-quota-authority/v1",
            "workspace-subscription-quota-request/v1",
            "workspace-subscription-quota-provider-receipt/v1",
            "workspace-subscription-quota-readiness/v1",
            "subscription-quota-readiness-evidence/v1",
            "workspace-subscription-quota-terminal-receipt/v1",
            "desktop-agent-run-quota-request/v1",
        ];
        let suffix = format.strip_prefix("creator-")?;
        known
            .contains(&suffix)
            .then(|| format!("codevalanche-{suffix}"))
    }
    let mut result = value.clone();
    if !result.is_object() {
        return result;
    }
    if let Some(format) = result["format"].as_str().and_then(normalize) {
        result["format"] = serde_json::json!(format);
    }
    if result["logicalRequest"].is_object() {
        if let Some(format) = result["logicalRequest"]["format"]
            .as_str()
            .and_then(normalize)
        {
            result["logicalRequest"]["format"] = serde_json::json!(format);
        }
    }
    result
}
