//! n10 H2.5 ("Nimic nu se șterge automat"): a pass the app's exit or a kill
//! stopped before its swap leaves a temporary journal as large as the
//! journal itself (478 MB on the owner's real copy). Opening the app does not
//! remove it: Settings > Disk space shows it, and it goes only on the owner's
//! own Delete. This guards against an automatic cleanup at open.
use codevalanche_agent_runtime::journal_compaction::{reclaim, reclaimable_bytes, retire_committed_backups};
use std::fs;
use std::path::Path;

fn leftovers(root: &Path) {
    fs::write(root.join("events.jsonl"), b"{}\n").unwrap();
    fs::write(root.join("events.jsonl.compacting-20261115T091000Z-a1b2c3"), vec![b'x'; 4096]).unwrap();
    fs::write(root.join("events.jsonl.restoring-20261115T091000Z-d4e5f6"), vec![b'x'; 4096]).unwrap();
    fs::create_dir_all(root.join("archive")).unwrap();
    fs::write(root.join("archive").join("runs-1.jsonl.gz.tmp"), b"partial").unwrap();
    fs::write(root.join("archive").join("runs-0.jsonl.gz"), b"kept").unwrap();
}

fn names(root: &Path) -> Vec<String> {
    let mut all = Vec::new();
    for dir in [root.to_owned(), root.join("archive")] {
        for entry in fs::read_dir(dir).unwrap().flatten() {
            if entry.path().is_file() && !entry.file_name().to_string_lossy().ends_with(".lock") {
                all.push(entry.file_name().to_string_lossy().into_owned());
            }
        }
    }
    all.sort();
    all
}

#[test]
fn n10_h2_07d_open_leaves_a_stopped_pass_temp_for_the_owner_to_delete() {
    let dir = tempfile::tempdir().unwrap();
    leftovers(dir.path());
    let before = names(dir.path());
    retire_committed_backups(dir.path());
    assert_eq!(names(dir.path()), before, "opening the app deletes nothing the owner has not chosen");
    assert!(reclaimable_bytes(dir.path()) >= 8192, "Disk space shows the temps as something to free");
    reclaim(dir.path());
    assert_eq!(names(dir.path()), ["events.jsonl", "runs-0.jsonl.gz"], "the owner's Delete frees only the temps");
}
