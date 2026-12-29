//! A right to ASK, never a permission to read. This is intentionally outside
//! the generic approvals / remembered permissions / full-access decisions.
use super::{NativeRuntime, RunScope, OWNER_ROUTE_MARK};
use crate::{ports::ModelChoice, AgentContext};
use serde_json::Value;

pub const REQUEST_HTTPS_ONCE: &str = "request_secret_for_https";

pub(crate) fn primary_call(params: &Value, thread: &str, turn: &str) -> bool {
    !thread.is_empty()
        && !turn.is_empty()
        && params["threadId"] == thread
        && params["turnId"] == turn
        && params["callId"]
            .as_str()
            .is_some_and(|s| !s.trim().is_empty())
        && params["namespace"].is_null()
        && ["agentId", "subagentId", "parentThreadId", "parentRunId"]
            .iter()
            .all(|key| params[*key].is_null())
}

fn direct_send(event: &Value, id: &str, scope: &RunScope) -> bool {
    let start = &event["payload"];
    let binding = &start["nativeRunBinding"];
    event["kind"] == "run.started"
        && event["runId"] == id
        && start["admittedVia"] == OWNER_ROUTE_MARK
        && start["parentRunId"].is_null()
        && start["studioSendV1"]["input"].is_object()
        && start["sendAdmissionKey"].as_str().is_some_and(|s| !s.is_empty())
        && start["actor"]["id"] == scope.actor_id
        && start["workspace"]["id"] == scope.workspace_id
        && start["workspace"]["conversationId"] == scope.conversation_id
        && start["workspace"].get("queueClaim").is_none()
        && start["workspace"].get("queueRequest").is_none()
        && binding["origin"] == "studio"
        && binding["runId"] == id
        && binding["tenantId"] == scope.tenant_id
        && binding["userId"] == scope.actor_id
        && binding["workspaceId"] == scope.workspace_id
        && binding["conversationId"] == scope.conversation_id
}

impl NativeRuntime {
    pub fn https_request_active(&self, id: &str, choice: &ModelChoice) -> bool {
        self.owned.lock().is_ok_and(|runs| {
            runs.get(id).is_some_and(|run| {
                run.executing
                    && run.choice.as_ref() == Some(choice)
                    && !run.stop_requested.load(std::sync::atomic::Ordering::SeqCst)
            })
        })
    }

    pub fn can_ask_https_once(
        &self,
        ctx: &AgentContext,
        id: &str,
        scope: &RunScope,
        choice: &ModelChoice,
    ) -> bool {
        // Require the same live authority, reservation, model and Stop checks
        // in BOTH modes. The returned full-access flag never authorizes use.
        if self.native_full_access(ctx, id).is_err()
            || choice.harness_id != "codex"
            || !matches!(choice.driver_id.as_str(), "codex" | "openai")
        {
            return false;
        }
        let Ok(Some(window)) = self.store.read_window_for_wire(id, 0, 1) else {
            return false;
        };
        if !window
            .events
            .first()
            .is_some_and(|first| direct_send(&first.value, id, scope))
        {
            return false;
        }
        let Ok(runs) = self.owned.lock() else {
            return false;
        };
        runs.get(id).is_some_and(|run| {
            run.executing
                && &run.scope == scope
                && run.choice.as_ref() == Some(choice)
                && !run.stop_requested.load(std::sync::atomic::Ordering::SeqCst)
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn only_a_direct_studio_turn_in_the_primary_actor_can_ask() {
        let scope = RunScope {
            tenant_id: "tenant".into(),
            actor_id: "user".into(),
            workspace_id: "proj".into(),
            workspace_root: "example".into(),
            conversation_id: "chat".into(),
        };
        let event = json!({"kind":"run.started", "runId":"r", "payload":{
            "admittedVia": OWNER_ROUTE_MARK, "studioSendV1":{"input":{}}, "sendAdmissionKey":"admission",
            "actor":{"id":"user"}, "workspace":{"id":"proj","conversationId":"chat"},
            "nativeRunBinding":{"origin":"studio", "runId":"r",
                "tenantId":"tenant","userId":"user","workspaceId":"proj","conversationId":"chat"}}});
        assert!(direct_send(&event, "r", &scope));
        for key in [
            "origin",
            "runId",
            "userId",
            "tenantId",
            "conversationId",
            "workspaceId",
        ] {
            let mut other = event.clone();
            other["payload"]["nativeRunBinding"][key] = json!("foreign");
            assert!(!direct_send(&other, "r", &scope));
        }
        for (key, value) in [("admittedVia", "peer"), ("parentRunId", "parent")] {
            let mut other = event.clone();
            other["payload"][key] = json!(value);
            assert!(!direct_send(&other, "r", &scope));
        }
        for key in ["queueRequest", "queueClaim"] {
            let mut other = event.clone();
            other["payload"]["workspace"][key] = json!({"source":"another"});
            assert!(!direct_send(&other, "r", &scope));
        }
        for key in ["sendAdmissionKey", "studioSendV1", "actor", "workspace"] {
            let mut other = event.clone();
            other["payload"][key] = Value::Null;
            assert!(!direct_send(&other, "r", &scope));
        }
        let mut call = json!({"threadId":"t","turnId":"x","callId":"call"});
        assert!(primary_call(&call, "t", "x"));
        assert!(!primary_call(&call, "child", "x"));
        assert!(!primary_call(&call, "t", "other"));
        call["agentId"] = json!("helper");
        assert!(!primary_call(&call, "t", "x"));
    }
}
