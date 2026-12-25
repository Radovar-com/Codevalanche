//! Native model selection, recovery and local Claude launch policy.
use super::{coordinator_turn, text, AgentError, AgentResult, ClaudeFacts, Continuity,
    ConversationFacts, ModelReservation, NativeToolRequest};
use serde_json::json;

pub(super) fn launch_model(value: &str) -> Option<&str> {
    let bare = value
        .split_once(':')
        .map(|(_, b)| b)
        .unwrap_or(value)
        .trim();
    if bare.is_empty() || bare.eq_ignore_ascii_case("codevalanche-harness-default") {
        None
    } else {
        Some(value)
    }
}

/// Leave the harness and its compaction reserve intact. Four 8 KiB
/// results, JSON envelopes and a 1,536-unit summary cost up to 9,958
/// units in the ASCII estimate. The 10,400 allowance also covers short
/// questions. A longer prompt must fit alongside the reads.
fn local_tool_output(window: u64, reserved: u64, prompt: &str) -> AgentResult<u64> {
    const BASE: u64 = 15_000 + 13_000;
    const READ_BUDGET: u64 = 10_400;
    const SUMMARY_AND_READS: u64 = 9_958;
    const SUMMARY_OUTPUT: u64 = 1_536;
    let initial = (prompt.len() as u64).div_ceil(4);
    let input = READ_BUDGET.max(SUMMARY_AND_READS + initial);
    let output = reserved.min(window.saturating_sub(BASE + input));
    let required = BASE + input + SUMMARY_OUTPUT;
    if output < SUMMARY_OUTPUT {
        return Err(AgentError::new(
            409,
            "local_engine_context_too_small_for_claude_code",
            format!("The local model is loaded with {window} tokens. Claude Code needs an estimated {required} or more for this prompt and repeated tool use. Load a larger context window or choose another model."),
        ));
    }
    Ok(output)
}

pub(super) fn claude_options(
    native: &ClaudeFacts,
    session: &str,
    resume: bool,
    tool_output: Option<u64>,
) -> serde_json::Value {
    let mut options = json!({
        "model": native.wire_model,
        "sessionId": session,
        "resume": resume,
        "streamInput": true,
        "replayUserMessages": native.replay_user_messages,
        "repositorySettingsTrusted": native.repository_settings_trusted,
        "extraArgs": native.extra_args,
        "permissionPromptTool": "stdio",
        "preAllowedTools": native.pre_allowed_tools,
        "skipReasoningValidation": !native.accepts_effort
    });
    if let Some(output) = tool_output {
        options["localToolOutputLimit"] = json!(output);
    }
    options
}

impl ConversationFacts {
    /// A later Send may carry over the verified conversation without asking
    /// either harness to replay its oversized native history. Never retry a turn.
    pub(super) fn recover_local_history(&mut self, request: &NativeToolRequest) {
        let limit = &self.history["localBodyLimit"];
        let dest = &limit["destination"];
        let prompt = text(&request.input["prompt"]);
        if self.choice.driver_id != crate::provider_routes::engine::DRIVER_ID
            || limit["modelId"] != self.choice.model_id
            || self.fork.is_some() || prompt.trim().is_empty()
            || dest["driverId"] != self.choice.driver_id
            || dest["harnessId"] != self.choice.harness_id
            || dest["connectionId"] != self.choice.connection_id
            || text(&limit["runId"]).is_empty() || limit["runId"] == request.run_id
            || request.quota_replay.is_some() || request.user_question_resume.is_some()
            || request.policy_context["requireFullConversationContext"] == true
            || super::super::harness_turns::is_harness_turn_input(&request.input)
            || super::super::plan_stores::handoff_history::is_command(prompt)
            || super::super::plan_stores::handoff_history::is_command(text(&request.input["displayPrompt"]))
            || coordinator_turn(&request.input).is_some()
        {
            return;
        }
        let matches = |id: &str| limit["nativeSessionKey"].is_null()
            || limit["nativeSessionKey"] == super::super::native_plans_context::session_key(id);
        match &self.continuity {
            Continuity::ClaudeResume { session_id } if matches(session_id) => {
                self.continuity = Continuity::ClaudeStart {
                    session_id: super::super::plan_stores::claude_sessions::new_session_id(),
                };
            }
            Continuity::CodexResume { thread_id } if matches(thread_id) => {
                self.continuity = Continuity::Fresh;
            }
            Continuity::ClaudeStart { .. } | Continuity::Fresh => {}
            _ => return,
        }
        self.history["localBodyRecovery"] = json!(true);
    }
}

pub(super) fn prepare_local_claude(
    model: &dyn ModelReservation,
    native: &mut ClaudeFacts,
    prompt: &str,
) -> AgentResult<Option<u64>> {
    let mut tool_output = None;
    let facts = model.facts();
    use crate::provider_routes::launch::{route_of, Route};
    if facts.choice.driver_id == crate::provider_routes::engine::DRIVER_ID
        && native.restricted_voice_instructions.is_none()
    {
        if let Some(window) = model.local_engine_context().and_then(|c| c.effective_window_tokens) {
            let material = model.planned_launch(&[])?;
            if let Some(output) = material.environment.get("CLAUDE_CODE_MAX_OUTPUT_TOKENS")
                .and_then(|s| s.parse::<u64>().ok())
            {
                tool_output = Some(local_tool_output(window, output, prompt)?);
            }
        }
    }
    // WebSearch needs a provider-side search service. Local model
    // routes cannot produce the server's search result blocks.
    if matches!(route_of(&facts.choice.harness_id, &facts.choice.driver_id),
        Some(Route::Local(_) | Route::Engine))
    {
        native.extra_args.extend(["--disallowedTools".into(), "WebSearch".into()]);
    }
    Ok(tool_output)
}
