use super::{fs, plain};

thread_local! {
    pub(super) static FULL_STATS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

#[test]
fn ordinary_ancestors_need_no_full_stat_and_are_rechecked_after_replacement() {
    use std::{os::windows::process::CommandExt, process::Command};

    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let physical = root.join("physical");
    let leaf = physical.join("journal").join("events.head.json");
    fs::create_dir_all(leaf.parent().unwrap()).unwrap();
    fs::write(&leaf, b"{}").unwrap();
    FULL_STATS.with(|n| n.set(0));
    plain(&leaf).unwrap();
    let full = FULL_STATS.with(|n| n.get());

    fs::rename(&physical, root.join("elsewhere")).unwrap();
    let junction = Command::new("cmd.exe")
        .creation_flags(0x08000000)
        .current_dir(root)
        .args(["/D", "/C", "mklink", "/J", "physical", "elsewhere"])
        .output()
        .unwrap();
    assert!(junction.status.success() && leaf.exists(), "{junction:?}");
    let expected =
        super::require_plain_metadata(&physical, &fs::symlink_metadata(&physical).unwrap())
            .unwrap_err();
    assert!(matches!(
        expected.as_str(),
        "journal_link_refused" | "journal_reparse_refused"
    ));
    for path in [&leaf, &physical.join("new.json"), &physical] {
        assert_eq!(plain(path).unwrap_err(), expected);
    }
    assert!(
        full + 2 <= leaf.ancestors().count(),
        "full metadata calls: {full}"
    );
}

#[test]
fn missing_leaf_and_hard_link_still_use_the_full_path_check() {
    let temp = tempfile::tempdir().unwrap();
    let leaf = temp.path().join("events.audit.key");
    plain(&leaf).unwrap();
    fs::write(&leaf, b"synthetic").unwrap();
    plain(&leaf).unwrap();
    fs::hard_link(&leaf, temp.path().join("alias")).unwrap();
    assert_eq!(plain(&leaf).unwrap_err(), "journal_hard_link_refused");
}

/// The compaction's version witness, or a scanner: open for reading, no writer admitted.
fn refuse_writers(path: &std::path::Path) -> fs::File {
    use std::os::windows::fs::OpenOptionsExt;
    let reader = fs::OpenOptions::new().read(true).share_mode(1).open(path).unwrap();
    assert_eq!(fs::OpenOptions::new().append(true).open(path).unwrap_err().raw_os_error(), Some(32));
    reader
}
/// Holds the file for `ms`, or until the commit has answered and the returned sender is dropped.
fn release_after(reader: fs::File, ms: u64) -> (std::sync::mpsc::Sender<()>, std::thread::JoinHandle<()>) {
    let (answered, commit) = std::sync::mpsc::channel();
    (answered, std::thread::spawn(move || {
        let _ = commit.recv_timeout(std::time::Duration::from_millis(ms));
        drop(reader);
    }))
}

#[test]
fn a_commit_waits_for_a_busy_file_and_one_that_stays_busy_moves_nothing() {
    use serde_json::json;
    const NOW: &str = "2026-12-27T12:00:00.000Z";
    let started = |run: &str| json!({"v":1,"runId":run,"seq":1,"ts":NOW,"kind":"run.started","payloadV":1,"payload":{"task":"busy"}});
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("journal");
    let files = [root.join("events.jsonl"), root.join("events.audit.jsonl")];
    let mut journal = crate::Journal::open(&root, NOW, "owner").unwrap();
    journal.append(&started("run_first"), NOW).unwrap();

    for (n, file) in files.iter().enumerate() {
        let (answered, release) = release_after(refuse_writers(file), 100);
        journal.append(&started(&format!("run_waited_{n}")), NOW).unwrap();
        drop(answered);
        release.join().unwrap();
    }

    for file in &files {
        let before = files.each_ref().map(|file| fs::read(file).unwrap());
        let reader = refuse_writers(file);
        let asked = std::time::Instant::now();
        assert!(journal.append(&started("run_held"), NOW).is_err());
        assert!(asked.elapsed() >= super::SHARING_BUDGET);
        assert!(!journal.last_append_refused_before_write(), "the writer closes, as after any failed write");
        assert!(!root.join("events.transaction.json").exists());
        assert_eq!(files.each_ref().map(|file| fs::read(file).unwrap()), before);
        drop(reader);
    }

    // One deadline for both: the audit file is released after it, though within a wait of its own.
    let (answered, events) = release_after(refuse_writers(&files[0]), 1_500);
    let (answered_too, audit) = release_after(refuse_writers(&files[1]), 3_000);
    assert!(journal.append(&started("run_held"), NOW).is_err());
    drop((answered, answered_too));
    events.join().unwrap();
    audit.join().unwrap();

    drop(journal);
    let runs = crate::Journal::open(&root, NOW, "owner").unwrap().verified_events().unwrap()
        .iter().map(|event| event["runId"].clone()).collect::<Vec<_>>();
    assert_eq!(json!(runs), json!(["run_first", "run_waited_0", "run_waited_1"]));
}
