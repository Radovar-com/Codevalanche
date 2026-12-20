use super::*;
#[test]
fn live_wal_source_is_unchanged_and_scoped_lookup_excludes_subagents() {
    let root = std::env::var_os("FN4_TEST_ROOT").expect("FN4_TEST_ROOT required");
    let dir = tempfile::tempdir_in(root).unwrap();
    let user = dir.path().join("Cursor/User");
    std::fs::create_dir_all(user.join("globalStorage")).unwrap();
    let db_path = user.join("globalStorage/state.vscdb");
    let db = Connection::open(&db_path).unwrap();
    db.execute_batch("PRAGMA journal_mode=WAL;CREATE TABLE cursorDiskKV(key TEXT PRIMARY KEY,value TEXT);CREATE TABLE composerHeaders(composerId TEXT,workspaceId TEXT,isSubagent INTEGER,lastUpdatedAt REAL);").unwrap();
    db.execute("INSERT INTO cursorDiskKV VALUES('composerData:a',?)",[r#"{"createdAt":1000,"lastUpdatedAt":2000,"conversation":[{"bubbleId":"u","type":1,"text":"hello"},{"bubbleId":"a","type":2,"text":"\ud800"}]}"#]).unwrap();
    db.execute("INSERT INTO cursorDiskKV VALUES('composerData:b','{}')", [])
        .unwrap();
    db.execute("INSERT INTO composerHeaders VALUES('b',NULL,1,NULL)", [])
        .unwrap();
    let original = std::fs::read(&db_path).unwrap();
    let wal = std::fs::read(format!("{}-wal", db_path.display())).unwrap();
    let roots = SourceRoots {
        claude: dir.path().join("claude"),
        codex: dir.path().join("codex"),
        cursor_user: user,
        temporary: dir.path().join("tmp"),
        working_directory: None,
        max_session_file_bytes: 1024,
    };
    let row = find(&roots, &"a".into(), None).unwrap().unwrap();
    assert_eq!(row.messages.len(), 2);
    assert_eq!(row.messages[1].text.units(), &[0xd800]);
    assert!(find(&roots, &"b".into(), None).unwrap().is_none());
    assert_eq!(count(&roots).unwrap(), 2);
    assert_eq!(std::fs::read(&db_path).unwrap(), original);
    assert_eq!(
        std::fs::read(format!("{}-wal", db_path.display())).unwrap(),
        wal
    );
    assert_eq!(std::fs::read_dir(&roots.temporary).unwrap().count(), 0);
}
