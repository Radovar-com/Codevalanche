use super::{raw::Json, sources::*};
use codevalanche_conversation_import::{
    title_from_text, ExternalConversation, ExternalMessage, JsString,
};
use std::path::Path;
/// What Claude Code writes into a person's message on its own.
const ADDED_TAGS: [&str; 6] = [
    "command-name",
    "command-message",
    "command-args",
    "local-command-stdout",
    "local-command-stderr",
    "system-reminder",
];
/// Only a text that is nothing else: the same tags inside what a person wrote stay.
fn added_by_claude_code(text: &JsString) -> bool {
    let text = text.to_utf8_lossy();
    let text = text.trim();
    ["<command-name>", "<local-command-stdout>", "<system-reminder>"].iter().any(|tag| text.starts_with(tag))
        && after_tags(text, &ADDED_TAGS).is_empty()
}
pub fn parse(path: &Path, mtime: &str) -> Option<ExternalConversation> {
    parse_bytes(path, &std::fs::read(path).ok()?, mtime)
}
pub(super) fn parse_bytes(path: &Path, bytes: &[u8], mtime: &str) -> Option<ExternalConversation> {
    let session = path_js(Path::new(path.file_stem()?));
    let raw = String::from_utf8_lossy(bytes);
    let mut messages = Vec::new();
    let mut title = None;
    let mut project = None;
    let mut first_user = None;
    for (i, line) in raw.lines().enumerate() {
        let Ok(row) = serde_json::from_str::<Json>(line.trim()) else {
            continue;
        };
        if row.get("isSidechain").bool() || row.get("isMeta").bool() {
            continue;
        }
        if project.is_none() {
            project = row
                .get("cwd")
                .string()
                .filter(|s| !s.trim().is_empty())
                .cloned();
        }
        if row.get("type").eq("summary") {
            if title.is_none() {
                title = row
                    .get("summary")
                    .string()
                    .filter(|s| !s.trim().is_empty())
                    .map(title_from_text);
            }
            continue;
        }
        let role = if row.get("type").eq("user") {
            "user"
        } else if row.get("type").eq("assistant") {
            "assistant"
        } else {
            continue;
        };
        let envelope = row.get("message");
        let text = text_parts_without(envelope.get("content"), &["text"], added_by_claude_code).trim();
        if text.is_empty() {
            continue;
        }
        let external_id = row
            .get("uuid")
            .string()
            .filter(|s| !s.is_empty())
            .cloned()
            .unwrap_or_else(|| {
                let mut id = session.clone();
                id.push_str(&format!(":{i}"));
                id
            });
        let created_at = row
            .get("timestamp")
            .string()
            .filter(|s| valid_date(s))
            .and_then(|s| String::from_utf16(s.units()).ok())
            .unwrap_or_else(|| mtime.into());
        let model = if role == "assistant" {
            envelope
                .get("model")
                .string()
                .filter(|s| !s.is_empty())
                .cloned()
        } else {
            None
        };
        if role == "user" && first_user.is_none() {
            let shown = text.to_utf8_lossy();
            let asked = after_tags(&shown, &ADDED_TAGS);
            first_user = Some(if asked.len() == shown.len() { text.clone() } else { asked.into() });
        }
        messages.push(ExternalMessage {
            role: role.into(),
            text,
            created_at,
            external_id,
            paired_external_id: None,
            model,
        });
    }
    if messages.is_empty() {
        return None;
    }
    let title = title.unwrap_or_else(|| title_from_text(&first_user.unwrap_or_default()));
    Some(ExternalConversation {
        source_id: "claude-code".into(),
        external_id: session,
        legacy_external_id: None,
        identity_message_ids: None,
        title: if title.is_empty() {
            JsString::from("Claude Code session")
        } else {
            title
        },
        project_dir: project,
        created_at: Some(messages.first()?.created_at.clone()),
        updated_at: Some(messages.last()?.created_at.clone()),
        messages,
        source_path: absolute_source_path(path),
        branches: None,
    })
}
