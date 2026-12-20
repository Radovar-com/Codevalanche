//! Economy at the Coordinator's tool boundary. Nothing is cached across calls.

use crate::engine::ChatRow;
use crate::turns::{TurnEnd, TurnOrigin, TurnRecord};
use crate::{Agent, AgentState, EventKind, Missions, Project};
use serde_json::{json, Value};
use std::collections::HashMap;

#[cfg(test)]
#[path = "repetition_page_tests.rs"]
mod page_tests;

#[cfg(test)]
#[path = "repetition_native_tests.rs"]
mod native_tests;

/// Evidence for the Coordinator's existing breaker. Only a wake carrying
/// this agent's result alone can repeat its work automatically. Treat every
/// missing observation, new request or possible change as a reason to run.
pub(super) fn blocked_replay(
    missions: &Missions,
    project: &Project,
    agent: &Agent,
    run: &str,
    message: &str,
    turns: &[TurnRecord],
) -> Option<Value> {
    let [.., previous, latest] = turns else {
        return None;
    };
    if agent.state != AgentState::Idle
        || project.coordinator_run_id.as_deref() != Some(run)
        || project.settings.agent_steps.contains_key(&agent.agent_id)
        || agent.run_id.as_deref() != Some(latest.run_id.as_str())
        || latest.answer != previous.answer
        || latest.report != previous.report
        || !blocked(previous)
        || !blocked(latest)
    {
        return None;
    }
    let store = &missions.store;
    let batch = store.wake_batch_for_run(run).ok()??;
    if batch.workspace_id != project.workspace_id
        || batch.run_id.as_deref() != Some(run)
        || batch.event_ids.len() != 1
    {
        return None;
    }
    let events = store.delivered_by(run).ok()?;
    let [event] = events.as_slice() else {
        return None;
    };
    if event.id != batch.event_ids[0]
        || event.kind != agent.agent_id
        || !matches!(
            event.event,
            Some(EventKind::AgentFinished | EventKind::CallFinished)
        )
    {
        return None;
    }
    if missions.ports.owner_queued(project)
        || !store
            .pending_inbox(&project.workspace_id, &agent.agent_id)
            .ok()?
            .is_empty()
    {
        return None;
    }
    for turn in [latest, previous] {
        let inbox = store.delivered_by(&turn.run_id).ok()?;
        let [item] = inbox.as_slice() else {
            return None;
        };
        if item.workspace_id != project.workspace_id
            || item.recipient != agent.agent_id
            || item.kind != "queue"
            || item.body != message
        {
            return None;
        }
        let files = missions.ports.turn_files(project, &turn.run_id)?;
        if !files.finished
            || !files.inside.is_empty()
            || !files.outside.is_empty()
            || !missions
                .ports
                .files_written(project, &turn.run_id)
                .is_empty()
        {
            return None;
        }
    }
    let active = missions.ports.active_tasks(&agent.conversation_id);
    if active.is_some_and(|count| count > 0) {
        return None;
    }
    let reads = |turn: &TurnRecord| {
        work::read_work(
            &missions.ports.run_events(&turn.run_id)?,
            active == Some(0) && turn.facts["active_tasks"] == 0,
        )
    };
    let work = reads(latest)?;
    if work != reads(previous)? {
        return None;
    }
    Some(json!({
        "ok": false, "code":"agent_circuit_breaker_tripped",
        "circuitBreaker":{"tripped":true,"reason":"repeated_blocked_work",
            "repeatedCommands":work.commands,"repeatedReads":work.reads,"action":"CHANGE_APPROACH"},
        "error":"The same instruction returned the same blocker and identical reads without file changes. No turn started. Use the existing result, change the instruction, or ask the owner. For an intentional retry after a change, explicitly use mode queue."
    }))
}

fn blocked(turn: &TurnRecord) -> bool {
    turn.origin == TurnOrigin::Coordinator
        && turn.retry_of_run_id.is_none()
        && turn.end == Some(TurnEnd::Finished)
        && turn.ended_at_ms.is_some()
        && turn.answer.as_deref().is_some_and(|s| !s.trim().is_empty())
        && (turn.facts["active_tasks"] == 0
            || (turn.facts["background_observable"] == false
                && turn.facts["active_tasks"].is_null()))
        && turn.facts.get("report_mismatch").is_none()
        && turn.report.as_ref().is_some_and(|r| {
            r["status"] == "blocked"
                && r["changed_files"].as_array().is_some_and(Vec::is_empty)
                && r.get("background").is_none()
        })
}

#[path = "repetition_work.rs"]
mod work;

/// Keep every timestamp and role, and every owner message verbatim. An identical
/// assistant body already in this reply can use a JSON Pointer to its full text.
/// Only point to the answer page actually present or an earlier literal, never a
/// preview, a chain of references, or a previous call the model may have lost.
pub(super) fn messages(rows: &[ChatRow], answer: Option<&str>) -> Value {
    let mut seen: HashMap<&str, usize> = HashMap::new();
    let mut messages = Vec::with_capacity(rows.len());
    for (index, row) in rows.iter().enumerate() {
        let body = row.text.as_str();
        // ShellPorts applies text::bound to messages even when the answer
        // page contains the full prefix. Refer only to bytes actually here,
        // keeping the exact suffix and Unicode scalar count for recovery.
        if row.role == "assistant" && answer != Some(body) {
            if let Some(prefix) = body
                .strip_suffix(crate::text::SHORTENED)
                .filter(|prefix| answer.is_some_and(|page| page.starts_with(prefix)))
            {
                let mut reference = json!({
                    "textRef":"/answer","prefixChars":prefix.chars().count(),
                    "suffix":crate::text::SHORTENED
                });
                if reference.to_string().len() < body.len() + r#"{"text":""}"#.len() {
                    reference["role"] = json!(row.role);
                    reference["at"] = json!(row.at);
                    messages.push(reference);
                    continue;
                }
            }
        }
        let pointer = if row.role != "assistant" {
            None
        } else if Some(body) == answer {
            Some("/answer".to_owned())
        } else {
            let first = *seen.entry(body).or_insert(index);
            (first != index).then(|| format!("/messages/{first}/text"))
        };
        // Account for the three extra bytes in the key. JSON escaping can
        // only increase the saving. Keep short replies as ordinary text.
        messages.push(match pointer.filter(|p| p.len() + 3 < body.len()) {
            Some(path) => json!({"role": row.role, "at": row.at, "textRef": path}),
            None => json!({"role": row.role, "at": row.at, "text": body}),
        });
    }
    Value::Array(messages)
}
