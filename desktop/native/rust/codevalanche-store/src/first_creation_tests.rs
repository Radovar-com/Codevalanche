//! A kill while the first database is being created must not lock the person
//! out; anything that may have held data must still be refused, untouched.
use std::fs;
use std::path::{Path, PathBuf};

use rusqlite::Connection;
use serde_json::json;

use super::JOURNAL_MAGIC;
use crate::fsutil::sibling;
use crate::{Store, StoreError, StoreOptions};

fn opts() -> StoreOptions {
    StoreOptions { backup_interval: None, ..StoreOptions::default() }
}

/// The header SQLite writes before it changes a database of `pages` pages.
fn journal(synced: bool, pages: u32) -> Vec<u8> {
    let mut bytes = vec![0u8; 512];
    if synced {
        bytes[..8].copy_from_slice(&JOURNAL_MAGIC);
    }
    bytes[12..16].copy_from_slice(&[0x0c, 0x69, 0xb4, 0xaa]);
    bytes[16..20].copy_from_slice(&pages.to_be_bytes());
    bytes[20..24].copy_from_slice(&512u32.to_be_bytes());
    bytes[24..28].copy_from_slice(&4096u32.to_be_bytes());
    bytes
}

/// The files of a process killed inside `sql`, on a new WAL database.
fn killed_during(dir: &Path, sql: &str) -> PathBuf {
    let live = dir.join("live.sqlite");
    let conn = Connection::open(&live).unwrap();
    conn.query_row("PRAGMA journal_mode = WAL", [], |_| Ok(())).unwrap();
    // One page of cache: an open transaction reaches the WAL at once.
    conn.execute_batch(&format!("PRAGMA cache_size = 1; {sql}")).unwrap();
    let path = dir.join("s.sqlite");
    for suffix in ["", "-wal"] {
        fs::copy(sibling(&live, suffix), sibling(&path, suffix)).unwrap();
    }
    path
}

fn many_tables() -> String {
    (0..200).map(|n| format!("CREATE TABLE t{n}(a TEXT, b TEXT); ")).collect()
}

fn opens_as_new(path: &Path) {
    let (store, report) = Store::open(path, opts()).unwrap();
    assert!(report.created && report.recovery.is_none(), "{report:?}");
    store.append_event("s", "k", &json!("first")).unwrap();
    drop(store);
    let (store, report) = Store::open(path, opts()).unwrap();
    assert!(!report.created);
    assert_eq!(store.read(|v| v.count_events("s")).unwrap(), 1);
}

fn refused_untouched(path: &Path) {
    let files = || ["", "-wal", "-journal"].map(|suffix| fs::read(sibling(path, suffix)).ok());
    let before = files();
    let error = Store::open(path, opts()).err().expect("may have held data");
    assert!(matches!(error, StoreError::Unrecoverable { .. }), "{error}");
    assert!(files() == before, "evidence kept as it was");
}

#[test]
fn a_kill_before_the_first_page_opens_as_new() {
    for journal in [Vec::new(), journal(false, 0), journal(true, 0)] {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("s.sqlite");
        fs::write(&path, b"").unwrap();
        fs::write(sibling(&path, "-journal"), journal).unwrap();
        opens_as_new(&path);
    }
}

#[test]
fn a_kill_before_the_first_commit_opens_as_new() {
    // Before the WAL's header, after it, and with an unfinished transaction.
    for kept in [0, super::WAL_HEADER, u64::MAX] {
        let dir = tempfile::tempdir().unwrap();
        let path = killed_during(dir.path(), &format!("BEGIN; {}", many_tables()));
        let wal = fs::OpenOptions::new().write(true).open(sibling(&path, "-wal")).unwrap();
        let written = wal.metadata().unwrap().len();
        assert!(written > 100 * 4096, "the unfinished transaction is in the WAL");
        wal.set_len(kept.min(written)).unwrap();
        drop(wal);
        opens_as_new(&path);
    }
}

/// SQLite writes a frame's header, then its page. A kill between the two on
/// the last frame leaves a commit that nobody was ever told about.
#[test]
fn a_kill_inside_the_first_commits_last_frame_opens_as_new() {
    for missing in [1, 4096] {
        let dir = tempfile::tempdir().unwrap();
        let path = killed_during(dir.path(), &format!("BEGIN; {} COMMIT;", many_tables()));
        let wal = fs::OpenOptions::new().write(true).open(sibling(&path, "-wal")).unwrap();
        wal.set_len(wal.metadata().unwrap().len() - missing).unwrap();
        drop(wal);
        opens_as_new(&path);
    }
}

#[test]
fn a_wal_with_a_commit_is_never_taken_for_a_first_creation() {
    let dir = tempfile::tempdir().unwrap();
    let path = killed_during(dir.path(), &format!("BEGIN; {} COMMIT;", many_tables()));
    // SQLite stops at the first damaged frame and sees an empty database.
    let wal = sibling(&path, "-wal");
    let mut bytes = fs::read(&wal).unwrap();
    bytes[100] ^= 0xff;
    fs::write(&wal, bytes).unwrap();
    refused_untouched(&path);
}

#[test]
fn an_emptied_database_with_a_used_wal_or_journal_is_refused() {
    let dir = tempfile::tempdir().unwrap();
    let path = killed_during(dir.path(), &many_tables());
    fs::write(&path, b"").unwrap();
    refused_untouched(&path);

    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("s.sqlite");
    fs::write(&path, b"").unwrap();
    for bytes in [journal(true, 9), journal(false, 9), vec![0u8; 512], b"not a journal".to_vec()] {
        fs::write(sibling(&path, "-journal"), bytes).unwrap();
        refused_untouched(&path);
    }
}
