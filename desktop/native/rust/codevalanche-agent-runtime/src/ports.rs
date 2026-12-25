//! Native owner boundaries. None of these authority objects is deserializable.
use crate::{AgentContext, AgentResult};
use serde_json::Value;
use std::{collections::BTreeMap, path::PathBuf, sync::Arc};

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ModelChoice {
    pub connection_id: String,
    pub driver_id: String,
    pub model_id: String,
    pub harness_id: String,
}
impl ModelChoice {
    /// Whether the choice names no model: the account's own CLI picks it
    /// ("Automatic", `agent_default`).
    pub fn is_native_default(&self) -> bool {
        self.model_id.is_empty()
    }
    pub fn matches(&self, value: &Value) -> bool {
        value["connectionId"] == self.connection_id
            && value["driverId"] == self.driver_id
            && (value["modelId"] == self.model_id || (self.is_native_default() && value["modelId"].is_null()))
            && value["harnessId"] == self.harness_id
    }
}
/// What a model-less run says about itself: the choice it was picked with, the one
/// the run was admitted under, and whether the turn is a retained (adopted) one.
#[derive(Clone, Debug)]
pub struct NativeDefault {
    pub choice: Value,
    pub owned: Value,
    pub harness_turn: bool,
    /// The tool input's own `workspaceRoot`, when it names one.
    pub workspace_root: Option<String>,
}
#[derive(Clone, Debug, PartialEq)]
pub enum BoundUsage {
    Unknown,
    Observed(Value),
}
#[derive(Clone, Debug)]
pub struct ModelFacts {
    pub choice: ModelChoice,
    pub account: Value,
    pub bound_usage: BoundUsage,
    pub model: Value,
    pub connection: Value,
    pub credential_generation: String,
}
impl ModelFacts {
    /// A managed model requires its installed adapter. A live external
    /// capability belongs only to the exact row selected for this run.
    pub fn local_image_input(&self) -> Option<bool> {
        let choice = &self.choice;
        let row = &self.model;
        match choice.driver_id.as_str() {
            "creator-local" => Some(row["seesImages"] == true),
            "lmstudio" | "openai-compatible-local"
                if row["source"] == "live-discovery" && row["provider"] == choice.driver_id
                    && !choice.is_native_default() && choice.matches(&row["modelChoice"])
                    && row["seesImages"] == true => Some(true),
            _ => None,
        }
    }
}
pub struct MetadataQuery {
    pub choice: ModelChoice,
}
pub struct AcquireModel {
    pub choice: ModelChoice,
    /// Set for a run that names no model (`choice.model_id` is empty then).
    pub native_default: Option<NativeDefault>,
    pub effort: Option<String>,
    pub native_permission: Option<String>,
    pub workspace: PathBuf,
    pub workspace_id: String,
    pub conversation_id: String,
    /// Canonical credential-free run/provider request. It is not an attestation
    /// that an exact eight-field provider invocation snapshot was observed.
    pub provider_request: Value,
    /// The run's Stop: set when the desktop stops the run, also while the
    /// model is still being admitted (Node: the run's abort signal).
    pub stop: Arc<std::sync::atomic::AtomicBool>,
    /// Tells the run one line of its stdout while the model is admitted (the
    /// loading notice). The run begins its provider on the first line.
    pub notice: Option<Arc<dyn Fn(&str) + Send + Sync>>,
}
pub enum ModelAdmission {
    Ready(Arc<dyn ModelReservation>),
    QuotaPaused(Value),
}
pub trait NativeAiPort: Send + Sync {
    fn metadata(&self, ctx: &AgentContext, query: &MetadataQuery) -> AgentResult<ModelFacts>;
    fn acquire(&self, ctx: &AgentContext, request: &AcquireModel) -> AgentResult<ModelAdmission>;
}
/// Immutable image/credential leases remain inside this owner until all children close.
pub trait ModelReservation: Send + Sync {
    /// Host-provided values for output masking, never metadata or tool input.
    fn private_environment_values(&self) -> &[String] { &[] }
    fn facts(&self) -> &ModelFacts;
    /// What a process of this run starts with. Every start goes through here, so
    /// whatever the process is given (a Codex home, file by file) is checked now.
    fn launch_material(&self, args: &[String]) -> AgentResult<LaunchMaterial>;
    /// The same facts, read while a turn is planned or compared with a held CLI.
    /// No process may start from them: the admission checked the run's files a
    /// moment ago and `launch_material` checks them again before a start.
    fn planned_launch(&self, args: &[String]) -> AgentResult<LaunchMaterial> {
        self.launch_material(args)
    }
    fn assert_current(&self) -> AgentResult<()>;
    /// Opt in only with a live zero-I/O in-memory revocation signal while a
    /// retained CLI is silent. Never authorizes a command, handoff or frame;
    /// full `assert_current()` runs on every wake and periodic safety refresh.
    fn idle_revocation(&self) -> Option<AgentResult<()>> {
        None
    }
    /// Q53 (`recordCodevalancheDesktopClaudeCliRunRefusal`): the Claude CLI
    /// refused the subscription credential this reservation launched with;
    /// the owner records it where the sign-in state is read. Whether a record
    /// was written. Reservations without an account binding record nothing.
    fn record_sign_in_refused(&self) -> bool {
        false
    }
    /// A non-terminal transport frame the harness reported (`attempt`,
    /// `status`, `code`, redacted `reason`, `permanent`). A managed local
    /// engine reservation judges it from the endpoint (W4-F1, F-7); every
    /// other reservation ignores it.
    fn observe_transport_frame(&self, _frame: &Value) {}
    /// A subscription usage row the Claude collector built from the CLI's own
    /// `rate_limit_event` or turn `result` (`usage_rows`). A reservation bound
    /// to a Claude subscription account files it in the usage store, as the
    /// incumbent collector did after every turn; every other one ignores it.
    fn record_subscription_usage(&self, _row: &Value) {}
    /// The sentence a failure code this reservation raised is filed with
    /// (`None`: the code is its own message).
    fn failure_message(&self, _code: &str) -> Option<String> {
        None
    }
    /// The first turn is about to be dispatched: a managed connection that
    /// stopped accepting new tasks while the run was preparing refuses here
    /// (`admitTurn`); from here the run keeps its active authority.
    fn admit_turn(&self) -> AgentResult<()> {
        Ok(())
    }
    /// A prompt is about to be written to the native process (`send`, `adopt`):
    /// the run's source may stop accepting new tasks, and while the write is in
    /// flight its configuration cannot change. The hold lasts until dropped;
    /// `Err` means the write must not happen.
    fn hold_prompt(&self) -> AgentResult<PromptHold> {
        Ok(PromptHold::none())
    }
    /// The managed connection (lease or ambient key) this run holds, if its
    /// route binds one: what continuity stores key a managed run's sessions under.
    fn managed_run(&self) -> Option<&crate::provider_routes::managed::ConnectionRun> {
        None
    }
    /// L5d: the ACP connection this reservation admitted (its command, child
    /// environment and session scope); `None` for every other route.
    fn acp(&self) -> Option<&crate::acp_connections::admission::Admitted> {
        None
    }
    /// L5g: the ZCode run this reservation admitted (the person's own
    /// install, the stored session, the app-server's environment); `None` for
    /// every other route.
    fn zcode(&self) -> Option<&crate::zcode::admission::Admitted> {
        None
    }
    /// L5g: the Pi run this reservation admitted (the stored launch, the owned
    /// approval hook, the conversation's Pi session); `None` for every other route.
    fn pi(&self) -> Option<&crate::pi::admission::Admitted> {
        None
    }
    /// L5i: the Muse run this reservation admitted; `None` for every other route.
    fn muse(&self) -> Option<&crate::muse::admission::Admitted> {
        None
    }
    /// L5f: a managed engine Codex run's held round, as this operation's
    /// native thread config (`nativeThreadConfig`) and the secrets it carries.
    fn codex_round(&self) -> Option<CodexRound> {
        None
    }
    /// Check of 1.1.58 (11 Nov 2026): a run on the managed local engine holds
    /// one engine round, and the engine never switches models while a round is
    /// held. Such a run keeps no idle process after its turn (the round would
    /// stay held while nothing runs), and gives its round back however it ends.
    fn holds_local_engine(&self) -> bool {
        false
    }
    /// Gives this reservation's engine round back now (idempotent; a later
    /// drop releases nothing twice). No-op on every route without one.
    fn release_local_engine(&self) {}
    /// Check of 1.1.58: the turn waits for a person; its place on the local
    /// engine goes to the next turn until [`ModelReservation::rejoin_local_turn`].
    fn yield_local_turn(&self) {}
    /// The person answered: the turn takes its place in line again.
    fn rejoin_local_turn(&self) {}
    /// L5f: a terminal harness failure waits (bounded) for the reservation's
    /// verdict still being decided, so `assert_current` then reports it.
    fn settle_transport_verdict(&self) {}
    /// L5h: the loaded window of a managed engine run (`localEngineContextWindow`),
    /// for the harness's context meter, the pre-spawn refusal and the failure
    /// classification. `None` on every other route.
    fn local_engine_context(&self) -> Option<LocalEngineContext> {
        None
    }
    /// L5h (`classifyCodexRunFailure`, local route): a terminal Codex failure
    /// is read for what it really was, after the verdicts already decided (the
    /// engine died, or refused for good): a full window, an answer the engine
    /// ended itself. The verdict then reaches `assert_current` and
    /// `failure_message`. `active_context_tokens` is the CLI's last retained
    /// context reading.
    fn classify_transport_failure(&self, _message: &str, _active_context_tokens: Option<u64>) {}
    /// L5h (`frame.envelope`): the harness's transport line for a native Codex
    /// `error`, on a managed engine run.
    /// With whether the CLI will retry that failure (`frame.willRetry`).
    fn transport_envelope(&self, _error: &Value) -> Option<(String, bool)> {
        None
    }
    /// L5h: one run-trace line for this run (`traceCodevalancheRun`).
    fn trace(&self, _step: &str, _details: Value) {}
    /// L5h (`startManagedLocalGenerationProgress`): one read of the engine's
    /// generation progress for this run, the parsed body when it answered.
    fn generation_poll(&self) -> Option<Arc<dyn Fn() -> Option<Value> + Send + Sync>> {
        None
    }
    /// L5h (`localPreparation.assertCurrent()`): the engine still holds this
    /// run's exact instance of the model, before a continuation turn starts.
    fn assert_instance_current(&self) -> AgentResult<()> {
        Ok(())
    }
    /// L5i: the OpenCode run this reservation admitted; `None` for every other route.
    fn opencode(&self) -> Option<&crate::opencode::admission::Admitted> {
        None
    }
}
/// What a managed engine run was admitted under: the window the engine applied
/// to the held model (`effective`), the model's declared ceiling (`max`), and
/// the label sentences name it with.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LocalEngineContext {
    pub effective_window_tokens: Option<u64>,
    pub max_window_tokens: Option<u64>,
    pub model_label: String,
}
/// The held round of a managed engine Codex run: `thread_config` goes to
/// `thread/start`, `thread/resume` and `thread/fork` as their `config`; the
/// secrets (the lease token) are redacted from everything the run publishes.
#[derive(Clone)]
pub struct CodexRound {
    pub thread_config: Value,
    pub secrets: Vec<String>,
}
/// Never prints the lease token.
impl std::fmt::Debug for CodexRound {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("CodexRound").finish_non_exhaustive()
    }
}
/// What a write holds while it is in flight: nothing for a route with no
/// configured source, the source's fence otherwise. Dropping it releases it.
pub struct PromptHold(#[allow(dead_code)] Option<Box<dyn std::any::Any>>);
impl PromptHold {
    pub fn none() -> Self {
        Self(None)
    }
    pub fn of<T: 'static>(held: T) -> Self {
        Self(Some(Box::new(held)))
    }
}
/// Deliberately no Debug/Serialize: environment can contain native credentials.
pub struct LaunchMaterial {
    pub executable: PathBuf,
    pub args: Vec<String>,
    pub cwd: PathBuf,
    pub environment: BTreeMap<String, String>,
}
use codevalanche_agent_process::git_env::{ensure_windows_shell_cache_env, no_git_sign_in_window};

impl LaunchMaterial {
    /// Every agent process. n10 NATIV (Maintainer, 15 Nov 2026): the agent works
    /// as in its own CLI: git and npm run directly, a push asks only where
    /// the harness's own mode asks. Only Git's sign-in window stays off
    /// (Maintainer, 14 Nov), and on Windows PowerShell's cache stays outside cwd.
    pub fn into_launch(mut self, helper: PathBuf) -> codevalanche_agent_process::Launch {
        no_git_sign_in_window(&mut self.environment);
        ensure_windows_shell_cache_env(&mut self.environment);
        codevalanche_agent_process::Launch {
            helper,
            executable: self.executable,
            args: self.args,
            cwd: self.cwd,
            env: self.environment,
        }
    }
}

#[cfg(test)]
mod launch_tests {
    /// 1.1.69.2 review (B1): every actor that starts a process takes its
    /// launch from `into_launch` (no Git sign-in window; n10 NATIV: nothing
    /// else added); DeepSeek's tool children get the same in its launch plan
    /// (tested in that crate). A new actor that starts a process any other
    /// way fails here. 22 Dec 2026: they share one start (`actors/start.rs`);
    /// Codex's own session takes its material there, and DeepSeek runs in process.
    #[test]
    fn every_actor_starts_its_process_through_into_launch() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let spawns = ["spawn_with_helper_runner", "spawn_process(", "::spawn_metadata", "AgentProcess::spawn", "Session::spawn", "HostedHarness::spawn"];
        let mut checked = Vec::new();
        let mut starting = Vec::new();
        let mut files = vec![root.join("fn2_adapter_metadata.rs")];
        files.extend(std::fs::read_dir(root.join("actors")).unwrap().map(|e| e.unwrap().path()).filter(|p| p.extension().is_some_and(|e| e == "rs")));
        for file in files {
            let name = file.file_name().unwrap().to_string_lossy().into_owned();
            let code = std::fs::read_to_string(&file).unwrap();
            let code: String = code.lines().filter(|l| !l.trim_start().starts_with("//")).collect::<Vec<_>>().join("\n");
            if code.contains("agent_process::Launch {") {
                panic!("{name} builds a process launch by hand, without `into_launch`");
            }
            if !["mod.rs", "start.rs"].contains(&name.as_str()) && (code.contains("start::prepare(") || spawns.iter().any(|s| code.contains(s))) {
                starting.push(name.clone());
            }
            if !spawns.iter().any(|s| code.contains(s)) || name == "mod.rs" {
                continue;
            }
            if !["start.rs", "codex.rs", "deepseek.rs", "fn2_adapter_metadata.rs"].contains(&name.as_str()) {
                panic!("{name} starts a process outside the shared start");
            }
            let guarded = code.contains(".into_launch(")
                || name == "codex.rs" && code.contains("start::prepare(")
                || name == "deepseek.rs" && code.contains("config.plan") && code.contains("LaunchPlan");
            assert!(guarded, "{name} starts a process without `into_launch`");
            checked.push(name);
        }
        checked.sort();
        // Every actor that starts a process, by name. The app's policy test
        // (`missions_project_policy_tests.rs`) reads this first list: each one
        // needs its own permission row, so a new actor must be added here.
        let mut listed = Vec::new();
        for actor in ["acp.rs", "acp_connection.rs", "claude.rs", "codex.rs", "deepseek.rs", "gemini.rs", "muse.rs", "opencode.rs", "pi.rs", "zcode.rs", "fn2_adapter_metadata.rs"] {
            listed.push(actor.to_owned());
            if ["deepseek.rs", "fn2_adapter_metadata.rs"].contains(&actor) {
                continue;
            }
            let code = std::fs::read_to_string(root.join("actors").join(actor)).unwrap();
            assert!(code.contains("start::prepare(") && !code.contains(".launch_material("), "{actor} does not start through the shared path");
        }
        listed.sort();
        starting.sort();
        assert_eq!(starting, listed, "every actor that starts a process is listed");
        for owner in ["codex.rs", "deepseek.rs", "start.rs", "fn2_adapter_metadata.rs"] {
            assert!(checked.iter().any(|c| c == owner), "{owner} was not checked: {checked:?}");
        }
    }
}
/// Existing quota policy and reservations are supplied by the admitted runtime owner.
/// Unknown usage is passed through unchanged; it is never converted to unlimited.
pub trait ModelInvocationAuthority: Send + Sync {
    fn reserve(
        &self,
        ctx: &AgentContext,
        request: &AcquireModel,
        facts: &ModelFacts,
    ) -> AgentResult<InvocationAdmission>;
}
pub enum InvocationAdmission {
    Ready(Box<dyn InvocationLease>),
    QuotaPaused(Value),
}
pub trait InvocationLease: Send + Sync {
    fn assert_current(&self) -> AgentResult<()>;
}
/// Qualified user-owned CLI or explicit third-party runtime. Its owner retains
/// program/prefix/image leases; this port never discovers or substitutes models.
pub trait QualifiedProgram: Send + Sync {
    fn base_command(&self) -> std::process::Command;
    fn assert_current(&self) -> AgentResult<()>;
}
pub trait ThirdPartyMaterialPort: Send + Sync {
    fn acquire(
        &self,
        context: &codevalanche_ai_connections::Context,
        request: &AcquireModel,
        facts: &ModelFacts,
    ) -> AgentResult<Box<dyn QualifiedProgram>>;
}

/// n10 NATIV (Maintainer: every agent works as in its own CLI, 15 Nov 2026): an
/// agent's git and npm run directly. The app adds no push block and changes
/// no PATH; only Git's sign-in window stays off.
#[cfg(test)]
mod n10_nativ_tests {
    use super::*;
    use std::process::Command;

    fn git(dir: &std::path::Path, env: &BTreeMap<String, String>, args: &[&str]) -> std::process::Output {
        Command::new("git").current_dir(dir).args(args).env_clear().envs(env).output().unwrap()
    }

    #[test]
    fn n10_nativ_an_agent_pushes_as_in_its_cli_with_no_sign_in_window() {
        let dir = tempfile::tempdir().unwrap();
        let app = dir.path().join("app");
        let mut plain: BTreeMap<String, String> = std::env::vars().filter(|(k, _)| !k.starts_with("GIT_")).collect();
        for (k, v) in [("GIT_AUTHOR_NAME", "T"), ("GIT_AUTHOR_EMAIL", "t@example.com"), ("GIT_COMMITTER_NAME", "T"), ("GIT_COMMITTER_EMAIL", "t@example.com")] {
            plain.insert(k.into(), v.into());
        }
        let (remote, real, work) = (dir.path().join("remote.git"), dir.path().join("real.git"), dir.path().join("work"));
        for bare in [&remote, &real] {
            assert!(git(dir.path(), &plain, &["init", "-q", "--bare", bare.to_str().unwrap()]).status.success());
        }
        assert!(git(dir.path(), &plain, &["init", "-q", "-b", "main", work.to_str().unwrap()]).status.success());
        assert!(git(&work, &plain, &["commit", "-q", "--allow-empty", "-m", "x"]).status.success());
        assert!(git(&work, &plain, &["remote", "add", "origin", remote.to_str().unwrap()]).status.success());
        let launch = LaunchMaterial { executable: PathBuf::from("agent"), args: vec![], cwd: work.clone(), environment: plain.clone() }
            .into_launch(app.join("codevalanche-agent-process-host"));
        assert_eq!(launch.env["GIT_TERMINAL_PROMPT"], "0", "never a Git sign-in window");
        assert_eq!(launch.env["GCM_INTERACTIVE"], "Never");
        let path = |env: &BTreeMap<String, String>| env.iter().find(|(k, _)| k.eq_ignore_ascii_case("PATH")).map(|(_, v)| v.clone());
        assert_eq!(path(&launch.env), path(&plain), "PATH is the agent's own");
        assert!(!launch.env.values().any(|v| v.to_ascii_lowercase().contains("pushinsteadof")), "no push block");
        let pushed = git(&work, &launch.env, &["push", "-q", "origin", "main"]);
        assert!(pushed.status.success(), "{}", String::from_utf8_lossy(&pushed.stderr));
        assert!(!git(&work, &plain, &["ls-remote", remote.to_str().unwrap()]).stdout.is_empty(), "the push reached the remote");
        // A repository with a URL rule pushes where git sends it, as in the CLI.
        assert!(git(&work, &plain, &["config", &format!("url.{}.pushInsteadOf", real.display()), remote.to_str().unwrap()]).status.success());
        let rewritten = git(&work, &launch.env, &["push", "-q", "origin", "main"]);
        assert!(rewritten.status.success(), "{}", String::from_utf8_lossy(&rewritten.stderr));
        assert!(!git(&work, &plain, &["ls-remote", real.to_str().unwrap()]).stdout.is_empty(), "the rewritten push reached its address");
    }
}
