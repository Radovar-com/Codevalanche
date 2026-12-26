//! `readCodevalancheCanonicalAcceptedMaterialHistory`: the conversation's
//! accepted materials read from the initialized, verified run journals, not UI
//! rows or a claimed receipt. Same `{ records, issues }` JSON as Node.
use super::super::accepted_material::{input_digest, normalize_identity};
use super::handoff_sources::RunLog;
use crate::{AgentError, AgentResult};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};

/// `AcceptedMaterialHistoryIdentity`.
pub struct MaterialIdentity {
    pub tenant_id: String,
    pub user_id: String,
    pub workspace_id: String,
    pub conversation_id: String,
    pub workspace_root_ref: String,
}

const SCOPE_KEYS: [&str; 12] = [
    "tenantId",
    "userId",
    "workspaceId",
    "conversationId",
    "runId",
    "messageId",
    "batchId",
    "driverId",
    "modelId",
    "connectionId",
    "harnessId",
    "harnessConnectionId",
];

fn sha(bytes: impl AsRef<[u8]>) -> String {
    format!("{:x}", Sha256::digest(bytes.as_ref()))
}
fn utf16(s: &str) -> usize {
    s.encode_utf16().count()
}
fn hex64(v: &Value) -> bool {
    v.as_str().is_some_and(|s| {
        s.len() == 64
            && s.bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    })
}
fn issue(run_id: &str, message_id: Option<&Value>, reason: &str) -> Value {
    json!({"runId":run_id,"messageId":message_id.cloned().unwrap_or(Value::Null),"reason":reason})
}

/// `captureCodevalancheAcceptedAttachmentScope`: the fixed-order scope, or
/// `None` where Node throws `attachment_scope_invalid`.
pub(crate) fn capture_scope(scope: &Value) -> Option<Value> {
    let mut captured = Map::new();
    for key in SCOPE_KEYS {
        let value = scope.get(key).cloned().unwrap_or(Value::Null);
        // "Automatic" names no model, and says so.
        if value.is_null() && (key == "harnessConnectionId" || key == "modelId" && scope.get(key).is_some()) {
            captured.insert(key.into(), value);
            continue;
        }
        let ok = value
            .as_str()
            .is_some_and(|s| !s.is_empty() && s.trim() == s && utf16(s) <= 512);
        if !ok {
            return None;
        }
        captured.insert(key.into(), value);
    }
    Some(Value::Object(captured))
}

fn safe_size(v: &Value) -> bool {
    v.as_f64()
        .is_some_and(|n| n.fract() == 0.0 && (0.0..=10.0 * 1024.0 * 1024.0).contains(&n))
}

/// `matchesCodevalancheAcceptedAttachmentReceipt` for the reader's own
/// receipt (`scope` and `snapshotDigest` taken from the snapshot itself).
pub(crate) fn matches_receipt(snapshot: &Value) -> bool {
    receipt_scope(snapshot).is_some()
}

fn receipt_scope(snapshot: &Value) -> Option<Value> {
    let files = snapshot["attachments"].as_array()?;
    let scope = capture_scope(&snapshot["scope"])?;
    let mut ids = std::collections::HashSet::new();
    let files_ok = files.iter().all(|file| {
        let mime = file["mimeType"].as_str().unwrap_or("");
        let kind = if mime.starts_with("image/") && !mime.contains("svg") {
            "image"
        } else {
            "document"
        };
        ids.insert(canonical_key(&file["id"]));
        file["id"]
            .as_str()
            .is_some_and(|s| !s.is_empty() && utf16(s) <= 96)
            && file.get("batchId") == snapshot["scope"].get("batchId")
            && file["fileName"]
                .as_str()
                .is_some_and(|s| !s.is_empty() && utf16(s) <= 240)
            && !mime.is_empty()
            && utf16(mime) <= 160
            && file["kind"] == kind
            && safe_size(&file["sizeBytes"])
            && hex64(&file["sha256"])
    });
    let digest = sha(codevalanche_projects::fs::json_stringify(
        &json!({"format":"codevalanche.accepted_attachments.v1","scope":scope,"attachments":files}),
        false,
    ));
    (snapshot["format"] == "codevalanche.accepted_attachments.v1"
        && !files.is_empty()
        && files.len() <= 12
        && files_ok
        && ids.len() == files.len()
        && snapshot["digest"] == digest)
        .then_some(scope)
}
fn canonical_key(v: &Value) -> String {
    serde_json::to_string(v).unwrap_or_default()
}

/// JS `Date.parse` finiteness for the ISO timestamps the journal writes.
fn parses(v: &Value) -> bool {
    v.as_str()
        .is_some_and(|s| chrono::DateTime::parse_from_rfc3339(s).is_ok())
}

/// Insertion-ordered `Map` keyed by a JSON value (`new Map(entries)` keeps the
/// first position and the last value).
fn upsert<T>(list: &mut Vec<(Value, T)>, key: &Value, value: T) {
    match list.iter_mut().find(|(k, _)| k == key) {
        Some(slot) => slot.1 = value,
        None => list.push((key.clone(), value)),
    }
}
fn lookup<'a, T>(list: &'a [(Value, T)], key: &Value) -> Option<&'a T> {
    list.iter().find(|(k, _)| k == key).map(|(_, v)| v)
}

/// `readCodevalancheCanonicalAcceptedMaterialHistory` with `runIds` given
/// (the conversation's own runs). `authorized` is `authorizeConversation`'s
/// answer; `run_log` reads one run's journal; `verify` is the accepted
/// attachment manifest proof (`RuntimeStore::verify_accepted_attachment_manifest`).
pub fn read(
    identity: &MaterialIdentity,
    authorized: bool,
    run_ids: &[String],
    run_log: &dyn Fn(&str) -> AgentResult<RunLog>,
    verify: &dyn Fn(&Value) -> bool,
) -> AgentResult<Value> {
    read_with(identity, authorized, run_ids.iter().map(String::as_str), run_log, verify)
}

pub(super) fn read_with<'a>(
    identity: &MaterialIdentity,
    authorized: bool,
    run_ids: impl IntoIterator<Item = &'a str>,
    mut run_log: impl FnMut(&str) -> AgentResult<RunLog>,
    verify: &dyn Fn(&Value) -> bool,
) -> AgentResult<Value> {
    let mut records: Vec<Value> = vec![];
    let mut issues: Vec<Value> = vec![];
    if !authorized {
        return Ok(
            json!({"records":[],"issues":[issue("", None, "attachment_history_not_authorized")]}),
        );
    }
    let mut seen: Vec<(String, String, Value)> = vec![];
    let mut scoped = std::collections::BTreeSet::new();
    for run_id in run_ids.into_iter().filter(|id| scoped.insert(*id)) {
        let events = match run_log(run_id)? {
            RunLog::Clean(events) => events,
            RunLog::Missing => continue,
            RunLog::Unverified { has_events } => {
                // Its identity cannot be read: only this conversation's own run reports it.
                if has_events {
                    issues.push(issue(run_id, None, "attachment_history_journal_unverified"));
                }
                continue;
            }
        };
        let Some(start) = events
            .iter()
            .find(|e| e["kind"] == "run.started")
            .map(|e| &e["payload"])
        else {
            continue;
        };
        if start["actor"]["id"] != identity.user_id.as_str()
            || start["workspace"]["id"] != identity.workspace_id.as_str()
            || start["workspace"]["conversationId"] != identity.conversation_id.as_str()
            || start["workspace"]["rootRef"] != identity.workspace_root_ref.as_str()
        {
            continue;
        }
        let mut requests: Vec<(Value, &Value)> = vec![];
        let mut outcomes: Vec<(Value, &str)> = vec![];
        // A later tool result or acknowledgement can validate an earlier
        // checkpoint. Collect references in journal order, then decide.
        let mut external_evidence = Vec::new();
        for event in &events {
            let payload = &event["payload"];
            let id = payload.get("toolCallId").unwrap_or(&Value::Null);
            match event["kind"].as_str() {
                Some("tool.requested") => upsert(&mut requests, id, payload),
                Some(kind @ ("tool.resolved" | "tool.failed")) => upsert(&mut outcomes, id, kind),
                Some("evidence.added") if payload["capabilityId"] == "external_agent.run" => {
                    external_evidence.push(payload);
                }
                _ => {}
            }
        }
        let outcome = |id: &Value| lookup(&outcomes, id).copied();
        let mut prepared: Vec<Value> = vec![];
        let mut delivered: Vec<Value> = vec![];
        for &evidence in &external_evidence {
            if evidence["kind"] != "artifact" {
                continue;
            }
            let Some(content) = evidence["content"].as_str() else {
                continue;
            };
            let Ok(signed) = serde_json::from_str::<Value>(content) else {
                continue;
            };
            let checkpoint = &signed["checkpoint"];
            if checkpoint["format"] != "codevalanche.attachment_manifest_checkpoint.v1" {
                continue;
            }
            let snapshot = &checkpoint["snapshot"];
            let scope = &snapshot["scope"];
            let tool_call = evidence.get("toolCallId");
            let requested = tool_call
                .filter(|v| v.as_str().is_some_and(|s| !s.is_empty()))
                .and_then(|id| lookup(&requests, id).copied());
            let choice = &start["engine"]["modelChoice"];
            let same = |key: &str, right: Option<&Value>| scope.get(key) == right;
            let invalid = !verify(&signed)
                || !(scope.is_object() || scope.is_array())
                || requested.is_none_or(|requested| {
                    requested["capabilityId"] != "external_agent.run"
                        || requested.get("providerId") != evidence.get("providerId")
                        || checkpoint["requestedInputDigest"] != input_digest(&requested["input"])
                })
                || scope.get("runId") != Some(&json!(run_id))
                || scope.get("messageId") != tool_call
                || checkpoint.get("actorId") != start["actor"].get("id")
                || !same("tenantId", Some(&json!(identity.tenant_id)))
                || !same("userId", Some(&json!(identity.user_id)))
                || !same("workspaceId", Some(&json!(identity.workspace_id)))
                || !same("conversationId", Some(&json!(identity.conversation_id)))
                || checkpoint.get("workspaceRootRef") != Some(&json!(identity.workspace_root_ref))
                || !choice.is_object()
                || !same("driverId", choice.get("driverId"))
                || !same("modelId", Some(choice.get("modelId").unwrap_or(&Value::Null)))
                || !same("connectionId", choice.get("connectionId"))
                || !same("harnessId", choice.get("harnessId"))
                || !same(
                    "harnessConnectionId",
                    Some(choice.get("harnessConnectionId").unwrap_or(&Value::Null)),
                );
            let Some(requested) = requested.filter(|_| !invalid) else {
                issues.push(issue(
                    run_id,
                    tool_call,
                    "attachment_manifest_proof_invalid",
                ));
                continue;
            };
            let message_id = scope["messageId"].clone();
            // Node lets a malformed parent identity throw out of the reader.
            let parent = normalize_identity(&requested["input"])?;
            let files = snapshot["attachments"].as_array().ok_or_else(|| {
                AgentError::new(
                    500,
                    "attachment_manifest_material_invalid",
                    "attachment_manifest_material_invalid",
                )
            })?;
            if scope["batchId"] != parent.batch_id.as_str()
                || files.iter().any(|file| {
                    !file["id"]
                        .as_str()
                        .is_some_and(|id| parent.ids.iter().any(|p| p == id))
                })
            {
                issues.push(issue(
                    run_id,
                    Some(&message_id),
                    "attachment_manifest_parent_mismatch",
                ));
                continue;
            }
            let Some(captured) = receipt_scope(snapshot) else {
                issues.push(issue(
                    run_id,
                    Some(&message_id),
                    "attachment_manifest_material_invalid",
                ));
                continue;
            };
            if checkpoint["phase"] == "prepared" {
                if !prepared.contains(&message_id) {
                    prepared.push(message_id);
                }
                continue;
            }
            let delivery_digest = checkpoint["deliveryEvidenceDigest"]
                .as_str()
                .filter(|s| !s.is_empty());
            if checkpoint["phase"] != "delivered"
                || delivery_digest.is_none()
                || !parses(&checkpoint["observedAt"])
            {
                continue;
            }
            if outcome(&message_id) != Some("tool.resolved") {
                let reason = if outcome(&message_id) == Some("tool.failed") {
                    "attachment_request_failed"
                } else {
                    "attachment_request_pending"
                };
                issues.push(issue(run_id, Some(&message_id), reason));
                continue;
            }
            let native_delivery = external_evidence.iter().any(|p| {
                p.get("toolCallId") == Some(&message_id)
                    && p["content"]
                        .as_str()
                        .is_some_and(|c| Some(sha(c).as_str()) == delivery_digest)
            });
            if !native_delivery || !prepared.contains(&message_id) {
                issues.push(issue(
                    run_id,
                    Some(&message_id),
                    "attachment_delivery_proof_missing",
                ));
                continue;
            }
            let key = canonical_key(&message_id);
            if let Some((_, _, prior)) = seen.iter().find(|(r, m, _)| r == run_id && *m == key) {
                if *prior != snapshot["digest"] {
                    issues.push(issue(
                        run_id,
                        Some(&message_id),
                        "attachment_snapshot_conflict",
                    ));
                }
                continue;
            }
            seen.push((run_id.into(), key, snapshot["digest"].clone()));
            if !delivered.contains(&message_id) {
                delivered.push(message_id.clone());
            }
            let original = &requested["input"];
            let canonical_prompt = original["displayPrompt"]
                .as_str()
                .or_else(|| original["prompt"].as_str())
                .unwrap_or("");
            let mut immutable = snapshot.clone();
            immutable["scope"] = captured.clone();
            records.push(json!({
                "snapshot": immutable,
                "receipt": {"kind":"accepted","evidence":"verified-native-ledger","scope":captured,"snapshotDigest":snapshot["digest"]},
                "acceptedAt": checkpoint["observedAt"],
                "canonicalPrompt": canonical_prompt,
                "toolCallId": message_id,
            }));
        }
        for message_id in &prepared {
            if !delivered.contains(message_id) {
                issues.push(issue(
                    run_id,
                    Some(message_id),
                    "attachment_delivery_unconfirmed",
                ));
            }
        }
        for (message_id, requested) in &requests {
            if requested["capabilityId"] != "external_agent.run"
                || prepared.contains(message_id)
                || delivered.contains(message_id)
            {
                continue;
            }
            match normalize_identity(&requested["input"]) {
                Ok(parent) if !parent.ids.is_empty() => {
                    let reason = match outcome(message_id) {
                        Some("tool.failed") => "attachment_request_refused",
                        Some("tool.resolved") => "attachment_manifest_unavailable",
                        _ => "attachment_request_pending",
                    };
                    issues.push(issue(run_id, Some(message_id), reason));
                }
                Ok(_) => {}
                Err(_) => issues.push(issue(
                    run_id,
                    Some(message_id),
                    "attachment_request_identity_invalid",
                )),
            }
        }
    }
    Ok(json!({"records":records,"issues":issues}))
}

#[cfg(test)]
#[path = "handoff_materials_tests.rs"]
mod tests;
