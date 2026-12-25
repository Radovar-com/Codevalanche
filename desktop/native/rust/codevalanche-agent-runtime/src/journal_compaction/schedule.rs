//! WHEN the compaction runs (`codevalancheDesktopJournalCompactionSchedule.ts`),
//! for the journal this process owns: never at boot and never on a request;
//! first a few minutes after the journal opened, only over ~200 MB, then
//! hourly; a pass a live run interrupted is retried ten minutes on, at most
//! twelve times in a row. After the startup delay, growth of the signed live head can
//! also request the next check without waiting for the hourly timer.
use super::CompactionOptions;
use crate::store::RuntimeStore;
use serde_json::{json, Value};
use std::{
    path::Path,
    sync::{
        mpsc::{Receiver, RecvTimeoutError},
        Arc, Weak,
    },
    time::{Duration, Instant},
};

/// `CODEVALANCHE_DESKTOP_JOURNAL_COMPACTION_SCHEDULE`.
#[derive(Clone, Copy, Debug)]
pub struct Schedule {
    pub first_delay: Duration,
    pub retry_delay: Duration,
    pub recheck_delay: Duration,
    pub max_attempts: u32,
    pub threshold_bytes: u64,
    pub pressure_bytes: u64,
}
pub const SCHEDULE: Schedule = Schedule {
    first_delay: Duration::from_secs(5 * 60),
    retry_delay: Duration::from_secs(10 * 60),
    recheck_delay: Duration::from_secs(60 * 60),
    max_attempts: 12,
    threshold_bytes: 200 * 1024 * 1024,
    pressure_bytes: super::PRESSURE_BYTES,
};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Attempt {
    Done,
    Retry,
}

/// (warn, message, line): the attempt's one log line.
pub type CompactionLog = Arc<dyn Fn(bool, &str, Value) + Send + Sync>;

/// `runCodevalancheDesktopJournalCompactionAttempt`: one attempt, every
/// outcome (a wait included) logged once; never fails.
pub fn run_attempt(
    store: &RuntimeStore,
    schedule: &Schedule,
    options: CompactionOptions,
    last_attempt: bool,
    attempt: u32,
    startup_open: bool,
    log: &dyn Fn(bool, &str, Value),
) -> Attempt {
    let cost = match super::cost::Cost::begin(store.journal_root()) {
        Ok(cost) => cost,
        Err(error) => {
            log(true, "Journal size measurement failed.", json!({"outcome":"failed", "reason":error.to_string()}));
            return Attempt::Done;
        }
    };
    let done = cost.run(|| {
        run_measured(store, schedule, options, last_attempt, attempt, startup_open, cost.before_bytes, &|warn, message, mut line| {
            let receipt = cost.logged_receipt(&line);
            // Use one physical census for the total, overage and categories,
            // including any snapshot refresh. Never report a guessed size.
            let mut missing = false;
            if let Some(budget) = line["budgetBytes"].as_u64().filter(|_| line.get("totalAfterBytes").is_some()) {
                let after = receipt["inventory"]["afterBytes"].as_u64();
                missing = after.is_none();
                line["totalAfterBytes"] = json!(after);
                line["overBudgetBytes"] = json!(after.map(|n| n.saturating_sub(budget)));
            }
            line["cost"] = receipt;
            log(warn || missing, message, line);
        })
    });
    if let Err(error) = super::forget::after_pass(store) {
        log(true, "Deleted chats' journal cleanup failed; the next pass retries.", json!({"outcome":"failed", "reason":error.chars().take(200).collect::<String>()}));
    }
    done
}

fn run_measured(
    store: &RuntimeStore, schedule: &Schedule, options: CompactionOptions, last_attempt: bool,
    attempt: u32, startup_open: bool, size: u64, log: &dyn Fn(bool, &str, Value),
) -> Attempt {
    let Ok(meta) = codevalanche_fs_journal::io_scope::metadata(Path::new(store.journal_root()).join("events.jsonl")) else {
        return Attempt::Done;
    };
    if size < schedule.threshold_bytes && !store.journal_root().join(super::expiry::RECEIPT).exists()
        && !super::forget::force_hint(store.journal_root())
    {
        return Attempt::Done;
    }
    // The boot window is the budget the startup measurements are taken in.
    if startup_open {
        let message = if last_attempt {
            "Journal archive compaction deferred to the next scheduled check: the app is still starting.".to_owned()
        } else {
            format!(
                "Journal archive compaction waits: the app is still starting. It asks again in {} minutes.",
                (schedule.retry_delay.as_secs_f64() / 60.0).round()
            )
        };
        log(
            false,
            &message,
            json!({"outcome": "deferred", "reason": "startup_window", "beforeBytes": meta.len(), "totalBeforeBytes": size, "budgetBytes": schedule.threshold_bytes, "attempt": attempt, "maxAttempts": schedule.max_attempts, "final": last_attempt}),
        );
        return if last_attempt { Attempt::Done } else { Attempt::Retry };
    }
    let mut held_refresh = None;
    let result = match super::compact::compact_with_held_commit(store, options, size, super::compact::FinalInventory::ScheduledReceipt, || {
        held_refresh = Some(store.refresh_state_snapshot());
    }) {
        Ok(result) => result,
        Err(reason) if reason == "compaction_cost_source_changed" => {
            // The measured generation advanced before compaction could sign its plan.
            // Retry with a fresh measurement, as when the signed-head lock detects a change.
            log(false, "journal.compaction-source-changed", json!({
                "outcome": "aborted", "reason": reason, "beforeBytes": meta.len(),
                "totalBeforeBytes": size, "budgetBytes": schedule.threshold_bytes,
            }));
            return if last_attempt { Attempt::Done } else { Attempt::Retry };
        }
        Err(error) => {
            log(
                true,
                "Journal archive compaction check failed.",
                json!({"outcome": "failed", "reason": error.chars().take(200).collect::<String>()}),
            );
            return Attempt::Done;
        }
    };
    let full = result.to_json();
    let mut line = serde_json::Map::new();
    for key in [
        "outcome", "reason", "beforeBytes", "afterBytes", "backupDir", "backupRemoved", "removedBackups", "archivePath",
        "archiveBytes", "eligibleRuns", "archivedEvents", "maskedEvents", "requiredBytes", "freeBytes", "durationMs",
        "estimatedSavedBytes", "minimumSavedBytes", "caughtUpEvents", "heldRuns",
        "totalBeforeBytes", "totalAfterBytes", "budgetBytes", "overBudgetBytes",
    ] {
        line.insert(key.into(), full[key].clone());
    }
    let mut line = Value::Object(line);
    if result.outcome == "refused" {
        log(
            true,
            "Journal archive compaction refused: not enough free disk space for the backup and the new journal. Nothing was changed.",
            line,
        );
        return Attempt::Done;
    }
    let mut message = if result.reason == "archive_generation_recovered" {
        "Journal archive recovery finished.".to_owned()
    } else if result.reason == "archive_details_expired" {
        "Journal archive compaction done: redundant technical details expired.".to_owned()
    } else if result.outcome == "committed" {
        format!(
            "Journal archive compaction done: old raw output moved to the archive; {}",
            if result.backup_removed {
                "the backup taken first was removed once the new journal verified (#182)."
            } else {
                "the backup taken first is still in the backup folder (see backupRemoved)."
            }
        )
    } else {
        format!("Journal archive compaction {}: {}. Nothing was changed.", result.outcome, result.reason)
    };
    // A ledger-only change (expired details, a recovered generation) swaps no journal, so nothing
    // wrote the state snapshot again; the swap path writes its own.
    // Each log call builds a cost receipt and walks the journal directory.
    // Include the refresh in the same receipt, keeping the committed outcome.
    let mut warn = false;
    // An exhausted, unpublished candidate left the signed ledger unchanged.
    // It cannot authorize rewriting a snapshot on its control-only allowance.
    let changed = result.reason == "archive_details_expired"
        || (result.reason == "archive_generation_recovered" && !matches!(super::cost::unpublished_recovery(), Ok(Some(_))));
    if result.outcome == "committed" && changed {
        let mut refreshed = held_refresh.unwrap_or_else(|| store.refresh_state_snapshot());
        if !refreshed {
            // 1.1.85.2 archive probe (Defect 1): a ledger-only pass reads little, so its
            // I/O allowance refused a cache as large as the whole state (22 MB on the
            // owner's copy: `compaction_io_budget_exhausted`). A stale cache costs the
            // next start a full replay, so write it once more outside the job's I/O
            // scope, after the job, and say so in this receipt.
            refreshed = codevalanche_fs_journal::io_scope::Scope::run(None, || store.refresh_state_snapshot());
            line["snapshotRefreshedOutsideAllowance"] = json!(refreshed);
        }
        line["snapshotRefreshed"] = json!(refreshed);
        if !refreshed {
            warn = true;
            message.push_str(" The state snapshot could not be refreshed.");
        }
    }
    log(warn, &message, line);
    // Committed: the owner's index already follows the swapped journal.
    if result.outcome == "aborted" && !last_attempt {
        Attempt::Retry
    } else {
        Attempt::Done
    }
}

/// `scheduleCodevalancheDesktopJournalCompaction`: the timer, on its own
/// thread at low priority; it stops when the journal's owner is gone.
pub fn spawn(
    store: Weak<RuntimeStore>,
    schedule: Schedule,
    startup_open: Arc<dyn Fn() -> bool + Send + Sync>,
    log: CompactionLog,
) -> std::io::Result<std::thread::JoinHandle<()>> {
    let notifications = store.upgrade().ok_or_else(|| std::io::Error::from(std::io::ErrorKind::NotFound))?
        .compaction_notifications()?;
    let options = CompactionOptions {
        threshold_bytes: schedule.threshold_bytes,
        pressure_bytes: schedule.pressure_bytes,
        ..CompactionOptions::default()
    };
    std::thread::Builder::new().name("fn3-journal-compaction".into()).spawn(move || {
        lower_priority();
        let mut attempts = 0u32;
        let mut delay = schedule.first_delay;
        loop {
            if !wait_for_attempt(notifications.as_ref(), delay, schedule.retry_delay) { return; }
            let Some(store) = store.upgrade() else { return };
            store.arm_compaction_at(0);
            if let Some(receiver) = &notifications {
                let _ = receiver.try_recv();
            }
            let before = store.committed_live_bytes().unwrap_or(0);
            attempts += 1;
            let next = run_attempt(
                &store,
                &schedule,
                options.clone(),
                attempts >= schedule.max_attempts,
                attempts,
                startup_open(),
                &*log,
            );
            if next == Attempt::Done {
                attempts = 0;
                let after = store.committed_live_bytes().unwrap_or(0);
                let target = if before > options.pressure_bytes && after > options.pressure_bytes {
                    after.saturating_add(options.recheck_growth_bytes)
                } else {
                    options.pressure_bytes.saturating_add(1)
                };
                // Arming also checks the current head, including commits during the pass.
                store.arm_compaction_at(target);
            }
            delay = if next == Attempt::Retry { schedule.retry_delay } else { schedule.recheck_delay };
        }
    })
}

// Pressure can bring an hourly check forward, with the existing retry interval as a cooldown.
fn wait_for_attempt(notifications: Option<&Receiver<()>>, delay: Duration, cooldown: Duration) -> bool {
    let Some(receive) = notifications else {
        std::thread::sleep(delay);
        return true;
    };
    let waiting = Instant::now();
    match receive.recv_timeout(delay) {
        Ok(()) => {
            let remaining = cooldown.min(delay).saturating_sub(waiting.elapsed());
            !matches!(receive.recv_timeout(remaining), Err(RecvTimeoutError::Disconnected))
        }
        Err(RecvTimeoutError::Timeout) => true,
        Err(RecvTimeoutError::Disconnected) => false,
    }
}

/// `os.setPriority(PRIORITY_BELOW_NORMAL)` for this thread: it streams the
/// journal a few times and must never compete with the app. Best effort.
pub fn lower_priority() {
    #[cfg(windows)]
    {
        #[link(name = "kernel32")]
        unsafe extern "system" {
            fn GetCurrentThread() -> isize;
            fn SetThreadPriority(thread: isize, priority: i32) -> i32;
        }
        // SAFETY: the pseudo-handle of the calling thread; -1 is THREAD_PRIORITY_BELOW_NORMAL.
        let _ = unsafe { SetThreadPriority(GetCurrentThread(), -1) };
    }
    #[cfg(target_os = "linux")]
    {
        unsafe extern "C" {
            fn setpriority(which: i32, who: u32, prio: i32) -> i32;
        }
        // SAFETY: PRIO_PROCESS with who 0 names the calling thread on Linux; nice 10 is below normal.
        let _ = unsafe { setpriority(0, 0, 10) };
    }
}
