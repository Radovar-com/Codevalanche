//! The background prompt-queue dispatch's pure parts
//! (`workspacePromptQueueDispatchPreparation.ts`,
//! `buildCodevalancheDesktopBackgroundClaimId`,
//! `buildWorkspacePromptQueueClaimSettlementIdempotencyKey`).
//!
//! Preparation describes the captured request only; it grants no identity,
//! claim, policy or spawn permit. Which harness a driver may be executed by is
//! the Node registry's answer, captured into `harness_selection.json` by
//! scripts/fn3/queue-dispatch-oracle.mts.
use super::{ledger, queue};
use serde_json::{json, Map, Value};
use sha2::Digest;

pub const ATTACHMENT_MAX: usize = 12;

/// `listSelectableCodevalancheHarnessesForDriver(driverId).includes(harnessId)`,
/// answered by the harness registry owner.
pub fn selectable(driver_id: &str, harness_id: &str) -> bool {
    codevalanche_ai_connections::harness::selectable(driver_id, harness_id)
}

/// `prepareWorkspacePromptQueueDispatchRequest`.
pub fn prepare_dispatch(row: &Value) -> Result<Value, &'static str> {
    if row["delivery"]["state"] != "pending" {
        return Err("delivery_owned_or_unknown");
    }
    prepare_captured(row)
}
/// `prepareWorkspacePromptQueueClaimRecoveryRequest`: only the same durable claim.
pub fn prepare_claim_recovery(row: &Value, binding: &Value) -> Result<Value, &'static str> {
    if row["delivery"]["state"] != "claimed"
        || row["rowId"] != binding["rowId"]
        || row["snapshotSha256"] != binding["snapshotSha256"]
        || row["delivery"]["claimId"] != binding["claimId"]
        || row["delivery"]["claimantId"] != binding["claimantId"]
    {
        return Err("claim_recovery_binding_mismatch");
    }
    prepare_captured(row)
}

fn is_draft(id: &str) -> bool {
    crate::projection::js_trim(id) == "draft-new"
}

fn prepare_captured(row: &Value) -> Result<Value, &'static str> {
    if !queue::valid_payload_schema(&row["payload"]) {
        return Err("payload_invalid_or_materialization_unsupported");
    }
    let payload = ledger::parse("payload", &row["payload"]).map_err(|_| "payload_invalid_or_materialization_unsupported")?;
    if queue::payload_hash(&payload) != row["snapshotSha256"].as_str().unwrap_or("") {
        return Err("payload_hash_mismatch");
    }
    let conversation = payload["conversationId"].as_str().unwrap_or("");
    let materialized = row["materializedConversationId"].as_str();
    if conversation.is_empty() || (is_draft(conversation) && materialized.is_none_or(|m| m.is_empty() || is_draft(m))) {
        return Err("conversation_materialization_required");
    }
    let choice = &payload["modelChoice"];
    let harness = choice["harnessId"].as_str().filter(|h| !h.is_empty());
    if !harness.is_some_and(|h| selectable(choice["driverId"].as_str().unwrap_or(""), h)) {
        return Err("exact_model_harness_binding_required");
    }
    if super::queue_authority::requires_native_permission_selection(harness)
        && (payload["queuePayloadVersion"] != 2 || !payload["nativePermission"].is_object())
    {
        return Err("explicit_permission_rebind_required");
    }
    let attachments = payload["attachments"].as_array().cloned().unwrap_or_default();
    if attachments.iter().any(|a| {
        a["status"] != "ready" || a["id"].as_str().is_none_or(str::is_empty) || a["batchId"] != payload["attachmentBatchId"]
    }) {
        return Err("attachment_materialization_required");
    }
    let body = payload["body"].as_str().unwrap_or("");
    let Some(prompt) = queue::reference_prompt(body, &payload["references"]) else {
        return Err("reference_materialization_required");
    };
    let has_references = payload["references"].as_array().is_some_and(|r| !r.is_empty());
    let display = payload["displayBody"]
        .as_str()
        .map(crate::projection::js_trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(body);
    // `WorkspacePromptQueueCanonicalRunRequestSchema`, in its declaration order.
    let mut request = Map::new();
    if payload["queuePayloadVersion"] == 2 {
        request.insert("queuePayloadVersion".into(), json!(2));
        request.insert("nativePermission".into(), payload["nativePermission"].clone());
    }
    request.insert("prompt".into(), json!(if has_references { prompt.as_str() } else { body }));
    request.insert("displayPrompt".into(), json!(display));
    request.insert("submittedAt".into(), payload["createdAt"].clone());
    // "Automatic" names no model: the key stays out, as on a direct start.
    if let Some(model) = payload.get("modelId") {
        request.insert("modelId".into(), model.clone());
    }
    request.insert("modelChoice".into(), choice.clone());
    request.insert("reasoningEffort".into(), payload["reasoningEffort"].clone());
    for key in ["nativeParameter", "executionContext"] {
        if let Some(value) = payload.get(key).filter(|v| !v.is_null()) {
            request.insert(key.into(), value.clone());
        }
    }
    request.insert("mode".into(), payload["mode"].clone());
    if let Some(batch) = payload.get("attachmentBatchId").filter(|v| !v.is_null()) {
        request.insert("attachmentBatchId".into(), batch.clone());
    }
    let ids: Vec<Value> = attachments.iter().map(|a| a["id"].clone()).collect();
    request.insert("attachmentIds".into(), json!(ids));
    if let Some(revision) = payload.get("workspaceRevision").filter(|v| !v.is_null()) {
        request.insert("workspaceRevision".into(), revision.clone());
    }
    let request = Value::Object(request);
    let mut unique = std::collections::HashSet::new();
    let valid = request["prompt"].as_str().is_some_and(|s| !s.is_empty())
        && request["displayPrompt"].as_str().is_some_and(|s| !s.is_empty())
        && (request["modelId"].as_str().is_some_and(|s| !s.is_empty()) || choice["kind"] == "agent_default")
        && matches!(request["mode"].as_str(), Some("write" | "evaluate" | "plan" | "chat"))
        && ids.len() <= ATTACHMENT_MAX
        && ids.iter().all(|id| unique.insert(id.to_string()))
        && request.get("workspaceRevision").is_none_or(|r| r.as_str().is_some_and(|s| (1..=128).contains(&s.chars().count())));
    if valid {
        Ok(request)
    } else {
        Err("canonical_request_invalid")
    }
}

/// `buildCodevalancheDesktopBackgroundClaimId`: one row, one claim identity.
pub fn background_claim_id(workspace_id: &str, conversation_id: &str, row_id: &str, snapshot_sha256: &str, claimant_id: &str, actor: &str) -> String {
    let material = codevalanche_projects::fs::json_stringify(
        &json!(["codevalanche-desktop-background-claim/v1", workspace_id, conversation_id, row_id, snapshot_sha256, claimant_id, actor]),
        false,
    );
    format!("background_{:x}", sha2::Sha256::digest(material.as_bytes()))
}

/// `hashWorkspacePromptQueueKeyMaterial`: FNV-1a over UTF-16 units, then the length.
fn key_hash(value: &str) -> String {
    let mut hash: u32 = 0x811c9dc5;
    let mut length = 0usize;
    for unit in value.encode_utf16() {
        hash ^= u32::from(unit);
        hash = hash.wrapping_mul(0x01000193);
        length += 1;
    }
    format!("{hash:08x}{length:x}")
}
/// `buildWorkspacePromptQueueClaimSettlementIdempotencyKey`.
pub fn settlement_key(kind: &str, workspace_id: &str, conversation_id: &str, row_id: &str, claim_id: &str) -> String {
    let material = [workspace_id, conversation_id, &format!("{row_id}:{claim_id}")].join("\u{1}");
    format!("pqi_{kind}_{}", key_hash(&material))
}
