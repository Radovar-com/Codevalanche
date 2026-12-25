//! "What changed while I was away?" (mandate "ordinea mesajelor", 5 Dec 2026;
//! rebuilt 22 Dec 2026, F05): one persistent reading boundary per project
//! conversation, the owner's, whichever window they read in.
//!
//! The boundary keeps the state of every identity the summary can speak of
//! (each decision, each worker's attempt and verified proof) as the owner
//! last READ it. Only reading moves it: opening one change moves that change,
//! "mark as read" moves the ones on the screen, each to the exact state that
//! was shown. Entering the app, a refresh or leaving moves nothing, so what
//! arrives while the summary is open is still news. The changes are computed
//! from the persisted state, with no model call: one outcome per identity,
//! so events replayed into the same state are no news. On the first visit
//! only the current demonstrable state is given, never a claim about the past.

use serde_json::{json, Map, Value};

use crate::engine::Missions;
use crate::error::{MissionsError, MissionsResult};
use crate::visit_state::RESULT;

const KEY_PREFIX: &str = "visit:";

/// Set on a state the first visit showed and nobody has read yet.
const UNREAD: &str = "unread";
/// Set on a read state when an earlier attempt failed and nobody was told: the attempt.
const UNTOLD: &str = "untoldFailure";
const MAX_READ: usize = 500;
const MAX_STATE_BYTES: usize = 4_096;

fn key(conversation_id: &str) -> String {
    format!("{KEY_PREFIX}{conversation_id}\u{1f}owner")
}

/// The boundary: the owner's own, else the newest mark an earlier version
/// kept for one of its windows ("visit:<conversation>\u{1f}<window>").
fn boundary(conn: &rusqlite::Connection, workspace_id: &str, conversation_id: &str) -> rusqlite::Result<Option<Value>> {
    let prefix = format!("{KEY_PREFIX}{conversation_id}\u{1f}");
    let mut rows = conn.prepare(
        "SELECT key, value FROM missions_watch_state WHERE workspace_id = ?1 AND substr(key, 1, length(?2)) = ?2")?;
    let marks = rows.query_map([workspace_id, prefix.as_str()], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?
        .collect::<Result<Vec<_>, _>>()?;
    let own = key(conversation_id);
    Ok(marks.into_iter()
        .filter_map(|(k, v)| Some((k == own, serde_json::from_str::<Value>(&v).ok().filter(|m| m["identities"].is_object())?)))
        .max_by_key(|(owner, mark)| (*owner, mark["atMs"].as_i64().unwrap_or(0)))
        .map(|(_, mark)| mark))
}

/// Written only when there is one: a state read without it was read when there was none.
const WHEN_THERE_IS_ONE: [&str; 2] = ["failedCheck", "interrupted"];

/// The same outcome as the one read. A field an earlier version did not keep
/// is not known to have changed: an update of the app is no news.
fn same(read: &Value, now: &Value) -> bool {
    read[UNREAD].is_null() && now.as_object().is_some_and(|now| now.iter().all(|(k, v)|
        read.get(k).map_or(!WHEN_THERE_IS_ONE.contains(&k.as_str()), |r| r == v)))
}

/// The file is as it was verified; one the work deleted is, when it is missing.
pub(crate) fn as_verified(resource: &Value) -> bool {
    resource["now"] == "same" || (resource["now"] == "missing" && resource["change"] == "deleted")
}

/// Every identity the line can name, with the one value its outcome is.
fn identities(decisions: &Value, result: &Value) -> Map<String, Value> {
    let mut out = Map::new();
    for d in decisions["items"].as_array().into_iter().flatten() {
        let mut state = json!({"state": d["state"], "outcome": d["outcome"]["action"]});
        if !d["asks"].is_null() {
            state["at"] = d["at"].clone();
        }
        out.insert(format!("decision:{}", d["decisionId"].as_str().unwrap_or_default()), state);
    }
    for w in result["workers"].as_array().into_iter().flatten() {
        let changed = w["proof"]["resources"].as_array().into_iter().flatten().any(|r| !as_verified(r))
            || w["previous"].as_array().into_iter().flatten().any(|p| p["status"] == "verified");
        let mut state = json!({"attempt": w["attempt"], "status": w["status"], "checkId": w["proof"]["checkId"],
                "lastVerifiedCheck": w["previous"].as_array().into_iter().flatten().find(|p| p["status"] == "verified").map(|p| p["proof"]["checkId"].clone()),
                "versionMoved": changed});
        // Only when there is one: a state read before this field existed is still the same state.
        if w["failedCheckId"].is_i64() {
            state["failedCheck"] = w["failedCheckId"].clone();
        }
        if w["interrupted"].is_string() {
            state["interrupted"] = w["interrupted"].clone();
        }
        out.insert(format!("worker:{}", w["agentId"].as_str().unwrap_or_default()), state);
    }
    out
}

/// The changes between two snapshots, most urgent first: an open decision,
/// a worker that is blocked, a result verified (after a failure: `recovered`),
/// a worker that started since and goes on, a version that moved after its verification or work waiting for a check, a
/// worker that stopped, a decision resolved meanwhile. `state` is what the
/// screen gives back when the owner has read the change.
fn changes(before: Option<&Map<String, Value>>, now: &Map<String, Value>, decisions: &Value, result: &Value) -> Vec<Value> {
    let mut out: Vec<(u8, Value)> = Vec::new();
    let decision_of = |id: &str| decisions["items"].as_array().into_iter().flatten().find(|d| d["decisionId"] == id).cloned();
    let open_decision_of = |agent: &str| decisions["items"].as_array().into_iter().flatten()
        .any(|d| d["state"] == "open" && d["asks"].is_null() && d["author"]["agentId"] == agent);
    let check_asked_of = |agent: &str| decisions["items"].as_array().into_iter().flatten().any(|d| (d["asks"] == "check" || d["asks"] == RESULT) && d["agentId"] == agent);
    let worker_of = |id: &str| result["workers"].as_array().into_iter().flatten().find(|w| w["agentId"] == id).cloned();
    for (identity, state) in now {
        let previous = before.and_then(|b| b.get(identity));
        if previous.is_some_and(|p| same(p, state)) {
            continue; // the same outcome: a replay is no news
        }
        if let Some(id) = identity.strip_prefix("decision:") {
            let Some(d) = decision_of(id) else { continue };
            let mut entry = json!({"identity": identity, "state": state, "decisionId": id, "author": d["author"], "summary": d["summary"]});
            for field in ["asks", "agentId", "conversationId"].into_iter().filter(|f| !d[*f].is_null()) {
                entry[field] = d[field].clone();
            }
            match (d["state"].as_str(), previous.and_then(|p| p["state"].as_str())) {
                (Some("open"), _) => out.push((0, merge(entry, json!({"kind": "decision"})))),
                // Resolved meanwhile: its outcome. Never on a first visit (no claim about the past).
                (Some(_), Some("open")) => out.push((6, merge(entry, json!({"kind": "resolved", "outcome": d["outcome"]})))),
                // Asked and closed between two readings.
                (Some(_), None) if before.is_some() => out.push((6, merge(entry, json!({"kind": "resolved", "outcome": d["outcome"]})))),
                _ => {}
            }
        } else if let Some(id) = identity.strip_prefix("worker:") {
            let Some(w) = worker_of(id) else { continue };
            let mut entry = json!({"identity": identity, "state": state, "agentId": id, "title": w["title"], "attempt": w["attempt"]});
            if w["interrupted"].is_string() {
                entry["interrupted"] = w["interrupted"].clone();
            }
            let attempt = w["attempt"].as_i64().unwrap_or(0);
            // An earlier attempt that failed since the last reading, or before it and was not told.
            let from = previous.and_then(|p| p[UNTOLD].as_i64().or(p["attempt"].as_i64())).unwrap_or(0);
            let failed = w["previous"].as_array().into_iter().flatten()
                .find(|p| p["status"] == "failed" && p["attempt"].as_i64().is_some_and(|n| n >= from));
            if let (Some(failed), false) = (failed, matches!(w["status"].as_str(), Some("verified" | "failed"))) {
                entry["state"][UNTOLD] = failed["attempt"].clone();
            }
            match w["status"].as_str() {
                _ if w["quiet"] == true => {}
                Some("stop_unconfirmed") => out.push((1, merge(entry, json!({"kind": "blocked", "status": w["status"]})))),
                // A worker waiting on a request the owner can answer is that decision, said once.
                Some("waiting") if open_decision_of(id) => {}
                // Its check waits for the owner's yes, or its result for their word: that decision says it.
                Some("reported") if check_asked_of(id) => {}
                Some("waiting" | "failed") => out.push((1, merge(entry, json!({"kind": "blocked", "status": w["status"]})))),
                // Its check found it wrong: a failure, not work that waits for its check.
                Some("reported") if w["failedCheckId"].is_i64() => out.push((1, merge(entry, json!({"kind": "blocked", "status": "failed"})))),
                Some("verified") => {
                    let same = w["proof"]["resources"].as_array().into_iter().flatten().all(as_verified);
                    // Failed and repaired since the last reading: one change, not an active failure next to it.
                    out.push((2, merge(entry, json!({"kind": "verified", "checkId": w["proof"]["checkId"],
                        "fingerprint": w["proof"]["fingerprint"], "versionChanged": !same,
                        "recovered": failed.is_some(), "failedRunId": failed.map(|p| p["runId"].clone())}))));
                }
                // A turn begun since the last reading; how far it got is on the header, not here.
                Some("working") if before.is_some() && attempt > previous.and_then(|p| p["attempt"].as_i64()).unwrap_or(0)
                    && previous.is_none_or(|p| p["status"] != "verified") =>
                    out.push((3, merge(entry, json!({"kind": "working"})))),
                Some("stopped") if before.is_some() && previous.is_none_or(|p| p["status"] != "stopped" || p["attempt"] != w["attempt"]) =>
                    out.push((5, merge(entry, json!({"kind": "stopped"})))),
                _ => {
                    // Verified before, and the version it verified has moved since: say so, keep the old proof.
                    let earlier = w["previous"].as_array().into_iter().flatten().find(|p| p["status"] == "verified").cloned();
                    if let Some(p) = earlier {
                        if before.is_some() && previous.is_some_and(|prev| prev["status"] == "verified") {
                            out.push((4, merge(entry, json!({"kind": "verified", "checkId": p["proof"]["checkId"],
                                "fingerprint": p["proof"]["fingerprint"], "versionChanged": true, "previousVersion": true}))));
                            continue;
                        }
                    }
                    // Its work ended and waits for a check: finished is not verified.
                    if w["status"] == "reported" && before.is_some() && attempt > 0
                        && previous.is_none_or(|p| p["status"] != "reported" || p["attempt"] != w["attempt"]) {
                        out.push((4, merge(entry, json!({"kind": "reported", "unchecked": w["unchecked"] == true}))));
                    }
                }
            }
        }
    }
    out.sort_by_key(|(rank, v)| (*rank, v["identity"].as_str().unwrap_or_default().to_owned()));
    out.into_iter().map(|(_, v)| v).collect()
}

fn merge(mut a: Value, b: Value) -> Value {
    if let (Some(a), Some(b)) = (a.as_object_mut(), b.as_object()) {
        for (k, v) in b {
            a.insert(k.clone(), v.clone());
        }
    }
    a
}

fn valid(id: &str) -> bool {
    !id.is_empty() && id.len() <= 256
}

impl Missions {
    /// The owner read these changes: each identity moves to the state the
    /// screen showed (its `state`), so anything newer stays news. A window
    /// that showed an older state never takes back a reading of the present one.
    pub fn visit_read(&self, workspace_id: &str, conversation_id: &str, seen: &Map<String, Value>) -> MissionsResult<Value> {
        let known = |(id, state): (&String, &Value)| (id.starts_with("decision:") || id.starts_with("worker:"))
            && id.len() <= 1_024 && state.is_object() && state.to_string().len() <= MAX_STATE_BYTES;
        if !valid(conversation_id) || seen.is_empty() || seen.len() > MAX_READ || !seen.iter().all(known) {
            return Err(MissionsError::refused(400, "missions_visit_invalid"));
        }
        let (ws, conversation, seen) = (workspace_id.to_owned(), conversation_id.to_owned(), seen.clone());
        let at = self.ports.now_ms();
        let present = self.visit_facts(workspace_id).map(|(_, _, present)| present).unwrap_or_default();
        self.store.transaction(move |conn, now| {
            let mut mark = boundary(conn, &ws, &conversation)?.unwrap_or_else(|| json!({"identities": {}}));
            mark["atMs"] = json!(at);
            for (id, mut state) in seen {
                if let Some(fields) = state.as_object_mut() {
                    fields.remove(UNREAD);
                }
                if present.get(&id).is_some_and(|p| !same(&state, p) && mark["identities"].get(&id).is_some_and(|read| same(read, p))) {
                    continue;
                }
                mark["identities"][id] = state;
            }
            conn.execute(
                "INSERT OR REPLACE INTO missions_watch_state (workspace_id, key, value, updated_at_ms) VALUES (?1, ?2, ?3, ?4)",
                rusqlite::params![ws, key(&conversation), mark.to_string(), now],
            )?;
            Ok(())
        })?;
        Ok(json!({"atMs": at}))
    }

    /// The decisions, the agents' results and the state of each identity now.
    fn visit_facts(&self, workspace_id: &str) -> MissionsResult<(Value, Value, Map<String, Value>)> {
        let mut decisions = self.owner_decisions_json(workspace_id);
        if let Some(items) = decisions["items"].as_array_mut() {
            items.extend(self.other_asks(workspace_id)?);
        }
        let mut result = self.mission_result_json(workspace_id)?;
        let (project, agents) = (self.project_of(workspace_id)?, self.agents_shown(self.store.agents(workspace_id)?));
        self.as_the_panel_shows(&project, &agents, &mut result)?;
        let now = identities(&decisions, &result);
        Ok((decisions, result, now))
    }

    /// What else waits for the owner's word, each with a card of its own and
    /// not among `ownerDecisions`: a check command, a result nobody could check, a merge, an action nobody
    /// knows the outcome of, a routine the coordinator proposed. `at` tells
    /// one asking from the next; one that was settled is simply not here.
    fn other_asks(&self, workspace_id: &str) -> MissionsResult<Vec<Value>> {
        let project = self.project_of(workspace_id)?;
        let agents = self.store.agents(workspace_id)?;
        let ask = |asks: &str, id: &str, agent: Option<&str>, summary: Value, at: Value| {
            let agent = agent.and_then(|id| agents.iter().find(|a| a.agent_id == id));
            json!({"decisionId": format!("{asks}:{id}"), "asks": asks, "state": "open", "at": at, "summary": summary, "agentId": agent.map(|a| &a.agent_id),
                "conversationId": agent.map_or(&project.coordinator_conversation_id, |a| &a.conversation_id),
                "author": agent.map_or_else(|| json!({"kind": "coordinator"}), |a| json!({"kind": "worker", "agentId": a.agent_id, "title": a.title}))})
        };
        let mut out: Vec<Value> = project.settings.check_requests.iter()
            .map(|r| ask("check", r["id"].as_str().unwrap_or_default(), r["agentId"].as_str(), r["command"].clone(), r["atMs"].clone())).collect();
        for agent in &agents {
            if let Some(at) = crate::visit_state::result_asks(&project, agent) {
                out.push(ask(RESULT, &agent.agent_id, Some(&agent.agent_id), project.settings.agent_checks[&agent.agent_id]["note"].clone(), at));
            }
            let (_, Some(need)) = crate::views::owner_status(&project, agent) else { continue };
            if need == "git_identity" || need.starts_with("merge_") {
                let merge = &project.settings.agent_merges[&agent.agent_id];
                out.push(ask("merge", &agent.agent_id, Some(&agent.agent_id), merge["target"].clone(), json!([need, merge["candidate"]["commit"]])));
            }
        }
        out.extend(self.store.open_external_actions(workspace_id)?.iter().filter(|a| a.state == crate::approvals::ActionState::Unknown)
            .map(|a| ask("action", &a.action_id, Some(&a.agent_id), Value::Null, json!(a.created_at_ms))));
        out.extend(self.routine_proposals_view(workspace_id).iter().filter(|p| p.state == "open")
            .map(|p| ask("routine", &p.request_id, None, json!(p.title), json!(p.at_ms))));
        Ok(out)
    }

    /// `view.visit`: what changed since the owner last read, one entry per
    /// identity. The first visit sets the starting point: what it shows stays
    /// unread, everything else is known from here on.
    pub fn visit_changes(&self, workspace_id: &str, conversation_id: &str) -> MissionsResult<Value> {
        if !valid(conversation_id) {
            return Err(MissionsError::refused(400, "missions_visit_invalid"));
        }
        let (decisions, result, mut now) = self.visit_facts(workspace_id)?;
        let (ws, conversation) = (workspace_id.to_owned(), conversation_id.to_owned());
        let marker = self.store.transaction(move |conn, _| Ok(boundary(conn, &ws, &conversation)?))?;
        let before = marker.as_ref().and_then(|m| m["identities"].as_object());
        let mut found = changes(before, &now, &decisions, &result);
        if marker.is_none() {
            for change in &found {
                if let Some(state) = change["identity"].as_str().and_then(|id| now.get_mut(id)).and_then(Value::as_object_mut) {
                    state.insert(UNREAD.into(), json!(true));
                }
            }
            let (ws, k) = (workspace_id.to_owned(), key(conversation_id));
            let start = json!({"atMs": self.ports.now_ms(), "identities": now}).to_string();
            self.store.transaction(move |conn, at| {
                conn.execute(
                    "INSERT OR IGNORE INTO missions_watch_state (workspace_id, key, value, updated_at_ms) VALUES (?1, ?2, ?3, ?4)",
                    rusqlite::params![ws, k, start, at],
                )?;
                Ok(())
            })?;
        }
        self.name_requests(workspace_id, &mut found, &decisions, &result)?;
        Ok(json!({"since": marker.as_ref().map(|m| json!({"atMs": m["atMs"]})), "changes": found}))
    }
}
