use super::transitions::{busy_with, ended, fail, text};
use super::*;
#[path = "send_admission.rs"]
mod send_admission;
use crate::actors::ActorHandle;
use crate::kernel::RunStatus;
use std::{collections::HashMap, sync::Mutex};
impl OwnedRun {
    /// RV2 G3: this run's handle to its actor, only while it holds it.
    pub fn held_handle(&self, id: &str) -> Option<ActorHandle> {
        super::retained::held_handle(self.actor.as_ref(), self.physical.as_ref(), id)
    }
}
#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum RetainedSettlement {
    Pending,
    Settled,
    Failed,
}
pub(super) struct OwnedRun {
    pub scope: RunScope,
    pub reservation: Arc<dyn RunReservation>,
    pub actor: Option<ActorHandle>,
    pub physical: Option<Arc<super::retained::PhysicalActor>>,
    pub retained_tasks: Vec<Value>,
    /// Permanent deletion won the race with this turn parking its actor.
    pub conversation_erased: bool,
    pub retained_stop: Option<(Value, String)>,
    pub retained_settlement: RetainedSettlement,
    pub executing: bool,
    pub foreground: Option<Arc<super::foreground::ForegroundCycle>>,
    pub publication_error: Option<String>,
    pub transcript_projection_error: Option<String>,
    pub choice: Option<crate::ports::ModelChoice>,
    pub model: Option<Arc<dyn crate::ports::ModelReservation>>,
    pub accepted_prompt: Option<String>,
    pub retained_events: Vec<Value>,
    pub quota_pause: Option<Value>,
    pub quota_pause_error: Option<String>,
    pub quota_cycle: Option<super::quota_flow::SharedQuotaCycle>,
    pub accepted_materials: HashMap<String, Arc<super::accepted_material::PreparedMaterial>>,
    /// The parked child this run was opened to show a turn of (and nothing else).
    pub harness: Option<super::harness_turns::HarnessAssignment>,
    /// N10: a turn the CLI started by itself, for as long as the run is known (`harness` is let go
    /// of once the run has the child).
    pub own_turn: bool,
    /// A desktop Stop was journaled; an actor admitted afterwards must see it.
    /// Shared with the model's admission, which leaves its wait when it is set.
    pub stop_requested: Arc<std::sync::atomic::AtomicBool>,
    /// Private turn authority, bound only after the native plan owner validates
    /// the prepared harness configuration. Journal/tool/model labels are not authority.
    pub effective_permission: std::sync::OnceLock<EffectivePermission>,
    /// n11695: the mode the owner picked while this turn works and its CLI
    /// took live (Claude Code's `set_permission_mode`), `LIVE_PICK_*`. The
    /// app's own questions in this turn follow it as they follow a launch mode.
    pub live_pick: std::sync::atomic::AtomicU8,
    pub preview_servers: super::preview_servers::ObservedServers,
}

/// `OwnedRun::live_pick`: the owner picked the harness's full mode.
pub(super) const LIVE_PICK_FULL: u8 = 1;
/// `OwnedRun::live_pick`: the owner picked a mode that asks.
pub(super) const LIVE_PICK_ASKS: u8 = 2;
/// Whether a turn is full now: the owner's pick during the turn wins over the
/// mode it launched with.
pub(super) fn full_now(launched: Option<EffectivePermission>, live_pick: u8) -> bool {
    match live_pick {
        LIVE_PICK_FULL => true,
        LIVE_PICK_ASKS => false,
        // 0: no pick during this turn.
        _ => launched.is_some_and(|permission| permission.full()),
    }
}
#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) struct EffectivePermission {
    full: bool,
}
impl EffectivePermission {
    pub(super) fn from_plan(plan: &NativeActorPlan) -> AgentResult<Self> {
        let full = match plan {
            NativeActorPlan::Codex(run) => {
                let thread = match &run.thread {
                    crate::actors::codex::ThreadAction::Start(v)
                    | crate::actors::codex::ThreadAction::Resume(v)
                    | crate::actors::codex::ThreadAction::Fork(v) => v,
                };
                let full = thread["permissions"] == ":danger-full-access";
                if full {
                    let valid = |v: &Value| v["permissions"] == ":danger-full-access"
                        && v["approvalPolicy"] == "never" && v["approvalsReviewer"] == "user";
                    if !valid(thread)
                        || (run.operation == crate::actors::codex::CodexOperation::Turn && !valid(&run.turn))
                        || run.startup.fresh_on_missing.as_ref().is_some_and(|fresh| !valid(&fresh.params))
                        || thread["config"].get("windows.sandbox").is_some()
                    {
                        return Err(fail("native_permission_plan_mismatch"));
                    }
                }
                full
            }
            NativeActorPlan::Claude(run) => {
                codevalanche_claude_adapter::build_args(&run.launch_options).map_err(crate::AgentError::from)?;
                run.launch_options["permissionMode"] == "bypassPermissions"
            }
            NativeActorPlan::Gemini(run) => {
                // `gemini::build_args` emits exactly one native approval flag.
                let modes = run.args.windows(2).filter(|pair| pair[0] == "--approval-mode")
                    .map(|pair| pair[1].as_str()).collect::<Vec<_>>();
                run.args.iter().filter(|arg| arg.as_str() == "--approval-mode").count() == 1 && modes == ["yolo"]
            }
            NativeActorPlan::ZCode(run) => run.admitted.mode.as_deref() == Some("yolo"),
            NativeActorPlan::Deepseek(run) => run.plan.permission_mode() == "danger-full-access",
            // n10 NATIV (Pi V3): Pi launched with its own `--no-approve` runs
            // its tools without asking, as in its CLI. The flag counts only as
            // a flag, never as the value of one that takes a value.
            NativeActorPlan::Pi(run) => crate::pi::admission::no_approve(&run.admitted.args),
            NativeActorPlan::AcpConnection(run) => run.project_full_access,
            NativeActorPlan::Muse(run) => run.project_full_access,
            NativeActorPlan::OpenCode(run) => run.project_full_access(),
            NativeActorPlan::Acp(_) => false,
        };
        Ok(Self { full })
    }
    pub(super) fn full(self) -> bool { self.full }
}

#[cfg(test)]
mod effective_permission_tests {
    use super::*;
    #[test]
    fn gemini_full_is_the_single_native_yolo_flag() {
        for (args, full) in [
            (vec!["--approval-mode", "yolo"], true),
            (vec!["--approval-mode", "default"], false),
            (vec!["--model", "yolo"], false),
            (vec!["--approval-mode", "yolo", "--approval-mode", "default"], false),
            (vec!["--approval-mode", "yolo", "--approval-mode"], false),
            (vec!["--approval-mode"], false),
        ] {
            let plan = NativeActorPlan::Gemini(crate::actors::gemini::GeminiRun {
                helper: Default::default(), args: args.into_iter().map(str::to_owned).collect(),
                prompt: String::new(), run_id: "fixture".into(), selected_model: "fixture".into(),
                resume_session_id: None, known_secrets: vec![], environment_overlay: Default::default(), mcp: None, acp: None, attachments: None,
            });
            assert_eq!(EffectivePermission::from_plan(&plan).unwrap().full(), full);
        }
    }
    /// n10 NATIV (Pi V3): Pi launched with its own `--no-approve` runs its tools
    /// without asking, so the run is full as in its CLI; without it, it is not.
    #[test]
    fn pi_full_is_its_own_no_approve_flag() {
        let home = std::path::PathBuf::from("/fixture/home");
        for (args, full) in [
            (vec!["pi-cli.mjs", "--mode", "rpc", "--no-approve", "--provider", "openai"], true),
            (vec!["pi-cli.mjs", "--mode", "rpc", "--provider", "openai"], false),
            (vec!["pi-cli.mjs", "--provider", "--no-approve"], false),
        ] {
            let admitted = crate::pi::admission::Admitted {
                run_id: "run".into(), connection_id: "cvconn-pi".into(), revision: 1,
                user_data: home.clone(), home: home.clone(), command: "/usr/bin/node".into(),
                args: args.into_iter().map(str::to_owned).collect(), held: vec![], environment: Default::default(),
                cwd: home.clone(), native_provider_id: "openai".into(), model_id: None,
                secrets: vec![],
                session: crate::acp_connections::admission::SessionScope {
                    workspace_id: "ws".into(), conversation_id: "c".into(), workspace_root: home.clone(),
                    connection_id: "cvconn-pi".into(), actor_kind: "local_user".into(), actor_id: "u".into(), account_id: None,
                },
                stored_session: None, session_binding: "b".repeat(64), session_home: home.join("session"),
            };
            let plan = NativeActorPlan::Pi(crate::actors::pi::PiRun {
                helper: Default::default(), admitted, prompt: String::new(), run_id: "run".into(),
                request_timeout: std::time::Duration::from_secs(1), reactions: None,
            });
            assert_eq!(EffectivePermission::from_plan(&plan).unwrap().full(), full);
        }
    }
}
pub(super) type OwnedRuns = Mutex<HashMap<String, OwnedRun>>;
#[derive(Clone, Copy, PartialEq, Eq)]
enum Busy<'a> {
    /// A turn the CLI started by itself, adopted by its own conversation.
    Allow,
    /// A new start while a turn of the conversation executes: refused.
    RefuseExecuting,
    /// Background coordination: refused while any owner run is not ended.
    RequireIdle,
    /// A restart may resume only while its durable source is still current.
    RestartResume(&'a str),
    /// n10-S5: the owner's own message on the authenticated interface route.
    /// Refused (and so queued by the caller) while a turn of the conversation
    /// executes OR was admitted and has not begun yet (S5.8).
    OwnerRoute,
}
/// n10-S5 (S5.9): the server's mark on a run the owner's authenticated
/// interface route admitted. Written by admission only, never read from the
/// request body; A1 reads it for `origin = owner` (K1.3).
pub const OWNER_ROUTE_MARK: &str = "owner_route";
/// F04: a queued row nobody asked for now (`workspace::queue::automatic`): an
/// agent's timer or monitor, another agent's message. Never the owner's words.
pub const AUTOMATIC_QUEUE_MARK: &str = "automatic_queue";
/// A turn admitted by this runtime that has not begun: no actor, no retained
/// child, no quota pause, no harness turn, never executed, still `running`.
fn preparing(run: &OwnedRun, state: &Value) -> bool {
    !run.executing
        && run.actor.is_none()
        && run.physical.is_none()
        && run.foreground.is_none()
        && run.quota_pause.is_none()
        && run.harness.is_none()
        && RunStatus::read(state) == Some(RunStatus::Running)
        && state["toolCalls"].as_array().is_none_or(|calls| calls.iter().all(|call| call["status"] == "requested"))
}
impl NativeRuntime {
    /// A start from outside the runtime (the owner's composer, Missions).
    /// While a turn of the same conversation is executing, it is refused
    /// BEFORE a run exists (`conversation_run_already_running`), so the
    /// caller queues the message instead of a run that ends "Blocked"
    /// (Maintainer, 14 Nov 2026, 1.1.69.2).
    pub fn admit(&self, ctx: &AgentContext, action: &Value) -> AgentResult<Admission> {
        self.admit_guarded(ctx, action, true, Busy::RefuseExecuting)
    }
    /// n10-S5: a start from the owner's authenticated interface route only
    /// (`POST /agent/runs` answered for the signed-in session). The run carries
    /// `admittedVia: "owner_route"`. While the conversation is busy, including
    /// a turn admitted and not yet begun (S5.8), it is refused before any run
    /// exists with `conversation_run_already_running`, which the route answers
    /// as a busy queue so the message joins the conversation's durable queue.
    pub fn admit_owner(&self, ctx: &AgentContext, action: &Value) -> AgentResult<Admission> {
        self.admit_guarded(ctx, action, true, Busy::OwnerRoute)
    }
    /// n10-S5: a queued owner message (a durable prompt-queue row the owner's
    /// session wrote) is admitted as today, and carries the owner's mark.
    pub fn admit_owner_queued(&self, ctx: &AgentContext, action: &Value) -> AgentResult<Admission> {
        self.admit_marked(ctx, action, true, Busy::RefuseExecuting, Some(OWNER_ROUTE_MARK))
    }
    /// As [`Self::admit_owner_queued`], for a row the app or an agent queued.
    pub fn admit_automatic_queued(&self, ctx: &AgentContext, action: &Value) -> AgentResult<Admission> {
        self.admit_marked(ctx, action, true, Busy::RefuseExecuting, Some(AUTOMATIC_QUEUE_MARK))
    }
    /// `persist`: false only for a turn the CLI started by itself, whose opening
    /// row is written once its tool marks it (Node persists after dispatch).
    pub(super) fn admit_with(
        &self,
        ctx: &AgentContext,
        action: &Value,
        persist: bool,
    ) -> AgentResult<Admission> {
        self.admit_guarded(ctx, action, persist, Busy::Allow)
    }
    /// Background coordination must not overtake an owner already admitted by
    /// this runtime, even before its actor's late prepare hook has run.
    pub(super) fn admit_if_idle(&self, ctx: &AgentContext, action: &Value) -> AgentResult<Admission> {
        self.admit_guarded(ctx, action, true, Busy::RequireIdle)
    }
    pub(super) fn admit_restart_resume(
        &self, ctx: &AgentContext, action: &Value, source: &str,
    ) -> AgentResult<Admission> {
        self.admit_guarded(ctx, action, true, Busy::RestartResume(source))
    }
    fn admit_guarded(
        &self, ctx: &AgentContext, action: &Value, persist: bool, busy: Busy<'_>,
    ) -> AgentResult<Admission> {
        self.admit_marked(ctx, action, persist, busy, (busy == Busy::OwnerRoute).then_some(OWNER_ROUTE_MARK))
    }
    fn admit_marked(
        &self, ctx: &AgentContext, action: &Value, persist: bool, busy: Busy<'_>, admitted_via: Option<&str>,
    ) -> AgentResult<Admission> {
        let require_idle = matches!(busy, Busy::RequireIdle | Busy::RestartResume(_));
        // n10 H3.1: the start's clock (a route may have opened it already);
        // closed on every exit before `bind` (RV5 C1).
        let _start_clock = super::turn_start_trace::open_if_none();
        let workspace = &action["workspace"];
        if text(&workspace["id"]).is_empty() {
            return Err(fail("workspace_required"));
        }
        let scope = self.services.conversations.resolve(
            ctx,
            text(&workspace["id"]),
            workspace["conversationId"].as_str(),
            action["admissionKey"].as_str(),
        )?;
        self.check_scope(ctx, &scope)?;
        if workspace["rootRef"] != scope.workspace()["rootRef"] {
            return Err(fail("codevalanche_agent_run_workspace_root_mismatch"));
        }
        super::turn_start_trace::step("conversation_resolved");
        let _guard = self.services.host.lock_admission(ctx, &scope)?;
        // Waiting to compare a Start identity must leave the conversation
        // gate free for an in-flight turn's Stop.
        let start_admission = self.start_admission.lock().map_err(|_| fail("run_owner_poisoned"))?;
        let transition = self.transition_for_scope(&scope)?;
        let _serial = transition.lock().map_err(|_| fail("run_owner_poisoned"))?;
        super::turn_start_trace::step("admission_locked");
        let mut canonical = action.clone();
        let mut bound_workspace = workspace.clone();
        for (key, value) in scope.workspace().as_object().unwrap() {
            bound_workspace[key] = value.clone();
        }
        canonical["workspace"] = bound_workspace;
        canonical["actor"] = json!({"id":scope.actor_id,"kind":"local_user"});
        let incident_id = super::turn_start_trace::incident_id(&action["incidentId"]);
        if let Some(incident_id) = incident_id {
            super::turn_start_trace::correlate_start(incident_id, &ctx.request_id);
        }
        // A diagnostic tag must replay against admission hashes from older builds.
        if let Value::Object(canonical) = &mut canonical {
            canonical.remove("incidentId");
        }
        let is_send = admitted_via.is_some() && canonical.get("send").is_some();
        let identity = if is_send {
            send_admission::identity(&scope, &canonical["admissionKey"])
        } else {
            admission_identity(&ctx.request_id, &canonical)
        };
        let digest = if is_send { send_admission::digest(&canonical) } else { sha256_text(&canonical_json(&canonical)) };
        let historical = is_send.then(|| admission_identity(&ctx.request_id, &canonical));
        let replay = self.find_admission(&identity, &digest, historical.as_deref(), &scope)?;
        super::turn_start_trace::step("replay_checked");
        if let Some(existing) = replay {
            drop(start_admission);
            // A replay starts nothing new: its clock is not a start.
            super::turn_start_trace::close();
            let events = self.store.read_run(&existing.run_id)?;
            let mut payload = events[0]["payload"].clone();
            if is_send {
                let projected = self.project_send(
                    ctx, &scope, &existing.run_id, &payload, send_admission::PromptProjection::Repair,
                );
                if payload.get("studioSendV1").is_none() {
                    projected?;
                }
                return Ok(existing);
            }
            if let Some(prompt) = accepted_prompt(action) {
                payload["goal"] = json!(prompt);
            }
            self.persist_prompt(ctx, &scope, &existing.run_id, &payload)?;
            return Ok(existing);
        }
        // start_claim already holds the queue ledger. Never wait here for
        // Stop's write to that ledger. An existing receipt above is a replay.
        if !canonical["workspace"]["queueClaim"].is_null() && transition.pause_pending() {
            return Err(fail("queue_paused"));
        }
        if busy == Busy::OwnerRoute {
            // S5.8: the turn being prepared counts as running. Every owned run
            // of this conversation is checked under its transition gate and the
            // host's admission gate, so none can begin between check and reserve.
            let owned = self.owned.lock().map_err(|_| fail("run_owner_poisoned"))?
                .iter().filter(|(_, run)| run.scope == scope)
                .map(|(id, run)| (id.clone(), run.executing))
                .collect::<Vec<_>>();
            // n10-NATIV T6: the refusal names the run holding the conversation, so the owner's
            // composer can hand a Steer message to THAT run instead of the next turn.
            for (id, executing) in owned {
                if executing {
                    return Err(busy_with(&id));
                }
                let state = self.state_unchecked(&id)?;
                state.assert_policy_known()?;
                let busy_preparing = self.owned.lock().map_err(|_| fail("run_owner_poisoned"))?
                    .get(&id).is_some_and(|run| preparing(run, state.logic_view()));
                if busy_preparing {
                    return Err(busy_with(&id));
                }
            }
        }
        if busy == Busy::RefuseExecuting {
            // The retained CLI of this conversation is busy with a turn (a
            // coordinator announcement, say): a second run would only reach
            // `prepare_actor` and end "Blocked" with the owner's words in it.
            // Refused here, before any run, reservation or prompt exists.
            let executing = self.owned.lock().map_err(|_| fail("run_owner_poisoned"))?
                .iter().find(|(_, run)| run.scope == scope && run.executing).map(|(id, _)| id.clone());
            if let Some(id) = executing {
                return Err(busy_with(&id));
            }
        }
        if let Busy::RestartResume(source) = busy {
            self.assert_restart_resume_source_current(&scope, source)?;
        }
        if require_idle {
            // The conversation transition and native admission gates are held. A
            // concurrent owner cannot appear between this check and reserve.
            // Historical interrupted runs are handled by recovery, not turned
            // into a new global prohibition on background coordinator work.
            let owners = self.owned.lock().map_err(|_| fail("run_owner_poisoned"))?
                .iter().filter(|(_, run)| run.scope == scope).map(|(id, _)| id.clone()).collect::<Vec<_>>();
            for id in owners {
                let state = self.state_unchecked(&id)?;
                state.assert_policy_known()?;
                if !ended(state.logic_view()) {
                    return Err(busy_with(&id));
                }
            }
        }
        self.services
            .queue
            .assert_admissible(ctx, &scope, &canonical)?;
        super::turn_start_trace::step("busy_and_queue_checked");
        let run_id = match action["serverRunId"].as_str() {
            Some(id)
                if !id.is_empty()
                    && id.len() <= 160
                    && id
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-') =>
            {
                id.into()
            }
            Some(_) => return Err(fail("run_id_invalid")),
            None => self.store.allocate_id("run")?,
        };
        let request = AdmissionRequest {
            scope: scope.clone(),
            run_id: run_id.clone(),
            requested_run_id: action["serverRunId"].as_str().map(str::to_owned),
            admission_request_id: identity.clone(),
            request_sha256: digest.clone(),
            by_owner: admitted_via == Some(OWNER_ROUTE_MARK),
        };
        let reservation = if is_send {
            send_admission::reserve(self, ctx, &request)?
        } else {
            self.services.host.reserve(ctx, &request)?
        };
        reservation.assert_current()?;
        super::turn_start_trace::step("reserved");
        let binding = reservation.binding();
        validate_native_binding(&binding, &request)?;
        if request
            .requested_run_id
            .as_ref()
            .is_some_and(|id| binding["runId"] != *id)
            || binding["admissionRequestId"] != identity
            || binding["requestSha256"] != digest
            || binding["workspaceId"] != scope.workspace_id
            || binding["conversationId"] != scope.conversation_id
        {
            return Err(fail("native_run_binding_mismatch"));
        }
        let run_id = binding["runId"]
            .as_str()
            .filter(|id| {
                !id.is_empty()
                    && id.len() <= 160
                    && id
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b == 95 || b == 45)
            })
            .ok_or_else(|| fail("native_run_binding_mismatch"))?
            .to_owned();
        let mut correlation = None;
        for key in ["parentRunId", "retryOfRunId"] {
            if let Some(id) = action[key].as_str() {
                if let Some(first) = self.store.read_run(id)?.first() {
                    if first["kind"] == "run.started" {
                        correlation = first["payload"]["correlationId"]
                            .as_str()
                            .map(str::to_owned);
                        break;
                    }
                }
            }
        }
        let correlation = match correlation {
            Some(c) => c,
            None => self.store.allocate_id("correlation")?,
        };
        let policy = reservation.initial_policy()?;
        let mut payload = json!({"runtimeContractVersion":1,"admissionRequestId":identity,"admissionRequestHash":digest,"nativeRunBinding":binding,"correlationId":correlation,"parentRunId":action.get("parentRunId").unwrap_or(&Value::Null),"actor":canonical["actor"],"workspace":canonical["workspace"],"goal":action.get("goal").unwrap_or(&Value::Null),"permissionMode":policy["permissionMode"],"permissionSnapshot":policy["permissionSnapshot"],"fullAccessAuthority":policy["fullAccessAuthority"],"retryOfRunId":action.get("retryOfRunId").unwrap_or(&Value::Null)});
        if let Some(engine) = action.get("engine") {
            payload["engine"] = engine.clone();
        }
        if let Some(mark) = admitted_via {
            payload["admittedVia"] = json!(mark);
        }
        if let Some(incident_id) = incident_id {
            payload["incidentId"] = json!(incident_id);
        }
        if is_send {
            payload["sendAdmissionKey"] = canonical["admissionKey"].clone();
            if canonical["send"]["voiceTurn"] == false {
                payload["studioTextSend"] = json!(true);
            }
            payload["studioSendV1"] = json!({
                "prompt": canonical["acceptedPrompt"],
                "input": canonical["send"]["toolInput"],
            });
        }
        let committed = self.commit(&run_id, "run.started", &payload, &ctx.now)?;
        super::turn_start_trace::step("run_started_written");
        super::turn_start_trace::bind(&run_id);
        self.owned
            .lock()
            .map_err(|_| fail("run_owner_poisoned"))?
            .insert(
                run_id.clone(),
                OwnedRun {
                    scope: scope.clone(),
                    reservation,
                    actor: None,
                    physical: None,
                    retained_tasks: Vec::new(),
                    conversation_erased: false,
                    retained_stop: None,
                    retained_settlement: RetainedSettlement::Pending,
                    executing: false,
                    foreground: None,
                    publication_error: None,
                    transcript_projection_error: None,
                    choice: None,
                    model: None,
                    accepted_prompt: accepted_prompt(action).map(str::to_owned),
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
        drop(start_admission);
        let mut prompt_payload = payload.clone();
        if let Some(prompt) = accepted_prompt(action) {
            prompt_payload["goal"] = json!(prompt);
        }
        if persist {
            if is_send {
                if self.project_send(
                    ctx, &scope, &run_id, &committed["payload"], send_admission::PromptProjection::NewlyCommitted,
                ).is_ok() {
                    super::turn_start_trace::run_step(&run_id, "prompt_saved");
                }
            } else {
                self.persist_prompt(ctx, &scope, &run_id, &prompt_payload).map_err(|error| {
                    if busy == Busy::OwnerRoute { send_admission::projection_error(&run_id) } else { error }
                })?;
                super::turn_start_trace::run_step(&run_id, "prompt_saved");
            }
        }
        Ok(Admission {
            state: self.state_unchecked(&run_id)?,
            run_id,
            replayed: false,
        })
    }
    pub(super) fn check_scope(&self, ctx: &AgentContext, scope: &RunScope) -> AgentResult<()> {
        if scope.tenant_id != ctx.projects.tenant_id
            || scope.actor_id != ctx.projects.owner_id
            || scope.conversation_id.is_empty()
            || !scope.workspace_root.is_absolute()
        {
            return Err(fail("codevalanche_agent_run_caller_required"));
        }
        Ok(())
    }
    fn find_admission(&self, identity: &str, digest: &str, historical: Option<&str>, scope: &RunScope) -> AgentResult<Option<Admission>> {
        let mut historical_run = None;
        // Each run's first event, read once (owner, 9 Nov 2026: this read
        // every run's history on every start).
        for (id, start) in self.store.admission_starts(identity, historical)? {
            let start = start.try_value()?;
            let payload = &start["payload"];
            let binding = &payload["nativeRunBinding"];
            if historical.is_some() && payload["admissionRequestId"].as_str() == historical
                && payload.get("sendAdmissionKey").is_none() && payload["actor"]["id"] == scope.actor_id
                && (binding["tenantId"].is_null() || binding["tenantId"] == scope.tenant_id)
                && (binding["userId"].is_null() || binding["userId"] == scope.actor_id) {
                historical_run = Some(id);
                continue;
            }
            if payload["admissionRequestId"] == identity {
                if start["payload"]["admissionRequestHash"] != digest {
                    return Err(fail("start_request_conflict"));
                }
                let Some(state) = self
                    .store
                    .list_runs_matching_header(|state| state["runId"] == id.as_str())?
                    .0
                    .into_iter()
                    .next()
                else {
                    continue;
                };
                return Ok(Some(Admission {
                    run_id: id,
                    replayed: true,
                    state,
                }));
            }
        }
        if let Some(run) = historical_run {
            // The legacy key identifies its run, but carries no F6 command digest.
            // Its existing receipt can be adopted without scheduling it again.
            let mut error = fail("start_request_conflict");
            error.details = Some(json!({"historicalRunId":run}));
            return Err(error);
        }
        Ok(None)
    }
    pub(super) fn persist_prompt(
        &self,
        ctx: &AgentContext,
        scope: &RunScope,
        id: &str,
        start: &Value,
    ) -> AgentResult<()> {
        if let Some(write) = self.prompt_write(scope, id, start)? {
            self.services.conversations.persist(ctx, &write)?;
        }
        Ok(())
    }
    pub(super) fn prompt_write(&self, scope: &RunScope, id: &str, start: &Value) -> AgentResult<Option<TranscriptWrite>> {
        if let Some(prompt) = start["goal"].as_str().filter(|s| !s.trim().is_empty()) {
            let state = self.state_unchecked(id)?;
            let started = state.logic_view()["startedAt"].as_str();
            let submitted = start["sendInput"]["submittedAt"].as_str()
                .or_else(|| state.logic_view()["workspace"]["queueRequest"]["submittedAt"].as_str())
                .filter(|s| !s.is_empty());
            // P14: a message typed while the previous turn worked (queued) is
            // admitted only after that turn ended. Its row never sorts before
            // the previous reply: it is dated no earlier than its own start.
            let created = match (submitted, started) {
                (Some(submitted), Some(started)) => match (
                    crate::journal_compaction::parse_iso(submitted),
                    crate::journal_compaction::parse_iso(started),
                ) {
                    (Some(at), Some(start_ms)) if at < start_ms => started,
                    _ => submitted,
                },
                (submitted, started) => submitted.or(started)
                    .ok_or_else(|| fail("run_started_timestamp_missing"))?,
            };
            // A turn Claude Code started by itself opens with its notice, not the person's words.
            let harness = super::harness_turns::is_harness_turn_state(state.logic_view());
            // R4 (1.1.69.8): the app's own turn after a restart opens with the
            // app's words, labelled as the app's, never as the person's.
            let resume = !harness && super::harness_turns::is_restart_resume_state(state.logic_view());
            let title = if harness { "Harness turn" } else if resume { "Restart resume" } else { "Prompt" };
            let mut metadata = json!({"title":title,"modelId":start["engine"]["selectedModelId"]});
            if start.get("studioSendV1").is_some() {
                metadata["committedSendPrompt"] = json!(true);
                metadata["sendAdmissionKey"] = start["sendAdmissionKey"].clone();
            }
            // The queue row this message was: the conversation gets it before the
            // queue stops listing the row, so the row's id, not the words or the
            // time (re-dated above), says that the two are one message.
            if let Some(row) = start["workspace"]["queueClaim"]["rowId"].as_str().filter(|_| !harness && !resume) {
                metadata["queueRowId"] = json!(row);
            }
            if resume {
                metadata["promptOrigin"] = json!("harness_turn");
            }
            if harness {
                metadata["promptOrigin"] = json!("harness_turn");
                if super::harness_turns::is_harness_turn_fallback_state(state.logic_view()) {
                    metadata["promptBodyKind"] = json!("harness_turn_fallback");
                }
            }
            // Ordinary composer sends bind files on the first tool request,
            // after run admission. Re-flushing before provider launch (and on
            // admission replay) must carry that durable identity into FN4.
            let attachment_input = start.get("studioSendV1").and_then(|_| start.get("sendInput")).or_else(|| state.logic_view()["toolCalls"]
                .as_array()
                .into_iter()
                .flatten()
                .find(|tool| tool["capabilityId"] == "external_agent.run")
                .map(|tool| &tool["input"]))
                .or_else(|| start.get("sendInput"))
                .unwrap_or(&start["workspace"]["queueRequest"]);
            let identity = super::accepted_material::normalize_identity(attachment_input)?;
            if !identity.ids.is_empty() {
                metadata["attachmentRequest"] =
                    json!({"attachmentIds":identity.ids,"batchId":identity.batch_id});
            }
            return Ok(Some(TranscriptWrite{scope:scope.clone(),run_id:id.into(),message_id:format!("desktop-run-user:{id}"),role:"user".into(),text:prompt.into(),created_at:created.into(),metadata}));
        }
        Ok(None)
    }
    pub(super) fn state_unchecked(&self, id: &str) -> AgentResult<WireProjection> {
        self.read_state_snapshot(id).map(|(state, _)| state)
    }
    pub(super) fn read_state_snapshot(&self, id: &str) -> AgentResult<(WireProjection, Option<u64>)> {
        self.store.read_run_projection(id)?.ok_or_else(|| fail(super::RUN_NOT_FOUND))
    }
    pub fn state(&self, ctx: &AgentContext, id: &str) -> AgentResult<WireProjection> {
        self.state_with_sequence(ctx, id).map(|(state, _)| state)
    }
    /// The authorized projection and the sequence of the last event it includes.
    pub(crate) fn state_with_sequence(&self, ctx: &AgentContext, id: &str) -> AgentResult<(WireProjection, Option<u64>)> {
        let (state, sequence) = self.read_state_snapshot(id)?;
        self.authorize_state(ctx, state.logic_view())?;
        Ok((state, sequence))
    }
    /// Bounded route authorization. Missing starts are left to the route's own
    /// not-found contract; display-only legacy strings never enter authority.
    pub fn authorize_run(&self,ctx:&AgentContext,id:&str)->AgentResult<()> {
        let Some(window)=self.store.read_window_for_wire(id,0,1)? else{return Ok(())};
        self.authorize_run_start(ctx,id,window.events.first())
    }
    /// `authorize_run` given the run's first event, already read (the run
    /// history reads every run's events once instead of one walk per run).
    pub fn authorize_run_start(&self,ctx:&AgentContext,id:&str,first:Option<&crate::kernel::WireEvent>)->AgentResult<()> {
        let Some(first)=first else{return Ok(())};
        if first.value["kind"]!="run.started"{return Ok(())}
        let workspace=&first.value["payload"]["workspace"];
        if crate::projection_legacy_strings::contains_shadows(workspace,&first.shadows){return Err(fail("codevalanche_agent_run_workspace_not_authorized"));}
        self.authorize_state(ctx,&json!({"runId":id,"workspace":workspace}))?;Ok(())
    }
    /// `authorize_run_start` for every run of one listing (Maintainer, 14 Nov
    /// 2026: the run list took 6–16 s, then ~0.6 s over 200 conversations,
    /// because each conversation opened its project again). Each project of
    /// the listing is opened for this request once, through the owner's
    /// `read_scopes` for all its conversations, and its archive record is
    /// read once; each run is then checked against them exactly as
    /// `authorize_state` checks one run (caller, root, its conversation and
    /// its own id in the archive). The reads live on this call's stack only
    /// (V1.1): an archive or a withdrawn project is seen by the next request
    /// (V1.2). One answer per run, in order.
    pub fn authorize_run_starts(
        &self,
        ctx: &AgentContext,
        runs: &[(&str, &crate::kernel::WireEvent)],
    ) -> Vec<AgentResult<()>> {
        let refused = || crate::AgentError::new(403, "codevalanche_agent_run_workspace_not_authorized", "Run workspace could not be authorized.");
        // The projects and, for each, its distinct conversations, in the
        // order the listing meets them.
        let mut projects: Vec<(String, Vec<Option<String>>)> = vec![];
        for (_, first) in runs {
            if first.value["kind"] != "run.started" {
                continue;
            }
            let workspace = &first.value["payload"]["workspace"];
            let (id, conversation) = (text(&workspace["id"]), workspace["conversationId"].as_str().map(str::to_owned));
            match projects.iter_mut().find(|(known, _)| known == id) {
                Some((_, conversations)) if !conversations.contains(&conversation) => conversations.push(conversation),
                Some(_) => {}
                None => projects.push((id.to_owned(), vec![conversation])),
            }
        }
        // One read of each project for this request.
        type Read = (HashMap<Option<String>, AgentResult<Value>>, Option<Vec<ArchiveDeletion>>);
        let mut read: HashMap<String, Read> = HashMap::new();
        for (id, conversations) in &projects {
            let asked: Vec<Option<&str>> = conversations.iter().map(Option::as_deref).collect();
            let scopes = self.services.conversations.read_scopes(ctx, id, &asked);
            let mut roots = HashMap::new();
            let mut archived = None;
            for (conversation, scope) in conversations.iter().zip(scopes) {
                let checked = scope.and_then(|scope| self.check_scope(ctx, &scope).map(|()| scope));
                if let Ok(scope) = &checked {
                    if archived.is_none() {
                        // The archive record is the project's; any scope of it reads the same one.
                        archived = Some(self.services.conversations.archive_deletions(ctx, scope).ok());
                    }
                }
                roots.insert(conversation.clone(), checked.map(|scope| scope.workspace()["rootRef"].clone()));
            }
            read.insert(id.clone(), (roots, archived.flatten()));
        }
        runs.iter()
            .map(|(run, first)| {
                if first.value["kind"] != "run.started" {
                    return Ok(());
                }
                let workspace = &first.value["payload"]["workspace"];
                if crate::projection_legacy_strings::contains_shadows(workspace, &first.shadows) {
                    return Err(fail("codevalanche_agent_run_workspace_not_authorized"));
                }
                let conversation = workspace["conversationId"].as_str();
                let (roots, archived) = &read[text(&workspace["id"])];
                let root_ref = roots[&conversation.map(str::to_owned)].as_ref().map_err(Clone::clone)?;
                if workspace["rootRef"] != *root_ref {
                    return Err(fail("codevalanche_agent_run_caller_required"));
                }
                let archived = archived.as_ref().ok_or_else(refused)?;
                if archived.iter().any(|record| conversation == Some(record.conversation_id.as_str()) || record.run_ids.iter().any(|stored| stored == run)) {
                    return Err(refused());
                }
                Ok(())
            })
            .collect()
    }
    pub(super) fn authorize_state(
        &self,
        ctx: &AgentContext,
        state: &Value,
    ) -> AgentResult<RunScope> {
        let w = &state["workspace"];
        let scope = self.services.conversations.read_scope(
            ctx,
            text(&w["id"]),
            w["conversationId"].as_str(),
            None,
        )?;
        self.check_scope(ctx, &scope)?;
        if w["rootRef"] != scope.workspace()["rootRef"]
        {
            return Err(fail("codevalanche_agent_run_caller_required"));
        }
        let archived=self.services.conversations.archive_deletions(ctx,&scope).map_err(|_|crate::AgentError::new(403,"codevalanche_agent_run_workspace_not_authorized","Run workspace could not be authorized."))?;
        if archived.iter().any(|record|w["conversationId"].as_str()==Some(record.conversation_id.as_str())||state["runId"].as_str().is_some_and(|id|record.run_ids.iter().any(|stored|stored==id))){return Err(crate::AgentError::new(403,"codevalanche_agent_run_workspace_not_authorized","Run workspace could not be authorized."));}
        Ok(scope)
    }
    pub(super) fn mutable_state(&self, ctx: &AgentContext, id: &str) -> AgentResult<Value> {
        let state = self.state(ctx, id)?;
        state.assert_policy_known()?;
        if ended(state.logic_view()) {
            return Err(fail(super::RUN_TERMINAL));
        }
        Ok(state.logic_view().clone())
    }
    pub fn occupied(&self, scope: &RunScope) -> AgentResult<bool> {
        // 28 Nov 2026: asked at every start, and each time every run's whole projection was
        // copied to look at three fields. The runs are read as the store lends them. The answer
        // is the one the loop over copies gave: the first refusal (an unknown policy, a degraded
        // state) stops the reading; a run of this conversation still open before it is asked
        // about after, outside the store (`interrupted_left_for_queue` reads the journal), in
        // the same order.
        let mut refusal: Option<crate::AgentError> = None;
        let mut open_here: Vec<Value> = Vec::new();
        self.store.for_each_listed_policy(|run| {
            if refusal.is_some() {
                return;
            }
            if let Err(error) = run.assert_policy_known() {
                refusal = Some(error);
                return;
            }
            let s = run.logic_view();
            if s["degradedEvents"]
                .as_array()
                .is_some_and(|events| !events.is_empty())
            {
                refusal = Some(fail("run_state_degraded"));
                return;
            }
            if super::workspace::same_scope(s, scope) && !ended(s) {
                open_here.push(s.clone());
            }
        })?;
        // SOL-24n 0017: a run that only waits for the person's recovery choice
        // leaves the queue to go on (see `interrupted_left_for_queue`).
        // Check after reading the journal: run.cancelled may have just
        // replaced the last open run while Stop is still pausing this queue.
        if self.transition_for_scope(scope)?.pause_pending()
            || open_here.iter().any(|s| !self.interrupted_left_for_queue(s))
        {
            return Ok(true);
        }
        match refusal {
            Some(error) => Err(error),
            None => Ok(false),
        }
    }
    pub fn receipt(&self, ctx: &AgentContext, action: &Value) -> AgentResult<Option<String>> {
        let scope = self.services.conversations.read_scope(
            ctx,
            text(&action["workspace"]["id"]),
            action["workspace"]["conversationId"].as_str(),
            action["admissionKey"].as_str(),
        )?;
        self.check_scope(ctx, &scope)?;
        let mut normalized = action.clone();
        normalized["workspace"] = scope.workspace();
        let identity = admission_identity("", &normalized);
        // 28 Nov 2026: this conversation's runs are chosen from their states as the store lends
        // them; no projection is copied.
        let root_ref = scope.workspace()["rootRef"].clone();
        let listed = self.store.listed_header_ids(|s| {
            !(s["actor"]["id"] != scope.actor_id || s["workspace"]["id"]!=scope.workspace_id || s["workspace"]["rootRef"]!=root_ref || s["workspace"]["conversationId"]!=scope.conversation_id)
        })?;
        for id in listed {
            if let Some(window) = self.store.read_window_for_wire(&id,0,1)? {
                if window.events.first().is_some_and(|first|first.value["payload"]["admissionRequestId"] == identity) {
                    return Ok(Some(id));
                }
            }
        }
        Ok(None)
    }
}
fn accepted_prompt(action: &Value) -> Option<&str> {
    action["workspace"]["queueRequest"]["displayPrompt"]
        .as_str()
        .filter(|s| !s.is_empty())
        .or_else(|| action["acceptedPrompt"].as_str().filter(|s| !s.is_empty()))
        .or_else(|| action["goal"].as_str())
}

fn validate_native_binding(binding: &Value, request: &AdmissionRequest) -> AgentResult<()> {
    let keys = [
        "generation",
        "operationId",
        "journalLogId",
        "runId",
        "tenantId",
        "userId",
        "workspaceId",
        "conversationId",
        "origin",
        "admissionRequestId",
        "requestSha256",
    ];
    let valid_id = |v: &Value| {
        v.as_str().is_some_and(|s| {
            !s.is_empty()
                && s.encode_utf16().count() <= 256
                && s.trim() == s
                && !s.chars().any(|c| c < ' ' || c == '\u{7f}')
        })
    };
    if binding
        .as_object()
        .is_none_or(|m| m.len() != keys.len() || keys.iter().any(|k| !m.contains_key(*k)))
        || keys
            .iter()
            .filter(|k| !matches!(**k, "generation" | "requestSha256"))
            .any(|k| !valid_id(&binding[*k]))
        || !regex::Regex::new(r"(?i)^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
            .unwrap()
            .is_match(text(&binding["generation"]))
        || binding["tenantId"] != request.scope.tenant_id
        || binding["userId"] != request.scope.actor_id
        || !matches!(
            text(&binding["origin"]),
            "studio"
                | "mobile"
                | "automation"
                | "queue"
                | "quota_resume"
                | "approval"
                | "question"
                | "peer"
                | "terminal"
                | "projection_repair"
        )
        || binding["requestSha256"] != request.request_sha256
    {
        return Err(fail("native_run_binding_mismatch"));
    }
    Ok(())
}
