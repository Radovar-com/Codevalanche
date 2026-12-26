//! 23 Dec 2026 (mandate F01, F02 and the finish rule): which of the owner's
//! requests each agent works for. A request is the owner's turn that opened it,
//! named by its run; a scheduled turn opens its own. Nothing is matched by title
//! or time: an agent from before requests were recorded has none, and says so.
use crate::engine::Missions;
use crate::model::Agent;
use crate::{MissionsResult, MissionsStore};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use std::collections::{BTreeSet, HashMap};

/// `missions_watch_state` keys; older builds ignore them.
const CURRENT: &str = "request";
const OF: &str = "request-of:";
/// One row per coordinator turn: who opened it (`owner`, `app`), and when.
pub(crate) const TURN: &str = "coordinator-turn:";
/// The app's own turn that goes on with a request without a wake group (a turn resumed after a restart).
const CONTINUES: &str = "request-continues";

fn put(conn: &Connection, now: i64, workspace: &str, key: &str, value: &str) -> rusqlite::Result<()> {
    conn.execute(
        "INSERT OR REPLACE INTO missions_watch_state (workspace_id, key, value, updated_at_ms) VALUES (?1, ?2, ?3, ?4)",
        params![workspace, key, value, now],
    )?;
    Ok(())
}

/// The coordinator's turn `run`, in the transaction that records it: the owner's opens a request, the app's goes on with one.
pub(crate) fn turn_in(conn: &Connection, now: i64, workspace: &str, run: &str, by_missions: bool) -> rusqlite::Result<()> {
    // F09: every turn of the coordinator, so a use nobody reported is missed, not unseen.
    conn.execute(
        "INSERT OR IGNORE INTO missions_watch_state (workspace_id, key, value, updated_at_ms) VALUES (?1, ?2, ?3, ?4)",
        params![workspace, format!("{TURN}{run}"), if by_missions { "app" } else { "owner" }, now],
    )?;
    if !by_missions {
        return put(conn, now, workspace, CURRENT, run);
    }
    let current: Option<String> = conn
        .query_row("SELECT value FROM missions_watch_state WHERE workspace_id = ?1 AND key = ?2", [workspace, CURRENT], |r| r.get(0))
        .optional()?;
    match current {
        Some(current) => put(conn, now, workspace, CONTINUES, &json!({"run": run, "request": current}).to_string()),
        None => Ok(()),
    }
}

pub(crate) fn of_agent(conn: &Connection, workspace: &str, agent: &str) -> rusqlite::Result<Option<String>> {
    conn.query_row("SELECT value FROM missions_watch_state WHERE workspace_id = ?1 AND key = ?2", params![workspace, format!("{OF}{agent}")], |r| r.get(0)).optional()
}

/// `agent` works for `request` from here on, in the transaction that gives it the work.
pub(crate) fn works_for(conn: &Connection, now: i64, workspace: &str, agent: &str, request: &str) -> rusqlite::Result<()> {
    put(conn, now, workspace, &format!("{OF}{agent}"), request)
}

/// `to` works for the request `from` worked for.
pub(crate) fn same_request(conn: &Connection, now: i64, workspace: &str, from: &str, to: &str) -> rusqlite::Result<()> {
    of_agent(conn, workspace, from)?.map_or(Ok(()), |request| put(conn, now, workspace, &format!("{OF}{to}"), &request))
}

/// The known requests of the agents a wake tells about, by the kinds of its
/// updates. A note from the app is about no agent, so it adds none.
pub(crate) fn told_requests<'a>(kinds: impl IntoIterator<Item = &'a str>, of: &'a HashMap<String, String>) -> BTreeSet<&'a String> {
    kinds.into_iter().filter_map(|kind| of.get(kind.rsplit(':').next().unwrap_or_default())).collect()
}

impl MissionsStore {
    /// The owner's latest turn; `None` before the first recorded one. It may have started nothing: see `request_at_work`.
    pub fn current_request(&self, workspace: &str) -> MissionsResult<Option<String>> {
        self.watch_value(workspace, CURRENT)
    }

    /// The request the owner is on: their latest turn that started or sent
    /// work. "How is it going?" and a word of thanks leave the one before it;
    /// while no turn has work, it is the latest.
    pub fn request_at_work(&self, workspace: &str) -> MissionsResult<Option<String>> {
        let ws = workspace.to_owned();
        let found = self.read(move |conn| {
            conn.query_row(
                "SELECT substr(t.key, length(?2) + 1) FROM missions_watch_state t WHERE t.workspace_id = ?1 AND substr(t.key, 1, length(?2)) = ?2 \
                    AND t.value = 'owner' AND EXISTS (SELECT 1 FROM missions_watch_state a WHERE a.workspace_id = ?1 AND substr(a.key, 1, length(?3)) = ?3 \
                        AND a.value = substr(t.key, length(?2) + 1)) \
                    ORDER BY t.updated_at_ms DESC, EXISTS (SELECT 1 FROM missions_watch_state c WHERE c.workspace_id = ?1 AND c.key = ?4 AND ?2 || c.value = t.key) DESC LIMIT 1",
                params![ws, TURN, OF, CURRENT], |r| r.get(0)).optional()
        })?;
        found.map_or_else(|| self.current_request(workspace), |request| Ok(Some(request)))
    }

    /// When the turn that opened `request` was recorded; `None` for one from before turns were.
    fn request_opened_at(&self, workspace: &str, request: &str) -> MissionsResult<Option<i64>> {
        let (ws, key) = (workspace.to_owned(), format!("{TURN}{request}"));
        self.read(move |conn| conn.query_row(
            "SELECT updated_at_ms FROM missions_watch_state WHERE workspace_id = ?1 AND key = ?2", params![ws, key], |r| r.get(0)).optional())
    }

    /// Agent id to the request it works for now.
    pub fn requests_by_agent(&self, workspace: &str) -> MissionsResult<HashMap<String, String>> {
        let ws = workspace.to_owned();
        self.read(move |conn| {
            let mut rows = conn.prepare(
                "SELECT substr(key, length(?2) + 1), value FROM missions_watch_state WHERE workspace_id = ?1 AND substr(key, 1, length(?2)) = ?2")?;
            let found = rows.query_map([ws.as_str(), OF], |r| Ok((r.get(0)?, r.get(1)?)))?.collect();
            found
        })
    }

    pub(crate) fn set_request_of(&self, workspace: &str, agent: &str, request: Option<&str>) -> MissionsResult<()> {
        let (ws, key, request) = (workspace.to_owned(), format!("{OF}{agent}"), request.map(str::to_owned));
        self.transaction(move |conn, now| {
            match request {
                Some(request) => put(conn, now, &ws, &key, &request)?,
                None => { conn.execute("DELETE FROM missions_watch_state WHERE workspace_id = ?1 AND key = ?2", params![ws, key])?; }
            }
            Ok(())
        })
    }
}

impl Missions {
    /// The request the coordinator's turn `run` works on. A wake works on the
    /// request of the agents it tells about; when they are of several, or of
    /// none known, on the one with work.
    pub(crate) fn request_of_run(&self, workspace: &str, run: &str) -> MissionsResult<Option<String>> {
        let current = self.store.current_request(workspace)?;
        // An earlier turn of the owner is still its own request, also when they wrote again since.
        let owners = || self.store.watch_value(workspace, &format!("{TURN}{run}")).map(|by| by.as_deref() == Some("owner"));
        if current.as_deref() == Some(run) || owners()? || self.store.is_routine_run(workspace, run)? {
            return Ok(Some(run.to_owned()));
        }
        if self.store.wake_batch_for_run(run)?.is_some() {
            let of = self.store.requests_by_agent(workspace)?;
            let events = self.store.delivered_by(run)?;
            let told = told_requests(events.iter().map(|event| event.kind.as_str()), &of);
            return if told.len() == 1 { Ok(told.first().map(|r| (*r).clone())) } else { self.store.request_at_work(workspace) };
        }
        let goes_on = self.store.watch_value(workspace, CONTINUES)?.and_then(|v| serde_json::from_str::<Value>(&v).ok());
        Ok(match goes_on {
            Some(v) if v["run"] == run => v["request"].as_str().map(str::to_owned),
            // A turn older than this record: which request it was is not known.
            _ => None,
        })
    }

    /// Marks the agents a coordinator's turn started; an agent keeps the request it was started for.
    pub(crate) fn agents_work_for(&self, workspace: &str, run: &str, agents: &[Agent]) -> MissionsResult<()> {
        let Some(request) = self.request_of_run(workspace, run)? else { return Ok(()) };
        let known = self.store.requests_by_agent(workspace)?;
        for agent in agents.iter().filter(|a| !known.contains_key(&a.agent_id)) {
            self.store.set_request_of(workspace, &agent.agent_id, Some(&request))?;
        }
        Ok(())
    }

    /// The overview's tasks say which request each works for, and which one is current.
    pub fn mark_requests(&self, workspace: &str, view: &mut Value) {
        let of = self.store.requests_by_agent(workspace).unwrap_or_default();
        view["currentRequestId"] = json!(self.store.request_at_work(workspace).ok().flatten());
        for task in view["tasks"].as_array_mut().into_iter().flatten() {
            task["requestId"] = json!(task["assignmentId"].as_str().and_then(|id| of.get(id)));
        }
    }

    /// F05-16: which of the owner's requests each change of the summary belongs to, when it was made and whether it is
    /// the one at work. The turn it happened in says it, also when the agent serves another request by now; a change
    /// whose request was never recorded names none.
    pub(crate) fn name_requests(&self, workspace: &str, changes: &mut [Value], decisions: &Value, result: &Value) -> MissionsResult<()> {
        if changes.is_empty() {
            return Ok(());
        }
        // Not known which one is at work: none can be said to be another.
        let Some(current) = self.store.request_at_work(workspace)? else { return Ok(()) };
        let of = self.store.requests_by_agent(workspace)?;
        let row = |list: &Value, field: &str, id: &Value| list.as_array().into_iter().flatten().find(|row| !id.is_null() && row[field] == *id).cloned();
        for change in changes {
            let decision = row(&decisions["items"], "decisionId", &change["decisionId"]);
            let run = match &decision {
                Some(decision) => decision["destination"]["runId"].clone(),
                None => row(&result["workers"], "agentId", &change["agentId"]).map_or(Value::Null, |worker| worker["runId"].clone()),
            };
            let turn = match run.as_str() {
                Some(run) => self.store.turn_of_run(run)?,
                None => None,
            };
            let agent = change["agentId"].as_str().or(change["author"]["agentId"].as_str());
            let request = match (turn, run.as_str(), agent) {
                (Some(turn), ..) => turn.facts["request"].as_str().map(str::to_owned),
                // The coordinator's own question: the request its turn worked on.
                (None, Some(run), None) => self.request_of_run(workspace, run)?,
                (None, None, Some(agent)) => of.get(agent).cloned(),
                // A run the ledger does not have: which request it was is not known.
                (None, ..) => None,
            };
            let Some(request) = request else { continue };
            change["request"] = json!({"id": request, "current": current == request,
                "atMs": self.store.request_opened_at(workspace, &request)?});
        }
        Ok(())
    }

    /// Sends the coordinator's words under the request they serve. The mark
    /// goes first, so work that starts is never outside its request; words
    /// that did not go put it back.
    pub(crate) fn under_request<T>(
        &self, workspace: &str, run: Option<&str>, agent: &str,
        send: impl FnOnce() -> MissionsResult<T>, went: impl FnOnce(&T) -> bool,
    ) -> MissionsResult<T> {
        let mark = match run {
            Some(run) => match (self.resolve(workspace, agent), self.request_of_run(workspace, run)?) {
                (Ok(agent), Some(request)) => {
                    let before = self.store.requests_by_agent(workspace)?.remove(&agent.agent_id);
                    self.store.set_request_of(workspace, &agent.agent_id, Some(&request))?;
                    Some((agent.agent_id, before))
                }
                _ => None,
            },
            None => None,
        };
        let sent = send();
        if let Some((agent, before)) = mark.filter(|_| !sent.as_ref().is_ok_and(went)) {
            self.store.set_request_of(workspace, &agent, before.as_deref())?;
        }
        sent
    }
}

