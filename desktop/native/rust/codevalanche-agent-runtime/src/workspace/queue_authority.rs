//! The prompt queue's run-binding authority, natively: the checks the desktop
//! run start (`POST /agent/runs`) makes against the durable queue before it
//! starts a queued prompt, ported from the retained Node owners
//! (`verifyWorkspacePromptQueueRunRequestBinding` in
//! `lib/codevalanche/workspace/workspacePromptQueue.ts`, the binding schema in
//! `workspacePromptQueueRunBinding.ts` and the start-claim idempotency key in
//! `app/api/codevalanche-desktop/agent/runs/route.ts`).
//!
//! Nothing here starts a run. It reads the same ledger `queue::read` reads and
//! submits the same `start_claim` intent through `queue::apply`, so the queue's
//! own CAS, receipts and run-owner checks stay the single authority.
use super::{ports::QueueRunOwner, queue};
use codevalanche_projects::{ProjectsContext, ProjectsResult};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};

/// `WorkspacePromptQueueRunBindingSchema`: a strict object of exactly these
/// four fields, in this (declaration) order.
pub fn parse_run_binding(raw: &Value) -> Option<Value> {
    let object = raw.as_object()?;
    if object.len() != 4 {
        return None;
    }
    let text = |key: &str| object.get(key).and_then(Value::as_str);
    let row_id = text("rowId")?;
    let claimant = text("claimantId")?;
    let claim = text("claimId")?;
    let sha = text("snapshotSha256")?;
    let row_ok = row_id
        .strip_prefix("pqr_")
        .is_some_and(|rest| !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-'));
    // This zod (4.6) measures min/max in code points.
    let bounded = |s: &str| {
        let n = s.chars().count();
        (1..=200).contains(&n)
    };
    let sha_ok = sha.len() == 64 && sha.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'));
    (row_ok && bounded(claimant) && bounded(claim) && sha_ok).then(|| {
        json!({"rowId": row_id, "claimantId": claimant, "claimId": claim, "snapshotSha256": sha})
    })
}

/// `requiresCodevalancheNativePermissionSelection`.
pub fn requires_native_permission_selection(harness_id: Option<&str>) -> bool {
    matches!(harness_id, Some("codex" | "claude-code" | "zcode"))
}

/// `verifyWorkspacePromptQueueRunRequestBinding` over a snapshot already read.
pub fn snapshot_binds_request(snapshot: &Value, binding: &Value, request: &Value) -> bool {
    if snapshot["dispatchPaused"] == true {
        return false;
    }
    let Some(row) = snapshot["claims"].as_array().into_iter().flatten().find(|row| {
        row["rowId"] == binding["rowId"]
            && row["delivery"]["state"] == "claimed"
            && row["delivery"]["claimId"] == binding["claimId"]
            && row["delivery"]["claimantId"] == binding["claimantId"]
    }) else {
        return false;
    };
    let payload = &row["payload"];
    // `row.payload.modelChoice?.harnessId` must be truthy.
    let harness = payload["modelChoice"]["harnessId"].as_str().filter(|s| !s.is_empty());
    let Some(harness) = harness else {
        return false;
    };
    let permission_ok = !requires_native_permission_selection(Some(harness))
        || (payload["queuePayloadVersion"] == 2 && truthy(&payload["nativePermission"]));
    permission_ok
        && row["snapshotSha256"] == binding["snapshotSha256"]
        && queue::verify_run_request_against_payload(payload, request)
}

fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|f| f != 0.0 && !f.is_nan()),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}

/// Reads the authoritative snapshot, then decides the binding.
pub fn verify_run_request_binding(
    ctx: &ProjectsContext,
    manifest: &Value,
    conversation_id: &str,
    binding: &Value,
    request: &Value,
) -> ProjectsResult<bool> {
    let snapshot = queue::read(ctx, manifest, conversation_id)?;
    Ok(snapshot_binds_request(&snapshot, binding, request))
}

/// `buildQueuedCodevalancheDesktopStartIdempotencyKey`: sha256 over
/// `JSON.stringify` of the parsed binding (schema key order).
pub fn start_idempotency_key(binding: &Value) -> String {
    let ordered: Map<String, Value> = ["rowId", "claimantId", "claimId", "snapshotSha256"]
        .iter()
        .filter_map(|k| binding.get(*k).map(|v| ((*k).to_owned(), v.clone())))
        .collect();
    let raw = codevalanche_projects::fs::json_stringify(&Value::Object(ordered), false);
    format!("desktop-start:{:x}", Sha256::digest(raw.as_bytes()))
}

/// The `start_claim` intent the queued start submits, against the snapshot's
/// current generation and sequence. The actor is the queue's own: the
/// caller's `ctx.owner_id` (`canonical_intent` stamps it), as Node passes
/// `caller.userId`. The queue owner's `verify_start_binding`
/// is what proves the run's committed `run.started` carries this claim.
pub fn start_claim(
    ctx: &ProjectsContext,
    manifest: &Value,
    conversation_id: &str,
    binding: &Value,
    server_run_id: &str,
    owner: &dyn QueueRunOwner,
) -> ProjectsResult<Value> {
    let snapshot = queue::read(ctx, manifest, conversation_id)?;
    let intent = json!({
        "kind": "start_claim",
        "rowId": binding["rowId"],
        "claimantId": binding["claimantId"],
        "claimId": binding["claimId"],
        "snapshotSha256": binding["snapshotSha256"],
        "serverRunId": server_run_id,
        "serverRunKind": "desktop_agent",
        "expectedGeneration": snapshot["queueGeneration"],
        "expectedSequence": snapshot["sequence"],
        "idempotencyKey": start_idempotency_key(binding),
    });
    queue::apply(ctx, manifest, conversation_id, &intent, owner)
}

/// The claim `startQueuedCodevalancheDesktopRun` accepts as bound to `run_id`
/// in an authoritative snapshot (its `bound` predicate).
pub fn claim_bound_to_run(snapshot: &Value, binding: &Value, run_id: &str) -> bool {
    snapshot["claims"].as_array().into_iter().flatten().any(|claim| {
        let d = &claim["delivery"];
        claim["rowId"] == binding["rowId"]
            && claim["snapshotSha256"] == binding["snapshotSha256"]
            && d["state"] == "claimed"
            && d["claimId"] == binding["claimId"]
            && d["claimantId"] == binding["claimantId"]
            && !d["startedAt"].is_null()
            && d["serverRunId"] == run_id
            && d["serverRunKind"] == "desktop_agent"
    })
}

/// The seam `POST /agent/runs` depends on, so a test (or the host) can stand
/// in for the durable queue. [`NativeQueueRunBinding`] is the production one.
pub trait QueueRunBinding: Send + Sync {
    fn verify(
        &self,
        ctx: &ProjectsContext,
        manifest: &Value,
        conversation_id: &str,
        binding: &Value,
        request: &Value,
    ) -> ProjectsResult<bool>;
    fn snapshot(&self, ctx: &ProjectsContext, manifest: &Value, conversation_id: &str) -> ProjectsResult<Value>;
    fn start_claim(
        &self,
        ctx: &ProjectsContext,
        manifest: &Value,
        conversation_id: &str,
            binding: &Value,
        server_run_id: &str,
        owner: &dyn QueueRunOwner,
    ) -> ProjectsResult<Value>;
}
pub struct NativeQueueRunBinding;
impl QueueRunBinding for NativeQueueRunBinding {
    fn verify(&self, ctx: &ProjectsContext, manifest: &Value, conversation_id: &str, binding: &Value, request: &Value) -> ProjectsResult<bool> {
        verify_run_request_binding(ctx, manifest, conversation_id, binding, request)
    }
    fn snapshot(&self, ctx: &ProjectsContext, manifest: &Value, conversation_id: &str) -> ProjectsResult<Value> {
        queue::read(ctx, manifest, conversation_id)
    }
    fn start_claim(
        &self,
        ctx: &ProjectsContext,
        manifest: &Value,
        conversation_id: &str,
            binding: &Value,
        server_run_id: &str,
        owner: &dyn QueueRunOwner,
    ) -> ProjectsResult<Value> {
        start_claim(ctx, manifest, conversation_id, binding, server_run_id, owner)
    }
}
