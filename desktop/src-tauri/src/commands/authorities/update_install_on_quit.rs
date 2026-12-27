//! `updates.installOnQuit` (owner, 10 Oct 2026): the verified update installs
//! when the person quits — never during a run, with no relaunch and no
//! elevation prompt. The quit gate ARMS it here; the window-destroyed exit
//! LAUNCHES it once, after the shell's teardown completed (`lib.rs`). What may
//! run at all is decided by `update_handoff_install_on_quit.rs`.

use serde_json::{json, Value};

use super::super::update_handoff::UpdateHandoffAuthority;
use super::{failure, now_ms, UpdateAuthorityImpl, HANDOFF_NOT_PACKAGED};

/// The quit gate arms the install moments before the window closes; an arm the
/// exit did not follow within a minute is not used later.
const QUIT_INSTALL_TTL_MS: u128 = 60_000;
/// The quit gate reported why it armed nothing; the reason is in main.log.
pub(crate) const INSTALL_ON_QUIT_NOT_ARMED: &str = "update_install_on_quit_not_armed";

/// What the quit gate armed.
pub(super) struct QuitInstall {
    version: String,
    /// A fresh native/global idle census sealed this exact admission cut.
    pub(super) freeze: String,
    armed_at_ms: u128,
}

impl UpdateAuthorityImpl {
    /// `updates.installOnQuit` (owner, 10 Oct 2026): the verified update
    /// installs when the person quits — never during a run, with no relaunch
    /// and no elevation prompt. The quit gate arms only while all work is idle; the
    /// window-destroyed exit launches it after the shell's own teardown
    /// (`launch_install_on_quit`, `lib.rs`). Arming launches nothing, and a
    /// refusal leaves the update staged for "Restart to update".
    ///
    /// Live bug #38: an arm that did not happen used to leave no trace. The
    /// quit gate's own reason (`skipped`) and the shell's refusal are now
    /// written to main.log. `check` answers whether this version could install
    /// at quit at all, without arming or auditing, so About and the sidebar
    /// promise it only when it can happen (`update_install_on_quit_elevation_required`
    /// and the once-per-version bound send the person to "Restart to update").
    pub(super) fn arm_install_on_quit(&self, request: &Value) -> Value {
        if let Some(reason) = request.get("skipped").and_then(Value::as_str) {
            crate::logging::info("update install on quit not armed", Some(json!({ "reason": reason })));
            return failure(INSTALL_ON_QUIT_NOT_ARMED);
        }
        if request.get("check").and_then(Value::as_bool) == Some(true) {
            return self.check_install_on_quit_at(request, |handoff, version| {
                handoff.check_install_on_quit(version)
            });
        }
        let answer = self.arm_install_on_quit_at(request, now_ms(), |handoff, version| {
            handoff.admit_install_on_quit(version)
        });
        if answer.get("ok").and_then(Value::as_bool) != Some(true) {
            crate::logging::info(
                "update install on quit not armed",
                Some(json!({ "reason": answer.get("error").cloned().unwrap_or(Value::Null) })),
            );
        }
        answer
    }

    /// Whether the staged version could install at quit; arms nothing.
    pub(crate) fn check_install_on_quit_at(
        &self,
        request: &Value,
        check: impl FnOnce(&UpdateHandoffAuthority, &str) -> Result<(), &'static str>,
    ) -> Value {
        let Some(version) = self.request_version(request) else {
            return failure("staged_installer_version_invalid");
        };
        let Some(handoff) = self.handoff() else {
            return failure(HANDOFF_NOT_PACKAGED);
        };
        match check(handoff, version) {
            Ok(()) => json!(super::outcome_view::QuitAvailable { ok: true, version, available: true }),
            Err(reason) => failure(reason),
        }
    }

    pub(crate) fn arm_install_on_quit_at(
        &self,
        request: &Value,
        now_ms: u128,
        admit: impl FnOnce(&UpdateHandoffAuthority, &str) -> Result<(), Value>,
    ) -> Value {
        // A new quit answer replaces any earlier arm, refused or not.
        let previous = self
            .quit_install
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner).take();
        if let Some(previous) = previous {
            let _ = self.thaw_backend_freeze(&previous.freeze, super::super::update_handoff::InstallDisposition::RuntimeIntact);
        }
        let Some(version) = self.request_version(request) else {
            return failure("staged_installer_version_invalid");
        };
        let Some(handoff) = self.handoff() else {
            return failure(HANDOFF_NOT_PACKAGED);
        };
        if let Err(refusal) = self.install_on_quit_activity_allows(false) {
            return failure(refusal);
        }
        let epoch = match self.authorize_restart_consent(request, version, false) {
            Ok((epoch, _)) => epoch, Err(error) => return error,
        };
        let freeze = match self.begin_backend_freeze(epoch) {
            Ok(freeze) => freeze, Err(error) => return error,
        };
        if let Err(error) = self.prepare_idle_seal(&freeze) {
            let _ = self.thaw_backend_freeze(&freeze, super::super::update_handoff::InstallDisposition::RuntimeIntact);
            return error;
        }
        if let Err(refusal) = admit(handoff, version) {
            let _ = self.thaw_backend_freeze(&freeze, super::super::update_handoff::InstallDisposition::RuntimeIntact);
            return refusal;
        }
        if let Err(error) = self.validate_idle_seal(&freeze) {
            let _ = self.thaw_backend_freeze(&freeze, super::super::update_handoff::InstallDisposition::RuntimeIntact);
            return error;
        }
        *self
            .quit_install
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(QuitInstall {
            version: version.to_owned(),
            freeze,
            armed_at_ms: now_ms,
        });
        json!(super::outcome_view::QuitArmed { ok: true, version, armed: true })
    }

    /// Ordinary quit choices never authorize interruption for an update.
    fn install_on_quit_activity_allows(&self, _quit_confirmed: bool) -> Result<(), &'static str> {
        let activity = self
            .activity
            .lock()
            .map_err(|_| "update_activity_unavailable")?;
        if activity.quiescing {
            return Err("update_restart_quiescing");
        }
        let snapshot = Self::aggregate_activity(&activity).ok_or("update_activity_unavailable")?;
        if snapshot["activeTaskCount"].as_u64() == Some(0) {
            Ok(())
        } else {
            Err("update_install_on_quit_activity_running")
        }
    }

    /// The window-destroyed exit, after its teardown completed: launches the
    /// armed install at most once. Never reached from the renderer.
    pub(crate) fn launch_install_on_quit(&self) -> Value {
        self.launch_install_on_quit_at(now_ms(), |handoff, version| handoff.install_on_quit(version))
    }

    pub(crate) fn launch_install_on_quit_at(
        &self,
        now_ms: u128,
        launch: impl FnOnce(&UpdateHandoffAuthority, &str) -> Value,
    ) -> Value {
        let not_launched = |reason: &str| json!({ "launched": false, "reason": reason });
        let Some(armed) = self
            .quit_install
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .take()
        else {
            return not_launched("not_armed");
        };
        if now_ms.saturating_sub(armed.armed_at_ms) > QUIT_INSTALL_TTL_MS {
            let _ = self.thaw_backend_freeze(&armed.freeze, super::super::update_handoff::InstallDisposition::RuntimeIntact);
            return not_launched("arm_expired");
        }
        let Some(handoff) = self.handoff() else {
            return not_launched(HANDOFF_NOT_PACKAGED);
        };
        // The Node process intentionally ended in teardown. The held native
        // seal proves no new native/queue/worker admission escaped since ARM;
        // actual native epoch/generation/aggregate are checked again here.
        if let Err(refusal) = self.validate_idle_seal(&armed.freeze) {
            let _ = self.thaw_backend_freeze(&armed.freeze, super::super::update_handoff::InstallDisposition::RuntimeIntact);
            return not_launched(refusal["error"].as_str().unwrap_or("update_activity_unavailable"));
        }
        let answer = launch(handoff, &armed.version);
        if answer.get("ok").and_then(Value::as_bool) == Some(true) {
            json!({
                "launched": true,
                "version": armed.version,
                "processId": answer.get("processId").cloned().unwrap_or(Value::Null),
            })
        } else {
            let _ = self.thaw_backend_freeze(&armed.freeze, super::super::update_handoff::InstallDisposition::RuntimeIntact);
            not_launched(
                answer
                    .get("error")
                    .and_then(Value::as_str)
                    .unwrap_or("update_install_on_quit_failed"),
            )
        }
    }
}
