//! Importing the same Claude Code and Codex history again never duplicates it
//! (20 Nov 2026, step 2, provider + session dedupe): a second and a
//! third import of unchanged files add nothing, and a message the CLI wrote
//! in between lands once, in the conversation that already exists.
use codevalanche_conversations::{
    imports::{ImportService, SourceRoots},
    Context, ProjectsContext,
};
use std::{
    path::Path,
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    },
};

#[path = "fn4-codex-rollout.rs"]
mod codex_rollout;

fn root() -> tempfile::TempDir {
    let root = std::env::var_os("FN4_TEST_ROOT").expect("FN4_TEST_ROOT required");
    tempfile::tempdir_in(root).expect("create isolated import profile")
}

fn service(path: &Path) -> ImportService {
    service_with_ids(path, 1)
}
/// A deletion under way is known by the project's id in the whole process, so
/// a test that deletes one needs ids no other test uses.
fn service_with_ids(path: &Path, first: usize) -> ImportService {
    let ids = Arc::new(AtomicUsize::new(first));
    let ctx = Context::with_ids(
        ProjectsContext {
            storage_root: path.join("workspaces"),
            profile_dir: path.join("profile"),
            home_dir: path.join("home"),
            tenant_id: "local-dev".into(),
            owner_id: "local-user".into(),
            now: "2026-10-29T12:00:00.000Z".into(),
            authorization: None,
        },
        Arc::new(move || format!("00000000-0000-4000-8000-{:012x}", ids.fetch_add(1, Ordering::SeqCst))),
    );
    ImportService::new(
        ctx,
        SourceRoots {
            claude: path.join("claude"),
            codex: path.join("codex"),
            cursor_user: path.join("cursor"),
            temporary: path.join("tmp"),
            working_directory: None,
            max_session_file_bytes: 1024 * 1024,
        },
    )
}

const CLAUDE: &str = concat!(
    "{\"type\":\"user\",\"uuid\":\"u1\",\"timestamp\":\"2026-10-29T10:00:00.000Z\",\"message\":{\"role\":\"user\",\"content\":[{\"type\":\"text\",\"text\":\"fix the login form\"}]}}\n",
    "{\"type\":\"assistant\",\"uuid\":\"a1\",\"timestamp\":\"2026-10-29T10:00:05.000Z\",\"message\":{\"role\":\"assistant\",\"model\":\"claude-x\",\"content\":[{\"type\":\"text\",\"text\":\"Fixed.\"}]}}\n",
);
const CLAUDE_MORE: &str = "{\"type\":\"user\",\"uuid\":\"u2\",\"timestamp\":\"2026-10-29T10:01:00.000Z\",\"message\":{\"role\":\"user\",\"content\":[{\"type\":\"text\",\"text\":\"now add a test\"}]}}\n";
const CODEX: &str = concat!(
    "{\"type\":\"session_meta\",\"payload\":{\"id\":\"codex-repeat\"}}\n",
    "{\"type\":\"response_item\",\"timestamp\":\"2026-10-29T10:00:00.000Z\",\"payload\":{\"type\":\"message\",\"role\":\"user\",\"content\":[{\"type\":\"input_text\",\"text\":\"rename the button\"}]}}\n",
    "{\"type\":\"response_item\",\"timestamp\":\"2026-10-29T10:00:04.000Z\",\"payload\":{\"type\":\"message\",\"role\":\"assistant\",\"content\":[{\"type\":\"output_text\",\"text\":\"Renamed.\"}]}}\n",
);
const CODEX_MORE: &str = "{\"type\":\"response_item\",\"timestamp\":\"2026-10-29T10:02:00.000Z\",\"payload\":{\"type\":\"message\",\"role\":\"user\",\"content\":[{\"type\":\"input_text\",\"text\":\"and the label\"}]}}\n";

/// Every imported conversation in every project, with its message bodies.
fn imported(service: &ImportService) -> Vec<(String, Vec<String>)> {
    let mut out = Vec::new();
    for workspace in codevalanche_projects::registry::list(&service.ctx.projects).unwrap() {
        let wid = workspace["id"].as_str().unwrap().to_owned();
        for row in codevalanche_conversations::conversations::list(&service.ctx, &wid, "all").unwrap() {
            let cid = row["id"].as_str().unwrap();
            let bodies = codevalanche_conversations::messages::list(&service.ctx, &wid, cid)
                .unwrap()
                .into_iter()
                .map(|m| m.body.to_string())
                .collect();
            out.push((row["title"].as_str().unwrap_or("").to_owned(), bodies));
        }
    }
    out.sort();
    out
}

#[test]
fn claude_import_skips_owned_sessions_and_keeps_terminal_chats() {
    let dir = root();
    let service = service_with_ids(dir.path(), 0x32100);
    let managed = "ba75df00-4140-40be-8888-121212121212";
    let terminal = "ca75df00-4140-40be-8888-121212121212";
    let folder = service.roots.claude.join("project");
    std::fs::create_dir_all(&folder).unwrap();
    let path = |id: &str| folder.join(format!("{id}.jsonl"));
    std::fs::write(path(managed), CLAUDE).unwrap();
    std::fs::write(path(terminal), CLAUDE.replace("fix the login form", "terminal prompt")).unwrap();
    let profile = &service.ctx.projects.profile_dir;
    std::fs::create_dir_all(profile).unwrap();
    let binding = |session: &str| serde_json::json!({
        "workspaceId": "project", "conversationId": "existing", "modelId": "claude-code:sonnet",
        "sessionId": session, "credentialFingerprint": "subscription",
        "updatedAt": "2026-10-29T10:00:05.000Z"
    });
    let save = |records: Vec<serde_json::Value>| {
        let map = serde_json::json!({
            "format": "codevalanche.desktop.claude_threads.v1", "records": records
        });
        std::fs::write(profile.join("claude-threads.json"), map.to_string()).unwrap();
    };
    save(vec![binding(managed)]);
    service.run(None, "manual").unwrap();
    assert_eq!(imported(&service), vec![(
        "terminal prompt".to_owned(), vec!["terminal prompt".to_owned(), "Fixed.".to_owned()]
    )]);
    assert_eq!(service.store.load().conversations.len(), 1);

    // An existing mapping must still receive the person's next message.
    let mut resumed = binding(terminal);
    resumed["conversationId"] = serde_json::json!("resumed");
    save(vec![binding(managed), resumed]);
    std::fs::write(path(terminal), format!("{CLAUDE}{CLAUDE_MORE}")
        .replace("fix the login form", "terminal prompt")).unwrap();
    // Keep the new source newer than the fixture's fixed import clock.
    std::fs::OpenOptions::new().write(true).open(path(terminal)).unwrap()
        .set_modified(std::time::UNIX_EPOCH + std::time::Duration::from_secs(1_800_000_000))
        .unwrap();
    let runs = service.run(Some("claude-code"), "manual").unwrap();
    assert_eq!(runs[0].messages_imported, 1);
    let chats = imported(&service);
    assert_eq!(chats.len(), 1);
    assert_eq!(chats[0].1, ["terminal prompt", "Fixed.", "now add a test"]);
    assert_eq!(std::fs::read_to_string(path(managed)).unwrap(), CLAUDE);
}

#[test]
fn importing_claude_and_codex_again_adds_nothing_and_new_messages_land_once() {
    let dir = root();
    let service = service(dir.path());
    std::fs::create_dir_all(dir.path().join("claude/projects-demo")).unwrap();
    std::fs::create_dir_all(dir.path().join("codex/2026/10/29")).unwrap();
    let claude = dir.path().join("claude/projects-demo/session-repeat.jsonl");
    let codex = dir.path().join("codex/2026/10/29/rollout-repeat.jsonl");
    std::fs::write(&claude, CLAUDE).unwrap();
    std::fs::write(&codex, CODEX).unwrap();

    let runs = service.run(None, "manual").unwrap();
    assert_eq!(runs.iter().map(|r| r.conversations_imported).sum::<usize>(), 2, "{runs:?}");
    let first = imported(&service);
    assert_eq!(first.len(), 2, "one conversation per CLI session: {first:?}");
    assert_eq!(first.iter().map(|(_, m)| m.len()).sum::<usize>(), 4, "{first:?}");

    for _ in 0..2 {
        let runs = service.run(None, "manual").unwrap();
        assert!(runs.iter().all(|r| r.error.is_none() && r.conversations_imported == 0 && r.messages_imported == 0), "{runs:?}");
        assert_eq!(imported(&service), first, "an unchanged second import must add nothing");
    }

    let append = |path: &Path, line: &str| {
        use std::io::Write;
        std::fs::OpenOptions::new().append(true).open(path).unwrap().write_all(line.as_bytes()).unwrap();
    };
    append(&claude, CLAUDE_MORE);
    append(&codex, CODEX_MORE);
    let runs = service.run(None, "manual").unwrap();
    assert_eq!(runs.iter().map(|r| r.messages_imported).sum::<usize>(), 2, "the appended lines are read again: {runs:?}");
    service.run(None, "manual").unwrap();
    let after = imported(&service);
    assert_eq!(after.len(), 2, "new messages go to the existing conversations: {after:?}");
    let bodies: Vec<&String> = after.iter().flat_map(|(_, m)| m).collect();
    assert_eq!(bodies.len(), 6, "{after:?}");
    for text in ["now add a test", "and the label"] {
        assert_eq!(bodies.iter().filter(|b| b.as_str() == text).count(), 1, "{text} imported once: {after:?}");
    }
}

fn claude_lines(range: std::ops::Range<usize>) -> String {
    range.map(|n| format!(
        "{{\"type\":\"{0}\",\"uuid\":\"m{n}\",\"timestamp\":\"2026-10-29T{1:02}:{2:02}:{3:02}.000Z\",\"message\":{{\"role\":\"{0}\",\"content\":[{{\"type\":\"text\",\"text\":\"message {n}\"}}]}}}}\n",
        if n % 2 == 0 { "user" } else { "assistant" }, n / 3600, n / 60 % 60, n % 60,
    )).collect()
}

#[test]
fn a_long_absence_brings_every_message_in_order_before_saying_up_to_date() {
    let dir = root();
    let service = service(dir.path());
    let folder = dir.path().join("claude/projects-demo");
    std::fs::create_dir_all(&folder).unwrap();
    let file = folder.join("session-gap.jsonl");
    std::fs::write(&file, claude_lines(0..1)).unwrap();
    service.run(None, "manual").unwrap();
    let state = service.store.load();
    let copy = state.conversations.values().next().unwrap();
    let (wid, cid) = (copy.workspace_id.clone(), copy.conversation_id.clone());

    std::fs::write(&file, claude_lines(0..152)).unwrap();
    let first = service.sync(&wid, &cid).unwrap();
    assert_eq!((first.outcome.as_str(), first.messages_imported), ("fast_forwarded", 151));
    assert_eq!(service.sync(&wid, &cid).unwrap().outcome, "up_to_date");
    let expected = |count: usize| (0..count).map(|n| format!("message {n}")).collect::<Vec<_>>();
    assert_eq!(imported(&service)[0].1, expected(152));

    // The automatic sync, over more than a saved record remembers.
    std::fs::write(&file, claude_lines(0..1200)).unwrap();
    let started = std::time::Instant::now();
    let runs = service.run(Some("claude-code"), "autosync").unwrap();
    println!("1048 messages in {:?}", started.elapsed());
    assert_eq!((runs[0].conversations_updated, runs[0].messages_imported), (1, 1048), "{runs:?}");
    assert_eq!(imported(&service)[0].1, expected(1200));
    assert_eq!(service.sync(&wid, &cid).unwrap().outcome, "up_to_date");
    assert_eq!(imported(&service).len(), 1);
}

#[test]
fn a_cursor_conversation_survives_a_failed_read_and_is_imported_at_the_next_one() {
    let dir = root();
    let now = Arc::new(std::sync::Mutex::new("2026-10-29T12:00:00.000Z".to_owned()));
    let clock = now.clone();
    let service = service(dir.path()).with_clock(Arc::new(move || clock.lock().unwrap().clone()));
    let at = |minute: &str| *now.lock().unwrap() = format!("2026-10-29T{minute}:00.000Z");
    let millis = |minute: &str| chrono::DateTime::parse_from_rfc3339(&format!("2026-10-29T{minute}:00.000Z")).unwrap().timestamp_millis();
    let path = dir.path().join("cursor/globalStorage/state.vscdb");
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    let write = |id: &str, minute: &str| {
        let db = rusqlite::Connection::open(&path).unwrap();
        db.execute_batch("CREATE TABLE IF NOT EXISTS cursorDiskKV(key TEXT PRIMARY KEY,value TEXT);").unwrap();
        db.execute("INSERT INTO cursorDiskKV VALUES(?,?)", [
            format!("composerData:{id}"),
            format!(r#"{{"createdAt":{0},"lastUpdatedAt":{0},"name":"{id}","conversation":[{{"bubbleId":"{id}-u","type":1,"text":"hello {id}"}}]}}"#, millis(minute)),
        ]).unwrap();
    };
    let cursor = || service.run(Some("cursor"), "autosync").unwrap().remove(0);
    let looked = || service.store.load().sources["cursor"].last_sync_at.clone().unwrap();
    write("first", "11:00");
    assert_eq!((cursor().conversations_imported, looked().as_str()), (1, "2026-10-29T12:00:00.000Z"));

    // 12:02 Cursor writes; 12:05 the read fails; 12:06 it works again.
    write("second", "12:02");
    let whole = std::fs::read(&path).unwrap();
    std::fs::write(&path, vec![0xff; whole.len()]).unwrap();
    at("12:05");
    let failed = cursor();
    assert!(failed.error.is_some(), "a failed read is told, never 'nothing new': {failed:?}");
    assert_eq!(service.store.load().history[0].error, failed.error, "the history keeps it");
    assert_eq!(looked(), "2026-10-29T12:00:00.000Z", "the next read starts from the last good one");
    let state = service.store.load();
    let copy = state.conversations.values().next().unwrap();
    let asked = service.sync(&copy.workspace_id, &copy.conversation_id).unwrap();
    assert_eq!((asked.outcome.as_str(), asked.error), ("source_unavailable", None), "unread is not deleted");

    std::fs::write(&path, whole).unwrap();
    at("12:06");
    let retried = cursor();
    assert_eq!((retried.conversations_imported, retried.error.clone()), (1, None), "{retried:?}");
    assert_eq!(looked(), "2026-10-29T12:06:00.000Z");
    at("12:07");
    assert_eq!(cursor().messages_imported, 0);
    let all: Vec<_> = imported(&service).into_iter().flat_map(|(_, bodies)| bodies).collect();
    assert_eq!(all, ["hello first", "hello second"]);
}

#[test]
fn one_damaged_cursor_conversation_does_not_keep_the_others_out() {
    let dir = root();
    let service = service(dir.path());
    let path = dir.path().join("cursor/globalStorage/state.vscdb");
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    let db = rusqlite::Connection::open(&path).unwrap();
    db.execute_batch("PRAGMA page_size=4096;CREATE TABLE cursorDiskKV(key TEXT PRIMARY KEY,value TEXT);").unwrap();
    for id in ["bad", "good"] {
        db.execute("INSERT INTO cursorDiskKV VALUES(?,?)", [format!("composerData:{id}"),
            format!(r#"{{"lastUpdatedAt":2000,"fullConversationHeadersOnly":[{{"bubbleId":"{id}-u"}}]}}"#)]).unwrap();
        for n in 0..20 { db.execute("INSERT INTO cursorDiskKV VALUES(?,?)", [format!("fill:{id}:{n}"), "x".repeat(3000)]).unwrap(); }
        db.execute("INSERT INTO cursorDiskKV VALUES(?,?)", [format!("bubbleId:{id}:{id}-u"), format!(r#"{{"type":1,"text":"hello {id}{}middle of {id}{}"}}"#, " ".repeat(6000), " ".repeat(9000))]).unwrap();
        for n in 20..40 { db.execute("INSERT INTO cursorDiskKV VALUES(?,?)", [format!("fill:{id}:{n}"), "x".repeat(3000)]).unwrap(); }
    }
    drop(db);
    let mut bytes = std::fs::read(&path).unwrap();
    let hits: Vec<_> = bytes.windows(13).enumerate().filter(|(_, w)| *w == b"middle of bad").map(|(at, _)| at / 4096).collect();
    assert_eq!(hits.len(), 1);
    bytes[hits[0] * 4096..(hits[0] + 1) * 4096].fill(0xff);
    std::fs::write(&path, bytes).unwrap();
    for imported in [1, 0] {
        let run = service.run(Some("cursor"), "autosync").unwrap().remove(0);
        assert_eq!(run.conversations_imported, imported, "{run:?}");
        assert!(run.error.is_some(), "the damaged one is told");
        let state = service.store.load();
        assert_eq!(state.history[0].error, run.error, "the history keeps it");
        assert!(state.sources.get("cursor").and_then(|s| s.last_sync_at.clone()).is_none(), "and looked for again");
    }
    let all: Vec<_> = imported(&service).into_iter().flat_map(|(_, bodies)| bodies).collect();
    assert_eq!(all.len(), 1);
    assert!(all[0].starts_with("hello good"));
}

#[test]
fn new_messages_of_a_followed_cursor_conversation_stay_after_the_old_ones() {
    // Cursor dates no message: the reader spreads them between the chat's first and last moment.
    for asked in [false, true] {
        let dir = root();
        let now = Arc::new(std::sync::Mutex::new("2026-10-29T10:05:00.000Z".to_owned()));
        let clock = now.clone();
        let service = service(dir.path()).with_clock(Arc::new(move || clock.lock().unwrap().clone()));
        let millis = |minute: &str| chrono::DateTime::parse_from_rfc3339(&format!("2026-10-29T{minute}:00.000Z")).unwrap().timestamp_millis();
        let path = dir.path().join("cursor/globalStorage/state.vscdb");
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        let write = |count: usize, minute: &str| {
            let db = rusqlite::Connection::open(&path).unwrap();
            db.execute_batch("CREATE TABLE IF NOT EXISTS cursorDiskKV(key TEXT PRIMARY KEY,value TEXT);").unwrap();
            let bubbles: Vec<_> = (0..count).map(|n| format!(r#"{{"bubbleId":"b{n}","type":{},"text":"message {n}"}}"#, n % 2 + 1)).collect();
            db.execute("INSERT OR REPLACE INTO cursorDiskKV VALUES('composerData:chat',?)", [
                format!(r#"{{"createdAt":{},"lastUpdatedAt":{},"name":"chat","conversation":[{}]}}"#, millis("09:00"), millis(minute), bubbles.join(",")),
            ]).unwrap();
        };
        write(4, "10:00");
        service.run(Some("cursor"), "autosync").unwrap();
        write(8, "10:30");
        *now.lock().unwrap() = "2026-10-29T10:35:00.000Z".into();
        if asked {
            let state = service.store.load();
            let copy = state.conversations.values().next().unwrap();
            assert_eq!(service.sync(&copy.workspace_id, &copy.conversation_id).unwrap().messages_imported, 4);
        } else {
            assert_eq!(service.run(Some("cursor"), "autosync").unwrap()[0].messages_imported, 4);
        }
        let expected: Vec<_> = (0..8).map(|n| format!("message {n}")).collect();
        assert_eq!(imported(&service)[0].1, expected, "asked: {asked}");
    }
}

/// Imports two sessions and returns the project and conversation of the first.
fn two_sessions(service: &ImportService, dir: &Path) -> (String, String) {
    std::fs::create_dir_all(dir.join("claude/project")).unwrap();
    for name in ["gone", "kept"] {
        std::fs::write(dir.join(format!("claude/project/{name}.jsonl")), CLAUDE).unwrap();
    }
    service.run(Some("claude-code"), "manual").unwrap();
    let state = service.store.load();
    let record = state.conversations.values().find(|r| r.external_id == "gone").unwrap();
    (record.workspace_id.clone(), record.conversation_id.clone())
}
fn continue_sessions(dir: &Path) {
    for name in ["gone", "kept"] {
        std::fs::write(dir.join(format!("claude/project/{name}.jsonl")), format!("{CLAUDE}{CLAUDE_MORE}")).unwrap();
    }
}

#[test]
fn a_permanently_deleted_import_does_not_fail_every_later_sync() {
    let dir = root();
    let service = service(dir.path());
    let (workspace, conversation) = two_sessions(&service, dir.path());
    codevalanche_conversations::archive::erase::erase(&service.ctx, &workspace, &conversation).unwrap();
    continue_sessions(dir.path());
    let run = service.run(Some("claude-code"), "manual").unwrap().remove(0);
    assert_eq!((run.messages_imported, run.error.clone()), (1, None), "{run:?}");
    assert_eq!(imported(&service).len(), 1, "the deleted conversation stays deleted");
}

#[test]
fn imports_of_a_project_that_is_gone_do_not_fail_every_later_sync() {
    let dir = root();
    let service = service(dir.path());
    let (workspace, _) = two_sessions(&service, dir.path());
    let removed = service.ctx.projects.workspace_dir(&workspace).unwrap();
    std::fs::rename(&removed, dir.path().join("removed")).unwrap();
    continue_sessions(dir.path());
    let run = service.run(Some("claude-code"), "manual").unwrap().remove(0);
    assert_eq!((run.messages_imported, run.error.clone()), (0, None), "{run:?}");
}

#[test]
fn a_project_that_cannot_be_read_is_not_replaced_by_a_second_one() {
    let dir = root();
    let service = service(dir.path());
    let (workspace, _) = two_sessions(&service, dir.path());
    let manifest = service.ctx.projects.workspace_dir(&workspace).unwrap().join(".creator/workspace.json");
    let bytes = std::fs::read(&manifest).unwrap();
    std::fs::write(&manifest, b"{").unwrap();
    std::fs::write(dir.path().join("claude/project/new.jsonl"), CLAUDE).unwrap();
    let run = service.run(Some("claude-code"), "manual").unwrap().remove(0);
    assert!(run.error.is_some(), "{run:?}");
    std::fs::write(&manifest, bytes).unwrap();
    service.run(Some("claude-code"), "manual").unwrap();
    assert_eq!(imported(&service).len(), 3);
    let state = service.store.load();
    assert!(state.conversations.values().all(|r| r.workspace_id == workspace));
}

/// The test runner may be root, which reads everything: on Linux this thread gives that up.
#[cfg(unix)]
fn ordinary_reader(dir: &Path) {
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o777)).unwrap();
    #[cfg(target_os = "linux")]
    {
        extern "C" {
            fn geteuid() -> u32;
            fn setfsuid(uid: u32) -> i32;
        }
        // SAFETY: both calls take and return plain integers; setfsuid changes this thread only.
        unsafe {
            if geteuid() == 0 {
                setfsuid(65534);
            }
        }
    }
}
#[cfg(unix)]
fn mode(path: &Path, mode: u32) {
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode)).unwrap();
}
#[cfg(unix)]
fn older(path: &Path) {
    // Well before the import's own clock, so only a kept sync point asks for it again.
    std::fs::File::options().append(true).open(path).unwrap()
        .set_modified(std::time::UNIX_EPOCH + std::time::Duration::from_secs(1_780_000_000)).unwrap();
}

#[cfg(unix)]
#[test]
fn a_session_that_could_not_be_read_is_reported_and_imported_by_the_next_run() {
    // Made once: the ordinary reader cannot make another in the test root.
    let profiles = root();
    ordinary_reader(profiles.path());
    // The file itself, its folder, and a folder that lists its files but does not open them.
    for (lock_folder, permissions) in [(false, 0o000), (true, 0o000), (true, 0o444)] {
        for (source, folder, file, text) in [
            ("claude-code", "claude/locked", "session.jsonl", CLAUDE),
            ("codex", "codex/2026/10/29", "rollout-codex-repeat.jsonl", CODEX),
        ] {
            let case = format!("{source} folder={lock_folder} {permissions:o}");
            let dir = tempfile::tempdir_in(profiles.path()).unwrap();
            let service = service(dir.path());
            let run = || service.run(Some(source), "autosync").unwrap().remove(0);
            let looked = || service.store.load().sources.get(source).and_then(|s| s.last_sync_at.clone());
            let folder = dir.path().join(folder);
            std::fs::create_dir_all(&folder).unwrap();
            let session = folder.join(file);
            std::fs::write(&session, text).unwrap();
            older(&session);
            let locked = if lock_folder { &folder } else { &session };
            mode(locked, permissions);
            assert!(std::fs::read(&session).is_err(), "the fixture must really be unreadable: {case}");

            let first = run();
            assert_eq!((first.conversations_imported, first.conversations_skipped), (0, Some(1)), "{case}: {first:?}");
            assert_eq!(service.store.load().history[0], first, "the history keeps what was left out: {case}");
            assert_eq!(looked(), None, "the sync point stays: {case}");

            mode(locked, 0o755);
            let second = run();
            assert_eq!((second.conversations_imported, second.conversations_skipped), (1, None), "{case}: {second:?}");
            assert!(looked().is_some(), "{case}");
        }
    }
}

#[test]
fn a_session_above_the_size_limit_is_counted_as_skipped() {
    let dir = root();
    let mut service = service(dir.path());
    service.roots.max_session_file_bytes = 64;
    std::fs::create_dir_all(dir.path().join("claude/project")).unwrap();
    std::fs::write(dir.path().join("claude/project/large.jsonl"), CLAUDE).unwrap();
    let run = service.run(Some("claude-code"), "manual").unwrap().remove(0);
    assert_eq!((run.conversations_imported, run.conversations_skipped), (0, Some(1)), "{run:?}");
    let state = service.store.load();
    assert_eq!(state.history[0], run, "the history keeps what was left out");
    assert!(state.sources["claude-code"].last_sync_at.is_some(), "a file over the limit does not hold the source back");
}

#[cfg(unix)]
#[test]
fn syncing_an_unreadable_session_never_says_it_was_deleted_in_the_source_app() {
    let dir = root();
    ordinary_reader(dir.path());
    let mut service = service(dir.path());
    std::fs::create_dir_all(dir.path().join("claude/project")).unwrap();
    std::fs::create_dir_all(dir.path().join("codex")).unwrap();
    let claude = dir.path().join("claude/project/session.jsonl");
    let codex = dir.path().join("codex/rollout-codex-repeat.jsonl");
    std::fs::write(&claude, CLAUDE).unwrap();
    std::fs::write(&codex, CODEX).unwrap();
    service.run(None, "manual").unwrap();
    let records: Vec<_> = service.store.load().conversations.into_values().collect();
    assert_eq!(records.len(), 2);
    let sync = |service: &ImportService, i: usize| {
        let result = service.sync(&records[i].workspace_id, &records[i].conversation_id).unwrap();
        (result.outcome, result.error.map(|e| e.to_string()))
    };
    let unread = ("source_unavailable".to_owned(), None);
    for file in [&claude, &codex] { mode(file, 0o000); }
    assert_eq!([sync(&service, 0), sync(&service, 1)], [unread.clone(), unread.clone()]);
    for file in [&claude, &codex] { mode(file, 0o644); }
    service.roots.max_session_file_bytes = 64;
    assert_eq!([sync(&service, 0), sync(&service, 1)], [unread.clone(), unread.clone()]);
    service.roots.max_session_file_bytes = 1024 * 1024;
    assert_eq!(sync(&service, 0).0, "up_to_date");
    for file in [&claude, &codex] { std::fs::remove_file(file).unwrap(); }
    assert!((0..2).all(|i| sync(&service, i).1.unwrap().contains("no longer exists")));
}

#[test]
fn the_history_keeps_how_many_chats_an_export_file_left_out() {
    let dir = root();
    let service = service(dir.path());
    let export = dir.path().join("conversations.json");
    std::fs::write(&export, r#"[
        {"id":"good","title":"Good","create_time":1000,"update_time":2000,"mapping":{
            "a":{"id":"a","parent":null,"children":[],"message":{"id":"m","author":{"role":"user"},"create_time":1000,"content":{"content_type":"text","parts":["hello"]}}}}},
        {"id":"empty","title":"Empty","mapping":{}}
    ]"#).unwrap();
    let run = service.import_file(&export).unwrap();
    assert_eq!((run.conversations_imported, run.conversations_skipped), (1, Some(1)), "{run:?}");
    assert_eq!(service.store.load().history[0], run);
}

/// The import's memory is one for the computer; the projects belong to who is signed in.
#[test]
fn another_account_signed_in_meanwhile_does_not_cost_the_first_one_its_messages() {
    let dir = root();
    let first = service(dir.path());
    two_sessions(&first, dir.path());
    let mut other = service(dir.path());
    other.ctx.projects.tenant_id = "someone-else".into();
    continue_sessions(dir.path());
    // Looked at after the sessions were written: what this run leaves out is not asked for again.
    let other = other.with_clock(Arc::new(|| "2030-01-01T00:00:00.000Z".into()));
    other.run(Some("claude-code"), "autosync").unwrap();
    first.run(Some("claude-code"), "autosync").unwrap();
    let bodies = imported(&first);
    assert!(bodies.iter().all(|(_, bodies)| bodies.len() == 3), "{bodies:?}");
}

/// Deletes an imported project the way Remove project does.
fn delete_project(ctx: &ProjectsContext, workspace: &str) {
    use codevalanche_projects::{registry, ProjectsResult};
    struct Idle;
    impl registry::ProjectQuiescence for Idle {
        fn check_current(&self) -> ProjectsResult<()> { Ok(()) }
    }
    impl registry::ProjectLifecycleService for Idle {
        fn quiesce_project(&self, _: &ProjectsContext, _: &registry::ProjectLifecycleScope) -> ProjectsResult<Box<dyn registry::ProjectQuiescence>> {
            Ok(Box::new(Idle))
        }
    }
    registry::request_deletion(ctx, workspace).unwrap();
    registry::delete_removed_with_services(ctx, workspace, &registry::NoScheduledProjectAuthorities, &Idle).unwrap();
    assert!(ctx.workspace_dir(workspace).unwrap().is_dir(), "the folder of a project kept in the app stays");
}

#[test]
fn after_a_project_is_deleted_its_sessions_stay_out_and_a_new_one_gets_a_project() {
    let dir = root();
    let service = service_with_ids(dir.path(), 0x1000);
    let (workspace, _) = two_sessions(&service, dir.path());
    delete_project(&service.ctx.projects, &workspace);
    continue_sessions(dir.path());
    std::fs::write(dir.path().join("claude/project/new.jsonl"), CLAUDE).unwrap();
    let run = service.run(Some("claude-code"), "manual").unwrap().remove(0);
    assert_eq!((run.conversations_imported, run.conversations_updated, run.error.clone()), (1, 0, None), "{run:?}");
    let new = imported(&service);
    assert_eq!((new.len(), new[0].1.len()), (1, 2), "{new:?}");
}

#[test]
fn a_project_another_account_deleted_does_not_hold_every_later_sync_back() {
    let dir = root();
    let first = service_with_ids(dir.path(), 0x2000);
    let (workspace, _) = two_sessions(&first, dir.path());
    delete_project(&first.ctx.projects, &workspace);
    continue_sessions(dir.path());
    let mut other = service_with_ids(dir.path(), 0x3000);
    other.ctx.projects.tenant_id = "someone-else".into();
    let run = other.run(Some("claude-code"), "manual").unwrap().remove(0);
    assert_eq!((run.messages_imported, run.error.clone()), (0, None), "{run:?}");
}

#[test]
fn switching_accounts_does_not_make_a_second_project_for_the_same_folder() {
    let dir = root();
    let first = service(dir.path());
    let mut other = service_with_ids(dir.path(), 0x4000);
    other.ctx.projects.tenant_id = "someone-else".into();
    std::fs::create_dir_all(dir.path().join("claude/project")).unwrap();
    // Each account takes the session written while it was signed in; twice around.
    for (turn, account) in [&first, &other, &first, &other].into_iter().enumerate() {
        std::fs::write(dir.path().join(format!("claude/project/session-{turn}.jsonl")), CLAUDE).unwrap();
        // The other account's sessions wait for it; that is no failed import.
        let run = account.run(Some("claude-code"), "autosync").unwrap().remove(0);
        assert_eq!((run.conversations_imported, run.error.clone()), (1, None), "{run:?}");
    }
    for account in [&first, &other] {
        let projects = codevalanche_projects::registry::list(&account.ctx.projects).unwrap();
        assert_eq!(projects.len(), 1, "one project for the folder: {projects:?}");
        assert_eq!(imported(account).len(), 2);
    }
}

/// Projects of an account that were kept one folder deeper, as older builds did.
#[test]
fn a_project_in_the_older_arrangement_still_belongs_to_its_account() {
    let dir = root();
    let first = service(dir.path());
    let (workspace, _) = two_sessions(&first, dir.path());
    let projects = first.ctx.projects.storage_root.join("local-dev");
    std::fs::create_dir_all(projects.join("local-dev")).unwrap();
    let (now, older) = (projects.join(&workspace), projects.join("local-dev").join(&workspace));
    std::fs::rename(&now, &older).unwrap();
    continue_sessions(dir.path());
    let mut other = service_with_ids(dir.path(), 0x5000);
    other.ctx.projects.tenant_id = "someone-else".into();
    let other = other.with_clock(Arc::new(|| "2030-01-01T00:00:00.000Z".into()));
    other.run(Some("claude-code"), "autosync").unwrap();
    std::fs::rename(&older, &now).unwrap();
    first.run(Some("claude-code"), "autosync").unwrap();
    let bodies = imported(&first);
    assert!(bodies.iter().all(|(_, bodies)| bodies.len() == 3), "the messages waited for their account: {bodies:?}");
}

fn colours(path: &Path, open: &str) {
    let node = |id: &str, parent: Option<&str>, children: &[&str], role: &str, text: &str, step: u32| serde_json::json!({
        "id":id,"parent":parent,"children":children,"message":{"id":id,"author":{"role":role},
        "content":{"content_type":"text","parts":[text]},"create_time":1_700_000_000 + step}});
    let export = serde_json::json!([{"id":"C","title":"Colours","create_time":1_700_000_000,"current_node":open,"mapping":{
        "p":node("p",None,&["a","b"],"user","Choose one colour",0),
        "a":node("a",Some("p"),&[],"assistant","Red",1),
        "b":node("b",Some("p"),&["q"],"assistant","Blue",2),
        "q":node("q",Some("b"),&["r"],"user","Which colour did you choose?",3),
        "r":node("r",Some("q"),&[],"assistant","I chose blue.",4)}}]);
    std::fs::write(path, export.to_string()).unwrap();
}

#[test]
fn a_chatgpt_export_with_another_answer_open_never_mixes_the_two() {
    let dir = root();
    let file = dir.path().join("conversations.json");
    let red = vec!["Choose one colour".to_owned(), "Red".into()];
    let blue = vec!["Choose one colour".to_owned(), "Blue".into(), "Which colour did you choose?".into(), "I chose blue.".into()];
    for (step, open) in ["a", "a", "r", "r", "a", "r"].into_iter().enumerate() {
        colours(&file, open);
        // A new service every time: the app was closed in between.
        let service = service_with_ids(dir.path(), 7000 + step * 100);
        let run = service.import_file(&file).unwrap();
        assert_eq!(run.error, None);
        assert_eq!(run.messages_imported, [2, 0, 4, 0, 0, 0][step], "{open}");
        let mut expected = vec![red.clone()];
        if step >= 2 {
            expected.push(blue.clone());
        }
        expected.sort();
        let mut found: Vec<_> = imported(&service).into_iter().map(|(_, messages)| messages).collect();
        found.sort();
        assert_eq!(found, expected, "import {step}, {open} open");
    }
}

#[test]
fn a_question_beside_a_claude_code_note_is_imported_with_a_clean_title() {
    const NOTE: &str = "<system-reminder>\nmeta\n</system-reminder>";
    const COMMAND: &str = "<command-name>/clear</command-name>\n  <command-message>clear</command-message>\n  <command-args></command-args>";
    let blocks = |texts: &[&str]| serde_json::json!(texts.iter().map(|text| serde_json::json!({"type":"text","text":text})).collect::<Vec<_>>());
    let quoted = "<system-reminder>meta</system-reminder> What does this note mean?";
    let open = "<system-reminder> is a tag I keep seeing. Why?";
    let cases = [
        ("plain", blocks(&["Choose a colour"]), Some("Choose a colour"), "Choose a colour"),
        ("first", blocks(&[NOTE, "Choose a colour"]), Some("Choose a colour"), "Choose a colour"),
        ("last", blocks(&["Choose a colour", NOTE]), Some("Choose a colour"), "Choose a colour"),
        ("between", blocks(&["Choose a colour", NOTE, "but not red"]), Some("Choose a colour\n\nbut not red"), "Choose a colour but not red"),
        ("only-note", blocks(&[NOTE]), None, "Claude Code session"),
        ("only-command", serde_json::json!(COMMAND), None, "Claude Code session"),
        // The person writes about the tag: every word stays.
        ("inside", blocks(&["Why does <system-reminder>meta</system-reminder> appear?"]), Some("Why does <system-reminder>meta</system-reminder> appear?"), "Why does <system-reminder>meta</system-reminder> appear?"),
        ("quoted-first", blocks(&[quoted]), Some(quoted), "What does this note mean?"),
        ("open-tag", serde_json::json!(open), Some(open), open),
    ];
    for (name, content, question, title) in cases {
        let dir = root();
        let folder = dir.path().join("claude/projects-demo");
        std::fs::create_dir_all(&folder).unwrap();
        let ask = serde_json::json!({"type":"user","uuid":"u","timestamp":"2026-10-29T10:00:00.000Z","message":{"role":"user","content":content}});
        let answer = serde_json::json!({"type":"assistant","uuid":"a","timestamp":"2026-10-29T10:00:05.000Z","message":{"role":"assistant","content":"Blue"}});
        std::fs::write(folder.join(format!("{name}.jsonl")), format!("{ask}\n{answer}\n")).unwrap();
        let expected = vec![(title.to_owned(), question.into_iter().chain(["Blue"]).map(str::to_owned).collect())];
        for start in [1, 500] {
            let service = service_with_ids(dir.path(), start);
            service.run(None, "manual").unwrap();
            assert_eq!(imported(&service), expected, "{name}");
        }
    }
}
