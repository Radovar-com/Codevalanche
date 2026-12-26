//! Files that a snapshot of a version before 1.1.91 may lack for no reason of the person's.
use super::*;

/// Whether `path` may be missing from a snapshot only because a version before
/// 1.1.91 skipped every path containing "..". Snapshots do not say which version
/// wrote them. Such a file is still compared as added, but it may be removed
/// only if it is in [`created_after`].
pub(super) fn may_be_skipped(path: &str, base: &BTreeMap<String, String>) -> bool {
    path.contains("..") && !base.contains_key(path)
}
/// The paths with two dots whose first record after this snapshot creates them.
/// A record that cannot be read proves nothing about the paths it changed.
pub(super) fn created_after(
    ctx: &ProjectsContext,
    m: &Value,
    snapshot_id: &str,
) -> ProjectsResult<BTreeSet<String>> {
    let index = crate::snapshots::read_index(ctx, m).unwrap_or_default();
    let mut first = BTreeMap::<String, bool>::new();
    let later = index["snapshots"]
        .as_array()
        .into_iter()
        .flatten()
        .skip_while(|s| s["id"] != snapshot_id)
        .skip(1);
    for s in later {
        crate::read_scope::check()?;
        let changed = s["changedPaths"].as_array().into_iter().flatten();
        let dotted = changed
            .filter_map(Value::as_str)
            .filter(|p| p.contains(".."))
            .collect::<Vec<_>>();
        if dotted.is_empty() {
            continue;
        }
        let detail = snapshot_entry_id(s)
            .and_then(|sid| crate::snapshots::read_detail(ctx, m, sid, false))
            .unwrap_or_default();
        let creates = |p: &str| {
            let mut files = detail["files"].as_array().into_iter().flatten();
            files.any(|f| f["path"] == p && f["changeType"] == "created")
        };
        for p in dotted {
            first.entry(p.to_owned()).or_insert_with(|| creates(p));
        }
    }
    Ok(first
        .into_iter()
        .filter(|(_, created)| *created)
        .map(|(p, _)| p)
        .collect())
}
