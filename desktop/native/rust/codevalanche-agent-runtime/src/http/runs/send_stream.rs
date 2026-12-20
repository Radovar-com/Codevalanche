//! The Send owner admits and schedules the command. This response only follows it.
use super::{failure, Completion, RunStreamAnswer, RunsService};
use crate::{
    http::{
        response::AgentResponse,
        runs::service::{add_native_terminal_outcome, reply},
        AgentRequest, RequestLease,
    },
    kernel::RunStatus,
    projection_legacy_strings::StringTable,
    sse::{native::ObservationIdentity, protocol, pump, wake::Wake},
    AgentContext, AgentResult,
};
use serde_json::{json, Value};
use std::{sync::Arc, time::Duration};

impl RunsService {
    pub fn dispatch_send_stream(
        &self,
        ctx: &AgentContext,
        request: &AgentRequest,
        lease: &dyn RequestLease,
        identity: Arc<dyn ObservationIdentity>,
        project: impl FnOnce(&AgentContext, &Value, &mut Value) + Send + 'static,
    ) -> RunStreamAnswer {
        let admission = self.admit_send_stream(ctx, request, lease);
        self.observe_send_stream(ctx, request, lease, admission, identity, project)
    }

    /// Follows the already admitted Send without delivering it again.
    pub fn observe_send_stream(
        &self,
        ctx: &AgentContext,
        request: &AgentRequest,
        lease: &dyn RequestLease,
        admission: Option<AgentResponse>,
        identity: Arc<dyn ObservationIdentity>,
        project: impl FnOnce(&AgentContext, &Value, &mut Value) + Send + 'static,
    ) -> RunStreamAnswer {
        let open = || -> AgentResult<RunStreamAnswer> {
            let response = admission.ok_or_else(|| failure("send_unavailable"))?;
            if !(200..300).contains(&response.status) {
                return Ok(RunStreamAnswer::Refused(response));
            }
            let first =
                std::str::from_utf8(&response.body).map_err(|_| failure("send_receipt_invalid"))?;
            let mut strings = StringTable::default();
            let mut admitted = strings.decode(first)?;
            if admitted["ok"] == false {
                return Ok(RunStreamAnswer::Refused(response));
            }
            let id = admitted["runId"]
                .as_str()
                .filter(|id| {
                    admitted["ok"] == true
                        && admitted["receipt"]["received"] == true
                        && admitted["receipt"]["runId"] == *id
                })
                .ok_or_else(|| failure("send_receipt_unconfirmed"))?
                .to_owned();
            lease.assert_current()?;
            self.runtime.authorize_run(ctx, &id)?;
            let receipt = admitted["receipt"].clone();
            // Only native text Send receipts carry the state sequence.
            let state_seq = admitted["stateSeq"].as_u64().filter(|seq| *seq > 0);
            let first_frame = if state_seq.is_some() {
                admitted["decisionVersion"] = json!(1);
                let encoded = crate::projection_legacy_strings::encode(&admitted, &strings.snapshot());
                protocol::frame("send_receipt", &encoded)
            } else {
                protocol::frame("send_receipt", first)
            };
            self.stream_cycle(
                ctx,
                &id,
                0,
                request.cancelled.clone(),
                identity,
                Some(first_frame),
                state_seq,
                move |service, ctx, id, gone, wake| {
                    let Some((completion, head)) = service.follow_send(ctx, id, gone, wake)? else {
                        return Ok(None);
                    };
                    let (mut response, head) = match (completion, head) {
                        (Completion::Response(response), Some(head)) => (response, head),
                        other => return Ok(Some(other)),
                    };
                    if gone() {
                        return Ok(None);
                    }
                    let raw = std::str::from_utf8(&response.body)
                        .map_err(|_| failure("agent_response_invalid"))?;
                    let mut strings = StringTable::default();
                    let mut value = strings.decode(raw)?;
                    value["headSeq"] = json!(head);
                    project(ctx, &receipt, &mut value);
                    let status = RunStatus::read(&value["state"]);
                    add_native_terminal_outcome(&mut value, status);
                    response.body =
                        crate::projection_legacy_strings::encode(&value, &strings.snapshot())
                            .into_bytes();
                    Ok(Some((Completion::Response(response), Some(head))))
                },
            )
        };
        open().unwrap_or_else(|error| {
            RunStreamAnswer::Refused(reply(
                error.status,
                json!({"ok":false,"error":error.message}),
                false,
            ))
        })
    }

    fn follow_send(
        &self,
        ctx: &AgentContext,
        id: &str,
        gone: &dyn Fn() -> bool,
        wake: &Wake,
    ) -> AgentResult<Option<(Completion, Option<u64>)>> {
        let start = std::time::Instant::now();
        let lifetime = Duration::from_millis(pump::OBSERVATION_MAX_MS);
        while !gone() {
            let before = wake.generation();
            let execution = self.runtime.execution_observation(id)?;
            if !execution.running {
                let window = self
                    .runtime
                    .store
                    .read_window_for_wire(id, 0, 0)?
                    .ok_or_else(|| failure("run_not_found"))?;
                if window.terminal
                    && self
                        .runtime
                        .send_delivery_facts(ctx, id)?
                        .terminal_seq
                        .is_some()
                {
                    let completion = self.compose_completion(ctx, id)?;
                    if self.runtime.store.head_sequence(id)? == window.head_sequence {
                        return Ok(Some((completion, Some(window.head_sequence))));
                    }
                    continue;
                }
                if let Some(error) = execution.publication_error.or(execution.quota_pause_error) {
                    return Ok(Some((Completion::Thrown(error), None)));
                }
            }
            // A lost acknowledgement can leave a claimed turn without a terminal
            // event. The next reader resumes at its cursor without redelivery.
            let remaining = lifetime.saturating_sub(start.elapsed());
            if remaining.is_zero() {
                return Ok(Some((
                    Completion::Thrown("send_observation_renew".into()),
                    None,
                )));
            }
            wake.wait_since(before, remaining, gone);
        }
        Ok(None)
    }
}
