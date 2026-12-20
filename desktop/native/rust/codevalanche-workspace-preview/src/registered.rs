//! A Preview of a project nested inside the registered workspace folder.
use codevalanche_workspace_web_core::{workspace_root, ProjectsError, WebResult};
use serde_json::Value;
use std::{borrow::Cow, fs, path::PathBuf};

impl super::Entry {
    /// Studio controls the registered workspace. A tool explicitly targeting
    /// a nested project may neither borrow nor stop a sibling's active server.
    pub(super) fn check_folder(&self, m: &Value) -> WebResult<()> {
        if self.registered != registered_root(m)?
            || (m.get(REGISTERED_ROOT_DIR).is_some()
                && self.root != workspace_root(m)?
                && matches!(
                    self.session["status"].as_str(),
                    Some("installing" | "starting" | "running")
                ))
        {
            return Err(ProjectsError::new(
                409,
                "folder_replaced",
                "Codevalanche workspace root identity changed.",
            ));
        }
        Ok(())
    }
}

/// Native agent tools may preview one project nested inside the registered
/// workspace folder (a monorepo `web/`). They put that project in `rootDir`
/// and keep the registered folder under this key: logs, metadata and root
/// admission stay with the registered workspace, only the runtime moves.
/// Registry manifests never carry it (their fields are an allow-list), and a
/// forged value fails the registry's own root check.
pub const REGISTERED_ROOT_DIR: &str = "codevalanchePreviewRegisteredRootDir";
pub(crate) fn registered_manifest(m: &Value) -> Cow<'_, Value> {
    match m.get(REGISTERED_ROOT_DIR) {
        None => Cow::Borrowed(m),
        Some(root) => {
            let mut registered = m.clone();
            registered["rootDir"] = root.clone();
            if let Some(fields) = registered.as_object_mut() {
                fields.remove(REGISTERED_ROOT_DIR);
            }
            Cow::Owned(registered)
        }
    }
}
pub(crate) fn registered_root(m: &Value) -> WebResult<PathBuf> {
    workspace_root(&registered_manifest(m))
}
/// The folder a launch runs. A nested project must physically resolve inside
/// the registered folder (links and junctions resolved).
pub(crate) fn runtime_root(m: &Value) -> WebResult<PathBuf> {
    let root = workspace_root(m)?;
    if m.get(REGISTERED_ROOT_DIR).is_some() {
        let registered = fs::canonicalize(registered_root(m)?);
        let project = fs::canonicalize(&root);
        if !matches!((&registered, &project), (Ok(r), Ok(p)) if p.starts_with(r)) {
            return Err(ProjectsError::new(
                409,
                "preview_project_outside_workspace",
                "The preview project folder is not inside this workspace.",
            ));
        }
    }
    Ok(root)
}
