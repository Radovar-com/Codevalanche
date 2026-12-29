//! The Missions v2 data model: a project, its helper agents (8 states), the
//! owner's settings (parallel limit and watchdog timings included) and the
//! inbox of messages waiting for an agent or the coordinator.

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// The eight states of a helper agent. Nothing else is stored.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AgentState {
    /// Created, or has a waiting message, and not started yet.
    Queued,
    /// Its run was admitted and the process is starting.
    Starting,
    /// Its run is active.
    Working,
    /// Its run waits for an approval or an answer, or the watchdog gave up.
    Waiting,
    /// Its last turn finished; it can take a follow-up.
    Idle,
    /// The owner accepted it.
    Done,
    /// Its run failed after the one restart.
    Failed,
    /// Stopped by the owner or the coordinator.
    Cancelled,
}

impl AgentState {
    pub const ALL: [AgentState; 8] = [
        AgentState::Queued,
        AgentState::Starting,
        AgentState::Working,
        AgentState::Waiting,
        AgentState::Idle,
        AgentState::Done,
        AgentState::Failed,
        AgentState::Cancelled,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            AgentState::Queued => "queued",
            AgentState::Starting => "starting",
            AgentState::Working => "working",
            AgentState::Waiting => "waiting",
            AgentState::Idle => "idle",
            AgentState::Done => "done",
            AgentState::Failed => "failed",
            AgentState::Cancelled => "cancelled",
        }
    }

    pub fn parse(value: &str) -> Option<AgentState> {
        AgentState::ALL.into_iter().find(|s| s.as_str() == value)
    }

    /// Counts against the parallel limit.
    pub fn is_running(self) -> bool {
        matches!(self, AgentState::Starting | AgentState::Working)
    }

    /// Ended for good unless someone sends it a new message.
    pub fn is_closed(self) -> bool {
        matches!(self, AgentState::Done | AgentState::Failed | AgentState::Cancelled)
    }

    /// The task state the Studio Overview already knows.
    pub fn ui_task_state(self) -> &'static str {
        match self {
            AgentState::Queued => "queued",
            AgentState::Starting | AgentState::Working => "working",
            AgentState::Waiting => "waiting_on_you",
            AgentState::Idle => "done_not_verified",
            AgentState::Done => "accepted_by_you",
            AgentState::Failed | AgentState::Cancelled => "stopped",
        }
    }

    /// The thread status of the old `ProjectsState.threads` map the UI reads.
    pub fn thread_status(self) -> &'static str {
        match self {
            AgentState::Queued => "pending",
            AgentState::Starting | AgentState::Working => "working",
            AgentState::Waiting => "needs_user",
            AgentState::Idle => "completed",
            AgentState::Done => "resolved",
            AgentState::Failed => "failed",
            AgentState::Cancelled => "cancelled",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Lifecycle {
    Active,
    Stopped,
    Archived,
}

impl Lifecycle {
    pub fn as_str(self) -> &'static str {
        match self {
            Lifecycle::Active => "active",
            Lifecycle::Stopped => "stopped",
            Lifecycle::Archived => "archived",
        }
    }
    pub fn parse(value: &str) -> Option<Lifecycle> {
        match value {
            "active" => Some(Lifecycle::Active),
            "stopped" => Some(Lifecycle::Stopped),
            "archived" => Some(Lifecycle::Archived),
            _ => None,
        }
    }
}

/// n10 A2 (K14): no progress for 20 minutes → the nudge; 20 more → "possibly stuck".
pub const DEFAULT_NUDGE_AFTER_SECONDS: u64 = 20 * 60;
pub const DEFAULT_RESTART_AFTER_SECONDS: u64 = 5 * 60;
pub const DEFAULT_GIVE_UP_AFTER_SECONDS: u64 = 10 * 60;

/// The owner's project settings. The first four are the fields the Studio
/// settings dialog already edits; the rest are the v2 limits (all settings,
/// per the owner's answer to Q6).
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    pub goal: String,
    pub local_access: bool,
    pub preapproved_folder_paths: Vec<String>,
    /// Folders the owner took out of the project: a run the app starts never gets one back from
    /// the Coordinator's last turn, which still names it. The owner's own message that names it,
    /// or adding it again, ends that. Never in the settings view; older builds ignore it.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub removed_folder_paths: Vec<String>,
    pub use_worktrees: bool,
    /// G4: update remote-tracking refs before creating an agent checkout.
    pub fetch_before_start: bool,
    /// Messages with the owner's other projects (`project_messages`), on from the
    /// start. Stored only when off; older builds ignore it.
    #[serde(skip_serializing_if = "is_true")]
    pub project_messages: bool,
    /// Private storage only: public views expose the names.
    #[serde(skip_serializing)]
    pub agent_env: std::collections::BTreeMap<String, String>,
    pub setup_command: Option<String>,
    pub min_free_gb: u64,
    /// Empty by default. Never a global agent admission limit.
    pub heavy_commands: Vec<String>,
    pub agent_environment_notices: std::collections::BTreeMap<String, Vec<String>>,
    pub nudge_after_seconds: u64,
    pub restart_after_seconds: u64,
    /// n10 A2: kept for older saved settings and the settings view; the app
    /// no longer restarts or gives up on a working turn (K9.3, K9.6).
    pub give_up_after_seconds: u64,
    /// The model a "Restart with another model" chose
    /// (`resources::Target::to_json`): the coordinator runs Missions starts
    /// and every agent use it until the owner picks another model in the
    /// chat. Never part of the owner's settings patch or view.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub coordinator_target: Option<Value>,
    /// When the mission ended by itself (`missions_finish`, owner, 8 Nov
    /// 2026: "I ask if anything is left and it closes by itself"). The
    /// owner's next message, or Reopen, clears it. Never part of the owner's
    /// settings patch or view; older builds ignore it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub finished_at_ms: Option<i64>,
    /// The Coordinator watches only the conversations it started (owner's
    /// words, `missions_watch`; Coordinator projects). Older builds ignore it.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub watch_only_own: bool,
    /// Conversations the owner asked the Coordinator to watch: it tells when
    /// their turns finish or fail (`missions_watch`). Older builds ignore it.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub watched_conversations: Vec<String>,
    /// The model the coordinator chose for an agent (`missions_start_agents`
    /// with `model`): agent id to `resources::Target::to_json`. Every run of
    /// that agent uses it; an agent without an entry runs on the coordinator's
    /// model. Never part of the owner's settings patch or view; older builds
    /// ignore it.
    #[serde(skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub agent_targets: std::collections::BTreeMap<String, Value>,
    /// The model and effort the owner chose in Project settings for the
    /// agents the coordinator starts (owner, 10 Nov 2026), as
    /// `resources::Target::to_json`. An agent the coordinator gave a model of
    /// its own keeps that one; the others run on this one; without it, on the
    /// coordinator's. Set through `{action:"settings"}` with `agentModel`;
    /// older builds ignore it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_default_target: Option<Value>,
    /// "Continue on its own after the limit resets" (owner, 10 Nov 2026; on
    /// from the start): an agent paused at its plan's usage limit waits and
    /// its run resumes by itself. Off: such an agent is stopped instead, and
    /// the coordinator is told. Stored only when off; older builds ignore it.
    #[serde(skip_serializing_if = "is_true")]
    pub resume_after_limit: bool,
    /// "Ask me before merging" (Maintainer, 26 Dec 2026): no agent's work is
    /// merged before the owner's "Merge" (`merge/hold.rs`). Only the owner's
    /// settings patch changes it; older builds ignore it.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub ask_before_merge: bool,
    /// The coordinator's last check of each agent (`verify.rs`): agent id to
    /// {outcome, note, tests, round, atMs}. Older builds ignore it.
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub agent_checks: std::collections::BTreeMap<String, Value>,
    /// n10 A1 0005 (R34-05): the K2 verification of each agent with a check
    /// row (`passed`, `stale`, `failed`, `unable`), read
    /// from the check rows with the project, never stored. The cards show it
    /// instead of `agent_checks`' outcome, so they say what the tools say.
    #[serde(skip)]
    pub check_verification: std::collections::BTreeMap<String, String>,
    /// n10 D1: the newest check row's kind, evidence and stale reason, read
    /// with the project like `check_verification`, never stored.
    #[serde(skip)]
    pub check_details: std::collections::BTreeMap<String, Value>,
    /// The files of each work the owner accepted, as they were then: agent id
    /// to `{path, sha256}`. Older builds ignore it.
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub accepted_files: std::collections::BTreeMap<String, Vec<Value>>,
    /// n10 D1 (D1.4, K6.4): the check commands the app may run as evidence:
    /// {id, command, cwd, timeoutSec, protectedPaths, approvedAt, approvedBy}.
    /// A changed text or changed protected paths is a new entry. Older builds
    /// ignore it.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub checks: Vec<Value>,
    /// n10 D1: check commands waiting for the owner's yes (only when the
    /// Coordinator is not on full): {id, command, cwd, timeoutSec,
    /// proposedProtectedPaths, agentId, atMs}.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub check_requests: Vec<Value>,
    /// What the coordinator corrected in its own earlier messages (`corrections.rs`):
    /// {wrong, correction, atMs}, the last few. Older builds ignore it.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub corrections: Vec<Value>,
    /// n10 F3b (K11.10): the notes `missions_remember` wrote (`<hash>:<file>`,
    /// the newest last), for hosts that cannot read the files back. Older
    /// builds ignore it.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub memory_written: Vec<String>,
    /// The coordinator's merge of each verified agent (`merge.rs`): agent id to
    /// {state: merged|waiting|conflict|owner|resolving|failed, branch, target, files, reason, atMs}.
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub agent_merges: std::collections::BTreeMap<String, Value>,
    /// The coordinator's steps for each agent (`steps.rs`): agent id to [{text, done}].
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub agent_steps: std::collections::BTreeMap<String, Value>,
    /// The agents that get their own Git copy of the project: asked with
    /// `isolation: "worktree"`, or by default (Maintainer, 16 Nov 2026, option A:
    /// the Coordinator's agents work like project threads; `default_copy`).
    /// Every other agent works in the project folder, like the coordinator.
    /// Older builds ignore it.
    #[serde(default, skip_serializing_if = "std::collections::BTreeSet::is_empty")]
    pub isolated_agents: std::collections::BTreeSet<String>,
    /// n10 D2 (`cross.rs`): the verifiers the coordinator started, verifier
    /// id to {of, requirementRev, model, candidateModel, startPoint,
    /// sharedFolder, callId}. The app's own, never part of the owner's
    /// settings patch; older builds ignore it.
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub verifiers: std::collections::BTreeMap<String, Value>,
    /// What starts programs and every checkout of the repository shares
    /// (`merge.rs`, RV2 round 3 H1): kept once, with the first agent checkout,
    /// and changed only by the owner's "Merge with them". The app's own,
    /// never part of the owner's settings patch or view; older builds ignore it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub merge_reference: Option<Value>,
    /// n10-G2b: each agent's zone, as the coordinator gave it
    /// (`missions_start_agents` with `zone`): agent id to folders or files
    /// relative to the project folder. An agent without an entry has the
    /// whole folder. Never part of the owner's settings patch or view; older
    /// builds ignore it.
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub agent_zones: std::collections::BTreeMap<String, Vec<String>>,
    /// n10-G1b (K5.1): the repository each agent's own copy comes from, when
    /// the coordinator named one (`repo`) or the owner's choice stood for it:
    /// agent id to the repository's root, canonical. Its copies, its folder
    /// and its delivery all go through that repository. Older builds ignore it.
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub agent_repos: std::collections::BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "std::collections::BTreeSet::is_empty")]
    pub agent_local_worktree_sources: std::collections::BTreeSet<String>,
    /// n10-G1a (K10.1): the repository the owner chose for the project's own
    /// checkouts (among several found, or pointed to at any depth), canonical.
    /// Empty: the app looks itself, down to depth 2. Older builds ignore it.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub repo_roots: Vec<String>,
    /// n10-G1a: the repositories found while the owner has not chosen yet:
    /// the question "which repository do we work on" (one card, U1a). Cleared
    /// by the answer. Older builds ignore it.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub repo_question: Vec<String>,
    /// n10-G1a: what was already said about the repository, so each is said
    /// once: `found:<root>`, `no_commit:<root>`, `ask:<roots>`. Older builds
    /// ignore it.
    #[serde(default, skip_serializing_if = "std::collections::BTreeSet::is_empty")]
    pub repo_said: std::collections::BTreeSet<String>,
    /// F3-V3: the saved settings could not be read; these are
    /// [`Settings::locked`], never saved, and no new agent starts. Set only
    /// by the store's read.
    #[serde(skip)]
    pub unreadable: bool,
    /// F3-V3: the unreadable text an owner's confirmed reset replaced, kept
    /// as it was (nothing deleted). Older builds ignore it.
    #[serde(default, skip_serializing)]
    pub unreadable_backup: Option<String>,
}

impl std::fmt::Debug for Settings {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Settings")
            .field("public", &serde_json::to_value(self).map_err(|_| std::fmt::Error)?)
            .field("agent_env_names", &self.agent_env.keys().collect::<Vec<_>>())
            .field("has_unreadable_backup", &self.unreadable_backup.is_some())
            .finish()
    }
}

/// SQLite writer only. Never expose this representation in a view or event.
pub(crate) fn private_settings_json(settings: &Settings) -> String {
    let mut value = serde_json::to_value(settings).expect("settings serialize");
    value["agentEnv"] = serde_json::to_value(&settings.agent_env).expect("environment serializes");
    if let Some(backup) = &settings.unreadable_backup {
        value["unreadableBackup"] = Value::String(backup.clone());
    }
    value.to_string()
}

fn is_true(value: &bool) -> bool {
    *value
}

impl Default for Settings {
    fn default() -> Self {
        Settings {
            goal: String::new(),
            local_access: true,
            preapproved_folder_paths: vec![],
            removed_folder_paths: vec![],
            use_worktrees: false,
            fetch_before_start: false,
            project_messages: true,
            agent_env: Default::default(),
            setup_command: None,
            min_free_gb: 30,
            heavy_commands: vec![],
            agent_environment_notices: Default::default(),
            nudge_after_seconds: DEFAULT_NUDGE_AFTER_SECONDS,
            restart_after_seconds: DEFAULT_RESTART_AFTER_SECONDS,
            give_up_after_seconds: DEFAULT_GIVE_UP_AFTER_SECONDS,
            coordinator_target: None,
            finished_at_ms: None,
            watch_only_own: false,
            watched_conversations: vec![],
            agent_targets: Default::default(),
            agent_default_target: None,
            resume_after_limit: true,
            ask_before_merge: false,
            agent_checks: Default::default(),
            check_verification: Default::default(),
            accepted_files: Default::default(),
            check_details: Default::default(),
            checks: vec![],
            check_requests: vec![],
            corrections: vec![],
            memory_written: vec![],
            agent_merges: Default::default(),
            agent_steps: Default::default(),
            isolated_agents: Default::default(),
            verifiers: Default::default(),
            merge_reference: None,
            agent_zones: Default::default(),
            agent_repos: Default::default(),
            agent_local_worktree_sources: Default::default(),
            repo_roots: vec![],
            repo_question: vec![],
            repo_said: Default::default(),
            unreadable: false,
            unreadable_backup: None,
        }
    }
}

/// The same folder, written another way (a slash at the end; on Windows also `/` and letter case).
pub fn same_folder(a: &str, b: &str) -> bool {
    let plain = |path: &str| {
        let path = if cfg!(windows) { path.trim().replace('/', "\\").to_lowercase() } else { path.trim().to_owned() };
        match path.trim_end_matches(['/', '\\']) { "" => path.clone(), kept => kept.to_owned() }
    };
    plain(a) == plain(b)
}

impl Settings {
    /// The owner's model for all agents, when the saved value names one. A
    /// damaged value names none: the agents run on the coordinator's, which is
    /// what Project settings shows then. A damaged effort is the model's own default.
    pub fn agents_target(&self) -> Option<std::borrow::Cow<'_, Value>> {
        let target = self.agent_default_target.as_ref().filter(|t| t["selectedModelId"].as_str().is_some_and(|id| !id.trim().is_empty()))?;
        if target.get("reasoningEffort").is_none_or(|effort| effort.is_string() || effort.is_null()) {
            return Some(std::borrow::Cow::Borrowed(target));
        }
        let mut target = target.clone();
        target.as_object_mut()?.remove("reasoningEffort");
        Some(std::borrow::Cow::Owned(target))
    }

    /// Whether the owner took `folder` out of the project and did not give it again.
    pub fn folder_removed(&self, folder: &str) -> bool {
        self.removed_folder_paths.iter().any(|gone| same_folder(gone, folder))
            && !self.preapproved_folder_paths.iter().any(|kept| same_folder(kept, folder))
    }

    /// F3-V3: what a project whose saved settings cannot be read runs on:
    /// every capability at its most restrictive value (no folder access, no
    /// pre-approved folders, one at a time), marked `unreadable` so no new
    /// agent starts. "Continue after the limit" stays on (RV2 T2): it grants
    /// no access, and off would stop an agent waiting at its limit, also
    /// after a reset that kept these values. "Ask me before merging" is on:
    /// whether the owner had it is not known.
    pub fn locked() -> Self {
        Settings {
            local_access: false,
            preapproved_folder_paths: vec![],
            resume_after_limit: true,
            ask_before_merge: true,
            project_messages: false,
            unreadable: true,
            ..Settings::default()
        }
    }

    /// F3-V3 (RV2 T3): [`Settings::locked`] plus the app's own per-agent facts
    /// read one field at a time from the unreadable text, so an existing
    /// agent keeps its model, effort, checkout, merge and repository. A field
    /// that cannot be read stays empty. No owner capability is taken from the
    /// text: those stay locked.
    pub fn locked_from(text: &str) -> Self {
        let mut s = Settings::locked();
        let Ok(Value::Object(map)) = serde_json::from_str::<Value>(text) else {
            return s;
        };
        fn take<T: serde::de::DeserializeOwned>(map: &serde_json::Map<String, Value>, key: &str) -> Option<T> {
            map.get(key).and_then(|v| serde_json::from_value(v.clone()).ok())
        }
        if let Some(v) = take(&map, "agentTargets") { s.agent_targets = v; }
        if let Some(v) = take(&map, "agentDefaultTarget") { s.agent_default_target = v; }
        if let Some(v) = take(&map, "agentChecks") { s.agent_checks = v; }
        if let Some(v) = take(&map, "agentMerges") { s.agent_merges = v; }
        if let Some(v) = take(&map, "agentSteps") { s.agent_steps = v; }
        if let Some(v) = take(&map, "isolatedAgents") { s.isolated_agents = v; }
        if let Some(v) = take(&map, "verifiers") { s.verifiers = v; }
        if let Some(v) = take(&map, "mergeReference") { s.merge_reference = v; }
        if let Some(v) = take(&map, "agentZones") { s.agent_zones = v; }
        if let Some(v) = take(&map, "agentRepos") { s.agent_repos = v; }
        if let Some(v) = take(&map, "agentLocalWorktreeSources") { s.agent_local_worktree_sources = v; }
        if let Some(v) = take(&map, "repoRoots") { s.repo_roots = v; }
        if let Some(v) = take(&map, "repoQuestion") { s.repo_question = v; }
        if let Some(v) = take(&map, "repoSaid") { s.repo_said = v; }
        s
    }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Project {
    pub workspace_id: String,
    pub tenant_id: String,
    pub owner_id: String,
    pub coordinator_conversation_id: String,
    pub lifecycle: Lifecycle,
    pub model_id: Option<String>,
    pub settings: Settings,
    pub settings_revision: u64,
    pub autonomy: Option<Value>,
    pub autonomy_revision: u64,
    pub data_policy: Option<Value>,
    pub data_policy_revision: u64,
    pub coordinator_run_id: Option<String>,
    pub revision: u64,
    pub migrated_from: Option<String>,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
}

impl Project {
    /// `controlled | automatic | autonomous`, or `None` when the owner never chose.
    pub fn autonomy_mode(&self) -> Option<&str> {
        self.autonomy.as_ref()?.get("mode")?.as_str()
    }

    /// The mission ended by itself and nothing was asked of it since.
    pub fn finished(&self) -> bool {
        self.settings.finished_at_ms.is_some()
    }

    /// "Keep results on this device": the wake turn then carries no agent text.
    pub fn device_only(&self) -> bool {
        self.data_policy
            .as_ref()
            .and_then(|p| p.get("boundary"))
            .and_then(Value::as_str)
            == Some("device_only")
    }
}

/// What creates a project row.
#[derive(Debug, Clone)]
pub struct NewProject {
    pub workspace_id: String,
    pub tenant_id: String,
    pub owner_id: String,
    pub coordinator_conversation_id: String,
    pub model_id: Option<String>,
    pub settings: Settings,
    pub migrated_from: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Agent {
    pub agent_id: String,
    pub workspace_id: String,
    pub conversation_id: String,
    pub title: String,
    pub instructions: String,
    pub state: AgentState,
    pub run_id: Option<String>,
    pub worktree_path: Option<String>,
    pub waiting_reason: Option<String>,
    pub last_answer: Option<String>,
    pub unread: bool,
    pub restarts: u32,
    pub nudged_at_ms: Option<i64>,
    /// The run's journal length when the poll last saw it grow.
    pub observed_seq: u64,
    pub last_activity_at_ms: Option<i64>,
    pub revision: u64,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
    /// n10 A1 (K4.1): the requirement's revision, from 1; every message
    /// delivered to the agent is a new one (K4.2).
    pub requirement_rev: u64,
    /// n10 A1 (K4.1): the result expected, in one sentence; `None`: the title.
    pub expected: Option<String>,
}

/// Why a stopped agent stopped: the owner turned the coordinator off while it worked
/// (SPEC-BARA-STANGA: its card says "Stopped when you turned off the coordinator").
pub const STOPPED_WITH_COORDINATOR: &str = "coordinator_off";
/// Who ended a `done` agent (SPEC-SINCRONIZARE S9: "Ended by the Coordinator"): its
/// `missions_close_agents`, or the owner's "Accept as is". Cleared by its next message.
pub const CLOSED_BY_COORDINATOR: &str = "closed_by_coordinator";
pub const ACCEPTED_BY_OWNER: &str = "accepted_by_owner";
/// Why a `cancelled` agent ended: the owner deleted its conversation (Maintainer, 13 Nov 2026).
pub const DELETED_BY_OWNER: &str = "deleted_by_owner";
/// R4 (1.1.69.8): `waiting_reason` of an Idle agent whose last turn was
/// stopped (Stop in its own window): it is not "being checked", it stopped.
pub const STOPPED_IN_TURN: &str = "stopped_in_turn";
/// `waiting_reason` of a Queued agent whose coordinator's words arrived while a turn the owner
/// started in its chat was still running. They wait for that turn; if the owner stops it, they keep
/// waiting and the agent stays stopped (1.1.76.2, D20 "stopped").
pub const BEHIND_OWNER_TURN: &str = "behind_owner_turn";
/// `waiting_reason` of a Waiting agent whose turn the owner's pause of the project stopped (F04).
/// It starts again when the project resumes, unless the owner left it out.
pub const PAUSED_WITH_PROJECT: &str = "project_paused";

/// The owner's pause of a project (`engine/pause.rs`).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Pause {
    pub at_ms: i64,
    /// Turns that waited for the owner when the pause began: an answer lets them go on.
    pub kept: Vec<String>,
    /// The coordinator's turn asked to stop, until its updates are put back.
    pub coordinator_run: Option<String>,
}

impl Agent {
    /// Paused at its provider's usage limit: the run resumes by itself when
    /// the limit resets, so the owner has nothing to do.
    pub fn quota_paused(&self) -> bool {
        self.state == AgentState::Waiting && self.waiting_reason.as_deref() == Some("quota")
    }

    /// Stopped by the owner's pause of the project; it goes on when the project does.
    pub fn paused_with_project(&self) -> bool {
        self.state == AgentState::Waiting && self.waiting_reason.as_deref() == Some(PAUSED_WITH_PROJECT)
    }

    /// Waits for the owner's approval, answer or message.
    pub fn waits_for_owner(&self) -> bool {
        self.state == AgentState::Waiting && !self.quota_paused() && !self.paused_with_project()
    }

    /// The state the screens show: a usage-limit pause reads as queued work
    /// (it goes on by itself), never as "Waiting on you".
    pub fn shown_state(&self) -> AgentState {
        if self.stopping() { AgentState::Working } else if self.quota_paused() || self.paused_with_project() { AgentState::Queued } else { self.state }
    }

    /// The runtime has yet to confirm that the interrupted turn ended.
    pub fn stopping(&self) -> bool {
        self.waiting_reason.as_deref() == Some(crate::engine::STOPPING)
    }
}

#[derive(Debug, Clone)]
pub struct NewAgent {
    pub agent_id: String,
    pub workspace_id: String,
    pub conversation_id: String,
    pub title: String,
    pub instructions: String,
    pub state: AgentState,
    pub worktree_path: Option<String>,
}

/// The coordinator's inbox recipient.
pub const COORDINATOR: &str = "coordinator";

/// n10 E1 (K8.1, E1.2): how soon an event reaches the coordinator. Fixed by
/// the event's type ([`EventKind::priority`]); no model ever chooses it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Priority {
    /// Wakes the coordinator as soon as it is free.
    Decide,
    /// Its row is in the chat at once; the model is woken at the first
    /// `decide` or 30 s after the first waiting `inform`.
    Inform,
    /// Rides along with the next wake; never wakes by itself.
    Quiet,
}

impl Priority {
    pub fn as_str(self) -> &'static str {
        match self {
            Priority::Decide => "decide",
            Priority::Inform => "inform",
            Priority::Quiet => "quiet",
        }
    }
}

/// n10 E1 (K8.1): the type of an event for the coordinator, stored with the
/// event (`missions_inbox.event_kind`). The table of priorities is
/// [`EventKind::priority`] and nothing else.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum EventKind {
    /// An agent failed for good (after its one automatic restart, or a turn
    /// the engine did not start).
    AgentFailed,
    /// An agent's question or approval waited `UNANSWERED_WAKE_MS` for the owner.
    QuestionUnanswered,
    /// The owner wrote to an agent in its conversation (K8.3).
    OwnerWrote,
    /// Two agents changed the same files, or a merge conflicts.
    FileConflict,
    /// Every agent one `missions_start_agents` call started has ended.
    CallFinished,
    /// The owner answered or dismissed a `missions_ask_owner` card (E2.4).
    OwnerAnswered,
    /// A check stopped counting: the work changed after it (stale evidence).
    EvidenceStale,
    /// A delivery was held, failed, or waited more than 10 minutes.
    DeliveryProblem,
    /// The agent stayed silent after a nudge and a restart: possibly stuck (K9.6).
    PossiblyStuck,
    /// An agent ended its turn while others of its call still work.
    AgentFinished,
    /// The owner answered an agent's question the coordinator was woken about.
    QuestionAnswered,
    /// A delivery (merge) went through.
    Delivered,
    /// A step ran long, with progress (K9.5), or an agent was restarted once.
    LongStep,
    /// A delivery waits on something that passes by itself (under 10 minutes).
    DeliveryWaiting,
    /// A turn of another conversation of the project the coordinator watches.
    WatchNotice,
    /// The app flagged something it saw, for information only (F4).
    AppSignal,
    /// The owner renamed, closed, reopened or deleted an agent, or chose on a
    /// merge card.
    OwnerAction,
    /// Agents talked to each other.
    PeerNote,
    /// Another of the owner's projects wrote to this one (`project_messages`).
    ProjectMessage,
}

impl EventKind {
    pub const ALL: [EventKind; 19] = [
        EventKind::AgentFailed,
        EventKind::QuestionUnanswered,
        EventKind::OwnerWrote,
        EventKind::FileConflict,
        EventKind::CallFinished,
        EventKind::OwnerAnswered,
        EventKind::EvidenceStale,
        EventKind::DeliveryProblem,
        EventKind::PossiblyStuck,
        EventKind::AgentFinished,
        EventKind::QuestionAnswered,
        EventKind::Delivered,
        EventKind::LongStep,
        EventKind::DeliveryWaiting,
        EventKind::WatchNotice,
        EventKind::AppSignal,
        EventKind::OwnerAction,
        EventKind::PeerNote,
        EventKind::ProjectMessage,
    ];

    /// The fixed table of K8.1.
    pub fn priority(self) -> Priority {
        match self {
            EventKind::AgentFailed
            | EventKind::QuestionUnanswered
            | EventKind::OwnerWrote
            | EventKind::FileConflict
            | EventKind::CallFinished
            | EventKind::OwnerAnswered
            | EventKind::EvidenceStale
            | EventKind::DeliveryProblem
            | EventKind::PossiblyStuck
            | EventKind::ProjectMessage => Priority::Decide,
            EventKind::AgentFinished
            | EventKind::QuestionAnswered
            | EventKind::Delivered
            | EventKind::LongStep
            | EventKind::DeliveryWaiting
            | EventKind::WatchNotice
            | EventKind::AppSignal => Priority::Inform,
            EventKind::OwnerAction | EventKind::PeerNote => Priority::Quiet,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            EventKind::AgentFailed => "agent_failed",
            EventKind::QuestionUnanswered => "question_unanswered",
            EventKind::OwnerWrote => "owner_wrote",
            EventKind::FileConflict => "file_conflict",
            EventKind::CallFinished => "call_finished",
            EventKind::OwnerAnswered => "owner_answered",
            EventKind::EvidenceStale => "evidence_stale",
            EventKind::DeliveryProblem => "delivery_problem",
            EventKind::PossiblyStuck => "possibly_stuck",
            EventKind::AgentFinished => "agent_finished",
            EventKind::QuestionAnswered => "question_answered",
            EventKind::Delivered => "delivered",
            EventKind::LongStep => "long_step",
            EventKind::DeliveryWaiting => "delivery_waiting",
            EventKind::WatchNotice => "watch_notice",
            EventKind::AppSignal => "app_signal",
            EventKind::OwnerAction => "owner_action",
            EventKind::PeerNote => "peer_note",
            EventKind::ProjectMessage => "project_message",
        }
    }

    pub fn parse(text: &str) -> Option<EventKind> {
        EventKind::ALL.into_iter().find(|kind| kind.as_str() == text)
    }
}

/// `kind` of a message to an agent that holds the owner's own words.
pub const OWNER_WORDS: &str = "owner";

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InboxItem {
    pub id: i64,
    pub workspace_id: String,
    pub recipient: String,
    pub kind: String,
    pub body: String,
    pub created_at_ms: i64,
    pub delivered_at_ms: Option<i64>,
    pub delivered_run_id: Option<String>,
    /// n10 E1: the event's type (`None`: a row from before stage 4, or a
    /// message to an agent).
    #[serde(skip)]
    pub event: Option<EventKind>,
}

impl InboxItem {
    /// n10 E1 (K8.1): when this event reaches the coordinator. A row written
    /// before stage 4 keeps the behavior it had then: the owner's actions,
    /// agents' notes, merge and shared-file notes ride along (quiet); the
    /// rest woke the coordinator as soon as it was free (decide).
    pub fn priority(&self) -> Priority {
        match self.event {
            Some(kind) => kind.priority(),
            None if crate::owner_actions::is_quiet(self) => Priority::Quiet,
            None => Priority::Decide,
        }
    }
}

/// One run's reported tokens (`missions_usage`). `input` counts every
/// prompt token, cached ones included, as the Usage view reads it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UsageRecord {
    pub run_id: String,
    pub workspace_id: String,
    pub conversation_id: String,
    pub model_id: Option<String>,
    pub input: Option<u64>,
    pub output: Option<u64>,
    pub cache_read: Option<u64>,
    pub cache_write: Option<u64>,
    pub total: u64,
    pub recorded_at_ms: i64,
}
