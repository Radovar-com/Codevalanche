//! A restored attachment index can predate the profile's deletion record.
//! Inspect references only. Never remove an asset, edit a backup, or grant
//! file access from text in a message.
use super::{disk, error, read, record, ProjectsContext, ProjectsResult, LOCAL};
use serde::Deserialize;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{collections::BTreeSet, fs, path::Path};

type Ids = BTreeSet<String>;

#[derive(Deserialize)]
struct Deleted {
    #[serde(rename = "conversationId")]
    id: String,
}

// Only deserialize attachment-bearing fields. Ignore message bodies, including
// legacy text containing isolated UTF-16 units.
#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct References {
    conversation_id: String,
    attachments: Option<Vec<Value>>,
    message: Option<Box<Self>>,
    operations: Vec<Self>,
    rows: Vec<Self>,
    messages: Vec<Self>,
}

fn path_key(path: &str) -> String {
    let path = path.trim().replace('\\', "/");
    codevalanche_platform::paths::path_key(path.strip_prefix(".creator/").unwrap_or(&path))
}

impl References {
    fn collect(&self, selected: &[Value], found: &mut Ids) {
        for item in self.attachments.iter().flatten() {
            for row in selected {
                let Some(id) = row["id"].as_str() else {
                    continue;
                };
                let matches_path = |key: &str| {
                    item[key]
                        .as_str()
                        .zip(row["assetRelativePath"].as_str())
                        .is_some_and(|(a, b)| path_key(a) == path_key(b))
                };
                if item["id"] == id || matches_path("assetRelativePath") || matches_path("path") {
                    found.insert(id.to_owned());
                }
            }
        }
        if let Some(message) = &self.message {
            message.collect(selected, found);
        }
        for item in self
            .operations
            .iter()
            .chain(&self.rows)
            .chain(&self.messages)
        {
            item.collect(selected, found);
        }
    }
}

fn collect(dir: &Path, selected: &[Value], found: &mut Ids) -> ProjectsResult<()> {
    disk::assert_physical_directory(dir)?;
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        let path = entry.path();
        let kind = entry.file_type()?;
        if kind.is_dir() {
            collect(&path, selected, found)?;
        } else {
            if !kind.is_file() {
                return Err(error(
                    404,
                    "attachment_not_found",
                    "Chat attachment was not found.",
                ));
            }
            let bytes = disk::read_verified(&path)?;
            let text = String::from_utf8_lossy(&bytes);
            if text.contains("attachments") || text.contains("\\u") {
                serde_json::from_slice::<References>(&bytes)?.collect(selected, found);
            }
        }
    }
    Ok(())
}

/// Used by both Studio and native material readers. Check the destination
/// profile even when the first request after a restore is for an asset.
pub fn check_restored_attachments(
    ctx: &ProjectsContext,
    root: &Path,
    wid: &str,
    selected: &[Value],
    queued: impl FnOnce() -> Option<Ids>,
) -> ProjectsResult<()> {
    let mut deleted = Ids::new();
    for file in [record(ctx, wid)?, root.join(LOCAL)] {
        if !file.try_exists()? {
            continue;
        }
        if let Some(bytes) = read(&file)? {
            deleted.extend(
                serde_json::from_slice::<Vec<Deleted>>(&bytes)?
                    .into_iter()
                    .map(|r| r.id),
            );
        }
    }
    if deleted.is_empty() || selected.is_empty() {
        return Ok(());
    }

    let mut gone = Ids::new();
    let mut live = Ids::new();
    let creator = root.join(".creator");
    if let Some(bytes) = read(&creator.join("conversation-messages.json"))? {
        for message in serde_json::from_slice::<References>(&bytes)?.messages {
            let ids = if deleted.contains(message.conversation_id.trim()) {
                &mut gone
            } else {
                &mut live
            };
            message.collect(selected, ids);
        }
    }

    // Same 24 hex digits as messages::journal::key. Look inside deleted
    // stores first. Ordinary deletion has already removed these directories.
    let keys: Ids = deleted
        .iter()
        .map(|id| format!("{:x}", Sha256::digest(id.as_bytes()))[..24].to_owned())
        .collect();
    let stores = creator.join("conversation-messages-v2");
    let mut others = Vec::new();
    if stores.try_exists()? {
        disk::assert_physical_directory(&stores)?;
        for generation in fs::read_dir(stores)? {
            let generation = generation?.path();
            disk::assert_physical_directory(&generation)?;
            for chat in fs::read_dir(generation)? {
                let chat = chat?;
                let id = chat.file_name().to_string_lossy().to_ascii_lowercase();
                if keys.contains(&id) {
                    collect(&chat.path(), selected, &mut gone)?;
                } else {
                    others.push(chat.path());
                }
            }
        }
    }
    if gone.is_subset(&live) {
        return Ok(());
    }
    // A snapshot hold protects bytes from deletion. Only a separate live
    // reference, including a queued prompt, proves the attachment is shared.
    live.extend(queued().unwrap_or_default());
    for chat in others {
        if gone.is_subset(&live) {
            break;
        }
        collect(&chat, selected, &mut live)?;
    }
    if !gone.is_subset(&live) {
        return Err(error(
            404,
            "attachment_not_found",
            "Chat attachment was not found.",
        ));
    }
    Ok(())
}
