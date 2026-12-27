//! In-process route composition. The ingress retains session verification.
pub mod input;
pub mod metadata;
pub mod prediction;
pub mod prediction_service;
pub mod response;
pub(crate) mod review_reply;
pub(crate) mod workspace_reads;
pub mod runs;
pub mod routes;
use crate::workspace::{BodyState, WorkspaceRequest, WorkspaceRuntime};
use crate::{AgentContext, AgentError, AgentResult};
use codevalanche_projects::http::NativeResponse;
use serde_json::json;
use std::{
    collections::BTreeMap,
    sync::{atomic::AtomicBool, Arc},
};
#[derive(Clone)]
pub struct AgentRequest {
    pub method: String,
    pub path: String,
    pub query: BTreeMap<String, String>,
    /// Ordered decoded pairs retain duplicate-sensitive pagination validation.
    /// `query` contains the first value of each key, matching URLSearchParams.get.
    pub query_pairs: Vec<(String, String)>,
    pub headers: BTreeMap<String, String>,
    pub body: BodyState,
    pub cancelled: Arc<AtomicBool>,
}
pub trait RequestLease: Send + Sync {
    fn assert_current(&self) -> AgentResult<()>;
}
pub struct AdmittedRequest {
    pub context: AgentContext,
    pub lease: Box<dyn RequestLease>,
}
pub trait NativeIngressAdmission: Send + Sync {
    fn admit(
        &self,
        context: &AgentContext,
        request: &AgentRequest,
        route: &routes::RouteMatch<'_>,
        action: &str,
    ) -> AgentResult<AdmittedRequest>;
}
pub struct PreparedWorkspace {
    pub admitted: AdmittedRequest,
    pub request: WorkspaceRequest,
    pub suppress_body: bool,
}
fn admission_error(error: AgentError, head: bool) -> NativeResponse {
    let mut response =
        NativeResponse::json(error.status, json!({"ok":false,"error":error.message}));
    response.suppress_body = head;
    response
}
pub fn prepare_workspace(
    ctx: &AgentContext,
    request: &AgentRequest,
    host: &dyn NativeIngressAdmission,
) -> Option<Result<PreparedWorkspace, NativeResponse>> {
    let route = routes::route_for(&request.path)?;
    let workspace_id = *route.params.get("workspaceId")?;
    if request.method == "OPTIONS" {
        let mut response = NativeResponse::empty(204);
        response.headers.insert(
            "allow".into(),
            route.definition.allowed_methods().join(", "),
        );
        return Some(Err(response));
    }
    let Some(action) = route.definition.action(&request.method) else {
        return Some(Err(NativeResponse::empty(405)));
    };
    let head = request.method == "HEAD";
    let admitted = match host.admit(ctx, request, &route, action) {
        Ok(value) => value,
        Err(error) => return Some(Err(admission_error(error, head))),
    };
    if admitted.context.projects.tenant_id != ctx.projects.tenant_id
        || admitted.context.projects.owner_id != ctx.projects.owner_id
    {
        return Some(Err(admission_error(
            AgentError::new(
                403,
                "codevalanche_agent_run_caller_required",
                "codevalanche_agent_run_caller_required",
            ),
            head,
        )));
    }
    if let Err(error) = admitted.lease.assert_current() {
        return Some(Err(admission_error(error, head)));
    };
    let suffix = route.definition.path.split_once("/[workspaceId]/")?.1;
    let conversation_id = route
        .params
        .get("conversationId")
        .map(|id| (*id).to_owned());
    let tail = if conversation_id.is_some() {
        "harness-turn"
    } else {
        suffix
    };
    let workspace = WorkspaceRequest {
        method: if head {
            "GET".into()
        } else {
            request.method.clone()
        },
        workspace_id: workspace_id.into(),
        conversation_id,
        tail: tail.into(),
        query: request.query.clone(),
        body: request.body.clone(),
        cancelled: request.cancelled.clone(),
    };
    Some(Ok(PreparedWorkspace {
        admitted,
        request: workspace,
        suppress_body: head,
    }))
}
pub fn dispatch_workspace(
    ctx: &AgentContext,
    request: &AgentRequest,
    host: &dyn NativeIngressAdmission,
    workspace: &WorkspaceRuntime,
) -> Option<NativeResponse> {
    let prepared = prepare_workspace(ctx, request, host)?;
    Some(match prepared {
        Err(response) => response,
        Ok(prepared) => {
            let mut response =
                workspace.dispatch(&prepared.admitted.context.projects, prepared.request);
            response.suppress_body |= prepared.suppress_body;
            response
        }
    })
}
