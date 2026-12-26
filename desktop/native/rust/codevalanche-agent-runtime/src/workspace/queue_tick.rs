//! The background prompt-queue wakeup, ported from the retained Node route
//! (`app/api/codevalanche-desktop/prompt-queue/tick/route.ts`) and the modules it
//! drives (`codevalancheDesktopPromptQueueDispatch.ts`, `...Batch.ts`,
//! `...Execution.ts`, `...RunOccupancy.ts` memo, `...SettleWake.ts` cell).
//!
//! WHICH QUEUES: the work index plans the wakeup (a recovery scan over the
//! registry, or only the queues written since plus those still holding work),
//! the ledger files are read as plain bytes first, and only a queue that may
//! hold something goes to the queue authority (`queue::read`/`queue::apply`).
//! WHAT IT DOES per queue: settle this person's claim whose run ended (complete,
//! then release on `terminal_status_mismatch`), settle a foreign terminal claim
//! (a port), then dispatch the head: recover this claimant's own claim, or claim
//! the head under its one per-row identity and hand it to start, input and run.
//! A head that can never run pauses its queue. At most three conversations per
//! wakeup, round-robin from a per-person cursor. The caller is answered once
//! every selected job ended or handed its head to its run; the wakeup itself
//! lasts until those runs end, so settlements made meanwhile defer their wakeup
//! ask to that end.
//!
//! Identity is the caller's own native session (`ctx.owner_id`); nothing here
//! takes an actor from a scheduler, a renderer or a queue row.
use super::{
    ports::{ClaimRecoveryEvidence, DraftConversationOwner, QueueAdmissionGuard, QueueRunOwner, QueueRunStatus, Scope},
    queue, queue_coalesce, queue_dispatch as dispatch, queue_ledger_files as files,
    queue_work_index::{self as index, Found, Outcome, Plan, Target},
};
use codevalanche_projects::{fs::json_stringify, ProjectsContext, ProjectsError, ProjectsResult};
use serde_json::{json, Map, Value};
use std::{
    collections::{HashMap, HashSet},
    panic::{catch_unwind, AssertUnwindSafe},
    sync::{mpsc, Arc, Condvar, Mutex, OnceLock},
};

pub const CLAIMANT_ID: &str = "backend-prompt-queue";
/// Set in the sidecar's launch environment while this owner holds the
/// wakeup, so the retained Node route stands down
/// (`lib/desktop/codevalancheDesktopPromptQueueTickOwner.ts`).
pub const SIDECAR_READY_ENV: &str = "CODEVALANCHE_DESKTOP_NATIVE_PROMPT_QUEUE_TICK_READY";
/// The session check's refusal when the person's session ended (expired,
/// revoked or signed out): their queue waits, saying why, until they sign in.
pub const SESSION_EXPIRED_REFUSAL: &str = "authenticated_session_expired";
const BATCH: usize = 3;
const CURSORS: usize = 64;

/// What the wakeup needs from owners outside the queue authority.
pub trait QueueTickPorts: Send + Sync {
    /// The queue authority's run owner (occupancy, run status, admission lock).
    fn queue_owner(&self) -> Arc<dyn QueueRunOwner>;
    /// FN-4 `listExistingWorkspaceConversationsReadOnly`: the ids, in its order.
    fn conversations(&self, ctx: &ProjectsContext, manifest: &Value) -> ProjectsResult<Vec<String>>;
    /// FN-4 draft conversation creation, for a draft queue's materialization.
    fn drafts(&self) -> Arc<dyn DraftConversationOwner>;
    /// `isRunWorkerActive`.
    fn run_worker_active(&self, run_id: &str) -> bool;
    /// The session checks of `dispatchCodevalancheDesktopPromptQueueHead`:
    /// `authenticated_session_required`, `..._expired`, `agent_run_not_authorized`.
    fn dispatch_refusal(&self, _ctx: &ProjectsContext) -> Option<&'static str> {
        None
    }
    /// `settleCodevalancheDesktopForeignTerminalQueueClaim`; `false` when not settled.
    fn settle_foreign_terminal_claim(&self, _ctx: &ProjectsContext, _manifest: &Value, _conversation: &str, _claim: &Value) -> bool {
        false
    }
    /// Explicit same-run startup Steer. None retains the ordinary Queue policy.
    fn startup_steer_head(&self, _ctx: &ProjectsContext, _manifest: &Value, _conversation: &str, _snapshot: &Value) -> ProjectsResult<Option<Status>> { Ok(None) }
    /// `startCodevalancheAgentProtocolRun` over the in-process transport; the run id.
    fn start(&self, ctx: &ProjectsContext, run_input: &Value) -> Option<String>;
    /// `requestCodevalancheAgentExternalRun`.
    fn input(&self, ctx: &ProjectsContext, run_id: &str, run_input: &Value) -> bool;
    /// `runCodevalancheAgentNextActions`: calls `requested` once execution has
    /// been asked for, then returns when the turn does.
    fn run(&self, ctx: &ProjectsContext, run_id: &str, requested: &dyn Fn()) -> bool;
    /// `Date.now()` for the wakeup's writes; tests pin it.
    fn clock(&self) -> Clock {
        system_clock()
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Status {
    Dispatched,
    Idle,
    Refused,
    Unknown,
}
impl Status {
    fn key(self) -> &'static str {
        match self {
            Status::Dispatched => "dispatched",
            Status::Idle => "idle",
            Status::Refused => "refused",
            Status::Unknown => "unknown",
        }
    }
}

// ---------------------------------------------------------------- settle wake

/// 1.1.70 review #18: messages held after a failed run ("Waiting: an
/// earlier message failed") whose conversation then started a new turn of the
/// person's own. As in the CLI, they run after that turn, in order, whether
/// or not the conversation is on screen (the open chat may Steer them in
/// first). Kept in memory: after a restart they stay held, with Retry.
fn held_release() -> &'static Mutex<Vec<(String, String, String)>> {
    static CELL: OnceLock<Mutex<Vec<(String, String, String)>>> = OnceLock::new();
    CELL.get_or_init(Mutex::default)
}

/// A direct turn started in `conversation`: its held messages go after it.
pub fn release_held_after(workspace_id: &str, conversation: &str, run_id: &str) {
    let mut held = held_release().lock().unwrap_or_else(|e| e.into_inner());
    held.retain(|(w, c, _)| !(w == workspace_id && c == conversation));
    held.push((workspace_id.to_owned(), conversation.to_owned(), run_id.to_owned()));
}

fn held_release_run(workspace_id: &str, conversation: &str) -> Option<String> {
    held_release().lock().unwrap_or_else(|e| e.into_inner()).iter()
        .find(|(w, c, _)| w == workspace_id && c == conversation).map(|(_, _, r)| r.clone())
}

/// Whether a turn of the person's own started since these messages are held.
pub(crate) fn own_turn_since_hold(workspace_id: &str, conversation: &str) -> bool {
    held_release_run(workspace_id, conversation).is_some()
}

fn forget_held_release(workspace_id: &str, conversation: &str) {
    held_release().lock().unwrap_or_else(|e| e.into_inner()).retain(|(w, c, _)| !(w == workspace_id && c == conversation));
}

#[derive(Default)]
struct WakeCell {
    ticks: usize,
    // The scan through the last handoff, excluding the subsequent run joins.
    dispatching: usize,
    in_flight: bool,
    /// A wakeup began since the one in flight was asked: it may have read the
    /// queues already, so what is asked now is not in its reading.
    ticked: bool,
    deferred: bool,
}
fn wake_cell() -> &'static (Mutex<WakeCell>, Condvar) {
    static CELL: OnceLock<(Mutex<WakeCell>, Condvar)> = OnceLock::new();
    CELL.get_or_init(Default::default)
}
type Waker = Arc<dyn Fn() + Send + Sync>;
fn default_waker() -> &'static Mutex<Option<Waker>> {
    static WAKER: OnceLock<Mutex<Option<Waker>>> = OnceLock::new();
    WAKER.get_or_init(|| Mutex::new(None))
}
/// The shell's `wake_prompt_queue`, installed by the composition.
pub fn set_settle_wake_requester(waker: Waker) {
    *default_waker().lock().unwrap_or_else(|e| e.into_inner()) = Some(waker);
}
/// Between a wakeup and the one asked while it was on its way back, so a queue
/// that keeps asking never turns into a busy loop.
const ASKED_AGAIN_PAUSE: std::time::Duration = std::time::Duration::from_millis(200);
/// `requestCodevalancheDesktopPromptQueueSettleWake`: never blocks. One in
/// flight; during dispatch the ask is deferred until the batch hands off.
/// A request made after the queues were read needs its own wakeup.
pub fn request_settle_wake(wake: Option<Waker>) {
    let (cell, _) = wake_cell();
    let mut current = cell.lock().unwrap_or_else(|e| e.into_inner());
    if current.dispatching > 0 {
        current.deferred = true;
        return;
    }
    if current.in_flight {
        current.deferred |= current.ticked;
        return;
    }
    let Some(wake) = wake.or_else(|| default_waker().lock().unwrap_or_else(|e| e.into_inner()).clone()) else {
        return;
    };
    current.in_flight = true;
    current.ticked = false;
    drop(current);
    std::thread::spawn(move || {
        let (cell, quiet) = wake_cell();
        loop {
            let _ = catch_unwind(AssertUnwindSafe(|| wake()));
            let mut current = cell.lock().unwrap_or_else(|e| e.into_inner());
            // If dispatch still owns the request it will fire at handoff.
            if current.dispatching > 0 || !std::mem::take(&mut current.deferred) {
                current.in_flight = false;
                break;
            }
            current.ticked = false;
            drop(current);
            std::thread::sleep(ASKED_AGAIN_PAUSE);
        }
        quiet.notify_all();
    });
}
/// `withCodevalancheDesktopPromptQueueWakeInProgress`.
pub fn with_wake_in_progress<T>(run: impl FnOnce() -> T) -> T {
    track_wake(|_dispatch| run())
}

struct DispatchWindow;

impl Drop for DispatchWindow {
    fn drop(&mut self) {
        let mut current = wake_cell().0.lock().unwrap_or_else(|e| e.into_inner());
        current.dispatching -= 1;
        if current.dispatching == 0 && std::mem::take(&mut current.deferred) {
            drop(current);
            request_settle_wake(None);
        }
    }
}

fn track_wake<T>(run: impl FnOnce(DispatchWindow) -> T) -> T {
    // The idle census and waiters must still cover every joined run.
    struct Leave;
    impl Drop for Leave {
        fn drop(&mut self) {
            let (cell, quiet) = wake_cell();
            let mut current = cell.lock().unwrap_or_else(|e| e.into_inner());
            current.ticks -= 1;
            if current.ticks == 0 {
                quiet.notify_all();
            }
        }
    }
    {
        let mut current = wake_cell().0.lock().unwrap_or_else(|e| e.into_inner());
        current.ticks += 1;
        current.dispatching += 1;
        current.ticked = true;
    }
    let _leave = Leave;
    run(DispatchWindow)
}
/// The prompt-queue wakeups running or asked for right now, for the update
/// census (`/update/idle`): a wakeup may be about to start a queued message,
/// so an update must not restart under it. Runs it started are counted by the
/// update authority itself (native run admission), not here.
pub fn wake_work_in_progress() -> u64 {
    let current = wake_cell().0.lock().unwrap_or_else(|e| e.into_inner());
    current.ticks as u64 + u64::from(current.in_flight)
}
/// `awaitCodevalancheDesktopPromptQueueSettleWake`: wakeups running here,
/// then the one asked of the shell.
pub fn await_settle_wake() {
    let (cell, quiet) = wake_cell();
    let mut current = cell.lock().unwrap_or_else(|e| e.into_inner());
    while current.ticks > 0 || current.in_flight {
        current = quiet.wait(current).unwrap_or_else(|e| e.into_inner());
    }
}

// ------------------------------------------------------------ occupancy memo

/// One wakeup's view of occupancy (`createCodevalancheDesktopPromptQueueRunOccupancyMemo`):
/// per conversation, never shared between wakeups, a failed read not kept.
struct Memo {
    inner: Arc<dyn QueueRunOwner>,
    answers: Mutex<HashMap<String, bool>>,
}
impl QueueRunOwner for Memo {
    fn admission_guard<'a>(&'a self, scope: &Scope<'_>) -> ProjectsResult<Box<dyn QueueAdmissionGuard + 'a>> {
        self.inner.admission_guard(scope)
    }
    fn occupied(&self, scope: &Scope<'_>) -> ProjectsResult<bool> {
        let key = json_stringify(&json!([scope.manifest["id"], scope.manifest["rootDir"], scope.conversation_id]), false);
        if let Some(answer) = self.answers.lock().unwrap_or_else(|e| e.into_inner()).get(&key) {
            return Ok(*answer);
        }
        let answer = self.inner.occupied(scope)?;
        self.answers.lock().unwrap_or_else(|e| e.into_inner()).entry(key).or_insert(answer);
        Ok(answer)
    }
    fn run_status(&self, scope: &Scope<'_>, run_id: &str, kind: &str) -> ProjectsResult<QueueRunStatus> {
        self.inner.run_status(scope, run_id, kind)
    }
    fn recovery_evidence(&self, scope: &Scope<'_>, row: &Value) -> ProjectsResult<ClaimRecoveryEvidence> {
        self.inner.recovery_evidence(scope, row)
    }
    fn verify_start_binding(&self, scope: &Scope<'_>, row: &Value, run_id: &str, kind: &str) -> ProjectsResult<bool> {
        self.inner.verify_start_binding(scope, row, run_id, kind)
    }
    fn wake(&self, scope: &Scope<'_>) {
        self.inner.wake(scope)
    }
    fn conversation_deleted(&self, scope: &Scope<'_>) -> ProjectsResult<bool> {
        self.inner.conversation_deleted(scope)
    }
    fn current_wake_template(&self, scope: &Scope<'_>, saved: &Value) -> Option<Value> {
        self.inner.current_wake_template(scope, saved)
    }
    fn holds_automatic(&self, scope: &Scope<'_>) -> bool {
        self.inner.holds_automatic(scope)
    }
    fn take_ended_hold(&self, scope: &Scope<'_>) -> bool {
        self.inner.take_ended_hold(scope)
    }
}

// --------------------------------------------------------------------- tick

/// The clock every write of one wakeup reads (`Date.now()`).
pub type Clock = Arc<dyn Fn() -> String + Send + Sync>;
pub fn system_clock() -> Clock {
    Arc::new(|| chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
}
fn at(ctx: &ProjectsContext, clock: &Clock) -> ProjectsContext {
    let mut ctx = ctx.clone();
    ctx.now = clock();
    ctx
}
fn epoch_ms(stamp: &str) -> i64 {
    chrono::DateTime::parse_from_rfc3339(stamp).map(|t| t.timestamp_millis()).unwrap_or(0)
}
fn refusal_reason(error: &ProjectsError) -> Option<&str> {
    (error.code == "prompt_queue_refusal").then_some(error.message.as_str())
}

struct Visit {
    workspace_id: String,
    workspace_root: Option<String>,
    workspace: Option<Value>,
    whole: bool,
    target_ids: Vec<String>,
}
fn group(targets: &[Target]) -> Vec<Visit> {
    let mut visits: Vec<Visit> = vec![];
    for target in targets {
        let visit = match visits.iter().position(|v| v.workspace_id == target.workspace_id) {
            Some(i) => &mut visits[i],
            None => {
                visits.push(Visit { workspace_id: target.workspace_id.clone(), workspace_root: None, workspace: None, whole: false, target_ids: vec![] });
                visits.last_mut().unwrap()
            }
        };
        if visit.workspace_root.is_none() {
            visit.workspace_root = target.workspace_root.clone();
        }
        match &target.conversation_id {
            None => visit.whole = true,
            Some(id) => visit.target_ids.push(id.clone()),
        }
    }
    visits
}

#[derive(Default, Clone, Copy)]
struct Totals {
    inspected: u64,
    dispatched: u64,
    idle: u64,
    refused: u64,
    unknown: u64,
}

type Job = Box<QueueJob>;

fn cursors() -> &'static Mutex<Vec<(String, String)>> {
    static CURSORS_CELL: OnceLock<Mutex<Vec<(String, String)>>> = OnceLock::new();
    CURSORS_CELL.get_or_init(|| Mutex::new(vec![]))
}
fn js_less(a: &str, b: &str) -> bool {
    a.encode_utf16().lt(b.encode_utf16())
}


type Answer = Box<dyn FnOnce(Result<Value, &'static str>) + Send>;

/// The wakeup. `answer` receives the reply body once, when every selected
/// job has ended or handed its head to its run (or the wakeup's failure);
/// this returns when every job has ended.
pub fn tick(ctx: &ProjectsContext, ports: Arc<dyn QueueTickPorts>, wake_id: &str, clock: Clock, answer: Answer) {
    track_wake(|dispatch| {
        let handed_off = Box::new(move |result| {
            drop(dispatch);
            answer(result);
        });
        run_tick(ctx, ports, wake_id, clock, handed_off)
    })
}

fn run_tick(ctx: &ProjectsContext, ports: Arc<dyn QueueTickPorts>, wake_id: &str, clock: Clock, answer: Answer) {
    let started = clock();
    let mut ctx = ctx.clone();
    ctx.now = started.clone();
    if let Some(reason) = ports.dispatch_refusal(&ctx) { return answer(Err(reason)); }
    let principal = json_stringify(&json!([ctx.tenant_id, ctx.owner_id, ctx.storage_root.to_string_lossy()]), false);
    let started_ms = epoch_ms(&started);
    let plan = index::global().lock().unwrap_or_else(|e| e.into_inner()).plan(&principal, started_ms);
    let visits = match &plan {
        Plan::Full { .. } => match codevalanche_projects::registry::list(&ctx) {
            Ok(list) => list
                .into_iter()
                .map(|m| Visit {
                    workspace_id: m["id"].as_str().unwrap_or("").to_owned(),
                    workspace_root: m["rootDir"].as_str().map(str::to_owned),
                    workspace: Some(m),
                    whole: true,
                    target_ids: vec![],
                })
                .collect(),
            Err(_) => return answer(Err("queue_wake_failed")),
        },
        Plan::Targeted { targets, .. } => group(targets),
    };
    let memo: Arc<dyn QueueRunOwner> = Arc::new(Memo { inner: ports.queue_owner(), answers: Mutex::new(HashMap::new()) });
    let totals = Arc::new(Mutex::new(Totals::default()));
    let refused = |totals: &Arc<Mutex<Totals>>| totals.lock().unwrap_or_else(|e| e.into_inner()).refused += 1;
    let mut outcomes: Vec<Outcome> = vec![];
    let mut jobs: Vec<(String, Job)> = vec![];
    for visit in &visits {
        let mut found = |id: Option<&str>, outcome: Found| {
            outcomes.push(Outcome {
                workspace_id: visit.workspace_id.clone(),
                workspace_root: visit.workspace_root.clone(),
                conversation_id: id.map(str::to_owned),
                outcome,
            })
        };
        // Every queue this visit was sent for gets an answer, whatever happens.
        // A project this person cannot open is nothing for this wakeup.
        macro_rules! give_up {
            ($status:expr) => {{
                let outcome = if $status == 404 {
                    Found::Idle
                } else {
                    refused(&totals);
                    Found::Unknown
                };
                for id in &visit.target_ids {
                    found(Some(id), outcome);
                }
                if visit.whole {
                    found(None, outcome);
                }
                continue;
            }};
        }
        // WHAT THIS WORKSPACE COULD POSSIBLY HAVE, FROM ITS QUEUE FILES ALONE.
        let located = match &visit.workspace {
            Some(m) => Ok(m.clone()),
            None => ctx.manifest(&visit.workspace_id),
        };
        let wanted_ids = (!visit.whole).then_some(visit.target_ids.as_slice());
        let hint = located.and_then(|m| ctx.metadata_root(&m)).and_then(|root| {
            files::work_hint(&files::directory(&root), wanted_ids).map_err(|e| ProjectsError::new(500, "", &e))
        });
        let hint = match hint {
            Ok(hint) => hint,
            Err(error) => give_up!(error.status),
        };
        let mut may_hold: Vec<String> = hint.as_ref().map(|h| h.may_hold()).unwrap_or_default();
        let unattributed = hint.as_ref().is_some_and(|h| h.unattributed);
        for id in &visit.target_ids {
            if !may_hold.contains(id) {
                found(Some(id), Found::Idle);
            }
        }
        if may_hold.is_empty() && !unattributed {
            if visit.whole {
                found(None, Found::Idle);
            }
            continue;
        }
        let manifest = match codevalanche_projects::registry::get(&ctx, &visit.workspace_id) {
            Ok(m) => m,
            Err(error) => give_up!(error.status),
        };
        let workspace_id = manifest["id"].as_str().unwrap_or("").to_owned();
        let directory = ctx.metadata_root(&manifest).map(|root| files::directory(&root));
        // Draft is a durable queue scope, but not a conversation-list entry.
        if may_hold.iter().any(|id| id == "draft-new") {
            let mut materialized = false;
            let attempt = (|| -> ProjectsResult<()> {
                let draft = queue::read(&at(&ctx, &clock), &manifest, "draft-new")?;
                let count = |k: &str| draft[k].as_array().map_or(0, Vec::len);
                found(Some("draft-new"), if count("rows") + count("claims") + count("steering") > 0 { Found::Work } else { Found::Idle });
                if draft["dispatchPaused"] != true
                    && count("rows") > 0
                    && count("claims") == 0
                    && count("steering") == 0
                    && draft["rows"].as_array().is_some_and(|rows| rows.iter().all(|r| r["editing"] != true && r["actor"] == ctx.owner_id.as_str()))
                {
                    queue::materialize_draft(
                        &at(&ctx, &clock),
                        &manifest,
                        draft["queueGeneration"].as_str().unwrap_or(""),
                        draft["sequence"].as_u64().unwrap_or(0),
                        ports.drafts().as_ref(),
                    )?;
                    materialized = true;
                }
                Ok(())
            })();
            if attempt.is_err() {
                // An inaccessible or concurrently changed draft does not hide
                // the existing conversations from their own checks.
                refused(&totals);
                found(Some("draft-new"), Found::Unknown);
            }
            // Materialization created the destination's ledger after the read above.
            if materialized {
                if let Ok(Some(widened)) = directory.as_ref().map_err(|_| ()).and_then(|d| files::work_hint(d, None).map_err(|_| ())) {
                    for id in widened.may_hold() {
                        if !may_hold.contains(&id) {
                            may_hold.push(id);
                        }
                    }
                }
            }
        }
        let wanted: Vec<&String> = may_hold.iter().filter(|id| *id != "draft-new").collect();
        if wanted.is_empty() && !unattributed {
            if visit.whole {
                found(None, Found::Idle);
            }
            continue;
        }
        let conversations = match ports.conversations(&at(&ctx, &clock), &manifest) {
            Ok(list) => list,
            Err(error) => give_up!(error.status),
        };
        // A queue file that could not be told apart: every conversation that
        // has one goes to the authority.
        let present: Option<HashSet<String>> = if unattributed {
            match directory.as_ref().map_err(|e| e.status).and_then(|d| files::presence(d).map_err(|_| 500)) {
                Ok(names) => names,
                Err(status) => give_up!(status),
            }
        } else {
            None
        };
        let listed: HashSet<&str> = conversations.iter().map(String::as_str).collect();
        for id in &wanted {
            if !listed.contains(id.as_str()) {
                found(Some(id), Found::Idle);
            }
        }
        if visit.whole {
            found(None, Found::Idle);
        }
        for conversation in &conversations {
            let has_file = match &present {
                Some(names) => match files::present(names, conversation) {
                    Ok(has) => has,
                    // Node throws out of the whole wakeup here.
                    Err(_) => return answer(Err("queue_wake_failed")),
                },
                None => false,
            };
            if !may_hold.contains(conversation) && !has_file {
                continue;
            }
            let snapshot = match queue::read(&at(&ctx, &clock), &manifest, conversation) {
                Ok(snapshot) => snapshot,
                Err(_) => {
                    // One inaccessible conversation must not starve unrelated work.
                    refused(&totals);
                    found(Some(conversation), Found::Unknown);
                    continue;
                }
            };
            let empty = |k: &str| snapshot[k].as_array().is_none_or(Vec::is_empty);
            if empty("rows") && empty("claims") && empty("steering") {
                found(Some(conversation), Found::Idle);
                continue;
            }
            found(Some(conversation), Found::Work);
            let job = QueueJob {
                waiting_for_retry: empty("claims") && empty("steering")
                    && (snapshot["dispatchPaused"] == true && snapshot["dispatchPauseReason"] == queue::PAUSE_STOPPED
                        || queue::only_automatic_waits(&snapshot)
                            && memo.holds_automatic(&Scope { ctx: &ctx, manifest: &manifest, conversation_id: conversation })),
                ports: ports.clone(),
                memo: memo.clone(),
                totals: totals.clone(),
                ctx: ctx.clone(),
                clock: clock.clone(),
                manifest: manifest.clone(),
                workspace_id: workspace_id.clone(),
                conversation: conversation.clone(),
                snapshot,
            };
            jobs.push((json_stringify(&json!([workspace_id, conversation]), false), Box::new(job)));
        }
    }
    // What the jobs below write is recorded by the queue itself, newer than
    // this plan, so the next wakeup looks at it whatever this one concludes.
    index::global().lock().unwrap_or_else(|e| e.into_inner()).commit(&principal, &plan, true, &outcomes, started_ms);
    let cursor_key = json_stringify(&json!([ctx.tenant_id, ctx.owner_id]), false);
    let wake_id = wake_id.to_owned();
    let reply_totals = totals.clone();
    let reply = move |outcomes: Vec<Option<Result<Status, String>>>| -> Value {
        let t = *reply_totals.lock().unwrap_or_else(|e| e.into_inner());
        let mut counts: Vec<(&str, u64)> = vec![("inspected", t.inspected), ("dispatched", t.dispatched), ("idle", t.idle), ("refused", t.refused), ("unknown", t.unknown), ("executing", 0)];
        for outcome in outcomes {
            let key = match outcome {
                None => "executing",
                Some(Err(_)) => "refused",
                Some(Ok(status)) => status.key(),
            };
            counts.iter_mut().find(|(k, _)| *k == key).unwrap().1 += 1;
        }
        let mut body = Map::new();
        body.insert("ok".into(), json!(true));
        body.insert("wakeId".into(), json!(wake_id));
        for (key, count) in counts {
            body.insert(key.into(), json!(count));
        }
        Value::Object(body)
    };
    let after = cursors().lock().unwrap_or_else(|e| e.into_inner()).iter().find(|(k, _)| *k == cursor_key).map(|(_, v)| v.clone());
    run_batch(jobs, after, |last| {
        let mut cursors = cursors().lock().unwrap_or_else(|e| e.into_inner());
        match cursors.iter_mut().find(|(k, _)| *k == cursor_key) {
            Some(slot) => slot.1 = last.to_owned(),
            None => {
                if cursors.len() >= CURSORS {
                    cursors.remove(0);
                }
                cursors.push((cursor_key.clone(), last.to_owned()));
            }
        }
    }, move |outcomes| match outcomes {
        Ok(outcomes) => answer(Ok(reply(outcomes))),
        Err(reason) => answer(Err(reason)),
    });
}

/// `runCodevalancheDesktopPromptQueueBatch`: scheduling order only. At most
/// three jobs, round-robin after `after`; `answerable` is told once, when
/// every selected job has ended or handed off (a job still running is
/// `None`); this joins every job.
fn run_batch(
    jobs: Vec<(String, Job)>,
    after: Option<String>,
    selected_last: impl FnOnce(&str),
    answerable: impl FnOnce(Result<Vec<Option<Result<Status, String>>>, &'static str>) + Send + 'static,
) {
    let mut ordered = jobs;
    ordered.sort_by(|a, b| if js_less(&a.0, &b.0) { std::cmp::Ordering::Less } else if js_less(&b.0, &a.0) { std::cmp::Ordering::Greater } else { std::cmp::Ordering::Equal });
    if ordered.windows(2).any(|w| w[0].0 == w[1].0) {
        return answerable(Err("queue_dispatch_duplicate_scope"));
    }
    let offset = after.as_deref().and_then(|after| ordered.iter().position(|(key, _)| js_less(after, key))).unwrap_or(0);
    // A stopped queue with nothing to settle cannot use a dispatch slot.
    // Keep round-robin order within each group. Spare slots can still visit
    // stopped queues for housekeeping without delaying an explicit Retry.
    ordered.rotate_left(offset);
    ordered.sort_by_key(|(_, job)| job.waiting_for_retry);
    ordered.truncate(BATCH);
    let selected = ordered;
    if let Some((last, _)) = selected.last() {
        selected_last(last);
    }
    struct Shared {
        outcomes: Vec<Option<Result<Status, String>>>,
        unanswered: usize,
        answerable: Option<Box<dyn FnOnce(Result<Vec<Option<Result<Status, String>>>, &'static str>) + Send>>,
    }
    let shared = Arc::new(Mutex::new(Shared { outcomes: vec![None; selected.len()], unanswered: selected.len(), answerable: Some(Box::new(answerable)) }));
    let fire = |shared: &Arc<Mutex<Shared>>| {
        let mut s = shared.lock().unwrap_or_else(|e| e.into_inner());
        let copy = s.outcomes.clone();
        if let Some(answer) = s.answerable.take() {
            drop(s);
            answer(Ok(copy));
        }
    };
    if selected.is_empty() {
        return fire(&shared);
    }
    let count = selected.len();
    // Every selected job can report completion exactly once.
    let (done_tx, done_rx) = mpsc::sync_channel(count);
    for (index, (_, job)) in selected.into_iter().enumerate() {
        let shared = shared.clone();
        let done = done_tx.clone();
        std::thread::spawn(move || {
            let answered = Arc::new(Mutex::new(false));
            // Counted in the same step that records an ended job's outcome, so
            // the copy handed out never shows an ended job as running.
            let hand_off = |outcome: Option<Result<Status, String>>| {
                let mut s = shared.lock().unwrap_or_else(|e| e.into_inner());
                let mut flag = answered.lock().unwrap_or_else(|e| e.into_inner());
                if let Some(outcome) = outcome {
                    s.outcomes[index] = Some(outcome);
                }
                if *flag {
                    return;
                }
                *flag = true;
                s.unanswered -= 1;
                if s.unanswered == 0 {
                    let copy = s.outcomes.clone();
                    if let Some(answer) = s.answerable.take() {
                        drop(flag);
                        drop(s);
                        answer(Ok(copy));
                    }
                }
            };
            let outcome = catch_unwind(AssertUnwindSafe(|| job.run(&|| hand_off(None)))).unwrap_or_else(|_| Err("queue_job_panicked".into()));
            hand_off(Some(outcome));
            let _ = done.send(());
        });
    }
    drop(done_tx);
    for _ in 0..count {
        let _ = done_rx.recv();
    }
}

/// The run input `executeCodevalancheDesktopQueuedPrompt` hands its transport:
/// the captured request, then the workspace, the claim and the prompt's identity.
pub fn run_input(request: &Value, binding: &Value, workspace_root: &Value, workspace_id: &str, conversation: &str) -> Value {
    let mut input = request.as_object().cloned().unwrap_or_default();
    input.insert("workspaceRoot".into(), workspace_root.clone());
    input.insert("workspaceId".into(), json!(workspace_id));
    input.insert("conversationId".into(), json!(conversation));
    input.insert("admissionKey".into(), binding["claimId"].clone());
    input.insert("queueClaim".into(), binding.clone());
    if let Some(model) = request.get("modelId") {
        input.insert("selectedModelId".into(), model.clone());
    }
    input.insert("promptCreatedAt".into(), request["submittedAt"].clone());
    if let Some(revision) = request.get("workspaceRevision") {
        input.insert("promptWorkspaceRevision".into(), revision.clone());
    }
    Value::Object(input)
}

struct QueueJob {
    waiting_for_retry: bool,
    ports: Arc<dyn QueueTickPorts>,
    memo: Arc<dyn QueueRunOwner>,
    totals: Arc<Mutex<Totals>>,
    ctx: ProjectsContext,
    clock: Clock,
    manifest: Value,
    workspace_id: String,
    conversation: String,
    snapshot: Value,
}
impl QueueJob {
    fn now(&self) -> ProjectsContext {
        at(&self.ctx, &self.clock)
    }
    fn run(self, hand_off: &dyn Fn()) -> Result<Status, String> {
        if self.ports.dispatch_refusal(&self.now()).is_some() { return Ok(Status::Refused); }
        let owner_id = self.ctx.owner_id.as_str();
        let claims = self.snapshot["claims"].as_array().cloned().unwrap_or_default();
        let has_run = |row: &Value| row["delivery"]["serverRunId"].as_str().is_some_and(|s| !s.is_empty());
        // Settle this owner's claim through the queue authority, under the key
        // every other settler uses. `complete_claim` owns `completed`;
        // `terminal_status_mismatch` means "terminal, but not completed",
        // which `release_claim` owns.
        if let Some(claim) = claims.iter().find(|row| row["actor"] == owner_id && has_run(row)) {
            let owner = self.ports.queue_owner();
            let settle = |kind: &str| -> Option<String> {
                let d = &claim["delivery"];
                let intent = json!({
                    "kind": kind,
                    "conversationId": self.conversation,
                    "expectedGeneration": self.snapshot["queueGeneration"],
                    "expectedSequence": self.snapshot["sequence"],
                    "idempotencyKey": dispatch::settlement_key(kind, &self.workspace_id, &self.conversation, claim["rowId"].as_str().unwrap_or(""), d["claimId"].as_str().unwrap_or("")),
                    "rowId": claim["rowId"],
                    "claimantId": d["claimantId"],
                    "claimId": d["claimId"],
                    "serverRunId": d["serverRunId"],
                });
                match queue::apply(&self.now(), &self.manifest, &self.conversation, &intent, owner.as_ref()) {
                    Ok(_) => None,
                    Err(error) => Some(refusal_reason(&error).unwrap_or("").to_owned()),
                }
            };
            if settle("complete_claim").as_deref() == Some("terminal_status_mismatch") {
                settle("release_claim");
            }
        }
        if let Some(claim) = claims.iter().find(|row| row["actor"] != owner_id && has_run(row)) {
            self.ports.settle_foreign_terminal_claim(&self.now(), &self.manifest, &self.conversation, claim);
        }
        self.totals.lock().unwrap_or_else(|e| e.into_inner()).inspected += 1;
        let (status, terminal_head) = self.dispatch_head(hand_off)?;
        if status == Status::Refused {
            if let Some(head) = terminal_head {
                let intent = json!({
                    "kind": "pause",
                    "expectedGeneration": head["expectedGeneration"],
                    "expectedSequence": head["expectedSequence"],
                    "idempotencyKey": format!("{}{}:{}", queue::BACKGROUND_REFUSAL_KEY_PREFIX, head["rowId"].as_str().unwrap_or(""), head["snapshotSha256"].as_str().unwrap_or("")),
                });
                if let Err(error) = queue::apply(&self.now(), &self.manifest, &self.conversation, &intent, self.ports.queue_owner().as_ref()) {
                    if refusal_reason(&error).is_none() {
                        return Err(error.message);
                    }
                }
            }
        }
        Ok(status)
    }

    /// 1.1.70 review #18: held messages (`previous_failed`) whose
    /// conversation's own new turn ended are released, only for that pause:
    /// a Stop pressed meanwhile stays (`onlyIfPausedFor`).
    fn release_held(&self, snapshot: &Value) -> Result<bool, String> {
        let Some(run) = held_release_run(&self.workspace_id, &self.conversation) else { return Ok(false) };
        if snapshot["dispatchPauseReason"] != "previous_failed" {
            forget_held_release(&self.workspace_id, &self.conversation);
            return Ok(false);
        }
        if self.ports.run_worker_active(&run) {
            return Ok(false);
        }
        let intent = json!({
            "kind": "resume",
            "onlyIfPausedFor": "previous_failed",
            "expectedGeneration": snapshot["queueGeneration"],
            "expectedSequence": snapshot["sequence"],
            "idempotencyKey": format!("held-release:{run}"),
        });
        // 1.1.70.3 Astra #8: a stale read keeps the signal for the next wakeup.
        match queue::apply(&self.now(), &self.manifest, &self.conversation, &intent, self.ports.queue_owner().as_ref()) {
            Ok(_) => {
                forget_held_release(&self.workspace_id, &self.conversation);
                Ok(true)
            }
            Err(error) => match refusal_reason(&error) {
                Some(reason) if reason.starts_with("stale_") => Ok(false),
                Some(_) => {
                    forget_held_release(&self.workspace_id, &self.conversation);
                    Ok(false)
                }
                None => Err(error.message),
            },
        }
    }

    /// `dispatchCodevalancheDesktopPromptQueueHead`: never invents a principal,
    /// releases an uncertain claim, resumes a stopped queue or skips a blocked head.
    fn dispatch_head(&self, hand_off: &dyn Fn()) -> Result<(Status, Option<Value>), String> {
        if self.ports.dispatch_refusal(&self.now()).is_some() { return Ok((Status::Refused, None)); }
        let owner_id = self.ctx.owner_id.as_str();
        let mut snapshot = queue::read(&self.now(), &self.manifest, &self.conversation).map_err(|e| e.message)?;
        // 1.1.70.3 Astra #8: a turn that started with nothing held leaves no
        // signal behind for a later failure's messages, also while its worker
        // is still closing: the next message may start, and fail, before that.
        if snapshot["dispatchPaused"] != true {
            forget_held_release(&self.workspace_id, &self.conversation);
        }
        // F04: asked again right before each launch: Pause or Stop may have come after the row did.
        let now = self.now();
        let scope = Scope { ctx: &now, manifest: &self.manifest, conversation_id: &self.conversation };
        let automatic = queue::has_automatic(&snapshot);
        let waits = automatic && self.memo.holds_automatic(&scope);
        if automatic && !waits && self.memo.take_ended_hold(&scope) && snapshot["dispatchPauseReason"] == queue::PAUSE_STOPPED
            && queue::only_automatic_waits(&snapshot)
        {
            // The Stop that held these rows is over, and no message of the owner's waits with them.
            let intent = json!({"kind":"resume","onlyIfPausedFor":queue::PAUSE_STOPPED,
                "expectedGeneration":snapshot["queueGeneration"],"expectedSequence":snapshot["sequence"],
                "idempotencyKey":format!("automatic-hold-ended:{}:{}", snapshot["queueGeneration"].as_str().unwrap_or(""), snapshot["sequence"])});
            if queue::apply(&now, &self.manifest, &self.conversation, &intent, self.memo.as_ref()).is_err() {
                return Ok((Status::Refused, None));
            }
            snapshot = queue::read(&self.now(), &self.manifest, &self.conversation).map_err(|e| e.message)?;
        }
        if snapshot["dispatchPaused"] == true {
            if !self.release_held(&snapshot)? {
                return Ok((Status::Idle, None));
            }
            snapshot = queue::read(&self.now(), &self.manifest, &self.conversation).map_err(|e| e.message)?;
            if snapshot["dispatchPaused"] == true {
                return Ok((Status::Idle, None));
            }
        }
        if waits { queue::hold_automatic(&mut snapshot); }
        if let Some(status) = self.ports.startup_steer_head(&self.now(), &self.manifest, &self.conversation, &snapshot).map_err(|e| e.message)? {
            return Ok((status, None));
        }
        let blocked = |row: &Value| queue_coalesce::payload_blocked(&row["payload"]);
        let runnable_claim = snapshot["claims"].as_array().into_iter().flatten().find(|row| {
            let d = &row["delivery"];
            queue_coalesce::truthy(&d["startedAt"]) || queue_coalesce::truthy(&d["serverRunId"]) || !blocked(row)
        });
        if let Some(row) = runnable_claim {
            let d = &row["delivery"];
            if row["actor"] != owner_id || d["claimantId"] != CLAIMANT_ID {
                return Ok((Status::Idle, None));
            }
            if let Some(run) = d["serverRunId"].as_str().filter(|s| !s.is_empty()) {
                if self.ports.run_worker_active(run) {
                    return Ok((Status::Idle, None));
                }
            }
            if waits && queue::automatic(row) && !queue_coalesce::truthy(&d["serverRunId"]) {
                // Taken just before the hold and not started: it waits in line again.
                let intent = json!({"kind":"release_claim","rowId":row["rowId"],"claimantId":d["claimantId"],"claimId":d["claimId"],
                    "expectedGeneration":snapshot["queueGeneration"],"expectedSequence":snapshot["sequence"],
                    "idempotencyKey":format!("automatic-hold:{}", d["claimId"].as_str().unwrap_or(""))});
                let _ = queue::apply(&now, &self.manifest, &self.conversation, &intent, self.memo.as_ref());
                return Ok((Status::Idle, None));
            }
            let binding = json!({"rowId":row["rowId"],"claimantId":d["claimantId"],"claimId":d["claimId"],"snapshotSha256":row["snapshotSha256"]});
            if !queue_coalesce::truthy(&d["serverRunId"]) && !queue::wake_is_current(row, &scope, self.memo.as_ref()) {
                return Ok((Status::Refused, None));
            }
            let Ok(request) = dispatch::prepare_claim_recovery(row, &binding) else {
                return Ok((Status::Refused, None));
            };
            return Ok((if self.execute(&binding, &request, hand_off) { Status::Dispatched } else { Status::Unknown }, None));
        }
        let rows = snapshot["rows"].as_array().cloned().unwrap_or_default();
        let Some(head_index) = rows.iter().position(|row| !blocked(row) && !queue::held(row)) else {
            return Ok((Status::Idle, None));
        };
        let original = &rows[head_index];
        if original["editing"] == true {
            return Ok((Status::Idle, None));
        }
        if dispatch::prepare_dispatch(original).is_err() || !queue::wake_is_current(original, &scope, self.memo.as_ref()) {
            return Ok((
                Status::Refused,
                Some(json!({"rowId":original["rowId"],"snapshotSha256":original["snapshotSha256"],
                    "expectedGeneration":snapshot["queueGeneration"],"expectedSequence":snapshot["sequence"]})),
            ));
        }
        // A typed message keeps its own turn. Only a fully voice-marked
        // plan is combined automatically; a mixed plan dispatches individually.
        // Keep the complete plan so the queue authority can verify its exact CAS.
        let mut head = original.clone();
        let mut expected = (snapshot["queueGeneration"].clone(), snapshot["sequence"].clone());
        let voice_row = |row: &Value| {
            row["payload"]["body"].as_str().is_some_and(queue_coalesce::has_voice)
        };
        if let Some(fold) = queue_coalesce::plan(&rows, head_index, owner_id)
            .filter(|fold| voice_row(original) && fold.absorbed.iter().all(voice_row))
        {
            let absorbed: Vec<Value> = fold.absorbed.iter().map(|row| row["rowId"].clone()).collect();
            let intent = json!({
                "kind": "coalesce", "actor": owner_id, "rowId": original["rowId"], "absorbedRowIds": absorbed,
                "expectedGeneration": snapshot["queueGeneration"], "expectedSequence": snapshot["sequence"],
                "idempotencyKey": queue_coalesce::idempotency_key(original, &fold.absorbed),
            });
            if let Ok(folded) = queue::apply(&self.now(), &self.manifest, &self.conversation, &intent, self.memo.as_ref()) {
                if let Some(merged) = folded["snapshot"]["rows"].as_array().into_iter().flatten().find(|row| row["rowId"] == original["rowId"]) {
                    head = merged.clone();
                    expected = (folded["snapshot"]["queueGeneration"].clone(), folded["snapshot"]["sequence"].clone());
                }
            }
        }
        let text = |v: &Value| v.as_str().unwrap_or("").to_owned();
        let claim_id = dispatch::background_claim_id(&self.workspace_id, &self.conversation, &text(&head["rowId"]), &text(&head["snapshotSha256"]), CLAIMANT_ID, owner_id);
        let intent = json!({
            "kind": "claim", "claimantId": CLAIMANT_ID, "claimId": claim_id, "rowId": head["rowId"],
            "expectedGeneration": expected.0, "expectedSequence": expected.1, "idempotencyKey": claim_id,
        });
        let claimed = match queue::apply(&self.now(), &self.manifest, &self.conversation, &intent, self.memo.as_ref()) {
            Ok(claimed) => claimed,
            Err(error) if refusal_reason(&error).is_some() => return Ok((Status::Refused, None)),
            Err(error) => return Err(error.message),
        };
        let owned = claimed["snapshot"]["claims"].as_array().into_iter().flatten().find(|row| {
            row["rowId"] == head["rowId"] && row["delivery"]["claimId"] == claim_id.as_str() && row["delivery"]["claimantId"] == CLAIMANT_ID
        });
        let Some(owned) = owned.filter(|row| row["snapshotSha256"] == head["snapshotSha256"]) else {
            return Ok((Status::Unknown, None));
        };
        let Ok(request) = dispatch::prepare_dispatch(&head) else {
            return Ok((Status::Unknown, None));
        };
        let binding = json!({"rowId":owned["rowId"],"claimantId":CLAIMANT_ID,"claimId":claim_id,"snapshotSha256":owned["snapshotSha256"]});
        // A lost reply is not evidence that admission had no effect: the exact
        // durable claim stays for the run-receipt reconciliation path.
        Ok((if self.execute(&binding, &request, hand_off) { Status::Dispatched } else { Status::Unknown }, None))
    }

    /// `executeCodevalancheDesktopQueuedPrompt`: admission, input, run.
    fn execute(&self, binding: &Value, request: &Value, hand_off: &dyn Fn()) -> bool {
        let mut input = run_input(request, binding, &self.manifest["rootDir"], &self.workspace_id, &self.conversation);
        let Some(run_id) = self.ports.start(&self.now(), &input) else { return false };
        input["runId"] = json!(run_id);
        if !self.ports.input(&self.now(), &run_id, &input) {
            return false;
        }
        // Approval, question and quota boundaries belong to the run owner.
        self.ports.run(&self.now(), &run_id, hand_off)
    }
}
