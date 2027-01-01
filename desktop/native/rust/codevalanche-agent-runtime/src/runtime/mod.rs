use codevalanche_agent_control::{canonical_json, sha256_text};
use serde_json::{json, Value};

pub(crate) const RUN_NOT_FOUND: &str = "run_not_found";
pub(crate) const RUN_OWNER_POISONED: &str = "run_owner_poisoned";
pub(crate) const RUN_TERMINAL: &str = "run_terminal";
pub(crate) const TERMINAL_ERROR_PREFIX: &str = "run_terminal:";

/// Wire representation for project agents without a Studio permission selector.
/// The host independently verifies membership at execution, including on replay.
pub fn mission_permission(harness: &str) -> Option<Value> {
    matches!(harness, "acp" | "opencode" | "pi" | "deepseek-harness" | "muse")
        .then(|| json!({"contractId": harness, "value": "full", "native": {"projectAccess": "full"}}))
}

pub fn admission_identity(request_id: &str, action: &Value) -> String {
    let key=action["admissionKey"].as_str().unwrap_or("").trim_matches(|c|matches!(c,'\u{0009}'..='\u{000d}'|'\u{0020}'|'\u{00a0}'|'\u{1680}'|'\u{2000}'..='\u{200a}'|'\u{2028}'|'\u{2029}'|'\u{202f}'|'\u{205f}'|'\u{3000}'|'\u{feff}'));
    if key.is_empty() {
        return request_id.into();
    }
    let w = &action["workspace"];
    let scope = json!({"admissionKey":key,"workspaceId":w["id"],"workspaceRootRef":w["rootRef"],"conversationId":w.get("conversationId").filter(|v|v.as_str().is_some_and(|s|!s.is_empty())).unwrap_or(&Value::Null)});
    let id = format!("admission_{}", sha256_text(&canonical_json(&scope)));
    if key.starts_with("usage-limit-continuation-") {
        format!("admission_usage_limit_continuation_{id}")
    } else {
        id
    }
}

mod transitions;
mod stop_first;
mod native_final_answer;
pub use transitions::cancel_journal;

pub mod claude_failure;
mod claude_filing;
pub mod owners;
use crate::{
    kernel::WireProjection, ports::NativeAiPort, AgentContext, AgentResult, RuntimeClock,
    RuntimeStore,
};
pub use owners::*;
use std::sync::Arc;
pub struct RuntimeServices {
    pub ai: Arc<dyn NativeAiPort>,
    pub host: Arc<dyn NativeRunHost>,
    pub conversations: Arc<dyn ConversationOwner>,
    pub queue: Arc<dyn RunQueue>,
    pub plans: Arc<dyn ActorPlanOwner>,
    pub actors: Arc<dyn ActorFactory>,
    pub receipts: steer::SharedReceipts,
    pub effects: Arc<dyn NativeEffectOwner>,
    pub artifacts: Arc<dyn NativeRunArtifacts>,
    pub quota: Arc<quota::QuotaService>,
    pub materials: Arc<accepted_material::AcceptedMaterialProducer>,
}
pub struct Admission {
    pub run_id: String,
    pub replayed: bool,
    pub state: WireProjection,
}
mod admission;
use admission::OwnedRuns;
pub use admission::{AUTOMATIC_QUEUE_MARK, OWNER_ROUTE_MARK};
pub mod answer_turn;
pub mod automatic_hold;
pub struct NativeRuntime {
    pub store: Arc<RuntimeStore>,
    pub services: RuntimeServices,
    pub clock: Arc<dyn RuntimeClock>,
    owned: OwnedRuns,
    transitions: transitions::ConversationTransitions,
    stop_first: stop_first::StopFirst,
    // A legacy unkeyed Start can reuse the same request ID in two scopes.
    // Keep the identity check and initial write serialized across Starts.
    start_admission: std::sync::Mutex<()>,
    native_requests: std::sync::Mutex<std::collections::HashMap<(String, String), Value>>,
    questions: std::sync::Mutex<codevalanche_agent_control::questions::LiveQuestions>,
    /// Cards the runtime itself waits on (Astra 11's folder trust).
    harness_questions: claude_repository_trust::Waiters,
    runtime_id: String,
    operation_cache:
        std::sync::Mutex<std::collections::HashMap<String, operations::OperationCursor>>,
    steer_bindings:
        std::sync::Mutex<std::collections::HashMap<(String, String), steer::SteerBinding>>,
    /// The queue row a steered message came from, kept until the agent reads it.
    steer_sources: std::sync::Mutex<std::collections::HashMap<(String, String), Value>>,
    restart_intents: restart_intent::RestartIntents,
    startup: startup_reconciliation::StartupSlot,
    /// #152: the app's one Claude cold-start tracker (`readClaudeCliColdStartSignIn`).
    pub claude_cold_start: claude_failure::ColdStart,
    resume: background_resume::ResumeSlot,
    automatic_hold: automatic_hold::AutomaticHold,
    answer_turns: answer_turn::AnswerHook,
    /// Interrupted runs the restart-resume pass found are not a turn this
    /// restart cut (fixed facts of their journal): not read again.
    interrupted_skip: std::sync::Mutex<std::collections::HashSet<String>>,
    /// One answer per client command id (`command_receipts.rs`).
    pub command_receipts: command_receipts::CommandReceipts,
}
impl NativeRuntime {
    pub fn new(
        store: Arc<RuntimeStore>,
        services: RuntimeServices,
        clock: Arc<dyn RuntimeClock>,
    ) -> Arc<Self> {
        Arc::new(Self {
            store,
            services,
            clock,
            owned: Default::default(),
            transitions: Default::default(),
            stop_first: Default::default(),
            start_admission: Default::default(),
            native_requests: Default::default(),
            questions: Default::default(),
            harness_questions: Default::default(),
            runtime_id: operations::runtime_id(),
            operation_cache: Default::default(),
            steer_bindings: Default::default(),
            steer_sources: Default::default(),
            restart_intents: Default::default(),
            startup: Default::default(),
            claude_cold_start: claude_failure::ColdStart::new(),
            resume: Default::default(),
            automatic_hold: Default::default(),
            answer_turns: Default::default(),
            interrupted_skip: Default::default(),
            command_receipts: Default::default(),
        })
    }
}

pub(crate) mod controls;
pub mod claude_repository_trust;
pub mod cancellation;
pub use cancellation::{CancelOutcome,QueuePauseOutcome};
pub mod receipts;
pub mod command_receipts;
pub mod restart_intent;
pub mod queued_steer;
mod startup_steer;
pub mod startup_reconciliation;
pub mod background_resume;
pub mod restart_resume;
pub mod run_trace;
pub mod git_poll;
pub mod turn_start_trace;
/// K9.1 (n10 A2): a run failure code and its class, in one place.
pub mod agent_failure;
pub mod failure_classes;
pub mod codex_local_plan;
pub mod codex_elicitation;
pub mod abandoned_settlement;
pub mod queue_foreign_settlement;
pub mod queue_tick_ports;
mod provider_refusal;
mod transcript;

mod cli_activity;
mod execution;
mod failed_start;
pub mod late_observations;
mod provider_notice;
mod foreground;
mod api_actions;
mod retained;
mod preview_servers;
pub mod harness_turns;
pub mod hosted_runs;
pub use execution::ExecutionStatus;

mod steer;
mod steer_withdrawal;
pub use steer_withdrawal::WITHDRAWN_KEY_PREFIX;
pub use steer::acceptance_evidence;
pub use steer::SharedReceipts;

pub mod operations;

pub mod lifecycle;
pub mod recovery;
mod workspace;

pub mod policy;

pub mod accepted_material;
pub mod diffs;
pub mod native_controls;
pub(crate) mod reaction_requests;
pub mod tool_approvals;
pub mod secret_once;
/// The key an effect owner answers a Codex `item/tool/call` with when its
/// answer is a JSON-RPC error (`{ code, message }`) rather than a result.
pub const RPC_ERROR: &str = "codevalancheRpcError";
pub mod native_plans;
pub mod native_plans_context;
pub mod native_preparers;
pub mod generated_images;
pub mod harness_choice;
pub mod fork_announcement;
pub mod plugin_launch;
pub mod plan_stores;
pub mod quota;
pub mod quota_flow;
pub mod quota_cli;
mod quota_known;
pub mod quota_owner;
pub(crate) mod text_only;
mod invocation_stop;
/// P11 (execution 36): the installed-app probe's late-event hook.
mod test_events;
