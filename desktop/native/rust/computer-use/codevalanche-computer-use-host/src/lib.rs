// Lot G — G3 (SEC-05): one table of what an agent may open and control.
mod app_policy;
// CU-W05 (M-CU::F12): approvals bound to the executable's content, deny wins.
mod application_identity;
mod backend;
pub mod control;
mod grants;
#[cfg(windows)]
mod input;
#[cfg(windows)]
mod input_ownership;
#[cfg(target_os = "macos")]
mod macos;
// The NDJSON transport the stdio host and the tests drive the host through.
mod ndjson;
mod ownership;
#[cfg(windows)]
mod ownership_platform;
// CU-W07 (M-CU::UX05): which actions yield to the person, and the refusal.
mod person_yield;
#[cfg(any(windows, test))]
mod screenshot_pixels;
#[cfg(windows)]
mod windows;
#[cfg(any(windows, test))]
mod windows_coordinates;
#[cfg(windows)]
mod windows_input_monitor;
#[cfg(windows)]
mod windows_input_state;
#[cfg(windows)]
mod windows_screenshot;

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;

use codevalanche_computer_use_protocol::{
    Application, ApplicationIdentity, CapabilitySnapshot, ComputerUseAction, ComputerUseError,
    ComputerUseErrorCode, ComputerUseResponse, ComputerUseSession, ControlTier, Observation,
    StopReason, Target,
};
use person_yield::{contends_with_person, human_intervened};

pub use application_identity::{
    file_content_digest, windows_application_identity, windows_identity_for_executable,
    windows_path_digest,
};
pub use backend::{BackendObservation, ComputerUseBackend, UnavailableBackend};
pub use codevalanche_computer_use_protocol::{ApplicationRule, GrantDecision, GrantScope};
pub use control::{
    ControlAppliedState, ControlOwner, ControlRequest, ControlScope, ControlSnapshot,
    ControlTicket, EffectPermit, NativeControl, OwnedInputCleanup, StopAck,
};
pub use grants::{
    rollback_deny_grant_id, ComputerUseGrantStore, GrantAuthorization, ROLLBACK_DENY_GRANT_PREFIX,
};
#[cfg(target_os = "macos")]
pub use macos::{validate_macos_key_chord, MacCoordinateSpace, MacTargetIdentity, MacosBackend};
pub use ndjson::{read_request_line, run_ndjson, run_ndjson_with_emergency_stop, write_host_events};
pub use ownership::{InterruptMarker, InterruptionRegistry, MachineLease, MachineOwner};
#[cfg(windows)]
pub use windows::{
    acquire_foreground_with_retry, bring_window_to_front, ensure_process_dpi_awareness,
    is_process_per_monitor_dpi_aware, model_screenshot_size, resolve_before_foreground,
    validate_windows_key_chord, verify_foreground_target, ForegroundIdentity,
    WindowCoordinateSpace, WindowsBackend, FOREGROUND_SETTLE_ATTEMPTS, MODEL_SCREENSHOT_MAX_EDGE,
    MODEL_SCREENSHOT_MAX_PIXELS,
};

#[derive(Clone, Debug, PartialEq)]
pub struct ActionOutcome {
    pub observation: Observation,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct CleanupRetryOutcome {
    pub finalized_session_ids: Vec<String>,
    pub remaining_stopping_sessions: usize,
    pub cleanup_confirmed: bool,
}

#[derive(Clone, Debug)]
struct HostSession {
    session: ComputerUseSession,
    grant_id: String,
    identity: ApplicationIdentity,
    latest_observation_id: Option<String>,
    /// CU-W07 (M-CU::UX05): the person's input counter read just before the
    /// latest observation was captured.
    observation_human_epoch: Option<u64>,
}

pub struct ComputerUseHost<B: ComputerUseBackend> {
    backend: B,
    grants: ComputerUseGrantStore,
    interruptions: InterruptionRegistry,
    lease_root: Option<PathBuf>,
    machine_lease: Option<MachineLease>,
    process_started_at_ms: u64,
    next_id: u64,
    host_epoch: Option<String>,
    control: NativeControl,
    control_owner: Option<ControlTicket>,
    sessions: HashMap<String, HostSession>,
    stopping_sessions: HashSet<String>,
    stopping_reasons: HashMap<String, StopReason>,
    cleanup_unconfirmed: bool,
    policy_persisted: bool,
    host_events: Vec<ComputerUseResponse>,
}

/// An application name compared without letter case or a final ".exe".
fn app_name_key(name: &str) -> String {
    let lower = name.trim().to_lowercase();
    lower
        .strip_suffix(".exe")
        .map(str::to_owned)
        .unwrap_or(lower)
}

impl<B: ComputerUseBackend> ComputerUseHost<B> {
    pub fn new(backend: B, grants: ComputerUseGrantStore) -> Self {
        let mut epoch = [0u8; 32];
        // No clock/PID fallback: a host without OS entropy cannot admit sessions.
        let host_epoch = getrandom::fill(&mut epoch)
            .ok()
            .map(|()| epoch.iter().map(|byte| format!("{byte:02x}")).collect());
        let control = NativeControl::new(host_epoch.clone().unwrap_or_default(), || {
            OwnedInputCleanup::Unavailable
        });
        Self {
            backend,
            grants,
            interruptions: InterruptionRegistry::default(),
            lease_root: None,
            machine_lease: None,
            process_started_at_ms: current_time_millis(),
            next_id: 1,
            host_epoch,
            control,
            control_owner: None,
            sessions: HashMap::new(),
            stopping_sessions: HashSet::new(),
            stopping_reasons: HashMap::new(),
            cleanup_unconfirmed: false,
            policy_persisted: true,
            host_events: Vec::new(),
        }
    }

    pub fn with_lease_root(mut self, lease_root: PathBuf) -> Self {
        self.lease_root = Some(lease_root);
        self
    }

    /// Install the same port exported by the backend before dispatching work.
    pub fn with_control_port(mut self, control: NativeControl) -> Self {
        assert!(self.sessions.is_empty() && self.control_owner.is_none());
        self.host_epoch = Some(control.host_epoch().to_owned());
        self.control = control;
        self
    }

    pub fn control_port(&self) -> NativeControl {
        self.control.clone()
    }

    pub fn capabilities(&self) -> Result<CapabilitySnapshot, ComputerUseError> {
        self.backend.capabilities()
    }

    pub fn list_apps(&mut self) -> Result<Vec<Application>, ComputerUseError> {
        self.backend.list_apps()
    }

    /// `app_id` is the id `list_apps` gives. A model often passes the app's
    /// name instead ("notepad"); when no app has that id, the windows of the
    /// app listed under that name (letter case and a final ".exe" ignored)
    /// are returned instead of an empty list.
    pub fn list_windows(&mut self, app_id: Option<&str>) -> Result<Vec<Target>, ComputerUseError> {
        let windows = self.backend.list_windows(app_id)?;
        let Some(filter) = app_id else {
            return Ok(windows);
        };
        if !windows.is_empty() {
            return Ok(windows);
        }
        let apps = self.backend.list_apps()?;
        if apps.iter().any(|app| app.id == filter) {
            return Ok(windows);
        }
        let wanted = app_name_key(filter);
        Ok(apps
            .into_iter()
            .filter(|app| app_name_key(&app.display_name) == wanted)
            .flat_map(|app| app.windows)
            .collect())
    }

    pub fn launch_app(&mut self, app_id: &str) -> Result<(), ComputerUseError> {
        // Lot G — G3 (SEC-05): starting another copy of a running app obeys
        // what `open_app` and the control tiers obey, whatever the backend: the
        // app table (by the name the app is listed under), the built-in
        // "never controlled" tier, and a person's "Never allow" rule.
        let application = self
            .backend
            .list_apps()?
            .into_iter()
            .find(|application| application.id == app_id)
            .ok_or_else(target_not_found)?;
        if let Some(ticket) = self.control_owner.as_ref() {
            ticket.check()?;
        }
        let never_controlled = application
            .windows
            .iter()
            .any(|window| window.control_tier == ControlTier::Denied);
        let denied_by_person =
            self.grants
                .authorize("launch", &application.identity, ControlTier::Full, "launch")
                == GrantAuthorization::Denied;
        if never_controlled
            || denied_by_person
            || !app_policy::may_open_by_name(&application.display_name)
            || !app_policy::may_open_by_name(&application.identity.canonical_id)
        {
            return Err(app_policy::refused_launch(&application.display_name));
        }
        self.backend.launch_app(app_id)
    }

    pub fn open_app(&mut self, name: &str) -> Result<String, ComputerUseError> {
        if let Some(ticket) = self.control_owner.as_ref() {
            ticket.check()?;
        }
        self.backend.open_app(name)
    }

    fn request_effect<T>(
        &mut self,
        run_id: &str,
        turn_id: &str,
        operation: impl FnOnce(&mut Self) -> Result<T, ComputerUseError>,
    ) -> Result<T, ComputerUseError> {
        let transient = self.control_owner.is_none();
        if transient {
            let owner = self.control.begin_owner(run_id, turn_id).map_err(|error| {
                let snapshot = self.control.snapshot();
                if snapshot.admission_closed && snapshot.owner.is_none() {
                    stopped_by_person_error()
                } else {
                    error
                }
            })?;
            self.control_owner = Some(owner);
        }
        let ticket = self.control_owner.clone().ok_or_else(owned_cleanup_error)?;
        let owner = self
            .control
            .snapshot()
            .owner
            .ok_or_else(owned_cleanup_error)?;
        if owner.run_id != run_id || owner.turn_id != turn_id {
            return Err(session_not_found());
        }
        let effect = self.control.begin_effect(&ticket)?;
        let result = operation(self);
        if result.is_ok() {
            effect.complete();
        } else {
            effect.unknown();
        }
        self.check_emergency_barrier()?;
        if transient {
            self.try_cleanup()?;
            self.finish_control_owner()?;
        }
        result
    }

    pub fn list_rules(&self) -> Vec<ApplicationRule> {
        self.grants.rules()
    }

    pub fn upsert_rule(
        &mut self,
        rule: ApplicationRule,
    ) -> Result<ApplicationRule, ComputerUseError> {
        self.grants.upsert(rule.clone())?;
        self.persist_changed_policy()?;
        Ok(rule)
    }

    pub fn revoke_rule(
        &mut self,
        grant_id: &str,
        revoked_at_ms: u64,
    ) -> Result<(), ComputerUseError> {
        if !self.grants.revoke(grant_id, revoked_at_ms) {
            return Err(ComputerUseError::new(
                ComputerUseErrorCode::TargetNotFound,
                "The Computer Use application rule does not exist.",
                false,
            ));
        }
        self.persist_changed_policy()
    }

    pub fn begin_session(
        &mut self,
        run_id: &str,
        turn_id: &str,
        app_id: &str,
        window_id: &str,
        grant_id: &str,
    ) -> Result<ComputerUseSession, ComputerUseError> {
        self.begin_session_with_access(run_id, turn_id, app_id, window_id, grant_id, false)
    }

    /// CU2-24n (Maintainer, 24 Nov 2026): a run in Full access may also control
    /// Codevalanche's own window; in a mode that asks for approvals it stays
    /// off limits, so an agent can never press its own Allow.
    pub fn begin_session_with_access(
        &mut self,
        run_id: &str,
        turn_id: &str,
        app_id: &str,
        window_id: &str,
        grant_id: &str,
        full_access: bool,
    ) -> Result<ComputerUseSession, ComputerUseError> {
        self.retry_stopping_cleanup().map_err(|_|ComputerUseError::new(ComputerUseErrorCode::Unavailable,
            "computer_use_owned_input_cleanup_unconfirmed: Release any held key or mouse button and return to the interactive desktop. Cleanup must be confirmed before starting another session.",false))?;
        if !self.sessions.is_empty() || self.control_owner.is_some() {
            return Err(ComputerUseError::new(
                ComputerUseErrorCode::SessionBusy,
                "Native Computer Use still owns a session or unresolved admission.",
                true,
            ));
        }
        let ticket = self.control.begin_owner(run_id, turn_id).map_err(|error| {
            let snapshot=self.control.snapshot();
            if snapshot.admission_closed&&snapshot.owner.is_none() {
                ComputerUseError::new(ComputerUseErrorCode::AppApprovalRequired,
                    "Computer Use was stopped. Fresh approval is required before another session can start.",false)
            } else {error}
        })?;
        self.control_owner = Some(ticket.clone());
        let result = self.begin_session_admitted(
            run_id,
            turn_id,
            app_id,
            window_id,
            grant_id,
            full_access,
            &ticket,
        );
        if result.is_err() {
            if ticket.check().is_err() {
                self.poll_emergency_stop();
            } else if self.control.finish_owner(&ticket).is_ok() {
                self.control_owner = None;
            }
        }
        result
    }

    #[expect(clippy::too_many_arguments, reason = "The wire request's fields, the run's access and the admission ticket, passed through once.")]
    fn begin_session_admitted(
        &mut self,
        run_id: &str,
        turn_id: &str,
        app_id: &str,
        window_id: &str,
        grant_id: &str,
        full_access: bool,
        ticket: &ControlTicket,
    ) -> Result<ComputerUseSession, ComputerUseError> {
        self.assert_policy_persisted()?;
        self.assert_host_epoch()?;
        if !self.sessions.is_empty() {
            return Err(ComputerUseError::new(
                ComputerUseErrorCode::SessionBusy,
                "This Computer Use host already owns an active session.",
                true,
            ));
        }
        let application = self
            .backend
            .list_apps()?
            .into_iter()
            .find(|application| application.id == app_id)
            .ok_or_else(target_not_found)?;
        ticket.check()?;
        let mut target = self
            .backend
            .list_windows(Some(app_id))?
            .into_iter()
            .find(|target| target.id == window_id && target.app_id == app_id)
            .ok_or_else(target_not_found)?;
        ticket.check()?;
        if full_access
            && target.control_tier == ControlTier::Denied
            && app_policy::is_codevalanche_only(&application.display_name)
        {
            // CU2-24n: Full access lifts only Codevalanche's own block;
            // password managers and system settings stay refused.
            target.control_tier = ControlTier::Full;
        }
        if target.control_tier == ControlTier::Denied {
            // A built-in blocked app is refused before the grant store is even
            // asked. It used to fall through as "approval required", so the
            // user was shown an Allow button that wrote a rule no request could
            // ever match, and the same card came back.
            if app_policy::is_codevalanche_only(&application.display_name) {
                return Err(ComputerUseError::new(
                    ComputerUseErrorCode::TargetDenied,
                    "An agent controls Codevalanche's own window only in Full access. Ask the \
                     user to switch this conversation to Full access if it is needed.",
                    false,
                ));
            }
            return Err(ComputerUseError::new(
                ComputerUseErrorCode::TargetDenied,
                format!(
                    "Codevalanche never lets an agent control {}. It is on the built-in list of \
                     apps that stay off limits (password managers and system security or \
                     settings apps).",
                    application.display_name
                ),
                false,
            ));
        }
        let id = self.mint_id("session")?;
        match self
            .grants
            .authorize(grant_id, &application.identity, target.control_tier, run_id)
        {
            GrantAuthorization::Allowed => {}
            GrantAuthorization::Denied => {
                return Err(ComputerUseError::new(
                    ComputerUseErrorCode::TargetDenied,
                    "Codevalanche denies Computer Use access to this application.",
                    false,
                ));
            }
            GrantAuthorization::Missing => {
                return Err(ComputerUseError::new(
                    ComputerUseErrorCode::AppApprovalRequired,
                    "Computer Use requires approval for this application.",
                    true,
                ));
            }
        }
        if self.machine_lease.is_none() {
            if let Some(root) = self.lease_root.clone() {
                let owner = MachineOwner {
                    pid: std::process::id(),
                    process_started_at_ms: self.process_started_at_ms,
                    run_id: run_id.to_owned(),
                    session_id: id.clone(),
                    nonce: self.mint_id("lease")?,
                };
                self.machine_lease = Some(MachineLease::acquire(&root, owner)?);
            }
        }
        let session = ComputerUseSession {
            id: id.clone(),
            run_id: run_id.to_owned(),
            turn_id: turn_id.to_owned(),
            target,
            started_at_ms: current_time_millis(),
        };
        self.control.bind_session(ticket, &id)?;
        self.sessions.insert(
            id,
            HostSession {
                session: session.clone(),
                grant_id: grant_id.to_owned(),
                identity: application.identity,
                latest_observation_id: None,
                observation_human_epoch: None,
            },
        );
        Ok(session)
    }

    pub fn observe(&mut self, session_id: &str) -> Result<Observation, ComputerUseError> {
        self.check_emergency_barrier()?;
        self.revalidate_session(session_id)?;
        // The capture renumbers the live elements before it can fail, so the
        // previous frame's indices are void from here on.
        let session = self.session_mut(session_id)?;
        session.latest_observation_id = None;
        session.observation_human_epoch = None;
        let target = session.session.target.clone();
        let human_epoch = self.backend.human_input_epoch();
        let observation = self.capture_observation(&target)?;
        self.check_emergency_barrier()?;
        let session = self.session_mut(session_id)?;
        session.latest_observation_id = Some(observation.id.clone());
        session.observation_human_epoch = human_epoch;
        Ok(observation)
    }

    pub fn act(
        &mut self,
        session_id: &str,
        target_id: &str,
        observation_id: &str,
        actions: Vec<ComputerUseAction>,
    ) -> Result<ActionOutcome, ComputerUseError> {
        self.retry_stopping_cleanup()?;
        self.check_emergency_barrier()?;
        self.revalidate_session(session_id)?;
        if actions.is_empty() || actions.len() > 16 {
            return Err(ComputerUseError::new(
                ComputerUseErrorCode::RequestInvalid,
                "An action batch must contain between 1 and 16 actions.",
                false,
            ));
        }
        for action in &actions {
            action.validate()?;
        }

        let (run_id, turn_id) = {
            let session = self.session(session_id)?;
            (
                session.session.run_id.clone(),
                session.session.turn_id.clone(),
            )
        };
        self.interruptions.assert_active(&run_id, &turn_id)?;

        let (target, observed_human_epoch) = {
            let session = self.session_mut(session_id)?;
            if session.session.target.id != target_id {
                return Err(ComputerUseError::new(
                    ComputerUseErrorCode::TargetChanged,
                    "The action target does not match the approved session target.",
                    false,
                ));
            }
            if session.latest_observation_id.as_deref() != Some(observation_id) {
                return Err(ComputerUseError::new(
                    ComputerUseErrorCode::ObservationStale,
                    "The action was derived from a stale Computer Use observation.",
                    true,
                ));
            }
            session.latest_observation_id = None;
            (
                session.session.target.clone(),
                session.observation_human_epoch.take(),
            )
        };

        // Reject unsupported text before an earlier click or selection change.
        for action in &actions {
            match action {
                ComputerUseAction::Type { text } => self.backend.preflight_text(&target, text)?,
                ComputerUseAction::SetValue { element_index, value } => {
                    self.backend.preflight_set_value(&target, *element_index, value)?
                }
                _ => {}
            }
        }
        for action in actions.iter().skip(1) {
            if let ComputerUseAction::Press { keys } = action {
                self.backend.preflight_keys(&target, keys)?;
            }
        }
        // Once a write has a follow-up, the whole sequence (including
        // a final Invoke) belongs to one form. An independent background
        // action or a final standalone write keeps its usual semantics.
        let form = actions.windows(2).any(|pair| matches!(pair[0], ComputerUseAction::SetValue { .. }));
        for (index, action) in actions.iter().enumerate() {
            self.check_emergency_barrier()?;
            // CU-W07 (M-CU::UX05): the person pressed a key or a button after
            // the screenshot this batch was planned from. Yield: nothing more
            // is sent; actions already sent are reported as possibly applied.
            // Only actions that take the foreground or inject input contend
            // with the person; UI Automation Invoke/SetValue work in the
            // background. A multi-field form is one user-visible operation:
            // a person intervening withdraws the remaining steps as well.
            if let Some(observed) = observed_human_epoch.filter(|_| form || contends_with_person(action)) {
                if self.backend.human_input_epoch() != Some(observed) {
                    let error = human_intervened(index);
                    if index == 0 {
                        return Err(error);
                    }
                    return Err(self.after_effect_failure(session_id, error));
                }
            }
            let ticket = self.control_owner.clone().ok_or_else(owned_cleanup_error)?;
            let effect = self.control.begin_effect(&ticket)?;
            match self.backend.act(&target, action) {
                Ok(()) => effect.complete(),
                Err(error) => {
                    effect.unknown();
                    return Err(self.after_effect_failure(session_id, error));
                }
            }
        }
        self.check_emergency_barrier()?;
        let human_epoch = self.backend.human_input_epoch();
        let observation = match self.capture_observation(&target) {
            Ok(observation) => observation,
            Err(error) => {
                return Err(self.after_effect_failure(session_id, error));
            }
        };
        self.check_emergency_barrier()?;
        let session = self.session_mut(session_id)?;
        session.latest_observation_id = Some(observation.id.clone());
        session.observation_human_epoch = human_epoch;
        Ok(ActionOutcome { observation })
    }

    pub fn interrupt_turn(
        &mut self,
        run_id: &str,
        turn_id: &str,
        reason: StopReason,
        interrupted_at_ms: u64,
    ) {
        self.interruptions
            .interrupt(run_id, turn_id, reason, interrupted_at_ms);
        if !self
            .sessions
            .values()
            .any(|session| session.session.run_id == run_id && session.session.turn_id == turn_id)
        {
            return;
        }
        if self.try_cleanup().is_err() {
            let ids: Vec<_> = self
                .sessions
                .iter()
                .filter(|(_, session)| session.session.run_id == run_id)
                .map(|(id, _)| id.clone())
                .collect();
            for id in ids {
                self.mark_stopping(&id, reason);
            }
        }
    }

    pub fn stop_session(
        &mut self,
        session_id: &str,
        reason: StopReason,
    ) -> Result<(), ComputerUseError> {
        let Some(stopped) = self.sessions.get(session_id).cloned() else {
            return Err(session_not_found());
        };
        self.mark_stopping(session_id, reason);
        if reason.withdraws_approval() {
            // Stop means stop: the approval this task was holding goes with the
            // session, so the agent cannot take the app back without asking.
            self.withdraw_run_grants(&[stopped.session.run_id]);
        }
        self.try_cleanup()?;
        self.finish_control_owner()?;
        self.sessions.remove(session_id);
        self.stopping_sessions.remove(session_id);
        self.stopping_reasons.remove(session_id);
        if self.sessions.is_empty() {
            self.machine_lease = None;
        }
        Ok(())
    }

    pub fn shutdown(&mut self) {
        let _ = self.try_shutdown();
    }

    /// Periodic worker-thread port for Sol10. `&mut self` establishes worker
    /// exclusivity; the native authority also confirms effect/cleanup drainage.
    /// This retries only owned releases and never replays an ordinary action.
    pub fn retry_stopping_cleanup(&mut self) -> Result<CleanupRetryOutcome, ComputerUseError> {
        if !self.cleanup_unconfirmed && self.stopping_sessions.is_empty() {
            return Ok(CleanupRetryOutcome::default());
        }
        if !self.control.cleanup_may_retry(self.control_owner.as_ref()) {
            return Err(owned_cleanup_error());
        }
        let reason = self
            .control_owner
            .as_ref()
            .and_then(|owner| self.control.withdrawal_reason(owner.generation));
        let ids: Vec<_> = self.sessions.keys().cloned().collect();
        for id in &ids {
            if self.cleanup_unconfirmed || self.stopping_sessions.contains(id) {
                self.mark_stopping(
                    id,
                    reason
                        .or_else(|| self.stopping_reasons.get(id).copied())
                        .unwrap_or(StopReason::OwnerExited),
                );
            }
        }
        if reason.is_some_and(StopReason::withdraws_approval) {
            let mut runs: Vec<_> = self
                .sessions
                .values()
                .map(|session| session.session.run_id.clone())
                .collect();
            if let Some(owner) = self.control.snapshot().owner {
                if !runs.contains(&owner.run_id) {
                    runs.push(owner.run_id);
                }
            }
            self.withdraw_run_grants(&runs);
        }
        self.try_cleanup()?;
        self.finish_control_owner()?;
        let mut finalized_session_ids = vec![];
        let mut stopping: Vec<_> = self.stopping_sessions.iter().cloned().collect();
        stopping.sort();
        for id in stopping {
            if self.sessions.remove(&id).is_some() {
                let reason = self
                    .stopping_reasons
                    .remove(&id)
                    .unwrap_or(StopReason::OwnerExited);
                self.host_events.push(ComputerUseResponse::SessionStopped {
                    session_id: id.clone(),
                    reason,
                });
                finalized_session_ids.push(id.clone());
            }
            self.stopping_sessions.remove(&id);
            self.stopping_reasons.remove(&id);
        }
        if self.sessions.is_empty() {
            self.machine_lease = None;
        }
        Ok(CleanupRetryOutcome {
            finalized_session_ids,
            remaining_stopping_sessions: self.stopping_sessions.len(),
            cleanup_confirmed: true,
        })
    }

    fn mark_stopping(&mut self, session_id: &str, reason: StopReason) {
        self.stopping_sessions.insert(session_id.into());
        let previous = self
            .stopping_reasons
            .entry(session_id.into())
            .or_insert(reason);
        if reason == StopReason::EscapePressed
            || reason == StopReason::UserRequested && *previous != StopReason::EscapePressed
        {
            *previous = reason;
        }
        if let Some(session) = self.sessions.get_mut(session_id) {
            session.latest_observation_id = None;
        }
    }

    pub fn try_shutdown(&mut self) -> Result<(), ComputerUseError> {
        let reason = self
            .control_owner
            .as_ref()
            .and_then(|owner| self.control.withdrawal_reason(owner.generation))
            .unwrap_or(StopReason::OwnerExited);
        for id in self.sessions.keys().cloned().collect::<Vec<_>>() {
            self.mark_stopping(&id, reason);
        }
        self.try_cleanup()?;
        self.finish_control_owner()?;
        self.sessions.clear();
        self.stopping_sessions.clear();
        self.stopping_reasons.clear();
        self.machine_lease = None;
        Ok(())
    }

    /// Esc, pressed anywhere, while a session exists: end every session,
    /// withdraw the approvals those tasks held, and queue one event per session
    /// so the desktop can say it stopped (see `take_host_events`).
    pub fn poll_emergency_stop(&mut self) -> bool {
        let recovered = self
            .retry_stopping_cleanup()
            .is_ok_and(|result| !result.finalized_session_ids.is_empty());
        let Some(generation) = self.control_owner.as_ref().map(|owner| owner.generation) else {
            return recovered;
        };
        if self.backend.emergency_stop_requested() {
            self.control.latch_physical_escape();
        }
        let Some(reason) = self.control.withdrawal_reason(generation) else {
            return recovered;
        };
        let stopped: Vec<(String, String)> = self
            .sessions
            .iter()
            .map(|(id, session)| (id.clone(), session.session.run_id.clone()))
            .collect();
        let pending_run = self.control.snapshot().owner.map(|owner| owner.run_id);
        let cleanup = self.try_shutdown();
        let mut run_ids: Vec<String> = stopped.iter().map(|(_, run_id)| run_id.clone()).collect();
        if let Some(run_id) = pending_run {
            if !run_ids.contains(&run_id) {
                run_ids.push(run_id);
            }
        }
        self.withdraw_run_grants(&run_ids);
        if let Err(error) = cleanup {
            self.host_events.push(ComputerUseResponse::Error { error });
            return true;
        }
        for (session_id, _) in stopped {
            self.host_events
                .push(ComputerUseResponse::SessionStopped { session_id, reason });
        }
        true
    }

    fn check_emergency_barrier(&mut self) -> Result<(), ComputerUseError> {
        if !self.poll_emergency_stop() {
            return Ok(());
        }
        if self.cleanup_unconfirmed {
            return Err(owned_cleanup_error());
        }
        Err(ComputerUseError::new(ComputerUseErrorCode::Interrupted,
            "Computer Use stopped at a batch boundary. Earlier effects may already have been applied; do not repeat them automatically.", false))
    }

    /// Events the host raised on its own since the last call, oldest first.
    pub fn take_host_events(&mut self) -> Vec<ComputerUseResponse> {
        std::mem::take(&mut self.host_events)
    }

    fn withdraw_run_grants(&mut self, run_ids: &[String]) {
        let now = current_time_millis();
        let mut changed = false;
        for run_id in run_ids {
            changed |= self.grants.revoke_run_grants(run_id, now);
        }
        if changed {
            self.policy_persisted = false;
            if let Err(error) = self.grants.save() {
                // The in-memory refusal already holds; persistence failure
                // leaves the host refusing new sessions until it is repaired.
                eprintln!(
                    "computer_use_stop_withdrawal_not_persisted:{:?}",
                    error.code
                );
            } else {
                self.policy_persisted = true;
            }
        }
    }

    fn assert_policy_persisted(&self) -> Result<(), ComputerUseError> {
        if self.policy_persisted {
            return Ok(());
        }
        Err(ComputerUseError::new(
            ComputerUseErrorCode::Unavailable,
            "Computer Use policy persistence was not confirmed. Repair the application rules before starting another session.",
            false,
        ))
    }

    fn session_authorization(&self, session: &HostSession) -> GrantAuthorization {
        self.grants.authorize(
            &session.grant_id,
            &session.identity,
            session.session.target.control_tier,
            &session.session.run_id,
        )
    }

    fn retire_session(&mut self, session_id: &str) -> Result<(), ComputerUseError> {
        if !self.sessions.contains_key(session_id) {
            return Ok(());
        }
        self.mark_stopping(session_id, StopReason::OwnerExited);
        self.try_cleanup()?;
        self.finish_control_owner()?;
        self.sessions.remove(session_id);
        self.stopping_sessions.remove(session_id);
        self.stopping_reasons.remove(session_id);
        if self.sessions.is_empty() {
            self.machine_lease = None;
        }
        Ok(())
    }

    fn revalidate_session(&mut self, session_id: &str) -> Result<(), ComputerUseError> {
        if self.stopping_sessions.contains(session_id) {
            return Err(owned_cleanup_error());
        }
        self.assert_policy_persisted()?;
        let authorization = self.session_authorization(self.session(session_id)?);
        if authorization == GrantAuthorization::Allowed {
            return Ok(());
        }
        self.retire_session(session_id)?;
        Err(ComputerUseError::new(
            if authorization == GrantAuthorization::Denied {
                ComputerUseErrorCode::TargetDenied
            } else {
                ComputerUseErrorCode::AppApprovalRequired
            },
            "The Computer Use session no longer has an applicable application grant.",
            false,
        ))
    }

    fn persist_changed_policy(&mut self) -> Result<(), ComputerUseError> {
        self.policy_persisted = false;
        let retired: Vec<String> = self
            .sessions
            .iter()
            .filter(|(_, session)| {
                self.session_authorization(session) != GrantAuthorization::Allowed
            })
            .map(|(id, _)| id.clone())
            .collect();
        let mut cleanup_failed = false;
        for id in retired {
            cleanup_failed |= self.retire_session(&id).is_err();
        }
        if let Err(error) = self.grants.save() {
            // Keep the in-memory refusal and discard capabilities even if the
            // policy could not reach disk; never acknowledge durable revocation.
            self.shutdown();
            return Err(error);
        }
        self.policy_persisted = true;
        if cleanup_failed {
            return Err(owned_cleanup_error());
        }
        Ok(())
    }

    fn try_cleanup(&mut self) -> Result<(), ComputerUseError> {
        if !self.control.cleanup_may_retry(self.control_owner.as_ref()) {
            self.cleanup_unconfirmed = true;
            return Err(owned_cleanup_error());
        }
        match self.backend.try_release_inputs() {
            Ok(()) => {
                if let Some(ticket) = self.control_owner.as_ref() {
                    self.control
                        .confirm_cleanup(ticket, OwnedInputCleanup::Complete);
                }
                self.cleanup_unconfirmed = false;
                Ok(())
            }
            Err(_) => {
                if let Some(ticket) = self.control_owner.as_ref() {
                    self.control
                        .confirm_cleanup(ticket, OwnedInputCleanup::Pending);
                }
                self.cleanup_unconfirmed = true;
                Err(owned_cleanup_error())
            }
        }
    }
    fn finish_control_owner(&mut self) -> Result<(), ComputerUseError> {
        if let Some(ticket) = self.control_owner.as_ref() {
            if self.control.finish_owner(ticket).is_err() {
                self.cleanup_unconfirmed = true;
                return Err(owned_cleanup_error());
            }
        }
        self.control_owner = None;
        Ok(())
    }

    fn after_effect_failure(
        &mut self,
        session_id: &str,
        mut error: ComputerUseError,
    ) -> ComputerUseError {
        if let Err(cleanup) = self.try_cleanup() {
            self.mark_stopping(session_id, StopReason::OwnerExited);
            return cleanup;
        }
        if error.code == ComputerUseErrorCode::InputFailed {
            error.message.push_str(" Owned input was reconciled; earlier effects may already have been applied. Do not retry them automatically.");
            error.retryable = false;
        }
        error
    }

    fn capture_observation(&mut self, target: &Target) -> Result<Observation, ComputerUseError> {
        if let Some(ticket) = self.control_owner.as_ref() {
            ticket.check()?;
        }
        let observed = self.backend.observe(target)?;
        self.check_emergency_barrier()?;
        if let Some(ticket) = self.control_owner.as_ref() {
            ticket.check()?;
        }
        Ok(Observation {
            id: self.mint_id("observation")?,
            target_id: target.id.clone(),
            captured_at_ms: observed.captured_at_ms,
            screenshot: observed.screenshot,
            accessibility: observed.accessibility,
        })
    }

    fn session(&self, session_id: &str) -> Result<&HostSession, ComputerUseError> {
        self.sessions.get(session_id).ok_or_else(session_not_found)
    }

    fn session_mut(&mut self, session_id: &str) -> Result<&mut HostSession, ComputerUseError> {
        self.sessions
            .get_mut(session_id)
            .ok_or_else(session_not_found)
    }

    fn assert_host_epoch(&self) -> Result<&str, ComputerUseError> {
        self.host_epoch.as_deref().ok_or_else(|| {
            ComputerUseError::new(
                ComputerUseErrorCode::Unavailable,
                "Computer Use could not establish a fresh host identity.",
                false,
            )
        })
    }

    fn assert_session_owner(
        &self,
        session_id: &str,
        run_id: &str,
        turn_id: &str,
    ) -> Result<(), ComputerUseError> {
        let session = &self.session(session_id)?.session;
        if session.run_id != run_id || session.turn_id != turn_id {
            return Err(session_not_found());
        }
        Ok(())
    }

    fn mint_id(&mut self, prefix: &str) -> Result<String, ComputerUseError> {
        let epoch = self.assert_host_epoch()?.to_owned();
        let value = self.next_id;
        self.next_id = self.next_id.checked_add(1).ok_or_else(|| {
            ComputerUseError::new(
                ComputerUseErrorCode::Unavailable,
                "Computer Use identity capacity exhausted.",
                false,
            )
        })?;
        Ok(format!("{prefix}-{epoch}-{value}"))
    }
}

#[path = "host_errors.rs"]
mod host_errors;
use host_errors::*;

#[cfg(test)]
#[path = "host_identity_tests.rs"]
mod host_identity_tests;
