//! Public ZCode session-store (zai-org/ZCode, apps/zcode-cli/packages/adapters/
//! src/storage/session-store/{paths,migrations,codecs,repositories/messages}.ts).
//! Only after a Settings action. Never inspect provider config, tool results,
//! session entries, reasoning, child tasks, deleted or archived sessions.
use super::{
    sources::{iso, Detection},
    ImportService,
};
use codevalanche_conversation_import::{ExternalConversation, ExternalMessage, JsString};
use rusqlite::Connection;

const UNAVAILABLE: &str = "ZCode history unavailable";
const MAX_TEXT: usize = 32 * 1024 * 1024;
const MAX_PARTS: usize = 100_000;
type ReadResult<T> = Result<T, String>;

// The preview and reader must select exactly the same messages. Require the
// current schema, including the deletion marker and persisted sequence order.
const VISIBLE: &str = "
 FROM session s JOIN message m ON m.session_id=s.id
 JOIN part p ON p.session_id=s.id AND p.message_id=m.id
 WHERE s.task_type='interactive' AND s.parent_id IS NULL
 AND s.time_deleted IS NULL AND s.time_archived IS NULL AND s.id<>'' AND m.id<>''
 AND json_extract(m.data,'$.role') IN ('user','assistant')
 AND json_extract(p.data,'$.type')='text'
 AND coalesce(json_extract(p.data,'$.synthetic'),0)=0
 AND coalesce(json_extract(p.data,'$.ignored'),0)=0
 AND json_type(p.data,'$.text')='text'
 AND length(trim(json_extract(p.data,'$.text'),char(9,10,13,32)))>0";
const ORDER: &str = " ORDER BY s.id,m.sequence IS NULL,m.sequence,m.time_created,m.rowid,
 p.sequence IS NULL,p.sequence,p.time_created,p.id";
const SELECT: &str = "SELECT s.id,s.title,s.time_created,s.time_updated,m.id,m.time_created,
 json_extract(m.data,'$.role'),json_extract(p.data,'$.text')";

impl ImportService {
    fn zcode_snapshot<T>(
        &self,
        mut read: impl FnMut(&Connection) -> rusqlite::Result<T>,
    ) -> ReadResult<T> {
        let path = self.zcode_db().ok_or(UNAVAILABLE)?;
        self.manual_snapshot(&path, |db| {
            let tables: i64 = db
                .query_row(
                    "SELECT count(*) FROM pragma_table_list
                 WHERE schema='main' AND type='table' AND name IN ('session','message','part')",
                    [],
                    |row| row.get(0),
                )?;
            if tables != 3 {
                return Err(rusqlite::Error::InvalidQuery);
            }
            read(db)
        })
        .ok_or_else(|| UNAVAILABLE.into())
    }

    pub(super) fn zcode_preview(&self) -> Detection {
        let count = self.zcode_snapshot(|db| {
            db.prepare(&format!("{SELECT}{VISIBLE}{ORDER}"))?;
            db.query_row(
                &format!("SELECT count(*), coalesce(sum(parts),0), coalesce(sum(bytes),0),
                          coalesce(max(max_id),0), coalesce(max(title_size),0)
                          FROM (SELECT count(*) AS parts,
                            sum(length(CAST(json_extract(p.data,'$.text') AS BLOB)))
                                + length(CAST(s.id AS BLOB)) + length(CAST(s.title AS BLOB)) AS bytes,
                            max(max(length(CAST(s.id AS BLOB)),length(CAST(m.id AS BLOB)))) AS max_id,
                            length(CAST(s.title AS BLOB)) AS title_size
                            {VISIBLE} GROUP BY s.id)"),
                [],
                |row| {
                    if row.get::<_, i64>(1)? > MAX_PARTS as i64 || row.get::<_, i64>(2)? > MAX_TEXT as i64
                        || row.get::<_, i64>(3)? > 512 || row.get::<_, i64>(4)? > 4096 {
                        return Err(rusqlite::Error::InvalidQuery);
                    }
                    row.get::<_, u32>(0).map(|count| count as usize)
                },
            )
        });
        Detection {
            source_id: "zcode".into(),
            label: "ZCode".into(),
            installed: false, // The preview reports archive availability only.
            available: count.is_ok(),
            unavailable_reason: count.as_ref().err().cloned(),
            conversation_count: count.unwrap_or_default(),
            storage_path: None,
        }
    }

    pub(super) fn zcode_rows(&self) -> ReadResult<Vec<ExternalConversation>> {
        self.zcode_snapshot(read_rows)
    }
}

fn read_rows(db: &Connection) -> rusqlite::Result<Vec<ExternalConversation>> {
    let mut statement = db.prepare(&format!("{SELECT}{VISIBLE}{ORDER}"))?;
    let mut rows = statement.query([])?;
    let mut conversations: Vec<ExternalConversation> = Vec::new();
    let mut remaining = MAX_TEXT;
    let mut parts = 0;
    while let Some(row) = rows.next()? {
        parts += 1;
        if parts > MAX_PARTS {
            return Err(rusqlite::Error::InvalidQuery);
        }
        let session = &*row.get::<_, String>(0)?;
        let message = &*row.get::<_, String>(4)?;
        let text = &*row.get::<_, String>(7)?;
        let title = &*row.get::<_, String>(1)?;
        if session.len() > 512 || message.len() > 512 || title.len() > 4096 {
            return Err(rusqlite::Error::InvalidQuery);
        }
        remaining = remaining
            .checked_sub(text.len())
            .ok_or(rusqlite::Error::InvalidQuery)?;
        if conversations
            .last()
            .is_none_or(|c| c.external_id != session)
        {
            remaining = remaining
                .checked_sub(title.len() + session.len())
                .ok_or(rusqlite::Error::InvalidQuery)?;
            conversations.push(ExternalConversation {
                source_id: "zcode".into(),
                external_id: session.into(),
                legacy_external_id: None,
                identity_message_ids: None,
                title: if title.trim().is_empty() {
                    "ZCode".into()
                } else {
                    title.into()
                },
                project_dir: None,
                source_path: None,
                branches: None,
                created_at: Some(iso(row.get(2)?)),
                updated_at: Some(iso(row.get(3)?)),
                messages: Vec::new(),
            });
        }
        let messages = &mut conversations.last_mut().expect("session inserted").messages;
        if let Some(previous) = messages.last_mut().filter(|m| m.external_id == message) {
            previous.text.push_str("\n");
            previous.text.push_str(text);
        } else {
            messages.push(ExternalMessage {
                role: row.get(6)?,
                text: JsString::from(text),
                external_id: message.into(),
                paired_external_id: None,
                created_at: iso(row.get(5)?),
                model: None,
            });
        }
    }
    Ok(conversations)
}
