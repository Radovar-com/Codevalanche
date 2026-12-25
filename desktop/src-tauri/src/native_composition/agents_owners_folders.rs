//! A run's execution context (`resolveCodevalancheDesktopRunExecutionContext`
//! -> `materializeCodevalancheWorkspaceExecutionContext`), which both CLI
//! providers read before launch: each additional folder is made absolute and
//! real, adopted as a workspace of its own (restored by its root, or created
//! as `general_code_project` named after the folder) and authorized for
//! `agent.run`; the plan then passes it as Claude's `--add-dir` and a Codex
//! runtime workspace root.
//!
//! Not yet ported, refused (never run elsewhere): a worktree environment
//! (`existing-worktree` / `new-worktree`), which moves the run's working
//! directory into another checkout.
use codevalanche_agent_runtime::{
    runtime::{NativeToolRequest, RunScope},
    AgentContext, AgentError, AgentResult,
};
use codevalanche_projects::{registry, ProjectsContext, ProjectsResult};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
};

fn js_space(c: char) -> bool {
    matches!(c, '\u{0009}'..='\u{000d}' | '\u{0020}' | '\u{00a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}')
}

/// `codevalancheExecutionPathKey`: trimmed, trailing separators dropped; a
/// drive or UNC path compares with backslashes, case-folded.
pub fn path_key(value: &str) -> String {
    let path = value.trim_matches(js_space).trim_end_matches(['\\', '/']);
    let bytes = path.as_bytes();
    let windows = (bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':') || path.starts_with("\\\\");
    if windows {
        path.replace('/', "\\").to_lowercase()
    } else {
        path.to_owned()
    }
}

/// `normalizeCodevalancheAdditionalFolderPaths`: trimmed, blanks dropped, the
/// primary root and repeats (by `path_key`) dropped, order kept.
pub fn normalize(paths: &[String], primary: Option<&str>) -> Vec<String> {
    let mut seen: Vec<String> = primary.map(path_key).into_iter().collect();
    paths
        .iter()
        .map(|path| path.trim_matches(js_space).to_owned())
        .filter(|path| {
            if path.is_empty() {
                return false;
            }
            let key = path_key(path);
            if seen.contains(&key) {
                return false;
            }
            seen.push(key);
            true
        })
        .collect()
}

fn refuse(code: &str, message: &str) -> AgentError {
    AgentError::new(409, code, message)
}
fn invalid(message: &str) -> AgentError {
    refuse("workspace_execution_context_invalid", message)
}

/// The incumbent's `canonicalDirectory`: absolute, real (symlinks resolved),
/// and a directory.
fn canonical_directory(candidate: &str) -> AgentResult<PathBuf> {
    if !Path::new(candidate).is_absolute() {
        return Err(invalid("An execution folder must be an absolute directory."));
    }
    let resolved = dunce::canonicalize(candidate).map_err(|_| refuse("ENOENT", "ENOENT: no such file or directory"))?;
    if !std::fs::metadata(&resolved).is_ok_and(|m| m.is_dir()) {
        return Err(invalid("An execution folder must exist."));
    }
    Ok(resolved)
}

/// Settings stay as they are: the incumbent adopts a run folder without
/// remembering it among the Add Project directories.
struct KeepSettings;
impl codevalanche_projects::preferences::ProjectsSettingsService for KeepSettings {
    fn remember_add_project_directory(&self, _: &ProjectsContext, _: &Path) -> ProjectsResult<()> {
        Ok(())
    }
}

/// `restoreCodevalancheWorkspaceByRootDir`, else `createCodevalancheWorkspace`
/// named after the folder (FN-1's collection POST does both by root).
fn adopt(ctx: &ProjectsContext, root: &Path) -> AgentResult<Value> {
    let name = root.file_name().map(|n| n.to_string_lossy().into_owned()).filter(|n| !n.is_empty()).unwrap_or_else(|| "Folder".into());
    let body = json!({"name":name,"templateId":"general_code_project","rootDir":root.to_string_lossy()});
    let created = registry::handle_with_services(ctx, "POST", None, &BTreeMap::new(), &body, &KeepSettings, &registry::NoScheduledProjectAuthorities)?;
    Ok(created["workspace"].clone())
}

/// The run's additional folders, materialized as the incumbent does before
/// either CLI launches. No execution context, or an empty one, adds nothing.
pub fn additional_directories(ctx: &AgentContext, scope: &RunScope, request: &NativeToolRequest) -> AgentResult<Vec<PathBuf>> {
    let execution = &request.input["executionContext"];
    let folders = execution["additionalFolderPaths"]
        .as_array()
        .map(|list| list.iter().filter_map(Value::as_str).map(str::to_owned).collect::<Vec<_>>())
        .unwrap_or_default();
    let folders = super::missions::current_folders(scope, &request.tool_call_id, &request.input)?.unwrap_or(folders);
    let environment = &execution["environment"];
    if !execution.is_object() || (environment.is_null() && folders.is_empty()) {
        return Ok(vec![]);
    }
    if !environment.is_null() {
        return Err(refuse(
            "native_execution_environment_unavailable",
            "A worktree selection for this run cannot be prepared natively yet.",
        ));
    }
    let workspace = &request.policy_context["workspace"];
    let (Some(workspace_id), Some(conversation_id)) = (
        workspace["id"].as_str().filter(|s| !s.is_empty()),
        workspace["conversationId"].as_str().filter(|s| !s.is_empty()),
    ) else {
        return Err(refuse("workspace_execution_context_admission_required", "workspace_execution_context_admission_required"));
    };
    let projects = &ctx.projects;
    let manifest = registry::read_manifest(projects, workspace_id)?;
    projects.authorize_workspace(&manifest, "workspace.read")?;
    let root_dir = manifest["rootDir"].as_str().unwrap_or("");
    let requested_root = request.input["workspaceRoot"].as_str().map(PathBuf::from).unwrap_or_else(|| scope.workspace_root.clone());
    let fold = |p: &Path| std::path::absolute(p).unwrap_or_else(|_| p.into()).to_string_lossy().to_lowercase();
    // An agent with a copy of its own runs in that copy: only the one the app recorded for this
    // conversation of this project (`missions::admits_checkout`) stands for the project folder.
    let own_copy = || {
        let project = RunScope { workspace_root: root_dir.into(), ..scope.clone() };
        scope.workspace_id == workspace_id && scope.conversation_id == conversation_id && super::missions::admits_checkout(&project, &requested_root)
    };
    if fold(Path::new(root_dir)) != fold(&requested_root) && !own_copy() {
        return Err(refuse("workspace_execution_context_base_mismatch", "workspace_execution_context_base_mismatch"));
    }
    projects.authorize_workspace(&manifest, "agent.run")?;
    let materialized = !conversation_id.is_empty()
        && conversation_id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        && codevalanche_conversations::conversations::get(&super::agents_owners_preparers::store(ctx), workspace_id, conversation_id)
            .ok()
            .flatten()
            .is_some();
    if !materialized {
        return Err(invalid("A materialized conversation is required before choosing its execution checkout."));
    }
    let mut out = vec![];
    for requested in normalize(&folders, Some(root_dir)) {
        let real = canonical_directory(&requested)?;
        let added = adopt(projects, &real)?;
        projects.authorize_workspace(&added, "agent.run")?;
        let root = added["rootDir"].as_str().filter(|s| !s.is_empty()).ok_or_else(|| invalid("An execution folder must exist."))?;
        out.push(PathBuf::from(root));
    }
    Ok(out)
}

#[cfg(test)]
#[path = "agents_owners_folders_tests.rs"]
mod tests;
