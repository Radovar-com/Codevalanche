use super::*;
use std::sync::{
    atomic::{AtomicUsize, Ordering},
    Arc,
};

const NOW: &str = "2026-11-05T12:00:00.000Z";

#[test]
fn signed_replay_reads_large_lines_in_bounded_blocks() {
    use codevalanche_fs_journal::io_scope::{Observer, Scope};
    struct Reads {
        calls: AtomicUsize,
        bytes: AtomicUsize,
    }
    impl Observer for Reads {
        fn transfer(
            &self, _: &str, path: &Path, _: u64, write: bool, requested: usize,
            operation: &mut dyn FnMut(usize) -> std::io::Result<usize>,
        ) -> std::io::Result<usize> {
            let transferred = operation(requested)?;
            if !write && path.ends_with("events.jsonl") && transferred > 0 {
                self.calls.fetch_add(1, Ordering::Relaxed);
                self.bytes.fetch_add(transferred, Ordering::Relaxed);
            }
            Ok(transferred)
        }
        fn replaced(&self, _: &Path) {}
        fn operation(&self, _: &str, _: &'static str) {}
    }
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("journal");
    let mut journal = Journal::open(&root, NOW, "fixture").unwrap();
    let mut expected = Vec::new();
    for (run, text) in [("run_big", "ț".repeat(256 * 1024)), ("run_small", "x".to_owned())] {
        let event = json!({"v":1,"runId":run,"seq":1,"ts":NOW,"kind":"run.started","payloadV":1,"payload":{"text":text}});
        expected.push(journal.append_with_event(&event, NOW).unwrap().1);
    }
    let reads = Arc::new(Reads { calls: AtomicUsize::new(0), bytes: AtomicUsize::new(0) });
    let mut actual = Vec::new();
    Scope::run(Some(Scope::new(reads.clone(), "replay")), || {
        journal.verify_collect(Some(&mut actual)).unwrap();
    });
    let bytes = fs::metadata(root.join("events.jsonl")).unwrap().len() as usize;
    let calls = reads.calls.load(Ordering::Relaxed);
    eprintln!("verified event bytes={bytes} reads={calls}");
    assert_eq!(expected, actual);
    assert_eq!(reads.bytes.load(Ordering::Relaxed), bytes);
    assert!(calls <= bytes.div_ceil(64 * 1024), "{calls} reads for {bytes} bytes");
}

struct CountingReader(Arc<AtomicUsize>);
impl LegacyJournalReader for CountingReader {
    fn decode_event(&mut self, raw: &str) -> Result<Value> {
        self.0.fetch_add(1, Ordering::SeqCst);
        serde_json::from_str(raw).map_err(err)
    }
    fn begin(&mut self, _: &Path, _: &RecordVerifier) -> Result<()> {
        Ok(())
    }
    fn rewritten(&mut self, _: u64, _: &str, _: &str) -> Result<bool> {
        Ok(false)
    }
    fn finish(&mut self, _: u64) -> Result<()> {
        Ok(())
    }
}

#[test]
fn v1126_opening_replay_walks_the_authenticated_chain_once() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("journal");
    let event = json!({"v":1,"runId":"run_boot","seq":1,"ts":NOW,"kind":"run.started","payloadV":1,"payload":{}});
    let mut journal = Journal::open(&root, NOW, "fixture").unwrap();
    let (_, committed) = journal.append_with_event(&event, NOW).unwrap();
    drop(journal);
    let decoded = Arc::new(AtomicUsize::new(0));
    let (writer, events) = WriterClient::open_with_legacy_replay(
        &root,
        NOW,
        "fixture",
        None,
        Box::new(CountingReader(decoded.clone())),
    )
    .unwrap();
    assert_eq!(events, vec![committed]);
    assert_eq!(
        writer.last_committed_head().unwrap().document()["eventCount"],
        1
    );
    assert_eq!(
        decoded.load(Ordering::SeqCst),
        1,
        "opening replay must not verify/decode the same committed chain twice"
    );
    writer.close().unwrap();
}

#[test]
fn v1126_opening_replay_rejects_same_length_event_tampering() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("journal");
    let event = json!({"v":1,"runId":"run_boot","seq":1,"ts":NOW,"kind":"run.started","payloadV":1,"payload":{"text":"alpha"}});
    let mut journal = Journal::open(&root, NOW, "fixture").unwrap();
    journal.append(&event, NOW).unwrap();
    drop(journal);
    let path = root.join("events.jsonl");
    let bytes = fs::read_to_string(&path).unwrap();
    assert!(bytes.contains("alpha"));
    fs::write(path, bytes.replace("alpha", "bravo")).unwrap();
    assert!(WriterClient::open_with_replay(&root, NOW, "fixture", None).is_err());
}

#[test]
fn a_mebibyte_codex_answer_can_finish_without_expanding_the_ordinary_event_budget() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("journal");
    let (writer, _) = WriterClient::open_with_replay(&root, NOW, "fixture", None).unwrap();
    let event = |seq: u64, kind: &str, payload: Value| {
        json!({"v":1,"runId":"run_large_answer","seq":seq,"ts":NOW,"kind":kind,"payloadV":1,"payload":payload})
    };
    let append = |event| match writer.append(event, NOW.into()) {
        Admission::Admitted(ticket) => ticket.wait_event().unwrap(),
        Admission::Refused(reason) => panic!("writer refused: {reason}"),
        Admission::Backpressure => panic!("an idle writer cannot have pending events"),
    };
    append(event(1, "run.started", json!({})));
    let answer = "x".repeat(1024 * 1024);
    let wire = json!({
        "schema":"codevalanche.harness_semantic_event.v1","harnessId":"codex",
        "eventType":"item/completed",
        "raw":{"type":"item/completed","item":{"type":"agentMessage","text":answer}},
    }).to_string();
    let complete = append(event(2, "evidence.added",
        json!({"kind":"stream_json","content":wire,"capabilityId":"external_agent.run"})));
    assert_eq!(complete["payload"]["content"], wire);
    let resolved = append(event(3, "tool.resolved",
        json!({"capabilityId":"external_agent.run","output":{"assistantMessage":answer}})));
    assert_eq!(resolved["payload"]["output"]["assistantMessage"], answer);
    assert_eq!(append(event(4, "run.finished", json!({})))["kind"], "run.finished");
    assert!(matches!(
        writer.append(event(5, "evidence.added", json!({"kind":"diagnostic","content":answer})), NOW.into()),
        Admission::Refused("event_too_large")
    ));
    writer.close().unwrap();
}

#[test]
fn n10_t5_twenty_mebibyte_answers_do_not_race_the_previous_receipt() {
    for iteration in 0..20 {
        println!("mebibyte answer round {}", iteration + 1);
        a_mebibyte_codex_answer_can_finish_without_expanding_the_ordinary_event_budget();
    }
}

/// S40 0005 (found by RV2's takeover test): a write the writer refuses
/// before writing anything (another owner's lease, held or expired) leaves
/// the writer as it was. The takeover that follows, and every other run,
/// still append; before, the refusal became the writer's committed head and
/// every later append failed with it until the app restarted.
#[test]
fn n10_s40_05_a_refused_lease_write_never_blocks_the_next_append() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("journal");
    let (writer, _) = WriterClient::open_with_replay(&root, NOW, "fixture", None).unwrap();
    let event = |run: &str, seq: u64, kind: &str, payload: Value| {
        json!({"v":1,"runId":run,"seq":seq,"ts":NOW,"kind":kind,"payloadV":1,"payload":payload})
    };
    let append = |event| match writer.append(event, NOW.into()) {
        Admission::Admitted(ticket) => ticket.wait_event(),
        Admission::Refused(reason) => Err(reason.to_owned()),
        Admission::Backpressure => Err("backpressure".into()),
    };
    append(event("run_a", 1, "run.started", json!({}))).unwrap();
    append(event("run_b", 1, "run.started", json!({}))).unwrap();
    // run_a's lease now belongs to a process long gone, expired.
    let lease = lease_file(&root, "run_a");
    let gone = json!({"v":1,"ownerId":"gone","acquiredAt":"2026-10-01T00:00:00.000Z","heartbeatAt":"2026-10-01T00:00:00.000Z","expiresAt":"2026-10-01T00:00:30.000Z"});
    fs::write(&lease, gone.to_string()).unwrap();
    assert_eq!(append(event("run_a", 2, "run.checkpointed", json!({}))).unwrap_err(), "run_lease_expired_requires_takeover");
    // Nothing was written: the committed head is the one before the refusal
    // (the store checks it before every append).
    writer.last_committed_head().expect("a refusal that wrote nothing became the writer's committed head");
    // Another run is not blocked by that refusal.
    append(event("run_b", 2, "run.checkpointed", json!({}))).expect("another run still appends after a refused lease write");
    // And the takeover itself goes through.
    let expiry = "2026-11-05T12:00:30.000Z";
    let grant = json!({"ownerId":"fixture","previousOwnerId":"gone","acquiredAt":NOW,"heartbeatAt":NOW,"expiresAt":expiry,
        "previousHeartbeatAt":gone["heartbeatAt"],"previousExpiresAt":gone["expiresAt"],"reason":"takeover"});
    append(event("run_a", 2, "lease.takeover", grant)).expect("the takeover goes through after the refusal");
    writer.close().unwrap();
}

#[test]
/// S40 0007 (RV2b): a write that failed after the files began to move (here
/// `events.head.json` replaced by a folder) is never classed as "nothing
/// written": it still poisons the committed head.
fn n10_s40_07_rv2b_a_failed_file_write_still_poisons_the_head() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("journal");
    let (writer, _) = WriterClient::open_with_replay(&root, NOW, "fixture", None).unwrap();
    let event = |run: &str, seq: u64, kind: &str| {
        json!({"v":1,"runId":run,"seq":seq,"ts":NOW,"kind":kind,"payloadV":1,"payload":{}})
    };
    let append = |event| match writer.append(event, NOW.into()) {
        Admission::Admitted(ticket) => ticket.wait_event(),
        Admission::Refused(reason) => Err(reason.to_owned()),
        Admission::Backpressure => Err("backpressure".into()),
    };
    append(event("run_a", 1, "run.started")).unwrap();
    // events.head.json can no longer be replaced: the write fails after the
    // transaction, lease and event lines were already written (partial write).
    let head = root.join("events.head.json");
    fs::remove_file(&head).unwrap();
    fs::create_dir(&head).unwrap();
    fs::write(head.join("x"), "x").unwrap();
    assert!(append(event("run_a", 2, "run.checkpointed")).is_err());
    assert!(writer.last_committed_head().is_err(), "a partial write was classed as nothing written");
    let _ = writer.close();
}

/// S40 0007: the event line is already in `events.jsonl` when the next
/// file write fails (a real partial write, past the chain check). The
/// head is poisoned; it is never kept as if nothing had been written.
#[test]
fn n10_s40_07_a_write_that_fails_after_the_event_line_poisons_the_head() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("journal");
    let (writer, _) = WriterClient::open_with_replay(&root, NOW, "fixture", None).unwrap();
    let event = |seq: u64, kind: &str| json!({"v":1,"runId":"run_a","seq":seq,"ts":NOW,"kind":kind,"payloadV":1,"payload":{}});
    let append = |event| match writer.append(event, NOW.into()) {
        Admission::Admitted(ticket) => ticket.wait_event(),
        Admission::Refused(reason) => Err(reason.to_owned()),
        Admission::Backpressure => Err("backpressure".into()),
    };
    append(event(1, "run.started")).unwrap();
    assert!(writer.last_committed_head().is_ok());
    crate::WRITE_FAULTS.lock().unwrap().push((root.clone(), "after_event_line"));
    let failure = append(event(2, "run.checkpointed")).unwrap_err();
    crate::WRITE_FAULTS.lock().unwrap().retain(|(r, _)| r != &root);
    assert_eq!(failure, "test_write_fault_after_event_line");
    assert!(writer.last_committed_head().is_err(), "a partial write was classed as nothing written");
    let _ = writer.close();
}
