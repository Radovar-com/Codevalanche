//! n10 H2.5: "Șterge" on the old Undo snapshots row retires, in every work
//! folder, the settled turns older than the latest one, and the files only
//! they used. An active turn is never touched; the latest turn still undoes.
use codevalanche_fs_journal::turn::{old_turns_reclaimable, retire_old_turns, TurnStatus, TurnStore};
use std::{
    fs,
    path::PathBuf,
    sync::atomic::{AtomicU64, Ordering},
};
static NEXT: AtomicU64 = AtomicU64::new(0);
fn base() -> PathBuf {
    let p = std::env::temp_dir().join(format!("n10-h2-retire-{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::SeqCst)));
    fs::create_dir_all(&p).unwrap();
    p
}

#[test]
fn n10_h2_07a_old_undo_snapshots_go_only_when_asked_and_the_latest_stays() {
    let p = base();
    let state = p.join("profile");
    let (one, two) = (p.join("one"), p.join("two"));
    fs::create_dir_all(&one).unwrap();
    fs::create_dir_all(&two).unwrap();
    // Folder one: three finished turns, each rewriting a large file.
    let s1 = TurnStore::open(&one, &state).unwrap();
    for (i, id) in ["t1", "t2", "t3"].iter().enumerate() {
        fs::write(one.join("big.bin"), vec![i as u8 + 1; 256 * 1024]).unwrap();
        s1.begin(id, 10 + i as i64 * 10).unwrap();
        fs::write(one.join("big.bin"), vec![i as u8 + 100; 256 * 1024]).unwrap();
        s1.finish(id, 15 + i as i64 * 10).unwrap();
    }
    // Folder two: one finished turn and one still running.
    let s2 = TurnStore::open(&two, &state).unwrap();
    fs::write(two.join("a"), b"before").unwrap();
    s2.begin("u1", 10).unwrap();
    fs::write(two.join("a"), b"after u1").unwrap();
    s2.finish("u1", 20).unwrap();
    s2.begin("u2", 30).unwrap();
    fs::write(two.join("a"), b"during u2").unwrap();

    // Nothing goes on its own: opening and listing keeps every turn.
    assert_eq!(s1.list().unwrap().len(), 3);
    assert_eq!(s2.list().unwrap().len(), 2);

    // What Settings shows before the owner chooses: read only.
    let shown = old_turns_reclaimable(&state, 1).unwrap();
    assert_eq!(s1.list().unwrap().len(), 3, "measuring retires nothing");
    let report = retire_old_turns(&state, 1).unwrap();
    assert!(shown >= report.freed_bytes && shown < report.freed_bytes + 64 * 1024, "shown {shown}, freed {}", report.freed_bytes);
    assert_eq!(old_turns_reclaimable(&state, 1).unwrap(), 0, "nothing left to free");
    assert_eq!(report.folders, 2);
    assert!(report.freed_bytes >= 2 * 256 * 1024, "{report:?}");
    let mut removed = report.removed_turns.clone();
    removed.sort();
    assert_eq!(removed, vec!["t1".to_owned(), "t2".to_owned()]);

    let left: Vec<_> = s1.list().unwrap().into_iter().map(|t| t.id).collect();
    assert_eq!(left, vec!["t3"]);
    let left: Vec<_> = s2.list().unwrap().into_iter().map(|t| (t.id, t.status)).collect();
    assert_eq!(left, vec![("u1".to_owned(), TurnStatus::Complete), ("u2".to_owned(), TurnStatus::Active)]);

    // The latest turn of folder one still undoes, with its own file.
    s1.undo("t3", 100).unwrap();
    assert_eq!(fs::read(one.join("big.bin")).unwrap(), vec![3u8; 256 * 1024]);
    // The running turn finishes normally.
    s2.finish("u2", 40).unwrap();
    drop((s1, s2));
    fs::remove_dir_all(&p).unwrap();
}

#[test]
fn n10_h2_07b_a_profile_without_undo_snapshots_retires_nothing() {
    let p = base();
    assert_eq!(old_turns_reclaimable(&p.join("profile"), 1).unwrap(), 0);
    let report = retire_old_turns(&p.join("profile"), 1).unwrap();
    assert_eq!((report.folders, report.freed_bytes, report.removed_turns.len()), (0, 0, 0));
    fs::remove_dir_all(&p).unwrap();
}
