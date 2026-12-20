//! Update rollback, boot side (owner decision 11 Oct 2026: a failed or
//! interrupted update restores the previous version automatically).
//!
//! The installer (`desktop/src-tauri/installer-rollback.nsh`) moves the
//! previous payload aside into `<install>\.cvprev`, journals every step in
//! `<install>\.codevalanche-update.journal`, and rolls back on any failure. A
//! crash (power loss, kill) can still stop it half way. The rollback restores
//! the executable LAST, so an executable found in the install directory while
//! the journal is not terminal is this NEW build: its first act at boot is
//! to finish that rollback - by starting the recovery executor the installer
//! left beside the old payload (`.cvprev\setup.exe /S /ROLLBACK /R`) and
//! exiting before any window, lock or sidecar exists. The executor restores the
//! previous version and relaunches it.
//!
//! "Installer alive" is the OS's answer, never a file's: the installer holds a
//! named mutex (recorded in the journal) from the arm point to the commit, and a
//! recovery holds the matching `Local\Codevalanche.Recovery.<suffix>`; the OS
//! frees both when the process exits or crashes.
//!
//! The terminal journal also carries what the rollback notice needs
//! ([`LastInstall`]); this module logs it at boot and answers `lastInstall` in
//! `updates.getState` ([`last_install_state`]), which the Studio's sidebar
//! shows once per attempt. New builds ship the capability sentinel
//! `resources\build-info\capabilities\update-rollback-notice`; the installer
//! shows its own MessageBox only for a restored build without it.

use std::path::{Path, PathBuf};

use serde_json::Value;

pub(crate) const JOURNAL_FILE: &str = ".codevalanche-update.journal";
pub(crate) const ASIDE_DIR: &str = ".cvprev";
pub(crate) const EXECUTOR_FILE: &str = "setup.exe";
/// The journal is a few hundred bytes; anything larger is not ours to trust.
const JOURNAL_MAX_BYTES: u64 = 64 * 1024;
const INSTALLER_MUTEX_PREFIX: &str = "Local\\Codevalanche.Installer.";
const RECOVERY_MUTEX_PREFIX: &str = "Local\\Codevalanche.Recovery.";

/// Where the last update attempt stands, from its journal.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub(crate) enum JournalState {
    /// No "armed" line: nothing was moved.
    #[default]
    NotArmed,
    /// Armed and neither committed nor rolled back: running, or crashed.
    Armed,
    Committed,
    RolledBack,
    /// A rollback stopped before the previous version was whole again.
    Incomplete,
}

/// The journal, read the way the installer reads it: `key=value` details come
/// BEFORE the bare event they belong to; the last value of a key wins.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub(crate) struct Journal {
    pub state: JournalState,
    pub from: String,
    pub to: String,
    pub mutex: String,
    pub reason: String,
    pub provider: String,
    pub residue: String,
    pub last: String,
    /// How many rollbacks already stopped short ("rb-incomplete" lines).
    pub incomplete_attempts: u32,
    /// W6 item 3: `<stage>:<error>` of a committed update whose new build
    /// failed to start twice (`update_boot_health.rs`), from `boot-failure=`.
    pub boot_failure: String,
}

/// W6 item 3: the event the new build appends after a committed update when it
/// failed to start twice in a row. It reopens the attempt exactly like an
/// interrupted one ("armed"), so the same journal-driven rollback restores the
/// previous version kept under `.cvprev` (installer-rollback.nsh reads it the
/// same way).
pub(crate) const BOOT_FAILED_EVENT: &str = "boot-failed";
pub(crate) const BOOT_FAILURE_KEY: &str = "boot-failure";

pub(crate) fn parse_journal(text: &str) -> Journal {
    let mut journal = Journal::default();
    for line in text.lines() {
        let line = line.trim_end_matches(['\r', '\n']);
        if line.is_empty() {
            continue;
        }
        journal.last = line.to_owned();
        match line {
            "armed" | BOOT_FAILED_EVENT => journal.state = JournalState::Armed,
            "committed" => journal.state = JournalState::Committed,
            "rolled-back" => journal.state = JournalState::RolledBack,
            "rb-incomplete" => {
                journal.state = JournalState::Incomplete;
                journal.incomplete_attempts += 1;
            }
            _ => {
                let Some((key, value)) = line.split_once('=') else {
                    continue;
                };
                let slot = match key {
                    "from" => &mut journal.from,
                    "to" => &mut journal.to,
                    "mutex" => &mut journal.mutex,
                    "reason" => &mut journal.reason,
                    "provider" => &mut journal.provider,
                    "residue" => &mut journal.residue,
                    BOOT_FAILURE_KEY => &mut journal.boot_failure,
                    _ => continue,
                };
                *slot = value.to_owned();
            }
        }
    }
    journal
}

/// A rollback that stopped short this many times is not retried at launch: a
/// recovery that can never finish must not keep the app from opening at all.
pub(crate) const MAX_INCOMPLETE_ROLLBACKS: u32 = 3;

pub(crate) fn recovery_exhausted(journal: &Journal) -> bool {
    journal.state == JournalState::Incomplete && journal.incomplete_attempts >= MAX_INCOMPLETE_ROLLBACKS
}

/// Update risk 1 (audit 8 Nov 2026): a recovery executor that dies before it
/// writes ANY line (killed, blocked by an antivirus, crashing on start) leaves
/// the journal at `armed`. Every later launch then started the same executor
/// again and exited without a window: the app never opened, forever. Each
/// launch that starts a recovery now counts itself here, per attempt, and
/// after this many the launch starts the app instead ("a start is better than
/// none", as for [`MAX_INCOMPLETE_ROLLBACKS`]).
pub(crate) const MAX_RECOVERY_LAUNCHES: u32 = 3;
/// Beside the journal: `<attempt>\n<launches>\n`. Not read by the installer.
pub(crate) const RECOVERY_LAUNCHES_FILE: &str = ".codevalanche-update.recovery-launches";
const RECOVERY_LAUNCHES_MAX_BYTES: u64 = 4 * 1024;

/// The attempt a recovery belongs to: the installer's mutex (unique per run),
/// else the versions, so a new update attempt starts a new count.
pub(crate) fn recovery_attempt_id(journal: &Journal) -> String {
    if journal.mutex.is_empty() {
        format!("{}>{}", journal.from, journal.to)
    } else {
        journal.mutex.clone()
    }
}

/// How many recoveries this attempt already started, from the ledger text.
pub(crate) fn recovery_launches(ledger: Option<&str>, attempt: &str) -> u32 {
    let Some(text) = ledger else { return 0 };
    let mut lines = text.lines();
    match (lines.next(), lines.next()) {
        (Some(recorded), count) if recorded == attempt => count.and_then(|value| value.trim().parse().ok()).unwrap_or(MAX_RECOVERY_LAUNCHES),
        // Another attempt's ledger, or an empty one: this attempt starts at 0.
        // A damaged ledger of THIS attempt counts as exhausted (above): a loop
        // is the failure this file exists to stop.
        _ => 0,
    }
}

pub(crate) fn recovery_ledger_text(attempt: &str, launches: u32) -> String {
    format!("{attempt}\n{launches}\n")
}

/// Claims one recovery launch for `attempt`: `true` (and the count is on disk)
/// when fewer than [`MAX_RECOVERY_LAUNCHES`] were started before. A ledger
/// that cannot be written refuses the claim (audit 4 Dec 2026): an uncounted
/// recovery is the endless "exit before any window" loop this ledger exists
/// to stop, so the app starts normally instead and the update can still be
/// repaired by running the installer again.
pub(crate) fn claim_recovery_launch(install_dir: &Path, attempt: &str) -> bool {
    let path = install_dir.join(RECOVERY_LAUNCHES_FILE);
    // The first two Studio processes can arrive before either owns its main window.
    let Ok(lock) = codevalanche_fs_journal::atomic::open_lock_file(&install_dir.join(".codevalanche-update.recovery-lock"))
    else { return false };
    if lock.try_lock().is_err() { return false; }
    let existing = match std::fs::metadata(&path) {
        Ok(meta) if meta.is_file() && meta.len() <= RECOVERY_LAUNCHES_MAX_BYTES => {
            let Ok(text) = std::fs::read_to_string(&path) else { return false };
            Some(text)
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
        _ => return false,
    };
    let launches = recovery_launches(existing.as_deref(), attempt);
    if launches >= MAX_RECOVERY_LAUNCHES {
        return false;
    }
    write_synced(&path, &recovery_ledger_text(attempt, launches + 1)).is_ok()
}

fn write_synced(path: &Path, text: &str) -> std::io::Result<()> {
    codevalanche_fs_journal::atomic::replace_file(path, text.as_bytes()).map_err(std::io::Error::other)
}

/// What a launch of this executable does before anything else.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum BootDecision {
    /// No unfinished update: start normally.
    Continue,
    /// The installer (or a recovery) is still working on this install: exit
    /// without a window; it relaunches the app itself when it is done.
    Defer,
    /// The update was interrupted and nobody is finishing it: start the
    /// recovery executor and exit.
    Recover,
}

pub(crate) fn boot_decision(state: JournalState, installer_alive: bool, executor_present: bool) -> BootDecision {
    match state {
        JournalState::NotArmed | JournalState::Committed | JournalState::RolledBack => BootDecision::Continue,
        JournalState::Armed | JournalState::Incomplete if installer_alive => BootDecision::Defer,
        JournalState::Armed | JournalState::Incomplete if executor_present => BootDecision::Recover,
        // Nothing can finish the rollback from here; a start is better than none.
        JournalState::Armed | JournalState::Incomplete => BootDecision::Continue,
    }
}

/// `Local\Codevalanche.Recovery.<suffix>` for the journaled installer mutex.
pub(crate) fn recovery_mutex_name(installer_mutex: &str) -> Option<String> {
    let suffix = installer_mutex.strip_prefix(INSTALLER_MUTEX_PREFIX)?;
    if suffix.is_empty() {
        return None;
    }
    Some(format!("{RECOVERY_MUTEX_PREFIX}{suffix}"))
}

/// The record behind the rollback notice: "The update to {targetVersion} did
/// not install. Codevalanche was restored to {restoredVersion}."
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LastInstall {
    /// `rolled_back` or `incomplete`.
    pub outcome: &'static str,
    pub target_version: String,
    pub restored_version: String,
    pub reason: String,
}

pub(crate) fn last_install(journal: &Journal) -> Option<LastInstall> {
    let outcome = match journal.state {
        JournalState::RolledBack => "rolled_back",
        JournalState::Incomplete => "incomplete",
        _ => return None,
    };
    // W6 item 3: a rollback the new build asked for after two failed starts is
    // named as such ("boot-failed:<stage>:<error>"), whatever the installer's
    // own reason line says ("interrupted:boot-failed"); the Studio reads the
    // prefix to say "Restored the previous version".
    let reason = if journal.boot_failure.is_empty() {
        journal.reason.clone()
    } else {
        format!("{BOOT_FAILED_REASON_PREFIX}{}", journal.boot_failure)
    };
    Some(LastInstall {
        outcome,
        target_version: journal.to.clone(),
        restored_version: journal.from.clone(),
        reason,
    })
}

/// The `lastInstall.reason` prefix of a rollback after failed starts
/// (`codevalancheDesktopUpdateRollbackNotice.ts` matches the same text).
pub(crate) const BOOT_FAILED_REASON_PREFIX: &str = "boot-failed:";

/// The running build against a version the installer recorded: the journal
/// holds `${VERSION}` and the uninstall entry's DisplayVersion ("0.2.9245"),
/// while the app knows itself by its artifact version ("0.2.9245-dev-c6c2...").
/// Numbered test builds must agree on the fourth component too.
pub(crate) fn same_release(current: &str, recorded: &str) -> bool {
    match (numbered_build(current), numbered_build(recorded)) {
        (Some(current), Some(recorded)) => current == recorded,
        (None, None) => {
            !recorded.is_empty()
                && (current == recorded
                    || current
                        .strip_prefix(recorded)
                        .is_some_and(|rest| rest.starts_with(['-', '+'])))
        }
        _ => false,
    }
}

fn numbered_build(version: &str) -> Option<(&str, u16)> {
    let (core, build) = if let Some((base, build)) = version.split_once('+') {
        (base.split_once('-').map_or(base, |(core, _)| core), build)
    } else {
        version.rsplit_once('.')?
    };
    let mut parts = core.split('.');
    if parts.clone().count() != 3
        || parts.any(|part| {
            (part.len() > 1 && part.starts_with('0'))
                || !part.bytes().all(|byte| byte.is_ascii_digit())
                || part.parse::<u16>().is_err()
        })
        || build.starts_with('0')
        || !build.bytes().all(|byte| byte.is_ascii_digit())
    {
        return None;
    }
    Some((core, build.parse().ok()?))
}

/// The newest `install_outcome` in the update audit (written at boot by
/// `update_handoff::reconcile_install_outcome`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct AuditedOutcome {
    pub sequence: u64,
    pub to_version: String,
    pub reason: String,
}

/// `MAX_ERROR_LENGTH` in codevalancheDesktopHostUpdateSchemas.ts.
const REPORTED_REASON_MAX_UTF16: usize = 256;
const ATTEMPT_ID_MAX_CHARS: usize = 120;

/// The host contract's version alphabet (`VERSION_PATTERN`).
fn reported_version(value: &str) -> bool {
    value.len() <= 64
        && value.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric)
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'+' | b'_' | b'-'))
}

fn reported(outcome: &str, target: &str, restored: &str, reason: &str, attempt_id: String) -> Option<Value> {
    if !reported_version(target) || !(restored.is_empty() || reported_version(restored)) {
        return None;
    }
    // Bounded in UTF-16 units, the unit the host contract's `max` counts.
    let mut units = 0;
    let reason: String = reason
        .chars()
        .filter(|character| !character.is_control())
        .take_while(|character| {
            units += character.len_utf16();
            units <= REPORTED_REASON_MAX_UTF16
        })
        .collect();
    Some(serde_json::json!({
        "outcome": outcome,
        "targetVersion": target,
        "restoredVersion": restored,
        "reason": reason,
        "attemptId": attempt_id,
    }))
}

/// `lastInstall` from the journal (rollback phase 2): the restored build
/// reports its rollback, any build that opened reports an incomplete one, and
/// the new build a commit the installer could not clean up yet. `attemptId`
/// names the attempt (the installer's mutex suffix, unique per run), so a
/// notice dismissed for it stays dismissed and the next failure shows again.
pub(crate) fn journal_last_install(journal: &Journal, current_version: &str) -> Option<Value> {
    let attempt = notice_attempt_id(journal);
    match (journal.state, last_install(journal)) {
        (JournalState::RolledBack, Some(last)) if !same_release(current_version, &last.restored_version) => None,
        (JournalState::RolledBack | JournalState::Incomplete, Some(last)) => {
            reported(last.outcome, &last.target_version, &last.restored_version, &last.reason, attempt)
        }
        (JournalState::Committed, _) if same_release(current_version, &journal.to) => {
            reported("succeeded", &journal.to, "", &journal.reason, attempt)
        }
        _ => None,
    }
}

fn notice_attempt_id(journal: &Journal) -> String {
    let suffix = journal.mutex.strip_prefix(INSTALLER_MUTEX_PREFIX).unwrap_or_default();
    if !suffix.is_empty()
        && suffix.len() <= ATTEMPT_ID_MAX_CHARS
        && suffix.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
    {
        format!("journal-{suffix}")
    } else {
        "journal".to_owned()
    }
}

static MANUAL_RECOVERY: std::sync::Mutex<Option<(String, &'static str)>> = std::sync::Mutex::new(None);

pub(crate) fn note_manual_recovery(journal: &Journal, reason: &'static str) {
    if let Ok(mut manual) = MANUAL_RECOVERY.lock() {
        *manual = Some((recovery_attempt_id(journal), reason));
    }
}

fn manual_install_notice(journal: &Journal, current: &str, attempt: &str, reason: &str) -> Option<Value> {
    if recovery_attempt_id(journal) != attempt || !same_release(current, &journal.to) && !same_release(current, &journal.from)
        || !matches!(journal.state, JournalState::Committed | JournalState::Armed | JournalState::Incomplete) {
        return None;
    }
    reported("incomplete", &journal.to, "", &format!("manual-recovery:{reason}"), format!("{}-manual", notice_attempt_id(journal)))
}

/// `lastInstall` from the audit: a success the new build already reconciled.
pub(crate) fn audited_last_install(audited: &AuditedOutcome, current_version: &str) -> Option<Value> {
    if !audited.reason.starts_with("install_succeeded:") || audited.to_version != current_version {
        return None;
    }
    let attempt = format!("audit-{}", audited.sequence);
    reported("succeeded", &audited.to_version, "", &audited.reason, attempt)
}

/// `lastInstall` in `updates.getState`, or null: the journal beside this
/// executable first, then the update audit under `user_data_path`. Read per
/// call (an install changes both, and the Studio asks once per window); an
/// unreadable source is an absent one.
pub(crate) fn last_install_state(user_data_path: &Path, current_version: &str) -> Value {
    let journal = std::env::current_exe()
        .ok()
        .and_then(|executable| executable.parent().map(|dir| dir.join(JOURNAL_FILE)))
        .and_then(|path| read_journal(&path))
        .map(|text| parse_journal(&text));
    if let (Some(current), Ok(manual)) = (journal.as_ref(), MANUAL_RECOVERY.lock()) {
        if let Some((attempt, reason)) = manual.as_ref() {
            if let Some(notice) = manual_install_notice(current, current_version, attempt, reason) { return notice; }
        }
    }
    if let Some(reported) = journal.and_then(|journal| journal_last_install(&journal, current_version)) {
        return reported;
    }
    let Ok(chain) = super::update_receipts::verify_chain(user_data_path) else {
        return Value::Null;
    };
    chain
        .into_iter()
        .rev()
        .find(|entry| entry.event == "install_outcome")
        .map(|entry| AuditedOutcome { sequence: entry.sequence, to_version: entry.to_version, reason: entry.reason })
        .and_then(|audited| audited_last_install(&audited, current_version))
        .unwrap_or(Value::Null)
}

/// Exactly what a recovery start hands the OS.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct RecoveryLaunch {
    pub program: PathBuf,
    pub args: Vec<String>,
    /// Outside the install directory: the executor moves its children.
    pub current_dir: PathBuf,
    /// Live bug #35: an installer chain inherits CODEVALANCHE_* from the app,
    /// and the app it relaunches would inherit them back. None crosses.
    pub removed_env: Vec<String>,
}

pub(crate) fn recovery_launch(
    install_dir: &Path,
    current_dir: &Path,
    env_names: impl IntoIterator<Item = String>,
) -> RecoveryLaunch {
    let mut removed_env: Vec<String> = env_names
        .into_iter()
        .filter(|name| name.to_ascii_uppercase().starts_with("CODEVALANCHE_"))
        .collect();
    removed_env.sort();
    removed_env.dedup();
    RecoveryLaunch {
        program: install_dir.join(ASIDE_DIR).join(EXECUTOR_FILE),
        // No /D: the executor derives the install directory from its own
        // location (<install>\.cvprev), so nothing path-shaped is quoted here.
        args: ["/S", "/ROLLBACK", "/R"].iter().map(|arg| (*arg).to_owned()).collect(),
        current_dir: current_dir.to_path_buf(),
        removed_env,
    }
}

pub(crate) fn read_journal(path: &Path) -> Option<String> {
    let metadata = std::fs::metadata(path).ok()?;
    if !metadata.is_file() || metadata.len() > JOURNAL_MAX_BYTES {
        return None;
    }
    let bytes = std::fs::read(path).ok()?;
    Some(String::from_utf8_lossy(&bytes).into_owned())
}

#[cfg(windows)]
fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain(Some(0)).collect()
}

/// A named mutex exists. ACCESS_DENIED on open still proves the name exists.
fn mutex_exists(name: &str) -> bool {
    #[cfg(windows)]
    {
        use windows_sys::Win32::Foundation::{CloseHandle, GetLastError, ERROR_ACCESS_DENIED, FALSE};
        use windows_sys::Win32::System::Threading::{OpenMutexW, SYNCHRONIZATION_SYNCHRONIZE};
        let name = wide(name);
        // SAFETY: `name` is NUL-terminated and outlives the call.
        let handle = unsafe { OpenMutexW(SYNCHRONIZATION_SYNCHRONIZE, FALSE, name.as_ptr()) };
        if handle.is_null() {
            // SAFETY: read immediately after the call it describes.
            return unsafe { GetLastError() } == ERROR_ACCESS_DENIED;
        }
        // SAFETY: the handle was just returned and is closed once.
        unsafe { CloseHandle(handle) };
        true
    }
    #[cfg(not(windows))]
    {
        let _ = name;
        false
    }
}

/// #173: this app's identifier (`tauri.conf.json`), as the single-instance
/// plugin (2.4, Windows, no `semver` feature) names its lock from it.
const SINGLE_INSTANCE_IDENTIFIER: &str = crate::install_identity::TAURI_IDENTIFIER;

/// The plugin's mutex, window class and window name for `identifier`.
pub(crate) fn single_instance_names(identifier: &str) -> [String; 3] {
    [format!("{identifier}-sim"), format!("{identifier}-sic"), format!("{identifier}-siw")]
}

pub(crate) fn instance_holds_single_instance_lock(identifier: &str) -> bool {
    let [mutex, class, window] = single_instance_names(identifier);
    if !mutex_exists(&mutex) {
        return false;
    }
    #[cfg(windows)]
    {
        use windows_sys::Win32::UI::WindowsAndMessaging::FindWindowW;
        let (class, window) = (wide(&class), wide(&window));
        // SAFETY: both names are NUL-terminated and outlive the call.
        !unsafe { FindWindowW(class.as_ptr(), window.as_ptr()) }.is_null()
    }
    #[cfg(not(windows))]
    {
        let _ = (class, window);
        false
    }
}

/// 1.1.70.4 Astra #8: this launch, settled against a running instance. When
/// the lock is held but the instance's window is not there yet, it waits up to
/// ten seconds for it; a lock that never shows its window ends this launch
/// instead of letting the plugin boot a second instance on the same profile.
pub fn settle_this_launch() -> crate::single_instance_launch::LaunchOutcome {
    let [mutex, class, window] = single_instance_names(SINGLE_INSTANCE_IDENTIFIER);
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
    crate::single_instance_launch::settle_launch(
        || mutex_exists(&mutex),
        || {
            #[cfg(windows)]
            {
                use windows_sys::Win32::UI::WindowsAndMessaging::FindWindowW;
                let (class, window) = (wide(&class), wide(&window));
                // SAFETY: both names are NUL-terminated and outlive the call.
                !unsafe { FindWindowW(class.as_ptr(), window.as_ptr()) }.is_null()
            }
            #[cfg(not(windows))]
            {
                let _ = (&class, &window);
                false
            }
        },
        || {
            if std::time::Instant::now() >= deadline {
                return false;
            }
            std::thread::sleep(std::time::Duration::from_millis(100));
            true
        },
    )
}

/// #173: a running instance holds the single-instance lock AND the window a
/// second launch hands itself to, so this launch is about to be handed over
/// and exit. Read-only; any doubt answers false, which is the boot as before.
pub fn another_instance_takes_this_launch() -> bool {
    instance_holds_single_instance_lock(SINGLE_INSTANCE_IDENTIFIER)
}

/// #173: the install belongs to the instance that is running from it, so a
/// launch handed to that instance never starts a restore under it. Waiting for
/// a live installer (`Defer`) still applies: it only ever exits.
pub(crate) fn launch_decision(decision: BootDecision, second_launch: bool) -> BootDecision {
    match decision {
        BootDecision::Recover if second_launch => BootDecision::Continue,
        decision => decision,
    }
}

pub(crate) fn installer_alive(installer_mutex: &str) -> bool {
    let Some(recovery) = recovery_mutex_name(installer_mutex) else {
        return false;
    };
    mutex_exists(installer_mutex) || mutex_exists(&recovery)
}

/// The recovery executor this launch started.
pub(crate) struct StartedRecovery {
    pub pid: u32,
    /// Why the first try (breaking away from a launcher's Job) was refused,
    /// when the plain creation that followed it started the executor.
    pub breakaway_refused: Option<String>,
    #[cfg(windows)]
    child: codevalanche_process_supervisor::windows_process::OutlivingChild,
    #[cfg(not(windows))]
    child: std::process::Child,
}

impl StartedRecovery {
    /// `None` while the executor runs; its exit code once it ended.
    fn exit_code(&mut self) -> Option<i64> {
        #[cfg(windows)]
        {
            self.child.exit_code().map(i64::from)
        }
        #[cfg(not(windows))]
        {
            match self.child.try_wait() {
                Ok(Some(status)) => Some(status.code().map_or(-1, i64::from)),
                _ => None,
            }
        }
    }
}

/// How long the app, about to exit, still watches the executor it started.
pub(crate) const EXECUTOR_WATCH: std::time::Duration = std::time::Duration::from_secs(2);
const EXECUTOR_WATCH_STEP: std::time::Duration = std::time::Duration::from_millis(100);

/// Cor-U (D's diagnostics): what the executor did in the first
/// [`EXECUTOR_WATCH`] after its start - still running, or ended and with which
/// exit code. 5 / 6 / 0 are the executor's own early exits (no journal or
/// install folder, an update or a recovery already running, nothing to roll
/// back); 0xC0000142 (3221225794) is a start that died before running.
pub(crate) fn watch_recovery(started: &mut StartedRecovery, limit: std::time::Duration) -> serde_json::Value {
    let begun = std::time::Instant::now();
    let ended = loop {
        if let Some(code) = started.exit_code() {
            break Some(code);
        }
        if begun.elapsed() >= limit {
            break None;
        }
        std::thread::park_timeout(EXECUTOR_WATCH_STEP.min(limit.saturating_sub(begun.elapsed())));
    };
    serde_json::json!({
        "pid": started.pid,
        "alive": ended.is_none(),
        "exitCode": ended,
        "watchedMs": u64::try_from(begun.elapsed().as_millis()).unwrap_or(u64::MAX),
    })
}

/// Logs the executor's pid, watches it for [`EXECUTOR_WATCH`] and logs what it
/// saw: the line a future failure is read from. Called right before the exit.
pub(crate) fn log_and_watch_recovery(event: &str, started: &mut StartedRecovery) {
    crate::logging::boot_event(
        event,
        "executor_started",
        Some(serde_json::json!({ "pid": started.pid, "breakawayRefused": started.breakaway_refused })),
    );
    let watched = watch_recovery(started, EXECUTOR_WATCH);
    crate::logging::boot_event(event, "executor_watch", Some(watched));
}

pub(crate) fn spawn_recovery(launch: &RecoveryLaunch) -> std::io::Result<StartedRecovery> {
    let mut command = std::process::Command::new(&launch.program);
    command.args(&launch.args).current_dir(&launch.current_dir);
    for name in &launch.removed_env {
        command.env_remove(name);
    }
    #[cfg(windows)]
    {
        // DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP: it outlives this launch,
        // outside the app's package identity (P34: its HKCU writes are real),
        // holding the app's desktop (Cor-U: a launcher's private desktop closed
        // when the app exits no longer kills it while it starts).
        // CREATE_BREAKAWAY_FROM_JOB first: a launcher's kill-on-close job must
        // not take the executor down with this process. Refused breakaway => plain.
        use codevalanche_process_supervisor::windows_process::spawn_outside_package_held;
        let flags = 0x0000_0008 | 0x0000_0200;
        let (child, breakaway_refused) = match spawn_outside_package_held(&command, None, flags | 0x0100_0000) {
            Ok(child) => (child, None),
            Err(refused) => (spawn_outside_package_held(&command, None, flags)?, Some(refused.to_string())),
        };
        Ok(StartedRecovery { pid: child.pid(), breakaway_refused, child })
    }
    #[cfg(not(windows))]
    {
        command
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null());
        let child = command.spawn()?;
        Ok(StartedRecovery { pid: child.id(), breakaway_refused: None, child })
    }
}

/// Called first in `run()`, right after the install-at-quit deferral: an
/// interrupted update is finished before this build opens anything. A second
/// launch (#173) leaves it to the next start that holds the lock.
pub fn recover_interrupted_update_at_boot() {
    let Some(executable) = std::env::current_exe().ok() else {
        return;
    };
    let Some(install_dir) = executable.parent() else {
        return;
    };
    let Some(text) = read_journal(&install_dir.join(JOURNAL_FILE)) else {
        return;
    };
    let journal = parse_journal(&text);
    let second_launch = another_instance_takes_this_launch();
    if let Some(last) = last_install(&journal).filter(|_| !second_launch) {
        crate::logging::boot_event(
            "update.last_install",
            last.outcome,
            Some(serde_json::json!({ "lastInstall": last, "provider": journal.provider, "residue": journal.residue })),
        );
    }
    let alive = installer_alive(&journal.mutex);
    let executor = install_dir.join(ASIDE_DIR).join(EXECUTOR_FILE);
    let decision = boot_decision(journal.state, alive, executor.is_file() && !recovery_exhausted(&journal));
    match launch_decision(decision, second_launch) {
        BootDecision::Continue if !second_launch && matches!(journal.state, JournalState::Armed | JournalState::Incomplete) => {
            note_manual_recovery(&journal, "executor-unavailable");
        }
        BootDecision::Continue => {}
        BootDecision::Defer => {
            crate::logging::info(
                "launch deferred: an update is still being installed or restored",
                Some(serde_json::json!({ "journal": journal.last })),
            );
            crate::logging::shutdown_file_logging();
            std::process::exit(0);
        }
        BootDecision::Recover if !claim_recovery_launch(install_dir, &recovery_attempt_id(&journal)) => {
            note_manual_recovery(&journal, "recovery-budget");
            crate::logging::boot_event(
                "update.recovery",
                "exhausted",
                Some(serde_json::json!({
                    "journal": journal.last,
                    "targetVersion": journal.to,
                    "restoredVersion": journal.from,
                    "launches": MAX_RECOVERY_LAUNCHES,
                })),
            );
        }
        BootDecision::Recover => {
            let env_names = std::env::vars_os().filter_map(|(name, _)| name.into_string().ok());
            let launch = recovery_launch(install_dir, &std::env::temp_dir(), env_names);
            let started = spawn_recovery(&launch);
            crate::logging::boot_event(
                "update.recovery",
                if started.is_ok() { "started" } else { "failed" },
                Some(serde_json::json!({
                    "journal": journal.last,
                    "targetVersion": journal.to,
                    "restoredVersion": journal.from,
                    "pid": started.as_ref().ok().map(|started| started.pid),
                    "error": started.as_ref().err().map(ToString::to_string),
                })),
            );
            if let Ok(mut started) = started {
                log_and_watch_recovery("update.recovery", &mut started);
                crate::logging::shutdown_file_logging();
                std::process::exit(0);
            }
            note_manual_recovery(&journal, "executor-failed");
        }
    }
}

#[cfg(test)]
#[path = "install_rollback_recovery_tests.rs"]
mod tests;
