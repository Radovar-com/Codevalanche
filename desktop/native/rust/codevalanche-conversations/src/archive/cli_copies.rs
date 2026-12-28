//! Retire local bindings, private copies and individually attested transcripts.
//! Neither a Claude config path nor a shared Codex session id is permission
//! to modify another application's history. Per-chat private homes are owned
//! separately by `elsewhere`. Only the isolated QA lane owns its agent home.
#[path = "transcript_ownership.rs"]
pub mod ownership;
use super::deletion::deleted_by_project;
use crate::{imports::sources, messages, Context};
use codevalanche_harness_registry::qa_profile;
use serde_json::Value;
use std::{
    collections::{BTreeMap, BTreeSet},
    path::{Path, PathBuf},
};

/// Project id → the chats deleted from it.
pub type Chats = BTreeMap<String, BTreeSet<String>>;
/// A project id and a chat id.
pub type Chat = (String, String);

const CLAUDE_MAP: &str = "claude-threads.json";
const CODEX_MAP: &str = "codex-threads.json";
const CODEX_OWN_HOME: [&str; 2] = ["providers", "codex-subscription"];
const CODEX_HOME_FOLDERS: [&str; 2] = ["codex-api-key-homes", "codex-local-homes"];
const ORIGINATOR: &str = "codevalanche";
const MAP_BYTES: u64 = 64 * 1024 * 1024;

#[derive(Debug, Default, PartialEq, Eq)]
pub struct Forgotten {
    /// The local bindings that can be dropped from `claude-threads.json`.
    pub claude_done: BTreeSet<Chat>,
    /// The same for Codex and `codex-threads.json`.
    pub codex_done: BTreeSet<Chat>,
    /// Files and folders removed.
    pub files: usize,
    /// Rows removed from Codex's own databases.
    pub rows: usize,
    /// Chats that still have something (held open, or not ours to remove).
    pub left_for_later: usize,
}

/// The copies of the given chats. Best effort: the delete has already
/// happened, and what stays is tried again at the next start.
pub fn forget(ctx: &Context, chats: &Chats) -> Forgotten {
    let mut out = Forgotten::default();
    if chats.values().all(BTreeSet::is_empty) {
        return out;
    }
    let profile = &ctx.projects.profile_dir;
    claude(profile, chats, &mut out);
    let configured = std::env::var_os("CODEX_HOME");
    codex(profile, configured.as_deref().map(Path::new), chats, &mut out);
    if qa_profile::agent_home(profile).is_none() {
        ownership::clean(ctx, chats, &mut out);
    }
    out
}

/// Once per start, by tombstone: the copies of chats deleted earlier.
pub fn sweep(ctx: &Context) -> Forgotten {
    forget(ctx, &deleted_by_project(ctx))
}

fn records(profile: &Path, file: &str) -> Vec<Value> {
    let path = profile.join(file);
    if !sources::source_kind(&path, false)
        || codevalanche_contained_fs::hard_link::link_count(&path).ok() != Some(1)
        || !std::fs::metadata(&path).is_ok_and(|meta| meta.len() <= MAP_BYTES) {
        return Vec::new();
    }
    std::fs::read(&path)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
        .filter(|doc| match file {
            CLAUDE_MAP => doc["format"] == "codevalanche.desktop.claude_threads.v1",
            CODEX_MAP => doc["format"] == "codevalanche.desktop.codex_threads.v2"
                || (doc.get("format").is_none() && qa_profile::agent_home(profile).is_some()),
            _ => false,
        })
        .and_then(|doc| doc.get("records").and_then(Value::as_array).cloned())
        .unwrap_or_default()
}

/// A canonical lowercase UUID: the only shape of id either tool is given,
/// and safe as a file name.
fn is_id(id: &str) -> bool {
    id.len() == 36
        && id.bytes().enumerate().all(|(at, b)| match at {
            8 | 13 | 18 | 23 => b == b'-',
            _ => b.is_ascii_digit() || (b'a'..=b'f').contains(&b),
        })
}

fn real_dir(path: &Path) -> bool {
    std::fs::symlink_metadata(path).is_ok_and(|meta| meta.file_type().is_dir())
}

fn real_file(path: &Path) -> bool {
    std::fs::symlink_metadata(path).is_ok_and(|meta| meta.file_type().is_file())
}

fn children(dir: &Path) -> Vec<PathBuf> {
    let mut found: Vec<PathBuf> = std::fs::read_dir(dir).into_iter().flatten().flatten().map(|entry| entry.path()).collect();
    found.sort();
    found
}

/// Removes one file or folder; `true` when it is gone afterwards.
fn remove(path: &Path, out: &mut Forgotten) -> bool {
    match super::erase::remove_path(path) {
        Ok(()) => {
            out.files += 1;
            true
        }
        Err(_) => !path.exists(),
    }
}

/// What the map says about the given chats: their ids (with what else the
/// row carries), and every id written down for any other chat.
fn split<T>(
    rows: &[Value],
    chats: &Chats,
    id_key: &str,
    extra: impl Fn(&Value) -> T,
) -> (BTreeMap<Chat, Vec<(String, T)>>, BTreeSet<String>) {
    let (mut gone, mut kept) = (BTreeMap::<Chat, Vec<(String, T)>>::new(), BTreeSet::new());
    for row in rows {
        let (Some(project), Some(chat), Some(id)) =
            (row["workspaceId"].as_str(), row["conversationId"].as_str(), row[id_key].as_str())
        else {
            continue;
        };
        let (project, chat) = (project.trim().to_owned(), messages::normalize_id(chat));
        if chats.get(&project).is_some_and(|ids| ids.contains(&chat)) {
            gone.entry((project, chat)).or_default().push((id.to_owned(), extra(row)));
        } else {
            kept.insert(id.to_owned());
        }
    }
    (gone, kept)
}

/// Membership only. Import needs no transcript contents or authority to remove files.
pub(crate) fn bound_claude_sessions(profile: &Path) -> BTreeSet<String> {
    records(profile, CLAUDE_MAP)
        .into_iter()
        .filter_map(|row| {
            let id = row["sessionId"].as_str()?;
            (is_id(id) && ["workspaceId", "conversationId"].iter().all(|field| {
                row[*field].as_str().is_some_and(|s| !s.trim().is_empty())
            })).then(|| id.to_owned())
        })
        .collect()
}

fn claude(profile: &Path, chats: &Chats, out: &mut Forgotten) {
    let rows = records(profile, CLAUDE_MAP);
    let (gone, _) = split(&rows, chats, "sessionId", |_| ());
    for (chat, sessions) in gone {
        if sessions.iter().all(|(id, ())| is_id(id)) {
            out.claude_done.insert(chat);
        } else {
            out.left_for_later += 1;
        }
    }
}

/// Legacy unbound rows can only be used with the independent originator
/// evidence in a private home. A bound row must match that exact home too.
pub(super) fn matches_home(row: &Value, home: &Path) -> bool {
    if row["binding"].is_null() { return true; }
    ownership::home_id(home).is_some_and(|id| row["binding"]["codexHomeId"] == id)
}

fn codex(
    profile: &Path,
    configured: Option<&Path>,
    chats: &Chats,
    out: &mut Forgotten,
) {
    let qa = qa_profile::agent_home(profile).is_some();
    let shared = if qa {
        qa_profile::codex_home(profile, configured).filter(|home| {
            ["sessions", "archived_sessions"]
                .iter()
                .all(|tree| sources::directory_or_absent(&home.join(*tree)))
        })
    } else {
        None
    };
    if qa && shared.is_none() {
        out.left_for_later += chats.values().map(BTreeSet::len).sum::<usize>();
        return;
    }
    if qa && !sources::source_kind(&profile.join(CODEX_MAP), false) {
        return;
    }
    let rows = records(profile, CODEX_MAP);
    if rows.iter().any(|r| ["workspaceId", "conversationId", "threadId"].iter()
        .any(|k| r[*k].as_str().is_none_or(|s| s.trim().is_empty()))) {
        return;
    }
    let (gone, kept) = split(&rows, chats, "threadId", |row| serde_json::json!({"binding": row["binding"]}));
    if gone.is_empty() {
        return;
    }
    // The homes the app runs Codex in: theirs go whole (file and rows).
    let mut owned = Vec::new();
    if sources::source_kind(&profile.join(CODEX_OWN_HOME[0]), true) {
        owned.push(CODEX_OWN_HOME.iter().fold(profile.to_path_buf(), |path, part| path.join(part)));
    }
    for folder in CODEX_HOME_FOLDERS {
        let folder = profile.join(folder);
        if sources::source_kind(&folder, true) {
            owned.extend(children(&folder));
        }
    }
    owned.retain(|dir| sources::source_kind(dir, true));
    for (chat, threads) in gone {
        let mut clean = true;
        for (thread, row) in threads {
            if kept.contains(&thread) {
                continue;
            }
            if !is_id(&thread) {
                clean = false;
                continue;
            }
            for home in &owned {
                if matches_home(&row, home) {
                    clean &= codex_thread(home, &thread, true, true, out);
                }
            }
            if let Some(home) = shared.as_deref().filter(|home| real_dir(home)) {
                clean &= codex_thread(home, &thread, false, qa, out);
            }
        }
        if clean {
            out.codex_done.insert(chat);
        } else {
            out.left_for_later += 1;
        }
    }
}

/// The session files of one thread under a Codex home
/// (`sessions/<y>/<m>/<d>/rollout-<time>-<thread>.jsonl`, or archived).
fn rollouts(home: &Path, thread: &str, qa: bool) -> Option<Vec<PathBuf>> {
    fn walk(dir: &Path, depth: usize, suffix: &str, qa: bool, found: &mut Vec<PathBuf>) {
        for path in children(dir) {
            let directory = if qa { sources::source_kind(&path, true) } else { real_dir(&path) };
            if directory {
                if depth > 0 {
                    walk(&path, depth - 1, suffix, qa, found);
                }
            } else if path.file_name().and_then(|name| name.to_str()).is_some_and(|name| name.ends_with(suffix))
                && if qa { sources::source_kind(&path, false) } else { real_file(&path) }
            {
                found.push(path);
            }
        }
    }
    let mut found = Vec::new();
    let suffix = format!("-{thread}.jsonl");
    for tree in ["sessions", "archived_sessions"] {
        let directory = home.join(tree);
        if qa && !sources::directory_or_absent(&directory) {
            return None;
        }
        walk(&directory, 6, &suffix, qa, &mut found);
    }
    Some(found)
}

/// Codex writes who started a session on its first line. Only a session
/// Codevalanche started, for this very thread, is ours to remove.
pub(super) fn started_here(rollout: &Path, thread: &str) -> bool {
    if !is_id(thread) || codevalanche_contained_fs::hard_link::link_count(rollout).ok() != Some(1) {
        return false;
    }
    session_head(rollout, thread).is_some_and(|head| head["originator"].as_str() == Some(ORIGINATOR))
}
/// What Codex wrote about this very thread on its session's first line.
fn session_head(rollout: &Path, thread: &str) -> Option<Value> {
    use std::io::{BufRead, BufReader, Read};
    let file = std::fs::File::open(rollout).ok()?;
    let mut line = String::new();
    BufReader::new(file.take(4 * 1024 * 1024)).read_line(&mut line).ok()?;
    let mut head = serde_json::from_str::<Value>(&line).ok()?;
    (head["type"] == "session_meta" && head["payload"]["id"].as_str() == Some(thread)).then(|| head["payload"].take())
}
/// The names of the app's own tools a Codex thread was started with. `None`
/// when its session file is not there or cannot be read.
pub fn codex_thread_tools(home: &Path, thread: &str) -> Option<Vec<String>> {
    if !is_id(thread) {
        return None;
    }
    let head = session_head(rollouts(home, thread, false)?.first()?, thread)?;
    // A tool stands on its own or inside a namespace that lists its tools.
    let named = |tool: &Value| tool["name"].as_str().map(str::to_owned);
    Some(head["dynamic_tools"].as_array().into_iter().flatten()
        .flat_map(|tool| named(tool).into_iter().chain(tool["tools"].as_array().into_iter().flatten().filter_map(named)))
        .collect())
}

/// One thread in one Codex home; `true` when nothing of it is left there.
/// A session another program started under this id is left whole: `false`.
fn codex_thread(home: &Path, thread: &str, rows_too: bool, qa: bool, out: &mut Forgotten) -> bool {
    let Some(files) = rollouts(home, thread, qa) else { return false };
    if files.iter().any(|file| !started_here(file, thread)) {
        // Another program's session under this id: its file and its rows stay.
        return false;
    }
    let databases: Vec<PathBuf> = if rows_too {
        children(home)
            .into_iter()
            .filter(|path| path.extension().is_some_and(|ext| ext == "sqlite"))
            .filter(|path| if qa { sources::source_kind(path, false) } else { real_file(path) })
            .collect()
    } else {
        Vec::new()
    };
    // Asked of every database before anything is removed from any of them.
    let mut attributed = !files.is_empty();
    for database in &databases {
        if codevalanche_contained_fs::hard_link::link_count(database).ok() != Some(1) { return false; }
        match database_origin(database, thread) {
            Ok(Some(true)) => attributed = true,
            Ok(None) => {}
            _ => return false,
        }
    }
    if !attributed { return true; }
    let mut gone = true;
    for file in &files {
        gone &= remove(file, out);
    }
    for database in &databases {
        match forget_rows(database, thread) {
            Ok(rows) => out.rows += rows,
            Err(_) => gone = false,
        }
    }
    gone
}

fn quoted(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
}

fn table_columns(db: &rusqlite::Connection, table: &str) -> rusqlite::Result<Vec<String>> {
    db.prepare(&format!("PRAGMA table_info({})", quoted(table)))?.query_map([], |row| row.get(1))?.collect()
}

/// A missing thread cannot attest other rows. A conflicting or unknown
/// originator on an existing thread vetoes cleanup across the entire home.
fn database_origin(database: &Path, thread: &str) -> rusqlite::Result<Option<bool>> {
    use rusqlite::{Connection, OpenFlags};
    let db = Connection::open_with_flags(database, OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX)?;
    db.busy_timeout(std::time::Duration::from_secs(3))?;
    let columns = table_columns(&db, "threads")?;
    if !columns.iter().any(|column| column == "id") { return Ok(None); }
    let expression = if columns.iter().any(|column| column == "originator") {
        "originator"
    } else {
        "NULL"
    };
    let sql = format!("SELECT count(*), count(CASE WHEN {expression} = ?2 THEN 1 END) FROM threads WHERE id = ?1");
    db.query_row(&sql, [thread, ORIGINATOR], |row| {
        let total: i64 = row.get(0)?;
        let ours: i64 = row.get(1)?;
        Ok((total != 0).then_some(total == 1 && ours == 1))
    })
}

/// The rows Codex keeps for one thread in one of its databases: the `threads`
/// row and every row of a table with a `thread_id` column. The tables are
/// read from the database itself, so a newer Codex with more tables is
/// covered and one with fewer is not an error.
fn forget_rows(database: &Path, thread: &str) -> rusqlite::Result<usize> {
    use rusqlite::{Connection, OpenFlags};
    let mut db = Connection::open_with_flags(database, OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX)?;
    db.busy_timeout(std::time::Duration::from_secs(3))?;
    // What a delete frees is overwritten, not only unlinked.
    db.execute_batch("PRAGMA secure_delete=ON")?;
    let tables: Vec<String> = db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")?
        .query_map([], |row| row.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    let mut targets = Vec::new();
    let mut thread_table = None;
    for table in &tables {
        let columns = table_columns(&db, table)?;
        if table == "threads" && columns.iter().any(|column| column == "id") {
            thread_table = Some((table.clone(), "id".to_owned()));
        } else if columns.iter().any(|column| column == "thread_id") {
            targets.push((table.clone(), "thread_id".to_owned()));
        } else if table == "thread_spawn_edges" {
            targets.extend(columns.into_iter().filter(|column| column.ends_with("_thread_id")).map(|column| (table.clone(), column)));
        }
    }
    // The rows that point at the thread first, the thread itself last.
    targets.extend(thread_table);
    if targets.is_empty() {
        return Ok(0);
    }
    let transaction = db.transaction()?;
    let mut rows = 0;
    for (table, column) in &targets {
        rows += transaction.execute(&format!("DELETE FROM {} WHERE {} = ?1", quoted(table), quoted(column)), [thread])?;
    }
    transaction.commit()?;
    if rows > 0 {
        // Best effort: while Codex has the database open the log may stay;
        // it is folded in the next time nobody reads it.
        let _ = db.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |_| Ok(()));
    }
    Ok(rows)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const S_GONE: &str = "11111111-1111-4111-8111-111111111111";
    const S_LIVE: &str = "22222222-2222-4222-8222-222222222222";
    const S_SHARED: &str = "33333333-3333-4333-8333-333333333333";
    const S_OUTSIDE: &str = "44444444-4444-4444-8444-444444444444";

    fn chat(ctx: &Context, wid: &str, title: &str) -> String {
        let (status, created) = crate::conversations::test_http(ctx, wid, "POST", &format!(r#"{{"title":"{title}"}}"#));
        assert_eq!(status, 201, "{created}");
        created["conversation"]["id"].as_str().unwrap().to_owned()
    }

    fn only(wid: &str, cid: &str) -> Chats {
        Chats::from([(wid.to_owned(), BTreeSet::from([cid.to_owned()]))])
    }

    fn write_map(ctx: &Context, file: &str, format: &str, rows: Vec<Value>) {
        std::fs::create_dir_all(&ctx.projects.profile_dir).unwrap();
        std::fs::write(ctx.projects.profile_dir.join(file), json!({"format": format, "records": rows}).to_string()).unwrap();
    }

    fn claude_row(ctx: &Context, wid: &str, cid: &str, session: &str) -> Value {
        json!({"workspaceId": wid, "conversationId": cid, "modelId": "m", "credentialFingerprint": "f", "sessionId": session,
            "updatedAt": "2026-11-24T10:00:00.000Z", "accountScope": {"accountRef": "a", "configDir": ctx.projects.home_dir.join(".claude")}})
    }

    /// What Claude Code leaves for one session.
    fn claude_files(ctx: &Context, session: &str, word: &str) -> Vec<PathBuf> {
        let config = ctx.projects.home_dir.join(".claude");
        let project = config.join("projects/C--repo");
        let made = vec![
            project.join(format!("{session}.jsonl")),
            project.join(session).join("tool-results/a.txt"),
            config.join("session-env").join(session).join("env.json"),
            config.join("file-history").join(session).join("abc@v1"),
        ];
        for file in &made {
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(file, format!(r#"{{"sessionId":"{session}","text":"{word}"}}"#)).unwrap();
        }
        made
    }

    fn attested_pair(ctx: &Context, wid: &str, cid: &str) -> (PathBuf, PathBuf) {
        use ownership::{begin, complete, Provider::*};
        let profile = &ctx.projects;
        std::fs::create_dir_all(&profile.profile_dir).unwrap();
        let cwd = ctx.metadata_root(wid, "workspace.read").unwrap();
        let home = profile.home_dir.join(".codex");
        let text = home.to_str().unwrap().replace('\\', "/");
        let text = if codevalanche_platform::core_os::WINDOWS { text.to_lowercase() } else { text };
        let digest = messages::journal::hash(format!("codevalanche.desktop.codex_thread_store/codex-home/v1\0{text}"));
        let mut row = codex_row(wid, cid, T_GONE);
        row["binding"] = json!({"codexHomeId": &digest[..32]});
        begin(profile, wid, cid, "first", &cwd, Claude, Some(S_GONE), false).unwrap();
        begin(profile, wid, cid, "second", &cwd, Codex, None, false).unwrap();
        // Let the filesystem creation clock advance past plan admission.
        std::thread::sleep(std::time::Duration::from_millis(32));
        let claude = claude_files(ctx, S_GONE, "sidecar")[0].clone();
        let codex = rollout(&home, T_GONE, ORIGINATOR, "sample");
        let marker = uuid::Uuid::new_v4().simple().to_string();
        let user = json!({"type":"user","sessionId":S_GONE,"cwd":cwd,"message":{"content":marker}});
        let meta = json!({"type":"session_meta","payload":{"id":T_GONE,"originator":ORIGINATOR,"cwd":cwd}});
        std::fs::write(&claude, format!("{user}\n")).unwrap();
        std::fs::write(&codex, format!("{meta}\n{{\"type\":\"response_item\",\"text\":\"{marker}\"}}\n")).unwrap();
        write_map(ctx, CLAUDE_MAP, "codevalanche.desktop.claude_threads.v1", vec![claude_row(ctx,wid,cid,S_GONE)]);
        write_map(ctx, CODEX_MAP, "codevalanche.desktop.codex_threads.v2", vec![row]);
        complete(profile, wid, cid, "first", Claude, S_GONE).expect("native Claude start");
        complete(profile, wid, cid, "second", Codex, T_GONE).expect("native Codex start");
        (claude, codex)
    }

    #[test]
    fn only_attested_transcripts_leave_shared_homes_on_restart() {
        let (_dir, ctx, wid) = crate::conversations::test_fixture();
        let cid = chat(&ctx, &wid, "Gone");
        let (claude,codex) = attested_pair(&ctx,&wid,&cid);
        let other = claude_files(&ctx, S_OUTSIDE, "EXTERNAL");
        let home = ctx.projects.home_dir.join(".codex");
        codex_databases(&home, &[(T_GONE, ORIGINATOR, "PRESERVE")]);
        assert_eq!(forget(&ctx, &only(&wid,&cid)).files, 0, "no tombstone");
        super::super::erase::erase(&ctx, &wid, &cid).unwrap();
        let reopened = Context::new(ctx.projects.clone());
        let out = sweep(&reopened);
        if codevalanche_platform::core_os::WINDOWS {
            assert_eq!(out.files, 2, "{out:?}");
            assert!(!claude.exists() && !codex.exists());
        } else {
            assert_eq!(out.files, 0, "{out:?}");
            assert!(claude.exists() && codex.exists());
        }
        assert!(other.iter().all(|file| file.is_file()));
        assert!(claude.parent().unwrap().join(S_GONE).join("tool-results/a.txt").is_file());
        assert_eq!(count(&home.join("state_5.sqlite"), "SELECT count(*) FROM threads WHERE id = ?1", T_GONE), 1);
        assert_eq!(sweep(&reopened).files, 0);
    }

    #[test]
    fn copied_receipts_cannot_authorize_another_profile_or_owner() {
        let (dir, ctx, wid) = crate::conversations::test_fixture();
        let cid = chat(&ctx, &wid, "Gone");
        let (claude,codex) = attested_pair(&ctx,&wid,&cid);
        super::super::erase::erase(&ctx, &wid, &cid).unwrap();
        let mut other = ctx.clone();
        let profile = &ctx.projects.profile_dir;
        other.projects.profile_dir = dir.path().join("restored-profile");
        let to = &other.projects.profile_dir;
        let receipts = "native-transcript-ownership-v1";
        std::fs::create_dir_all(to.join(receipts)).unwrap();
        for file in [CLAUDE_MAP, CODEX_MAP] {
            std::fs::copy(profile.join(file), to.join(file)).unwrap();
        }
        for file in children(&profile.join(receipts)) {
            std::fs::copy(&file, to.join(receipts).join(file.file_name().unwrap())).unwrap();
        }
        let targets = only(&wid,&cid);
        assert!(other.metadata_root(&wid, "workspace.read").is_ok());
        assert_eq!(forget(&other, &targets).files, 0);
        let mut switched = ctx.clone();
        switched.projects.owner_id = "someone-else".into();
        assert_eq!(forget(&switched, &targets).files, 0);
        assert!(claude.exists() && codex.exists());
    }

    #[test]
    fn changed_shared_or_linked_files_lose_ownership() {
        for case in ["replaced", "linked", "other-chat", "unknown", "changed"] {
            let (dir, ctx, wid) = crate::conversations::test_fixture();
            let cid = chat(&ctx, &wid, "Gone");
            let (claude,codex) = attested_pair(&ctx,&wid,&cid);
            super::super::erase::erase(&ctx, &wid, &cid).unwrap();
            for (file, map) in [(&claude, CLAUDE_MAP), (&codex, CODEX_MAP)] {
                match case {
                    "replaced" => {
                        let bytes = std::fs::read(file).unwrap();
                        codevalanche_projects::fs::write_atomic(file, &bytes).unwrap();
                    }
                    "linked" => std::fs::hard_link(file, dir.path().join(map)).unwrap(),
                    "changed" => {
                        use std::io::Write;
                        std::fs::OpenOptions::new().append(true).open(file).unwrap().write_all(b"external\n").unwrap();
                    }
                    _ => {
                        let path = ctx.projects.profile_dir.join(map);
                        let mut doc: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
                        let mut duplicate = doc["records"][0].clone();
                        duplicate["conversationId"] = if case == "unknown" { Value::Null } else { json!("live") };
                        doc["records"].as_array_mut().unwrap().push(duplicate);
                        std::fs::write(path,doc.to_string()).unwrap();
                    }
                }
            }
            assert_eq!(sweep(&ctx).files, 0, "{case}");
            assert!(claude.exists() && codex.exists(), "{case}");
        }
    }

    #[test]
    fn native_resume_extends_only_a_still_owned_transcript() {
        use ownership::{begin, complete, Provider::*};
        use std::io::Write;
        let (_dir, ctx, wid) = crate::conversations::test_fixture();
        let cid = chat(&ctx, &wid, "Gone");
        let (claude,codex) = attested_pair(&ctx,&wid,&cid);
        let cwd = ctx.metadata_root(&wid, "workspace.read").unwrap();
        let profile = &ctx.projects;
        begin(profile,&wid,&cid,"next",&cwd,Claude,Some(S_GONE),true).unwrap();
        for file in [&claude,&codex] {
            std::fs::OpenOptions::new().append(true).open(file).unwrap().write_all(b"{}\n").unwrap();
        }
        complete(profile,&wid,&cid,"next",Claude,S_GONE).unwrap();
        assert!(begin(profile,&wid,&cid,"imported",&cwd,Codex,Some(T_GONE),true).is_none());
        assert!(complete(profile,&wid,&cid,"imported",Codex,T_GONE).is_none());
        super::super::erase::erase(&ctx, &wid, &cid).unwrap();
        if codevalanche_platform::core_os::WINDOWS {
            assert_eq!(sweep(&ctx).files, 1);
            assert!(!claude.exists() && codex.exists());
        } else {
            assert_eq!(sweep(&ctx).files, 0);
            assert!(claude.exists() && codex.exists());
        }
    }

    #[test]
    fn restored_codex_binding_cannot_claim_this_profiles_private_home() {
        let (_dir, ctx, wid) = crate::conversations::test_fixture();
        let cid = chat(&ctx, &wid, "Gone");
        let mut row = codex_row(&wid, &cid, T_GONE);
        row["binding"] = json!({"codexHomeId":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"});
        write_map(&ctx, CODEX_MAP, "codevalanche.desktop.codex_threads.v2", vec![row]);
        let home = ctx.projects.profile_dir.join("codex-local-homes").join("a".repeat(64));
        let file = rollout(&home, T_GONE, ORIGINATOR, "SAME-ID");
        codex_databases(&home,&[(T_GONE, ORIGINATOR, "SAME-ID")]);
        super::super::erase::erase(&ctx, &wid, &cid).unwrap();
        sweep(&ctx);
        assert!(file.is_file());
        assert_eq!(count(&home.join("state_5.sqlite"), "SELECT count(*) FROM threads WHERE id=?1", T_GONE), 1);
    }

    #[test]
    fn unknown_database_origin_is_not_transcript_ownership() {
        let (_dir, ctx, wid) = crate::conversations::test_fixture();
        let gone = chat(&ctx, &wid, "Gone");
        write_map(&ctx, CODEX_MAP, "codevalanche.desktop.codex_threads.v2", vec![codex_row(&wid, &gone, T_GONE)]);
        let home = ctx.projects.profile_dir.join("providers/codex-subscription");
        codex_databases(&home, &[(T_GONE, ORIGINATOR, "UNKNOWN")]);
        let path = home.join("state_5.sqlite");
        rusqlite::Connection::open(&path).unwrap().execute("UPDATE threads SET originator=NULL", []).unwrap();
        let out = forget(&ctx, &only(&wid,&gone));
        assert_eq!(out.rows, 0);
        assert_eq!(count(&path, "SELECT count(*) FROM threads WHERE id=?1", T_GONE), 1);
    }

    #[test]
    fn replacement_after_ownership_check_survives_deletion() {
        let (_dir, ctx, wid) = crate::conversations::test_fixture();
        let cid = chat(&ctx, &wid, "Race");
        let (claude,codex) = attested_pair(&ctx,&wid,&cid);
        super::super::erase::erase(&ctx, &wid, &cid).unwrap();
        ownership::SWAP.with(|swap| swap.set(true));
        let out = sweep(&ctx);
        ownership::SWAP.with(|swap| swap.set(false));
        assert_eq!(out.files, 0);
        for file in [claude,codex] {
            assert_eq!(std::fs::read(file).unwrap(), b"REPLACEMENT");
        }
    }

    #[test]
    fn send_checks_only_the_named_file_without_scanning_provider_history() {
        use ownership::{begin, Provider::*, SCANS, MAP_READS};
        let (_dir, ctx, wid) = crate::conversations::test_fixture();
        let cid = chat(&ctx, &wid, "Resume");
        let _files = attested_pair(&ctx,&wid,&cid);
        let cwd = ctx.metadata_root(&wid, "workspace.read").unwrap();
        SCANS.with(|count| count.set(0));
        MAP_READS.with(|count| count.set(0));
        let start = std::time::Instant::now();
        for _ in 0..10 {
            begin(&ctx.projects,&wid,&cid,"next",&cwd,Claude,Some(S_GONE),true).unwrap();
            begin(&ctx.projects,&wid,&cid,"next",&cwd,Codex,Some(T_GONE),true).unwrap();
        }
        let scans = SCANS.with(|count| count.get());
        let maps = MAP_READS.with(|count| count.get());
        eprintln!("20 resume admissions: {:?}, {scans} directory scans, {maps} map reads", start.elapsed());
        assert_eq!((scans, maps), (0, 0));
    }

    #[test]
    fn external_histories_survive_both_delete_and_restart() {
        let (_dir, ctx, wid) = crate::conversations::test_fixture();
        let gone = chat(&ctx, &wid, "External");
        let key = only(&wid, &gone);
        let marker = uuid::Uuid::new_v4().simple().to_string();
        let mut files = claude_files(&ctx, S_GONE, &marker);
        let configured = ctx.projects.home_dir.join("custom-account");
        let other = configured.join(format!("projects/demo/{S_LIVE}.jsonl"));
        std::fs::create_dir_all(other.parent().unwrap()).unwrap();
        std::fs::write(&other, &marker).unwrap();
        files.push(other);
        let mut alternate = claude_row(&ctx, &wid, &gone, S_LIVE);
        alternate["accountScope"]["configDir"] = json!(configured);
        write_map(&ctx, CLAUDE_MAP, "codevalanche.desktop.claude_threads.v1", vec![
            claude_row(&ctx, &wid, &gone, S_GONE), alternate
        ]);
        write_map(&ctx, CODEX_MAP, "codevalanche.desktop.codex_threads.v2", vec![codex_row(&wid, &gone, T_GONE)]);
        files.push(rollout(&ctx.projects.home_dir.join(".codex"), T_GONE, ORIGINATOR, &marker));
        super::super::erase::erase(&ctx, &wid, &gone).unwrap();
        for out in [forget(&ctx, &key), sweep(&Context::new(ctx.projects.clone()))] {
            assert_eq!(out.files, 0);
            assert!(out.claude_done.contains(&(wid.clone(), gone.clone())));
            assert!(out.codex_done.contains(&(wid.clone(), gone.clone())));
        }
        for file in files {
            assert!(std::fs::read_to_string(file).unwrap().contains(&marker));
        }
    }

    #[test]
    fn only_the_deleted_chats_local_claude_binding_is_retired() {
        let (_dir, ctx, wid) = crate::conversations::test_fixture();
        let gone = chat(&ctx, &wid, "Gone");
        let live = chat(&ctx, &wid, "Live");
        write_map(&ctx, CLAUDE_MAP, "codevalanche.desktop.claude_threads.v1", vec![
            claude_row(&ctx, &wid, &gone, S_GONE),
            // A fork that still continues the deleted chat's other session.
            claude_row(&ctx, &wid, &gone, S_SHARED),
            claude_row(&ctx, &wid, &live, S_SHARED),
            claude_row(&ctx, &wid, &live, S_LIVE),
        ]);
        let doomed = claude_files(&ctx, S_GONE, "ZEBRACLAUDEGONE");
        let shared = claude_files(&ctx, S_SHARED, "ZEBRASHARED");
        let kept = claude_files(&ctx, S_LIVE, "ZEBRALIVE");
        // A session the person started in Claude Code themselves: in no map.
        let outside = claude_files(&ctx, S_OUTSIDE, "ZEBRAOUTSIDE");

        let out = forget(&ctx, &only(&wid, &gone));
        assert_eq!(out.claude_done, BTreeSet::from([(wid.clone(), gone.clone())]), "{out:?}");
        assert_eq!((out.files, out.left_for_later), (0, 0), "{out:?}");
        for file in doomed.iter().chain(&shared).chain(&kept).chain(&outside) {
            assert!(file.exists(), "{} stays", file.display());
        }
        assert_eq!(forget(&ctx, &only(&wid, &gone)).files, 0, "a second pass finds nothing");
    }

    #[test]
    fn nothing_is_removed_without_a_row_of_the_map_for_that_project_and_chat() {
        let (_dir, ctx, wid) = crate::conversations::test_fixture();
        let gone = chat(&ctx, &wid, "Gone");
        let files = claude_files(&ctx, S_GONE, "ZEBRA");
        // No map at all.
        assert_eq!(forget(&ctx, &only(&wid, &gone)), Forgotten::default());
        // The same chat id in another project, and an id that is not an id.
        write_map(&ctx, CLAUDE_MAP, "codevalanche.desktop.claude_threads.v1", vec![
            claude_row(&ctx, "cws_other", &gone, S_GONE),
            claude_row(&ctx, &wid, &gone, "../../projects"),
        ]);
        let out = forget(&ctx, &only(&wid, &gone));
        assert_eq!((out.files, out.left_for_later), (0, 1), "{out:?}");
        assert!(out.claude_done.is_empty(), "a row that cannot be honoured stays");
        assert!(files.iter().all(|file| file.exists()));
    }

    const T_GONE: &str = "019a0000-0000-7000-8000-00000000000a";
    const T_LIVE: &str = "019a0000-0000-7000-8000-00000000000b";
    const T_FOREIGN: &str = "019a0000-0000-7000-8000-00000000000c";

    fn codex_row(wid: &str, cid: &str, thread: &str) -> Value {
        json!({"workspaceId": wid, "conversationId": cid, "threadId": thread, "binding": null, "updatedAt": "2026-11-24T10:00:00.000Z"})
    }

    fn rollout(home: &Path, thread: &str, originator: &str, word: &str) -> PathBuf {
        let day = home.join("sessions/2026/11/24");
        std::fs::create_dir_all(&day).unwrap();
        let file = day.join(format!("rollout-2026-11-24T10-00-00-{thread}.jsonl"));
        let head = json!({"timestamp": "2026-11-24T10:00:00.000Z", "type": "session_meta", "payload": {"id": thread, "originator": originator, "cwd": "C:/repo"}});
        std::fs::write(&file, format!("{head}\n{{\"type\":\"response_item\",\"text\":\"{word}\"}}\n")).unwrap();
        file
    }

    /// Codex's own databases, as its 0.13x versions lay them out, with a
    /// state table that only looks like one of the thread's.
    fn codex_databases(home: &Path, threads: &[(&str, &str, &str)]) {
        std::fs::create_dir_all(home).unwrap();
        let state = rusqlite::Connection::open(home.join("state_5.sqlite")).unwrap();
        state.execute_batch(
            "PRAGMA journal_mode=WAL;
             CREATE TABLE threads (id TEXT PRIMARY KEY, title TEXT, first_user_message TEXT, preview TEXT, originator TEXT);
             CREATE TABLE thread_dynamic_tools (thread_id TEXT NOT NULL REFERENCES threads(id), name TEXT);
             CREATE TABLE thread_read_receipts (thread_id TEXT NOT NULL, at INTEGER);
             CREATE TABLE thread_spawn_edges (parent_thread_id TEXT, child_thread_id TEXT);
             CREATE TABLE rollout_migration_state (id INTEGER PRIMARY KEY, last_checked_thread_id TEXT);
             CREATE TABLE backfill_state (id INTEGER PRIMARY KEY, status TEXT);",
        ).unwrap();
        let history = rusqlite::Connection::open(home.join("thread_history_1.sqlite")).unwrap();
        history.execute_batch(
            "CREATE TABLE thread_turns (thread_id TEXT NOT NULL, turn_id TEXT);
             CREATE TABLE thread_items (thread_id TEXT NOT NULL, item TEXT);",
        ).unwrap();
        let logs = rusqlite::Connection::open(home.join("logs_2.sqlite")).unwrap();
        logs.execute_batch("CREATE TABLE logs (id INTEGER PRIMARY KEY, thread_id TEXT, feedback_log_body TEXT)").unwrap();
        for (thread, originator, word) in threads {
            state.execute("INSERT INTO threads VALUES (?1, ?2, ?2, ?2, ?3)", [thread, word, originator]).unwrap();
            state.execute("INSERT INTO thread_dynamic_tools VALUES (?1, 'tool')", [thread]).unwrap();
            state.execute("INSERT INTO thread_read_receipts VALUES (?1, 1)", [thread]).unwrap();
            state.execute("INSERT INTO thread_spawn_edges VALUES (?1, 'child')", [thread]).unwrap();
            history.execute("INSERT INTO thread_turns VALUES (?1, 't1')", [thread]).unwrap();
            history.execute("INSERT INTO thread_items VALUES (?1, ?2)", [thread, word]).unwrap();
            logs.execute("INSERT INTO logs (thread_id, feedback_log_body) VALUES (?1, ?2)", [thread, word]).unwrap();
        }
        state.execute("INSERT INTO rollout_migration_state VALUES (1, ?1)", [threads[0].0]).unwrap();
        state.execute("INSERT INTO backfill_state VALUES (1, 'done')", []).unwrap();
    }

    fn count(database: &Path, sql: &str, thread: &str) -> i64 {
        rusqlite::Connection::open(database).unwrap().query_row(sql, [thread], |row| row.get(0)).unwrap()
    }

    fn holds(dir: &Path, word: &str) -> bool {
        children(dir).into_iter().any(|path| {
            if path.is_dir() { holds(&path, word) } else { std::fs::read(&path).is_ok_and(|bytes| bytes.windows(word.len()).any(|window| window == word.as_bytes())) }
        })
    }

    // Maintainer, 24 Nov 2026: a subscription chat's whole Codex copy sits in the
    // app's own data folder (12 of 13 deleted Codex chats still had theirs):
    // the session file, the `threads` row with its title and first message,
    // and the turns and items of `thread_history`.
    #[test]
    fn codex_keeps_nothing_of_a_deleted_chat_in_the_apps_own_home() {
        let (_dir, ctx, wid) = crate::conversations::test_fixture();
        let gone = chat(&ctx, &wid, "Gone");
        let live = chat(&ctx, &wid, "Live");
        write_map(&ctx, CODEX_MAP, "codevalanche.desktop.codex_threads.v2", vec![codex_row(&wid, &gone, T_GONE), codex_row(&wid, &live, T_LIVE)]);
        let home = ctx.projects.profile_dir.join("providers/codex-subscription");
        codex_databases(&home, &[(T_GONE, ORIGINATOR, "ZEBRACODEXGONE"), (T_LIVE, ORIGINATOR, "ZEBRACODEXLIVE")]);
        let doomed = rollout(&home, T_GONE, ORIGINATOR, "ZEBRACODEXGONE");
        let kept = rollout(&home, T_LIVE, ORIGINATOR, "ZEBRACODEXLIVE");

        let out = forget(&ctx, &only(&wid, &gone));
        assert_eq!(out.codex_done, BTreeSet::from([(wid.clone(), gone.clone())]), "{out:?}");
        assert_eq!((out.files, out.rows, out.left_for_later), (1, 7, 0), "{out:?}");
        assert!(!doomed.exists() && kept.exists());
        let state = home.join("state_5.sqlite");
        let history = home.join("thread_history_1.sqlite");
        for (database, sql) in [
            (&state, "SELECT count(*) FROM threads WHERE id = ?1"),
            (&state, "SELECT count(*) FROM thread_dynamic_tools WHERE thread_id = ?1"),
            (&state, "SELECT count(*) FROM thread_read_receipts WHERE thread_id = ?1"),
            (&state, "SELECT count(*) FROM thread_spawn_edges WHERE parent_thread_id = ?1"),
            (&history, "SELECT count(*) FROM thread_turns WHERE thread_id = ?1"),
            (&history, "SELECT count(*) FROM thread_items WHERE thread_id = ?1"),
            (&home.join("logs_2.sqlite"), "SELECT count(*) FROM logs WHERE thread_id = ?1"),
        ] {
            assert_eq!(count(database, sql, T_GONE), 0, "{sql}");
            assert_eq!(count(database, sql, T_LIVE), 1, "the live chat keeps its rows: {sql}");
        }
        // Codex's own bookkeeping that only names a thread is not a thread's row.
        assert_eq!(count(&state, "SELECT count(*) FROM rollout_migration_state WHERE last_checked_thread_id = ?1", T_GONE), 1);
        assert!(!holds(&home, "ZEBRACODEXGONE"), "the words are in no file of the home, databases and their logs included");
        assert!(holds(&home, "ZEBRACODEXLIVE"));
    }

    // A session another program started under an id the map names is not
    // ours: its file and its rows stay, and so does the map's row.
    #[test]
    fn a_codex_session_codevalanche_did_not_start_is_left_whole() {
        let (_dir, ctx, wid) = crate::conversations::test_fixture();
        let gone = chat(&ctx, &wid, "Gone");
        write_map(&ctx, CODEX_MAP, "codevalanche.desktop.codex_threads.v2", vec![codex_row(&wid, &gone, T_FOREIGN)]);
        let home = ctx.projects.profile_dir.join("providers/codex-subscription");
        codex_databases(&home, &[(T_FOREIGN, "Codex Desktop", "ZEBRAFOREIGN")]);
        let file = rollout(&home, T_FOREIGN, "Codex Desktop", "ZEBRAFOREIGN");
        let out = forget(&ctx, &only(&wid, &gone));
        assert_eq!((out.files, out.rows, out.left_for_later), (0, 0, 1), "{out:?}");
        assert!(out.codex_done.is_empty());
        assert!(file.exists());
        assert_eq!(count(&home.join("state_5.sqlite"), "SELECT count(*) FROM threads WHERE id = ?1", T_FOREIGN), 1);
        assert_eq!(count(&home.join("thread_history_1.sqlite"), "SELECT count(*) FROM thread_items WHERE thread_id = ?1", T_FOREIGN), 1);

        // No session file, and the database says another program started it.
        std::fs::remove_file(&file).unwrap();
        let out = forget(&ctx, &only(&wid, &gone));
        assert_eq!((out.rows, out.left_for_later), (0, 1), "{out:?}");
        assert_eq!(count(&home.join("state_5.sqlite"), "SELECT count(*) FROM threads WHERE id = ?1", T_FOREIGN), 1);
    }

    #[test]
    fn s4_qa_codex_refuses_invalid_home_before_touching_any_copy() {
        let root = tempfile::tempdir().unwrap();
        let host = root.path().join("synthetic-host");
        let qa_root = root.path().join("creator-desktop-test");
        let profile = qa_root.join("live");
        let qa_home = qa_root.join("agent-home/.codex");
        std::fs::create_dir_all(&profile).unwrap();
        let external = rollout(&host.join(".codex"), T_GONE, ORIGINATOR, "EXTERNAL-SENTINEL");
        let inside = rollout(&qa_home, T_GONE, ORIGINATOR, "QA-SENTINEL");
        let owned = rollout(&profile.join("providers/codex-subscription"), T_GONE, ORIGINATOR, "OWNED");
        let records = serde_json::to_vec(&json!({"records":[codex_row("p", "chat", T_GONE)]})).unwrap();
        std::fs::write(profile.join(CODEX_MAP), records).unwrap();
        let chats = only("p", "chat");

        for configured in [None, Some(Path::new("")), Some(Path::new("relative")), Some(host.as_path())] {
            let mut out = Forgotten::default();
            codex(&profile, configured, &chats, &mut out);
            assert_eq!((out.files, out.rows, out.left_for_later), (0, 0, 1));
            assert!(out.codex_done.is_empty());
            assert!(external.is_file() && inside.is_file() && owned.is_file());
        }
        let mut out = Forgotten::default();
        codex(&profile, Some(&qa_home), &chats, &mut out);
        assert_eq!((out.files, out.left_for_later), (2, 0));
        assert_eq!(out.codex_done.len(), 1);
        assert!(external.is_file() && !inside.exists() && !owned.exists());
    }

    // Shared history is the person's choice: ~/.codex is also the Codex app's.
    // The session file and the databases both stay.
    #[test]
    fn shared_codex_home_is_untouched() {
        let (_dir, ctx, wid) = crate::conversations::test_fixture();
        let gone = chat(&ctx, &wid, "Gone");
        write_map(&ctx, CODEX_MAP, "codevalanche.desktop.codex_threads.v2", vec![codex_row(&wid, &gone, T_GONE)]);
        let shared = ctx.projects.home_dir.join(".codex");
        codex_databases(&shared, &[(T_GONE, ORIGINATOR, "ZEBRASHAREDHOME")]);
        let file = rollout(&shared, T_GONE, ORIGINATOR, "ZEBRASHAREDHOME");
        // The person's own Codex session, in no map.
        let own = rollout(&shared, T_LIVE, "Codex Desktop", "ZEBRAOWN");
        let out = forget(&ctx, &only(&wid, &gone));
        assert_eq!((out.files, out.rows), (0, 0), "{out:?}");
        assert!(file.exists() && own.exists());
        assert_eq!(count(&shared.join("state_5.sqlite"), "SELECT count(*) FROM threads WHERE id = ?1", T_GONE), 1, "the Codex app's database is not edited");
        assert_eq!(out.codex_done.len(), 1);
    }

    // The API-key home is one home for every chat of that key: the deleted
    // chat's thread leaves it and the other chats' threads stay.
    #[test]
    fn a_home_shared_by_the_chats_of_one_key_loses_only_the_deleted_chat() {
        let (_dir, ctx, wid) = crate::conversations::test_fixture();
        let gone = chat(&ctx, &wid, "Gone");
        let live = chat(&ctx, &wid, "Live");
        write_map(&ctx, CODEX_MAP, "codevalanche.desktop.codex_threads.v2", vec![codex_row(&wid, &gone, T_GONE), codex_row(&wid, &live, T_LIVE)]);
        let home = ctx.projects.profile_dir.join("codex-api-key-homes").join("a".repeat(64));
        codex_databases(&home, &[(T_GONE, ORIGINATOR, "ZEBRAKEYGONE"), (T_LIVE, ORIGINATOR, "ZEBRAKEYLIVE")]);
        let (doomed, kept) = (rollout(&home, T_GONE, ORIGINATOR, "ZEBRAKEYGONE"), rollout(&home, T_LIVE, ORIGINATOR, "ZEBRAKEYLIVE"));
        let out = forget(&ctx, &only(&wid, &gone));
        assert_eq!((out.files, out.rows), (1, 7), "{out:?}");
        assert!(!doomed.exists() && kept.exists());
        assert!(!holds(&home, "ZEBRAKEYGONE") && holds(&home, "ZEBRAKEYLIVE"));
    }

    #[test]
    fn start_sweep_retires_only_the_local_binding_of_a_previously_deleted_chat() {
        let (_dir, ctx, wid) = crate::conversations::test_fixture();
        let old = chat(&ctx, &wid, "Old");
        let live = chat(&ctx, &wid, "Live");
        super::super::erase::erase(&ctx, &wid, &old).unwrap();
        write_map(&ctx, CLAUDE_MAP, "codevalanche.desktop.claude_threads.v1", vec![claude_row(&ctx, &wid, &old, S_GONE), claude_row(&ctx, &wid, &live, S_LIVE)]);
        let (doomed, kept) = (claude_files(&ctx, S_GONE, "ZEBRAOLD"), claude_files(&ctx, S_LIVE, "ZEBRALIVE"));
        let out = sweep(&ctx);
        assert_eq!(out.claude_done, BTreeSet::from([(wid.clone(), old)]));
        assert!(doomed.iter().chain(&kept).all(|file| file.exists()));
    }

    #[test]
    fn only_a_canonical_id_is_ever_a_file_name() {
        assert!(is_id(S_GONE) && is_id(T_GONE));
        for bad in ["", "..", "../x", "11111111-1111-4111-8111-11111111111", "11111111-1111-4111-8111-1111111111111", "1111111111111-1111-4111-8111-111111111", "AAAAAAAA-1111-4111-8111-111111111111", "11111111/1111-4111-8111-111111111111"] {
            assert!(!is_id(bad), "{bad}");
        }
    }
}
