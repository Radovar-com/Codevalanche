use super::*;

/// Plan in chat 1.1 (Maintainer, 7 Dec 2026): Codex's `update_plan` has been
/// opt-in since 31 Aug 2026; every Codex route turns it on, not only the
/// local models, so the plan reaches the conversation.
#[test]
fn an_ordinary_codex_thread_config_turns_the_plan_tool_on() {
    let mut parameters = json!({"cwd": "C:/w", "model": "gpt-5.5"});
    enable_codex_plan_tool(&mut parameters);
    assert_eq!(parameters["config"]["tools.update_plan.enabled"], json!(true));
    let mut managed = json!({"config": {"model_provider": "codevalanche"}});
    enable_codex_plan_tool(&mut managed);
    assert_eq!(managed["config"]["model_provider"], "codevalanche", "the route's own config stays");
    assert_eq!(managed["config"]["tools.update_plan.enabled"], json!(true));
}
