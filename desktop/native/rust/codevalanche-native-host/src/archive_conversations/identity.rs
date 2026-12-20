//! Optional Settings projection. Never read a transcript, attachment bytes or a project root.
use super::{field, js_json, read_bounded, s, set, Entry, JsValueGuard, J};
use codevalanche_contained_fs::{Access, ContainedFs, FsGrant, GrantMode};
use std::collections::HashMap;
use std::path::Path;

pub(super) fn project_recap(raw: &J, row: &mut J) {
    // Match the conversation owner's optional lastReplyRecap (160 code points).
    if let Some(J::String(units)) = raw.get("lastReplyRecap") {
        if !units.is_empty() && char::decode_utf16(units.iter().copied()).take(161).count() <= 160 {
            set(row, "lastReplyRecap", J::String(units.clone()));
        }
    }
}

// Read optional indexes only after the required ledgers have used their share of the scan budget.
pub(super) fn add_files(root: &Path, entries: &mut [Entry], budget: &mut usize) {
    for group in entries.chunk_by_mut(|a, b| a.workspace.get("id") == b.workspace.get("id")) {
        if !group
            .iter()
            .any(|e| matches!(e.conversation.get("lastRunId"), Some(J::String(_))))
        {
            continue;
        }
        let id = field(&group[0].workspace, "id");
        let Some(index) = read_index(&root.join(&id), budget) else {
            continue;
        };
        if index.get("workspaceId") != Some(&s(&id))
            || index.get("version") != Some(&J::Number(1.0))
        {
            continue;
        }
        let Some(J::Array(files)) = index.get("attachments") else {
            continue;
        };
        match_files(group, files);
    }
}

fn read_index(root: &Path, budget: &mut usize) -> Option<JsValueGuard> {
    let grant = FsGrant::new(root, GrantMode::ReadOnly).ok()?;
    if grant.root() != root {
        return None;
    }
    let file = ContainedFs::open(grant)
        .resolve(".creator/chat-attachments/index.json", Access::Read)
        .ok()?;
    if file.canonicalize().ok()?
        != root
            .join(".creator")
            .join("chat-attachments")
            .join("index.json")
    {
        return None;
    }
    let remaining = (128 * 1024 * 1024usize).saturating_sub(*budget);
    read_bounded(&file, remaining.min(1024 * 1024), budget, root)
        .ok()
        .map(JsValueGuard::new)
}

fn match_files(entries: &mut [Entry], files: &[J]) {
    // A reused run id cannot identify a unique chat. Skip it rather than guessing by title.
    let mut runs = HashMap::new();
    for (index, entry) in entries.iter().enumerate() {
        if let Some(J::String(id)) = entry.conversation.get("lastRunId") {
            runs.entry(id.clone())
                .and_modify(|slot| *slot = None)
                .or_insert(Some(index));
        }
    }
    for file in files {
        let run = match file.get("runId") {
            Some(J::Null) => file
                .get("acceptedSnapshotHold")
                .and_then(|hold| hold.get("runId")),
            other => other,
        };
        let Some(J::String(id)) = run else { continue };
        let Some(Some(index)) = runs.get(id) else {
            continue;
        };
        let names = &mut entries[*index].file_names;
        let Some(J::String(name)) = file.get("fileName") else {
            continue;
        };
        if name.len() > 240 || names.len() >= 12 {
            continue;
        }
        let Ok(name) = String::from_utf16(name) else {
            continue;
        };
        if name.trim().is_empty()
            || name.contains(['/', '\\', ':'])
            || name.chars().any(char::is_control)
        {
            continue;
        }
        let value = s(&name);
        if !names.contains(&value) {
            names.push(value);
        }
    }
}

pub(super) fn omit_optional(entries: &mut [Entry]) {
    let key = js_json::utf16("lastReplyRecap");
    for entry in entries {
        entry.file_names.clear();
        if let J::Object(fields) = &mut entry.conversation {
            fields.retain(|(name, _)| *name != key);
        }
    }
}
