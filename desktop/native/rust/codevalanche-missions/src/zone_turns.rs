//! n10-G2b.5, G2b.6, G2b.7: what the turn journal saw an agent's turn
//! change, against the agent's zone (`zones.rs`).
//!
//! When an agent's turn ends, the shell's journal says which files changed
//! in the zone and, for a turn with a zone, which changed elsewhere in the
//! folder meanwhile (`Ports::turn_files`). The engine then writes on the turn:
//! - `out_of_zone`: files changed outside its zone that no other agent working
//!   at the same time had in its own zone. The Coordinator is told the files
//!   and decides; nothing is stopped or undone (native rule).
//! - `write_conflict`: files that two agents working at the same time both
//!   changed, when neither one's zone holds the file alone. Both turns get it,
//!   the Coordinator is told, and neither turn is marked passed (`verify.rs`)
//!   until that agent does another turn. Nothing is stopped.
//!
//! The shell closes the journal's turn when the run's process ends, which
//! may come after the engine saw the run end: a turn waits for its files
//! (`files_pending`) and is looked at again on each poll, for at most
//! `FILES_WAIT_MS`. A run the journal has no turn for is left as it ended.
//!
//! Known limit (said in the report): the journal sees files, not who wrote
//! them. A program other than the agents that changes a file during a turn
//! with a zone counts as that turn's (it is said, as n10_g2a_04 asks).

use std::collections::BTreeSet;

use serde_json::{json, Value};

use crate::engine::{hex, FileRestore, Missions};
use crate::error::{MissionsError, MissionsResult};
use crate::model::{Agent, Project, COORDINATOR};
use crate::turns::{patch_facts_in, TurnRecord};
use crate::zones::{contains, zone_of};

/// The fact a turn carries until its files were looked at.
pub(crate) const FILES_PENDING: &str = "files_pending";
/// The fact of a turn whose `agents-log.md` line is not in the file yet (it
/// waits for its files, or could not be written): the agent's title.
pub(crate) const LOG_PENDING: &str = "log_pending";
/// One line at a time: the end of a turn and a poll never both write it.
static LOG_LINES: std::sync::Mutex<()> = std::sync::Mutex::new(());
/// How long after its end a turn waits for the journal to close it.
pub const FILES_WAIT_MS: i64 = 10 * 60 * 1000;
/// Files kept in one fact and named in one notice.
const FILES_KEPT: usize = 50;
const FILES_SHOWN: usize = 8;
/// The fact of a turn: files that changed in it that no agent wrote (G2a.2).
pub const BY_OTHERS: &str = "changed_by_others";
/// The inbox kind of a notice: `zone:<agent id>`.
pub const KIND_PREFIX: &str = "zone:";
/// The chat row's key: `[codevalanche:missions.fileRestored] {"path", "turn", "undo"}`;
/// `undo` is the journal turn the row's Undo acts on.
pub const RESTORED_KEY: &str = "fileRestored";

fn files_line(files: &[String]) -> String {
    let more = files.len().saturating_sub(FILES_SHOWN);
    let mut line = files.iter().take(FILES_SHOWN).map(String::as_str).collect::<Vec<_>>().join(", ");
    if more > 0 {
        line.push_str(&format!(" and {more} more"));
    }
    line
}

/// Whether two turns of the ledger ran at the same time (an open one runs on).
fn overlap(a: &TurnRecord, b: &TurnRecord) -> bool {
    let (Some(a_start), Some(b_start)) = (a.started_at_ms, b.started_at_ms) else { return false };
    a_start < b.ended_at_ms.unwrap_or(i64::MAX) && b_start < a.ended_at_ms.unwrap_or(i64::MAX)
}

/// The paths in `facts[key]`, as a set.
fn listed(facts: &Value, key: &str) -> BTreeSet<String> {
    facts[key].as_array().into_iter().flatten().filter_map(Value::as_str).map(str::to_owned).collect()
}

impl Missions {
    /// RV2b on round 2 (0004): the journal sees the whole folder, so a turn's
    /// lists hold what agents working at the same time in other zones wrote.
    /// The paths of `files` that are in no zone of another folder agent whose
    /// turn overlapped `run_id`'s (as `settle_one` reads `outside`).
    pub(crate) fn own_turn_paths(&self, project: &Project, agent: &Agent, run_id: &str, files: Vec<String>) -> MissionsResult<Vec<String>> {
        let Some(row) = self.store.turn_of_run(run_id)? else { return Ok(files) };
        let mut zones: Vec<Vec<String>> = vec![];
        for other in self.store.agents(&project.workspace_id)? {
            if other.agent_id == agent.agent_id || other.worktree_path.is_some() {
                continue;
            }
            let theirs = zone_of(project, &other.agent_id);
            if theirs.is_empty() || theirs == zone_of(project, &agent.agent_id) {
                continue;
            }
            if self.store.agent_turns(&project.workspace_id, &other.agent_id)?.iter().any(|turn| overlap(&row, turn)) {
                zones.push(theirs);
            }
        }
        let mine = zone_of(project, &agent.agent_id);
        Ok(files
            .into_iter()
            .filter(|path| (!mine.is_empty() && contains(&mine, path)) || !zones.iter().any(|theirs| contains(theirs, path)))
            .collect())
    }

    /// One poll: every ended turn still waiting for its files.
    pub(crate) fn settle_turn_files(&self, project: &Project) -> MissionsResult<()> {
        let mut failure = crate::engine::FirstFailure::default();
        let mut log_writable = true;
        for row in self.store.pending_turn_files(&project.workspace_id)? {
            if row.facts.get(FILES_PENDING).is_some() && failure.keep(self.settle_one(project, &row)).is_none() {
                continue;
            }
            // A log that cannot be written now refuses the next lines too: all wait, in order.
            if log_writable {
                log_writable = self.log_when_settled(project, &row).is_ok();
            }
        }
        failure.said()
    }

    /// The `agents-log.md` line a turn still owes, once its files were looked
    /// at, with the files the journal saw it change.
    fn log_when_settled(&self, project: &Project, row: &TurnRecord) -> MissionsResult<()> {
        if row.facts.get(LOG_PENDING).is_none() {
            return Ok(());
        }
        let Some(now) = self.store.turn_of_run(&row.run_id)? else { return Ok(()) };
        if now.facts.get(FILES_PENDING).is_some() {
            return Ok(());
        }
        let files = match (self.ports.turn_files(project, &row.run_id), self.store.agent(&row.agent_id)?) {
            (Some(turn), Some(agent)) if turn.finished => {
                self.own_turn_paths(project, &agent, &row.run_id, turn.inside.into_iter().chain(turn.outside).collect())?
            }
            _ => vec![],
        };
        self.write_owed_log_line(project, &row.run_id, &files, true)
    }

    /// Writes the line `run_id`'s turn owes, and only then that it is written.
    pub(crate) fn write_owed_log_line(&self, project: &Project, run_id: &str, files: &[String], again: bool) -> MissionsResult<()> {
        let _one = LOG_LINES.lock().unwrap_or_else(|p| p.into_inner());
        let Some(row) = self.store.turn_of_run(run_id)? else { return Ok(()) };
        let Some(title) = row.facts[LOG_PENDING].as_str() else { return Ok(()) };
        self.write_log_line(project, &row, title, files, again)?;
        self.store.patch_turn_facts(run_id, |facts| remove(facts, LOG_PENDING))
    }

    fn settle_one(&self, project: &Project, row: &TurnRecord) -> MissionsResult<()> {
        let now = self.ports.now_ms();
        let files = match self.ports.turn_files(project, &row.run_id) {
            Some(files) if files.finished => files,
            // Not closed yet by the shell: next poll, for a while.
            _ if now - row.ended_at_ms.unwrap_or(now) < FILES_WAIT_MS => return Ok(()),
            _ => return self.store.patch_turn_facts(&row.run_id, |facts| remove(facts, FILES_PENDING)),
        };
        let Some(agent) = self.store.agent(&row.agent_id)? else {
            return self.store.patch_turn_facts(&row.run_id, |facts| remove(facts, FILES_PENDING));
        };
        if agent.worktree_path.is_some() {
            return self.store.patch_turn_facts(&row.run_id, |facts| remove(facts, FILES_PENDING));
        }
        // G2a.2 / proba 11: what changed in the turn that no agent wrote.
        let by_others = self.changed_by_others(project, &agent, row, &files)?;
        // Facts, notes and passes are written together, with the mark that ends this look.
        let mut notes = vec![];
        if !by_others.is_empty() {
            let note = format!(
                "During \"{}\"'s turn {}, files it did not write itself changed in its folder: {}. The owner or another program may have changed them, \
or a command the agent ran did. Nothing was stopped or undone; read them before you rely on that turn.",
                agent.title,
                row.turn_no,
                files_line(&by_others)
            );
            // G2a.2: a `decide` event, "file changed by someone else".
            notes.push((note, Some(crate::model::EventKind::FileConflict)));
        }
        let (run, kind) = (row.run_id.clone(), format!("{KIND_PREFIX}{}", agent.agent_id));
        let others_files = by_others.clone();
        let looked_at = move |facts: &mut Value| {
            remove(facts, FILES_PENDING);
            if !others_files.is_empty() {
                facts[BY_OTHERS] = json!(others_files);
            }
        };
        let ws = project.workspace_id.clone();
        if !files.scoped {
            self.store.transaction(move |c, at| {
                patch_facts_in(c, &run, looked_at)?;
                push_notes(c, &ws, &kind, &notes, at)
            })?;
            if !by_others.is_empty() {
                self.ports.changed(project);
            }
            return Ok(());
        }
        let zone = zone_of(project, &agent.agent_id);
        // The turns of the other agents in this folder that ran at the same time.
        let mut others: Vec<(Agent, TurnRecord)> = vec![];
        for other in self.store.agents(&project.workspace_id)? {
            if other.agent_id == agent.agent_id || other.worktree_path.is_some() {
                continue;
            }
            for turn in self.store.agent_turns(&project.workspace_id, &other.agent_id)? {
                if overlap(row, &turn) {
                    others.push((other.clone(), turn));
                }
            }
        }
        // Outside its zone, and in no zone of another agent working meanwhile.
        let out_of_zone: Vec<String> = files
            .outside
            .iter()
            .filter(|path| !others.iter().any(|(other, _)| {
                let theirs = zone_of(project, &other.agent_id);
                !theirs.is_empty() && contains(&theirs, path)
            }))
            .take(FILES_KEPT)
            .cloned()
            .collect();
        let mine: BTreeSet<&String> = files.inside.iter().chain(&files.outside).collect();
        let mut conflicts: Vec<(Agent, TurnRecord, Vec<String>)> = vec![];
        for (other, turn) in &others {
            let Some(theirs) = turn.ended_at_ms.and_then(|_| self.ports.turn_files(project, &turn.run_id)) else { continue };
            if !theirs.finished || !theirs.scoped {
                continue;
            }
            let their_zone = zone_of(project, &other.agent_id);
            let both: Vec<String> = theirs
                .inside
                .iter()
                .chain(&theirs.outside)
                .filter(|path| mine.contains(path))
                // In exactly one zone: that agent wrote it, the other only saw it change.
                .filter(|path| contains(&zone, path) == contains(&their_zone, path))
                .take(FILES_KEPT)
                .cloned()
                .collect::<BTreeSet<_>>()
                .into_iter()
                .collect();
            if !both.is_empty() {
                conflicts.push((other.clone(), turn.clone(), both));
            }
        }
        let outside = out_of_zone.clone();
        let conflicted: BTreeSet<String> = conflicts.iter().flat_map(|(_, _, files)| files.iter().cloned()).collect();
        if !out_of_zone.is_empty() {
            let note = format!(
                "\"{}\" changed files outside its zone ({}): {}. Nothing was stopped or undone. Decide whether that is right; \
if another agent should own them, tell them both.",
                agent.title,
                zone.join(", "),
                files_line(&out_of_zone)
            );
            notes.push((note, None));
        }
        let mut theirs: Vec<(String, BTreeSet<String>)> = vec![];
        let mut no_pass: Vec<(String, u64)> = vec![];
        for (other, turn, both) in conflicts {
            theirs.push((turn.run_id.clone(), both.iter().cloned().collect()));
            no_pass.extend([(agent.agent_id.clone(), row.turn_no), (other.agent_id.clone(), turn.turn_no)]);
            let note = format!(
                "\"{}\" (turn {}) and \"{}\" (turn {}) both changed {} while they worked at the same time, and neither one's \
zone holds it alone. Nothing was stopped. Neither turn can be marked passed: read the file, then send the agent who \
should own it another turn to check it.",
                agent.title,
                row.turn_no,
                other.title,
                turn.turn_no,
                files_line(&both)
            );
            notes.push((note, None));
        }
        self.store.transaction(move |c, at| {
            patch_facts_in(c, &run, |facts| {
                looked_at(facts);
                if !outside.is_empty() {
                    facts["out_of_zone"] = json!(outside);
                }
                add(facts, "write_conflict", &conflicted);
            })?;
            for (run, files) in &theirs {
                patch_facts_in(c, run, |facts| add(facts, "write_conflict", files))?;
            }
            for (id, turn_no) in &no_pass {
                stale_turn_passes_in(c, &ws, id, *turn_no, now)?;
            }
            push_notes(c, &ws, &kind, &notes, at)
        })?;
        self.ports.changed(project);
        Ok(())
    }

    /// G2a.2, G2b.8 (proba 11): the files the journal saw change in the
    /// turn (in its zone, or the whole folder) that neither this agent's own
    /// edit tools nor another agent's at the same time wrote
    /// (`Ports::files_written`). A turn whose writes the runtime did not
    /// report is not judged: an empty list says nothing. Known limit: a file
    /// the agent wrote through a command (not an edit tool) is named too, and
    /// the note says so.
    fn changed_by_others(&self, project: &Project, agent: &Agent, row: &TurnRecord, files: &crate::engine::TurnFiles) -> MissionsResult<Vec<String>> {
        let clean = |p: &str| p.trim().replace('\\', "/").trim_start_matches("./").to_owned();
        let mut written: BTreeSet<String> = self.ports.files_written(project, &row.run_id).iter().map(|p| clean(p)).collect();
        if written.is_empty() {
            return Ok(vec![]);
        }
        for other in self.store.agents(&project.workspace_id)? {
            if other.agent_id == agent.agent_id || other.worktree_path.is_some() {
                continue;
            }
            for turn in self.store.agent_turns(&project.workspace_id, &other.agent_id)? {
                if overlap(row, &turn) {
                    written.extend(self.ports.files_written(project, &turn.run_id).iter().map(|p| clean(p)));
                }
            }
        }
        Ok(files.inside.iter().map(|p| clean(p)).filter(|p| !written.contains(p)).collect::<BTreeSet<_>>().into_iter().take(FILES_KEPT).collect())
    }

    /// `missions_restore_file` (G2b.6, G2b.7): one file back to what it was
    /// before the agent's turn `turn_no`. The journal does it as a turn of its
    /// own, so the owner's Undo brings the file back; a row in the
    /// Coordinator's chat says so.
    pub fn restore_file(&self, workspace_id: &str, reference: &str, turn_no: u64, path: &str) -> MissionsResult<Value> {
        let path = crate::zones::clean_path(path).map_err(|_| {
            MissionsError::invalid("missions_tool_invalid", "path is one file relative to the project folder, for example docs/guide.md.")
        })?;
        let project = self.project_of(workspace_id)?;
        let agent = self.resolve(workspace_id, reference)?;
        let turn = self
            .store
            .agent_turns(workspace_id, &agent.agent_id)?
            .into_iter()
            .find(|t| t.turn_no == turn_no)
            .ok_or_else(|| MissionsError::invalid("missions_tool_invalid", format!("\"{}\" has no turn {turn_no}.", agent.title)))?;
        if turn.ended_at_ms.is_none() {
            return Err(MissionsError::invalid("turn_not_ended", format!("Turn {turn_no} of \"{}\" is still working.", agent.title)));
        }
        // n11696 (Maintainer's re-grade, 16 Nov 2026): the turn's journal is kept
        // where the agent worked, its own copy when it has one.
        match self.ports.restore_file(&project, &turn.run_id, &path, agent.worktree_path.as_deref())? {
            FileRestore::Restored { undo } => {
                let now = self.ports.now_ms();
                let post_id = format!("{RESTORED_KEY}:{}:{turn_no}:{path}:{now}", agent.agent_id);
                let message_id = format!("agent-coordination:missions:{}", hex(&format!("{workspace_id}\0{post_id}"), 32));
                let row = format!("[codevalanche:missions.{RESTORED_KEY}] {}", json!({"path": path, "turn": turn_no, "undo": undo}));
                self.ports.post(&project, &message_id, &crate::text::row_body(&agent, "", &row))?;
                self.store.record_post_with_wake(&post_id, workspace_id, &agent.agent_id, None, RESTORED_KEY, &message_id, None)?;
                self.ports.changed(&project);
                Ok(json!({"ok": true, "path": path, "turn": turn_no, "undo": undo}))
            }
            FileRestore::ChangedSince => Err(MissionsError::invalid(
                "changed_since",
                format!("{path} changed after turn {turn_no} of \"{}\", so it was left as it is.", agent.title),
            )),
            FileRestore::NoSnapshot => Err(MissionsError::invalid(
                "no_snapshot",
                format!("The app has no copy of {path} from before turn {turn_no} of \"{}\" (the turn shared the folder, the file was outside its zone, or it is too old). Nothing was changed.", agent.title),
            )),
        }
    }
}

/// n10-G2b.7: a pass given to turn `turn_no` no longer stands (a write conflict was found after it).
fn stale_turn_passes_in(c: &rusqlite::Connection, workspace_id: &str, agent_id: &str, turn_no: u64, now: i64) -> rusqlite::Result<()> {
    c.execute(
        "UPDATE missions_checks SET stale_at_ms = ?4 WHERE workspace_id = ?1 AND agent_id = ?2 AND turn_no = ?3 \
         AND outcome IN ('passed', 'passed_legacy') AND stale_at_ms IS NULL",
        rusqlite::params![workspace_id, agent_id, turn_no as i64, now],
    )?;
    Ok(())
}

fn push_notes(c: &rusqlite::Connection, ws: &str, kind: &str, notes: &[(String, Option<crate::model::EventKind>)], at: i64) -> MissionsResult<()> {
    for (note, event) in notes {
        crate::store::insert_event_row(c, ws, COORDINATOR, kind, note, *event, at)?;
    }
    Ok(())
}

fn remove(facts: &mut Value, key: &str) {
    if let Some(map) = facts.as_object_mut() {
        map.remove(key);
    }
}

/// Adds `paths` to the list `facts[key]` (a set; nothing when empty).
fn add(facts: &mut Value, key: &str, paths: &BTreeSet<String>) {
    if paths.is_empty() {
        return;
    }
    let mut all = listed(facts, key);
    all.extend(paths.iter().cloned());
    facts[key] = json!(all.into_iter().take(FILES_KEPT).collect::<Vec<_>>());
}
