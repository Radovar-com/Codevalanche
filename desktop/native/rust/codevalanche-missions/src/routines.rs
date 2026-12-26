//! I3: owner-approved proposals; the host's existing automation engine owns time.
use crate::{model::COORDINATOR, Missions, MissionsError, MissionsResult};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RoutineSchedule {
    pub preset: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub time: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub weekday: Option<u8>,
}
impl RoutineSchedule {
    pub fn parse(value: &Value) -> MissionsResult<Self> {
        let invalid = || {
            MissionsError::invalid("missions_routine_schedule_invalid", "Use hourly, daily, weekdays or weekly; time HH:mm and an optional weekday 1–7 (weekly defaults to Monday). The shortest supported interval is hourly.")
        };
        let schedule: Self = serde_json::from_value(value.clone()).map_err(|_| invalid())?;
        if !["hourly", "daily", "weekdays", "weekly"].contains(&schedule.preset.as_str()) {
            return Err(invalid());
        }
        if let Some(time) = &schedule.time {
            let valid = time.len() == 5
                && time.as_bytes()[2] == b':'
                && time[..2].parse::<u8>().is_ok_and(|h| h < 24)
                && time[3..].parse::<u8>().is_ok_and(|m| m < 60)
                && time
                    .bytes()
                    .enumerate()
                    .all(|(i, b)| i == 2 || b.is_ascii_digit());
            if !valid {
                return Err(invalid());
            }
        }
        // The incumbent engine defaults a missing weekly day to Monday and
        // accepts the optional field on the shared trigger shape.
        if schedule.weekday.is_some_and(|day| !(1..=7).contains(&day)) {
            return Err(invalid());
        }
        Ok(schedule)
    }
}

/// Exactly U-2's public shape. The engine's routine id remains private to storage.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RoutineProposal {
    pub request_id: String,
    pub title: String,
    pub prompt: String,
    pub schedule: RoutineSchedule,
    pub state: String,
    pub at_ms: i64,
}

impl Missions {
    pub fn propose_routine(
        &self,
        workspace: &str,
        run: Option<&str>,
        title: &str,
        prompt: &str,
        schedule: &Value,
    ) -> MissionsResult<RoutineProposal> {
        let project = self.project_of(workspace)?;
        if title.trim().is_empty()
            || title.chars().count() > 120
            || prompt.trim().is_empty()
            || prompt.chars().count() > 2_000_000
        {
            return Err(MissionsError::invalid(
                "missions_routine_invalid",
                "Give a title of at most 120 characters and the exact nonempty task prompt.",
            ));
        }
        let schedule = RoutineSchedule::parse(schedule)?;
        let routines = self.ports.list_routines(&project)?;
        if routines.iter().filter(|r| r["enabled"] == true).count() >= 10 {
            return Err(MissionsError::conflict(
                "missions_routine_limit",
                "This project already has 10 active scheduled tasks.",
            ));
        }
        let run = run.or(project.coordinator_run_id.as_deref()).unwrap_or("");
        let identity = serde_json::to_vec(&(workspace, run, title.trim(), prompt, &schedule))
            .map_err(json_error)?;
        let hash: String = Sha256::digest(identity)
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        let proposal = RoutineProposal {
            request_id: format!("mrp_{}", &hash[..32]),
            title: title.trim().into(),
            prompt: prompt.into(),
            schedule,
            state: "open".into(),
            at_ms: self.ports.now_ms(),
        };
        let saved = self.store.insert_routine_proposal(workspace, &proposal)?;
        self.ports.changed(&project);
        self.ports.owner_cards_changed(workspace);
        Ok(saved)
    }

    pub fn routine_proposals(&self, workspace: &str) -> MissionsResult<Vec<RoutineProposal>> {
        self.project_of(workspace)?;
        self.store.routine_proposals(workspace)
    }

    /// The Overview's routine cards. A proposal row that cannot be read is
    /// left out (and logged); the others keep their cards, and a store that
    /// cannot be read shows none instead of failing the whole Overview.
    pub fn routine_proposals_view(&self, workspace: &str) -> Vec<RoutineProposal> {
        let read = self.project_of(workspace).and_then(|_| self.store.readable_routine_proposals(workspace));
        match read {
            Ok((proposals, 0)) => proposals,
            Ok((proposals, skipped)) => {
                eprintln!("missions routine proposals unreadable: {skipped} row(s) left out");
                proposals
            }
            Err(error) => {
                eprintln!("missions routine proposals unreadable: {}", error.code);
                Vec::new()
            }
        }
    }

    pub fn list_routines(&self, workspace: &str) -> MissionsResult<Vec<Value>> {
        self.ports.list_routines(&self.project_of(workspace)?)
    }

    pub fn answer_routine_proposal(
        &self,
        workspace: &str,
        request: &str,
        yes: bool,
    ) -> MissionsResult<Value> {
        let project = self.project_of(workspace)?;
        // The final owner decision commits BEFORE calling the automation engine.
        let proposal = self
            .store
            .decide_routine_proposal(workspace, request, yes)?;
        self.ports.changed(&project);
        self.ports.owner_cards_changed(workspace);
        if yes {
            self.materialize_routine(workspace, &proposal)?;
        }
        Ok(json!({"requestId":proposal.request_id,"state":proposal.state}))
    }

    fn materialize_routine(
        &self,
        workspace: &str,
        proposal: &RoutineProposal,
    ) -> MissionsResult<()> {
        let project = self.project_of(workspace)?;
        let routine = self.ports.create_routine(&project, proposal)?;
        let id = routine["id"]
            .as_str()
            .filter(|id| !id.is_empty())
            .ok_or_else(|| {
                MissionsError::conflict(
                    "missions_routine_unavailable",
                    "The automation engine did not return the created task's identity.",
                )
            })?;
        self.store
            .routine_materialized(workspace, &proposal.request_id, id)?;
        self.ports.changed(&project);
        Ok(())
    }

    /// Retries only approved creation, with the SAME host key; never proposes again.
    pub fn reconcile_routines(&self, workspace: &str) -> MissionsResult<()> {
        for proposal in self.store.pending_routine_creations(workspace)? {
            self.materialize_routine(workspace, &proposal)?;
        }
        Ok(())
    }
}

pub(crate) fn answer_message(proposal: &RoutineProposal) -> String {
    format!(
        "Scheduled-task proposal {} was {} by the owner.",
        proposal.request_id, proposal.state
    )
}

pub(crate) const RECIPIENT: &str = COORDINATOR;

pub(crate) fn json_error(error: serde_json::Error) -> MissionsError {
    MissionsError::new(500, "missions_routine_data_invalid", error.to_string())
}
