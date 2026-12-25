//! FN3 constructs native protocol requests. External owners supply only scoped
//! files, canonical conversation records and qualified transport capabilities.
use super::plan_stores::handoff_delivery::{DELIVERY_FORMAT_V1, DELIVERY_FORMAT_V2};
#[path = "native_plans_claude_instructions.rs"]
mod claude_instructions;
#[path = "native_plans_gemini.rs"]
mod gemini_plan;
#[path = "native_plans_materials.rs"]
mod materials;
#[path = "native_plans_handoff.rs"]
mod handoff;
#[path = "native_plans_speed.rs"]
mod speed;
#[path = "native_plans_voice.rs"]
mod voice;
#[path = "native_plans_paths.rs"]
pub mod paths;
pub(crate) use claude_instructions::apply_workspace_agents_md_to_claude;
#[cfg(test)]
use claude_instructions::{agents_literal_path, MAX_WORKSPACE_AGENTS_MD_BYTES};
pub use materials::{is_settled_material_refusal, HistoricalMaterials, HistoricalRefusal};
pub use handoff::FreshMaterials;
use materials::settle_materials;
use speed::native_speed_declared;
use voice::{append_voice_format, codex_voice_format, voice_message, CLAUDE_VOICE_FORMAT};
use super::owners::{ActorPlanOwner, NativeActorPlan, NativeToolRequest, RunScope};
use crate::{
    actors::{
        self,
        claude::ClaudeRun,
        codex::{CodexRun, ThreadAction},
    },
    ports::{ModelChoice, ModelReservation},
    AgentContext, AgentError, AgentResult,
};
#[path = "native_plans_content.rs"]
mod content;
pub use content::{claude_content, codex_input};
pub use gemini_plan::{gemini_path, sweep_gemini_attachments, GeminiAttachmentsFolder, GeminiFacts, GEMINI_ATTACHMENTS};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    path::PathBuf,
    sync::{Arc, Mutex},
};
fn fail(code: &str) -> AgentError {
    AgentError::new(409, code, code)
}
fn text(v: &Value) -> &str {
    v.as_str().unwrap_or("")
}
#[path = "native_plans_model.rs"]
mod model_policy;
use model_policy::launch_model;
fn path_text(path: &std::path::Path) -> AgentResult<&str> {
    path.to_str()
        .ok_or_else(|| fail("native_path_unrepresentable"))
}
/// Materialized and byte-verified by the native attachment owner for this run.
/// Neither the attachment's absolute path nor its bytes come from request JSON.
#[derive(Clone)]
pub struct NativeAttachment {
    pub kind: String,
    pub file_name: String,
    pub absolute_path: PathBuf,
    pub workspace_relative_path: String,
    pub mime_type: String,
    pub bytes: Option<Vec<u8>>,
}
pub enum Continuity {
    Fresh,
    CodexResume {
        thread_id: String,
    },
    CodexFork {
        thread_id: String,
        last_turn_id: String,
    },
    ClaudeStart {
        session_id: String,
    },
    ClaudeResume {
        session_id: String,
    },
    ClaudeFork {
        session_id: String,
        source_session_id: String,
        resume_at_entry_id: String,
    },
    AcpResume {
        session_id: String,
    },
    GeminiResume {
        session_id: String,
    },
}
/// Exact FN4/provider metadata binding. A mismatched account/model is never resumed.
pub struct ConversationFacts {
    pub choice: ModelChoice,
    pub credential_generation: String,
    pub continuity: Continuity,
    pub history: Value,
    /// #183: what a fork's first turn announces (None: not a fork, or the
    /// conversation already holds its own session).
    pub fork: Option<super::fork_announcement::ForkAnnouncement>,
}
pub struct CodexFacts {
    pub api_key_environment: Option<String>,
    pub runtime_version: Option<String>,
    pub wire_model: String,
    pub model_provider: Option<String>,
    pub thread_config: Value,
    pub dynamic_tools: Vec<Value>,
    /// The plugin launch's app-server arguments (`-c plugins.<key>.enabled=false`).
    pub app_server_args: Vec<String>,
    /// The plugin launch's per-run files and server names (`plugin_launch`).
    pub plugin: Option<super::plugin_launch::PluginRun>,
}
pub struct ClaudeFacts {
    pub wire_model: String,
    pub accepts_effort: bool,
    pub replay_user_messages: bool,
    pub repository_settings_trusted: bool,
    pub extra_args: Vec<String>,
    pub pre_allowed_tools: Vec<String>,
    pub restricted_voice_instructions: Option<String>,
    pub collector_facts: Value,
    /// The plugin launch's per-run files and server names (`plugin_launch`);
    /// its arguments are already in `extra_args`.
    pub plugin: Option<super::plugin_launch::PluginRun>,
}
/// These switches are advertised by the exact qualified human CLI; FN3 does
/// not infer ACP support or guess --acp from a provider/model label.
pub struct AcpFacts {
    pub args: Vec<String>,
    pub model_arg: Option<String>,
    pub effort_arg: Option<String>,
    pub permission_arg: Option<String>,
    pub wire_model: String,
    pub can_load_session: bool,
}
/// L5d: a run over an ACP connection (`acp-connections.json`).
pub struct AcpConnectionFacts {
    pub admitted: crate::acp_connections::admission::Admitted,
    /// `clientInfo.version`.
    pub client_version: String,
    /// f97: the person's own MCP servers (`AcpConnectionRun::plugin_servers`).
    pub plugin_servers: Value,
}
/// L5g: a run over the person's own ZCode.
pub struct ZCodeFacts {
    pub admitted: crate::zcode::admission::Admitted,
    /// ZCode's own context window for the model (what its session names), which
    /// the handoff budgets against.
    pub window_tokens: u64,
}
/// L5g: a run over the person's own Pi.
pub struct PiFacts {
    pub admitted: crate::pi::admission::Admitted,
}
/// L5i: a run over the person's own Muse.
pub struct MuseFacts {
    pub admitted: crate::muse::admission::Admitted,
}
/// L5i: a run over the person's own OpenCode.
pub struct OpenCodeFacts {
    pub admitted: crate::opencode::admission::Admitted,
}
pub enum TransportFacts {
    Codex(CodexFacts),
    Claude(ClaudeFacts),
    Acp(AcpFacts),
    AcpConnection(Box<AcpConnectionFacts>),
    ZCode(Box<ZCodeFacts>),
    Pi(Box<PiFacts>),
    Muse(Box<MuseFacts>),
    OpenCode(Box<OpenCodeFacts>),
    Deepseek(codevalanche_deepseek_launcher::LaunchInput),
    Gemini(GeminiFacts),
}
pub struct McpPrimitives {
    pub options: codevalanche_claude_permission_bridge::host::RunOptions,
    pub callback: codevalanche_claude_permission_bridge::host::ToolHandler,
}
/// `executeStreaming(request, emit, canAsk)` against `execute(request)`: a run started
/// with `policyContext.canAskUser: false` has no one to answer a card (the default is a person).
pub fn can_ask_user(request: &NativeToolRequest) -> bool {
    request.policy_context["canAskUser"] != false
}
pub trait NativePlanSources: Send + Sync {
    /// Opt in only for a qualified command whose exact-path exclude preserves other rules.
    fn claude_exact_agents_exclusion(&self, _model: &dyn ModelReservation, _root: &std::path::Path) -> bool {
        false
    }
    fn persist_result(
        &self,
        ctx: &AgentContext,
        scope: &RunScope,
        request: &NativeToolRequest,
        model: &dyn ModelReservation,
        result: &actors::ActorResult,
        delivery: Option<&Value>,
    ) -> AgentResult<()>;
    fn known_secrets(
        &self,
        ctx: &AgentContext,
        model: &dyn ModelReservation,
    ) -> AgentResult<Vec<String>>;
    /// The earlier runs' accepted materials a handoff selected, re-read and
    /// re-authorized for `run_id` on `model`.
    fn historical_attachments(
        &self,
        ctx: &AgentContext,
        scope: &RunScope,
        model: &dyn ModelReservation,
        run_id: &str,
        selected: &[Value],
    ) -> AgentResult<HistoricalMaterials>;
    fn transport(
        &self,
        ctx: &AgentContext,
        scope: &RunScope,
        model: &dyn ModelReservation,
    ) -> AgentResult<TransportFacts>;
    /// Codex's validated native permission is available before sandbox probes
    /// or generated-home setup. Other sources keep their existing transport.
    fn transport_with_permission(
        &self,
        ctx: &AgentContext,
        scope: &RunScope,
        model: &dyn ModelReservation,
        _permission: Option<&str>,
    ) -> AgentResult<TransportFacts> {
        self.transport(ctx, scope, model)
    }
    fn conversation(
        &self,
        ctx: &AgentContext,
        scope: &RunScope,
        model: &dyn ModelReservation,
    ) -> AgentResult<ConversationFacts>;
    /// This run's facts: its rows never count against coverage (`currentRunId`).
    fn conversation_for_run(&self, ctx: &AgentContext, scope: &RunScope, model: &dyn ModelReservation, _run_id: &str) -> AgentResult<ConversationFacts> { self.conversation(ctx, scope, model) }
    /// Bind ownership only after the actual native start/resume decision.
    fn begin_session(&self, _ctx: &AgentContext, _scope: &RunScope, _run: &str, _facts: &ConversationFacts) {}
    fn additional_directories(
        &self,
        ctx: &AgentContext,
        scope: &RunScope,
        request: &NativeToolRequest,
    ) -> AgentResult<Vec<PathBuf>>;
    fn attachments(
        &self,
        ctx: &AgentContext,
        scope: &RunScope,
        ids: &[String],
    ) -> AgentResult<Vec<NativeAttachment>>;
    fn image_store(
        &self,
        ctx: &AgentContext,
        scope: &RunScope,
        run_id: &str,
    ) -> AgentResult<actors::codex::ImageStoreFactory>;
    fn mcp(
        &self,
        ctx: &AgentContext,
        scope: &RunScope,
        model: &dyn ModelReservation,
        request: &NativeToolRequest,
    ) -> AgentResult<Option<McpPrimitives>>;
    /// The Gemini CLI's overlay MCP server: only the families its provider
    /// is handed (the shell narrows it); by default the run's own bridge.
    fn gemini_mcp(
        &self,
        ctx: &AgentContext,
        scope: &RunScope,
        model: &dyn ModelReservation,
        request: &NativeToolRequest,
    ) -> AgentResult<Option<McpPrimitives>> {
        self.mcp(ctx, scope, model, request)
    }
    fn parked(
        &self,
        ctx: &AgentContext,
        scope: &RunScope,
        request: &NativeToolRequest,
    ) -> AgentResult<Option<actors::parked::ParkedContext>>;
    /// The chat attachment store the pasted-text preparer reads; `None`
    /// leaves every paste a file, as before #140.
    fn pasted_text_reader<'a>(&'a self, _ctx: &'a AgentContext, _scope: &'a RunScope) -> Option<Box<dyn super::native_preparers::PastedTextReader + 'a>> {
        None
    }
    /// The side chat note's reader (`readSideChat`); `Err` leaves the turn as
    /// the person wrote it.
    fn read_side_chat(&self, _ctx: &AgentContext, _workspace_id: &str, _conversation_id: &str) -> Result<super::native_preparers::SideChatRead, ()> {
        Err(())
    }
    /// The shell's last word on a turn's input (Missions: the coordinator's
    /// playbook before the owner's words in the model prompt; the display
    /// prompt is never changed). `None` leaves the input as it is.
    fn prepare_turn(&self, _ctx: &AgentContext, _scope: &RunScope, _request: &NativeToolRequest) -> Option<Value> {
        None
    }
    /// What `prepare_turn` took for a run whose turn no actor read, given back.
    fn give_back_turn(&self, _ctx: &AgentContext, _scope: &RunScope, _run_id: &str) {}
}
pub struct NativePlans {
    pub helper: PathBuf,
    pub client_version: String,
    pub sources: Arc<dyn NativePlanSources>,
    prepared: Mutex<BTreeMap<String, Value>>,
    /// A resumed Codex run's fresh-variant receipt, once its files were resolved.
    fresh_settled: Mutex<BTreeMap<String, handoff::Settled>>,
    forks: Mutex<BTreeMap<String, super::fork_announcement::ForkAnnouncement>>,
    deliveries: Mutex<BTreeMap<String, Value>>, // a completed run's handoff receipt, until its run records it
}
impl NativePlans {
    pub fn new(
        helper: PathBuf,
        client_version: String,
        sources: Arc<dyn NativePlanSources>,
    ) -> Self {
        Self {
            helper,
            client_version,
            sources,
            prepared: Mutex::new(BTreeMap::new()),
            fresh_settled: Mutex::new(BTreeMap::new()),
            forks: Mutex::new(BTreeMap::new()), deliveries: Mutex::new(BTreeMap::new()),
        }
    }
}
pub(super) fn permission<'a>(
    input: &'a Value,
    contract: &str,
    key: &str,
) -> AgentResult<Option<&'a str>> {
    let v = &input["nativePermission"];
    if v.is_null() {
        return Ok(None);
    }
    if v["contractId"] != contract {
        return Err(fail("native_permission_contract_mismatch"));
    }
    let value = v["value"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| fail("native_permission_invalid"))?;
    if value == "codevalanche:harness-default" {
        return Ok(None);
    }
    if v["native"][key] != value {
        return Err(fail("native_permission_value_mismatch"));
    }
    Ok(Some(value))
}
fn codex_access(params: &mut Value, mode: Option<&str>, input: &Value) {
    if input["coordinatorAccess"] == "verify" {
        return restrict_codex_coordinator(params);
    }
    let Some(profile) = mode else { return };
    params["permissions"] = json!(profile);
    let (policy, reviewer) = match profile {
        ":read-only" => ("on-request", "user"),
        ":workspace" => ("on-request", "auto_review"),
        ":danger-full-access" => ("never", "user"),
        _ => return,
    };
    params["approvalPolicy"] = json!(policy);
    params["approvalsReviewer"] = json!(reviewer);
}

impl NativePlans {
    /// The window, budget, coverage and explicit material issues of the last
    /// native history materialization for a run (never prompt text or bytes).
    pub fn handoff_materialization(&self, run_id: &str) -> Option<Value> {
        let prepared = self.prepared.lock().ok()?;
        let built = prepared.get(run_id)?;
        let mut out = json!({"windowTokens":built["windowTokens"],"windowLabel":built["windowLabel"],"budgetTokens":built["budgetTokens"],"omittedMessages":built["omittedMessages"],"pendingMessages":built["pendingMessages"],"coveredMessageIds":built["coveredMessageIds"],"omittedMessageIds":built["omittedMessageIds"]});
        for key in ["materialMessageIds", "materialIssues"] {
            if let Some(value) = built.get(key) {
                out[key] = value.clone();
            }
        }
        Some(out)
    }
    /// The accepted materials whose re-authorized bytes crossed for a run.
    pub fn handoff_selected_materials(&self, run_id: &str) -> Vec<Value> {
        self.prepared
            .lock()
            .ok()
            .and_then(|p| p.get(run_id).and_then(|b| b["selectedMaterials"].as_array().cloned()))
            .unwrap_or_default()
    }
}
impl ActorPlanOwner for NativePlans {
    fn take_handoff_delivery(&self, run_id: &str) -> Option<Value> { self.deliveries.lock().ok()?.remove(run_id) }
    fn take_fork_announcement(&self, run_id: &str) -> Option<super::fork_announcement::ForkAnnouncement> { self.forks.lock().ok()?.remove(run_id) }
    fn prepare_request(&self, ctx: &AgentContext, scope: &RunScope, request: &mut NativeToolRequest) {
        if request.capability_id != "external_agent.run" {
            return;
        }
        use super::native_preparers as prep;
        let resume = request.user_question_resume.is_some();
        if let Some(reader) = self.sources.pasted_text_reader(ctx, scope) {
            if let Some(input) = prep::pasted_text(&request.input, &request.run_id, resume, reader.as_ref()) {
                request.input = input;
            }
        }
        let read = |workspace: &str, conversation: &str| self.sources.read_side_chat(ctx, workspace, conversation);
        if let Some(input) = prep::side_chat(&request.input, &request.policy_context, &request.run_id, resume, read) {
            request.input = input;
        }
        if let Some(input) = self.sources.prepare_turn(ctx, scope, request) {
            request.input = input;
        }
    }
    fn give_back_request(&self, ctx: &AgentContext, scope: &RunScope, run_id: &str) {
        self.sources.give_back_turn(ctx, scope, run_id);
    }
    fn observe_result(
        &self,
        ctx: &AgentContext,
        scope: &RunScope,
        request: &NativeToolRequest,
        model: &dyn ModelReservation,
        result: &actors::ActorResult,
    ) -> AgentResult<()> {
        let prepared = self
            .prepared
            .lock()
            .map_err(|_| fail("native_plan_state_poisoned"))?
            .get(&request.run_id)
            .cloned();
        let settled = self
            .fresh_settled
            .lock()
            .map_err(|_| fail("native_plan_state_poisoned"))?
            .get(&request.run_id)
            .and_then(|cell| cell.lock().ok().and_then(|v| v.clone()));
        let delivery = if matches!(result.outcome, actors::ActorOutcome::Completed) {
            prepared.and_then(|built|{
   let id=match result.identity.as_ref()?{actors::NativeIdentity::Codex{thread_id,..}=>thread_id,actors::NativeIdentity::Claude{session_id}|actors::NativeIdentity::Acp{session_id}|actors::NativeIdentity::Deepseek{session_id}|actors::NativeIdentity::Gemini{session_id}=>session_id};
   // A resumed Codex thread the app-server no longer knew: the run went on in a
   // thread of its own, which received the fresh-session handoff
   // (with its earlier files resolved, when the run copied them).
   let built=if built.get("freshVariant").is_some()&&built["resumedThreadId"].as_str()!=Some(id.as_str()){settled.unwrap_or_else(||built["freshVariant"].clone())}else{built};
   if built.is_null(){return None}
   let through=if text(&built["context"]).is_empty()&&built["pendingMessages"].as_u64().unwrap_or(0)>0{Value::Null}else{built["through"].clone()};
   // Selected materials make the receipt explicit about coverage even when
   // nothing was omitted, exactly as the incumbent delivery does.
   Some(if built["omittedMessages"].as_u64().unwrap_or(0)>0||built["unconfirmedMaterials"].as_u64().unwrap_or(0)>0{json!({"format":DELIVERY_FORMAT_V2,"coveredMessageIds":built["coveredMessageIds"],"nativeSessionId":super::native_plans_context::session_key(id),"through":through})}else{json!({"format":DELIVERY_FORMAT_V1,"nativeSessionId":super::native_plans_context::session_key(id),"through":through})})
  })
        } else {
            None
        };
        self.sources.persist_result(ctx, scope, request, model, result, delivery.as_ref())?;
        if let Some(delivery) = &delivery { self.deliveries.lock().map_err(|_| fail("native_plan_state_poisoned"))?.insert(request.run_id.clone(), delivery.clone()); }
        if !matches!(result.outcome, actors::ActorOutcome::Observed) {
            self.prepared
                .lock()
                .map_err(|_| fail("native_plan_state_poisoned"))?
                .remove(&request.run_id);
            self.fresh_settled
                .lock()
                .map_err(|_| fail("native_plan_state_poisoned"))?
                .remove(&request.run_id);
        }
        Ok(())
    }

    fn prepare(
        &self,
        ctx: &AgentContext,
        scope: &RunScope,
        model: &dyn ModelReservation,
        request: &NativeToolRequest,
    ) -> AgentResult<NativeActorPlan> {
        model.assert_current()?;
        // A native CLI turn is not an exact low-level provider-request replay.
        // Generic checkpoint handles grant no thread/session command semantics.
        // A turn parked before its prompt was accepted is redispatched: the
        // same tool request runs again as a new CLI turn, which is this plan.
        if request
            .quota_replay
            .as_ref()
            .is_some_and(|replay| replay.checkpoint["resumePolicy"] != "redispatch_same_request")
        {
            return Err(fail("native_quota_replay_unavailable"));
        }
        if !self.helper.is_absolute() || !self.helper.is_file() {
            return Err(fail("native_process_helper_unavailable"));
        }
        if self.client_version.trim().is_empty() {
            return Err(fail("native_client_version_missing"));
        }
        let facts = model.facts();
        let mut conversation = self.sources.conversation_for_run(ctx, scope, model, &request.run_id)?;
        super::turn_start_trace::run_step(&request.run_id, "plan.conversation_read");
        if conversation.choice != facts.choice
            || conversation.credential_generation != facts.credential_generation
        {
            return Err(fail("native_continuity_binding_mismatch"));
        }
        conversation.recover_local_history(request);
        self.sources.begin_session(ctx, scope, &request.run_id, &conversation);
        if let Ok(mut forks) = self.forks.lock() {
            match &conversation.fork {
                Some(fork) => {
                    // A plan that fails after this is never executed; keep the map bounded.
                    while forks.len() >= 256 {
                        let first = forks.keys().next().cloned().unwrap_or_default();
                        forks.remove(&first);
                    }
                    forks.insert(request.run_id.clone(), fork.clone());
                }
                None => {
                    forks.remove(&request.run_id);
                }
            }
        }
        let dirs = self.sources.additional_directories(ctx, scope, request)?;
        super::turn_start_trace::run_step(&request.run_id, "plan.folders_read");
        let mut roots = vec![json!(path_text(&scope.workspace_root)?)];
        for dir in &dirs {
            roots.push(json!(path_text(dir)?));
        }
        let attachment_identity = super::accepted_material::normalize_identity(&request.input)?;
        let ids = attachment_identity.ids;
        let mut attachments = if let Some(prepared) = &request.accepted_material {
            prepared.materialize(
                &request.run_id,
                &scope.workspace_root,
                &attachment_identity.batch_id,
                &ids,
            )?
        } else {
            self.sources.attachments(ctx, scope, &ids)?
        };
        if attachments.len() != ids.len() {
            return Err(fail("attachment_materialization_incomplete"));
        }
        super::turn_start_trace::run_step(&request.run_id, "plan.attachments_read");
        for a in &attachments {
            path_text(&a.absolute_path)?;
        }
        let codex_permission = if facts.choice.harness_id == "codex" {
            permission(&request.input, "codex", "permissions")?
        } else { None };
        let mut transport = self.sources.transport_with_permission(ctx, scope, model, codex_permission)?;
        if request.input["coordinatorAccess"] == "verify" {
            let TransportFacts::Codex(native) = &mut transport else { return Err(fail("verifier_read_only_unavailable")) };
            native.dynamic_tools.clear();
        }
        super::turn_start_trace::run_step(&request.run_id, "plan.transport_read");
        let answer = request
            .user_question_resume
            .as_ref()
            .map(|v| {
                let prefix = if matches!(transport, TransportFacts::ZCode(_)) { "zcode_question_resume" } else if matches!(transport, TransportFacts::Pi(_)) { "pi_question_resume" } else { "native_question_resume" };
                codevalanche_agent_control::questions::answer_text(v, prefix).map_err(AgentError::from)
            })
            .transpose()?;
        let raw_prompt = request.input["prompt"]
            .as_str()
            .filter(|s| !s.trim().is_empty())
            .or_else(|| request.input["displayPrompt"].as_str())
            .unwrap_or("");
        // Missions: the coordinator's standing instructions go to the CLI as
        // its own system instructions (Claude Code, Codex), sent once per
        // session; any other harness gets them in front of the message.
        let coordinator = coordinator_turn(&request.input);
        // 23 Nov 2026 (Google's consumer terms, switch on): Antigravity takes
        // only the person's own prompts, never a Missions coordinator's.
        if coordinator.is_some() && antigravity_restricted(&transport) {
            return Err(fail("antigravity_coordinator_refused"));
        }
        // Nor a note the app wrote before the person's words (the side chat's).
        let raw_prompt = if antigravity_restricted(&transport) {
            super::native_preparers::without_side_chat_note(raw_prompt)
        } else {
            raw_prompt
        };
        let in_message;
        let raw_prompt = match &coordinator {
            Some(turn) if !matches!(transport, TransportFacts::Claude(_) | TransportFacts::Codex(_)) => {
                in_message = coordinator_instructions_in_message(&turn.instructions, raw_prompt);
                in_message.as_str()
            }
            _ => raw_prompt,
        };
        if raw_prompt.trim().is_empty() && attachments.is_empty() && answer.is_none() {
            return Err(fail("native_prompt_required"));
        }
        // Use the provider's separate instruction field only where it can be
        // refreshed on resume. Other routes still get the inline instruction.
        let spoken = voice_message(raw_prompt).filter(|_| answer.is_none() && match &transport {
            TransportFacts::Codex(_) => true,
            TransportFacts::Claude(native) => native.restricted_voice_instructions.is_none()
                && native.replay_user_messages
                && !native.extra_args.iter().any(|arg| arg.starts_with("--system-prompt-snapshot") || arg.contains("systemPromptSnapshot"))
                && self.sources.claude_exact_agents_exclusion(model, &scope.workspace_root),
            _ => false,
        });
        let raw_prompt = spoken.as_ref().map_or(raw_prompt, |message| message.text.as_str());
        // A canonical history record is consumed in FN3, never accepted from input.
        let full_context = request.policy_context["requireFullConversationContext"] == true;
        let mut history = conversation.history;
        let known_secrets = if matches!(transport, TransportFacts::Codex(_) | TransportFacts::Claude(_))
            || history["messages"].as_array().is_some_and(|rows| !rows.is_empty())
        {
            self.sources.known_secrets(ctx, model)?
        } else {
            Vec::new()
        };
        if full_context {
            if answer.is_some()
                || super::plan_stores::handoff_history::is_command(raw_prompt)
                || history["completeHistory"] == false
                || history["messages"].as_array().is_none_or(Vec::is_empty)
            {
                return Err(fail("continuation_context_incomplete"));
            }
            for message in history["messages"].as_array_mut().unwrap() {
                message["nativeAccepted"] = json!(true);
                message["nativeSessionId"] = Value::Null;
                message["nativeSessionKey"] = Value::Null;
                if let Some(object) = message.as_object_mut() {
                    object.remove("delivery");
                }
            }
        }
        let handoff = handoff::HandoffInputs {
            sources: &self.sources,
            ctx,
            scope,
            model,
            request,
            transport: &transport,
            history: &history,
            secrets: &known_secrets,
            answer: answer.is_some(),
            full_context,
            raw_prompt,
        };
        let own_attachments = attachments.len();
        let (prompt, mut built) = handoff::build(&handoff, &conversation.continuity, true, &mut attachments)?;
        super::turn_start_trace::run_step(&request.run_id, "plan.prompt_built");
        let settled: handoff::Settled = Default::default();
        let fresh_prompt = match (&transport, &conversation.continuity) {
            (TransportFacts::Codex(_), Continuity::CodexResume { thread_id }) if !handoff.answer => {
                handoff::fresh_codex_prompt(&handoff, thread_id, &mut built, &settled)
            }
            _ => None,
        };
        for attachment in &attachments {
            if !attachment.absolute_path.is_absolute() {
                return Err(fail("native_attachment_path_invalid"));
            }
            path_text(&attachment.absolute_path)?;
        }
        let effort = request.effective_effort.as_deref();
        let plan = match transport {
            TransportFacts::Gemini(native) => gemini_plan::prepare(
                self,
                ctx,
                scope,
                model,
                request,
                native,
                &conversation.continuity,
                &prompt,
                &attachments,
                &dirs,
            )?,
            TransportFacts::Codex(native) => {
                let mode = permission(&request.input, "codex", "permissions")?;
                let display = request.input["displayPrompt"]
                    .as_str()
                    .unwrap_or(raw_prompt)
                    .trim();
                let compact =
                    native.runtime_version.is_some() && answer.is_none() && display == "/compact";
                if compact && !matches!(conversation.continuity, Continuity::CodexResume { .. }) {
                    return Err(fail("codex_cli_compact_thread_required"));
                }
                super::codex_local_plan::context_refusal(model, native.runtime_version.as_deref(), &request.input, &native.dynamic_tools, compact, &request.run_id)?;
                let api_key = native
                    .api_key_environment
                    .as_ref()
                    .map(|name| {
                        model.planned_launch(&[]).and_then(|launch| {
                            launch
                                .environment
                                .get(name)
                                .filter(|v| !v.trim().is_empty())
                                .cloned()
                                .ok_or_else(|| fail("codex_cli_api_key_required"))
                        })
                    })
                    .transpose()?;
                let mut startup = actors::codex::CodexStartup {
                    api_key,
                    discover_permissions: true,
                    read_personal_config: true,
                    fork_fallback_tools: native.dynamic_tools.clone(),
                    local_prompt_tokens: super::codex_local_plan::prefill_prompt_tokens(model, &prompt, &native.dynamic_tools),
                    fresh_on_missing: None,
                    follow_default_model: launch_model(&native.wire_model).is_none()
                        && matches!(conversation.continuity, Continuity::CodexResume { .. } | Continuity::CodexFork { .. }),
                };
                let mut parameters =
                    json!({"cwd":scope.workspace_root,"runtimeWorkspaceRoots":roots});
                if let Some(value) = launch_model(&native.wire_model) {
                    parameters["model"] = json!(value)
                }
                if let Some(provider) = native.model_provider {
                    parameters["modelProvider"] = json!(provider)
                }
                codex_access(&mut parameters, mode, &request.input);
                if native
                    .thread_config
                    .as_object()
                    .is_some_and(|v| !v.is_empty())
                {
                    parameters["config"] = native.thread_config;
                }
                enable_codex_plan_tool(&mut parameters);
                if request.input["coordinatorAccess"] == "verify" {
                    parameters["config"]["features.multi_agent"] = json!(false);
                }
                if let Some(turn) = &coordinator {
                    apply_coordinator_to_codex(&mut parameters, turn);
                }
                if coordinates_only(&request.input) {
                    restrict_codex_coordinator(&mut parameters);
                }
                // A resumed thread the app-server no longer knows starts a
                // thread of its own (`codexCliRunThread.ts` `freshOnMissing`).
                if let (Some((prompt, materials)), false) = (fresh_prompt, compact) {
                    let mut params = parameters.clone();
                    params["ephemeral"] = json!(false);
                    if !native.dynamic_tools.is_empty() {
                        params["dynamicTools"] = json!(native.dynamic_tools)
                    }
                    startup.fresh_on_missing = Some(actors::codex::FreshThread {
                        run_id: request.run_id.clone(),
                        params,
                        prompt,
                        attachments: attachments[..own_attachments].to_vec(),
                        materials,
                    });
                }
                let thread = match conversation.continuity {
                    Continuity::Fresh => {
                        if answer.is_some() {
                            return Err(fail("codex_cli_thread_not_found"));
                        }
                        parameters["ephemeral"] = json!(false);
                        if !native.dynamic_tools.is_empty() {
                            parameters["dynamicTools"] = json!(native.dynamic_tools)
                        }
                        ThreadAction::Start(parameters.clone())
                    }
                    Continuity::CodexResume { thread_id } => {
                        parameters["threadId"] = json!(thread_id);
                        parameters["excludeTurns"] = json!(true);
                        ThreadAction::Resume(parameters.clone())
                    }
                    Continuity::CodexFork {
                        thread_id,
                        last_turn_id,
                    } => {
                        parameters["threadId"] = json!(thread_id);
                        parameters["lastTurnId"] = json!(last_turn_id);
                        parameters["excludeTurns"] = json!(true);
                        parameters["ephemeral"] = json!(false);
                        ThreadAction::Fork(parameters.clone())
                    }
                    _ => return Err(fail("codex_continuity_kind_mismatch")),
                };
                let mut turn = json!({"input":null,"cwd":scope.workspace_root,"runtimeWorkspaceRoots":roots});
                turn["input"] = codex_input(&prompt, answer.as_deref(), &attachments);
                if let Some(coordinator) = &coordinator {
                    actors::codex::instructions::request(&mut turn, &coordinator.instructions);
                }
                if let Some(message) = &spoken {
                    codex_voice_format(&mut turn, message.guidance);
                }
                if let Some(value) = launch_model(&native.wire_model) {
                    turn["model"] = json!(value)
                }
                if let Some(effort) = effort {
                    turn["effort"] = json!(effort)
                }
                codex_access(&mut turn, mode, &request.input);
                if let Some(parameter) = request
                    .input
                    .get("nativeParameter")
                    .filter(|v| !v.is_null())
                {
                    let name = parameter["name"]
                        .as_str()
                        .filter(|s| !s.is_empty())
                        .ok_or_else(|| fail("codex_cli_native_parameter_write_failed"))?;
                    if turn.get(name).is_some() {
                        return Err(fail("codex_cli_native_parameter_write_failed"));
                    }
                    if !native_speed_declared(&facts.model["nativeFastMode"], name, &parameter["value"]) {
                        return Err(fail("codex_cli_native_parameter_not_offered"));
                    }
                    turn[name] = parameter["value"].clone();
                }
                NativeActorPlan::Codex(CodexRun {
                    startup,
                    operation: if compact {
                        actors::codex::CodexOperation::Compact
                    } else {
                        actors::codex::CodexOperation::Turn
                    },
                    helper: self.helper.clone(),
                    args: ["app-server".to_owned(), "--stdio".to_owned()].into_iter().chain(native.app_server_args).collect(),
                    initialize: json!({"clientInfo":{"name":"codevalanche","title":"Codevalanche","version":self.client_version},"capabilities":{"experimentalApi":true,"requestAttestation":false}}),
                    thread,
                    turn: if compact { json!({}) } else { turn },
                    known_secrets,
                    base_time_ms: chrono::DateTime::parse_from_rfc3339(&ctx.now)
                        .map_err(|_| fail("native_clock_invalid"))?
                        .timestamp_millis(),
                    image_store: self.sources.image_store(ctx, scope, &request.run_id)?,
                    plugin: native.plugin,
                })
            }
            TransportFacts::Claude(mut native) => {
                let tool_output = model_policy::prepare_local_claude(model, &mut native, &prompt)?;
                let mode = permission(&request.input, "claude-code", "permissionMode")?;
                let (session, resume, fork) = match conversation.continuity {
                    Continuity::ClaudeStart { session_id } => (session_id, false, None),
                    Continuity::ClaudeResume { session_id } => (session_id, true, None),
                    Continuity::ClaudeFork {
                        session_id,
                        source_session_id,
                        resume_at_entry_id,
                    } => (
                        session_id,
                        false,
                        Some(
                            json!({"sessionId":source_session_id,"resumeAtEntryId":resume_at_entry_id}),
                        ),
                    ),
                    _ => return Err(fail("claude_continuity_kind_mismatch")),
                };
                if answer.is_some() && !resume {
                    return Err(fail("claude_cli_question_session_missing"));
                }
                let mut options = model_policy::claude_options(&native, &session, resume, tool_output);
                if let Some(mode) = mode {
                    // Managed inference has no server-side Auto reviewer. Route decisions
                    // to the existing stdio approval prompt without pre-approving edits.
                    let prompt_locally = mode == "auto"
                        && facts.choice.driver_id == crate::provider_routes::engine::DRIVER_ID;
                    options["permissionMode"] = json!(if prompt_locally { "default" } else { mode });
                }
                // n10-NATIV audit V4: whether the folder carries Claude
                // configuration of its own to hold until "trust"; a folder
                // with none loads the owner's own MCP servers, as the CLI.
                let settings_found = native.repository_settings_trusted || {
                    let (home, config_dir) = super::claude_repository_trust::own_roots();
                    super::claude_repository_trust::repository_settings_held(&scope.workspace_root, &home, config_dir.as_deref())
                };
                options["repositorySettingsFound"] = json!(settings_found);
                super::turn_start_trace::run_step(&request.run_id, "plan.repository_checked");
                if !native.repository_settings_trusted {
                    if let Some(rules) = super::claude_repository_trust::restrictive_rules(&scope.workspace_root) {
                        options["repositoryRestrictions"] = rules;
                    }
                }
                if let Some(effort) = effort {
                    options["reasoningEffort"] = json!(effort)
                }
                if let Some(fork) = fork {
                    options["forkFrom"] = fork
                }
                if let Some(turn) = &coordinator {
                    apply_coordinator_to_claude(&mut options, turn);
                }
                if native.restricted_voice_instructions.is_none() {
                    if let Some(path) = apply_workspace_agents_md_to_claude(&mut options, &scope.workspace_root) {
                        if native.replay_user_messages && self.sources.claude_exact_agents_exclusion(model, &scope.workspace_root) {
                            options["appendedAgentsPath"] = json!(path);
                        }
                    }
                }
                if spoken.is_some() {
                    append_voice_format(&mut options["appendSystemPrompt"], CLAUDE_VOICE_FORMAT);
                    // With an exact AGENTS.md exclusion the adapter already
                    // refreshes the snapshot. Otherwise request it here.
                    if options["appendedAgentsPath"].is_null() || !native.repository_settings_trusted {
                        let args = options["extraArgs"].as_array_mut().unwrap();
                        args.extend([json!("--system-prompt-snapshot"), json!("off")]);
                    }
                }
                if coordinates_only(&request.input) {
                    restrict_claude_coordinator(&mut options);
                }
                if let Some(instructions) = native.restricted_voice_instructions {
                    options["restrictedVoiceDialogue"] = json!(true);
                    options["appendSystemPrompt"] = json!(instructions)
                }
                if !dirs.is_empty() {
                    let extra = options["extraArgs"].as_array_mut().unwrap();
                    for dir in &dirs {
                        extra.push(json!("--add-dir"));
                        extra.push(json!(path_text(dir)?));
                    }
                }
                let mcp = self
                    .sources
                    .mcp(ctx, scope, model, request)?
                    .map(|p| actors::mcp::McpOwner::prepare(p.options, p.callback))
                    .transpose()?;
                super::turn_start_trace::run_step(&request.run_id, "plan.tools_bridge_ready");
                if let Some(mcp) = &mcp {
                    options["mcpConfigPath"] = json!(path_text(mcp.config_path())?);
                    options["mcpConfigMode"] = json!(if native.repository_settings_trusted || !settings_found {
                        "additive"
                    } else {
                        "strict"
                    })
                }
                codevalanche_claude_adapter::build_args(&options).map_err(AgentError::from)?;
                let mut collector = native.collector_facts;
                if !collector.is_object() {
                    return Err(fail("claude_collector_facts_invalid"));
                }
                collector["knownSecrets"] = json!(known_secrets);
                // A run that names no model expects whichever one the CLI picks.
                collector["expectedIdentity"] = json!({"modelId":if native.wire_model.is_empty(){"codevalanche-harness-default"}else{native.wire_model.as_str()},"sessionId":session});
                collector["sensitiveSessionIds"] = json!([session]);
                collector["usageConnectionId"] = facts.connection["usageConnectionId"].as_str().map_or_else(|| json!(facts.choice.connection_id), |id| json!(id));
                collector["launchPermissionMode"] = json!(mode);
                collector["replayUserMessages"] = json!(native.replay_user_messages);
                let content = if let Some(answer) = answer {
                    json!(answer)
                } else {
                    claude_content(&prompt, &attachments)?
                };
                NativeActorPlan::Claude(ClaudeRun {
                    helper: self.helper.clone(),
                    launch_options: options,
                    collector_options: collector,
                    initial_input: json!({"type":"user","message":{"role":"user","content":content}}),
                    accepts_effort: native.accepts_effort,
                    mcp,
                    parked: self.sources.parked(ctx, scope, request)?,
                    plugin: native.plugin,
                })
            }
            TransportFacts::Acp(native) => {
                if answer.is_some()
                    && !matches!(conversation.continuity, Continuity::AcpResume { .. })
                {
                    return Err(fail("acp_question_session_missing"));
                }
                let mut args = native.args;
                for (value, flag, code) in [
                    (
                        launch_model(&native.wire_model),
                        native.model_arg,
                        "acp_model_selection_unsupported",
                    ),
                    (
                        effort,
                        native.effort_arg,
                        "acp_effort_selection_unsupported",
                    ),
                    (
                        request.input["nativePermission"]["value"]
                            .as_str()
                            .filter(|s| *s != "codevalanche:harness-default"),
                        native.permission_arg,
                        "acp_permission_selection_unsupported",
                    ),
                ] {
                    if let Some(value) = value {
                        let flag = flag.ok_or_else(|| fail(code))?;
                        args.extend([flag, value.into()]);
                    }
                }
                let mut session = json!({"cwd":scope.workspace_root,"mcpServers":[]});
                if !dirs.is_empty() {
                    session["additionalDirectories"] = json!(dirs)
                }
                match conversation.continuity {
                    Continuity::Fresh => {}
                    Continuity::AcpResume { session_id } if native.can_load_session => {
                        session["sessionId"] = json!(session_id)
                    }
                    _ => return Err(fail("acp_continuity_unsupported")),
                }
                let content = claude_content(answer.as_deref().unwrap_or(&prompt), &attachments)?;
                let prompt = if let Some(text) = content.as_str() {
                    json!([{"type":"text","text":text}])
                } else {
                    json!([{"type":"text","text":paths::with_file_paths(answer.as_deref().unwrap_or(&prompt), &attachments)}])
                };
                NativeActorPlan::Acp(actors::acp::AcpRun {
                    helper: self.helper.clone(),
                    args,
                    initialize: json!({"protocolVersion":1,"clientCapabilities":{"fs":{"readTextFile":false,"writeTextFile":false}}}),
                    session,
                    prompt: json!({"prompt":prompt}),
                })
            }
            TransportFacts::AcpConnection(native) => {
                if answer.is_some() {
                    return Err(fail("acp_question_session_missing"));
                }
                let resume = match conversation.continuity {
                    Continuity::Fresh => None,
                    Continuity::AcpResume { session_id } => Some(session_id),
                    _ => return Err(fail("acp_continuity_unsupported")),
                };
                // 23 Nov 2026: Antigravity gets no tools and no plugin servers;
                // the tools bridge is not even prepared for it.
                let tools = actors::acp_connection::offers_tools(&native.admitted.agent_id);
                NativeActorPlan::AcpConnection(actors::acp_connection::AcpConnectionRun {
                    project_full_access: tools && request.policy_context["missionFullAccess"] == true,
                    helper: self.helper.clone(),
                    admitted: native.admitted,
                    prompt: paths::with_file_paths(&prompt, &attachments),
                    run_id: request.run_id.clone(),
                    client_version: native.client_version,
                    resume,
                    plugin_servers: if tools { native.plugin_servers } else { json!({}) },
                    // f96: the app's tools ride on one server, named as the ZCode one.
                    mcp: match if tools { self.sources.mcp(ctx, scope, model, request)? } else { None } {
                        Some(mut primitive) => {
                            primitive.options.run_id = request.run_id.clone();
                            primitive.options.server_name = actors::acp_connection::MCP_SERVER_NAME.into();
                            Some(actors::mcp::McpOwner::prepare(primitive.options, primitive.callback)?)
                        }
                        None => None,
                    },
                })
            }
            TransportFacts::ZCode(native) => {
                let resume_id = match conversation.continuity {
                    Continuity::Fresh => None,
                    Continuity::AcpResume { session_id } => Some(session_id),
                    _ => return Err(fail("zcode_continuity_unsupported")),
                };
                if native.admitted.session_id != resume_id {
                    return Err(fail("zcode_continuity_unsupported"));
                }
                // #104: the answer to a question no live card held is the next message, and only the answer.
                let content = answer.clone().unwrap_or_else(|| paths::with_file_paths(&prompt, &attachments));
                NativeActorPlan::ZCode(actors::zcode::ZCodeRun {
                    helper: self.helper.clone(),
                    admitted: native.admitted,
                    prompt: content,
                    run_id: request.run_id.clone(),
                    admission_timeout: actors::zcode::ADMISSION_TIMEOUT,
                    can_ask: can_ask_user(request),
                    // The peer and wake tools ride on the same server, named as in Node.
                    mcp: match self.sources.mcp(ctx, scope, model, request)? {
                        Some(mut primitive) => {
                            primitive.options.run_id = request.run_id.clone();
                            primitive.options.server_name = "codevalanche_peer".into();
                            Some(actors::mcp::McpOwner::prepare(primitive.options, primitive.callback)?)
                        }
                        None => None,
                    },
                })
            }
            TransportFacts::Pi(native) => {
                let resume_id = match conversation.continuity {
                    Continuity::Fresh => None,
                    Continuity::AcpResume { session_id } => Some(session_id),
                    _ => return Err(fail("pi_continuity_unsupported")),
                };
                if native.admitted.stored_session.as_ref().map(|(id, _)| id.clone()) != resume_id {
                    return Err(fail("pi_continuity_unsupported"));
                }
                let content = answer.clone().unwrap_or_else(|| paths::with_file_paths(&prompt, &attachments));
                NativeActorPlan::Pi(actors::pi::PiRun {
                    helper: self.helper.clone(),
                    admitted: native.admitted,
                    prompt: content,
                    run_id: request.run_id.clone(),
                    request_timeout: crate::pi::client::REQUEST_TIMEOUT,
                })
            }
            TransportFacts::Muse(native) => {
                let resume_id = match conversation.continuity {
                    Continuity::Fresh => None,
                    Continuity::AcpResume { session_id } => Some(session_id),
                    _ => return Err(fail("muse_continuity_unsupported")),
                };
                if native.admitted.stored_session.clone() != resume_id {
                    return Err(fail("muse_continuity_unsupported"));
                }
                let content = answer.clone().unwrap_or_else(|| paths::with_file_paths(&prompt, &attachments));
                NativeActorPlan::Muse(actors::muse::MuseRun {
                    project_full_access: request.policy_context["missionFullAccess"] == true,
                    helper: self.helper.clone(),
                    admitted: native.admitted,
                    prompt: content,
                    run_id: request.run_id.clone(),
                    request_timeout: crate::muse::client::REQUEST_TIMEOUT,
                })
            }
            TransportFacts::OpenCode(native) => {
                let resume_id = match conversation.continuity {
                    Continuity::Fresh => None,
                    Continuity::AcpResume { session_id } => Some(session_id),
                    _ => return Err(fail("opencode_continuity_unsupported")),
                };
                if native.admitted.stored_session.clone() != resume_id {
                    return Err(fail("opencode_continuity_unsupported"));
                }
                let content = answer.clone().unwrap_or_else(|| paths::with_file_paths(&prompt, &attachments));
                NativeActorPlan::OpenCode(actors::opencode::OpenCodeRun {
                    helper: self.helper.clone(),
                    admitted: native.admitted,
                    prompt: content,
                    run_id: request.run_id.clone(),
                    can_ask: can_ask_user(request),
                })
            }
            TransportFacts::Deepseek(mut input) => {
                if answer.is_some() {
                    return Err(fail("deepseek_question_resume_unsupported"));
                }

                if !matches!(conversation.continuity, Continuity::Fresh) {
                    return Err(fail("deepseek_continuity_unsupported"));
                }
                // The harness runs in process (no Node); the reservation's
                // environment is what its tool children inherit.
                let material = model.planned_launch(&[])?;
                input.parent_env = serde_json::to_value(material.environment)
                    .map_err(|_| fail("deepseek_environment_unrepresentable"))?;
                input.process_helper = self.helper.clone();
                // `projectDeepseekHarnessPermissionMode(request.policyContext?.permissionMode)`.
                if request.policy_context["missionFullAccess"] == true {
                    input.permission_mode = Some("full".into());
                } else if input.permission_mode.is_none() {
                    input.permission_mode = request.policy_context["permissionMode"].as_str().map(str::to_owned);
                }
                input.workspace_root = scope.workspace_root.clone();
                input.additional_directories = dirs;
                let plan = codevalanche_deepseek_launcher::LaunchPlan::build(input)
                    .map_err(|e| fail(&e.code))?;
                // 27 Nov 2026: the app's tools ride on the ACP agents' server.
                let mcp = match self.sources.mcp(ctx, scope, model, request)? {
                    Some(mut primitive) => {
                        primitive.options.run_id = request.run_id.clone();
                        primitive.options.server_name = actors::acp_connection::MCP_SERVER_NAME.into();
                        Some(actors::mcp::McpOwner::prepare(primitive.options, primitive.callback)?)
                    }
                    None => None,
                };
                let mcp_servers = actors::acp_connection::acp_mcp_servers(mcp.as_ref().map(|owner| owner.server()));
                NativeActorPlan::Deepseek(actors::deepseek::DeepseekRun {
                    plan,
                    run_id: request.run_id.clone(),
                    requests: vec![
                        (
                            "initialize".into(),
                            json!({"protocolVersion":1,"clientCapabilities":{"fs":{"readTextFile":false,"writeTextFile":false}}}),
                        ),
                        (
                            "session/new".into(),
                            json!({"cwd":scope.workspace_root,"mcpServers":mcp_servers}),
                        ),
                        (
                            "session/prompt".into(),
                            json!({"prompt":[{"type":"text","text":answer.clone().unwrap_or_else(|| paths::with_file_paths(&prompt, &attachments))}]}),
                        ),
                    ],
                    mcp,
                })
            }
        };
        model.assert_current()?;
        if let Some(built) = built {
            if built.get("freshVariant").is_some() {
                self.fresh_settled
                    .lock()
                    .map_err(|_| fail("native_plan_state_poisoned"))?
                    .insert(request.run_id.clone(), settled);
            }
            self.prepared
                .lock()
                .map_err(|_| fail("native_plan_state_poisoned"))?
                .insert(request.run_id.clone(), built);
        }
        Ok(plan)
    }
}

/// A Missions coordinator turn's standing instructions and compaction window
/// (`coordinatorTurn`, set by the shell's `prepare_turn`).
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct CoordinatorTurn {
    pub instructions: String,
    pub compact_window_tokens: Option<u64>,
}

/// `coordinatorTurn` when it carries instructions; a window outside what the
/// CLIs accept (100k to 1M tokens) is left out.
pub(crate) fn coordinator_turn(input: &Value) -> Option<CoordinatorTurn> {
    let turn = input.get("coordinatorTurn")?;
    let instructions = turn["instructions"].as_str().map(str::trim).filter(|s| !s.is_empty())?;
    let window = turn["compactWindowTokens"].as_u64().filter(|w| (100_000..=1_000_000).contains(w));
    Some(CoordinatorTurn { instructions: instructions.to_owned(), compact_window_tokens: window })
}

/// The person's own Antigravity CLI (`agy`) while Google's consumer-terms
/// switch is on: the app adds nothing to its runs and drives it from nowhere.
pub(crate) fn antigravity_restricted(transport: &TransportFacts) -> bool {
    matches!(transport, TransportFacts::AcpConnection(native) if !actors::acp_connection::offers_tools(&native.admitted.agent_id))
}

/// For a harness with no system instructions: the playbook before the message.
pub(crate) fn coordinator_instructions_in_message(instructions: &str, prompt: &str) -> String {
    format!("{instructions}\n[End of coordinator instructions. The message follows.]\n\n{prompt}")
}

/// Claude Code: `--append-system-prompt` and the `autoCompactWindow` setting
/// (merged with the other inline `--settings` by the adapter).
pub(crate) fn apply_coordinator_to_claude(options: &mut Value, turn: &CoordinatorTurn) {
    options["appendSystemPrompt"] = json!(turn.instructions);
    if let Some(window) = turn.compact_window_tokens {
        if !options["extraArgs"].is_array() {
            options["extraArgs"] = json!([]);
        }
        if let Some(extra) = options["extraArgs"].as_array_mut() {
            extra.push(json!("--settings"));
            extra.push(json!(json!({"autoCompactWindow": window}).to_string()));
        }
    }
}

/// Maintainer, 24 Nov 2026 ("like the Claude project coordinator"): the
/// Coordinator coordinates by what it can do, not only by a rule. It reads,
/// searches, starts and messages agents, asks, decides and keeps memory
/// (its Missions tools); it has no tool that changes the project's files or
/// runs a command: such a change goes to an agent. Set by the shell on every
/// Coordinator turn (`coordinatorAccess: "coordinate"`).
pub(crate) fn coordinates_only(input: &Value) -> bool {
    input["coordinatorAccess"] == "coordinate"
}

/// Claude Code's own tools that write files, run commands, make worktrees or
/// start Claude's own sub-agents, workflows or cloud agents (which could write). Reading (Read, Grep,
/// Glob), the web, questions and the Missions tools stay.
pub(crate) const COORDINATOR_WITHHELD_CLAUDE_TOOLS: &[&str] =
    &["Edit", "Write", "MultiEdit", "NotebookEdit", "Bash", "PowerShell", "Agent", "Task", "Workflow", "RemoteTrigger", "EnterWorktree", "ExitWorktree"];

/// Claude Code: the tools above are removed from the session
/// (`--disallowedTools`), in every permission mode.
pub(crate) fn restrict_claude_coordinator(options: &mut Value) {
    if !options["extraArgs"].is_array() {
        options["extraArgs"] = json!([]);
    }
    if let Some(extra) = options["extraArgs"].as_array_mut() {
        extra.push(json!("--disallowedTools"));
        extra.push(json!(COORDINATOR_WITHHELD_CLAUDE_TOOLS.join(",")));
    }
}

/// Plan in chat 1.1 (Maintainer, 7 Dec 2026): Codex's `update_plan` tool is
/// opt-in (`tools.update_plan.enabled`, default off since 31 Aug 2026). Every
/// Codex thread turns it on, so the agent's plan reaches the conversation.
pub(crate) fn enable_codex_plan_tool(parameters: &mut Value) {
    if !parameters["config"].is_object() { parameters["config"] = json!({}); }
    parameters["config"]["tools.update_plan.enabled"] = json!(true);
}

/// Codex: its read-only profile, never asking to go beyond it, so a command
/// reads and nothing writes.
pub(crate) fn restrict_codex_coordinator(parameters: &mut Value) {
    parameters["permissions"] = json!(":read-only");
    parameters["approvalPolicy"] = json!("never");
    parameters["approvalsReviewer"] = json!("user");
}

/// Codex: the compaction limit, and no sub-agents of Codex's own: helpers are
/// Missions agents. The instructions go with the turn (`codex::instructions`),
/// beside the person's own `developer_instructions`, which Codex reads itself.
pub(crate) fn apply_coordinator_to_codex(parameters: &mut Value, turn: &CoordinatorTurn) {
    if !parameters["config"].is_object() { parameters["config"] = json!({}); }
    parameters["config"]["features.multi_agent"] = json!(false);
    if let Some(window) = turn.compact_window_tokens {
        parameters["config"]["model_auto_compact_token_limit"] =
            json!(crate::provider_routes::codex_home::auto_compact_token_limit(window));
    }
}

#[cfg(test)]
#[path = "native_plans_coordinator_tests.rs"]
mod coordinator_turn_tests;
#[cfg(test)]
#[path = "native_plans_plan_tool_tests.rs"]
mod plan_tool_tests;
