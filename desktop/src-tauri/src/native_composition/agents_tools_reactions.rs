//! Emoji reactions in a native run (`codevalanche_conversations::reactions`):
//! the agent's `codevalanche_react`, and the line that tells the next turn
//! what the person reacted to. The person's reaction starts no turn.
use codevalanche_agent_runtime::{
    runtime::{NativeToolRequest, RunScope},
    workspace::queue_coalesce::VOICE_TURN_CLOSE,
    AgentContext,
};
use codevalanche_conversations::reactions;
use serde_json::{json, Value};

pub const TOOL: &str = "codevalanche_react";

/// Codex runs the app's tools without a question and Claude Code is told this
/// one needs none. Any other harness would ask the person to approve an emoji.
pub fn offered(harness_id: &str) -> bool {
    matches!(harness_id, "codex" | "claude-code")
}

/// Node-shaped `{ ok }` / `{ ok: false, error }`.
pub fn execute(ctx: &AgentContext, scope: &RunScope, run_id: &str, arguments: &Value) -> Value {
    let store = super::agents_owners_preparers::store(ctx);
    let name = arguments["emoji"].as_str().unwrap_or("");
    match reactions::react_as_agent(&store, &scope.workspace_id, &scope.conversation_id, run_id, name) {
        Ok(()) => json!({"ok":true}),
        Err(error) => json!({"ok":false,"error":error.message}),
    }
}
pub fn codex(result: &Value) -> Value {
    json!({"success":result["ok"] == true,"contentItems":[{"type":"inputText","text":result.to_string()}]})
}
pub fn mcp(result: &Value) -> Value {
    let mut out = json!({"content":[{"type":"text","text":result.to_string()}]});
    if result["ok"] != true {
        out["isError"] = json!(true);
    }
    out
}

/// The turn's input with the note before the model's prompt; the words the
/// chat shows stay as typed. `None` (the usual case) leaves the turn alone,
/// and so does any failure: a reaction never holds up a message.
pub fn prepare(ctx: &AgentContext, scope: &RunScope, request: &NativeToolRequest) -> Option<Value> {
    if request.user_question_resume.is_some() || !takes_note(&request.input) {
        return None;
    }
    // Google's consumer terms: Antigravity gets only what the person typed.
    if codevalanche_agent_runtime::acp_connections::restricted_antigravity_choice(&ctx.projects.profile_dir, &request.input["modelChoice"]) {
        return None;
    }
    let store = super::agents_owners_preparers::store(ctx);
    let note = reactions::take_note(&store, &scope.workspace_id, &scope.conversation_id, &request.run_id).ok().flatten()?;
    Some(with_note(&request.input, &note))
}
/// The turn of `run_id` was refused before any model read it: its note is
/// said again on the person's retry. A failure here only loses that line.
pub fn give_back(ctx: &AgentContext, scope: &RunScope, run_id: &str) {
    let store = super::agents_owners_preparers::store(ctx);
    let _ = reactions::give_back_note(&store, &scope.workspace_id, &scope.conversation_id, run_id);
}
/// A command must stay the first word. A spoken turn's words also choose how
/// the answer is spoken, so its reactions wait for the next written one. A
/// turn the CLI opened by itself is adopted and its prompt is never written to
/// the model (`native_plans_handoff`), so its reactions wait too.
fn takes_note(input: &Value) -> bool {
    if codevalanche_agent_runtime::runtime::harness_turns::is_harness_turn_input(input) {
        return false;
    }
    input["prompt"].as_str().is_some_and(|p| !p.trim().is_empty() && !p.trim_start().starts_with('/') && !p.ends_with(VOICE_TURN_CLOSE))
}
fn with_note(input: &Value, note: &str) -> Value {
    let mut out = input.clone();
    if !out["displayPrompt"].is_string() {
        out["displayPrompt"] = input["prompt"].clone();
    }
    out["prompt"] = json!(format!("{note}\n\n{}", input["prompt"].as_str().unwrap_or("")));
    out
}

/// The turn as the runtime prepares it: the person's reactions, then Missions.
pub fn prepare_turn(ctx: &AgentContext, scope: &RunScope, request: &NativeToolRequest) -> Option<Value> {
    let Some(input) = prepare(ctx, scope, request) else {
        return super::missions::prepare(ctx, scope, request);
    };
    let request = NativeToolRequest { input, ..request.clone() };
    super::missions::prepare(ctx, scope, &request).or(Some(request.input))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_models_prompt_carries_the_note() {
        let out = with_note(&json!({"prompt":"Fix it","displayPrompt":"Fix it","mode":"write"}), "[note]");
        assert_eq!(out, json!({"prompt":"[note]\n\nFix it","displayPrompt":"Fix it","mode":"write"}));
        // Without display words of their own, the typed ones are kept for the chat and Missions.
        assert_eq!(with_note(&json!({"prompt":"Fix it"}), "[note]")["displayPrompt"], "Fix it");
    }
    #[test]
    fn commands_spoken_turns_and_empty_turns_are_left_alone() {
        assert!(takes_note(&json!({"prompt":"Fix it"})));
        for prompt in ["/compact", "  /review", " ", ""] {
            assert!(!takes_note(&json!({"prompt":prompt})), "{prompt:?}");
        }
        assert!(!takes_note(&json!({"prompt":format!("Hello{VOICE_TURN_CLOSE}")})));
        assert!(!takes_note(&json!({})));
    }
    /// interfata-1: a turn Claude Code opened by itself (a background command
    /// ended) is adopted and its prompt is never written to the model, so it
    /// must leave the person's reactions for their next message.
    #[test]
    fn a_turn_the_cli_opened_itself_leaves_the_reactions_for_the_next_message() {
        use codevalanche_agent_runtime::runtime::harness_turns::{is_harness_turn_input, HARNESS_TURN_INPUT_FIELD};
        let mut input = json!({"prompt":"Background command finished","displayPrompt":"Background command finished"});
        input[HARNESS_TURN_INPUT_FIELD] = json!(true);
        assert!(is_harness_turn_input(&input));
        assert!(!takes_note(&input), "the note was used up by a turn whose prompt no model reads");
    }
    #[test]
    fn only_harnesses_that_do_not_ask_for_an_emoji_are_offered_it() {
        assert!(offered("codex") && offered("claude-code"));
        for other in ["gemini", "acp", "pi", "opencode", ""] {
            assert!(!offered(other), "{other}");
        }
    }
}
