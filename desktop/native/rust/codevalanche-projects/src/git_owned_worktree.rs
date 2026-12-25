use super::{create_owned_worktree, error, remove_worktree_at, settings_owner, sha256, validation, ProjectsContext, ProjectsResult};
use serde_json::Value;
use std::{collections::BTreeMap, path::{Path, PathBuf}};

pub fn owned_worktree_path(ctx: &ProjectsContext, m: &Value, conversation: &str) -> PathBuf {
    let project = sha256(&format!("{}\0{}\0{}", ctx.tenant_id, ctx.owner_id, m["id"].as_str().unwrap_or("")));
    let agent = sha256(conversation);
    ctx.profile_dir.join("worktrees").join(&project[..12]).join(&agent[..12])
}

/// Missions' new copies live outside the repository. Legacy copies keep the
/// original entry point. Removal here can never request discard/force.
pub fn handle_owned_worktree_in(ctx: &ProjectsContext, m: &Value, repo: &Path, conversation: &str, body: &Value) -> ProjectsResult<Value> {
    handle_owned_worktree_in_with_settings(ctx, m, repo, conversation, body, None)
}

/// Create or reuse an owned checkout with its Git settings selected by the native host.
pub fn handle_owned_worktree_in_with_settings(
    ctx: &ProjectsContext,
    m: &Value,
    repo: &Path,
    conversation: &str,
    body: &Value,
    settings_path: Option<&str>,
) -> ProjectsResult<Value> {
    let place = ctx.root(m)?;
    validation::validate("POST", &BTreeMap::new(), body)?;
    let repo = repo.canonicalize()?;
    let path = owned_worktree_path(ctx, m, conversation);
    match body["action"].as_str() {
        Some("worktree-create") => create_owned_worktree(m, &repo, &place, body, Some(&path), || {
            settings_owner::settings_from_path(ctx, m, settings_path)
        }),
        Some("worktree-remove") => {
            if body["worktreePath"].as_str().map(Path::new) != Some(path.as_path()) || body["discardChanges"] == true {
                return Err(error("worktree_target_invalid", "The retained checkout does not match its owner."));
            }
            remove_worktree_at(&repo, &place, body, path.parent())
        }
        _ => Err(error("action_invalid", "Only checkout creation and unchanged removal are supported.")),
    }
}
