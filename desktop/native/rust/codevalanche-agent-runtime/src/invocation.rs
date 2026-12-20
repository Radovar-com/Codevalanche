//! FN-3's production model-invocation authority and third-party program port
//! for `Fn2AiPort`.
//!
//! The invocation authority is the incumbent CLI update gate
//! (`createCodevalancheHarnessUpdateLeaseGate(...).withExecution`): a run of
//! a CLI that is being replaced (a native npm update's lease younger than any
//! live host, or this process's runtime-pack hold) waits for the update and
//! starts on the new version; only a wait longer than any real update, or the
//! person's Stop, gets the refusal. Nothing else is reserved before the
//! provider: Node keeps no pre-invocation quota reservation, the subscription
//! checkpoint (`QuotaService`) is the quota flow, and unknown usage passes
//! through unchanged.
//!
//! The third-party port names the program of a harness whose CLI is not a
//! native image FN-2 owns: the person's npm-qualified Gemini CLI, run through
//! the person's own launcher exactly as the incumbent provider spawns it (the
//! launcher brings its own Node; the desktop ships none), and the DeepSeek
//! Harness, which runs in this process. Any other harness is refused; no
//! program is guessed from PATH.
use crate::{ports::*, AgentContext, AgentError, AgentResult};
use codevalanche_ai_connections::{self as fn2, qualification::UpdateLeaseGate};
use std::{
    path::{Path, PathBuf},
    sync::Arc,
    time::{Duration, Instant, SystemTime},
};

/// `CODEVALANCHE_HARNESS_UPDATE_EXECUTION_LEASE_MAX_AGE_MS`.
pub const UPDATE_LEASE_MAX_AGE: Duration = Duration::from_millis(15 * 60 * 1000);
/// `CODEVALANCHE_HARNESS_UPDATE_EXECUTION_WAIT_MS`.
pub const UPDATE_WAIT: Duration = Duration::from_millis(120_000);
const UPDATE_POLL: Duration = Duration::from_millis(250);

/// `harnessClis`: the harnesses that run an updatable CLI installation.
pub fn harness_cli(harness: &str) -> Option<&'static str> {
    match harness {
        "claude-code" => Some("claude"),
        "codex" => Some("codex"),
        "gemini-cli" => Some("gemini"),
        _ => None,
    }
}

/// Whether the person pressed Stop on this run (by run id).
pub type StopProbe = Arc<dyn Fn(&str) -> bool + Send + Sync>;

pub struct UpdateGateInvocation {
    context: fn2::Context,
    gate: Arc<UpdateLeaseGate>,
    stop: StopProbe,
    wait: Duration,
    poll: Duration,
}
impl UpdateGateInvocation {
    /// The product gate: FN-2's shared lease gate under this profile.
    pub fn new(context: fn2::Context, stop: StopProbe) -> Self {
        Self::with_timing(context, UpdateLeaseGate::shared(), stop, UPDATE_WAIT, UPDATE_POLL)
    }
    /// Test seam for the wait, as the incumbent's `executionWaitMs`.
    pub fn with_timing(
        context: fn2::Context,
        gate: Arc<UpdateLeaseGate>,
        stop: StopProbe,
        wait: Duration,
        poll: Duration,
    ) -> Self {
        Self {
            context,
            gate,
            stop,
            wait,
            poll: poll.max(Duration::from_millis(1)),
        }
    }
}

/// `locked(cliId) || holds.has(cliId)`: a lease file younger than any live
/// host, or this process's own swap hold. An unreadable hold is "locked".
fn locked(context: &fn2::Context, gate: &UpdateLeaseGate, cli: &str) -> bool {
    let lease = context
        .user_data
        .join("harnesses")
        .join("update-leases")
        .join(format!("{cli}.json"));
    let fresh = std::fs::symlink_metadata(&lease)
        .and_then(|meta| meta.modified())
        .is_ok_and(|modified| {
            SystemTime::now()
                .duration_since(modified)
                .map_or(true, |age| age < UPDATE_LEASE_MAX_AGE)
        });
    fresh || gate.held(context, cli).unwrap_or(true)
}

fn updating() -> AgentError {
    AgentError::new(
        409,
        "cli_update_in_progress",
        "The AI app was still being updated, so the run did not start. Try again in a moment.",
    )
}

struct GateLease {
    context: fn2::Context,
    gate: Arc<UpdateLeaseGate>,
    cli: Option<&'static str>,
}
impl InvocationLease for GateLease {
    /// Rechecked at the launch boundary: an update admitted after the wait
    /// (no run of this CLI was live yet) refuses the launch instead of
    /// starting it on a half-replaced CLI.
    fn assert_current(&self) -> AgentResult<()> {
        match self.cli {
            Some(cli) if locked(&self.context, &self.gate, cli) => Err(updating()),
            _ => Ok(()),
        }
    }
}

impl ModelInvocationAuthority for UpdateGateInvocation {
    fn reserve(
        &self,
        _: &AgentContext,
        request: &AcquireModel,
        facts: &ModelFacts,
    ) -> AgentResult<InvocationAdmission> {
        let cli = harness_cli(&facts.choice.harness_id);
        if let Some(cli) = cli {
            let run = request.provider_request["runId"].as_str();
            let deadline = Instant::now() + self.wait;
            while locked(&self.context, &self.gate, cli) {
                if run.is_some_and(|run| (self.stop)(run)) {
                    return Err(AgentError::new(
                        409,
                        "run_cancelled_before_tool_start",
                        "The run was cancelled before this tool started.",
                    ));
                }
                let now = Instant::now();
                if now >= deadline {
                    return Err(updating());
                }
                std::thread::sleep(self.poll.min(deadline - now));
            }
        }
        Ok(InvocationAdmission::Ready(Box::new(GateLease {
            context: self.context.clone(),
            gate: self.gate.clone(),
            cli,
        })))
    }
}

fn unavailable() -> AgentError {
    AgentError::new(
        409,
        "native_third_party_program_unavailable",
        "native_third_party_program_unavailable",
    )
}

/// One file held open and fingerprinted for the program's lifetime.
struct Held {
    path: PathBuf,
    fingerprint: String,
    _file: std::fs::File,
}
impl Held {
    fn open(path: &Path) -> AgentResult<Self> {
        if !path.is_absolute() {
            return Err(unavailable());
        }
        let file = std::fs::File::open(path).map_err(|_| unavailable())?;
        if !file.metadata().map_err(|_| unavailable())?.is_file() {
            return Err(unavailable());
        }
        let fingerprint = fn2::accounts::claude::fingerprint(path).ok_or_else(unavailable)?;
        Ok(Self {
            path: path.to_path_buf(),
            fingerprint,
            _file: file,
        })
    }
    fn current(&self) -> bool {
        fn2::accounts::claude::fingerprint(&self.path).as_deref() == Some(&self.fingerprint)
    }
}

/// A CLI the person installed themselves, run exactly as their terminal would run it (its own
/// shim or native program). Nothing of this desktop's Node is involved.
struct UserProgram {
    program: Held,
}
impl QualifiedProgram for UserProgram {
    fn base_command(&self) -> std::process::Command {
        std::process::Command::new(&self.program.path)
    }
    fn assert_current(&self) -> AgentResult<()> {
        if self.program.current() {
            Ok(())
        } else {
            Err(AgentError::new(
                409,
                "native_third_party_program_changed",
                "native_third_party_program_changed",
            ))
        }
    }
}

/// `geminiCliExternalAgentProvider.ts`'s refusal when no CLI is installed.
fn gemini_unavailable() -> AgentError {
    AgentError::new(
        409,
        "gemini_cli_unavailable",
        "Gemini CLI is not installed on this machine. Install @google/gemini-cli, or point CODEVALANCHE_GEMINI_CLI_PATH at the executable.",
    )
}

/// A harness that runs inside this process (the DeepSeek Harness). Its
/// command is never spawned; `launch_material` is read for the environment.
struct InProcessProgram;
impl QualifiedProgram for InProcessProgram {
    fn base_command(&self) -> std::process::Command {
        std::process::Command::new(std::env::current_exe().unwrap_or_default())
    }
    fn assert_current(&self) -> AgentResult<()> {
        Ok(())
    }
}

pub struct NpmThirdPartyPrograms;
impl ThirdPartyMaterialPort for NpmThirdPartyPrograms {
    fn acquire(
        &self,
        context: &fn2::Context,
        _: &AcquireModel,
        facts: &ModelFacts,
    ) -> AgentResult<Box<dyn QualifiedProgram>> {
        match facts.choice.harness_id.as_str() {
            "gemini-cli" => {
                let entry = fn2::qualification::user_cli_program(context, "gemini")
                    .ok_or_else(gemini_unavailable)?;
                Ok(Box::new(UserProgram {
                    program: Held::open(&entry).map_err(|_| gemini_unavailable())?,
                }))
            }
            // The harness runs in this process (L5c): there is no program to
            // qualify and no Node; only the reservation's environment is read.
            "deepseek-harness" => Ok(Box::new(InProcessProgram)),
            _ => Err(unavailable()),
        }
    }
}

#[cfg(test)]
#[path = "invocation_tests.rs"]
mod tests;
