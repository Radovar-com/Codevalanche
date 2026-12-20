//! §5b.7 "What changed while I was away?" (mandate "ordinea mesajelor",
//! 5 Dec 2026): a visit marker per conversation and window.
//!
//! When the owner leaves a conversation (before the existing "read" mark
//! moves), the screen records the marker: the state of every identity the
//! line can speak of (each decision, each worker's attempt and verified
//! proof). On return the line is computed locally from the persisted state,
//! with no model call: one outcome per identity, so events replayed into
//! the same state are no news. Without a marker (first visit, or a history
//! the marker cannot describe) only the current demonstrable state is given.
//! A marker says what arrived since; it never claims the owner read it.

use serde_json::{json, Map, Value};

use crate::engine::Missions;
use crate::error::{MissionsError, MissionsResult};

const KEY_PREFIX: &str = "visit:";

fn key(conversation_id: &str, window_id: &str) -> String {
    format!("{KEY_PREFIX}{conversation_id}\u{1f}{window_id}")
}

/// Every identity the line can name, with the one value its outcome is.
fn identities(decisions: &Value, result: &Value) -> Map<String, Value> {
    let mut out = Map::new();
    for d in decisions["items"].as_array().into_iter().flatten() {
        out.insert(format!("decision:{}", d["decisionId"].as_str().unwrap_or_default()),
            json!({"state": d["state"], "outcome": d["outcome"]["action"]}));
    }
    for w in result["workers"].as_array().into_iter().flatten() {
        let changed = w["proof"]["resources"].as_array().into_iter().flatten().any(|r| r["now"] != "same")
            || w["previous"].as_array().into_iter().flatten().any(|p| p["status"] == "verified");
        out.insert(format!("worker:{}", w["agentId"].as_str().unwrap_or_default()),
            json!({"attempt": w["attempt"], "status": w["status"], "checkId": w["proof"]["checkId"],
                "lastVerifiedCheck": w["previous"].as_array().into_iter().flatten().find(|p| p["status"] == "verified").map(|p| p["proof"]["checkId"].clone()),
                "versionMoved": changed}));
    }
    out
}

/// The changes between two snapshots, most urgent first: an open decision,
/// a worker that is blocked, a result verified, a version that moved after
/// its verification, a decision resolved meanwhile.
fn changes(before: Option<&Map<String, Value>>, now: &Map<String, Value>, decisions: &Value, result: &Value) -> Vec<Value> {
    let mut out: Vec<(u8, Value)> = Vec::new();
    let decision_of = |id: &str| decisions["items"].as_array().into_iter().flatten().find(|d| d["decisionId"] == id).cloned();
    let open_decision_of = |agent: &str| decisions["items"].as_array().into_iter().flatten()
        .any(|d| d["state"] == "open" && d["author"]["agentId"] == agent);
    let worker_of = |id: &str| result["workers"].as_array().into_iter().flatten().find(|w| w["agentId"] == id).cloned();
    for (identity, state) in now {
        let previous = before.and_then(|b| b.get(identity));
        if before.is_some() && previous == Some(state) {
            continue; // the same outcome: a replay is no news
        }
        if let Some(id) = identity.strip_prefix("decision:") {
            let Some(d) = decision_of(id) else { continue };
            let entry = json!({"identity": identity, "decisionId": id, "author": d["author"], "summary": d["summary"]});
            match (d["state"].as_str(), previous.and_then(|p| p["state"].as_str())) {
                (Some("open"), _) => out.push((0, merge(entry, json!({"kind": "decision"})))),
                // Resolved meanwhile: its outcome. Never on a first visit (no claim about the past).
                (Some(_), Some("open")) => out.push((4, merge(entry, json!({"kind": "resolved", "outcome": d["outcome"]})))),
                _ => {}
            }
        } else if let Some(id) = identity.strip_prefix("worker:") {
            let Some(w) = worker_of(id) else { continue };
            let entry = json!({"identity": identity, "agentId": id, "title": w["title"], "attempt": w["attempt"]});
            match w["status"].as_str() {
                // A worker waiting on a request the owner can answer is that decision, said once.
                Some("waiting") if open_decision_of(id) => {}
                Some("waiting" | "failed") => out.push((1, merge(entry, json!({"kind": "blocked", "status": w["status"]})))),
                Some("verified") => {
                    let same = w["proof"]["resources"].as_array().into_iter().flatten().all(|r| r["now"] == "same");
                    out.push((2, merge(entry, json!({"kind": "verified", "checkId": w["proof"]["checkId"],
                        "fingerprint": w["proof"]["fingerprint"], "versionChanged": !same}))));
                }
                _ => {
                    // Verified before, and the version it verified has moved since: say so, keep the old proof.
                    let earlier = w["previous"].as_array().into_iter().flatten().find(|p| p["status"] == "verified").cloned();
                    if let Some(p) = earlier {
                        if before.is_some() && previous.is_some_and(|prev| prev["status"] == "verified") {
                            out.push((3, merge(entry, json!({"kind": "verified", "checkId": p["proof"]["checkId"],
                                "fingerprint": p["proof"]["fingerprint"], "versionChanged": true, "previousVersion": true}))));
                        }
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
    /// Records the visit marker of `conversation_id` in `window_id` (the
    /// screen calls it when the owner leaves, before "read" moves).
    pub fn visit_mark(&self, workspace_id: &str, conversation_id: &str, window_id: &str) -> MissionsResult<Value> {
        if !valid(conversation_id) || !valid(window_id) {
            return Err(MissionsError::invalid("missions_visit_invalid", "Give the conversation and the window."));
        }
        let decisions = self.owner_decisions_json(workspace_id);
        let result = self.mission_result_json(workspace_id)?;
        let at = self.ports.now_ms();
        let marker = json!({"atMs": at, "identities": identities(&decisions, &result)});
        let (ws, k, v) = (workspace_id.to_owned(), key(conversation_id, window_id), marker.to_string());
        self.store.transaction(move |conn, now| {
            conn.execute(
                "INSERT OR REPLACE INTO missions_watch_state (workspace_id, key, value, updated_at_ms) VALUES (?1, ?2, ?3, ?4)",
                rusqlite::params![ws, k, v, now],
            )?;
            Ok(())
        })?;
        Ok(json!({"atMs": at}))
    }

    /// `view.visit`: what changed since the marker, one entry per identity.
    pub fn visit_changes(&self, workspace_id: &str, conversation_id: &str, window_id: &str) -> MissionsResult<Value> {
        let decisions = self.owner_decisions_json(workspace_id);
        let result = self.mission_result_json(workspace_id)?;
        let marker: Option<Value> = self.store.watch_value(workspace_id, &key(conversation_id, window_id))?
            .and_then(|v| serde_json::from_str(&v).ok());
        let before = marker.as_ref().and_then(|m| m["identities"].as_object());
        let now = identities(&decisions, &result);
        Ok(json!({
            "since": marker.as_ref().map(|m| json!({"atMs": m["atMs"]})),
            "changes": changes(before, &now, &decisions, &result),
        }))
    }
}
