use super::{kernel, unknown, AgentResult, RuntimeStore};
use serde_json::{json, Value};

const MAX_DECISION_IDS: usize = 64;
const MAX_DECISION_ID_BYTES: usize = 256;

pub struct RunWindow {
    pub events: Vec<kernel::WireEvent>,
    pub pending_count: usize,
    pub head_sequence: u64,
    pub started_at: Option<String>,
    pub terminal: bool,
    pub(crate) send_decisions: Option<Value>,
}
/// The runs in memory are folded on a few threads, each holding one run's copy at a time:
/// the first history list waits for all of them, and the store waits with it.
pub(super) fn fold_loaded<T: Send>(
    loaded: &[(&String, &Vec<Value>)],
    shadows: &std::sync::Arc<crate::projection_legacy_strings::ShadowStrings>,
    fold: &(impl Fn(&str, Vec<kernel::WireEvent>) -> T + Sync),
) -> Vec<(String, T)> {
    let fold_all = |part: &[(&String, &Vec<Value>)]| -> Vec<(String, T)> {
        part.iter()
            .map(|(id, events)| {
                let events = events.iter().map(|e| kernel::WireEvent::new(e.clone(), shadows.clone())).collect();
                ((*id).clone(), fold(id, events))
            })
            .collect()
    };
    let threads = std::thread::available_parallelism().map_or(1, |n| n.get().min(4)).min(loaded.len().div_ceil(16));
    if threads < 2 {
        return fold_all(loaded);
    }
    std::thread::scope(|scope| {
        let parts: Vec<_> = loaded
            .chunks(loaded.len().div_ceil(threads))
            .map(|part| scope.spawn(|| fold_all(part)))
            .collect();
        parts.into_iter()
            .flat_map(|part| part.join().unwrap_or_else(|panic| std::panic::resume_unwind(panic)))
            .collect()
    })
}
impl RuntimeStore {
    /// Select the requested committed window. A checkpoint carries the head;
    /// historical payloads are loaded explicitly only when this window needs them.
    pub fn read_window_for_wire(
        &self,
        id: &str,
        after: u64,
        limit: usize,
    ) -> AgentResult<Option<RunWindow>> {
        self.read_wire_window(id, after, limit, None)
    }

    pub(crate) fn read_send_window_for_wire(
        &self,
        id: &str,
        after: u64,
        limit: usize,
        receipt_sequence: u64,
    ) -> AgentResult<Option<RunWindow>> {
        self.read_wire_window(id, after, limit, Some(receipt_sequence))
    }

    /// The run's kernel projection folded through `through` (inclusive), for a
    /// Send stream that must report the state after each delivered event but
    /// joined after the first one. The head answers its own projection; an
    /// earlier cursor refolds the committed history with the unchanged kernel.
    pub(crate) fn projection_through(
        &self,
        id: &str,
        through: u64,
    ) -> AgentResult<Option<kernel::WireProjection>> {
        let mut index = self.lock()?;
        let Some(position) = index.positions.get(id).copied() else {
            return Ok(None);
        };
        let run = &index.runs[position].1;
        if run.control || through > run.event_count as u64 {
            return Ok(None);
        }
        if through == run.event_count as u64 {
            return Ok(Some(run.complete()?.into_owned()));
        }
        if run.event_count > run.events.len() {
            self.hydrate_history(&mut index, id)?;
        }
        let run = &index.runs[position].1;
        let mut projection = kernel::projection_with_shadows(self.legacy.shadows()?);
        for event in run
            .events
            .iter()
            .take_while(|event| event["seq"].as_u64().is_some_and(|seq| seq <= through))
        {
            kernel::apply_projection(&mut projection, event)?;
        }
        Ok(Some(projection))
    }

    fn read_wire_window(
        &self,
        id: &str,
        after: u64,
        limit: usize,
        receipt_sequence: Option<u64>,
    ) -> AgentResult<Option<RunWindow>> {
        let mut index = self.lock()?;
        let Some(position) = index.positions.get(id) else {
            return Ok(None);
        };
        let position = *position;
        let run = &index.runs[position].1;
        let retained_from = run.event_count.saturating_sub(run.events.len()) as u64;
        if after < retained_from {
            self.hydrate_history(&mut index, id)?;
        }
        let run = &index.runs[position].1;
        let head_sequence = run.event_count as u64;
        // Journal verification enforces each run's committed monotonically increasing sequence.
        let start = run
            .events
            .partition_point(|event| event["seq"].as_u64().is_some_and(|seq| seq <= after));
        let shadows = self.legacy.shadows()?;
        let events: Vec<_> = run.events[start..]
            .iter()
            .take(limit)
            .map(|event| kernel::WireEvent::new(event.clone(), shadows.clone()))
            .collect();
        let complete = receipt_sequence.map(|_| run.complete()).transpose()?;
        let state = complete.as_deref().unwrap_or(&run.projection).logic_view();
        let started_at = state["startedAt"]
            .as_str()
            .filter(|text| chrono::DateTime::parse_from_rfc3339(text).is_ok())
            .map(str::to_owned);
        let send_decisions = receipt_sequence
            .filter(|receipt| {
                events.last().is_some_and(|event| event.value["seq"].as_u64() == Some(head_sequence))
                    && events.iter().any(|event| {
                        event.value["seq"].as_u64().is_some_and(|seq| seq > *receipt)
                            && is_send_decision_event(&event.value["kind"])
                    })
            })
            .map(|_| {
                let decisions = send_decisions(state)
                    .filter(|value| !crate::projection_legacy_strings::contains_shadows(value, &shadows));
                json!({"runId":id,"stateSeq":head_sequence,"decisions":decisions})
            });
        Ok(Some(RunWindow {
            events,
            pending_count: usize::try_from(head_sequence.saturating_sub(after))
                .map_err(|_| unknown())?,
            head_sequence,
            started_at,
            terminal: kernel::RunStatus::read(state).is_some_and(kernel::RunStatus::is_terminal),
            send_decisions,
        }))
    }
}

fn is_send_decision_event(kind: &Value) -> bool {
    kind.as_str().is_some_and(|kind| {
        kind.starts_with("approval.") || kind.starts_with("user_question.")
            || matches!(
                kind,
                "run.cancel.requested" | "plan.proposed" | "run.finished" | "run.failed" | "run.cancelled"
            )
    })
}

fn decision_id(value: &Value) -> Option<&str> {
    value.as_str().filter(|id| !id.is_empty() && id.len() <= MAX_DECISION_ID_BYTES)
}

fn send_decisions(state: &Value) -> Option<Value> {
    let approvals = state["pendingApprovalIds"].as_array()?;
    if approvals.len() > MAX_DECISION_IDS || approvals.iter().any(|id| decision_id(id).is_none()) {
        return None;
    }
    let tools = state["toolCalls"].as_array()?;
    let requested = tools.iter().filter(|tool| tool["status"] == "requested"
        && matches!(tool["capabilityId"].as_str(), Some("terminal.exec" | "mcp.call")))
        .take(MAX_DECISION_IDS + 1)
        .map(|tool| decision_id(&tool["toolCallId"]))
        .collect::<Option<Vec<_>>>()?;
    if requested.len() > MAX_DECISION_IDS {
        return None;
    }
    let is_active = |tool: &Value| matches!(tool["status"].as_str(), Some("requested" | "running"));
    let external = tools.iter().rev().find(|tool| tool["capabilityId"] == "external_agent.run");
    let running_external = match external.filter(|tool| is_active(tool)) {
        Some(tool) => Some(decision_id(&tool["toolCallId"])?),
        None => None,
    };
    let active_tool = match tools.iter().rev().find(|tool| is_active(tool)) {
        Some(tool) => json!({"capabilityId":decision_id(&tool["capabilityId"])?,"cancelPolicy":decision_id(&tool["cancelPolicy"])?}),
        None => Value::Null,
    };
    let plan_id = match state["planProposals"].as_array()?.last() {
        Some(plan) => Some(decision_id(&plan["planId"])?),
        None => None,
    };
    let question = &state["pendingUserQuestion"];
    let question = if question.is_null() {
        Value::Null
    } else {
        json!({"requestId":decision_id(&question["requestId"])?,"toolCallId":decision_id(&question["toolCallId"])?,
            "providerId":decision_id(&question["providerId"])?,"status":decision_id(&question["status"])?})
    };
    Some(json!({"status":kernel::RunStatus::read(state)?,"cancelRequested":state["cancelRequested"].as_bool()?,
        "pendingApprovalIds":approvals,"requestedApprovalToolIds":requested,"question":question,"planId":plan_id,
        "runningExternalToolCallId":running_external,"activeTool":active_tool}))
}
