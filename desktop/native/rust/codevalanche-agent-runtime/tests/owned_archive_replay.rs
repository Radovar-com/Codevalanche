//! Run the scheduled pass without the unit-test-only per-transfer JSON log.
//! The live two-hour desktop measurement remains the acceptance test.
use codevalanche_agent_runtime::{
    journal_compaction::{schedule, CompactionOptions},
    JournalConfig, RuntimeStore,
};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{fs, path::PathBuf, sync::mpsc, time::Duration};

#[test]
#[ignore = "requires an isolated, unmodified copy from the resources benchmark"]
fn completed_archival_reopens_as_verified_run_blocks() {
    let label = std::env::var("CV_RESOURCES_HISTORY").unwrap();
    let repeat = label.strip_prefix("archiveRepeat").is_some_and(|stamp| {
        stamp.len() == 14 && stamp.bytes().all(|b| b.is_ascii_digit())
    });
    assert!(
        repeat || matches!(label.as_str(), "archivePlain" | "archiveMirror" | "archiveStage" | "archiveCheck")
    );
    let dir = PathBuf::from(r"E:\work\fixtures\astra-resurse-15d");
    let root = dir
        .join(label)
        .join("roaming/creator-desktop-test/live/agent-events-v2");
    codevalanche_projects::fs::assert_physical_directory(&root).unwrap();
    let digest = |file: &str| {
        let mut hash = Sha256::new();
        std::io::copy(&mut fs::File::open(root.join(file)).unwrap(), &mut hash).unwrap();
        hash.finalize()
    };
    assert_eq!(
        digest("events.head.json"),
        Sha256::digest(fs::read(dir.join("backup-anchor.json")).unwrap())
    );
    assert!(root.join("events.archive-expiry.work").is_file());
    assert!(root.join("compaction.lock").is_file());
    assert!(!root.join("durable.writer.lock").exists());
    let old = digest("events.state-snapshot.json");
    let audit = digest("events.audit.jsonl");
    let open = || {
        let config = JournalConfig {
            root_dir: root.clone(),
            owner_id: "resources-test".into(),
            external_key: None,
            created_at: "2026-12-15T00:00:00.000Z".into(),
        };
        let store = RuntimeStore::open_for_desktop(config).unwrap();
        let cost = store.opening_cost();
        assert_eq!(cost["path"], "snapshot");
        eprintln!("opening_ms={}", cost["totalMs"]);
        let (tx, rx) = mpsc::channel();
        store.on_background_verification_settled(move |ok| {
            let _ = tx.send(ok);
        });
        store.start_background_verification().unwrap();
        assert!(rx.recv_timeout(Duration::from_secs(240)).unwrap());
        store
    };
    let store = open();
    let path = root.join("events.state-snapshot.json");
    let backup = root.join("events.state-snapshot.before-v3.json");
    let blocks = || {
        let cache: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        cache["payload"]["schema"] == "codevalanche-runtime-state@3"
    };
    let start = std::time::Instant::now();
    while !backup.exists() || !blocks() {
        assert!(start.elapsed() < Duration::from_secs(30));
        std::thread::sleep(Duration::from_millis(100));
    }
    let before = store.run_summary_scopes().unwrap();
    for reason in ["archive_generation_recovered", "archived"] {
        let options = CompactionOptions {
            threshold_bytes: schedule::SCHEDULE.threshold_bytes,
            pressure_bytes: schedule::SCHEDULE.pressure_bytes,
            ..Default::default()
        };
        eprintln!("begin_{reason} pid={}", std::process::id());
        let outcome = std::cell::RefCell::new(Value::Null);
        let finished = std::sync::atomic::AtomicBool::new(false);
        std::thread::scope(|scope| {
            let observer = scope.spawn(|| {
                let mut worst = Duration::ZERO;
                while !finished.load(std::sync::atomic::Ordering::Acquire) {
                    let start = std::time::Instant::now();
                    assert!(store.run_summary_scopes().unwrap() == before);
                    worst = worst.max(start.elapsed());
                    std::thread::sleep(Duration::from_millis(250));
                }
                worst
            });
            let done = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                schedule::run_attempt(
                    &store,
                    &schedule::SCHEDULE,
                    options,
                    false,
                    1,
                    false,
                    &|_, _, line| {
                        outcome.replace(line);
                    },
                )
            }));
            finished.store(true, std::sync::atomic::Ordering::Release);
            eprintln!(
                "longest_summary_ms={}",
                observer.join().unwrap().as_millis()
            );
            done.unwrap();
        });
        let line = outcome.into_inner();
        eprintln!(
            "end_{reason} reason={} duration_ms={} archived={} masked={}",
            line["reason"], line["durationMs"], line["archivedEvents"], line["maskedEvents"]
        );
        assert_eq!(line["reason"], reason);
        assert_eq!(line["outcome"], "committed");
        assert_eq!(line["maskedEvents"], 0);
        assert!(blocks());
        assert_eq!(digest("events.state-snapshot.before-v3.json"), old);
    }
    assert_eq!(digest("events.audit.jsonl"), audit);
    assert!(!root.join("events.archive-expiry.work").exists());
    assert!(root
        .join("events.jsonl.compacting-20261205T142118Z-c304215d")
        .is_file());
    assert!(store.run_summary_scopes().unwrap() == before);
    eprintln!("settled");
    std::thread::sleep(Duration::from_secs(10));
    drop(store);
    assert!(open().run_summary_scopes().unwrap() == before);
}
