use super::admission::RetainedSettlement;
use super::transitions::{ended, fail, text};
use super::*;
use crate::{
    actors::{ActorCompletion, ActorEventSink, ActorResources},
    kernel::RunStatus,
    ports::{AcquireModel, ModelAdmission, ModelChoice},
};
use codevalanche_agent_process::delete_scope::ProjectFolders;
use codevalanche_agent_durable_writer::worker_leases::{WorkerLeases, HEARTBEAT_MS};
use std::{sync::{Mutex, Weak}, time::Duration};
#[path = "execution_record.rs"]
mod record;
#[path = "execution_stream.rs"]
mod stream;

#[path = "execution_effect_heartbeat.rs"]
mod effect_heartbeat;
use effect_heartbeat::start_effect_heartbeat;
mod acp_preview;
pub(crate) use acp_preview::acp_command_preview;

// Actor failures are local machine codes, never an error message or launch payload.
// Fail closed if a producer accidentally supplies raw or credential-shaped text.
fn diagnostic_actor_failure(code: &str) -> &str {
    let machine_code = code.len() <= 96
        && code.as_bytes().first().is_some_and(u8::is_ascii_lowercase)
        && code.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
        && (code.contains('_') || matches!(code, "timeout" | "cancelled" | "disconnected"))
        && !["sk_", "ghp_", "github_pat_", "xoxb_", "xapp_"].iter().any(|prefix| code.starts_with(prefix));
    if machine_code { code } else { "actor_failure_redacted" }
}

#[derive(Clone, Debug)]
pub struct ExecutionStatus {
    pub running: bool,
    pub retained: bool,
    pub publication_error: Option<String>,
    pub transcript_projection_error: Option<String>,
    pub quota_pause: Option<Value>,
    pub quota_pause_error: Option<String>,
}
impl NativeRuntime {
    pub fn execution_status(&self, ctx: &AgentContext, id: &str) -> AgentResult<ExecutionStatus> {
        self.authorize_run(ctx, id)?;
        self.execution_observation(id)
    }
    /// For an observer whose route already authorized the run. No journal read,
    /// projection replay, filesystem access or competing execution ownership.
    pub(crate) fn execution_observation(&self,id:&str)->AgentResult<ExecutionStatus>{
        let runs = self.owned.lock().map_err(|_| fail("run_owner_poisoned"))?;
        Ok(match runs.get(id) {
            Some(r) => ExecutionStatus {
                running: r
                    .foreground
                    .as_ref()
                    .map_or(r.executing, |cycle| cycle.active()),
                retained: r.actor.as_ref().is_some_and(|a| a.is_retained())
                    && r.physical.as_ref().is_none_or(|p| p.owns(id)),
                publication_error: r.publication_error.clone(),
                transcript_projection_error: r.transcript_projection_error.clone(),
                quota_pause: r.quota_pause.clone(),
                quota_pause_error: r.quota_pause_error.clone(),
            },
            None => ExecutionStatus {
                running: false,
                retained: false,
                publication_error: None,
                transcript_projection_error: None,
                quota_pause: None,
                quota_pause_error: None,
            },
        })
    }
    /// Starts background ownership. Dropping a response observer never drops this worker.
    pub fn execute(self: &Arc<Self>, ctx: &AgentContext, id: &str) -> AgentResult<WireProjection> {
        self.execute_cycle(ctx, id, None)
    }
    pub(crate) fn execute_cycle(
        self: &Arc<Self>,
        ctx: &AgentContext,
        id: &str,
        continuation: Option<Arc<super::foreground::ForegroundCycle>>,
    ) -> AgentResult<WireProjection> {
        let observed = self.state_unchecked(id)?;
        let scope = self.authorize_state(ctx, observed.logic_view())?;
        if ended(observed.logic_view()) {
            if let Some(cycle) = continuation {
                cycle.finish();
            }
            return Ok(observed);
        }
        // n10 H3.1: the steps between the admission and the process.
        super::turn_start_trace::run_step(id, "execute_requested");
        let _admission = self.services.host.lock_admission(ctx, &scope)?;
        let transition = self.transition_for_scope(&scope)?;
        let _serial = transition.lock().map_err(|_| fail("run_owner_poisoned"))?;
        // Created after the lock: a no-work return finishes atomically before
        // another public action can append work and ask for a new cycle.
        let mut completion = super::foreground::CompletionGuard::new(continuation.clone());
        let state = self.mutable_state(ctx, id)?;
        let reservation = self.reservation(ctx, id, &state)?;
        if self
            .owned
            .lock()
            .map_err(|_| fail("run_owner_poisoned"))?
            .get(id)
            .is_some_and(|r| {
                r.executing
                    || r.foreground.as_ref().is_some_and(|cycle| {
                        cycle.active()
                            && continuation
                                .as_ref()
                                .is_none_or(|current| !Arc::ptr_eq(current, cycle))
                    })
            })
        {
            return self.state_unchecked(id);
        }
        if let Some(error) = self
            .owned
            .lock()
            .map_err(|_| fail("run_owner_poisoned"))?
            .get(id)
            .and_then(|r| r.publication_error.clone())
        {
            return Err(fail(&error));
        }
        if !self.quota_prepare(ctx, &scope, id, &state)? {
            return self.state_unchecked(id);
        }
        super::turn_start_trace::run_step(id, "limits_checked");
        let state = self.mutable_state(ctx, id)?;
        if state["cancelRequested"] == true
            || !state["pendingApprovalIds"]
                .as_array()
                .is_none_or(Vec::is_empty)
            || (!state["pendingUserQuestion"].is_null()
                && state["pendingUserQuestion"]["status"] != "answered")
        {
            self.quota_finish(ctx, &scope, id)?;
            return self.state_unchecked(id);
        }
        let resuming = state["pendingUserQuestion"]["status"] == "answered";
        let events = self.store.read_run(id)?;
        let actions = super::policy::next_actions(&state, &events);
        if !resuming {
            let Some(action) = actions.first() else {
                self.quota_finish(ctx, &scope, id)?;
                return self.state_unchecked(id);
            };
            if action["type"] == "request_approval" {
                for action in actions.iter().filter(|a| a["type"] == "request_approval") {
                    let mut payload = action.clone();
                    payload.as_object_mut().unwrap().remove("type");
                    payload.as_object_mut().unwrap().remove("reason");
                    payload["approvalId"] = json!(self.store.allocate_id(&format!(
                        "approval_{}",
                        text(&action["scope"]).replace('.', "_")
                    ))?);
                    payload["boundary"] = json!(super::policy::approval_boundary(
                        text(&action["scope"]),
                        text(&action["boundary"])
                    ));
                    self.commit(id, "approval.requested", &payload, &ctx.now)?;
                }
                self.quota_finish(ctx, &scope, id)?;
                return self.state_unchecked(id);
            }
        }
        let Some(mut tool) = state["toolCalls"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|t| {
                if resuming {
                    t["status"] == "running"
                        && t["toolCallId"] == state["pendingUserQuestion"]["toolCallId"]
                        && t["providerId"] == state["pendingUserQuestion"]["providerId"]
                } else {
                    t["toolCallId"] == actions[0]["toolCallId"]
                }
            })
            .cloned()
        else {
            return self.state_unchecked(id);
        };
        // Both admission and transitions are held. The writer acknowledges the
        // attempt before the worker can launch or hand a prompt to a kept CLI.
        let initial_send = events.first().is_some_and(|e| e["payload"]["sendAdmissionKey"].is_string())
            && tool["toolCallId"] == format!("external_{id}");
        let send_claim = if !resuming && initial_send {
            let facts = super::hosted_runs::SendDeliveryFacts::read(id, &events);
            if facts.scheduled_seq.is_none() || facts.claim_seq.is_some() {
                self.quota_finish(ctx, &scope, id)?;
                return self.state_unchecked(id);
            }
            let message_uuid = super::operations::runtime_id();
            let claim = self.commit(id, "run.checkpointed",
                &json!({"sendDelivery":"claimed","toolCallId":facts.tool_call_id,"messageUuid":message_uuid}), &self.clock.now())?;
            Some((claim["seq"].as_u64().ok_or_else(|| fail("send_claim_seq_missing"))?, message_uuid))
        } else { None };
        let cycle = {
            let mut runs = self.owned.lock().map_err(|_| fail("run_owner_poisoned"))?;
            let run = runs.get_mut(id).ok_or_else(|| fail("run_owner_missing"))?;
            if run.executing {
                return self.state_unchecked(id);
            }
            run.executing = true;
            let cycle = continuation
                .unwrap_or_else(|| super::foreground::ForegroundCycle::new(&self.store, id));
            run.foreground = Some(cycle.clone());
            cycle
        };
        completion.cycle = Some(cycle.clone());
        if resuming {
            let pending = &state["pendingUserQuestion"];
            tool["_questionResume"] = json!({"requestId":pending["requestId"],"questions":pending["questions"],"answers":pending["answers"]});
            self.commit(id,"user_question.resume_started",&json!({"requestId":pending["requestId"],"toolCallId":pending["toolCallId"],"providerId":pending["providerId"]}),&ctx.now)?;
        }
        let projected = self.state_unchecked(id)?;
        let runtime = self.clone();
        let ctx = ctx.clone();
        let id = id.to_owned();
        super::turn_start_trace::run_step(&id, "worker_dispatched");
        std::thread::spawn(move || {
            let mut completion = super::foreground::CompletionGuard::new(Some(cycle.clone()));
            let provider_entered = super::provider_notice::ProviderEntry::default();
            let result = runtime.drive_actor(
                &ctx,
                &id,
                &scope,
                &tool,
                reservation.clone(),
                &provider_entered,
                send_claim,
            );
            if let Err(error) = result {
                runtime.close_failed_start(&ctx, &scope, &id, &provider_entered);
                // A provider failure that the journal durably recorded as
                // tool/run failed is an ordinary API result (ok, state failed),
                // never a publication error.
                let recorded = runtime
                    .record_drive_failure(&ctx, &id, &scope, &tool, &error, &provider_entered)
                    .unwrap_or(false);
                let quota = runtime.quota_fail(&ctx, &id);
                let publication = match quota {
                    Err(quota) => Some(quota.code),
                    Ok(()) if recorded => None,
                    Ok(()) => Some(error.code.clone()),
                };
                if let Ok(mut runs) = runtime.owned.lock() {
                    if let Some(run) = runs.get_mut(&id) {
                        run.executing = false;
                        run.publication_error = publication;
                        // RV1 r5 H2: only while this run holds the actor.
                        // P13 (execuție 36): a failed run ends the CLI only.
                        if let Some(actor) = run.held_handle(&id) {
                            actor.end_cli_keep_background();
                        }
                    }
                }
            } else if runtime
                .owned
                .lock()
                .is_ok_and(|runs| runs.get(&id).is_some_and(|run| run.quota_pause.is_some()))
            {
                // A signed pause ends this cycle. Only a later explicit retry
                // may ask the native readiness owner to resume it.
            } else if runtime
                .state_unchecked(&id)
                .is_ok_and(|s| RunStatus::read(s.logic_view()) == Some(RunStatus::Running))
            {
                match runtime.execute_cycle(&ctx, &id, Some(cycle)) {
                    Ok(_) => completion.armed = false,
                    Err(error) => {
                        let _ = runtime.quota_fail(&ctx, &id);
                        if let Ok(mut runs) = runtime.owned.lock() {
                            if let Some(run) = runs.get_mut(&id) {
                                run.publication_error = Some(error.code);
                            }
                        }
                    }
                }
            } else if let Err(error) = runtime.quota_finish(&ctx, &scope, &id) {
                if let Ok(mut runs) = runtime.owned.lock() {
                    if let Some(run) = runs.get_mut(&id) {
                        run.publication_error = Some(error.code);
                    }
                }
            }
        });
        completion.armed = false;
        Ok(projected)
    }
    fn drive_actor(
        self: &Arc<Self>,
        ctx: &AgentContext,
        id: &str,
        scope: &RunScope,
        tool: &Value,
        reservation: Arc<dyn RunReservation>,
        provider_entered: &super::provider_notice::ProviderEntry,
        send_claim: Option<(u64, String)>,
    ) -> AgentResult<()> {
        reservation.assert_current()?;
        let current = self.state_unchecked(id)?;
        // n10 I2 (Maintainer's native rule, decision A2, 15 Nov 2026): a used-up
        // token budget only announces (its `budget.updated` event stays in
        // the log); the turn is dispatched as the agent's CLI would run it.
        // The `*_budget_exhausted` codes stay readable in old logs.
        if let Some(deadline) = tool["operation"]["payload"]["deadlineAt"].as_str() {
            let deadline = chrono::DateTime::parse_from_rfc3339(deadline)
                .map_err(|_| fail("codevalanche_agent_tool_operation_deadline_invalid"))?;
            let now = chrono::DateTime::parse_from_rfc3339(&self.clock.now())
                .map_err(|_| fail("codevalanche_agent_tool_operation_deadline_invalid"))?;
            if deadline <= now {
                return Err(crate::AgentError::new(
                    409,
                    "operation_deadline_exceeded",
                    "The tool operation deadline expired before provider dispatch.",
                ));
            }
        }
        super::turn_start_trace::run_step(id, "worker_running");
        let request = self.provider_request(id, tool)?;
        let policy_failure =
            super::policy::context_failure(current.logic_view(), tool, &request.policy_context);
        if !policy_failure.is_null() {
            return Err(crate::AgentError::new(
                403,
                text(&policy_failure["error"]["code"]),
                text(&policy_failure["error"]["message"]),
            ));
        }
        reservation.authorize_effect(text(&tool["capabilityId"]), &tool["input"])?;
        if tool["capabilityId"] != "external_agent.run" {
            return self.drive_effect(ctx, id, scope, tool, reservation);
        }
        let input = &tool["input"];
        // An agent's own checkout (admitted when the tool was requested and
        // checked again here) is where its native process works: its model
        // launch, plan and folder trust use it; the run's admission keeps
        // the project root.
        let checkout = self.checkout_scope(ctx, scope, input)?;
        let picked = input
            .get("pickedChoice")
            .or_else(|| input.get("modelChoice"))
            .or_else(|| current.logic_view()["engine"].get("modelChoice"))
            .unwrap_or(input);
        // "Automatic": the account's own CLI picks the model, so none is named.
        let native_default = crate::provider_routes::native_default::admit(
            picked,
            &current.logic_view()["engine"]["modelChoice"],
            input,
            &current.logic_view()["engine"],
            super::harness_turns::is_harness_turn_state(current.logic_view()),
        )?;
        let choice = ModelChoice {
            connection_id: text(&picked["connectionId"]).into(),
            driver_id: text(&picked["driverId"]).into(),
            // "Automatic" names no model (the CLI's own default). L5d: an ACP
            // connection's model-less choice (`agent_default`) names the harness
            // default; the connection's own admission reads the choice itself.
            model_id: if native_default.is_some() {
                String::new()
            } else if picked["kind"] == "agent_default" && picked["harnessId"] == "acp" && picked.get("modelId").is_none() {
                "codevalanche-harness-default".into()
            } else {
                text(&picked["modelId"]).into()
            },
            harness_id: text(&picked["harnessId"]).into(),
        };
        if [
            &choice.connection_id,
            &choice.driver_id,
            &choice.harness_id,
        ]
        .iter()
        .any(|s| s.is_empty())
            || (native_default.is_none() && choice.model_id.is_empty())
        {
            return Err(fail("model_choice_required"));
        }
        // Resolve once for both the transport and the launch. A stale grant on
        // a replayed tool, or a marker supplied by the UI, has no authority.
        let grant = super::mission_permission(&choice.harness_id)
            .filter(|_| self.services.host.project_full_access(scope));
        let mut provider_request = self.provider_request_record(id, tool)?;
        let mission = grant.is_some();
        if let Some(permission) = grant {
            provider_request["input"]["nativePermission"] = permission;
        } else if input["nativePermission"]["native"]["projectAccess"].is_string() {
            provider_request["input"]["nativePermission"] = Value::Null;
        }
        provider_request["policyContext"]["missionFullAccess"] = json!(mission);
        let request = AcquireModel {
            choice,
            native_default,
            effort: input["reasoningEffort"]
                .as_str()
                .or_else(|| input["effort"].as_str())
                .or_else(|| current.logic_view()["engine"]["reasoningEffort"].as_str())
                .map(str::to_owned),
            native_permission: provider_request["input"]["nativePermission"]["value"]
                .as_str()
                .or_else(|| input["nativePermissionMode"].as_str())
                .map(str::to_owned),
            // The native process's working folder.
            workspace: checkout.workspace_root.clone(),
            workspace_id: scope.workspace_id.clone(),
            conversation_id: scope.conversation_id.clone(),
            provider_request,
            stop: self.owned.lock().map_err(|_| fail("run_owner_poisoned"))?.get(id).map(|run| run.stop_requested.clone()).unwrap_or_default(),
            notice: Some(self.provider_notice(ctx, scope, id, tool, provider_entered)),
        };
        // The incumbent provider is entered here: model resolution, material
        // preparation and the native plan are the provider's own refusals.
        provider_entered.entered.set(true);
        super::turn_start_trace::run_step(id, "model_requested");
        let model = match super::turn_start_trace::on_run(id, || self.services.ai.acquire(ctx, &request))? {
            // F-9: the ratified binding is remembered for the models route (total).
            ModelAdmission::Ready(m) => { super::harness_choice::record(&ctx.projects.profile_dir, &request.choice.driver_id, &request.choice.harness_id, &self.clock.now()); m }
            ModelAdmission::QuotaPaused(pause) => {
                let transition = self.transition_for_scope(scope)?;
                let _serial = transition.lock().map_err(|_| fail("run_owner_poisoned"))?;
                self.quota_pause(ctx, scope, id, tool, &pause)?;
                return Ok(());
            }
        };
        if let Some(run) = self
            .owned
            .lock()
            .map_err(|_| fail("run_owner_poisoned"))?
            .get_mut(id)
        {
            run.model = Some(model.clone());
        }
        // Check of 1.1.58: a run that failed after its admission (a refused
        // plan, a retained-session mismatch, any `?` below) kept its reservation
        // in the run table, and with it the engine round, until the app quit.
        // However this run ends, its local engine round goes back here.
        let _engine_round = LocalEngineRound(model.clone());
        super::turn_start_trace::run_step(id, "model_reserved");
        let mut prepared_request = self.request_for_reserved_model(id, tool, &request.choice, model.as_ref())?;
        prepared_request.accepted_material = None;
        prepared_request.policy_context["missionFullAccess"] = json!(mission);
        if mission || input["nativePermission"]["native"]["projectAccess"].is_string() {
            prepared_request.input["nativePermission"] = request.provider_request["input"]["nativePermission"].clone();
        }
        // The provider receives the prepared turn (pasted text, side chat
        // note); the journal keeps the admitted request.
        self.services.plans.prepare_request(ctx, scope, &mut prepared_request);
        let prepared_input = prepared_request.input.clone();
        let material = self.services.materials.prepare(
            ctx,
            scope,
            model.as_ref(),
            &prepared_request,
            self.store.clone(),
            self.clock.clone(),
            self.services.conversations.clone(),
        )?;
        if let Some(material) = material {
            let mut runs = self.owned.lock().map_err(|_| fail("run_owner_poisoned"))?;
            let run = runs.get_mut(id).ok_or_else(|| fail("run_owner_missing"))?;
            run.accepted_materials
                .insert(text(&tool["toolCallId"]).into(), material.clone());
            prepared_request.accepted_material = Some(material);
        }
        super::turn_start_trace::run_step(id, "material_prepared");
        let mut plan = self
            .services
            .plans
            .prepare(ctx, &checkout, model.as_ref(), &prepared_request)?;
        super::turn_start_trace::run_step(id, "launch_planned");
        let permission = super::admission::EffectivePermission::from_plan(&plan)?;
        {
            reservation.assert_current()?;
            model.assert_current()?;
            let mut runs = self.owned.lock().map_err(|_| fail("run_owner_poisoned"))?;
            let run = runs.get_mut(id).ok_or_else(|| fail("run_owner_missing"))?;
            if let Some(bound) = run.effective_permission.get() {
                if *bound != permission { return Err(fail("native_permission_plan_mismatch")); }
            } else {
                run.effective_permission.set(permission).map_err(|_| fail("native_permission_plan_mismatch"))?;
            }
        }
        let claude_wire_model = match &plan {
            NativeActorPlan::Claude(run) => run.launch_options["model"].as_str().unwrap_or("").to_owned(),
            _ => String::new(),
        };
        if let (Some((_, uuid)), NativeActorPlan::Claude(config)) = (&send_claim, &mut plan) {
            if config.initial_input["type"] == "user" {
                config.initial_input["uuid"] = json!(uuid);
            }
        }
        let protocol = match &plan {
            NativeActorPlan::Codex(_) => "codex",
            NativeActorPlan::Claude(_) => "claude",
            NativeActorPlan::Acp(_) | NativeActorPlan::AcpConnection(_) => "acp",
            NativeActorPlan::ZCode(_) => "zcode",
            NativeActorPlan::Pi(_) => "pi",
            NativeActorPlan::Muse(_) => "muse",
            NativeActorPlan::OpenCode(_) => "opencode",
            NativeActorPlan::Deepseek(_) => "deepseek",
            NativeActorPlan::Gemini(_) => "gemini",
        };
        let leases = WorkerLeases::current(self.store.journal_root())?;
        let runtime_id = self.runtime_id.clone();
        let lease = leases.claim(id, self.store.owner_id(), &runtime_id, &self.clock.now())?;
        let mut lease_released = false;
        let result = (|| {
            // Re-flush the accepted prompt before any provider process setup, also after a prior transcript failure.
            // A loading notice may already have begun the provider.
            let begun = provider_entered.begun.load(std::sync::atomic::Ordering::SeqCst);
            if !begun && send_claim.is_none() {
                self.persist_accepted_prompt(ctx, scope, id)?;
            }
            reservation.assert_current()?;
            model.assert_current()?;
            if !begun && tool.get("_questionResume").is_none() {
                self.commit_tool(id, "tool.started", &identity(tool), &self.clock.now())?;
                self.commit_tool(
                    id,
                    "tool.provider_entered",
                    &identity(tool),
                    &self.clock.now(),
                )?;
                provider_entered.started.set(true);
            }
            // Folder trust (owner, 3 Nov 2026, as Node's `claudeCliExternalAgentProvider`):
            // no per-run "Do you trust this folder?" card. An untrusted folder's
            // settings, hooks and MCP servers stay unread; the project's
            // checkbox (persisted trust) is the only answer.
            let sink = Arc::new(RunSink {
                runtime: Arc::downgrade(self),
                ctx: ctx.clone(),
                scope: scope.clone(),
                actor_cwd: checkout.workspace_root.clone(),
                project: ProjectFolders::new(&scope.workspace_root, plan.added_folders()),
                run_id: id.into(),
                incident_id: self.run_incident_id(id),
                send_claim,
                tool: tool.clone(),
                harness: model.facts().choice.harness_id.clone(),
                protocol: protocol.into(),
                public_text: Mutex::new(std::collections::BTreeMap::new()),
                public_plain: Mutex::new(std::collections::BTreeMap::new()),
                public_data: Mutex::new(codevalanche_agent_process::known_text::KnownDataStream::new(model.private_environment_values().to_vec())),
                answer: Mutex::new(String::new()),
                terminal: std::sync::atomic::AtomicBool::new(false),
                completed_turn: Mutex::new(None),
                private_result: Mutex::new(None),
                quota_observation: Mutex::new(None),
                codex_quota_observation: Mutex::new(None),
                claude_report: Mutex::new(None),
                failure_message: Mutex::new(None),
                failure_detail: Mutex::new(None),
                interruption: Mutex::new(None),
                model: model.clone(),
                request: {
                    let mut request = self.provider_request(id, tool)?;
                    request.input = prepared_input.clone();
                    request
                },
                fork: Mutex::new(self.services.plans.take_fork_announcement(id)),
            });
            let resources = ActorResources {
                accepted_material: sink.request.accepted_material.clone(),
                model: model.clone(),
                authority: reservation.actor_authority(),
                runner: reservation.helper_runner(),
                sink: sink.clone(),
            };
            self.quota_enter(ctx, id)?;
            super::turn_start_trace::run_step(id, "actor_launching");
            let actor = {
                use super::retained::ActorStart;
                let _admission = self.services.host.lock_admission(ctx, scope)?;
                match self.prepare_actor(ctx, scope, id, reservation.clone(), resources, plan)? {
                    ActorStart::Stopped => None,
                    ActorStart::Reused(actor) => Some(actor),
                    ActorStart::Fresh(launch) => {
                        let (resources, plan, identity) = *launch;
                        let running = self.services.actors.start(resources, plan)?;
                        Some(self.register_actor(id, identity, running)?)
                    }
                }
            };
            let Some(actor) = actor else {
                // The new turn was stopped while its rejected handoff was
                // still provably unsubmitted. It never created a producer.
                let done = ActorCompletion {
                    closure_confirmed: true,
                    answered_at_stop: false,
                    failure: None,
                };
                self.finish_actor(ctx, id, scope, tool, &done, "", None, None, false, None)?;
                return reservation.settle(true, false);
            };
            provider_entered.launched.set(true);
            let mut late_signal = None;
            {
                // A Stop journaled while the actor was being admitted found no
                // actor to abort; it must not be lost.
                let transition = self.transition_for_scope(scope)?;
                let _serial = transition.lock().map_err(|_| fail("run_owner_poisoned"))?;
                let mut press = None;
                let stop = self
                    .owned
                    .lock()
                    .map_err(|_| fail("run_owner_poisoned"))?
                    .get(id)
                    .is_some_and(|run| {
                        let requested = run.stop_requested.load(std::sync::atomic::Ordering::SeqCst);
                        if requested {
                            press = super::run_trace::take_press(&run.stop_requested);
                        }
                        requested
                    });
                // RV2 G3: only while this run holds the actor.
                if let Some(handle) = actor.bound_handle(id).filter(|_| stop) {
                    if !handle.stop_requested() {
                        handle.stop_with_trace(press.as_deref().map(|request| (id, request)));
                        late_signal = press;
                    }
                }
            }
            if let Some(press) = late_signal {
                super::run_trace::trace(id, "turn_stop.actor_signalled", json!({"traceId":press}));
            }
            let mut last_physical_check = std::time::Instant::now();
            let mut completion = loop {
                let owns = actor.owns(id);
                let parked_settled = actor.handle.is_retained()
                    && (!owns
                        || self
                            .owned
                            .lock()
                            .ok()
                            .is_some_and(|runs| runs.get(id).is_some_and(|run|
                                run.retained_settlement == RetainedSettlement::Settled)));
                if parked_settled && !lease_released && leases.release(&lease).is_ok() {
                    lease_released = true;
                }
                let wait = if !owns && parked_settled {
                    Duration::from_secs(30)
                } else if parked_settled {
                    Duration::from_millis(2_500)
                } else {
                    Duration::from_millis(HEARTBEAT_MS as u64)
                };
                let result = actor.poll(wait)?;
                if actor.handle.holds_background_only() {
                    self.retire_erased_background(&actor);
                }
                match result {
                    Some(done) => break done,
                    None => {
                        if !lease_released {
                            // RV2 G3: a retirement on behalf of this run reaches
                            // the actor only while this run holds it.
                            if leases.refresh(&lease, &self.clock.now())? != "refreshed" {
                                if let Some(handle) = actor.bound_handle(id) {
                                    handle.retire();
                                }
                                return Err(fail("run_worker_lease_lost"));
                            }
                        }
                        if actor.owns(id) {
                            let check_result = if actor.handle.is_retained()
                                && last_physical_check.elapsed() < Duration::from_millis(2_500)
                            {
                                self.assert_physical_idle(&actor)
                            } else {
                                last_physical_check = std::time::Instant::now();
                                self.assert_physical_current(&actor)
                            };
                            if check_result.is_err() {
                                if let Some(handle) = actor.bound_handle(id) {
                                    handle.end_cli_keep_background();
                                }
                            }
                        }
                    }
                }
            };
            // A start the host refused before any process existed left nothing to prove closed.
            if completion.failure.is_some() && reservation.never_started() {
                completion.closure_confirmed = true;
                if let Some(code) = reservation.start_refusal() {
                    completion.failure = Some(code.into());
                }
            }
            if protocol == "codex" && completion.failure.is_none() {
                let cancelled = self.state_unchecked(id)?.logic_view()["cancelRequested"] == true;
                completion.failure = if cancelled && !completion.answered_at_stop {
                    Some("cancelled".into())
                } else {
                    super::native_controls::codex_terminal_failure(
                        sink.completed_turn
                            .lock()
                            .map_err(|_| fail("run_owner_poisoned"))?
                            .as_ref()
                            .unwrap_or(&Value::Null),
                    )
                };
            }
            let (failure_message, subscription_detail) = if protocol == "claude" {
                let completed = sink.private_result.lock().map_err(|_| fail("run_owner_poisoned"))?.as_ref().is_some_and(|r| r.outcome == crate::actors::ActorOutcome::Completed);
                let report = sink.claude_report.lock().map_err(|_| fail("run_owner_poisoned"))?.take();
                self.file_claude_completion(id, &mut completion, completed, report, model.as_ref())?
            } else {
                let words = sink.failure_message.lock().map_err(|_| fail("run_owner_poisoned"))?.take();
                (super::agent_failure::settle(&mut completion.failure, words), None)
            };
            // A failure the reservation itself raised (a managed engine that
            // died, refused or changed) is filed with its own sentence.
            // n10 S3b: a failure that names what the owner must fix (its
            // code, sentence and fields) is filed with them.
            let failure_detail = sink.failure_detail.lock().map_err(|_| fail("run_owner_poisoned"))?.take()
                .filter(|d| completion.failure.as_deref().is_some_and(|code| d["code"] == code)).or(subscription_detail);
            let failure_message = failure_message.or_else(|| failure_detail.as_ref().and_then(|d| d["message"].as_str().map(str::to_owned)));
            let failure_message = failure_message.or_else(|| completion.failure.as_deref().and_then(|code| model.failure_message(code)));
            let failure_message = public_failure_message(failure_message, model.private_environment_values());
            let answer = sink
                .answer
                .lock()
                .map_err(|_| fail("run_owner_poisoned"))?
                .clone();
            let quota_observation = sink
                .quota_observation
                .lock()
                .map_err(|_| fail("run_owner_poisoned"))?
                .take();
            let codex_quota_observation = sink
                .codex_quota_observation
                .lock()
                .map_err(|_| fail("run_owner_poisoned"))?
                .take();
            let quota_paused = if completion.failure.is_none() {
                false
            } else if protocol == "codex" {
                self.codex_cli_quota_pause(
                    ctx,
                    scope,
                    id,
                    tool,
                    &sink.request.input,
                    model.as_ref(),
                    codex_quota_observation.as_ref(),
                    &completion,
                    &answer,
                )?
            } else if protocol == "claude" {
                self.claude_cli_quota_pause(
                    ctx,
                    scope,
                    id,
                    tool,
                    &sink.request.input,
                    model.as_ref(),
                    quota_observation.as_ref(),
                    &completion,
                    &claude_wire_model,
                )?
            } else {
                false
            };
            let interruption = sink.interruption.lock().map_err(|_| fail("run_owner_poisoned"))?.take().map(|request| public_question(&request, model.private_environment_values()));
            if !quota_paused {
                self.finish_actor(ctx, id, scope, tool, &completion, &answer, failure_message.as_deref(), failure_detail.and_then(|d| Some(d["detail"].clone()).filter(|detail| !detail.is_null())), protocol == "zcode", interruption)?;
            }
            // A run parked on its usage limit has not ended: it keeps its
            // host reservation for the resume, as `drive_effect` does. Settling
            // needs a terminal event, and the refusal stuck to the run made
            // every later resume fail.
            if !quota_paused { reservation.settle(completion.closure_confirmed, false)?; }
            if !completion.closure_confirmed {
                return Err(fail("external_agent_process_tree_cleanup_unconfirmed"));
            }
            Ok(())
        })();
        // The worker for this run ends here, whatever the result. A lease left
        // behind belongs to a process that stays alive with the same identity,
        // so it would read "live" until the app restarts and keep the run from
        // ever being resumed or recovered (a quota pause never came back).
        let released = if lease_released { Ok("released") } else { leases.release(&lease) };
        if result.is_ok() {
            released?;
            if let Some(run) = self
                .owned
                .lock()
                .map_err(|_| fail("run_owner_poisoned"))?
                .get_mut(id)
            {
                run.model = None;
                // P13: an actor holding only what the agent started stays reachable (Stop, close).
                if !run.actor.as_ref().is_some_and(|a| a.holds_background_only()) { run.actor = None; run.physical = None; }
                run.accepted_materials.clear();
            }
        }
        result
    }
    pub(super) fn finish_actor(
        &self,
        ctx: &AgentContext,
        id: &str,
        scope: &RunScope,
        tool: &Value,
        done: &ActorCompletion,
        answer: &str,
        failure_message: Option<&str>,
        failure_detail: Option<Value>,
        empty_turn_is_failure: bool,
        interruption: Option<Value>,
    ) -> AgentResult<()> {
        let transition = self.transition_for_scope(scope)?;
        let _serial = transition.lock().map_err(|_| fail("run_owner_poisoned"))?;
        let state = self.state_unchecked(id)?;
        if ended(state.logic_view()) {
            return Ok(());
        }
        let mut payload = identity(tool);
        if !done.closure_confirmed {
            let mut diagnostic = identity(tool);
            diagnostic["kind"] = json!("diagnostic");
            diagnostic["content"] = json!(json!({
                "format": "codevalanche.actor_completion_failure.v1",
                "closureConfirmed": false,
                "actorFailureCode": done.failure.as_deref().map(diagnostic_actor_failure),
            }).to_string());
            // Diagnostic persistence must never replace the original closure verdict.
            let _ = self.commit(id, "evidence.added", &diagnostic, &self.clock.now());
            payload["error"] = json!({"code":"external_agent_interrupted_by_runtime_restart","message":"The native process closure could not be confirmed."});
            self.commit_tool(id, "tool.failed", &payload, &self.clock.now())?;
            return Err(fail("external_agent_process_tree_cleanup_unconfirmed"));
        }
        let mut failed: Option<String> = done
            .failure
            .clone()
            .or_else(|| (state.logic_view()["cancelRequested"] == true && !done.answered_at_stop).then(|| "cancelled".to_owned()));
        let mut failure_message: Option<String> = failure_message.map(str::to_owned);
        // A turn that ended on a question no one could answer (the interruption) waits for
        // the person: the question is journaled, the tool is not resolved, and the answer
        // becomes the next message (`_questionResume`).
        if failed.is_none() {
            if let Some(request) = &interruption {
                if let Some(requested) = interruption_question(request, tool, &self.clock.now()) {
                    self.commit(id, "user_question.requested", &requested, &self.clock.now())?;
                    return Ok(());
                }
            }
        }
        // `zcode_native_empty_turn_output`: a turn that answered nothing and changed nothing is no success.
        let mut success_output = None;
        if failed.is_none() && empty_turn_is_failure {
            let output = self.external_output(ctx, scope, id, tool, answer, false)?;
            let diff = &output["diffArtifact"];
            if diff["unavailable"] == true || !diff["content"].is_string() {
                failed = Some("zcode_native_failed".into());
                failure_message = Some("zcode_native_diff_unreadable".into());
            } else if answer.trim().is_empty() && text(&diff["content"]).trim().is_empty() {
                failed = Some("zcode_native_empty_turn_output".into());
                failure_message = Some("ZCode completed without a current-turn answer or workspace change.".into());
            }
            success_output = Some(output);
        }
        let failed = failed.as_deref();
        let failure_message = failure_message.as_deref();
        // H104: a turn a confirmed restart ended is written as the restart
        // (interrupted, waiting for the person), never as its own failure.
        // Sol 24 Nov 2026 (P10-P12): so is a turn whose harness ended while it waited on
        // the person's answer -- the question stays open and its answer continues the work.
        if let Some(error) = self
            .confirmed_restart_interruption(id, tool, failed.is_some(), state.logic_view())
            .or_else(|| self.waiting_person_interruption(id, tool, failed, state.logic_view()))
        {
            payload["error"] = error;
            if !answer.trim().is_empty() {
                payload["output"] = json!({"assistantMessage":answer});
            }
            self.commit_tool(id, "tool.failed", &payload, &self.clock.now())?;
            return Ok(());
        }
        let (published_answer, can_finish): (String, bool);
        if let Some(error) = failed {
            let _ = self.services.artifacts.close_write_safety(ctx, scope, id); // an open turn refuses later runs
            payload["error"] = json!({"code":error,"message":failure_message.unwrap_or(error)});
            if let Some(detail) = failure_detail.filter(|_| done.failure.as_deref() == Some(error)) {
                payload["error"]["detail"] = detail;
            }
            if !answer.trim().is_empty() {
                payload["output"] = json!({"assistantMessage":answer});
            }
            let committed = self.commit_tool(id, "tool.failed", &payload, &self.clock.now())?;
            published_answer = text(&committed["payload"]["output"]["assistantMessage"]).into();
            can_finish = true;
        } else {
            payload["output"] = match success_output {
                Some(output) => output,
                None => self.external_output(ctx, scope, id, tool, answer, false)?,
            };
            let mut exited = identity(tool);
            exited["exitCode"] = json!(0);
            self.commit_tool(id, "tool.exited", &exited, &self.clock.now())?;
            let committed = self.commit_tool(id, "tool.resolved", &payload, &self.clock.now())?;
            published_answer = text(&committed["payload"]["output"]["assistantMessage"]).into();
            can_finish = self.record_external_diff(
                id,
                text(&tool["toolCallId"]),
                &committed["payload"]["output"],
                &self.clock.now(),
            )?;
        }
        let state = self.state_unchecked(id)?;
        let remaining = state.logic_view()["toolCalls"]
            .as_array()
            .into_iter()
            .flatten()
            .any(|t| matches!(text(&t["status"]), "requested" | "running"));
        let terminal = !remaining && can_finish;
        if terminal {
            let kind = if state.logic_view()["cancelRequested"] == true {
                "run.cancelled"
            } else if failed.is_some() {
                "run.failed"
            } else {
                "run.finished"
            };
            self.commit(id,kind,&json!({"reason":if kind=="run.cancelled"{"safe_boundary_reached"}else{failed.unwrap_or("external_agent_conversation_completed")}}),&self.clock.now())?;
            let state = self.state_unchecked(id)?;
            self.publish_terminal_projection(
                ctx,
                scope,
                id,
                state.logic_view(),
                Some(&published_answer),
            );
            self.quota_finish(ctx, scope, id)?;
        }
        if let Some(run) = self
            .owned
            .lock()
            .map_err(|_| fail("run_owner_poisoned"))?
            .get_mut(id)
        {
            run.executing = false;
            if !run.actor.as_ref().is_some_and(|a| a.holds_background_only()) { run.actor = None; } // P13
            run.publication_error = None;
            // B (1.1.85.3): the run's terminal event, transcript and quota are
            // durable and this gate is still held, so a queued or new Send is
            // admitted only after `executing` is false. What follows on the
            // worker (the host's settlement and physical-closure proof, the
            // lease, the worker's own end) is no part of the answer: while it
            // ran, the composer kept "Working" and Stop 25-90 s after the
            // answer or the Stop on Linux. The Send stream answers now.
            if terminal {
                if let Some(cycle) = &run.foreground {
                    cycle.finish();
                }
            }
        }
        self.services.queue.wake(scope);
        Ok(())
    }
}
pub(super) fn identity(tool: &Value) -> Value {
    json!({"toolCallId":tool["toolCallId"],"capabilityId":tool["capabilityId"],"providerId":tool["providerId"]})
}
struct RunSink {
    runtime: Weak<NativeRuntime>,
    ctx: AgentContext,
    scope: RunScope,
    actor_cwd: std::path::PathBuf,
    project: ProjectFolders,
    run_id: String,
    incident_id: Option<String>,
    send_claim: Option<(u64, String)>,
    tool: Value,
    harness: String,
    protocol: String,
    public_text: Mutex<std::collections::BTreeMap<String,(Value,codevalanche_agent_process::known_text::KnownTextStream)>>,
    public_plain: Mutex<std::collections::BTreeMap<String,codevalanche_agent_process::known_text::KnownTextStream>>,
    public_data: Mutex<codevalanche_agent_process::known_text::KnownDataStream>,
    answer: Mutex<String>,
    terminal: std::sync::atomic::AtomicBool,
    completed_turn: Mutex<Option<Value>>,
    private_result: Mutex<Option<crate::actors::ActorResult>>,
    quota_observation: Mutex<Option<super::quota_cli::ClaudeQuotaObservation>>,
    codex_quota_observation: Mutex<Option<super::quota_cli::CodexQuotaObservation>>,
    claude_report: Mutex<Option<super::claude_failure::ChildReport>>,
    /// L5g: the sentence a ZCode run's failure carries (Node's `fail(code, message)`).
    failure_message: Mutex<Option<String>>,
    /// n10 S3b: `{code, message, detail}` of a failure that names what the
    /// owner must fix; filed on `tool.failed` as `error.detail`.
    failure_detail: Mutex<Option<Value>>,
    /// L5i: the question a run that could not ask ended on (Node's `result.interruption`).
    interruption: Mutex<Option<Value>>,
    model: Arc<dyn crate::ports::ModelReservation>,
    request: NativeToolRequest,
    /// #183: announced once, when the actor's native session is ready.
    fork: Mutex<Option<super::fork_announcement::ForkAnnouncement>>,
}
impl ActorEventSink for RunSink {
    /// A managed local engine run keeps no idle process: a parked session
    /// would keep its engine round, and the engine cannot switch models while
    /// a round is held (check of 1.1.58). Its next turn resumes the thread in a
    /// fresh process with a fresh round.
    fn retain_idle_process(&self) -> bool { !self.model.holds_local_engine() }
    fn turn_start_step(&self, step: &str) {
        super::turn_start_trace::run_step(&self.run_id, step);
    }
    fn process_started(&self) {
        super::turn_start_trace::process_started(&self.run_id);
    }
    fn turn_input_written(&self) {
        if let Some(incident_id) = &self.incident_id {
            super::turn_start_trace::input_written(&self.run_id, incident_id, &self.ctx.request_id);
        }
    }
    fn send_message_uuid(&self) -> Option<&str> {
        self.send_claim.as_ref().map(|(_, uuid)| uuid.as_str())
    }
    fn turn_input_accepted(&self, native_identity: &[&str]) -> AgentResult<()> {
        let Some((seq, _)) = &self.send_claim else { return Ok(()) };
        if native_identity.is_empty() || native_identity.iter().any(|id| id.trim().is_empty()) {
            return Ok(());
        }
        let runtime = self.runtime.upgrade().ok_or_else(|| fail("run_owner_closed"))?;
        let transition = runtime.transition_for_run(&self.run_id)?;
        let _serial = transition.lock().map_err(|_| fail("run_owner_poisoned"))?;
        let facts = super::hosted_runs::SendDeliveryFacts::read(&self.run_id, &runtime.store.read_run(&self.run_id)?);
        if facts.claim_seq == Some(*seq) && facts.delivered_seq.is_none() {
            let digest = sha256_text(&canonical_json(&json!([self.protocol, native_identity])));
            runtime.commit(&self.run_id, "run.checkpointed", &json!({"sendDelivery":"delivered",
                "toolCallId":facts.tool_call_id,"claimSeq":seq,"protocol":self.protocol,"nativeIdentityDigest":digest}), &runtime.clock.now())?;
        }
        Ok(())
    }
    fn fork_point(&self, refused: Option<&str>) -> AgentResult<()> {
        let fork = self.fork.lock().map_err(|_| fail("run_owner_poisoned"))?.take();
        for entry in fork.map(|fork| fork.evidence(refused)).unwrap_or_default() {
            self.commit(json!({"kind":"evidence","entry":entry}))?;
        }
        Ok(())
    }
    fn quota_observation(
        &self,
        observation: super::quota_cli::ClaudeQuotaObservation,
    ) -> AgentResult<()> {
        *self
            .quota_observation
            .lock()
            .map_err(|_| fail("run_owner_poisoned"))? = Some(observation);
        Ok(())
    }
    fn codex_quota_observation(
        &self,
        observation: super::quota_cli::CodexQuotaObservation,
    ) -> AgentResult<()> {
        *self
            .codex_quota_observation
            .lock()
            .map_err(|_| fail("run_owner_poisoned"))? = Some(observation);
        Ok(())
    }
    fn claude_child_report(&self, report: super::claude_failure::ChildReport) -> AgentResult<()> {
        *self.claude_report.lock().map_err(|_| fail("run_owner_poisoned"))? = Some(report);
        Ok(())
    }
    fn result(&self, result: crate::actors::ActorResult) -> AgentResult<()> {
        self.finish_stream(result)
    }
    fn commit(&self, event: Value) -> AgentResult<()> {
        self.commit_as(event, false)
    }
    fn commit_batch(&self, events: Vec<Value>, durable: &mut dyn FnMut(usize)) -> AgentResult<()> {
        self.commit_stream_batch(events, durable)
    }
}
/// `normalizeUserQuestionInterruption`: the pending question of a turn that could not ask.
/// RV4 note (G3b): a native question is journaled like a native tool request,
/// as one complete snapshot with the project's private values hidden; ids
/// and the protocol's own words stay. What answers it keeps the original.
pub(crate) fn public_question(payload: &Value, private: &[String]) -> Value {
    if private.is_empty() {
        payload.clone()
    } else {
        codevalanche_agent_process::known_text::native_data(payload, private)
    }
}
pub(crate) fn interruption_question(request: &Value, tool: &Value, now: &str) -> Option<Value> {
    codevalanche_agent_control::questions::normalize(request, text(&tool["toolCallId"]), text(&tool["providerId"]), now).ok()
}
fn claude_question(params: &Value) -> AgentResult<Value> {
    let raw = params["input"]["questions"]
        .as_array()
        .ok_or_else(|| fail("ask_user_question_request_invalid"))?;
    let questions:Vec<Value>=raw.iter().enumerate().map(|(i,q)|{let options:Vec<Value>=q["options"].as_array().into_iter().flatten().enumerate().map(|(i,o)|{let mut v=json!({"id":format!("option_{}",i+1),"label":text(&o["label"]).trim()});if let Some(d)=o["description"].as_str().filter(|s|!s.trim().is_empty()){v["description"]=json!(d.trim());}v}).collect();let mut v=json!({"id":format!("question_{}",i+1),"prompt":text(&q["question"]).trim(),"multiSelect":q["multiSelect"]==true,"allowOther":true,"options":options});if let Some(h)=q["header"].as_str().filter(|s|!s.trim().is_empty()){v["header"]=json!(h.trim());}v}).collect();
    let questions = json!(questions);
    if !codevalanche_agent_control::questions::valid_definition(&questions) {
        return Err(fail("ask_user_question_request_invalid"));
    }
    Ok(questions)
}

impl NativeRuntime {
    /// Called with the transition lock held. A foreground Stop can settle while
    /// the same captured process still owns real background work.
    pub(super) fn settle_retained_stop(
        &self,
        ctx: &AgentContext,
        scope: &RunScope,
        id: &str,
    ) -> AgentResult<bool> {
        let pending = {
            let runs = self.owned.lock().map_err(|_| fail("run_owner_poisoned"))?;
            runs.get(id)
                .and_then(|r| r.retained_stop.clone().map(|p| (p, r.reservation.clone())))
        };
        let Some(((tool, answer), reservation)) = pending else {
            return Ok(false);
        };
        let state = self.state_unchecked(id)?;
        if state.logic_view()["cancelRequested"] != true {
            return Ok(false);
        }
        let mut payload = identity(&tool);
        payload["error"] = json!({"code":"claude_cli_turn_cancelled_or_timed_out","message":"claude_cli_turn_cancelled_or_timed_out"});
        payload["output"] = json!({"assistantMessage":answer});
        let committed = self.commit_tool(id, "tool.failed", &payload, &self.clock.now())?;
        self.commit(
            id,
            "run.cancelled",
            &json!({"reason":"safe_boundary_reached"}),
            &self.clock.now(),
        )?;
        let state = self.state_unchecked(id)?;
        self.publish_terminal_projection(
            ctx,
            scope,
            id,
            state.logic_view(),
            committed["payload"]["output"]["assistantMessage"].as_str(),
        );
        self.quota_finish(ctx, scope, id)?;
        self.finish_retained_foreground(ctx, scope, id, state.logic_view(), reservation.as_ref())?;
        Ok(true)
    }

    fn drive_effect(
        &self,
        ctx: &AgentContext,
        id: &str,
        scope: &RunScope,
        tool: &Value,
        reservation: Arc<dyn RunReservation>,
    ) -> AgentResult<()> {
        let leases = WorkerLeases::current(self.store.journal_root())?;
        let lease = leases.claim(
            id,
            self.store.owner_id(),
            &self.runtime_id,
            &self.clock.now(),
        )?;
        let heartbeat_root = self.store.journal_root().to_owned();
        let heartbeat_lease = lease.clone();
        let clock = self.clock.clone();
        let authority = reservation.clone();
        let finish_heartbeat = start_effect_heartbeat(move || {
            let leases = WorkerLeases::current(&heartbeat_root).map_err(crate::AgentError::from)?;
            Ok(move || {
                authority.assert_current()?;
                if leases.refresh(&heartbeat_lease, &clock.now())? != "refreshed" {
                    return Err(fail("run_worker_lease_lost"));
                }
                Ok(())
            })
        });
        let result: AgentResult<()> = (|| {
            self.commit_tool(id, "tool.started", &identity(tool), &self.clock.now())?;
            self.commit_tool(
                id,
                "tool.provider_entered",
                &identity(tool),
                &self.clock.now(),
            )?;
            reservation.assert_current()?;
            if matches!(
                text(&tool["capabilityId"]),
                "model.invoke" | "planner.propose"
            ) {
                self.quota_enter(ctx, id)?;
            }
            let output =
                self.services
                    .effects
                    .execute(ctx, scope, &self.provider_request(id, tool)?);
            let transition = self.transition_for_scope(scope)?;
            let _serial = transition.lock().map_err(|_| fail("run_owner_poisoned"))?;
            let mut payload = identity(tool);
            match output {
                Ok(NativeEffectResult::Output(output)) => {
                    payload["output"] = output;
                    self.commit_tool(id, "tool.resolved", &payload, &self.clock.now())?;
                }
                Ok(NativeEffectResult::QuotaPaused(pause)) => {
                    self.quota_pause(
                        ctx,
                        scope,
                        id,
                        tool,
                        &json!({"quota":pause.details,"providerRequest":pause.provider_request}),
                    )?;
                }
                Err(error) => {
                    payload["error"] = json!({"code":error.code,"message":error.message});
                    self.commit_tool(id, "tool.failed", &payload, &self.clock.now())?;
                }
            }
            let state = self.state_unchecked(id)?;
            let s = state.logic_view();
            let cancelled = s["cancelRequested"] == true;
            if (cancelled || RunStatus::read(s) == Some(RunStatus::Failed))
                && !s["toolCalls"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .any(|t| matches!(text(&t["status"]), "requested" | "running"))
            {
                let event = if cancelled { "run.cancelled" } else { "run.failed" };
                let reason = if cancelled { "safe_boundary_reached" } else { "completed" };
                self.commit(id, event, &json!({"reason":reason}), &self.clock.now())?;
                let state = self.state_unchecked(id)?;
                self.publish_terminal_projection(ctx, scope, id, state.logic_view(), None);
            }
            Ok(())
        })();
        let heartbeat_result = finish_heartbeat();
        // As in `drive_actor`: the worker ends here, so its lease does too.
        let released = leases.release(&lease);
        result?;
        heartbeat_result??;
        released?;
        if ended(self.state_unchecked(id)?.logic_view()) {
            reservation.settle(true, false)?;
        }
        if let Some(run) = self
            .owned
            .lock()
            .map_err(|_| fail("run_owner_poisoned"))?
            .get_mut(id)
        {
            run.executing = false;
            run.publication_error = None;
        }
        self.services.queue.wake(scope);
        Ok(())
    }
}

impl NativeRuntime {
    fn record_drive_failure(
        &self,
        ctx: &AgentContext,
        id: &str,
        scope: &RunScope,
        tool: &Value,
        error: &crate::AgentError,
        provider_entered: &super::provider_notice::ProviderEntry,
    ) -> AgentResult<bool> {
        let transition = self.transition_for_scope(scope)?;
        let _serial = transition.lock().map_err(|_| fail("run_owner_poisoned"))?;
        let state = self.state_unchecked(id)?;
        if ended(state.logic_view()) {
            return Ok(false);
        }
        let status = state.logic_view()["toolCalls"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|t| t["toolCallId"] == tool["toolCallId"])
            .map(|t| text(&t["status"]))
            .unwrap_or("");
        if provider_entered.records_drive_failure(status)
        {
            if status == "requested" && provider_entered.entered.get() {
                self.commit_tool(id, "tool.started", &identity(tool), &self.clock.now())?;
            }
            let mut payload = identity(tool);
            payload["error"] = json!({"code":error.code,"message":error.message});
            self.commit_tool(id, "tool.failed", &payload, &self.clock.now())?;
            self.commit(
                id,
                "run.failed",
                &json!({"reason":error.code}),
                &self.clock.now(),
            )?;
            let state = self.state_unchecked(id)?;
            self.publish_terminal_projection(ctx, scope, id, state.logic_view(), None);
            return Ok(true);
        }
        Ok(false)
    }
}

impl NativeRuntime {
    pub(super) fn provider_request(&self, id: &str, tool: &Value) -> AgentResult<NativeToolRequest> {
        let state = self.state_unchecked(id)?;
        state.assert_policy_known()?;
        let state = state.logic_view();
        let policy = super::policy::provider_context_for_run(&self.store, id, state, tool)?;
        let accepted_material = {
            let runs = self.owned.lock().map_err(|_| fail("run_owner_poisoned"))?;
            runs.get(id)
                .and_then(|r| r.accepted_materials.get(text(&tool["toolCallId"])).cloned())
        };
        Ok(NativeToolRequest {
            accepted_material,
            quota_replay: self.quota_replay(id)?,
            run_id: id.into(),
            tool_call_id: text(&tool["toolCallId"]).into(),
            capability_id: text(&tool["capabilityId"]).into(),
            provider_id: text(&tool["providerId"]).into(),
            input: tool["input"].clone(),
            operation: tool["operation"].clone(),
            policy_context: policy,
            user_question_resume: tool.get("_questionResume").cloned(),
            effective_effort: tool["input"]["reasoningEffort"]
                .as_str()
                .or_else(|| tool["input"]["effort"].as_str())
                .or_else(|| state["engine"]["reasoningEffort"].as_str())
                .map(str::to_owned),
        })
    }
}

/// Sol W14 A2: the message a failed run is published with (`tool.failed`
/// `error.message`), however it was made (a Claude child report, the
/// collector, the model's own words), masked as one complete text. The
/// classification already ran on the original.
pub(super) fn public_failure_message(message: Option<String>, private: &[String]) -> Option<String> {
    if private.is_empty() {
        return message;
    }
    message.map(|m| codevalanche_agent_process::known_text::complete(&m, private))
}

impl RunSink {
    fn collector_evidence(event: &Value) -> Value {
        let content = event["content"]
            .as_str()
            .map(str::to_owned)
            .unwrap_or_else(|| event["content"].to_string());
        json!({"kind":"evidence","entry":{"kind":event["kind"],"content":content}})
    }

    /// The queue is written before this run's own lock is taken: the queue's
    /// lock is never waited for under it. A message that cannot go back stays
    /// where it is, as sent; it never ends the Stop.
    fn withdraw_steer(&self, runtime: &NativeRuntime, message_id: &str) -> AgentResult<()> {
        let run_id = match runtime.restore_withdrawn_steer(&self.ctx, &self.run_id, message_id) {
            Ok(run_id) => run_id,
            Err(error) => {
                eprintln!("[codevalanche] A message given back at Stop could not return to the queue of run {}: {}", self.run_id, error.code);
                return Ok(());
            }
        };
        if run_id != self.run_id {
            return Ok(());
        }
        let transition = runtime.transition_after_a_waiting_stop(&self.scope)?;
        let _serial = transition.lock().map_err(|_| fail("run_owner_poisoned"))?;
        let _ = runtime.record_steer_withdrawn(&self.run_id, &self.tool, message_id, &runtime.clock.now());
        Ok(())
    }

    /// `public`: the text is already the owner's public text (Sol W14 A3's
    /// end-of-run tails); it is committed as it is, never masked again.
    fn commit_as(&self, mut event: Value, public: bool) -> AgentResult<()> {
        // A turn the parked child started by itself opens a run of its own,
        // as the caller this run was admitted with; it is not this run's event.
        if event["kind"] == "harness_turn" {
            if let Some(runtime) = self.runtime.upgrade() {
                runtime.begin_harness_turn(&self.ctx, &self.run_id, &event);
            }
            return Ok(());
        }
        if event["kind"] == "failure_message" {
            *self.failure_message.lock().map_err(|_| fail("run_owner_poisoned"))? = event["message"].as_str().map(|s|codevalanche_agent_process::known_text::complete(s,self.model.private_environment_values()));
            return Ok(());
        }
        if event["kind"] == "failure_detail" {
            *self.failure_detail.lock().map_err(|_| fail("run_owner_poisoned"))? = Some(codevalanche_agent_process::known_text::native_data(&event,self.model.private_environment_values()));
            return Ok(());
        }
        // Claude's existing Collector emits {type,content}; Codex emits
        // {kind,text/entry}. Preserve each collector's serialized content.
        if matches!(text(&event["type"]), "stdout" | "stderr") {
            let output = match event["content"].as_str() {
                Some(text) => text.to_owned(),
                None => format!("{}\n", event["content"]),
            };
            event = json!({"kind":event["type"],"text":output});
        } else if event["type"] == "evidence" {
            event = Self::collector_evidence(&event);
        } else if event["kind"] == "stdout" && event.get("value").is_some() {
            event = json!({"kind":"stdout","text":format!("{}\n",event["value"])});
        } else if event["kind"] == "evidence" && event.get("value").is_some() {
            event = json!({"kind":"evidence","entry":event["value"]});
        } else if event["type"] == "permission_request" || event["kind"] == "permission" {
            event["kind"] = json!("native_request");
            event["method"] = json!("session/request_permission");
        } else if event["type"] == "unknown_request" {
            event["kind"] = json!("server_request");
        } else if event["type"] == "session_update" {
            let update = &event["params"]["update"];
            if update["content"]["text"].is_string() {
                event = json!({"kind":"stdout","text":format!("{}\n",json!({"format":"codevalanche.assistant_delta.v1","source":"acp","itemId":self.run_id,"text":update["content"]["text"],"done":false}))});
            } else {
                event = json!({"kind":"evidence","entry":{"kind":"stream_json","content":event["frame"].to_string()}});
            }
        }
        let runtime = self
            .runtime
            .upgrade()
            .ok_or_else(|| fail("run_owner_closed"))?;
        if event["kind"] == "steer_withdrawn" {
            return self.withdraw_steer(&runtime, text(&event["clientMessageId"]));
        }
        let transition = runtime.transition_after_a_waiting_stop(&self.scope)?;
        let _serial = transition.lock().map_err(|_| fail("run_owner_poisoned"))?;
        let now = runtime.clock.now();
        if matches!(text(&event["kind"]), "stdout" | "stderr") {
            runtime.observe_dev_server_output(&self.run_id, text(&event["text"]));
        } else if event["kind"] == "evidence" {
            runtime.observe_dev_server_output(&self.run_id, &event["entry"].to_string());
        }
        if event["kind"] == "steer_picked_up" {
            runtime.drop_steer_source(&self.run_id, text(&event["pickup"]["messageId"]));
            event = super::steer::claude_picked_up_stdout(&self.run_id, &event["pickup"], &now);
        }
        if event["kind"] == "steer_ack" {
            runtime.record_steer_ack(&self.run_id, &self.tool, &event, &now)?;
            return Ok(());
        }
        if self.terminal.load(std::sync::atomic::Ordering::Acquire)
            || runtime
                .owned
                .lock()
                .map_err(|_| fail("run_owner_poisoned"))?
                .get(&self.run_id)
                .is_some_and(|run| run.retained_settlement != RetainedSettlement::Pending)
        {
            // n10 T3 (option A): the CLI's error output after the answer is
            // a late observation in its own durable channel; the answer, the
            // run's events and its lease stay closed. It is still kept for
            // the run's next turn as before.
            // Best-effort (RV4 E-F1): it never fails this commit, so it can
            // never end the CLI's kept-alive session.
            if event["kind"] == "stderr" && !text(&event["text"]).trim().is_empty() {
                runtime.note_late_observation(&self.run_id, &self.tool, "stderr", text(&event["text"]), &now);
            }
            if let Some(run) = runtime
                .owned
                .lock()
                .map_err(|_| fail("run_owner_poisoned"))?
                .get_mut(&self.run_id)
            {
                run.retained_events.push(event);
            }
            return Ok(());
        }
        let mut payload = identity(&self.tool);
        match text(&event["kind"]) {
            "stdout" | "stderr" => {
                let output = text(&event["text"]);
                payload["chunk"] = if public { json!(output) } else { Value::String(self.project_public_output(output,text(&event["kind"]))?) };
                let committed = runtime.commit_tool(
                    &self.run_id,
                    if event["kind"] == "stdout" {
                        "tool.stdout"
                    } else {
                        "tool.stderr"
                    },
                    &payload,
                    &now,
                )?;
                self.observe_stream_commit(&committed, None)?;
            }
            "evidence" => {
                let (entry, turn) = self.prepare_evidence(event)?;
                let committed = runtime.commit(&self.run_id, "evidence.added", &entry, &now)?;
                if let Some(material) = &self.request.accepted_material {
                    if material.observe_committed(&committed)?
                        == super::accepted_material::MaterialObservation::PublicationUnknown
                    {
                        let mut warning = identity(&self.tool);
                        warning["chunk"] = json!("attachment_manifest_publication_unknown\n");
                        let _ = runtime.commit_tool(&self.run_id, "tool.stderr", &warning, &now);
                    }
                }
                self.observe_stream_commit(&committed, turn)?;
            }
            "native_request" | "server_request" => {
                event["_protocol"] = json!(self.protocol);
                let method = text(&event["method"]);
                if self.protocol == "codex" && method == "currentTime/read" {
                    self.enqueue_response(
                        &runtime,
                        &event,
                        json!({"currentTimeAt":runtime.clock.unix_ms()/1000}),
                        None,
                    )?;
                    return Ok(());
                }
                if self.protocol == "codex" && method == "item/tool/call" {
                    runtime.commit(&self.run_id,"evidence.added",&self.native_tool_request_evidence(&event),&now)?;
                    let rt = runtime.clone();
                    let ctx = self.ctx.clone();
                    let scope = self.scope.clone();
                    let actor_cwd = self.actor_cwd.clone();
                    let choice = self.model.facts().choice.clone();
                    let run = self.run_id.clone();
                    let parent = self.tool.clone();
                    let native = event.clone();
                    std::thread::spawn(move || {
                        let result = (|| -> AgentResult<Value> {
                            let state = rt.state(&ctx, &run)?;
                            let reservation = rt.reservation(&ctx, &run, state.logic_view())?;
                            reservation.assert_current()?;
                            reservation.authorize_effect("native.tool.call", &native["params"])?;
                            let mut request = rt.provider_request(&run, &parent)?;
                            request.capability_id = "native.tool.call".into();
                            request.input = native["params"].clone();
                            request.operation = json!({"nativeRequestId": native["id"]}); // the peer tools' call id (Node's `String(id)`)
                            match rt.services.effects.execute_actor_call(&ctx, &scope, &actor_cwd, &choice, &request)? {
                                NativeEffectResult::Output(value) => Ok(value),
                                NativeEffectResult::QuotaPaused(pause) => Ok(
                                    json!({"codevalancheSubscriptionQuota":{"format":"codevalanche-agent-subscription-quota/v1","details":pause.details}}),
                                ),
                            }
                        })();
                        let (response, error) = match result {
                            // The owner answers with a JSON-RPC error, as the
                            // incumbent's router does for some families.
                            Ok(value) if value.get(super::RPC_ERROR).is_some() => (Value::Null, Some(value[super::RPC_ERROR].clone())),
                            Ok(value) if value.get("contentItems").is_some() => (value, None),
                            Ok(value) => (
                                json!({"success":value["ok"]!=false,"contentItems":[{"type":"inputText","text":value.to_string()}]}),
                                None,
                            ),
                            Err(error) => (
                                json!({"success":false,"contentItems":[{"type":"inputText","text":error.message}]}),
                                None,
                            ),
                        };
                        if let Ok(actor) = rt.actor(&run) {
                            let _ = actor.submit(crate::actors::ControlCommand::Respond {
                                id: native["id"].clone(),
                                result: response,
                                error,
                            });
                        }
                    });
                    return Ok(());
                }
                let params = &event["params"];
                let question = params["tool_name"] == "AskUserQuestion"
                    || method == "item/tool/requestUserInput"
                    || (self.protocol == "zcode"
                        && method == "interaction/requestUserInput"
                        && params["schema"]["interaction"] != "plan_approval")
                    || (self.protocol == "pi" && method == "extension_ui_request")
                    || (self.protocol == "opencode" && method == "question.asked");
                // n10 V5: an MCP server's form or link reaches the owner as the
                // Codex CLI shows it; nothing answers it for them, in any mode.
                let elicitation = self.protocol == "codex" && super::codex_elicitation::relayed(method, params);
                let question = question || elicitation;
                if self.protocol == "codex" && !question && !super::native_controls::codex_approval_relayed(method, params) {
                    self.enqueue_response(&runtime,&event,Value::Null,Some(json!({"code":-32001,"message":format!("Codevalanche cannot relay the native Codex CLI request {method} to the user yet; the harness owns this decision. Set an approval policy in your own Codex config to run unattended.")})))?;
                    return Ok(());
                }
                if question {
                    let request = if elicitation {
                        Some(super::codex_elicitation::request(params, &event["id"]))
                    } else if self.protocol == "codex" {
                        super::native_controls::codex_question(params)
                    } else if self.protocol == "zcode" {
                        crate::actors::zcode::question_card(params)
                    } else if self.protocol == "pi" || self.protocol == "opencode" {
                        Some(params["card"].clone()).filter(|card| card["requestId"].is_string())
                    } else {
                        claude_question(params).ok().and_then(|questions| {
                            params["tool_use_id"]
                                .as_str()
                                .filter(|s| !s.is_empty() && s.len() <= 160)
                                .map(|id| json!({"requestId":id,"questions":questions}))
                        })
                    };
                    let Some(request) = request else {
                        if self.protocol == "zcode" {
                            // ZCode's own "declined" ends the call.
                            self.enqueue_response(&runtime,&event,json!({"action":"decline"}),None)?;
                            return Ok(());
                        }
                        self.enqueue_response(&runtime,&event,if self.protocol=="claude"{json!({"behavior":"deny","message":"Tool permission request aborted"})}else{Value::Null},if self.protocol=="claude"{None}else{Some(json!({"code":-32001,"message":"Native user question cannot be relayed."}))})?;
                        return Ok(());
                    };
                    let id = text(&request["requestId"]).to_owned();
                    let context = codevalanche_agent_control::questions::QuestionContext {
                        tool_call_id: text(&self.tool["toolCallId"]),
                        provider_id: text(&self.tool["providerId"]),
                        now: &now,
                    };
                    runtime
                        .questions
                        .lock()
                        .map_err(|_| fail("run_owner_poisoned"))?
                        .register_with_journal(
                            Some(&self.run_id),
                            &request,
                            &context,
                            false,
                            |payload| {
                                let mut payload = payload.clone();
                                if request["elicitation"].is_object() {
                                    payload["elicitation"] = request["elicitation"].clone();
                                }
                                runtime
                                    .commit(&self.run_id, "user_question.requested", &public_question(&payload, self.model.private_environment_values()), &now)
                                    .map(|_| ())
                                    .map_err(|e| e.code)
                            },
                        )?;
                    // Waiting on user input (AskUserQuestion, Codex requestUserInput,
                    // MCP elicitation): yield the local turn so another conversation
                    // can use the local engine while the person answers.
                    self.model.yield_local_turn();
                    runtime
                        .native_requests
                        .lock()
                        .map_err(|_| fail("run_owner_poisoned"))?
                        .insert((self.run_id.clone(), id), event);
                } else {
                    if let Some(response) = super::native_controls::automatic_permission_response(
                        &self.protocol, method, params, &self.project,
                        || runtime.native_full_access(&self.ctx, &self.run_id),
                    )? {
                        self.enqueue_response(&runtime, &event, response, None)?;
                        return Ok(());
                    }
                    let id = match self.protocol.as_str() {
                        "codex" => {
                            let native = event["id"]
                                .as_str()
                                .map(str::to_owned)
                                .unwrap_or_else(|| event["id"].to_string());
                            let suffix: String = native
                                .chars()
                                .map(|c| {
                                    if c.is_ascii_alphanumeric() || c == '_' || c == '-' {
                                        c
                                    } else {
                                        '_'
                                    }
                                })
                                .take(120)
                                .collect();
                            format!(
                                "native_codex_{}_{}",
                                self.run_id,
                                if suffix.is_empty() {
                                    "request"
                                } else {
                                    &suffix
                                }
                            )
                        }
                        "claude" => format!(
                            "native_claude_{}_{}",
                            self.run_id,
                            super::operations::runtime_id()
                        ),
                        _ => runtime.store.allocate_id("approval")?,
                    };
                    let (scope, mut native) = self.approval_card(&event);
                    // The card says whether words given with a "Deny" reach this agent (SPEC-DECISIONS).
                    if native.is_object() && super::native_controls::deny_reason_reaches_agent(&self.protocol) {
                        native["denyReason"] = json!(true);
                    }
                    payload["approvalId"] = json!(id);
                    payload["scope"] = json!(scope);
                    payload["boundary"] = json!(super::policy::approval_boundary(scope, "run"));
                    payload["nativeRequest"] = native;
                    if let Some(reason) = params.get("reason").filter(|v| v.is_string()) {
                        payload["reason"] = reason.clone();
                    }
                    runtime.commit(&self.run_id, "approval.requested", &payload, &now)?;
                    // Check of 1.1.58: waiting for a person, the turn lets the
                    // next local turn have the engine.
                    self.model.yield_local_turn();
                    runtime
                        .native_requests
                        .lock()
                        .map_err(|_| fail("run_owner_poisoned"))?
                        .insert((self.run_id.clone(), id), event);
                }
            }
            "interruption" => {
                if let Ok(mut held) = self.interruption.lock() {
                    held.get_or_insert_with(|| event["request"].clone());
                }
            }
            "native_request_withdrawn" => self.native_request_withdrawn(&runtime, &event, "Native request withdrawn by its harness.", &now)?,
            "actor_parked" => {
                // 6 Dec 2026 (1.1.80.1): once a turn parks (whether on a dev
                // server or a background subagent), release BOTH its place in
                // line and its RoundLease so model switches and other
                // conversations are never deadlocked by a parked run.
                self.model.release_local_engine();
                {
                    let mut runs = runtime.owned.lock().map_err(|_| fail("run_owner_poisoned"))?;
                    if let Some(run) = runs.get_mut(&self.run_id) {
                        if let Some(actor) = run.held_handle(&self.run_id) {
                            if run.conversation_erased {
                                actor.retire();
                            } else {
                                actor.enable_harness_turns();
                            }
                        }
                        if let Some(tasks) = event["result"]["liveTasks"].as_array() {
                            run.retained_tasks = tasks.clone();
                            if let Some(physical) = &run.physical {
                                physical.note_tasks(&event["result"]["liveTasks"])?;
                            }
                        }
                    }
                }
                let mut entry = json!({"kind":"harness_background","toolCallId":self.tool["toolCallId"],"capabilityId":self.tool["capabilityId"],"providerId":self.tool["providerId"],"content":json!({"taskCount":event["taskCount"]}).to_string()});
                entry["at"] = json!(now);
                runtime.commit(&self.run_id, "evidence.added", &entry, &now)?;
                if event["answerComplete"] == true {
                    // The kept agent's answer as it says it: hidden as in `finish_stream`.
                    let answer = codevalanche_agent_process::redaction::answer(
                        &codevalanche_agent_process::known_text::complete(text(&event["answer"]), self.model.private_environment_values()),
                    );
                    payload["output"] = runtime.external_output(
                        &self.ctx,
                        &self.scope,
                        &self.run_id,
                        &self.tool,
                        &answer,
                        true,
                    )?;
                    let mut exited = identity(&self.tool);
                    exited["exitCode"] = json!(0);
                    runtime.commit_tool(&self.run_id, "tool.exited", &exited, &now)?;
                    let committed =
                        runtime.commit_tool(&self.run_id, "tool.resolved", &payload, &now)?;
                    if runtime.record_external_diff(
                        &self.run_id,
                        text(&self.tool["toolCallId"]),
                        &committed["payload"]["output"],
                        &now,
                    )? {
                        runtime.commit(
                            &self.run_id,
                            "run.finished",
                            &json!({"reason":"external_agent_conversation_completed"}),
                            &now,
                        )?;
                        self.terminal
                            .store(true, std::sync::atomic::Ordering::Release);
                    }
                    let state = runtime.state_unchecked(&self.run_id)?;
                    runtime.publish_terminal_projection(
                        &self.ctx,
                        &self.scope,
                        &self.run_id,
                        state.logic_view(),
                        committed["payload"]["output"]["assistantMessage"].as_str(),
                    );
                    runtime.quota_finish(&self.ctx, &self.scope, &self.run_id)?;
                    let reservation = {
                        let runs = runtime.owned.lock().map_err(|_| fail("run_owner_poisoned"))?;
                        runs.get(&self.run_id)
                            .ok_or_else(|| fail("run_owner_missing"))?
                            .reservation.clone()
                    };
                    runtime.finish_retained_foreground(
                        &self.ctx,
                        &self.scope,
                        &self.run_id,
                        state.logic_view(),
                        reservation.as_ref(),
                    )?;
                } else if self
                    .private_result
                    .lock()
                    .map_err(|_| fail("run_owner_poisoned"))?
                    .as_ref()
                    .is_some_and(|result| result.outcome == crate::actors::ActorOutcome::Stopped)
                {
                    let answer = self
                        .answer
                        .lock()
                        .map_err(|_| fail("run_owner_poisoned"))?
                        .clone();
                    {
                        let mut runs = runtime
                            .owned
                            .lock()
                            .map_err(|_| fail("run_owner_poisoned"))?;
                        let run = runs
                            .get_mut(&self.run_id)
                            .ok_or_else(|| fail("run_owner_missing"))?;
                        run.retained_stop = Some((self.tool.clone(), answer));
                    }
                    runtime.settle_retained_stop(&self.ctx, &self.scope, &self.run_id)?;
                }
            }
            // Native transport metadata and acknowledgments are evidence, never tool success.
            _ => {
                runtime.commit(&self.run_id,"evidence.added",&json!({"kind":"native_event","toolCallId":self.tool["toolCallId"],"capabilityId":self.tool["capabilityId"],"providerId":self.tool["providerId"],"content":event.to_string()}),&now)?;
            }
        }
        Ok(())
    }
    /// The public record of a Codex `item/tool/call`: the request as the
    /// owner's journal shows it. The original `event` is what runs.
    fn native_tool_request_evidence(&self, event: &Value) -> Value {
        // Sol W14 A1: one complete snapshot, masked on its own (never through
        // the delta buffer, which would hold a prefix for a later record).
        let private = self.model.private_environment_values();
        let content = if private.is_empty() { event.to_string() } else { codevalanche_agent_process::known_text::native_data(event, private).to_string() };
        json!({"kind":"native_tool_request","toolCallId":self.tool["toolCallId"],"capabilityId":self.tool["capabilityId"],"providerId":self.tool["providerId"],"content":content})
    }
    fn enqueue_response(
        &self,
        runtime: &NativeRuntime,
        event: &Value,
        result: Value,
        error: Option<Value>,
    ) -> AgentResult<()> {
        runtime
            .actor(&self.run_id)?
            .submit(crate::actors::ControlCommand::Respond {
                id: event["id"].clone(),
                result,
                error,
            })
            .map_err(fail)?;
        Ok(())
    }
    fn approval_card(&self, event: &Value) -> (&'static str, Value) {
        let params = &event["params"];
        let method = text(&event["method"]);
        if self.protocol == "claude" {
            let name = text(&params["tool_name"]);
            let scope = match name {
                "Write" | "Edit" | "NotebookEdit" => "fs.write",
                "Bash" => "terminal.exec",
                _ => "remote.execute",
            };
            let mut card = json!({"harnessId":self.harness,"method":name,"title":match scope{"fs.write"=>"Write project files".into(),"terminal.exec"=>"Run command".into(),_=>format!("Use {name}")},"cwd":self.scope.workspace_root});
            let input = &params["input"];
            let preview = ["command", "file_path", "notebook_path"].iter().find_map(|key| input[*key].as_str())
                // Another server's tool: one field alone would hide its name and the rest.
                .filter(|s| !s.is_empty() && !name.starts_with("mcp__"));
            if let Some(preview) = preview {
                card["commandPreview"] = json!(preview)
            } else if scope == "remote.execute" && !name.is_empty() {
                // The card has no other place for the tool and what it is given.
                let given = if input.as_object().is_some_and(|m| !m.is_empty()) { format!("{name} {input}") } else { name.to_owned() };
                card["commandPreview"] = json!(super::native_controls::preview_text(&given));
            }
            if params["suppress_always_allow_rule"] != true {
                if let Some(offer) = super::native_controls::claude_permission_offer(
                    &params["permission_suggestions"],
                ) {
                    card["allowAlways"] = json!({"scope":offer["scope"],"rules":offer["rules"]});
                }
            }
            return (scope, card);
        }
        if self.protocol == "codex" {
            return super::native_controls::codex_approval_card(
                &self.harness,
                method,
                params,
                &json!(self.scope.workspace_root),
            );
        }
        if self.protocol == "zcode" || self.protocol == "pi" || self.protocol == "muse" || self.protocol == "opencode" {
            // The actor built the card from the harness's own request (and redacted it).
            let scope = match text(&event["card"]["scope"]) {
                "fs.write" => "fs.write",
                // Studio reserves plugin.execute for mcp.call with a risk key.
                // These are native external_agent.run decisions, not MCP calls.
                "plugin.execute" | "network" => "remote.execute",
                _ => "terminal.exec",
            };
            let mut card = event["card"]["nativeRequest"].clone();
            if self.protocol == "pi" && card["title"].is_string() {
                let title = text(&card["title"]);
                let message = text(&card["commandPreview"]);
                card["commandPreview"] = json!(if message.is_empty() { title.to_owned() } else { format!("{title}\n{message}") });
            } else if self.protocol == "zcode" && method == "interaction/requestPermission" {
                // Unknown tools share Bash's scope. Use only the actor's public card.
                let title = text(&card["title"]);
                if scope != "fs.write" && !title.eq_ignore_ascii_case("Bash") {
                    let preview = self.named_tool_preview(title, text(&card["commandPreview"]));
                    card["commandPreview"] = json!(preview);
                }
            }
            return (scope, card);
        }
        if self.protocol == "acp" && self.harness == "acp" {
            // `acpExternalAgentProvider.ts`: the scope follows the tool's kind.
            let tool = &params["toolCall"];
            let kind = tool["kind"].as_str();
            let scope = match kind {
                Some("execute") => "terminal.exec",
                Some("fetch") => "remote.execute",
                _ => "fs.write",
            };
            let mut card = json!({"harnessId":self.harness,"method":kind.unwrap_or("other"),"title":tool["title"],"cwd":acp_command_folder(&self.scope.workspace_root, &tool["rawInput"])});
            let raw = &tool["rawInput"];
            let truthy = match raw {
                Value::Null | Value::Bool(false) => false,
                Value::String(s) => !s.is_empty(),
                Value::Number(n) => n.as_f64() != Some(0.0),
                _ => true,
            };
            let title = text(&tool["title"]);
            if truthy && !acp_preview::compact_input(kind, title, raw) {
                card["commandPreview"] = json!(self.named_tool_preview(title, &raw.to_string()));
            } else if truthy {
                card["commandPreview"] = json!(acp_command_preview(raw));
            } else if tool["title"].is_string() {
                card["commandPreview"] = tool["title"].clone();
            }
            if let Some(offer) = crate::actors::acp_connection::always_offer(params) {
                card["allowAlways"] = offer;
            }
            return (scope, card);
        }
        let mut projection =
            codevalanche_deepseek_launcher::DeepseekProjection::new(Some(&self.run_id));
        let mut card = projection.permission(params);
        let scope = match text(&card["scope"]) {
            "fs.write" => "fs.write",
            "terminal.exec" => "terminal.exec",
            _ => "remote.execute",
        };
        card.as_object_mut().unwrap().remove("scope");
        card["harnessId"] = json!(self.harness);
        if params["options"]
            .as_array()
            .into_iter()
            .flatten()
            .any(|o| o["kind"] == "allow_always")
        {
            card["allowAlways"] = json!({"scope":"session"});
        }
        (scope, card)
    }

    fn named_tool_preview(&self, title: &str, input: &str) -> String {
        use codevalanche_agent_process::redaction;
        let private = self.model.private_environment_values();
        let public = |value: &str| redaction::provider(&redaction::owner(value, private));
        let name = if title.trim().is_empty() { &self.harness } else { title };
        // Keep JSON on its own line for Studio's field masking. With the title
        // first, Studio cannot mistake the entire preview for a shell command.
        let shown = format!("{}\n{}", public(name), public(input));
        super::native_controls::preview_text(&shown)
    }
}

#[cfg(test)]
#[path = "execution_effect_heartbeat_tests.rs"]
mod effect_heartbeat_tests;

#[cfg(test)]
mod interruption_tests {
    use super::interruption_question;
    use serde_json::json;

    #[test]
    fn a_turn_that_could_not_ask_hands_its_question_on_as_the_pending_card() {
        let request = json!({"requestId":"q1","questions":[{"id":"question_1","prompt":"Which one?","multiSelect":false,"allowOther":true,"options":[{"id":"option_1","label":"A"}]}]});
        let tool = json!({"toolCallId":"call-1","providerId":"zcode"});
        let card = interruption_question(&request, &tool, "2026-01-01T00:00:00.000Z").unwrap();
        assert_eq!(card["requestId"], "q1");
        assert_eq!(card["toolCallId"], "call-1");
        assert_eq!(card["providerId"], "zcode");
        assert_eq!(card["questions"], request["questions"]);
        // A malformed request is dropped, not committed.
        assert!(interruption_question(&json!({"requestId":"q2","questions":[]}), &tool, "2026-01-01T00:00:00.000Z").is_none());
    }
}

/// Whether a parked run's live background work is only shell commands (or
/// none): nothing in it asks the model. Any other kind (a subagent) does.
pub(crate) fn parked_on_shell_work_only(live_tasks: &Value) -> bool {
    live_tasks.as_array().is_none_or(|tasks| tasks.iter().all(|task| task["taskType"] == "local_bash"))
}

/// Gives a run's managed local engine round back when the run's worker ends,
/// whatever the outcome (no-op for a run without one).
struct LocalEngineRound(Arc<dyn crate::ports::ModelReservation>);
impl Drop for LocalEngineRound {
    fn drop(&mut self) {
        self.0.release_local_engine();
    }
}

/// The folder an ACP approval card names: the one the agent gives for its
/// command (codex-acp's `cwd`, Antigravity's `Cwd`, `workdir`), else the project's.
fn acp_command_folder(root: &std::path::Path, raw: &Value) -> std::path::PathBuf {
    let named = |wanted: &str| {
        raw.as_object()?.iter().find(|(key, _)| key.to_ascii_lowercase().replace('_', "") == wanted)?.1.as_str().filter(|s| !s.trim().is_empty())
    };
    match ["cwd", "workdir", "workingdirectory"].into_iter().find_map(named) {
        Some(folder) => root.join(folder),
        None => root.to_path_buf(),
    }
}

#[cfg(test)]
#[path = "execution_approval_preview_tests.rs"]
mod approval_preview_tests;

#[cfg(test)]
#[path = "execution_g3b_tests.rs"]
mod g3b_tests;

#[cfg(test)]
mod acp_preview_tests {
    use super::acp_command_preview;
    use serde_json::json;

    #[test]
    fn an_antigravity_command_card_shows_the_command_not_json() {
        let raw = json!({"CommandLine":"node test.js","WaitMsBeforeAsync":10000,"toolSummary":"Test execution"});
        assert_eq!(acp_command_preview(&raw), "node test.js");
    }

    #[test]
    fn other_agents_names_and_argv_are_read_too() {
        assert_eq!(acp_command_preview(&json!({"command":"npm test"})), "npm test");
        assert_eq!(acp_command_preview(&json!({"cmd":["git","status"]})), "git status");
        assert_eq!(acp_command_preview(&json!("ls -la")), "ls -la");
    }

    #[test]
    fn a_file_edit_card_names_the_file_not_json() {
        assert_eq!(acp_command_preview(&json!({"Path":"calc.js","Replacement":"x"})), "calc.js");
        assert_eq!(acp_command_preview(&json!({"file_path":"src/a.ts","content":"x"})), "src/a.ts");
        assert_eq!(acp_command_preview(&json!({"command":"  ","path":"a"})), "a");
    }

    #[test]
    fn an_input_with_nothing_readable_is_still_shown_whole() {
        let raw = json!({"content":"x","n":1});
        assert_eq!(acp_command_preview(&raw), raw.to_string());
    }
}
