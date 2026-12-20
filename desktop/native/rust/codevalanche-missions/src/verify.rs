//! `missions_verify_agent` (SPEC-SINCRONIZARE "round 2", owner, 11 Nov 2026):
//! the coordinator checks an agent's finished work and says how it went.
//! Passed: the agent counts as verified. Failed: it goes back to work with
//! what failed, as round N+1. Unable: the coordinator could not check it; the
//! owner then decides in the agent's window ("Accept as it is").
//!
//! n10 D1 (K6): "passed" stands on evidence the app itself ran or attached,
//! on the exact content that reaches the owner (MANDAT-FINAL D1):
//! - `command`: an approved check command the app runs (`check_runner`);
//!   passes only with exit code 0;
//! - `recompute`: the same, and its output must equal the `result` of the
//!   agent's own report (never a value the caller gives, K6.5);
//! - `cross`: a second model's result (D2);
//! - `read`: the coordinator's note, with the files' fingerprints attached.
//!
//! Under Maintainer's rules of 15 Nov 2026 a passed check merges by itself,
//! whatever its kind (T1), and the check command needs the owner's yes only
//! when the Coordinator is not on full (native rule). The command runs outside
//! the engine's lock, one check command at a time (never pausing an agent's
//! start, B2-limita); its result
//! counts only if the turn and the candidate are still the ones it ran on
//! (K6.3 step 5), otherwise it is stale. A message to the agent voids
//! nothing by itself (n10-NATIV B1-A1-revert, Maintainer, 15 Nov 2026).

use serde_json::{json, Map, Value};

mod check;
mod comparison;
mod file_evidence;
mod test_changes;

use check::{protected_path, runs_command};
pub use check::{parse_check, CheckArg, KINDS};
pub use comparison::{compare_results, Compare, CompareRefusal};
pub use file_evidence::*;

use crate::engine::{Delivery, Missions, NOTE_MAX};
use crate::error::{MissionsError, MissionsResult};
use crate::model::{Agent, AgentState, Project};

pub const OUTCOMES: [&str; 3] = ["passed", "failed", "unable"];
/// K5.4 b: a candidate made again on a target that moved on is checked again
/// by itself at most this many times (command and recompute only).
pub const RERUNS_MAX: u64 = 2;
/// D1.8: an ended, unverified agent is recalled to the Coordinator after this.
pub const UNVERIFIED_REMINDER_MS: i64 = 10 * 60_000;
/// 1.1.73.4 (Maintainer's probe, 22 Nov 2026, 18:01:31): a reminder 14 s after the
/// Coordinator answered the owner woke it only to say "nothing changed". No
/// reminder while its last turn ended less than this ago; it comes after.
pub const REMINDER_QUIET_AFTER_TURN_MS: i64 = 2 * 60_000;
/// The inbox kind of a check note to the Coordinator: `check:<agent id>`.
pub const CHECK_KIND_PREFIX: &str = "check:";

fn invalid(message: impl Into<String>) -> MissionsError {
    MissionsError::invalid("missions_tool_invalid", message)
}

/// K2.1: `passed` only for a turn whose execution ended. Stopped, failed,
/// still working or in background never becomes verified; the coordinator
/// may still read and use a partial result, labelled unverified.
pub fn guard_execution(execution: &str) -> MissionsResult<()> {
    if execution == "ended" {
        return Ok(());
    }
    Err(MissionsError::invalid(
        "verification_turn_not_ended",
        format!("Its last turn did not end normally (it is {execution}): its result is partial and unverified, and cannot be marked passed."),
    ))
}

/// The words the agent gets when its work is sent back.
pub fn round_message(round: u64, note: &str) -> String {
    format!("Round {round}: the coordinator checked your work and it is not done yet. What failed: {note}\nFix it, check it again yourself, then answer with what you changed.")
}

// ------------------------------------------------------------- evidence helpers

fn candidate_files(candidate: &Value) -> Vec<String> {
    candidate["files"].as_array().into_iter().flatten()
        .filter_map(|path| path.as_str().map(str::to_owned)).collect()
}

fn candidate_changed(worktree: &str, candidate: &Value) -> bool {
    let held: Vec<String> = candidate["heldExcluded"].as_array().into_iter().flatten().filter_map(|v| v.as_str().map(str::to_owned)).collect();
    !crate::merge::checkout_at(worktree, candidate["commit"].as_str().unwrap_or_default(), &held)
}

/// K6.13: what the evidence says, never "correct" or "met".
fn evidence_text(kind: &str, exit_code: Option<i32>) -> (String, &'static str) {
    match kind {
        "command" => (format!("the command exited with {}", exit_code.map_or("no code".into(), |c| c.to_string())), "missions.evidence.commandExitZero"),
        "recompute" => ("recompute: the approved command gave the same value as the agent's report".into(), "missions.evidence.recomputeSame"),
        "cross" => ("agreement between two models".into(), "missions.evidence.crossAgreement"),
        _ => ("evaluation by reading".into(), "missions.evidence.read"),
    }
}

/// Whether the newest check of the agent has evidence that does not stand
/// for `candidate` (n10 D1: then it is checked again before delivery).
impl Missions {
    /// Before automatic delivery, bind the latest check to the last finished
    /// turn. A candidate can be byte-identical across two workers or retries.
    fn checked_turn(&self, workspace_id: &str, agent_id: &str, row: &crate::turns::CheckRecord) -> MissionsResult<bool> {
        Ok(self.store.agent_turns(workspace_id, agent_id)?.last()
            .is_some_and(|turn| crate::mission_result::bound_pass(row, turn)))
    }

    pub(crate) fn evidence_is_for_other(&self, workspace_id: &str, agent_id: &str, candidate: &Value) -> MissionsResult<bool> {
        let rows = self.store.agent_checks(workspace_id, agent_id)?;
        let Some(last) = rows.last() else { return Ok(true) };
        Ok(last.stale_at_ms.is_some() || !self.checked_turn(workspace_id, agent_id, last)?
            || !last.evidence.as_ref().is_some_and(|e| evidence_covers(e, candidate)))
    }
}

/// Whether the Coordinator works on full here (native rule, 15 Nov 2026):
/// a project with an authorized folder, or on Autonomous. Then a check
/// command is the Coordinator's own command and runs without a card.
pub fn coordinator_full(project: &Project) -> bool {
    project.settings.local_access || project.autonomy_mode() == Some("autonomous")
}

/// What one verification run works on.
#[derive(Debug, Clone)]
struct Ctx {
    agent: Agent,
    turn_no: Option<u64>,
    run_id: Option<String>,
    rev: u64,
    covers: String,
    note: String,
    tests: Option<u64>,
    check: CheckArg,
    /// The approved entry of `checks` used (command, recompute).
    entry: Option<Value>,
    round: u64,
    /// The agent's newest turn when the check started (a later one makes
    /// the result stale; one already there when it started does not).
    seen_turn: Option<u64>,
    report: Option<Value>,
    failed_agent_test: bool,
    observed_work: Option<Value>,
}

/// What the evidence ran on.
#[derive(Debug, Clone, Default)]
struct Target {
    cwd: Option<String>,
    candidate: Option<Value>,
    pending_held: Vec<String>,
    files: Vec<Value>,
    folder: Option<String>,
}

/// The outcome of one evidence run.
#[derive(Debug, Clone)]
struct Ran {
    outcome: &'static str,
    reason: Option<&'static str>,
    evidence: Value,
}

impl Missions {
    /// The check of the agent's last ended turn, for the app's own callers
    /// (the tool always goes through [`Self::verify_agent_with`]): a `passed`
    /// here is the kind `read`, and the note says what was read (n10 D1).
    pub fn verify_agent(&self, workspace_id: &str, reference: &str, outcome: &str, note: Option<&str>, tests: Option<u64>) -> MissionsResult<(Agent, Value)> {
        let read = (outcome == "passed").then(|| json!({"kind": "read"}));
        self.verify_agent_with(workspace_id, reference, None, outcome, note, tests, note, read.as_ref())
    }

    /// n10 A1 (K4.4): the check of one turn, by its number.
    pub fn verify_agent_turn(&self, workspace_id: &str, reference: &str, turn: u64, outcome: &str, note: Option<&str>, tests: Option<u64>) -> MissionsResult<(Agent, Value)> {
        let read = (outcome == "passed").then(|| json!({"kind": "read"}));
        self.verify_agent_with(workspace_id, reference, Some(turn), outcome, note, tests, note, read.as_ref())
    }

    /// n10 D1: `result` of the agent's last ended turn's report (D1.1).
    pub fn reported_result(&self, workspace_id: &str, agent_id: &str) -> MissionsResult<Option<String>> {
        let turns = self.store.agent_turns(workspace_id, agent_id)?;
        let last = turns.iter().rev().find(|t| t.ended_at_ms.is_some());
        Ok(last.and_then(|t| t.report.as_ref()).and_then(|r| r["result"].as_str().map(str::to_owned)))
    }

    /// The whole tool: `covers` and `check` as the coordinator gave them.
    #[allow(clippy::too_many_arguments)]
    pub fn verify_agent_with(
        &self,
        workspace_id: &str,
        reference: &str,
        turn: Option<u64>,
        outcome: &str,
        note: Option<&str>,
        tests: Option<u64>,
        covers: Option<&str>,
        check: Option<&Value>,
    ) -> MissionsResult<(Agent, Value)> {
        if !OUTCOMES.contains(&outcome) {
            return Err(invalid("outcome is passed, failed or unable."));
        }
        // n10 D2.4: a verifier is compared, never checked.
        self.refuse_verifier(workspace_id, reference)?;
        let note = note.map(str::trim).filter(|n| !n.is_empty());
        // Evidence (Maintainer, 14 Nov 2026): "passed" merges the agent's code by
        // itself, so it never stands on the word alone. The note says what was
        // checked and is kept in the check the owner sees.
        if outcome == "passed" && note.is_none() {
            return Err(invalid("Say what you checked (note): the tests you ran and their result, or the changes you read. Nothing is marked passed or merged without it."));
        }
        if outcome != "passed" && note.is_none() {
            return Err(invalid("Say in one sentence what failed, or why you could not check it (note)."));
        }
        if note.is_some_and(|n| n.chars().count() > NOTE_MAX) {
            return Err(invalid(format!("The note must have at most {NOTE_MAX} characters.")));
        }
        // n10 D1 (K6.1): passed needs covers and the kind of evidence.
        let parsed = match (outcome, check) {
            ("passed", None) => {
                return Err(MissionsError::invalid(
                    "check_missing",
                    "passed needs check (its kind: command, recompute, cross or read) and covers. What the agent says it ran is not evidence: the app runs the check or attaches the files.",
                ))
            }
            (_, Some(check)) => Some(parse_check(check)?),
            _ => None,
        };
        let covers = covers.map(str::trim).filter(|c| !c.is_empty());
        if outcome == "passed" && covers.is_none() {
            return Err(MissionsError::invalid("covers_missing", "passed needs covers: one sentence saying which requirement this check demonstrates."));
        }
        if covers.is_some_and(|c| c.chars().count() > NOTE_MAX) {
            return Err(invalid(format!("covers must have at most {NOTE_MAX} characters.")));
        }
        let guard = self.serial();
        let agent = self.resolve(workspace_id, reference)?;
        // SOL-G P14: the Coordinator's own count never overrides the agent's report.
        if outcome == "passed" {
            self.refuse_claimed_count(workspace_id, &agent, tests)?;
        }
        // n10 A1: the turn checked is the one asked for, or the last ended one.
        let turns = self.store.agent_turns(workspace_id, &agent.agent_id)?;
        let checked = match turn {
            Some(n) => Some(turns.iter().find(|t| t.turn_no == n).cloned().ok_or_else(|| invalid(format!("\"{}\" has no turn {n}.", agent.title)))?),
            None => turns.iter().rev().find(|t| t.ended_at_ms.is_some()).cloned(),
        };
        // K4.4: a turn started on an older requirement never passes.
        if outcome == "passed" && checked.as_ref().is_some_and(|t| t.requirement_rev != agent.requirement_rev) {
            return Err(MissionsError::invalid(
                "requirement_changed",
                format!("\"{}\" got a new message after this turn started: its result answers an older request and cannot be marked passed. Check the turn that answers the latest one.", agent.title),
            ));
        }
        // n10-G2b.7: another agent changed the same file in the same time; this
        // turn passes no more. The agent's next turn can.
        if outcome == "passed" {
            if let Some(files) = checked.as_ref().and_then(|t| t.facts["write_conflict"].as_array()).filter(|f| !f.is_empty()) {
                let files: Vec<&str> = files.iter().filter_map(Value::as_str).collect();
                return Err(MissionsError::invalid(
                    "write_conflict",
                    format!("write_conflict: \"{}\" and another agent both changed {} in the same time, so this turn cannot be marked passed. Send it another turn to check the file, then check that turn.", agent.title, files.join(", ")),
                ));
            }
        }
        if agent.state == AgentState::Failed {
            return Err(invalid(format!(
                "\"{}\" failed: its run ended with an error, so it cannot be checked or merged. Reopen it with missions_reopen_agent and check it when it answers.",
                agent.title
            )));
        }
        if !matches!(agent.state, AgentState::Idle | AgentState::Done) {
            return Err(invalid(format!(
                "\"{}\" has not finished (it is {}). Check it when it has answered.",
                agent.title,
                agent.state.as_str()
            )));
        }
        if agent.run_id.as_deref().and_then(|run| self.ports.observe(run))
            .is_some_and(|run| matches!(run.phase, crate::engine::Phase::Running | crate::engine::Phase::Waiting | crate::engine::Phase::QuotaPaused)) {
            return Err(invalid(format!("\"{}\" has a native turn still working or waiting. Check it when it has answered.", agent.title)));
        }
        if let Some(run) = agent.run_id.as_deref() {
            if self.store.steer_unconfirmed(workspace_id, &agent.agent_id, run)? {
                return Err(invalid(format!("\"{}\" has an input whose delivery is not confirmed yet. Check it after delivery is resolved.", agent.title)));
            }
        }
        // K2.1: the same projection the tools and cards read.
        if outcome == "passed" {
            guard_execution(&self.dimensions_of(&agent)?.execution)?;
            // R34-01: the turn checked must itself have ended normally; another
            // turn that finished later never makes a stopped or failed one pass.
            if let Some(turn) = checked.as_ref().filter(|t| t.end != Some(crate::turns::TurnEnd::Finished)) {
                guard_execution(turn.end.map_or("running", |end| end.as_str()))?;
            }
            if checked.as_ref().map(|t| t.turn_no) != turns.last().map(|t| t.turn_no) {
                return Err(MissionsError::invalid("verification_turn_outdated",
                    "This attempt has been superseded. Check the latest finished attempt."));
            }
        }
        let project = self.project_of(workspace_id)?;
        let previous = project.settings.agent_checks.get(&agent.agent_id).cloned();
        let round = previous.as_ref().and_then(|c| c["round"].as_u64()).unwrap_or(1) + u64::from(outcome == "failed");
        if let (Some(check), "passed") = (parsed, outcome) {
            // The command's approval first: a new command text is asked for
            // even when an earlier pass of this turn still counts (D1.4).
            let entry = if runs_command(&check.kind) { Some(self.approved_check(&project, &agent, &check)?) } else { None };
            // K6.8: the same turn already passed and still counts.
            let rows = self.store.agent_checks(workspace_id, &agent.agent_id)?;
            let current = crate::dimensions::check_state(&rows, agent.requirement_rev).0 == "passed";
            if current && rows.last().is_some_and(|r| r.turn_no == checked.as_ref().map(|t| t.turn_no)) {
                return Err(MissionsError::invalid(
                    "already_passed",
                    format!("\"{}\" already passed for this turn and this content. A second pass changes nothing.", agent.title),
                ));
            }
            // K6.5, D1.1: recompute compares with the agent's own report.
            if check.kind == "recompute" && self.reported_result(workspace_id, &agent.agent_id)?.is_none() {
                return Err(MissionsError::invalid(
                    "result_missing",
                    format!("\"{}\" gave no result in its report (the codevalanche-report block with result): nothing to compare. Ask it for the value, or use another kind of check.", agent.title),
                ));
            }
            let ctx = Ctx {
                agent: agent.clone(),
                turn_no: checked.as_ref().map(|t| t.turn_no),
                run_id: checked.as_ref().map(|t| t.run_id.clone()),
                rev: agent.requirement_rev,
                covers: covers.unwrap_or_default().to_owned(),
                note: note.unwrap_or_default().to_owned(),
                tests,
                check,
                entry,
                round,
                seen_turn: turns.last().map(|t| t.turn_no),
                failed_agent_test: checked.as_ref().is_some_and(crate::mission_result::failed_agent_test),
                observed_work: checked.as_ref().and_then(|t| t.facts.get("observedWork")).cloned(),
                report: checked.and_then(|t| t.report),
            };
            // K6.3 step 3: checking, then the engine's lock is released.
            let (id, kind, now) = (agent.agent_id.clone(), ctx.check.kind.clone(), self.ports.now_ms());
            let project = self.store.update_project(workspace_id, move |p| {
                let mut summary = p.settings.agent_checks.get(&id).cloned().unwrap_or_else(|| json!({}));
                summary["outcome"] = json!("checking");
                summary["kind"] = json!(kind);
                summary["atMs"] = json!(now);
                summary["reruns"] = json!(0);
                p.settings.agent_checks.insert(id, summary);
                Ok(())
            })?;
            self.ports.changed(&project);
            drop(guard);
            return self.check_with_evidence(workspace_id, ctx, previous);
        }
        let mut check = json!({"outcome": outcome, "note": note, "tests": tests, "round": round, "atMs": self.ports.now_ms()});
        // n10-NATIV B1-A1-revert: what was verified, so only a change of the
        // agent's files makes it checked again (not a message).
        if let Some(work) = (outcome == "passed").then(|| self.project_of(workspace_id).ok().and_then(|p| self.files_now(&p, &agent))).flatten() {
            check["work"] = json!(work);
        }
        let (id, stored) = (agent.agent_id.clone(), check.clone());
        let (ws, rev) = (workspace_id.to_owned(), agent.requirement_rev);
        let (turn_no, run) = (checked.as_ref().map(|t| t.turn_no as i64), checked.as_ref().map(|t| t.run_id.clone()));
        let (row_outcome, row_note, at) = (outcome.to_owned(), note.map(str::to_owned), check["atMs"].as_i64());
        // n10 A1: the check's row and the JSON summary in one transaction (K12.5).
        let project = self.store.update_project_with(workspace_id, move |p, conn, now| {
            conn.execute(
                "INSERT INTO missions_checks (workspace_id, agent_id, turn_no, run_id, requirement_rev, outcome, note, tests, round, at_ms, created_at_ms) \
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
                rusqlite::params![ws, id, turn_no, run, rev as i64, row_outcome, row_note, tests.map(|t| t as i64), round as i64, at, now],
            )?;
            p.settings.agent_checks.insert(id, stored);
            Ok(())
        })?;
        drop(guard); // Failed checks can call the serial message path below.
        if outcome == "failed" {
            let (agent, _): (Agent, Delivery) =
                self.message_agent(workspace_id, &agent.agent_id, &round_message(round, note.unwrap_or_default()), false)?;
            return Ok((agent, check));
        }
        self.ports.changed(&project);
        Ok((agent, check))
    }

    /// D1.4, K6.4: the approved entry of `checks` for this call. Not in the
    /// list: on full it is the Coordinator's own command and is added; else
    /// a request waits for the owner (`needs_owner_approval`), nothing runs.
    fn approved_check(&self, project: &Project, agent: &Agent, check: &CheckArg) -> MissionsResult<Value> {
        let checks = &project.settings.checks;
        if let Some(id) = check.check_id.as_deref() {
            return checks.iter().find(|c| c["id"] == id && c["kind"] != "setup").cloned().ok_or_else(|| {
                MissionsError::invalid("check_unknown", format!("This project has no approved check \"{id}\". Give command to propose one."))
            });
        }
        let command = check.command.clone().unwrap_or_default();
        let protected = check.protected_paths.clone().unwrap_or_default();
        let cwd = check.cwd.clone();
        // RV4 N1: an approved setup command (kind setup) is not a check.
        let same = |c: &Value| c["kind"] != "setup" && c["command"] == command.as_str() && c["protectedPaths"] == json!(protected) && c["cwd"] == json!(cwd);
        if let Some(found) = checks.iter().find(|c| same(c)) {
            return Ok(found.clone());
        }
        let now = self.ports.now_ms();
        let timeout = check.timeout_sec.unwrap_or(crate::check_runner::DEFAULT_TIMEOUT_SEC);
        if coordinator_full(project) {
            let id = format!("chk_{}", crate::engine::hex(&format!("{command}\0{protected:?}\0{cwd:?}"), 12));
            let entry = json!({"id": id, "command": command, "cwd": cwd, "timeoutSec": timeout, "protectedPaths": protected, "approvedAt": now, "approvedBy": "mode"});
            let stored = entry.clone();
            self.store.update_project(&project.workspace_id, move |p| {
                if !p.settings.checks.iter().any(|c| c["id"] == stored["id"]) {
                    p.settings.checks.push(stored);
                }
                Ok(())
            })?;
            return Ok(entry);
        }
        let request_id = format!("chkreq_{}", crate::engine::hex(&format!("{command}\0{protected:?}\0{cwd:?}"), 12));
        let request = json!({"id": request_id, "command": command, "cwd": cwd, "timeoutSec": timeout, "proposedProtectedPaths": protected,
            "agentId": agent.agent_id, "atMs": now});
        let stored = request.clone();
        let project = self.store.update_project(&project.workspace_id, move |p| {
            if !p.settings.check_requests.iter().any(|r| r["id"] == stored["id"]) {
                p.settings.check_requests.push(stored);
            }
            Ok(())
        })?;
        self.ports.changed(&project);
        Err(MissionsError::conflict(
            "needs_owner_approval",
            format!("The owner must approve this check command first (exact text: {command:?}). The app asked them on a card; nothing ran. Check again with the same command after their yes, or use another kind of check."),
        ))
    }

    /// G3b-F1 (RV4; Maintainer A1: on "ask", one card per command): whether the
    /// project's setup command may run in a new copy. On full it may. On ask
    /// it may once the owner said yes to that exact text (D1's own approved
    /// commands); until then the request waits on D1's card, filed once per
    /// command however many agents start, and nothing is refused.
    pub fn setup_command_approved(&self, workspace_id: &str, command: &str) -> MissionsResult<bool> {
        let project = self.project_of(workspace_id)?;
        if coordinator_full(&project) || project.settings.checks.iter().any(|c| c["command"] == command) {
            return Ok(true);
        }
        let id = format!("chkreq_{}", crate::engine::hex(&format!("setup\0{command}"), 12));
        let request = json!({"id": id, "kind": "setup", "command": command, "cwd": null, "timeoutSec": crate::check_runner::DEFAULT_TIMEOUT_SEC,
            "proposedProtectedPaths": [], "agentId": null, "atMs": self.ports.now_ms()});
        if project.settings.check_requests.iter().any(|r| r["id"] == request["id"]) {
            return Ok(false);
        }
        let project = self.store.update_project(workspace_id, move |p| {
            if !p.settings.check_requests.iter().any(|r| r["id"] == request["id"]) {
                p.settings.check_requests.push(request.clone());
            }
            Ok(())
        })?;
        self.ports.changed(&project);
        Ok(false)
    }

    /// The owner's answer to a check command request, or the removal of an
    /// approved one (`check_approve {requestId, protectedPaths}`,
    /// `check_decline {requestId}`, `remove_check {checkId}`).
    pub fn check_action(&self, workspace_id: &str, action: &str, args: &Value) -> MissionsResult<Project> {
        let field = |key: &str| args[key].as_str().map(str::to_owned).ok_or_else(|| invalid(format!("Give {key}.")));
        let now = self.ports.now_ms();
        let project = match action {
            "check_approve" => {
                let request = field("requestId")?;
                let paths = match args.get("protectedPaths") {
                    None | Some(Value::Null) => None,
                    Some(Value::Array(items)) => Some(items.iter().map(|i| i.as_str().and_then(protected_path).ok_or_else(|| invalid("protectedPaths are repository paths."))).collect::<MissionsResult<Vec<String>>>()?),
                    Some(_) => return Err(invalid("protectedPaths must be a list.")),
                };
                self.store.update_project(workspace_id, move |p| {
                    let Some(at) = p.settings.check_requests.iter().position(|r| r["id"] == request.as_str()) else {
                        return Err(MissionsError::conflict("check_request_gone", "This check request was already answered."));
                    };
                    let r = p.settings.check_requests.remove(at);
                    let protected = paths.clone().unwrap_or_else(|| r["proposedProtectedPaths"].as_array().into_iter().flatten().filter_map(|v| v.as_str().map(str::to_owned)).collect());
                    let mut id = format!("chk_{}", crate::engine::hex(&format!("{}\0{:?}\0{:?}", r["command"].as_str().unwrap_or_default(), protected, r["cwd"].as_str()), 12));
                    // RV4 N1: a setup entry never shares an id with the same text as a check.
                    if let Some(kind) = r["kind"].as_str() {
                        id = format!("chk_{}", crate::engine::hex(&format!("{kind}\0{id}"), 12));
                    }
                    if !p.settings.checks.iter().any(|c| c["id"] == id.as_str()) {
                        let mut entry = json!({"id": id, "command": r["command"], "cwd": r["cwd"], "timeoutSec": r["timeoutSec"],
                            "protectedPaths": protected, "approvedAt": now, "approvedBy": "owner"});
                        // RV4 N1: an approved setup command stays one (G3b-F1).
                        if let Some(kind) = r["kind"].as_str() {
                            entry["kind"] = json!(kind);
                        }
                        p.settings.checks.push(entry);
                    }
                    Ok(())
                })?
            }
            "check_decline" => {
                let request = field("requestId")?;
                self.store.update_project(workspace_id, move |p| {
                    p.settings.check_requests.retain(|r| r["id"] != request.as_str());
                    Ok(())
                })?
            }
            "remove_check" => {
                let id = field("checkId")?;
                self.store.update_project(workspace_id, move |p| {
                    p.settings.checks.retain(|c| c["id"] != id.as_str());
                    Ok(())
                })?
            }
            _ => return Err(MissionsError::invalid("projects_command_invalid", "Unknown check action.")),
        };
        self.ports.changed(&project);
        Ok(project)
    }

    /// What the evidence of `agent` runs on now: its own checkout's
    /// candidate (made first, K6.3 step 2), or the project folder and the
    /// fingerprints of the files its turn wrote (K5.12).
    fn check_target(&self, project: &Project, ctx: &Ctx, previous_merge: Option<Value>) -> MissionsResult<Target> {
        let agent = &ctx.agent;
        let folder = self.ports.project_folder(project);
        if let (Some(worktree), true) = (agent.worktree_path.clone(), project.settings.local_access) {
            if std::path::Path::new(&worktree).is_dir() {
                // The owner's undo or "do not merge" stands (K5.14): nothing is prepared.
                let owner_said = previous_merge.as_ref().is_some_and(|p| matches!(p["state"].as_str(), Some("undone" | "declined" | "owner")));
                let stored = if owner_said { None } else { self.prepare_for_check(project, agent)? };
                let candidate = stored.as_ref().filter(|s| s["state"] == "ready" || s["state"] == "part").map(|s| s["candidate"].clone());
                let (files, pending_held) = if let Some(c) = &candidate {
                    (candidate_files(c), vec![])
                } else {
                    // Pending owner choice. Record only exclusions actually changed in this checkout.
                    let held: std::collections::HashSet<_> = stored.as_ref()
                        .filter(|s| s["state"] == "held" && s["reason"] == "files")
                        .and_then(|s| s["held"].as_array()).into_iter().flatten()
                        .filter_map(|row| row["path"].as_str()).collect();
                    let (eligible, excluded): (Vec<_>, Vec<_>) = crate::merge::changed_in_checkout(&worktree)
                        .into_iter().partition(|path| !held.contains(path.as_str()));
                    // Never turn an entirely unreadable set into an empty success.
                    if eligible.is_empty() { (excluded, vec![]) } else { (eligible, excluded) }
                };
                return Ok(Target { cwd: Some(worktree.clone()), candidate, pending_held, files: fingerprints(&worktree, &files), folder: Some(worktree) });
            }
        }
        if agent.worktree_path.is_some() {
            return Err(MissionsError::conflict("check_no_folder",
                "The agent's checkout is unavailable. The project folder cannot stand in for it."));
        }
        let written = match &ctx.observed_work {
            Some(work) => work["paths"].as_array().into_iter().flatten()
                .filter_map(|path| path.as_str().map(str::to_owned)).collect(),
            None => ctx.run_id.as_deref().map(|run| self.ports.files_written(project, run)).unwrap_or_default(),
        };
        let files = folder.as_deref().map(|f| fingerprints(f, &written)).unwrap_or_default();
        Ok(Target { cwd: folder.clone(), files, folder, ..Target::default() })
    }

    /// Reuse only commands already admitted for this batch's individual checks.
    pub(crate) fn check_team_command(&self, project: &Project, agent: &Agent, candidate: &Value, id: &Value) -> MissionsResult<Value> {
        let current = self.project_of(&project.workspace_id)?;
        let entry = current.settings.checks.iter().find(|c| c["id"] == *id && c["kind"] != "setup" && project.settings.checks.contains(c))
            .filter(|_| current.settings.local_access && current.lifecycle == crate::model::Lifecycle::Active)
            .ok_or_else(|| MissionsError::conflict("check_unknown", "The project check is no longer available."))?;
        let folder = candidate["worktree"].as_str().unwrap_or_default().to_owned();
        if let Some(sub) = entry["cwd"].as_str() {
            let root = std::path::Path::new(&folder);
            if !root.canonicalize().ok().zip(root.join(sub).canonicalize().ok()).is_some_and(|(r,p)| p.starts_with(r)) {
                return Err(MissionsError::conflict("check_no_folder", "The test folder is outside the team checkout."));
            }
        }
        let ctx = Ctx { agent: agent.clone(), turn_no: None, run_id: None, rev: agent.requirement_rev,
            // This check belongs to the combined tree, not to the leader's last turn.
            report: None, failed_agent_test: false, observed_work: None,
            covers: String::new(), note: String::new(), tests: None, round: 1, seen_turn: None,
            entry: Some(entry.clone()), check: parse_check(&json!({"kind":"command","checkId":id}))? };
        let target = Target {
            files: fingerprints(&folder, &candidate_files(candidate)),
            cwd: Some(folder.clone()),
            folder: Some(folder),
            candidate: Some(candidate.clone()),
            ..Target::default()
        };
        let ran = self.run_evidence(&current, &ctx, &target)?;
        let mut evidence = ran.evidence;
        evidence["outcome"] = json!(ran.outcome);
        Ok(evidence)
    }

    /// Runs the evidence of `ctx` on `target`: the command (under the PC's
    /// lock of check commands, never the engine's), or the files read.
    fn run_evidence(&self, project: &Project, ctx: &Ctx, target: &Target) -> MissionsResult<Ran> {
        let started = self.ports.now_ms();
        // A held or waiting checkout has fingerprints but no candidate commit.
        let candidate = target.candidate.as_ref().unwrap_or(&Value::Null);
        let entry = ctx.entry.as_ref().unwrap_or(&Value::Null);
        let protected: Vec<String> = entry["protectedPaths"].as_array().into_iter().flatten().filter_map(|p| p.as_str().map(str::to_owned)).collect();
        let touched = if target.candidate.is_some() {
            crate::merge::protected_touched(candidate, &protected)
        } else {
            target.files.iter().filter_map(|f| f["path"].as_str()).filter(|f| protected.iter().any(|p| if p.ends_with('/') { f.starts_with(p.as_str()) } else { f == p })).map(str::to_owned).collect()
        };
        let mut evidence = json!({
            "workspaceId": project.workspace_id, "agentId": ctx.agent.agent_id,
            "turnNo": ctx.turn_no, "runId": ctx.run_id, "requirementRev": ctx.rev, "kind": ctx.check.kind, "covers": ctx.covers,
            "checkId": entry["id"], "command": entry["command"],
            "cwd": target.cwd, "protectedPaths": protected, "changedTests": touched,
            "candidateCommit": candidate["commit"], "candidateTree": candidate["tree"], "targetSha": candidate["target"],
            "files": target.files, "folder": target.folder,
            "startedAtMs": started, "runner": "app", "ownCheckout": ctx.agent.worktree_path.is_some(),
        });
        if ctx.run_id.is_some() && !target.files.is_empty() {
            evidence["claimContext"] = json!({"zone": self.agent_zone(project, &ctx.agent),
                "held": target.pending_held, "excluded": candidate["heldExcluded"]});
        }
        if let Some(work) = &ctx.observed_work {
            let same = ctx.run_id.as_deref().zip(target.folder.as_deref()).is_some_and(|(run, folder)|
                same_observation(work, run, folder, &target.files));
            if !same {
                evidence["endedAtMs"] = json!(self.ports.now_ms());
                return Ok(Ran { outcome: "unable", reason: Some("file_changed"), evidence });
            }
        }
        // Only a path in a Git diff can prove a deletion. Failed reads of
        // arbitrary paths, including a missing project folder, cannot.
        if target.candidate.is_some() {
            if let Some(changes) = test_changes::inspect(candidate) {
                evidence["testChanges"] = changes;
            }
            if let Some(files) = evidence["files"].as_array_mut() {
                for file in files.iter_mut().filter(|file| file["sha256"].is_null()) {
                    if target.folder.as_deref().zip(file["path"].as_str()).is_some_and(|(folder, path)|
                        matches!(resource(folder, path), Resource::Missing))
                    {
                        file["change"] = json!("deleted");
                    }
                }
            }
        }
        let (mut outcome, mut reason): (&'static str, Option<&'static str>) = ("passed", None);
        match ctx.check.kind.as_str() {
            kind if runs_command(kind) => {
                let Some(cwd) = target.cwd.as_deref() else {
                    return Err(MissionsError::conflict("check_no_folder", "The app does not know this project's folder on this PC, so it cannot run the check."));
                };
                let cwd = match entry["cwd"].as_str() {
                    Some(sub) if !sub.is_empty() => std::path::Path::new(cwd).join(sub),
                    _ => std::path::PathBuf::from(cwd),
                };
                let timeout = ctx.check.timeout_sec.or_else(|| entry["timeoutSec"].as_u64()).unwrap_or(crate::check_runner::DEFAULT_TIMEOUT_SEC);
                let spec = crate::check_runner::CheckSpec {
                    cwd,
                    command: entry["command"].as_str().unwrap_or_default().to_owned(),
                    timeout: std::time::Duration::from_secs(timeout),
                    env: self.ports.check_environment(project),
                    output_path: crate::check_runner::output_file(&self.ports.check_output_dir(project), &project.workspace_id, &ctx.agent.agent_id, started),
                };
                // No lock (native rule, B2-limita): checks run side by side
                // and never hold an agent's start.
                let ran = crate::check_runner::run(&spec);
                evidence["exitCode"] = json!(ran.exit_code);
                evidence["timedOut"] = json!(ran.timed_out);
                evidence["tests"] = json!(ran.tests);
                evidence["outputPath"] = json!(spec.output_path.display().to_string());
                evidence["outputTail"] = json!(ran.output_tail);
                evidence["shell"] = json!(ran.shell);
                evidence["startedAtMs"] = json!(ran.started_at_ms);
                evidence["endedAtMs"] = json!(ran.ended_at_ms);
                if let Some(error) = &ran.error {
                    evidence["error"] = json!(error);
                }
                // K6.4: the check must not change what it judged.
                let changed = match (&target.candidate, target.cwd.as_deref()) {
                    (Some(c), Some(w)) => candidate_changed(w, c),
                    _ => target.folder.as_deref().is_some_and(|f| fingerprints(f, &paths_of(&target.files)) != target.files),
                };
                if ran.timed_out {
                    (outcome, reason) = ("unable", Some("timeout"));
                } else if ran.exit_code.is_none() {
                    (outcome, reason) = ("unable", Some("not_started"));
                } else if changed {
                    (outcome, reason) = ("unable", Some("candidate_changed_during_check"));
                } else if crate::check_runner::command_not_found(ran.exit_code, &ran.output_tail) {
                    // R4 (1.1.69.8): the check's own command does not exist
                    // in its shell: the check could not run, the agent's
                    // round is not failed for it.
                    (outcome, reason) = ("unable", Some("command_not_found"));
                } else if ran.exit_code != Some(0) {
                    outcome = "failed";
                } else if ran.error.is_some() {
                    (outcome, reason) = ("unable", Some("check_output_unavailable"));
                } else if evidence["tests"]["status"] == "failed" {
                    (outcome, reason) = ("failed", Some("tests_failed"));
                } else if evidence["tests"]["status"] == "empty" {
                    (outcome, reason) = ("unable", Some("no_tests_run"));
                } else if ctx.check.kind == "recompute" {
                    let reported = self.reported_result(&project.workspace_id, &ctx.agent.agent_id)?.unwrap_or_default();
                    let reported = reported.trim();
                    let observed = ran.stdout.trim();
                    compare_results(reported, observed, ctx.check.compare, ctx.check.tolerance)
                        .map_err(CompareRefusal::into_error)?;
                    evidence["reportedResult"] = json!(reported);
                    evidence["observedOutput"] = json!(observed);
                }
            }
            "cross" => {
                let extra = self.cross_evidence(project, &ctx.agent, &ctx.check)?;
                if let Some(e) = evidence.as_object_mut() {
                    e.extend(extra);
                }
            }
            _ => {}
        }
        if outcome == "passed" {
            if let Some(problem) = crate::mission_result::incomplete(ctx.report.as_ref(), &evidence) {
                (outcome, reason) = ("unable", Some(problem));
            } else if ctx.failed_agent_test && evidence["tests"]["status"] != "passed" {
                (outcome, reason) = ("unable", Some("agent_tests_failed"));
            }
        }
        let (text, key) = evidence_text(&ctx.check.kind, evidence["exitCode"].as_i64().map(|c| c as i32));
        if outcome == "passed" {
            evidence["text"] = json!(text);
            evidence["textKey"] = json!(key);
        }
        if evidence["endedAtMs"].is_null() {
            evidence["endedAtMs"] = json!(self.ports.now_ms());
        }
        Ok(Ran { outcome, reason, evidence })
    }

    /// D2 (K6.6): the verifier's result compared with the candidate's, as
    /// evidence fields (`cross::cross_compare`).
    fn cross_evidence(&self, project: &Project, agent: &Agent, check: &CheckArg) -> MissionsResult<Map<String, Value>> {
        self.cross_compare(project, agent, check)
    }

    /// K6.3 steps 2-6, outside the engine's lock.
    fn check_with_evidence(&self, workspace_id: &str, ctx: Ctx, previous: Option<Value>) -> MissionsResult<(Agent, Value)> {
        let project = self.project_of(workspace_id)?;
        let previous_merge = project.settings.agent_merges.get(&ctx.agent.agent_id).cloned();
        let outcome = self.check_target(&project, &ctx, previous_merge).and_then(|target| {
            self.run_evidence(&project, &ctx, &target).map(|ran| (target, ran))
        });
        let (target, ran) = match outcome {
            Ok(done) => done,
            Err(error) => {
                // A refusal records nothing: the summary goes back to what it was.
                let id = ctx.agent.agent_id.clone();
                let project = self.store.update_project(workspace_id, move |p| {
                    match previous {
                        Some(prev) => p.settings.agent_checks.insert(id, prev),
                        None => p.settings.agent_checks.remove(&id),
                    };
                    Ok(())
                })?;
                self.ports.changed(&project);
                return Err(error);
            }
        };
        let (agent, mut check) = self.apply_check(workspace_id, ctx, &target, ran)?;
        if check["outcome"] == "passed" {
            if let Some(mut merge) = self.deliver_after_check(workspace_id, &agent.agent_id, Some(&mut check))? {
                if merge["team"].is_array() {
                    if let Some(m) = merge.as_object_mut() {
                        for field in ["teamCopyKey", "teamBase", "teamCandidate", "base", "seen", "choices", "teamInputs", "team", "teamWorktree"] {
                            m.remove(field);
                        }
                    }
                }
                check["merge"] = merge;
            }
            return Ok((self.store.agent(&agent.agent_id)?.unwrap_or(agent), check));
        }
        Ok((agent, check))
    }

    /// K6.3 step 5: the result counts only if the turn and the candidate are
    /// still those it ran on; else it is stale. A message that came meanwhile
    /// voids nothing (n10-NATIV B1-A1-revert).
    fn apply_check(&self, workspace_id: &str, ctx: Ctx, target: &Target, mut ran: Ran) -> MissionsResult<(Agent, Value)> {
        let _guard = self.serial();
        let now = self.ports.now_ms();
        let agent = self.store.agent(&ctx.agent.agent_id)?.unwrap_or_else(|| ctx.agent.clone());
        let turns = self.store.agent_turns(workspace_id, &agent.agent_id)?;
        let new_turn = turns.last().map(|t| t.turn_no) != ctx.seen_turn || agent.run_id != ctx.agent.run_id;
        // n10-NATIV B1-A1-revert (Maintainer, 15 Nov 2026): a message that came
        // during the check voids nothing; a new turn or changed files do.
        let stale_reason = if new_turn || !matches!(agent.state, AgentState::Idle | AgentState::Done) {
            Some("new_turn")
        } else if let (Some(c), Some(w)) = (&target.candidate, target.cwd.as_deref()) {
            candidate_changed(w, c).then_some("candidate_changed")
        } else {
            None
        };
        let stale_reason = stale_reason.filter(|_| ran.outcome == "passed");
        // A process exit is not a test count. The check, summary and
        // ledger must all agree on what the app actually observed.
        let tests = if runs_command(&ctx.check.kind) { ran.evidence["tests"]["passed"].as_u64() } else { ctx.tests };
        let tests = tests.filter(|&count| i64::try_from(count).is_ok());
        let passing = stale_reason.is_none() && ran.outcome == "passed";
        // Capture work outside the transaction for recheck_if_work_changed.
        let work = passing.then(|| self.project_of(workspace_id).ok().and_then(|p| self.files_now(&p, &agent))).flatten();
        let (id, ws, rev) = (agent.agent_id.clone(), workspace_id.to_owned(), ctx.rev as i64);
        let turn = ctx.turn_no.map(|t| t as i64);
        let project = self.store.update_project_with(workspace_id, move |p, conn, created| {
            // A report may have settled while the command ran. Bind it in the receipt transaction.
            if passing {
                let key = rusqlite::params![ws, id, turn, ctx.run_id, rev];
                if let Some(reason) = crate::dimensions::checked_report_problem(conn, key, &ran.evidence)? {
                    (ran.outcome, ran.reason) = ("unable", Some(reason));
                    if let Some(ev) = ran.evidence.as_object_mut() {
                        ev.remove("text");
                        ev.remove("textKey");
                    }
                }
            }
            let mut summary = json!({"outcome": ran.outcome, "note": ctx.note, "tests": tests, "round": ctx.round,
                "atMs": now, "kind": ctx.check.kind, "covers": ctx.covers, "reason": ran.reason,
                "staleReason": stale_reason, "work": work.filter(|_| ran.outcome == "passed")});
            // Only tests has an explicit null in the check contract.
            if let Some(fields) = summary.as_object_mut() {
                fields.retain(|k, v| k == "tests" || !v.is_null());
            }
            conn.execute(
                "INSERT INTO missions_checks (workspace_id, agent_id, turn_no, run_id, requirement_rev, outcome, note, tests, round, at_ms, created_at_ms, \
                 kind, evidence_json, stale_at_ms, stale_reason) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)",
                rusqlite::params![ws, id, turn, ctx.run_id, rev, ran.outcome, ctx.note, tests.map(|t| t as i64),
                    ctx.round as i64, now, created, ctx.check.kind, ran.evidence.to_string(), stale_reason.map(|_| now), stale_reason],
            )?;
            p.settings.agent_checks.insert(id, summary);
            Ok(())
        })?;
        let mut check = project.settings.agent_checks[&agent.agent_id].clone();
        check.as_object_mut().map(|s| s.remove("work"));
        check["evidence"] = project.settings.check_details[&agent.agent_id]["evidence"].clone();
        if stale_reason.is_some() {
            check["outcome"] = json!("stale");
        }
        self.ports.changed(&project);
        Ok((agent, check))
    }

    /// The candidate made before the check (K6.3 step 2), stored as the
    /// merge's state; `None` when there is nothing to merge.
    fn prepare_for_check(&self, project: &Project, agent: &Agent) -> MissionsResult<Option<Value>> {
        let previous = project.settings.agent_merges.get(&agent.agent_id).cloned();
        self.prepare_candidate(project, agent, previous)
    }

    /// n10 D1 (K5.4 b, K6.3 step 6 under T1): after a passed check the
    /// candidate it ran on is delivered by itself. A candidate made again
    /// (the target moved on, or the owner chose on held files) is checked
    /// again first: by itself at most twice for command and recompute;
    /// otherwise the Coordinator decides (`checkDecide`).
    pub(crate) fn deliver_after_check(&self, workspace_id: &str, agent_id: &str, mut reply: Option<&mut Value>) -> MissionsResult<Option<Value>> {
        if self.project_of(workspace_id)?.settings.agent_merges.get(agent_id).is_some_and(|m| m["team"].is_array()) {
            return self.combine_team(workspace_id, agent_id).map(Some);
        }
        let mut merge = self.candidate_after_check(workspace_id, agent_id)?;
        loop {
            let project = self.project_of(workspace_id)?;
            let Some(state) = merge.clone().filter(|m| m["state"] == "ready") else { return Ok(merge) };
            let Some(agent) = self.store.agent(agent_id)? else { return Ok(merge) };
            let rows = self.store.agent_checks(workspace_id, agent_id)?;
            let Some(last) = rows.last().cloned() else { return Ok(merge) };
            if last.stale_at_ms.is_some() || !self.checked_turn(workspace_id, agent_id, &last)? {
                return Ok(merge);
            }
            let checked = last.evidence.as_ref().is_some_and(|e| evidence_covers(e, &state["candidate"]));
            if crate::dimensions::check_state(&rows, agent.requirement_rev).0 == "passed" && checked {
                let delivered = self.deliver_ready(workspace_id, agent_id, true)?;
                if delivered.as_ref().is_some_and(|d| d["reason"] == "stale") {
                    if let Some(check) = reply.as_deref_mut() {
                        check["outcome"] = json!("stale");
                    }
                }
                // Nothing moved (no delivery now): the stored state stands.
                if delivered.as_ref().is_some_and(|d| d["state"] == "ready" && d["candidate"]["commit"] == state["candidate"]["commit"]) {
                    return Ok(delivered);
                }
                merge = delivered;
                continue;
            }
            // The candidate is not the one checked.
            let summary = project.settings.agent_checks.get(agent_id).cloned().unwrap_or(Value::Null);
            let reruns = summary["reruns"].as_u64().unwrap_or(0);
            let kind = last.kind.clone().unwrap_or_default();
            let reason = if state["remade"] == true { "target_moved" } else { "candidate_changed" };
            self.mark_stale(workspace_id, agent_id, reason)?;
            if let Some(check) = reply.as_deref_mut() {
                check["outcome"] = json!("stale");
                check["staleReason"] = json!(reason);
            }
            if !runs_command(&kind) || reruns >= RERUNS_MAX {
                self.check_line(&project, &agent, "checkDecide", json!({"reason": "target_moved", "reruns": reruns}),
                    &format!("\"{}\": the branch it merges into moved on after its check, and its work was made again on top of it. The app checked it again {reruns} time(s) and it moved on again, or its check cannot be run again by the app. Decide: check it again yourself, or tell the owner.", agent.title))?;
                return Ok(Some(state));
            }
            let evidence = last.evidence.clone().unwrap_or(Value::Null);
            let check = json!({"kind": kind, "checkId": evidence["checkId"]});
            let current = self.store.agent_turns(workspace_id, agent_id)?.pop();
            let ctx = Ctx {
                agent: agent.clone(),
                turn_no: last.turn_no,
                run_id: last.run_id.clone(),
                rev: agent.requirement_rev,
                covers: evidence["covers"].as_str().unwrap_or_default().to_owned(),
                note: last.note.clone().unwrap_or_default(),
                tests: last.tests.map(|t| t as u64),
                check: parse_check(&check)?,
                entry: project.settings.checks.iter().find(|c| c["id"] == evidence["checkId"]).cloned(),
                round: last.round.unwrap_or(1) as u64,
                seen_turn: last.turn_no,
                failed_agent_test: current.as_ref().is_some_and(crate::mission_result::failed_agent_test),
                observed_work: current.as_ref().and_then(|t| t.facts.get("observedWork")).cloned(),
                report: current.and_then(|t| t.report),
            };
            if ctx.entry.is_none() {
                return Ok(Some(state));
            }
            let target = Target { cwd: agent.worktree_path.clone(), candidate: Some(state["candidate"].clone()),
                files: fingerprints(agent.worktree_path.as_deref().unwrap_or_default(), &candidate_files(&state["candidate"])),
                // checked_turn bound this receipt to the same run before the owner chose the deliverable subset.
                pending_held: serde_json::from_value(evidence["claimContext"]["held"].clone()).unwrap_or_default(),
                folder: agent.worktree_path.clone() };
            let id = agent_id.to_owned();
            self.store.update_project(workspace_id, move |p| {
                if let Some(s) = p.settings.agent_checks.get_mut(&id) {
                    s["reruns"] = json!(reruns + 1);
                    // Round 4 (17 Nov 2026): while the app checks the new candidate
                    // again, the screen says so instead of a "Merge?" card that
                    // flashes and merges by itself a few seconds later.
                    s["rerunning"] = json!(true);
                }
                Ok(())
            })?;
            self.ports.changed(&self.project_of(workspace_id)?);
            let ran = self.run_evidence(&project, &ctx, &target);
            let id = agent_id.to_owned();
            self.store.update_project(workspace_id, move |p| {
                if let Some(s) = p.settings.agent_checks.get_mut(&id).and_then(Value::as_object_mut) {
                    s.remove("rerunning");
                }
                Ok(())
            })?;
            let ran = match ran {
                Ok(ran) => ran,
                Err(error) => {
                    self.check_line(&project, &agent, "checkDecide", json!({"reason": error.code}), &format!("\"{}\": its check run again on the new candidate was refused: {}", agent.title, error.message))?;
                    return Ok(Some(state));
                }
            };
            let (_, applied) = self.apply_check(workspace_id, ctx, &target, ran)?;
            // Return the evidence from this invocation, even when its retry
            // failed. Another worker's later check must never replace it.
            let passed = applied["outcome"] == "passed";
            if let Some(check) = reply.as_deref_mut() {
                *check = applied;
            }
            if !passed {
                return Ok(Some(state));
            }
            // Keep the rerun count on the new summary.
            let id = agent_id.to_owned();
            self.store.update_project(workspace_id, move |p| {
                if let Some(s) = p.settings.agent_checks.get_mut(&id) {
                    s["reruns"] = json!(reruns + 1);
                }
                Ok(())
            })?;
        }
    }

    /// Once per start of the app: no check is rerunning yet, whatever an
    /// earlier run of the app left stored (`rerunning`).
    pub(crate) fn clear_stale_rechecks(&self, workspace_id: &str) -> MissionsResult<()> {
        let project = self.project_of(workspace_id)?;
        if !project.settings.agent_checks.values().any(|s| s.get("rerunning").is_some()) {
            return Ok(());
        }
        self.store.update_project(workspace_id, |p| {
            for summary in p.settings.agent_checks.values_mut() {
                if let Some(summary) = summary.as_object_mut() {
                    summary.remove("rerunning");
                }
            }
            Ok(())
        })?;
        Ok(())
    }

    /// K6.9: the agent's newest pass no longer counts, with its reason.
    pub(crate) fn mark_stale(&self, workspace_id: &str, agent_id: &str, reason: &str) -> MissionsResult<()> {
        let (ws, id, reason, now) = (workspace_id.to_owned(), agent_id.to_owned(), reason.to_owned(), self.ports.now_ms());
        self.store.transaction(move |conn, _| {
            conn.execute(
                "UPDATE missions_checks SET stale_at_ms = ?3, stale_reason = ?4 WHERE workspace_id = ?1 AND agent_id = ?2 \
                 AND outcome IN ('passed', 'passed_legacy') AND stale_at_ms IS NULL",
                rusqlite::params![ws, id, now, reason],
            )?;
            Ok(())
        })
    }

    /// D1.8: one reminder to the Coordinator per agent and turn for an agent
    /// ended and unverified for 10 minutes, while the Coordinator is free.
    pub(crate) fn remind_unverified(&self, project: &Project) -> MissionsResult<()> {
        if self.coordinator_busy(project) {
            return Ok(());
        }
        let now = self.ports.now_ms();
        if self.store.last_coordinator_activity(&project.workspace_id)?.is_some_and(|at| now - at < REMINDER_QUIET_AFTER_TURN_MS) {
            return Ok(());
        }
        for agent in self.store.agents(&project.workspace_id)? {
            if agent.state != AgentState::Idle {
                continue;
            }
            let turns = self.store.agent_turns(&project.workspace_id, &agent.agent_id)?;
            let Some(last) = turns.last().filter(|t| t.end == Some(crate::turns::TurnEnd::Finished)) else { continue };
            if now - last.ended_at_ms.unwrap_or(now) < UNVERIFIED_REMINDER_MS {
                continue;
            }
            let checks = self.store.agent_checks(&project.workspace_id, &agent.agent_id)?;
            let verification = crate::dimensions::verification_of(&checks, agent.requirement_rev);
            if !matches!(verification.as_str(), "unverified" | "stale") || checks.last().is_some_and(|c| c.turn_no == Some(last.turn_no) && c.outcome != "passed") {
                continue;
            }
            let post_id = format!("agentUnverified:{}:{}", agent.agent_id, last.turn_no);
            if self.store.has_post(&post_id)? {
                continue;
            }
            self.check_line_id(project, &agent, "agentUnverified", &post_id, json!({"turn": last.turn_no}),
                &format!("\"{}\" ended {} minutes ago and waits for its check (missions_verify_agent).", agent.title, (now - last.ended_at_ms.unwrap_or(now)) / 60_000))?;
        }
        Ok(())
    }

    /// A row in the coordinator chat and a note in its inbox (as `merge_line`).
    pub(crate) fn check_line(&self, project: &Project, agent: &Agent, key: &str, data: Value, note: &str) -> MissionsResult<()> {
        let post_id = format!("{key}:{}:{}", agent.agent_id, self.ports.now_ms());
        self.check_line_id(project, agent, key, &post_id, data, note)
    }

    fn check_line_id(&self, project: &Project, agent: &Agent, key: &str, post_id: &str, data: Value, note: &str) -> MissionsResult<()> {
        if project.lifecycle != crate::model::Lifecycle::Active {
            return Ok(());
        }
        let message_id = format!("agent-coordination:missions:{}", crate::engine::hex(&format!("{}\0{post_id}", project.workspace_id), 32));
        let row = format!("[codevalanche:missions.{key}] {data}");
        self.ports.post(project, &message_id, &crate::text::row_body(agent, "", &row))?;
        self.store.record_post_with_wake(post_id, &project.workspace_id, &agent.agent_id, None, key, &message_id, None)?;
        self.store.push_inbox(&project.workspace_id, crate::model::COORDINATOR, &format!("{CHECK_KIND_PREFIX}{}", agent.agent_id), note)?;
        Ok(())
    }
}

fn paths_of(files: &[Value]) -> Vec<String> {
    files.iter().filter_map(|f| f["path"].as_str().map(str::to_owned)).collect()
}
