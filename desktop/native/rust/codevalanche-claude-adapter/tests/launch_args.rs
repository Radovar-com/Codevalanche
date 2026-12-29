//! The exact command line Claude Code is started with.
use codevalanche_claude_adapter::build_args;
use serde_json::{json, Value};

const SESSION: &str = "7a530610-d5ad-435a-a903-2cf0f63c78a9";

fn args(input: Value) -> Vec<String> {
    build_args(&input).unwrap()
}
fn has(args: &[String], pair: [&str; 2]) -> bool {
    args.windows(2).any(|w| w[0] == pair[0] && w[1] == pair[1])
}

#[test]
fn the_selected_mode_and_the_apps_own_tools_reach_claude_and_nothing_else_is_added() {
    assert_eq!(args(json!({"model":"claude-sonnet-5","sessionId":"session-1","permissionMode":"manual","mcpConfigPath":"/tmp/mcp.json","permissionPromptTool":"stdio"})), [
        "-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages",
        // A folder nobody trusted keeps its own settings unread and its MCP servers out.
        "--setting-sources", "user", "--strict-mcp-config", "--mcp-config", "/tmp/mcp.json",
        "--model", "claude-sonnet-5", "--permission-mode", "manual", "--permission-prompt-tool", "stdio", "--session-id", "session-1",
    ]);
}

#[test]
fn without_a_chosen_mode_claude_keeps_its_own_and_permissions_are_never_bypassed() {
    for mode in [Value::Null, json!(""), json!("codevalanche:harness-default")] {
        let args = args(json!({"model":"claude-opus-4-8","reasoningEffort":"high","permissionMode":mode,"message":"line one\nline two with \"quotes\" & more"}));
        for flag in ["--permission-mode", "--allow-dangerously-skip-permissions", "--dangerously-skip-permissions", "bypassPermissions"] {
            assert!(!args.iter().any(|a| a == flag), "{flag}: {args:?}");
        }
        assert!(!args.iter().any(|a| a.contains("line one")), "the message travels on stdin: {args:?}");
        assert!(has(&args, ["--effort", "high"]));
    }
    let resumed = args(json!({"model":"m","sessionId":SESSION,"resume":true}));
    assert!(has(&resumed, ["--resume", SESSION]) && !resumed.iter().any(|a| a == "--session-id"));
}

#[test]
fn strict_mcp_loads_only_the_apps_file_even_in_a_trusted_folder() {
    let strict = args(json!({"model":"m","repositorySettingsTrusted":true,"mcpConfigPath":"C:/run/mcp.json","mcpConfigMode":"strict"}));
    let at = strict.iter().position(|a| a == "--strict-mcp-config").expect("strict");
    assert_eq!(strict[at..at + 3], ["--strict-mcp-config", "--mcp-config", "C:/run/mcp.json"]);
}

/// Claude Code keeps the last `--setting-sources`: an earlier one from the
/// extra arguments must not open an untrusted folder's settings.
#[test]
fn extra_arguments_cannot_open_an_untrusted_folder() {
    let args = args(json!({"model":"m","extraArgs":["--setting-sources","user,project,local"]}));
    let last = args.iter().rposition(|a| a == "--setting-sources").unwrap();
    assert_eq!(args[last + 1], "user");
}

#[test]
fn a_voice_reply_has_no_tools_no_servers_and_no_project_settings_even_in_a_trusted_folder() {
    let args = args(json!({"model":"m","repositorySettingsTrusted":true,"restrictedVoiceDialogue":true,"mcpConfigPath":"C:/run/mcp.json",
        "permissionMode":"bypassPermissions","extraArgs":["--setting-sources","user,project,local"]}));
    assert_eq!(args.iter().filter(|a| *a == "--setting-sources").count(), 1);
    assert!(has(&args, ["--setting-sources", "user"]) && has(&args, ["--tools", ""]) && has(&args, ["--disallowedTools", "*"]));
    assert!(has(&args, ["--mcp-config", "{\"mcpServers\":{}}"]) && args.iter().any(|a| a == "--strict-mcp-config") && args.iter().any(|a| a == "--safe-mode"));
    assert!(!args.iter().any(|a| a == "C:/run/mcp.json" || a == "bypassPermissions"));
}
