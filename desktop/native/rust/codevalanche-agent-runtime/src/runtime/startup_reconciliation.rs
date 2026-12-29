//! The bounded startup reconciliation of this process
//! (`lib/codevalanche/recovery/startupInterruptedRunReconciliation.ts`).
//!
//! A run whose journal tail is younger than the Running surface's staleness
//! bound and whose worker died with the previous process is asked about once,
//! newest first, through the same interrupted-run rule every read applies
//! (`NativeRuntime::reconcile`), so the FIRST `GET /agent/running` answers with
//! the recorded interruption instead of "working". Then the dead worker leases of
//! ENDED runs are swept (`deadRunWorkerLeaseSweep.ts`).
//!
//! An unfinished explicit Stop is also reconciled outside that recency window,
//! once its worker is provably gone. Pending requests without a Stop keep the
//! existing recency rule; live or uncertain workers are never settled here.
//! A deadline or run-budget truncation rearms the next Running request for
//! another bounded pass; a completed pass consumes the process-wide one-shot.
//!
//! WHEN. Behind the `studio.interactive` latch, exactly like Node: scheduled by
//! the first Running request; it starts at once when the latch is already set
//! (and that request waits for it, bounded by the 750 ms deadline), otherwise on
//! a background thread at whichever comes first of the latch and the 60 s
//! ceiling. The composition marks the latch with
//! [`NativeRuntime::mark_studio_interactive`] when the shell reports the
//! milestone. `CODEVALANCHE_DESKTOP_STARTUP_RUN_RECONCILIATION=0` disables it.
use super::{transitions::text, AgentContext, NativeRuntime};
use crate::kernel::RunStatus;
use codevalanche_agent_durable_writer::worker_leases::WorkerLeases;
use serde_json::{json, Value};
use std::{
    collections::{hash_map::Entry, BTreeMap, HashMap, HashSet},
    sync::{Arc, Condvar, Mutex},
    time::{Duration, Instant},
};

pub const ENV: &str = "CODEVALANCHE_DESKTOP_STARTUP_RUN_RECONCILIATION";
pub const CEILING_MS: u64 = 60_000;
pub const RUN_BUDGET: usize = 64;
pub const DEADLINE_MS: f64 = 750.0;
pub const LEASE_SWEEP_BUDGET: usize = 64;

/// Monotonic milliseconds since an arbitrary origin (`performance.now()`).
pub type Elapsed = Arc<dyn Fn() -> f64 + Send + Sync>;

#[derive(Clone, Default)]
pub struct Options {
    pub run_budget: Option<usize>,
    pub deadline_ms: Option<f64>,
    pub now: Option<Elapsed>,
    /// Wall clock the recency gate compares a run's own `lastTs` against.
    pub now_ms: Option<i64>,
    pub recent_within_ms: Option<i64>,
    /// Sweep the dead worker leases of ended runs (the event-log root's
    /// `worker-leases/`). False: no sweep.
    pub sweep_worker_leases: bool,
}

#[derive(Default)]
struct SlotState {
    interactive: bool,
    scheduled: bool,
    running: bool,
    last: Option<Value>,
}
type FinishedReplyGroups = BTreeMap<(String, String, String), Vec<String>>;

/// Per process, because the startup is: one per `NativeRuntime`.
#[derive(Default)]
pub struct StartupSlot {
    state: Mutex<SlotState>,
    changed: Condvar,
    finished_reply_recovery: Mutex<HashMap<(String, String), FinishedReplyGroups>>,
    /// The abandoned-run settlement's own record (`super::abandoned_settlement`).
    pub(super) settlement: Mutex<super::abandoned_settlement::SettlementState>,
    /// One settlement at a time in a process: a second tenant's waits its turn.
    pub(super) settlement_turn: Mutex<()>,
}

/// What `schedule` answered (`scheduleCodevalancheStartupInterruptedRunReconciliation`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Scheduled {
    Scheduled,
    AlreadyScheduled,
    DisabledByEnv,
    /// No one-shot was consumed. A later Running request may retry once the
    /// journal is Verified; failed/cancelled verification authorizes no work.
    VerificationUnavailable,
}

pub(super) fn disabled(env: Option<&str>) -> bool {
    env.is_some_and(|value| crate::projection::js_trim(value) == "0")
}
pub(super) fn terminal(events: &[crate::kernel::WireEvent]) -> bool {
    events.iter().any(|e| crate::kernel::EventKind::of(&e.value).is_some_and(crate::kernel::EventKind::ends_run))
}
pub(super) fn parse_ms(ts: &str) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(ts).ok().map(|d| d.timestamp_millis())
}

fn session_work(executing: bool, foreground: bool, actor: Option<&crate::actors::ActorHandle>) -> bool {
    executing || foreground || actor.is_some_and(|handle| handle.stop_unconfirmed() || handle.left_running()())
}

impl NativeRuntime {
    /// Both Studio reads share one journal scan per owner. An unresolved
    /// conversation stays eligible for the next request in this runtime.
    pub fn recover_finished_run_replies_at_startup(
        &self,
        ctx: &AgentContext,
        indexed: Option<&[crate::kernel::WireProjection]>,
    ) {
        let Ok(mut owners) = self.startup.finished_reply_recovery.lock() else { return };
        let owner = (ctx.projects.tenant_id.clone(), ctx.projects.owner_id.clone());
        let entry = owners.entry(owner);
        if matches!(&entry, Entry::Occupied(existing) if existing.get().is_empty())
            || !self.store.runtime_truth().is_ok_and(|truth| truth["truthMode"] == "durable") {
            return;
        }
        let groups = match entry {
            Entry::Occupied(existing) => existing.into_mut(),
            Entry::Vacant(new) => {
                let mut groups = FinishedReplyGroups::new();
                let mut remember = |view: &Value| {
                    if !(RunStatus::read(view) == Some(RunStatus::Finished)
                        || super::recovery::resolved_send(view)
                        || super::transcript::failed_external_turn(view)
                        || super::transcript::stopped_external_turn(view))
                        || view["actor"]["id"] != ctx.projects.owner_id
                    {
                        return;
                    }
                    let workspace = &view["workspace"];
                    if let (Some(id), Some(wid), Some(root)) =
                        (view["runId"].as_str(), workspace["id"].as_str(), workspace["rootRef"].as_str())
                    {
                        let cid = workspace["conversationId"].as_str().unwrap_or("");
                        groups.entry((wid.to_owned(), cid.to_owned(), root.to_owned()))
                            .or_default().push(id.to_owned());
                    }
                };
                match indexed {
                    Some(indexed) => indexed.iter().for_each(|run| remember(run.logic_view())),
                    None => {
                        // Keep the common finished case header-only. An interrupted
                        // Send needs its tools, even if its Stop was already written.
                        let needs_tools = |view: &Value| matches!(RunStatus::read(view),
                            Some(RunStatus::Failed | RunStatus::Cancelled | RunStatus::Running));
                        if self.store.for_each_listed_run_state_where(needs_tools, remember).is_err() {
                            return;
                        }
                    }
                }
                new.insert(groups)
            }
        };
        groups.retain(|(wid, cid, root), ids| {
            let conversations = &self.services.conversations;
            let Ok(scope) = conversations.read_scope(ctx, wid, Some(cid), None) else { return true };
            if self.check_scope(ctx, &scope).is_err() || scope.workspace_id != *wid
                || scope.conversation_id != *cid || scope.workspace()["rootRef"] != root.as_str() {
                return false;
            }
            match conversations.conversation_gone(ctx, &scope) {
                Ok(true) => return false,
                Ok(false) => {}
                Err(_) => return true,
            }
            let Ok(archived) = conversations.archive_deletions(ctx, &scope) else { return true };
            let removed: HashSet<_> = archived.iter()
                .flat_map(|entry| entry.run_ids.iter().map(String::as_str)).collect();
            ids.retain(|id| !removed.contains(id.as_str()));
            if ids.is_empty() {
                return false;
            }
            let run_ids: Vec<_> = ids.iter().map(String::as_str).collect();
            let Ok(recorded) = conversations.recorded_run_replies(ctx, &scope, &run_ids) else { return true };
            if recorded.len() != ids.len() {
                return true;
            }
            *ids = std::mem::take(ids).into_iter().zip(recorded)
                .filter_map(|(id, recorded)| {
                    (!recorded && self.try_persist_recovered_run_conversation(ctx, &id, true).is_err()).then_some(id)
                }).collect();
            !ids.is_empty()
        });
    }

    /// The shell reported `studio.interactive` (idempotent; a second report in
    /// one process is a reload, not a second boot).
    pub fn mark_studio_interactive(&self) -> &'static str {
        let mut state = self.startup.state.lock().unwrap_or_else(|p| p.into_inner());
        if state.interactive {
            return "already-marked";
        }
        state.interactive = true;
        self.startup.changed.notify_all();
        "marked"
    }
    /// Waits for the latch or the ceiling, whichever comes first, and says which.
    pub(super) fn wait_studio_interactive(&self, ceiling_ms: u64) -> &'static str {
        let deadline = Instant::now() + Duration::from_millis(ceiling_ms);
        let mut state = self.startup.state.lock().unwrap_or_else(|p| p.into_inner());
        while !state.interactive {
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return "ceiling";
            }
            state = self.startup.changed.wait_timeout(state, left).unwrap_or_else(|p| p.into_inner()).0;
        }
        "interactive"
    }
    pub fn studio_interactive(&self) -> bool {
        self.startup.state.lock().unwrap_or_else(|p| p.into_inner()).interactive
    }
    /// What the latest bounded startup reconciliation found, once it has.
    pub fn startup_reconciliation_report(&self) -> Option<Value> {
        self.startup.state.lock().unwrap_or_else(|p| p.into_inner()).last.clone()
    }

    /// `isRunWorkerActive`: a worker of this process, or a durable worker lease
    /// that is live or cannot be told ("cannot tell" folds into true).
    pub fn run_worker_active(&self, id: &str) -> bool {
        if self.owned.lock().map_or(true, |runs| {
            runs.get(id).is_some_and(|run| run.executing || run.actor.as_ref().is_some_and(|a| a.is_alive()))
        }) {
            return true;
        }
        WorkerLeases::current(self.store.journal_root())
            .and_then(|leases| leases.liveness(id, &self.clock.now()))
            .map_or(true, |live| matches!(live, "live" | "unknown"))
    }

    /// The Studio has started and no agent of this process is working.
    pub fn quiet(&self) -> bool {
        self.studio_interactive() && self.owned.lock().is_ok_and(|runs| !runs.values().any(|run| run.executing))
    }

    /// Session renewal follows work, independently of Studio visibility or
    /// event delivery. A retained actor reports what is still running now,
    /// even if its foreground turn has already ended.
    pub fn has_session_work(&self) -> bool {
        self.owned.try_lock().map_or(true, |runs| {
            runs.values().any(|run| session_work(
                run.executing,
                run.foreground.as_ref().is_some_and(|cycle| cycle.active()),
                run.actor.as_ref(),
            ))
        })
    }

    /// Schedules a bounded startup reconciliation; safe to call on every
    /// Running request. When it starts here (latch already set) this call
    /// returns after the job; while another caller's job is in flight this call
    /// waits for it; while the job waits for the latch this returns at once.
    pub fn schedule_startup_reconciliation(
        self: &Arc<Self>,
        env: Option<&str>,
        ceiling_ms: u64,
        options: Options,
    ) -> Scheduled {
        if disabled(env) {
            return Scheduled::DisabledByEnv;
        }
        // A provisional read cannot consume a process-wide reconciliation.
        // Otherwise the job's fail-closed precondition skips it once and every
        // request after verification sees AlreadyScheduled forever.
        if self.store.runtime_truth().map_or(true, |truth| truth["truthMode"] != "durable") {
            return Scheduled::VerificationUnavailable;
        }
        let mut state = self.startup.state.lock().unwrap_or_else(|p| p.into_inner());
        if state.scheduled {
            // Only a job ALREADY RUNNING is awaited: never the latch.
            while state.running {
                state = self.startup.changed.wait(state).unwrap_or_else(|p| p.into_inner());
            }
            return Scheduled::AlreadyScheduled;
        }
        state.scheduled = true;
        if state.interactive {
            state.running = true;
            drop(state);
            self.begin_startup_reconciliation("interactive", &options);
            return Scheduled::Scheduled;
        }
        drop(state);
        let runtime = Arc::clone(self);
        std::thread::spawn(move || {
            let deadline = Instant::now() + Duration::from_millis(ceiling_ms);
            let mut state = runtime.startup.state.lock().unwrap_or_else(|p| p.into_inner());
            while !state.interactive {
                let left = deadline.saturating_duration_since(Instant::now());
                if left.is_zero() {
                    break;
                }
                state = runtime.startup.changed.wait_timeout(state, left).unwrap_or_else(|p| p.into_inner()).0;
            }
            let started_by = if state.interactive { "interactive" } else { "ceiling" };
            state.running = true;
            drop(state);
            runtime.begin_startup_reconciliation(started_by, &options);
        });
        Scheduled::Scheduled
    }
    fn begin_startup_reconciliation(&self, started_by: &str, options: &Options) {
        let report = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            self.run_startup_reconciliation(started_by, options)
        }))
        .unwrap_or_else(|_| empty_report(started_by, 0.0, true));
        let mut state = self.startup.state.lock().unwrap_or_else(|p| p.into_inner());
        // A slice's bounds must not permanently strand its remaining runs.
        // Continue only on a later Running request, never in a background loop.
        state.scheduled = report["truncatedByBudget"] != true && report["truncatedByDeadline"] != true;
        state.running = false;
        self.startup.changed.notify_all();
    }

    /// `runCodevalancheStartupInterruptedRunReconciliation`: runs it now and
    /// records the report.
    pub fn run_startup_reconciliation(&self, started_by: &str, options: &Options) -> Value {
        let origin = Instant::now();
        let now: Elapsed = options
            .now
            .clone()
            .unwrap_or_else(|| Arc::new(move || origin.elapsed().as_secs_f64() * 1000.0));
        let started_at = now();
        let run_budget = options.run_budget.unwrap_or(RUN_BUDGET);
        let deadline_ms = options.deadline_ms.unwrap_or(DEADLINE_MS);
        let now_ms = options.now_ms.unwrap_or(self.clock.unix_ms() as i64);
        let recent_within_ms = options
            .recent_within_ms
            .unwrap_or(crate::http::runs::history::STALE_AFTER_MS);
        // The same precondition the reconcile itself refuses without.
        if self.store.runtime_truth().map_or(true, |truth| truth["truthMode"] != "durable") {
            return empty_report(started_by, (now() - started_at).max(0.0), true);
        }
        let mut candidates = 0;
        let mut recent = 0;
        let mut eligible = vec![];
        let listed = (|| -> crate::AgentResult<()> {
            // A run whose summary records its end is never a candidate; only
            // the others' histories are read.
            let ended = self.store.ended_run_ids()?;
            // 28 Nov 2026: each run's id and the one flag read below are taken from its state
            // as the store lends it; no projection is copied.
            let mut listed: Vec<(String, bool)> = Vec::new();
            self.store.for_each_listed_run_header(|state| {
                if let Some(id) = state["runId"].as_str() {
                    listed.push((id.to_owned(), state["cancelRequested"] == true));
                }
            })?;
            let open: std::collections::HashSet<String> =
                listed.iter().map(|(id, _)| id).filter(|id| !ended.contains(*id)).cloned().collect();
            // One walk for all of them, not one per run.
            self.store.hold_runs(&open)?;
            for (id, cancel_requested) in listed {
                if ended.contains(&id) {
                    continue;
                }
                let events = self.store.read_run_for_wire(&id)?;
                if events.is_empty() || terminal(&events) {
                    continue;
                }
                candidates += 1;
                // An unreadable timestamp is not evidence of anything.
                let Some(last) = events.last().and_then(|e| parse_ms(text(&e.value["ts"]))) else {
                    continue;
                };
                let is_recent = (now_ms - last).max(0) <= recent_within_ms;
                recent += usize::from(is_recent);
                // An explicit Stop remains unfinished until its dead worker's
                // tool reaches a durable end, however long the app was closed.
                if is_recent || cancel_requested {
                    eligible.push((id, last));
                }
            }
            Ok(())
        })();
        if listed.is_err() {
            return empty_report(started_by, (now() - started_at).max(0.0), true);
        }
        // NEWEST FIRST: the run that was writing when the process died is never
        // the one a budget or a deadline cuts.
        eligible.sort_by(|left, right| right.1.cmp(&left.1));
        let (mut probed, mut reconciled, mut failed) = (0, 0, 0);
        let (mut truncated_by_budget, mut truncated_by_deadline) = (false, false);
        let mut selected = vec![];
        for (id, _) in &eligible {
            if selected.len() >= run_budget {
                truncated_by_budget = true;
                break;
            }
            probed += 1;
            // Only an explicit false is evidence that the worker is gone.
            if self.run_worker_active(id) {
                continue;
            }
            selected.push(id.clone());
        }
        for id in &selected {
            if now() - started_at > deadline_ms {
                truncated_by_deadline = true;
                break;
            }
            match self.reconcile_unattended(id) {
                Ok(_) => reconciled += 1,
                Err(_) => failed += 1,
            }
        }
        let worker_leases = (options.sweep_worker_leases && !truncated_by_deadline)
            .then(|| self.sweep_dead_worker_leases_of_ended_runs(&|| now() - started_at > deadline_ms))
            .flatten();
        let mut report = json!({
            "startedBy":started_by,"durationMs":(now() - started_at).max(0.0),"candidates":candidates,
            "recent":recent,"probed":probed,"selected":selected.len(),"reconciled":reconciled,"failed":failed,
            "truncatedByBudget":truncated_by_budget,"truncatedByDeadline":truncated_by_deadline,"skipped":false,
        });
        if let Some(sweep) = worker_leases {
            report["workerLeases"] = sweep;
        }
        self.startup.state.lock().unwrap_or_else(|p| p.into_inner()).last = Some(report.clone());
        report
    }

    /// The run ids the journal records as ended; every other lease is kept. A
    /// journal this start cannot read sweeps nothing.
    fn sweep_dead_worker_leases_of_ended_runs(&self, should_stop: &dyn Fn() -> bool) -> Option<Value> {
        // The summaries say which runs ended (and nothing listed is left
        // out: a retired run's lease is swept as an ended run's was).
        let listed: std::collections::HashSet<String> = self.store.listed_run_ids().ok()?.into_iter().collect();
        let ended: std::collections::HashSet<String> =
            self.store.ended_run_ids().ok()?.into_iter().filter(|id| listed.contains(id)).collect();
        Some(sweep_dead_worker_leases(
            self.store.journal_root(),
            &|id| ended.contains(id),
            LEASE_SWEEP_BUDGET,
            should_stop,
            &self.clock.now(),
        ))
    }
}

fn empty_report(started_by: &str, duration_ms: f64, skipped: bool) -> Value {
    json!({"startedBy":started_by,"durationMs":duration_ms,"candidates":0,"recent":0,"probed":0,"selected":0,
        "reconciled":0,"failed":0,"truncatedByBudget":false,"truncatedByDeadline":false,"skipped":skipped})
}

/// `decodeURIComponent` then the lease module's run-id shape.
fn decode_lease_run_id(encoded: &str) -> Option<String> {
    let bytes = encoded.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let hex = encoded.get(i + 1..i + 3)?;
            out.push(u8::from_str_radix(hex, 16).ok().filter(|_| hex.bytes().all(|b| b.is_ascii_hexdigit()))?);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    let id = String::from_utf8(out).ok()?;
    (!id.is_empty() && id.len() <= 160 && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-'))
        .then_some(id)
}

/// `sweepCodevalancheDeadRunWorkerLeases`: removes the lease of an ENDED run
/// whose process is provably gone, re-read under the lease's own lock.
pub fn sweep_dead_worker_leases(
    root: &std::path::Path,
    is_run_ended: &dyn Fn(&str) -> bool,
    budget: usize,
    should_stop: &dyn Fn() -> bool,
    now: &str,
) -> Value {
    // No directory is no lease; an unreadable one is not evidence of anything.
    let mut names: Vec<String> = std::fs::read_dir(root.join("worker-leases"))
        .map(|dir| dir.filter_map(|e| e.ok()).filter_map(|e| e.file_name().into_string().ok()).collect())
        .unwrap_or_default();
    // libuv's scandir answers in byte order.
    names.sort();
    let ids: Vec<Option<String>> = names
        .iter()
        .filter_map(|name| name.strip_suffix(".worker.json"))
        .map(decode_lease_run_id)
        .collect();
    let leases = WorkerLeases::current(root);
    let (mut examined, mut removed, mut kept_not_ended, mut kept_not_dead, mut failed) = (0, 0, 0, 0, 0);
    let mut truncated = false;
    for id in &ids {
        let Some(id) = id else {
            kept_not_dead += 1;
            continue;
        };
        if !is_run_ended(id) {
            kept_not_ended += 1;
            continue;
        }
        if examined >= budget || should_stop() {
            truncated = true;
            break;
        }
        examined += 1;
        match leases.as_ref().map_err(Clone::clone).and_then(|l| l.remove_if_dead(id, now)) {
            Ok(true) => removed += 1,
            Ok(false) => kept_not_dead += 1,
            Err(_) => failed += 1,
        }
    }
    json!({"listed":ids.len(),"removed":removed,"keptRunNotEnded":kept_not_ended,
        "keptNotProvablyDead":kept_not_dead,"failed":failed,"truncated":truncated})
}

#[cfg(test)]
mod tests {
    #[test]
    fn session_activity_includes_silent_workers_but_not_an_idle_retained_cli() {
        use super::session_work;
        use crate::actors::controls::control_channel;
        assert!(session_work(true, false, None));
        assert!(session_work(false, true, None));
        assert!(!session_work(false, false, None));
        let (handle, inbox) = control_channel(1);
        inbox.set_retained(true);
        let busy = || session_work(false, false, Some(&handle));
        assert!(busy(), "unknown child count is not evidence of inactivity");
        inbox.set_turn_processes_left(Some(0));
        assert!(!busy());
        inbox.set_tasks_left(1);
        assert!(busy());
        inbox.set_tasks_left(0);
        inbox.set_turn_processes_left(Some(1));
        assert!(busy());
        inbox.set_turn_processes_left(Some(0));
        inbox.set_stop_open(true);
        assert!(busy());
        inbox.set_stop_open(false);
        assert!(!busy());
        inbox.set_cli_ended();
        assert!(busy(), "the CLI ended but the background job is retained");
    }

    #[test]
    fn lease_names_decode_like_decode_uri_component() {
        use super::decode_lease_run_id as d;
        assert_eq!(d("run_1"), Some("run_1".into()));
        assert_eq!(d("run%5F1"), Some("run_1".into()));
        assert_eq!(d("run%2F1"), None);
        assert_eq!(d("run%zz"), None);
        assert_eq!(d("run%"), None);
        assert_eq!(d(""), None);
        assert_eq!(d(&"a".repeat(161)), None);
    }
}
