//! L5h: what the Codex plan owes a managed local engine run before the
//! harness is spawned (`refuseIfLocalContextTooSmall`, and the prompt estimate
//! the prefill wait is worded with). The budget itself is
//! `provider_routes::codex_budget`.
use crate::{
    error::AgentError,
    ports::ModelReservation,
    provider_routes::codex_budget::{self, RefusalInput},
};
use serde_json::{json, Value};

fn tool_definitions(dynamic_tools: &[Value]) -> String {
    if dynamic_tools.is_empty() {
        String::new()
    } else {
        codevalanche_projects::fs::json_stringify(&Value::Array(dynamic_tools.to_vec()), false)
    }
}

/// `refuseIfLocalContextTooSmall`: after the model is ready and still before the
/// app-server is spawned, a prompt that cannot fit the window the engine loaded
/// is refused with both numbers on the calibrated baseline and newer builds.
/// Older or unknown versions only get an advisory estimate. `/compact`
/// carries no prompt of its own.
pub fn context_refusal(
    model: &dyn ModelReservation,
    runtime_version: Option<&str>,
    input: &Value,
    dynamic_tools: &[Value],
    compact: bool,
    run_id: &str,
) -> Result<(), AgentError> {
    let Some(context) = model.local_engine_context().filter(|_| !compact) else { return Ok(()) };
    let tools = tool_definitions(dynamic_tools);
    let Some(verdict) = codex_budget::describe_refusal(&RefusalInput {
        effective_window_tokens: context.effective_window_tokens,
        max_window_tokens: context.max_window_tokens,
        display_prompt: input["displayPrompt"].as_str().unwrap_or(""),
        injected_instructions: "",
        dynamic_tool_definitions: &tools,
        model_label: &context.model_label,
    }) else {
        return Ok(());
    };
    if !codex_budget::is_calibrated_for(runtime_version) {
        super::run_trace::trace(
            run_id,
            "local_context.estimate_advisory",
            json!({"code": verdict.code, "cliVersion": runtime_version, "calibratedCliVersion": codex_budget::CALIBRATED_CLI_VERSION}),
        );
        return Ok(());
    }
    Err(AgentError::new(409, &verdict.code, &verdict.message))
}

/// The prompt estimate the prefill wait names (`estimateCodexLocalPromptTokens(
/// modelPrompt, "", tools)`); only a managed local run waits that way.
pub fn prefill_prompt_tokens(model: &dyn ModelReservation, prompt: &str, dynamic_tools: &[Value]) -> Option<u64> {
    model.local_engine_context()?;
    Some(codex_budget::estimate_prompt_tokens(prompt, "", &tool_definitions(dynamic_tools)))
}
