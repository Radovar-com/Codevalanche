//! CONTRACT-rust (n10-NATIV, Maintainer, 15 Nov 2026): the Rust half of the
//! "Maintainer rules" contract suite, beside CONTRACT-ui
//! (`npm run test:maintainer-rules`). Each test is one of Maintainer's rules, named
//! after it, and guards it where the runtime decides: what the app answers
//! by itself, which card the owner sees, and what reaches the CLI.
//!
//! `cargo test -p codevalanche-agent-runtime --lib n10_maintainer_rules` runs
//! this half; `scripts/maintainer-rules-check.ps1` runs every half.
//! The other crates' rules: `codevalanche-missions` (checks, agent count,
//! effort and model of an agent, money), `codevalanche-agent-process` (Stop)
//! and `src-tauri` (full access in a project with an authorized folder).

use serde_json::{json, Value};

use crate::runtime::native_controls::{approval_response, codex_approval_card, CODEX_MCP_ELICITATION};

/// What an agent asks for, as Claude Code and Codex send it: (protocol, method, params).
fn asks(command: &str) -> [(&'static str, &'static str, Value); 2] {
    [
        ("claude", "can_use_tool", json!({"tool_name": "Bash", "input": {"command": command}})),
        ("codex", "item/commandExecution/requestApproval", json!({"command": command})),
    ]
}

/// Whether `answer` lets the CLI go ahead, in its own protocol's words.
fn allows(protocol: &str, answer: &Value) -> bool {
    match protocol {
        "claude" => answer["behavior"] == "allow",
        _ => matches!(answer["decision"].as_str(), Some("accept" | "acceptForSession")) || answer["action"] == "accept",
    }
}

/// Everything a CLI on full access runs without asking: an ordinary
/// command, a push, a publish, a delete outside the project, a stored
/// credential, a harness MCP tool and a Codex MCP tool call.
fn every_kind_of_ask() -> Vec<(&'static str, &'static str, Value)> {
    let mut all = vec![];
    for command in ["npm test", "git push origin main", "npm publish", "cargo publish", "gh pr create --fill", "rm -rf /home/other/project", "gh auth token"] {
        all.extend(asks(command));
    }
    all.push(("claude", "can_use_tool", json!({"tool_name": "mcp__github__push_files", "input": {"repo": "x"}})));
    all.push(("codex", CODEX_MCP_ELICITATION, json!({"serverName": "github", "_meta": {"codex_approval_kind": "mcp_tool_call"}})));
    all
}

/// Rule: in a project with an authorized folder the Coordinator and every
/// agent run full access in their own tool. On full access the app answers
/// "allow" to whatever the harness still asks (the run's real path:
/// `tests/n10_p02_push_as_in_the_cli.rs`, `tests/n10_s30_0016_publish_refused.rs`),
/// as the CLI on full would not ask; Claude Code gets exactly
/// `--permission-mode bypassPermissions`. (The choice of full for such a
/// project: src-tauri, `n10_maintainer_rules_full_in_authorized_folders`.)
#[test]
fn n10_maintainer_rules_full_in_authorized_folders() {
    for (protocol, method, params) in every_kind_of_ask() {
        let answer = approval_response(protocol, method, &params, "auto");
        assert!(allows(protocol, &answer), "full access: the app's answer lets the CLI go ahead: {protocol} {params} -> {answer}");
    }
    let args = codevalanche_claude_adapter::build_args(&json!({"model": "m", "permissionMode": "bypassPermissions", "repositorySettingsTrusted": true})).unwrap();
    let mode: Vec<&[String]> = args.windows(2).filter(|w| w[0] == "--permission-mode").collect();
    assert_eq!(mode.len(), 1, "one mode flag: {args:?}");
    assert_eq!(mode[0][1], "bypassPermissions", "{args:?}");
    assert!(!args.iter().any(|a| a == "--disallowedTools"), "full access strips no tool: {args:?}");
}

/// Rule: on full access a push and a publish run with no card, as in the
/// CLI; in a mode that asks, the card is the harness's ordinary one, and the
/// person's "No" and "Yes" reach the CLI as they are (the run's real path,
/// with a real remote: `tests/n10_p02_push_as_in_the_cli.rs`).
#[test]
fn n10_maintainer_rules_push_and_publish_without_card_on_full() {
    for command in ["git push origin main", "git push --force-with-lease", "npm publish", "pnpm publish", "cargo publish", "gh release create v1", "gh pr merge 3"] {
        for (protocol, method, params) in asks(command) {
            assert!(allows(protocol, &approval_response(protocol, method, &params, "auto")), "{protocol}: `{command}` on full");
            assert!(!allows(protocol, &approval_response(protocol, method, &params, "deny")), "{protocol}: `{command}`: a No is the CLI's no");
            let session = approval_response(protocol, method, &params, "batch");
            assert!(allows(protocol, &session), "{protocol}: `{command}`: \"for the session\" is the CLI's own, never cut to once: {session}");
        }
    }
}

/// Rule: no extra cards. The app's own gates and its owner card are deleted
/// (B1-curat, B2-curat 0003b); the card the owner sees in a mode that asks is
/// the harness's own, unchanged (its "allow always" too), and an answer is
/// the CLI's own answer.
#[test]
fn n10_maintainer_rules_no_extra_cards() {
    let ask = json!({"serverName": "github", "message": "Run push_files?", "_meta": {"codex_approval_kind": "mcp_tool_call", "persist": ["session", "always"]}});
    let (_, card) = codex_approval_card("codex", CODEX_MCP_ELICITATION, &ask, &json!("/work"));
    assert_eq!(card.get("ownerApproval"), None, "{card}");
    assert_eq!(card["allowAlways"], json!({"scope": "persistent"}), "Codex's own remember choice: {card}");
    assert_eq!(approval_response("codex", CODEX_MCP_ELICITATION, &ask, "deny"), json!({"action": "decline", "content": null}));
}

/// Rule: never force or lower an agent's reasoning effort. The effort
/// chosen reaches Claude Code as it is, whatever its name.
#[test]
fn n10_maintainer_rules_no_effort_override() {
    for effort in ["low", "medium", "high", "xhigh", "max", "custom-effort-7"] {
        for mode in ["bypassPermissions", "default"] {
            let args = codevalanche_claude_adapter::build_args(&json!({"model": "claude-opus-5-5", "permissionMode": mode, "reasoningEffort": effort, "repositorySettingsTrusted": true})).unwrap();
            let given: Vec<&str> = args.windows(2).filter(|w| w[0] == "--effort").map(|w| w[1].as_str()).collect();
            assert_eq!(given, [effort], "{mode}: {args:?}");
        }
    }
    let args = codevalanche_claude_adapter::build_args(&json!({"model": "claude-opus-5-5", "permissionMode": "default", "repositorySettingsTrusted": true})).unwrap();
    assert!(!args.iter().any(|a| a == "--effort"), "no effort chosen: the CLI's own default, none forced: {args:?}");
}
