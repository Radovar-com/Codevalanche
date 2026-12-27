//! Strict, manual T3 v2 timeline. See IMPORT-APPS.md for the pinned public schema.
use super::{sources::label, wire, ImportService};
use codevalanche_conversation_import::{ExternalConversation, ExternalMessage};
use rusqlite::{Connection, Error, Result};
use sha2::{Digest, Sha256};
use std::collections::HashSet;

const ID: &str = "t3-code";
const MAX_ROWS: usize = 100_000;
const MAX_BYTES: usize = 32 * 1024 * 1024;
const TABLES: [(&str, &str); 6] = [
    ("threads", "thread_id"),
    ("provider_threads", "provider_thread_id"),
    ("runs", "run_id"),
    ("run_attempts", "attempt_id"),
    ("turn_items", "turn_item_id"),
    ("messages", "message_id"),
];

struct Preview {
    rows: Vec<ExternalConversation>,
    fingerprint: String,
}

impl ImportService {
    fn t3_read(&self) -> Option<Preview> {
        self.manual_snapshot(&self.t3_db()?, read)
    }

    pub(super) fn t3_preview(&self) -> crate::Result<wire::Encoded<wire::ImportSources>> {
        let preview = self.t3_read();
        let count = preview.as_ref().map_or(0, |p| p.rows.len());
        wire::ImportSources::preview(wire::Preview {
            ok: wire::Success,
            manual_t3: true,
            t3_preview: preview.as_ref().filter(|_| count > 0).map(|p| p.fingerprint.clone()),
            sources: vec![wire::PreviewSource {
                source_id: ID.into(), label: label(ID).into(), installed: false,
                available: preview.is_some(), conversation_count: count,
                unavailable_reason: preview.is_none().then(|| "unavailable".into()), storage_path: None,
            }],
        })
    }

    pub(super) fn t3_verified(&self, fingerprint: &str) -> Option<Vec<ExternalConversation>> {
        self.t3_read()
            .filter(|p| !p.rows.is_empty() && p.fingerprint == fingerprint)
            .map(|p| p.rows)
    }
}

fn read(db: &Connection) -> Result<Preview> {
    // Require real projection tables with their original single-column keys.
    // Preparing the timeline additionally checks every column used for visibility.
    for (suffix, key) in TABLES {
        let table = format!("orchestration_v2_projection_{suffix}");
        let valid: bool = db.query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_list
               WHERE schema='main' AND type='table' AND name=?1)
             AND (SELECT group_concat(name) FROM pragma_table_info(?1) WHERE pk>0)=?2",
            [&table, key],
            |r| r.get(0),
        )?;
        if !valid {
            return Err(Error::InvalidQuery);
        }
    }
    let mut statement = db.prepare(include_str!("t3.sql"))?;
    let mut rows = statement.query([])?;
    let mut conversations: Vec<ExternalConversation> = Vec::new();
    let mut digest = Sha256::new();
    let mut seen = HashSet::new();
    let mut remaining = MAX_BYTES;
    while let Some(row) = rows.next()? {
        let mut fields = [""; 9];
        for (index, field) in fields.iter_mut().enumerate() {
            let value = row
                .get_ref(index)?
                .as_str()
                .map_err(|_| Error::InvalidQuery)?;
            remaining = remaining
                .checked_sub(value.len())
                .ok_or(Error::InvalidQuery)?;
            digest.update((value.len() as u64).to_le_bytes());
            digest.update(value.as_bytes());
            *field = value;
        }
        let [thread, title, created, updated, _, message, at, role, text] = fields;
        if seen.len() >= MAX_ROWS
            || title.len() > 4096
            || [thread, message]
                .iter()
                .any(|id| id.trim().is_empty() || id.len() > 512)
            || [created, updated, at]
                .iter()
                .any(|s| chrono::DateTime::parse_from_rfc3339(s).is_err())
            || !seen.insert(message.to_owned())
        {
            return Err(Error::InvalidQuery);
        }
        if text.trim().is_empty() {
            continue;
        }
        if conversations.last().is_none_or(|c| c.external_id != thread) {
            conversations.push(ExternalConversation {
                source_id: ID.into(),
                external_id: thread.into(),
                legacy_external_id: None,
                identity_message_ids: None,
                title: if title.trim().is_empty() {
                    label(ID)
                } else {
                    title
                }
                .into(),
                project_dir: None,
                source_path: None,
                branches: None,
                created_at: Some(created.into()),
                updated_at: Some(updated.into()),
                messages: Vec::new(),
            });
        }
        if let Some(conversation) = conversations.last_mut() {
            conversation.messages.push(ExternalMessage {
                role: role.into(),
                text: text.into(),
                external_id: message.into(),
                paired_external_id: None,
                created_at: at.into(),
                model: None,
            });
        }
    }
    Ok(Preview {
        rows: conversations,
        fingerprint: format!("{:x}", digest.finalize()),
    })
}
