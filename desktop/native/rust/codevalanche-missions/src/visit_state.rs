//! The summary of what changed says about an agent what the project's panel
//! says about it: the mission's result reads the proof again, by its files
//! and copies, while the panel goes by the check itself. A checked agent
//! whose copy was released after its merge was "finished, to check" there.

use serde_json::{json, Value};

use crate::engine::Missions;
use crate::error::MissionsResult;
use crate::model::{Agent, Project};

/// `asks` of finished work whose check gave no answer: the owner accepts it or sends it back.
pub(crate) const RESULT: &str = "result";

/// Its check could not be made and the owner decides; one that failed for good is told as a failure.
pub(crate) fn result_asks(project: &Project, agent: &Agent) -> Option<Value> {
    let check = project.settings.agent_checks.get(&agent.agent_id)?;
    (crate::views::owner_status(project, agent).1 == Some("accept_or_send_back") && check["outcome"] != "failed")
        .then(|| json!([agent.run_id, check["atMs"], check["note"]]))
}

impl Missions {
    /// Sets on each worker of `result` what the panel shows of it now:
    /// `status` verified or stop_unconfirmed; `quiet`: nothing to tell now
    /// (it is stopping, it waits for its turn, it is a verifier's own end or
    /// what the owner accepted); `unchecked`: over, and nobody will check
    /// it; `interrupted`: what became of it after the app closed on it.
    pub(crate) fn as_the_panel_shows(&self, project: &Project, agents: &[Agent], result: &mut Value) -> MissionsResult<()> {
        for worker in result["workers"].as_array_mut().into_iter().flatten() {
            let Some(agent) = agents.iter().find(|a| worker["agentId"] == a.agent_id.as_str()) else { continue };
            let run = worker["runId"].as_str().unwrap_or_default().to_owned();
            let turn = self.store.turn_of_run(&run)?;
            if let Some(after) = turn.as_ref().map(|t| self.after_closing(agent, t)).transpose()?.flatten() {
                worker["interrupted"] = json!(after.as_str());
            }
            if agent.stopping() {
                if turn.is_some_and(|t| t.facts.get(crate::why_started::STOP_UNCONFIRMED_FACT).is_some()) {
                    worker["status"] = json!("stop_unconfirmed");
                } else {
                    worker["quiet"] = json!(true);
                }
            } else if worker["status"] == "working" {
                worker["quiet"] = json!(!agent.shown_state().is_running());
            } else if worker["status"] == "reported" {
                if crate::views::passed_check(project, agent) {
                    self.show_verified(project, agent, &run, worker)?;
                } else {
                    let (group, _) = crate::views::owner_status(project, agent);
                    let verifier = project.settings.verifiers.contains_key(&agent.agent_id);
                    if verifier || crate::views::ended_as(project, agent) == "accepted" {
                        worker["quiet"] = json!(true);
                    } else if matches!(group, "closed" | "can_close") {
                        worker["unchecked"] = json!(true);
                    }
                }
            }
        }
        Ok(())
    }

    /// With the proof of this attempt when its files can still be read, else the check alone.
    fn show_verified(&self, project: &Project, agent: &Agent, run: &str, worker: &mut Value) -> MissionsResult<()> {
        let read = worker["previous"].as_array().into_iter().flatten()
            .find(|p| p["attempt"] == worker["attempt"] && p["status"] == "verified").map(|p| p["proof"].clone());
        let proof = match read {
            Some(proof) => proof,
            None => {
                let checks = self.store.agent_checks(&project.workspace_id, &agent.agent_id)?;
                let Some(check) = checks.iter().rev().find(|c| c.run_id.as_deref() == Some(run) && c.outcome == "passed") else { return Ok(()) };
                json!({"checkId": check.id, "fingerprint": crate::mission_result::proof_fingerprint(check), "resources": []})
            }
        };
        worker["status"] = json!("verified");
        worker["proof"] = proof;
        Ok(())
    }
}
