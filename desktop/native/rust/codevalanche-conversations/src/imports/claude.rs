use super::{raw::Json, sources::*};
use codevalanche_conversation_import::{
    title_from_text, ExternalConversation, ExternalMessage, JsString,
};
use std::path::Path;
pub fn parse(path: &Path, mtime: &str) -> Option<ExternalConversation> {
    let session = path_js(Path::new(path.file_stem()?));
    let bytes = std::fs::read(path).ok()?;
    let raw = String::from_utf8_lossy(&bytes);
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
        let text = text_parts(envelope.get("content"), &["text"]).trim();
        if text.is_empty()
            || [
                "<command-name>",
                "<local-command-stdout>",
                "<system-reminder>",
            ]
            .iter()
            .any(|s| text.starts_with(s))
        {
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
            first_user = Some(text.clone());
        }
        messages.push(ExternalMessage {
            role: role.into(),
            text,
            created_at,
            external_id,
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
    })
}
