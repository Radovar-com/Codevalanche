//! Path selection from one Git response at a time. Never reuse a snapshot across checks.

use super::Change;
use serde_json::Value;
use std::borrow::Cow;
use std::collections::BTreeSet;

pub(super) fn delivered(diff: Vec<(char, String)>) -> Vec<Change> {
    diff.into_iter()
        .map(|(status, path)| Change {
            path,
            added: status == 'A',
            deleted: status == 'D',
            history: false,
            blob: None,
            leftover: false,
        })
        .collect()
}

/// None when nothing can be delivered. Keep the order and uniqueness of
/// the owner's BTreeSet, even if several Git names decode to the same path.
pub(super) fn exclusions(changes: Vec<Change>, without: &BTreeSet<String>) -> Option<Vec<String>> {
    if without.is_empty() {
        return (!changes.is_empty()).then(Vec::new);
    }
    let count = changes.len();
    let mut excluded: Vec<_> = changes
        .into_iter()
        .filter(|change| without.contains(&change.path))
        .map(|change| change.path)
        .collect();
    if excluded.len() == count {
        return None;
    }
    excluded.sort_unstable();
    excluded.dedup();
    Some(excluded)
}

/// Both status calls use --porcelain=v1 -z --no-renames (XY, space, path).
pub(super) fn tracked_paths(status: &[u8]) -> impl Iterator<Item = Cow<'_, str>> {
    status
        .split(|b| *b == 0)
        .filter(|entry| entry.len() > 3)
        .map(|entry| String::from_utf8_lossy(&entry[3..]))
}

pub(super) fn changed_outside(status: &[u8], held: &Value) -> bool {
    let excluded: BTreeSet<_> = held.as_array().into_iter().flatten().filter_map(Value::as_str).collect();
    tracked_paths(status).any(|path| !excluded.contains(path.as_ref()))
}

pub(super) fn dirty_paths(diff: Vec<(char, String)>, local: &BTreeSet<Cow<'_, str>>) -> Vec<String> {
    diff.into_iter()
        .filter(|(status, path)| *status != 'A' && local.contains(path.as_str()))
        .map(|(_, path)| path)
        .collect()
}

#[cfg(test)]
mod tests;
