use super::{TurnRecord, TurnStatus, TurnStore};
use codevalanche_fs_journal::turn::contents::TurnEntryKind;
use codevalanche_projects::{
    files::is_protected_path,
    test_changes::{analyze_with_locations, language},
};
use serde::{de::IntoDeserializer, Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::Path;

const MAX_BYTES: u64 = 8 * 1024 * 1024;

// The journal owns the comparison. This receipt carries only the fields
// exposed by GET agent-turns?view=proof, never the source or test callback.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FindingKind { Focused, Removed, Disabled, Moved }

#[derive(Serialize)]
pub struct TestFinding {
    pub kind: FindingKind,
    pub name: String,
    pub path: String,
    pub line: usize,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Moved {
    #[serde(flatten)]
    pub finding: TestFinding,
    pub from_path: String,
    pub from_line: usize,
}

#[derive(Serialize)]
#[serde(untagged)]
pub enum Detail {
    Plain(TestFinding),
    Moved(Moved),
}

#[derive(Serialize, Deserialize, Default)]
pub struct Warnings {
    pub removed: Vec<String>,
    pub disabled: Vec<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnEvidence {
    pub current: Option<bool>,
    pub modified_ms: Option<i64>,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
    #[serde(flatten)]
    pub warnings: Warnings,
    pub details: Vec<Detail>,
    pub omitted: usize,
}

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
            let kind: Result<_, serde::de::value::Error> =
                FindingKind::deserialize(change.kind.into_deserializer());
            let Ok(kind) = kind else {
                omitted += 1;
                return;
            };
            let finding = TestFinding {
                kind,
                name: shown_title(change.name),
                path: change.path.into(),
                line: change.line,
            };
            details.push(match change.from {
                Some((path, line)) => Detail::Moved(Moved {
                    finding,
                    from_path: path.into(),
                    from_line: line,
                }),
                None => Detail::Plain(finding),
            });
        },
    );
    // No advisory means two empty path lists. A malformed advisory is not
    // evidence of an empty list.
    let warnings = warnings
        .map(serde_json::from_value::<Warnings>)
        .transpose()
        .ok()?
        .unwrap_or_default();
    let (current, modified) = contents.matches_workspace(record, source_input).unzip();
    Some(json!(TurnEvidence {
        current,
        modified_ms: modified.flatten(),
        created_at_ms: record.created_at_ms,
        updated_at_ms: record.updated_at_ms,
        warnings,
        details,
        omitted,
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
