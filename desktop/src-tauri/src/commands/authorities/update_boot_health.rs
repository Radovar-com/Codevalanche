//! Automatic return to the previous version (W6 item 3, owner 16 Oct 2026):
//! "the previous version is kept; if the new one fails to start twice, the old
//! one is restored and the person is told."
//!
//! WHAT IS KEPT. A committed update leaves the previous payload under
//! `<install>\.cvprev` with the recovery executor beside it, and the journal
//! saying `committed` (installer-rollback.nsh, `CodevalancheDesktopAfterSuccess`).
//! The next installer run removes both before it arms, so exactly one previous
//! version is kept.
//!
//! WHAT A FAILED START IS. Each start of the new build, while that previous
//! version is there, is counted in `<userData>\update-boot-health.json` BEFORE
//! anything that can fail, and the count is cleared the moment the current
//! Studio document's usable surface was confirmed (`window_page_heartbeat`, window/page_watchdog.rs;
//! loading alone left a black window counted healthy, audit 3 Dec 2026). A start
//! that crashed, hung and was closed, or ended on the fatal document never
//! reaches that point. Once a start was healthy the version is proven and is
//! never watched again: a later crash is not the update's.
//!
//! WHAT HAPPENS AFTER TWO. The third launch finds two unhealthy starts in a
//! row and, before any window, lock or sidecar exists: records the failure
//! locally (`update-boot-failures.jsonl`, capped), appends
//! `boot-failure=<stage>:<error>`, `boot-failed` and `armed` (for builds
//! released before this code, see [`journal_lines`]) to the update journal and
//! starts the recovery executor (`.cvprev\setup.exe /S /ROLLBACK /R`) exactly as
//! an interrupted update does. `boot-failed` reopens the attempt the way
//! `armed` does, so the SAME journal-driven rollback restores the previous
//! version, relaunches it, and a crash during it is finished by the next start
//! (install_rollback_recovery.rs). The restored build reports
//! `lastInstall.reason = "boot-failed:<stage>:<error>"` and the Studio says
//! "Restored the previous version".
//!
//! Never touched: user data. Only the application payload moves.
//!
//! Remote off switch: feature `autoRollback` of the signed kill switch
//! (`<userData>\remote-kill-switch.json`, W6-K1); off = nothing is watched.
//! A second launch handed to the running instance is not a start.

use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::install_rollback_recovery::{
    self as recovery, Journal, JournalState, ASIDE_DIR, BOOT_FAILED_EVENT, BOOT_FAILURE_KEY, EXECUTOR_FILE,
    JOURNAL_FILE,
};

pub(crate) const HEALTH_FILE: &str = "update-boot-health.json";
pub(crate) const FAILURES_FILE: &str = "update-boot-failures.jsonl";
pub(crate) const KILL_SWITCH_FILE: &str = "remote-kill-switch.json";
/// The id in `lib/desktop/codevalancheRemoteFeatureRegistry.ts` (W6-K1).
pub(crate) const KILL_SWITCH_FEATURE: &str = "autoRollback";
/// "If the new version fails to start twice in a row."
pub(crate) const FAILED_STARTS_BEFORE_ROLLBACK: u32 = 2;
/// How many times a rollback that could not be started is tried again.
pub(crate) const RECOVERY_ATTEMPTS_MAX: u32 = 2;
/// How many times the healthy marker is written before the start stays watched.
const HEALTHY_WRITE_ATTEMPTS: u32 = 3;
/// The local failure record keeps the newest entries within both bounds.
pub(crate) const FAILURE_RECORDS_MAX: usize = 20;
pub(crate) const FAILURE_RECORDS_MAX_BYTES: usize = 32 * 1024;
const SMALL_FILE_MAX_BYTES: u64 = 64 * 1024;
const HEALTH_SCHEMA: &str = "codevalanche.update-boot-health@1";
const FAILURE_SCHEMA: &str = "codevalanche.update-boot-failure@1";
const FIELD_MAX_CHARS: usize = 80;
/// What a start that never said why is recorded as.
pub(crate) const NO_HEALTHY_START: &str = "no_healthy_start";

/// `<userData>\update-boot-health.json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BootHealth {
    pub schema: String,
    /// The running build (`resolve_packaged_current_version`).
    pub version: String,
    /// The install attempt (the journal's installer mutex): a reinstall is a new count.
    pub attempt: String,
    pub restored_version: String,
    /// Starts of this build that began and did not reach a healthy Studio yet,
    /// the current one included.
    pub unhealthy_starts: u32,
    /// The last boot stage the current start reached.
    pub stage: String,
    /// The fatal code, when the start ended on the fatal document.
    pub error: String,
    pub healthy: bool,
    /// Rollbacks of this attempt that could not be started (audit 3 Dec 2026,
    /// Z8). Not "healthy": the build was never proven. Below
    /// [`RECOVERY_ATTEMPTS_MAX`] the count of failed starts begins again, so a
    /// later pair of failed starts tries once more; at the bound nothing more
    /// is tried until a new install attempt (a new count).
    #[serde(default)]
    pub recovery_unavailable: u32,
}

/// One line of `<userData>\update-boot-failures.jsonl`: version, stage, error, time.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BootFailure {
    pub schema: &'static str,
    pub version: String,
    pub restored_version: String,
    pub stage: String,
    pub error: String,
    pub failed_starts: u32,
    pub recorded_at_ms: u64,
}

impl BootFailure {
    /// `<stage>:<error>`: the journal detail and the `lastInstall` reason tail.
    pub(crate) fn journal_detail(&self) -> String {
        format!("{}:{}", self.stage, self.error)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum BootHealthDecision {
    /// Nothing to watch: no fresh update with its previous version kept, the
    /// remote switch is off, or this build already started well once.
    Idle,
    /// Count this start: the marker to write before anything else.
    Watch(BootHealth),
    /// Two starts in a row never reached a healthy Studio: restore.
    RollBack(BootFailure),
    /// The rollback could not be started [`RECOVERY_ATTEMPTS_MAX`] times for
    /// this attempt: nothing is counted or tried until a new install attempt.
    /// Never read as healthy.
    RecoveryUnavailable { attempts: u32 },
}

/// Letters, digits and `._-` only, bounded: these fields travel in a journal
/// that NSIS reads with `FileRead` (ANSI) and in a `lastInstall` reason.
pub(crate) fn clean_field(value: &str) -> String {
    value
        .chars()
        .map(|character| if character.is_ascii_alphanumeric() || matches!(character, '.' | '_' | '-') { character } else { '_' })
        .take(FIELD_MAX_CHARS)
        .collect()
}

pub(crate) fn decide(
    journal: &Journal,
    current_version: &str,
    executor_present: bool,
    remotely_disabled: bool,
    previous: Option<&BootHealth>,
    now_ms: u64,
) -> BootHealthDecision {
    if remotely_disabled
        || journal.state != JournalState::Committed
        || !recovery::same_release(current_version, &journal.to)
        || journal.from.is_empty()
        || recovery::same_release(current_version, &journal.from)
    {
        return BootHealthDecision::Idle;
    }
    // The marker names this build by its artifact version or by the release the
    // installer journaled ("0.2.9500-dev-c6c2..." or "0.2.9500"), and this attempt.
    let previous = previous.filter(|marker| {
        marker.schema == HEALTH_SCHEMA
            && (marker.version == current_version || recovery::same_release(current_version, &marker.version))
            && marker.attempt == journal.mutex
    });
    // A start that ended on the Welcome, waiting for the person's choice, was not a
    // failed start (Astra's review, 3 Dec 2026): it gives back the count it took.
    let counted = |marker: &BootHealth| {
        if marker.stage == AWAITING_CHOICE {
            marker.unhealthy_starts.saturating_sub(1)
        } else {
            marker.unhealthy_starts
        }
    };
    match previous {
        Some(marker) if marker.healthy => BootHealthDecision::Idle,
        Some(marker) if marker.recovery_unavailable >= RECOVERY_ATTEMPTS_MAX => {
            BootHealthDecision::RecoveryUnavailable { attempts: marker.recovery_unavailable }
        }
        Some(marker) if !executor_present && counted(marker) >= FAILED_STARTS_BEFORE_ROLLBACK => {
            BootHealthDecision::RecoveryUnavailable { attempts: marker.recovery_unavailable }
        }
        _ if !executor_present => BootHealthDecision::Idle,
        Some(marker) if counted(marker) >= FAILED_STARTS_BEFORE_ROLLBACK => {
            BootHealthDecision::RollBack(BootFailure {
                schema: FAILURE_SCHEMA,
                version: clean_field(current_version),
                restored_version: clean_field(&journal.from),
                stage: clean_field(if marker.stage.is_empty() { "starting" } else { &marker.stage }),
                error: clean_field(if marker.error.is_empty() { NO_HEALTHY_START } else { &marker.error }),
                failed_starts: counted(marker),
                recorded_at_ms: now_ms,
            })
        }
        previous => BootHealthDecision::Watch(BootHealth {
            schema: HEALTH_SCHEMA.to_owned(),
            version: current_version.to_owned(),
            attempt: journal.mutex.clone(),
            restored_version: journal.from.clone(),
            unhealthy_starts: previous.map_or(0, counted).saturating_add(1),
            stage: "starting".to_owned(),
            error: String::new(),
            healthy: false,
            recovery_unavailable: previous.map_or(0, |marker| marker.recovery_unavailable),
        }),
    }
}

/// `features.autoRollback.disabled == true` in the kill switch's persisted
/// state. Anything else (missing, unreadable, another shape) keeps the
/// feature on: a damaged local file must not take a safety net away.
pub(crate) fn remotely_disabled(state_text: &str) -> bool {
    serde_json::from_str::<Value>(state_text)
        .ok()
        .and_then(|state| state.get("features")?.get(KILL_SWITCH_FEATURE)?.get("disabled")?.as_bool())
        .unwrap_or(false)
}

/// The capped failure record with `line` appended: the newest
/// [`FAILURE_RECORDS_MAX`] lines, and never more than
/// [`FAILURE_RECORDS_MAX_BYTES`] (the oldest go first).
pub(crate) fn append_capped(existing: &str, line: &str) -> String {
    let mut lines: Vec<&str> = existing.lines().map(str::trim).filter(|candidate| !candidate.is_empty()).collect();
    lines.push(line.trim());
    let keep_from = lines.len().saturating_sub(FAILURE_RECORDS_MAX);
    let mut lines = lines.split_off(keep_from);
    while lines.len() > 1 && lines.iter().map(|kept| kept.len() + 1).sum::<usize>() > FAILURE_RECORDS_MAX_BYTES {
        lines.remove(0);
    }
    let mut text = lines.join("\n");
    text.push('\n');
    text
}

/// The journal lines, details before their event (the journal's rule).
///
/// `boot-failed` says why; the `armed` after it is for the build the rollback
/// restores. A build released before this code (0.2.9426) ignores
/// `boot-failed` and would read the attempt as still `committed`: if the
/// executor died after putting that build's executable back but before
/// `rolled-back`, that build would start as if nothing happened. With `armed`
/// it sees the attempt as unfinished and its existing boot check starts the
/// same executor (install_rollback_recovery.rs). The installer reads an
/// `armed` that follows `boot-failed` without forgetting what the committed
/// attempt moved (installer-rollback.nsh, `CodevalancheDesktopReadJournal`).
pub(crate) fn journal_lines(failure: &BootFailure) -> String {
    format!("{BOOT_FAILURE_KEY}={}\r\n{BOOT_FAILED_EVENT}\r\narmed\r\n", failure.journal_detail())
}

fn read_small(path: &Path) -> Option<String> {
    let metadata = std::fs::metadata(path).ok()?;
    if !metadata.is_file() || metadata.len() > SMALL_FILE_MAX_BYTES {
        return None;
    }
    std::fs::read_to_string(path).ok()
}

fn write_replace(path: &Path, text: &str) -> std::io::Result<()> {
    // Synced before the rename (update risk 9, audit 8 Nov 2026): an empty
    // marker after a power cut would forget the failed starts it counted.
    codevalanche_fs_journal::atomic::replace_file(path, text.as_bytes()).map_err(std::io::Error::other)
}

fn write_marker(path: &Path, marker: &BootHealth) -> std::io::Result<()> {
    let text = serde_json::to_string(marker).map_err(std::io::Error::other)?;
    write_replace(path, &text)
}

fn append_journal(path: &Path, text: &str) -> std::io::Result<()> {
    let mut file = codevalanche_fs_journal::atomic::open_append_existing(path)?;
    file.write_all(text.as_bytes())?;
    file.sync_all()
}

pub(crate) fn record_failure(user_data_path: &Path, failure: &BootFailure) -> std::io::Result<()> {
    let path = user_data_path.join(FAILURES_FILE);
    let line = serde_json::to_string(failure).map_err(std::io::Error::other)?;
    let existing = read_small(&path).unwrap_or_default();
    write_replace(&path, &append_capped(&existing, &line))
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| u64::try_from(elapsed.as_millis()).unwrap_or(u64::MAX))
        .unwrap_or_default()
}

struct Watching {
    path: PathBuf,
    marker: BootHealth,
}

/// The start being watched, if any. `None` (the normal case) makes every hook
/// below a lock and a return: no file is touched outside a fresh update.
static WATCHING: Mutex<Option<Watching>> = Mutex::new(None);

/// Applies `update` to the watched start and writes it. Returns whether the
/// marker is on disk. A healthy marker ends the watch ONLY once it is written
/// (audit 3 Dec 2026, Z8): a refused write keeps the start watched in memory,
/// so a later confirmation (the next document's mount) can try again, and the
/// disk still says "not proven" rather than a lie in either direction.
fn with_watching(update: impl FnOnce(&mut BootHealth) -> bool) -> bool {
    let Ok(mut guard) = WATCHING.lock() else {
        return false;
    };
    let Some(watching) = guard.as_mut() else {
        return false;
    };
    let before = watching.marker.clone();
    if !update(&mut watching.marker) {
        return false;
    }
    let attempts = if watching.marker.healthy { HEALTHY_WRITE_ATTEMPTS } else { 1 };
    let written = (0..attempts).any(|attempt| {
        if attempt > 0 {
            std::thread::sleep(std::time::Duration::from_millis(100));
        }
        write_marker(&watching.path, &watching.marker).is_ok()
    });
    if watching.marker.healthy {
        if written {
            *guard = None;
        } else {
            watching.marker = before;
        }
    }
    written
}

/// A boot stage this start reached (kept for the failure record).
pub fn record_boot_stage(stage: &str) {
    with_watching(|marker| {
        marker.stage = clean_field(stage);
        true
    });
}

/// The start is ending on the fatal document: its code is the error.
pub fn record_boot_fatal(code: &str) {
    with_watching(|marker| {
        marker.stage = "fatal".to_owned();
        marker.error = clean_field(code);
        true
    });
}

/// The current Studio document loaded and proved its usable surface through the
/// authorized local bridge (page_watchdog.rs): this build starts. It is not
/// watched again, and the previous version stays kept until the next update.
pub fn mark_boot_healthy() -> HealthMark {
    let mut proven = None;
    let written = with_watching(|marker| {
        marker.healthy = true;
        marker.unhealthy_starts = 0;
        marker.stage = "healthy".to_owned();
        marker.error.clear();
        proven = Some(marker.version.clone());
        true
    });
    let Some(version) = proven else {
        return HealthMark::NotWatched;
    };
    // A refused write is asked for again by the page (page_watchdog.rs): it is
    // named once, not at every attempt.
    if written || !UNWRITTEN_NAMED.swap(true, std::sync::atomic::Ordering::SeqCst) {
        crate::logging::boot_event(
            "update.boot_health",
            if written { "healthy" } else { "healthy_unwritten" },
            Some(serde_json::json!({ "version": version })),
        );
    }
    if written { HealthMark::Written } else { HealthMark::Unwritten }
}

/// What [`mark_boot_healthy`] did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HealthMark {
    /// The healthy marker is on disk; the start is not watched any more.
    Written,
    /// The disk refused it (three tries); the start stays watched and unproven.
    Unwritten,
    /// No update start is being watched.
    NotWatched,
}

/// The Welcome is on screen, waiting for the person's choice. A start that ends
/// here is not counted as a failed start (the next document after the choice
/// records its own stage).
pub fn record_boot_awaiting_choice() -> HealthMark {
    let mut watched = false;
    let written = with_watching(|marker| {
        watched = true;
        marker.stage = AWAITING_CHOICE.to_owned();
        true
    });
    if written { HealthMark::Written } else if watched { HealthMark::Unwritten } else { HealthMark::NotWatched }
}

/// The stage of a start that ended on the Welcome, before any choice.
pub(crate) const AWAITING_CHOICE: &str = "awaiting-choice";

static UNWRITTEN_NAMED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// Called in `run()` right after the interrupted-update check, before the
/// window, the lock or the sidecar.
pub fn watch_boot_health_after_update(user_data_path: &Path) {
    if recovery::another_instance_takes_this_launch() {
        return;
    }
    let resources = crate::bootstrap::packaged_resources_dir();
    if resources.is_none() {
        return;
    }
    let Some(executable) = std::env::current_exe().ok() else {
        return;
    };
    let Some(install_dir) = executable.parent() else {
        return;
    };
    let journal_path = install_dir.join(JOURNAL_FILE);
    let Some(text) = recovery::read_journal(&journal_path) else {
        return;
    };
    let journal = recovery::parse_journal(&text);
    let current_version = super::resolve_packaged_current_version(resources.as_deref());
    let marker_path = user_data_path.join(HEALTH_FILE);
    let previous = read_small(&marker_path).and_then(|text| serde_json::from_str::<BootHealth>(&text).ok());
    let disabled = read_small(&user_data_path.join(KILL_SWITCH_FILE)).is_some_and(|text| remotely_disabled(&text));
    let executor_present = install_dir.join(ASIDE_DIR).join(EXECUTOR_FILE).is_file();
    match decide(&journal, &current_version, executor_present, disabled, previous.as_ref(), now_ms()) {
        BootHealthDecision::Idle => {
            if disabled && journal.state == JournalState::Committed {
                crate::logging::info("update.boot_health: off by the remote switch", None);
            }
        }
        BootHealthDecision::Watch(marker) => {
            let written = write_marker(&marker_path, &marker);
            crate::logging::boot_event(
                "update.boot_health",
                if written.is_ok() { "watching" } else { "unwritable" },
                Some(serde_json::json!({ "version": marker.version, "unhealthyStarts": marker.unhealthy_starts })),
            );
            if let Ok(mut guard) = WATCHING.lock() {
                *guard = Some(Watching { path: marker_path, marker });
            }
        }
        BootHealthDecision::RecoveryUnavailable { attempts } => {
            recovery::note_manual_recovery(&journal, if executor_present { "rollback-unavailable" } else { "executor-missing" });
            crate::logging::boot_event(
                "update.boot_health",
                "recovery_unavailable",
                Some(serde_json::json!({ "version": current_version, "attempts": attempts })),
            );
        }
        BootHealthDecision::RollBack(failure) => {
            roll_back(user_data_path, install_dir, &journal_path, &journal, &marker_path, previous, &failure);
        }
    }
}

/// The marker after a rollback that could not be started: still NOT healthy,
/// one more unavailable recovery, and the failed starts counted from zero, so
/// a later pair tries again until [`RECOVERY_ATTEMPTS_MAX`].
pub(crate) fn recovery_unavailable_marker(mut marker: BootHealth, reason: &str) -> BootHealth {
    marker.healthy = false;
    marker.unhealthy_starts = 0;
    marker.recovery_unavailable = marker.recovery_unavailable.saturating_add(1);
    marker.stage = clean_field(reason);
    marker
}

/// The rollback could not be started: this start goes on (a start is better
/// than none), recorded as "recovery unavailable", never as healthy.
fn give_up(marker_path: &Path, previous: Option<BootHealth>, reason: &str) {
    if let Some(marker) = previous {
        let marker = recovery_unavailable_marker(marker, reason);
        if let Err(error) = write_marker(marker_path, &marker) {
            crate::logging::boot_event(
                "update.boot_health",
                "recovery_unavailable_unwritten",
                Some(serde_json::json!({ "error": error.to_string() })),
            );
        }
    }
}

fn launch_boot_recovery(
    install_dir: &Path,
    journal_path: &Path,
    journal: &Journal,
    failure: &BootFailure,
    start: impl FnOnce() -> std::io::Result<()>,
) -> Result<(), &'static str> {
    if !recovery::claim_recovery_launch(install_dir, &recovery::recovery_attempt_id(journal)) {
        return Err("recovery-budget");
    }
    append_journal(journal_path, &journal_lines(failure)).map_err(|_| "rollback-unavailable")?;
    if start().is_err() {
        let _ = append_journal(journal_path, "committed\r\n");
        return Err("rollback-failed");
    }
    Ok(())
}

fn roll_back(
    user_data_path: &Path,
    install_dir: &Path,
    journal_path: &Path,
    journal: &Journal,
    marker_path: &Path,
    previous: Option<BootHealth>,
    failure: &BootFailure,
) {
    let recorded = record_failure(user_data_path, failure);
    let detail = serde_json::json!({
        "version": failure.version,
        "restoredVersion": failure.restored_version,
        "stage": failure.stage,
        "error": failure.error,
        "failedStarts": failure.failed_starts,
        "recorded": recorded.is_ok(),
    });
    let env_names = std::env::vars_os().filter_map(|(name, _)| name.into_string().ok());
    let launch = recovery::recovery_launch(install_dir, &std::env::temp_dir(), env_names);
    let mut started = None;
    let start = || recovery::spawn_recovery(&launch).map(|executor| started = Some(executor));
    match launch_boot_recovery(install_dir, journal_path, journal, failure, start) {
        Ok(()) => {
            crate::logging::boot_event("update.boot_health", "rollback_started", Some(detail));
            if let Some(executor) = started.as_mut() {
                recovery::log_and_watch_recovery("update.boot_health", executor);
            }
            crate::logging::shutdown_file_logging();
            std::process::exit(0);
        }
        Err(reason) => {
            recovery::note_manual_recovery(journal, reason);
            crate::logging::boot_event("update.boot_health", "rollback_failed", Some(serde_json::json!({ "failure": detail, "reason": reason })));
            give_up(marker_path, previous, reason);
        }
    }
}

#[cfg(test)]
#[path = "update_boot_health_tests.rs"]
mod tests;
