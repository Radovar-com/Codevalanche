//! Record-preserving counterpart of workspacePromptQueueIntentReducer.ts.
//! All payloads and authority evidence must be verified by the caller first.
use crate::{sha256_text, text, ControlResult};
use serde_json::{json, Value};

/// Deterministic values supplied by the queue ledger authority. Payloads have
/// already passed that authority's schema, scope and size checks.
#[derive(Clone, Debug, Default)]
pub struct QueuePorts {
    pub now: String,
    pub lease_expires_at: String,
    pub next_row_id: String,
    pub next_generation: String,
    pub next_payload_sha256: String,
    /// For a multi-row legacy import, supply one (row id, payload hash) per
    /// prevalidated payload. Single-row operations use the fields above.
    pub import_allocations: Vec<(String, String)>,
    pub authoritative_run_status: Option<String>,
    pub claim_recovery_evidence: Option<String>,
}

fn state(row: &Value) -> &str {
    text(&row["delivery"]["state"])
}
fn owned(row: &Value, intent: &Value) -> bool {
    state(row) == "claimed"
        && row["actor"] == intent["actor"]
        && row["delivery"]["claimantId"] == intent["claimantId"]
        && row["delivery"]["claimId"] == intent["claimId"]
}
fn changed(row: &mut Value, intent: &Value, now: &str) {
    row["revision"] = json!(row["revision"].as_u64().unwrap_or(0) + 1);
    row["actor"] = intent["actor"].clone();
    row["updatedAt"] = json!(now);
}
fn new_row(document: &Value, intent: &Value, p: &QueuePorts) -> Value {
    let mut row = json!({"rowId":p.next_row_id,"revision":1,"snapshotSha256":p.next_payload_sha256,
      "actor":intent["actor"],"createdAt":p.now,"updatedAt":p.now,"idempotencyKey":intent["idempotencyKey"],
      "delivery":{"state":"pending"},"payload":intent["payload"]});
    if !document["materializationOrigin"].is_null() {
        row["materializedConversationId"] = document["conversationId"].clone()
    }
    row
}
/// Apply one already-authorized intent. This is the reducer boundary: it does
/// not advance the outer ledger sequence, enforce CAS or invent run evidence.
pub fn reduce(document: &Value, intent: &Value, p: &QueuePorts) -> ControlResult<Value> {
    if !document.is_object() || !intent.is_object() {
        return Err("queue_record_invalid".into());
    }
    let mut next = document.clone();
    let mut rows = document["rows"]
        .as_array()
        .ok_or("queue_record_invalid")?
        .clone();
    let kind = text(&intent["kind"]);
    let index = rows.iter().position(|r| r["rowId"] == intent["rowId"]);
    let status = p.authoritative_run_status.as_deref();
    match kind {
        "pause" => next["dispatchPaused"] = json!(true),
        "resume" => next["dispatchPaused"] = json!(false),
        "enqueue" => {
            if rows.iter().filter(|r| state(r) == "pending").count() >= 20 {
                return Err("queue_full".into());
            }
            let row = new_row(document, intent, p);
            if intent["priority"] == "front" {
                let at = rows
                    .iter()
                    .position(|r| state(r) == "pending")
                    .unwrap_or(rows.len());
                rows.insert(at, row)
            } else {
                rows.push(row)
            }
        }
        "edit" | "remove" | "move" | "promote" | "retry" => {
            let at = index.ok_or("row_not_found")?;
            if state(&rows[at]) != "pending" {
                return Err("claimed_row_immutable".into());
            }
            match kind {
                "edit" => {
                    if rows[at]["revision"] != intent["expectedRowRevision"] {
                        return Err("stale_row_revision".into());
                    }
                    changed(&mut rows[at], intent, &p.now);
                    rows[at]["payload"] = intent["payload"].clone();
                    rows[at]["snapshotSha256"] = json!(p.next_payload_sha256);
                }
                "remove" => {
                    rows.remove(at);
                }
                _ => {
                    let slots: Vec<_> = rows
                        .iter()
                        .enumerate()
                        .filter(|(_, r)| state(r) == "pending")
                        .map(|(n, _)| n)
                        .collect();
                    let mut pending: Vec<_> = slots.iter().map(|&n| rows[n].clone()).collect();
                    let from = pending
                        .iter()
                        .position(|r| r["rowId"] == intent["rowId"])
                        .ok_or("row_not_found")?;
                    let target = if kind == "move" {
                        let n = intent["targetIndex"]
                            .as_f64()
                            .ok_or("invalid_move")?
                            .trunc();
                        if n < 0.0 || n >= pending.len() as f64 {
                            return Err("invalid_move".into());
                        }
                        n as usize
                    } else {
                        0
                    };
                    let row = pending.remove(from);
                    pending.insert(target, row);
                    for (slot, row) in slots.into_iter().zip(pending) {
                        rows[slot] = row
                    }
                    if kind == "retry" {
                        next["dispatchPaused"] = json!(false)
                    }
                }
            }
        }
        "claim" => {
            if document["dispatchPaused"] == true {
                return Err("queue_paused".into());
            }
            if rows.iter().any(|r| state(r) == "claimed") {
                return Err("head_not_claimable".into());
            }
            let at = rows
                .iter()
                .position(|r| state(r) == "pending")
                .ok_or("head_not_claimable")?;
            if rows[at]["rowId"] != intent["rowId"] {
                return Err("head_not_claimable".into());
            }
            changed(&mut rows[at], intent, &p.now);
            rows[at]["delivery"] = json!({"state":"claimed","claimId":intent["claimId"],"claimantId":intent["claimantId"],"claimedAt":p.now,"leaseExpiresAt":p.lease_expires_at,"startedAt":null,"serverRunId":null,"serverRunKind":null});
        }
        "renew_claim" | "start_claim" | "rebind_claim" | "release_claim" | "complete_claim" => {
            if kind == "start_claim" && document["dispatchPaused"] == true {
                return Err("queue_paused".into());
            }
            let at = index.ok_or("claim_not_owned")?;
            if !owned(&rows[at], intent) {
                return Err("claim_not_owned".into());
            }
            let delivery = rows[at]["delivery"].clone();
            match kind {
                "renew_claim" => {
                    if !delivery["startedAt"].is_null() {
                        return Err("claim_not_owned".into());
                    }
                    changed(&mut rows[at], intent, &p.now);
                    rows[at]["delivery"]["leaseExpiresAt"] = json!(p.lease_expires_at);
                }
                "start_claim" => {
                    if !delivery["startedAt"].is_null()
                        && delivery["serverRunId"] == intent["serverRunId"]
                        && delivery["serverRunKind"] == intent["serverRunKind"]
                    {
                        return Ok(document.clone());
                    }
                    if !delivery["serverRunId"].is_null() || !delivery["serverRunKind"].is_null() {
                        return Err("server_run_mismatch".into());
                    }
                    changed(&mut rows[at], intent, &p.now);
                    rows[at]["delivery"]["leaseExpiresAt"] = json!(p.lease_expires_at);
                    rows[at]["delivery"]["startedAt"] = if delivery["startedAt"].is_null() {
                        json!(p.now)
                    } else {
                        delivery["startedAt"].clone()
                    };
                    rows[at]["delivery"]["serverRunId"] = intent["serverRunId"].clone();
                    rows[at]["delivery"]["serverRunKind"] = intent["serverRunKind"].clone();
                }
                "rebind_claim" => {
                    if delivery["startedAt"].is_null()
                        || delivery["serverRunId"] != intent["previousServerRunId"]
                        || delivery["serverRunKind"] != "agent_loop"
                        || intent["serverRunKind"] != "agent_loop"
                    {
                        return Err("server_run_mismatch".into());
                    }
                    changed(&mut rows[at], intent, &p.now);
                    rows[at]["delivery"]["leaseExpiresAt"] = json!(p.lease_expires_at);
                    rows[at]["delivery"]["serverRunId"] = intent["serverRunId"].clone();
                    rows[at]["delivery"]["serverRunKind"] = intent["serverRunKind"].clone();
                }
                "complete_claim" => {
                    if delivery["startedAt"].is_null() {
                        return Err("claim_not_owned".into());
                    }
                    if delivery["serverRunId"] != intent["serverRunId"] {
                        return Err("server_run_mismatch".into());
                    }
                    if delivery["serverRunKind"].is_null() {
                        return Err("run_status_unavailable".into());
                    }
                    if matches!(status, None | Some("running" | "unknown")) {
                        return Err("run_not_terminal".into());
                    }
                    if status != Some("completed") {
                        return Err("terminal_status_mismatch".into());
                    }
                    rows.remove(at);
                }
                _ => {
                    let recoverable = !delivery["startedAt"].is_null()
                        && !delivery["serverRunId"].is_null()
                        && !delivery["serverRunKind"].is_null();
                    if (recoverable && delivery["serverRunId"] != intent["serverRunId"])
                        || (!recoverable
                            && !intent["serverRunId"].is_null()
                            && intent["serverRunId"] != "")
                    {
                        return Err("server_run_mismatch".into());
                    }
                    if recoverable {
                        if status == Some("unknown")
                            && p.claim_recovery_evidence.as_deref() == Some("no_live_run")
                        {
                            rows.remove(at);
                        } else {
                            if matches!(status, None | Some("running" | "unknown")) {
                                return Err("run_not_terminal".into());
                            }
                            if status == Some("completed") {
                                return Err("terminal_status_mismatch".into());
                            }
                            rows.remove(at);
                            next["dispatchPaused"] = json!(true);
                        }
                    } else {
                        changed(&mut rows[at], intent, &p.now);
                        rows[at]["delivery"] = json!({"state":"pending"})
                    }
                }
            }
        }
        "reserve_steer" => {
            let at = index.ok_or("row_not_found")?;
            if rows[at]["payload"]["id"] != intent["promptId"] {
                return Err("steer_row_mismatch".into());
            }
            if state(&rows[at]) == "steering" {
                if rows[at]["delivery"]["steerId"] == intent["steerId"]
                    && rows[at]["delivery"]["deliveryId"] == intent["deliveryId"]
                {
                    return Ok(document.clone());
                }
                if rows[at]["delivery"]["outcome"] != "unresolved" {
                    return Err("steer_not_owned".into());
                }
            } else if state(&rows[at]) != "pending" {
                return Err("claimed_row_immutable".into());
            }
            changed(&mut rows[at], intent, &p.now);
            rows[at]["delivery"] = json!({"state":"steering","steerId":intent["steerId"],"deliveryId":intent["deliveryId"],"runId":intent["runId"],"reservedAt":p.now,"outcome":"reserved"});
        }
        "settle_steer" => {
            let at = index.ok_or("steer_not_owned")?;
            if state(&rows[at]) != "steering"
                || rows[at]["actor"] != intent["actor"]
                || rows[at]["delivery"]["steerId"] != intent["steerId"]
                || rows[at]["delivery"]["deliveryId"] != intent["deliveryId"]
            {
                return Err("steer_not_owned".into());
            }
            match text(&intent["resolution"]) {
                "delivered" | "discarded" => {
                    rows.remove(at);
                }
                "refused" => {
                    changed(&mut rows[at], intent, &p.now);
                    rows[at]["delivery"] = json!({"state":"pending"})
                }
                "uncertain" | "unresolved" => {
                    changed(&mut rows[at], intent, &p.now);
                    rows[at]["delivery"]["outcome"] = json!(if intent["resolution"] == "unresolved"
                    {
                        "unresolved"
                    } else {
                        "unknown"
                    })
                }
                _ => return Err("queue_intent_invalid".into()),
            }
        }
        "cancel_conversation" => {
            if !matches!(status, Some("cancel_requested" | "cancelled")) {
                return Err(if matches!(status, None | Some("running" | "unknown")) {
                    "run_not_terminal"
                } else {
                    "terminal_status_mismatch"
                }
                .into());
            }
            rows.clear();
            next["queueGeneration"] = json!(p.next_generation);
        }
        "clear" => {
            rows.retain(|r| {
                state(r) == "steering"
                    || (state(r) == "claimed"
                        && (!r["delivery"]["startedAt"].is_null()
                            || !r["delivery"]["serverRunId"].is_null()
                            || !r["delivery"]["serverRunKind"].is_null()))
            });
            next["queueGeneration"] = json!(p.next_generation)
        }
        "import_legacy" => {
            if !rows.is_empty() {
                return Err("server_not_empty".into());
            }
            let payloads = intent["rows"]
                .as_array()
                .filter(|v| !v.is_empty())
                .ok_or("invalid_payload")?;
            if payloads.len() > 20 {
                return Err("queue_full".into());
            }
            if payloads.len() > 1 && p.import_allocations.len() != payloads.len() {
                return Err("queue_allocation_missing".into());
            }
            for (n, payload) in payloads.iter().enumerate() {
                let (id, hash) = p
                    .import_allocations
                    .get(n)
                    .map(|(id, hash)| (id.as_str(), hash.as_str()))
                    .unwrap_or((&p.next_row_id, &p.next_payload_sha256));
                rows.push(json!({"rowId":id,"revision":1,"snapshotSha256":hash,"actor":intent["actor"],"createdAt":p.now,"updatedAt":p.now,"idempotencyKey":intent["idempotencyKey"],"delivery":{"state":"pending"},"payload":payload}));
            }
            let source = sha256_text(
                &json!(rows
                    .iter()
                    .map(|row| row["snapshotSha256"].clone())
                    .collect::<Vec<_>>())
                .to_string(),
            );
            // Legacy receipt hashes bind JSON.stringify's original field
            // order, rather than the sorted-key canonical steer encoding.
            let encoded=format!("{{\"kind\":\"prompt_queue.legacy_import\",\"workspaceId\":{},\"conversationId\":{},\"sourceFingerprintSha256\":{},\"importedRowCount\":{},\"importedAt\":{}}}",document["workspaceId"],document["conversationId"],json!(source),rows.len(),json!(p.now));
            next["migration"] = json!({"importedAt":p.now,"importedRowCount":rows.len(),"sourceFingerprintSha256":source,"receiptSha256":sha256_text(&encoded)});
        }
        _ => return Err("queue_intent_unsupported".into()),
    }
    next["rows"] = json!(rows);
    Ok(next)
}

/// Same disposition record produced before the reducer commits a transition.
pub fn disposition(document: &Value, intent: &Value, p: &QueuePorts) -> Value {
    if intent["kind"] == "release_claim"
        && p.authoritative_run_status.as_deref() == Some("unknown")
        && p.claim_recovery_evidence.as_deref() == Some("no_live_run")
    {
        if let Some(row) = document["rows"]
            .as_array()
            .and_then(|rows| rows.iter().find(|r| r["rowId"] == intent["rowId"]))
        {
            if state(row) == "claimed"
                && row["delivery"]["claimId"] == intent["claimId"]
                && row["delivery"]["serverRunId"] == intent["serverRunId"]
            {
                return json!({"kind":"claim_settled_unknown","serverRunId":row["delivery"]["serverRunId"],"rowId":row["rowId"],"claimId":row["delivery"]["claimId"],"settledAt":p.now,"evidence":"no_live_run"});
            }
        }
    }
    if matches!(
        p.authoritative_run_status.as_deref(),
        Some("cancel_requested" | "cancelled")
    ) && intent["kind"] == "cancel_conversation"
    {
        return json!({"kind":"conversation_cancelled","serverRunId":intent["serverRunId"],"removedRowIds":document["rows"].as_array().unwrap_or(&vec![]).iter().map(|r|r["rowId"].clone()).collect::<Vec<_>>()});
    }
    Value::Null
}
/// A Stop pause lasts only while a pending row or unstarted claim remains.
pub fn release_orphaned_pause(document: &Value) -> Value {
    let mut next = document.clone();
    if document["dispatchPaused"] == true
        && !document["rows"].as_array().into_iter().flatten().any(|r| {
            state(r) == "pending" || (state(r) == "claimed" && r["delivery"]["startedAt"].is_null())
        })
    {
        next["dispatchPaused"] = json!(false)
    }
    next
}
/// Expiry releases only an unrecoverable renderer claim. A started, bound run
/// remains claimed until its own authoritative terminal status is proved.
pub fn release_expired_claims(document: &Value, now: &str) -> ControlResult<Value> {
    let mut next = document.clone();
    let mut changed_any = false;
    let rows = next["rows"].as_array_mut().ok_or("queue_record_invalid")?;
    let parsed_now = chrono::DateTime::parse_from_rfc3339(now).ok();
    for row in rows {
        let delivery = &row["delivery"];
        let recoverable = state(row) == "claimed"
            && !delivery["startedAt"].is_null()
            && !delivery["serverRunId"].is_null()
            && !delivery["serverRunKind"].is_null();
        let live = chrono::DateTime::parse_from_rfc3339(text(&delivery["leaseExpiresAt"]))
            .ok()
            .zip(parsed_now)
            .is_some_and(|(expiry, now)| expiry > now);
        if state(row) != "claimed" || recoverable || live {
            continue;
        }
        changed_any = true;
        row["revision"] = json!(row["revision"].as_u64().unwrap_or(0) + 1);
        row["updatedAt"] = json!(now);
        row["delivery"] = json!({"state":"pending"});
    }
    if changed_any {
        next["sequence"] = json!(document["sequence"].as_u64().unwrap_or(0) + 1);
        next["updatedAt"] = json!(now)
    }
    Ok(next)
}
pub fn classify_run_status(status: &str) -> &'static str {
    match status {
        "finished" => "completed",
        "failed" => "failed",
        "cancelled" => "cancelled",
        "cancel_requested" => "cancel_requested",
        "interrupted" => "interrupted",
        "running" | "waiting_approval" => "running",
        _ => "unknown",
    }
}
/// Selection only; the caller joins every selected execution and owns handoff.
pub fn select_batch(keys: &[String], after: Option<&str>) -> ControlResult<Vec<String>> {
    let mut ordered = keys.to_vec();
    ordered.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    if ordered.windows(2).any(|w| w[0] == w[1]) {
        return Err("queue_dispatch_duplicate_scope".into());
    }
    let offset = after
        .filter(|s| !s.is_empty())
        .and_then(|after| {
            ordered
                .iter()
                .position(|s| s.encode_utf16().cmp(after.encode_utf16()).is_gt())
        })
        .unwrap_or(0);
    Ok(ordered
        .iter()
        .skip(offset)
        .chain(ordered.iter().take(offset))
        .take(3)
        .cloned()
        .collect())
}
