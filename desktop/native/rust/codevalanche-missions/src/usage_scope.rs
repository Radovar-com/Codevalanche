//! F09, 23 Dec 2026: the use of a period or of the owner's current request,
//! over the runs the app itself recorded. A turn of the coordinator that told
//! it about agents of several requests is counted once, as shared
//! coordination, and never divided by a guess.

use rusqlite::params;
use serde_json::{json, Value};
use std::collections::{BTreeSet, HashMap};

use crate::engine::Phase;
use crate::model::{Agent, UsageRecord, COORDINATOR};
use crate::turns::{TurnEnd, TurnOrigin, TurnRecord};
use crate::{Missions, MissionsResult, MissionsStore, Project};

/// What part of the project's use is asked for.
#[derive(Debug, Clone, Default)]
pub struct UsageAsked {
    pub since_ms: Option<i64>,
    pub current_request: bool,
}

struct Run {
    request: Option<String>,
    at_ms: i64,
    ended: bool,
    /// A turn of the coordinator, not of an agent.
    coordinator: bool,
}

/// `missions_watch_state` keys; older builds ignore them. How each turn of the
/// coordinator ended, and each ended turn of a conversation that is nobody's
/// but the owner's (its conversation id).
const COORDINATOR_ENDED: &str = "coordinator-ended:";
const DIRECT: &str = "direct-turn:";

struct CoordinatorTurn {
    run: String,
    owner: bool,
    at_ms: i64,
}

/// The newest turns `turns_view` lists.
pub const TURNS_SHOWN: usize = 30;

impl MissionsStore {
    fn coordinator_turns(&self, workspace: &str) -> MissionsResult<Vec<CoordinatorTurn>> {
        let ws = workspace.to_owned();
        self.read(move |c| {
            // A wake the store itself bound to a run counts also when its turn was never announced.
            let mut stmt = c.prepare("SELECT substr(key, length(?2) + 1) AS run, value, updated_at_ms AS at FROM missions_watch_state \
                WHERE workspace_id = ?1 AND substr(key, 1, length(?2)) = ?2 \
                UNION ALL SELECT run_id, 'app', MIN(created_at_ms) FROM missions_wake_batches b WHERE workspace_id = ?1 AND run_id IS NOT NULL \
                AND NOT EXISTS (SELECT 1 FROM missions_watch_state w WHERE w.workspace_id = ?1 AND w.key = ?2 || b.run_id) GROUP BY run_id \
                ORDER BY at, value DESC")?;
            let rows = stmt.query_map(params![ws, crate::requests::TURN], |r| Ok(CoordinatorTurn { run: r.get(0)?, owner: r.get::<_, String>(1)? == "owner", at_ms: r.get(2)? }))?;
            rows.collect()
        })
    }

    /// The kept values under `prefix`: what follows it in the key, the value, when.
    fn kept_under(&self, workspace: &str, prefix: &'static str) -> MissionsResult<Vec<(String, String, i64)>> {
        let ws = workspace.to_owned();
        self.read(move |c| {
            let mut stmt = c.prepare("SELECT substr(key, length(?2) + 1), value, updated_at_ms FROM missions_watch_state \
                WHERE workspace_id = ?1 AND substr(key, 1, length(?2)) = ?2")?;
            let rows = stmt.query_map(params![ws, prefix], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?;
            rows.collect()
        })
    }

    fn routine_runs(&self, workspace: &str) -> MissionsResult<BTreeSet<String>> {
        let ws = workspace.to_owned();
        self.read(move |c| c.prepare("SELECT run_id FROM missions_scheduled_runs WHERE workspace_id = ?1")?.query_map([ws], |r| r.get(0))?.collect())
    }

    /// Coordinator run id to the kinds of the updates it took.
    fn updates_by_run(&self, workspace: &str) -> MissionsResult<HashMap<String, Vec<String>>> {
        let ws = workspace.to_owned();
        self.read(move |c| {
            let mut stmt = c.prepare("SELECT delivered_run_id, kind FROM missions_inbox WHERE workspace_id = ?1 AND recipient = ?2 AND delivered_run_id IS NOT NULL")?;
            let mut out: HashMap<String, Vec<String>> = HashMap::new();
            for row in stmt.query_map(params![ws, COORDINATOR], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))? {
                let (run, kind) = row?;
                out.entry(run).or_default().push(kind);
            }
            Ok(out)
        })
    }

    fn ended_turns(&self, workspace: &str) -> MissionsResult<Vec<(String, String, i64, Option<String>)>> {
        let ws = workspace.to_owned();
        self.read(move |c| {
            let mut stmt = c.prepare("SELECT t.run_id, a.conversation_id, t.ended_at_ms, json_extract(t.facts_json, '$.request') \
                FROM missions_turns t JOIN missions_agents a ON a.agent_id = t.agent_id AND a.workspace_id = t.workspace_id \
                WHERE t.workspace_id = ?1 AND t.ended_at_ms IS NOT NULL")?;
            let rows = stmt.query_map([ws], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))?;
            rows.collect()
        })
    }
}

impl Missions {
    /// A turn ended in a conversation of the project that no agent's or
    /// coordinator's record holds: a use it does not report is missed too.
    pub(crate) fn note_direct_turn(&self, workspace: &str, run: &str, conversation: &str) -> MissionsResult<()> {
        let known = self.store.project(workspace)?.is_some_and(|p| p.coordinator_conversation_id != conversation);
        if known { self.store.set_watch_value(workspace, &format!("{DIRECT}{run}"), conversation) } else { Ok(()) }
    }

    /// How the coordinator's latest turn ended, kept for when its run is no longer the latest.
    pub(crate) fn note_coordinator_end(&self, project: &Project) -> MissionsResult<()> {
        let Some(run) = project.coordinator_run_id.as_deref() else { return Ok(()) };
        let Some(Some(end)) = self.ports.observe(run).map(|seen| end_of(seen.phase)) else { return Ok(()) };
        let key = format!("{COORDINATOR_ENDED}{run}");
        if self.store.watch_value(&project.workspace_id, &key)?.as_deref() == Some(end.as_str()) {
            return Ok(());
        }
        self.store.set_watch_value(&project.workspace_id, &key, end.as_str())
    }

    /// The runs of the project, each once, with the one request it served
    /// (`None`: several, or it was not recorded). Which one a coordinator's
    /// turn served is `requests::request_of_run`'s rule, with the request that
    /// was the current one then.
    fn runs(&self, project: &Project, agents: &[Agent], running: &[String]) -> MissionsResult<HashMap<String, Run>> {
        let (ws, of) = (project.workspace_id.as_str(), self.store.requests_by_agent(&project.workspace_id)?);
        let of_conversation = |id: &str| agents.iter().find(|a| a.conversation_id == id).and_then(|a| of.get(&a.agent_id).cloned());
        let mut runs: HashMap<String, Run> = self.store.kept_under(ws, DIRECT)?.into_iter()
            .map(|(run, conversation, at_ms)| (run, Run { request: of_conversation(&conversation), at_ms, ended: true, coordinator: false })).collect();
        runs.extend(self.store.ended_turns(ws)?.into_iter()
            .map(|(run, conversation, at_ms, request)| (run, Run { request: request.or_else(|| of_conversation(&conversation)), at_ms, ended: true, coordinator: false })));
        let (updates, routines) = (self.store.updates_by_run(ws)?, self.store.routine_runs(ws)?);
        let live = running.contains(&project.coordinator_conversation_id);
        let turns = self.store.coordinator_turns(ws)?;
        let opened: HashMap<&str, i64> = turns.iter().filter(|t| t.owner).map(|t| (t.run.as_str(), t.at_ms)).collect();
        let mut current = None;
        for turn in &turns {
            let request = if turn.owner {
                current = Some(turn.run.clone());
                current.clone()
            } else if routines.contains(&turn.run) {
                Some(turn.run.clone())
            } else {
                let mut told = crate::requests::told_requests(updates.get(&turn.run).into_iter().flatten().map(String::as_str), &of);
                // An agent given to a later request since did not serve it then.
                told.retain(|request| opened.get(request.as_str()).is_none_or(|at| *at <= turn.at_ms));
                match told.len() {
                    0 => current.clone(),
                    1 => told.first().map(|request| (*request).clone()),
                    _ => None,
                }
            };
            let ended = !(live && project.coordinator_run_id.as_deref() == Some(turn.run.as_str()));
            runs.insert(turn.run.clone(), Run { request, at_ms: turn.at_ms, ended, coordinator: true });
        }
        Ok(runs)
    }

    /// `ProjectsUsageView` of a scope. In a request the shared coordination
    /// of the same time is beside the totals, not in them.
    pub fn usage_scoped(&self, project: &Project, agents: &[Agent], titles: &[(String, String)], scope: &UsageAsked) -> MissionsResult<Value> {
        let running = self.running_conversations(project, agents);
        let runs = self.runs(project, agents, &running)?;
        let since = scope.since_ms.unwrap_or(i64::MIN);
        let records: Vec<UsageRecord> = self.store.usage(&project.workspace_id)?.into_iter().filter(|r| r.recorded_at_ms >= since).collect();
        // A run's own report dates it; without one, its end.
        let reported: BTreeSet<&str> = records.iter().map(|r| r.run_id.as_str()).collect();
        let recent = |id: &str, run: &Run| run.ended && (run.at_ms >= since || reported.contains(id));
        if !scope.current_request {
            let known = runs.iter().filter(|(id, run)| recent(id, run)).map(|(id, _)| id.clone()).collect();
            return Ok(crate::usage::view_of_runs(project, agents, &records, titles, &running, known));
        }
        let request = self.store.request_at_work(&project.workspace_id)?;
        let of = self.store.requests_by_agent(&project.workspace_id)?;
        let began = request.as_ref().and_then(|r| runs.get(r)).map_or(i64::MAX, |run| run.at_ms);
        // What the owner asked after it and started nothing ("how is it going?") is about it.
        let asked = |run: &Run| run.coordinator && run.at_ms >= began
            && run.request.as_ref().is_some_and(|own| !of.values().any(|r| r == own));
        let serves = |id: &str| request.is_some() && runs.get(id).is_some_and(|run| run.request == request || asked(run));
        let (own, rest): (Vec<UsageRecord>, Vec<UsageRecord>) = records.iter().cloned().partition(|r| serves(&r.run_id));
        let own_agents: Vec<Agent> = agents.iter()
            .filter(|a| (request.is_some() && of.get(&a.agent_id) == request.as_ref()) || own.iter().any(|r| r.conversation_id == a.conversation_id))
            .cloned().collect();
        let own_running: Vec<String> = running.iter().filter(|c| own_agents.iter().any(|a| &a.conversation_id == *c) || **c == project.coordinator_conversation_id).cloned().collect();
        let known = runs.iter().filter(|(id, run)| serves(id) && recent(id, run)).map(|(id, _)| id.clone()).collect();
        let mut view = crate::usage::view_of_runs(project, &own_agents, &own, titles, &own_running, known);
        // Since the request began, what the coordinator did for more than one, or for none known.
        let shared: Vec<&UsageRecord> = rest.iter()
            .filter(|r| r.recorded_at_ms >= began && r.conversation_id == project.coordinator_conversation_id && runs.get(&r.run_id).is_none_or(|run| run.request.is_none())).collect();
        view["shared"] = if shared.is_empty() { Value::Null } else { crate::usage::totals(&shared) };
        view["requestKnown"] = json!(request.is_some());
        Ok(view)
    }

    /// Each time an agent (or `coordinator`) worked, newest first: why, how it
    /// ended, what the app saw change and what it used. An answer equal to the
    /// one before with nothing changed is marked, not judged. With them `used`,
    /// its totals, its `share` of the project's new tokens, and how many of its
    /// ended turns reported.
    pub fn turns_view(&self, workspace: &str, agent_id: &str) -> MissionsResult<Value> {
        let project = self.project_of(workspace)?;
        let records = self.store.usage(workspace)?;
        let used = crate::context_use::by_run(&records);
        let new_tokens = |run: &str| used.get(run).map(|r| crate::budget::new_tokens(r));
        if agent_id == COORDINATOR {
            let updates = self.store.updates_by_run(workspace)?;
            let turns = self.store.coordinator_turns(workspace)?;
            let total = turns.len();
            let ends: HashMap<String, String> = self.store.kept_under(workspace, COORDINATOR_ENDED)?.into_iter().map(|(run, end, _)| (run, end)).collect();
            let rows: Vec<Value> = turns.iter().rev().take(TURNS_SHOWN).map(|turn| {
                let updates = updates.get(&turn.run).map_or(0, Vec::len);
                let why = if turn.owner { "owner" } else if updates > 0 { "updates" } else { "continues" };
                let mut row = json!({"why": why, "updates": updates, "atMs": turn.at_ms, "newTokens": new_tokens(&turn.run)});
                // `null` while it works; no `end` at all when nothing recorded it.
                // A run can go on after it read as ended (its question answered): what it does now comes first.
                let seen = self.ports.observe(&turn.run).map(|seen| end_of(seen.phase));
                let end = seen.filter(Option::is_none)
                    .or_else(|| ends.get(&turn.run).and_then(|end| TurnEnd::parse(end)).map(Some)).or(seen);
                if let Some(end) = end {
                    row["end"] = json!(end.map(TurnEnd::as_str));
                }
                row
            }).collect();
            let live = self.running_conversations(&project, &[]).len();
            let ended: Vec<&str> = turns.iter().rev().skip(live).map(|t| t.run.as_str()).collect();
            return Ok(turns_json(rows, total, &records, &project.coordinator_conversation_id, &ended));
        }
        let agent = self.store.agent(agent_id)?.filter(|a| a.workspace_id == workspace)
            .ok_or_else(|| crate::MissionsError::refused(404, "projects_task_not_found"))?;
        let turns = self.store.agent_turns(workspace, &agent.agent_id)?;
        let from = turns.len().saturating_sub(TURNS_SHOWN);
        let mut rows = vec![];
        for (at, turn) in turns.iter().enumerate().skip(from).rev() {
            let files = self.ports.turn_files(&project, &turn.run_id).filter(|f| f.finished).map(|f| f.inside.len() + f.outside.len());
            let before = at.checked_sub(1).map(|at| &turns[at]);
            rows.push(json!({"why": why_of(turn), "atMs": turn.started_at_ms, "endedAtMs": turn.ended_at_ms, "end": turn.end.map(TurnEnd::as_str),
                "files": files, "answered": turn.answer.as_deref().is_some_and(|a| !a.trim().is_empty()),
                "same": files == Some(0) && before.is_some_and(|b| b.answer.is_some() && b.answer == turn.answer),
                "newTokens": new_tokens(&turn.run_id)}));
        }
        let ended: Vec<&str> = turns.iter().filter(|t| t.ended_at_ms.is_some()).map(|t| t.run_id.as_str()).collect();
        let mut view = turns_json(rows, turns.len(), &records, &agent.conversation_id, &ended);
        // How full its conversation is, as its AI last reported it: not what it used.
        let context = self.context_from_turns(&agent, &turns);
        if context["status"] == "measured" {
            view["context"] = json!({"used": context["usedTokens"], "window": context["windowTokens"], "percent": context["percentUsed"], "at": context["measuredAt"]});
        }
        Ok(view)
    }
}

fn turns_json(rows: Vec<Value>, total: usize, records: &[UsageRecord], conversation: &str, ended: &[&str]) -> Value {
    let own: Vec<&UsageRecord> = records.iter().filter(|r| r.conversation_id == conversation).collect();
    let grand: u64 = records.iter().map(crate::budget::new_tokens).sum();
    json!({"turns": rows, "total": total, "used": crate::usage::totals(&own), "share": crate::usage::share(&own, grand), "projectNewTokens": grand,
        "runCount": ended.len(), "reportedRunCount": ended.iter().filter(|run| own.iter().any(|r| r.run_id == **run)).count()})
}

/// `None`: it has not ended.
fn end_of(phase: Phase) -> Option<TurnEnd> {
    match phase {
        Phase::Running | Phase::Waiting | Phase::QuotaPaused => None,
        Phase::Finished => Some(TurnEnd::Finished),
        Phase::Failed => Some(TurnEnd::Failed),
        Phase::Cancelled => Some(TurnEnd::Stopped),
        Phase::Interrupted => Some(TurnEnd::Interrupted),
    }
}

pub(crate) fn why_of(turn: &TurnRecord) -> Option<String> {
    match turn.origin {
        TurnOrigin::Owner => Some("owner".into()),
        TurnOrigin::Peer => Some("peer".into()),
        TurnOrigin::Harness => Some("itself".into()),
        _ => turn.facts[crate::why_started::WHY_FACT][0].as_str().map(str::to_owned),
    }
}
