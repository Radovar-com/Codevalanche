//! An interrupted save is finished from its journal. One that can no longer be finished is kept beside it,
//! so it neither hides the project's pages and boards nor blocks the next save.
use super::{boards, deletion, store};
use crate::{fs, ProjectsError, ProjectsResult};
use std::path::Path;
use uuid::Uuid;

/// The journal is what is wrong. A file held by another program, a full disk or a newer app's
/// operation is not: that journal stays where it is and is tried again.
fn damaged(e: &ProjectsError) -> bool {
    matches!(e.code.as_ref(), "invalid_json" | "page_data_invalid" | "page_not_found" | "invalid_publication")
}

/// Under the project's mutation lock. The journal is renamed, never removed or rewritten.
fn or_set_aside(root: &Path, name: &str, outcome: ProjectsResult<()>) -> ProjectsResult<()> {
    let Err(e) = outcome else { return Ok(()) };
    if !damaged(&e) {
        return Err(e);
    }
    let aside = format!("{name}.corrupt-{}", Uuid::new_v4());
    codevalanche_fs_journal::atomic::move_entry_no_replace(
        &fs::checked_path(root, name, true)?,
        &fs::checked_path(root, &aside, true)?,
    )?;
    eprintln!("[codevalanche] an interrupted page save could not be finished and is kept as {aside}: {}", e.message);
    Ok(())
}

pub(super) fn saves(root: &Path, project: &str) -> ProjectsResult<()> {
    or_set_aside(root, store::JOURNAL, store::repair(root, project))?;
    or_set_aside(root, boards::JOURNAL, boards::repair(root, project))
}

pub(super) fn deletion(root: &Path, project: &str) -> ProjectsResult<()> {
    or_set_aside(root, deletion::INTENT, deletion::resume(root, project))
}
