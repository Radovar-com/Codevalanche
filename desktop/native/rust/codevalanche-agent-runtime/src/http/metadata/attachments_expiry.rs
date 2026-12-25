//! The expiry of unsent chat attachments: the rule an upload runs under its lock,
//! and the same pass outside an upload (the beat's sweep). Split from
//! `attachments.rs` to keep that file under its frozen ceiling.
use super::attachments::{validate_index, AttachmentError};

/// The expiry pass outside an upload (`collectExpiredCodevalancheWorkspaceChatAttachments`
/// as the beat's sweep calls it): under the attachment index lock, the
/// unconsumed rows older than a day that no queued prompt still names go,
/// with their files and the quiet empty batch folders. Answers how many rows
/// went. A project with no index has nothing to collect and is left without
/// one (Node reads a missing index as empty and writes only after an expiry).
pub fn collect_expired(
    ctx: &codevalanche_projects::ProjectsContext,
    root: &std::path::Path,
    workspace_id: &str,
) -> Result<usize, AttachmentError> {
    use codevalanche_projects::{files::lease::DirectoryLease, fs};
    use serde_json::json;
    let unreadable = || {
        AttachmentError::new(
            500,
            "parse_error",
            "Chat attachment index could not be parsed.",
        )
    };
    let now = ctx.timestamp().map_err(|_| unreadable())?;
    let lease = DirectoryLease::ledger(
        ctx,
        root,
        ".creator/chat-attachments/index.json.lock",
        "codevalanche_workspace_ledger_lock_timeout",
    )
    .map_err(|_| unreadable())?;
    let index_path = fs::checked_path(root, ".creator/chat-attachments/index.json", true)
        .map_err(|_| unreadable())?;
    let mut index = if index_path.exists() {
        fs::read_json(&index_path).map_err(|_| {
            AttachmentError::new(
                400,
                "parse_error",
                "Chat attachment index could not be parsed.",
            )
        })?
    } else {
        json!({"version":1,"workspaceId":workspace_id,"attachments":[],"updatedAt":now})
    };
    validate_index(&mut index, workspace_id)?;
    let before = index["attachments"].as_array().map_or(0, Vec::len);
    lease
        .check()
        .map_err(|_| AttachmentError::new(500, "parse_error", "Attachment lock was lost."))?;
    let expired = expire_unreferenced(root, index["attachments"].as_array_mut().unwrap(), &now)?;
    let deleted = before - index["attachments"].as_array().map_or(0, Vec::len);
    if expired {
        let rows = index["attachments"].as_array_mut().unwrap();
        let mut seen = std::collections::HashSet::new();
        rows.reverse();
        rows.retain(|entry| seen.insert(entry["id"].as_str().unwrap().to_owned()));
        rows.reverse();
        index["updatedAt"] = json!(now);
        lease
            .check()
            .map_err(|_| AttachmentError::new(500, "parse_error", "Attachment lock was lost."))?;
        fs::write_json(&index_path, &index).map_err(|_| {
            AttachmentError::new(500, "parse_error", "Attachment index write failed.")
        })?;
    }
    remove_quiet_empty_batches(root, &now);
    let _ = lease.finish_classified();
    Ok(deleted)
}

/// Returns None on any unsettled or malformed queue view so expiry keeps all
/// candidates. Listing twice covers a queue moved between files during reading.
pub(super) fn queue_attachment_references(
    root: &std::path::Path,
) -> Option<std::collections::HashSet<String>> {
    use codevalanche_projects::fs;
    use std::collections::HashSet;
    let unsent = codevalanche_projects::studio::ui::unsent_files(&fs::checked_path(root, ".creator", false).ok()?)?;
    let dir = fs::checked_path(root, ".creator/prompt-queues", false).ok()?;
    if !dir.exists() {
        return Some(unsent);
    }
    let list = || -> Option<Vec<String>> {
        let mut names = Vec::new();
        for entry in std::fs::read_dir(&dir).ok()? {
            let entry = entry.ok()?;
            let name = entry.file_name().into_string().ok()?;
            if !name.ends_with(".json") {
                continue;
            }
            if !entry.file_type().ok()?.is_file() {
                return None;
            }
            names.push(name);
        }
        names.sort();
        Some(names)
    };
    for _ in 0..3 {
        let names = list()?;
        let mut ids: HashSet<String> = unsent.clone();
        let mut missing = false;
        for name in &names {
            let path =
                fs::checked_path(root, &format!(".creator/prompt-queues/{name}"), false).ok()?;
            let doc = match fs::read_json(&path) {
                Ok(v) => v,
                Err(_) => {
                    missing = true;
                    break;
                }
            };
            let rows = doc["rows"].as_array()?;
            for row in rows {
                let attachments = row["payload"]["attachments"].as_array()?;
                for a in attachments {
                    // A queued attachment that is not an object is a ledger
                    // nobody recognises: Node keeps every candidate then.
                    if !a.is_object() {
                        return None;
                    }
                    let Some(id) = a.get("id") else {
                        continue;
                    };
                    if id.is_null() {
                        continue;
                    }
                    let id = id.as_str()?;
                    if !id.is_empty() {
                        ids.insert(id.to_owned());
                    }
                }
            }
        }
        if missing {
            continue;
        }
        if list()? == names {
            return Some(ids);
        }
    }
    None
}
pub(super) fn expire_unreferenced(
    root: &std::path::Path,
    rows: &mut Vec<serde_json::Value>,
    now: &str,
) -> Result<bool, AttachmentError> {
    use codevalanche_projects::fs;
    let now = chrono::DateTime::parse_from_rfc3339(now).map_err(|_| {
        AttachmentError::new(
            500,
            "parse_error",
            "Chat attachment index could not be parsed.",
        )
    })?;
    let cutoff = now.timestamp_millis() - 24 * 60 * 60 * 1000;
    let candidates: Vec<usize> = rows
        .iter()
        .enumerate()
        .filter_map(|(i, row)| {
            let created = chrono::DateTime::parse_from_rfc3339(row["createdAt"].as_str()?).ok()?;
            (row["consumedAt"].is_null()
                && row.get("acceptedSnapshotHold").is_none()
                && created.timestamp_millis() < cutoff)
                .then_some(i)
        })
        .collect();
    if candidates.is_empty() {
        return Ok(false);
    }
    let Some(references) = queue_attachment_references(root) else {
        return Ok(false);
    };
    let mut expired = std::collections::HashSet::new();
    for i in candidates {
        let row = &rows[i];
        let id = row["id"].as_str().unwrap();
        if references.contains(id) {
            continue;
        }
        let stored = row["assetRelativePath"]
            .as_str()
            .unwrap()
            .trim()
            .replace('\\', "/");
        let relative = if stored == ".creator" || stored.starts_with(".creator/") {
            stored
        } else {
            format!(".creator/{stored}")
        };
        let path = fs::checked_path(root, &relative, true).map_err(|_| {
            AttachmentError::new(400, "invalid_attachment", "Workspace path is not allowed.")
        })?;
        match std::fs::remove_file(path) {
            Ok(()) => (),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
            Err(_) => {
                return Err(AttachmentError::new(
                    500,
                    "parse_error",
                    "Attachment expiry failed.",
                ))
            }
        }
        expired.insert(id.to_owned());
    }
    if expired.is_empty() {
        return Ok(false);
    }
    rows.retain(|row| !row["id"].as_str().is_some_and(|id| expired.contains(id)));
    Ok(true)
}

pub(super) fn remove_quiet_empty_batches(root: &std::path::Path, now: &str) {
    let Ok(instant) = chrono::DateTime::parse_from_rfc3339(now) else {
        return;
    };
    let Ok(base) =
        codevalanche_projects::fs::checked_path(root, ".creator/chat-attachments", false)
    else {
        return;
    };
    let Ok(entries) = std::fs::read_dir(&base) else {
        return;
    };
    let cutoff = instant.timestamp_millis() - 60_000;
    for entry in entries.flatten() {
        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };
        let Some(suffix) = name.strip_prefix("cab_") else {
            continue;
        };
        if suffix.is_empty()
            || suffix.len() > 92
            || !suffix
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        {
            continue;
        }
        let Ok(path) = codevalanche_projects::fs::checked_path(
            root,
            &format!(".creator/chat-attachments/{name}"),
            false,
        ) else {
            continue;
        };
        let Ok(meta) = std::fs::symlink_metadata(&path) else {
            continue;
        };
        if !meta.is_dir() || meta.file_type().is_symlink() {
            continue;
        }
        if codevalanche_platform::paths::is_reparse(&meta) {
            continue;
        }
        let modified = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as i64);
        if modified.is_some_and(|t| t <= cutoff) {
            let _ = std::fs::remove_dir(path);
        }
    }
}
