//! Missions → Projects (approved spec, 10 Nov 2026): "the mission goal
//! becomes the first line of Instructions". It runs once per project, at app
//! start, for the projects read in from the old Missions engine
//! (`migrated_from`). A project made in Projects keeps its goal: there the
//! goal is the owner's first message, which the coordinator's playbook reads.
//!
//! Never loses anything:
//! - The Instructions are written first, with the revision that was read, so
//!   a concurrent edit is never overwritten (the write is refused and the move
//!   is tried again at the next start).
//! - The goal is cleared only after the Instructions carry it, and only if it
//!   is still the goal that was copied.
//! - A goal already at the top of the Instructions is not written twice.
//! - A goal that would not fit stays where it is, so nothing is cut.
//! - An archived project is left as it is.

use crate::engine::Missions;
use crate::error::MissionsResult;
use crate::memory::INSTRUCTIONS_MAX_CHARS;
use crate::model::{Lifecycle, Project};
use sha2::{Digest, Sha256};

const HELD_GOALS: &str = "missions.restore.goal";

fn goal_key(source: &str, goal: &str) -> String {
    let mut digest = Sha256::new();
    digest.update((source.len() as u64).to_le_bytes());
    digest.update(source.as_bytes());
    digest.update(goal.as_bytes());
    format!("{:x}", digest.finalize())
}

/// A backup may predate a completed migration and a later owner edit.
/// Remember only the identity of this old goal, never another copy of it.
pub(crate) fn hold_restored_goals(txn: &codevalanche_store::WriteTxn<'_>) -> codevalanche_store::Result<()> {
    let mut query = txn.connection().prepare(
        "SELECT workspace_id, migrated_from, json_extract(settings, '$.goal')
         FROM missions_projects WHERE migrated_from IS NOT NULL AND json_valid(settings)"
    )?;
    let mut rows = query.query([])?;
    while let Some(row) = rows.next()? {
        let Some(goal) = row.get::<_, Option<String>>(2)? else { continue };
        if goal.trim().is_empty() { continue; }
        let ws: String = row.get(0)?;
        let source: String = row.get(1)?;
        txn.put_document(HELD_GOALS, &ws, "held.v1", &goal_key(&source, &goal), codevalanche_store::Expect::Any)?;
    }
    Ok(())
}

/// What the Instructions need for a goal.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum GoalInInstructions {
    /// No goal to move.
    Nothing,
    /// The Instructions already start with the goal.
    AlreadyThere,
    /// The Instructions to save: the goal as their first line.
    Write(String),
    /// The goal does not fit within the Instructions' limit.
    TooLong,
}

/// The Instructions with `goal` as their first line (the Studio's
/// `instructionsWithMissionGoal`, same rule; the limit in UTF-16 units, as
/// the Instructions store counts them).
pub fn instructions_with_goal(goal: &str, instructions: &str) -> GoalInInstructions {
    let first = goal.trim();
    if first.is_empty() {
        return GoalInInstructions::Nothing;
    }
    let current = instructions.trim_start();
    if current == first || current.starts_with(&format!("{first}\n")) {
        return GoalInInstructions::AlreadyThere;
    }
    let next = if current.is_empty() { first.to_owned() } else { format!("{first}\n{current}") };
    if next.encode_utf16().count() > INSTRUCTIONS_MAX_CHARS {
        return GoalInInstructions::TooLong;
    }
    GoalInInstructions::Write(next)
}

/// What happened to one project's goal.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum GoalMoved {
    /// Written as the first line of the Instructions, then cleared.
    Moved,
    /// Already at the top of the Instructions: only cleared.
    Cleared,
    /// Nothing to do (no goal, not an old mission, or archived).
    Skipped,
    /// Kept where it was: too long, or the Instructions could not be read or
    /// written (tried again at the next start).
    Kept,
}

impl Missions {
    /// Moves an old mission's goal into its coordinator's Instructions.
    /// `read` gives the Instructions and their revision; `write` saves new
    /// Instructions against that revision.
    pub fn move_goal_into_instructions<E>(
        &self,
        workspace_id: &str,
        read: impl FnOnce(&Project) -> Result<(String, u64), E>,
        write: impl FnOnce(&Project, &str, u64) -> Result<(), E>,
    ) -> MissionsResult<GoalMoved> {
        let Some(project) = self.store.project(workspace_id)? else { return Ok(GoalMoved::Skipped) };
        let goal = project.settings.goal.clone();
        let Some(source) = project.migrated_from.as_deref() else { return Ok(GoalMoved::Skipped) };
        if project.lifecycle == Lifecycle::Archived || goal.trim().is_empty() {
            return Ok(GoalMoved::Skipped);
        }
        if let Some(held) = self.store.database().get_document(HELD_GOALS, workspace_id)? {
            if held.kind != "held.v1" || !held.body.is_string() || held.body == goal_key(source, &goal) {
                return Ok(GoalMoved::Kept);
            }
        }
        let Ok((instructions, revision)) = read(&project) else { return Ok(GoalMoved::Kept) };
        let moved = match instructions_with_goal(&goal, &instructions) {
            GoalInInstructions::Nothing => return Ok(GoalMoved::Skipped),
            GoalInInstructions::TooLong => return Ok(GoalMoved::Kept),
            GoalInInstructions::AlreadyThere => GoalMoved::Cleared,
            GoalInInstructions::Write(next) => {
                if write(&project, &next, revision).is_err() {
                    return Ok(GoalMoved::Kept);
                }
                GoalMoved::Moved
            }
        };
        let guard = self.serial(workspace_id);
        let cleared = self.store.update_project(workspace_id, move |p| {
            // Only the goal that was copied: an edit made meanwhile stays.
            if p.settings.goal == goal {
                p.settings.goal.clear();
                p.settings_revision += 1;
            }
            Ok(())
        })?;
        drop(guard);
        self.ports.changed(&cleared);
        Ok(moved)
    }
}

#[cfg(test)]
#[path = "goal_move_tests.rs"]
mod tests;
