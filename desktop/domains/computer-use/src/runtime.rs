use crate::{events::*, model::*, native::NativeHost, risk::classify_risky_request};
use codevalanche_computer_use_host::{
    ControlAppliedState, ControlRequest, ControlScope, OwnedInputCleanup,
};
use codevalanche_computer_use_protocol::*;
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, HashMap, HashSet, VecDeque},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

const MANAGEMENT: &str = "codevalanche-settings";
struct Binding {
    workspace: String,
    generation: u64,
    token: Arc<AtomicBool>,
    approver: Option<Arc<dyn RunApprover>>,
    /// CU4-26n: the run's conversation is in Full access (learned from its
    /// `begin_session`). Codevalanche then asks nothing: apps are allowed for
    /// the run and risky clicks go through, like the agent's other tools.
    full_access: bool,
}
struct Pending {
    owner: OwnerAdmission,
    token: Arc<AtomicBool>,
    app: Application,
    grant_id: String,
    question: ApprovalQuestion,
    cell: Arc<DecisionCell>,
    risky: bool,
    deciding: bool,
    settlement_attempted: bool,
}
struct Flight {
    owner: Option<OwnerAdmission>,
}
#[derive(Clone)]
struct PendingStop {
    request: ControlRequest,
    logical_epoch: u64,
    live: Option<ComputerUseSession>,
}
struct State {
    authority: AuthoritySnapshot,
    runs: HashMap<String, Binding>,
    generations: HashMap<String, u64>,
    stopped: HashSet<String>,
    ended: VecDeque<String>,
    active: Option<ComputerUseSession>,
    active_owner: Option<OwnerAdmission>,
    observation: Option<Observation>,
    observation_sequence: u64,
    sequence: u64,
    control_sequence: u64,
    flights: BTreeMap<u64, Flight>,
    pending: HashMap<String, Pending>,
    apps: HashMap<String, Application>,
    policy_cut: u64,
    policy_active: HashSet<String>,
    policy_unknown: bool,
    pending_stop: Option<PendingStop>,
    activity_outbox: Vec<ActivityRecord>,
    settlement_outbox: Vec<(String, String, ApprovalDecision)>,
}
pub struct ComputerUseRuntime {
    host: NativeHost,
    local: SwitchReader,
    remote: SwitchReader,
    state: Mutex<State>,
    signal: Arc<Signal>,
    collaborators: Collaborators,
}
impl ComputerUseRuntime {
    /// Share this exact Arc with settings, the agent owner and the PiP surface.
    pub fn new(
        host: NativeHost,
        local: SwitchReader,
        remote: SwitchReader,
        collaborators: Collaborators,
    ) -> Arc<Self> {
        let runtime = Arc::new(Self {
            host: host.clone(),
            local,
            remote,
            signal: Arc::default(),
            collaborators,
            state: Mutex::new(State {
                authority: AuthoritySnapshot {
                    instance_id: uuid::Uuid::new_v4().to_string(),
                    authority_epoch: 0,
                    seq: 0,
                    preference_enabled: None,
                    applied_state: AppliedState::Stopped,
                    pending_admissions: 0,
                    pending_approvals: 0,
                    in_flight_effects: 0,
                    stop_error: None,
                },
                runs: HashMap::new(),
                generations: HashMap::new(),
                stopped: HashSet::new(),
                ended: VecDeque::new(),
                active: None,
                active_owner: None,
                observation: None,
                observation_sequence: 0,
                sequence: 0,
                control_sequence: 0,
                flights: BTreeMap::new(),
                pending: HashMap::new(),
                apps: HashMap::new(),
                policy_cut: 0,
                policy_active: HashSet::new(),
                policy_unknown: false,
                pending_stop: None,
                activity_outbox: Vec::new(),
                settlement_outbox: Vec::new(),
            }),
        });
        let (native_notice, native_notices) = std::sync::mpsc::channel();
        let weak = Arc::downgrade(&runtime);
        host.on_event(Arc::new(move |event| {
            if let Some(runtime) = weak.upgrade() {
                // Fence stale replies immediately, but never invoke external
                // projection callbacks on the native dispatch thread.
                runtime.handle_host_event(event);
                let _ = native_notice.send(());
            }
        }));
        let weak = Arc::downgrade(&runtime);
        let _ = std::thread::Builder::new()
            .name("computer-use-authority".into())
            .spawn(move || {
                let mut withdrawn_generation = 0;
                loop {
                    let Some(runtime) = weak.upgrade() else {
                        break;
                    };
                    if native_notices.try_iter().next().is_some() {
                        runtime.publish();
                    }
                    if let Some(port) = runtime.host.control() {
                        let snapshot = port.snapshot();
                        if snapshot.fenced
                            && snapshot.authority_epoch != withdrawn_generation
                            && let Some(
                                reason @ (StopReason::EscapePressed | StopReason::OwnerExited),
                            ) = port.withdrawal_reason(snapshot.authority_epoch)
                        {
                            withdrawn_generation = snapshot.authority_epoch;
                            {
                                let mut s = runtime.state();
                                let runs = s.runs.keys().cloned().collect::<Vec<_>>();
                                for run in runs {
                                    retire(&mut s, &run, true);
                                }
                                s.observation = None;
                            }
                            runtime.publish();
                            runtime.stop_native(reason, None);
                        }
                        runtime.reconcile_stop();
                    }
                    drop(runtime);
                    std::thread::sleep(Duration::from_millis(25));
                }
            });
        runtime
    }
    fn state(&self) -> std::sync::MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }
    fn publish(&self) {
        let (snapshot, outbox, settlements) = {
            let mut s = self.state();
            s.authority.seq += 1;
            s.authority.pending_approvals = s.pending.len();
            s.authority.in_flight_effects = s.flights.len();
            (
                s.authority.clone(),
                std::mem::take(&mut s.activity_outbox),
                std::mem::take(&mut s.settlement_outbox),
            )
        };
        if let Some(activity) = &self.collaborators.activity {
            for (workspace, nonce, decision) in settlements {
                // Withdrawal must keep progressing even if a projection is unavailable.
                let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    activity.settle(&workspace, &nonce, decision)
                }));
            }
            for record in outbox {
                let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    activity.record(record)
                }));
            }
        }
        self.signal.emit(snapshot);
    }
    pub fn subscribe_authority(
        &self,
        after_seq: u64,
        listener: AuthorityListener,
    ) -> AuthoritySubscription {
        let subscription = self.signal.subscribe(after_seq, listener);
        self.signal.emit(self.read_snapshot().authority);
        subscription
    }
    pub fn read_snapshot(&self) -> RuntimeSnapshot {
        let s = self.state();
        RuntimeSnapshot {
            active_session: s.active.clone(),
            latest_observation: s.observation.clone(),
            authority: s.authority.clone(),
        }
    }
    pub fn native_host(&self) -> NativeHost {
        self.host.clone()
    }
    pub fn bind_run_workspace(&self, run_id: &str, workspace_id: &str) -> Result<OwnerAdmission> {
        let run = run_id.trim();
        let workspace = workspace_id.trim();
        if run.is_empty() || workspace.is_empty() || run == MANAGEMENT {
            return Err(error(
                ComputerUseErrorCode::RequestInvalid,
                "computer_use_run_binding_invalid",
            ));
        }
        let admission = {
            let mut s = self.state();
            if s.runs.get(run).is_some_and(|b| b.workspace == workspace) {
                return Ok(owner(&s, run).unwrap());
            }
            retire(&mut s, run, false);
            let generation = *s.generations.get(run).unwrap_or(&0);
            s.runs.insert(
                run.into(),
                Binding {
                    workspace: workspace.into(),
                    generation,
                    token: Arc::new(AtomicBool::new(true)),
                    approver: None,
                    full_access: false,
                },
            );
            owner(&s, run).unwrap()
        };
        self.publish();
        Ok(admission)
    }
    pub fn attach_run_approver(&self, run_id: &str, approver: Arc<dyn RunApprover>) {
        if let Some(binding) = self.state().runs.get_mut(run_id) {
            binding.approver = Some(approver);
        }
    }
    pub fn detach_run_approver(&self, run_id: &str) {
        if let Some(binding) = self.state().runs.get_mut(run_id) {
            binding.approver = None;
        }
    }
    pub fn release_run_workspace(&self, run_id: &str) {
        self.end_run(run_id, StopReason::OwnerExited);
    }
    pub fn end_run(&self, run_id: &str, reason: StopReason) {
        let affects = {
            let mut s = self.state();
            let affects = s.active.as_ref().is_some_and(|a| a.run_id == run_id)
                || s.flights
                    .values()
                    .any(|f| f.owner.as_ref().is_some_and(|o| o.run_id == run_id));
            retire(&mut s, run_id, false);
            s.runs.remove(run_id);
            s.stopped.remove(run_id);
            affects
        };
        self.publish();
        if affects {
            self.stop_native(reason, Some(run_id));
        }
        self.journal(
            run_id,
            "computer_use.run_ended",
            [("reason", format!("{reason:?}"))],
        );
    }
    /// Called after the native settings store commits the preference.
    pub fn computer_use_enabled_changed(&self, enabled: bool) {
        if enabled {
            self.state().authority.preference_enabled = Some(true);
            self.publish();
        } else {
            self.disable();
        }
    }
    pub fn apply_settings_enabled(&self, enabled: bool) -> AuthoritySnapshot {
        self.computer_use_enabled_changed(enabled);
        self.read_snapshot().authority
    }
    /// Bind the updates service's remote-feature notification to this method.
    pub fn remote_features_changed(&self) {
        if self.remote_disabled() {
            self.disable();
        }
    }
    fn remote_disabled(&self) -> bool {
        std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| (self.remote)()))
            .ok()
            .and_then(std::result::Result::ok)
            .unwrap_or(true)
    }
    /// `readEnabled` of the runtime's port (`readSettingsEnabled`): the
    /// remote switch, then the person's setting; a read that fails is off.
    pub fn read_enabled(&self) -> bool {
        self.enabled().unwrap_or(false)
    }
    fn enabled(&self) -> Result<bool> {
        if self.remote_disabled() {
            return Ok(false);
        };
        std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| (self.local)())).unwrap_or_else(
            |_| {
                Err(error(
                    ComputerUseErrorCode::Unavailable,
                    "computer_use_settings_unreadable",
                ))
            },
        )
    }
    fn disable(&self) {
        {
            let mut s = self.state();
            s.authority.preference_enabled = Some(false);
            let runs = s.runs.keys().cloned().collect::<Vec<_>>();
            for run in runs {
                retire(&mut s, &run, true);
            }
            s.observation = None;
        }
        self.publish();
        self.stop_native(StopReason::UserRequested, None);
    }
    pub fn stop_active_session(&self) -> StopResult {
        {
            let mut s = self.state();
            let runs = s.runs.keys().cloned().collect::<Vec<_>>();
            for run in runs {
                retire(&mut s, &run, true);
            }
            s.observation = None;
        }
        self.publish();
        self.stop_native(StopReason::UserRequested, None);
        let s = self.state();
        StopResult {
            ok: !matches!(
                s.authority.applied_state,
                AppliedState::Unknown | AppliedState::Stopping
            ),
            active_session_id: s.active.as_ref().map(|a| a.id.clone()),
        }
    }
    pub fn stop_workspace_session(
        &self,
        workspace_id: &str,
        session_id: &str,
    ) -> Result<StopResult> {
        let run = {
            let s = self.state();
            if let Some(p) = s.pending.get(workspace_id) {
                if session_id == format!("pending-{}", p.owner.run_id) {
                    Some(p.owner.run_id.clone())
                } else {
                    None
                }
            } else {
                s.active
                    .as_ref()
                    .filter(|a| a.id == session_id)
                    .and_then(|a| {
                        s.runs
                            .get(&a.run_id)
                            .filter(|b| b.workspace == workspace_id)
                            .map(|_| a.run_id.clone())
                    })
            }
        };
        let Some(run) = run else {
            return Err(error(
                ComputerUseErrorCode::SessionNotFound,
                "computer_use_session_not_found",
            ));
        };
        {
            let mut s = self.state();
            retire(&mut s, &run, true);
            s.observation = None;
        }
        self.publish();
        self.stop_native(StopReason::UserRequested, Some(&run));
        let s = self.state();
        Ok(StopResult {
            ok: !matches!(
                s.authority.applied_state,
                AppliedState::Unknown | AppliedState::Stopping
            ),
            active_session_id: s.active.as_ref().map(|a| a.id.clone()),
        })
    }
    fn stop_native(&self, reason: StopReason, run: Option<&str>) {
        let Some(port) = self.host.control() else {
            let mut s = self.state();
            if s.flights.is_empty() {
                s.authority.applied_state = AppliedState::Stopped;
                s.authority.stop_error = None;
            } else {
                s.authority.applied_state = AppliedState::Stopping;
            }
            drop(s);
            self.publish();
            return;
        };
        let native = port.snapshot();
        if let Some(run) = run
            && native.owner.as_ref().is_some_and(|o| o.run_id != run)
        {
            return;
        }
        let (seq, epoch, live) = {
            let mut s = self.state();
            s.control_sequence += 1;
            let seq = s.control_sequence;
            let epoch = s.authority.authority_epoch;
            let live = s
                .active
                .as_ref()
                .filter(|a| run.is_none_or(|r| a.run_id == r))
                .cloned();
            if let Some(live) = &live {
                remember_ended(&mut s, &live.id);
            }
            s.observation = None;
            s.authority.applied_state = AppliedState::Stopping;
            (seq, epoch, live)
        };
        self.publish();
        let scope = if let Some(run) = run {
            if let Some(o) = native.owner.as_ref().filter(|o| o.run_id == run) {
                ControlScope {
                    host_epoch: native.host_epoch.clone(),
                    generation: Some(o.generation),
                    run_id: Some(o.run_id.clone()),
                    turn_id: Some(o.turn_id.clone()),
                    session_id: o.session_id.clone(),
                }
            } else {
                ControlScope {
                    host_epoch: native.host_epoch.clone(),
                    generation: None,
                    run_id: None,
                    turn_id: None,
                    session_id: None,
                }
            }
        } else {
            ControlScope {
                host_epoch: native.host_epoch.clone(),
                generation: None,
                run_id: None,
                turn_id: None,
                session_id: None,
            }
        };
        let request = ControlRequest {
            control_seq: seq,
            scope,
            authority_epoch: native.authority_epoch,
            reason,
            deadline: now_ms().saturating_add(2000),
        };
        self.state().pending_stop = Some(PendingStop {
            request: request.clone(),
            logical_epoch: epoch,
            live: live.clone(),
        });
        let result = port.control(request.clone());
        // Only the independent control service may prove owned-input cleanup.
        port.service_cleanup();
        let receipt = port.receipt(seq).or_else(|| result.ok());
        let mut s = self.state();
        if seq != s.control_sequence || epoch != s.authority.authority_epoch {
            return;
        }
        let valid = receipt.as_ref().is_some_and(|a| {
            a.host_epoch == request.scope.host_epoch
                && a.control_seq == request.control_seq
                && a.scope == request.scope
                && a.authority_epoch == request.authority_epoch
                && a.reason == request.reason
                && a.fence_installed_at >= a.accepted_at
        });
        let complete = receipt.as_ref().is_some_and(|a| {
            valid
                && a.applied_state == ControlAppliedState::Stopped
                && a.owned_input_cleanup == OwnedInputCleanup::Complete
        });
        if complete {
            s.pending_stop = None;
            if let Some(live) = live
                && s.active.as_ref().is_some_and(|a| a.id == live.id)
            {
                queue_session_terminal(&mut s);
                s.active = None;
                s.active_owner = None;
            }
            s.authority.applied_state = if s.flights.is_empty() {
                AppliedState::Stopped
            } else {
                AppliedState::Stopping
            };
            s.authority.stop_error = None;
        } else {
            s.authority.applied_state = AppliedState::Unknown;
            s.authority.stop_error = Some(
                if valid {
                    "computer_use_owned_input_cleanup_unconfirmed"
                } else {
                    "computer_use_control_receipt_invalid"
                }
                .into(),
            );
        }
        drop(s);
        self.publish();
    }
    fn reconcile_stop(&self) {
        let pending = self.state().pending_stop.clone();
        let Some(pending) = pending else {
            return;
        };
        let Some(port) = self.host.control() else {
            return;
        };
        let Some(ack) = port.receipt(pending.request.control_seq) else {
            return;
        };
        if ack.host_epoch != pending.request.scope.host_epoch
            || ack.control_seq != pending.request.control_seq
            || ack.scope != pending.request.scope
            || ack.authority_epoch != pending.request.authority_epoch
            || ack.reason != pending.request.reason
            || ack.applied_state != ControlAppliedState::Stopped
            || ack.owned_input_cleanup != OwnedInputCleanup::Complete
        {
            return;
        }
        let mut s = self.state();
        if s.control_sequence != pending.request.control_seq
            || s.authority.authority_epoch != pending.logical_epoch
        {
            return;
        }
        if let Some(live) = pending.live
            && s.active.as_ref().is_some_and(|a| a.id == live.id)
        {
            queue_session_terminal(&mut s);
            s.active = None;
            s.active_owner = None;
            s.observation = None;
        }
        s.pending_stop = None;
        s.authority.stop_error = None;
        s.authority.applied_state = if s.flights.is_empty() {
            AppliedState::Stopped
        } else {
            AppliedState::Stopping
        };
        drop(s);
        self.publish();
    }
    pub fn request(&self, envelope: RequestEnvelope) -> ResponseEnvelope {
        let id = envelope.request_id.clone();
        let result = self.agent_request(&envelope);
        let response = match result {
            Ok(r) => r,
            Err(error) => ComputerUseResponse::Error { error },
        };
        if let ComputerUseResponse::Error { error } = &response {
            self.journal(
                &envelope.run_id,
                "computer_use.refused",
                [("code", format!("{:?}", error.code))],
            );
        }
        ResponseEnvelope {
            protocol_version: PROTOCOL_VERSION.into(),
            request_id: id,
            response,
        }
    }
    fn agent_request(&self, envelope: &RequestEnvelope) -> Result<ComputerUseResponse> {
        if envelope.run_id == MANAGEMENT
            || envelope.turn_id == MANAGEMENT
            || envelope.request_id == HOST_EVENT_REQUEST_ID
            || envelope.request_id.trim().is_empty()
            || matches!(
                envelope.request,
                ComputerUseRequest::UpsertRule { .. }
                    | ComputerUseRequest::RevokeRule { .. }
                    | ComputerUseRequest::Shutdown
            )
        {
            return Err(error(
                ComputerUseErrorCode::RequestInvalid,
                "computer_use_agent_management_refused",
            ));
        }
        validate_protocol_version(&envelope.protocol_version)?;
        envelope.request.validate()?;
        let (admission, token) = {
            let mut s = self.state();
            if addressed_session(&envelope.request)
                .is_some_and(|id| s.ended.iter().any(|e| e == id))
            {
                return Err(error(
                    ComputerUseErrorCode::SessionNotFound,
                    "computer_use_session_not_found",
                ));
            }
            let Some(admission) = owner(&s, &envelope.run_id) else {
                return Err(retired_error());
            };
            let token = s.runs[&envelope.run_id].token.clone();
            s.authority.pending_admissions += 1;
            (admission, token)
        };
        self.publish();
        let result = self.admitted_request(envelope, &admission, token.clone());
        {
            let mut s = self.state();
            s.authority.pending_admissions = s.authority.pending_admissions.saturating_sub(1);
            if s.authority.applied_state == AppliedState::Stopping
                && s.flights.is_empty()
                && s.active.is_none()
                && s.authority.stop_error.is_none()
            {
                s.authority.applied_state = AppliedState::Stopped;
            }
        }
        self.publish();
        result
    }
    fn admitted_request(
        &self,
        envelope: &RequestEnvelope,
        admission: &OwnerAdmission,
        token: Arc<AtomicBool>,
    ) -> Result<ComputerUseResponse> {
        if !self.enabled()? {
            self.disable();
            return Err(error(
                ComputerUseErrorCode::Unavailable,
                "Computer Use is disabled in Codevalanche Settings or by the safety switch.",
            ));
        }
        self.require_current(admission, &token)?;
        {
            let mut s = self.state();
            s.authority.preference_enabled = Some(true);
            if let ComputerUseRequest::BeginSession { full_access, .. } = &envelope.request
                && let Some(binding) = s.runs.get_mut(&envelope.run_id)
            {
                binding.full_access = *full_access;
            }
            if addressed_session(&envelope.request).is_some() {
                let Some(live) = s.active.as_ref() else {
                    return Err(error(
                        ComputerUseErrorCode::SessionNotFound,
                        "computer_use_session_not_found",
                    ));
                };
                if addressed_session(&envelope.request) != Some(live.id.as_str())
                    || live.run_id != envelope.run_id
                    || live.turn_id != envelope.turn_id
                {
                    return Err(error(
                        ComputerUseErrorCode::SessionNotFound,
                        "computer_use_session_not_found",
                    ));
                }
            }
            if matches!(
                s.authority.applied_state,
                AppliedState::Unknown | AppliedState::Stopping
            ) && is_effect(&envelope.request)
            {
                return Err(error(
                    ComputerUseErrorCode::Interrupted,
                    "computer_use_stop_unconfirmed",
                ));
            }
            if s.stopped.contains(&envelope.run_id)
                && matches!(
                    envelope.request,
                    ComputerUseRequest::Observe { .. }
                        | ComputerUseRequest::Act { .. }
                        | ComputerUseRequest::LaunchApp { .. }
                        | ComputerUseRequest::OpenApp { .. }
                )
            {
                return Err(retired_error());
            }
        }
        if let Some(verdict) = self.risky(envelope) {
            self.ask(envelope, admission, token.clone(), Some(verdict))?;
            self.require_current(admission, &token)?;
            if !self.enabled()? {
                self.disable();
                return Err(retired_error());
            }
        }
        let stopped = self.state().stopped.contains(&envelope.run_id);
        let response =
            if stopped && matches!(envelope.request, ComputerUseRequest::BeginSession { .. }) {
                ComputerUseResponse::Error {
                    error: error(
                        ComputerUseErrorCode::AppApprovalRequired,
                        "computer_use_fresh_approval_required",
                    ),
                }
            } else {
                self.native(envelope.clone(), Some(admission.clone()), token.clone())?
            };
        if matches!(response,ComputerUseResponse::Error{ref error}if error.code==ComputerUseErrorCode::AppApprovalRequired)
        {
            self.ask(envelope, admission, token.clone(), None)?;
            self.require_current(admission, &token)?;
            if !self.enabled()? {
                self.disable();
                return Err(retired_error());
            }
            if let Some(port) = self.host.control() {
                let snapshot = port.snapshot();
                if snapshot.admission_closed {
                    port.rearm(snapshot.authority_epoch)?;
                }
            }
            self.native(envelope.clone(), Some(admission.clone()), token)
        } else {
            Ok(response)
        }
    }
    fn require_current(&self, admission: &OwnerAdmission, token: &AtomicBool) -> Result<()> {
        if token.load(Ordering::Acquire) && current(&self.state(), admission) {
            Ok(())
        } else {
            Err(retired_error())
        }
    }
    fn native(
        &self,
        envelope: RequestEnvelope,
        admission: Option<OwnerAdmission>,
        token: Arc<AtomicBool>,
    ) -> Result<ComputerUseResponse> {
        let sequence = {
            let mut s = self.state();
            s.sequence += 1;
            let seq = s.sequence;
            s.flights.insert(
                seq,
                Flight {
                    owner: admission.clone(),
                },
            );
            if matches!(envelope.request, ComputerUseRequest::BeginSession { .. }) {
                s.authority.applied_state = AppliedState::Starting;
            }
            seq
        };
        self.publish();
        let response = self.host.request(envelope.clone(), token.clone());
        let skipped = self.host.take_skipped_entries();
        if skipped > 0 {
            self.journal(
                &envelope.run_id,
                "computer_use_native_entries_skipped",
                [("count", skipped.to_string())],
            );
        }
        let valid = admission
            .as_ref()
            .is_none_or(|a| token.load(Ordering::Acquire) && current(&self.state(), a));
        if !valid
            && let Ok(ResponseEnvelope {
                response: ComputerUseResponse::SessionStarted { session },
                ..
            }) = &response
        {
            remember_ended(&mut self.state(), &session.id);
            let stop = self.management(ComputerUseRequest::StopSession {
                session_id: session.id.clone(),
                reason: StopReason::OwnerExited,
            });
            if !matches!(stop,Ok(ComputerUseResponse::SessionStopped{ref session_id,..})if session_id==&session.id)
            {
                self.unknown("computer_use_late_session_stop_unconfirmed");
            }
        }
        let result = if valid {
            match response {
                Ok(response) => {
                    if response.protocol_version != PROTOCOL_VERSION
                        || response.request_id != envelope.request_id
                    {
                        Err(error(
                            ComputerUseErrorCode::Unavailable,
                            "computer_use_native_response_invalid",
                        ))
                    } else {
                        self.apply_response(
                            &envelope,
                            &response.response,
                            sequence,
                            admission.as_ref(),
                        )
                        .map(|()| response.response)
                    }
                }
                Err(e) => {
                    if is_effect(&envelope.request) {
                        self.unknown(&e.message);
                    }
                    if e.code == ComputerUseErrorCode::Unavailable
                        && let Some(admission) = &admission
                    {
                        {
                            let mut s = self.state();
                            if current(&s, admission) {
                                retire(&mut s, &admission.run_id, true);
                            }
                            s.observation = None;
                        }
                        self.publish();
                        self.stop_native(StopReason::OwnerExited, Some(&admission.run_id));
                    }
                    Err(e)
                }
            }
        } else {
            Err(retired_error())
        };
        {
            let mut s = self.state();
            s.flights.remove(&sequence);
            if s.flights.is_empty()
                && s.active.is_none()
                && s.authority.stop_error.is_none()
                && matches!(
                    s.authority.applied_state,
                    AppliedState::Starting | AppliedState::Stopping
                )
            {
                s.authority.applied_state = AppliedState::Stopped;
            }
        }
        self.publish();
        result
    }
    fn apply_response(
        &self,
        envelope: &RequestEnvelope,
        response: &ComputerUseResponse,
        sequence: u64,
        admission: Option<&OwnerAdmission>,
    ) -> Result<()> {
        let mut s = self.state();
        if admission.is_some_and(|a| !current(&s, a)) {
            return Err(retired_error());
        }
        let response_session = match response {
            ComputerUseResponse::SessionStarted { session } => Some(session.id.as_str()),
            ComputerUseResponse::Observation { .. }
            | ComputerUseResponse::ActionCompleted { .. } => addressed_session(&envelope.request),
            _ => None,
        };
        if let Some(id) = response_session
            && (s.ended.iter().any(|v| v == id)
                || sequence <= s.policy_cut && (!s.policy_active.contains(id) || s.policy_unknown))
        {
            return Err(error(
                ComputerUseErrorCode::SessionNotFound,
                "computer_use_session_not_found",
            ));
        }
        match response {
            ComputerUseResponse::Apps { apps } => {
                s.apps = apps.iter().cloned().map(|a| (a.id.clone(), a)).collect();
            }
            ComputerUseResponse::SessionStarted { session } => {
                s.active = Some(session.clone());
                s.active_owner = admission.cloned();
                s.observation = None;
                s.authority.applied_state = AppliedState::Active;
                s.authority.stop_error = None;
            }
            ComputerUseResponse::Observation { observation }
            | ComputerUseResponse::ActionCompleted { observation } => {
                if s.active
                    .as_ref()
                    .is_some_and(|a| a.target.id == observation.target_id)
                    && sequence >= s.observation_sequence
                {
                    s.observation = Some(observation.clone());
                    s.observation_sequence = sequence;
                }
            }
            ComputerUseResponse::SessionStopped { session_id, reason } => {
                remember_ended(&mut s, session_id);
                if s.active.as_ref().is_some_and(|a| a.id == *session_id) {
                    let run = s.active.as_ref().unwrap().run_id.clone();
                    queue_session_terminal(&mut s);
                    s.active = None;
                    s.active_owner = None;
                    s.observation = None;
                    if reason.withdraws_approval() {
                        s.stopped.insert(run);
                    }
                    s.authority.applied_state = AppliedState::Stopped;
                    s.authority.stop_error = None;
                }
            }
            ComputerUseResponse::RuleUpdated {
                active_session_ids, ..
            }
            | ComputerUseResponse::RuleRevoked {
                active_session_ids, ..
            } => {
                s.policy_cut = sequence;
                s.policy_active = active_session_ids.iter().cloned().collect();
                s.policy_unknown = false;
                if let Some(live) = s.active.clone()
                    && !s.policy_active.contains(&live.id)
                {
                    remember_ended(&mut s, &live.id);
                    queue_session_terminal(&mut s);
                    s.active = None;
                    s.active_owner = None;
                    s.observation = None;
                    s.authority.applied_state = AppliedState::Stopped;
                }
            }
            ComputerUseResponse::Error { error } => {
                if error
                    .message
                    .starts_with("computer_use_owned_input_cleanup_unconfirmed")
                {
                    s.authority.applied_state = AppliedState::Unknown;
                    s.authority.stop_error = Some(error.message.clone());
                    s.observation = None;
                } else if error.code == ComputerUseErrorCode::AppApprovalRequired
                    && s.active.is_none()
                {
                    s.authority.applied_state = AppliedState::Yielded;
                }
            }
            _ => {}
        }
        drop(s);
        self.activity(envelope, response, None);
        Ok(())
    }
    fn management(&self, request: ComputerUseRequest) -> Result<ComputerUseResponse> {
        let mutation = matches!(
            request,
            ComputerUseRequest::UpsertRule { .. } | ComputerUseRequest::RevokeRule { .. }
        );
        let result = self.native(
            RequestEnvelope {
                protocol_version: PROTOCOL_VERSION.into(),
                request_id: uuid::Uuid::new_v4().to_string(),
                run_id: MANAGEMENT.into(),
                turn_id: MANAGEMENT.into(),
                request,
            },
            None,
            Arc::new(AtomicBool::new(true)),
        );
        if mutation
            && matches!(
                &result,
                Err(_)
                    | Ok(ComputerUseResponse::Error {
                        error: ComputerUseError {
                            code: ComputerUseErrorCode::Unavailable,
                            ..
                        }
                    })
            )
        {
            let mut s = self.state();
            s.policy_cut = s.sequence;
            s.policy_unknown = true;
            s.observation = None;
            if let Some(live) = s.active.take() {
                remember_ended(&mut s, &live.id);
            }
            s.active_owner = None;
            s.authority.applied_state = AppliedState::Unknown;
            s.authority.stop_error = Some("computer_use_policy_outcome_unknown".into());
            drop(s);
            self.publish();
        }
        result
    }
    fn unknown(&self, message: &str) {
        let mut s = self.state();
        s.authority.applied_state = AppliedState::Unknown;
        s.authority.stop_error = Some(message.into());
        s.observation = None;
        drop(s);
        self.publish();
    }
    pub fn status(&self) -> Result<Value> {
        if !self.enabled()? {
            self.disable();
            let mut value = crate::disabled_status();
            value["activeSession"] =
                serde_json::to_value(self.read_snapshot().active_session).unwrap_or(Value::Null);
            value["authority"] =
                serde_json::to_value(self.read_snapshot().authority).unwrap_or(Value::Null);
            return Ok(value);
        }
        self.state().authority.preference_enabled = Some(true);
        let hello = self.management(ComputerUseRequest::Hello)?;
        let rules = self.management(ComputerUseRequest::ListRules)?;
        let apps = self.management(ComputerUseRequest::ListApps)?;
        if let (
            ComputerUseResponse::Hello { capabilities },
            ComputerUseResponse::Rules { rules },
            ComputerUseResponse::Apps { apps },
        ) = (hello, rules, apps)
        {
            let snapshot = self.read_snapshot();
            Ok(
                json!({"ok":true,"enabled":true,"capabilities":capabilities,"rules":rules,"apps":apps,"activeSession":snapshot.active_session,"authority":snapshot.authority}),
            )
        } else {
            Err(error(
                ComputerUseErrorCode::Unavailable,
                "computer_use_status_response_invalid",
            ))
        }
    }
    pub fn upsert_denied_rule(&self, app_id: &str) -> Result<ApplicationRule> {
        let app = self.find_app(app_id)?;
        {
            let mut s = self.state();
            let workspaces = s
                .pending
                .iter()
                .filter(|(_, p)| p.app.identity == app.identity)
                .map(|(w, _)| w.clone())
                .collect::<Vec<_>>();
            for workspace in workspaces {
                cancel_pending(&mut s, &workspace);
            }
        }
        let rule = ApplicationRule {
            grant_id: format!("deny-{}", uuid::Uuid::new_v4()),
            identity: app.identity,
            display_name: app.display_name,
            control_tier: ControlTier::Denied,
            decision: GrantDecision::Deny,
            scope: GrantScope::Always,
            session_id: None,
            approved_at_ms: now_ms(),
            revoked_at_ms: None,
        };
        match self.management(ComputerUseRequest::UpsertRule { rule })? {
            ComputerUseResponse::RuleUpdated { rule, .. } => Ok(rule),
            ComputerUseResponse::Error { error } => Err(error),
            _ => Err(error(
                ComputerUseErrorCode::Unavailable,
                "computer_use_rule_update_failed",
            )),
        }
    }
    pub fn revoke_rule(&self, grant_id: &str) -> Result<()> {
        {
            let mut s = self.state();
            let workspaces = s
                .pending
                .iter()
                .filter(|(_, p)| p.grant_id == grant_id)
                .map(|(w, _)| w.clone())
                .collect::<Vec<_>>();
            for w in workspaces {
                cancel_pending(&mut s, &w);
            }
        }
        match self.management(ComputerUseRequest::RevokeRule {
            grant_id: grant_id.into(),
            revoked_at_ms: now_ms(),
        })? {
            ComputerUseResponse::RuleRevoked { .. } => Ok(()),
            ComputerUseResponse::Error { error } => Err(error),
            _ => Err(error(
                ComputerUseErrorCode::Unavailable,
                "computer_use_rule_revoke_failed",
            )),
        }
    }
    fn find_app(&self, app_id: &str) -> Result<Application> {
        match self.management(ComputerUseRequest::ListApps)? {
            ComputerUseResponse::Apps { apps } => {
                apps.into_iter().find(|a| a.id == app_id).ok_or_else(|| {
                    error(
                        ComputerUseErrorCode::TargetNotFound,
                        "computer_use_app_not_found",
                    )
                })
            }
            ComputerUseResponse::Error { error } => Err(error),
            _ => Err(error(
                ComputerUseErrorCode::Unavailable,
                "computer_use_app_not_found",
            )),
        }
    }
    fn ask(
        &self,
        envelope: &RequestEnvelope,
        admission: &OwnerAdmission,
        token: Arc<AtomicBool>,
        risky: Option<RiskyAction>,
    ) -> Result<()> {
        let (app_id, grant_id) = match &envelope.request {
            ComputerUseRequest::BeginSession {
                app_id, grant_id, ..
            } => (app_id.clone(), grant_id.clone()),
            ComputerUseRequest::Act { .. } => {
                let s = self.state();
                let Some(session) = &s.active else {
                    return Err(retired_error());
                };
                (session.target.app_id.clone(), String::new())
            }
            _ => {
                return Err(error(
                    ComputerUseErrorCode::AppApprovalRequired,
                    "computer_use_app_approval_required",
                ));
            }
        };
        let app = self.find_app(&app_id)?;
        self.require_current(admission, &token)?;
        if let ComputerUseResponse::Rules { rules } =
            self.management(ComputerUseRequest::ListRules)?
            && rules.iter().any(|r| {
                r.identity == app.identity
                    && r.decision == GrantDecision::Deny
                    && r.revoked_at_ms.is_none()
            })
        {
            return Err(error(
                ComputerUseErrorCode::TargetDenied,
                "computer_use_target_denied",
            ));
        }
        let tier = match &envelope.request {
            ComputerUseRequest::BeginSession {
                window_id,
                full_access,
                ..
            } => app
                .windows
                .iter()
                .find(|w| w.id == *window_id)
                .map(|w| full_access_tier(w.control_tier, *full_access, &app.display_name)),
            _ => self.state().active.as_ref().map(|a| a.target.control_tier),
        }
        .ok_or_else(|| {
            error(
                ComputerUseErrorCode::TargetNotFound,
                "computer_use_target_not_found",
            )
        })?;
        if tier == ControlTier::Denied {
            return Err(error(
                ComputerUseErrorCode::TargetDenied,
                "computer_use_target_denied",
            ));
        }
        let question = ApprovalQuestion {
            workspace_id: admission.workspace_id.clone(),
            run_id: admission.run_id.clone(),
            nonce: uuid::Uuid::new_v4().to_string(),
            app_display_name: app.display_name.clone(),
            control_tier: tier,
            risky_action: risky.clone(),
        };
        let cell = DecisionCell::new();
        let (approver, full_access) = {
            let mut s = self.state();
            if !current(&s, admission) {
                return Err(retired_error());
            }
            let binding = &s.runs[&admission.run_id];
            // A person's Stop or Esc still asks once before the agent takes
            // the computer back.
            let full_access = binding.full_access && !s.stopped.contains(&admission.run_id);
            let approver = binding.approver.clone();
            // CU4-26n (Maintainer, 26 Nov 2026: "este pe full ca și permisiuni. De ce
            // trebuie să-mi ceară extra permisiuni?"): in Full access nothing is
            // asked. A risky click goes through as any other action does.
            if full_access && risky.is_some() {
                return Ok(());
            }
            if risky.is_some() && approver.is_none() {
                return Err(error(
                    ComputerUseErrorCode::ActionConfirmationRequired,
                    "computer_use_action_confirmation_required",
                ));
            }
            cancel_pending(&mut s, &admission.workspace_id);
            s.pending.insert(
                admission.workspace_id.clone(),
                Pending {
                    owner: admission.clone(),
                    token: token.clone(),
                    app,
                    grant_id,
                    question: question.clone(),
                    cell: cell.clone(),
                    risky: risky.is_some(),
                    deciding: false,
                    settlement_attempted: false,
                },
            );
            if !full_access {
                s.authority.applied_state = AppliedState::Yielded;
            }
            (approver, full_access)
        };
        if full_access {
            // The app is allowed for this run, as a person's "Allow once"
            // would; no card, and the screen keeps showing the agent at work.
            let _ = cell.finish(Ok(ApprovalDecision::AllowOnce));
        } else {
            self.publish();
            self.activity(
                envelope,
                &ComputerUseResponse::Error {
                    error: error(
                        ComputerUseErrorCode::AppApprovalRequired,
                        "computer_use_app_approval_required",
                    ),
                },
                Some(question.clone()),
            );
        }
        if let Some(approver) = approver.as_ref().filter(|_| !full_access) {
            let responder = ApprovalResponder(cell.clone());
            if std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                approver.request(question.clone(), responder)
            }))
            .is_err()
            {
                cell.cancel();
            }
        }
        let answer = cell.wait(if approver.is_some() || full_access {
            None
        } else {
            Some(Duration::from_secs(300))
        });
        let result = match answer {
            Ok(decision) => self.apply_decision(&admission.workspace_id, &question.nonce, decision),
            Err(e) => Err(e),
        };
        let finished = {
            let mut s = self.state();
            let finished = if s
                .pending
                .get(&admission.workspace_id)
                .is_some_and(|p| p.question.nonce == question.nonce)
            {
                let pending = s.pending.remove(&admission.workspace_id).unwrap();
                queue_pending_settlement(&mut s, &pending);
                pending.cell.cancel();
                true
            } else {
                false
            };
            if s.authority.applied_state == AppliedState::Yielded {
                if s.active.is_some() {
                    s.authority.applied_state = AppliedState::Active;
                } else if s.pending.is_empty() && s.flights.is_empty() {
                    s.authority.applied_state = AppliedState::Stopped;
                }
            }
            finished
        };
        self.publish();
        if finished && let Err(failure) = &result {
            self.activity(
                envelope,
                &ComputerUseResponse::Error {
                    error: failure.clone(),
                },
                None,
            );
        }
        result
    }
    /// Activity and conversation decisions settle the exact same pending nonce.
    pub fn decide_app_access(
        &self,
        workspace_id: &str,
        nonce: &str,
        decision: ApprovalDecision,
    ) -> Result<()> {
        let cell = {
            let s = self.state();
            let p = s
                .pending
                .get(workspace_id)
                .filter(|p| p.question.nonce == nonce && !p.deciding)
                .ok_or_else(|| {
                    error(
                        ComputerUseErrorCode::Interrupted,
                        "computer_use_decision_stale",
                    )
                })?;
            p.cell.clone()
        };
        if cell.finish(Ok(decision)) {
            Ok(())
        } else {
            Err(error(
                ComputerUseErrorCode::Interrupted,
                "computer_use_decision_stale",
            ))
        }
    }
    fn apply_decision(
        &self,
        workspace_id: &str,
        nonce: &str,
        decision: ApprovalDecision,
    ) -> Result<()> {
        let (owner, token, expected_app, grant_id, tier, risky, decision_token) = {
            let mut s = self.state();
            let p = s
                .pending
                .get_mut(workspace_id)
                .filter(|p| p.question.nonce == nonce && !p.deciding)
                .ok_or_else(|| {
                    error(
                        ComputerUseErrorCode::Interrupted,
                        "computer_use_decision_stale",
                    )
                })?;
            p.deciding = true;
            (
                p.owner.clone(),
                p.token.clone(),
                p.app.clone(),
                p.grant_id.clone(),
                p.question.control_tier,
                p.risky,
                p.cell.admission.clone(),
            )
        };
        self.require_decision_current(workspace_id, nonce, &owner, &token)?;
        if decision == ApprovalDecision::Deny {
            self.settle_decision_current(workspace_id, nonce, &owner, &token, decision)?;
            self.journal(
                &owner.run_id,
                "computer_use.approval_decided",
                [("decision", format!("{decision:?}"))],
            );
            return Err(error(
                if risky {
                    ComputerUseErrorCode::ActionConfirmationRequired
                } else {
                    ComputerUseErrorCode::TargetDenied
                },
                "The user declined Computer Use access.",
            ));
        }
        if !self.enabled()? {
            self.disable();
            return Err(retired_error());
        }
        if !risky {
            let app = self.find_app(&expected_app.id)?;
            if app.identity != expected_app.identity {
                return Err(error(
                    ComputerUseErrorCode::TargetChanged,
                    "computer_use_decision_stale",
                ));
            }
            self.require_decision_current(workspace_id, nonce, &owner, &token)?;
            let rule = ApplicationRule {
                grant_id: grant_id.clone(),
                identity: app.identity,
                display_name: app.display_name,
                control_tier: tier,
                decision: GrantDecision::Allow,
                scope: if decision == ApprovalDecision::AllowAlways {
                    GrantScope::Always
                } else {
                    GrantScope::Once
                },
                session_id: if decision == ApprovalDecision::AllowAlways {
                    None
                } else {
                    Some(owner.run_id.clone())
                },
                approved_at_ms: now_ms(),
                revoked_at_ms: None,
            };
            let envelope = RequestEnvelope {
                protocol_version: PROTOCOL_VERSION.into(),
                request_id: uuid::Uuid::new_v4().to_string(),
                run_id: MANAGEMENT.into(),
                turn_id: MANAGEMENT.into(),
                request: ComputerUseRequest::UpsertRule { rule },
            };
            let applied = self.native(envelope, Some(owner.clone()), decision_token);
            if self
                .require_decision_current(workspace_id, nonce, &owner, &token)
                .is_err()
            {
                let _ = self.management(ComputerUseRequest::RevokeRule {
                    grant_id: grant_id.clone(),
                    revoked_at_ms: now_ms(),
                });
                return Err(retired_error());
            }
            match applied? {
                ComputerUseResponse::RuleUpdated { .. } => {}
                ComputerUseResponse::Error { error } => return Err(error),
                _ => {
                    return Err(error(
                        ComputerUseErrorCode::Unavailable,
                        "computer_use_rule_update_failed",
                    ));
                }
            }
        }
        self.settle_decision_current(workspace_id, nonce, &owner, &token, decision)?;
        self.state().stopped.remove(&owner.run_id);
        self.journal(
            &owner.run_id,
            "computer_use.approval_decided",
            [("decision", format!("{decision:?}"))],
        );
        Ok(())
    }
    fn settle_decision_current(
        &self,
        workspace: &str,
        nonce: &str,
        owner: &OwnerAdmission,
        token: &AtomicBool,
        decision: ApprovalDecision,
    ) -> Result<()> {
        {
            let mut s = self.state();
            if !token.load(Ordering::Acquire) || !current(&s, owner) {
                return Err(retired_error());
            }
            let pending = s
                .pending
                .get_mut(workspace)
                .filter(|p| {
                    p.question.nonce == nonce
                        && p.deciding
                        && p.cell.admission.load(Ordering::Acquire)
                        && !p.settlement_attempted
                })
                .ok_or_else(retired_error)?;
            // Mark before the callback: withdrawal or callback failure must not
            // issue a second, contradictory settlement for this same nonce.
            pending.settlement_attempted = true;
        }
        if let Some(activity) = &self.collaborators.activity {
            std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                activity.settle(workspace, nonce, decision)
            }))
            .unwrap_or_else(|_| {
                Err(error(
                    ComputerUseErrorCode::Unavailable,
                    "computer_use_decision_settlement_failed",
                ))
            })?;
        }
        self.require_decision_current(workspace, nonce, owner, token)
    }
    fn require_decision_current(
        &self,
        workspace: &str,
        nonce: &str,
        owner: &OwnerAdmission,
        token: &AtomicBool,
    ) -> Result<()> {
        let s = self.state();
        if token.load(Ordering::Acquire)
            && current(&s, owner)
            && s.pending.get(workspace).is_some_and(|p| {
                p.question.nonce == nonce && p.deciding && p.cell.admission.load(Ordering::Acquire)
            })
        {
            Ok(())
        } else {
            Err(retired_error())
        }
    }
    fn risky(&self, envelope: &RequestEnvelope) -> Option<RiskyAction> {
        let s = self.state();
        let session = s.active.as_ref()?;
        if addressed_session(&envelope.request) != Some(session.id.as_str()) {
            return None;
        }
        let observation = s
            .observation
            .as_ref()
            .filter(|o| o.target_id == session.target.id);
        classify_risky_request(
            &envelope.request,
            observation,
            s.apps
                .get(&session.target.app_id)
                .map(|a| a.display_name.as_str()),
            session.target.title.as_deref(),
        )
    }
    fn handle_host_event(&self, event: ComputerUseResponse) {
        match event {
            ComputerUseResponse::SessionStopped { session_id, reason } => {
                let mut s = self.state();
                remember_ended(&mut s, &session_id);
                if s.active.as_ref().is_some_and(|a| a.id == session_id) {
                    let run = s.active.as_ref().unwrap().run_id.clone();
                    if reason.withdraws_approval() {
                        retire(&mut s, &run, true);
                    }
                    queue_session_terminal(&mut s);
                    s.active = None;
                    s.active_owner = None;
                    s.observation = None;
                    s.authority.applied_state = if s.flights.is_empty() {
                        AppliedState::Stopped
                    } else {
                        AppliedState::Stopping
                    };
                    s.authority.stop_error = None;
                }
            }
            ComputerUseResponse::Error { error } => {
                let mut s = self.state();
                s.authority.applied_state = AppliedState::Unknown;
                s.authority.stop_error = Some(error.message);
                s.observation = None;
            }
            _ => {}
        }
    }
    fn activity(
        &self,
        envelope: &RequestEnvelope,
        response: &ComputerUseResponse,
        question: Option<ApprovalQuestion>,
    ) {
        let Some(activity) = &self.collaborators.activity else {
            return;
        };
        let s = self.state();
        let Some(owner) = owner(&s, &envelope.run_id) else {
            return;
        };
        let session = s.active.as_ref();
        // `projectComputerUseWorkspaceActivity`: only these answers move the row.
        let status = if question.is_some() {
            "waiting_app_approval"
        } else {
            match response {
                ComputerUseResponse::SessionStarted { .. } | ComputerUseResponse::Observation { .. } => "observing",
                ComputerUseResponse::ActionCompleted { .. } => "acting",
                ComputerUseResponse::SessionStopped { .. } => "stopped",
                ComputerUseResponse::Error { .. } => "failed",
                _ => return,
            }
        };
        let (requested_app, requested_window) = match &envelope.request {
            ComputerUseRequest::BeginSession { app_id, window_id, .. } => (Some(app_id.clone()), Some(window_id.clone())),
            ComputerUseRequest::ListWindows { app_id } => (app_id.clone(), None),
            ComputerUseRequest::LaunchApp { app_id } => (Some(app_id.clone()), None),
            _ => (None, None),
        };
        let app_id = session.map(|a| a.target.app_id.clone()).or(requested_app);
        let app = app_id.as_ref().and_then(|id| s.apps.get(id));
        let target = session.map(|a| a.target.clone()).or_else(|| {
            app.and_then(|app| app.windows.iter().find(|w| Some(&w.id) == requested_window.as_ref()).cloned())
        });
        let record = ActivityRecord {
            workspace_id: owner.workspace_id,
            run_id: owner.run_id,
            session_id: session.map(|a| a.id.clone()),
            status: status.into(),
            app_display_name: app
                .map(|a| a.display_name.clone())
                .or_else(|| target.as_ref().and_then(|t| t.title.clone())),
            app_id,
            control_tier: target.as_ref().map(|t| t.control_tier),
            target_id: target.as_ref().map(|t| t.id.clone()).or(requested_window),
            target_title: target.as_ref().and_then(|t| t.title.clone()),
            pending_decision: question,
            failure: if let ComputerUseResponse::Error { error } = response {
                Some(error.code)
            } else {
                None
            },
        };
        drop(s);
        let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| activity.record(record)));
    }
    fn journal<const N: usize>(&self, run: &str, event: &str, fields: [(&str, String); N]) {
        if let Some(journal) = &self.collaborators.journal {
            let fields = fields.into_iter().map(|(k, v)| (k.into(), v)).collect();
            let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                journal.record(run, event, fields)
            }));
        }
    }
}
fn owner(s: &State, run: &str) -> Option<OwnerAdmission> {
    s.runs.get(run).map(|b| OwnerAdmission {
        run_id: run.into(),
        workspace_id: b.workspace.clone(),
        generation: b.generation,
    })
}
fn current(s: &State, admission: &OwnerAdmission) -> bool {
    owner(s, &admission.run_id).as_ref() == Some(admission)
}
fn retire(s: &mut State, run: &str, require_reapproval: bool) {
    let generation = s.generations.entry(run.into()).or_default();
    *generation += 1;
    s.authority.authority_epoch += 1;
    if let Some(binding) = s.runs.get_mut(run) {
        binding.token.store(false, Ordering::Release);
        binding.generation = *generation;
        binding.token = Arc::new(AtomicBool::new(true));
    }
    if require_reapproval {
        s.stopped.insert(run.into());
    }
    let pending = s
        .pending
        .iter()
        .filter(|(_, p)| p.owner.run_id == run)
        .map(|(w, _)| w.clone())
        .collect::<Vec<_>>();
    for workspace in pending {
        cancel_pending(s, &workspace);
    }
}
fn cancel_pending(s: &mut State, workspace: &str) {
    if let Some(p) = s.pending.remove(workspace) {
        queue_pending_settlement(s, &p);
        p.cell.cancel();
        s.activity_outbox.push(ActivityRecord {
            workspace_id: p.owner.workspace_id,
            run_id: p.owner.run_id.clone(),
            session_id: Some(format!("pending-{}", p.owner.run_id)),
            status: "stopped".into(),
            app_id: Some(p.app.id),
            app_display_name: Some(p.app.display_name),
            control_tier: Some(p.question.control_tier),
            target_id: None,
            target_title: None,
            pending_decision: None,
            failure: None,
        });
    }
}
fn queue_pending_settlement(s: &mut State, pending: &Pending) {
    if !pending.settlement_attempted {
        s.settlement_outbox.push((
            pending.owner.workspace_id.clone(),
            pending.question.nonce.clone(),
            ApprovalDecision::Deny,
        ));
    }
}
fn queue_session_terminal(s: &mut State) {
    if let (Some(session), Some(owner)) = (&s.active, &s.active_owner) {
        s.activity_outbox.push(ActivityRecord {
            workspace_id: owner.workspace_id.clone(),
            run_id: owner.run_id.clone(),
            session_id: Some(session.id.clone()),
            status: "stopped".into(),
            app_id: Some(session.target.app_id.clone()),
            app_display_name: s
                .apps
                .get(&session.target.app_id)
                .map(|a| a.display_name.clone()),
            control_tier: Some(session.target.control_tier),
            target_id: Some(session.target.id.clone()),
            target_title: session.target.title.clone(),
            pending_decision: None,
            failure: None,
        });
    }
}
fn remember_ended(s: &mut State, id: &str) {
    s.ended.retain(|v| v != id);
    s.ended.push_back(id.into());
    while s.ended.len() > 128 {
        s.ended.pop_front();
    }
}
fn addressed_session(request: &ComputerUseRequest) -> Option<&str> {
    match request {
        ComputerUseRequest::Observe { session_id, .. }
        | ComputerUseRequest::Act { session_id, .. }
        | ComputerUseRequest::StopSession { session_id, .. } => Some(session_id),
        _ => None,
    }
}
fn is_effect(request: &ComputerUseRequest) -> bool {
    matches!(
        request,
        ComputerUseRequest::BeginSession { .. }
            | ComputerUseRequest::Act { .. }
            | ComputerUseRequest::LaunchApp { .. }
            | ComputerUseRequest::OpenApp { .. }
    )
}
fn retired_error() -> ComputerUseError {
    error(
        ComputerUseErrorCode::Interrupted,
        "computer_use_run_authority_withdrawn",
    )
}

/// CU2-24n (Maintainer, 24 Nov 2026): a run in Full access may control
/// Codevalanche's own window, the one app whose block exists only so an agent
/// cannot press its own Allow. The host lifts the same block for the same
/// session (`begin_session_with_access`); every other blocked app stays blocked.
fn full_access_tier(tier: ControlTier, full_access: bool, display_name: &str) -> ControlTier {
    if full_access
        && tier == ControlTier::Denied
        && codevalanche_computer_use_protocol::is_codevalanche_itself(display_name)
    {
        ControlTier::Full
    } else {
        tier
    }
}

#[cfg(test)]
mod full_access_tests {
    use super::*;

    #[test]
    fn full_access_shows_only_codevalanche_as_controllable() {
        assert_eq!(full_access_tier(ControlTier::Denied, true, "Codevalanche.exe"), ControlTier::Full);
        assert_eq!(full_access_tier(ControlTier::Denied, false, "Codevalanche.exe"), ControlTier::Denied);
        assert_eq!(full_access_tier(ControlTier::Denied, true, "1Password.exe"), ControlTier::Denied);
        assert_eq!(full_access_tier(ControlTier::ViewOnly, true, "msedge.exe"), ControlTier::ViewOnly);
    }
}
