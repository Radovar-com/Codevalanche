//! Preserve closed crash intervals as file history; never replay tools or
//! restore before-files. The host supplies exact dead-owner/custody closure.
use codevalanche_agent_runtime::{AgentError, AgentResult};
use codevalanche_fs_journal::{
    turn::{scopes_overlap, TurnRecord, TurnStatus, TurnStore},
    FsErrorCode,
};
fn refusal(code: &str) -> AgentError {
    AgentError::new(409, code, code)
}
pub fn begin_after_closed_crash(
    turns: &TurnStore,
    next: &str,
    now: i64,
    owner: u32,
    scope: &[std::path::PathBuf],
    watch_outside: bool,
    mut prove_closed_dead: impl FnMut(&TurnRecord) -> AgentResult<Option<i64>>,
) -> AgentResult<TurnRecord> {
    // n10-G2b: only the turns whose zone overlaps this one's hold its files;
    // agents in other zones of the same folder keep theirs.
    let active = turns
        .list()
        .map_err(|error| refusal(error.code.as_str()))?
        .into_iter()
        .filter(|turn| turn.status == TurnStatus::Active && scopes_overlap(&turn.scope, scope))
        .collect::<Vec<_>>();
    if active.len() > 1 {
        return Err(refusal("lock_busy"));
    }
    for prior in active.into_iter().filter(|turn| turn.id != next) {
        // The app that comes back after a crash can get the number it had: the turn is then
        // a dead process' own, and still needs the closure proof below.
        if prior.owner_pid == owner && turns.owner_alive(&prior).map_err(|error| refusal(error.code.as_str()))? {
            return Err(refusal("lock_busy"));
        }
        // When its agent was last heard: what changed later may be the person's, and stays out of it.
        let last_sign = prove_closed_dead(&prior).map_err(|error| match error.code.as_str() {
            // Its guardian was killed with the app, so nobody can say its writer ended. The folder is
            // held, as by another run: this one goes on without Undo and that turn is left as it is.
            "turn_guardian_writer_not_closed" => refusal("lock_busy"),
            _ => error,
        })?;
        match turns.close_crashed(&prior, now, last_sign) {
            Ok(_) => {}
            Err(error) if error.code == FsErrorCode::StaleBaseline => {
                // A concurrent owner may already have sealed precisely this
                // closed interval. Never recapture later human edits, nor
                // finalize an interval that was resumed or changed owner.
                let already_sealed = turns
                    .list()
                    .map_err(|error| refusal(error.code.as_str()))?
                    .into_iter()
                    .any(|current| {
                        current.id == prior.id
                            && current.status == TurnStatus::Complete
                            && current.owner_pid == prior.owner_pid
                            && current.created_at_ms == prior.created_at_ms
                    });
                if !already_sealed {
                    return Err(refusal(error.code.as_str()));
                }
            }
            Err(error) => return Err(refusal(error.code.as_str())),
        }
    }
    // n11696: `watch_outside` false is a zone turn that walks only its zone
    // (`begin_zone_alone`), for a folder too large to stamp as a whole.
    let begun = if scope.is_empty() {
        turns.begin_with_owner(next, now, owner)
    } else if watch_outside {
        turns.begin_scoped(next, now, owner, scope)
    } else {
        turns.begin_zone_alone(next, now, owner, scope)
    };
    begun.map_err(|error| refusal(error.code.as_str()))
}

pub fn snapshot_root<'a>(
    workspace: &'a std::path::Path,
    authorized_checkout: Option<&'a std::path::Path>,
) -> &'a std::path::Path {
    authorized_checkout.unwrap_or(workspace)
}
