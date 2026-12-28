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

/// Every agent the app's tools reach may put an emoji under the person's
/// message. One that asks before each tool is answered by the runtime
/// (`reaction_requests`), so no question about an emoji reaches the person.
/// Suggesting a task has no such answer: it stays with the two that never ask.
pub fn suggests_tasks(harness_id: &str) -> bool {
    matches!(harness_id, "codex" | "claude-code")
}

/// What a thread started with never changes: its file is read once.
pub type ThreadsRead = std::sync::Mutex<std::collections::HashMap<String, bool>>;

/// Whether a stored Codex thread was started without the reaction tool. Codex
/// fixes a thread's own tools when it starts, on the first line of its file.
/// `false` also when that cannot be read: the thread is then left as it is.
pub fn missing_from_thread(read: &ThreadsRead, home: &std::path::Path, thread: &str) -> bool {
    if let Some(known) = read.lock().ok().and_then(|read| read.get(thread).copied()) {
        return known;
    }
    let Some(tools) = codevalanche_conversations::archive::cli_copies::codex_thread_tools(home, thread) else { return false };
    let missing = !tools.iter().any(|name| name == TOOL);
    if let Ok(mut read) = read.lock() {
        read.insert(thread.to_owned(), missing);
    }
    missing
}

/// The same for the thread a run opens, when its Codex takes a server then.
pub fn late_for_codex(read: &ThreadsRead, version: Option<String>, home: impl FnOnce() -> Option<std::path::PathBuf>, thread: &str) -> bool {
    // The first Codex seen to take a server when it opens a stored thread.
    version.and_then(|version| crate::commands::authorities::cli_update::compare_versions(&version, "0.179.0"))
        .is_some_and(|order| !order.is_lt())
        && home().is_some_and(|home| missing_from_thread(read, &home, thread))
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
    fn task_suggestions_stay_with_the_agents_that_ask_nothing() {
        assert!(suggests_tasks("codex") && suggests_tasks("claude-code"));
        for other in ["gemini-cli", "acp", "pi", "opencode", ""] {
            assert!(!suggests_tasks(other), "{other}");
        }
    }
    /// 27 Dec 2026: a Codex conversation started before the tool existed said
    /// it had no way to react.
    #[test]
    fn a_codex_thread_started_without_the_tool_is_recognised() {
        let home = tempfile::tempdir().unwrap();
        let day = home.path().join("sessions/2026/12/23");
        std::fs::create_dir_all(&day).unwrap();
        let write = |id: &str, tools: Value| {
            let head = json!({"type":"session_meta","payload":{"id":id,"dynamic_tools":tools}});
            std::fs::write(day.join(format!("rollout-2026-12-23T09-40-00-{id}.jsonl")), format!("{head}\n{{}}\n")).unwrap();
        };
        let (old, new, absent) = ("01a2a1d8-0000-7000-8000-000000000001", "01a2a1d8-0000-7000-8000-000000000002", "01a2a1d8-0000-7000-8000-000000000003");
        write(old, json!([{"name":"browser_open"}]));
        write(new, json!([{"name":"browser_open"},{"name":TOOL}]));
        let read = ThreadsRead::default();
        assert!(missing_from_thread(&read, home.path(), old));
        assert!(!missing_from_thread(&read, home.path(), new));
        assert!(!missing_from_thread(&read, home.path(), absent), "an unread thread is left as it is");
    }
}
