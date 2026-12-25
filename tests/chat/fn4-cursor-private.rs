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

fn fixture() -> (tempfile::TempDir, SourceRoots, PathBuf) {
    let dir = tempfile::tempdir_in(std::env::var_os("FN4_TEST_ROOT").expect("FN4_TEST_ROOT required")).unwrap();
    let user = dir.path().join("Cursor/User");
    std::fs::create_dir_all(user.join("globalStorage")).unwrap();
    let path = user.join("globalStorage/state.vscdb");
    let roots = SourceRoots {
        claude: dir.path().join("claude"),
        codex: dir.path().join("codex"),
        cursor_user: user,
        temporary: dir.path().join("tmp"),
        working_directory: None,
        max_session_file_bytes: 1024,
    };
    (dir, roots, path)
}

/// Damages the pages holding `needle`, leaving the rest of the database readable.
fn damage(path: &Path, needle: &[u8]) {
    let mut bytes = std::fs::read(path).unwrap();
    let hits: Vec<_> = bytes.windows(needle.len()).enumerate().filter(|(_, w)| *w == needle).map(|(at, _)| at / 4096).collect();
    assert!(!hits.is_empty());
    for page in hits {
        assert!(page > 0, "the schema page stays whole");
        bytes[page * 4096..(page + 1) * 4096].fill(0xff);
    }
    std::fs::write(path, bytes).unwrap();
}

#[test]
fn an_empty_history_is_empty_and_an_unread_one_is_an_error() {
    let (_dir, roots, path) = fixture();
    assert!(list(&roots, None).unwrap().is_empty(), "Cursor never ran");
    let db = Connection::open(&path).unwrap();
    db.execute_batch("CREATE TABLE ItemTable(key TEXT,value BLOB);").unwrap();
    assert!(list(&roots, None).unwrap().is_empty(), "no chat was ever kept");
    db.execute_batch("CREATE TABLE cursorDiskKV(key TEXT PRIMARY KEY,value TEXT);").unwrap();
    assert!(list(&roots, None).unwrap().is_empty(), "no chat now");
    drop(db);
    for bytes in [&b""[..], b"not a database, but long enough to be read as one"] {
        std::fs::write(&path, bytes).unwrap();
        assert!(list(&roots, None).is_err());
        assert!(find(&roots, &"a".into(), None).is_err(), "unread is not missing");
    }
    assert_eq!(std::fs::read_dir(&roots.temporary).unwrap().count(), 0);
}

#[test]
fn a_read_that_fails_halfway_never_gives_a_conversation_with_missing_messages() {
    let (_dir, roots, path) = fixture();
    let db = Connection::open(&path).unwrap();
    db.execute_batch("PRAGMA page_size=4096;CREATE TABLE cursorDiskKV(key TEXT PRIMARY KEY,value TEXT);").unwrap();
    let fill = "x".repeat(3000);
    db.execute("INSERT INTO cursorDiskKV VALUES('composerData:a',?)", [r#"{"lastUpdatedAt":2000,"fullConversationHeadersOnly":[{"bubbleId":"u"},{"bubbleId":"r"}]}"#]).unwrap();
    for n in 0..20 {
        db.execute("INSERT INTO cursorDiskKV VALUES(?,?)", [format!("fill:{n}"), fill.clone()]).unwrap();
    }
    db.execute("INSERT INTO cursorDiskKV VALUES('bubbleId:a:u',?)", [r#"{"type":1,"text":"question"}"#]).unwrap();
    for n in 20..40 {
        db.execute("INSERT INTO cursorDiskKV VALUES(?,?)", [format!("fill:{n}"), fill.clone()]).unwrap();
    }
    db.execute("INSERT INTO cursorDiskKV VALUES('bubbleId:a:r',?)", [r#"{"type":2,"text":"unread answer"}"#]).unwrap();
    drop(db);
    let whole = std::fs::read(&path).unwrap();
    assert_eq!(list(&roots, None).unwrap()[0].messages.len(), 2);
    damage(&path, b"unread answer");
    assert!(list(&roots, None).is_err());
    assert!(find(&roots, &"a".into(), None).is_err());
    std::fs::write(&path, whole).unwrap();
    assert_eq!(list(&roots, None).unwrap()[0].messages.len(), 2);
}
