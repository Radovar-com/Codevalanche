//! P13 (execuție 36): what the Claude actor re-checks between frames, and how
//! a failed turn ends its CLI while the Job of what the agent started (a dev
//! server) lives until Stop, close, revocation by the app or app exit.
use super::{claude::account_revocation, controls::ActorInbox, idle_check::{CheckSource, IdleCheck}, owned_idle, ActorResources};
use codevalanche_agent_process::{AgentProcess, ProcessEvent};
use std::time::Duration;

/// The run's grant (access), the model's binding (the account, or else its
/// setup) and, for a process a later run adopted, the lease it was launched
/// with (`retainClaudeCliConnectionProcessRevocation`): revoking that lease
/// ends it, whoever drives it now. A failed run asks the same (`end_cli`).
/// `check`: how deep this moment has to look ([`IdleCheck`]).
pub(super) fn checks(
    inbox: &ActorInbox,
    revoked: &mut Option<&'static str>,
    check: impl FnOnce() -> Result<(), (CheckSource, crate::AgentError)>,
) -> Result<(), String> {
    if inbox.end_cli_requested() {
        return Err("claude_cli_ended_for_failed_run".into());
    }
    check().map_err(|(source, e)| {
        *revoked = Some(match source {
            CheckSource::Authority => "access_revoked",
            CheckSource::Model => account_revocation(&e).unwrap_or("setup_changed"),
            CheckSource::RetainedModel => account_revocation(&e).unwrap_or("access_revoked"),
        });
        e.code
    })
}

/// What a frame needs for a full check of the access this CLI works under.
pub(super) struct FrameChecks<'a> {
    pub retained: &'a [ActorResources],
    pub revoked: &'a mut Option<&'static str>,
    pub idle: &'a mut IdleCheck,
    /// A check made while reading these frames failed.
    pub denied: &'a mut bool,
}
impl FrameChecks<'_> {
    pub fn now(&mut self, inbox: &ActorInbox, resources: &ActorResources) -> Result<(), String> {
        let checked = checks(inbox, self.revoked, || self.idle.check_now(resources, self.retained));
        *self.denied |= checked.is_err();
        checked
    }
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
    *holding = *holding && owned_idle::leaves_running(|began, wait| process.turn_processes(began, wait));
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
    inbox.set_job_held(true);
    inbox.set_cli_ended();
    inbox.set_retained(true);
    Some(process)
}

/// After the turn was reported: holds the Job, then ends it.
pub(super) fn hold(inbox: &ActorInbox, kept: Option<AgentProcess>) {
    if let Some(mut process) = kept {
        owned_idle::hold_after_failed_turn(inbox, &mut process);
        if process.stop().is_ok() && process.closure_confirmed() {
            inbox.set_job_held(false);
        }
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
