//! n10 H2.5 with #182 (integrator's decision A, 15 Nov ~18:16Z): a pass's
//! backup and a restore's temp are copies of the journal before masking, so
//! they hold the secrets the pass masks; they go on their own once nothing
//! can need them (the open after a clean journal, the next pass, or the pass's
//! own verified swap), and no unmasked copy is left on disk. What a stopped
//! pass left of the new journal and archive holds only masked data: that stays
//! for the owner's Delete on Settings > Disk space, and a new pass works
//! correctly beside it.
#[path = "support/journal_compaction.rs"]
mod support;
use codevalanche_agent_runtime::journal_compaction::{reclaim, reclaimable_bytes, retire_committed_backups};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use support::*;

fn backups(root: &Path) -> Vec<String> {
    let mut names: Vec<String> = std::fs::read_dir(root.join("backups"))
        .map(|dir| dir.flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect())
        .unwrap_or_default();
    names.sort();
    names
}

/// A pass killed right after its swap: its committed backup stays behind.
fn killed_after_swap(case: &serde_json::Value, root: &Path) {
    let store = open(root);
    let mut killed = options(case);
    killed.fault = Some(Arc::new(|step: &str| step == "swapped"));
    store.compact_journal(killed).unwrap_err();
    drop(store);
    assert_eq!(backups(root).len(), 1, "the killed pass left its committed backup");
}

/// What earlier stopped passes left, with names a new pass never takes.
fn plant(root: &Path) -> (PathBuf, [PathBuf; 2]) {
    std::fs::create_dir_all(root.join("archive")).unwrap();
    let restoring = root.join("events.jsonl.restoring-20261001T000000Z-0ld0ld01");
    let masked = [
        root.join("events.jsonl.compacting-20261001T000000Z-0ld0ld00"),
        root.join("archive").join("journal-archive-20261001T000000Z-0ld0ld02.jsonl.gz.tmp"),
    ];
    for path in masked.iter().chain([&restoring]) {
        std::fs::write(path, b"{\"not\":\"this pass's\"}\n").unwrap();
    }
    (restoring, masked)
}

#[test]
fn n10_h2_07e_no_unmasked_copy_stays_after_the_open_or_a_verified_pass() {
    let case = case("first-pass");
    // The app's open (#182, `retire_committed_backups` at start).
    let laid = lay(case);
    killed_after_swap(case, &laid.root);
    retire_committed_backups(&laid.root);
    assert!(backups(&laid.root).is_empty(), "the open removed the committed backup");

    // The next pass, beside a restore temp and the masked temps.
    let laid = lay(case);
    let root = &laid.root;
    killed_after_swap(case, root);
    let (restoring, masked) = plant(root);
    let store = open(root);
    let result = store.compact_journal(options(case)).unwrap();
    assert!(matches!(result.outcome, "committed" | "skipped"), "{result:?}");
    assert!(backups(root).is_empty(), "no backup, so no unmasked copy, is left");
    assert!(!restoring.exists(), "a restore temp is a copy of a backup: it goes too");
    assert!(masked.iter().all(|m| m.exists()), "the masked temps stay for the owner");
    drop(store);
}

#[test]
fn n10_h2_07f_a_pass_removes_its_own_working_backup() {
    let case = case("first-pass");
    let laid = lay(case);
    let store = open(&laid.root);
    let result = store.compact_journal(options(case)).unwrap();
    assert_eq!(result.outcome, "committed");
    assert!(result.backup_removed, "the pass's own working copy goes once its swap walked clean");
    assert!(backups(&laid.root).is_empty());
}

#[test]
fn n10_h2_07g_a_pass_works_beside_masked_temps_and_leaves_them_for_the_owner() {
    let case = case("first-pass");
    let baseline = {
        let laid = lay(case);
        let store = open(&laid.root);
        assert_eq!(store.compact_journal(options(case)).unwrap().outcome, "committed");
        read(&laid.root, "events.jsonl")
    };
    let laid = lay(case);
    let root = &laid.root;
    let (_, masked) = plant(root);
    let store = open(root);
    let result = store.compact_journal(options(case)).unwrap();
    assert_eq!(result.outcome, "committed", "{result:?}");
    assert_eq!(read(root, "events.jsonl"), baseline, "the same journal as a pass with nothing beside it");
    for temp in &masked {
        assert_eq!(std::fs::read(temp).unwrap(), b"{\"not\":\"this pass's\"}\n", "{} stays as it was", temp.display());
    }
    assert!(reclaimable_bytes(root) > 0, "Disk space lists them");
    reclaim(root);
    assert!(masked.iter().all(|t| !t.exists()), "the owner's Delete frees them");
    assert_eq!(read(root, "events.jsonl"), baseline, "and nothing else");
}
