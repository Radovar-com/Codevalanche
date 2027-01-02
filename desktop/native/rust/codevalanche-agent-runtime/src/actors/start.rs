//! The one way an agent's CLI starts. Every CLI actor names what is its own (its
//! arguments, what Stop means for it) and starts here: the same check of the
//! run's files, the same Stop runner, the same gate before setup, the same
//! record of a start that failed. Codex opens its session on the same material.
use super::{controls::ActorInbox, ActorResources};
use crate::AgentResult;
use codevalanche_agent_process::{AgentProcess, HelperRunner, Launch};
use std::{collections::BTreeMap, io, path::PathBuf, sync::{atomic::{AtomicBool, Ordering}, Arc}};

/// What Stop may do to a CLI's containment. Closing the agent always ends it.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum StopRule {
    /// Stop is the CLI's own (its abort, its `session/cancel`), never the end of its Job.
    OfTheCli,
    /// As [`StopRule::OfTheCli`] when the app keeps the CLI after its turn;
    /// a CLI started for one turn ends with its Stop.
    OfTheCliWhenKept,
}

pub(crate) struct CliStart<'a> {
    pub args: &'a [String],
    /// Values of this turn on top of the run's environment.
    pub overlay: Option<&'a BTreeMap<String, String>>,
    pub helper: PathBuf,
    pub stop: StopRule,
}

/// Everything a process needs, checked and not yet started.
pub(crate) struct ReadyCli {
    pub launch: Launch,
    pub runner: Arc<dyn HelperRunner>,
    /// Set once the CLI runs: from then on its Stop is [`StopRule`]'s.
    pub started: Arc<AtomicBool>,
    /// The app keeps the CLI, and what it started, after the turn.
    pub kept: bool,
}

pub(crate) fn prepare(resources: &ActorResources, inbox: &ActorInbox, start: CliStart) -> AgentResult<ReadyCli> {
    let mut material = resources.model.launch_material(start.args)?;
    if let Some(overlay) = start.overlay {
        material.environment.extend(overlay.clone());
    }
    let kept = resources.sink.retain_idle_process();
    let started = Arc::new(AtomicBool::new(false));
    let runner = if kept || start.stop == StopRule::OfTheCli {
        inbox.runner_deferring_stop(resources.runner.clone(), started.clone())
    } else {
        inbox.runner_with_owned_stop(resources.runner.clone(), false)
    };
    Ok(ReadyCli { launch: material.into_launch(start.helper), runner, started, kept })
}

impl ReadyCli {
    /// Starts the process. `closure` follows [`super::started`]; the real reason
    /// of a failed start is kept on the run under `actor`, beside the actor's
    /// own failure code.
    pub(crate) fn start(self, resources: &ActorResources, actor: &str, closure: &mut bool) -> io::Result<AgentProcess> {
        self.spawn(resources, actor, closure, AgentProcess::spawn_with_helper_runner)
    }
    /// As [`ReadyCli::start`], for a CLI whose exit is read apart from its
    /// output when it runs for one turn (Gemini CLI).
    pub(crate) fn start_observing_exit(self, resources: &ActorResources, actor: &str, closure: &mut bool) -> io::Result<AgentProcess> {
        self.spawn(resources, actor, closure, AgentProcess::spawn_with_helper_runner_observing_child_exit)
    }
    fn spawn(self, resources: &ActorResources, actor: &str, closure: &mut bool, for_one_turn: Spawn) -> io::Result<AgentProcess> {
        let spawn = if self.kept { AgentProcess::spawn_with_helper_runner_retaining_children } else { for_one_turn };
        let process = super::started(closure, spawn(self.launch, self.runner, resources.setup_gate()))
            .inspect_err(|error| super::spawn_failure_diagnostic(resources.sink.as_ref(), actor, error))?;
        self.started.store(true, Ordering::Release);
        // n10 H3.1: the CLI process started.
        resources.sink.process_started();
        Ok(process)
    }
}
/// The code a failed start ends the run with: `own`, the actor's, unless the PC was
/// too busy to start it in time, which says nothing about what is installed.
pub(crate) fn failure(error: &io::Error, own: &'static str) -> &'static str {
    match error.to_string().as_str() {
        codevalanche_agent_process::START_TIMED_OUT => AGENT_START_TIMED_OUT,
        codevalanche_agent_process::HELPER_EXITED => codevalanche_codex_adapter::AGENT_HELPER_STOPPED,
        _ => own,
    }
}
pub(crate) use codevalanche_codex_adapter::AGENT_START_TIMED_OUT;
type Spawn = fn(Launch, Arc<dyn HelperRunner>, codevalanche_agent_process::BeforeSetup) -> io::Result<AgentProcess>;

#[cfg(test)]
mod tests {
    #[test]
    fn a_pc_too_busy_to_start_the_agent_is_not_blamed_on_what_is_installed() {
        let busy = std::io::Error::other(codevalanche_agent_process::START_TIMED_OUT);
        assert_eq!(super::failure(&busy, "claude_spawn_failed"), "agent_start_timed_out");
        let ended = std::io::Error::other("contained helper exited during handshake");
        assert_eq!(super::failure(&ended, "claude_spawn_failed"), "agent_helper_stopped");
    }
}
