//! Workspace-local SQLite v3 selector; selected snippets use index-core directly.
use crate::messages::{self, Message};
use crate::{Context, Error, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use codevalanche_index_core::conversation::{is_javascript_whitespace, normalize};
use rusqlite::{params, types::Value as SqlValue, Connection};
use serde_json::{json, Value};
use std::path::Path;
mod steps;
pub use steps::{step_texts_from_fold, RunStepTexts, StepText, RUN_TEXT_CHARS, STEP_TEXT_CHARS};
#[derive(Default)]
struct Delta {
    remove: Vec<(String, String)>,
    put: Vec<Message>,
    visibility: Vec<(String, bool)>,
}
thread_local! {static ACTIVE_DELTA:std::cell::RefCell<Option<Delta>>=const{std::cell::RefCell::new(None)};}
struct DeltaCustody;
impl Drop for DeltaCustody {
    fn drop(&mut self) {
        ACTIVE_DELTA.with(|d| {
            d.borrow_mut().take();
        });
    }
}
pub(crate) fn record_delta(remove: &[Message], put: &[Message]) {
    ACTIVE_DELTA.with(|d| {
        if let Some(d) = d.borrow_mut().as_mut() {
            d.remove.extend(
                remove
                    .iter()
                    .map(|m| (m.conversation_id.clone(), m.id.clone())),
            );
            d.put.extend_from_slice(put);
        }
    });
}
pub(crate) fn record_visibility(cid: &str, hidden: bool) {
    ACTIVE_DELTA.with(|d| {
        if let Some(d) = d.borrow_mut().as_mut() {
            d.visibility.push((cid.into(), hidden));
        }
    });
}
fn sql(e: rusqlite::Error) -> Error {
    Error::new(500, "conversation_search_failed", e.to_string())
}
fn gram(value: &str) -> String {
    format!(
        "g{}",
        value
            .chars()
            .map(|c| format!("{:06x}", c as u32))
            .collect::<String>()
    )
}
fn short(value: &str) -> String {
    let chars = value.chars().collect::<Vec<_>>();
    let mut terms = Vec::new();
    for i in 0..chars.len() {
        let one = gram(&chars[i].to_string());
        if !terms.contains(&one) {
            terms.push(one)
        }
        if i + 1 < chars.len() {
            let two = gram(&chars[i..i + 2].iter().collect::<String>());
            if !terms.contains(&two) {
                terms.push(two)
            }
        }
    }
    terms.join(" ")
}
fn get(db: &Connection, key: &str) -> Result<Option<String>> {
    use rusqlite::OptionalExtension;
    db.query_row("SELECT value FROM meta WHERE key=?", [key], |r| r.get(0))
        .optional()
        .map_err(sql)
}
fn set(db: &Connection, key: &str, value: &str) -> Result<()> {
    db.execute(
        "INSERT OR REPLACE INTO meta VALUES(?,?)",
        params![key, value],
    )
    .map_err(sql)?;
    Ok(())
}
/// 4 (COR-S, 5 Dec 2026): the run of an answer and the text of its steps.
/// 5 (1.1.91, V14): the texts are masked, see [`crate::copies`].
/// An index of an older version is rebuilt from the transcripts on open.
const INDEX_VERSION: &str = "5";
fn initialize(db: &Connection, wid: &str) -> Result<()> {
    db.execute_batch("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE messages (rowid INTEGER PRIMARY KEY, conversation TEXT NOT NULL, id TEXT NOT NULL,
      created TEXT NOT NULL, folded TEXT NOT NULL, message TEXT NOT NULL, has_nul INTEGER NOT NULL, run TEXT, UNIQUE(conversation,id));
    CREATE INDEX messages_conversation ON messages(conversation);
    CREATE INDEX messages_nul ON messages(has_nul);
    CREATE INDEX messages_order ON messages(created DESC,id,conversation);
    CREATE VIRTUAL TABLE grams USING fts5(folded, tokenize='trigram case_sensitive 1');
    CREATE VIRTUAL TABLE shortgrams USING fts5(terms, tokenize='ascii');
    CREATE TABLE hidden (id TEXT PRIMARY KEY);
    CREATE TRIGGER messages_delete AFTER DELETE ON messages BEGIN DELETE FROM grams WHERE rowid=old.rowid; DELETE FROM shortgrams WHERE rowid=old.rowid; END;
    CREATE TRIGGER messages_insert AFTER INSERT ON messages BEGIN INSERT INTO grams(rowid,folded) VALUES(new.rowid,new.folded); END;").map_err(sql)?;
    db.execute_batch(steps::SCHEMA).map_err(sql)?;
    set(db, "version", INDEX_VERSION)?;
    set(db, "workspace", wid)?;
    set(db, "dirty", "1")
}
/// Speed item 22 (3 Nov 2026): `PRAGMA quick_check` reads the whole index, and
/// it ran on every search page and every message write. It now runs the first
/// time this process opens an index file; a file that is not a database at all
/// is still caught on every open by its first statement.
fn first_open(file: &Path) -> bool {
    static CHECKED: std::sync::OnceLock<std::sync::Mutex<std::collections::HashSet<std::path::PathBuf>>> =
        std::sync::OnceLock::new();
    CHECKED
        .get_or_init(Default::default)
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .insert(file.to_path_buf())
}
fn corrupt(e: &rusqlite::Error) -> bool {
    matches!(
        e.sqlite_error_code(),
        Some(rusqlite::ErrorCode::DatabaseCorrupt | rusqlite::ErrorCode::NotADatabase)
    )
}
fn open(root: &Path, wid: &str) -> Result<Connection> {
    let file = messages::path(root, ".creator/conversation-search-v1.sqlite", true)?;
    std::fs::create_dir_all(file.parent().unwrap())?;
    let mut db = Connection::open(&file).map_err(sql)?;
    let checked = if first_open(&file) {
        db.query_row("PRAGMA quick_check", [], |r| r.get::<_, String>(0))
    } else {
        Ok("ok".into())
    };
    let initialize_needed = match checked {
        Ok(v) if v == "ok" => {
            let bound = (|| {
                db.execute_batch(
                    "CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
                )?;
                let value = |key: &str| {
                    use rusqlite::OptionalExtension;
                    db.query_row("SELECT value FROM meta WHERE key=?", [key], |r| r.get::<_, String>(0))
                        .optional()
                };
                Ok::<_, rusqlite::Error>(
                    value("version")?.as_deref() != Some(INDEX_VERSION)
                        || value("workspace")?.as_deref() != Some(wid),
                )
            })();
            match bound {
                Ok(needed) => needed,
                Err(e) if corrupt(&e) => true,
                Err(e) => return Err(sql(e)),
            }
        }
        Ok(_) => true,
        Err(e) if corrupt(&e) => true,
        Err(e) => return Err(sql(e)),
    };
    if initialize_needed {
        drop(db);
        std::fs::remove_file(&file)?;
        db = Connection::open(&file).map_err(sql)?;
        initialize(&db, wid)?;
    } else {
        let required = [
            "messages",
            "grams",
            "shortgrams",
            "hidden",
            "messages_delete",
            "messages_insert",
            "messages_order",
            "messages_nul",
        ];
        let mut stmt = db.prepare("SELECT name FROM sqlite_master").map_err(sql)?;
        let names = stmt
            .query_map([], |r| r.get::<_, String>(0))
            .map_err(sql)?
            .collect::<std::result::Result<Vec<_>, _>>()
            .map_err(sql)?;
        if required.iter().chain(steps::REQUIRED.iter()).any(|n| !names.iter().any(|v| v == n))
            || db
                .prepare(
                    "SELECT conversation,id,created,folded,message,has_nul,run FROM messages LIMIT 0",
                )
                .is_err()
        {
            drop(stmt);
            drop(db);
            std::fs::remove_file(&file)?;
            db = Connection::open(&file).map_err(sql)?;
            initialize(&db, wid)?;
        }
    }
    // Delete chat is permanent (24 Nov 2026): SQLite normally only marks a
    // deleted row's pages free, so the chat's words stayed readable inside
    // the index file. secure_delete zeroes them as they are freed.
    db.execute_batch("PRAGMA secure_delete=ON;PRAGMA mmap_size=268435456;PRAGMA cache_size=-8192")
        .map_err(sql)?;
    // The chats deleted before that left their words in free pages: one
    // VACUUM per index file rewrites it without them, then never again.
    // A busy or full disk only postpones it to a later open; search works.
    scrub_once(&db);
    Ok(db)
}
fn scrub_once(db: &Connection) {
    use rusqlite::OptionalExtension;
    let done = db.query_row("SELECT value FROM meta WHERE key='scrubbed'", [], |r| r.get::<_, String>(0)).optional();
    if matches!(done, Ok(None)) {
        let _ = db.execute_batch("VACUUM;INSERT OR REPLACE INTO meta(key,value) VALUES('scrubbed','1')");
    }
}
/// Permanent delete (Maintainer, 13 Nov 2026): the conversation's text leaves the
/// search index too (the trigger drops its grams). The index may not exist yet.
pub(crate) fn forget(ctx: &Context, wid: &str, cid: &str) -> Result<()> {
    locked(ctx, wid, |db, _| {
        db.execute("DELETE FROM messages WHERE conversation=?", params![cid]).map_err(sql)?;
        Ok(())
    })
}
fn with_index_lock<T>(
    ctx: &Context,
    wid: &str,
    run: impl FnOnce(&Path) -> Result<T>,
) -> Result<T> {
    let root = ctx.metadata_root(wid, "workspace.read")?;
    let lease = codevalanche_projects::files::lease::DirectoryLease::acquire(
        &ctx.projects,
        &root,
        ".creator/conversation-search-v1.sqlite.lock",
        "conversation_search_lock_held",
    )?;
    let result = run(&root);
    lease.finish()?;
    result
}
fn locked<T>(
    ctx: &Context,
    wid: &str,
    run: impl FnOnce(&Connection, &Path) -> Result<T>,
) -> Result<T> {
    with_index_lock(ctx, wid, |root| run(&open(root, wid)?, root))
}
/// A search page. Speed item 22: a search never fails because a message write
/// holds the index (`conversation_search_lock_held` while an agent wrote). It
/// waits the usual 2 s for the index; when a write still holds it, it answers
/// from what is already indexed, read only, with SQLite's own locking keeping
/// that read consistent. A write that lands meanwhile is found by the next search.
fn read<T>(
    ctx: &Context,
    wid: &str,
    steps_owner: Option<&dyn crate::messages::RuntimeMessageEvidence>,
    run: impl Fn(&Connection, &Path) -> Result<T>,
) -> Result<T> {
    let root = ctx.metadata_root(wid, "workspace.read")?;
    let lease = codevalanche_projects::files::lease::DirectoryLease::acquire(
        &ctx.projects,
        &root,
        ".creator/conversation-search-v1.sqlite.lock",
        "conversation_search_lock_held",
    );
    match lease {
        Ok(lease) => {
            let db = open(&root, wid)?;
            let result = rebuild(ctx, wid, &db, &root)
                .and_then(|()| steps_owner.map_or(Ok(0), |owner| steps::index_pending(&db, wid, owner)))
                .and_then(|_| run(&db, &root));
            drop(db);
            lease.finish()?;
            result
        }
        Err(held) if held.message.starts_with("conversation_search_lock_held") => {
            let file = messages::path(&root, ".creator/conversation-search-v1.sqlite", false)?;
            let snapshot = Connection::open_with_flags(
                &file,
                rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
            )
            .and_then(|db| db.busy_timeout(std::time::Duration::from_secs(5)).map(|()| db));
            // No index yet (or an unreadable one): the write's refusal stands.
            match snapshot {
                Ok(db) => run(&db, &root).map_err(|_| held),
                Err(_) => Err(held),
            }
        }
        Err(e) => Err(e),
    }
}
/// Set dirty durably before a transcript/visibility mutation starts.
pub fn mutate<T>(ctx: &Context, wid: &str, mutation: impl FnOnce() -> Result<T>) -> Result<T> {
    mutate_after_check(ctx, wid, |begin| {
        begin()?;
        mutation()
    })
}

/// The workspace search lease precedes the journal lease. A refused write
/// does not open the index, mark it dirty or publish a delta.
pub(crate) fn mutate_after_check<T>(
    ctx: &Context,
    wid: &str,
    mutation: impl FnOnce(&mut dyn FnMut() -> Result<()>) -> Result<T>,
) -> Result<T> {
    with_index_lock(ctx, wid, |root| {
        let mut index = None;
        let result = {
            let mut begin = || {
                if index.is_none() {
                    let db = open(root, wid)?;
                    let dirty = get(&db, "dirty")?;
                    let clean = dirty.as_deref() == Some("0");
                    // This connection sees the committed marker while we
                    // hold the search lease. It already covers this mutation.
                    if dirty.as_deref() != Some("1") {
                        set(&db, "dirty", "1")?;
                    }
                    ACTIVE_DELTA.with(|d| *d.borrow_mut() = clean.then(Delta::default));
                    index = Some((db, clean, DeltaCustody));
                }
                Ok(())
            };
            mutation(&mut begin)?
        };
        let Some((db, clean, _custody)) = index else {
            return Ok(result);
        };
        if clean {
            let delta = ACTIVE_DELTA
                .with(|d| d.borrow_mut().take())
                .unwrap_or_default();
            db.execute_batch("BEGIN IMMEDIATE").map_err(sql)?;
            let applied = (|| {
                for (cid, id) in delta.remove {
                    db.execute(
                        "DELETE FROM messages WHERE conversation=? AND id=?",
                        params![cid, id],
                    )
                    .map_err(sql)?;
                }
                for m in delta.put {
                    put(&db, &m)?;
                }
                for (cid, hidden) in delta.visibility {
                    db.execute("DELETE FROM messages WHERE conversation=?", [&cid])
                        .map_err(sql)?;
                    if hidden {
                        db.execute("INSERT OR IGNORE INTO hidden VALUES(?)", [&cid])
                            .map_err(sql)?;
                    } else {
                        db.execute("DELETE FROM hidden WHERE id=?", [&cid])
                            .map_err(sql)?;
                        for m in messages::list(ctx, wid, &cid)? {
                            put(&db, &m)?;
                        }
                    }
                }
                set(&db, "dirty", "0")
            })();
            if let Err(e) = applied {
                let _ = db.execute_batch("ROLLBACK");
                return Err(e);
            }
            db.execute_batch("COMMIT").map_err(sql)?;
        }
        Ok(result)
    })
}
fn put(db: &Connection, m: &Message) -> Result<()> {
    let m = &crate::copies::indexed(m);
    let body = m.body.to_utf8_lossy();
    let folded = normalize(&body);
    db.execute(
        "DELETE FROM messages WHERE conversation=? AND id=?",
        params![m.conversation_id, m.id],
    )
    .map_err(sql)?;
    if db
        .query_row(
            "SELECT count(*) FROM hidden WHERE id=?",
            [&m.conversation_id],
            |r| r.get::<_, i64>(0),
        )
        .map_err(sql)?
        > 0
    {
        return Ok(());
    }
    db.execute(
        "INSERT INTO messages(conversation,id,created,folded,message,has_nul,run) VALUES(?,?,?,?,?,?,?)",
        params![
            m.conversation_id,
            m.id,
            m.created_at,
            folded,
            serde_json::to_string(m)?,
            i64::from(body.contains('\0')),
            // Only an answer carries its run's steps (COR-S).
            m.run_id.as_deref().filter(|run| m.role == "assistant" && !run.is_empty())
        ],
    )
    .map_err(sql)?;
    db.execute(
        "INSERT INTO shortgrams(rowid,terms) VALUES(last_insert_rowid(),?)",
        [short(&folded)],
    )
    .map_err(sql)?;
    Ok(())
}
/// What the index cannot learn from the dirty protocol: the legacy single-file
/// transcript (a change there means a full rebuild) and the two files that say
/// which conversations are hidden. Speed item 22: their size and modification
/// time, never a hash of every transcript, so a search page reads three stats
/// instead of every conversation's HEAD. Transcript writes (Node's and this
/// crate's) go through `mutate`, which keeps the index current itself.
fn source(root: &Path) -> Result<Vec<String>> {
    let mut stamps = Vec::new();
    for name in [
        ".creator/conversation-messages.json",
        ".creator/conversations.json",
        ".creator/archive-deletions.json",
    ] {
        let file = messages::path(root, name, false)?;
        stamps.push(match std::fs::metadata(&file) {
            Ok(m) => {
                let modified = m
                    .modified()
                    .ok()
                    .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                    .map_or(0, |d| d.as_nanos());
                format!("{}:{modified}", m.len())
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => "absent".into(),
            Err(e) => return Err(e.into()),
        });
    }
    Ok(stamps)
}
fn rebuild(ctx: &Context, wid: &str, db: &Connection, root: &Path) -> Result<()> {
    let stamps = source(root)?;
    let signature = format!("v2|{}", stamps.join("|"));
    let clean = get(db, "dirty")?.as_deref() == Some("0");
    let stored = get(db, "source")?;
    if clean && stored.as_deref() == Some(&signature) {
        return Ok(());
    }
    // Only the hidden set moved (a conversation archived, deleted, restored,
    // renamed or touched by a new message): the rows of the other
    // conversations are already current, so only visibility is applied.
    let full = !clean
        || stored.as_deref().and_then(|s| s.split('|').nth(1)) != Some(stamps[0].as_str());
    let raw = crate::conversations::raw_list(ctx, wid, "include")?;
    // Raw summary titles are irrelevant to visibility; ignore them losslessly.
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Visibility {
        id: String,
        #[serde(default)]
        archived: bool,
        #[serde(default)]
        deleted_at: Option<String>,
        #[serde(default)]
        internal_voice_parent_conversation_id: Option<String>,
    }
    let all: Vec<Visibility> = serde_json::from_str(&raw)?;
    let mut hidden = std::sync::Arc::unwrap_or_clone(messages::deletions(root)?);
    for row in all {
        if row.archived
            || row.deleted_at.is_some()
            || row.internal_voice_parent_conversation_id.is_some()
        {
            hidden.insert(row.id);
        }
    }
    // Hidden/deleted summaries must also be discovered; raw_list only exposes live rows.
    #[derive(serde::Deserialize)]
    struct Doc {
        conversations: Vec<Visibility>,
    }
    if let Some(doc) =
        messages::read::<Doc>(&messages::path(root, ".creator/conversations.json", false)?)?
    {
        for row in doc.conversations {
            if row.archived
                || row.deleted_at.is_some()
                || row.internal_voice_parent_conversation_id.is_some()
            {
                hidden.insert(row.id);
            }
        }
    }
    let messages = if full {
        messages::list_all(ctx, wid)?
    } else {
        let mut stmt = db.prepare("SELECT id FROM hidden").map_err(sql)?;
        let was_hidden = stmt
            .query_map([], |r| r.get::<_, String>(0))
            .map_err(sql)?
            .collect::<std::result::Result<Vec<_>, _>>()
            .map_err(sql)?;
        let mut shown = Vec::new();
        for cid in was_hidden.iter().filter(|cid| !hidden.contains(*cid)) {
            shown.extend(messages::list(ctx, wid, cid)?);
        }
        shown
    };
    db.execute_batch("BEGIN IMMEDIATE").map_err(sql)?;
    let result = (|| {
        db.execute_batch(if full {
            "DELETE FROM messages;DELETE FROM hidden"
        } else {
            "DELETE FROM hidden"
        })
        .map_err(sql)?;
        for id in hidden {
            db.execute("INSERT INTO hidden VALUES(?)", [&id])
                .map_err(sql)?;
            if !full {
                db.execute("DELETE FROM messages WHERE conversation=?", [&id])
                    .map_err(sql)?;
            }
        }
        for m in messages {
            put(db, &m)?;
        }
        set(db, "source", &signature)?;
        set(db, "dirty", "0")
    })();
    match result {
        Ok(()) => db.execute_batch("COMMIT").map_err(sql),
        Err(e) => {
            let _ = db.execute_batch("ROLLBACK");
            Err(e)
        }
    }
}
fn search_inner(
    ctx: &Context,
    wid: &str,
    query: &str,
    limit: usize,
    cursor: Option<&str>,
    by_conversation: bool,
    steps_owner: Option<&dyn crate::messages::RuntimeMessageEvidence>,
) -> Result<Value> {
    let limit = limit.clamp(1, 200);
    let offset = if let Some(cursor) = cursor.filter(|s| !s.is_empty()) {
        let cursor = cursor
            .bytes()
            .filter(|b| !matches!(b, b'\t' | b'\n' | b'\x0c' | b'\r' | b' '))
            .collect::<Vec<_>>();
        let decoder = base64::engine::general_purpose::GeneralPurpose::new(
            &base64::alphabet::STANDARD,
            base64::engine::general_purpose::GeneralPurposeConfig::new()
                .with_decode_padding_mode(base64::engine::DecodePaddingMode::Indifferent),
        );
        let raw = decoder.decode(cursor).map_err(|_| {
            Error::new(
                400,
                "conversation_search_cursor_invalid",
                "Invalid conversation search cursor.",
            )
        })?;
        let text = std::str::from_utf8(&raw).map_err(|_| {
            Error::new(
                400,
                "conversation_search_cursor_invalid",
                "Invalid conversation search cursor.",
            )
        })?;
        let digits = text
            .strip_prefix("wcs1:")
            .filter(|s| {
                !s.is_empty()
                    && s.len() <= 10
                    && s.bytes().all(|b| b.is_ascii_digit())
                    && (*s == "0" || !s.starts_with('0'))
            })
            .ok_or_else(|| {
                Error::new(
                    400,
                    "conversation_search_cursor_invalid",
                    "Invalid conversation search cursor.",
                )
            })?;
        digits
            .parse::<usize>()
            .map_err(|_| messages::fail("conversation_search_cursor_invalid"))?
    } else {
        0
    };
    // Only the first page reads runs not indexed yet: the later pages of the
    // same query page over the same set.
    let steps_owner = steps_owner.filter(|_| offset == 0);
    read(ctx, wid, steps_owner, |db, root| {
        let mut tokens = Vec::new();
        for token in normalize(query)
            .split(is_javascript_whitespace)
            .filter(|s| !s.is_empty())
        {
            if !tokens.iter().any(|s| s == token) {
                tokens.push(token.to_string())
            }
        }
        if tokens.is_empty() {
            return Ok(json!({"results":[],"nextCursor":null,"totalMatches":0}));
        }
        let quote = |s: &str| format!("\"{}\"", s.replace('"', "\"\""));
        let long = tokens
            .iter()
            .filter(|s| s.chars().count() >= 3 && !s.contains('\0'))
            .collect::<Vec<_>>();
        let short_tokens = tokens
            .iter()
            .filter(|s| !long.contains(s))
            .collect::<Vec<_>>();
        let mut args = Vec::<SqlValue>::new();
        let mut filters = Vec::<String>::new();
        if !long.is_empty() {
            filters.push(format!("m.rowid IN (SELECT rowid FROM grams WHERE grams MATCH ? UNION SELECT rowid FROM messages WHERE has_nul=1 AND {})",vec!["instr(folded,?)>0";long.len()].join(" AND ")));
            args.push(SqlValue::Text(
                long.iter()
                    .map(|t| quote(t))
                    .collect::<Vec<_>>()
                    .join(" AND "),
            ));
            args.extend(long.iter().map(|s| SqlValue::Text((*s).clone())));
        }
        if !short_tokens.is_empty() {
            filters
                .push("m.rowid IN (SELECT rowid FROM shortgrams WHERE shortgrams MATCH ?)".into());
            args.push(SqlValue::Text(
                short_tokens
                    .iter()
                    .map(|s| quote(&gram(&s.chars().take(2).collect::<String>())))
                    .collect::<Vec<_>>()
                    .join(" AND "),
            ));
            for token in short_tokens.iter().filter(|s| s.chars().count() > 2) {
                filters.push("instr(m.folded,?)>0".into());
                args.push(SqlValue::Text((**token).clone()));
            }
        }
        db.execute_batch("DROP TABLE IF EXISTS temp.matches;CREATE TEMP TABLE matches(id INTEGER PRIMARY KEY,relevance INTEGER NOT NULL DEFAULT 0)").map_err(sql)?;
        db.execute(&format!("INSERT INTO matches(id) SELECT m.rowid FROM messages m INDEXED BY messages_order WHERE {}",filters.join(" AND ")),rusqlite::params_from_iter(args)).map_err(sql)?;
        steps::find(db, &long, &short_tokens)?;
        // A busy writer can leave us reading an older, read-only snapshot.
        // Filter both transcript and tool matches before counting or paging.
        // The temporary matches table is private to this search connection.
        let deleted = messages::deletions(root)?;
        if !deleted.is_empty() {
            db.execute(
                "DELETE FROM matches WHERE id IN (
                    SELECT m.rowid FROM messages m
                    WHERE m.conversation IN (SELECT value FROM json_each(?))
                )",
                [serde_json::to_string(deleted.as_ref())?],
            ).map_err(sql)?;
        }
        let phrase = tokens.join(" ");
        if tokens.len() > 1 {
            if phrase.contains('\0') {
                db.execute("UPDATE matches SET relevance=1 WHERE id IN (SELECT rowid FROM messages WHERE has_nul=1 AND instr(folded,?)>0)",[&phrase]).map_err(sql)?;
            } else {
                db.execute("UPDATE matches SET relevance=1 WHERE id IN (SELECT rowid FROM grams WHERE grams MATCH ? UNION SELECT rowid FROM messages WHERE has_nul=1 AND instr(folded,?)>0)",params![quote(&phrase),phrase]).map_err(sql)?;
            }
        }
        if by_conversation {
            db.execute_batch(
                "DELETE FROM matches WHERE id NOT IN (SELECT id FROM (
                    SELECT matches.id, row_number() OVER (PARTITION BY m.conversation
                        ORDER BY matches.relevance DESC,m.created DESC,m.id COLLATE BINARY) AS place
                    FROM matches JOIN messages m ON m.rowid=matches.id
                ) WHERE place=1)",
            )
            .map_err(sql)?;
        }
        let total = db
            .query_row("SELECT count(*) FROM matches", [], |r| r.get::<_, i64>(0))
            .map_err(sql)? as usize;
        let mut stmt=db.prepare("SELECT m.message,m.conversation,m.id,m.created,m.folded,matches.relevance,s.step,s.run,s.text FROM messages m INDEXED BY messages_order JOIN matches ON matches.id=m.rowid LEFT JOIN step_matches sm ON sm.id=m.rowid LEFT JOIN steps s ON s.rowid=sm.step ORDER BY matches.relevance DESC,m.created DESC,m.id COLLATE BINARY,m.conversation COLLATE BINARY LIMIT ? OFFSET ?").map_err(sql)?;
        let selected = stmt
            .query_map(params![limit as i64, offset as i64], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, String>(4)?,
                    r.get::<_, i64>(5)?,
                    match r.get::<_, Option<String>>(6)? {
                        Some(step) => Some((step, r.get::<_, String>(7)?, r.get::<_, String>(8)?)),
                        None => None,
                    },
                ))
            })
            .map_err(sql)?
            .collect::<std::result::Result<Vec<_>, _>>()
            .map_err(sql)?;
        let mut messages = Vec::new();
        let mut ranks = std::collections::BTreeMap::new();
        let mut step_hits = std::collections::BTreeMap::new();
        for (raw, cid, id, created, folded, rank, step) in selected {
            let m: Message = serde_json::from_str(&raw)
                .map_err(|_| messages::fail("conversation_search_index_binding_mismatch"))?;
            if m.id != id
                || m.conversation_id != cid
                || m.created_at != created
                || normalize(&m.body.to_utf8_lossy()) != folded
            {
                return Err(messages::fail("conversation_search_index_binding_mismatch"));
            }
            if let Some(step) = step {
                step_hits.insert((cid.clone(), id.clone()), step);
            }
            ranks.insert((cid, id), rank);
            messages.push(m)
        }
        // Only the selected <=200 rows cross the text authority seam.
        let wire = messages
            .iter()
            .filter(|m| !step_hits.contains_key(&(m.conversation_id.clone(), m.id.clone())))
            .map(
                |m| codevalanche_index_core::conversation::ConversationSearchMessage {
                    id: m.id.clone(),
                    conversation_id: m.conversation_id.clone(),
                    role: m.role.clone(),
                    created_at: m.created_at.clone(),
                    title: m.title.to_utf8_lossy(),
                    body: m.body.to_utf8_lossy(),
                },
            )
            .collect::<Vec<_>>();
        let page = codevalanche_index_core::conversation::search_conversation_messages(
            &wire, query, 0, limit,
        )
        .map_err(|e| Error::new(500, "conversation_search_failed", e.to_string()))?;
        if page.total_matches != wire.len() {
            return Err(messages::fail("conversation_search_invalid_reply"));
        }
        let hits = page
            .results
            .into_iter()
            .map(|h| ((h.conversation_id.clone(), h.message_id.clone()), h))
            .collect::<std::collections::BTreeMap<_, _>>();
        let mut results = Vec::new();
        for m in messages {
            let key = (m.conversation_id.clone(), m.id.clone());
            let mut value = if let Some((step, run, text)) = step_hits.get(&key) {
                step_hit(&m, step, run, text, query)?
            } else {
                let hit = hits
                    .get(&key)
                    .ok_or_else(|| messages::fail("conversation_search_invalid_reply"))?;
                serde_json::to_value(hit)?
            };
            if tokens.len() > 1 {
                value["relevance"] = json!(ranks[&key]);
            }
            if m.role == "user"
                && m.extra
                    .get("promptOrigin")
                    .is_some_and(|p| p == "harness_turn")
            {
                value["promptOrigin"] = json!("harness_turn");
            }
            results.push(value)
        }
        let next =
            (offset + limit < total).then(|| STANDARD.encode(format!("wcs1:{}", offset + limit)));
        Ok(json!({"results":results,"nextCursor":next,"totalMatches":total}))
    })
}

/// COR-S: a hit inside a folded step of the answer's run. The snippet is a
/// window of that step's text (index-core's own rule), and the hit names the
/// run and the step so the transcript opens exactly it.
fn step_hit(m: &Message, step: &str, run: &str, text: &str, query: &str) -> Result<Value> {
    let probe = codevalanche_index_core::conversation::ConversationSearchMessage {
        id: m.id.clone(),
        conversation_id: m.conversation_id.clone(),
        role: m.role.clone(),
        created_at: m.created_at.clone(),
        title: String::new(),
        body: text.to_owned(),
    };
    let page = codevalanche_index_core::conversation::search_conversation_messages(&[probe], query, 0, 1)
        .map_err(|e| Error::new(500, "conversation_search_failed", e.to_string()))?;
    let mut value = match page.results.into_iter().next() {
        Some(hit) => serde_json::to_value(hit)?,
        // SQLite's fold and index-core's differ on a rare letter: still the step, quoted from its start.
        None => {
            let snippet = text
                .encode_utf16()
                .take(codevalanche_index_core::conversation::CONVERSATION_SEARCH_SNIPPET_UTF16_LIMIT)
                .collect::<Vec<_>>();
            json!({"conversationId":m.conversation_id,"messageId":m.id,"role":m.role,"createdAt":m.created_at,
                "snippet":String::from_utf16_lossy(&snippet),"snippetMatchStart":0,"snippetMatchLength":0})
        }
    };
    value["matchIn"] = json!("step");
    value["runId"] = json!(run);
    value["stepId"] = json!(step);
    Ok(value)
}

pub fn search(
    ctx: &Context,
    wid: &str,
    query: &str,
    limit: usize,
    cursor: Option<&str>,
) -> Result<Value> {
    search_with_steps(ctx, wid, query, limit, cursor, None)
}

/// The route's search: message bodies, and the folded steps of answers whose
/// runs `steps_owner` can read (COR-S).
pub fn search_with_steps(
    ctx: &Context,
    wid: &str,
    query: &str,
    limit: usize,
    cursor: Option<&str>,
    steps_owner: Option<&dyn crate::messages::RuntimeMessageEvidence>,
) -> Result<Value> {
    search_listed(ctx, wid, query, limit, cursor, false, steps_owner)
}

/// [`search_with_steps`] for a list of conversations: each one once, by its
/// first hit, counted and paged after that, so a long one hides no other.
pub fn search_by_conversation(
    ctx: &Context,
    wid: &str,
    query: &str,
    limit: usize,
    cursor: Option<&str>,
    steps_owner: Option<&dyn crate::messages::RuntimeMessageEvidence>,
) -> Result<Value> {
    search_listed(ctx, wid, query, limit, cursor, true, steps_owner)
}

fn search_listed(
    ctx: &Context,
    wid: &str,
    query: &str,
    limit: usize,
    cursor: Option<&str>,
    by_conversation: bool,
    steps_owner: Option<&dyn crate::messages::RuntimeMessageEvidence>,
) -> Result<Value> {
    match search_inner(ctx, wid, query, limit, cursor, by_conversation, steps_owner) {
        Err(e) if e.code == "conversation_search_index_binding_mismatch" => {
            locked(ctx, wid, |db, _| set(db, "dirty", "1"))?;
            search_inner(ctx, wid, query, limit, cursor, by_conversation, steps_owner)
        }
        result => result,
    }
}
#[test]
fn mutations_reuse_a_durable_dirty_marker_until_search_rebuilds() {
    let temp = tempfile::tempdir().unwrap();
    let ctx = Context::new(crate::ProjectsContext {
        storage_root: temp.path().join("projects"),
        profile_dir: temp.path().join("profile"),
        home_dir: temp.path().join("home"),
        tenant_id: "tenant-fixture".into(),
        owner_id: "owner-fixture".into(),
        now: "2026-11-18T10:00:00.000Z".into(),
        authorization: None,
    });
    let project = codevalanche_projects::registry::handle(
        &ctx.projects,
        "POST",
        None,
        &Default::default(),
        &json!({"name": "Dirty marker"}),
    )
    .unwrap();
    let wid = project["workspace"]["id"].as_str().unwrap();
    let conversation =
        crate::conversations::create(&ctx, wid, &json!({"title": "Marker"})).unwrap();
    let cid = conversation["id"].as_str().unwrap();
    let root = ctx.metadata_root(wid, "workspace.read").unwrap();
    let db = open(&root, wid).unwrap();
    assert_eq!(get(&db, "dirty").unwrap().as_deref(), Some("1"));
    db.execute_batch("CREATE TRIGGER reject_dirty_rewrite BEFORE INSERT ON meta
        WHEN NEW.key = 'dirty' AND NEW.value = '1'
            AND (SELECT value FROM meta WHERE key = 'dirty') = '1'
        BEGIN SELECT RAISE(ABORT, 'dirty marker already durable'); END;")
        .unwrap();
    assert!(
        set(&db, "dirty", "1").is_err(),
        "fixture must refuse redundant marker writes"
    );
    drop(db);

    let append = |id: &str| {
        let message = serde_json::from_value(json!({
            "conversationId": cid, "id": id, "role": "user", "title": "You",
            "body": "searchable marker text", "createdAt": "2026-11-18T10:00:00.000Z"
        }))
        .unwrap();
        messages::append(&ctx, wid, cid, &[message], messages::AppendAuthority::Client).unwrap();
    };
    append("dirty-message");
    assert_eq!(messages::list(&ctx, wid, cid).unwrap().len(), 1);
    let durable_marker = || get(&open(&root, wid).unwrap(), "dirty").unwrap();
    let matches = || search(&ctx, wid, "searchable marker", 20, None).unwrap()["totalMatches"].clone();
    assert_eq!(durable_marker().as_deref(), Some("1"));
    assert_eq!(matches(), 1);

    append("clean-message");
    assert_eq!(durable_marker().as_deref(), Some("0"));
    assert_eq!(matches(), 2);
}

#[cfg(test)]
mod secure_delete_tests {
    use super::*;

    // A deleted chat's words must not stay readable in the index file.
    #[test]
    fn forgotten_text_leaves_no_bytes_in_the_index_file() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let marker = "ZEBRAQUARTZMARKER24N";
        let filler = "x".repeat(3000);
        {
            let db = open(root, "w1").unwrap();
            for i in 0..40 {
                let text = if i == 7 { format!("{marker} {filler}") } else { format!("keep {i} {filler}") };
                let cid = if i == 7 { "doomed" } else { "kept" };
                db.execute(
                    "INSERT INTO messages(conversation,id,created,folded,message,has_nul) VALUES(?,?,?,?,?,0)",
                    params![cid, format!("m{i}"), "2026-11-24T00:00:00Z", text, text],
                )
                .unwrap();
            }
            db.execute("INSERT INTO shortgrams(rowid,terms) VALUES(8,?)", [marker]).unwrap();
        }
        let file = root.join(".creator/conversation-search-v1.sqlite");
        let has = |needle: &str| {
            let bytes = std::fs::read(&file).unwrap();
            bytes.windows(needle.len()).any(|w| w == needle.as_bytes())
        };
        assert!(has(marker), "the marker is on disk before the delete");
        {
            let db = open(root, "w1").unwrap();
            db.execute("DELETE FROM messages WHERE conversation=?", params!["doomed"]).unwrap();
        }
        assert!(!has(marker), "the marker is gone from the file after the delete");
        let kept: i64 = open(root, "w1")
            .unwrap()
            .query_row("SELECT count(*) FROM messages WHERE conversation='kept'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(kept, 39, "other chats stay searchable");
    }

    // An index written before secure_delete still holds a deleted chat's
    // words in free pages: the first open rewrites it once without them.
    #[test]
    fn an_index_with_old_deleted_words_is_scrubbed_once() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let marker = "ZEBRAQUARTZOLDRESIDUE";
        let filler = "y".repeat(3000);
        drop(open(root, "w1").unwrap());
        let file = root.join(".creator/conversation-search-v1.sqlite");
        {
            // As the app did before: no secure_delete, and never scrubbed.
            let raw = Connection::open(&file).unwrap();
            raw.execute_batch("PRAGMA secure_delete=OFF;DELETE FROM meta WHERE key='scrubbed'").unwrap();
            for i in 0..40 {
                let text = if i % 2 == 0 { format!("{marker} {filler}") } else { format!("keep {i} {filler}") };
                raw.execute(
                    "INSERT INTO messages(conversation,id,created,folded,message,has_nul) VALUES(?,?,?,?,?,0)",
                    params![if i % 2 == 0 { "doomed" } else { "kept" }, format!("m{i}"), "2026-10-01T00:00:00Z", text, text],
                )
                .unwrap();
            }
            raw.execute("DELETE FROM messages WHERE conversation='doomed'", []).unwrap();
        }
        let has = |needle: &str| std::fs::read(&file).unwrap().windows(needle.len()).any(|w| w == needle.as_bytes());
        assert!(has(marker), "the old delete left the words in the file");
        let db = open(root, "w1").unwrap();
        assert!(!has(marker), "the first open scrubbed them");
        let kept: i64 = db.query_row("SELECT count(*) FROM messages WHERE conversation='kept'", [], |r| r.get(0)).unwrap();
        assert_eq!(kept, 20, "other chats stay searchable");
        let scrubbed: String = db.query_row("SELECT value FROM meta WHERE key='scrubbed'", [], |r| r.get(0)).unwrap();
        assert_eq!(scrubbed, "1", "and it is done only once");
    }
}
