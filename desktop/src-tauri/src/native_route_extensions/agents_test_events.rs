//! P11 (execution 36): the installed-app probe's late-event hook.
//!
//! `POST /api/codevalanche-desktop/agent/test/append-event` with
//! `{runId, kind, payload}` delivers one event to a run as a running actor's
//! event is delivered (`NativeRuntime::append_actor_event_for_probe`): the
//! store's validator and the kernel decide, and a refusal answers with the
//! engine's status and error. The path is not in the agent route table and
//! the row answers it only in `--test-mode` (`playlist_mode::enabled`); in a
//! person's app it is not routed at all.
use super::{denied, extension, AgentIngress, SessionAdmission};
use crate::proxy::http_ingress::extensions::{ExtensionRequest, ExtensionResponse};
use ::http::Method;
use codevalanche_agent_runtime::{
    http::{response::AgentResponse, routes, NativeIngressAdmission},
    workspace::BodyState,
    AgentError,
};
use serde_json::{json, Value};
use std::collections::BTreeMap;

pub(super) const PATH: &str = "/api/codevalanche-desktop/agent/test/append-event";
static ROUTE: routes::RouteDefinition = routes::RouteDefinition {
    path: PATH,
    methods: &[("POST", "agent.run")],
};

fn invalid() -> AgentError {
    AgentError::new(400, "agent_test_event_invalid", "agent_test_event_invalid")
}

pub(super) fn serve(
    ingress: &AgentIngress,
    request: &ExtensionRequest<'_>,
    path: String,
) -> Result<ExtensionResponse, &'static str> {
    if !ingress.test_mode() {
        return Err("agent_route");
    }
    let services = ingress.services().ok_or("agent_services_unavailable")?;
    let runs = services.runs.clone().ok_or("agent_family_unowned")?;
    if *request.method != Method::POST {
        let mut response = AgentResponse::json(405, &json!({"ok":false}));
        response.headers.insert("allow".into(), "POST".into());
        return Ok(extension(response));
    }
    let agent = ingress.agent_request(request, path);
    let ctx = ingress.context(&services.authorization, request.session, &agent.headers)?;
    let admission = SessionAdmission {
        session: request.session.clone(),
        message_contract: ingress.message_contract.as_ref(),
    };
    let route = routes::RouteMatch {
        definition: &ROUTE,
        params: BTreeMap::new(),
    };
    let admitted = match admission.admit(&ctx, &agent, &route, "agent.run") {
        Ok(admitted) => admitted,
        Err(error) => return Ok(denied(error, false)),
    };
    let BodyState::Json(body) = &agent.body else {
        return Ok(denied(invalid(), false));
    };
    let (Some(run_id), Some(kind), Some(payload)) = (
        body["runId"].as_str(),
        body["kind"].as_str(),
        body.get("payload").filter(|payload| payload.is_object()),
    ) else {
        return Ok(denied(invalid(), false));
    };
    if let Err(error) = admitted.lease.assert_current() {
        return Ok(denied(error, false));
    }
    Ok(extension(
        match runs
            .runtime
            .append_actor_event_for_probe(&admitted.context, run_id, kind, payload)
        {
            Ok(event) => AgentResponse::json(200, &json!({"ok":true,"event":event})),
            Err(error) => AgentResponse::json(
                error.status,
                &json!({"ok":false,"error":error.message,"code":error.code,
                    "details":error.details.unwrap_or(Value::Null)}),
            ),
        },
    ))
}

#[cfg(test)]
#[path = "agents_test_events_tests.rs"]
mod tests;
