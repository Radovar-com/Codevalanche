//! `GET runs/[runId]/events/stream`: a view that only watches a run
//! (`?afterSeq=N` = the last sequence the view holds; absent = from now).
//! Read-only, under the same run authorization as `GET .../events`; nothing
//! here executes, owns, settles or cancels the run.
use super::execution::stream_headers;
use super::service::{reply, RunsService};
use crate::{
    http::{response::AgentResponse, routes, AgentRequest, RequestLease},
    sse::native::{observe_store, ObservationIdentity, ObservationStream},
    AgentContext, AgentResult,
};
use serde_json::json;
use std::{collections::BTreeMap, sync::Arc};

pub enum ObservationAnswer {
    /// An ordinary JSON answer given before any stream opened.
    Refused(AgentResponse),
    Stream {
        headers: BTreeMap<String, String>,
        stream: ObservationStream,
    },
}

impl RunsService {
    /// Route-level entry of the observation stream: matching, OPTIONS/405,
    /// request lease, path parameter, run authorization, the run's head and
    /// the cursor, in the retained route's order.
    pub fn dispatch_observation(
        &self,
        ctx: &AgentContext,
        request: &AgentRequest,
        lease: &dyn RequestLease,
        identity: Arc<dyn ObservationIdentity>,
    ) -> Option<ObservationAnswer> {
        let route = routes::route_for(&request.path)?;
        if !route.definition.path.ends_with("/[runId]/events/stream") {
            return None;
        }
        let raw = *route.params.get("runId")?;
        if request.method == "OPTIONS" {
            let mut response = AgentResponse { status: 204, headers: Default::default(), body: vec![] };
            response.headers.insert("allow".into(), route.definition.allowed_methods().join(", "));
            return Some(ObservationAnswer::Refused(response));
        }
        if route.definition.action(&request.method).is_none() {
            return Some(ObservationAnswer::Refused(AgentResponse {
                status: 405,
                headers: Default::default(),
                body: vec![],
            }));
        }
        let answer = (|| -> AgentResult<ObservationAnswer> {
            lease.assert_current()?;
            let decoded = super::query::decode_param(raw).unwrap_or_default();
            if !super::query::read_id(&decoded) {
                return Ok(ObservationAnswer::Refused(reply(
                    400,
                    json!({"ok":false,"error":"run_id_invalid"}),
                    false,
                )));
            }
            if let Err(error) = self.runtime.authorize_run(ctx, &decoded) {
                if error.status == 403
                    || error.status == 404
                    || matches!(
                        error.code.as_str(),
                        "codevalanche_agent_run_caller_required"
                            | "codevalanche_agent_run_workspace_root_mismatch"
                            | "codevalanche_agent_run_workspace_not_authorized"
                    )
                {
                    return Ok(ObservationAnswer::Refused(reply(
                        403,
                        json!({"ok":false,"error":"codevalanche_agent_run_workspace_not_authorized"}),
                        false,
                    )));
                }
                return Err(error);
            }
            let head = self.runtime.store.head_sequence(&decoded)?;
            if head == 0 {
                return Ok(ObservationAnswer::Refused(reply(
                    404,
                    json!({"ok":false,"error":"run_not_found"}),
                    false,
                )));
            }
            let after = match super::query::cursor(&request.query_pairs) {
                serde_json::Value::Null => head,
                value => match value.as_u64() {
                    Some(after) => after,
                    None => {
                        return Ok(ObservationAnswer::Refused(reply(
                            400,
                            json!({"ok":false,"error":"after_seq_invalid"}),
                            false,
                        )))
                    }
                },
            };
            let stream = observe_store(
                self.runtime.store.clone(),
                decoded,
                after,
                request.cancelled.clone(),
                identity,
            )?;
            Ok(ObservationAnswer::Stream { headers: stream_headers(), stream })
        })();
        Some(answer.unwrap_or_else(|error| {
            ObservationAnswer::Refused(reply(500, json!({"ok":false,"error":error.message}), false))
        }))
    }
}
