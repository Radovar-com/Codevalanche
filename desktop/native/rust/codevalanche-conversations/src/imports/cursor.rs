//! Cursor is always read through a private database + WAL copy.
use super::{raw::Json, sources::*};
use codevalanche_conversation_import::{
    title_from_text, ExternalConversation, ExternalMessage, JsString,
};
use rusqlite::{Connection, OpenFlags, OptionalExtension};
use std::{
    collections::HashSet,
    path::{Path, PathBuf},
};
type Result<T> = std::result::Result<T, String>;
/// A private read-only snapshot of the live database for this one import: scratch output,
/// streamed through the canonical scratch door (the database can be large).
fn scratch_copy(source: &Path, target: &Path) -> std::io::Result<u64> {
    let mut from = std::fs::File::open(source)?;
    let mut to = codevalanche_fs_journal::atomic::open_scratch_file(target)?;
    std::io::copy(&mut from, &mut to)
}
pub(super) fn copied<T>(
    roots: &SourceRoots,
    source: &Path,
    mut f: impl FnMut(&Connection) -> Result<T>,
) -> Result<T> {
    let temporary = roots.physical_path(&roots.temporary)?;
    std::fs::create_dir_all(&temporary).map_err(|e| e.to_string())?;
    let temp = tempfile::Builder::new()
        .prefix("cursor-import-")
        .tempdir_in(&temporary)
        .map_err(|e| e.to_string())?;
    let target = temp.path().join("state.vscdb");
    scratch_copy(source, &target).map_err(|e| e.to_string())?;
    let mut wal = source.as_os_str().to_os_string();
    wal.push("-wal");
    let wal = PathBuf::from(wal);
    if wal.exists() {
        scratch_copy(&wal, &temp.path().join("state.vscdb-wal")).map_err(|e| e.to_string())?;
    }
    if let Ok(db) = Connection::open_with_flags(&target, OpenFlags::SQLITE_OPEN_READ_ONLY) {
        if let Ok(v) = f(&db) {
            return Ok(v);
        }
    }
    let db = Connection::open_with_flags(&target, OpenFlags::SQLITE_OPEN_READ_WRITE)
        .map_err(|e| e.to_string())?;
    f(&db)
}
fn row_text(row: &rusqlite::Row<'_>, column: usize) -> rusqlite::Result<String> {
    use rusqlite::types::ValueRef;
    Ok(match row.get_ref(column)? {
        ValueRef::Text(s) | ValueRef::Blob(s) => String::from_utf8_lossy(s).into_owned(),
        _ => String::new(),
    })
}
fn json_text(db: &Connection, key: &JsString) -> Option<Json> {
    // SQLite binds Node strings as UTF-8, replacing isolated surrogates at
    // that external encoding boundary. The persisted bubble ID stays UTF-16.
    let key = key.to_utf8_lossy();
    let value = db
        .query_row("SELECT value FROM cursorDiskKV WHERE key = ?", [key], |r| {
            row_text(r, 0)
        })
        .optional()
        .ok()
        .flatten()?;
    serde_json::from_str(&value).ok()
}
#[derive(Default)]
struct Header {
    workspace: Option<JsString>,
    subagent: bool,
    updated: Option<f64>,
}
fn header(db: &Connection, id: &str) -> Header {
    db.query_row(
        "SELECT workspaceId, isSubagent, lastUpdatedAt FROM composerHeaders WHERE composerId = ?",
        [id],
        |r| {
            Ok(Header {
                workspace: r
                    .get::<_, Option<String>>(0)?
                    .filter(|s| !s.trim().is_empty())
                    .map(|s| s.trim().to_string().into()),
                subagent: r.get::<_, i64>(1).unwrap_or(0) == 1,
                updated: r
                    .get::<_, Option<f64>>(2)
                    .unwrap_or(None)
                    .filter(|n| valid_stamp(*n)),
            })
        },
    )
    .optional()
    .ok()
    .flatten()
    .unwrap_or_default()
}
fn valid_stamp(n: f64) -> bool {
    n.is_finite()
        && n.abs() <= 8_640_000_000_000_000.
        && chrono::DateTime::from_timestamp_millis(n as i64).is_some()
}
fn timestamp(value: &Json) -> Option<f64> {
    value.number().filter(|n| valid_stamp(*n))
}
fn nonempty(v: &Json) -> Option<JsString> {
    v.string().map(JsString::trim).filter(|s| !s.is_empty())
}
fn bubbles(db: &Connection, id: &JsString, composer: &Json) -> Vec<(String, JsString, JsString)> {
    let map = composer.get("conversationMap");
    let headers = composer.get("fullConversationHeadersOnly").array();
    let mut ordered = Vec::<(Option<JsString>, Json)>::new();
    if !headers.is_empty() {
        for h in headers {
            let Some(bubble_id) = nonempty(h.get("bubbleId")) else {
                continue;
            };
            let inline = map.get_js(&bubble_id);
            let bubble = if inline.object().is_some() {
                inline.clone()
            } else {
                let mut k = JsString::from("bubbleId:");
                k.push(id);
                k.push_str(":");
                k.push(&bubble_id);
                json_text(db, &k).unwrap_or_default()
            };
            ordered.push((Some(bubble_id), bubble));
        }
    } else if matches!(composer.get("conversation"), Json::Array(_)) {
        for bubble in composer.get("conversation").array() {
            if bubble.object().is_some() {
                ordered.push((nonempty(bubble.get("bubbleId")), bubble.clone()));
            }
        }
    } else {
        for (id, bubble) in map.entries_js() {
            if bubble.object().is_some() {
                ordered.push((Some(id.clone()), bubble.clone()));
            }
        }
    }
    let mut kept = Vec::new();
    let mut seen = HashSet::new();
    for (index, (bid, bubble)) in ordered.into_iter().enumerate() {
        let role = match bubble.get("type").number() {
            Some(1.) => "user",
            Some(2.) => "assistant",
            _ => continue,
        };
        let Some(text) = nonempty(bubble.get("text")) else {
            continue;
        };
        if let Some(bid) = &bid {
            if !seen.insert(bid.clone()) {
                continue;
            }
        }
        let external = bid.unwrap_or_else(|| {
            let mut k = id.clone();
            k.push_str(&format!(":{index}"));
            k
        });
        kept.push((role.into(), text, external));
    }
    kept
}
fn conversation(
    roots: &SourceRoots,
    db: &Connection,
    source: &Path,
    id: &str,
    composer: &Json,
    since: Option<f64>,
) -> Option<ExternalConversation> {
    if composer.object().is_none() {
        return None;
    }
    let h = header(db, id);
    if h.subagent {
        return None;
    }
    let created = timestamp(composer.get("createdAt"));
    let updated = timestamp(composer.get("lastUpdatedAt")).or(h.updated);
    if since.is_some_and(|s| updated.is_some_and(|n| n < s)) {
        return None;
    }
    let id_js = JsString::from(id);
    let bubbles = bubbles(db, &id_js, composer);
    let first = bubbles
        .iter()
        .find(|b| b.0 == "user")
        .map(|b| b.1.clone())
        .unwrap_or_default();
    let title = nonempty(composer.get("name"))
        .or_else(|| nonempty(composer.get("subtitle")))
        .unwrap_or_else(|| {
            let title = title_from_text(&first);
            if title.is_empty() {
                "Cursor chat".into()
            } else {
                title
            }
        });
    let fallback = std::fs::metadata(source)
        .ok()
        .and_then(|m| m.modified().ok())
        .map(millis)
        .unwrap_or(0) as f64;
    let start = created.or(updated).unwrap_or(fallback);
    let end = updated.unwrap_or(start).max(start);
    let count = bubbles.len();
    let messages = bubbles
        .into_iter()
        .enumerate()
        .map(|(i, (role, text, external_id))| ExternalMessage {
            role,
            text,
            external_id,
            created_at: iso(if count <= 1 {
                start as i64
            } else {
                (start + (end - start) * i as f64 / (count - 1) as f64 + 0.5).floor() as i64
            }),
            model: None,
        })
        .collect();
    let project = h
        .workspace
        .filter(|id| safe_filename(id))
        .and_then(|id| js_path(&id))
        .and_then(|id| {
            let user = source.parent()?.parent()?;
            let text = std::fs::read_to_string(
                user.join("workspaceStorage")
                    .join(id)
                    .join("workspace.json"),
            )
            .ok()?;
            let j = serde_json::from_str::<Json>(&text).ok()?;
            decode_uri(&j.get("folder").text()?)
        });
    let _ = roots;
    Some(ExternalConversation {
        source_id: "cursor".into(),
        external_id: id_js,
        legacy_external_id: None,
        identity_message_ids: None,
        title,
        project_dir: project.map(Into::into),
        created_at: created.map(|n| iso(n as i64)),
        updated_at: updated.map(|n| iso(n as i64)),
        messages,
        source_path: absolute_source_path(source),
    })
}
fn decode_uri(uri: &str) -> Option<String> {
    let s = uri.strip_prefix("file://")?;
    let b = s.as_bytes();
    let mut out = Vec::new();
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' {
            let hex = std::str::from_utf8(b.get(i + 1..i + 3)?).ok()?;
            out.push(u8::from_str_radix(hex, 16).ok()?);
            i += 3;
        } else {
            out.push(b[i]);
            i += 1;
        }
    }
    let s = String::from_utf8(out).ok()?;
    if s.is_empty() {
        return None;
    }
    if let Some(t) = s.strip_prefix('/') {
        let b = t.as_bytes();
        if b.len() >= 2
            && b[0].is_ascii_alphabetic()
            && b[1] == b':'
            && (b.len() == 2 || matches!(b[2], b'/' | b'\\'))
        {
            return Some(t.replace('/', "\\"));
        }
        Some(s)
    } else {
        Some(format!("\\\\{}", s.replace('/', "\\")))
    }
}
pub fn count(roots: &SourceRoots) -> Result<usize> {
    let p = roots.physical_cursor_db()?;
    if !p.is_file() {
        return Ok(0);
    }
    copied(roots, &p, |db| {
        db.query_row(
            "SELECT COUNT(*) FROM cursorDiskKV WHERE key LIKE 'composerData:%'",
            [],
            |r| r.get::<_, i64>(0),
        )
        .map(|n| n as usize)
        .map_err(|e| e.to_string())
    })
}
pub fn list(roots: &SourceRoots, since: Option<f64>) -> Result<Vec<ExternalConversation>> {
    let p = roots.physical_cursor_db()?;
    if !p.is_file() {
        return Ok(Vec::new());
    }
    copied(roots, &p, |db| {
        let mut stmt = db
            .prepare("SELECT key, value FROM cursorDiskKV WHERE key LIKE 'composerData:%'")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| Ok((row_text(r, 0)?, row_text(r, 1)?)))
            .map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        for row in rows {
            let (key, value) = row.map_err(|e| e.to_string())?;
            let id = key.strip_prefix("composerData:").unwrap_or("");
            if id.is_empty() {
                continue;
            }
            let Ok(j) = serde_json::from_str::<Json>(&value) else {
                continue;
            };
            if let Some(c) = conversation(roots, db, &p, id, &j, since) {
                out.push(c);
            }
        }
        Ok(out)
    })
}
pub fn find(
    roots: &SourceRoots,
    id: &JsString,
    hint: Option<&JsString>,
) -> Result<Option<ExternalConversation>> {
    let Some(id_text) = String::from_utf16(id.trim().units())
        .ok()
        .filter(|s| !s.is_empty())
    else {
        return Ok(None);
    };
    let mut candidates = hint
        .map(JsString::trim)
        .filter(|hint| !hint.is_empty())
        .as_ref()
        .and_then(js_path)
        .map(|p| roots.physical_path(&p))
        .transpose()?
        .into_iter()
        .collect::<Vec<_>>();
    let default = roots.physical_cursor_db()?;
    if !candidates.contains(&default) {
        candidates.push(default);
    }
    for p in candidates {
        if !p.is_file() {
            continue;
        }
        if let Ok(Some(c)) = copied(roots, &p, |db| {
            let mut key = JsString::from("composerData:");
            key.push_str(&id_text);
            Ok(json_text(db, &key).and_then(|j| conversation(roots, db, &p, &id_text, &j, None)))
        }) {
            return Ok(Some(c));
        }
    }
    Ok(None)
}

#[cfg(test)]
#[path = "../../../../../../tests/chat/fn4-cursor-private.rs"]
mod tests;
