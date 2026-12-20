//! Native/global application-update census under the existing admission cut.
use serde_json::{json, Value};
use std::time::Duration;
use super::{failure,idle,RestartConsent,UpdateAuthorityImpl};

impl UpdateAuthorityImpl {
    pub(super) fn read_global_idle(&self) -> Result<Value, &'static str> {
        let observer = self.global_idle_observer.lock().map_err(|_| idle::UNKNOWN)?.clone().ok_or(idle::UNKNOWN)?;
        observer()
    }

    pub(super) fn require_global_idle(&self) -> Result<(), Value> {
        self.read_global_idle().and_then(|value| idle::require_idle(&value)).map_err(failure)
    }

    pub(super) fn authorize_restart_consent(
        &self,
        request: &Value,
        version: &str,
        rollback: bool,
    ) -> Result<(u64, RestartConsent), Value> {
        let activity = self
            .activity
            .lock()
            .map_err(|_| failure("update_activity_unavailable"))?;
        if activity.quiescing {
            return Err(failure("update_restart_quiescing"));
        }
        let snapshot = Self::aggregate_activity(&activity)
            .ok_or_else(|| failure("update_activity_unavailable"))?;
        if snapshot["activeTaskCount"].as_u64() != Some(0) {
            return Err(json!({"ok":false,"error":idle::BUSY,"observation":self.issue_observation(version,rollback,&snapshot)}));
        }
        let epoch = activity.epoch;
        drop(activity);
        let _ = request; // Acknowledgement/quit/developer flags are not idle authority.
        self.require_global_idle()?;
        let activity = self.activity.lock().map_err(|_| failure(idle::UNKNOWN))?;
        if activity.quiescing || activity.epoch != epoch {
            return Err(failure("update_activity_epoch_changed"));
        }
        Ok((epoch, RestartConsent::NothingRunning))
    }

    pub(super) fn prepare_idle_seal(&self, freeze: &str) -> Result<(), Value> {
        // The fresh global census happens only after native admission froze.
        // Queue/worker publication must reserve the same native admission cut.
        {
            let state = self.activity.lock().map_err(|_| failure(idle::UNKNOWN))?;
            if !state.quiescing || !state.backend_freeze.as_ref().is_some_and(|cut|
                cut.id == freeze && cut.generation == state.backend.generation && !cut.handoff_started)
                || state.backend.outstanding() != 0 || !Self::aggregate_activity(&state)
                    .is_some_and(|snapshot| snapshot["activeTaskCount"].as_u64() == Some(0)) {
                return Err(failure(idle::BUSY));
            }
        }
        self.require_global_idle()?;
        // Never read global idle before draining a pre-cut publication, then
        // wait for that publication using an older empty census.
        self.seal_backend_freeze(freeze, Duration::ZERO)?;
        self.validate_idle_seal(freeze)
    }

    pub(super) fn validate_idle_seal(&self, freeze: &str) -> Result<(), Value> {
        let state = self.activity.lock().map_err(|_| failure(idle::UNKNOWN))?;
        if !state.quiescing || !state.backend_freeze.as_ref().is_some_and(|cut|
            cut.id == freeze && (cut.generation == state.backend.generation
                || cut.retired_generation && state.backend.generation.is_none()) && cut.handoff_started
                && cut.sealed_epoch == Some(state.epoch))
            || state.backend.outstanding() != 0 || !Self::aggregate_activity(&state)
                .is_some_and(|snapshot| snapshot["activeTaskCount"].as_u64() == Some(0)) {
            return Err(failure("update_backend_freeze_stale"));
        }
        Ok(())
    }
}
