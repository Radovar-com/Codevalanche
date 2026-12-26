//! `settleCodevalancheDesktopForeignTerminalQueueClaim`: a claim another
//! person's session started, whose own run the journal proves ended, is
//! settled through the queue authority as that claim's actor, under the key
//! every other settler uses. The proof is re-checked under the ledger lock
//! (the authority asks `run_status` there), never a status captured before it.
use super::{transitions::text, NativeRuntime};
use crate::kernel::RunStatus;
use crate::workspace::{
    ports::{ClaimRecoveryEvidence, QueueAdmissionGuard, QueueRunOwner, QueueRunStatus, Scope},
    queue, queue_dispatch,
};
use codevalanche_projects::{ProjectsContext, ProjectsResult};
use serde_json::{json, Value};

fn ms(stamp: &Value) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(stamp.as_str()?).ok().map(|t| t.timestamp_millis())
}
fn nonempty(v: &Value) -> bool {
    v.as_str().is_some_and(|s| !s.is_empty())
}

impl NativeRuntime {
    /// `proveTerminalRunBinding`: the exact run this claim started, bound to
    /// this claim and its prompt, in this scope, and terminal.
    fn prove_terminal_run_binding(&self, claim: &Value, workspace_id: &str, workspace_root: &str, conversation: &str) -> Option<QueueRunStatus> {
        let d = &claim["delivery"];
        let run_id = d["serverRunId"].as_str().filter(|s| !s.is_empty())?;
        if d["serverRunKind"] != "desktop_agent" || !nonempty(&d["startedAt"]) {
            return None;
        }
        let events = self.store.read_run(run_id).ok()?;
        let started = events.iter().find(|e| e["kind"] == "run.started")?;
        if ms(&started["ts"])? < ms(&d["claimedAt"])? {
            return None;
        }
        let payload = &started["payload"];
        let binding = &payload["workspace"]["queueClaim"];
        let request = &payload["workspace"]["queueRequest"];
        let root_ref = format!("local:{workspace_root}");
        if !["rowId", "claimantId", "claimId", "snapshotSha256"].iter().all(|k| nonempty(&binding[*k]))
            || !request.is_object()
            || payload["actor"]["id"] != claim["actor"]
            || payload["workspace"]["id"] != workspace_id
            || payload["workspace"]["rootRef"] != root_ref.as_str()
            || payload["workspace"]["conversationId"] != conversation
            || binding["rowId"] != claim["rowId"]
            || binding["claimId"] != d["claimId"]
            || binding["claimantId"] != d["claimantId"]
            || binding["snapshotSha256"] != claim["snapshotSha256"]
            || !queue::verify_run_request_against_payload(&claim["payload"], request)
        {
            return None;
        }
        let state = self.state_unchecked(run_id).ok()?;
        let s = state.logic_view();
        if s.get("runId").is_some_and(|id| id != run_id)
            || s["degradedEvents"].as_array().is_some_and(|e| !e.is_empty())
            || s["actor"]["id"] != claim["actor"]
            || s["workspace"]["id"] != workspace_id
            || s["workspace"]["rootRef"] != root_ref.as_str()
            || s["workspace"]["conversationId"] != conversation
        {
            return None;
        }
        match RunStatus::read(s) {
            Some(RunStatus::Finished) => Some(QueueRunStatus::Completed),
            Some(RunStatus::Failed) => Some(QueueRunStatus::Failed),
            Some(RunStatus::Cancelled) => Some(QueueRunStatus::Cancelled),
            Some(RunStatus::Interrupted) => Some(QueueRunStatus::Interrupted),
            _ => None,
        }
    }

    /// `true` when the authority settled the claim.
    pub fn settle_foreign_terminal_queue_claim(&self, ctx: &ProjectsContext, manifest: &Value, conversation: &str, claim: &Value) -> bool {
        let d = &claim["delivery"];
        let Some(run_id) = d["serverRunId"].as_str().filter(|s| !s.is_empty()) else { return false };
        if claim["actor"] == ctx.owner_id.as_str() || !nonempty(&d["startedAt"]) || d["serverRunKind"] != "desktop_agent" {
            return false;
        }
        let workspace_id = text(&manifest["id"]).to_owned();
        let workspace_root = text(&manifest["rootDir"]).to_owned();
        let Ok(snapshot) = queue::read(ctx, manifest, conversation) else { return false };
        let Some(claim) = snapshot["claims"].as_array().into_iter().flatten().find(|row| {
            let r = &row["delivery"];
            row["rowId"] == claim["rowId"]
                && row["actor"] == claim["actor"]
                && row["snapshotSha256"] == claim["snapshotSha256"]
                && r["claimantId"] == d["claimantId"]
                && r["claimId"] == d["claimId"]
                && r["serverRunId"] == run_id
                && r["serverRunKind"] == "desktop_agent"
        }) else {
            return false;
        };
        let Some(status) = self.prove_terminal_run_binding(claim, &workspace_id, &workspace_root, conversation) else { return false };
        let kind = if status == QueueRunStatus::Completed { "complete_claim" } else { "release_claim" };
        let r = &claim["delivery"];
        let intent = json!({
            "kind": kind,
            "expectedGeneration": snapshot["queueGeneration"],
            "expectedSequence": snapshot["sequence"],
            "idempotencyKey": queue_dispatch::settlement_key(kind, &workspace_id, conversation, text(&claim["rowId"]), text(&r["claimId"])),
            "claimantId": r["claimantId"],
            "claimId": r["claimId"],
            "serverRunId": run_id,
            "rowId": claim["rowId"],
        });
        let owner = Proving { runtime: self, claim, workspace_id: &workspace_id, workspace_root: &workspace_root, conversation, run_id };
        queue::apply_as(ctx, manifest, conversation, &intent, &owner, text(&claim["actor"])).is_ok()
    }
}

/// The run owner for this one settlement: the status is the proof, re-read.
struct Proving<'a> {
    runtime: &'a NativeRuntime,
    claim: &'a Value,
    workspace_id: &'a str,
    workspace_root: &'a str,
    conversation: &'a str,
    run_id: &'a str,
}
impl QueueRunOwner for Proving<'_> {
    fn admission_guard<'a>(&'a self, scope: &Scope<'_>) -> ProjectsResult<Box<dyn QueueAdmissionGuard + 'a>> {
        QueueRunOwner::admission_guard(self.runtime, scope)
    }
    fn occupied(&self, scope: &Scope<'_>) -> ProjectsResult<bool> {
        QueueRunOwner::occupied(self.runtime, scope)
    }
    fn run_status(&self, scope: &Scope<'_>, run_id: &str, kind: &str) -> ProjectsResult<QueueRunStatus> {
        let same = text(&scope.manifest["id"]) == self.workspace_id
            && text(&scope.manifest["rootDir"]) == self.workspace_root
            && scope.conversation_id == self.conversation
            && run_id == self.run_id
            && kind == "desktop_agent";
        Ok(same
            .then(|| self.runtime.prove_terminal_run_binding(self.claim, self.workspace_id, self.workspace_root, self.conversation))
            .flatten()
            .unwrap_or(QueueRunStatus::Unknown))
    }
    fn recovery_evidence(&self, scope: &Scope<'_>, row: &Value) -> ProjectsResult<ClaimRecoveryEvidence> {
        QueueRunOwner::recovery_evidence(self.runtime, scope, row)
    }
    fn verify_start_binding(&self, scope: &Scope<'_>, row: &Value, run_id: &str, kind: &str) -> ProjectsResult<bool> {
        QueueRunOwner::verify_start_binding(self.runtime, scope, row, run_id, kind)
    }
    fn wake(&self, scope: &Scope<'_>) {
        QueueRunOwner::wake(self.runtime, scope)
    }
    fn conversation_deleted(&self, scope: &Scope<'_>) -> ProjectsResult<bool> {
        QueueRunOwner::conversation_deleted(self.runtime, scope)
    }
    fn holds_automatic(&self, scope: &Scope<'_>) -> bool {
        QueueRunOwner::holds_automatic(self.runtime, scope)
    }
    fn take_ended_hold(&self, scope: &Scope<'_>) -> bool {
        QueueRunOwner::take_ended_hold(self.runtime, scope)
    }
}
