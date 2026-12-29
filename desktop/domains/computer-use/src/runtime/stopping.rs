//! Stop for a whole project, giving up a call or a question that waits, and
//! what the project's card says once a question or a start has ended.
use super::*;
use std::time::Instant;

impl ComputerUseRuntime {
    pub fn stop_workspace_session(
        &self,
        workspace_id: &str,
        session_id: &str,
    ) -> Result<StopResult> {
        // The card names the session at work, or the question that waits.
        // Either name stops every conversation of the project, and only those.
        let (runs, known) = {
            let mut s = self.state();
            let runs = s
                .runs
                .iter()
                .filter(|(_, b)| b.workspace == workspace_id)
                .map(|(run, _)| run.clone())
                .collect::<Vec<_>>();
            let working = s
                .active
                .as_ref()
                .filter(|a| runs.contains(&a.run_id))
                .map(|a| (a.id.clone(), a.run_id.clone()));
            let asking = s.pending.get(workspace_id).map(|p| {
                let named = session_id == format!("pending-{}", p.owner.run_id)
                    || p.shown_session.as_deref() == Some(session_id);
                (named, p.owner.run_id.clone())
            });
            // A card left behind by a question that already ended: Stop still
            // reaches whatever this project started after it, or finds it stopped.
            let left_behind = session_id
                .strip_prefix("pending-")
                .is_some_and(|run| runs.iter().any(|r| r == run));
            if !working.as_ref().is_some_and(|(id, _)| id == session_id)
                && !asking.as_ref().is_some_and(|(named, _)| *named)
                && !left_behind
            {
                return Err(error(
                    ComputerUseErrorCode::SessionNotFound,
                    "computer_use_session_not_found",
                ));
            }
            let owners = || s.flights.values().filter_map(|f| f.owner.as_ref());
            let in_flight = owners()
                .find(|o| o.workspace_id == workspace_id)
                .map(|o| o.run_id.clone());
            let another_project_works = working.is_none()
                && in_flight.is_none()
                && (s.active.is_some() || owners().next().is_some());
            for run in &runs {
                retire(&mut s, run, true);
            }
            if s.active.is_none() || working.is_some() {
                s.observation = None;
            }
            let known = working
                .map(|(_, run)| run)
                .or(in_flight)
                .or(asking.map(|(_, run)| run))
                .filter(|_| !another_project_works);
            (runs, known)
        };
        self.publish();
        // The run that holds the computer is the one the host must stop.
        let holder = self
            .host
            .control()
            .and_then(|port| port.snapshot().owner)
            .map(|o| o.run_id)
            .filter(|run| runs.contains(run));
        if let Some(run) = holder.or(known) {
            self.stop_native(StopReason::UserRequested, Some(&run));
        }
        let s = self.state();
        Ok(StopResult {
            ok: !matches!(
                s.authority.applied_state,
                AppliedState::Unknown | AppliedState::Stopping
            ),
            active_session_id: session_of(&s, workspace_id).map(|a| a.id.clone()),
        })
    }
    /// Asks the person, then checks that the Yes still holds. A call that ends
    /// here closes the card its question left on screen.
    pub(super) fn ask_and_check(
        &self,
        envelope: &RequestEnvelope,
        admission: &OwnerAdmission,
        token: &Arc<AtomicBool>,
        risky: Option<RiskyAction>,
        cancelled: &dyn Fn() -> bool,
    ) -> Result<()> {
        self.ask(envelope, admission, token.clone(), risky, cancelled)?;
        let held = self.still_wanted(admission, token, cancelled);
        self.close_left_card(envelope, admission, held)
    }
    fn still_wanted(
        &self,
        admission: &OwnerAdmission,
        token: &AtomicBool,
        cancelled: &dyn Fn() -> bool,
    ) -> Result<()> {
        self.require_current(admission, token)?;
        if !self.enabled()? {
            self.disable();
            return Err(retired_error());
        }
        if cancelled() {
            return Err(cancelled_error());
        }
        Ok(())
    }
    /// The start a person has just allowed.
    pub(super) fn start_after_yes(
        &self,
        envelope: &RequestEnvelope,
        admission: &OwnerAdmission,
        token: Arc<AtomicBool>,
        cancelled: &dyn Fn() -> bool,
    ) -> Result<ComputerUseResponse> {
        let started = self
            .reopen_admission()
            .and_then(|()| self.start(envelope, admission, token, cancelled));
        self.close_left_card(envelope, admission, started)
    }
    fn reopen_admission(&self) -> Result<()> {
        if let Some(port) = self.host.control() {
            let snapshot = port.snapshot();
            if snapshot.admission_closed {
                port.rearm(snapshot.authority_epoch)?;
            }
        }
        Ok(())
    }
    /// Sends the request; a session that starts for a call given up in the
    /// meantime is stopped before anyone can use it.
    pub(super) fn start(
        &self,
        envelope: &RequestEnvelope,
        admission: &OwnerAdmission,
        token: Arc<AtomicBool>,
        cancelled: &dyn Fn() -> bool,
    ) -> Result<ComputerUseResponse> {
        let response = self.native(envelope.clone(), Some(admission.clone()), token)?;
        if !matches!(envelope.request, ComputerUseRequest::BeginSession { .. }) || !cancelled() {
            return Ok(response);
        }
        if let ComputerUseResponse::SessionStarted { session } = &response {
            let open = || self.state().active.as_ref().is_some_and(|a| a.id == session.id);
            // Whoever else ended it in the meantime already confirmed its stop.
            if open() && !self.stop_started(&session.id, StopReason::RunCancelled) && open() {
                self.unknown("computer_use_late_session_stop_unconfirmed");
            }
        }
        Err(cancelled_error())
    }
    /// Stops exactly this session; whether the host confirmed it.
    pub(super) fn stop_started(&self, session_id: &str, reason: StopReason) -> bool {
        remember_ended(&mut self.state(), session_id);
        let stop = self.management(ComputerUseRequest::StopSession {
            session_id: session_id.into(),
            reason,
        });
        matches!(stop, Ok(ComputerUseResponse::SessionStopped { session_id: ended, .. }) if ended == session_id)
    }
    /// A question that ended without a Yes. A refusal is not a failure, and
    /// with a session still open the card goes back to it, so Stop stays.
    pub(super) fn question_ended(
        &self,
        envelope: &RequestEnvelope,
        admission: &OwnerAdmission,
        failure: &ComputerUseError,
    ) {
        let refused = matches!(
            failure.code,
            ComputerUseErrorCode::TargetDenied
                | ComputerUseErrorCode::ActionConfirmationRequired
                | ComputerUseErrorCode::Interrupted
        );
        if refused && session_of(&self.state(), &admission.workspace_id).is_none() {
            self.close_card(envelope, admission, failure);
        } else {
            self.activity(
                envelope,
                &ComputerUseResponse::Error {
                    error: failure.clone(),
                },
                None,
            );
        }
    }
    /// After a Yes the card reads as at work. When the call then ends with an
    /// error and no session, nothing else would ever close it.
    fn close_left_card<T>(
        &self,
        envelope: &RequestEnvelope,
        admission: &OwnerAdmission,
        result: Result<T>,
    ) -> Result<T> {
        if let Err(failure) = &result {
            self.close_card(envelope, admission, failure);
        }
        result
    }
    /// Writes the end of the card of `admission`'s question, unless the project
    /// has a session or a newer question of its own to show.
    fn close_card(
        &self,
        envelope: &RequestEnvelope,
        admission: &OwnerAdmission,
        failure: &ComputerUseError,
    ) {
        {
            let mut s = self.state();
            let workspace = &admission.workspace_id;
            if session_of(&s, workspace).is_some() || s.pending.contains_key(workspace) {
                return;
            }
            let ComputerUseRequest::BeginSession {
                app_id, window_id, ..
            } = &envelope.request
            else {
                return;
            };
            let app = s.apps.get(app_id);
            let record = ActivityRecord {
                workspace_id: workspace.clone(),
                run_id: admission.run_id.clone(),
                session_id: Some(format!("pending-{}", admission.run_id)),
                status: "stopped".into(),
                app_id: Some(app_id.clone()),
                app_display_name: app.map(|a| a.display_name.clone()),
                control_tier: app
                    .and_then(|a| a.windows.iter().find(|w| &w.id == window_id))
                    .map(|w| w.control_tier),
                target_id: None,
                target_title: None,
                pending_decision: None,
                failure: Some(failure.code),
            };
            s.activity_outbox.push(record);
        }
        self.publish();
    }
}

/// The session at work, when it belongs to this project.
pub(super) fn session_of<'a>(s: &'a State, workspace: &str) -> Option<&'a ComputerUseSession> {
    let owned = s.active_owner.as_ref()?.workspace_id == workspace;
    s.active.as_ref().filter(|_| owned)
}
/// What an answer turns the project's card into; `None` leaves it as it is.
/// A refused or failed request does not end the session it was sent to: the
/// agent still holds the application, so the card must keep offering Stop.
pub(super) fn card_status(
    response: &ComputerUseResponse,
    asking: bool,
    session_open: bool,
) -> Option<&'static str> {
    if asking {
        return Some("waiting_app_approval");
    }
    match response {
        ComputerUseResponse::SessionStarted { .. } | ComputerUseResponse::Observation { .. } => {
            Some("observing")
        }
        ComputerUseResponse::ActionCompleted { .. } => Some("acting"),
        ComputerUseResponse::SessionStopped { .. } => Some("stopped"),
        ComputerUseResponse::Error { .. } if session_open => Some("observing"),
        ComputerUseResponse::Error { .. } => Some("failed"),
        _ => None,
    }
}
/// Closes every question that waits, whatever its project.
pub(super) fn cancel_every_pending(s: &mut State) {
    let workspaces = s.pending.keys().cloned().collect::<Vec<_>>();
    for workspace in workspaces {
        cancel_pending(s, &workspace);
    }
}

pub(super) fn cancelled_error() -> ComputerUseError {
    error(
        ComputerUseErrorCode::Interrupted,
        "computer_use_confirmation_cancelled",
    )
}
/// The answer to a question, unless the call that asked is given up first;
/// an answer that arrives with or after that is not used.
pub(super) fn wait_for_answer(
    cell: &DecisionCell,
    limit: Option<Duration>,
    cancelled: &dyn Fn() -> bool,
) -> Result<ApprovalDecision> {
    const LOOK: Duration = Duration::from_millis(50);
    let started = Instant::now();
    loop {
        let left = limit.map_or(LOOK, |limit| limit.saturating_sub(started.elapsed()));
        let answer = cell.wait(Some(left.min(LOOK)));
        if cancelled() {
            cell.cancel();
            return Err(cancelled_error());
        }
        match answer {
            Err(e) if e.message == "computer_use_approval_timed_out"
                && (limit.is_none() || left > LOOK) => {}
            answer => return answer,
        }
    }
}
