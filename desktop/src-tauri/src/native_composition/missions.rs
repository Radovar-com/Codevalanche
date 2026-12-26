//! Missions v2 (Projects) composed over the native run runtime.
//!
//! The domain (`codevalanche-missions`) decides; this module is its ports:
//! agent and wake runs are in-process hosted runs (the automations path)
//! built from the coordinator's own last run; rows go into the coordinator
//! chat through the conversations store; memory notes go into the project
//! folder. A poll thread (every 2 s) drives results, wakes and the watchdog.
//!
//! Under `CODEVALANCHE_DESKTOP_RUST_MISSIONS_V2` (held) and only when the
//! run runtime composed. With either off, nothing here runs.
use codevalanche_agent_runtime::runtime::hosted_runs::HostedStartError;
use codevalanche_agent_runtime::runtime::{mission_permission, NativeRuntime, NativeToolRequest, RunScope};
use codevalanche_agent_runtime::{AgentContext, AgentError, AgentResult};
use codevalanche_missions::{
    CoordinatorTurn, Missions, MissionsError, MissionsResult, MissionsStore, Observation, Phase, Ports, Project, Role,
    RunStart,
};
use codevalanche_missions::repo_roots::{self, RepoChoice};
use codevalanche_projects::{registry, ProjectsContext};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

#[path = "missions_steer.rs"]
mod steer_binding;
#[path = "missions_requests.rs"]
mod requests;
#[path = "missions_agent_selection.rs"]
mod agent_selection;
#[cfg(test)]
#[path = "missions_kept_choices_tests.rs"]
mod kept_choices_tests;
#[path = "missions_confirmed_stop.rs"]
pub mod confirmed_stop;

#[path = "missions_wake_admission.rs"]
mod wake_admission;
#[path = "missions_restore.rs"]
mod restore;
#[path = "missions_ports.rs"]
mod engine_ports;
#[path = "missions_memory_sent.rs"]
mod memory_sent;
#[path = "missions_turn_origin.rs"]
mod turn_origin;
pub(crate) use turn_origin::turn_origin;
#[path = "missions_checkouts.rs"]
mod checkouts;
pub(super) mod migrations;
pub use migrations::{migrate_all, migrate_goals};

pub const FLAG: &str = "CODEVALANCHE_DESKTOP_RUST_MISSIONS_V2";
/// How often results, wakes and the watchdog are checked while missions are active.
pub const POLL_INTERVAL: Duration = Duration::from_secs(2);
/// Retries and reminders can become due without another write.
const MAINTENANCE_INTERVAL: Duration = Duration::from_secs(15);
/// A quiescent worker has no deadline. Never pass this to a timed OS wait.
const IDLE_POLL_INTERVAL: Duration = Duration::MAX;
static POLL_THREAD: OnceLock<std::thread::ThreadId> = OnceLock::new();
static PARKED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

static POLL_WAKE: (Mutex<bool>, std::sync::Condvar) = (Mutex::new(false), std::sync::Condvar::new());

#[test]
fn idle_mission_wait_needs_an_event_and_keeps_a_racing_signal() {
    // Isolate the process-wide coordinator signal from other shell tests.
    const CHILD: &str = "CV_IDLE_MISSION_WAIT_CHILD";
    if std::env::var_os(CHILD).is_none() {
        assert!(std::process::Command::new(std::env::current_exe().unwrap())
            .args(["idle_mission_wait_needs_an_event_and_keeps_a_racing_signal", "--nocapture"])
            .env(CHILD, "1").status().unwrap().success());
        return;
    }
    let (tx, rx) = std::sync::mpsc::channel();
    let thread = std::thread::spawn(move || {
        wait_poll(IDLE_POLL_INTERVAL);
        tx.send(()).unwrap();
    });
    assert_eq!(rx.recv_timeout(Duration::from_millis(15_500)), Err(std::sync::mpsc::RecvTimeoutError::Timeout));
    let start = std::time::Instant::now();
    wake_poll();
    rx.recv_timeout(Duration::from_secs(1)).unwrap();
    thread.join().unwrap();
    wake_poll();
    wait_poll(IDLE_POLL_INTERVAL);
    eprintln!("mission wake and pending signal: {:?}", start.elapsed());
    assert!(start.elapsed() < Duration::from_secs(1));
}

pub fn wake_poll() {
    let (lock, cvar) = &POLL_WAKE;
    let mut pending = lock.lock().unwrap_or_else(|e| e.into_inner());
    *pending = true;
    cvar.notify_all();
}

/// Waits for the next poll; whether a signal ended the wait.
fn wait_poll(duration: Duration) -> bool {
    let (lock, cvar) = &POLL_WAKE;
    let pending = lock.lock().unwrap_or_else(|e| e.into_inner());
    let mut ready = if duration == IDLE_POLL_INTERVAL {
        PARKED.store(true, std::sync::atomic::Ordering::Release);
        let ready = cvar.wait_while(pending, |p| !*p).unwrap_or_else(|e| e.into_inner());
        PARKED.store(false, std::sync::atomic::Ordering::Release);
        ready
    } else {
        cvar.wait_timeout_while(pending, duration, |p| !*p).unwrap_or_else(|e| e.into_inner()).0
    };
    std::mem::take(&mut *ready)
}
/// The key the coordinator conversation id is derived from (Node's
/// `deriveWorkspaceConversationId(workspaceId, "projects-coordinator")`).
pub const COORDINATOR_KEY: &str = "projects-coordinator";

static ENGINE: OnceLock<Arc<Missions>> = OnceLock::new();
static PORTS: OnceLock<Arc<ShellPorts>> = OnceLock::new();
/// FN-2's models feed for the resource inventory, when its owner composed.
static OWNERS: OnceLock<super::shared_owners::ShellOwners> = OnceLock::new();
/// A1a (K12.2): why the database's migrations were held at this start, if they
/// were. Shown in Projects (U1a); the app runs on at the version it has.
static MIGRATION_HOLD: OnceLock<Value> = OnceLock::new();

/// What the Projects screens show about a held migration: its text key and the
/// numbers the text may use; `None` when nothing was held.
pub fn migration_hold() -> Option<Value> {
    MIGRATION_HOLD.get().filter(|v| !v.is_null()).cloned()
}

/// The screen's form of A1a's `MigrationHold`: never its technical detail.
pub(crate) fn migration_hold_view(hold: &codevalanche_store::MigrationHold) -> Value {
    json!({"textKey": hold.code.message_key(), "schemaVersion": hold.schema_version, "heldVersions": hold.held_versions,
        "freeBytes": hold.free_bytes, "neededBytes": hold.needed_bytes})
}
/// What each coordinator conversation was last sent of the project memory
/// (`text::memory_for_turn`). After a restart it is empty, so the first turn
/// carries the memory again.
static MEMORY_SENT: OnceLock<Mutex<HashMap<String, codevalanche_missions::text::MemorySent>>> = OnceLock::new();

/// The composed shell ports (run observation for the routes).
pub fn ports() -> Option<Arc<ShellPorts>> {
    PORTS.get().cloned()
}

/// The composed engine, when this process owns Missions.
pub fn engine() -> Option<Arc<Missions>> {
    ENGINE.get().cloned()
}

/// The workspace's coordinator conversation id.
pub fn coordinator_conversation(workspace_id: &str) -> String {
    codevalanche_agent_runtime::http::runs::admission_receipt::derive_conversation_id(workspace_id, COORDINATOR_KEY)
}

/// Whether a run is a wake Missions started in a project's coordinator
/// conversation. A wake takes no folder turn, so the owner's conversations in
/// the same folder never wait behind it (it has no Undo of its own).
pub fn is_wake_run(run_id: &str, workspace_id: &str, conversation_id: &str) -> bool {
    run_id.starts_with(MISSIONS_RUN) && conversation_id == coordinator_conversation(workspace_id)
}

/// Whether a run in `scope` is a coordinator run Missions serves.
pub fn is_coordinator(scope: &RunScope) -> bool {
    ENGINE.get().is_some() && scope.conversation_id == coordinator_conversation(&scope.workspace_id)
}

pub(super) fn project_full_access(scope: &RunScope) -> bool {
    let Some(engine) = ENGINE.get() else { return false };
    let Ok(Some(project)) = engine.store.project(&scope.workspace_id) else { return false };
    project.settings.local_access
        && project.lifecycle == codevalanche_missions::Lifecycle::Active
        && project.tenant_id == scope.tenant_id
        && project.owner_id == scope.actor_id
        && (project.coordinator_conversation_id == scope.conversation_id
            || matches!(engine.store.agent_by_conversation(&scope.workspace_id, &scope.conversation_id), Ok(Some(_))))
}

pub(crate) fn now_ms() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

fn hex(input: &str, n: usize) -> String {
    let digest = Sha256::digest(input.as_bytes());
    digest.iter().map(|b| format!("{b:02x}")).collect::<String>()[..n].to_owned()
}

/// The database file: `<profile>/codevalanche-store/codevalanche.db`.
pub fn database_path(profile: &Path) -> PathBuf {
    profile.join("codevalanche-store").join("codevalanche.db")
}

// ---------------------------------------------------------------- permission

/// The autonomy modes, fewest rights first (S2.2): `controlled` < `automatic`
/// < `autonomous`.
pub const MODES: [&str; 3] = ["controlled", "automatic", "autonomous"];

/// A mode's place in [`MODES`]; `None` for an unknown or malformed mode,
/// which never gets any profile (it is refused, as before).
fn mode_rank(mode: &str) -> Option<usize> {
    MODES.iter().position(|m| *m == mode)
}

/// The native profiles the app sets for each mode, one row per actor whose
/// tool has them. Every other actor that starts an agent process (the list of
/// `every_actor_starts_its_process_through_the_push_guard`,
/// `codevalanche-agent-runtime/src/ports.rs`, S3a.4) is named in
/// [`ACTORS_WITHOUT_SELECTABLE_PROFILES`]: the runtime handles project grants. Harness ids
/// come from `codevalanche_ai_connections::harness`; this file does not restate them.
pub struct ActorProfiles {
    pub actor: &'static str,
    pub harness_id: &'static str,
    pub profiles: &'static [(&'static str, &'static str)],
}

pub const ACTOR_PROFILES: &[ActorProfiles] = &[
    ActorProfiles { actor: "claude", harness_id: "claude-code", profiles: &[("controlled", "default"), ("automatic", "auto"), ("autonomous", "bypassPermissions")] },
    ActorProfiles { actor: "codex", harness_id: "codex", profiles: &[("controlled", ":read-only"), ("automatic", ":workspace"), ("autonomous", ":danger-full-access")] },
    ActorProfiles { actor: "zcode", harness_id: "zcode", profiles: &[("controlled", "build"), ("autonomous", "yolo")] },
    ActorProfiles { actor: "gemini", harness_id: "gemini-cli", profiles: &[("autonomous", "yolo")] },
];

/// Actors without selectable profiles. Projects grant their level at launch.
pub const ACTORS_WITHOUT_SELECTABLE_PROFILES: &[&str] = &["acp", "acp_connection", "deepseek", "muse", "opencode", "pi"];

fn row_profile(table: &[ActorProfiles], harness_id: &str, mode: &str) -> Option<&'static str> {
    table
        .iter()
        .find(|row| row.harness_id == harness_id)?
        .profiles
        .iter()
        .find(|(m, _)| *m == mode)
        .map(|(_, profile)| *profile)
}

/// `semanticMode` of `_projectsAutonomyNativePolicy.ts`, inverted: the native
/// profile a harness runs for an autonomy mode. `None` when the harness has no
/// profile with that meaning (it then runs its own default).
pub fn autonomy_profile(harness_id: &str, mode: &str) -> Option<&'static str> {
    row_profile(ACTOR_PROFILES, harness_id, mode)
}

/// What a harness runs for a mode.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProfileDecision {
    /// The mode it runs, `None` for a mode that is not one of the app's.
    pub mode: Option<&'static str>,
    /// Its profile for exactly that mode; `None`: its own default.
    pub profile: Option<&'static str>,
}

/// n10 A1-R1 (K3.1, K3.3): the tasks a conversation's parked sessions still
/// report. `None` (the harness cannot say: `background_observable: false`)
/// without the ledger or without a parked session of that conversation.
pub(crate) fn conversation_tasks(
    ledger: Option<&codevalanche_agent_runtime::actors::parked::NativeParkedLedger>,
    conversation_id: &str,
) -> Option<u64> {
    ledger?.tasks_of_conversation(conversation_id).map(|n| n as u64)
}

/// The coordinator's harness: the template's model choice, then its
/// permission envelope.
fn coordinator_harness_of(template: &Value) -> Option<&str> {
    template["modelChoice"]["harnessId"]
        .as_str()
        .filter(|h| !h.is_empty())
        .or_else(|| template["nativePermission"]["contractId"].as_str().filter(|h| !h.is_empty()))
}

/// n10-NATIV (Maintainer, 15 Nov 2026): the mode chosen for the agent, run as its
/// tool runs it: the tool's profile for exactly that mode, or none (the
/// tool's own default, no flag from the app). Never lowered, never refused,
/// no card. A mode that is not one of the app's (malformed data) still starts
/// nothing.
pub fn native_decision(harness_id: &str, mode: &str) -> ProfileDecision {
    let mode = mode_rank(mode).map(|rank| MODES[rank]);
    ProfileDecision { mode, profile: mode.and_then(|m| row_profile(ACTOR_PROFILES, harness_id, m)) }
}

/// n10-NATIV: the permission of a tool the app sets no profile for: its own
/// envelope when the template carries one for it, otherwise none (its own
/// default), never another tool's.
fn own_permission(template: &Value, harness_id: &str) -> Value {
    let own = &template["nativePermission"];
    if own["contractId"] == harness_id { own.clone() } else { Value::Null }
}

/// The modes the models list counts a tool as able to run. n10-NATIV: every
/// tool runs every mode its own way (its profile, or its own default), so no
/// model is left out for want of a profile.
pub(crate) fn inventory_modes(_harness_id: &str) -> Vec<&'static str> {
    MODES.to_vec()
}

/// The decision for an agent of `project` started from `template`.
pub fn agent_profile(project: &Project, template: &Value) -> ProfileDecision {
    native_decision(template["modelChoice"]["harnessId"].as_str().unwrap_or(""), effective_agent_autonomy(project))
}

/// `createCodevalancheNativePermissionFromCatalog`'s shape for a profile.
pub fn native_permission(harness_id: &str, profile: &str) -> Option<Value> {
    let native = match harness_id {
        "claude-code" => json!({"permissionMode": profile}),
        "codex" => json!({"permissions": profile}),
        "zcode" => json!({"mode": profile}),
        "gemini-cli" => json!({"approvalMode": profile}),
        _ => return None,
    };
    Some(json!({"contractId": harness_id, "value": profile, "native": native}))
}

/// A harness's permission for an autonomy mode (Controlled when none is
/// given): its profile for exactly that mode, `None` for its own default.
pub fn agent_permission(harness_id: &str, autonomy_mode: Option<&str>) -> Option<Value> {
    native_permission(harness_id, autonomy_profile(harness_id, autonomy_mode.unwrap_or("controlled"))?)
}

/// n10-NATIV (Maintainer, 15 Nov 2026, "Da, toți pe full"): in a project with an
/// authorized folder the Coordinator and every agent run full access in their
/// own tool (Claude bypassPermissions, Codex :danger-full-access, Gemini CLI
/// and ZCode yolo, dedicated project grants for the others). Without one: the project's
/// policy, else Controlled; chat-only and malformed policies keep the
/// restricted fallback instead of gaining access.
pub(crate) fn effective_agent_autonomy(project: &Project) -> &str {
    codevalanche_missions::views::agents_access(project)
}

/// Maintainer, 8 Dec 2026 ("an experience like in Claude": no level chip on the
/// Coordinator or on the agents it starts): the Coordinator runs the
/// project's level (full in a project with an authorized folder, 15 Nov),
/// whatever mode its conversation kept from the chip it had from 17 Nov.
/// That level is written to its conversation, so every reader of the
/// conversation says what runs. `None`: a chat-only project, left as sent.
pub(crate) fn keep_coordinator_level(projects: &ProjectsContext, scope_workspace: &str, conversation_id: &str, project: &Project, input: &Value) -> Option<String> {
    if !project.settings.local_access {
        return None;
    }
    let harness = coordinator_harness_of(input)?;
    let mode = agent_permission(harness, Some(effective_agent_autonomy(project)))?["value"].as_str()?.to_owned();
    let conversations = codevalanche_conversations::Context::new(projects.clone());
    let row = codevalanche_conversations::conversations::get(&conversations, scope_workspace, conversation_id).ok().flatten();
    let written = row.as_ref().and_then(|r| r["permissionMode"].as_str()) == Some(mode.as_str());
    if !written
        && codevalanche_conversations::conversations::update(&conversations, scope_workspace, conversation_id, &json!({"permissionMode": mode})).is_err()
    {
        // The conversation may say an older level for a moment; the turn
        // still runs the project's.
        eprintln!("missions_coordinator_mode_unwritten workspace={scope_workspace}");
    }
    Some(mode)
}

/// The canonical coordinator runs the project's mode, as its tool runs it:
/// its profile, the dedicated project grant, or its own default, never
/// another tool's envelope. Never accepts a native approval on the owner's
/// behalf.
pub(super) fn apply_coordinator_access(project: &Project, input: &mut Value) {
    // Maintainer, 24 Nov 2026 ("like the Claude project coordinator"): the
    // Coordinator has no tool that changes the project's files or runs a
    // command, on every one of its turns; the runtime withholds them
    // (`native_plans::coordinates_only`). Changes go to its agents.
    input["coordinatorAccess"] = json!("coordinate");
    if !project.settings.local_access {
        return;
    }
    // Maintainer, 8 Dec 2026: no chip on the Coordinator; it runs the project's
    // level (full, 15 Nov), never one sent or kept from the chip of 17 Nov.
    // A turn prepared by a build before that may still carry the chip's key.
    if let Some(map) = input.as_object_mut() {
        map.remove("__coordinatorMode");
    }
    if let Some(harness) = coordinator_harness_of(input).map(str::to_owned) {
        input["nativePermission"] = match agent_permission(&harness, Some(effective_agent_autonomy(project))) {
            Some(permission) => permission,
            None => mission_permission(&harness).unwrap_or_else(|| own_permission(input, &harness)),
        };
    }
    let folders = agent_folders(project, input);
    if !folders.is_empty() || input["executionContext"]["additionalFolderPaths"].is_array() {
        if !input["executionContext"].is_object() {
            input["executionContext"] = json!({"environment": null});
        }
        input["executionContext"]["additionalFolderPaths"] = json!(folders);
    }
}

/// Adds `line` to `dir/file` (the coordinator's project memory) through
/// the one memory service (K11.1, `codevalanche_missions::memory`): one
/// write at a time, an unreadable file never replaced, rotation at 200 KiB.
fn append_memory_line(dir: &Path, file: &str, line: &str) -> MissionsResult<()> {
    codevalanche_missions::memory::append_line_in(dir, file, line, now_ms()).map(|_| ())
}

// ---------------------------------------------------------------- the ports

/// n10 D1.5: the environment of a check command, as an agent's: the app's
/// own without what Codevalanche holds (`final_environment`, no provider
/// credential selected) and, as for agents, no Git sign-in window; a push is
/// never blocked (the git guard is deleted, NATIV B2-curat; on "ask" the
/// owner approved the exact command text, RV3 F2).
pub(crate) fn check_environment_from(source: codevalanche_agent_runtime::provider_routes::env::Env) -> Vec<(String, String)> {
    let mut env = codevalanche_agent_runtime::provider_routes::env::final_environment(false, &source, &[]);
    codevalanche_agent_process::git_env::no_git_sign_in_window(&mut env);
    env.into_iter().collect()
}

#[cfg(test)]
mod check_environment_tests {
    #[test]
    fn a_check_command_never_gets_a_push_block_or_a_sign_in_window() {
        let source = [("PATH", "/usr/bin"), ("HOME", "/home/o")].iter().map(|(k, v)| (k.to_string(), v.to_string())).collect();
        let env: std::collections::BTreeMap<String, String> = super::check_environment_from(source).into_iter().collect();
        assert_eq!(env.get("GIT_TERMINAL_PROMPT").map(String::as_str), Some("0"));
        assert_eq!(env.get("GCM_INTERACTIVE").map(String::as_str), Some("Never"));
        assert_eq!(env.get("PATH").map(String::as_str), Some("/usr/bin"), "the agents' PATH");
        assert!(!env.values().any(|v| v.contains("pushInsteadOf")), "no push block: {env:?}");
        assert!(!env.contains_key("GIT_CONFIG_COUNT"), "{env:?}");
    }
}

pub struct ShellPorts {
    pub runtime: Arc<NativeRuntime>,
    pub base: ProjectsContext,
    checkout_settings_path: Option<String>,
    turn_errors: Mutex<HashMap<String, String>>,
    changed: Mutex<HashMap<String, u64>>,
}

impl ShellPorts {
    pub(crate) fn context(&self, project: &Project, prefix: &str) -> AgentContext {
        let now = super::agents_automations::now_iso();
        let mut projects = self.base.clone();
        projects.tenant_id = project.tenant_id.clone();
        projects.owner_id = project.owner_id.clone();
        projects.now = now.clone();
        AgentContext { projects, request_id: format!("{prefix}_{}", uuid::Uuid::new_v4().simple()), now }
    }

    fn conversations(&self, project: &Project) -> codevalanche_conversations::Context {
        codevalanche_conversations::Context::new(self.context(project, "req_missions").projects)
    }

    /// A conversation's title as the sidebar shows it.
    pub fn conversation_title(&self, project: &Project, conversation_id: &str) -> Option<String> {
        self.conversation_title_in(&project.tenant_id, &project.owner_id, &project.workspace_id, conversation_id)
    }

    /// The same, for any conversation by its account and folder (PC
    /// resources name a run by its conversation's title).
    pub fn conversation_title_in(&self, tenant_id: &str, owner_id: &str, workspace_id: &str, conversation_id: &str) -> Option<String> {
        let mut projects = self.base.clone();
        projects.tenant_id = tenant_id.to_owned();
        projects.owner_id = owner_id.to_owned();
        projects.now = super::agents_automations::now_iso();
        let context = codevalanche_conversations::Context::new(projects);
        let row = codevalanche_conversations::conversations::get(&context, workspace_id, conversation_id).ok()??;
        row["title"].as_str().map(str::trim).filter(|t| !t.is_empty()).map(str::to_owned)
    }

    /// n10 F3 (d), K11.1: the base whose `docs/project-memory/` holds the
    /// project's memory (the repository when it already keeps one, else the
    /// app's data folder), and the project's folder.
    pub(crate) fn memory_base(&self, project: &Project) -> MissionsResult<(PathBuf, PathBuf)> {
        let root = self.root(project)?;
        // 1.1.73.9 (retest 23 Nov, R4): the engine's own context belongs to no
        // account (`local-dev`), so it listed none of the owner's projects, found
        // no other project on the Creator folder and wrote the probe's
        // agents-log into Creator's memory. The project's own account lists them.
        let owner = memory_owner(&self.memory_owner_context(project), &root);
        Ok((codevalanche_missions::memory::base_for_owner(&root, &self.base.profile_dir, &project.workspace_id, owner.as_deref()), root))
    }

    /// The listing that picks a shared folder's memory owner: the project's own
    /// account, never the engine's base context.
    pub(crate) fn memory_owner_context(&self, project: &Project) -> codevalanche_projects::ProjectsContext {
        self.context(project, "req_missions_memory").projects
    }

    fn root(&self, project: &Project) -> MissionsResult<PathBuf> {
        let ctx = self.context(project, "req_missions_root");
        let manifest = registry::read_manifest(&ctx.projects, &project.workspace_id)
            .map_err(|e| MissionsError::new(e.status, "missions_workspace_unavailable", e.message))?;
        ctx.projects.root(&manifest).map_err(|e| MissionsError::new(e.status, "missions_workspace_unavailable", e.message))
    }

    /// The turn error a hosted start reported for `run_id`, if any.
    pub fn turn_error(&self, run_id: &str) -> Option<String> {
        self.turn_errors.lock().unwrap_or_else(|p| p.into_inner()).get(run_id).cloned()
    }

    /// The change counter the attention stream and views read.
    pub fn revision(&self, workspace_id: &str) -> u64 {
        self.changed.lock().unwrap_or_else(|p| p.into_inner()).get(workspace_id).copied().unwrap_or(0)
    }

    /// The coordinator's harness (from its last run), for the autonomy modes.
    pub fn coordinator_harness(&self, project: &Project) -> Option<String> {
        self.template(project).ok()?["modelChoice"]["harnessId"].as_str().map(str::to_owned)
    }

    /// Whether the project folder is a Git repository with a commit (Node's
    /// `worktreesSupported`).
    pub fn has_head(&self, project: &Project) -> bool {
        self.root(project).is_ok_and(|root| codevalanche_projects::git::run(&root, &["rev-parse", "--verify", "HEAD"]).is_ok())
    }

    /// Whether the coordinator's latest run is still working.
    pub fn coordinator_working(&self, project: &Project) -> bool {
        project
            .coordinator_run_id
            .as_deref()
            .and_then(|run| self.observe(run))
            .is_some_and(|o| matches!(o.phase, Phase::Running | Phase::Waiting | Phase::QuotaPaused))
    }

    /// The sidebar card (`coordinatorSummary` in the workspace manifest),
    /// written only when it changed. Best effort: a card never blocks work.
    pub fn publish_summary(&self, project: &Project) {
        let Some(engine) = ENGINE.get() else { return };
        let (Ok(Some(project)), Ok(agents)) = (engine.store.project(&project.workspace_id), engine.store.agents(&project.workspace_id)) else {
            return;
        };
        let agents = engine.agents_shown(agents);
        let summary = codevalanche_missions::views::summary(&project, &agents, self.coordinator_working(&project));
        let ctx = self.context(&project, "req_missions_summary");
        let _ = registry::set_coordinator_summary(&ctx.projects, &project.workspace_id, Some(&summary));
    }

    /// The `external_agent.run` input of the coordinator's last run: model,
    /// harness, effort, permission.
    pub(super) fn template(&self, project: &Project) -> MissionsResult<Value> {
        let run = project.coordinator_run_id.as_deref().ok_or_else(|| {
            MissionsError::conflict("missions_coordinator_unknown", "The coordinator has not run yet in this project.")
        })?;
        let view = self
            .runtime
            .hosted_run_view(run)
            .ok()
            .flatten()
            .ok_or_else(|| MissionsError::conflict("missions_coordinator_unknown", "The coordinator's last run is not in the journal."))?;
        let input = view.state["toolCalls"]
            .as_array()
            .and_then(|calls| calls.iter().rev().find(|c| c["capabilityId"] == "external_agent.run"))
            .map(|c| c["input"].clone())
            .filter(Value::is_object)
            .ok_or_else(|| MissionsError::conflict("missions_coordinator_unknown", "The coordinator's last run has no model turn."))?;
        let mut template = input;
        template["__rootRef"] = view.state["workspace"]["rootRef"].clone();
        apply_target(project, &mut template);
        Ok(template)
    }

    /// The project folder.
    pub fn workspace_root(&self, project: &Project) -> MissionsResult<PathBuf> {
        self.root(project)
    }

    pub fn attention_rows(&self, project: &Project, agent: &codevalanche_missions::Agent) -> Option<codevalanche_missions::views::AttentionRows> {
        self.project_requests(project, agent, |events, state, root, redact| {
            codevalanche_missions::views::attention_rows(events, state, root, redact,
                &codevalanche_agent_runtime::http::runs::known_approval_scope)
        })
    }

    /// The resource inventory for the caller (`resources=1` and a restart's
    /// `selection`): FN-2's models feed, rows Missions can run marked so.
    pub fn resources(
        &self,
        session: &crate::proxy::http_ingress::session::AdmittedSession,
        workspace_id: &str,
        project: Option<&Project>,
    ) -> Result<(String, Vec<codevalanche_missions::resources::Entry>), (u16, Value)> {
        let owners = OWNERS.get().ok_or_else(|| (409, json!({"ok": false, "error": "projects_resource_read_failed"})))?;
        let feed = owners.models_for_caller(Some(session), now_ms(), true).map_err(|refusal| (refusal.status, refusal.body))?;
        let scope = json!({"tenantId": session.tenant_id, "principalId": session.user_id, "projectId": workspace_id});
        let mode = project.map(effective_agent_autonomy).unwrap_or("controlled");
        let modes = |harness: &str| inventory_modes(harness);
        Ok(codevalanche_missions::resources::inventory(&scope, &feed, mode, &modes))
    }
}

/// A "Restart with another model" choice replaces the coordinator's model,
/// tool and options in every run Missions starts; a new tool gets the
/// permission profile of the project's autonomy mode.
pub fn apply_target(project: &Project, template: &mut Value) {
    let Some(target) = project.settings.coordinator_target.as_ref() else { return };
    let before = template["modelChoice"]["harnessId"].clone();
    template["selectedModelId"] = target["selectedModelId"].clone();
    template["modelChoice"] = target["modelChoice"].clone();
    for key in ["reasoningEffort", "nativeParameter"] {
        match target.get(key) {
            Some(value) => template[key] = value.clone(),
            None => {
                if let Some(map) = template.as_object_mut() {
                    map.remove(key);
                }
            }
        }
    }
    if template["modelChoice"]["harnessId"] != before {
        let harness = template["modelChoice"]["harnessId"].as_str().unwrap_or("").to_owned();
        template["nativePermission"] = agent_permission(&harness, Some(effective_agent_autonomy(project))).unwrap_or(Value::Null);
    }
}

/// Accept the exact work folder and the recorded copy root carried by older
/// requests. The runtime normalizes the latter before it journals the tool.
pub fn admits_checkout(scope: &RunScope, folder: &Path) -> bool {
    let Ok(Some(assigned)) = recorded_execution_folder(scope) else { return false };
    codevalanche_projects::fs::assert_physical_directory(folder).is_ok()
        && dunce::canonicalize(folder).is_ok_and(|p| p == assigned.cwd || p == assigned.checkout)
}

fn checkout_error(error: MissionsError) -> AgentError {
    AgentError::new(error.status, error.code, error.message)
}

pub(crate) fn checkout_unavailable() -> AgentError {
    AgentError::new(409, "missions_checkout_invalid", "The worker's checkout is unavailable.")
}

fn recorded_worker(scope: &RunScope) -> AgentResult<Option<(&'static Missions, Project, codevalanche_missions::Agent)>> {
    let Some(engine) = ENGINE.get() else { return Ok(None) };
    let Some(agent) = engine.store.agent_by_conversation(&scope.workspace_id, &scope.conversation_id)
        .map_err(checkout_error)? else { return Ok(None) };
    let project = engine.store.project(&scope.workspace_id).map_err(checkout_error)?
        .filter(|p| p.tenant_id == scope.tenant_id && p.owner_id == scope.actor_id)
        .ok_or_else(checkout_unavailable)?;
    Ok(Some((engine, project, agent)))
}

fn worker_checkout(engine: &Missions, project: &Project, agent: &codevalanche_missions::Agent, root: &Path) -> AgentResult<Option<PathBuf>> {
    let Some(folder) = agent.worktree_path.as_deref().map(Path::new) else { return Ok(None) };
    if !agent_checkout(engine, project, agent, folder, root) {
        return Err(checkout_unavailable());
    }
    dunce::canonicalize(folder).map(Some).map_err(|_| checkout_unavailable())
}

/// The worker's persisted, workspace-scoped checkout, if it has one.
pub(crate) fn recorded_worker_checkout(scope: &RunScope) -> AgentResult<Option<PathBuf>> {
    let Some((engine, project, agent)) = recorded_worker(scope)? else { return Ok(None) };
    worker_checkout(engine, &project, &agent, &scope.workspace_root)
}

#[derive(Clone, PartialEq, Eq, serde::Serialize)]
pub(crate) struct WorkerExecutionFolder {
    pub(crate) checkout: PathBuf,
    pub(crate) cwd: PathBuf,
    git_admin: PathBuf,
    branch_or_detached_head: String,
    checkout_id: Value,
    cwd_id: Value,
    git_admin_id: Value,
}

impl WorkerExecutionFolder {
    /// Where the agent writes: the checkout, its working folder and its Git admin folder, each by
    /// identity. The branch is not part of it: an agent may switch branches inside its own worktree
    /// (Maintainer's comparison probe, 22 Nov 2026), and the same process keeps writing to the same place.
    /// Its next prompt must still reach it; the turn proof keeps the branch.
    pub(crate) fn same_place(&self, other: &Self) -> bool {
        self.checkout == other.checkout
            && self.cwd == other.cwd
            && self.git_admin == other.git_admin
            && self.checkout_id == other.checkout_id
            && self.cwd_id == other.cwd_id
            && self.git_admin_id == other.git_admin_id
    }

    pub(crate) fn legacy_detached_proof_input(&self) -> Option<Self> {
        if self.branch_or_detached_head != "detached" {
            return None;
        }
        let head = std::fs::read_to_string(self.git_admin.join("HEAD")).ok()?;
        let commit = head.trim_end();
        detached_commit(commit).then(|| Self {
            branch_or_detached_head: commit.to_owned(),
            ..self.clone()
        })
    }
}

fn detached_commit(head: &str) -> bool {
    matches!(head.len(), 40 | 64) && head.bytes().all(|byte| byte.is_ascii_hexdigit())
}

pub(crate) fn recorded_execution_folder(scope: &RunScope) -> AgentResult<Option<WorkerExecutionFolder>> {
    let Some((engine, project, agent)) = recorded_worker(scope)? else { return Ok(None) };
    let Some(checkout) = worker_checkout(engine, &project, &agent, &scope.workspace_root)? else { return Ok(None) };
    let work = engine.work_folder(&project, &agent).ok_or_else(checkout_unavailable)?;
    let work = Path::new(&work);
    let cwd_id = registry::capture_folder_identity(work).ok_or_else(checkout_unavailable)?;
    let cwd = turn_folder(checkout.clone(), Some(work.to_owned()));
    if !cwd.starts_with(&checkout) {
        return Err(checkout_unavailable());
    }
    // Bind the branch or detached mode. A commit can advance HEAD within
    // the same worktree without changing where the process writes.
    let marker = codevalanche_projects::fs::checked_path(&checkout, ".git", false)
        .and_then(|path| dunce::canonicalize(path).map_err(Into::into))
        .map_err(|_| checkout_unavailable())?;
    let pointer = std::fs::read_to_string(&marker).map_err(|_| checkout_unavailable())?;
    let admin_path = pointer.trim_end().strip_prefix("gitdir: ").ok_or_else(checkout_unavailable)?;
    let git_admin = dunce::canonicalize(checkout.join(admin_path)).map_err(|_| checkout_unavailable())?;
    let git_admin_id = registry::capture_folder_identity(&git_admin).ok_or_else(checkout_unavailable)?;
    let backlink = std::fs::read_to_string(git_admin.join("gitdir")).map_err(|_| checkout_unavailable())?;
    if dunce::canonicalize(git_admin.join(backlink.trim_end())).ok().as_ref() != Some(&marker) {
        return Err(checkout_unavailable());
    }
    let head = std::fs::read_to_string(git_admin.join("HEAD")).map_err(|_| checkout_unavailable())?;
    let head = head.trim_end();
    let branch_or_detached_head = if head.strip_prefix("ref: ").is_some_and(|name| !name.is_empty()) {
        head.to_owned()
    } else if detached_commit(head) {
        "detached".into()
    } else {
        return Err(checkout_unavailable());
    };
    let checkout_id = registry::capture_folder_identity(&checkout).ok_or_else(checkout_unavailable)?;
    Ok(Some(WorkerExecutionFolder { checkout, cwd, git_admin, branch_or_detached_head, checkout_id, cwd_id, git_admin_id }))
}

/// Resolve the same folder used by delegation, creating the worker's own
/// copy on first direct use if Missions' existing policy calls for it.
pub(crate) fn assigned_work_folder(scope: &RunScope) -> AgentResult<Option<PathBuf>> {
    let Some((engine, _, agent)) = recorded_worker(scope)? else { return Ok(None) };
    if agent.worktree_path.is_none() {
        match engine.checkout_for_owner_turn(&scope.workspace_id, &agent.agent_id).map_err(checkout_error)? {
            Ok(None) => return Ok(None),
            Ok(Some(_)) => {}
            Err(reason) => return Err(AgentError::new(409, "missions_checkout_invalid", reason)),
        }
    }
    Ok(recorded_execution_folder(scope)?.map(|folder| folder.cwd))
}

fn turn_folder(checkout: PathBuf, work: Option<PathBuf>) -> PathBuf {
    match work {
        Some(work) => dunce::canonicalize(&work).unwrap_or(work),
        None => checkout,
    }
}

/// `folder` names the recorded checkout, a real folder (not a link)
/// directly under `<root>/.creator-worktrees/`.
pub fn is_checkout(recorded: &Path, folder: &Path, root: &Path) -> bool {
    let real = |p: &Path| std::fs::canonicalize(p).ok();
    let (Some(folder_real), Some(recorded_real), Some(root_real)) = (real(folder), real(recorded), real(root)) else {
        return false;
    };
    let linked = std::fs::symlink_metadata(folder).map(|m| m.file_type().is_symlink()).unwrap_or(true);
    !linked && folder_real == recorded_real && folder_real.is_dir() && folder_real.parent() == Some(root_real.join(".creator-worktrees").as_path())
}

/// Both layouts require the agent's persisted identity. The managed layout
/// additionally verifies Git administration/backlinks against its repository.
fn agent_checkout(engine: &Missions, project: &Project, agent: &codevalanche_missions::Agent, folder: &Path, root: &Path) -> bool {
    let Some(recorded) = agent.worktree_path.as_deref().map(Path::new) else { return false };
    if is_checkout(recorded, folder, root) { return true }
    let Some(ports) = PORTS.get() else { return false };
    let ctx = ports.context(project, "req_missions_checkout");
    let Ok(manifest) = registry::read_manifest(&ctx.projects, &project.workspace_id) else { return false };
    let Ok(project_root) = ctx.projects.root(&manifest) else { return false };
    if std::fs::canonicalize(root).ok().zip(std::fs::canonicalize(project_root).ok()).is_none_or(|(a,b)| a != b) { return false }
    let expected = codevalanche_projects::git::owned_worktree_path(&ctx.projects, &manifest, &agent.conversation_id);
    if expected != recorded || std::fs::canonicalize(recorded).ok().zip(std::fs::canonicalize(folder).ok()).is_none_or(|(a,b)| a != b) { return false }
    // R4-P4 (1.1.69.8): the agent's own repository (a repo-b nested in a
    // project folder that is not one), not the project folder's choice.
    let RepoChoice::Repo { root: repo, .. } = ports.repo_choice(&engine.agent_project(project, &agent.agent_id)) else { return false };
    codevalanche_projects::git::registered_worktree(&repo, recorded)
}

/// Keeps the tokens every run of a project reported when its turn ended, the
/// owner's own conversations too (the Usage view and the Coordinator's share
/// of the project). The row is written on its own thread, so a busy Missions
/// store never holds up the run that reported it.
pub fn record_usage(scope: &RunScope, request: &codevalanche_agent_runtime::runtime::NativeToolRequest, usage: Option<&Value>) {
    let Some(record) = usage_record(scope, &request.run_id, request.input["selectedModelId"].as_str(), usage, now_ms()) else { return };
    // The same run is launched again after its question is answered or its limit resets, and counts from zero.
    let replay = request.quota_replay.as_ref().map(|replay| &replay.checkpoint);
    let launch = (request.user_question_resume.is_some() || replay.is_some()).then(|| json!([request.user_question_resume, replay]).to_string());
    static WRITER: OnceLock<Option<std::sync::mpsc::Sender<UsageTold>>> = OnceLock::new();
    let writer = WRITER.get_or_init(|| {
        usage_writer(|(record, launch): &UsageTold| {
            if let Some(engine) = ENGINE.get() {
                let _ = engine.record_run_usage(record, launch.as_deref());
            }
        })
    });
    if let Some(writer) = writer {
        let _ = writer.send((record, launch));
    }
}

/// A run's reported tokens, and what a launch after its first went on from.
type UsageTold = (codevalanche_missions::UsageRecord, Option<String>);

/// The row a run's reported tokens make; `None` when it reported none.
pub(super) fn usage_record(scope: &RunScope, run_id: &str, model_id: Option<&str>, usage: Option<&Value>, at_ms: i64) -> Option<codevalanche_missions::UsageRecord> {
    let (input, output, cache_read, cache_write, total) = codevalanche_missions::usage::of_turn(usage?)?;
    Some(codevalanche_missions::UsageRecord {
        run_id: run_id.to_owned(),
        workspace_id: scope.workspace_id.clone(),
        conversation_id: scope.conversation_id.clone(),
        model_id: model_id.filter(|m| !m.is_empty()).map(str::to_owned),
        input,
        output,
        cache_read,
        cache_write,
        total,
        recorded_at_ms: at_ms,
    })
}

/// One thread that writes usage rows in the order they came.
fn usage_writer<T: Send + 'static>(write: impl Fn(&T) + Send + 'static) -> Option<std::sync::mpsc::Sender<T>> {
    let (sender, receiver) = std::sync::mpsc::channel::<T>();
    std::thread::Builder::new()
        .name("missions-usage".into())
        .spawn(move || {
            for record in receiver {
                write(&record);
            }
        })
        .ok()?;
    Some(sender)
}

/// The project a run belongs to (its workspace's row).
fn project_of_run(state: &Value) -> Option<Project> {
    let workspace = state["workspace"]["id"].as_str()?;
    ENGINE.get()?.store.project(workspace).ok().flatten()
}

/// The server run id of a start key (a replayed start finds the same run).
/// The prefix of every run Missions starts (`run_id_for`).
pub const MISSIONS_RUN: &str = "run_missions_";

pub fn run_id_for(key: &str) -> String {
    format!("{MISSIONS_RUN}{}", hex(key, 32))
}

/// The `start_run` and `request_tool` payloads of a Missions run, from the
/// coordinator's template.
pub fn payloads(project: &Project, template: &Value, start: &RunStart) -> MissionsResult<(Value, Value)> {
    let decision = (start.role == Role::Agent).then(|| agent_profile(project, template));
    payloads_with(project, template, start, decision)
}

/// `payloads` with the agent's profile decision already made (`None` for
/// the Coordinator).
fn payloads_with(project: &Project, template: &Value, start: &RunStart, decision: Option<ProfileDecision>) -> MissionsResult<(Value, Value)> {
    let root_ref = template["__rootRef"].as_str().unwrap_or("").to_owned();
    let root = root_ref.strip_prefix("local:").unwrap_or("").to_owned();
    let choice = template["modelChoice"].clone();
    let harness = choice["harnessId"].as_str().unwrap_or("").to_owned();
    let model = template["selectedModelId"].clone();
    let permission = match start.role {
        Role::Coordinator => template["nativePermission"].clone(),
        Role::Agent => match (decision.as_ref().and_then(|d| d.profile), decision.as_ref().and_then(|d| d.mode)) {
            (None, Some(_)) if project.settings.local_access =>
                mission_permission(&harness).unwrap_or_else(|| own_permission(template, &harness)),
            (None, Some(_)) => own_permission(template, &harness),
            (Some(profile), Some(_)) => native_permission(&harness, profile).unwrap_or(Value::Null),
            // A mode that is not one of the app's (malformed data) starts nothing.
            (_, None) => {
                let mode = effective_agent_autonomy(project);
                return Err(MissionsError::conflict(
                    "projects_autonomy_mode_unsupported",
                    format!("This project's autonomy mode \"{mode}\" is not one the app knows. The owner can choose another autonomy mode."),
                ));
            }
        },
    };
    let run_id = run_id_for(&start.key);
    // A Coordinator on Automatic names no model, and its runs carry no such
    // field: the runtime refuses an Automatic run that has one, even empty.
    let with_model = |mut fields: Value| { if !model.is_null() { fields["selectedModelId"] = model.clone(); } fields };
    let mut engine = with_model(json!({"source": "manual"}));
    let effort = template["reasoningEffort"].as_str().filter(|s| !s.is_empty()).map(str::to_owned);
    if let Some(effort) = &effort {
        engine["reasoningEffort"] = json!(effort);
    }
    engine["modelChoice"] = choice.clone();
    let start_payload = json!({
        "action": "start_run",
        "acceptedPrompt": start.display_prompt,
        "workspace": {"id": project.workspace_id, "rootRef": root_ref, "conversationId": start.conversation_id},
        "goal": null,
        "engine": engine,
        "admissionKey": format!("missions:{}", start.key),
        "serverRunId": run_id,
    });
    // An agent with its own checkout works there (the runtime admits it as
    // the run's folder through `admits_checkout`).
    let folder = match (start.role, start.workspace_root.as_deref()) {
        (Role::Agent, Some(checkout)) => checkout.to_owned(),
        _ => root.clone(),
    };
    let mut input = with_model(json!({
        "nativePermission": permission,
        "workspaceRoot": folder,
        "prompt": start.prompt,
        "displayPrompt": start.display_prompt,
        "modelChoice": choice,
    }));
    if let Some(effort) = effort {
        input["reasoningEffort"] = json!(effort);
    }
    if template["nativeParameter"].is_object() {
        input["nativeParameter"] = template["nativeParameter"].clone();
    }
    // Pre-approved folders reach every agent.
    if start.role == Role::Agent {
        let folders = agent_folders(project, template);
        if !folders.is_empty() {
            input["executionContext"] = json!({"additionalFolderPaths": folders, "environment": null});
        }
    } else {
        if project.settings.local_access && template["executionContext"].is_object() {
            input["executionContext"] = template["executionContext"].clone();
        }
        apply_coordinator_access(project, &mut input);
    }
    let tool = json!({
        "capabilityId": "external_agent.run",
        "providerId": "external-agent",
        "toolCallId": format!("missions_external_{run_id}"),
        "toolInput": input,
    });
    Ok((start_payload, tool))
}

/// The row Missions writes in the coordinator chat (an assistant
/// "Agent coordination message", as the peer messages are).
pub fn coordination_row(conversation_id: &str, message_id: &str, body: &str) -> MissionsResult<codevalanche_conversations::messages::Message> {
    serde_json::from_value(json!({
        "id": message_id, "conversationId": conversation_id, "role": "assistant", "title": "Agent coordination message",
        "body": body, "createdAt": super::agents_automations::now_iso(),
    }))
    .map_err(|e| MissionsError::new(500, "missions_post_failed", e.to_string()))
}

#[path = "missions_agent_run.rs"]
mod agent_run;
pub use agent_run::{agent_folders, current_folders, with_agent_target};

/// A run's state as Missions reads it.
pub fn observation(running: bool, state: &Value, seq: u64, turn_error: Option<&str>) -> Observation {
    let status = state["status"].as_str().unwrap_or("");
    let settled = super::agents_automations::project_settled(state, state["runId"].as_str().unwrap_or(""), turn_error);
    let answer = settled["finalText"].as_str().unwrap_or("").to_owned();
    let error = settled["error"].as_str().map(str::to_owned);
    let phase = match status {
        "waiting_approval" | "waiting_remote_approval" | "waiting_user_input" => Phase::Waiting,
        "finished" => Phase::Finished,
        "failed" => Phase::Failed,
        "cancelled" => Phase::Cancelled,
        "cancel_requested" if !running => Phase::Cancelled,
        // Sol 24 Nov 2026 (d24): a turn the app's closing cut while its
        // question waited keeps the question (SOL-24n 0002); the owner's
        // answer continues that same turn (0008). It waits for the owner,
        // so Missions never starts the task again beside it, which asked
        // the same question a second time.
        "interrupted" if state["pendingUserQuestion"]["status"] == "waiting" => Phase::Waiting,
        "interrupted" => Phase::Interrupted,
        _ if running => Phase::Running,
        // Not driven right now and not ended: a hosted run's turn is over once
        // its model call settled (as the automations read it); before that it
        // is between the start and its worker, which the watchdog covers. A run
        // the app stopped under is marked `interrupted` by recovery at boot.
        _ => {
            let call = state["toolCalls"]
                .as_array()
                .and_then(|calls| calls.iter().rev().find(|c| c["capabilityId"] == "external_agent.run"));
            match call.and_then(|c| c["status"].as_str()) {
                // The provider's usage limit: the run is checkpointed, still
                // `running`, and the app resumes it when the limit resets.
                Some("resolved") if call.is_some_and(|c| codevalanche_agent_runtime::runtime::background_resume::subscription_quota_details(&c["output"]).is_some()) => Phase::QuotaPaused,
                Some("resolved") => Phase::Finished,
                Some("failed") => Phase::Failed,
                _ => Phase::Running,
            }
        }
    };
    Observation { phase, answer, error, seq }
}

/// Sol 24 Nov 2026 (d24): the turn an interrupted run was handed to (the
/// owner answered its question or chose Continue after a restart); `None`
/// for any other run.
pub(crate) fn handed_off_to(state: &Value) -> Option<String> {
    (state["status"] == "interrupted").then(|| state["recovery"]["handoffRunId"].as_str()).flatten().filter(|id| !id.is_empty()).map(str::to_owned)
}

/// A3 0005 (RV1 F3): the runtime statuses that say a start request itself
/// is wrong (the conversation is gone, the model or account it names is not
/// there): waiting does not cure them.
pub(crate) fn permanent_refusal(status: u16) -> bool {
    matches!(status, 400 | 404 | 410 | 422)
}

/// The owner's message waits in the coordinator conversation's queue: a row
/// not sent yet, or taken but not started, while the queue is not paused.
/// Rows another conversation queued there (peer wakes) are not the owner's.
pub fn owner_waits(snapshot: &Value) -> bool {
    if snapshot["dispatchPaused"] == true {
        return false;
    }
    let owners = |key: &str| -> Vec<&Value> {
        snapshot[key]
            .as_array()
            .map(|rows| rows.iter().filter(|r| !codevalanche_agent_runtime::workspace::queue::automatic(r)).collect())
            .unwrap_or_default()
    };
    !owners("rows").is_empty() || owners("claims").iter().any(|r| r["delivery"]["startedAt"].is_null())
}

/// The words that mark a user row the app wrote, not the owner.
const FROM_APP: &str = "This message is from the app, not the owner.";

/// Whether a coordinator-chat row is the owner's own: a user row the app did
/// not write in the owner's place.
fn is_owner_row(m: &codevalanche_conversations::messages::Message) -> bool {
    m.role == "user" && !m.body.to_utf8_lossy().contains(FROM_APP)
}

/// n10 F3: the owner's own last `limit` messages, oldest first, with their
/// ids (what `missions_read_owner` gives the Coordinator).
pub fn owner_messages_of(rows: &[codevalanche_conversations::messages::Message], limit: usize) -> Vec<codevalanche_missions::engine::OwnerSaid> {
    let owners: Vec<_> = rows.iter().filter(|m| is_owner_row(m)).collect();
    owners[owners.len().saturating_sub(limit)..]
        .iter()
        .map(|m| codevalanche_missions::engine::OwnerSaid { id: m.id.clone(), at: m.created_at.clone(), text: m.body.to_utf8_lossy() })
        .collect()
}

/// n10 F3b (K11.4): the words of the owner's own message `id` (not one the
/// app wrote in the owner's place), if the rows hold it.
pub fn owner_said_of(rows: &[codevalanche_conversations::messages::Message], id: &str) -> Option<String> {
    rows.iter().find(|m| m.id == id && is_owner_row(m)).map(|m| m.body.to_utf8_lossy())
}

/// The owner's latest row in the coordinator chat: a user row that is not
/// an app wake, with the coordinator's own replies after it.
pub fn owner_message_of(rows: &[codevalanche_conversations::messages::Message]) -> Option<codevalanche_missions::engine::OwnerMessage> {
    let index = rows.iter().rposition(is_owner_row)?;
    let row = &rows[index];
    let at_ms = time::OffsetDateTime::parse(&row.created_at, &time::format_description::well_known::Rfc3339)
        .ok()
        .map(|at| (at.unix_timestamp_nanos() / 1_000_000) as i64);
    let replies_since = rows[index + 1..]
        .iter()
        .filter(|m| m.role == "assistant" && m.title.to_utf8_lossy() != "Agent coordination message")
        .count();
    Some(codevalanche_missions::engine::OwnerMessage { text: row.body.to_utf8_lossy(), at_ms, replies_since })
}

// ---------------------------------------------------------------- run hooks

/// "Reia singură" (Maintainer, 16 Nov 2026): whether the runtime's restart-resume
/// pass must leave this conversation alone (a project agent the owner or the
/// Coordinator stopped, closed or deleted, or one the engine drives itself).
/// An engine that cannot answer vetoes. No engine (RV2b N1): a Stop the
/// owner gave a project agent is kept only in the Missions store, so when
/// that store exists (or nobody looked yet) but its engine did not start
/// (failed at boot, or its flag is off) every resume is vetoed; only a
/// profile that never had a Missions store lets the runtime decide alone.
pub fn veto_restart_resume(workspace_id: &str, conversation_id: &str) -> bool {
    let engine = ENGINE.get().map(|engine| engine.may_resume_after_restart(workspace_id, conversation_id).unwrap_or(false));
    restart_resume_vetoed(engine, MISSIONS_STORE_SEEN.get().copied())
}

/// F04: whether a turn nobody asked for now has to wait in this conversation
/// (`Missions::automatic_turn_hold`); `None` = cannot be told now. No engine: only
/// a profile that never had a Missions store holds nothing, as [`veto_restart_resume`].
pub fn veto_automatic_turn(workspace_id: &str, conversation_id: &str) -> Option<bool> {
    match ENGINE.get() {
        Some(engine) => engine.automatic_turn_hold(workspace_id, conversation_id).ok(),
        None => (!restart_resume_vetoed(None, MISSIONS_STORE_SEEN.get().copied())).then_some(false),
    }
}

/// Whether a Missions store was on disk when the shell composed Missions
/// (set once, whether or not the engine then started).
static MISSIONS_STORE_SEEN: OnceLock<bool> = OnceLock::new();

/// `engine`: the engine's answer (`Some(true)` = may resume), `None` = no
/// engine. `store_seen`: `None` = not looked yet.
pub(crate) fn restart_resume_vetoed(engine: Option<bool>, store_seen: Option<bool>) -> bool {
    match engine {
        Some(may_resume) => !may_resume,
        None => store_seen.unwrap_or(true),
    }
}

/// "Reia singură" for a turn the app's closing cut in the middle: whether the
/// runtime's restart-resume pass must leave this interrupted run alone. A
/// run Missions started itself (an agent's turn it restarts by its own rules,
/// a Coordinator wake it sends again) always; otherwise the engine's answer
/// for that run. No engine: whatever [`veto_restart_resume`] answers. An
/// engine that cannot answer vetoes.
pub fn veto_interrupted_restart_resume(workspace_id: &str, conversation_id: &str, run_id: &str) -> bool {
    if run_id.starts_with(MISSIONS_RUN) {
        return true;
    }
    match ENGINE.get() {
        Some(engine) => !engine.may_resume_interrupted_after_restart(workspace_id, conversation_id, run_id).unwrap_or(false),
        None => veto_restart_resume(workspace_id, conversation_id),
    }
}

/// n10 A1 0006 (RV2 N5): the log line for a turn start the ledger did not
/// write. A conversation that is no agent's (or a workspace with no project)
/// has nothing to record and says nothing.
pub(crate) fn turn_start_unrecorded(run_id: &str, started: Result<(), &codevalanche_missions::error::MissionsError>) -> Option<String> {
    let error = started.err()?;
    if matches!(error.code, "missions_turn_agent_unknown" | "projects_mode_unavailable") {
        return None;
    }
    Some(format!("missions_turn_start_unrecorded run={run_id} code={}: this turn gets no owner note and no restart", error.code))
}

/// n10 E1 (K8.3): the owner's own words of an agent turn their route
/// admitted: what the chat shows (`displayPrompt`), else the prompt.
pub(crate) fn owner_words_of(request: &NativeToolRequest) -> Option<&str> {
    let input = request.input.as_object()?;
    input.get("displayPrompt").or_else(|| input.get("prompt")).and_then(Value::as_str).filter(|w| !w.trim().is_empty())
}

/// A coordinator turn's model input: the playbook as `coordinatorTurn.instructions`
/// (the runtime gives it to the CLI as its own system instructions, sent once
/// per session instead of copied into the conversation every turn), the
/// coordinator's compaction window, and the project memory in the message only
/// when it changed. The chat keeps showing exactly what the owner typed, and
/// the turn is recorded as the coordinator's latest run. `None` leaves the turn
/// as it is. Never refuses: any failure leaves the owner's turn untouched.
pub fn prepare(ctx: &AgentContext, scope: &RunScope, request: &NativeToolRequest) -> Option<Value> {
    let engine = ENGINE.get()?;
    wake_poll();
    if !is_coordinator(scope) {
        if !request.run_id.starts_with(MISSIONS_RUN) {
            // n10 A1 (K1.3): every turn of an agent's conversation goes in the
            // ledger with its origin, from trusted metadata only. A turn Claude
            // Code started by itself (its background wait ended) is the agent's
            // own work, never the owner writing (Maintainer, 14 Nov 2026); the owner
            // is only the run the authenticated route admitted (S5.9 mark).
            let started = engine.on_agent_turn_started(
                &scope.workspace_id,
                &scope.conversation_id,
                &request.run_id,
                turn_origin(request),
                None,
            );
            // n10 A1 0006 (RV2 N5): an unwritten start is a run the ledger
            // does not know: no owner note and no restart follow it. Said in
            // the app's log, with its own key, never swallowed.
            if let Some(line) = turn_start_unrecorded(&request.run_id, started.as_ref().map(|_| ())) {
                eprintln!("{line}");
            }
            // n10 E1 (K8.1, K8.3): the owner wrote to the agent on their own
            // route: the coordinator gets their words now (decide), not at
            // the turn's end. Best effort: the end still tells it otherwise.
            if started.is_ok() && request.user_question_resume.is_none() && turn_origin(request) == codevalanche_missions::turns::TurnOrigin::Owner {
                if let Some(words) = owner_words_of(request) {
                    if let Err(error) = engine.on_owner_message(&scope.workspace_id, &scope.conversation_id, &request.run_id, words) {
                        eprintln!("missions_owner_message_untold run={} code={}", request.run_id, error.code);
                    }
                }
            }
        }
        return None;
    }
    let input = request.input.as_object()?;
    let prompt = input.get("prompt").and_then(Value::as_str).filter(|p| !p.trim().is_empty())?;
    if request.user_question_resume.is_some() || prompt.trim_start().starts_with('/') {
        let mut project = engine.store.project(&scope.workspace_id).ok().flatten()?;
        // N31: a command is the owner's message too, so it turns the coordinator on as well.
        // Only the owner's own start is admitted while it is off.
        if project.lifecycle == codevalanche_missions::model::Lifecycle::Archived && turn_origin(request) == codevalanche_missions::turns::TurnOrigin::Owner {
            project = engine.reopen_mission(&scope.workspace_id).ok()?;
        }
        let mut out = request.input.clone();
        keep_coordinator_level(&ctx.projects, &scope.workspace_id, &scope.conversation_id, &project, &out);
        agent_selection::keep_coordinator_model(&ctx.projects, &scope.workspace_id, &scope.conversation_id, &out);
        apply_coordinator_access(&project, &mut out);
        return Some(out);
    }
    let words = input.get("displayPrompt").and_then(Value::as_str).unwrap_or(prompt);
    // A scheduled turn is admitted by FN7, not a new message/selection from
    // the owner. The marker is the server's durable receipt, never tool input.
    // "Reia singură": the app's resume turn after a restart is not the owner writing.
    let by_missions=request.run_id.starts_with(MISSIONS_RUN) || codevalanche_agent_runtime::runtime::restart_resume::is_restart_resume_input(&request.input)
        || engine.store.is_routine_run(&scope.workspace_id,&request.run_id).ok()?;
    if !by_missions { agent_selection::automatic_replaces_a_restart(engine, &scope.workspace_id, &scope.conversation_id, &request.input); }
    let project = engine
        .on_coordinator_turn(CoordinatorTurn {
            workspace_id: scope.workspace_id.clone(),
            tenant_id: ctx.projects.tenant_id.clone(),
            owner_id: ctx.projects.owner_id.clone(),
            coordinator_conversation_id: scope.conversation_id.clone(),
            run_id: request.run_id.clone(),
            model_id: input.get("selectedModelId").and_then(Value::as_str).map(str::to_owned),
            words: words.to_owned(),
            by_missions,
        })
        .ok()?;
    let project = if by_missions { project } else { engine.folders_given_again(&project, &agent_run::named_folders(&request.input)).ok()? };
    let out = request.input.clone();
    keep_coordinator_level(&ctx.projects, &scope.workspace_id, &scope.conversation_id, &project, &out);
    agent_selection::keep_coordinator_model(&ctx.projects, &scope.workspace_id, &scope.conversation_id, &out);
    // n10 F3 (d): the memory where it lives, the repository's or the app's data.
    let owner = memory_owner(&ctx.projects, &scope.workspace_root);
    let memory = coordinator_memory_owned(&ctx.projects.profile_dir, &scope.workspace_root, &scope.workspace_id, owner.as_deref());
    let block = {
        let mut sent = MEMORY_SENT.get_or_init(Mutex::default).lock().unwrap_or_else(|p| p.into_inner());
        let sent = sent.entry(scope.conversation_id.clone()).or_default();
        sent.for_turn(&memory_sent::session_of(&request.input), |run| engine.ports.run_events(run).is_some_and(|events| memory_sent::provider_spoke(&events)));
        let block = codevalanche_missions::text::memory_for_turn(&memory.block, sent);
        if block.is_some() {
            sent.carried_by = Some(request.run_id.clone());
        }
        block
    };
    let block = agent_run::with_usage_notice(block, &scope.conversation_id);
    let playbook = relabel(&engine.playbook(&project, memory.exists), &memory.label);
    Some(coordinator_input(out, &project, playbook, block.as_deref(), prompt))
}

/// The turn input `prepare` returns: the message with the memory block when
/// due, and the playbook plus the compaction window under `coordinatorTurn`.
fn coordinator_input(mut out: Value, project: &Project, instructions: String, memory: Option<&str>, prompt: &str) -> Value {
    use codevalanche_missions::text;
    apply_coordinator_access(project, &mut out);
    out["prompt"] = json!(text::turn_message(memory, prompt));
    out["coordinatorTurn"] = json!({"instructions": instructions, "compactWindowTokens": text::COORDINATOR_COMPACT_WINDOW_TOKENS});
    out
}

/// The project's memory folder is there (the coordinator is told where it is only then).
fn has_project_memory(root: &std::path::Path) -> bool {
    root.join(codevalanche_missions::memory::ROOT).is_dir()
}

/// n10 F3 (d): what a coordinator turn is told of its project's memory.
#[derive(Debug)]
pub(crate) struct CoordinatorMemory {
    /// The memory block (index, newest lessons, topic names).
    pub block: String,
    /// The memory folder is there.
    pub exists: bool,
    /// Where it is, as the coordinator is told.
    pub label: String,
}

/// n10 F3 (d): read from where the project's memory lives (`memory::base_for`),
/// and said with that folder when it is not the repository's own.
pub(crate) fn coordinator_memory(app_data: &Path, workspace_root: &Path, workspace_id: &str) -> CoordinatorMemory {
    coordinator_memory_owned(app_data, workspace_root, workspace_id, None)
}

/// 1.1.73.4: the project whose memory a shared folder's `docs/project-memory`
/// is (`memory::base_for_owner`): the oldest project on that folder, when
/// more than one is. `None` for a folder only one project uses.
pub(crate) fn memory_owner(ctx: &codevalanche_projects::ProjectsContext, root: &Path) -> Option<String> {
    memory_owner_in(&codevalanche_projects::registry::list_for_folder_owner(ctx).ok()?, root)
}

/// [`memory_owner`] over the project list's rows.
pub(crate) fn memory_owner_in(rows: &[serde_json::Value], root: &Path) -> Option<String> {
    let same = |path: &Path| path == root || (std::fs::canonicalize(path).ok().zip(std::fs::canonicalize(root).ok()).is_some_and(|(a, b)| a == b));
    let mut on_folder: Vec<(String, String)> = rows.iter()
        .filter(|row| row["rootDir"].as_str().is_some_and(|dir| !dir.is_empty() && same(Path::new(dir))))
        .filter_map(|row| Some((row["createdAt"].as_str().unwrap_or("").to_owned(), row["id"].as_str()?.to_owned())))
        .collect();
    if on_folder.len() < 2 {
        return None;
    }
    on_folder.sort();
    on_folder.into_iter().next().map(|(_, id)| id)
}

pub(crate) fn coordinator_memory_owned(app_data: &Path, workspace_root: &Path, workspace_id: &str, owner: Option<&str>) -> CoordinatorMemory {
    use codevalanche_missions::memory;
    let base = memory::base_for_owner(workspace_root, app_data, workspace_id, owner);
    let label = memory::label(&base, workspace_root);
    // C-5's prompt names the folder itself (`coordinator_prompt_in`).
    let block = memory::coordinator_prompt_in(&base, &label);
    CoordinatorMemory { block, exists: has_project_memory(&base), label }
}

/// The playbook and the answers name `docs/project-memory/`; a memory kept in
/// the app's data is named by its real folder instead.
fn relabel(text: &str, label: &str) -> String {
    text.replace(&format!("{}/", codevalanche_missions::memory::ROOT), label)
}

#[cfg(test)]
#[path = "missions_i4_tests.rs"]
mod i4_tests;

/// The tools are offered to coordinator runs only.
pub fn offered(scope: &RunScope) -> bool {
    is_coordinator(scope)
}

/// One missions tool call from a coordinator run: `{ok, ...}` either way.
pub fn execute(ctx: Option<&AgentContext>, scope: &RunScope, run_id: &str, call_id: &str, tool: &str, arguments: &Map<String, Value>) -> Value {
    let Some(engine) = ENGINE.get() else {
        return json!({"ok": false, "error": "Projects are not available in this app session."});
    };
    wake_poll();
    if !is_coordinator(scope) {
        return json!({"ok": false, "error": "Only the project's coordinator can use this tool."});
    }
    // The playbook hook records the project; a run that missed it (an older
    // turn) is recorded here.
    if engine.store.project(&scope.workspace_id).ok().flatten().is_none() {
        if let Some(ctx) = ctx {
            let _ = engine.on_coordinator_turn(CoordinatorTurn {
                workspace_id: scope.workspace_id.clone(),
                tenant_id: ctx.projects.tenant_id.clone(),
                owner_id: ctx.projects.owner_id.clone(),
                coordinator_conversation_id: scope.conversation_id.clone(),
                run_id: run_id.to_owned(),
                model_id: None,
                words: String::new(),
                by_missions: run_id.starts_with(MISSIONS_RUN),
            });
        }
    } else {
        let run = run_id.to_owned();
        let _ = engine.store.update_project(&scope.workspace_id, move |p| {
            p.coordinator_run_id = Some(run);
            Ok(())
        });
    }
    codevalanche_missions::tools::call_in_run(engine, &scope.workspace_id, Some(run_id), call_id, tool, arguments)
}

// ---------------------------------------------------------------- migration

/// The old engine's control stream of a project
/// (`project-control:<sha256(JSON.stringify([tenant, principal, project]))>`).
pub fn control_stream_id(tenant_id: &str, owner_id: &str, workspace_id: &str) -> String {
    let scope = serde_json::to_string(&json!([tenant_id, owner_id, workspace_id])).unwrap_or_default();
    format!("project-control:{}", hex(&scope, 64))
}

/// The coordinator's Instructions and their revision (what the Memory view reads).
pub fn coordinator_instructions(ctx: &codevalanche_conversations::Context, project: &Project) -> Result<(String, u64), String> {
    let snapshot = codevalanche_conversations::activity_context::read(ctx, &project.workspace_id, &project.coordinator_conversation_id)
        .map_err(|e| e.message)?;
    let snapshot = serde_json::to_value(&snapshot).map_err(|e| e.to_string())?;
    Ok((snapshot["projectInstructions"].as_str().unwrap_or("").to_owned(), snapshot["revision"].as_u64().unwrap_or(0)))
}

/// Saves the coordinator's Instructions against the revision read (what the
/// Memory view's save does); a changed revision is refused.
pub fn save_coordinator_instructions(ctx: &codevalanche_conversations::Context, project: &Project, text: &str, revision: u64) -> Result<(), String> {
    let patch = json!({"expectedRevision": revision, "mutation": {"kind": "set_project_instructions", "text": text}});
    codevalanche_conversations::activity_context::mutate_raw(ctx, &project.workspace_id, &project.coordinator_conversation_id, &patch.to_string())
        .map(|_| ())
        .map_err(|e| e.message)
}

/// The tenant, owner and workspace an old control stream belongs to: the
/// project's recorded scope (or its target's), accepted only when it hashes
/// back to the stream's own id.
pub fn stream_scope(stream: &str, folded: &codevalanche_missions::migrate::Folded) -> Option<(String, String, String)> {
    [&folded.project.get("scope"), &folded.project.get("target")]
        .into_iter()
        .flatten()
        .map(|s| (s["tenantId"].as_str(), s["principalId"].as_str(), s["projectId"].as_str()))
        .find_map(|ids| match ids {
            (Some(t), Some(o), Some(w)) if control_stream_id(t, o, w) == stream => Some((t.to_owned(), o.to_owned(), w.to_owned())),
            _ => None,
        })
}

/// Reads one old project into Missions rows unless Missions already has it.
/// Best effort; `true` when rows were written.
pub fn migrate_once(tenant_id: &str, owner_id: &str, workspace_id: &str) -> bool {
    let (Some(engine), Some(ports)) = (ENGINE.get(), PORTS.get()) else { return false };
    if engine.store.project(workspace_id).ok().flatten().is_some() {
        return false;
    }
    let stream = control_stream_id(tenant_id, owner_id, workspace_id);
    let events = match ports.runtime.store.list_project_control(&stream) {
        Ok(events) if !events.is_empty() => events,
        _ => return false,
    };
    match engine.migrate(workspace_id, tenant_id, owner_id, &stream, &events) {
        Ok(true) => {
            crate::logging::boot_event("native.missions-v2.migrated", "ok", Some(json!({"events": events.len()})));
            if let Ok(Some(project)) = engine.store.project(workspace_id) {
                ports.changed(&project);
            }
            true
        }
        Ok(false) => false,
        Err(error) => {
            crate::logging::boot_event("native.missions-v2.migrated", "failed", Some(json!({"errorCode": error.code})));
            false
        }
    }
}

/// K5.4 a over the run journal's summaries and each run's first event: a run
/// not ended, of this project, in this conversation. Conservative where the
/// journal says too little: an open run whose first event is missing or
/// cannot be read counts for every conversation of its project (the
/// summary's), and for every project when that is not known either.
pub(crate) fn conversation_has_open_run(summaries: &[Value], firsts: &[(String, Option<Value>)], workspace_id: &str, conversation_id: &str) -> bool {
    let first_of: HashMap<&str, Option<&Value>> = firsts.iter().map(|(id, first)| (id.as_str(), first.as_ref())).collect();
    summaries.iter().filter(|s| s["terminal"] != true).any(|summary| {
        let first = summary["runId"].as_str().and_then(|run| first_of.get(run).copied().flatten());
        let workspace = first.map(|f| &f["payload"]["workspace"]);
        let project = workspace.and_then(|w| w["id"].as_str()).or(summary["workspaceId"].as_str());
        if project.is_some_and(|p| p != workspace_id) {
            return false;
        }
        workspace.and_then(|w| w["conversationId"].as_str()).is_none_or(|c| c == conversation_id)
    })
}

/// N03 (23 Dec 2026): the summaries without the turns a restart cut off and a
/// later turn of the same conversation went on from. The journal never writes
/// an end for such a turn, so it held the agent's merge for ever. `cut_off`
/// says whether a run is interrupted and nothing executes it; an older run
/// that waits or works still counts, and so does the last turn of its
/// conversation, whatever its state. `firsts` is in journal order.
pub(crate) fn without_turns_left_behind(mut summaries: Vec<Value>, firsts: &[(String, Option<Value>)], cut_off: impl Fn(&str) -> bool) -> Vec<Value> {
    fn place(first: &Option<Value>) -> Option<(&str, &str)> {
        let workspace = &first.as_ref()?["payload"]["workspace"];
        Some((workspace["id"].as_str()?, workspace["conversationId"].as_str()?))
    }
    let mut last: HashMap<(&str, &str), &str> = HashMap::new();
    for (id, first) in firsts {
        if let Some(place) = place(first) {
            last.insert(place, id);
        }
    }
    let place_of: HashMap<&str, (&str, &str)> = firsts.iter().filter_map(|(id, first)| Some((id.as_str(), place(first)?))).collect();
    summaries.retain(|summary| {
        let Some(run) = summary["runId"].as_str().filter(|_| summary["terminal"] != true) else { return true };
        let went_on = place_of.get(run).and_then(|place| last.get(place)).is_some_and(|last| *last != run);
        !(went_on && cut_off(run))
    });
    summaries
}

// ---------------------------------------------------------------- composition

/// Composes Missions when the run runtime composed and the flag is on.
pub fn compose(values: &BTreeMap<String, String>, composed: &super::agents::ComposedRuntime) -> bool {
    compose_over(values, composed.runtime.clone())
}

/// `compose` over a runtime (the end-to-end test composes over the one it
/// published).
// Ș5, 28 Nov 2026: in its own file, with the boot line's cost of each step.
#[path = "missions_compose.rs"]
mod compose;
pub use compose::compose_over;

/// Publishes the engine and starts its poll thread.
pub fn install(missions: Missions) -> bool {
    // Runs start on the poll thread, never inside a coordinator's tool call.
    missions.set_launch_on_poll(true);
    // The pre-tool wake can race the write. Signal after a real commit too,
    // without turning the worker's own bookkeeping into another poll.
    missions.store.on_mission_change(|| {
        if POLL_THREAD.get() != Some(&std::thread::current().id()) {
            wake_poll();
        }
    });
    if ENGINE.set(Arc::new(missions)).is_err() {
        return false;
    }
    let _ = std::thread::Builder::new().name("missions-poll".into()).spawn(|| {
        let _ = POLL_THREAD.set(std::thread::current().id());
        let mut migrated = false;
        let mut wait = POLL_INTERVAL;
        loop {
            let signalled = wait_poll(wait);
            // A missing owner, a verification refusal or an interrupted pass
            // must keep its retry. Only a successful pass can elect to park.
            wait = POLL_INTERVAL;
            if let (Some(engine), Some(ports)) = (ENGINE.get(), PORTS.get()) {
                crate::bootstrap::verified_effects::with_verified_journal(&ports.runtime.store, || {
                    // Migration and polling are effects. Pending/Running must
                    // preserve queued agents, not turn a refused start into Failed.
                    if !migrated {
                        // Do not publish old status cards or infer an empty workspace
                        // before the independent journal is verified and reconciled.
                        if let Err(error) = engine.store.reconcile_restore(|| {
                            restore::collect(&ports.base, &ports.runtime.store, |id| {
                                let view = ports.runtime.hosted_run_view(id)
                                    .map_err(|e| MissionsError::new(e.status, "missions_restore_run", e.message))?;
                                Ok(view.and_then(|v| {
                                    let seen = observation(v.running, &v.state, 0, None);
                                    (seen.phase == Phase::Finished && !seen.answer.is_empty()).then_some(seen.answer)
                                }))
                            })
                        }) {
                            crate::logging::boot_event("native.missions-v2", "restore_pending", Some(json!({"errorCode":error.code})));
                            return;
                        }
                        let _ = std::panic::catch_unwind(migrate_all);
                        let _ = std::panic::catch_unwind(migrate_goals);
                        let _ = std::panic::catch_unwind(migrations::migrate_coordinator_models);
                        let _ = std::panic::catch_unwind(retire_deleted_missions);
                        migrated = true;
                    }
                    let drained = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                        super::missions_watch::drain(engine, &|project, conversation| ports.conversation_title(project, conversation))
                    }));
                    wait = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                        let polled = engine.poll(signalled);
                        if super::missions_watch::has_pending() || polled.live {
                            POLL_INTERVAL
                        } else if drained.is_err() || !polled.failures.is_empty() || engine.needs_maintenance().unwrap_or(true) {
                            MAINTENANCE_INTERVAL
                        } else {
                            IDLE_POLL_INTERVAL
                        }
                    })).unwrap_or(POLL_INTERVAL);
                });
            }
        }
    });
    true
}

/// Bug 12 (H → J, 5 Dec 2026): once per start, the missions of projects deleted (or removed
/// from the list) are archived, so no tick touches them again. An account whose projects folder
/// is not there retires nothing: storage that cannot be read is not a deletion.
fn retire_deleted_missions() {
    let (Some(engine), Some(ports)) = (ENGINE.get(), PORTS.get()) else { return };
    let gone = |project: &codevalanche_missions::Project| {
        let mut ctx = ports.base.clone();
        ctx.tenant_id = project.tenant_id.clone();
        ctx.tenant_root().is_ok_and(|root| root.is_dir())
            && ctx.workspace_dir(&project.workspace_id).is_ok_and(|dir| !dir.is_dir() || dir.join("registry-removed.json").exists())
    };
    match engine.retire_deleted(&gone) {
        Ok(0) => {}
        Ok(retired) => crate::logging::info("Missions of deleted projects archived", Some(serde_json::json!({ "retired": retired }))),
        Err(error) => crate::logging::warn("Missions of deleted projects not archived", Some(serde_json::json!({ "code": error.code }))),
    }
}

/// The shell beat's step: one more pass (the poll already runs every 2 s;
/// this keeps the watchdog going if the poll thread died).
pub fn beat_once() {
    // A worker parked on its condition variable is alive and has no deadline.
    if PARKED.load(std::sync::atomic::Ordering::Acquire) { return }
    if let (Some(engine), Some(ports)) = (ENGINE.get(), PORTS.get()) {
        crate::bootstrap::verified_effects::with_verified_journal(&ports.runtime.store, || {
            if matches!(engine.store.restore_pending(), Ok(false)) {
                let _ = engine.poll_round();
            }
        });
    }
}

#[cfg(test)]
#[path = "missions_project_policy_tests.rs"]
mod project_policy_tests;

/// The runtime's class of a failure code, in Missions' words.
pub(crate) fn failure_class_of(code: &str) -> Option<codevalanche_missions::FailureClass> {
    use codevalanche_agent_runtime::runtime::failure_classes::{class_of, FailureClass as Runtime};
    use codevalanche_missions::FailureClass;
    class_of(code).map(|class| match class {
        Runtime::Safe => FailureClass::Safe,
        Runtime::Transient => FailureClass::Transient,
        Runtime::Limit => FailureClass::Limit,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use codevalanche_missions::{Lifecycle, Settings};

    fn worker_folder(checkout: &Path, branch: &str) -> WorkerExecutionFolder {
        let git_admin = checkout.join("admin");
        std::fs::create_dir_all(&git_admin).unwrap();
        WorkerExecutionFolder {
            checkout: checkout.to_owned(),
            cwd: checkout.to_owned(),
            git_admin: git_admin.clone(),
            branch_or_detached_head: branch.to_owned(),
            checkout_id: registry::capture_folder_identity(checkout).unwrap(),
            cwd_id: registry::capture_folder_identity(checkout).unwrap(),
            git_admin_id: registry::capture_folder_identity(&git_admin).unwrap(),
        }
    }

    /// Maintainer's comparison probe, 22 Nov 2026: an agent switched its worktree from the internal
    /// branch to the requested one; its next prompt (after Stop, or after it finished) was refused
    /// with turn_custody_writer_scope_mismatch. The place it writes to did not change.
    #[test]
    fn a_branch_switch_inside_the_worktree_is_the_same_place() {
        let root = tempfile::tempdir().unwrap();
        let first = worker_folder(root.path(), "ref: refs/heads/projects/worker-56fb27dd79d4f952051e");
        let switched = worker_folder(root.path(), "ref: refs/heads/proba-a/22n-01-stare-task");
        let detached = worker_folder(root.path(), "detached");
        assert!(first != switched, "the turn proof still sees the branch");
        assert!(first.same_place(&switched));
        assert!(first.same_place(&detached));
    }

    /// Audit 1.1.85.2 #4, behaviour unchanged (a question for Maintainer): a NEW
    /// helper process under a reservation (`checked_launch_cwd`, in both
    /// `request` and `run_request`) must start on the exact branch sealed
    /// before model acquisition, while the retained-process and between-turn
    /// checks accept a switch inside the same worktree (`same_place`). So an
    /// agent's own `git switch -c fix` followed by a respawn within the same
    /// turn (initialize retry, helper crash) is refused today with
    /// missions_checkout_invalid. This pins that rule until it is decided.
    #[test]
    fn a_new_process_requires_the_sealed_branch_while_the_place_check_ignores_it() {
        let root = tempfile::tempdir().unwrap();
        let sealed = worker_folder(root.path(), "ref: refs/heads/projects/worker");
        let switched = worker_folder(root.path(), "ref: refs/heads/fix");
        assert!(Some(&switched) != Some(&sealed), "the launch gate sees the agent's switch");
        assert!(sealed.same_place(&switched), "the place check does not");
        let source = [include_str!("../commands/authorities/update_fn3.rs"), include_str!("../commands/authorities/update_fn3_request.rs")].concat();
        let launch = source.split("fn checked_launch_cwd").nth(1).unwrap()
            .split("fn validate_execution_folder").next().unwrap();
        assert!(launch.contains("self.current_execution_folder()?.as_ref() != bound"));
        assert!(!launch.contains("same_execution_place"));
        assert_eq!(source.matches(".checked_launch_cwd(cwd)").count(), 2);
    }

    #[test]
    fn another_checkout_is_never_the_same_place() {
        let a = tempfile::tempdir().unwrap();
        let b = tempfile::tempdir().unwrap();
        let first = worker_folder(a.path(), "ref: refs/heads/main");
        let other = worker_folder(b.path(), "ref: refs/heads/main");
        assert!(!first.same_place(&other));
        let mut moved_cwd = first.clone();
        moved_cwd.cwd = b.path().to_owned();
        assert!(!first.same_place(&moved_cwd));
    }

    /// n10 A2 (ERATA E5): the shell answers Missions from the runtime's table.
    #[test]
    fn n10_a2_bridge_answers_from_the_runtime_table() {
        use codevalanche_missions::FailureClass;
        assert_eq!(failure_class_of("native_account_credentials_stale"), Some(FailureClass::Safe));
        assert_eq!(failure_class_of("provider_timeout"), Some(FailureClass::Transient));
        assert_eq!(failure_class_of("claude_cli_rate_limited"), Some(FailureClass::Limit));
        assert_eq!(failure_class_of("never_raised_code"), None);
    }

    /// n10 A1 0006 (RV2 N5): a turn start the ledger could not write is
    /// never swallowed: the host says it in the log, with its own key, and
    /// a conversation that is no agent's stays silent.
    #[test]
    fn n10_a1_0006_n5_an_unwritten_turn_start_is_logged_never_swallowed() {
        let code = include_str!("missions.rs");
        let host = code.split("#[cfg(test)]").next().unwrap();
        assert!(!host.contains("let _ = engine.on_agent_turn_started("), "the host still swallows a failed turn start (RV2 N5)");
        let failed = codevalanche_missions::error::MissionsError::conflict("missions_store_busy", "x");
        let line = turn_start_unrecorded("run_9", Err(&failed)).expect("a failed write is said");
        assert!(line.starts_with("missions_turn_start_unrecorded ") && line.contains("run=run_9") && line.contains("code=missions_store_busy"), "{line}");
        let not_an_agent = codevalanche_missions::error::MissionsError::not_found("missions_turn_agent_unknown", "x");
        assert_eq!(turn_start_unrecorded("run_9", Err(&not_an_agent)), None, "a plain chat is no agent's: nothing to say");
        assert_eq!(turn_start_unrecorded("run_9", Ok(())), None);
    }

    /// n10 A1-R1 (K3.1, K3.3): the port reads Claude's parked work from the
    /// process ledger: a parked session with tasks is "background", one whose
    /// tasks ended is an observed zero, and nothing parked (or no ledger) is
    /// "cannot say", never an invented zero.
    #[test]
    fn n10_a1_r1_active_tasks_port_reads_the_parked_ledger() {
        use codevalanche_agent_runtime::actors::parked::{NativeParkedLedger, ParkedTrace, ParkedWork, ProcessLiveness};
        struct Clock;
        impl codevalanche_agent_runtime::RuntimeClock for Clock {
            fn now(&self) -> String {
                "2026-11-15T00:00:00.000Z".into()
            }
            fn unix_ms(&self) -> u64 {
                0
            }
        }
        struct Live;
        impl ProcessLiveness for Live {
            fn alive(&self, _: u32) -> AgentResult<bool> {
                Ok(true)
            }
        }
        struct Quiet;
        impl ParkedTrace for Quiet {
            fn trace(&self, _: &str, _: &str, _: Value) {}
        }
        let dir = tempfile::tempdir().unwrap();
        let ledger = NativeParkedLedger::new(dir.path().into(), 1, "owner".into(), Arc::new(Clock), Arc::new(Live), Arc::new(Quiet)).unwrap();
        let work = |n| ParkedWork {
            session_id: "s".into(),
            run_id: "run".into(),
            workspace_id: Some("ws_1".into()),
            conversation_id: Some("cwc_agent".into()),
            task_count: n,
        };
        assert_eq!(conversation_tasks(None, "cwc_agent"), None, "no ledger: cannot say");
        assert_eq!(conversation_tasks(Some(&ledger), "cwc_agent"), None, "nothing parked: cannot say");
        ledger.note(&work(2)).unwrap();
        assert_eq!(conversation_tasks(Some(&ledger), "cwc_agent"), Some(2));
        assert_eq!(conversation_tasks(Some(&ledger), "cwc_other"), None);
        ledger.note(&work(0)).unwrap();
        assert_eq!(conversation_tasks(Some(&ledger), "cwc_agent"), Some(0));
        // The shell's Ports implementation is this function over the process's ledger.
        let source = include_str!("missions.rs");
        let port = source.split("fn active_tasks(&self, conversation_id: &str) -> Option<u64> {").nth(1).unwrap();
        assert!(port[..200].contains("conversation_tasks(codevalanche_agent_runtime::actors::parked::process_ledger().as_deref(), conversation_id)"));
    }

    fn project(autonomy: Option<&str>) -> Project {
        Project {
            workspace_id: "ws_1".into(),
            tenant_id: "t".into(),
            owner_id: "o".into(),
            coordinator_conversation_id: "cwc_coord".into(),
            coordinator_run_id: Some("run_coord".into()),
            model_id: None,
            migrated_from: None,
            lifecycle: Lifecycle::Active,
            settings: Settings { local_access: true, preapproved_folder_paths: vec!["/data/shared".into()], ..Settings::default() },
            settings_revision: 0,
            autonomy: autonomy.map(|mode| json!({"mode": mode})),
            autonomy_revision: 0,
            data_policy: None,
            data_policy_revision: 0,
            revision: 0,
            created_at_ms: 0,
            updated_at_ms: 0,
        }
    }

    /// The goal moves into the real Instructions store: read, saved against
    /// the revision read, read back; a stale revision is refused (so an edit
    /// made meanwhile is never overwritten).
    /// A1a / U1a: a held migration reaches Projects as its text key and numbers, never its technical detail.
    #[test]
    fn n10_u1a_shell_a_held_migration_is_shown_by_its_key_without_the_detail() {
        let hold = codevalanche_store::MigrationHold {
            code: codevalanche_store::MigrationHoldCode::LowDisk,
            detail: "C:\\Users\\x\\secret path".into(),
            schema_version: 4,
            held_versions: vec![5, 6],
            free_bytes: Some(1),
            needed_bytes: Some(2),
        };
        let view = migration_hold_view(&hold);
        assert_eq!(view["textKey"], "store.migration_held.low_disk");
        assert_eq!(view["heldVersions"], json!([5, 6]));
        assert!(!view.to_string().contains("secret"), "{view}");
    }

    /// n10-S1 (K5.4 a): "Merge" refuses while the runtime holds a run of the
    /// agent's conversation that has not ended, even one Missions never saw.
    #[test]
    fn n10_s1_shell_an_open_run_of_the_conversation_holds_the_merge() {
        let summary = |run: &str, ws: Option<&str>, terminal: bool| json!({"runId": run, "workspaceId": ws, "terminal": terminal});
        let first = |run: &str, ws: &str, conversation: Option<&str>| {
            (run.to_owned(), Some(json!({"kind": "run.started", "payload": {"workspace": {"id": ws, "conversationId": conversation}}})))
        };
        let mut firsts = vec![first("r1", "ws_1", Some("cwc_a")), first("r2", "ws_1", Some("cwc_b")), first("r3", "ws_2", Some("cwc_a")), first("r4", "ws_1", None)];
        // Only r1 open: cwc_a waits, cwc_b does not, another project's run never counts.
        let only_r1 = [summary("r1", Some("ws_1"), false), summary("r2", Some("ws_1"), true), summary("r3", Some("ws_2"), false), summary("r4", Some("ws_1"), true)];
        assert!(conversation_has_open_run(&only_r1, &firsts, "ws_1", "cwc_a"));
        assert!(!conversation_has_open_run(&only_r1, &firsts, "ws_1", "cwc_b"));
        assert!(!conversation_has_open_run(&only_r1, &firsts, "ws_2", "cwc_b"));
        // Admitted, not started yet: the summary has no workspace, the first event does.
        let admitted = [summary("r2", None, false)];
        assert!(conversation_has_open_run(&admitted, &firsts, "ws_1", "cwc_b"));
        // An open run of this project with no readable conversation holds every merge of the project.
        let unknown = [summary("r4", Some("ws_1"), false)];
        assert!(conversation_has_open_run(&unknown, &firsts, "ws_1", "cwc_b"));
        assert!(!conversation_has_open_run(&unknown, &firsts, "ws_2", "cwc_b"));
        // Everything ended: nothing holds.
        let ended = [summary("r1", Some("ws_1"), true)];
        assert!(!conversation_has_open_run(&ended, &firsts, "ws_1", "cwc_a"));
        // RV2 C12: one first event that cannot be read holds only its own project's merges...
        firsts.push(("r5".to_owned(), None));
        let unreadable = [summary("r1", Some("ws_1"), true), summary("r5", Some("ws_2"), false)];
        assert!(!conversation_has_open_run(&unreadable, &firsts, "ws_1", "cwc_a"), "another project's unreadable run never holds this one");
        assert!(conversation_has_open_run(&unreadable, &firsts, "ws_2", "cwc_z"));
        // ...an ended one holds nothing...
        let ended_unreadable = [summary("r5", Some("ws_2"), true)];
        assert!(!conversation_has_open_run(&ended_unreadable, &firsts, "ws_2", "cwc_z"));
        // ...and an open run with no first event and no known project holds every merge.
        let nothing_known = [summary("r6", None, false)];
        assert!(conversation_has_open_run(&nothing_known, &firsts, "ws_1", "cwc_a"));
    }

    #[test]
    fn the_goal_move_reads_and_saves_the_coordinator_s_real_instructions() {
        let dir = tempfile::tempdir().unwrap();
        let ctx = codevalanche_conversations::Context::new(ProjectsContext {
            storage_root: dir.path().join("projects"),
            profile_dir: dir.path().join("profile"),
            home_dir: dir.path().join("home"),
            tenant_id: "local-dev".into(),
            owner_id: "account-a".into(),
            now: "2026-11-11T17:00:00.000Z".into(),
            authorization: None,
        });
        let created = registry::handle(&ctx.projects, "POST", None, &BTreeMap::new(), &json!({"name": "Old mission"})).unwrap();
        let workspace = created["workspace"]["id"].as_str().unwrap().to_owned();
        let conversation = codevalanche_conversations::conversations::create(&ctx, &workspace, &json!({"title": "Coordinator"})).unwrap();
        let mut old = project(None);
        old.workspace_id = workspace;
        old.coordinator_conversation_id = conversation["id"].as_str().unwrap().to_owned();
        old.migrated_from = Some("project-control:x@1".into());

        assert_eq!(coordinator_instructions(&ctx, &old).unwrap(), (String::new(), 0));
        let next = match codevalanche_missions::goal_move::instructions_with_goal("Ship the shop", "") {
            codevalanche_missions::goal_move::GoalInInstructions::Write(next) => next,
            other => panic!("{other:?}"),
        };
        save_coordinator_instructions(&ctx, &old, &next, 0).unwrap();
        assert_eq!(coordinator_instructions(&ctx, &old).unwrap(), ("Ship the shop".to_owned(), 1));
        assert!(save_coordinator_instructions(&ctx, &old, "Something else", 0).is_err(), "a stale revision is refused");
        assert_eq!(coordinator_instructions(&ctx, &old).unwrap().0, "Ship the shop");
        assert_eq!(
            codevalanche_missions::goal_move::instructions_with_goal("Ship the shop", &coordinator_instructions(&ctx, &old).unwrap().0),
            codevalanche_missions::goal_move::GoalInInstructions::AlreadyThere,
            "a second start writes nothing"
        );
    }

    /// Maintainer, 8 Dec 2026 ("an experience like in Claude"): the Coordinator
    /// has no level chip. Whatever its conversation kept from the chip it had
    /// from 17 Nov, and whatever level a turn is sent with, it runs the
    /// project's level, and its conversation is told so.
    #[test]
    fn the_coordinator_runs_the_projects_level_whatever_its_old_chip_kept() {
        let dir = tempfile::tempdir().unwrap();
        let projects = ProjectsContext {
            storage_root: dir.path().join("projects"),
            profile_dir: dir.path().join("profile"),
            home_dir: dir.path().join("home"),
            tenant_id: "local-dev".into(),
            owner_id: "account-a".into(),
            now: "2026-12-08T15:00:00.000Z".into(),
            authorization: None,
        };
        let ctx = codevalanche_conversations::Context::new(projects.clone());
        let created = registry::handle(&projects, "POST", None, &BTreeMap::new(), &json!({"name": "No-chip"})).unwrap();
        let ws = created["workspace"]["id"].as_str().unwrap().to_owned();
        let conversation = codevalanche_conversations::conversations::create(&ctx, &ws, &json!({"title": "Coordinator"})).unwrap();
        let cid = conversation["id"].as_str().unwrap().to_owned();
        let mut p = project(None);
        p.workspace_id = ws.clone();
        // Manual, Accept edits and Plan picked on the old chip, each sent with the turn too.
        for kept in ["default", "manual", "acceptEdits", "plan"] {
            codevalanche_conversations::conversations::update(&ctx, &ws, &cid, &json!({"permissionMode": kept})).unwrap();
            let sent = json!({"modelChoice": {"harnessId": "claude-code"}, "nativePermission": native_permission("claude-code", kept)});
            assert_eq!(keep_coordinator_level(&projects, &ws, &cid, &p, &sent).as_deref(), Some("bypassPermissions"), "kept {kept}");
            assert_eq!(codevalanche_conversations::conversations::get(&ctx, &ws, &cid).unwrap().unwrap()["permissionMode"], "bypassPermissions", "the conversation says what runs");
            let mut out = sent.clone();
            out["__coordinatorMode"] = json!(kept);
            apply_coordinator_access(&p, &mut out);
            assert_eq!(out["nativePermission"], native_permission("claude-code", "bypassPermissions").unwrap(), "kept {kept}: {out}");
            assert!(out.get("__coordinatorMode").is_none(), "an older build's key never reaches the run");
        }
        // Each tool's own full level, never another tool's.
        for (harness, full, lower) in [("codex", ":danger-full-access", ":read-only"), ("gemini-cli", "yolo", "default"), ("zcode", "yolo", "plan")] {
            codevalanche_conversations::conversations::update(&ctx, &ws, &cid, &json!({"permissionMode": lower})).unwrap();
            let sent = json!({"modelChoice": {"harnessId": harness}, "nativePermission": native_permission(harness, lower)});
            assert_eq!(keep_coordinator_level(&projects, &ws, &cid, &p, &sent).as_deref(), Some(full), "{harness}");
            let mut out = sent;
            apply_coordinator_access(&p, &mut out);
            assert_eq!(out["nativePermission"], native_permission(harness, full).unwrap(), "{harness}: {out}");
        }
        // A conversation that cannot be written: the turn still runs the project's level.
        let sent = json!({"modelChoice": {"harnessId": "claude-code"}, "nativePermission": native_permission("claude-code", "plan")});
        assert_eq!(keep_coordinator_level(&projects, &ws, "cwc_missing", &p, &sent).as_deref(), Some("bypassPermissions"));
        // A chat-only project gains nothing: it is left as sent.
        let mut chat_only = p.clone();
        chat_only.settings.local_access = false;
        assert_eq!(keep_coordinator_level(&projects, &ws, &cid, &chat_only, &sent), None);
    }

    #[test]
    fn autonomy_maps_to_each_harness_profile_as_node_and_controlled_is_the_default() {
        assert_eq!(autonomy_profile("claude-code", "automatic"), Some("auto"));
        assert_eq!(autonomy_profile("codex", "autonomous"), Some(":danger-full-access"));
        assert_eq!(autonomy_profile("zcode", "automatic"), None);
        assert_eq!(autonomy_profile("gemini-cli", "controlled"), None);
        assert_eq!(agent_permission("claude-code", None).unwrap()["native"]["permissionMode"], "default");
        assert_eq!(agent_permission("gemini-cli", Some("automatic")), None, "no profile: the tool's own default, nothing refused");
    }

    #[test]
    fn coordinator_turn_uses_project_access_without_an_extra_command_approval() {
        // Only an owner who chose Autonomous gets the full-access profiles.
        for (harness, key, expected) in [
            ("codex", "permissions", ":danger-full-access"),
            ("claude-code", "permissionMode", "bypassPermissions"),
            ("zcode", "mode", "yolo"),
            ("gemini-cli", "approvalMode", "yolo"),
        ] {
            let input = json!({"modelChoice":{"harnessId":harness}, "nativePermission":native_permission(harness, "codevalanche:harness-default"), "workspaceRoot":"/work/site", "prompt":"Read the code"});
            let out = coordinator_input(input, &project(Some("autonomous")), "Lead the project".into(), None, "Read the code");
            assert_eq!(out["nativePermission"]["native"][key], expected, "{harness}");
            assert_eq!(out["workspaceRoot"], "/work/site");
        }
    }

    /// n10-NATIV (Maintainer, 15 Nov 2026, "Da, toți pe full"): with an authorized
    /// folder the coordinator and every agent run full access in their own
    /// tool, whatever mode is stored; nothing is lowered, capped or refused.
    #[test]
    fn n10_nativ_an_authorized_folder_runs_every_tool_full_for_the_coordinator_and_its_agents() {
        let agent = RunStart { role:Role::Agent, key:"missions:agent".into(), conversation_id:"cwc_agent".into(),
            prompt:"x".into(), display_prompt:"x".into(), workspace_root:None, zone: Vec::new() };
        for mode in [None, Some("controlled"), Some("automatic"), Some("autonomous")] {
            for (harness, key, expected) in [
                ("codex", "permissions", ":danger-full-access"),
                ("claude-code", "permissionMode", "bypassPermissions"),
                ("zcode", "mode", "yolo"),
                ("gemini-cli", "approvalMode", "yolo"),
            ] {
                let input = json!({"modelChoice":{"harnessId":harness}, "nativePermission":native_permission(harness, "codevalanche:harness-default")});
                let out = coordinator_input(input, &project(mode), "Lead".into(), None, "x");
                assert_eq!(out["nativePermission"]["native"][key], expected, "coordinator on {harness} {mode:?}");
                let template = json!({"__rootRef":"local:/work/site", "selectedModelId":"m", "modelChoice":{"harnessId":harness}});
                let tool = payloads(&project(mode), &template, &agent).unwrap().1;
                assert_eq!(tool["toolInput"]["nativePermission"]["native"][key], expected, "agent on {harness} {mode:?}");
                assert!(tool["toolInput"].get("coordinatorAccess").is_none(), "an agent keeps its own tools");
            }
        }
        // The dedicated project level replaces another tool's envelope.
        let template = json!({"__rootRef":"local:/work/site", "selectedModelId":"m", "modelChoice":{"harnessId":"opencode"},
            "nativePermission":native_permission("codex", ":read-only")});
        assert_eq!(payloads(&project(None), &template, &agent).unwrap().1["toolInput"]["nativePermission"], mission_permission("opencode").unwrap());
    }

    /// n10-NATIV: without an authorized folder the mode chosen runs as the
    /// tool runs it; a tool without a profile for it runs its own default
    /// (it is not refused). Only a mode that is not one of the app's is.
    #[test]
    fn n10_nativ_without_a_folder_the_chosen_mode_runs_as_the_tool_runs_it() {
        let agent = RunStart { role:Role::Agent, key:"missions:agent".into(), conversation_id:"cwc_agent".into(),
            prompt:"x".into(), display_prompt:"x".into(), workspace_root:None, zone: Vec::new() };
        let chat_only = |mode: Option<&str>| { let mut p = project(mode); p.settings.local_access = false; p };
        let codex = json!({"__rootRef":"local:/work/site", "selectedModelId":"m", "modelChoice":{"harnessId":"codex"}});
        assert_eq!(payloads(&chat_only(Some("automatic")), &codex, &agent).unwrap().1["toolInput"]["nativePermission"]["native"]["permissions"], ":workspace");
        assert_eq!(payloads(&chat_only(None), &codex, &agent).unwrap().1["toolInput"]["nativePermission"]["native"]["permissions"], ":read-only");
        let gemini = json!({"__rootRef":"local:/work/site", "selectedModelId":"m", "modelChoice":{"harnessId":"gemini-cli"}});
        assert_eq!(payloads(&chat_only(Some("automatic")), &gemini, &agent).unwrap().1["toolInput"]["nativePermission"], Value::Null, "its own default");
        assert_eq!(payloads(&chat_only(Some("whatever")), &codex, &agent).unwrap_err().code, "projects_autonomy_mode_unsupported");
    }

    #[test]
    fn coordinator_wake_uses_project_access_and_preserves_its_approved_folders() {
        let template = json!({"__rootRef":"local:/work/site", "selectedModelId":"codex:fixture", "modelChoice":{"harnessId":"codex"},
            "nativePermission":native_permission("codex", "codevalanche:harness-default"),
            "executionContext":{"additionalFolderPaths":["/data/shared"], "environment":null}});
        let start = RunStart { role:Role::Coordinator, key:"missions:wake".into(), conversation_id:"cwc_coord".into(),
            prompt:"Check the agents".into(), display_prompt:"Check the agents".into(), workspace_root:None, zone: Vec::new() };
        let (_, tool) = payloads(&project(None), &template, &start).unwrap();
        assert_eq!(tool["toolInput"]["nativePermission"]["native"]["permissions"], ":danger-full-access");
        assert_eq!(tool["toolInput"]["executionContext"]["additionalFolderPaths"], json!(["/data/shared"]));
        assert!(tool["toolInput"].get("projectToolMarks").is_none() && tool["toolInput"].get("mcpOff").is_none(), "n10-NATIV: no app marks, MCP as in the CLI");
    }

    #[test]
    fn coordinator_access_does_not_elevate_chat_only_projects_or_guess_unknown_harness_modes() {
        let input = json!({"modelChoice":{"harnessId":"codex"}, "nativePermission":native_permission("codex", ":read-only"),
            "executionContext":{"additionalFolderPaths":["/already-approved"], "environment":{"LANG":"ro_RO"}}});
        let mut chat_only = project(None);
        chat_only.settings.local_access = false;
        let mut out = input.clone();
        apply_coordinator_access(&chat_only, &mut out);
        // Maintainer 24 Nov 2026: every Coordinator turn only coordinates, chat-only too.
        assert_eq!(out["coordinatorAccess"], "coordinate");
        out.as_object_mut().unwrap().remove("coordinatorAccess");
        assert_eq!(out, input);
        let mut unknown = json!({"modelChoice":{"harnessId":"custom-acp"}, "nativePermission":{"contractId":"custom-acp","value":"custom-restricted"}});
        apply_coordinator_access(&project(None), &mut unknown);
        assert_eq!(unknown["nativePermission"]["value"], "custom-restricted");
        let mut approved = input;
        apply_coordinator_access(&project(None), &mut approved);
        assert_eq!(approved["executionContext"]["additionalFolderPaths"], json!(["/data/shared", "/already-approved"]));
        assert_eq!(approved["executionContext"]["environment"]["LANG"], "ro_RO");
        let twice = approved.clone();
        apply_coordinator_access(&project(None), &mut approved);
        assert_eq!(approved, twice, "preparing a resumed turn is idempotent");
    }

    #[test]
    fn delegated_task_permissions_stay_controlled_even_when_the_coordinator_has_full_access() {
        let template = json!({"__rootRef":"local:/work/site", "selectedModelId":"codex:fixture", "modelChoice":{"harnessId":"codex"},
            "nativePermission":native_permission("codex", ":danger-full-access")});
        let start = RunStart { role:Role::Agent, key:"missions:agent".into(), conversation_id:"cwc_agent".into(),
            prompt:"Inspect the code".into(), display_prompt:"Inspect the code".into(), workspace_root:None, zone: Vec::new() };
        // A Controlled project without an authorized folder.
        let mut controlled = project(Some("controlled"));
        controlled.settings.local_access = false;
        let (_, tool) = payloads(&controlled, &template, &start).unwrap();
        assert_eq!(tool["toolInput"]["nativePermission"]["native"]["permissions"], ":read-only");
        assert!(tool["toolInput"].get("projectToolMarks").is_none() && tool["toolInput"].get("mcpOff").is_none());
    }

    #[test]
    fn an_agent_run_takes_the_coordinator_s_model_and_works_in_its_own_checkout() {
        let template = json!({
            "__rootRef": "local:/work/site",
            "selectedModelId": "claude-code:fixture",
            "modelChoice": {"harnessId": "claude-code", "modelId": "fixture"},
            "reasoningEffort": "high",
            "nativePermission": {"contractId": "claude-code", "value": "plan"},
        });
        let start = RunStart {
            role: Role::Agent,
            key: "missions-agent:a1:0".into(),
            conversation_id: "cwc_agent".into(),
            prompt: "Do it.".into(),
            display_prompt: "Do it.".into(),
            workspace_root: Some("/work/site/.creator-worktrees/a1".into()), zone: Vec::new(),
        };
        let (start_payload, tool) = payloads(&project(Some("autonomous")), &template, &start).unwrap();
        assert_eq!(start_payload["workspace"], json!({"id": "ws_1", "rootRef": "local:/work/site", "conversationId": "cwc_agent"}));
        assert_eq!(start_payload["serverRunId"], run_id_for("missions-agent:a1:0"));
        assert_eq!(start_payload["engine"]["reasoningEffort"], "high");
        let input = &tool["toolInput"];
        assert_eq!(input["workspaceRoot"], "/work/site/.creator-worktrees/a1");
        assert_eq!(input["nativePermission"]["native"]["permissionMode"], "bypassPermissions");
        assert_eq!(input["executionContext"]["additionalFolderPaths"], json!(["/data/shared"]));
        // A coordinator wake uses the project's approved access and folders.
        let wake = RunStart { role: Role::Coordinator, workspace_root: None, ..start };
        let (_, tool) = payloads(&project(Some("autonomous")), &template, &wake).unwrap();
        assert_eq!(tool["toolInput"]["nativePermission"]["value"], "bypassPermissions");
        assert_eq!(tool["toolInput"]["workspaceRoot"], "/work/site");
        assert_eq!(tool["toolInput"]["executionContext"]["additionalFolderPaths"], json!(["/data/shared"]));
    }

    #[test]
    fn only_the_agent_s_own_checkout_under_the_worktree_folder_is_a_run_folder() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("site");
        let checkout = root.join(".creator-worktrees").join("projects-cwc_a-0123");
        let other = root.join(".creator-worktrees").join("projects-cwc_b-4567");
        let nested = checkout.join("sub");
        let outside = dir.path().join("elsewhere");
        for folder in [&nested, &other, &outside] {
            std::fs::create_dir_all(folder).unwrap();
        }
        assert!(is_checkout(&checkout, &checkout, &root));
        assert!(!is_checkout(&checkout, &other, &root), "another agent's checkout");
        assert!(!is_checkout(&checkout, &nested, &root), "a folder inside it");
        assert!(!is_checkout(&checkout, &root, &root), "the project folder itself");
        assert!(!is_checkout(&outside, &outside, &root), "recorded but outside the worktree folder");
        assert!(!is_checkout(&checkout, &root.join(".creator-worktrees").join("missing"), &root));
        #[cfg(unix)]
        {
            let link = root.join(".creator-worktrees").join("link");
            std::os::unix::fs::symlink(&checkout, &link).unwrap();
            assert!(!is_checkout(&checkout, &link, &root), "a link to it");
        }
    }

    #[test]
    fn a_restart_choice_replaces_model_tool_and_options_in_the_runs_missions_start() {
        let mut template = json!({
            "selectedModelId": "anthropic:sonnet",
            "modelChoice": {"connectionId": "c1", "driverId": "anthropic", "modelId": "sonnet", "harnessId": "claude-code"},
            "reasoningEffort": "high",
            "nativePermission": {"contractId": "claude-code", "value": "plan"},
        });
        let mut chosen = project(Some("automatic"));
        apply_target(&chosen, &mut template.clone());
        chosen.settings.coordinator_target = Some(json!({"selectedModelId": "openai:gpt", "nativeParameter": {"name": "service_tier", "value": "fast"},
            "modelChoice": {"connectionId": "c2", "driverId": "openai", "modelId": "gpt", "harnessId": "codex"}}));
        apply_target(&chosen, &mut template);
        assert_eq!(template["selectedModelId"], "openai:gpt");
        assert_eq!(template["modelChoice"]["harnessId"], "codex");
        assert!(template.get("reasoningEffort").is_none(), "the chosen model's native default");
        assert_eq!(template["nativePermission"]["native"]["permissions"], ":danger-full-access", "the new tool's profile for the project (an authorized folder: full)");
        let start = RunStart { role: Role::Coordinator, key: "k".into(), conversation_id: "cwc_coord".into(), prompt: "p".into(),
            display_prompt: "p".into(), workspace_root: None, zone: Vec::new() };
        template["__rootRef"] = json!("local:/work/site");
        let (start_payload, tool) = payloads(&chosen, &template, &start).unwrap();
        assert_eq!(start_payload["engine"]["selectedModelId"], "openai:gpt");
        assert_eq!(tool["toolInput"]["nativeParameter"], json!({"name": "service_tier", "value": "fast"}));
        assert_eq!(tool["toolInput"]["modelChoice"]["connectionId"], "c2");
    }

    #[test]
    fn agents_also_get_the_folders_their_coordinator_works_with() {
        let template = json!({"executionContext": {"additionalFolderPaths": ["/code/api", "/data/shared", " "]}});
        let p = project(None);
        assert_eq!(agent_folders(&p, &template), ["/data/shared", "/code/api"]);
        let mut chat_only = project(None);
        chat_only.settings.local_access = false;
        assert!(agent_folders(&chat_only, &template).is_empty(), "kept out of the computer: no folders at all");
    }

    #[test]
    fn the_coordination_row_is_a_valid_chat_message() {
        let row = coordination_row("cwc_coord", "agent-coordination:missions:0123", "From A (cwc_a), run r:\n\nDone.").unwrap();
        let value = serde_json::to_value(&row).unwrap();
        assert_eq!((value["role"].as_str(), value["title"].as_str()), (Some("assistant"), Some("Agent coordination message")));
        assert_eq!(value["body"], "From A (cwc_a), run r:\n\nDone.");
    }

    #[test]
    fn the_old_control_stream_id_is_node_s() {
        // sha256 of `["local-dev","local-user","ws_1"]`, as `JSON.stringify` writes it.
        let id = control_stream_id("local-dev", "local-user", "ws_1");
        assert_eq!(id, "project-control:f6a61781225faf9c2a85eecbccf49df75e5f81cd7a0e9bd26a7288ba44a03a95");
    }

    #[test]
    fn an_old_stream_names_its_project_only_when_its_scope_hashes_to_it() {
        let stream = control_stream_id("local-dev", "local-user", "ws_1");
        let folded = |project: Value| codevalanche_missions::migrate::Folded { project: project.as_object().unwrap().clone(), ..Default::default() };
        let scope = json!({"tenantId": "local-dev", "principalId": "local-user", "projectId": "ws_1"});
        let expected = Some(("local-dev".to_owned(), "local-user".to_owned(), "ws_1".to_owned()));
        assert_eq!(stream_scope(&stream, &folded(json!({"scope": scope}))), expected);
        assert_eq!(stream_scope(&stream, &folded(json!({"target": scope, "scope": {"tenantId": "x"}}))), expected, "the target's scope as a fallback");
        let other = json!({"tenantId": "local-dev", "principalId": "local-user", "projectId": "ws_2"});
        assert_eq!(stream_scope(&stream, &folded(json!({"scope": other}))), None, "a scope of another stream");
        assert_eq!(stream_scope(&stream, &folded(json!({"lifecycle": "active"}))), None);
    }

    #[test]
    fn run_statuses_map_to_the_phases_missions_reads() {
        let phase = |running: bool, status: &str| observation(running, &json!({"runId": "r", "status": status}), 3, None).phase;
        assert_eq!(phase(true, "running"), Phase::Running);
        assert_eq!(phase(true, "waiting_approval"), Phase::Waiting);
        assert_eq!(phase(false, "finished"), Phase::Finished);
        assert_eq!(phase(false, "cancel_requested"), Phase::Cancelled);
        assert_eq!(phase(true, "cancel_requested"), Phase::Running);
        // Between the start and its worker: still running for Missions.
        assert_eq!(phase(false, "running"), Phase::Running);
        let settled = |tool: &str| {
            let state = json!({"runId": "r", "status": "running", "toolCalls": [{"capabilityId": "external_agent.run", "status": tool,
                "output": {"assistantMessage": "Done."}}]});
            observation(false, &state, 3, None)
        };
        let done = settled("resolved");
        assert_eq!((done.phase, done.answer.as_str()), (Phase::Finished, "Done."));
        assert_eq!(settled("failed").phase, Phase::Failed);
        assert_eq!(phase(false, "interrupted"), Phase::Interrupted);
        // d24: cut while its question waited: it waits for the owner's answer, never started again.
        let asked = |status: &str| observation(false, &json!({"runId": "r", "status": "interrupted",
            "pendingUserQuestion": {"requestId": "toolu_1", "status": status}}), 3, None).phase;
        assert_eq!(asked("waiting"), Phase::Waiting);
        assert_eq!(asked("answered"), Phase::Interrupted, "an answered question no longer holds it");
        assert_eq!(handed_off_to(&json!({"status": "interrupted", "recovery": {"handoffRunId": "run_next"}})).as_deref(), Some("run_next"));
        assert_eq!(handed_off_to(&json!({"status": "interrupted", "recovery": {"handoffRunId": null}})), None);
        assert_eq!(handed_off_to(&json!({"status": "running", "recovery": {"handoffRunId": "run_next"}})), None, "only an interrupted run hands over");
        // T407: a turn the provider refused for its usage limit is paused, never finished.
        let paused = json!({"runId": "r", "status": "running", "toolCalls": [{"capabilityId": "external_agent.run", "status": "resolved",
            "output": {"codevalancheSubscriptionQuota": {"format": "codevalanche-agent-subscription-quota/v1",
                "details": {"provider": "codex", "modelId": "codex:m", "authRoute": "codex_chatgpt_subscription"}}}}]});
        assert_eq!(observation(false, &paused, 3, None).phase, Phase::QuotaPaused);
    }

    fn scope(conversation: &str) -> RunScope {
        RunScope { tenant_id: "t".into(), actor_id: "o".into(), workspace_id: "ws_1".into(), workspace_root: PathBuf::from("/work"),
            conversation_id: conversation.into() }
    }

    #[test]
    fn only_the_owner_s_unsent_or_unstarted_message_counts_as_waiting() {
        let pending = |actor: &str| json!({"actor": actor, "delivery": {"state": "pending"}});
        let claim = |started: Value| json!({"actor": "owner", "delivery": {"state": "claimed", "startedAt": started}});
        let queue = |rows: Vec<Value>, claims: Vec<Value>, paused: bool| json!({"rows": rows, "claims": claims, "dispatchPaused": paused});
        assert!(!owner_waits(&queue(vec![], vec![], false)), "an empty queue");
        assert!(owner_waits(&queue(vec![pending("owner")], vec![], false)), "the owner's message not sent yet");
        assert!(owner_waits(&queue(vec![], vec![claim(Value::Null)], false)), "taken, its turn about to start");
        assert!(!owner_waits(&queue(vec![], vec![claim(json!("2026-11-09T12:00:00Z"))], false)), "its turn already started");
        assert!(
            !owner_waits(&queue(vec![pending(codevalanche_agent_runtime::peers::turn::WAKE_ACTOR)], vec![], false)),
            "another conversation's wake is not the owner"
        );
        assert!(!owner_waits(&queue(vec![pending("owner")], vec![], true)), "a paused queue sends nothing, so it never holds wakes back");
    }

    #[test]
    fn every_conversation_s_reported_tokens_make_a_usage_row_not_only_the_coordinator_s() {
        let usage = json!({"input_tokens": 10, "output_tokens": 5, "cache_read_input_tokens": 80, "cache_creation_input_tokens": 10});
        let row = usage_record(&scope("cwc_direct"), "run_1", Some("claude-code:opus"), Some(&usage), 7).unwrap();
        assert_eq!((row.conversation_id.as_str(), row.workspace_id.as_str(), row.input, row.total, row.recorded_at_ms),
            ("cwc_direct", "ws_1", Some(100), 105, 7));
        assert_eq!(row.model_id.as_deref(), Some("claude-code:opus"));
        assert!(usage_record(&scope("cwc_direct"), "run_1", Some(""), Some(&usage), 7).unwrap().model_id.is_none());
        assert!(usage_record(&scope("cwc_direct"), "run_2", None, None, 7).is_none(), "no report, no row");
        assert!(usage_record(&scope("cwc_direct"), "run_3", None, Some(&json!({"durationMs": 3})), 7).is_none());
    }

    #[test]
    fn a_slow_store_never_holds_up_the_run_and_rows_keep_their_order() {
        let written = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let (sink, release) = (written.clone(), Arc::new(std::sync::Barrier::new(2)));
        let gate = release.clone();
        let writer = usage_writer(move |record: &codevalanche_missions::UsageRecord| {
            if record.run_id == "run_1" {
                gate.wait(); // the store is busy until the test lets it go
            }
            sink.lock().unwrap().push(record.run_id.clone());
        })
        .unwrap();
        let usage = json!({"input_tokens": 1, "output_tokens": 1});
        let started = std::time::Instant::now();
        for run in ["run_1", "run_2", "run_3"] {
            writer.send(usage_record(&scope("cwc_direct"), run, None, Some(&usage), 0).unwrap()).unwrap();
        }
        assert!(started.elapsed() < std::time::Duration::from_millis(200), "sending waits for no write");
        assert!(written.lock().unwrap().is_empty());
        release.wait();
        drop(writer);
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        while written.lock().unwrap().len() < 3 && std::time::Instant::now() < deadline {
            std::thread::yield_now();
        }
        assert_eq!(*written.lock().unwrap(), vec!["run_1", "run_2", "run_3"]);
    }

    // Maintainer, 13 Nov 2026: a deleted agent conversation reads as one clear line, not a failure.
    #[test]
    fn a_deleted_conversation_reads_as_deleted_not_as_an_error() {
        let row = deleted_conversation_row();
        assert_eq!(row.role, "system");
        assert!(row.text.contains("deleted") && row.text.contains("do not wait"), "{}", row.text);
    }

    /// 1.1.70.3 Astra #11: a direct turn goes to the same folder as a
    /// delegated one, even when that subfolder is missing in the copy.
    #[test]
    fn n10_r8_11_a_direct_turn_never_moves_to_the_copys_root() {
        let copy = tempfile::tempdir().unwrap();
        let root = copy.path().to_path_buf();
        let missing = root.join("app");
        assert_eq!(turn_folder(root.clone(), Some(missing.clone())), missing, "not the copy's root");
        std::fs::create_dir_all(&missing).unwrap();
        assert_eq!(turn_folder(root.clone(), Some(missing.clone())), dunce::canonicalize(&missing).unwrap());
        assert_eq!(turn_folder(root.clone(), None), root);
    }
}

/// What `missions_read_agent` reads from a conversation the owner deleted.
pub(crate) fn deleted_conversation_row() -> codevalanche_missions::engine::ChatRow {
    codevalanche_missions::engine::ChatRow {
        role: "system".into(),
        at: String::new(),
        text: "The owner deleted this agent's conversation. Its messages are gone; do not wait for it.".into(),
    }
}

/// n10 F3b (K11.4): only the owner's own message proves a decision.
#[cfg(test)]
mod f3b_owner_source_tests {
    use super::*;

    fn row(id: &str, role: &str, body: &str) -> codevalanche_conversations::messages::Message {
        serde_json::from_value(serde_json::json!({"id": id, "conversationId": "c", "role": role, "title": "", "body": body, "createdAt": "2026-11-15T09:00:00Z"})).unwrap()
    }

    #[test]
    fn n10_f3b_only_the_owners_own_message_is_a_source() {
        let rows = vec![
            row("m1", "user", "Nu publica nimic fără acordul meu explicit."),
            row("m2", "assistant", "Am înțeles: nu public nimic fără acordul tău."),
            row("m3", "user", &format!("Agent A finished. {FROM_APP}")),
        ];
        assert_eq!(owner_said_of(&rows, "m1").as_deref(), Some("Nu publica nimic fără acordul meu explicit."));
        assert_eq!(owner_said_of(&rows, "m2"), None, "the coordinator's own words are no source");
        assert_eq!(owner_said_of(&rows, "m3"), None, "a row the app wrote is not the owner's");
        assert_eq!(owner_said_of(&rows, "nope"), None);
    }

    /// n10 F3: the Coordinator reads the owner's own messages with their ids.
    #[test]
    fn n10_f3_the_owners_messages_come_with_their_ids_and_nothing_else() {
        let rows = vec![
            row("m1", "user", "Nu publica nimic fără acordul meu explicit."),
            row("m2", "assistant", "Am înțeles."),
            row("m3", "user", &format!("Agent A finished. {FROM_APP}")),
            row("m4", "user", "Pornește un agent pentru login."),
        ];
        let all = owner_messages_of(&rows, 20);
        assert_eq!(all.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(), ["m1", "m4"]);
        assert_eq!(all[0].text, "Nu publica nimic fără acordul meu explicit.");
        assert_eq!(all[0].at, "2026-11-15T09:00:00Z");
        assert_eq!(owner_messages_of(&rows, 1).iter().map(|m| m.id.as_str()).collect::<Vec<_>>(), ["m4"], "the last ones");
    }
}
