//! The native staged-installer handoff: the half of the update authority that
//! actually hands an installer to Windows.
//!
//! `update.rs` owns the check/download lifecycle (the sidecar's) and the restart
//! observation ledger. This unit owns the complete lifecycle of the three
//! executable handoff operations:
//!
//!   * resolving the staged installer for a version from the SHIPPED staging
//!     layout, and refusing anything that is not exactly it;
//!   * verifying the packaged verifier satellite against its own sibling
//!     manifest before those bytes may run;
//!   * building the one JSON job the satellite reads, and running it in handoff
//!     mode with a durable receipt;
//!   * projecting the satellite's answer into the DesktopHost contract's
//!     `updaterVerification` / `handoffIdentity` / `processId` shape;
//!   * serial audit, controlled quiescence, and post-receipt Tauri exit.
//!
//! THERE IS NO SECOND UPDATER AUTHORITY HERE. Nothing in this unit verifies
//! bytes, judges a signature or creates the installer process itself: every one
//! of those is the `codevalanche-updater-verification` satellite's, reached the
//! same way `codevalancheDesktopUpdaterVerificationGate.cjs` reaches it — one
//! JSON job on stdin, one JSON line back, the exit code part of the contract.
//! This unit decides WHETHER to ask and records WHAT was answered.
//!
//! AND NO EXTERNAL FALLBACK. The satellite is resolved from the packaged
//! `native/` directory beside the shell and from nowhere else — no PATH lookup,
//! no developer target directory, no environment override. A build with no
//! packaged satellite cannot hand off; it refuses.

use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};

use serde::Serialize;
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};

use super::update_receipts;

mod staged_files;
mod verifier;
mod native_handoff;
mod install_outcome;
mod handoff_output;
mod receipt_view;

pub use staged_files::*;
pub use verifier::*;
pub use native_handoff::*;
pub use install_outcome::*;
pub use handoff_output::*;

/// The staging directory both the TS download engine and `update_receipts`
/// already agree on.
const STAGING_DIR: &str = "updates";
/// `download.json`, written by `writeReadyMetadata` in
/// `lib/desktop/codevalancheDesktopUpdateService.ts`.
const METADATA_NAME: &str = "download.json";
const METADATA_SCHEMA: &str = "codevalanche-desktop-update-download-v1";
/// The staged-download receipt as it was written before `ea39fa1a9` renamed the
/// product. The tag is the ONLY thing this alias relaxes: version, phase,
/// canonical basename, base64 SHA-512, byte count, artifact URL and the
/// reparse-free directory chain are all still required, and the digest is still
/// checked against the artifact's real bytes downstream.
const LEGACY_METADATA_SCHEMA: &str = "creator-desktop-update-download-v1";
/// The only phase a staged artifact may be handed to an installer from.
const READY_PHASE: &str = "ready_to_install";
const ROLLBACK_NAME: &str = "rollback.json";
const ROLLBACK_SCHEMA: &str = "codevalanche-desktop-update-rollback-v1";

/// The satellite, and the manifest that binds its bytes.
pub const VERIFIER_EXE_STEM: &str = "codevalanche-updater-verification";
pub const VERIFIER_MANIFEST_NAME: &str = "creator-updater-verification-package.json";
pub const VERIFIER_MANIFEST_SCHEMA: &str = "codevalanche.updater-verification.package@1";

/// The typed refusals this unit produces. Every one of them names what was not
/// proven, never "the update failed".
pub const NOT_PACKAGED: &str = "update_handoff_not_packaged";
pub const VERIFIER_MISSING: &str = "update_verifier_missing";
pub const VERIFIER_INTEGRITY_INVALID: &str = "update_verifier_integrity_invalid";
/// CV-016: this shell carries no compiled hash for the verifier it would run.
pub const VERIFIER_PIN_MISSING: &str = "update_verifier_pin_missing";
pub const STAGED_METADATA_MISSING: &str = "update_staged_metadata_missing";
pub const STAGED_METADATA_INVALID: &str = "update_staged_metadata_invalid";
pub const PUBLISHER_HALTED: &str = "update_halted_by_publisher";
const PUBLISHER_HALT_NAME: &str = "update-publisher-halt.json";
pub const STAGED_NOT_READY: &str = "update_staged_not_ready";
pub const STAGED_INSTALLER_MISSING: &str = "update_staged_installer_missing";
pub const STAGED_INSTALLER_UNTRUSTED: &str = "update_staged_installer_untrusted";
pub const ROLLBACK_BASELINE_MISSING: &str = "update_rollback_baseline_missing";
pub const ROLLBACK_BASELINE_INVALID: &str = "update_rollback_baseline_invalid";
pub const ROLLBACK_BASELINE_UNBOUND: &str = "update_rollback_baseline_unbound";
pub const ROLLBACK_VERSION_MISMATCH: &str = "update_rollback_version_mismatch";
pub const HANDOFF_SPAWN_FAILED: &str = "update_handoff_spawn_failed";
pub const HANDOFF_LINE_UNREADABLE: &str = "update_handoff_line_unreadable";
pub const HANDOFF_REFUSED: &str = "update_handoff_refused";
pub use crate::update_publisher::{
    PublisherPins as TrustedSignerPins, PUBLISHER_PINS_INVALID as TRUSTED_SIGNER_PINS_INVALID,
};
pub const TRUSTED_SIGNER_PINS_REQUIRED: &str = "update_trusted_signer_pins_required";
pub const STAGED_SIGNER_AUTHORITY_REQUIRED: &str = "update_staged_signer_authority_required";
pub const STAGED_SIGNER_AUTHORITY_MISMATCH: &str = "update_staged_signer_authority_mismatch";

/// Everything the satellite needs to judge one staged artifact.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StagedInstaller {
    /// `<userData>/updates/<version>/<fileName>` — the only path handed on.
    pub package_path: PathBuf,
    pub version: String,
    pub file_name: String,
    pub size_bytes: u64,
    /// Base64 SHA-512, electron-builder convention.
    pub sha512: String,
    pub artifact_url: String,
    pub rollout_stage: String,
    /// Both-or-nothing hashed signer pins, when the record carries them.
    pub signer_pins: Option<(String, String)>,
}

// ---------------------------------------------------------------------------
// The token shapes, ported from the authorities that already own them
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Resolving what is actually staged
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// The verifier's own bytes
// ---------------------------------------------------------------------------

pub const MAX_HANDOFF_FRAME_BYTES: usize = 1024 * 1024;
const MAX_HANDOFF_STDOUT_BYTES: usize = 1024 * 1024;
const FILE_ATTRIBUTE_REPARSE_POINT: u64 = 0x400;

pub type HandoffRunner =
    std::sync::Arc<dyn Fn(&HandoffInvocation) -> ProcessOutput + Send + Sync + 'static>;
pub type AuditSink =
    std::sync::Arc<dyn Fn(&Path, &AuditRecord) -> Result<(), &'static str> + Send + Sync + 'static>;
pub enum QuiesceFailure {
    BeforeShutdown(String),
    ShutdownInProgress,
    AfterShutdown(String),
}
impl From<String> for QuiesceFailure {
    fn from(reason: String) -> Self { Self::BeforeShutdown(reason) }
}
impl From<&str> for QuiesceFailure {
    fn from(reason: &str) -> Self { Self::BeforeShutdown(reason.to_owned()) }
}
pub type LifecycleQuiesce = std::sync::Arc<dyn Fn() -> Result<(), QuiesceFailure> + Send + Sync + 'static>;
pub type LifecycleExit = std::sync::Arc<dyn Fn() + Send + Sync + 'static>;
pub type HandoffClock = std::sync::Arc<dyn Fn() -> String + Send + Sync + 'static>;

pub struct UpdateHandoffConfig {
    pub user_data_path: PathBuf,
    pub packaged_native_dir: Option<PathBuf>,
    pub current_version: String,
    pub trusted_signer_pins: Option<TrustedSignerPins>,
    /// CV-016: the verifier hash compiled into the shell; `None` refuses.
    pub verifier_sha256: Option<String>,
    pub runner: HandoffRunner,
    pub audit: AuditSink,
    pub quiesce: LifecycleQuiesce,
    pub exit: LifecycleExit,
    pub clock: HandoffClock,
}

pub struct UpdateHandoffAuthority {
    config: UpdateHandoffConfig,
    operation: std::sync::Mutex<()>,
}

/// Internal lifecycle evidence, never derived from the public response/error.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum InstallDisposition {
    RuntimeIntact,
    Quiesced,
    ExitRequested,
    Unknown,
}

pub(crate) struct InstallAttemptOutcome {
    pub response: Value,
    pub disposition: InstallDisposition,
}

struct PendingAudit<'a> {
    event: &'a str,
    staged: Option<&'a StagedInstaller>,
    version: &'a str,
    reason: &'a str,
    verification: Value,
    identity: Value,
    process_id: Option<u64>,
}

use release_identity::{unpinned_channel_reason, unpinned_verification_detail};

impl UpdateHandoffAuthority {
    pub fn new(config: UpdateHandoffConfig) -> Self {
        let _ = reconcile_install_outcome(
            &config.user_data_path,
            &config.current_version,
            &config.audit,
            &config.clock,
        );
        Self {
            config,
            operation: std::sync::Mutex::new(()),
        }
    }

    fn audit(&self, input: PendingAudit<'_>) -> Result<(), &'static str> {
        let record = AuditRecord {
            event: input.event.to_owned(),
            from_version: input
                .staged
                .map(|_| self.config.current_version.clone())
                .unwrap_or_default(),
            to_version: input.version.to_owned(),
            rollout_stage: input
                .staged
                .map(|staged| staged.rollout_stage.clone())
                .unwrap_or_else(|| "general".to_owned()),
            reason: input.reason.to_owned(),
            installer_path: input
                .staged
                .map(|staged| staged.package_path.to_string_lossy().into_owned())
                .unwrap_or_default(),
            updater_verification: input.verification,
            handoff_identity: input.identity,
            process_id: input.process_id,
            occurred_at: (self.config.clock)(),
        };
        (self.config.audit)(&self.config.user_data_path, &record)
    }

    fn audit_failure(
        &self,
        event: &str,
        staged: Option<&StagedInstaller>,
        version: &str,
        reason: &str,
        verification: Value,
    ) -> Value {
        match self.audit(PendingAudit {
            event,
            staged,
            version,
            reason,
            verification,
            identity: Value::Null,
            process_id: None,
        }) {
            Ok(()) => json!({ "ok": false, "error": reason }),
            Err(_) => json!({ "ok": false, "error": "staged_installer_audit_write_failed" }),
        }
    }

    fn prepare(
        &self,
        version: &str,
        rollback: bool,
    ) -> Result<(StagedInstaller, PathBuf, TrustedSignerPins), &'static str> {
        let trusted = self
            .config
            .trusted_signer_pins
            .clone()
            .ok_or(TRUSTED_SIGNER_PINS_REQUIRED)?;
        let verifier = resolve_packaged_verifier(
            self.config.packaged_native_dir.as_deref(),
            self.config.verifier_sha256.as_deref(),
        )?;
        let staged = if rollback {
            resolve_rollback_installer(
                &self.config.user_data_path,
                version,
                &self.config.current_version,
            )?
        } else {
            resolve_staged_installer(&self.config.user_data_path, version)?
        };
        // Validate the staged copy before authorization is audited, while the
        // job builder repeats it immediately before the native invocation.
        let _ = build_verification_job(&staged, &self.config.current_version, &trusted)?;
        Ok((staged, verifier, trusted))
    }

    fn native_failure_reason(outcome: Result<NativeHandoffOutcome, &'static str>) -> String {
        match outcome {
            Err(PUBLISHER_HALTED) => PUBLISHER_HALTED.to_owned(),
            Ok(NativeHandoffOutcome::Pending) => "staged_installer_handoff_pending".to_owned(),
            Ok(NativeHandoffOutcome::Refused(error)) if error == "elevation_cancelled" => {
                "staged_installer_elevation_cancelled".to_owned()
            }
            Ok(NativeHandoffOutcome::Refused(error)) if error == "elevation_required" => {
                "staged_installer_elevation_required".to_owned()
            }
            Ok(NativeHandoffOutcome::Refused(_)) | Err(_) => {
                "staged_installer_native_handoff_refused".to_owned()
            }
            Ok(NativeHandoffOutcome::Spawned(_)) => unreachable!("spawned is not a failure"),
        }
    }

    /// Opens a staged installer for the user to run, when this shell embeds no
    /// signer identity at all — an unsigned developer build.
    ///
    /// The pinned-signature path cannot exist here: there is no publisher to
    /// pin. What CAN be proven is that the bytes on disk are exactly the bytes
    /// the dev feed announced (size and SHA-512, both re-read from the file
    /// now, not trusted from the download record), that the record is a
    /// ready dev-channel record, and that the file sits inside the staging
    /// root. The installer is then handed to the OS as an ordinary program
    /// launch; Windows shows its own prompt and the user completes the
    /// install. This is the only path that shows the installer's own UI; the
    /// silent dev installs are `install_unsigned_dev` (`/S /R`, relaunches) and,
    /// owner 10 Oct 2026, `install_on_quit_with` (`/S` after quit, no relaunch).
    fn open_unsigned_dev(&self, version: &str) -> Value {
        self.open_unsigned_dev_with_spawn(version, installer_launch::spawn_verified_installer)
    }

    /// CV-015: hashes the staged bytes through the handle that stays locked
    /// until the installer process holds its inherited copy (no `cmd`, no
    /// delayed launch), and refuses a package path a shell or NSIS could misread.
    fn lock_unsigned_installer(
        &self,
        event: &str,
        staged: &StagedInstaller,
        version: &str,
    ) -> Result<installer_launch::VerifiedInstaller, Value> {
        installer_launch::lock_and_verify_staged_installer(staged)
            .and_then(|verified| match installer_launch::is_cmd_safe_path(verified.path()) {
                true => Ok(verified),
                false => Err(installer_launch::INSTALLER_PATH_UNSAFE),
            })
            .map_err(|reason| self.audit_failure(event, Some(staged), version, reason, Value::Null))
    }

    /// The same unsigned open with only its OS process effect injected.
    /// Production always supplies `installer_launch::spawn_verified_installer`.
    fn open_unsigned_dev_with_spawn(
        &self,
        version: &str,
        spawn: impl FnOnce(
            &installer_launch::InstallerLaunch,
            &installer_launch::VerifiedInstaller,
        ) -> std::io::Result<u64>,
    ) -> Value {
        let staged = match resolve_staged_installer(&self.config.user_data_path, version) {
            Ok(staged) => staged,
            Err(reason) => {
                return self.audit_failure(
                    "installer_launch_refused",
                    None,
                    version,
                    reason,
                    Value::Null,
                )
            }
        };
        let verified = match self.lock_unsigned_installer("installer_launch_refused", &staged, version) {
            Ok(verified) => verified,
            Err(answer) => return answer,
        };
        // The installer itself, interactive (no `/S`): the person completes it.
        let launch = installer_launch::InstallerLaunch {
            program: verified.path().to_path_buf(),
            args: Vec::new(),
            install_dir_argument: None,
            compat_layer: None,
            creation_flags: 0,
            liveness_event: None,
        };
        let verification = json!({
            "mode": "sha512_unsigned_dev",
            "checks": { "size": "pass", "sha512": "pass", "authenticode": "not_evaluated" },
            "detail": unpinned_verification_detail(&self.config.current_version, "the OS launches the installer for the user"),
        });
        let reason = unpinned_channel_reason(&self.config.current_version);
        if self
            .audit(PendingAudit {
                event: "installer_launch_authorized",
                staged: Some(&staged),
                version,
                reason: &reason,
                verification: verification.clone(),
                identity: Value::Null,
                process_id: None,
            })
            .is_err()
        {
            return json!({ "ok": false, "error": "staged_installer_audit_write_failed" });
        }
        if let Err(reason) = publisher_allows_installer(&staged) {
            return self.audit_failure("installer_launch_refused", Some(&staged), version, reason, verification);
        }
        let launched = spawn(&launch, &verified);
        drop(verified);
        let process_id = match launched {
            Ok(process_id) => process_id,
            Err(_) => {
                return self.audit_failure(
                    "installer_launch_failed",
                    Some(&staged),
                    version,
                    "installer_launch_spawn_failed",
                    verification,
                );
            }
        };
        let audited = self
            .audit(PendingAudit {
                event: "installer_launch_handed_off",
                staged: Some(&staged),
                version,
                reason: &reason,
                verification: verification.clone(),
                identity: Value::Null,
                process_id: Some(process_id),
            })
            .is_ok();
        let mut response = json!({
            "ok": true,
            "version": version,
            "updaterVerification": verification,
            "handoffIdentity": Value::Null,
            "processId": process_id,
        });
        if !audited {
            response["audited"] = json!(false);
        }
        response
    }

    pub fn open(&self, version: &str) -> Value {
        let _operation = self
            .operation
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if self.config.trusted_signer_pins.is_none() {
            return self.open_unsigned_dev(version);
        }
        let (staged, verifier, trusted) = match self.prepare(version, false) {
            Ok(prepared) => prepared,
            Err(reason) => {
                return self.audit_failure(
                    "installer_launch_refused",
                    None,
                    version,
                    reason,
                    Value::Null,
                )
            }
        };
        if self
            .audit(PendingAudit {
                event: "installer_launch_authorized",
                staged: Some(&staged),
                version,
                reason: "",
                verification: Value::Null,
                identity: Value::Null,
                process_id: None,
            })
            .is_err()
        {
            return json!({ "ok": false, "error": "staged_installer_audit_write_failed" });
        }
        let outcome = execute_native_handoff(
            &staged,
            &verifier,
            &self.config.current_version,
            &trusted,
            HandoffAction::Open,
            false,
            self.config.runner.as_ref(),
        );
        let spawned = match outcome {
            Ok(NativeHandoffOutcome::Spawned(spawned)) => spawned,
            failure => {
                let reason = Self::native_failure_reason(failure);
                return self.audit_failure(
                    "installer_launch_failed",
                    Some(&staged),
                    version,
                    &reason,
                    Value::Null,
                );
            }
        };
        let audited = self
            .audit(PendingAudit {
                event: "installer_launch_handed_off",
                staged: Some(&staged),
                version,
                reason: "",
                verification: spawned.updater_verification.clone(),
                identity: spawned.identity.clone(),
                process_id: Some(spawned.process_id as u64),
            })
            .is_ok();
        let mut response = json!({
            "ok": true,
            "version": version,
            "updaterVerification": spawned.updater_verification,
            "handoffIdentity": spawned.identity,
            "processId": spawned.process_id,
        });
        if !audited {
            response["audited"] = json!(false);
        }
        response
    }

    /// The unsigned dev channel's install: the same silent, self-relaunching
    /// update the signed path performs, minus the Authenticode step no dev
    /// build can pass. "Open installer" put the owner in front of the NSIS
    /// wizard while the app was still running, the wizard aborted on the
    /// revoked provider authority, and a retry was refused (2026-09-02). Here
    /// the shell audits, hands the installer a silent invocation that
    /// relaunches the app (`/S /R`) into the directory this executable runs
    /// from, and exits - the user sees the app close and reopen updated.
    fn install_unsigned_dev(
        &self,
        version: &str,
        rollback: bool,
        disposition: &mut InstallDisposition,
    ) -> Value {
        self.install_unsigned_dev_with_spawn(
            version,
            rollback,
            disposition,
            installer_launch::spawn_verified_installer,
        )
    }

    /// The same unsigned lifecycle with only its OS process effect injected.
    /// Production always supplies `installer_launch::spawn_verified_installer`.
    fn install_unsigned_dev_with_spawn(
        &self,
        version: &str,
        rollback: bool,
        disposition: &mut InstallDisposition,
        spawn: impl FnOnce(
            &installer_launch::InstallerLaunch,
            &installer_launch::VerifiedInstaller,
        ) -> std::io::Result<u64>,
    ) -> Value {
        if rollback {
            return self.audit_failure(
                "rollback_install_refused",
                None,
                version,
                &format!("rollback_unavailable_on_{}", unpinned_channel_reason(&self.config.current_version)),
                Value::Null,
            );
        }
        let staged = match resolve_staged_installer(&self.config.user_data_path, version) {
            Ok(staged) => staged,
            Err(reason) => {
                return self.audit_failure(
                    "install_restart_refused",
                    None,
                    version,
                    reason,
                    Value::Null,
                )
            }
        };
        let verified = match self.lock_unsigned_installer("install_restart_refused", &staged, version) {
            Ok(verified) => verified,
            Err(answer) => return answer,
        };
        let install_dir = std::env::current_exe()
            .ok()
            .and_then(|exe| exe.parent().map(Path::to_path_buf));
        let install_dir_argument = match install_dir
            .as_deref()
            .map(installer_launch::install_dir_argument)
        {
            None => None,
            Some(Ok(argument)) => Some(argument),
            Some(Err(reason)) => {
                return self.audit_failure(
                    "install_restart_refused",
                    Some(&staged),
                    version,
                    reason,
                    Value::Null,
                )
            }
        };
        let launch = installer_launch::InstallerLaunch {
            program: verified.path().to_path_buf(),
            args: vec![
                "/S".to_owned(),
                "/R".to_owned(),
                // PREINSTALL waits for this process to finish its controlled
                // exit before it looks for a running Codevalanche: the job the
                // eight-second `ping` used to do.
                installer_launch::wait_for_process_argument(std::process::id()),
            ],
            install_dir_argument,
            compat_layer: None,
            creation_flags: 0,
            liveness_event: None,
        };
        let verification = json!({
            "mode": "sha512_unsigned_dev",
            "checks": { "size": "pass", "sha512": "pass", "authenticode": "not_evaluated" },
            "detail": unpinned_verification_detail(&self.config.current_version, "silent install relaunches the app"),
        });
        let invocation = match &install_dir {
            Some(dir) => format!("silent_invocation:/S /R /D={}", dir.to_string_lossy()),
            None => "silent_invocation:/S /R".to_owned(),
        };
        if self
            .audit(PendingAudit {
                event: "install_restart_authorized",
                staged: Some(&staged),
                version,
                reason: &format!("{};{invocation}", unpinned_channel_reason(&self.config.current_version)),
                verification: verification.clone(),
                identity: Value::Null,
                process_id: None,
            })
            .is_err()
        {
            return json!({ "ok": false, "error": "staged_installer_audit_write_failed" });
        }
        // No shell quiescence here. The signed path quiesces authorities and
        // the runtime before spawning; on the owner's install that step never
        // returned (audit: install_restart_authorized, then nothing - the app
        // stayed open, 2026-09-02). The dev path starts the installer, which
        // waits for this process (`/WAITPID=`), and leaves through the same
        // controlled exit a window close uses, which stops the sidecar every
        // day without incident.
        if let Err(reason) = publisher_allows_installer(&staged) {
            return self.audit_failure("installer_launch_refused", Some(&staged), version, reason, verification);
        }
        let launched = spawn(&launch, &verified);
        drop(verified);
        let process_id = match launched {
            Ok(process_id) => process_id,
            Err(_) => {
                let response = self.audit_failure(
                    "installer_spawn_failed",
                    Some(&staged),
                    version,
                    "installer_launch_spawn_failed",
                    verification,
                );
                // This path did not quiesce explicitly, but exit has become
                // one-way. A returning exit callback must not reopen admission.
                *disposition = InstallDisposition::ExitRequested;
                (self.config.exit)();
                return response;
            }
        };
        let audited = self
            .audit(PendingAudit {
                event: "installer_spawned",
                staged: Some(&staged),
                version,
                reason: &invocation,
                verification: verification.clone(),
                identity: Value::Null,
                process_id: Some(process_id),
            })
            .is_ok();
        *disposition = InstallDisposition::ExitRequested;
        (self.config.exit)();
        json!(receipt_view::InstallMetadata {
            ok: true,
            version,
            audited,
            updater_verification: &verification,
            handoff_identity: &Value::Null,
            process_id,
        })
    }

    pub fn install(&self, version: &str, rollback: bool) -> Value {
        self.install_with_disposition(version, rollback).response
    }

    pub(crate) fn install_with_disposition(
        &self,
        version: &str,
        rollback: bool,
    ) -> InstallAttemptOutcome {
        let _operation = self
            .operation
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let mut disposition = InstallDisposition::RuntimeIntact;
        let response = self.install_tracked(version, rollback, &mut disposition);
        InstallAttemptOutcome {
            response,
            disposition,
        }
    }

    fn install_tracked(
        &self,
        version: &str,
        rollback: bool,
        disposition: &mut InstallDisposition,
    ) -> Value {
        if self.config.trusted_signer_pins.is_none() {
            return self.install_unsigned_dev(version, rollback, disposition);
        }
        let refusal_event = if rollback {
            "rollback_install_refused"
        } else {
            "install_restart_refused"
        };
        let (staged, verifier, trusted) = match self.prepare(version, rollback) {
            Ok(prepared) => prepared,
            Err(reason) => {
                return self.audit_failure(refusal_event, None, version, reason, Value::Null)
            }
        };
        let authorization_event = if rollback {
            "rollback_install_authorized"
        } else {
            "install_restart_authorized"
        };
        let invocation = "silent_invocation:/S --force-run";
        let baseline_reason = if rollback {
            "rollback_baseline_not_applicable"
        } else {
            write_rollback_baseline(
                &self.config.user_data_path,
                &self.config.current_version,
                version,
                &trusted,
                &(self.config.clock)(),
            )
        };
        let authorization_reason = format!("{invocation};{baseline_reason}");
        if self
            .audit(PendingAudit {
                event: authorization_event,
                staged: Some(&staged),
                version,
                reason: &authorization_reason,
                verification: Value::Null,
                identity: Value::Null,
                process_id: None,
            })
            .is_err()
        {
            return json!({ "ok": false, "error": "staged_installer_audit_write_failed" });
        }
        *disposition = InstallDisposition::Unknown;
        if let Err(failure) = (self.config.quiesce)() {
            let reason = match failure {
                QuiesceFailure::BeforeShutdown(reason) => {
                    *disposition = InstallDisposition::RuntimeIntact;
                    reason
                }
                QuiesceFailure::ShutdownInProgress => {
                    // The other caller owns Quit. Keep mutations sealed and let it finish.
                    *disposition = InstallDisposition::Unknown;
                    "update_shutdown_already_in_progress".to_owned()
                }
                QuiesceFailure::AfterShutdown(reason) => {
                    *disposition = InstallDisposition::ExitRequested;
                    reason
                }
            };
            let event = if rollback {
                "rollback_install_aborted"
            } else {
                "install_restart_aborted"
            };
            let response = self.audit_failure(event, Some(&staged), version, &reason, Value::Null);
            if *disposition == InstallDisposition::ExitRequested { (self.config.exit)(); }
            return response;
        }
        *disposition = InstallDisposition::Quiesced;
        let outcome = execute_native_handoff(
            &staged,
            &verifier,
            &self.config.current_version,
            &trusted,
            HandoffAction::Install,
            rollback,
            self.config.runner.as_ref(),
        );
        let spawned = match outcome {
            Ok(NativeHandoffOutcome::Spawned(spawned)) => spawned,
            failure => {
                let reason = Self::native_failure_reason(failure);
                let response = self.audit_failure(
                    "installer_spawn_failed",
                    Some(&staged),
                    version,
                    &reason,
                    Value::Null,
                );
                // Quiescence already stopped shell-owned authorities/runtime.
                // A native refusal, timeout, cancellation, or pending receipt
                // cannot return to a live-looking but dead Studio. Exit through
                // the same controlled recovery path startup reconciliation uses.
                *disposition = InstallDisposition::ExitRequested;
                (self.config.exit)();
                return response;
            }
        };
        let audited = self
            .audit(PendingAudit {
                event: "installer_spawned",
                staged: Some(&staged),
                version,
                reason: invocation,
                verification: spawned.updater_verification.clone(),
                identity: spawned.identity.clone(),
                process_id: Some(spawned.process_id as u64),
            })
            .is_ok();
        *disposition = InstallDisposition::ExitRequested;
        (self.config.exit)();
        json!(receipt_view::InstallMetadata {
            ok: true,
            version,
            audited,
            updater_verification: &spawned.updater_verification,
            handoff_identity: &spawned.identity,
            process_id: u64::from(spawned.process_id),
        })
    }
}

#[path = "update_handoff_installer_launch.rs"]
pub(crate) mod installer_launch;
#[path = "update_handoff_install_on_quit.rs"]
mod install_on_quit;
#[path = "update_handoff_release_identity.rs"]
mod release_identity;
#[cfg(test)]
#[path = "update_handoff_install_on_quit_tests.rs"]
mod install_on_quit_tests;
#[cfg(test)]
#[path = "update_handoff_installer_launch_tests.rs"]
mod installer_launch_tests;
#[cfg(test)]
#[path = "update_handoff_verifier_pin_tests.rs"]
mod verifier_pin_tests;

#[cfg(test)]
pub(crate) mod fixtures;

#[cfg(test)]
#[path = "update_handoff_tests.rs"]
mod tests;
