//! What older versions left, moved once at the start.
use super::*;

/// Every project the old engine ran becomes Missions rows at boot: each
/// control stream whose recorded scope hashes back to its own id is read
/// once (a project already in Missions is skipped, so a second boot does
/// nothing). The old journal is never written or deleted. Returns how many
/// projects were read in.
pub fn migrate_all() -> usize {
    let Some(ports) = PORTS.get() else { return 0 };
    let streams = ports.runtime.store.project_control_streams().unwrap_or_default();
    let mut migrated = 0;
    for stream in streams {
        let Ok(events) = ports.runtime.store.list_project_control(&stream) else { continue };
        if let Some((tenant, owner, workspace)) = stream_scope(&stream, &codevalanche_missions::migrate::fold(&events)) {
            migrated += usize::from(migrate_once(&tenant, &owner, &workspace));
        }
    }
    migrated
}

/// Missions → Projects (approved spec): each old mission's goal becomes the
/// first line of its coordinator's Instructions, once, at app start
/// (`codevalanche_missions::goal_move`). The Instructions are written against
/// the revision read, then the goal is cleared; a refusal keeps the goal for
/// the next start. Returns how many goals moved.
pub fn migrate_goals() -> usize {
    let (Some(engine), Some(ports)) = (ENGINE.get(), PORTS.get()) else { return 0 };
    let projects = engine.store.projects().unwrap_or_default();
    let mut moved = 0;
    for project in projects.iter().filter(|p| p.migrated_from.is_some() && !p.settings.goal.trim().is_empty()) {
        let outcome = engine.move_goal_into_instructions(
            &project.workspace_id,
            |p| coordinator_instructions(&ports.conversations(p), p),
            |p, text, revision| save_coordinator_instructions(&ports.conversations(p), p, text, revision),
        );
        let outcome = match outcome {
            Ok(outcome) => format!("{outcome:?}"),
            Err(error) => error.code.to_string(),
        };
        moved += usize::from(outcome == "Moved" || outcome == "Cleared");
        // The outcome is the line's own field: it is passed as such, not laid over it (same line as before).
        crate::logging::boot_event("native.missions-v2.goal-moved", &outcome, None);
    }
    moved
}

/// A Coordinator that ran before its conversation kept a model of its own gets
/// the one of its last turn, at app start: it would otherwise open on the model
/// last picked in any chat. One with a saved model, or no turn yet, is left.
pub(super) fn migrate_coordinator_models() {
    let (Some(engine), Some(ports)) = (ENGINE.get(), PORTS.get()) else { return };
    for project in engine.store.projects().unwrap_or_default() {
        if let Err(code) = keep_last_coordinator_model(ports, &project) {
            crate::logging::boot_event("native.missions-v2.coordinator-model", &code, None);
        }
    }
}

pub(in crate::native_composition) fn keep_last_coordinator_model(ports: &ShellPorts, project: &Project) -> Result<bool, String> {
    let (workspace, conversation) = (&project.workspace_id, &project.coordinator_conversation_id);
    if project.coordinator_run_id.is_none() {
        return Ok(false);
    }
    let conversations = ports.conversations(project);
    let row = codevalanche_conversations::conversations::get(&conversations, workspace, conversation).map_err(|error| error.code.to_string())?;
    let Some(row) = row.filter(|row| !agent_selection::has_model(row)) else { return Ok(false) };
    // Nobody used the conversation now: written at the time it already has, it
    // stays where it was in the list and never shows as just used.
    let mut at_its_time = conversations.projects.clone();
    if let Some(used) = row["updatedAt"].as_str() {
        at_its_time.now = used.into();
    }
    let conversations = codevalanche_conversations::Context::new(at_its_time);
    let last = ports.template(project).map_err(|error| error.code.to_string())?;
    agent_selection::keep_first(&conversations, workspace, conversation, &last).map_err(|error| error.code.to_string())
}
