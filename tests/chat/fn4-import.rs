use codevalanche_conversation_import::engine::ImportState;
use codevalanche_conversations::{
    imports::{state::StateStore, ImportService, SourceRoots},
    Context, ProjectsContext,
};
use serde_json::json;
use std::{
    io::Write,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::Arc,
};
fn root() -> tempfile::TempDir {
    tempfile::tempdir_in(std::env::var_os("FN4_TEST_ROOT").expect("FN4_TEST_ROOT required"))
        .unwrap()
}
fn roots(path: &Path) -> SourceRoots {
    SourceRoots {
        claude: path.join("claude"),
        codex: path.join("codex"),
        cursor_user: path.join("cursor"),
        temporary: path.join("tmp"),
        working_directory: None,
        max_session_file_bytes: 64 * 1024 * 1024,
    }
}
fn oracle(input: &str) -> String {
    let node = std::env::var_os("FN4_NODE_EXECUTABLE").expect("FN4_NODE_EXECUTABLE required");
    let script = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../../../tests/chat/fn4-import-oracle.mjs");
    let mut child = Command::new(node)
        .arg(script)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(input.as_bytes())
        .unwrap();
    let output = child.wait_with_output().unwrap();
    assert!(
        output.status.success(),
        "Node oracle failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8(output.stdout).unwrap()
}
fn normalize_golden_paths(json: &str, escaped_root: &str) -> String {
    let root = escaped_root.replace("\\\\", "/");
    json.replace("\\\\", "/")
        .replace(&format!("\"{root}/"), "\"{ROOT}/")
        .replace(&format!("\"{root}\""), "\"{ROOT}\"")
}

#[test]
fn golden_paths_normalize_mixed_separators_and_keep_other_roots() {
    let actual = r#"["C:/synthetic\\fixture/inside","C:\\synthetic/fixture","C:\\synthetic\\fixture-other/untouched","D:\\another\\synthetic\\fixture\\untouched"]"#;
    let expected = r#"["{ROOT}/inside","{ROOT}","C:/synthetic/fixture-other/untouched","D:/another/synthetic/fixture/untouched"]"#;
    assert_eq!(
        normalize_golden_paths(actual, r"C:\\synthetic\\fixture"),
        expected
    );
}

/// The TypeScript adapters these two tests were compared with were deleted
/// before n10 (`lib/desktop/conversation-import/*ImportSource.ts`); their
/// answers are frozen as golden files captured from the native adapters on
/// the synthetic base 3c19c9ee, where the native and TS answers last had to
/// agree (see `tests/fixtures/fn4-import-golden/README.md`). The test's own
/// temporary folder is `{ROOT}` there and path separators are `/`.
/// `FN4_GOLDEN_WRITE=1` writes them again (only on that base).
fn golden<T: serde::Serialize>(name: &str, dir: &Path, actual: &T) {
    let folder = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../../tests/fixtures/fn4-import-golden");
    let root = serde_json::to_string(&dir.to_string_lossy()).unwrap();
    let root = &root[1..root.len() - 1];
    let normalized = normalize_golden_paths(&serde_json::to_string_pretty(actual).unwrap(), root) + "\n";
    let file = folder.join(format!("{name}.json"));
    if std::env::var_os("FN4_GOLDEN_WRITE").is_some() {
        std::fs::create_dir_all(&folder).unwrap();
        std::fs::write(&file, &normalized).unwrap();
    }
    let expected = std::fs::read_to_string(&file).unwrap().replace("\r\n", "\n");
    assert_eq!(normalized, expected, "{name}");
}
fn roots_json(roots: &SourceRoots, profile: &Path) -> serde_json::Value {
    json!({"claude":roots.claude,"codex":roots.codex,"cursor":roots.cursor_user,"profile":profile})
}
#[test]
fn claude_and_codex_adapters_match_frozen_ts_answers_including_utf16_and_anchors() {
    let dir = root();
    let roots = roots(dir.path());
    std::fs::create_dir_all(roots.claude.join("project")).unwrap();
    std::fs::create_dir_all(&roots.codex).unwrap();
    std::fs::write(roots.claude.join("project/session.jsonl"),r#"{"type":"summary","summary":"  Summary  of  work "}
{"type":"user","uuid":"u","timestamp":"2026-01-01T00:00:00.000Z","cwd":"/synthetic/project","message":{"content":[{"type":"tool_use"},{"type":"text","text":" hello \ud800 "}]}}
{"type":"assistant","uuid":"a","timestamp":"2026-01-01T00:01:00.000Z","message":{"model":"test","content":[{"type":"text","text":"answer"}]}}
{"type":"user","isSidechain":true,"message":{"content":"ignore"}}
"#).unwrap();
    std::fs::write(roots.codex.join("rollout-a.jsonl"),r#"{"type":"session_meta","payload":{"id":"id\ud800","cwd":"/synthetic/code"}}
{"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"input"}]}}
{"type":"event_msg","payload":{"type":"item_completed","item":{"type":"UserMessage","text":"input"}}}
{"type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"answer\udfff"}]}}
{"type":"event_msg","payload":{"type":"item_completed","item":{"type":"AgentMessage","text":"answer\udfff"}}}
{"type":"turn_context","payload":{"turn_id":"second"}}
{"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"older response only"}]}}
{"type":"event_msg","payload":{"type":"agent_message","message":"second answer"}}
"#).unwrap();
    // Codex rows take their times from the file: fixed, so the frozen answer holds.
    std::fs::File::options().write(true).open(roots.codex.join("rollout-a.jsonl")).unwrap()
        .set_modified(std::time::UNIX_EPOCH + std::time::Duration::from_secs(1_767_225_720)).unwrap();
    for source in ["claude-code", "codex"] {
        let actual = roots.list(source, None).unwrap();
        golden(&format!("{source}-list"), dir.path(), &actual);
        let row = &actual[0];
        golden(&format!("{source}-find"), dir.path(), &roots.find(source, &row.external_id, row.source_path.as_ref()));
    }
}
#[test]
fn cursor_wal_copy_and_lookup_match_frozen_ts_answers_and_leave_source_bytes_unchanged() {
    let dir = root();
    let roots = roots(dir.path());
    std::fs::create_dir_all(roots.cursor_user.join("globalStorage")).unwrap();
    let p = roots.cursor_db();
    let db = rusqlite::Connection::open(&p).unwrap();
    db.execute_batch("PRAGMA journal_mode=WAL;CREATE TABLE cursorDiskKV(key TEXT PRIMARY KEY,value TEXT);CREATE TABLE composerHeaders(composerId TEXT,workspaceId TEXT,isSubagent INTEGER,lastUpdatedAt REAL);").unwrap();
    db.execute("INSERT INTO cursorDiskKV VALUES('composerData:x',?)",[r#"{"createdAt":1000,"lastUpdatedAt":2000,"name":"Cursor name","fullConversationHeadersOnly":[{"bubbleId":"u"},{"bubbleId":"a"},{"bubbleId":"u"}],"conversationMap":{"u":{"type":1,"text":"hello"}}}"#]).unwrap();
    db.execute(
        "INSERT INTO cursorDiskKV VALUES('bubbleId:x:a',?)",
        [r#"{"type":2,"text":"answer\ud800"}"#],
    )
    .unwrap();
    db.execute(
        "INSERT INTO cursorDiskKV VALUES('composerData:sub','{}')",
        [],
    )
    .unwrap();
    db.execute("INSERT INTO composerHeaders VALUES('sub',NULL,1,NULL)", [])
        .unwrap();
    db.execute("INSERT INTO cursorDiskKV VALUES('composerData:map',?)",[r#"{"createdAt":3000,"conversationMap":{"2":{"type":2,"text":"later"},"1":{"type":1,"text":"first"}}}"#]).unwrap();
    let before = std::fs::read(&p).unwrap();
    let wal_path = PathBuf::from(format!("{}-wal", p.display()));
    let wal = std::fs::read(&wal_path).unwrap();
    golden("cursor-list", dir.path(), &roots.list("cursor", None).unwrap());
    golden("cursor-find", dir.path(), &roots.find("cursor", &"x".into(), None));
    assert_eq!(std::fs::read(&p).unwrap(), before);
    assert_eq!(std::fs::read(wal_path).unwrap(), wal);
}
#[test]
fn state_save_matches_ts_bytes_preserves_surrogates_and_bounds_only_clone() {
    let dir = root();
    let roots = roots(dir.path());
    let profile = dir.path().join("native");
    std::fs::create_dir_all(&profile).unwrap();
    let store = StateStore::new(&profile);
    let ids = (0..901).map(|n| format!("m{n}")).collect::<Vec<_>>();
    let ids = serde_json::to_string(&ids).unwrap();
    let raw = format!(
        r#"{{"version":1,"autosync":{{"enabled":false,"updatedAt":null}},"sources":{{}},"conversations":{{"codex:\ud800":{{"sourceId":"codex","externalId":"\ud800","workspaceId":"workspace","conversationId":"conversation","projectDir":null,"importedExternalIds":{ids},"updatedAt":"now","sourcePath":null,"generation":1}}}},"workspaces":{{"1":"first","0":"zero","codex:\udfff":"workspace"}},"history":[]}}"#
    );
    let state: ImportState = serde_json::from_str(&raw).unwrap();
    store.save(&state).unwrap();
    let expected = oracle(&format!(
        r#"{{"command":"state","roots":{},"state":{raw}}}"#,
        roots_json(&roots, &dir.path().join("node"))
    ));
    assert_eq!(std::fs::read_to_string(&store.path).unwrap(), expected);
    assert_eq!(
        state
            .conversations
            .values()
            .next()
            .unwrap()
            .imported_external_ids
            .len(),
        901
    );
    let loaded = store.load();
    assert_eq!(
        loaded
            .conversations
            .values()
            .next()
            .unwrap()
            .external_id
            .units(),
        &[0xd800]
    );
    assert_eq!(
        loaded
            .conversations
            .values()
            .next()
            .unwrap()
            .imported_external_ids
            .len(),
        800
    );
}
fn context(dir: &Path) -> Context {
    let counter = std::sync::atomic::AtomicUsize::new(1);
    Context::with_ids(
        ProjectsContext {
            storage_root: dir.join("workspaces"),
            profile_dir: dir.join("profile"),
            home_dir: dir.join("home"),
            tenant_id: "tenant".into(),
            owner_id: "owner".into(),
            now: "2026-10-29T12:00:00.000Z".into(),
            authorization: None,
        },
        Arc::new(move || {
            format!(
                "00000000-0000-4000-8000-{:012}",
                counter.fetch_add(1, std::sync::atomic::Ordering::SeqCst)
            )
        }),
    )
}
#[test]
fn malformed_export_has_no_state_or_project_publication() {
    let dir = root();
    let path = dir.path().join("conversations.json");
    std::fs::write(&path,br#"[{"id":"one","title":"Valid leading row","mapping":{"u":{"parent":null,"message":{"id":"u","author":{"role":"user"},"content":{"content_type":"text","parts":["must not publish"]}}}},"current_node":"u"}] trailing"#).unwrap();
    let ctx = context(dir.path());
    let service = ImportService::new(ctx.clone(), roots(dir.path()));
    assert!(service.import_file(&path).is_err());
    assert!(!ctx.projects.storage_root.exists());
    assert!(!service.store.path.exists());
}
#[test]
fn non_imported_sync_and_provenance_do_not_create_state_or_source_files() {
    let dir = root();
    let ctx = context(dir.path());
    let service = ImportService::new(ctx.clone(), roots(dir.path()));
    assert_eq!(
        service.sync("missing", "conversation").unwrap().outcome,
        "not_imported"
    );
    assert!(service
        .provenance("missing", "conversation", true)
        .unwrap()
        .is_none());
    assert!(!service.store.path.exists());
    assert!(!ctx.projects.storage_root.exists());
    assert!(!service.roots.temporary.exists());
}
fn zip_stored(name: &[u8], data: &[u8], corrupt: bool) -> Vec<u8> {
    let mut crc = 0xffff_ffffu32;
    for b in data {
        crc ^= *b as u32;
        for _ in 0..8 {
            crc = if crc & 1 == 1 {
                (crc >> 1) ^ 0xedb8_8320
            } else {
                crc >> 1
            };
        }
    }
    crc = !crc;
    if corrupt {
        crc ^= 1;
    }
    let mut out = Vec::new();
    let u16bytes = |v: u16| v.to_le_bytes();
    let u32bytes = |v: u32| v.to_le_bytes();
    out.extend(u32bytes(0x04034b50));
    for n in [20, 0, 0, 0, 0] {
        out.extend(u16bytes(n));
    }
    out.extend(u32bytes(crc));
    out.extend(u32bytes(data.len() as u32));
    out.extend(u32bytes(data.len() as u32));
    out.extend(u16bytes(name.len() as u16));
    out.extend(u16bytes(0));
    out.extend(name);
    out.extend(data);
    let central = out.len() as u32;
    out.extend(u32bytes(0x02014b50));
    for n in [20, 20, 0, 0, 0, 0] {
        out.extend(u16bytes(n));
    }
    out.extend(u32bytes(crc));
    out.extend(u32bytes(data.len() as u32));
    out.extend(u32bytes(data.len() as u32));
    for n in [name.len() as u16, 0, 0, 0, 0] {
        out.extend(u16bytes(n));
    }
    out.extend(u32bytes(0));
    out.extend(u32bytes(0));
    out.extend(name);
    let central_size = out.len() as u32 - central;
    out.extend(u32bytes(0x06054b50));
    for n in [0, 0, 1, 1] {
        out.extend(u16bytes(n));
    }
    out.extend(u32bytes(central_size));
    out.extend(u32bytes(central));
    out.extend(u16bytes(0));
    out
}
#[test]
fn malformed_zip_entry_publishes_nothing_after_a_valid_conversation_was_parsed() {
    let dir = root();
    let ctx = context(dir.path());
    let service = ImportService::new(ctx.clone(), roots(dir.path()));
    let path = dir.path().join("export.zip");
    let data=br#"[{"id":"one","title":"Valid leading row","mapping":{"u":{"parent":null,"message":{"id":"u","author":{"role":"user"},"content":{"content_type":"text","parts":["must not publish"]}}}},"current_node":"u"}]"#;
    let mut malformed = data.to_vec();
    malformed.extend(b" trailing");
    std::fs::write(&path, zip_stored(b"conversations.json", &malformed, false)).unwrap();
    assert!(service.import_file(&path).is_err());
    assert!(!ctx.projects.storage_root.exists());
    assert!(!service.store.path.exists());
}
#[test]
fn actual_native_sink_reopens_dedupes_and_forks_local_continuation() {
    let dir = root();
    let path = dir.path().join("conversations.json");
    let ctx = context(dir.path());
    let roots = roots(dir.path());
    let export = |include_answer: bool| {
        let mut mapping = json!({"u":{"parent":null,"message":{"id":"u","author":{"role":"user"},"create_time":1767225600,"content":{"content_type":"text","parts":["hello"]}}}});
        if include_answer {
            mapping["a"] = json!({"parent":"u","message":{"id":"a","author":{"role":"assistant"},"create_time":1767225601,"content":{"content_type":"text","parts":["upstream answer"]}}});
        }
        json!([{"id":"external","title":"Fixture","create_time":1767225600,"mapping":mapping,"current_node":if include_answer{"a"}else{"u"}}]).to_string()
    };
    std::fs::write(&path, export(false)).unwrap();
    let service = ImportService::new(ctx.clone(), roots.clone());
    let first = service.import_file(&path).unwrap();
    assert!(first.error.is_none(), "{:?}", first.error);
    assert_eq!(first.conversations_imported, 1);
    assert_eq!(first.messages_imported, 1);
    let state = service.store.load();
    let record = state.conversations.values().next().unwrap().clone();
    let original = codevalanche_conversations::messages::list(
        &ctx,
        &record.workspace_id,
        &record.conversation_id,
    )
    .unwrap();
    assert_eq!(original.len(), 1);
    let reopened = ImportService::new(ctx.clone(), roots);
    let repeated = reopened.import_file(&path).unwrap();
    assert_eq!(repeated.conversations_imported, 0);
    assert_eq!(repeated.messages_imported, 0);
    assert_eq!(
        codevalanche_conversations::messages::list(
            &ctx,
            &record.workspace_id,
            &record.conversation_id
        )
        .unwrap(),
        original
    );
    let local = codevalanche_conversations::messages::Message {
        id: "local-owned".into(),
        conversation_id: record.conversation_id.clone(),
        role: "user".into(),
        title: "Local".into(),
        body: "continue locally".into(),
        created_at: "2026-10-29T12:00:00.000Z".into(),
        model_id: "".into(),
        origin_conversation_id: None,
        run_id: None,
        run_status: None,
        steer_segment_lead: None,
        extra: Default::default(),
    };
    codevalanche_conversations::messages::append(
        &ctx,
        &record.workspace_id,
        &record.conversation_id,
        &[local],
        codevalanche_conversations::messages::AppendAuthority::Client,
    )
    .unwrap();
    let claimed = codevalanche_conversations::messages::list(
        &ctx,
        &record.workspace_id,
        &record.conversation_id,
    )
    .unwrap();
    std::fs::write(&path, export(true)).unwrap();
    let fork = reopened.import_file(&path).unwrap();
    assert_eq!(fork.conversations_forked, Some(1));
    let state = reopened.store.load();
    let next = state.conversations.values().next().unwrap();
    assert_ne!(next.conversation_id, record.conversation_id);
    assert_eq!(next.generation, Some(2));
    assert_eq!(
        codevalanche_conversations::messages::list(
            &ctx,
            &record.workspace_id,
            &record.conversation_id
        )
        .unwrap(),
        claimed
    );
    assert_eq!(
        codevalanche_conversations::messages::list(&ctx, &next.workspace_id, &next.conversation_id)
            .unwrap()
            .len(),
        2
    );
    assert_eq!(
        reopened
            .provenance(&record.workspace_id, &record.conversation_id, false)
            .unwrap()
            .unwrap()
            .tracking,
        false
    );
    let raw = reopened.status().unwrap();
    assert!(raw.contains("\"releasedConversationCount\":1"));
}
