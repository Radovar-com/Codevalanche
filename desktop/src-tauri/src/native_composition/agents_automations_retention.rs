//! FN-7 L7a2: thread-retention automations, natively.
//!
//! A `thread_retention` automation is not a model run. Its run is the
//! retention sweep: every conversation of the project that has been idle for a
//! week is archived, recoverably, and the run row carries the undo receipt.
//! This is Node's vertical:
//!
//! - the policy, `codevalancheThreadRetention.ts`: [`classify`] and [`plan`]
//!   (the threads half; the executor never passes worktrees, and nothing else
//!   in the product calls the worktree half);
//! - the executor, `codevalancheThreadRetentionExecutor.ts`: [`Retention::run`]
//!   re-reads before every mutation (a plan is evidence, not authority),
//!   skips a conversation whose queue holds prompts, archives with the
//!   optimistic fence, and answers a receipt; [`Retention::undo`] restores
//!   only what the receipt archived and only while its token still matches;
//! - the run's row, `buildRetentionAutomationTerminalRunRow` in `_runner.ts`:
//!   [`Settlement::from_receipt`].
//!
//! The vectors are Node's own answers
//! (`scripts/fn7/thread-retention-oracle.mts`, `tests/fixtures/fn7-automations/thread-retention-node.json`).
//!
//! Not ported: the worktree half of the policy and the interval scheduler
//! (`createCodevalancheWorkspaceThreadRetentionSchedule`): neither has a
//! caller in the product (the automation tick is the only driver).
use super::agents_automations::{js_slice_2000, js_trim, redact, Settled};
use codevalanche_conversations::archive::ArchiveEvidence;
use codevalanche_conversations::services::ConversationMutation;
use codevalanche_conversations::{conversations, Context, Error};
use codevalanche_desktop_domain_api::automations::{self as domain, delivery::CompletionOutcomeV1};
use serde_json::{json, Map, Value};
use std::collections::HashSet;
use std::sync::Arc;

const DAY_MS: f64 = 86_400_000.0;
/// `CODEVALANCHE_THREAD_RETENTION_INACTIVITY_MS`: the donor's seven days.
pub const INACTIVITY_MS: f64 = 7.0 * DAY_MS;
/// `CODEVALANCHE_THREAD_RETENTION_UNDO_WINDOW_MS`.
pub const UNDO_WINDOW_MS: i64 = 86_400_000;
/// The actor the archive hold is taken under.
const ARCHIVE_ACTOR: &str = "conversation-archived";

const IDLE_RUN_STATES: &[&str] = &["", "idle", "completed", "complete", "done", "failed", "error", "cancelled", "canceled", "stopped"];
const BUSY_RUN_STATES: &[&str] =
    &["starting", "running", "queued", "pending", "paused", "awaiting_approval", "awaiting-approval"];

/// `CODEVALANCHE_RETENTION_EXECUTOR_PRECONDITIONS`.
const EXECUTOR_PRECONDITIONS: [&str; 6] = [
    "Re-confirm every verdict against live state; a plan is a snapshot, and the worktree may have been reused since.",
    "Obtain explicit human confirmation for each prunable entry -- no prunable verdict is self-authorising.",
    "Take a restorable snapshot of the worktree BEFORE removal, and verify the snapshot exists on disk.",
    "Windows junction hazard: node_modules inside a managed worktree is commonly a junction, and worktree removal follows it and deletes the junction's TARGET. Detach or exclude reparse points first, or remove with a tool that does not traverse them.",
    "Never remove the primary workspace root, and never remove a worktree carrying a KEEP-*.md marker even if this plan predates the marker.",
    "Stop the whole sweep on the first unexpected failure; a partially applied removal pass is unreviewable.",
];

// ---------------------------------------------------------------- the policy

/// A thread's verdict. Retention never produces `prunable` for a thread.
#[derive(Clone, Debug, PartialEq)]
pub enum Verdict {
    Keep(String),
    Archivable(String),
}
impl Verdict {
    pub fn reason(&self) -> &str {
        match self {
            Verdict::Keep(reason) | Verdict::Archivable(reason) => reason,
        }
    }
    pub fn archivable(&self) -> bool {
        matches!(self, Verdict::Archivable(_))
    }
    fn json(&self) -> Value {
        match self {
            Verdict::Keep(reason) => json!({"kind": "keep", "reason": reason}),
            Verdict::Archivable(reason) => json!({"kind": "archivable", "reason": reason}),
        }
    }
}

/// `isRecord`: an object (an array is one too, with no fields).
fn is_record(value: &Value) -> bool {
    value.is_object() || value.is_array()
}
fn field<'a>(thread: &'a Value, key: &str) -> &'a Value {
    thread.get(key).unwrap_or(&Value::Null)
}
/// `readText`: a string with something in it, trimmed.
fn read_text(value: &Value) -> Option<&str> {
    value.as_str().map(js_trim).filter(|text| !text.is_empty())
}

/// `Date.parse` over what a ledger can hold: RFC 3339 (any fraction, any
/// offset), or a date alone (`YYYY-MM-DD`, `YYYY-MM`, `YYYY`) as UTC midnight.
/// The local-time and legacy spellings JavaScript also accepts are not
/// dates a ledger is ever given.
pub fn js_date_parse(text: &str) -> Option<f64> {
    if let Ok(at) = domain::millis(text) {
        return Some(at as f64);
    }
    let mut parts = text.split('-');
    let digits = |s: &str, n: usize| s.len() == n && s.bytes().all(|b| b.is_ascii_digit());
    let year = parts.next().filter(|y| digits(y, 4))?.parse::<i64>().ok()?;
    let mut next = |default: i64| -> Option<i64> {
        match parts.next() {
            None => Some(default),
            Some(part) => digits(part, 2).then(|| part.parse::<i64>().ok()).flatten(),
        }
    };
    let (month, day) = (next(1)?, next(1)?);
    if parts.next().is_some() || !(1..=12).contains(&month) {
        return None;
    }
    let leap = year % 4 == 0 && (year % 100 != 0 || year % 400 == 0);
    let days_in = [31, if leap { 29 } else { 28 }, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][(month - 1) as usize];
    if !(1..=days_in).contains(&day) {
        return None;
    }
    // Days from the civil date to 1970-01-01 (Howard Hinnant's algorithm).
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let doy = (153 * (if month > 2 { month - 3 } else { month + 9 }) + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    Some(((era * 146_097 + doe - 719_468) * 86_400_000) as f64)
}

/// `toEpochMs`: a finite number, or a text that parses.
pub fn to_epoch_ms(value: &Value) -> Option<f64> {
    if let Some(number) = value.as_f64() {
        return number.is_finite().then_some(number);
    }
    js_date_parse(read_text(value)?)
}

/// `codevalancheThreadLastActivityMs`: the newest signal wins.
fn last_activity_ms(thread: &Value) -> Option<f64> {
    if !is_record(thread) {
        return None;
    }
    ["latestUserMessageAt", "updatedAt", "readAt", "createdAt"]
        .iter()
        .filter_map(|key| to_epoch_ms(field(thread, key)))
        .fold(None, |latest: Option<f64>, ms| Some(latest.map_or(ms, |l| l.max(ms))))
}

/// JavaScript's `Math.round`.
fn round(value: f64) -> f64 {
    (value + 0.5).floor()
}
/// `describeDuration`.
fn describe_duration(ms: f64) -> String {
    if ms >= DAY_MS {
        let days = round(ms / DAY_MS);
        return if days == 1.0 { "1 day".into() } else { format!("{days} days") };
    }
    let hours = round(ms / 3_600_000.0).max(1.0);
    if hours == 1.0 { "1 hour".into() } else { format!("{hours} hours") }
}

/// `isThreadBusy`.
fn busy_reason(thread: &Value) -> Option<String> {
    if field(thread, "hasPendingApprovals") == &Value::Bool(true) {
        return Some("an approval is still pending".into());
    }
    if field(thread, "hasPendingUserInput") == &Value::Bool(true) {
        return Some("it is still waiting on user input".into());
    }
    let state = read_text(field(thread, "runState")).map(str::to_lowercase).unwrap_or_default();
    if BUSY_RUN_STATES.contains(&state.as_str()) {
        return Some(format!("its run state is {state}"));
    }
    if !IDLE_RUN_STATES.contains(&state.as_str()) {
        return Some(format!("its run state {state} is not recognised as idle"));
    }
    None
}

/// `classifyCodevalancheThreadRetention`. `now` is any clock shape (a date
/// text or a number of milliseconds); anything else is no clock.
pub fn classify(thread: &Value, now: &Value, inactivity_ms: Option<f64>) -> Verdict {
    let keep = |reason: &str| Verdict::Keep(reason.to_owned());
    if !is_record(thread) {
        return keep("the thread record is not an object, so nothing can be judged");
    }
    if read_text(field(thread, "id")).is_none() {
        return keep("the thread has no id, so no archive command could address it");
    }
    if read_text(field(thread, "deletedAt")).is_some() {
        return keep("the thread is already deleted; retention never acts on deleted threads");
    }
    if read_text(field(thread, "archivedAt")).is_some() {
        return keep("the thread is already archived, which is an explicit keep-it-out-of-my-way signal");
    }
    if field(thread, "pinned") == &Value::Bool(true) {
        return keep("the thread is pinned");
    }
    if field(thread, "unread") == &Value::Bool(true) {
        return keep("the thread is unread");
    }
    if read_text(field(thread, "protectedByAutomationId")).is_some() {
        return keep("an enabled automation still continues this thread");
    }
    if let Some(reason) = busy_reason(thread) {
        return Verdict::Keep(format!("the thread is busy: {reason}"));
    }
    let Some(now_ms) = to_epoch_ms(now) else {
        return keep("no usable clock was supplied, so no age can be computed");
    };
    let window = inactivity_ms.filter(|ms| ms.is_finite() && *ms > 0.0).unwrap_or(INACTIVITY_MS);
    let Some(last) = last_activity_ms(thread) else {
        return keep("the thread carries no usable activity timestamp, so its age is unknown");
    };
    // A future timestamp lands here too, deliberately: clock skew must not
    // make a thread look older than it is.
    if last > now_ms - window {
        return Verdict::Keep(format!("the thread was active within the last {}", describe_duration(window)));
    }
    Verdict::Archivable(format!(
        "the thread has been inactive for more than {}; archiving keeps it listable and restorable",
        describe_duration(window)
    ))
}

/// `planCodevalancheRetentionSweep` over threads: the plan Node's executor
/// reads its `archivableThreadIds` from and puts in the receipt.
pub fn plan(input: &Value) -> Value {
    let empty = Value::Null;
    let input = if is_record(input) { input } else { &empty };
    let threads: Vec<Value> = input.get("threads").and_then(Value::as_array).cloned().unwrap_or_default();
    let now = field(input, "now");
    let now_ms = to_epoch_ms(now);
    let window = field(input, "inactivityMs").as_f64().filter(|ms| ms.is_finite() && *ms > 0.0).unwrap_or(INACTIVITY_MS);
    let mut blockers = Vec::new();
    if now_ms.is_none() {
        blockers.push("No usable clock was supplied, so every age-based verdict falls back to keep.");
    }
    let (mut entries, mut archivable) = (Vec::new(), Vec::new());
    for (position, thread) in threads.iter().enumerate() {
        let verdict = classify(thread, now, Some(window));
        let id = if is_record(thread) { read_text(field(thread, "id")).map(str::to_owned) } else { None }
            .unwrap_or_else(|| format!("thread-at-index-{position}"));
        entries.push(json!({"kind": "thread", "id": id, "verdict": verdict.json()}));
        if verdict.archivable() {
            archivable.push(id);
        }
    }
    let count = |wanted: bool| entries.iter().filter(|entry| (entry["verdict"]["kind"] == "archivable") == wanted).count();
    let archivable_count = count(true);
    json!({
        "generatedAt": now_ms.and_then(iso_ms),
        "threads": entries,
        "worktrees": [],
        "counts": {"keep": count(false), "archivable": archivable_count, "prunable": 0},
        "archivableThreadIds": archivable,
        "wouldRemove": [],
        "requiresConfirmation": false,
        "blockers": blockers,
        "executorPreconditions": EXECUTOR_PRECONDITIONS,
    })
}

/// `new Date(ms).toISOString()`.
fn iso_ms(ms: f64) -> Option<String> {
    domain::iso(ms.trunc() as i64).ok()
}
/// `Date.now()`.
fn wall_clock_ms() -> f64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as f64).unwrap_or(0.0)
}

// ------------------------------------------------------------- the executor

/// One conversation the job archived: `{ threadId, updatedAt }`, the
/// `updatedAt` written by the archive (the undo's compare-and-set token).
#[derive(Clone, Debug, PartialEq)]
pub struct Archived {
    pub thread_id: String,
    pub updated_at: String,
}
/// A conversation left alone or one whose action failed.
#[derive(Clone, Debug, PartialEq)]
pub struct Left {
    pub thread_id: String,
    pub reason: String,
}
/// `CodevalancheThreadRetentionExecutionReceipt`.
#[derive(Clone, Debug)]
pub struct Receipt {
    pub workspace_id: String,
    pub undo_expires_at: String,
    pub plan: Value,
    pub archived: Vec<Archived>,
    pub skipped: Vec<Left>,
    pub failures: Vec<Left>,
}
impl Receipt {
    pub fn json(&self) -> Value {
        let left = |rows: &[Left]| rows.iter().map(|r| json!({"threadId": r.thread_id, "reason": r.reason})).collect::<Vec<_>>();
        json!({
            "workspaceId": self.workspace_id,
            "undoExpiresAt": self.undo_expires_at,
            "plan": self.plan,
            "archived": self.archived.iter().map(|a| json!({"threadId": a.thread_id, "updatedAt": a.updated_at})).collect::<Vec<_>>(),
            "skipped": left(&self.skipped),
            "failures": left(&self.failures),
        })
    }
}

/// `describeError`.
fn describe(error: &Error) -> String {
    if error.message.trim().is_empty() {
        "The retention action failed without an explanatory error.".into()
    } else {
        error.message.clone()
    }
}
/// `isOptimisticConcurrencyConflict`: `/changed since this retention action was planned/iu`.
fn is_conflict(error: &Error) -> bool {
    describe(error).to_lowercase().contains("changed since this retention action was planned")
}

/// `retainedThreadFromConversation`.
fn retained_thread(conversation: &Value, active: &HashSet<String>) -> Value {
    let id = conversation["id"].as_str().unwrap_or("");
    json!({
        "id": conversation["id"],
        "title": conversation["title"],
        "createdAt": conversation["createdAt"],
        "updatedAt": conversation["updatedAt"],
        "readAt": conversation["readAt"],
        // Marking a chat unread takes `readAt` away and leaves `updatedAt` as it was.
        "unread": !conversation["lastActivityId"].is_null() && conversation["readAt"].is_null(),
        // Archive is a single durable ledger bit; its mutation updates
        // `updatedAt`, the only archive timestamp there is.
        "archivedAt": if conversation["archived"] == true { conversation["updatedAt"].clone() } else { Value::Null },
        "deletedAt": conversation["deletedAt"],
        "pinned": conversation["pinned"],
        // A live marker-backed run is stronger evidence than old history.
        "runState": if active.contains(id) { "running" } else { "idle" },
        // Canonical provenance outlives the bounded run history.
        "protectedByAutomationId": conversation["automationProvenance"]["automationId"],
    })
}

/// The collaborators of one job: FN-3's evidence of live runs and FN-4's
/// mutation owner (the queue hold).
pub struct Retention {
    pub evidence: Arc<dyn ArchiveEvidence>,
    pub mutation: Arc<dyn ConversationMutation>,
    /// The instant each write is stamped with (`new Date().toISOString()` at
    /// the write, in Node). Taken per write, not once per run: the stamp is
    /// the row's `updatedAt`, which orders the conversation list, so the
    /// order the next sweep sees (ties keep the ledger's order) is the order
    /// Node's per-write clock gives, not a run-wide tie.
    pub stamp: Stamp,
}

/// A source of write instants, as RFC 3339 with milliseconds.
pub type Stamp = Arc<dyn Fn() -> String + Send + Sync>;

/// The wall clock, to the millisecond.
pub fn wall_stamp() -> Stamp {
    Arc::new(|| iso_ms(wall_clock_ms()).unwrap_or_default())
}

/// A `thread_retention` run: not a model run, the retention sweep, which
/// settles in a thread of its own (Node runs it in the run's settle task).
#[derive(Clone)]
pub struct Retained {
    pub model_id: String,
    pub conversation_id: Option<String>,
    pub prompt: String,
    pub workspace_id: String,
    /// `None` while the sweep runs.
    pub settlement: Option<Settlement>,
}

/// The sweeps begun by this process, by delivery.
pub type Sweeps = Arc<std::sync::Mutex<std::collections::HashMap<String, Retained>>>;

/// Begins the sweep of `key`'s project on a thread of its own, over the real
/// clock; the poll finds its settlement in `sweeps`.
pub fn begin(sweeps: Sweeps, key: String, workspace_id: String, conversations: Context, wake_store: Option<std::path::PathBuf>, now_ms: i64) {
    let on_thread = (sweeps.clone(), key.clone());
    let spawned = std::thread::Builder::new().name("automation-retention".into()).spawn(move || {
        let (sweeps, key) = on_thread;
        let retention = Retention::new(
            Arc::new(super::fn4_archive_evidence::RuntimeArchiveEvidence),
            Arc::new(super::fn4_conversation_mutation::RuntimeConversationMutation { wake_store }),
        );
        let swept = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| retention.run(&conversations, &workspace_id, now_ms)));
        let settlement = match swept {
            Ok(Ok(receipt)) => Settlement::from_receipt(&receipt),
            Ok(Err(error)) => Settlement::from_failure(&failure_message(&error)),
            Err(_) => Settlement::from_failure("thread_retention_panicked"),
        };
        settle(&sweeps, &key, settlement);
    });
    if spawned.is_err() {
        settle(&sweeps, &key, Settlement::from_failure("thread_retention_unavailable"));
    }
}

fn settle(sweeps: &Sweeps, key: &str, settlement: Settlement) {
    let Ok(mut sweeps) = sweeps.lock() else { return };
    if let Some(entry) = sweeps.get_mut(key) {
        entry.settlement = Some(settlement);
    }
}

impl Retention {
    /// The job over the real clock.
    pub fn new(evidence: Arc<dyn ArchiveEvidence>, mutation: Arc<dyn ConversationMutation>) -> Self {
        Self { evidence, mutation, stamp: wall_stamp() }
    }

    /// The caller's context with its clock moved to this write.
    fn at_write(&self, ctx: &Context) -> Context {
        let mut projects = ctx.projects.clone();
        projects.now = (self.stamp)();
        Context::with_ids(projects, ctx.ids.clone())
    }

    fn active(&self, ctx: &Context, workspace_id: &str) -> Result<HashSet<String>, Error> {
        let manifest = codevalanche_projects::registry::read_manifest(&ctx.projects, workspace_id)?;
        Ok(self.evidence.active_conversation_ids(ctx, &manifest)?.into_iter().collect())
    }

    /// `runCodevalancheWorkspaceThreadRetentionJob`. Errors are what Node's
    /// job throws (an unknown workspace, an unreadable ledger).
    pub fn run(&self, ctx: &Context, workspace_id: &str, now_ms: i64) -> Result<Receipt, Error> {
        let now = json!(now_ms as f64);
        let initial = conversations::list(ctx, workspace_id, "include")?;
        let active = self.active(ctx, workspace_id)?;
        let threads: Vec<Value> = initial.iter().map(|c| retained_thread(c, &active)).collect();
        let plan = plan(&json!({"threads": threads, "now": now}));
        let (mut archived, mut skipped, mut failures) = (Vec::new(), Vec::new(), Vec::new());
        let ids: Vec<String> = plan["archivableThreadIds"].as_array().into_iter().flatten().filter_map(|id| id.as_str().map(str::to_owned)).collect();
        for id in ids {
            let current = conversations::list(ctx, workspace_id, "include")?;
            let Some(conversation) = current.iter().find(|c| c["id"] == id.as_str()) else {
                skipped.push(Left { thread_id: id, reason: "The conversation no longer exists in the live retention inventory.".into() });
                continue;
            };
            let verdict = classify(&retained_thread(conversation, &self.active(ctx, workspace_id)?), &now, None);
            if !verdict.archivable() {
                skipped.push(Left { thread_id: id, reason: verdict.reason().to_owned() });
                continue;
            }
            // A conversation still holding queued prompts is skipped, never
            // archived (the refusal reads as the lost fence handled below),
            // and the hold is kept through the write.
            let result = self.mutation.reserve(ctx, workspace_id, &id, ARCHIVE_ACTOR, true).and_then(|_held| {
                conversations::update(&self.at_write(ctx), workspace_id, &id, &json!({"archived": true, "expectedUpdatedAt": conversation["updatedAt"]}))
            });
            match result {
                Ok(updated) => archived.push(Archived {
                    thread_id: updated["id"].as_str().unwrap_or(&id).to_owned(),
                    updated_at: updated["updatedAt"].as_str().unwrap_or("").to_owned(),
                }),
                Err(error) if is_conflict(&error) => skipped.push(Left { thread_id: id, reason: describe(&error) }),
                Err(error) => failures.push(Left { thread_id: id, reason: describe(&error) }),
            }
        }
        Ok(Receipt {
            workspace_id: workspace_id.to_owned(),
            undo_expires_at: iso_ms((now_ms + UNDO_WINDOW_MS) as f64).unwrap_or_default(),
            plan,
            archived,
            skipped,
            failures,
        })
    }

    /// `undoCodevalancheWorkspaceThreadRetentionJob`: only the rows the job
    /// archived, only while their archive token still matches, and never
    /// after the window. A conflict is a refusal, never a forced restore.
    /// `receipt` is `{ archived, undoExpiresAt? }`.
    pub fn undo(&self, ctx: &Context, workspace_id: &str, receipt: &Value, now: &Value) -> Result<Value, Error> {
        let entries: Vec<&Value> = receipt["archived"].as_array().into_iter().flatten().collect();
        let thread_id = |entry: &Value| entry["threadId"].as_str().unwrap_or("").to_owned();
        if let Some(expires) = receipt.get("undoExpiresAt") {
            let now_ms = to_epoch_ms(now).unwrap_or_else(|| wall_clock_ms());
            if to_epoch_ms(expires).is_none_or(|expires| now_ms >= expires) {
                return Ok(json!({"restoredThreadIds": [], "skippedThreadIds": entries.iter().map(|e| thread_id(e)).collect::<Vec<_>>(), "expired": true}));
            }
        }
        let (mut restored, mut skipped) = (Vec::new(), Vec::new());
        for entry in entries {
            let id = thread_id(entry);
            let current = conversations::list(ctx, workspace_id, "include")?;
            let live = current.iter().find(|c| c["id"] == id.as_str());
            if !live.is_some_and(|c| c["archived"] == true && c["updatedAt"] == entry["updatedAt"]) {
                skipped.push(id);
                continue;
            }
            match conversations::update(&self.at_write(ctx), workspace_id, &id, &json!({"archived": false, "expectedUpdatedAt": entry["updatedAt"]})) {
                Ok(_) => restored.push(id),
                Err(_) => skipped.push(id),
            }
        }
        Ok(json!({"restoredThreadIds": restored, "skippedThreadIds": skipped, "expired": false}))
    }
}

// ------------------------------------------------------------------ the run

/// What the run settles as: the row's own fields
/// (`buildRetentionAutomationTerminalRunRow`), and the receipt kept on the row.
#[derive(Clone)]
pub struct Settlement {
    pub settled: Settled,
    pub metadata: Map<String, Value>,
}
impl Settlement {
    pub fn from_receipt(receipt: &Receipt) -> Self {
        let (archived, failed) = (receipt.archived.len(), receipt.failures.len());
        let plural = |n: usize| if n == 1 { "" } else { "s" };
        let outcome = if failed > 0 {
            CompletionOutcomeV1::Failed
        } else if archived > 0 {
            CompletionOutcomeV1::Success
        } else {
            CompletionOutcomeV1::NoFindings
        };
        let summary = if failed > 0 {
            format!("Retention archived {archived} conversation{}; {failed} action{} failed.", plural(archived), plural(failed))
        } else if archived > 0 {
            format!("Retention archived {archived} inactive conversation{}.", plural(archived))
        } else {
            "Retention found no inactive conversations to archive.".into()
        };
        let mut metadata = Map::new();
        if archived > 0 {
            metadata.insert(
                "retentionUndoReceipt".into(),
                json!({
                    "expiresAt": receipt.undo_expires_at,
                    "archived": receipt.archived.iter().map(|a| json!({"threadId": a.thread_id, "updatedAt": a.updated_at})).collect::<Vec<_>>(),
                }),
            );
        }
        let error = (failed > 0).then(|| "thread_retention_partial_failure".to_owned());
        if let Some(error) = &error {
            metadata.insert("error".into(), json!(error));
        }
        Self {
            settled: Settled { outcome, summary: Some(summary), error, pending_diff_approval_id: None, worktree_path: None },
            metadata,
        }
    }
    /// The runner's catch for a job that threw.
    pub fn from_failure(message: &str) -> Self {
        Self { settled: super::agents_automations::settle_thrown(message), metadata: Map::new() }
    }
}

/// The message of a job that threw, as the runner stores it.
pub fn failure_message(error: &Error) -> String {
    js_slice_2000(&redact(&if error.message.is_empty() { error.code.clone() } else { error.message.clone() }))
}

#[cfg(test)]
#[path = "agents_automations_retention_tests.rs"]
mod tests;
