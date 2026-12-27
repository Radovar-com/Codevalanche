//! The one line Codex itself writes into its settings when a run starts: the first time a Git
//! project runs with write access, `[projects."<folder>"] trust_level = "trusted"` (0.179.0). The
//! run that made it write that line is not one whose settings changed.
use super::{same_path, settings_identity, UNAVAILABLE};
use std::path::{Path, PathBuf};

/// The settings file as evidence. In a Git project it is what the file says, without the trust of
/// that project; anything else in it still counts, so do its links and its kind.
pub(super) fn settings(file: &Path, project: Option<&Path>) -> Result<String, &'static str> {
    let identity = settings_identity("codex", file)?;
    let Some(project) = project else { return Ok(identity) };
    let text = match std::fs::read_to_string(file) {
        Ok(text) => text,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(_) => return Ok(identity),
    };
    if settings_identity("codex", file)? != identity {
        return Err(UNAVAILABLE);
    }
    let Ok(mut settings) = text.parse::<toml::Table>() else { return Ok(identity) };
    if let Some(projects) = settings.get_mut("projects").and_then(toml::Value::as_table_mut) {
        projects.retain(|folder, project_settings| !(is_only_trust(project_settings) && names(folder, project)));
        if projects.is_empty() {
            settings.remove("projects");
        }
    }
    Ok(format!("{}\u{1f}codex-settings\u{1f}{settings:?}", file.display()))
}

fn is_only_trust(settings: &toml::Value) -> bool {
    settings.as_table().is_some_and(|t| t.len() == 1 && t.get("trust_level").and_then(toml::Value::as_str) == Some("trusted"))
}

fn names(folder: &str, project: &Path) -> bool {
    let plain = |path: &str| PathBuf::from(if cfg!(windows) { path.trim_start_matches(r"\\?\").replace('/', "\\") } else { path.to_owned() });
    same_path(&plain(folder), &plain(&project.to_string_lossy()))
}

/// The folder Codex names: the project's main checkout, also for a folder inside it or a worktree.
/// A submodule keeps its Git folder elsewhere too, and is a project of its own.
/// Codex names where the project really is; the worktree may name it through a link or a mapped drive.
/// Asked once, when the run is admitted: an agent that runs `git init` changes no settings.
pub(super) fn trusted_folder(workspace: &Path) -> Option<PathBuf> {
    let workspace = std::fs::canonicalize(workspace).ok()?;
    let root = workspace.ancestors().find(|folder| folder.join(".git").exists())?;
    let git = root.join(".git");
    if git.is_dir() {
        return Some(root.to_path_buf());
    }
    // `gitdir: <main>/.git/worktrees/<name>`
    let text = std::fs::read_to_string(&git).ok()?;
    let worktrees = root.join(text.strip_prefix("gitdir:")?.trim()).parent()?.to_path_buf();
    if worktrees.file_name()? != "worktrees" {
        return Some(root.to_path_buf());
    }
    let main = worktrees.parent()?.parent()?;
    Some(std::fs::canonicalize(main).unwrap_or_else(|_| main.to_path_buf()))
}
