//! The engine: the five tools' operations, the scheduler (parallel limit),
//! the poll that posts results and wakes the coordinator, and the watchdog's
//! actions. Everything outside SQLite goes through [`Ports`], so the whole
//! flow is tested here with fakes; the shell implements the ports over the
//! agent runtime, the conversations store and the project folder.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard};

use sha2::{Digest, Sha256};

use crate::error::{MissionsError, MissionsResult};
use crate::model::{Agent, AgentState, Lifecycle, NewAgent, NewProject, Project, Settings, COORDINATOR};
use crate::store::MissionsStore;
use crate::text::{self, Code};
use crate::watchdog;

// The methods of Missions live in these files by topic; each is a plain impl block.
mod agents;
mod checkouts;
mod observe;
pub(crate) mod owed;
mod retire;
mod ports;
mod start;
mod owner_task;
mod passes;
mod pause;
mod tick;
mod wake;

/// The receipt kind that records which coordinator turn started an agent.
pub const STARTED_POST: &str = "started";

/// Who a run is for: a helper agent (permission follows the autonomy mode) or
/// the coordinator's wake turn (its own permission).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Role {
    Agent,
    Coordinator,
}

/// A run the engine asks the shell to start, from the coordinator's last run
/// (model, harness, effort).
#[derive(Debug, Clone, PartialEq)]
pub struct RunStart {
    pub role: Role,
    /// Idempotency: the same key finds the same run again.
    pub key: String,
    pub conversation_id: String,
    /// What the model reads.
    pub prompt: String,
    /// What the chat shows as the turn's message.
    pub display_prompt: String,
    /// The agent's own checkout (worktrees on), else the project folder.
    pub workspace_root: Option<String>,
    /// n10-G2b: the agent's zone, folders or files relative to the project
    /// folder; empty is the whole folder. The shell opens the run's turn in
    /// the journal on this zone only. Never a barrier: the CLI writes where it
    /// writes.
    pub zone: Vec<String>,
}

/// n10-G2b: what the journal saw a finished turn change, as paths relative
/// to the project folder with `/`. `scoped`: the turn had a zone, so
/// `outside` lists what changed elsewhere in the folder meanwhile.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct TurnFiles {
    /// The journal closed the turn; until then the lists are not whole.
    pub finished: bool,
    pub scoped: bool,
    pub inside: Vec<String>,
    pub outside: Vec<String>,
}

/// n10-G2b.6, G2b.7: the answer to "put this file back as it was before the turn".
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FileRestore {
    /// Done; `undo` is the journal turn that recorded it (its Undo).
    Restored { undo: String },
    /// The file changed after that turn: left as it is.
    ChangedSince,
    /// The journal holds no snapshot of that file for that turn.
    NoSnapshot,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Phase {
    /// Its turn is active.
    Running,
    /// It waits for an approval or an answer from the owner.
    Waiting,
    /// Its provider's usage limit is reached. The run is paused, not ended:
    /// the app resumes the same run by itself once the limit resets.
    QuotaPaused,
    Finished,
    Failed,
    Cancelled,
    /// It ended because the app stopped (or vanished from the journal).
    Interrupted,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Observation {
    pub phase: Phase,
    /// The run's last answer (empty when none).
    pub answer: String,
    /// A failure's code or sentence.
    pub error: Option<String>,
    /// The run's journal length; growth is activity.
    pub seq: u64,
}

/// K9.1 (n10 A2): how a run's failure is treated. The table is the
/// runtime's (`runtime::failure_classes`); the shell answers it through
/// `Ports::failure_class`. An unclassified code is treated as `Safe`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FailureClass {
    /// Never restarted: no git, model unavailable, signed out, refused, misconfigured.
    Safe,
    /// Restarted at most once: network, 5xx, the app went away.
    Transient,
    /// A usage limit: the agent pauses until it resets.
    Limit,
}

impl FailureClass {
    /// The class as the turns ledger keeps it (`error_class`).
    pub fn as_str(self) -> &'static str {
        match self {
            FailureClass::Safe => "safe",
            FailureClass::Transient => "transient",
            FailureClass::Limit => "limit",
        }
    }
}

/// The owner's latest words in the coordinator chat.
#[derive(Debug, Clone, PartialEq)]
pub struct OwnerMessage {
    pub text: String,
    /// When they were written (ms since the epoch), when the store knows.
    pub at_ms: Option<i64>,
    /// The coordinator's own replies to the owner since then.
    pub replies_since: usize,
}

/// n10 F3: one of the owner's own messages in the coordinator chat, with
/// the id `missions_remember` takes as `sourceMessageId`.
#[derive(Debug, Clone, PartialEq)]
pub struct OwnerSaid {
    pub id: String,
    pub at: String,
    pub text: String,
}

/// One row of a conversation, as `missions_read_agent` returns it.
#[derive(Debug, Clone, PartialEq)]
pub struct ChatRow {
    pub role: String,
    pub at: String,
    pub text: String,
}

pub use ports::Ports;
pub use passes::Polled;
pub(crate) use passes::{in_pass, serial_held_here};
pub(crate) use tick::FirstFailure;

/// n10 E1 (E1.4): a run's step in flight.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StepNow {
    /// What the step is (`run cargo test`, `edit src/app.rs`), when known.
    pub label: Option<String>,
    pub running_ms: i64,
}

/// An owner turn in the coordinator chat (from the playbook hook).
#[derive(Debug, Clone)]
pub struct CoordinatorTurn {
    pub workspace_id: String,
    pub tenant_id: String,
    pub owner_id: String,
    pub coordinator_conversation_id: String,
    pub run_id: String,
    pub model_id: Option<String>,
    /// The owner's words (the goal of a new project).
    pub words: String,
    /// A turn Missions started itself (a wake). Its model was chosen when it
    /// was launched, so it never replaces the owner's later choice.
    pub by_missions: bool,
}

/// How a message reached an agent.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Delivery {
    /// Steered into its running turn.
    Steered,
    /// Waits for its current turn to end.
    Queued,
    /// Starts a new turn now (or as soon as a slot frees).
    Started,
    /// Native delivery may have happened; never automatically send it again.
    Unconfirmed,
    /// The same tool request was already handled by an earlier turn.
    Handled,
    /// F3-V3 (RV2 N1): the project's settings cannot be read, so no turn
    /// starts; the message waits in the inbox until the owner resets them.
    HeldUnreadable,
    /// F04: the owner put the project on pause; the message waits for its end.
    HeldPaused,
    /// n10 F1.7: the words cannot reach the agent, and why (for the model).
    Failed(&'static str),
}

/// n10 F1.7: why words did not reach an agent, in the coordinator's words.
/// SOL-24n: the id prefix of a Coordinator message waiting in the agent's chat for its next turn.
pub const MISSIONS_QUEUED: &str = "missions-queued:";
pub const NOT_DELIVERED_DELETED: &str = "the owner deleted this agent's conversation, so it cannot receive messages; start a new agent if the work is still needed";
/// SOL-24n 0036: turn fact holding when the owner pressed Stop on the agent's card.
pub(crate) const OWNER_STOPPED_AT_FACT: &str = "ownerStoppedAtMs";
/// 1.1.82 (notes as facts): what the app does, with no order in it.
pub const NOT_DELIVERED_STOPPED_BY_OWNER: &str = "the owner stopped this agent, so the app keeps it stopped until the owner starts it again themselves: by writing in its conversation or reopening it from its thread. What they write to you does not start it; if they want it to go on, tell them so in one line";
pub const NOT_DELIVERED_TAKEN_OVER: &str = "another agent took over this work and is at it now; write to that one (missions_list_agents)";
pub const NOT_DELIVERED_ARCHIVED: &str = "this project is archived, so no agent runs in it";
pub const NOT_DELIVERED_SUPERSEDED: &str = "the agent's turn changed before these words were confirmed, so they were not sent again; read the agent before sending them again";

pub const TITLE_MAX: usize = 120;
pub const INSTRUCTIONS_MAX: usize = 20_000;
pub const MESSAGE_MAX: usize = 20_000;
pub const NOTE_MAX: usize = 4_000;
/// The most agents one `missions_close_agents` call closes.
pub const CLOSE_MAX: usize = 50;
/// What a reopened agent is told when the coordinator gives no note.
pub const REOPEN_DEFAULT: &str = "The owner reopened this task. Continue it.";
pub const AGENTS_PER_CALL: usize = 8;
/// `missions_read_agent`: rows by default and at most.
pub const READ_DEFAULT: usize = 20;
pub const READ_MAX: usize = 100;
/// The owner's words attached to an agent are cut at this many characters.
pub const OWNER_WORDS_MAX: usize = 8_000;
/// A wake whose run shows no new step for this long is stopped and its
/// events go back in the queue. A wake that keeps working is never stopped.
pub const WAKE_SILENT_MS: i64 = 5 * 60_000;
/// A coordinator wake whose start was refused (no run was born) is tried
/// again after this long, doubling with each refusal in a row up to
/// `WAKE_RETRY_MAX_MS`, forever (RV1 A3-R2, RV2 K3): a refusal is often
/// passing (a busy conversation, no network, a sign-in) and never drops the
/// events. A failed lookup counts as a refusal.
const WAKE_RETRY_MS: i64 = 30_000;
const WAKE_RETRY_MAX_MS: i64 = 5 * 60_000;
/// After refusals without a break for this long, the owner gets a card
/// (`WakeRefused`); the events stay queued and the retries go on.
pub const WAKE_REFUSED_CARD_MS: i64 = 15 * 60_000;
/// How long the events of a failed wake wait before the next try, by the
/// number of failures in a row; after the last one they are set aside, so a
/// wake that always fails cannot loop.
pub const WAKE_BACKOFF_MS: [i64; 2] = [60_000, 5 * 60_000];
pub const WAKE_MAX_FAILURES: u32 = 3;
/// `delivered_run_id` of events a wake failed to handle three times in a row.
pub const WAKE_GAVE_UP: &str = "wake-gave-up";
/// A run the journal does not know yet is given this long to appear.
const START_GRACE_MS: i64 = 60_000;
/// Journal events a nudge itself may add (the steered message, its echo,
/// the turn's acknowledgement): growth up to this after a nudge is not the
/// agent waking up.
pub const NUDGE_ECHO_EVENTS: u64 = 8;
/// A restart whose old run is still stopping after this is cancelled again.
pub(crate) const RESTART_STOP_MS: i64 = 30_000;
/// The poll runs every two seconds. A longer gap between two polls of a
/// project means the PC slept (or the app was frozen): that time is not the
/// agents' silence.
pub const SUSPEND_GAP_MS: i64 = 90_000;
/// n10 Z9 (RV5 N1): polls on which the runtime could not be asked about a
/// lost start before the start is sent again.
const LOOKUP_TRIES: u32 = 5;

/// `waiting_reason` of an agent whose old run is stopping before its restart.
const RESTARTING: &str = "restarting";
/// Round 2 (16 Nov 2026, R2-F3): `waiting_reason` of an agent whose stopped
/// run has not ended yet: stopped and still ending, or queued for a message
/// until it ended. The stop is sent again every `RESTART_STOP_MS`.
pub const STOPPING: &str = "stopping";
/// n10 A2 (K7.10): `waiting_reason` of an agent interrupted while an action
/// that leaves the computer was under way; it waits for the owner's answer.
pub const EXTERNAL_ACTION: &str = "external_action";
/// n10 A2 (K9.1): how long an agent whose run ended at its usage limit
/// waits before its turn starts again.
pub const LIMIT_PAUSE_MS: i64 = 30 * 60_000;

/// Why an agent's run is started: its turn's first start, again after a
/// short turn cut off from outside (counts as its one restart), or again
/// after a usage-limit pause (does not).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Again {
    First,
    CutOff,
    Limit,
    /// After the owner's pause of the project (F04): not a restart either.
    Pause,
}

/// Historical progress-only wake interval, kept as a clock advance in tests.
#[cfg(test)]
pub const INFORM_BATCH_MS: i64 = 30_000;
/// n10 E1 (E1.3, K8.7, K14): the most events one wake takes; the rest wait
/// for the next one, never dropped.
pub const EVENTS_PER_WAKE: usize = 50;
/// n10 E1 (K8.8, K14): a coordinator taken up after a pause longer than this
/// starts with the app's summary.
pub const RESUME_IDLE_MS: i64 = 30 * 60_000;

/// n10 E1 (K8.1, E1.3): the events a wake takes now, in their order, or
/// `None` until an event requires a decision. Progress and quiet events remain
/// available and can ride the same turn with the decision that needs it.
/// Every `decide` goes first, then the rest from the oldest, at most
/// `EVENTS_PER_WAKE`.
pub(crate) fn wake_group(pending: Vec<crate::model::InboxItem>) -> Option<Vec<crate::model::InboxItem>> {
    use crate::model::Priority;
    if !pending.iter().any(|i| i.priority() == Priority::Decide) {
        return None;
    }
    let (mut group, rest): (Vec<_>, Vec<_>) = pending.into_iter().partition(|i| i.priority() == Priority::Decide);
    group.sort_by_key(|i| i.id);
    let mut rest = rest;
    rest.sort_by_key(|i| i.id);
    group.extend(rest);
    group.truncate(EVENTS_PER_WAKE);
    Some(group)
}

pub struct Missions {
    pub store: MissionsStore,
    pub ports: Arc<dyn Ports>,
    locks: passes::ProjectLocks,
    passes: passes::Passes,
    routine_reconcile_errors: Mutex<HashMap<String,String>>,
    pub(crate) manual_checks: Mutex<HashMap<String, crate::project_commands::ManualCheck>>,
    /// The agents whose check the owner is running again (`repeat_check`).
    pub(crate) repeating: Mutex<std::collections::HashSet<String>>,
    /// Each project's latest wake: its progress and its failures in a row.
    wakes: Mutex<HashMap<String, WakeWatch>>,
    /// n10 A3: the unconfirmed wake groups already looked up since the start.
    wake_lookups: Mutex<std::collections::HashSet<String>>,
    /// n10 A1 0006 (RV2 N1a): the turns whose follow-up failed and was
    /// already said in the log since the app started (said once, retried
    /// every poll).
    pub(crate) follow_ups_logged: Mutex<std::collections::HashSet<String>>,
    pub(crate) lesson_errors: Mutex<std::collections::HashSet<String>>,
    /// When each project was last polled, to notice a sleep between polls.
    pub(crate) last_poll: Mutex<HashMap<String, i64>>,
    /// n10 A2b: when each run was last written as seen alive.
    alive_stamps: Mutex<HashMap<String, i64>>,
    /// Tool calls and owner actions only queue agents; the poll starts them.
    launch_on_poll: std::sync::atomic::AtomicBool,
    /// What the Coordinator remembers of each project's other conversations.
    pub(crate) watch: Mutex<HashMap<String, Arc<Mutex<crate::watch::WatchState>>>>,
    /// Whether each project's coordinator was working at the last poll: the
    /// sidebar card is written again when that turns (a turn that ends
    /// without changing any agent still ends "Working…").
    coordinator_seen: Mutex<HashMap<String, bool>>,
    /// n10 T3 (RV4 E-F2): when the engine first saw each late occurrence;
    /// it is told once it is complete (`late_observations::SETTLE_MS`).
    pub(crate) late_seen: Mutex<HashMap<String, i64>>,
    /// Bounded receipt lookup advances past unresolved rows on later polls.
    pub(crate) steer_cursor: Mutex<HashMap<String, i64>>,
    /// The last delivery each project's running coordinator refused, by identity.
    pub(crate) steer_refused: Mutex<HashMap<String, String>>,
    /// Projects whose deliveries were looked at once since the app started.
    pub(crate) steers_resumed: Mutex<std::collections::HashSet<String>>,
    /// When each unconfirmed delivery to a coordinator is asked about next.
    pub(crate) steer_looks: Mutex<HashMap<String, crate::coordinator_steer::NextLook>>,
    /// n10 A1 (K12.6): projects whose JSON checks were reconciled with the
    /// ledger since the app started.
    legacy_reconciled: Mutex<std::collections::HashSet<String>>,
    /// N33: where each project's open turns of the owner were at the last poll.
    pub(crate) direct_shown: Mutex<std::collections::HashMap<String, Vec<(String, Phase)>>>,
    /// n10 E1 (K8.8): projects whose coordinator had its first wake since
    /// the app started (that wake carries the summary).
    resumed: Mutex<std::collections::HashSet<String>>,
    /// n10 Z9 (Z9.4): projects whose coordinator had a turn begin since the
    /// app started. A coordinator with a turn from before (even one that
    /// ended while the app was closed) gets the summary at its first wake.
    begun_here: Mutex<std::collections::HashSet<String>>,
    /// 1.1.73.6: when this start of the app began (`ports.now_ms`). Only a
    /// coordinator that worked before it was restarted: a project created in
    /// this session got "State of the project" 35 s after its own report.
    started_ms: i64,
    /// 1.1.73.4: agents whose own copy a poll is making now (`prepare_checkouts`),
    /// so an overlapping poll neither makes it twice nor starts the agent first.
    pub(crate) preparing: Mutex<std::collections::HashSet<String>>,
    /// Agents whose work is being merged now, until what git did is stored.
    pub(crate) delivering: Mutex<std::collections::HashSet<String>>,
    /// n10 Z9 (RV5 N1): each agent's polls in a row on which the runtime
    /// could not be asked about a start the app may have lost.
    lookup_misses: Mutex<HashMap<String, u32>>,
}

/// Why the engine stopped a wake itself.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum WakeStop {
    /// The owner wrote: their message goes first.
    Owner,
    /// The owner paused the project: the same updates come back with its resume.
    Pause,
    /// No new step for `WAKE_SILENT_MS`.
    Silent,
}

/// The live watch of a wake's run. Its failures in a row and the next try
/// are in the store (n10 A3, K8.6), so a restart keeps them.
#[derive(Debug, Default)]
struct WakeWatch {
    run: String,
    seq: u64,
    quiet_since_ms: i64,
    stop: Option<WakeStop>,
}

pub(crate) fn hex(input: &str, n: usize) -> String {
    let digest = Sha256::digest(input.as_bytes());
    digest.iter().map(|b| format!("{b:02x}")).collect::<String>()[..n].to_owned()
}

/// n10 A1 0006 (RV2 N1a): the log line for a turn whose follow-up (the
/// owner's note, the last answer) failed; it is retried on every poll.
pub(crate) fn follow_up_failed(run_id: &str, error: &MissionsError) -> String {
    format!("missions_turn_follow_up_failed run={run_id} code={}: retried on every poll until it goes through", error.code)
}

/// RV1 F3: a start refusal that waiting cannot cure: the runtime says the
/// request itself is wrong (the conversation is gone, the model or account
/// it names is not there). Anything else (busy, offline, a limit) passes.
fn refused_for_good(error: &MissionsError) -> bool {
    matches!(error.status, 400 | 404 | 410 | 422)
}

fn invalid(message: impl Into<String>) -> MissionsError {
    MissionsError::invalid("missions_tool_invalid", message)
}

fn clean(value: &str) -> String {
    value.trim().to_owned()
}

/// `YYYY-MM-DD` of a UTC millisecond time.
pub fn date(ms: i64) -> String {
    let days = ms.div_euclid(86_400_000);
    // Howard Hinnant's civil_from_days.
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    format!("{:04}-{:02}-{:02}", if m <= 2 { y + 1 } else { y }, m, d)
}

/// The agent as it will be once `change` is stored.
fn projected(agent: &Agent, change: impl FnOnce(&mut Agent)) -> Agent {
    let mut next = agent.clone();
    change(&mut next);
    next
}

impl Missions {
    pub fn new(store: MissionsStore, ports: Arc<dyn Ports>) -> Self {
        let started_ms = ports.now_ms();
        let missions = Missions {
            store,
            ports,
            locks: passes::ProjectLocks::default(),
            passes: passes::Passes::default(),
            routine_reconcile_errors: Mutex::default(),
            manual_checks: Mutex::default(),
            repeating: Mutex::default(),
            wakes: Mutex::default(),
            wake_lookups: Mutex::default(),
            follow_ups_logged: Mutex::default(),
            lesson_errors: Mutex::default(),
            last_poll: Mutex::default(),
            alive_stamps: Mutex::default(),
            launch_on_poll: std::sync::atomic::AtomicBool::new(false),
            watch: Mutex::default(),
            coordinator_seen: Mutex::default(),
            late_seen: Mutex::default(),
            steer_cursor: Mutex::default(),
            steer_refused: Mutex::default(),
            steers_resumed: Mutex::default(),
            steer_looks: Mutex::default(),
            legacy_reconciled: Mutex::default(),
            direct_shown: Mutex::default(),
            resumed: Mutex::default(),
            begun_here: Mutex::default(),
            started_ms,
            preparing: Mutex::default(),
            delivering: Mutex::default(),
            lookup_misses: Mutex::default(),
        };
        // RV2b on r4b: a recheck an earlier run of the app was doing when it
        // closed is not running now; its "checking again" line goes, the card shows.
        for project in missions.store.projects().unwrap_or_default() {
            let _ = missions.clear_stale_rechecks(&project.workspace_id);
        }
        missions
    }

    /// n10 Z9 (Z9.3, memory): how many rows the engine keeps in memory
    /// besides the store, per map, so a long run can show they stay bounded.
    #[cfg(test)]
    pub(crate) fn memory_rows(&self) -> Vec<(&'static str, usize)> {
        fn n<T>(m: &Mutex<T>, len: impl FnOnce(&T) -> usize) -> usize {
            len(&m.lock().unwrap_or_else(|p| p.into_inner()))
        }
        vec![
            ("wakes", n(&self.wakes, |m| m.len())),
            ("wake_lookups", n(&self.wake_lookups, |m| m.len())),
            ("follow_ups_logged", n(&self.follow_ups_logged, |m| m.len())),
            ("last_poll", n(&self.last_poll, |m| m.len())),
            ("alive_stamps", n(&self.alive_stamps, |m| m.len())),
            ("watch", n(&self.watch, |m| m.values().map(|w| 1 + n(w, |w| w.rows())).sum())),
            ("coordinator_seen", n(&self.coordinator_seen, |m| m.len())),
            ("late_seen", n(&self.late_seen, |m| m.len())),
            ("steer_cursor", n(&self.steer_cursor, |m| m.len())),
            ("steer_refused", n(&self.steer_refused, |m| m.len())),
            ("steers_resumed", n(&self.steers_resumed, |m| m.len())),
            ("steer_looks", n(&self.steer_looks, |m| m.len())),
            ("legacy_reconciled", n(&self.legacy_reconciled, |m| m.len())),
            ("direct_shown", n(&self.direct_shown, |m| m.len())),
            ("resumed", n(&self.resumed, |m| m.len())),
            ("begun_here", n(&self.begun_here, |m| m.len())),
            ("lookup_misses", n(&self.lookup_misses, |m| m.len())),
        ]
    }

    /// With `true`, tool calls and owner actions only queue work and the next
    /// poll (`tick`) starts the runs. The shell sets it: a run started inside
    /// the coordinator's own tool call would belong to that turn's process
    /// custody and be stopped with it.
    pub fn set_launch_on_poll(&self, on: bool) {
        self.launch_on_poll.store(on, std::sync::atomic::Ordering::Relaxed);
    }

    /// `schedule` from a tool call or an owner action.
    pub(crate) fn schedule_soon(&self, project: &Project) -> MissionsResult<()> {
        if self.launch_on_poll.load(std::sync::atomic::Ordering::Relaxed) {
            return Ok(());
        }
        self.schedule(project)
    }

    pub(crate) fn project_of(&self, workspace_id: &str) -> MissionsResult<Project> {
        self.store.project(workspace_id)?.ok_or_else(|| {
            MissionsError::not_found("projects_mode_unavailable", "This workspace has no project yet.")
        })
    }

    /// An owner turn in the coordinator chat: creates the project on the first
    /// one (its words become the goal) and remembers the coordinator's run (the
    /// template of every agent run). Never refuses the owner's turn: the caller
    /// ignores errors. Takes no engine lock (a wake start reaches it).
    pub fn on_coordinator_turn(&self, turn: CoordinatorTurn) -> MissionsResult<Project> {
        if turn.by_missions && self.store.restore_pending()? {
            return Err(MissionsError::conflict("missions_restore_pending", "Recovery is not complete."));
        }
        self.begun_here.lock().unwrap_or_else(|p| p.into_inner()).insert(turn.workspace_id.clone());
        let goal: String = turn.words.trim().chars().take(8_000).collect();
        let previous = self.ensure_project_once(NewProject {
            workspace_id: turn.workspace_id.clone(),
            tenant_id: turn.tenant_id.clone(),
            owner_id: turn.owner_id.clone(),
            coordinator_conversation_id: turn.coordinator_conversation_id.clone(),
            model_id: turn.model_id.clone(),
            settings: Settings {
                goal: goal.clone(),
                ..Settings::default()
            },
            migrated_from: None,
        })?;
        let (run, model) = (turn.run_id.clone(), turn.model_id.clone().filter(|_| !turn.by_missions));
        let project = self.store.update_project_with(&turn.workspace_id, move |p, db, now| {
            if p.tenant_id != turn.tenant_id
                || p.owner_id != turn.owner_id
                || p.coordinator_conversation_id != turn.coordinator_conversation_id
            {
                return Err(MissionsError::new(403, "missions_coordinator_scope", "This turn does not belong to the project coordinator."));
            }
            if p.lifecycle == Lifecycle::Stopped {
                crate::restore::reopen(db, &p.workspace_id, turn.by_missions)?;
            }
            // A coordinator turned on before its first message (`open_coordinator`)
            // takes that message as its goal, the way a new project does.
            if p.coordinator_run_id.is_none() && p.settings.goal.trim().is_empty() && !turn.by_missions {
                p.settings.goal = goal;
            }
            crate::requests::turn_in(db, now, &p.workspace_id, &run, turn.by_missions)?;
            wake::left_turn_in(db, now, p, &run)?;
            p.coordinator_run_id = Some(run);
            if let Some(model) = model {
                // The owner picked another model in the chat: that choice
                // replaces a restart's. A wake Missions launched before a
                // restart reaches here after it, with the old model: it
                // must not undo the restart.
                let chosen = p.settings.coordinator_target.as_ref().and_then(|t| t["selectedModelId"].as_str());
                if chosen.is_some_and(|chosen| chosen != model) {
                    p.settings.coordinator_target = None;
                }
                p.model_id = Some(model);
            }
            // A closed (archived) mission opens again when the owner writes in it.
            if p.lifecycle == Lifecycle::Stopped || (p.lifecycle == Lifecycle::Archived && !turn.by_missions) {
                p.lifecycle = Lifecycle::Active;
            }
            // The owner wrote again: a finished mission is open again
            // ("Send a message to reopen it"). A wake Missions started
            // itself never reopens it.
            if !turn.by_missions {
                p.settings.finished_at_ms = None;
            }
            Ok(())
        })?;
        // The start is published outside the poll. Its entire activity window
        // may end before a poll sees it, so a new run invalidates cached idle.
        if previous.coordinator_run_id != project.coordinator_run_id {
            self.coordinator_seen.lock().unwrap_or_else(|p| p.into_inner()).remove(&project.workspace_id);
        }
        // The first owner message of the project (no coordinator run before).
        if !turn.by_missions && previous.coordinator_run_id.is_none() {
            self.write_first_goal(&project);
        }
        // Best effort: a reminder never refuses the owner's turn.
        if !turn.by_missions {
            if let Err(error) = self.recall_unverified(&project) {
                eprintln!("missions_recall_unverified code={}", error.code);
            }
        }
        self.ports.changed(&project);
        Ok(project)
    }

    /// n10 F3.4: goal.md holds the owner's first message as the project's
    /// goal, once; later it changes only through `missions_remember` with
    /// `file: "goal"` and the owner's source. Best effort: a memory that
    /// cannot be written never refuses the owner's turn.
    fn write_first_goal(&self, project: &Project) {
        let goal = project.settings.goal.trim();
        if goal.is_empty() {
            return;
        }
        // Only into the goal.md the project was created with (K11.12): an
        // absent file, or one the host cannot read, is never written over.
        let Ok(Some(kept)) = self.ports.memory_text(project, "goal.md") else { return };
        if kept.lines().any(|l| l.starts_with("- ")) {
            return;
        }
        let flat = goal.lines().map(str::trim_end).collect::<Vec<_>>().join("\n  ");
        let mut next = kept;
        if !next.is_empty() && !next.ends_with('\n') {
            next.push('\n');
        }
        next.push_str(&format!("- {} [owner_decision, first message]: {flat}\n", date(self.ports.now_ms())));
        if let Err(error) = self.ports.rewrite_memory(project, "goal.md", &next) {
            eprintln!("missions_goal_unwritten code={}", error.code);
        }
    }

    /// The coordinator was turned on: the project was made with it, or its
    /// window was opened. The project exists from now on, just started and
    /// idle, so the sidebar card and the settings switch say "on" before the
    /// first message (owner, B10a). Its goal comes with that first message.
    /// Idempotent: a project that already exists is returned unchanged.
    pub fn open_coordinator(&self, workspace_id: &str, tenant_id: &str, owner_id: &str, coordinator_conversation_id: &str) -> MissionsResult<Project> {
        if let Some(existing) = self.store.project(workspace_id)? {
            return Ok(existing);
        }
        let project = self.ensure_project_once(NewProject {
            workspace_id: workspace_id.into(),
            tenant_id: tenant_id.into(),
            owner_id: owner_id.into(),
            coordinator_conversation_id: coordinator_conversation_id.into(),
            model_id: None,
            settings: Settings::default(),
            migrated_from: None,
        })?;
        self.ports.changed(&project);
        Ok(project)
    }

    /// Makes the project if it does not exist yet. Its agents work in the
    /// project folder, like the coordinator; one gets its own Git copy only
    /// when the coordinator starts it with `isolation: "worktree"` (owner,
    /// 13 Nov 2026: the coordinator decides, as Claude does).
    fn ensure_project_once(&self, new: NewProject) -> MissionsResult<Project> {
        let existed = self.store.project(&new.workspace_id)?.is_some();
        let project = self.store.ensure_project(new)?;
        if !existed {
            self.ports.project_created(&project);
        }
        Ok(project)
    }

    // ------------------------------------------------------------ scheduling

    // ------------------------------------------------------------ results

    /// Writes one row in the coordinator chat (once per event) and, with
    /// `wake`, queues the event for the coordinator's next wake turn.
    pub(crate) fn report(
        &self,
        project: &Project,
        agent: &Agent,
        run_id: Option<&str>,
        code: Option<Code>,
        answer: Option<&str>,
        wake: bool,
    ) -> MissionsResult<()> {
        let kind = code.map(Code::key).unwrap_or("result");
        // A start that was refused has no run: each refusal is its own news.
        let occurrence = match (run_id, code) {
            (Some(run), _) => run.to_owned(),
            (None, Some(Code::AgentFailed)) => format!("start-{}", agent.revision),
            (None, _) => "none".to_owned(),
        };
        let post_id = format!("{kind}:{}:{occurrence}", agent.agent_id);
        if self.store.has_post(&post_id)? {
            return Ok(());
        }
        let answer = answer.map(|a| self.ports.redact(a)).filter(|a| !a.trim().is_empty());
        let body = match (&answer, code) {
            // An agent's own words (its answer) are shown as it wrote them.
            (Some(words), None) | (Some(words), Some(Code::AgentStopped)) => text::bound(words, text::ANSWER_MAX_CHARS),
            (_, Some(code)) => code.marker(),
            (None, None) => Code::AgentFinished.marker(),
        };
        let message_id = format!(
            "agent-coordination:missions:{}",
            hex(&format!("{}\0{post_id}", project.workspace_id), 32)
        );
        let posting = self.ports.now_ms();
        self.ports.post(project, &message_id, &text::row_body(agent, run_id.unwrap_or(""), &body))?;
        let t_row = self.ports.now_ms() - posting;
        let section = if wake {
            let code = match (code, &answer) {
                (None, None) => Some(Code::AgentFinished),
                (code, _) => code,
            };
            let wrap = |source: &str, content: &str| self.ports.wrap_untrusted(source, content);
            let section = text::wake_section(agent, code, answer.as_deref(), project.device_only(), &wrap);
            // n10 E2 (E2.8): the turn the event ends, its run and when.
            let section = match run_id {
                Some(run) => {
                    let turn = self.store.agent_turns(&project.workspace_id, &agent.agent_id)?.into_iter().find(|t| t.run_id == run);
                    let ended = turn.as_ref().and_then(|t| t.ended_at_ms).unwrap_or_else(|| self.ports.now_ms());
                    let worked = turn.as_ref().and_then(|t| t.started_at_ms).map(|started| ended - started);
                    format!("{section}\n{}", text::turn_line(turn.map(|t| t.turn_no), run, &crate::views::iso(ended), worked))
                }
                None => section,
            };
            Some((section, self.event_of_report(agent, code)?))
        } else {
            None
        };
        // n10 E1 (K8.10, E1.5): `T_rând` of the event, in the app's log.
        let (event, priority) = section.as_ref().map_or(("row", "none"), |(_, e)| (e.as_str(), e.priority().as_str()));
        self.store.record_post_with_wake(&post_id, &project.workspace_id, &agent.agent_id, run_id, kind, &message_id, section)?;
        eprintln!("missions_event_timing t_row_ms={t_row} event={post_id} kind={event} priority={priority}");
        Ok(())
    }

    /// n10 E1 (K8.1): the fixed type of an agent's report. An ending is
    /// `decide` when it is the last of the agents one `missions_start_agents`
    /// call started (`agent` is that agent as it will be stored).
    pub(crate) fn event_of_report(&self, agent: &Agent, code: Option<Code>) -> MissionsResult<crate::model::EventKind> {
        use crate::model::EventKind;
        Ok(match code {
            Some(Code::AgentFailed) => EventKind::AgentFailed,
            Some(Code::AgentNeedsYou) => EventKind::PossiblyStuck,
            Some(Code::AgentWaiting) => EventKind::QuestionUnanswered,
            Some(Code::AgentRestarted) => EventKind::LongStep,
            // n10 A2 (K9.5, K9.6, K7.10), in E1's table: a long step with
            // progress is news; possibly stuck and an action of unknown
            // outcome ask the coordinator to decide.
            Some(Code::AgentLongStep) => EventKind::LongStep,
            Some(Code::AgentPossiblyStuck) => EventKind::PossiblyStuck,
            Some(Code::AgentActionUnknown) => EventKind::AgentFailed,
            // Never an agent's report: the coordinator's own row has no event.
            Some(Code::CoordinatorPlanLimit) => EventKind::AppSignal,
            None | Some(Code::AgentFinished) | Some(Code::AgentStopped) => {
                if self.call_finished(agent)? { EventKind::CallFinished } else { EventKind::AgentFinished }
            }
        })
    }

    // ------------------------------------------------------------ the poll

    /// Archive: agents stop, nothing is deleted.
    ///
    /// Plan fundație B1 (3 Dec 2026): every turn the mission owns is stopped --
    /// an agent's run, a turn the owner started directly in an `Idle` agent's
    /// chat, an open turn of the ledger, the coordinator's turn -- and the
    /// mission is archived only once none of them still runs. A turn that did
    /// not stop, whose state cannot be read, or that the runtime admitted in
    /// one of the mission's conversations before Missions saw it start keeps
    /// the mission open: the refusal names that work, and archiving again
    /// later goes through once it has ended. Archiving twice is the same.
    pub fn archive(&self, workspace_id: &str) -> MissionsResult<Project> {
        let _guard = self.serial(workspace_id);
        let project = self.project_of(workspace_id)?;
        if project.lifecycle == Lifecycle::Archived {
            return Ok(project);
        }
        let open_turns = |agent: &Agent| self.open_turns_of(workspace_id, agent);
        let agents = self.store.agents(workspace_id)?;
        for agent in &agents {
            let direct = agent.run_id.as_deref().is_some_and(|run| self.run_may_be_active(run));
            if (!agent.state.is_closed() && agent.state != AgentState::Idle) || direct {
                self.stop_locked(agent, |run| self.ports.cancel_for_archive(&project, run), Some(crate::model::STOPPED_WITH_COORDINATOR))?;
            }
            for run in open_turns(agent)? {
                if self.run_may_be_active(&run) {
                    self.ports.cancel_for_archive(&project, &run);
                    if !self.run_may_be_active(&run) {
                        self.record_turn_end(&run, crate::turns::TurnEnd::Stopped, crate::turns::TurnOutcome::default())?;
                    }
                }
            }
        }
        if let Some(run) = project.coordinator_run_id.as_deref() {
            if self.run_may_be_active(run) {
                self.ports.cancel_for_archive(&project, run);
            }
        }
        // A start can come through the chat or a slash command without going
        // through Missions. Hold their actual conversation gates until commit.
        let mut conversations: Vec<_> = agents.iter().map(|a| (a.conversation_id.clone(), a.title.clone())).collect();
        conversations.push((project.coordinator_conversation_id.clone(), "coordinator".to_owned()));
        let admission = self.ports.archive_admission_guard(&project, &conversations)
            .inspect_err(|_| self.ports.changed(&project))?;
        let running = self.still_running_at_archive(&project, workspace_id)?;
        if !running.is_empty() {
            self.ports.changed(&project);
            return Err(archive_still_running(running));
        }
        // Astra's review (3 Dec 2026): a coordinator turn takes no engine lock, so
        // the owner's message can start a new turn after the check above. The
        // save looks at the coordinator's latest turn again, in the same
        // transaction: a turn that is not the one checked keeps the mission open.
        let checked = project.coordinator_run_id.clone();
        let project = self.store.update_project(workspace_id, move |p| {
            if p.coordinator_run_id != checked {
                return Err(archive_overtaken());
            }
            p.lifecycle = Lifecycle::Archived;
            Ok(())
        })
        .inspect_err(|error| {
            if error.code == "projects_archive_unconfirmed" {
                if let Ok(project) = self.project_of(workspace_id) {
                    self.ports.changed(&project);
                }
            }
        })?;
        drop(admission);
        // n10 E2 (E2.3): the project's open questions end with it.
        if self.store.delete_open_questions(workspace_id)? > 0 {
            self.ports.owner_cards_changed(workspace_id);
        }
        self.ports.changed(&project);
        Ok(project)
    }

    /// Restart the coordinator: its run stops and the project is active
    /// again. With a `target` (a "Restart with another model" choice), the
    /// coordinator runs Missions starts and every agent run on that model.
    /// A3 0005: the owner's "try again" on a card of a failed or refused
    /// wake. A refused batch is first looked up: when the runtime did take
    /// it after all, that run is the wake and the card is closed. Otherwise
    /// the card is taken (its events go back in the queue, or the refused
    /// batch is closed so the next wake is built with the settings of now,
    /// RV2 K5) and the coordinator is woken at once.
    pub fn retry_owner_card(&self, workspace_id: &str, id: i64) -> MissionsResult<crate::wake_batches::OwnerCard> {
        let _guard = self.serial(workspace_id);
        let project = self.project_of(workspace_id)?;
        let card = self.store.owner_cards(workspace_id)?.into_iter().find(|c| c.id == id);
        let confirm_original = if let Some(card) = card.as_ref().filter(|c| !c.resolved && c.kind == crate::wake_batches::OwnerCardKind::WakeFailed) {
            let seen = self.ports.observe(&card.reference);
            let completed = seen.as_ref().is_some_and(|seen| {
                !matches!(seen.phase, Phase::Running | Phase::Waiting | Phase::QuotaPaused)
                    && (seen.phase == Phase::Finished || !seen.answer.trim().is_empty())
            });
            // A run that ended without an answer has nothing more to say, even
            // if its model call was made: the owner's own "Try again" sends its
            // updates again. The app never does so by itself (`settle_wake`).
            // What the run already did is kept under the batch's family, so the
            // new wake is told of it and does not do it twice (K8.11).
            let ended = seen.is_some_and(|seen| matches!(seen.phase, Phase::Failed | Phase::Interrupted | Phase::Cancelled));
            if !completed && !ended && !self.ports.wake_proven_not_dispatched(&card.reference) {
                return Err(MissionsError::conflict("wake_recovery_pending", "The original run is still awaiting reconciliation."));
            }
            completed
        } else {
            false
        };
        if let Some(card) = card.as_ref().filter(|c| !c.resolved && c.kind == crate::wake_batches::OwnerCardKind::WakeRefused) {
            if let Some(batch) = self.store.wake_batch(&card.reference)?.filter(|b| b.state == crate::wake_batches::WakeBatchState::Prepared) {
                let saved = batch.request.project_as_saved(&project);
                if let Some(run) = self.ports.lookup_admission(&saved, &batch.request.run_start(), &batch.request_hash)? {
                    self.wake_started(&project, &batch, run)?;
                    self.ports.owner_cards_changed(workspace_id);
                    self.ports.changed(&project);
                    return Ok(card.clone());
                }
            }
        }
        let gone = || MissionsError::not_found("owner_card_not_found", "This card is not in the project any more.");
        let unconfirmed = card.as_ref().filter(|c| !c.resolved && c.kind == crate::wake_batches::OwnerCardKind::DeliveryUnconfirmed).map(|c| c.reference.clone());
        if let Some(row) = unconfirmed.as_deref().map(|intent| self.store.unconfirmed_words(workspace_id, intent)).transpose()?.flatten() {
            self.retry_unconfirmed_words(&project, &row)?;
            return card.ok_or_else(gone);
        }
        let arrived_in = match &unconfirmed {
            Some(intent) => self.unconfirmed_group_arrived(workspace_id, intent)?,
            None => None,
        };
        let taken = match self.store.take_owner_card(workspace_id, id, confirm_original, arrived_in)? {
            crate::wake_batches::CardRetry::Taken(card) => card,
            crate::wake_batches::CardRetry::NotFound => {
                return Err(gone())
            }
            crate::wake_batches::CardRetry::Resolved => {
                return Err(MissionsError::conflict("owner_card_resolved", "This card was already handled."))
            }
        };
        if let Some(intent) = &unconfirmed {
            self.store.forget_group(workspace_id, intent)?;
        }
        self.ports.owner_cards_changed(workspace_id);
        self.let_given_back_wake(workspace_id)?;
        let project = self.project_of(workspace_id)?;
        self.deliver_coordinator(&project)?;
        self.ports.changed(&project);
        Ok(taken)
    }

    pub fn restart_coordinator(&self, workspace_id: &str, target: Option<crate::resources::Target>) -> MissionsResult<Project> {
        let _guard = self.serial(workspace_id);
        let project = self.project_of(workspace_id)?;
        let selection = if let Some(target) = target {
            let mut selected = target.to_json();
            selected["pickerAtRestart"] = self.ports.coordinator_picker_snapshot(&project)?.unwrap_or(serde_json::Value::Null);
            Some((target.model_id, selected))
        } else {
            None
        };
        if let Some(run) = project.coordinator_run_id.as_deref() {
            if self.coordinator_busy(&project) {
                self.ports.cancel(run);
            }
        }
        self.let_given_back_wake(workspace_id)?;
        let project = self.store.update_project(workspace_id, move |p| {
            p.lifecycle = Lifecycle::Active;
            if let Some((model_id, target)) = selection {
                p.model_id = Some(model_id);
                p.settings.coordinator_target = Some(target);
            }
            Ok(())
        })?;
        self.ports.changed(&project);
        Ok(project)
    }
}

/// The coordinator started a new turn while the mission was being archived.
fn archive_overtaken() -> MissionsError {
    archive_still_running(vec!["coordinator".to_owned()])
}

pub fn archive_still_running(running: Vec<String>) -> MissionsError {
    MissionsError::conflict(
        "projects_archive_unconfirmed",
        format!("Not archived: still running: {}.", running.join(", ")),
    )
    .still_running(running)
}
