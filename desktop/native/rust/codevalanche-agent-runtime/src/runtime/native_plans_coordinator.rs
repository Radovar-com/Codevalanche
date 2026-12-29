//! How a Coordinator's turn changes what Codex and Claude are started with.
use super::*;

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
