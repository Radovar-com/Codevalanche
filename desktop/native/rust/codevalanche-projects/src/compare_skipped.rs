//! Whether a file the compared snapshot does not list was really absent then.
//!
//! A snapshot lists only the files the app itself wrote, so a file missing from it may have been
//! there all along. The dates of the file prove nothing: many editors, and the app too, save by
//! putting a new file in place of the old one.
use super::*;

/// What the records after the snapshot say about a path.
enum Known {
    /// The app made this file, and these are the words it wrote last.
    Written(String),
    /// The app removed what it had made.
    Removed,
    /// The file may be older than the snapshot, or hold words no record explains.
    Unknown,
}

/// The files the app made after this snapshot, with the words it wrote last. Rejecting a change
/// may remove a file only when it still holds those words; every other added file is shown, with
/// its older text unknown. A record that cannot be read proves nothing about its paths.
pub(super) fn created_after(
    ctx: &ProjectsContext,
    m: &Value,
    snapshot_id: &str,
    base: &BTreeMap<String, String>,
) -> ProjectsResult<BTreeMap<String, String>> {
    let index = crate::snapshots::read_index(ctx, m).unwrap_or_default();
    let mut known = BTreeMap::<String, Known>::new();
    let later = index["snapshots"]
        .as_array()
        .into_iter()
        .flatten()
        .skip_while(|s| s["id"] != snapshot_id)
        .skip(1);
    for s in later {
        crate::read_scope::check()?;
        let changed = s["changedPaths"].as_array().into_iter().flatten();
        let changed = changed.filter_map(Value::as_str).collect::<Vec<_>>();
        // A path once unknown stays so: a record of such paths alone need not be read.
        if changed
            .iter()
            .all(|p| matches!(known.get(*p), Some(Known::Unknown)))
        {
            continue;
        }
        let writes = writes_files(s);
        let detail = if writes {
            snapshot_entry_id(s)
                .and_then(|sid| crate::snapshots::read_detail(ctx, m, sid, false))
                .unwrap_or_default()
        } else {
            Value::Null
        };
        let files = detail["files"]
            .as_array()
            .map(Vec::as_slice)
            .unwrap_or_default();
        let written = |known: &BTreeMap<String, Known>, p: &str| match known.get(p) {
            Some(Known::Written(text)) => Some(text.clone()),
            Some(_) => None,
            None => base.get(p).cloned(),
        };
        // A file removed here whose words were never kept may live on only under a new name.
        let removed = files
            .iter()
            .filter(|f| f["changeType"] == "deleted")
            .map(|f| written(&known, f["path"].as_str().unwrap_or("")))
            .collect::<Vec<_>>();
        let renames = s["source"] == "file_operation" && !removed.is_empty();
        for p in changed {
            if !writes && known.contains_key(p) {
                continue;
            }
            let file = files.iter().find(|f| f["path"] == p);
            let text = file.and_then(|f| f["content"].as_str());
            // Renaming keeps the words: other words came from outside the app.
            let explained = !removed.contains(&None)
                && (!renames || text.is_none_or(|t| removed.iter().flatten().any(|r| r == t)));
            let free = match known.get(p) {
                None => !base.contains_key(p),
                Some(known) => matches!(known, Known::Removed),
            };
            let next = match (file, written(&known, p), text) {
                (Some(f), None, Some(text))
                    if explained && free && f["changeType"] == "created" =>
                {
                    Known::Written(text.into())
                }
                // The words this write replaced are not kept, only how many lines they had.
                (Some(f), Some(old), Some(text))
                    if explained
                        && f["previousLineCount"] == crate::snapshots::count_lines(Some(&old)) =>
                {
                    Known::Written(text.into())
                }
                (Some(f), Some(_), None) if explained && f["changeType"] == "deleted" => {
                    Known::Removed
                }
                _ => Known::Unknown,
            };
            known.insert(p.to_owned(), next);
        }
    }
    Ok(known
        .into_iter()
        .filter_map(|(p, known)| match known {
            Known::Written(text) => Some((p, text)),
            _ => None,
        })
        .collect())
}

/// Whether the record tells what a write did. The others keep a text aside, and list its file as
/// created even when it was there before.
fn writes_files(record: &Value) -> bool {
    match record["source"].as_str() {
        Some("file_save" | "assistant_turn" | "agent_tool" | "agent_coordination") => true,
        Some("file_operation") => !record["summary"]
            .as_str()
            .is_some_and(|s| s.starts_with("Captured ")),
        _ => false,
    }
}
