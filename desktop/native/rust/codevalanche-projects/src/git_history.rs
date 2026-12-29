//! The commits on HEAD, for the History tab of the Git pane.
use super::{bound, run};
use crate::{ProjectsError, ProjectsResult};
use serde_json::{json, Value};
use std::{collections::BTreeMap, path::Path};

const PAGE: usize = 50;

/// Fifty commits, newest first, after the `skip` that the list already has, and
/// whether older ones follow. A branch with no commit yet has none.
pub(super) fn answer(root: &Path, q: &BTreeMap<String, String>) -> ProjectsResult<Value> {
    let skip = match q.get("skip").map(String::as_str).unwrap_or("0").parse::<u32>() {
        Ok(skip) => skip,
        Err(_) => return Err(ProjectsError::new(400, "", "Invalid request body")),
    };
    let (commits, more) = read(root, skip)?;
    Ok(json!({"ok":true,"history":commits,"more":more}))
}

pub(super) fn read(root: &Path, skip: u32) -> ProjectsResult<(Vec<Value>, bool)> {
    bound(root)?;
    let (count, skip) = (format!("-n{}", PAGE + 1), format!("--skip={skip}"));
    let raw = match run(root, &["log", &count, &skip, "-z", "--pretty=format:%H%x1f%cI%x1f%an%x1f%s"]) {
        Ok(raw) => raw,
        // Git also fails when the branch has no commit; nothing else is an empty history.
        Err(failure) => {
            return if run(root, &["status", "--porcelain=v2", "--branch"])?.contains("# branch.oid (initial)") { Ok((vec![], false)) } else { Err(failure) };
        }
    };
    let mut commits = raw
        .split('\0')
        .filter(|record| !record.trim().is_empty())
        .map(|record| {
            let parts = record.trim_start_matches('\n').splitn(4, '\u{1f}').collect::<Vec<_>>();
            json!(super::wire::LoggedCommit {
                sha: parts.first().copied(),
                created_at: parts.get(1).copied(),
                author: parts.get(2).copied(),
                subject: parts.get(3).copied(),
            })
        })
        .collect::<Vec<_>>();
    let more = commits.len() > PAGE;
    commits.truncate(PAGE);
    Ok((commits, more))
}
