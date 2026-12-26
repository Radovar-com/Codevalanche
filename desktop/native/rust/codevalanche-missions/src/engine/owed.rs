//! 23 Dec 2026: what the Coordinator has yet to hear of a change that is
//! already stored. It is kept in the transaction of the change and goes with
//! the one that tells it, so a chat or a queue that cannot be written now
//! never leaves a merge, a refused start or an owner's Stop untold.

use std::sync::{Mutex, MutexGuard, PoisonError};

use rusqlite::{params, Connection};
use serde_json::{json, Value};

use super::*;

/// `missions_watch_state` keys; older builds ignore them. Lines of merges.
const LINE: &str = "owed-line:";
/// `<prefix><agent>`: a start that was refused, or the owner's Stop.
const NEWS: &str = "owed-news:";

/// Two threads never tell the same line at the same time.
static TELLING: Mutex<()> = Mutex::new(());

/// A merge's line: its card in the chat and its note for the Coordinator.
pub(crate) struct OwedLine {
    key: String,
    value: Value,
}

impl OwedLine {
    pub(crate) fn new(agent: &Agent, kind: &str, merge: &Value, at: i64) -> Self {
        OwedLine {
            key: format!("{LINE}{at:016}:{}:{kind}", agent.agent_id),
            value: json!({"agent": agent.agent_id, "kind": kind, "merge": merge, "at": at}),
        }
    }

    /// In the transaction that stores what the line is about.
    pub(crate) fn keep(&self, conn: &Connection, workspace_id: &str, now: i64) -> MissionsResult<()> {
        keep(conn, workspace_id, &self.key, &self.value, now)
    }
}

fn keep(conn: &Connection, workspace_id: &str, key: &str, value: &Value, now: i64) -> MissionsResult<()> {
    conn.execute(
        "INSERT OR REPLACE INTO missions_watch_state (workspace_id, key, value, updated_at_ms) VALUES (?1, ?2, ?3, ?4)",
        params![workspace_id, key, value.to_string(), now],
    )?;
    Ok(())
}

/// Whether the line was still owed; the caller's own writes go with it.
pub(crate) fn settle(conn: &Connection, workspace_id: &str, key: &str) -> MissionsResult<bool> {
    Ok(conn.execute("DELETE FROM missions_watch_state WHERE workspace_id = ?1 AND key = ?2", params![workspace_id, key])? == 1)
}

impl MissionsStore {
    fn owed(&self, workspace_id: &str, prefix: &'static str) -> MissionsResult<Vec<(String, Value)>> {
        let rows: Vec<(String, String)> = self.read(|c| {
            let mut stmt = c.prepare("SELECT key, value FROM missions_watch_state WHERE workspace_id = ?1 AND substr(key, 1, length(?2)) = ?2 ORDER BY key")?;
            let rows = stmt.query_map(params![workspace_id, prefix], |r| Ok((r.get(0)?, r.get(1)?)))?;
            rows.collect()
        })?;
        Ok(rows.into_iter().map(|(key, value)| (key, serde_json::from_str(&value).unwrap_or(Value::Null))).collect())
    }

    pub(crate) fn owes_news(&self, workspace_id: &str) -> MissionsResult<bool> {
        Ok(!self.owed(workspace_id, LINE)?.is_empty() || !self.owed(workspace_id, NEWS)?.is_empty())
    }

    /// The agent could not start, and that the Coordinator has to hear it.
    pub(super) fn fail_start_of(&self, agent: &Agent, reason: &str) -> MissionsResult<Agent> {
        let (id, reason) = (agent.agent_id.clone(), reason.to_owned());
        self.transaction(move |conn, now| {
            let sentence = reason.clone();
            let failed = crate::store::change_agent_in(conn, &id, now, move |a| {
                a.state = AgentState::Failed;
                a.waiting_reason = None;
                a.last_answer = Some(sentence);
                Ok(())
            })?;
            let news = json!({"what": "not_started", "revision": failed.revision, "detail": format!("The app could not start it: {reason}")});
            keep(conn, &failed.workspace_id, &format!("{NEWS}{id}"), &news, now)?;
            Ok(failed)
        })
    }

    /// Before the owner's Stop: told once the agent is stopped.
    pub(super) fn owe_stop(&self, agent: &Agent) -> MissionsResult<()> {
        let news = json!({"what": "stopped", "run": agent.run_id});
        self.set_watch_value(&agent.workspace_id, &format!("{NEWS}{}", agent.agent_id), &news.to_string())
    }
}

impl Missions {
    fn telling() -> MutexGuard<'static, ()> {
        TELLING.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Tells every line of a merge that is still owed, oldest first.
    pub(crate) fn tell_owed_lines(&self, workspace_id: &str) -> MissionsResult<()> {
        let _telling = Self::telling();
        let mut failure = FirstFailure::default();
        for (key, line) in self.store.owed(workspace_id, LINE)? {
            failure.keep(self.tell_owed_line(workspace_id, key, &line));
        }
        failure.said()
    }

    fn tell_owed_line(&self, workspace_id: &str, key: String, line: &Value) -> MissionsResult<()> {
        let project = self.project_of(workspace_id)?;
        if let (Some(agent), Some(kind)) = (self.store.agent(line["agent"].as_str().unwrap_or_default())?, line["kind"].as_str()) {
            if project.lifecycle == Lifecycle::Active {
                return self.merge_line(&project, &agent, kind, &line["merge"], line["at"].as_i64().unwrap_or_default(), key);
            }
        }
        let ws = workspace_id.to_owned();
        self.store.transaction(move |conn, _| settle(conn, &ws, &key).map(|_| ()))
    }

    /// Right after a merge's state is stored. What it says of the merge stands
    /// whether or not the line can be written now: the next poll tells it.
    pub(crate) fn tell_lines_now(&self, workspace_id: &str) {
        if let Err(error) = self.tell_owed_lines(workspace_id) {
            eprintln!("missions_merge_line_owed code={}", error.code);
        }
    }

    /// Under the project's lock: the refused starts and the owner's stops the
    /// Coordinator has yet to hear of (each once, by the id of its post).
    pub(crate) fn tell_owed_news(&self, project: &Project) -> MissionsResult<()> {
        let mut failure = FirstFailure::default();
        for (key, news) in self.store.owed(&project.workspace_id, NEWS)? {
            let agent_id = key.strip_prefix(NEWS).unwrap_or_default();
            failure.keep(self.store.agent(agent_id).and_then(|agent| self.tell_owed_change(project, agent, key.clone(), &news)));
        }
        failure.said()
    }

    fn tell_owed_change(&self, project: &Project, agent: Option<Agent>, key: String, news: &Value) -> MissionsResult<()> {
        if let Some(mut agent) = agent {
            match news["what"].as_str() {
                // Its Stop is not confirmed yet: `settle_stopping`, then here.
                Some("stopped") if agent.stopping() => return Ok(()),
                Some("stopped") if agent.state == AgentState::Cancelled => {
                    self.report(project, &agent, news["run"].as_str(), Some(Code::AgentStopped), None, true)?;
                }
                Some("not_started") => {
                    // As it was then: each refusal is its own news.
                    agent.state = AgentState::Failed;
                    agent.revision = news["revision"].as_u64().unwrap_or(agent.revision);
                    self.report(project, &agent, None, Some(Code::AgentFailed), news["detail"].as_str(), true)?;
                }
                _ => {}
            }
        }
        self.store.drop_watch_values(&project.workspace_id, [key])
    }
}
