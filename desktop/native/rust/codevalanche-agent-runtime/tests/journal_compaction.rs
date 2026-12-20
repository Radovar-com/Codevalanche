//! Native journal compaction pacing, disk-space refusals and scheduled attempts.
#[path = "support/journal_compaction.rs"]
mod support;
use support::*;

#[test]
fn below_threshold_and_paced_checks_skip_without_touching_the_journal() {
    let case = case("first-pass");
    let laid = lay(case);
    let store = open(&laid.root);
    let mut paced = options(case);
    paced.force = false;
    let result = store.compact_journal(paced.clone()).unwrap();
    assert_eq!((result.outcome, result.reason.as_str()), ("skipped", "below_threshold"));
    paced.threshold_bytes = 1;
    std::fs::write(
        laid.root.join("events.compaction-state.json"),
        format!(
            "{{\"format\":\"codevalanche.journal-compaction-state.v1\",\"checkedAtMs\":{},\"eventsBytes\":1,\"outcome\":\"skipped\",\"reason\":\"nothing_to_archive\"}}\n",
            case["nowMs"].as_i64().unwrap() - 1000
        ),
    )
    .unwrap();
    let result = store.compact_journal(paced.clone()).unwrap();
    assert_eq!((result.outcome, result.reason.as_str()), ("skipped", "recently_checked"));
    // Too little to gain without force: checked, recorded, nothing written.
    std::fs::remove_file(laid.root.join("events.compaction-state.json")).unwrap();
    let result = store.compact_journal(paced).unwrap();
    assert_eq!((result.outcome, result.reason.as_str()), ("skipped", "insufficient_savings"));
    assert_eq!(read(&laid.root, "events.jsonl"), case["input"]["events.jsonl"]["text"].as_str().unwrap());
    assert!(!laid.root.join("backups").exists());
}

#[test]
fn insufficient_space_is_refused_before_a_byte_is_written() {
    let case = case("first-pass");
    let laid = lay(case);
    let store = open(&laid.root);
    let mut options = options(case);
    options.free_bytes = Some(std::sync::Arc::new(|_| Some(1024)));
    let result = store.compact_journal(options).unwrap();
    assert_eq!((result.outcome, result.reason.as_str()), ("refused", "insufficient_space"));
    assert_eq!(read(&laid.root, "events.jsonl"), case["input"]["events.jsonl"]["text"].as_str().unwrap());
    assert!(!laid.root.join("backups").exists() && !laid.root.join("archive").exists());
}

mod schedule {
    use super::support::*;
    use codevalanche_agent_runtime::journal_compaction::schedule::{run_attempt, Attempt, SCHEDULE};
    use serde_json::Value;
    use std::sync::Mutex;

    fn logged() -> (Mutex<Vec<(bool, String, Value)>>, impl Fn(&Mutex<Vec<(bool, String, Value)>>) -> Vec<(bool, String, Value)>) {
        (Mutex::new(Vec::new()), |m: &Mutex<Vec<(bool, String, Value)>>| m.lock().unwrap().clone())
    }

    #[test]
    fn node_schedule_constants() {
        assert_eq!(SCHEDULE.first_delay.as_secs(), 5 * 60);
        assert_eq!(SCHEDULE.retry_delay.as_secs(), 10 * 60);
        assert_eq!(SCHEDULE.recheck_delay.as_secs(), 60 * 60);
        assert_eq!((SCHEDULE.max_attempts, SCHEDULE.threshold_bytes), (12, 200 * 1024 * 1024));
    }

    #[test]
    fn an_attempt_waits_out_the_boot_window_retries_an_interrupted_pass_and_logs_once() {
        let case = case("first-pass");
        let laid = lay(case);
        let store = open(&laid.root);
        let (lines, take) = logged();
        let log = |warn: bool, message: &str, line: Value| lines.lock().unwrap().push((warn, message.to_owned(), line));
        // Under the threshold: nothing, not even a line.
        assert_eq!(run_attempt(&store, &SCHEDULE, options(case), false, 1, false, &log), Attempt::Done);
        assert!(take(&lines).is_empty());
        let small = codevalanche_agent_runtime::journal_compaction::schedule::Schedule { threshold_bytes: 1, ..SCHEDULE };
        assert_eq!(run_attempt(&store, &small, options(case), false, 1, true, &log), Attempt::Retry);
        assert_eq!(run_attempt(&store, &small, options(case), true, 12, true, &log), Attempt::Done);
        let deferred = take(&lines);
        assert_eq!(deferred[0].1, "Journal archive compaction waits: the app is still starting. It asks again in 10 minutes.");
        assert_eq!(deferred[1].1, "Journal archive compaction deferred to the next scheduled check: the app is still starting.");
        assert_eq!(deferred[0].2["reason"], "startup_window");
        // A lease on an old run that is all that stands in the way: aborted, retried.
        std::fs::create_dir_all(laid.root.join("leases")).unwrap();
        std::fs::write(laid.root.join("leases/run_old.lease.json"), "{\"expiresAt\":\"2099-01-01T00:00:00.000Z\"}").unwrap();
        std::fs::write(laid.root.join("leases/run_old_ids.lease.json"), "{\"expiresAt\":\"2099-01-01T00:00:00.000Z\"}").unwrap();
        assert_eq!(run_attempt(&store, &small, options(case), false, 2, false, &log), Attempt::Retry);
        assert_eq!(run_attempt(&store, &small, options(case), true, 12, false, &log), Attempt::Done);
        let aborted = take(&lines);
        assert_eq!(aborted[2].1, "Journal archive compaction aborted: run_held. Nothing was changed.");
        std::fs::remove_dir_all(laid.root.join("leases")).unwrap();
        assert_eq!(run_attempt(&store, &small, options(case), false, 3, false, &log), Attempt::Done);
        let done = take(&lines);
        let (warn, message, line) = done.last().unwrap();
        assert!(!warn);
        assert_eq!(message, "Journal archive compaction done: old raw output moved to the archive; the backup taken first was removed once the new journal verified (#182).");
        assert_eq!(line["outcome"], "committed");
        assert!(line["archivedEvents"].as_u64().unwrap() > 0);
    }
}

#[test]
fn n10_r10_13_a_space_refusal_is_retried_once_space_is_freed() {
    let case = case("first-pass");
    let laid = lay(case);
    let store = open(&laid.root);
    let mut paced = options(case);
    paced.force = false;
    paced.threshold_bytes = 1;
    // The last pass, a minute ago, was refused for lack of disk space; space has since been freed.
    std::fs::write(
        laid.root.join("events.compaction-state.json"),
        format!(
            "{{\"format\":\"codevalanche.journal-compaction-state.v1\",\"checkedAtMs\":{},\"eventsBytes\":1,\"outcome\":\"refused\",\"reason\":\"insufficient_space\"}}\n",
            case["nowMs"].as_i64().unwrap() - 60_000
        ),
    )
    .unwrap();
    let result = store.compact_journal(paced).unwrap();
    assert_ne!(result.reason.as_str(), "recently_checked", "a space refusal must not pause the next pass for 24 h");
    assert_eq!((result.outcome, result.reason.as_str()), ("skipped", "insufficient_savings"));
}
