//! P13 (execuție 36): what the Claude actor re-checks between frames, and how
//! a failed turn ends its CLI while the Job of what the agent started (a dev
//! server) lives until Stop, close, revocation by the app or app exit.
use super::{claude::account_revocation, controls::ActorInbox, owned_idle, ActorResources};
use codevalanche_agent_process::{turn_processes::TurnBegan, AgentProcess, ProcessEvent};
use std::time::Duration;

/// The run's grant (access), the model's binding (the account, or else its
/// setup) and, for a process a later run adopted, the lease it was launched
/// with (`retainClaudeCliConnectionProcessRevocation`): revoking that lease
/// ends it, whoever drives it now. A failed run asks the same (`end_cli`).
pub(super) fn checks(
    inbox: &ActorInbox,
    resources: &ActorResources,
    retained: &[ActorResources],
    revoked: &mut Option<&'static str>,
    idle: &mut super::idle_check::IdleCheck,
    quiet: bool,
) -> Result<(), String> {
    if inbox.end_cli_requested() {
        return Err("claude_cli_ended_for_failed_run".into());
    }
    idle.check_all(resources, retained, quiet).map_err(|(source, e)| {
        *revoked = Some(match source {
            super::idle_check::CheckSource::Authority => "access_revoked",
            super::idle_check::CheckSource::Model => account_revocation(&e).unwrap_or("setup_changed"),
            super::idle_check::CheckSource::RetainedModel => account_revocation(&e).unwrap_or("access_revoked"),
        });
        e.code
    })
}

/// The tail of a turn that ended: with `holding`, only the CLI ends and the
/// Job stays while the agent left something running in it; if the CLI cannot
/// end alone, nothing is left, or without `holding`, the whole Job ends.
pub(super) fn end(process: &mut AgentProcess, holding: &mut bool, closure: &mut bool) -> Result<Vec<ProcessEvent>, String> {
    let mut tail = Vec::new();
    *holding = *holding && owned_idle::end_cli_only(process, Duration::from_secs(5), |e| {
        tail.push(e);
        Ok(())
    }).unwrap_or(false);
    // Every member other than the helper and the CLI (`None`: the helper
    // cannot say, so what may be running is kept).
    *holding = *holding && process.turn_processes(TurnBegan::at(0), Duration::from_millis(500)).ok().flatten().is_none_or(|(_, left)| left > 0);
    if *holding {
        *closure = true;
    } else {
        tail.extend(process.stop_and_drain().map_err(|_| "claude_owned_cleanup_unconfirmed")?);
        *closure = process.closure_confirmed();
    }
    Ok(tail)
}

/// Marks the actor as holding only its Job before its turn is reported, so the
/// runtime keeps it reachable (Stop, close, revocation) and never hands it a turn.
pub(super) fn keep(inbox: &ActorInbox, process: AgentProcess) -> Option<AgentProcess> {
    inbox.set_cli_ended();
    inbox.set_retained(true);
    Some(process)
}

/// After the turn was reported: holds the Job, then ends it.
pub(super) fn hold(inbox: &ActorInbox, kept: Option<AgentProcess>) {
    if let Some(mut process) = kept {
        owned_idle::hold_after_failed_turn(inbox, &mut process);
        let _ = process.stop();
    }
}

#[cfg(test)]
mod tests {
    use crate::actors::controls::control_channel;

    /// A failed run ends the CLI of an actor that can end it alone and keeps
    /// what the agent started; any other actor is retired, as before.
    #[test]
    fn p13_a_failed_run_ends_the_cli_only_where_the_actor_can() {
        let (handle, inbox) = control_channel(4);
        inbox.set_ends_cli_alone();
        handle.end_cli_keep_background();
        assert!(inbox.end_cli_requested() && !inbox.retire_requested());
        let (other, other_inbox) = control_channel(4);
        other.end_cli_keep_background();
        assert!(other_inbox.retire_requested() && !other_inbox.end_cli_requested());
    }

    /// Only an actor whose CLI ended and that still holds its Job is kept
    /// reachable after its run ended.
    #[test]
    fn p13_holding_the_background_only_needs_both_marks() {
        let (handle, inbox) = control_channel(4);
        assert!(!handle.holds_background_only());
        inbox.set_retained(true);
        assert!(!handle.holds_background_only(), "a parked CLI still takes turns");
        inbox.set_cli_ended();
        assert!(handle.holds_background_only());
    }
}
