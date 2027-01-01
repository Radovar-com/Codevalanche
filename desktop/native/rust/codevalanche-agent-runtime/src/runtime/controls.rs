use super::transitions::{ended, fail, text};
use super::*;
use crate::{
    actors::{ActorHandle, ControlCommand, ControlReply, UnreadAction},
    ports::ModelChoice,
};
use std::time::Duration;
use codevalanche_agent_control::questions as question_policy;

pub(crate) const RUN_NOT_LIVE: &str = "run_not_live";

/// Both kinds of answer wait for a reply to the native control command.
pub(crate) const NATIVE_REPLY_WAIT: Duration = Duration::from_secs(6);
/// A disconnected actor may still be writing the interrupted turn.
pub(crate) const QUESTION_EXIT_WAIT: Duration = Duration::from_secs(6);
/// The sentence a late answer to a request nobody waits for is refused with.
pub const NATIVE_APPROVAL_EXPIRED_MESSAGE: &str = "This request is no longer waiting for an answer: the agent that asked has stopped (for example, after a restart). Nothing was allowed or denied.";
const WORKER_FOLDER_PROOF: &str = "workerExecutionFolderProof";
const PROJECT_FOLDER_PROOF: &str = "projectExecutionFolderProof";
pub(crate) const APPROVAL_NOT_PENDING: &str = "codevalanche_agent_approval_not_pending";
pub(crate) const APPROVAL_SCOPE_MISMATCH: &str = "codevalanche_agent_approval_scope_mismatch";
pub(crate) const NATIVE_APPROVAL_EXPIRED: &str = "native_approval_expired";
pub(crate) const NATIVE_APPROVAL_NOT_DELIVERED: &str = "native_approval_not_delivered";

/// A card names the latest request of this ID, even if the provider reused the ID.
pub(crate) fn current_approval_request<'a>(events: &'a [Value], body: &Value) -> AgentResult<(usize, &'a Value)> {
    let not_pending = || fail(APPROVAL_NOT_PENDING);
    let mut requests = events.iter().enumerate().rev().filter(|(_, event)| {
        event["kind"] == "approval.requested" && event["payload"]["approvalId"] == body["approvalId"]
    });
    let (index, requested) = requests.next().ok_or_else(not_pending)?;
    if requested["payload"]["scope"] != body["scope"] {
        return Err(fail(APPROVAL_SCOPE_MISMATCH));
    }
    let reference = body.get("expectedRequestEventRef");
    let revision = body.get("expectedRequestRevision");
    if reference.is_none() && revision.is_none() {
        return if requests.next().is_none() { Ok((index, requested)) } else { Err(not_pending()) };
    }
    let seq = requested["seq"].as_u64().filter(|seq| *seq > 0).ok_or_else(not_pending)?;
    let run_id = requested["runId"].as_str().ok_or_else(not_pending)?;
    let event_ref = format!("native-request:{run_id}:{seq}");
    if revision.is_some_and(|rev| rev.as_u64() != Some(seq))
        || reference.is_some_and(|reference| reference.as_str() != Some(event_ref.as_str()))
    {
        return Err(not_pending());
    }
    Ok((index, requested))
}

impl NativeRuntime {
    /// An `external_agent.run` folder other than the run's workspace root:
    /// admitted only when the host vouches for it as this conversation's own
    /// checkout (an absolute, existing folder).
    pub(super) fn admits_checkout(&self, ctx: &AgentContext, state: &Value, folder: &Value) -> bool {
        let Some(folder) = folder.as_str().map(std::path::Path::new).filter(|f| f.is_absolute() && f.is_dir()) else {
            return false;
        };
        let workspace = &state["workspace"];
        let Ok(scope) = self.services.conversations.read_scope(ctx, text(&workspace["id"]), workspace["conversationId"].as_str(), None) else {
            return false;
        };
        self.services.host.admits_checkout(ctx, &scope, folder)
    }
    /// The checkout the host assigned to this run's conversation, if any.
    pub(super) fn assigned_checkout(&self, ctx: &AgentContext, state: &Value) -> AgentResult<Option<std::path::PathBuf>> {
        let workspace = &state["workspace"];
        let scope = self.services.conversations.read_scope(ctx, text(&workspace["id"]), workspace["conversationId"].as_str(), None)?;
        self.services.host.assigned_checkout(ctx, &scope)
    }
    /// The scope an `external_agent.run` drives its native process in: the
    /// admitted checkout named by its input, else the run's own scope.
    /// 1.1.70 review #4: a checkout named by the input that is no longer
    /// admitted (removed, or no longer the agent's) refuses the run; it
    /// never moves to the project folder.
    pub(super) fn checkout_scope(&self, ctx: &AgentContext, scope: &RunScope, input: &Value) -> AgentResult<RunScope> {
        let root = format!("{}", scope.workspace_root.display());
        match input.get("workspaceRoot").and_then(Value::as_str) {
            Some(folder) if folder != root && !folder.is_empty() => {
                let candidate = std::path::Path::new(folder);
                if candidate.is_absolute() && candidate.is_dir() && self.services.host.admits_checkout(ctx, scope, candidate) {
                    Ok(RunScope { workspace_root: candidate.to_path_buf(), ..scope.clone() })
                } else {
                    Err(crate::AgentError::new(409, "codevalanche_agent_run_checkout_unavailable",
                        "The agent's own copy of the project is no longer available; the run does not move to the project folder."))
                }
            }
            _ => Ok(scope.clone()),
        }
    }
    pub fn request_tool(
        &self,
        ctx: &AgentContext,
        id: &str,
        input: &Value,
    ) -> AgentResult<WireProjection> {
        self.request_tool_with_harness_fallback(ctx, id, input, false, None)
    }
    /// Only native harness adoption can attest that it generated the opening.
    pub(super) fn request_tool_with_harness_fallback(
        &self, ctx: &AgentContext, id: &str, input: &Value, harness_fallback: bool, restart_source: Option<&str>,
    ) -> AgentResult<WireProjection> {
        let transition = self.transition_for_run(id)?;
        let _serial = transition.lock().map_err(|_| fail(super::RUN_OWNER_POISONED))?;
        let state = self.mutable_state(ctx, id)?;
        let capability = text(&input["capabilityId"]);
        let provider = text(&input["providerId"]);
        if capability.is_empty() || provider.is_empty() {
            return Err(fail("tool_request_invalid"));
        }
        let tool_id = match input["toolCallId"].as_str() {
            Some(id) if !id.is_empty() => id.into(),
            _ => self.store.allocate_id("tool")?,
        };
        let mut body = input.get("toolInput").cloned().unwrap_or(Value::Null);
        if let Some(fields) = body.as_object_mut() {
            fields.remove(super::harness_turns::HARNESS_TURN_FALLBACK_INPUT_FIELD);
            // "Reia singură": only the app's own resume pass marks its turn.
            fields.remove(super::restart_resume::INPUT_FIELD);
            if restart_source.is_some() && capability == "external_agent.run" {
                fields.insert(super::restart_resume::INPUT_FIELD.into(), json!(true));
            }
            if harness_fallback && capability == "external_agent.run"
                && fields.get(super::harness_turns::HARNESS_TURN_INPUT_FIELD) == Some(&json!(true))
            {
                fields.insert(super::harness_turns::HARNESS_TURN_FALLBACK_INPUT_FIELD.into(), json!(true));
            }
        }
        if body.is_object() {
            let root = state["workspace"]["rootRef"]
                .as_str()
                .unwrap_or("")
                .strip_prefix("local:")
                .unwrap_or("");
            // A worker's own conversation starts in its assigned checkout even
            // when its input carries the project's root (a direct message from
            // the owner): only an explicit, admitted folder overrides it.
            if capability == "external_agent.run"
                && body.get("workspaceRoot").map_or(true, |given| given == root || given.as_str() == Some(""))
            {
                if let Some(assigned) = self.assigned_checkout(ctx, &state)? {
                    body["workspaceRoot"] = json!(assigned.display().to_string());
                }
            }
            // 1.1.70.4 Astra #3: a conversation from 1.1.70.2 saved the root of
            // its agent's copy (the project's subfolder was not kept then). The
            // copy's root is the parent of the folder the agent is assigned now:
            // the run continues in that folder, as a new conversation would.
            if capability == "external_agent.run" {
                if let Some(given) = body.get("workspaceRoot").and_then(Value::as_str).filter(|g| *g != root && !g.is_empty()).map(std::path::PathBuf::from) {
                    if let Some(assigned) = self.assigned_checkout(ctx, &state)? {
                        if assigned != given
                            && assigned.starts_with(&given)
                            && assigned.is_dir()
                            && self.admits_checkout(ctx, &state, &json!(given))
                        {
                            body["workspaceRoot"] = json!(assigned.display().to_string());
                        }
                    }
                }
            }
            let checkout = match body.get("workspaceRoot") {
                Some(given) if given != root => {
                    if !self.admits_checkout(ctx, &state, given) {
                        return Err(fail("codevalanche_agent_run_workspace_root_mismatch"));
                    }
                    true
                }
                _ => false,
            };
            if body.get("workspaceRoot").is_some() && !checkout {
                body["workspaceRoot"] = json!(root);
            }
        }
        for old in state["toolCalls"].as_array().into_iter().flatten() {
            if old["toolCallId"] == tool_id {
                if old["capabilityId"] == capability
                    && old["providerId"] == provider
                    && canonical_json(&old["input"]) == canonical_json(&body)
                {
                    return self.state_unchecked(id);
                }
                return Err(fail("tool_request_conflict"));
            }
        }
        if capability == "terminal.exec"
            && state["toolCalls"]
                .as_array()
                .into_iter()
                .flatten()
                .any(|t| {
                    t["capabilityId"] == capability
                        && matches!(text(&t["status"]), "requested" | "running")
                })
        {
            return Err(fail("terminal_session_busy"));
        }
        let reservation = self.reservation(ctx, id, &state)?;
        reservation.assert_current()?;
        let mut payload = json!({"toolCallId":tool_id,"capabilityId":capability,"providerId":provider,"input":body,"cancelPolicy":input.get("cancelPolicy").unwrap_or(&json!(super::policy::default_cancel_policy(capability)))});
        if capability == "external_agent.run" {
            let proof = reservation.bind_execution_folder(&body)?;
            if let Some(source) = restart_source.or_else(|| state["retryOfRunId"].as_str()) {
                let scope = self.authorize_state(ctx, &state)?;
                self.verify_previous_execution_folder(ctx, &scope, source, proof.as_ref())?;
            }
            match proof {
                Some(ExecutionFolderProof::Project(digest)) => payload[PROJECT_FOLDER_PROOF] = json!(digest),
                Some(ExecutionFolderProof::Worker { digest, .. }) => payload[WORKER_FOLDER_PROOF] = json!(digest),
                None => {}
            }
        }
        if let Some(deadline) = input.get("deadlineAt") {
            payload["_explicitDeadlineAt"] = deadline.clone();
        }
        self.commit_tool(id, "tool.requested", &payload, &ctx.now)?;
        self.state_unchecked(id)
    }

    fn verify_previous_execution_folder(
        &self, ctx: &AgentContext, scope: &RunScope, source: &str, proof: Option<&ExecutionFolderProof>,
    ) -> AgentResult<()> {
        let previous = self.state_unchecked(source)?;
        let previous_scope = self.authorize_state(ctx, previous.logic_view())?;
        let events = self.store.read_run(source)?;
        let tool = events.iter().rev().find(|event| {
            event["kind"] == "tool.requested" && event["payload"]["capabilityId"] == "external_agent.run"
        });
        let same_folder = tool.is_none_or(|tool| {
            let payload = &tool["payload"];
            match (payload.get(WORKER_FOLDER_PROOF), payload.get(PROJECT_FOLDER_PROOF), proof) {
                (Some(expected), None, Some(ExecutionFolderProof::Worker { digest, legacy_detached_digest })) =>
                    expected.as_str().is_some_and(|expected| expected == digest.as_str() || legacy_detached_digest.as_deref() == Some(expected)),
                (None, Some(expected), Some(ExecutionFolderProof::Project(digest))) =>
                    expected.as_str() == Some(digest.as_str()),
                // An older journal can still name the registered project
                // root. A path alone cannot establish an isolated assignment.
                (None, None, None | Some(ExecutionFolderProof::Project(_))) =>
                    payload["input"]["workspaceRoot"].as_str()
                        .filter(|path| !path.is_empty())
                        .is_none_or(|path| std::path::Path::new(path) == scope.workspace_root),
                _ => false,
            }
        });
        if previous_scope != *scope || !same_folder {
            return Err(crate::AgentError::new(409, "codevalanche_agent_run_checkout_unavailable",
                "The agent's own copy of the project is no longer available; the run does not move to the project folder."));
        }
        Ok(())
    }
    pub(super) fn reservation(
        &self,
        ctx: &AgentContext,
        id: &str,
        state: &Value,
    ) -> AgentResult<Arc<dyn RunReservation>> {
        if let Some(run) = self
            .owned
            .lock()
            .map_err(|_| fail(super::RUN_OWNER_POISONED))?
            .get(id)
        {
            return Ok(run.reservation.clone());
        }
        let scope = self.authorize_state(ctx, state)?;
        let events = self.store.read_run(id)?;
        let binding =
            &events.first().ok_or_else(|| fail(super::RUN_NOT_FOUND))?["payload"]["nativeRunBinding"];
        let reservation = self.services.host.recover(ctx, &scope, binding)?;
        reservation.assert_current()?;
        self.keep_recovered_reservation(id, scope, reservation.clone(), None)?;
        Ok(reservation)
    }

    /// Only the queued Start route calls this, after binding the current
    /// claim to the exact journaled run. A prior input can have reached the
    /// actor, so only a journal containing the lone Start can renew custody.
    pub(crate) fn restore_unstarted_queue_reservation(
        &self, ctx: &AgentContext, id: &str, claim: &Value,
    ) -> AgentResult<()> {
        if self.owned.lock().map_err(|_| fail(super::RUN_OWNER_POISONED))?.contains_key(id) {
            return Ok(());
        }
        let observed = self.state(ctx, id)?;
        let scope = self.authorize_state(ctx, observed.logic_view())?;
        let _admission = self.services.host.lock_admission(ctx, &scope)?;
        let transition = self.transition_for_scope(&scope)?;
        let _serial = transition.lock().map_err(|_| fail(super::RUN_OWNER_POISONED))?;
        if self.run_worker_active(id) {
            return Ok(());
        }
        let events = self.store.read_run(id)?;
        let [first] = events.as_slice() else { return Ok(()) };
        let start = &first["payload"];
        let binding = &start["nativeRunBinding"];
        if binding["origin"] != "queue" || claim["claimantId"] != crate::workspace::queue_tick::CLAIMANT_ID {
            return Ok(());
        }
        let state = self.mutable_state(ctx, id)?;
        if !self.store.runtime_truth().is_ok_and(|truth| truth["truthMode"] == "durable")
            || first["kind"] != "run.started" || first["runId"] != id
            || (start["admittedVia"] != super::OWNER_ROUTE_MARK && start["admittedVia"] != super::AUTOMATIC_QUEUE_MARK)
            || start.get("studioSendV1").is_some()
            || start["workspace"]["queueClaim"] != *claim
            || binding["runId"] != id || binding["tenantId"] != scope.tenant_id
            || binding["userId"] != scope.actor_id || binding["workspaceId"] != scope.workspace_id
            || binding["conversationId"] != scope.conversation_id
            || start["admissionRequestId"] != binding["admissionRequestId"]
            || start["admissionRequestHash"] != binding["requestSha256"]
        {
            return Err(fail("native_run_binding_mismatch"));
        }
        match self.reservation(ctx, id, &state) {
            Ok(_) => return Ok(()),
            Err(error) if error.code == "fn3_reservation_not_owned" => {}
            Err(error) => return Err(error),
        }
        let request = AdmissionRequest {
            scope: scope.clone(),
            run_id: id.to_owned(),
            requested_run_id: Some(id.to_owned()),
            admission_request_id: binding["admissionRequestId"].as_str()
                .ok_or_else(|| fail("native_run_binding_mismatch"))?.to_owned(),
            request_sha256: binding["requestSha256"].as_str()
                .ok_or_else(|| fail("native_run_binding_mismatch"))?.to_owned(),
            by_owner: start["admittedVia"] == super::OWNER_ROUTE_MARK,
        };
        let reservation = self.services.host.renew_unstarted_queue_reservation(ctx, &request, binding)?;
        if reservation.binding() != *binding {
            return Err(fail("native_run_binding_mismatch"));
        }
        reservation.assert_current()?;
        self.keep_recovered_reservation(id, scope, reservation, start["goal"].as_str().map(str::to_owned))
    }

    fn keep_recovered_reservation(&self, id: &str, scope: RunScope, reservation: Arc<dyn RunReservation>,
        accepted_prompt: Option<String>) -> AgentResult<()> {
        self.owned
            .lock()
            .map_err(|_| fail(super::RUN_OWNER_POISONED))?
            .insert(
                id.into(),
                super::admission::OwnedRun {
                    scope,
                    reservation,
                    actor: None,
                    physical: None,
                    retained_tasks: Vec::new(),
                    conversation_erased: false,
                    retained_stop: None,
                    retained_settlement: super::admission::RetainedSettlement::Pending,
                    executing: false,
                    foreground: None,
                    publication_error: None,
                    transcript_projection_error: None,
                    choice: None,
                    model: None,
                    accepted_prompt,
                    retained_events: Vec::new(),
                    quota_pause: None,
                    quota_pause_error: None,
                    quota_cycle: None,
                    accepted_materials: Default::default(),
                    harness: None,
                    own_turn: false,
                    stop_requested: Default::default(),
                    effective_permission: Default::default(),
                    live_pick: Default::default(),
                    preview_servers: Default::default(),
                },
            );
        Ok(())
    }
    pub(super) fn actor(&self, id: &str) -> AgentResult<ActorHandle> {
        self.owned
            .lock()
            .map_err(|_| fail(super::RUN_OWNER_POISONED))?
            .get(id)
            // S4-A02: a held actor's handle is bound to its holder now.
            .and_then(|r| r.held_handle(id))
            .ok_or_else(|| fail(RUN_NOT_LIVE))
    }
    pub fn cancel(&self,ctx:&AgentContext,id:&str,reason:&str)->AgentResult<WireProjection>{
        self.cancel_with_outcome(ctx,id,reason)?.result
    }
    /// Check of 1.1.58: a conversation deleted or archived stops the runs it
    /// still has going (answering, or waiting for the local engine), so none of
    /// them keeps the engine. Returns how many were stopped.
    pub fn cancel_conversation_runs(&self, ctx: &AgentContext, workspace_id: &str, conversation_id: &str, reason: &str) -> usize {
        let (ids, idle_actors): (Vec<String>, Vec<crate::actors::controls::ActorHandle>) = match self.owned.lock() {
            Ok(owned) => {
                let mut active = Vec::new();
                let mut idle = Vec::new();
                for (id, run) in owned.iter() {
                    if run.scope.workspace_id != workspace_id || run.scope.conversation_id != conversation_id {
                        continue;
                    }
                    if run.executing {
                        active.push(id.clone());
                    } else if let Some(actor) = run.held_handle(id) {
                        if actor.is_retained() {
                            idle.push(actor);
                        }
                    }
                }
                (active, idle)
            }
            Err(_) => return 0,
        };
        for actor in idle_actors {
            actor.retire();
        }
        ids.iter().filter(|id| self.cancel(ctx, id, reason).is_ok()).count()
    }
    /// Called only after permanent deletion succeeds, never for ordinary Stop or archive.
    /// The same lock guards actor_parked. Either we find a retained owner here
    /// or the finishing turn observes the deletion before offering another turn.
    pub fn retire_erased_conversation(
        &self, projects: &codevalanche_projects::ProjectsContext, workspace_id: &str, conversation_id: &str,
    ) {
        let parked: Vec<_> = {
            let Ok(mut runs) = self.owned.lock() else { return };
            runs.iter_mut().filter_map(|(id, run)| {
                let scope = &run.scope;
                if scope.tenant_id != projects.tenant_id || scope.actor_id != projects.owner_id
                    || scope.workspace_id != workspace_id || scope.conversation_id != conversation_id {
                    return None;
                }
                run.conversation_erased = true;
                run.held_handle(id).filter(|actor| actor.is_retained())
            }).collect()
        };
        // A handover invalidates the bound handle before it can affect the new owner.
        for actor in parked {
            actor.retire();
        }
    }
    // A failed Claude turn can publish a background-only Job without an
    // actor_parked event. Reconcile it before the worker releases its lease.
    pub(super) fn retire_erased_background(&self, actor: &super::retained::PhysicalActor) {
        let Ok(id) = actor.current_run() else { return };
        let Ok(runs) = self.owned.lock() else { return };
        if runs.get(&id).is_some_and(|run| run.conversation_erased) {
            if let Some(owner) = actor.bound_handle(&id) {
                owner.retire();
            }
        }
    }
    pub fn revoke(&self, id: &str) -> AgentResult<()> {
        let runs = self.owned.lock().map_err(|_| fail(super::RUN_OWNER_POISONED))?;
        let run = runs.get(id).ok_or_else(|| fail(RUN_NOT_LIVE))?;
        // RV2 G3: on behalf of this run, only while it holds the actor.
        if let Some(actor) = run.held_handle(id) {
            actor.retire();
        }
        run.reservation.revoke()?;
        Ok(())
    }
    pub fn effort(
        &self,
        ctx: &AgentContext,
        id: &str,
        choice: ModelChoice,
        effort: Option<String>,
    ) -> AgentResult<ControlReply> {
        let state=self.state(ctx,id)?;
        if ended(state.logic_view())||self.actor(id).is_err(){return Ok(ControlReply::NextTurn)}
        state.assert_policy_known()?;
        self.control(
            id,
            ControlCommand::Effort {
                picked_choice: choice,
                effort,
            },
        )
    }
    pub fn permission_mode(
        &self,
        ctx: &AgentContext,
        id: &str,
        choice: ModelChoice,
        mode: String,
    ) -> AgentResult<ControlReply> {
        let state = self.state(ctx, id)?;
        if self.actor(id).is_err(){return Ok(ControlReply::NextTurn)}
        // A kept CLI stays in the mode it took: its next turn has to know it.
        let kept = self.owned.lock().map_err(|_| fail(super::RUN_OWNER_POISONED))?.get(id).and_then(|run| run.physical.clone());
        if ended(state.logic_view()) {
            // The turn is over, but Claude Code may still wait for a background
            // command and start a turn by itself: a stricter pick reaches it now.
            // A wider one waits for the person's own message.
            if !kept.as_ref().is_some_and(|physical| physical.handle.is_retained() && physical.lowers(state.logic_view(), &mode)) {
                return Ok(ControlReply::NextTurn);
            }
        } else {
            state.assert_policy_known()?;
            self.reservation(ctx, id, state.logic_view())?
                .authorize_effect("native.permission.mode", &json!({"mode":mode}))?;
        }
        let full = mode == "bypassPermissions";
        let pick = kept.as_ref().map(|physical| physical.mode_asked()).transpose()?;
        let reply = self.control(
            id,
            ControlCommand::Permission {
                picked_choice: choice,
                mode: mode.clone(),
            },
        );
        if let (Some(physical), Some(pick)) = (&kept, pick) {
            physical.mode_answered(pick, &mode, reply.as_ref().ok())?;
        }
        let reply = reply?;
        // n11695: Claude Code took the mode live (as Shift+Tab in its
        // terminal), so the app's own questions in this turn follow it too.
        if reply == ControlReply::Accepted {
            if let Some(run) = self.owned.lock().map_err(|_| fail(super::RUN_OWNER_POISONED))?.get(id) {
                let pick = if full { super::admission::LIVE_PICK_FULL } else { super::admission::LIVE_PICK_ASKS };
                run.live_pick.store(pick, std::sync::atomic::Ordering::SeqCst);
            }
        }
        Ok(reply)
    }
    /// `controlCodexCliSubagent`: a Stop or a message for one of a live Codex
    /// run's own agents. A run without that live connection is `run_not_live`;
    /// an unanswered request is `turn_rejected`, as the incumbent's timeout.
    pub fn subagent_control(&self, id: &str, command: ControlCommand) -> Result<(), String> {
        let Some(receive) = self.actor(id).ok().and_then(|actor| actor.submit(command).ok()) else {
            return Err(RUN_NOT_LIVE.into());
        };
        match receive.recv_timeout(Duration::from_secs(10)).unwrap_or(ControlReply::Indeterminate) {
            ControlReply::Accepted => Ok(()),
            ControlReply::Refused(code) => Err(code),
            ControlReply::NextTurn => Err(RUN_NOT_LIVE.into()),
            ControlReply::Indeterminate => Err("turn_rejected".into()),
        }
    }
    /// "Send now" and the X of a message the running turn took and has not read.
    /// `Err` says it stays as it is: read already, or an agent that has neither.
    pub fn unread_message(&self, id: &str, message_id: &str, action: UnreadAction) -> Result<(), String> {
        let command = ControlCommand::Unread { action, message_id: message_id.to_owned() };
        match self.control(id, command) {
            Ok(ControlReply::Accepted) => Ok(()),
            Ok(ControlReply::Refused(code)) => Err(code),
            Ok(ControlReply::NextTurn) => Err("message_action_unsupported".into()),
            Ok(ControlReply::Indeterminate) => Err("message_action_unanswered".into()),
            Err(_) => Err(RUN_NOT_LIVE.into()),
        }
    }
    pub(super) fn control(&self, id: &str, command: ControlCommand) -> AgentResult<ControlReply> {
        let receive = self.actor(id)?.submit(command).map_err(fail)?;
        Ok(receive
            .recv_timeout(NATIVE_REPLY_WAIT)
            .unwrap_or(ControlReply::Indeterminate))
    }
    /// Writes the owner's answer on the run. Delivering it is the caller's.
    pub(super) fn record_approval(&self, ctx: &AgentContext, id: &str, body: &Value) -> AgentResult<()> {
        let transition = self.transition_for_run(id)?;
        let _serial = transition.lock().map_err(|_| fail(super::RUN_OWNER_POISONED))?;
        let wire = self.state(ctx, id)?;
        wire.assert_policy_known()?;
        let state = wire.logic_view().clone();
        let approval = text(&body["approvalId"]);
        let scope = text(&body["scope"]);
        let events = self.store.read_run(id)?;
        let (_, requested) = current_approval_request(&events, body)?;
        let request = &requested["payload"];
        if request["nativeRequest"].is_object()
            && (!self
                .owned
                .lock()
                .map_err(|_| fail(super::RUN_OWNER_POISONED))?
                .get(id)
                .is_some_and(|r| r.executing && r.actor.is_some())
                || !self
                    .native_requests
                    .lock()
                    .map_err(|_| fail(super::RUN_OWNER_POISONED))?
                    .contains_key(&(id.into(), approval.into())))
        {
            return Err(crate::AgentError::new(409,NATIVE_APPROVAL_EXPIRED,NATIVE_APPROVAL_EXPIRED_MESSAGE));
        }
        if events.iter().any(|e| {
            matches!(
                text(&e["kind"]),
                "run.finished" | "run.failed" | "run.cancelled"
            )
        }) {
            return Err(fail(super::RUN_TERMINAL));
        }
        if !state["pendingApprovalIds"]
            .as_array()
            .into_iter()
            .flatten()
            .any(|a| a == approval)
        {
            return Err(fail(APPROVAL_NOT_PENDING));
        }
        let deny = body["grant"] == "deny";
        if !deny {
            self.reservation(ctx, id, &state)?.assert_current()?;
        }
        let mut payload = request.clone();
        payload["grant"] = body.get("grant").cloned().unwrap_or(json!("auto"));
        // `serviceKernelGrant`: what the journal records for a tool's own question.
        let kernel = super::tool_approvals::kernel_grant(
            text(&request["nativeRequest"]["method"]),
            text(&payload["grant"]),
        )
        .to_owned();
        let batched = body["batched"] == true && kernel == "batch";
        payload["grant"] = json!(kernel);
        payload["boundary"] = body
            .get("boundary")
            .cloned()
            .unwrap_or_else(|| request.get("boundary").cloned().unwrap_or(json!("run")));
        if !deny {
            if let Some(boundary) = body.get("boundary") {
                payload["submittedBoundary"] = boundary.clone();
            }
        }
        payload["boundary"] = json!(super::policy::approval_boundary(
            scope,
            text(&payload["boundary"])
        ));
        if let Some(reason) = body.get("reason") {
            payload["reason"] = reason.clone();
        }
        self.commit(
            id,
            if deny {
                "approval.rejected"
            } else if batched {
                "approval.batched"
            } else {
                "approval.granted"
            },
            &payload,
            &ctx.now,
        )?;
        Ok(())
    }
    /// Gives a written answer to the agent that asked.
    pub(super) fn deliver_approval(self: &Arc<Self>, ctx: &AgentContext, id: &str, body: &Value) -> AgentResult<WireProjection> {
        let events = self.store.read_run(id)?;
        let native = current_approval_request(&events, body)?.1["payload"].get("nativeRequest").cloned().map(|n| {
            let raw = self
                .native_requests
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .get(&(id.into(), text(&body["approvalId"]).into()))
                .cloned()
                .unwrap_or(Value::Null);
            (n, raw)
        });
        // The answer was recorded; wait to rejoin the local engine line unless
        // this non-native denial ends the run immediately without resuming.
        if native.is_some() || body["grant"] != "deny" {
            if let Some(model) = self.owned.lock().ok().and_then(|owned| owned.get(id).and_then(|run| run.model.clone())) {
                model.rejoin_local_turn();
            }
        }
        if native.as_ref().is_some_and(|(_, raw)| super::tool_approvals::is_tool_request(raw)) {
            let approval = text(&body["approvalId"]);
            let delivered = super::tool_approvals::deliver(
                id,
                approval,
                text(&body["scope"]),
                super::tool_approvals::ToolDecision::from_grant(text(&body["grant"])),
            );
            self.native_requests
                .lock()
                .map_err(|_| fail(super::RUN_OWNER_POISONED))?
                .remove(&(id.into(), approval.into()));
            if !delivered {
                return Err(super::answer_turn::not_delivered());
            }
        } else if let Some((native, raw)) = native {
            // n10 NATIV: the harness's own card; the person's answer goes to
            // the harness as given, as in its CLI.
            let result = super::native_controls::approval_response_with_reason(
                text(&raw["_protocol"]),
                text(&native["method"]),
                &raw["params"],
                text(&body["grant"]),
                body["reason"].as_str(),
            );
            let reply = self.control(
                id,
                ControlCommand::Respond {
                    id: raw["id"].clone(),
                    result,
                    error: None,
                },
            )?;
            self.native_requests
                .lock()
                .map_err(|_| fail(super::RUN_OWNER_POISONED))?
                .remove(&(id.into(), text(&body["approvalId"]).into()));
            if reply != ControlReply::Accepted {
                return Err(super::answer_turn::not_delivered());
            }
        } else if body["grant"] == "deny" {
            return self.settle_denied(ctx, id);
        } else {
            self.execute(ctx, id)?;
        }
        self.state_unchecked(id)
    }
    /// Writes the owner's answer on the run, to the question it names among those the run
    /// waits on, and returns that question with the agent's own request for it, read before
    /// the agent can take it back. Delivering it is the caller's.
    pub(crate) fn record_question_answer(&self, ctx: &AgentContext, id: &str, body: &Value) -> AgentResult<(Value, Option<Value>)> {
        let transition = self.transition_for_run(id)?;
        let _serial = transition.lock().map_err(|_| fail(super::RUN_OWNER_POISONED))?;
        // n10 V5: the card's answer to a request that is gone (settled,
        // or its run ended) is one refusal the card reads.
        let elicitation = body["elicitation"].is_object();
        let closed = super::codex_elicitation::closed;
        let state = match self.mutable_state(ctx, id) {
            Err(error) if elicitation && super::codex_elicitation::run_ended(&error.code) => return Err(closed()),
            state => state?,
        };
        let open = crate::kernel::open_questions(&state);
        let pending = open.iter().find(|q| q["requestId"] == body["requestId"]).unwrap_or(&state["pendingUserQuestion"]);
        if pending["status"] != "waiting" || (elicitation && pending["requestId"] != body["requestId"]) {
            return Err(if elicitation { closed() } else { fail(question_policy::ALREADY_SETTLED) });
        }
        if pending["requestId"] != body["requestId"] {
            return Err(fail(question_policy::IDENTITY_MISMATCH));
        }
        let answers = if pending["elicitation"].is_object() {
            super::codex_elicitation::response(&pending["elicitation"], text(&body["elicitation"]["action"]), &body["elicitation"]["content"])
                .map_err(|(field, rule)| {
                    let code = super::codex_elicitation::CONTENT_INVALID;
                    let mut error = crate::AgentError::new(400, code, code);
                    error.details = Some(json!({"field": field, "rule": rule}));
                    error
                })?
        } else if codevalanche_agent_control::questions::valid_answers(&pending["questions"], &body["answers"]) {
            body["answers"].clone()
        } else {
            return Err(fail(question_policy::ANSWER_INVALID));
        };
        self.commit(id,"user_question.answered",&json!({"requestId":pending["requestId"],"toolCallId":pending["toolCallId"],"providerId":pending["providerId"],"answers":answers}),&ctx.now)?;
        let mut pending = pending.clone();
        pending["answers"] = answers;
        let native = self
            .native_requests
            .lock()
            .map_err(|_| fail(super::RUN_OWNER_POISONED))?
            .get(&(id.into(), text(&pending["requestId"]).into()))
            .cloned();
        Ok((pending, native))
    }
    /// Gives a written answer to the question `pending` to the agent that asked, with `native`,
    /// the agent's own request.
    pub(super) fn deliver_question(self: &Arc<Self>, ctx: &AgentContext, id: &str, pending: &Value, native: Option<Value>) -> AgentResult<WireProjection> {
        let body = &json!({"answers": pending["answers"]});
        // The turn goes on only when nothing else it asked still waits.
        let goes_on = self.state_unchecked(id)?.logic_view()["pendingUserQuestion"]["status"] != "waiting";
        if let Some(model) = self.owned.lock().ok().and_then(|owned| owned.get(id).and_then(|run| run.model.clone())).filter(|_| goes_on) {
            model.rejoin_local_turn();
        }
        self.questions
            .lock()
            .map_err(|_| fail(super::RUN_OWNER_POISONED))?
            .deliver(Some(id), text(&pending["requestId"]), &body["answers"]);
        if let Some(native) = native {
            let response = if native["_protocol"] == "pi" {
                crate::actors::pi::question_response(&native["params"], &body["answers"])
            } else if native["_protocol"] == "opencode" {
                crate::actors::opencode::question_response(&native["params"]["questions"].as_array().map(|q| json!({"questions": q})).unwrap_or(Value::Null), &body["answers"])
            } else if native["_protocol"] == "zcode" {
                crate::actors::zcode::question_response(&native["params"], &pending["questions"], &body["answers"])
            } else if pending["elicitation"].is_object() {
                pending["answers"].clone()
            } else if native["_protocol"] == "codex" {
                super::native_controls::codex_question_response(
                    &native["params"],
                    &pending["questions"],
                    &body["answers"],
                )
            } else {
                let mut input = native["params"]["input"].clone();
                input["answers"] = super::native_controls::claude_question_answers(
                    &input,
                    &pending["questions"],
                    &body["answers"],
                );
                json!({"behavior":"allow","updatedInput":input})
            };
            self.deliver_question_answer(ctx, id, &pending, native["id"].clone(), response)?;
        } else if self.deliver_harness_question(id, text(&pending["requestId"]), Some(&body["answers"])) {
            // The turn that asked still waits (Astra 11's folder trust).
            self.commit(id,"user_question.resume_started",&json!({"requestId":pending["requestId"],"toolCallId":pending["toolCallId"],"providerId":pending["providerId"]}),&ctx.now)?;
        } else {
            self.execute(ctx, id)?;
        }
        self.state_unchecked(id)
    }
    /// Hands the recorded answer to the agent that asked. An answer it did not take is an error,
    /// never a confirmation: where its process is gone the run is awaited until it is written as
    /// interrupted, so the caller can carry the answer in a new turn. An agent that runs on without
    /// a reply may still have read it, so that answer is never sent again.
    fn deliver_question_answer(&self, ctx: &AgentContext, id: &str, pending: &Value, native: Value, result: Value) -> AgentResult<()> {
        let sent = self.actor(id).and_then(|actor| actor.submit(ControlCommand::Respond { id: native, result, error: None }).map_err(fail));
        let reply = sent.map(|reply| reply.recv_timeout(NATIVE_REPLY_WAIT));
        if let Ok(Ok(ControlReply::Accepted)) = reply {
            let transition = self.transition_for_run(id)?;
            let _serial = transition.lock().map_err(|_| fail(super::RUN_OWNER_POISONED))?;
            // The turn may have ended on this answer already.
            let state = self.state_unchecked(id)?;
            let working = state.logic_view()["toolCalls"].as_array().into_iter().flatten().any(|tool| tool["toolCallId"] == pending["toolCallId"] && tool["status"] == "running");
            if working && !ended(state.logic_view()) {
                self.commit(id,"user_question.resume_started",&json!({"requestId":pending["requestId"],"toolCallId":pending["toolCallId"],"providerId":pending["providerId"]}),&ctx.now)?;
            }
            return Ok(());
        }
        // An actor that closes answers `actor_closed` to what it never read (`refuse_pending`).
        let closed = matches!(&reply, Ok(Ok(ControlReply::Refused(code))) if code == "actor_closed");
        if closed || matches!(reply, Err(_) | Ok(Err(std::sync::mpsc::RecvTimeoutError::Disconnected))) {
            // The worker's end wakes this run's readers, after `executing` is cleared.
            let ended = self.store.run_wakes.subscribe(id);
            let deadline = std::time::Instant::now() + QUESTION_EXIT_WAIT;
            while self.run_executing(id) && std::time::Instant::now() < deadline {
                let seen = ended.wake.generation();
                ended.wake.wait_since(seen, deadline.saturating_duration_since(std::time::Instant::now()), || !self.run_executing(id));
            }
        } else {
            // `undelivered_answer` reads the request kept here as "never received".
            self.native_requests.lock().map_err(|_| fail(super::RUN_OWNER_POISONED))?.remove(&(id.into(), text(&pending["requestId"]).into()));
        }
        // The agent works on and no longer waits for this answer: it was not sent.
        let refused = !closed && matches!(reply, Ok(Ok(ControlReply::Refused(_))));
        if refused {
            let transition = self.transition_for_run(id)?;
            let _serial = transition.lock().map_err(|_| fail(super::RUN_OWNER_POISONED))?;
            let state = self.state_unchecked(id)?;
            let open = crate::kernel::open_questions(state.logic_view());
            if open.iter().any(|q| q["requestId"] == pending["requestId"] && q["status"] == "answered") {
                self.commit(id,"user_question.cancelled",&json!({"requestId":pending["requestId"],"toolCallId":pending["toolCallId"],"providerId":pending["providerId"]}),&ctx.now)?;
            }
        }
        Err(if pending["elicitation"].is_object() {
            super::codex_elicitation::closed()
        } else {
            fail(if refused { question_policy::ALREADY_SETTLED } else { NATIVE_APPROVAL_NOT_DELIVERED })
        })
    }
    /// Whether this question was answered and the agent that asked never took the answer.
    pub(super) fn undelivered_answer(&self, id: &str, question: &Value) -> bool {
        question["status"] == "answered"
            && self.native_requests.lock().is_ok_and(|requests| requests.contains_key(&(id.into(), text(&question["requestId"]).into())))
    }
    /// A question the working agent took back leaves the screen: nobody hears its answer any more.
    /// A Stop or a closing process settles its questions itself (one that waits can be kept).
    pub(super) fn withdraw_question(&self, id: &str, request: &str, state: &Value, now: &str) -> AgentResult<()> {
        let ending = self.owned.lock().map_err(|_| fail(super::RUN_OWNER_POISONED))?.get(id).is_none_or(|run| {
            run.stop_requested.load(std::sync::atomic::Ordering::SeqCst)
                || run.actor.as_ref().is_some_and(|actor| !actor.is_alive() || actor.stop_requested() || actor.retiring())
        });
        let open = crate::kernel::open_questions(state);
        let Some(pending) = open.iter().find(|q| q["requestId"] == request && q["status"] == "waiting").filter(|_| !ending && state["cancelRequested"] != true) else {
            return Ok(());
        };
        self.commit(id,"user_question.cancelled",&json!({"requestId":pending["requestId"],"toolCallId":pending["toolCallId"],"providerId":pending["providerId"]}),now)?;
        self.questions.lock().map_err(|_| fail(super::RUN_OWNER_POISONED))?.withdraw(Some(id), request, false, None);
        Ok(())
    }
}
