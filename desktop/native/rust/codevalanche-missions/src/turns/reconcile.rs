//! Recover unobserved turns on startup and stops outside the engine's poll.
use super::{TurnEnd, TurnOrigin, TurnOutcome, TurnRecord, FOLLOW_UP_PENDING};
use crate::engine::{Missions, Observation, Phase};
use crate::error::MissionsResult;
use crate::model::AgentState;
use crate::store::MissionsStore;
use serde_json::json;

impl MissionsStore {
    // Preserve the per-agent snapshot and order without reading closed answers or reports.
    fn open_run_ids(&self, workspace_id: &str, agent_id: &str) -> MissionsResult<Vec<String>> {
        self.read(|conn| {
            let mut stmt = conn.prepare_cached(
                "SELECT run_id FROM missions_turns WHERE workspace_id = ?1 AND agent_id = ?2 AND ended_at_ms IS NULL ORDER BY turn_no",
            )?;
            let rows = stmt.query_map([workspace_id, agent_id], |r| r.get(0))?;
            rows.collect()
        })
    }
}

fn followed_by_engine(state: AgentState) -> bool {
    matches!(state, AgentState::Starting | AgentState::Working | AgentState::Waiting)
}

fn reconciled_end(seen: Option<Observation>) -> Option<(TurnEnd, TurnOutcome)> {
    let known = seen.is_some();
    let (end, answer, error) = match seen {
        None => (TurnEnd::Interrupted, None, None),
        Some(o) => {
            let end = TurnEnd::of_phase(o.phase)?;
            let error = o.error.filter(|_| matches!(end, TurnEnd::Failed | TurnEnd::Interrupted));
            (end, Some(o.answer), error)
        }
    };
    Some((end, TurnOutcome {
        answer: answer.filter(|a| !a.trim().is_empty()),
        error,
        facts: json!({"closed_at_reconciliation": true, "runtime_knew_run": known, FOLLOW_UP_PENDING: true}),
        ..Default::default()
    }))
}

impl Missions {
    /// n10 A1 (RV2 M1, M4): once per start of the app, every open turn the
    /// poll does not follow (not the agent's current run, or the agent is not
    /// working on it) is read from the runtime. One the runtime no longer
    /// knows is closed `interrupted`; one that ended while the app was closed
    /// gets that end. Each says it was closed at reconciliation. A turn still
    /// running is left open. Without this an agent stays `unknown` forever.
    /// RV2 M5: a run the runtime could not be read for stays open, and the
    /// answer says the step is not complete (`false`), so it runs again.
    /// Returns how many turns it closed and whether it is complete.
    pub(crate) fn reconcile_open_turns(&self, workspace_id: &str) -> MissionsResult<(Vec<TurnRecord>, bool)> {
        let (mut closed, mut complete) = (Vec::new(), true);
        let mut failure = crate::engine::FirstFailure::default();
        for agent in self.store.agents(workspace_id)? {
            let followed = followed_by_engine(agent.state);
            for run in self.store.open_run_ids(workspace_id, &agent.agent_id)? {
                if followed && agent.run_id.as_deref() == Some(run.as_str()) {
                    continue;
                }
                let Ok(seen) = self.ports.observe_known(&run) else {
                    complete = false;
                    continue;
                };
                let Some((end, outcome)) = reconciled_end(seen) else { continue };
                // One turn that cannot be written stays open; the others are closed.
                if let Some(Some((row, true))) = failure.keep(self.record_turn_end(&run, end, outcome)) {
                    closed.push(row);
                }
            }
        }
        failure.said().map(|()| (closed, complete))
    }

    /// A turn the engine does not follow (the owner wrote in the agent's chat; the agent stays at
    /// rest on that run) that the runtime says was stopped ends in the ledger now, on this poll.
    ///
    /// 1.1.76.4, D20 "stopped", red 1 run in 3. In all three runs the ledger wrote the end of the
    /// owner's stopped turn only when the app was started again (`closed_at_reconciliation`): during a
    /// session nothing reports the end of such a turn. The two green runs were green by accident: the
    /// coordinator's words happened to be waiting behind the owner's turn, and that path marks the
    /// agent stopped. In the red run they arrived after the Stop, were refused, and nothing ever
    /// wrote the stop: card and Tasks said "done" until the next start of the app.
    ///
    /// Only a stopped turn is closed here. A turn that finished or failed keeps its own path (the
    /// watch reports it once its answer is written). What follows the end goes through the same
    /// follow-up as a turn the first poll closes.
    pub(crate) fn close_stopped_direct_turns(&self, workspace_id: &str) -> MissionsResult<()> {
        let mut shown = vec![];
        let mut failure = crate::engine::FirstFailure::default();
        for agent in self.store.agents(workspace_id)? {
            // The engine follows these itself (`observe_agent`).
            if followed_by_engine(agent.state) {
                continue;
            }
            let Some(run) = agent.run_id.as_deref() else { continue };
            let Some(turn) = self.store.turn_of_run(run)? else { continue };
            if turn.ended_at_ms.is_some() || turn.agent_id != agent.agent_id || turn.origin.engine_owned() || turn.origin == TurnOrigin::Harness {
                continue;
            }
            let Ok(Some(seen)) = self.ports.observe_known(run) else { continue };
            if seen.phase != Phase::Cancelled {
                shown.push((agent.agent_id.clone(), seen.phase));
                continue;
            }
            failure.keep(self.record_stopped_direct_turn(run, &seen.answer));
        }
        // N33: such a turn that began to ask, or was answered, changes what the agent's card
        // says (`agents_shown`) and nothing in the store.
        let before = self.direct_shown.lock().unwrap_or_else(|p| p.into_inner()).insert(workspace_id.to_owned(), shown.clone());
        if before.unwrap_or_default() != shown {
            if let Some(project) = self.store.project(workspace_id)? {
                self.ports.changed(&project);
            }
        }
        failure.said()
    }

    pub(crate) fn record_stopped_direct_turn(&self, run_id: &str, answer: &str) -> MissionsResult<Option<(TurnRecord, bool)>> {
        self.record_turn_end(run_id, TurnEnd::Stopped, TurnOutcome {
            answer: (!answer.trim().is_empty()).then(|| answer.to_owned()),
            facts: json!({"closed_when_stopped": true, FOLLOW_UP_PENDING: true}),
            ..Default::default()
        })
    }
}
