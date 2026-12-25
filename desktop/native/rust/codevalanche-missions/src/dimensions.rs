//! n10 A1 (K2, K3): the three dimensions of an agent and its phase,
//! computed in this one place from the stored state, the turn ledger, the
//! checks and the delivery. Nothing here is stored; the eight stored states
//! (`AgentState`, K1.7) do not change. The tools, the cards and the check
//! (`verify.rs`, K2.1) all read [`derive`].

use serde::Serialize;
use serde_json::Value;

use crate::engine::Missions;
use crate::error::MissionsResult;
use crate::model::{Agent, AgentState};
use crate::turns::{CheckRecord, TurnEnd, TurnRecord};

/// The facts the projection reads. No new state: each field is read from
/// the store, the ledger or the runtime.
#[derive(Debug, Clone, PartialEq)]
pub struct DimensionInput {
    pub state: AgentState,
    pub waiting_reason: Option<String>,
    /// The start-up reconciliation of open turns is over.
    pub reconciliation_done: bool,
    /// A turn without an end whose run the runtime no longer knows.
    pub has_unknown_open_turn: bool,
    /// The end of the agent's last turn (`None`: open or no turn).
    pub last_end: Option<TurnEnd>,
    /// K3.1: tasks the runtime reports for the session after the turn;
    /// `None`: this harness cannot say (K3.3), never an invented zero.
    pub active_tasks: Option<u64>,
    /// The CLI process is alive. Never "background" by itself (K3.2).
    pub actor_alive: bool,
    /// K3.4: the agent's report declared background work.
    pub background_declared: bool,
    pub verification: String,
    pub delivery: String,
    /// 1.1.73.6 (retest 23 Nov): the agent's current run is running now. A
    /// turn the owner starts in the agent's own window keeps the agent Idle
    /// (`direct_turn`); it still works, never "ended".
    pub run_active: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentDimensions {
    pub execution: String,
    pub verification: String,
    pub delivery: String,
    pub phase: String,
    /// The reason of a `waiting` delivery, if any.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub delivery_reason: Option<String>,
    pub background_observable: bool,
    pub background_declared: bool,
}

/// K2 execution, without the `unknown` rule (the phase is computed from it).
fn known_execution(input: &DimensionInput) -> &'static str {
    match input.state {
        AgentState::Queued => return "queued",
        AgentState::Starting => return "starting",
        AgentState::Waiting if input.waiting_reason.as_deref() == Some("quota") => return "waiting_quota",
        AgentState::Waiting if input.waiting_reason.as_deref() == Some(crate::model::PAUSED_WITH_PROJECT) => return "queued",
        AgentState::Waiting => return "needs_owner",
        AgentState::Working => return "working",
        AgentState::Idle | AgentState::Done if input.run_active => return "working",
        _ => {}
    }
    if input.state == AgentState::Failed || matches!(input.last_end, Some(TurnEnd::Failed | TurnEnd::Interrupted)) {
        return "failed";
    }
    if input.state == AgentState::Cancelled || input.last_end == Some(TurnEnd::Stopped) {
        return "stopped";
    }
    if input.active_tasks.is_some_and(|n| n > 0) {
        return "background";
    }
    "ended"
}

/// K2 phase from an execution value and the verification.
fn phase_of(execution: &str, verification: &str) -> &'static str {
    match execution {
        "queued" => "queued",
        "starting" => "starting",
        "needs_owner" => "needs_owner",
        "working" | "waiting_quota" => "working",
        "failed" => "failed",
        "stopped" => "stopped",
        "background" => "background",
        _ if verification == "failed" => "rejected",
        _ if verification == "passed" => "verified",
        _ => "reported",
    }
}

/// The one projection (K2): first matching rule wins. While the execution
/// is `unknown` the phase stays what the other facts say (integrator's
/// provisional answer; no phase is added).
pub fn derive(input: &DimensionInput) -> AgentDimensions {
    let known = known_execution(input);
    let unknown = !input.reconciliation_done || input.has_unknown_open_turn;
    AgentDimensions {
        execution: if unknown { "unknown" } else { known }.to_owned(),
        verification: input.verification.clone(),
        delivery: input.delivery.clone(),
        phase: phase_of(known, &input.verification).to_owned(),
        delivery_reason: None,
        background_observable: input.active_tasks.is_some(),
        background_declared: input.background_declared,
    }
}

const CHECKED_REPORT: &str = "SELECT report_json FROM missions_turns
    WHERE workspace_id = ?1 AND agent_id = ?2 AND turn_no = ?3 AND run_id = ?4 AND requirement_rev = ?5";

/// A missing row is a broken binding. A matching row with no report is legitimate.
pub(crate) fn checked_report_problem(
    conn: &rusqlite::Connection, key: impl rusqlite::Params, evidence: &Value,
) -> rusqlite::Result<Option<&'static str>> {
    use rusqlite::OptionalExtension;
    let row = conn.prepare_cached(CHECKED_REPORT)?.query_row(key, |r| r.get::<_, Option<String>>(0)).optional()?;
    Ok(match row {
        None => Some("changes_unconfirmed"),
        Some(None) => None,
        Some(Some(text)) => {
            let report = serde_json::from_str(&text).ok();
            crate::mission_result::incomplete(report.as_ref(), evidence)
        }
    })
}

/// Recheck only the pass used by K2, against its own turn, never today's requirement.
pub(crate) fn review_latest_claims(
    conn: &rusqlite::Connection, workspace: &str, mut checks: Vec<CheckRecord>,
) -> rusqlite::Result<Vec<CheckRecord>> {
    if let Some(last) = checks.last_mut().filter(|c| c.outcome == "passed" && c.stale_at_ms.is_none()) {
        if let Some(ev) = &last.evidence {
            let turn = last.turn_no.and_then(|n| i64::try_from(n).ok());
            let revision = last.requirement_rev.and_then(|n| i64::try_from(n).ok());
            let key = rusqlite::params![workspace, last.agent_id, turn, last.run_id, revision];
            last.unconfirmed_changes = checked_report_problem(conn, key, ev)?.is_some();
        }
    }
    Ok(checks)
}

/// K2 verification from the agent's checks: the newest one, `stale` once the
/// agent's files changed after a pass, `unverified` without any.
/// n10-NATIV (Maintainer, 15 Nov 2026): a `passed_legacy` row, stored by an
/// earlier build of this version at the update, is the pass it was.
pub fn verification_of(checks: &[CheckRecord], requirement_rev: u64) -> String {
    check_state(checks, requirement_rev).0
}

/// F10: what the newest check says of the version there is now. A check that
/// failed, or could not be made, spoke of its own turn: once a later turn
/// ended, only an outstanding decision on the rejected work carries over.
pub(crate) fn current_check(checks: &[CheckRecord], requirement_rev: u64, last_ended: Option<u64>, summary: Option<&Value>) -> (String, Option<String>) {
    let (verification, reason) = check_state(checks, requirement_rev);
    let of_earlier = checks.last().and_then(|c| c.turn_no).zip(last_ended).is_some_and(|(checked, ended)| ended > checked);
    let pending = summary.is_some_and(|c| c["correctionsEnded"].is_string());
    if of_earlier && !pending && matches!(verification.as_str(), "failed" | "unable") {
        return ("unverified".into(), None);
    }
    (verification, reason)
}

/// n10 D1 (K6.9): the verification and, for `stale`, why. A pass whose
/// evidence is a list of file fingerprints (no own checkout, K5.12) goes
/// stale as soon as one of those files changes, read now (`file_changed`).
pub fn check_state(checks: &[CheckRecord], requirement_rev: u64) -> (String, Option<String>) {
    let Some(last) = checks.last() else { return ("unverified".into(), None) };
    let passing = matches!(last.outcome.as_str(), "passed" | "passed_legacy");
    // n10-NATIV B1-A1-revert: a newer requirement (a message) leaves a pass
    // standing; only changed files make it stale (`stale_at_ms`, D1's
    // `file_changed`).
    let _ = requirement_rev;
    if passing && last.stale_at_ms.is_some() {
        return ("stale".into(), Some(last.stale_reason.clone().unwrap_or_else(|| "new_turn".into())));
    }
    if passing && last.evidence.as_ref().is_some_and(crate::verify::files_changed) {
        return ("stale".into(), Some("file_changed".into()));
    }
    if last.unconfirmed_changes {
        return ("unable".into(), None);
    }
    if passing { ("passed".into(), None) } else { (last.outcome.clone(), None) }
}

/// What a person and the Coordinator are told of a pass (`told`): it says
/// nothing about other content put in the agent's own copy since. Delivered
/// work is in the project, whatever its copy holds later.
pub(crate) fn told_now(told: (String, Option<String>), checks: &[CheckRecord], merge: Option<&Value>) -> (String, Option<String>) {
    let merge = merge.unwrap_or(&Value::Null);
    let changed = || checks.last().and_then(|c| c.evidence.as_ref()).is_some_and(|evidence| crate::verify::own_checkout_changed(evidence,
        &[&merge["held"], &merge["candidate"]["heldExcluded"], &evidence["claimContext"]["held"], &evidence["claimContext"]["excluded"]]));
    if told.0 == "passed" && delivery_of(Some(merge)).0 != "delivered" && changed() {
        return ("stale".into(), Some("file_changed".into()));
    }
    told
}

/// K2 delivery from the merge record `merge.rs` keeps (`agent_merges`).
/// Returns the value and, for `waiting`, its reason.
pub fn delivery_of(merge: Option<&Value>) -> (String, Option<String>) {
    let Some(merge) = merge.filter(|m| m.is_object()) else { return ("none".into(), None) };
    let reason = merge["reason"].as_str().map(str::to_owned);
    let value = match merge["state"].as_str().unwrap_or("") {
        "" | "none" => "none",
        "ready" => "ready",
        "held" => "held",
        "waiting" => return ("waiting".into(), reason),
        // A conflict waits on the owner's or the coordinator's resolution.
        "conflict" | "owner" | "resolving" => return ("waiting".into(), Some("conflict".into())),
        "awaiting_approval" => "awaiting_approval",
        "part" => return ("waiting".into(), Some("team".into())),
        "merged" | "delivered" | "included" => "delivered",
        "failed" | "team_failed" => "failed",
        "undone" => "undone",
        "declined" => "declined",
        _ => "unknown",
    };
    (value.into(), None)
}

impl Missions {
    /// The facts of one agent, read now.
    pub(crate) fn dimension_input(&self, agent: &Agent) -> MissionsResult<(DimensionInput, Option<String>)> {
        let turns = self.store.agent_turns(&agent.workspace_id, &agent.agent_id)?;
        let checks = self.store.agent_checks(&agent.workspace_id, &agent.agent_id)?;
        let project = self.project_of(&agent.workspace_id)?;
        let merge = project.settings.agent_merges.get(&agent.agent_id);
        let (delivery, reason) = delivery_of(merge);
        let last: Option<&TurnRecord> = turns.last();
        let has_unknown_open_turn = turns
            .iter()
            .filter(|t| t.ended_at_ms.is_none())
            .any(|t| agent.run_id.as_deref() != Some(t.run_id.as_str()) && self.ports.observe(&t.run_id).is_none());
        let input = DimensionInput {
            state: agent.state,
            waiting_reason: agent.waiting_reason.clone(),
            reconciliation_done: true,
            has_unknown_open_turn,
            last_end: last.and_then(|t| t.end),
            active_tasks: self.ports.active_tasks(&agent.conversation_id),
            actor_alive: false,
            background_declared: last.is_some_and(|t| t.facts["background_declared"] == true),
            verification: told_now(current_check(&checks, agent.requirement_rev, turns.iter().rev().find(|t| t.ended_at_ms.is_some()).map(|t| t.turn_no),
                project.settings.agent_checks.get(&agent.agent_id)), &checks, merge).0,
            delivery,
            // Asked of the runtime's memory only, for an agent the store calls
            // idle or done (never a replay of its run: 1.1.73.7).
            run_active: matches!(agent.state, AgentState::Idle | AgentState::Done)
                && agent.run_id.as_deref().is_some_and(|run| !run.is_empty() && self.ports.run_executing(run)),
        };
        Ok((input, reason))
    }

    /// The four K2 values of an agent.
    pub fn agent_dimensions(&self, workspace_id: &str, reference: &str) -> MissionsResult<AgentDimensions> {
        let agent = self.resolve(workspace_id, reference)?;
        self.dimensions_of(&agent)
    }

    /// Whether the agent's work may be delivered on its check: the JSON
    /// summary says `passed` AND the newest check row is a `passed` of this
    /// build that no later revision made stale. A pass from before the update
    /// delivers too (n10-NATIV: it replaces K6.10 and A1-23).
    pub(crate) fn passed_now(&self, project: &crate::model::Project, agent_id: &str) -> bool {
        let summary = project.settings.agent_checks.get(agent_id).is_some_and(|c| c["outcome"] == "passed");
        let Ok(checks) = self.store.agent_checks(&project.workspace_id, agent_id) else { return false };
        let rev = self.store.requirement_rev(&project.workspace_id, agent_id).unwrap_or(1);
        summary && verification_of(&checks, rev) == "passed"
    }

    pub(crate) fn dimensions_of(&self, agent: &Agent) -> MissionsResult<AgentDimensions> {
        let (input, reason) = self.dimension_input(agent)?;
        let mut dimensions = derive(&input);
        if dimensions.delivery == "waiting" {
            dimensions.delivery_reason = reason;
        }
        Ok(dimensions)
    }
}
