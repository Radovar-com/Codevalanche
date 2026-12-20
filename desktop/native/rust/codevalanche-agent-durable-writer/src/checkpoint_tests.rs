use super::*;
use std::sync::{
    atomic::{AtomicUsize, Ordering},
    Arc,
};
const NOW: &str = "2026-11-05T12:00:00.000Z";
struct Reader(Arc<AtomicUsize>);
impl LegacyJournalReader for Reader {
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
fn fixture() -> (tempfile::TempDir, PathBuf, Value) {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("journal");
    let mut journal = Journal::open(&root, NOW, "fixture").unwrap();
    journal.append(&json!({"v":1,"runId":"fixture","seq":1,"ts":NOW,"kind":"run.started","payloadV":1,"payload":{"text":"alpha"}}), NOW).unwrap();
    let snapshot = journal
        .sign_state_snapshot(json!({"state":"calculated","eventCount":1}))
        .unwrap();
    journal.append(&json!({"v":1,"runId":"fixture","seq":2,"ts":NOW,"kind":"run.output","payloadV":1,"payload":{"text":"bravo"}}), NOW).unwrap();
    drop(journal);
    (temp, root, snapshot)
}
fn open(
    root: &Path,
    snapshot: Value,
    count: Arc<AtomicUsize>,
) -> Result<(WriterClient, Vec<Value>, Option<Value>)> {
    WriterClient::open_with_state_snapshot(
        root,
        NOW,
        "fixture",
        None,
        Box::new(Reader(count)),
        Some(snapshot),
    )
}
fn settled(writer: &WriterClient) -> VerificationStatus {
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
    loop {
        let state = writer.verification_status();
        if !matches!(
            state,
            VerificationStatus::Pending | VerificationStatus::Running
        ) {
            return state;
        }
        assert!(
            std::time::Instant::now() < deadline,
            "verification did not settle"
        );
        std::thread::sleep(std::time::Duration::from_millis(2));
    }
}
/// 28 Nov 2026: whoever started the full verification is told once when it settles, and with
/// what; before that nothing is announced.
#[test]
fn the_started_full_verification_tells_once_when_it_settles() {
    let (_temp, root, snapshot) = fixture();
    let (writer, _, _) = open(&root, snapshot, Arc::new(AtomicUsize::new(0))).unwrap();
    let told = Arc::new(std::sync::Mutex::new(Vec::<VerificationStatus>::new()));
    let seen = told.clone();
    writer.on_verification_settled(move |status| seen.lock().unwrap().push(status.clone()));
    assert!(told.lock().unwrap().is_empty(), "nothing is announced before verification runs");
    writer.start_full_verification().unwrap();
    assert_eq!(settled(&writer), VerificationStatus::Verified);
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
    while told.lock().unwrap().is_empty() {
        assert!(std::time::Instant::now() < deadline, "the settled verification was not announced");
        std::thread::sleep(std::time::Duration::from_millis(2));
    }
    assert_eq!(*told.lock().unwrap(), vec![VerificationStatus::Verified]);
}

#[test]
fn v1127_checkpoint_valid_tail_stays_provisional_until_full_verification() {
    let (_temp, root, snapshot) = fixture();
    let count = Arc::new(AtomicUsize::new(0));
    let (writer, events, payload) = open(&root, snapshot, count.clone()).unwrap();
    assert_eq!(payload, Some(json!({"state":"calculated","eventCount":1})));
    assert_eq!(events.len(), 1);
    assert_eq!(events[0]["seq"], 2);
    assert_eq!(
        count.load(Ordering::SeqCst),
        1,
        "only tail may be decoded before the start signal"
    );
    assert_eq!(writer.verification_status(), VerificationStatus::Pending);
    assert!(writer.last_committed_head().is_err());
    assert!(matches!(
        writer.append(json!({}), NOW.into()),
        Admission::Refused(_)
    ));
    assert!(writer.exclusive(|_| ()).is_err());
    writer.start_full_verification().unwrap();
    assert_eq!(settled(&writer), VerificationStatus::Verified);
    assert_eq!(count.load(Ordering::SeqCst), 3);
    assert_eq!(
        writer.last_committed_head().unwrap().document()["eventCount"],
        2
    );
    writer.close().unwrap();
}
#[test]
fn v1127_corrupt_prefix_is_reported_and_never_produces_a_grant() {
    let (_temp, root, snapshot) = fixture();
    let path = root.join("events.jsonl");
    let lines = fs::read_to_string(&path)
        .unwrap()
        .replacen("alpha", "xxxxx", 1);
    fs::write(path, lines).unwrap();
    let (writer, _, _) = open(&root, snapshot, Arc::new(AtomicUsize::new(0))).unwrap();
    writer.start_full_verification().unwrap();
    assert!(matches!(settled(&writer), VerificationStatus::Failed(_)));
    assert!(writer.last_committed_head().is_err());
    assert!(writer.exclusive(|_| ()).is_err());
    writer.close().unwrap();
}
#[test]
fn v1127_invalid_snapshot_payload_falls_back_to_full_replay() {
    let (_temp, root, mut snapshot) = fixture();
    snapshot["payload"] = json!({"state":"forged"});
    let (writer, events, payload) = open(&root, snapshot, Arc::new(AtomicUsize::new(0))).unwrap();
    assert!(payload.is_none());
    assert_eq!(events.len(), 2);
    assert_eq!(writer.verification_status(), VerificationStatus::Verified);
    writer.close().unwrap();
}
#[test]
fn v1127_corrupt_tail_and_changed_head_fail_closed() {
    let (_temp, root, snapshot) = fixture();
    let path = root.join("events.jsonl");
    let original = fs::read_to_string(&path).unwrap();
    fs::write(&path, original.replace("bravo", "xxxxx")).unwrap();
    assert!(open(&root, snapshot.clone(), Arc::new(AtomicUsize::new(0))).is_err());
    fs::write(path, original).unwrap();
    let mut h = disk::json(&root.join("events.head.json")).unwrap();
    h["eventCount"] = json!(9);
    disk::atomic(&root.join("events.head.json"), &h).unwrap();
    assert!(open(&root, snapshot, Arc::new(AtomicUsize::new(0))).is_err());
}
#[test]
fn v1127_cancel_before_start_never_verifies_or_writes() {
    let (_temp, root, snapshot) = fixture();
    let count = Arc::new(AtomicUsize::new(0));
    let (writer, _, _) = open(&root, snapshot, count.clone()).unwrap();
    writer.cancel_verification();
    assert_eq!(writer.verification_status(), VerificationStatus::Cancelled);
    assert!(writer.start_full_verification().is_err());
    assert!(writer.last_committed_head().is_err());
    assert_eq!(count.load(Ordering::SeqCst), 1);
    writer.close().unwrap();
}
#[test]
fn v1127_head_changed_after_fast_open_prevents_verified_state() {
    let (_temp, root, snapshot) = fixture();
    let (writer, _, _) = open(&root, snapshot, Arc::new(AtomicUsize::new(0))).unwrap();
    let mut h = disk::json(&root.join("events.head.json")).unwrap();
    h["eventCount"] = json!(3);
    disk::atomic(&root.join("events.head.json"), &h).unwrap();
    writer.start_full_verification().unwrap();
    assert!(matches!(settled(&writer), VerificationStatus::Failed(_)));
    assert!(writer.last_committed_head().is_err());
    writer.close().unwrap();
}
#[test]
fn v1127_changed_auxiliary_replays_fully_instead_of_trusting_cache() {
    let (_temp, root, snapshot) = fixture();
    fs::write(root.join("retired-runs.json"), b"{}\n").unwrap();
    let (writer, events, payload) = open(&root, snapshot, Arc::new(AtomicUsize::new(0))).unwrap();
    assert!(payload.is_none());
    assert_eq!(events.len(), 2);
    assert_eq!(writer.verification_status(), VerificationStatus::Verified);
    writer.close().unwrap();
}
#[test]
fn v1127_shutdown_drains_admitted_writes_and_refuses_new_work() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("journal");
    let writer = WriterClient::open(&root, NOW, "fixture").unwrap();
    let event = json!({"v":1,"runId":"fixture","seq":1,"ts":NOW,"kind":"run.started","payloadV":1,"payload":{}});
    let ticket = match writer.append(event, NOW.into()) {
        Admission::Admitted(t) => t,
        _ => panic!("append refused"),
    };
    writer.drain_for_shutdown().unwrap();
    assert_eq!(ticket.wait().unwrap()["kind"], "committed");
    assert!(matches!(
        writer.append(json!({}), NOW.into()),
        Admission::Refused(_)
    ));
    writer.close().unwrap();
    let journal = Journal::open(&root, NOW, "fixture").unwrap();
    assert_eq!(journal.head()["eventCount"], 1);
}
struct PausedPrefix {
    entered: std::sync::mpsc::Sender<()>,
    resume: std::sync::mpsc::Receiver<()>,
}
impl LegacyJournalReader for PausedPrefix {
    fn decode_event(&mut self, raw: &str) -> Result<Value> {
        let event: Value = serde_json::from_str(raw).map_err(err)?;
        if event["seq"] == 1 {
            self.entered.send(()).map_err(err)?;
            self.resume.recv().map_err(err)?;
        }
        Ok(event)
    }
    fn begin(&mut self, _: &Path, _: &RecordVerifier) -> Result<()> {
        Ok(())
    }
    fn rewritten(&mut self, _: u64, _: &str, _: &str) -> Result<bool> {
        Ok(false)
    }
    fn finish(&mut self, _: u64) -> Result<()> {
        Err("fixture_ledger_finish_failed".into())
    }
}
#[test]
fn v1127_running_verification_cancellation_is_nonblocking_and_never_clean() {
    let (_temp, root, snapshot) = fixture();
    let (entered_tx, entered_rx) = std::sync::mpsc::channel();
    let (resume_tx, resume_rx) = std::sync::mpsc::channel();
    let (writer, _, _) = WriterClient::open_with_state_snapshot(
        &root,
        NOW,
        "fixture",
        None,
        Box::new(PausedPrefix {
            entered: entered_tx,
            resume: resume_rx,
        }),
        Some(snapshot),
    )
    .unwrap();
    writer.start_full_verification().unwrap();
    entered_rx
        .recv_timeout(std::time::Duration::from_secs(1))
        .unwrap();
    writer.cancel_verification();
    assert_eq!(writer.verification_status(), VerificationStatus::Cancelled);
    assert!(writer.last_committed_head().is_err());
    resume_tx.send(()).unwrap();
    writer.drain_for_shutdown().unwrap();
    assert_eq!(writer.verification_status(), VerificationStatus::Cancelled);
    writer.close().unwrap();
}
#[test]
fn v1127_background_verification_preserves_legacy_finish_checks() {
    let (_temp, root, snapshot) = fixture();
    let (entered_tx, entered_rx) = std::sync::mpsc::channel();
    let (resume_tx, resume_rx) = std::sync::mpsc::channel();
    let (writer, _, _) = WriterClient::open_with_state_snapshot(
        &root,
        NOW,
        "fixture",
        None,
        Box::new(PausedPrefix {
            entered: entered_tx,
            resume: resume_rx,
        }),
        Some(snapshot),
    )
    .unwrap();
    writer.start_full_verification().unwrap();
    entered_rx
        .recv_timeout(std::time::Duration::from_secs(1))
        .unwrap();
    resume_tx.send(()).unwrap();
    assert_eq!(
        settled(&writer),
        VerificationStatus::Failed("fixture_ledger_finish_failed".into())
    );
    assert!(writer.last_committed_head().is_err());
    writer.close().unwrap();
}
#[test]
fn v1127_pending_recovery_cannot_be_skipped_by_a_valid_snapshot() {
    let (_temp, root, snapshot) = fixture();
    fs::write(root.join("events.transaction.json"), b"{}\n").unwrap();
    assert!(open(&root, snapshot, Arc::new(AtomicUsize::new(0))).is_err());
}
#[test]
fn v1127_auxiliary_changed_after_open_is_reported_before_clean() {
    let (_temp, root, snapshot) = fixture();
    let (writer, _, _) = open(&root, snapshot, Arc::new(AtomicUsize::new(0))).unwrap();
    fs::write(root.join("retired-runs.json"), b"{}\n").unwrap();
    writer.start_full_verification().unwrap();
    assert_eq!(
        settled(&writer),
        VerificationStatus::Failed("journal_snapshot_auxiliary_changed".into())
    );
    writer.close().unwrap();
}
#[test]
fn v1127_shutdown_barrier_propagates_the_last_writer_failure() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("journal");
    let writer = WriterClient::open(&root, NOW, "fixture").unwrap();
    let ticket = match writer.append(json!({}), NOW.into()) {
        Admission::Admitted(ticket) => ticket,
        _ => panic!("fixture command was not admitted"),
    };
    let failure = ticket.wait().unwrap_err();
    assert_eq!(failure, "durable_writer_input_invalid");
    assert_eq!(
        writer.drain_for_shutdown(),
        Err(failure),
        "a queue barrier must not erase an unacknowledged write failure"
    );
    writer.close().unwrap();
}

/// Speed audit item 7 (2026-11-08): the runtime takes the ticket under its
/// store fence and seals after releasing it, while agents keep appending.
#[test]
fn viteza_a_ticket_sealed_after_more_appends_restores_with_the_new_events_as_tail() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("journal");
    let mut journal = Journal::open(&root, NOW, "fixture").unwrap();
    journal.append(&json!({"v":1,"runId":"fixture","seq":1,"ts":NOW,"kind":"run.started","payloadV":1,"payload":{"text":"alpha"}}), NOW).unwrap();
    let ticket = journal.state_snapshot_ticket(&json!(1)).unwrap();
    // The store fence is released: two more events land before the seal.
    for (seq, text) in [(2, "bravo"), (3, "charlie")] {
        journal.append(&json!({"v":1,"runId":"fixture","seq":seq,"ts":NOW,"kind":"run.output","payloadV":1,"payload":{"text":text}}), NOW).unwrap();
    }
    let sealed = journal
        .seal_state_snapshot(ticket, json!({"state":"calculated","eventCount":1}))
        .unwrap();
    assert_eq!(sealed["proof"]["head"]["eventCount"], 1);
    assert!(sealed["proof"]["payloadHash"].is_string() && sealed["proof"]["mac"].is_string());
    drop(journal);
    let count = Arc::new(AtomicUsize::new(0));
    let (writer, events, payload) = open(&root, sealed, count).unwrap();
    assert_eq!(payload, Some(json!({"state":"calculated","eventCount":1})));
    assert_eq!(
        events.iter().map(|e| e["seq"].clone()).collect::<Vec<_>>(),
        vec![json!(2), json!(3)]
    );
    writer.start_full_verification().unwrap();
    assert_eq!(settled(&writer), VerificationStatus::Verified);
    assert_eq!(
        writer.last_committed_head().unwrap().document()["eventCount"],
        3
    );
    writer.close().unwrap();
}

#[test]
fn viteza_a_ticket_only_seals_the_state_it_was_taken_for() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("journal");
    let mut journal = Journal::open(&root, NOW, "fixture").unwrap();
    journal.append(&json!({"v":1,"runId":"fixture","seq":1,"ts":NOW,"kind":"run.started","payloadV":1,"payload":{"text":"alpha"}}), NOW).unwrap();
    assert_eq!(
        journal.state_snapshot_ticket(&json!(2)).err().as_deref(),
        Some("journal_snapshot_state_count_mismatch"),
        "a ticket names the head it is taken at"
    );
    let ticket = journal.state_snapshot_ticket(&json!(1)).unwrap();
    assert_eq!(
        journal
            .seal_state_snapshot(ticket, json!({"state":"calculated","eventCount":2}))
            .err()
            .as_deref(),
        Some("journal_snapshot_state_count_mismatch"),
        "a later state cannot borrow an earlier head"
    );
}

// Independent review (2026-11-08): a compaction between the ticket and the
// seal rewrites the archive ledger (and leaves its marker while it runs); such
// a seal must be refused, so it never replaces a good snapshot file.
#[test]
fn viteza_a_ticket_is_not_sealed_across_a_compaction() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("journal");
    let mut journal = Journal::open(&root, NOW, "fixture").unwrap();
    journal.append(&json!({"v":1,"runId":"fixture","seq":1,"ts":NOW,"kind":"run.started","payloadV":1,"payload":{"text":"alpha"}}), NOW).unwrap();
    let state = || json!({"state":"calculated","eventCount":1});
    let untouched = journal.state_snapshot_ticket(&json!(1)).unwrap();
    assert!(
        journal.seal_state_snapshot(untouched, state()).is_ok(),
        "control: nothing moved"
    );

    let ticket = journal.state_snapshot_ticket(&json!(1)).unwrap();
    std::fs::write(root.join("events.compaction.json"), b"{}").unwrap();
    assert_eq!(
        journal
            .seal_state_snapshot(ticket, state())
            .err()
            .as_deref(),
        Some("journal_snapshot_recovery_required"),
        "a compaction still running"
    );
    std::fs::remove_file(root.join("events.compaction.json")).unwrap();

    let ticket = journal.state_snapshot_ticket(&json!(1)).unwrap();
    std::fs::write(
        root.join("events.archive-ledger.json"),
        b"{\"rewritten\":true}",
    )
    .unwrap();
    assert_eq!(
        journal
            .seal_state_snapshot(ticket, state())
            .err()
            .as_deref(),
        Some("journal_snapshot_auxiliary_changed"),
        "a compaction that finished and rewrote the ledger"
    );
}

/// n10 H2: a payload hashed as a stream (its data in pieces) has the hash
/// the sealed whole would have.
#[test]
fn n10_h2_a_streamed_payload_hashes_as_the_whole() {
    let data = "QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo=".repeat(1000);
    let whole = json!({"schema":"codevalanche-runtime-state@2","eventCount":200000,"codec":"zlib-base64",
        "rawBytes":123456789u64,"compressedBytes":4567,"data":data});
    let mut fields = whole.clone();
    fields.as_object_mut().unwrap().remove("data");
    let mut streamed = crate::PayloadHasher::new(&fields, "data").unwrap();
    for piece in data.as_bytes().chunks(4096) {
        streamed.update(piece);
    }
    assert_eq!(streamed.finish(), crate::encoding::hash(crate::encoding::stringify(&whole, true)));
}

// The run-history rows kept between starts (28 Nov 2026).
fn history_journal() -> (tempfile::TempDir, PathBuf, Journal) {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("journal");
    let mut journal = Journal::open(&root, NOW, "fixture").unwrap();
    for (run, seq, kind) in [("run_alpha", 1, "run.started"), ("run_bravo", 1, "run.started"), ("run_alpha", 2, "run.finished")] {
        journal.append(&json!({"v":1,"runId":run,"seq":seq,"ts":NOW,"kind":kind,"payloadV":1,"payload":{}}), NOW).unwrap();
    }
    (temp, root, journal)
}
fn history_counts(pairs: &[(&str, u64)]) -> HashMap<String, u64> {
    pairs.iter().map(|(run, count)| ((*run).to_owned(), *count)).collect()
}

#[test]
fn history_rows_are_believed_for_the_runs_that_have_not_moved_and_for_no_other() {
    let (_temp, root, mut journal) = history_journal();
    let payload = r#"{"rows":"kept"}"#;
    // A count the journal does not have is never sealed.
    let proof = journal
        .seal_history_rows(&history_counts(&[("run_alpha", 2), ("run_bravo", 1), ("run_charlie", 1), ("run_alpha_old", 7)]), payload)
        .unwrap();
    assert_eq!(journal.current_history_rows(&proof, payload).unwrap(), history_counts(&[("run_alpha", 2), ("run_bravo", 1)]));
    assert!(journal.seal_history_rows(&history_counts(&[("run_alpha", 1)]), payload).unwrap()["runs"].as_object().unwrap().is_empty());

    // The journal moves on: the head is no longer the sealed one, the sealed head is found in
    // the chain, and only the run that moved is read again.
    journal.append(&json!({"v":1,"runId":"run_bravo","seq":2,"ts":NOW,"kind":"run.finished","payloadV":1,"payload":{}}), NOW).unwrap();
    assert_eq!(journal.current_history_rows(&proof, payload).unwrap(), history_counts(&[("run_alpha", 2)]));

    // A start: the same file, a journal opened again and verified.
    drop(journal);
    let mut journal = Journal::open(&root, NOW, "fixture").unwrap();
    assert_eq!(journal.current_history_rows(&proof, payload).unwrap(), history_counts(&[("run_alpha", 2)]));

    // Text changed by hand, a proof changed by hand, a proof of another kind.
    assert_eq!(journal.current_history_rows(&proof, r#"{"rows":"other"}"#).err().as_deref(), Some("journal_history_rows_invalid"));
    let mut forged = proof.clone();
    forged["runs"]["run_bravo"] = json!([2, "run.finished"]);
    assert_eq!(journal.current_history_rows(&forged, payload).err().as_deref(), Some("journal_signature_invalid"));
    let snapshot = journal.sign_state_snapshot(json!({"state":"calculated","eventCount":4})).unwrap();
    assert!(journal.current_history_rows(&snapshot["proof"], payload).is_err(), "a state snapshot's proof is not a history proof");
}

#[test]
fn history_rows_of_another_history_or_from_before_a_ledger_change_are_not_believed() {
    let (_temp, root, mut journal) = history_journal();
    let payload = r#"{"rows":"kept"}"#;
    let proof = journal.seal_history_rows(&history_counts(&[("run_alpha", 2)]), payload).unwrap();

    // Another journal with the same runs at the same counts: its key is not this one's.
    let (_other_temp, _other_root, mut other) = history_journal();
    assert!(other.current_history_rows(&proof, payload).is_err());

    // The archive ledger changed (a compaction, expired details): nothing kept is believed.
    std::fs::write(root.join("events.archive-ledger.json"), b"{}").unwrap();
    assert_eq!(journal.current_history_rows(&proof, payload).err().as_deref(), Some("journal_history_rows_auxiliary_changed"));
}
