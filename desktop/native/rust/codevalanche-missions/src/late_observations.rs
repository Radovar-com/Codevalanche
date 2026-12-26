//! n10 T3 (Sol queue row 59, integrator's option A, 15 Nov 2026): what an
//! agent's CLI reported after its turn had already answered (the runtime's
//! own durable channel, `late_observations`) reaches the coordinator once
//! per occurrence: a row in its chat and an `inform` event, under their own
//! key, once complete (`SETTLE_MS` after the engine first saw it: the
//! runtime folds a run's chunks within a minute into one occurrence). The
//! agent's answer, state and run are never touched: no restart, no
//! failure, `last_answer` unchanged. Read for every agent, idle and queued
//! ones included (their runs have ended, which is when this happens).

use crate::engine::{hex, Missions};
use crate::error::MissionsResult;
use crate::model::{Agent, AgentState, EventKind, Project};
use crate::text;

/// The post kind (and key prefix) of a late observation.
pub const POST_KIND: &str = "agentLateDiagnostic";
/// How many of an agent's latest runs are read on each poll.
const RUNS_READ: usize = 3;
/// RV4 E-F2: an occurrence is told this long after the engine first saw it,
/// once the runtime stopped folding chunks into it (its `FOLD_WINDOW`), so
/// it is one row and one event with all its text.
pub const SETTLE_MS: i64 = 60_000;

impl Missions {
    /// The runs of `agent` whose late output is read: its current run and
    /// the latest ones in its turn ledger.
    fn late_runs(&self, agent: &Agent) -> MissionsResult<Vec<String>> {
        let mut runs: Vec<String> = self.store.agent_turns(&agent.workspace_id, &agent.agent_id)?.into_iter().rev().take(RUNS_READ).map(|t| t.run_id).collect();
        if let Some(run) = agent.run_id.clone() {
            if !runs.contains(&run) {
                runs.insert(0, run);
            }
        }
        Ok(runs)
    }

    /// One poll's pass over the project's agents. Each occurrence is told
    /// once (its post id is the cursor), even across restarts of the app.
    pub(crate) fn tell_late_observations(&self, project: &Project) -> MissionsResult<bool> {
        let mut told = false;
        let mut failure = crate::engine::FirstFailure::default();
        for agent in self.store.agents(&project.workspace_id)? {
            if agent.waiting_reason.as_deref() == Some(crate::model::DELETED_BY_OWNER) && agent.state == AgentState::Cancelled {
                continue;
            }
            for run in self.late_runs(&agent)? {
                for entry in self.ports.late_observations(&run) {
                    let Some(occurrence) = entry["occurrenceId"].as_str().filter(|id| !id.is_empty()) else { continue };
                    told |= failure.keep(self.tell_late(project, &agent, &run, occurrence, &entry)).unwrap_or(false);
                }
            }
        }
        failure.said().map(|()| told)
    }

    fn tell_late(&self, project: &Project, agent: &Agent, run: &str, occurrence: &str, entry: &serde_json::Value) -> MissionsResult<bool> {
        let post_id = format!("{POST_KIND}:{occurrence}");
        if self.store.has_post(&post_id)? {
            self.late_seen.lock().unwrap_or_else(|p| p.into_inner()).remove(occurrence);
            return Ok(false);
        }
        let now = self.ports.now_ms();
        let first_seen = *self.late_seen.lock().unwrap_or_else(|p| p.into_inner()).entry(occurrence.to_owned()).or_insert(now);
        if now - first_seen < SETTLE_MS {
            return Ok(false);
        }
        let content = self.ports.redact(entry["content"].as_str().unwrap_or_default());
        let message_id = format!("agent-coordination:missions:{}", hex(&format!("{}\0{post_id}", project.workspace_id), 32));
        self.ports.post(project, &message_id, &text::row_body(agent, run, &format!("[codevalanche:missions.{POST_KIND}]")))?;
        let wrapped = self.ports.wrap_untrusted("its CLI's error output after the answer", &text::bound(&content, text::ANSWER_MAX_CHARS));
        let section = text::late_section(agent, run, entry["at"].as_str().unwrap_or_default(), &wrapped);
        self.store.record_post_with_wake(&post_id, &project.workspace_id, &agent.agent_id, Some(run), POST_KIND, &message_id, Some((section, EventKind::AppSignal)))?;
        self.late_seen.lock().unwrap_or_else(|p| p.into_inner()).remove(occurrence);
        Ok(true)
    }
}
