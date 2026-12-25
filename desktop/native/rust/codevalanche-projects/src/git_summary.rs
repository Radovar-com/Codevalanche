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
            .filter_map(|entry| entry["path"].as_str())
            .collect::<BTreeSet<_>>()
            .len()
    }
}

pub(super) fn changed_file_count(root: &Path) -> ProjectsResult<usize> {
    bound(root)?;
    Ok(status_entries(root)?.changed_file_count())
}

fn totals(root: &Path, cached: bool) -> ProjectsResult<Value> {
    let args = if cached {
        vec!["diff", "--cached", "--numstat", "-z"]
    } else {
        vec!["diff", "--numstat", "-z"]
    };
    numstat(&run(root, &args)?)
}
pub(super) fn numstat(raw: &str) -> ProjectsResult<Value> {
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
        let file = json!({"path":path,"originPath":origin,"added":added.parse::<u64>().ok(),"deleted":deleted.parse::<u64>().ok(),"binary":binary});
        if let Some(&i) = positions.get(path) {
            files[i] = file
        } else {
            positions.insert(path, files.len());
            files.push(file)
        }
    }
    let mut result = json!({
        "files":null,
        "filesChanged":files.len(),
        "linesAdded":files.iter().map(|f| f["added"].as_u64().unwrap_or(0)).sum::<u64>(),
        "linesDeleted":files.iter().map(|f| f["deleted"].as_u64().unwrap_or(0)).sum::<u64>(),
        "binaryFiles":files.iter().filter(|f| f["binary"] == true).count(),
        "renamedFiles":files.iter().filter(|f| !f["originPath"].is_null()).count()
    });
    result["files"] = Value::Array(files);
    Ok(result)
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
