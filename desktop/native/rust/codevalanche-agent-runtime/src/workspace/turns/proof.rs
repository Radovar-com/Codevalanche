use super::{TurnRecord, TurnStatus, TurnStore};
use codevalanche_fs_journal::turn::contents::TurnEntryKind;
use codevalanche_projects::{
    files::is_protected_path,
    test_changes::{analyze_with_locations, language},
};
use serde_json::{json, Value};
use std::path::Path;

const MAX_BYTES: u64 = 8 * 1024 * 1024;

fn source_input(path: &Path) -> bool {
    path.to_str()
        .is_some_and(|p| language(p).is_some() && !is_protected_path(p))
}

/// A test's name as the chat may show it; empty when it may not.
pub(super) fn shown_title(name: &str) -> String {
    let name = name.trim();
    if name.len() <= 240
        && !name.chars().any(char::is_control)
        && !name.contains(|c| matches!(c, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}' | '\\'))
        && !name.contains("${")
    {
        crate::steps::text::redact(name)
    } else {
        String::new()
    }
}

/// A point-in-time comparison. The caller must also check that the command
/// ran inside this turn and started after the latest observed write.
pub(super) fn read(store: &TurnStore, record: &TurnRecord) -> Option<Value> {
    if record.status != TurnStatus::Complete
        || !record.outside_changes.is_empty()
        || !record.undone_selection.is_empty()
    {
        return None;
    }
    for change in &record.changes {
        for path in std::iter::once(&change.path).chain(change.from_path.iter()) {
            if is_protected_path(path.to_str()?) {
                return None;
            }
        }
    }
    let contents = store.open_contents(&record.id, MAX_BYTES).ok()?;
    let mut files = Vec::new();
    let mut remaining = MAX_BYTES;
    for entry in contents.entries() {
        let entry = entry.ok()?;
        let change = &entry.change;
        let from = change.from_path.as_ref().unwrap_or(&change.path);
        for (new, path, side) in [
            (false, from, entry.before),
            (true, &change.path, entry.after),
        ] {
            let Some(side) = side else { continue };
            if side.kind == TurnEntryKind::Directory {
                continue;
            }
            let path = path.to_str()?.replace('\\', "/");
            let bytes = side.bytes?;
            remaining = remaining.checked_sub(bytes.len() as u64)?;
            if language(&path).is_some() {
                files.push((new, path, String::from_utf8(bytes).ok()?));
            }
        }
    }
    // Keep source and callbacks out of the response. A partial list is
    // always identified, even when the omitted record was the only focus.
    let mut details = Vec::new();
    let mut omitted = 0usize;
    let warnings = analyze_with_locations(
        files
            .iter()
            .map(|(new, path, text)| (*new, path.as_str(), text.as_str())),
        |change| {
            if details.len() >= 128 {
                omitted += 1;
                return;
            }
            let title = shown_title(change.name);
            let mut item =
                json!({"kind":change.kind, "name":title, "path":change.path, "line":change.line});
            if let Some((path, line)) = change.from {
                item["fromPath"] = json!(path);
                item["fromLine"] = json!(line);
            }
            details.push(item);
        },
    )
    .unwrap_or_else(|| json!({"removed":[],"disabled":[]}));
    let (current, modified) = contents.matches_workspace(record, source_input).unzip();
    Some(json!({
        "current":current, "modifiedMs":modified.flatten(),
        "createdAtMs":record.created_at_ms, "updatedAtMs":record.updated_at_ms,
        "removed":warnings["removed"], "disabled":warnings["disabled"],
        "details":details, "omitted":omitted
    }))
}

#[cfg(test)]
mod shown_title_tests {
    use super::shown_title;

    /// The app refuses the whole proof for one name it may not show (`isTestLocation`,
    /// agentTurnJournalClient.ts), so both must refuse the same characters.
    #[test]
    fn no_name_carries_a_character_the_app_refuses() {
        for refused in ('\u{202a}'..='\u{202e}').chain('\u{2066}'..='\u{2069}') {
            assert_eq!(shown_title(&format!("adds {refused}two")), "", "{refused:?}");
        }
        assert_eq!(shown_title("adds \u{5e9}\u{5dc}\u{5d5}\u{5dd} (two)"), "adds \u{5e9}\u{5dc}\u{5d5}\u{5dd} (two)");
    }
}
