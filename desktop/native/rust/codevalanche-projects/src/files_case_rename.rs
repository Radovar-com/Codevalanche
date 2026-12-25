//! A rename that changes only the case of a name. Windows takes both names for one file,
//! and the mutation engine does so on every system, so it cannot be one transaction.
use super::{apply_locked, err, tree, MutationGuard};
use crate::{fs, ProjectsContext, ProjectsError, ProjectsResult};
use serde_json::{json, Value};
use std::path::Path;

/// Whether the target is only another spelling of the source, not a file of its own.
pub(super) fn alias(root: &Path, source: &str, target: &str) -> ProjectsResult<bool> {
    if source.to_lowercase() != target.to_lowercase() {
        return Ok(false);
    }
    let from = fs::checked_path(root, source, false)?;
    let to = fs::checked_path(root, target, true)?;
    if !to.exists() {
        return Ok(true);
    }
    if from.canonicalize()? != to.canonicalize()? {
        return Ok(false);
    }
    let (Some(name), Some(folder)) = (to.file_name(), to.parent()) else {
        return Ok(false);
    };
    Ok(!std::fs::read_dir(folder)?.any(|e| e.is_ok_and(|e| e.file_name() == name)))
}

/// Two steps, through a name of its own. When a step fails the file goes back to
/// the name it had; the temporary name stays only if that fails too.
pub(super) fn rename(
    ctx: &ProjectsContext,
    m: &Value,
    path: &str,
    target: &str,
    content: &[u8],
    summary: &str,
    label: &str,
) -> ProjectsResult<Value> {
    let _guard = MutationGuard::for_files(ctx, m);
    let (folder, name) = path.rsplit_once('/').map_or(("", path), |(f, n)| (f, n));
    let temporary = format!("cv-rename-{}-{name}", uuid::Uuid::new_v4());
    let temporary = if folder.is_empty() { temporary } else { format!("{folder}/{temporary}") };
    let raw = super::not_text(content).then_some(content);
    let step = |from: &str, to: &str| {
        let edits = vec![
            (from.to_string(), None, Some(tree::hash(content))),
            (to.to_string(), Some(String::from_utf8_lossy(content).into_owned()), Some("absent".into())),
        ];
        apply_locked(ctx, m, "file_operation", "user", summary, edits, None, label, raw)
    };
    let steps = step(path, &temporary).and_then(|first| Ok((first, step(&temporary, target)?)));
    match steps {
        Ok((first, second)) => {
            let mut result = second.clone();
            result["fileChanges"] = json!([first["fileChanges"][0], second["fileChanges"][1]]);
            Ok(result)
        }
        Err(error) => Err(put_back(ctx, m, &temporary, error, || step(&temporary, path))),
    }
}

/// The disk decides, not the answer: a step can also fail after it moved the file.
fn put_back(
    ctx: &ProjectsContext,
    m: &Value,
    temporary: &str,
    error: ProjectsError,
    back: impl FnOnce() -> ProjectsResult<Value>,
) -> ProjectsError {
    let left = || {
        let root = ctx.root(m)?;
        ProjectsResult::Ok(fs::checked_path(&root, temporary, true)?.exists())
    };
    if matches!(left(), Ok(false)) {
        return error;
    }
    let returned = back();
    if matches!(left(), Ok(false)) {
        return error;
    }
    let reason = returned.err().map_or(error.message, |e| e.message);
    err(
        500,
        "rename_incomplete",
        format!("Rename could not finish. Recover the file at {temporary}. {reason}"),
    )
}

#[cfg(test)]
#[path = "files_case_rename_tests.rs"]
mod tests;
