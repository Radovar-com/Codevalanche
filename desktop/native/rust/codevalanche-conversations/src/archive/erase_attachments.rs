//! A message body can mention arbitrary paths. Accept only structured
//! attachment fields and never treat a batch directory as a file.
use crate::{
    attachments,
    imports::{raw::Json, sources},
    messages, Context,
};
use std::{collections::BTreeSet, fs, path::Path};

type Names = BTreeSet<String>;

#[derive(Default)]
pub(super) struct References {
    pub paths: Names,
    ids: Names,
}

fn name(path: &str) -> String {
    codevalanche_platform::paths::path_key(path)
}

pub(super) fn attachment(path: &str) -> bool {
    let Some(rest) = path.strip_prefix(".creator/chat-attachments/") else {
        return false;
    };
    let Some((batch, file)) = rest.split_once('/') else {
        return false;
    };
    [batch, file].iter().all(|s| {
        !s.is_empty()
            && *s != "."
            && !s.contains("..")
            && !s.contains(['/', '\\', ':', '\0'])
            && !s.ends_with(['.', ' '])
    })
}

fn paths(doc: &Json, out: &mut References) {
    for row in doc.get("attachments").array() {
        if let Some(id) = row.get("id").text() {
            out.ids.insert(id);
        }
        for field in ["assetRelativePath", "path"] {
            if let Some(path) = row.get(field).text().filter(|s| attachment(s)) {
                out.paths.insert(path);
            }
        }
    }
    // Both message pages and checkpoints have a structured message field.
    for field in ["operations", "rows", "messages"] {
        for item in doc.get(field).array() {
            paths(item.get("message"), out);
            paths(item, out);
        }
    }
}

pub(super) fn collect_attachments(dir: &Path, out: &mut References) -> Option<()> {
    if !sources::source_kind(dir, true) {
        return None;
    }
    for entry in fs::read_dir(dir).ok()? {
        let entry = entry.ok()?;
        let path = entry.path();
        if entry.file_type().ok()?.is_dir() {
            collect_attachments(&path, out)?;
        } else {
            if !sources::source_kind(&path, false) {
                return None;
            }
            let text = fs::read_to_string(path).ok()?;
            if text.contains("attachments") || text.contains("\\u") {
                let doc: Json = serde_json::from_str(&text).ok()?;
                paths(&doc, out);
            }
        }
    }
    Some(())
}

/// When another store is unreadable it may still need the asset. A locked
/// store must never be treated as proof that the file is unreferenced.
fn other_references(stores: &Path, deleted: &Names) -> Option<References> {
    let mut named = References::default();
    if !sources::source_kind(stores, true) {
        return None;
    }
    for store in fs::read_dir(stores).ok()? {
        let store = store.ok()?;
        if !sources::source_kind(&store.path(), true) {
            return None;
        }
        for entry in fs::read_dir(store.path()).ok()? {
            let entry = entry.ok()?;
            if !deleted.contains(entry.file_name().to_str()?) {
                collect_attachments(&entry.path(), &mut named)?;
            }
        }
    }
    Some(named)
}

/// Resolve modern message IDs and legacy paths together. Inspect the other
/// stores once per batch, then recheck the managed index under its writer lock.
pub(super) fn erase_unshared(
    ctx: &Context,
    wid: &str,
    root: &Path,
    deleted: &Names,
    mut candidates: References,
    mut erase: impl FnMut(&Path) -> bool,
) {
    if candidates.paths.is_empty() && candidates.ids.is_empty() {
        return;
    }
    let creator = root.join(".creator");
    let Some(mut live) = other_references(&creator.join("conversation-messages-v2"), deleted)
    else {
        return;
    };
    let result = attachments::disk::with_ledger_lock(&creator, attachments::INDEX, || {
        let mut doc = attachments::index(ctx, wid, &creator)?;
        let Some(rows) = doc["attachments"].as_array_mut() else {
            return Ok(());
        };
        let Some(queued) = attachments::queue_references(&creator) else {
            return Ok(());
        };
        live.ids.extend(queued);
        let mut managed = Names::new();
        for row in rows.iter() {
            let (Some(id), Some(path)) = (row["id"].as_str(), row["assetRelativePath"].as_str())
            else {
                return Ok(());
            };
            if !attachment(path) || !managed.insert(name(path)) {
                return Ok(());
            }
            if live.ids.contains(id) || row.get("acceptedSnapshotHold").is_some() {
                live.paths.insert(path.to_owned());
            } else if candidates.ids.contains(id) {
                candidates.paths.insert(path.to_owned());
            }
        }
        let protected: Names = live.paths.iter().map(|s| name(s)).collect();
        let mut removed = Names::new();
        for relative in candidates.paths {
            if protected.contains(&name(&relative)) {
                continue;
            }
            let Ok(file) = messages::path(root, &relative, false) else {
                continue;
            };
            if sources::source_kind(&file, false) && erase(&file) {
                removed.insert(name(&relative));
            }
        }
        if !managed.is_disjoint(&removed) {
            rows.retain(|row| {
                !row["assetRelativePath"]
                    .as_str()
                    .is_some_and(|s| removed.contains(&name(s)))
            });
            doc["updatedAt"] = serde_json::json!(ctx.now()?);
            attachments::disk::write_json(&creator, attachments::INDEX, &doc)?;
        }
        Ok(())
    });
    if let Err(e) = result {
        eprintln!(
            "[codevalanche] attachment cleanup after conversation deletion: {}",
            e.code
        );
    }
}
