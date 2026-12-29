//! Codevalanche's own folder stays out of the person's changes.
use super::exclude_state;
use crate::ProjectsResult;
use std::path::{Path, PathBuf};

/// The app keeps a journal of its writes in the project's `.creator`. In a
/// repository the person already had, nothing hid that folder, so the first
/// saved file put the journal among the changes to commit. Best effort: a save
/// never fails for it.
pub(crate) fn hide_app_folder(root: &Path) {
    static HIDDEN: std::sync::Mutex<std::collections::BTreeSet<std::path::PathBuf>> =
        std::sync::Mutex::new(std::collections::BTreeSet::new());
    let hidden = || HIDDEN.lock().unwrap_or_else(|e| e.into_inner());
    if !root.join(".git").exists() || hidden().contains(root) {
        return;
    }
    if exclude_state(root).is_ok() {
        hidden().insert(root.to_path_buf());
    }
}
/// Where the journal of writes to `root` is kept. A `.creator` that is the person's own link
/// is never followed: the journal is then with the app's records of the project, `storage`,
/// under a name that says it is about the project's folder.
pub(crate) fn journal_place(root: &Path, storage: &Path) -> ProjectsResult<PathBuf> {
    crate::fs::checked_path(root, ".creator/mutations", true).or_else(|refused| {
        let linked = root != storage
            && std::fs::symlink_metadata(root.join(".creator"))
                .is_ok_and(|found| codevalanche_platform::paths::is_link_or_reparse(&found));
        if linked { crate::fs::checked_path(storage, ".creator/folder-mutations", true) } else { Err(refused) }
    })
}
/// The folder of the journal, hidden before anything is written to it.
pub(crate) fn journal_folder(root: &Path, storage: &Path) -> ProjectsResult<PathBuf> {
    let folder = journal_place(root, storage)?;
    if folder.starts_with(root) {
        hide_app_folder(root);
    }
    Ok(folder)
}
