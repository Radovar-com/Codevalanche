//! Git reads for the Changes badge and the Activity snapshot.
//! Only the full Changes pane needs a review token and the app-state warning.
use super::{bound, optional_repository_root, remote, status_entries, totals, StatusEntries};
use crate::{ProjectsContext, ProjectsResult};
use serde_json::{json, Value};
use std::{collections::BTreeSet, path::Path};

impl StatusEntries {
    fn changed_file_count(&self) -> usize {
        // Count the destination of a rename. A staged path edited again, or
        // a conflict listed on both sides, still names only one file.
        self.staged
            .iter()
            .chain(&self.unstaged)
            .chain(&self.untracked)
            .filter_map(|entry| entry["path"].as_str())
            .collect::<BTreeSet<_>>()
            .len()
    }
}

pub(super) fn changed_file_count(root: &Path) -> ProjectsResult<usize> {
    bound(root)?;
    Ok(status_entries(root)?.changed_file_count())
}

pub(super) fn diff_totals(root: &Path) -> Value {
    match (totals(root, true), totals(root, false)) {
        (Ok(staged), Ok(unstaged)) => json!({"staged": staged, "unstaged": unstaged}),
        _ => Value::Null,
    }
}

pub(super) fn activity(ctx: &ProjectsContext, root: &Path) -> ProjectsResult<Value> {
    let now = ctx.timestamp()?;
    let Some(repository) = optional_repository_root(root)? else {
        return Ok(json!({
            "generatedAt": now, "isGitRepo": false, "repositoryRoot": null,
            "branch": null, "detached": false, "upstream": null, "ahead": null, "behind": null,
            "additions": null, "deletions": null, "changedFileCount": 0, "repository": null
        }));
    };
    let entries = status_entries(root)?;
    let totals = diff_totals(root);
    let sum = |metric: &str| {
        totals["staged"][metric].as_u64()
            .zip(totals["unstaged"][metric].as_u64())
            .map(|(staged, unstaged)| staged + unstaged)
    };
    Ok(json!({
        "generatedAt": now, "isGitRepo": true, "repositoryRoot": repository,
        "branch": entries.branch, "detached": entries.detached, "upstream": entries.upstream,
        "ahead": entries.ahead, "behind": entries.behind,
        "additions": sum("linesAdded"), "deletions": sum("linesDeleted"),
        "changedFileCount": entries.changed_file_count(),
        "repository": remote::read_repository_remote(root)
    }))
}
