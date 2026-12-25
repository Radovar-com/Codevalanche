//! The one completion composer shared by `POST runs/[runId]/run` and the
//! execution stream `POST runs/[runId]/run/stream`.
//!
//! It mirrors the retained Node wrapper
//! `executeCodevalancheDesktopAgentRunWithSubscriptionQuota`: the native
//! Runtime owns execution, quota and publication; this module only waits for
//! the whole foreground cycle to settle and composes the API envelope from
//! the owner's typed status. Waiting reads the in-memory owner status only:
//! no journal history is copied inside the loop. The final state is read once.
use super::service::{encoded, reply, RunsService};
use crate::{
    http::response::AgentResponse,
    kernel::RunStatus,
    projection::{array, text},
    sse::wake::Wake,
    AgentContext, AgentResult,
};
use serde_json::{json, Value};
use std::time::Duration;

/// What the execution produced, in the vocabulary both transports need.
pub enum Completion {
    /// The ordinary agent API envelope (Node `CodevalancheAgentApiResponse`).
    /// The stream emits these bytes as `final_response`; the plain route answers
    /// them with HTTP 200.
    Response(AgentResponse),
    /// A failure Node throws past the API envelope: the plain route answers 500
    /// `{ok:false,error}`, the stream emits `event: error`.
    Thrown(String),
}

/// Reason the waiter stopped before the cycle settled.
pub enum Released {
    Detached,
}

impl RunsService {
    /// Enters the native execution cycle. The Runtime spawns the productive
    /// actor itself; this returns as soon as the cycle owns the run.
    pub(super) fn begin_execution(&self, ctx: &AgentContext, id: &str) -> Result<(), String> {
        // Node reads the quota scope from the replayed run before anything else.
        let identity_missing = || "codevalanche_desktop_agent_quota_workspace_identity_missing".to_owned();
        if self.runtime.store.head_sequence(id).map_err(|e| e.message)? == 0 {
            return Err(identity_missing());
        }
        let state = self.runtime.state(ctx, id).map_err(|e| e.message)?;
        let workspace = &state.logic_view()["workspace"];
        let root = text(&workspace["rootRef"])
            .strip_prefix("local:")
            .map(crate::projection::js_trim)
            .unwrap_or("");
        if root.is_empty() || crate::projection::js_trim(text(&workspace["id"])).is_empty() {
            return Err(identity_missing());
        }
        self.runtime
            .execute(ctx, id)
            .map(|_| ())
            .map_err(|error| error.message)
    }

    /// Waits until the Runtime reports that the whole foreground cycle has
    /// ended (including the gap between two requested actions). `released` lets
    /// a detached stream stop waiting without touching productive work.
    pub(super) fn await_settled(
        &self,
        id: &str,
        released: &dyn Fn() -> bool,
        wake: &Wake,
    ) -> AgentResult<Result<(), Released>> {
        loop {
            let before = wake.generation();
            if !self.runtime.execution_observation(id)?.running {
                return Ok(Ok(()));
            }
            if released() {
                return Ok(Err(Released::Detached));
            }
            wake.wait_since(before, Duration::MAX, released);
        }
    }

    /// Composes the envelope after the cycle settled.
    pub(super) fn compose_completion(&self, ctx: &AgentContext, id: &str) -> AgentResult<Completion> {
        let status = self.runtime.execution_observation(id)?;
        if let Some(code) = status.publication_error {
            // Canonical journal/publication failure: the API owner's catch.
            return Ok(Completion::Response(reply(
                200,
                json!({"requestId":ctx.request_id,"ok":false,"runId":id,"error":code}),
                false,
            )));
        }
        if let Some(error) = status.quota_pause_error {
            // Node `quotaResponse`: the exact checkpoint projection and reason.
            let Some(checkpoint) = status.quota_pause else {
                return Ok(Completion::Thrown(error));
            };
            let envelope = json!({"requestId":ctx.request_id,"ok":false,"runId":id,"quotaCheckpoint":checkpoint,"error":error});
            // P09 P1: the paused run's own reduced state rides along, so a
            // client never replays the journal to learn where the run stands.
            return Ok(Completion::Response(match self.runtime.state(ctx, id) {
                Ok(state) => encoded(200, envelope, Some(&state), &[], false)?,
                Err(error) => return Ok(Completion::Thrown(error.message)),
            }));
        }
        // A transcript projection failure is logged by its owner and keeps the
        // provider's durable result; it never changes the answer.
        let state = match self.runtime.state(ctx, id) {
            Ok(state) => state,
            Err(error) => return Ok(Completion::Thrown(error.message)),
        };
        let view = state.logic_view();
        if pending_actor(view, status.retained) {
            return Ok(Completion::Response(reply(
                200,
                json!({"requestId":ctx.request_id,"ok":false,"runId":id,"error":PENDING}),
                false,
            )));
        }
        // A11 long-thread guard: `final_response` rides over SSE (1 MiB frame cap).
        // When a 1000-step run accumulates hundreds of `evidence.added` entries,
        // cap the wire projection's `evidence` array to its newest 64 items while
        // keeping the durable journal lossless for `/steps` and transcript readers.
        let mut bounded_state;
        let wire_state = if view["evidence"].as_array().is_some_and(|items| items.len() > 64) {
            bounded_state = state.clone();
            if let Some(items) = std::sync::Arc::make_mut(&mut bounded_state.state).get_mut("evidence").and_then(Value::as_array_mut) {
                let keep = items.len().saturating_sub(64);
                items.drain(..keep);
            }
            &bounded_state
        } else {
            &state
        };
        Ok(Completion::Response(encoded(
            200,
            json!({"requestId":ctx.request_id,"ok":true,"runId":id}),
            Some(wire_state),
            &[],
            false,
        )?))
    }

    /// Node `reportCodevalancheDesktopAgentRunOnUnverifiedJournal`, applied by
    /// the plain `/run` route only.
    pub(super) fn report_on_unverified_journal(
        &self,
        ctx: &AgentContext,
        id: &str,
        response: AgentResponse,
    ) -> AgentResult<AgentResponse> {
        let truth = self.runtime.store.runtime_truth()?;
        if truth["truthMode"] != "invalid-for-mutation" {
            return Ok(response);
        }
        let mut body: Value = serde_json::from_slice(&response.body).map_err(|_| {
            crate::AgentError::new(500, "agent_response_invalid", "agent_response_invalid")
        })?;
        if body["ok"] == true {
            let request = body["requestId"].clone();
            let run = if body["runId"].is_null() { json!(id) } else { body["runId"].clone() };
            return Ok(reply(
                200,
                json!({"requestId":request,"ok":false,"runId":run,"runtimeTruth":truth,"error":mutation_error(&truth)}),
                false,
            ));
        }
        let _ = ctx;
        body["runtimeTruth"] = truth;
        Ok(reply(response.status, body, false))
    }
}

/// The actor is still the run's live owner although the foreground cycle has
/// returned. Such a cycle is not a completed execution and is never answered as
/// a success (brief: a pending actor never becomes a successful final response).
pub const PENDING: &str = "codevalanche_agent_run_completion_pending";

fn pending_actor(state: &Value, retained: bool) -> bool {
    if RunStatus::read(state) != Some(RunStatus::Running) {
        return false;
    }
    let _ = retained;
    array(&state["toolCalls"])
        .iter()
        .any(|tool| matches!(text(&tool["status"]), "requested" | "running"))
}

/// Node `buildCodevalancheRuntimeTruthMutationError`.
pub fn mutation_error(truth: &Value) -> String {
    let mode = truth["truthMode"].as_str().unwrap_or("missing");
    if mode == "event-log-busy" {
        return [
            "codevalanche_runtime_truth_not_durable",
            mode,
            "event-log=locked-by-another-process",
            "another process is holding the durable event log; retry this action shortly",
        ]
        .join(":");
    }
    let verification = &truth["verification"];
    let state = match verification["state"].as_str().filter(|s| !s.is_empty()) {
        Some(state) => format!("event-log={state}"),
        None => "event-log=unconfigured".into(),
    };
    let mut parts = vec![
        "codevalanche_runtime_truth_not_durable".to_owned(),
        mode.to_owned(),
        state,
    ];
    if let Some(line) = verification["firstInvalidLine"]
        .as_u64()
        .filter(|line| *line > 0)
    {
        parts.push(format!("line={line}"));
    }
    parts.push("set CODEVALANCHE_AGENT_EVENT_LOG_ROOT to a clean durable event-log directory before running mutating desktop actions".into());
    parts.join(":")
}

/// `createCodevalancheDesktopAgentRequestId(prefix)`: `${prefix}_${randomUUID()}`.
pub fn generated_request_id(prefix: &str) -> String {
    let mut b: [u8; 16] = rand::random();
    b[6] = (b[6] & 15) | 64;
    b[8] = (b[8] & 63) | 128;
    let h = b.iter().map(|n| format!("{n:02x}")).collect::<String>();
    format!(
        "{prefix}_{}-{}-{}-{}-{}",
        &h[..8],
        &h[8..12],
        &h[12..16],
        &h[16..20],
        &h[20..]
    )
}
