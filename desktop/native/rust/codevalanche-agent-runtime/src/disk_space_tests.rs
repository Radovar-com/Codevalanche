//! n10_h2_07 (backend): a profile with the three categories; measuring shows
//! sizes and deletes nothing; "Delete" on a row frees only what that row
//! names, and never the live journal or its archive.
use super::*;
use serde_json::Value;
use codevalanche_fs_journal::turn::TurnStore;

fn write(path: &Path, bytes: &[u8]) {
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, bytes).unwrap();
}

struct Profile {
    _dir: tempfile::TempDir,
    profile: PathBuf,
    journal: PathBuf,
    work: PathBuf,
}

fn profile() -> Profile {
    let dir = tempfile::tempdir().unwrap();
    let profile = dir.path().join("profile");
    let work = dir.path().join("work");
    std::fs::create_dir_all(&work).unwrap();
    // Undo: three finished turns in one work folder.
    let turns = TurnStore::open(&work, &profile).unwrap();
    for (i, id) in ["t1", "t2", "t3"].iter().enumerate() {
        std::fs::write(work.join("big.bin"), vec![i as u8; 128 * 1024]).unwrap();
        turns.begin(id, 10 + i as i64).unwrap();
        std::fs::write(work.join("big.bin"), vec![i as u8 + 50; 128 * 1024]).unwrap();
        turns.finish(id, 20 + i as i64).unwrap();
    }
    // A journal: live files, an archive, a committed backup, a temp journal.
    let journal = profile.join("agent-events").join("journal");
    write(&journal.join("events.jsonl"), &[b'x'; 4000]);
    write(&journal.join("events.audit.jsonl"), &[b'a'; 1000]);
    write(&journal.join("events.archive-ledger.json"), b"{}");
    write(&journal.join("archive/p1.jsonl.gz"), &[b'z'; 3000]);
    write(&journal.join("backups/20261101T000000-p0/events.jsonl"), &[b'b'; 2000]);
    write(
        &journal.join("backups/20261101T000000-p0/backup.json"),
        br#"{"format":"codevalanche.journal-compaction-backup.v1","state":"committed"}"#,
    );
    // A backup a pass kept on purpose stays.
    write(&journal.join("backups/20261102T000000-p9/events.jsonl"), &[b'k'; 500]);
    write(
        &journal.join("backups/20261102T000000-p9/backup.json"),
        br#"{"format":"codevalanche.journal-compaction-backup.v1","state":"committed","retained":"post_swap_walk_unclean:x"}"#,
    );
    write(&journal.join("events.jsonl.compacting-abc123"), &[b't'; 700]);
    Profile { _dir: dir, profile, journal, work }
}

fn row<'a>(value: &'a Value, id: &str) -> &'a Value {
    value["rows"].as_array().unwrap().iter().find(|r| r["id"] == id).unwrap()
}

#[test]
fn n10_h2_07_measuring_deletes_nothing_and_each_row_frees_only_its_own() {
    let p = profile();
    let settled = p.work.join(".creator-worktrees").join("done");
    let busy = p.work.join(".creator-worktrees").join("busy");
    write(&settled.join("f"), &[1; 900]);
    write(&busy.join("f"), &[1; 300]);
    let checkouts = [Checkout { path: settled.clone(), settled: true }, Checkout { path: busy.clone(), settled: false }];

    let measured = serde_json::to_value(measure(&p.profile, &checkouts)).unwrap();
    assert!(row(&measured, "undo")["bytes"].as_u64().unwrap() > 0);
    assert!(row(&measured, "undo")["reclaimableBytes"].as_u64().unwrap() >= 2 * 128 * 1024, "{measured}");
    let journals = row(&measured, "journals");
    assert_eq!(journals["reclaimableBytes"].as_u64().unwrap(), 2000 + 74 + 700, "{journals}");
    assert!(journals["bytes"].as_u64().unwrap() > 4000 + 1000 + 3000 + 2000 + 500 + 700);
    let worktrees = row(&measured, "worktrees");
    assert_eq!((worktrees["bytes"].as_u64(), worktrees["reclaimableBytes"].as_u64()), (Some(1200), Some(900)));
    assert_eq!((worktrees["count"].as_u64(), worktrees["reclaimableCount"].as_u64()), (Some(2), Some(1)));

    // Nothing went: measuring is read only.
    assert!(p.journal.join("backups/20261101T000000-p0/events.jsonl").is_file());
    assert!(p.journal.join("events.jsonl.compacting-abc123").is_file());
    assert_eq!(TurnStore::open(&p.work, &p.profile).unwrap().list().unwrap().len(), 3);

    // Journals: the committed backup and the temp journal go; the live
    // journal, its audit chain, ledger, archive and the kept backup stay.
    let freed = clear(&p.profile, "journals").unwrap();
    assert_eq!(freed, 2000 + 74 + 700);
    assert!(!p.journal.join("backups/20261101T000000-p0").exists());
    assert!(!p.journal.join("events.jsonl.compacting-abc123").exists());
    for kept in ["events.jsonl", "events.audit.jsonl", "events.archive-ledger.json", "archive/p1.jsonl.gz", "backups/20261102T000000-p9/events.jsonl"] {
        assert!(p.journal.join(kept).is_file(), "{kept} stays");
    }
    assert_eq!(std::fs::read(p.journal.join("events.jsonl")).unwrap(), vec![b'x'; 4000]);
    // The undo row did not move.
    assert_eq!(TurnStore::open(&p.work, &p.profile).unwrap().list().unwrap().len(), 3);

    // Undo: the latest turn stays.
    assert!(clear(&p.profile, "undo").unwrap() >= 2 * 128 * 1024);
    let left: Vec<_> = TurnStore::open(&p.work, &p.profile).unwrap().list().unwrap().into_iter().map(|t| t.id).collect();
    assert_eq!(left, vec!["t3"]);
    // Nothing more to free; the working copies go through Missions only.
    let again = serde_json::to_value(measure(&p.profile, &[])).unwrap();
    assert_eq!(row(&again, "undo")["reclaimableBytes"], 0);
    assert_eq!(row(&again, "journals")["reclaimableBytes"], 0);
    assert!(clear(&p.profile, "worktrees").is_none());
    assert!(settled.is_dir() && busy.is_dir());
}
