//! The queue ledger files, read as files (`workspacePromptQueueLedgerFiles.ts`).
//!
//! Scheduling hints for the background wakeup, never an authority: which
//! conversations of a workspace could possibly hold queue work, from one
//! directory listing and the plain bytes, so the wakeup spares the authority a
//! read that could find nothing. Both spellings of a ledger's name count.
use crate::projection::js_trim;
use serde_json::Value;
use std::{
    collections::HashSet,
    io::ErrorKind,
    path::{Path, PathBuf},
};

/// `normalizePromptQueueConversationId`.
pub fn normalize_conversation_id(conversation_id: &str) -> Result<String, String> {
    let normalized = js_trim(conversation_id);
    if normalized.is_empty() || normalized.encode_utf16().count() > 96 {
        return Err("workspace_prompt_queue_conversation_invalid".into());
    }
    Ok(normalized.to_owned())
}
fn sanitize(value: &str) -> String {
    let mut out = String::new();
    let mut in_run = false;
    for c in value.chars() {
        if c.is_ascii_alphanumeric() || c == '_' || c == '-' {
            out.push(c);
            in_run = false;
        } else if !in_run {
            out.push('_');
            in_run = true;
        }
    }
    out
}
/// `sanitizeLegacyConversationSegment`.
pub fn legacy_segment(conversation_id: &str) -> String {
    let normalized: String = sanitize(js_trim(conversation_id)).chars().take(96).collect();
    if normalized.is_empty() {
        "default".into()
    } else {
        normalized
    }
}
/// `buildConversationPathSegment`.
pub fn path_segment(conversation_id: &str) -> Result<String, String> {
    use sha2::Digest;
    let canonical = normalize_conversation_id(conversation_id)?;
    let hint: String = sanitize(&canonical).chars().take(48).collect();
    let hint = if hint.is_empty() { "default".to_owned() } else { hint };
    Ok(format!("{hint}-{:x}", sha2::Sha256::digest(canonical.as_bytes())))
}
/// The queue directory under a workspace's metadata storage root.
pub fn directory(metadata_root: &Path) -> PathBuf {
    metadata_root.join(".creator").join("prompt-queues")
}

fn list(directory: &Path) -> Result<Option<Vec<(String, bool)>>, String> {
    match std::fs::read_dir(directory) {
        Ok(entries) => {
            let mut out = vec![];
            for entry in entries {
                let entry = entry.map_err(|e| e.to_string())?;
                let Ok(name) = entry.file_name().into_string() else { continue };
                // `Dirent.isFile()`: a link or anything else is not a plain file.
                let file = entry.file_type().is_ok_and(|t| t.is_file());
                out.push((name, file));
            }
            // libuv's scandir answers in byte order.
            out.sort();
            Ok(Some(out))
        }
        Err(error) if error.kind() == ErrorKind::NotFound || error.raw_os_error() == Some(20) => Ok(None),
        Err(error) => Err(error.to_string()),
    }
}

/// `readWorkspacePromptQueueLedgerPresence`: `None` when there is no queue
/// directory (or it is empty); otherwise the file names it holds.
pub fn presence(directory: &Path) -> Result<Option<HashSet<String>>, String> {
    let Some(names) = list(directory)? else { return Ok(None) };
    if names.is_empty() {
        return Ok(None);
    }
    Ok(Some(names.into_iter().map(|(name, _)| name).collect()))
}
/// Whether `conversation_id` has a ledger file under either spelling.
pub fn present(names: &HashSet<String>, conversation_id: &str) -> Result<bool, String> {
    let canonical = normalize_conversation_id(conversation_id)?;
    Ok(names.contains(&format!("{}.json", path_segment(&canonical)?))
        || names.contains(&format!("{}.json", legacy_segment(&canonical))))
}

#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct WorkHint {
    /// Conversation id (as the ledger records it) -> whether its queue may hold anything, in first-seen order.
    pub conversations: Vec<(String, bool)>,
    /// A queue file this read cannot attribute to a conversation.
    pub unattributed: bool,
}
impl WorkHint {
    fn set(&mut self, id: &str, may: bool) {
        match self.conversations.iter_mut().find(|(k, _)| k == id) {
            Some(slot) => slot.1 = may,
            None => self.conversations.push((id.to_owned(), may)),
        }
    }
    pub fn may_hold(&self) -> Vec<String> {
        self.conversations.iter().filter(|(_, may)| *may).map(|(id, _)| id.clone()).collect()
    }
}

/// `readLedgerFileWorkVerdict`: `None` when the bytes cannot be judged.
fn verdict(path: &Path) -> Option<(Option<String>, bool)> {
    let bytes = match std::fs::read(path) {
        Ok(bytes) => bytes,
        // Gone between the listing and the read: it holds nothing now.
        Err(error) if error.kind() == ErrorKind::NotFound => return Some((None, false)),
        Err(_) => return None,
    };
    let source = String::from_utf8_lossy(&bytes);
    if js_trim(&source).is_empty() {
        return None;
    }
    let raw: Value = serde_json::from_str(&source).ok()?;
    let document = raw.as_object()?;
    let conversation = document
        .get("conversationId")
        .and_then(Value::as_str)
        .map(js_trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let rows = document.get("rows");
    let draft = document.get("draftTransfer").is_some_and(|v| match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|n| n != 0.0 && !n.is_nan()),
        Value::String(s) => !s.is_empty(),
        _ => true,
    });
    let may = !rows.is_some_and(Value::is_array) || rows.and_then(Value::as_array).is_some_and(|r| !r.is_empty()) || draft;
    Some((conversation, may))
}

/// `readWorkspacePromptQueueLedgerWorkHint`. `None`: no queue directory.
pub fn work_hint(directory: &Path, conversation_ids: Option<&[String]>) -> Result<Option<WorkHint>, String> {
    let Some(entries) = list(directory)? else { return Ok(None) };
    let mut hint = WorkHint::default();
    let wanted: Option<Vec<(String, String)>> = match conversation_ids {
        Some(ids) => {
            let mut wanted = vec![];
            for id in ids {
                let canonical = normalize_conversation_id(id)?;
                hint.set(&canonical, false);
                wanted.push((format!("{}.json", path_segment(&canonical)?), canonical.clone()));
                wanted.push((format!("{}.json", legacy_segment(&canonical)), canonical));
            }
            Some(wanted)
        }
        None => None,
    };
    for (name, file) in entries.iter().filter(|(name, _)| name.ends_with(".json")) {
        // `new Map(...).get(name)`: the LAST pair with this name wins.
        let expected = wanted
            .as_ref()
            .and_then(|w| w.iter().rev().find(|(n, _)| n == name).map(|(_, id)| id.clone()));
        if wanted.is_some() && expected.is_none() {
            continue;
        }
        let judged = if *file { verdict(&directory.join(name)) } else { None };
        if judged.as_ref().is_some_and(|(_, may)| !may) {
            continue;
        }
        match expected.or_else(|| judged.and_then(|(id, _)| id)) {
            Some(id) => hint.set(&id, true),
            None => hint.unattributed = true,
        }
    }
    Ok(Some(hint))
}
