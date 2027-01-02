use super::transitions::{fail, text};
use crate::{AgentResult, RuntimeStore};
use serde_json::{json, Value};
use std::collections::HashMap;
pub fn append_tool(
    store: &RuntimeStore,
    id: &str,
    kind: &str,
    payload: &Value,
    now: &str,
    owner: &str,
    runtime: &str,
) -> AgentResult<Value> {
    let cursor = OperationCursor::from_events(&store.read_run_for_wire(id)?)?;
    let payload = cursor.prepare(kind, payload, now, owner, runtime)?;
    store.append(id, kind, &payload, now)
}
/// A Stop closes a tool that was only requested. The turn can start that same
/// tool between the read and the write: the store refuses the stale write, and
/// the log is read again. Once the tool runs, its own end closes it.
pub(super) fn fail_unstarted_tool(
    store: &RuntimeStore,
    id: &str,
    tool: &Value,
    now: &str,
    before_write: &mut dyn FnMut(),
) -> AgentResult<()> {
    loop {
        let events = store.read_run_for_wire(id)?;
        let head = events.last().and_then(|event| event.value["seq"].as_u64());
        let projection = crate::kernel::replay_wire_events(&events)?;
        projection.assert_policy_known()?;
        let requested = projection.logic_view()["toolCalls"].as_array().into_iter().flatten()
            .any(|now| now["toolCallId"] == tool["toolCallId"] && now["status"] == "requested");
        if !requested {
            return Ok(());
        }
        let payload = json!({"toolCallId":tool["toolCallId"],"capabilityId":tool["capabilityId"],"providerId":tool["providerId"],"error":{"code":"run_cancelled_before_tool_start","message":crate::invocation::CANCELLED_BEFORE_TOOL_START}});
        let payload = OperationCursor::from_events(&events)?.prepare(
            "tool.failed", &payload, now, store.owner_id(), text(&tool["operation"]["runtimeInstanceId"]),
        )?;
        before_write();
        match store.append(id, "tool.failed", &payload, now) {
            Ok(_) => return Ok(()),
            Err(error) if error.code == "invalid_codevalanche_agent_event_log"
                && Some(store.head_sequence(id)?) != head => continue,
            Err(error) => return Err(error),
        }
    }
}
#[derive(Clone)]
pub(super) struct OperationCursor {
    seq: u64,
    required: bool,
    operations: HashMap<String, Value>,
    cancel: String,
    budget_seq: Option<String>,
    exhausted: bool,
    budget_dirty: bool,
}
impl OperationCursor {
    fn from_events(events: &[crate::kernel::WireEvent]) -> AgentResult<Self> {
        let projection=crate::kernel::replay_wire_events(events)?;
        projection.assert_policy_known()?;
        let state=projection.logic_view();
        let mut cursor = Self {
            seq: 0,
            required: false,
            operations: HashMap::new(),
            cancel: "0".into(),
            budget_seq: None,
            exhausted: false,
            budget_dirty: false,
        };
        for e in events {
            cursor.observe(&e.value)?;
        }
        cursor.exhausted = state["budget"]["exhausted"] == true;
        cursor.budget_dirty = false;
        Ok(cursor)
    }
    fn observe(&mut self, event: &Value) -> AgentResult<()> {
        self.seq = event["seq"]
            .as_u64()
            .ok_or_else(|| fail("run_event_sequence_invalid"))?;
        let payload = &event["payload"];
        if event["kind"] == "run.started" {
            self.required = payload["runtimeContractVersion"] == 1;
        }
        if let Some(op) = payload.get("operation").filter(|v| v.is_object()) {
            self.operations
                .insert(text(&payload["toolCallId"]).into(), op.clone());
        }
        if event["kind"] == "run.cancel.requested" {
            self.cancel = increment(&self.cancel)?;
        }
        if event["kind"] == "budget.updated" {
            self.budget_seq = Some(self.seq.to_string());
            self.budget_dirty = true;
        }
        Ok(())
    }
    fn prepare(
        &self,
        kind: &str,
        payload: &Value,
        now: &str,
        owner: &str,
        runtime: &str,
    ) -> AgentResult<Value> {
        let previous = self.operations.get(text(&payload["toolCallId"])).cloned();
        if !self.required && previous.is_none() {
            return Ok(payload.clone());
        }
        let budget_seq = self.budget_seq.clone();
        let cancel = self.cancel.clone();
        let needs_authority = ["fs.write_file", "fs.edit_file", "terminal.exec", "mcp.call"]
            .contains(&text(&payload["capabilityId"]));
        let mut operation = if kind == "tool.requested" {
            json!({"schemaVersion":1,"ownerId":owner,"runtimeInstanceId":runtime,"generation":"0","seq":"0","occurredAt":now,"payload":{"version":1,"operationId":payload["toolCallId"],"authority":{"state":if needs_authority{"not_evaluated"}else{"not_required"},"grantRef":null},"budget":{"snapshotEventSeq":budget_seq,"exhausted":self.exhausted},"deadlineAt":infer_deadline(&payload["input"],payload.get("_explicitDeadlineAt"),now)?,"cancelEpoch":cancel,"outcome":"pending"}})
        } else {
            let mut old = previous
                .ok_or_else(|| fail("codevalanche_agent_tool_operation_envelope_missing"))?;
            if old["ownerId"] != owner {
                return Err(fail("codevalanche_agent_tool_operation_owner_mismatch"));
            }
            old["seq"] = json!(increment(text(&old["seq"]))?);
            if old["runtimeInstanceId"] != runtime {
                old["generation"] = json!(increment(text(&old["generation"]))?);
            }
            old["runtimeInstanceId"] = json!(runtime);
            old["occurredAt"] = json!(now);
            old
        };
        operation["payload"]["budget"] =
            json!({"snapshotEventSeq":budget_seq,"exhausted":self.exhausted});
        operation["payload"]["cancelEpoch"] = json!(cancel);
        if needs_authority
            && matches!(
                text(&payload["error"]["code"]),
                "authority.denied" | "permission_not_granted"
            )
        {
            operation["payload"]["authority"] = json!({"state":"denied","grantRef":null});
        }
        let outcome = if kind == "tool.resolved" {
            "success"
        } else if kind != "tool.failed" {
            "pending"
        } else {
            match text(&payload["error"]["code"]) {
                "cancelled"
                | "operation_cancelled"
                | "run_cancelled_before_tool_start"
                | "terminal_cancelled" => "cancelled",
                "external_agent_interrupted_by_runtime_restart"
                | "operation_interrupted"
                | "stale_generation"
                | "stale_operation"
                | "stale_transport" => "interrupted",
                "approval_rejected"
                | "authority.denied"
                | "permission_not_granted"
                | "run_budget_exhausted"
                | "workspace_budget_exhausted"
                | "terminal_command_blocked"
                | "terminal_command_requires_approval" => "rejected",
                "first_chunk_timeout"
                | "inter_token_timeout"
                | "mcp_call_timed_out"
                | "operation_deadline_exceeded"
                | "provider_timeout"
                | "terminal_timeout"
                | "timed_out" => "timed_out",
                _ => "failed",
            }
        };
        operation["payload"]["outcome"] = json!(outcome);
        let mut payload = payload.clone();
        payload
            .as_object_mut()
            .unwrap()
            .remove("_explicitDeadlineAt");
        payload["operation"] = operation;

        Ok(payload)
    }
}
fn increment(value: &str) -> AgentResult<String> {
    let mut bytes = value.as_bytes().to_vec();
    if bytes.is_empty() || bytes.iter().any(|b| !b.is_ascii_digit()) {
        return Err(fail("operation_wire_integer_invalid"));
    }
    let mut carry = true;
    for b in bytes.iter_mut().rev() {
        if *b == b'9' {
            *b = b'0'
        } else {
            *b += 1;
            carry = false;
            break;
        }
    }
    if carry {
        bytes.insert(0, b'1')
    }
    if bytes.len() > 128 {
        return Err(fail("operation_wire_integer_overflow"));
    }
    Ok(String::from_utf8(bytes).unwrap())
}
pub(super) fn runtime_id() -> String {
    let mut b: [u8; 16] = rand::random();
    b[6] = (b[6] & 15) | 64;
    b[8] = (b[8] & 63) | 128;
    let h = b.iter().map(|n| format!("{n:02x}")).collect::<String>();
    format!(
        "{}-{}-{}-{}-{}",
        &h[..8],
        &h[8..12],
        &h[12..16],
        &h[16..20],
        &h[20..]
    )
}
impl super::NativeRuntime {
    pub(super) fn commit_tool(
        &self,
        id: &str,
        kind: &str,
        payload: &Value,
        now: &str,
    ) -> AgentResult<Value> {
        let mut cursors = self
            .operation_cache
            .lock()
            .map_err(|_| fail("run_owner_poisoned"))?;
        let head=self.store.head_sequence(id)?;
        if cursors.get(id).is_none_or(|cursor|cursor.seq!=head) {
            cursors.insert(
                id.into(),
                OperationCursor::from_events(&self.store.read_run_for_wire(id)?)?,
            );
        }
        let cursor = cursors.get_mut(id).unwrap();
        if cursor.budget_dirty {
            cursor.exhausted =
                self.state_unchecked(id)?.logic_view()["budget"]["exhausted"] == true;
            cursor.budget_dirty = false;
        }
        let prepared =
            cursor.prepare(kind, payload, now, self.store.owner_id(), &self.runtime_id)?;
        let committed = match self.store.append(id, kind, &prepared, now) {
            Ok(committed) => committed,
            // This exact error is the store's pre-write validator, never an uncertain
            // writer ACK. Re-read its verified history if a different native owner
            // committed metadata between our cursor and this admission; retry once.
            Err(error) if error.code == "invalid_codevalanche_agent_event_log" => {
                *cursor = OperationCursor::from_events(&self.store.read_run_for_wire(id)?)?;
                let prepared =
                    cursor.prepare(kind, payload, now, self.store.owner_id(), &self.runtime_id)?;
                self.store.append(id, kind, &prepared, now)?
            }
            Err(error) => return Err(error),
        };
        cursor.observe(&committed)?;
        Ok(committed)
    }
    /// Group commit (1.1.85.3 J): streamed `tool.stdout`/`tool.stderr`/`evidence.added`
    /// events of one run, committed together. Each payload is exactly what
    /// `commit_tool`/`commit` would prepare for it after the events before it.
    /// Answers the committed events in order, and the first failure, if any; a
    /// stale-cursor refusal continues one by one, with `commit_tool`'s own retry.
    pub(super) fn commit_many(
        &self,
        id: &str,
        items: &[(String, Value)],
        now: &str,
    ) -> (Vec<Value>, Option<crate::AgentError>) {
        let one_by_one = |from: usize, mut committed: Vec<Value>| {
            for (kind, payload) in &items[from..] {
                let result = if kind.starts_with("tool.") {
                    self.commit_tool(id, kind, payload, now)
                } else {
                    self.commit(id, kind, payload, now)
                };
                match result {
                    Ok(event) => committed.push(event),
                    Err(error) => return (committed, Some(error)),
                }
            }
            (committed, None)
        };
        if items.len() < 2 || !items.iter().all(|(kind, _)| crate::store::groupable(kind)) {
            return one_by_one(0, Vec::new());
        }
        let (committed, failure) = {
            let mut cursors = match self.operation_cache.lock() {
                Ok(cursors) => cursors,
                Err(_) => return (Vec::new(), Some(fail("run_owner_poisoned"))),
            };
            let prepared = (|| -> AgentResult<Vec<(String, Value)>> {
                let head = self.store.head_sequence(id)?;
                if cursors.get(id).is_none_or(|cursor| cursor.seq != head) {
                    cursors.insert(id.into(), OperationCursor::from_events(&self.store.read_run_for_wire(id)?)?);
                }
                let cursor = cursors.get_mut(id).unwrap();
                if cursor.budget_dirty {
                    cursor.exhausted = self.state_unchecked(id)?.logic_view()["budget"]["exhausted"] == true;
                    cursor.budget_dirty = false;
                }
                // What the cursor will have observed when each event commits.
                let mut ahead = cursor.clone();
                let mut prepared = Vec::with_capacity(items.len());
                for (kind, payload) in items {
                    let payload = if kind.starts_with("tool.") {
                        ahead.prepare(kind, payload, now, self.store.owner_id(), &self.runtime_id)?
                    } else {
                        payload.clone()
                    };
                    ahead.observe(&json!({"seq":ahead.seq + 1,"kind":kind,"payload":payload}))?;
                    prepared.push((kind.clone(), payload));
                }
                Ok(prepared)
            })();
            let prepared = match prepared {
                Ok(prepared) => prepared,
                // The one-by-one path gives the same refusal, or recovers from it.
                Err(_) => {
                    drop(cursors);
                    return one_by_one(0, Vec::new());
                }
            };
            let (committed, failure) = self.store.append_many(id, &prepared, now);
            if let Some(cursor) = cursors.get_mut(id) {
                for event in &committed {
                    if Some(cursor.seq + 1) == event["seq"].as_u64() && cursor.observe(event).is_ok() {
                        continue;
                    }
                    cursors.remove(id);
                    break;
                }
            }
            (committed, failure)
        };
        match failure {
            Some(error) if error.code == "invalid_codevalanche_agent_event_log" => {
                let from = committed.len();
                one_by_one(from, committed)
            }
            failure => (committed, failure),
        }
    }
    /// Why the turn ran without a snapshot, as its last event records it.
    fn no_snapshot_hint(&self, id: &str) -> Option<&'static str> {
        let artifacts = &self.services.artifacts;
        if let Some(first) = artifacts.undo_copies_going_on(id) {
            Some(if first { "undoCopyPending" } else { "undoCopyWaiting" })
        } else if artifacts.undo_snapshot_missing(id) {
            Some("undoCopyLate")
        } else {
            artifacts.undo_snapshot_not_begun(id).then_some("undoCopyNone")
        }
    }
    pub(super) fn commit(
        &self,
        id: &str,
        kind: &str,
        payload: &Value,
        now: &str,
    ) -> AgentResult<Value> {
        // The second writer has no turn manifest. Keep its reason on the
        // existing terminal event, after the last chance to get a zone snapshot.
        let mut marked;
        let ends = crate::kernel::EventKind::from_wire(kind).is_some_and(|event| event.ends_run());
        let payload = if ends
            && self.services.artifacts.undo_blocked_by_overlap(id)
            && payload.is_object()
            // A turn that only answered or looked changed nothing, so it has nothing to say about Undo.
            && !self.store.read_run(id).is_ok_and(|events| super::text_only::changed_nothing(&events)
                || kind == "run.finished" && super::text_only::only_answered(&events))
        {
            marked = payload.clone();
            marked["undoBlockedByOverlap"] = Value::Bool(true);
            &marked
        } else if let Some(reason) = (ends && payload.is_object()).then(|| self.no_snapshot_hint(id)).flatten() {
            marked = payload.clone();
            if let Ok(events) = self.store.read_run(id) {
                if super::text_only::may_have_changed_files(&events) {
                    marked[reason] = Value::Bool(true);
                }
                // Versions before 1.1.91 know only this one, and say it for commands alone.
                if super::text_only::ran_command(&events) {
                    marked["commandsWithoutUndo"] = Value::Bool(true);
                }
            }
            &marked
        } else {
            payload
        };
        let committed = self.store.append(id, kind, payload, now)?;
        if ends && payload["undoCopyPending"] == true {
            self.services.artifacts.undo_copies_told(id);
        }
        let mut cursors = self
            .operation_cache
            .lock()
            .map_err(|_| fail("run_owner_poisoned"))?;
        if let Some(cursor) = cursors.get_mut(id) {
            if Some(cursor.seq + 1) == committed["seq"].as_u64() {
                cursor.observe(&committed)?;
            } else {
                cursors.remove(id);
            }
        }
        Ok(committed)
    }
}

/// Existing explicitly selected tool deadlines only; absent inputs stay unbounded.
pub fn infer_deadline(input: &Value, explicit: Option<&Value>, at: &str) -> AgentResult<Value> {
    if let Some(value) = explicit {
        if value.is_null() {
            return Ok(Value::Null);
        }
        let raw = value
            .as_str()
            .ok_or_else(|| fail("codevalanche_agent_tool_operation_deadline_invalid"))?;
        let parsed = chrono::DateTime::parse_from_rfc3339(raw)
            .map_err(|_| fail("codevalanche_agent_tool_operation_deadline_invalid"))?;
        if parsed
            .with_timezone(&chrono::Utc)
            .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
            != raw
        {
            return Err(fail("codevalanche_agent_tool_operation_deadline_invalid"));
        }
        return Ok(value.clone());
    }
    let Some(timeout) = input
        .get("timeoutMs")
        .filter(|v| !v.is_null())
        .or_else(|| input.get("requestTimeoutMs"))
    else {
        return Ok(Value::Null);
    };
    let ms = timeout
        .as_f64()
        .filter(|n| n.is_finite() && n.fract() == 0. && *n >= 1. && *n <= 86_400_000.)
        .ok_or_else(|| fail("codevalanche_agent_tool_operation_timeout_invalid"))?;
    let at = chrono::DateTime::parse_from_rfc3339(at)
        .map_err(|_| fail("codevalanche_agent_tool_operation_deadline_invalid"))?;
    let deadline = at
        .checked_add_signed(chrono::Duration::milliseconds(ms as i64))
        .ok_or_else(|| fail("codevalanche_agent_tool_operation_deadline_invalid"))?;
    Ok(json!(deadline
        .with_timezone(&chrono::Utc)
        .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)))
}

#[cfg(test)]
#[path = "operations_stop_tests.rs"]
mod stop_tests;
