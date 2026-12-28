//! Computer Use asks once per application and before a risky action, never per
//! tool call: its tools reach Claude Code already allowed, and only they do.
use codevalanche_claude_adapter::build_args;
use serde_json::json;

#[test]
fn the_given_tools_are_allowed_ahead_of_the_permission_prompt_and_nothing_else_is() {
    let tools = ["mcp__codevalanche_permission__computer_click", "mcp__codevalanche_permission__computer_type"];
    let args = build_args(&json!({"sessionId":"session-1","permissionPromptTool":"stdio","preAllowedTools":tools})).unwrap();
    let at = args.iter().position(|a| a == "--allowedTools").expect("the tools are not allowed");
    assert_eq!(args[at + 1..at + 5], [tools[0], tools[1], "--permission-prompt-tool", "stdio"]);
    for none in [json!([]), json!(null)] {
        let plain = build_args(&json!({"sessionId":"s","permissionPromptTool":"stdio","preAllowedTools":none})).unwrap();
        assert!(!plain.iter().any(|a| a == "--allowedTools"), "{plain:?}");
    }
}
