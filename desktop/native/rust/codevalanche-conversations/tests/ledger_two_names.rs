//! A ledger that an older version was publishing when it stopped has two names. It opens again by
//! itself; a second name that the publication did not make stays refused.
use codevalanche_conversations::canonical_turns::{
    identity_hash, paths, publish_legacy, read_at, record_digest, Domains, Identity, Json, Limits, MigrationOutcome,
};
use std::path::{Path, PathBuf};

fn published(root: &Path) -> (Identity, PathBuf) {
    let identity =
        Identity { tenant_id: "tenant".into(), workspace_id: "w".into(), conversation_id: "id".into() };
    let hash = identity_hash(&identity, Domains::Legacy).unwrap();
    let mut record = serde_json::json!({
        "v": 1, "rev": 1, "type": "initialized", "at": "2026-10-01T10:00:00.000Z",
        "identity": {"tenantId": "tenant", "workspaceId": "w", "conversationId": "id"},
        "identityHash": hash, "prevDigest": null, "branchAnchor": null,
    });
    let unsigned = serde_json::from_str::<Json>(&record.to_string()).unwrap();
    record["digest"] = record_digest(&unsigned, Domains::Legacy).into();
    let legacy = paths(root, &identity, Domains::Legacy).unwrap();
    std::fs::create_dir_all(&legacy.ledger_dir).unwrap();
    std::fs::write(&legacy.ledger_file, format!("{record}\n")).unwrap();
    assert_eq!(publish_legacy(root, &identity, Limits::default()).unwrap(), MigrationOutcome::Published);
    let ledger = paths(root, &identity, Domains::Canonical).unwrap().ledger_file;
    (identity, ledger)
}

#[test]
fn a_ledger_left_with_its_staged_name_opens_again() {
    for staged in ["turns.jsonl.4242.migration.tmp", "turns.jsonl.4242-7.migration.tmp"] {
        let folder = tempfile::tempdir().unwrap();
        let root = folder.path().canonicalize().unwrap();
        let (identity, ledger) = published(&root);
        let before = std::fs::read(&ledger).unwrap();
        // Litter of another crash, not the same file: it is not this ledger's second name.
        let other = ledger.with_file_name("turns.jsonl.11.migration.tmp");
        std::fs::write(&other, b"other").unwrap();
        let staged = ledger.with_file_name(staged);
        std::fs::hard_link(&ledger, &staged).unwrap();

        assert!(read_at(&root, &identity, Limits::default()).unwrap().snapshot.is_some());
        assert!(!staged.exists());
        assert_eq!(std::fs::read(&ledger).unwrap(), before);
        assert_eq!(std::fs::read(&other).unwrap(), b"other");
    }
}

#[test]
fn readers_that_find_it_at_once_are_all_answered() {
    let folder = tempfile::tempdir().unwrap();
    let root = folder.path().canonicalize().unwrap();
    let (identity, ledger) = published(&root);
    let staged = ledger.with_file_name("turns.jsonl.4242.migration.tmp");
    for _ in 0..100 {
        std::fs::hard_link(&ledger, &staged).unwrap();
        let together = std::sync::Barrier::new(8);
        std::thread::scope(|scope| {
            let readers: Vec<_> = (0..8)
                .map(|_| {
                    scope.spawn(|| {
                        together.wait();
                        read_at(&root, &identity, Limits::default()).map(|read| read.snapshot.is_some())
                    })
                })
                .collect();
            for reader in readers {
                assert!(matches!(reader.join().unwrap(), Ok(true)));
            }
        });
        assert!(!staged.exists());
    }
}

#[test]
fn any_other_second_name_stays_refused() {
    let folder = tempfile::tempdir().unwrap();
    let root = folder.path().canonicalize().unwrap();
    let (identity, ledger) = published(&root);
    let beside = ledger.with_file_name("turns.jsonl.copy");
    std::fs::hard_link(&ledger, &beside).unwrap();
    assert!(read_at(&root, &identity, Limits::default()).is_err());
    assert!(beside.exists());
    // Even when the staged name is there too: three names are not a publication cut in half.
    let staged = ledger.with_file_name("turns.jsonl.4242.migration.tmp");
    std::fs::hard_link(&ledger, &staged).unwrap();
    assert!(read_at(&root, &identity, Limits::default()).is_err());
    assert!(beside.exists() && staged.exists());
}
