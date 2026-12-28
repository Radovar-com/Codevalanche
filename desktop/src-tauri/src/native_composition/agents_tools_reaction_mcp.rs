//! The bridge that carries the reaction tool on its own.
use super::*;

/// The reaction tool alone, for an agent the run's other tools do not reach
/// this way: a Codex thread started before the tool existed, and Pi.
pub fn reaction_mcp(env: &ToolEnv, ctx: &AgentContext, scope: &RunScope, run_id: &str, choice: &ModelChoice) -> Option<McpPrimitives> {
    if !Offer::resolve(env, scope, Some(choice)).reactions {
        return None;
    }
    let offer = Offer { reactions: true, ..Offer::default() };
    let executable = bridge_path().filter(|path| path.is_file())?;
    let options = bridge_flags(env, offer, Harness::Gemini, RunOptions::new(private_base(env)?, executable, run_id));
    let actor = Some((ctx.clone(), (choice.clone(), false)));
    Some(McpPrimitives { options, callback: mcp_handler(env.clone(), actor, scope.clone(), run_id.into(), offer, None) })
}
/// `resolveCodevalancheDesktopClaudePermissionPrivateRoot`: the profile's
/// `harness-private`; without a profile there is no bridge.
pub(super) fn private_base(env: &ToolEnv) -> Option<PathBuf> {
    let profile = env.user_data.as_ref()?.to_string_lossy().into_owned();
    let environment = HashMap::from([("CODEVALANCHE_DESKTOP_USER_DATA_DIR".to_owned(), profile)]);
    codevalanche_claude_permission_bridge::host::ensure_private_root(&environment)
}
