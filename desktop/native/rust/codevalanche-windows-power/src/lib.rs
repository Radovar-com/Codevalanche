//! The native desktop power authority (the package name preserves its ABI).
//!
//! On macOS the same session owns an IOKit `PreventUserIdleSystemSleep`
//! assertion. Its scope leaves display sleep and user-initiated/lid/low-battery
//! sleep alone. macOS power source is read through IOKit; lid policy remains
//! explicitly unreadable. Other unsupported platforms continue to refuse holds.
//!
//! WHAT IT DOES. While Codevalanche has at least one qualifying task running, this
//! host holds ONE scoped Windows power request — `PowerRequestSystemRequired`,
//! and nothing else — so the machine does not fall asleep on its own idle timer
//! mid-run. When the work ends, the request is cleared. When the process exits
//! for any reason at all, Windows closes the request handle with it, so the
//! request cannot outlive the process even if the process is killed.
//!
//! WHAT IT DELIBERATELY DOES NOT DO, and says so in every envelope it emits:
//!   - it does not keep the DISPLAY awake (`PowerRequestDisplayRequired` is
//!     never issued),
//!   - it does not override a manual Sleep, Hibernate, shutdown or sign-out,
//!   - it does not override the lid-close action,
//!   - it does not override a critical low-battery transition,
//!   - it does not override enterprise power policy,
//!   - it does not, and cannot, keep code EXECUTING while the system is
//!     suspended. When Windows suspends anyway, the host records the
//!     interruption so the product can reconcile the run after wake instead of
//!     claiming it kept running.
//!
//! Those five `overrides*: false` fields are part of the wire contract on
//! purpose: the TypeScript reader that grades this host REFUSES an envelope that
//! claims any of them, so a future change cannot quietly start advertising an
//! authority Windows never granted.
//!
//! WHY A LONG-LIVED HOST AND NOT A ONE-SHOT COMMAND. A Windows power request is
//! owned by a HANDLE. A one-shot CLI that exits would release the request as it
//! returned, so "held" would be a lie for every millisecond after the first. The
//! host therefore stays alive for exactly as long as the request is meant to
//! hold, speaks line-delimited JSON on stdin/stdout, and treats EOF as "release
//! and exit".

use serde::{Deserialize, Serialize};
use std::fs;
use std::path::Path;

/// Wire version. A reader that does not know this number must refuse the frame
/// rather than guess at its meaning.
pub const POWER_PROTOCOL_VERSION: u32 = 1;

/// The ledger format written next to the app's user data.
pub const POWER_LEDGER_SCHEMA_VERSION: u32 = 1;

/// The only power request this authority is allowed to issue.
pub const POWER_REQUEST_SCOPE: &str = "system_required_only";

// ---------------------------------------------------------------------------
// Vocabulary
// ---------------------------------------------------------------------------

/// What Windows says will happen when the lid closes, read from the ACTIVE
/// power scheme for the CURRENT power source. `Unreadable` is a first-class
/// answer: on a desktop, under a policy that hides the setting, or on any
/// non-Windows platform, the honest report is that it could not be read.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LidCloseAction {
    DoNothing,
    Sleep,
    Hibernate,
    ShutDown,
    Unreadable,
}

impl LidCloseAction {
    pub fn as_str(self) -> &'static str {
        match self {
            LidCloseAction::DoNothing => "do_nothing",
            LidCloseAction::Sleep => "sleep",
            LidCloseAction::Hibernate => "hibernate",
            LidCloseAction::ShutDown => "shut_down",
            LidCloseAction::Unreadable => "unreadable",
        }
    }

    /// Windows POWER setting index for the lid-close action.
    pub fn from_windows_index(index: u32) -> LidCloseAction {
        match index {
            0 => LidCloseAction::DoNothing,
            1 => LidCloseAction::Sleep,
            2 => LidCloseAction::Hibernate,
            3 => LidCloseAction::ShutDown,
            _ => LidCloseAction::Unreadable,
        }
    }

    /// Whether a closed lid leaves a running task alone. ONLY `DoNothing` does.
    /// Hibernate and shutdown pause (or end) the run exactly as sleep does, so
    /// they are never reported as "tasks can continue".
    pub fn allows_continued_work(self) -> bool {
        matches!(self, LidCloseAction::DoNothing)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PowerSource {
    Ac,
    Dc,
    Unknown,
}

impl PowerSource {
    pub fn as_str(self) -> &'static str {
        match self {
            PowerSource::Ac => "ac",
            PowerSource::Dc => "dc",
            PowerSource::Unknown => "unknown",
        }
    }
}

/// The exact, unchanging scope of the request this authority issues.
///
/// Every field is a constant rather than a computed value because every field
/// is a PROMISE about what Windows was asked for. A computed field could drift;
/// a constant cannot, and the reader refuses anything else.
#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PowerScopeClaims {
    pub scope: &'static str,
    pub prevents_idle_sleep: bool,
    pub prevents_display_sleep: bool,
    pub overrides_manual_sleep: bool,
    pub overrides_lid_close: bool,
    pub overrides_shutdown: bool,
    pub overrides_low_battery: bool,
    pub overrides_policy: bool,
    pub executes_while_suspended: bool,
}

impl PowerScopeClaims {
    pub const fn scoped() -> PowerScopeClaims {
        PowerScopeClaims {
            scope: POWER_REQUEST_SCOPE,
            prevents_idle_sleep: true,
            // The display is allowed to sleep: a dark screen costs nothing and
            // asking for it would be a second authority nobody requested.
            prevents_display_sleep: false,
            overrides_manual_sleep: false,
            overrides_lid_close: false,
            overrides_shutdown: false,
            overrides_low_battery: false,
            overrides_policy: false,
            executes_while_suspended: false,
        }
    }
}

// ---------------------------------------------------------------------------
// Requests
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "type", rename_all = "kebab-case")]
pub enum HostRequest {
    /// Hold the request because `activeTaskCount` qualifying tasks are running.
    /// A count of zero is a release: the caller cannot ask this host to keep the
    /// PC awake for no work.
    #[serde(rename_all = "camelCase")]
    Hold { active_task_count: u32 },
    Release,
    Status,
    /// The OS told the app it is suspending. Recorded durably BEFORE the machine
    /// goes down, because after it goes down there is no "before" left to write.
    #[serde(rename_all = "camelCase")]
    NoteSuspend { at_ms: u64 },
    /// Native suspend notifications know the active task count even when the
    /// user's keep-awake preference is off. Recording it never acquires a hold.
    #[serde(rename_all = "camelCase")]
    NoteSuspendWithActivity { at_ms: u64, active_task_count: u32 },
    #[serde(rename_all = "camelCase")]
    NoteResume { at_ms: u64 },
    #[serde(rename_all = "camelCase")]
    NoteResumeDurable { at_ms: u64 },
    /// Report any suspend the ledger recorded and never reconciled, including
    /// one from a previous process that never came back.
    Reconcile,
    ReconcileDurable,
    Shutdown,
}

// ---------------------------------------------------------------------------
// Responses
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadyEnvelope {
    #[serde(rename = "type")]
    pub kind: &'static str,
    pub protocol_version: u32,
    pub pid: u32,
    pub platform: &'static str,
    pub capabilities: HostCapabilities,
}

#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostCapabilities {
    /// Whether this build can issue a scoped system power request at all.
    pub system_required_request: bool,
    /// Whether the lid-close policy can be read on this platform.
    pub lid_policy_read: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HoldEnvelope {
    #[serde(rename = "type")]
    pub kind: &'static str,
    pub held: bool,
    pub active_task_count: u32,
    #[serde(flatten)]
    pub claims: PowerScopeClaims,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReleasedEnvelope {
    #[serde(rename = "type")]
    pub kind: &'static str,
    pub held: bool,
    pub reason: &'static str,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StatusEnvelope {
    #[serde(rename = "type")]
    pub kind: &'static str,
    pub held: bool,
    pub active_task_count: u32,
    pub lid_close_action: &'static str,
    pub power_source: &'static str,
    pub capabilities: HostCapabilities,
    #[serde(flatten)]
    pub claims: PowerScopeClaims,
}

/// Emitted when the machine slept while work was in flight. `executedWhileSuspended`
/// is always false, and the reader refuses it as anything else — this envelope
/// exists precisely so the product never says "it kept running".
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SleepInterruptionEnvelope {
    #[serde(rename = "type")]
    pub kind: &'static str,
    pub suspended_at_ms: u64,
    pub resumed_at_ms: Option<u64>,
    pub active_task_count_at_suspend: u32,
    pub executed_while_suspended: bool,
    pub reconciled: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RefusalEnvelope {
    #[serde(rename = "type")]
    pub kind: &'static str,
    pub code: String,
}

pub fn refusal(code: &str) -> RefusalEnvelope {
    RefusalEnvelope {
        kind: "refusal",
        code: code.to_string(),
    }
}

// ---------------------------------------------------------------------------
// The durable ledger
// ---------------------------------------------------------------------------

/// What survives a suspend, a crash, and a restart.
///
/// The point of writing this to disk is the one case the in-memory state can
/// never cover: the machine suspends, the app is killed while suspended, and the
/// next launch has to know that a run was interrupted rather than finished.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PowerLedger {
    pub schema_version: u32,
    pub held: bool,
    pub active_task_count: u32,
    pub suspended_at_ms: Option<u64>,
    pub resumed_at_ms: Option<u64>,
    pub active_task_count_at_suspend: u32,
    pub unreconciled_suspend: bool,
}

impl Default for PowerLedger {
    fn default() -> PowerLedger {
        PowerLedger {
            schema_version: POWER_LEDGER_SCHEMA_VERSION,
            held: false,
            active_task_count: 0,
            suspended_at_ms: None,
            resumed_at_ms: None,
            active_task_count_at_suspend: 0,
            unreconciled_suspend: false,
        }
    }
}

/// Reads the ledger, treating any unreadable or foreign-schema document as
/// "nothing recorded". A corrupt ledger must not stop the app from starting; it
/// costs at most one unreported interruption, which is strictly better than
/// refusing to launch.
pub fn read_ledger(path: &Path) -> PowerLedger {
    let Ok(bytes) = fs::read(path) else {
        return PowerLedger::default();
    };
    let Ok(ledger) = serde_json::from_slice::<PowerLedger>(&bytes) else {
        return PowerLedger::default();
    };
    if ledger.schema_version != POWER_LEDGER_SCHEMA_VERSION {
        return PowerLedger::default();
    }
    ledger
}

/// Writes the ledger through a sibling temp file and a rename, so a reader sees
/// either the whole previous document or the whole new one. A suspend can land
/// between any two instructions, which is exactly when a truncate-then-fill
/// write loses the record that says a run was interrupted.
pub fn write_ledger(path: &Path, ledger: &PowerLedger) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|error| format!("ledger_parent_failed: {error}"))?;
    }
    let bytes = serde_json::to_vec_pretty(ledger).map_err(|_| "ledger_serialize_failed".to_string())?;
    codevalanche_fs_journal::atomic::replace_file(path, &bytes)
        .map_err(|error| format!("ledger_write_failed: {error}"))?;
    Ok(())
}

/// Native notifications are acknowledged only after the recovery record and
/// its POSIX directory entry are flushed. Existing request persistence is kept.
pub fn write_native_ledger(path: &Path, ledger: &PowerLedger) -> Result<(), String> {
    platform::ledger::write(path, ledger)
}

/// The interruption the ledger is still carrying, if any.
///
/// A suspend with no resume is still an interruption: the app may have been
/// killed while the machine was down, and the next launch is the resume.
pub fn pending_interruption(ledger: &PowerLedger) -> Option<SleepInterruptionEnvelope> {
    if !ledger.unreconciled_suspend {
        return None;
    }
    let suspended_at_ms = ledger.suspended_at_ms?;
    Some(SleepInterruptionEnvelope {
        kind: "sleepInterruption",
        suspended_at_ms,
        resumed_at_ms: ledger.resumed_at_ms,
        active_task_count_at_suspend: ledger.active_task_count_at_suspend,
        // Not a computed value. Nothing executed. This is the whole point.
        executed_while_suspended: false,
        reconciled: true,
    })
}

// ---------------------------------------------------------------------------
// The platform authority
// ---------------------------------------------------------------------------

mod platform;
pub use platform::PowerHold;

pub fn host_capabilities() -> HostCapabilities {
    platform::capabilities()
}

pub fn platform_name() -> &'static str {
    platform::NAME
}

/// The lid-close action for the CURRENT power source, or `Unreadable`.
pub fn read_lid_close_action() -> LidCloseAction {
    platform::read_lid_close_action()
}

pub fn read_power_source() -> PowerSource {
    platform::read_power_source()
}

// ---------------------------------------------------------------------------
// The session: the part that is pure, and therefore testable everywhere
// ---------------------------------------------------------------------------

/// One request/response step, decided without touching the OS.
///
/// The session owns the decisions (when to hold, when to release, what the
/// ledger must say) and hands the OS call out to the caller. That split is what
/// lets the whole state machine be tested on any platform while the single
/// unsafe call site stays in `platform`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SessionEffect {
    AcquireHold { active_task_count: u32 },
    ReleaseHold,
    None,
}

#[derive(Debug, Clone)]
pub struct SessionStep {
    pub effect: SessionEffect,
    pub ledger: PowerLedger,
    pub stop: bool,
}

/// Applies one request to the ledger and says what the OS must be asked to do.
pub fn advance_session(ledger: &PowerLedger, request: &HostRequest) -> SessionStep {
    let mut next = ledger.clone();
    let mut effect = SessionEffect::None;
    let mut stop = false;
    match request {
        HostRequest::Hold { active_task_count } => {
            if *active_task_count == 0 {
                // Nothing qualifies, so nothing is held. A hold for zero tasks
                // is the exact failure this setting must not have.
                next.active_task_count = 0;
                if next.held {
                    next.held = false;
                    effect = SessionEffect::ReleaseHold;
                }
            } else {
                next.active_task_count = *active_task_count;
                if !next.held {
                    effect = SessionEffect::AcquireHold {
                        active_task_count: *active_task_count,
                    };
                }
                next.held = true;
            }
        }
        HostRequest::Release => {
            next.active_task_count = 0;
            if next.held {
                next.held = false;
                effect = SessionEffect::ReleaseHold;
            }
        }
        HostRequest::Status | HostRequest::Reconcile | HostRequest::ReconcileDurable => {}
        HostRequest::NoteSuspend { at_ms } => {
            next.suspended_at_ms = Some(*at_ms);
            next.resumed_at_ms = None;
            next.active_task_count_at_suspend = next.active_task_count;
            next.unreconciled_suspend = next.active_task_count > 0;
        }
        HostRequest::NoteSuspendWithActivity { at_ms, active_task_count } => {
            next.suspended_at_ms = Some(*at_ms);
            next.resumed_at_ms = None;
            next.active_task_count_at_suspend = *active_task_count;
            next.unreconciled_suspend = *active_task_count > 0;
        }
        HostRequest::NoteResume { at_ms } | HostRequest::NoteResumeDurable { at_ms } => {
            next.resumed_at_ms = Some(*at_ms);
        }
        HostRequest::Shutdown => {
            next.active_task_count = 0;
            if next.held {
                next.held = false;
                effect = SessionEffect::ReleaseHold;
            }
            stop = true;
        }
    }
    SessionStep {
        effect,
        ledger: next,
        stop,
    }
}

/// Marks a reported interruption as reconciled.
pub fn clear_interruption(ledger: &PowerLedger) -> PowerLedger {
    PowerLedger {
        unreconciled_suspend: false,
        ..ledger.clone()
    }
}

pub fn build_status(ledger: &PowerLedger) -> StatusEnvelope {
    StatusEnvelope {
        kind: "status",
        held: ledger.held,
        active_task_count: ledger.active_task_count,
        lid_close_action: read_lid_close_action().as_str(),
        power_source: read_power_source().as_str(),
        capabilities: host_capabilities(),
        claims: PowerScopeClaims::scoped(),
    }
}

pub fn build_hold(ledger: &PowerLedger) -> HoldEnvelope {
    HoldEnvelope {
        kind: "hold",
        held: ledger.held,
        active_task_count: ledger.active_task_count,
        claims: PowerScopeClaims::scoped(),
    }
}

pub fn build_released(reason: &'static str) -> ReleasedEnvelope {
    ReleasedEnvelope {
        kind: "released",
        held: false,
        reason,
    }
}

pub fn build_ready() -> ReadyEnvelope {
    ReadyEnvelope {
        kind: "ready",
        protocol_version: POWER_PROTOCOL_VERSION,
        pid: std::process::id(),
        platform: platform_name(),
        capabilities: host_capabilities(),
    }
}
