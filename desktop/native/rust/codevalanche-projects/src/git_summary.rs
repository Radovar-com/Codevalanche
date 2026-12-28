//! Git reads for the Changes badge and the Activity snapshot.
//! Only the full Changes pane needs a review token and the app-state warning.
use super::{bound, optional_repository_root, remote, run, status_entries, StatusEntries};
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
            .map(|entry| entry.path.as_str())
            .collect::<BTreeSet<_>>()
            .len()
    }
}

pub(super) fn changed_file_count(root: &Path) -> ProjectsResult<usize> {
    bound(root)?;
    Ok(status_entries(root)?.changed_file_count())
}

fn totals(root: &Path, cached: bool) -> ProjectsResult<super::wire::ChangedFiles> {
    let args = if cached {
        vec!["diff", "--cached", "--numstat", "-z"]
    } else {
        vec!["diff", "--numstat", "-z"]
    };
    summary_rows(&run(root, &args)?)
}
pub(super) fn numstat(raw: &str) -> ProjectsResult<Value> {
    Ok(json!(summary_rows(raw)?))
}
fn summary_rows(raw: &str) -> ProjectsResult<super::wire::ChangedFiles> {
    let mut records = raw.split('\0').filter(|s| !s.is_empty());
    let mut files = vec![];
    // Keep the first position and the latest record for duplicate paths.
    let mut positions = std::collections::HashMap::new();
    while let Some(record) = records.next() {
        crate::read_scope::check()?;
        let mut split = record.splitn(3, '\t');
        let added = split.next().unwrap_or("");
        let deleted = split.next().unwrap_or("");
        let path = split.next().unwrap_or("");
        let (origin, path) = if path.is_empty() {
            let o = records.next().unwrap_or("");
            (Some(o), records.next().unwrap_or(""))
        } else {
            (None, path)
        };
        let binary = added == "-" || deleted == "-";
        let file = super::wire::FileLineTotals {
            path: path.to_owned(),
            origin_path: origin.map(str::to_owned),
            added: added.parse().ok(),
            deleted: deleted.parse().ok(),
            binary,
        };
        if let Some(&i) = positions.get(path) {
            files[i] = file
        } else {
            positions.insert(path, files.len());
            files.push(file)
        }
    }
    Ok(super::wire::ChangedFiles {
        files_changed: files.len(),
        lines_added: files.iter().filter_map(|file| file.added).sum(),
        lines_deleted: files.iter().filter_map(|file| file.deleted).sum(),
        binary_files: files.iter().filter(|file| file.binary).count(),
        renamed_files: files.iter().filter(|file| file.origin_path.is_some()).count(),
        files,
    })
}

pub(super) fn diff_totals(root: &Path) -> Option<super::wire::StagedTotals> {
    match (totals(root, true), totals(root, false)) {
        (Ok(staged), Ok(unstaged)) => Some(super::wire::StagedTotals { staged, unstaged }),
        _ => None,
    }
}

pub(super) fn activity(ctx: &ProjectsContext, root: &Path) -> ProjectsResult<super::wire::ActivitySummary> {
    let generated_at = ctx.timestamp()?;
    let Some(repository) = optional_repository_root(root)? else {
        return Ok(super::wire::ActivitySummary { generated_at, ..Default::default() });
    };
    let entries = status_entries(root)?;
    let totals = diff_totals(root);
    let sum = |lines: fn(&super::wire::ChangedFiles) -> u64| {
        totals.as_ref().map(|totals| lines(&totals.staged) + lines(&totals.unstaged))
    };
    let (additions, deletions) = (sum(|side| side.lines_added), sum(|side| side.lines_deleted));
    Ok(super::wire::ActivitySummary {
        generated_at,
        is_git_repo: true,
        repository_root: Some(repository),
        additions,
        deletions,
        changed_file_count: entries.changed_file_count(),
        repository: remote::read_repository_remote(root),
        branch: entries.branch,
        detached: entries.detached,
        upstream: entries.upstream,
        ahead: entries.ahead,
        behind: entries.behind,
    })
}
