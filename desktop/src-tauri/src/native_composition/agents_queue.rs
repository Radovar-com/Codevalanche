//! The prompt-queue wakeup's composition-side ports (FN-3 worker F's
//! `NativeQueueTickPorts`): FN-4's conversation listing and draft creation,
//! the wakeup session's checks over the shell's own session jar, and the
//! queued run's start/input/run routes answered in process by the same
//! `RunsService` the native ingress dispatches to.
use crate::proxy::cookies::{now_ms, SessionCookieJar};
use codevalanche_agent_runtime::{
    http::{
        runs::service::RunsService,
        AgentRequest, RequestLease,
    },
    runtime::queue_tick_ports::{ConversationLister, DispatchSession},
    workspace::{
        ports::{DraftConversationOwner, DraftConversationRequest},
        queue_transport::QueueRouteDispatch,
        BodyState,
    },
    AgentContext, AgentError, AgentResult,
};
use codevalanche_projects::{ProjectsContext, ProjectsError, ProjectsResult};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    sync::{atomic::AtomicBool, Arc, OnceLock, Weak},
};

fn store(ctx: &ProjectsContext) -> codevalanche_conversations::Context {
    codevalanche_conversations::Context::new(ctx.clone())
}
fn workspace_id(manifest: &Value) -> ProjectsResult<&str> {
    manifest["id"]
        .as_str()
        .ok_or_else(|| ProjectsError::new(404, "workspace_not_found", "Workspace not found."))
}

/// FN-4 `listExistingWorkspaceConversationsReadOnly`: the ids, in its order.
pub struct Fn4ConversationLister;
impl ConversationLister for Fn4ConversationLister {
    fn list(&self, ctx: &ProjectsContext, manifest: &Value) -> ProjectsResult<Vec<String>> {
        Ok(codevalanche_conversations::conversations::list(&store(ctx), workspace_id(manifest)?, "")?
            .iter()
            .filter_map(|row| row["id"].as_str().map(str::to_owned))
            .collect())
    }
}

/// `CODEVALANCHE_NATIVE_PERMISSION_HARNESS_DEFAULT_ID`.
const HARNESS_DEFAULT: &str = "codevalanche:harness-default";

/// `materializeWorkspacePromptQueueDraft`'s conversation: born with the
/// title, model, effort and launch permission of its first queued message
/// (`createWorkspaceConversation`, `titleSource: "prompt"`), idempotent by key.
pub struct Fn4QueueDrafts;
impl DraftConversationOwner for Fn4QueueDrafts {
    fn create(&self, ctx: &ProjectsContext, manifest: &Value, request: &DraftConversationRequest) -> ProjectsResult<String> {
        let permission = request
            .permission_value
            .as_deref()
            .filter(|value| !value.is_empty() && *value != HARNESS_DEFAULT);
        let input = json!({
            "idempotencyKey": request.idempotency_key,
            "title": request.title,
            "titleSource": "prompt",
            "modelId": request.model_id,
            "reasoningEffort": request.reasoning_effort,
            "permissionMode": permission,
        });
        let row = codevalanche_conversations::conversations::create(&store(ctx), workspace_id(manifest)?, &input)?;
        row["id"]
            .as_str()
            .map(str::to_owned)
            .ok_or_else(|| ProjectsError::new(500, "conversation_create_invalid", "conversation_create_invalid"))
    }
}

/// `dispatchCodevalancheDesktopPromptQueueHead`'s session checks: a user, and
/// the shell's native session still current (its jar answers only while the
/// session and its entitlement are unexpired).
pub struct JarDispatchSession {
    pub jar: Option<Arc<SessionCookieJar>>,
}
impl DispatchSession for JarDispatchSession {
    fn refusal(&self, ctx: &ProjectsContext) -> Option<&'static str> {
        if ctx.owner_id.trim().is_empty() {
            return Some("authenticated_session_required");
        }
        match &self.jar {
            Some(jar) if jar.native_snapshot(now_ms()).is_some_and(|(_, _, fenced)| !fenced) => None,
            _ => Some(codevalanche_agent_runtime::workspace::queue_tick::SESSION_EXPIRED_REFUSAL),
        }
    }
}

struct JarLease(Option<Arc<SessionCookieJar>>);
impl RequestLease for JarLease {
    fn assert_current(&self) -> AgentResult<()> {
        match &self.0 {
            Some(jar) if jar.native_snapshot(now_ms()).is_some_and(|(_, _, fenced)| !fenced) => Ok(()),
            _ => Err(AgentError::new(401, "authenticated_session_expired", "Authentication required.")),
        }
    }
}

/// The queued run's routes (`POST /agent/runs`, `/runs/<id>/input`,
/// `/runs/<id>/run`) answered by the native runs service in process, under
/// the wakeup's session. A route the service declines answers nothing.
pub struct InProcessRunRoutes {
    service: OnceLock<Weak<RunsService>>,
    jar: Option<Arc<SessionCookieJar>>,
}
impl InProcessRunRoutes {
    pub fn new(jar: Option<Arc<SessionCookieJar>>) -> Arc<Self> {
        Arc::new(Self { service: OnceLock::new(), jar })
    }
    /// Bound once the service that mounts the wakeup exists.
    pub fn bind(&self, service: &Arc<RunsService>) {
        let _ = self.service.set(Arc::downgrade(service));
    }
}
impl QueueRouteDispatch for InProcessRunRoutes {
    fn post(&self, ctx: &ProjectsContext, path: &str, body: &Value) -> Option<Value> {
        let service = self.service.get()?.upgrade()?;
        let request = AgentRequest {
            method: "POST".into(),
            path: path.to_owned(),
            query: BTreeMap::new(),
            query_pairs: Vec::new(),
            headers: BTreeMap::from([("content-type".to_owned(), "application/json".to_owned())]),
            body: BodyState::Json(body.clone()),
            cancelled: Arc::new(AtomicBool::new(false)),
        };
        let context = AgentContext {
            projects: ctx.clone(),
            request_id: format!("req_queue_{}", uuid::Uuid::new_v4()),
            now: ctx.now.clone(),
        };
        let response = service.dispatch(&context, &request, &JarLease(self.jar.clone()))?;
        serde_json::from_slice(&response.body).ok()
    }
}

#[cfg(test)]
#[path = "agents_queue_tests.rs"]
mod tests;
