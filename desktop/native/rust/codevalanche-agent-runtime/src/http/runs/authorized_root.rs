//! `resolveCodevalancheDesktopAuthorizedWorkspaceRoot`
//! (`lib/desktop/codevalancheDesktopAgentWorkspaceAuthorization.ts`) for the
//! run routes: bind a root to its registered workspace and apply that
//! workspace's current policy for `agent.run`.
//!
//! A `workspaceId` that names a registered project is the KEY: the answer is
//! that ONE manifest's (registration, physical root binding, tenant and
//! policy) or its refusal -- never another project registered on the same
//! folder (9 Nov 2026, ui-1141: several projects may share a folder, each
//! works by its own id; the folder is only a property). Only an id the
//! registry does not know (absent, stale or a retired placeholder) falls
//! through to the root-only resolution over the registry (the shared
//! metadata resolver).
use crate::{
    http::{metadata::dispatcher::resolve_workspace, RequestLease},
    projection::js_trim,
    AgentContext,
};
use serde_json::Value;

pub struct AuthorizedRoot {
    pub workspace_id: String,
    /// The registered root as the incumbent returns it (`path.resolve(rootDir)`).
    pub workspace_root: String,
    pub manifest: Value,
}

fn registered_root(manifest: &Value, fallback: &str) -> String {
    manifest["rootDir"]
        .as_str()
        .map(js_trim)
        .filter(|root| !root.is_empty() && std::path::Path::new(root).is_absolute())
        .unwrap_or(fallback)
        .to_owned()
}

fn plain_absolute(root: &str) -> bool {
    !(root.starts_with("//") || root.starts_with("\\\\") || root.starts_with("/\\") || root.starts_with("\\/"))
        && std::path::Path::new(root).is_absolute()
}

/// The direct, one-manifest resolution for a named workspace.
fn direct(ctx: &AgentContext, root: &str, workspace_id: &str, lease: &dyn RequestLease) -> Option<AuthorizedRoot> {
    let requested_root = js_trim(root);
    if lease.assert_current().is_err() || !plain_absolute(requested_root) {
        return None;
    }
    let requested = std::fs::canonicalize(requested_root).ok()?;
    let manifest = codevalanche_projects::registry::get(&ctx.projects, workspace_id).ok()?;
    if manifest["id"] != workspace_id
        || ctx.projects.root(&manifest).ok()? != requested
        || ctx.projects.authorize_workspace(&manifest, "agent.run").is_err()
        || lease.assert_current().is_err()
    {
        return None;
    }
    let fallback = requested.to_string_lossy().into_owned();
    Some(AuthorizedRoot {
        workspace_id: workspace_id.to_owned(),
        workspace_root: registered_root(&manifest, &fallback),
        manifest,
    })
}

/// Every refusal is the incumbent's code, answered by its route as 403.
pub fn resolve(
    ctx: &AgentContext,
    root: &str,
    workspace_id: Option<&str>,
    lease: &dyn RequestLease,
) -> Result<AuthorizedRoot, &'static str> {
    if let Some(id) = workspace_id.map(js_trim).filter(|id| !id.is_empty()) {
        if let Some(found) = direct(ctx, root, id, lease) {
            return Ok(found);
        }
        if codevalanche_projects::registry::get(&ctx.projects, id).is_ok_and(|manifest| manifest["id"] == id) {
            return Err("workspace_root_not_authorized");
        }
    }
    let resolved = resolve_workspace(ctx, root, "agent.run", lease)?;
    let id = resolved.manifest["id"].as_str().ok_or("workspace_root_not_authorized")?.to_owned();
    Ok(AuthorizedRoot {
        workspace_id: id,
        workspace_root: registered_root(&resolved.manifest, &resolved.root),
        manifest: resolved.manifest,
    })
}

/// `BROWSER_WORKSPACE_POLICY_HEADER`: a request from the browser bridge is held
/// to the app-private-root policy (`isCurrentCodevalancheBrowserWorkspaceRootAllowed`),
/// which has no native owner yet, so such a request is declined to the incumbent.
pub fn browser_policy(request: &crate::http::AgentRequest) -> bool {
    request
        .headers
        .iter()
        .any(|(name, value)| name.eq_ignore_ascii_case("x-browser-workspace-policy") && value == "1")
}
