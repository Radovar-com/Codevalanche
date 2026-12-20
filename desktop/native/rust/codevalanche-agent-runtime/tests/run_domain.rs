use codevalanche_agent_runtime::runtime;
use serde_json::Value;

/// Node `readClaudeCliPermissionSuggestions(value, { projectSettingsTrusted })`
/// (F1, 22 Oct 2026): in a folder whose own Claude settings are not trusted, a
/// rule Claude Code would write into that folder is kept for the session; the
/// person's own settings are untouched. Expected values are Node's output.
#[test]
fn untrusted_project_keeps_folder_rules_for_the_session_like_node() {
    use runtime::native_controls::{
        approval_response, claude_permission_offer, claude_project_suggestions,
    };
    let input = serde_json::json!([
        {"type":"addRules","behavior":"allow","destination":"localSettings","rules":[{"toolName":"Bash","ruleContent":"npm test"}]},
        {"type":"addRules","behavior":"allow","destination":"projectSettings","rules":[{"toolName":"Read"}]},
        {"type":"addRules","behavior":"allow","destination":"userSettings","rules":[{"toolName":"WebFetch","ruleContent":"domain:example.com"}]}
    ]);
    let untrusted = claude_project_suggestions(&input, false);
    assert_eq!(
        serde_json::json!(claude_permission_offer(&untrusted)),
        serde_json::json!({"suggestions":[
            {"type":"addRules","behavior":"allow","destination":"session","rules":[{"toolName":"Bash","ruleContent":"npm test"}]},
            {"type":"addRules","behavior":"allow","destination":"session","rules":[{"toolName":"Read"}]},
            {"type":"addRules","behavior":"allow","destination":"userSettings","rules":[{"toolName":"WebFetch","ruleContent":"domain:example.com"}]}
        ],"scope":"persistent","rules":["Bash(npm test)","Read","WebFetch(domain:example.com)"]})
    );
    assert_eq!(claude_project_suggestions(&input, true), input);
    let local = serde_json::json!([input[0].clone()]);
    let offer = claude_permission_offer(&claude_project_suggestions(&local, false)).unwrap();
    assert_eq!(offer["scope"], "session");
    // The answer sent to Claude Code carries the same rewritten destination.
    let params = serde_json::json!({"tool_name":"Bash","input":{"command":"npm test"},
        "permission_suggestions":claude_project_suggestions(&local, false)});
    let answer = approval_response("claude", "Bash", &params, "batch");
    assert_eq!(answer["updatedPermissions"][0]["destination"], "session");
}

#[test]
fn codex_terminal_verdict_is_required_before_success_publication() {
    use runtime::native_controls::codex_terminal_failure;
    assert_eq!(
        codex_terminal_failure(&serde_json::json!({})),
        Some("codex_cli_turn_status_absent".into())
    );
    assert_eq!(
        codex_terminal_failure(
            &serde_json::json!({"status":"failed","error":{"message":"native refusal"}})
        ),
        Some("native refusal".into())
    );
    assert_eq!(
        codex_terminal_failure(&serde_json::json!({"status":"completed"})),
        None
    );
}

/// SPEC-DECISIONS (14 Nov 2026): the owner's words with a "Deny" reach Claude Code the way its own
/// CLI sends a rejection with feedback; every other protocol answers its bare decision, unchanged.
#[test]
fn deny_reason_reaches_claude_code_only() {
    use runtime::native_controls::{approval_response, approval_response_with_reason, deny_reason_reaches_agent};
    let params = serde_json::json!({"tool_name":"Bash","input":{"command":"rm -rf build"}});
    let plain = approval_response("claude", "Bash", &params, "deny");
    assert_eq!(plain["behavior"], "deny");
    assert!(plain["message"].as_str().unwrap().contains("STOP what you are doing"));
    let said = approval_response_with_reason("claude", "Bash", &params, "deny", Some("  use cargo clean instead  "));
    assert_eq!(said["behavior"], "deny");
    let message = said["message"].as_str().unwrap();
    assert!(message.ends_with("To tell you how to proceed, the user said:
use cargo clean instead"), "{message}");
    // Blank words are no words.
    assert_eq!(approval_response_with_reason("claude", "Bash", &params, "deny", Some("   ")), plain);
    // A sub-agent's denial keeps its own wording and carries the words too.
    let sub = serde_json::json!({"tool_name":"Bash","input":{},"agent_id":"a1"});
    let sub_said = approval_response_with_reason("claude", "Bash", &sub, "deny", Some("not now"));
    assert!(sub_said["message"].as_str().unwrap().starts_with("Permission for this tool use was denied."));
    assert!(sub_said["message"].as_str().unwrap().ends_with("The user said:
not now"));
    // At most 1000 characters reach the agent.
    let long = "x".repeat(1500);
    let capped = approval_response_with_reason("claude", "Bash", &params, "deny", Some(&long));
    assert!(capped["message"].as_str().unwrap().ends_with(&"x".repeat(1000)));
    assert!(!capped["message"].as_str().unwrap().contains(&"x".repeat(1001)));
    // Allowing ignores any words.
    assert_eq!(approval_response_with_reason("claude", "Bash", &params, "auto", Some("why")), approval_response("claude", "Bash", &params, "auto"));
    // Codex and the others: the same bare decision with or without words.
    for (protocol, method) in [("codex", "item/commandExecution/requestApproval"), ("codex", "item/permissions/requestApproval"), ("acp", "session/request_permission"), ("zcode", "x")] {
        assert_eq!(approval_response_with_reason(protocol, method, &params, "deny", Some("why")), approval_response(protocol, method, &params, "deny"), "{protocol}");
        assert!(!deny_reason_reaches_agent(protocol), "{protocol}");
    }
    assert!(deny_reason_reaches_agent("claude"));
}
