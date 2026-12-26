//! B3 (mandate "ordinea mesajelor", 5 Dec 2026): every decision that waits on
//! the owner has its own identity, author, destination, actions and outcome.
//!
//! A worker's pending request (a command approval, a question of its CLI) is
//! the agent runtime's; the engine keeps a trace of it here, keyed by the
//! request itself (`worker:<run>:<approvalId|requestId>`), so one header can
//! say "2 decisions" while each one is resolved, refused, stopped or replaced
//! on its own, and the traces survive a restart. The Coordinator's own
//! questions (`missions_ask_owner`) keep their table; they are listed here
//! with the same shape (`question:<requestId>`).
//!
//! The ledger lives in `missions_watch_state` (`decision:<id>`): no schema
//! change, so an older build opens the file as before.

use rusqlite::{params, OptionalExtension};
use serde_json::{json, Value};

use crate::engine::{hex, Missions};
use crate::error::{MissionsError, MissionsResult};
use crate::model::{Agent, AgentState};
use crate::questions::QuestionState;

const KEY_PREFIX: &str = "decision:";
/// How many ended traces a project lists, newest first.
const LISTED_ENDED: usize = 50;

/// What the owner (or the app on their behalf) did with a worker's request.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WorkerOutcome {
    Approved,
    Denied,
}

impl WorkerOutcome {
    pub fn parse(value: &str) -> Option<WorkerOutcome> {
        match value {
            "approved" => Some(WorkerOutcome::Approved),
            "denied" => Some(WorkerOutcome::Denied),
            _ => None,
        }
    }
    fn as_str(self) -> &'static str {
        match self {
            WorkerOutcome::Approved => "approved",
            WorkerOutcome::Denied => "denied",
        }
    }
}

/// The identity of a worker's pending request card: the run and the
/// request's own id. A card without one is keyed by its content.
pub fn worker_decision_id(card: &Value) -> String {
    let run = card["runId"].as_str().unwrap_or_default();
    match card["approvalId"].as_str().or(card["requestId"].as_str()) {
        Some(id) if !id.is_empty() => format!("worker:{run}:{id}"),
        _ => format!("worker:{run}:{}", hex(&card.to_string(), 24)),
    }
}

fn worker_decision(agent: &Agent, card: &Value, now: i64) -> Value {
    let approval = card["kind"] == "approval";
    let summary = if approval {
        card["command"].as_str().unwrap_or_default().to_owned()
    } else {
        card["questions"][0]["prompt"].as_str().unwrap_or_default().to_owned()
    };
    let actions: Vec<Value> = if approval {
        vec![json!("approve"), json!("deny")]
    } else {
        vec![json!("answer")]
    };
    json!({
        "decisionId": worker_decision_id(card),
        "revision": 1,
        "kind": if approval { "worker_approval" } else { "worker_question" },
        "author": {"kind": "worker", "agentId": agent.agent_id, "title": agent.title},
        "destination": {"conversationId": agent.conversation_id, "runId": card["runId"].as_str().or(agent.run_id.as_deref()), "agentId": agent.agent_id},
        "requestRef": card["approvalId"].as_str().or(card["requestId"].as_str()).unwrap_or_default(),
        "summary": crate::text::bound(&summary, 2000),
        "actions": actions,
        "state": "open",
        "outcome": null,
        "createdAtMs": now,
        "endedAtMs": null,
    })
}

fn question_decision(project: &crate::model::Project, q: &crate::questions::OwnerQuestion) -> Value {
    let mut actions: Vec<Value> = (0..q.options.len()).map(|i| json!(format!("option:{i}"))).collect();
    actions.push(json!("free"));
    actions.push(json!("dismiss"));
    let (state, outcome) = match q.state {
        QuestionState::Open => ("open", Value::Null),
        QuestionState::Answered => match q.chosen {
            Some(option) => ("resolved", json!({"action": "option", "option": option, "text": q.note, "atMs": q.ended_at_ms})),
            None => ("resolved", json!({"action": "free", "text": q.note, "atMs": q.ended_at_ms})),
        },
        QuestionState::Dismissed => ("resolved", json!({"action": "dismissed", "text": q.note, "atMs": q.ended_at_ms})),
        QuestionState::Deleted => ("stopped", json!({"action": "stopped", "atMs": q.ended_at_ms})),
    };
    json!({
        "decisionId": format!("question:{}", q.request_id),
        "revision": if state == "open" { 1 } else { 2 },
        "kind": "coordinator_question",
        "author": {"kind": "coordinator"},
        "destination": {"conversationId": project.coordinator_conversation_id, "runId": q.run_id, "agentId": null},
        "requestRef": q.request_id,
        "summary": q.question,
        "actions": actions,
        "state": state,
        "outcome": outcome,
        "createdAtMs": q.created_at_ms,
        "endedAtMs": q.ended_at_ms,
    })
}

/// Ends an open trace: its state, its outcome and one revision more.
fn end(decision: &mut Value, state: &str, outcome: Value, now: i64) {
    decision["state"] = json!(state);
    decision["outcome"] = outcome;
    decision["endedAtMs"] = json!(now);
    decision["revision"] = json!(decision["revision"].as_u64().unwrap_or(1) + 1);
}

fn read_all(conn: &rusqlite::Connection, workspace_id: &str) -> rusqlite::Result<Vec<Value>> {
    let mut stmt = conn.prepare("SELECT value FROM missions_watch_state WHERE workspace_id = ?1 AND key LIKE 'decision:%'")?;
    let rows = stmt.query_map([workspace_id], |r| r.get::<_, String>(0))?;
    Ok(rows.filter_map(|r| r.ok()).filter_map(|v| serde_json::from_str(&v).ok()).collect())
}

fn write(conn: &rusqlite::Connection, workspace_id: &str, decision: &Value, now: i64) -> rusqlite::Result<()> {
    let key = format!("{KEY_PREFIX}{}", decision["decisionId"].as_str().unwrap_or_default());
    conn.execute(
        "INSERT OR REPLACE INTO missions_watch_state (workspace_id, key, value, updated_at_ms) VALUES (?1, ?2, ?3, ?4)",
        params![workspace_id, key, decision.to_string(), now],
    )?;
    Ok(())
}

/// How the run's journal says a worker's request ended; `None` while it shows
/// no end of it, or cannot be read.
fn journal_end(ports: &dyn crate::engine::Ports, decision: &Value) -> Option<&'static str> {
    let events = ports.run_events(decision["destination"]["runId"].as_str()?)?;
    crate::views::request_end(&events, decision["requestRef"].as_str()?)
}

/// Opens again a trace that was ended by inference (its card was missing) while
/// its request still waits: an unreadable run used to count as an answer, and a
/// second request of the same turn as a replacement. A trace with the owner's
/// answer, or with the end its journal tells, is never opened again.
fn reopen(decision: &mut Value) -> bool {
    let inferred = matches!(decision["outcome"]["action"].as_str(), Some("answered_in_conversation" | "replaced" | "stopped"));
    if decision["state"] == "open" || !inferred {
        return false;
    }
    decision["state"] = json!("open");
    decision["outcome"] = Value::Null;
    decision["endedAtMs"] = Value::Null;
    decision["revision"] = json!(decision["revision"].as_u64().unwrap_or(1) + 1);
    true
}

/// Why a worker's open request is no longer pending: its agent was stopped,
/// else what the run's journal says of it, else what the agent does now.
fn ended_how(agent: &Agent, journal: impl FnOnce() -> Option<&'static str>, replaced: bool) -> &'static str {
    let stopped = agent.stopping()
        || agent.state == AgentState::Cancelled
        || (agent.state == AgentState::Idle && agent.waiting_reason.as_deref() == Some(crate::model::STOPPED_IN_TURN));
    if stopped {
        "stopped"
    } else if let Some(end) = journal() {
        end
    } else if replaced {
        "replaced"
    } else {
        "answered_in_conversation"
    }
}

impl Missions {
    /// Brings the worker traces in line with what each agent waits on now:
    /// each pending request (one turn may have several) opens its own
    /// decision (once), and a request that is no longer pending ends with how
    /// it ended (approved, denied or answered in the agent's conversation,
    /// stopped with its agent, replaced by another request, withdrawn by its
    /// CLI, or expired). While an agent's requests cannot be read, nothing is
    /// known to have ended and its traces stay as they are.
    pub fn sync_decisions(&self, workspace_id: &str) -> MissionsResult<()> {
        let project = self.project_of(workspace_id)?;
        let agents = self.store.agents(workspace_id)?;
        let current: Vec<(Agent, Vec<Value>)> = agents
            .into_iter()
            .filter_map(|a| {
                let cards = if a.waits_for_owner() { self.ports.pending_requests(&project, &a)? } else { vec![] };
                Some((a, cards))
            })
            .collect();
        let ws = workspace_id.to_owned();
        let ports = self.ports.clone();
        self.store.transaction(move |conn, now| {
            let mut known = read_all(conn, &ws)?;
            for (agent, cards) in &current {
                let waiting: Vec<String> = cards.iter().map(worker_decision_id).collect();
                for decision in known.iter_mut().filter(|d| d["author"]["agentId"] == agent.agent_id.as_str() && d["state"] == "open") {
                    if waiting.iter().any(|id| decision["decisionId"] == id.as_str()) {
                        continue;
                    }
                    let how = ended_how(agent, || journal_end(ports.as_ref(), decision), !waiting.is_empty());
                    let state = match how { "stopped" => "stopped", "replaced" => "replaced", "withdrawn" => "withdrawn", "expired" => "expired", _ => "resolved" };
                    end(decision, state, json!({"action": how, "atMs": now}), now);
                    write(conn, &ws, decision, now)?;
                }
                for (card, id) in cards.iter().zip(&waiting) {
                    if let Some(decision) = known.iter_mut().find(|d| d["decisionId"] == id.as_str()) {
                        if reopen(decision) {
                            write(conn, &ws, decision, now)?;
                        }
                    } else {
                        let decision = worker_decision(agent, card, now);
                        write(conn, &ws, &decision, now)?;
                        known.push(decision);
                    }
                }
            }
            Ok(())
        })
    }

    /// The owner's answer on a worker's request, recorded on its own trace.
    /// The id must be the decision's: an old gesture never resolves the
    /// request that took its place. The same outcome again is the same
    /// effect; a different one after the decision ended, or one the run's
    /// journal contradicts, is refused with the decision as it is now
    /// (`MissionsError::current`).
    pub fn decision_outcome(
        &self,
        workspace_id: &str,
        decision_id: &str,
        expected_revision: Option<u64>,
        outcome: WorkerOutcome,
        window_id: Option<&str>,
    ) -> MissionsResult<Value> {
        self.sync_decisions(workspace_id)?;
        let (ws, id, window) = (workspace_id.to_owned(), decision_id.to_owned(), window_id.map(str::to_owned));
        let ports = self.ports.clone();
        let decision = self.store.transaction(move |conn, now| {
            let key = format!("{KEY_PREFIX}{id}");
            let stored: Option<String> = conn
                .query_row("SELECT value FROM missions_watch_state WHERE workspace_id = ?1 AND key = ?2", params![ws, key], |r| r.get(0))
                .optional()?;
            let mut decision: Value = stored
                .and_then(|s| serde_json::from_str(&s).ok())
                .ok_or_else(|| MissionsError::not_found("missions_decision_not_found", "There is no such decision."))?;
            let refuse = |code: &'static str, message: &'static str, decision: &Value| Err(MissionsError::conflict(code, message).with_current(decision.clone()));
            let recorded = decision["outcome"]["action"].as_str().unwrap_or_default().to_owned();
            match decision["state"].as_str().unwrap_or_default() {
                "open" => {
                    if expected_revision.is_some_and(|r| Some(r) != decision["revision"].as_u64()) {
                        return refuse("missions_decision_stale", "This decision changed since the view was read.", &decision);
                    }
                }
                "resolved" if recorded == outcome.as_str() => return Ok(decision),
                // The answer went through the agent's own request before it was
                // recorded here: the same decision, now with its outcome.
                "resolved" if recorded == "answered_in_conversation"
                    && journal_end(ports.as_ref(), &decision).is_none_or(|end| end == outcome.as_str()) => {}
                "resolved" => return refuse("missions_decision_already_resolved", "This decision was already answered.", &decision),
                "replaced" => return refuse("missions_decision_replaced", "Another request took this one's place.", &decision),
                _ => return refuse("missions_decision_ended", "This request ended without an answer.", &decision),
            }
            let was_open = decision["state"] == "open";
            if was_open {
                end(&mut decision, "resolved", Value::Null, now);
            } else {
                decision["revision"] = json!(decision["revision"].as_u64().unwrap_or(1) + 1);
            }
            decision["outcome"] = json!({"action": outcome.as_str(), "windowId": window, "atMs": now});
            write(conn, &ws, &decision, now)?;
            Ok(decision)
        })?;
        if let Ok(project) = self.project_of(workspace_id) {
            self.ports.changed(&project);
        }
        self.ports.owner_cards_changed(workspace_id);
        Ok(decision)
    }

    /// `view.ownerDecisions`: the open ones first (oldest first), then the
    /// latest traces (newest first), and how many are open.
    pub fn owner_decisions_json(&self, workspace_id: &str) -> Value {
        let _ = self.sync_decisions(workspace_id);
        let Ok(project) = self.project_of(workspace_id) else { return json!({"open": 0, "items": []}) };
        let ws = workspace_id.to_owned();
        let mut all = self.store.read(move |c| read_all(c, &ws)).unwrap_or_default();
        all.extend(self.store.owner_questions(workspace_id).unwrap_or_default().iter().map(|q| question_decision(&project, q)));
        let (mut open, mut ended): (Vec<Value>, Vec<Value>) = all.into_iter().partition(|d| d["state"] == "open");
        open.sort_by_key(|d| (d["createdAtMs"].as_i64().unwrap_or(0), d["decisionId"].as_str().unwrap_or_default().to_owned()));
        ended.sort_by_key(|d| std::cmp::Reverse((d["endedAtMs"].as_i64().unwrap_or(0), d["decisionId"].as_str().unwrap_or_default().to_owned())));
        ended.truncate(LISTED_ENDED);
        let count = open.len();
        open.extend(ended);
        json!({"open": count, "items": open})
    }
}
