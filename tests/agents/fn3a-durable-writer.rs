use codevalanche_agent_durable_writer::Journal;
use serde_json::json;

const NOW: &str = "2026-10-28T13:00:00.000Z";
fn started() -> serde_json::Value {
    json!({"v":1,"runId":"run_test","seq":1,"ts":NOW,"kind":"run.started","payloadV":1,"payload":{"task":"test"}})
}

#[test]
fn writes_signed_chain_reopens_and_refuses_gaps_and_tampering() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("journal");
    let mut writer = Journal::open(&root, NOW, "test-owner").unwrap();
    let receipt = writer.append(&started(), NOW).unwrap();
    assert_eq!(receipt["seq"], 1);
    assert_eq!(receipt["kind"], "committed");
    assert!(writer.append(&started(), NOW).is_err());
    assert!(Journal::open(&root, NOW, "other").is_err());
    drop(writer);
    let mut writer = Journal::open(&root, NOW, "test-owner").unwrap();
    let end = json!({"v":1,"runId":"run_test","seq":2,"ts":NOW,"kind":"run.finished","payloadV":1,"payload":{}});
    writer.append(&end, NOW).unwrap();
    assert!(!root.join("events.transaction.json").exists());
    assert!(!root.join("leases/run_test.lease.json").exists());
    drop(writer);
    std::fs::write(root.join("events.jsonl"), "tampered\n").unwrap();
    assert!(Journal::open(&root, NOW, "test-owner").is_err());
}

#[test]
fn refuses_invalid_event_before_writing_any_bytes() {
    let tmp = tempfile::tempdir().unwrap();
    let mut writer = Journal::open(tmp.path(), NOW, "owner").unwrap();
    let before = std::fs::read(tmp.path().join("events.jsonl")).unwrap();
    for event in [
        json!({}),
        json!({"v":1,"runId":"../outside","seq":1,"ts":NOW,"kind":"run.started","payloadV":1,"payload":{}}),
    ] {
        assert!(writer.append(&event, NOW).is_err());
    }
    assert_eq!(
        std::fs::read(tmp.path().join("events.jsonl")).unwrap(),
        before
    );
}

// The writer process exits without unwinding. The reader must decide from the
// signed transaction alone whether the tool request can be retried.
#[test]
fn send_reopens_once_after_an_abrupt_exit_at_each_publication() {
    use codevalanche_fs_journal::io_scope::{Observer, Scope};
    use std::{
        io,
        path::{Path, PathBuf},
        process,
        sync::Arc,
    };

    const CUT: i32 = 77;
    const CHILD: &str = "FN3A_WRITER_CRASH_CHILD";
    struct ExitAfter(PathBuf);
    impl Observer for ExitAfter {
        fn transfer(
            &self,
            _: &str,
            _: &Path,
            _: u64,
            _: bool,
            requested: usize,
            write: &mut dyn FnMut(usize) -> io::Result<usize>,
        ) -> io::Result<usize> {
            write(requested)
        }
        fn operation(&self, _: &str, _: &'static str) {}
        fn replaced(&self, path: &Path) {
            if path == self.0 {
                process::exit(CUT);
            }
        }
    }

    let mut request = started();
    request["seq"] = json!(2);
    request["kind"] = json!("tool.requested");
    request["payload"] =
        json!({"capabilityId":"external_agent.run","toolCallId":"external_run_test"});
    let mut ready = request.clone();
    ready["seq"] = json!(3);
    ready["kind"] = json!("run.checkpointed");
    ready["payload"] = json!({"sendDelivery":"ready","toolCallId":"external_run_test"});
    let events = [started(), request, ready];
    if let Some(key) = std::env::var_os(CHILD) {
        let root = std::env::current_dir().unwrap().join("journal");
        let (index, cut) = key.to_str().unwrap().split_once('-').unwrap();
        let index = index.parse::<usize>().unwrap();
        std::fs::create_dir(&root).unwrap();
        let mut writer = Journal::open(&root, NOW, "owner").unwrap();
        for event in &events[..index] {
            writer.append(event, NOW).unwrap();
        }
        let target = match cut {
            "transaction" => root.join("events.transaction.json"),
            "head" => root.join("events.head.json"),
            "anchor" => writer.anchor_path().to_path_buf(),
            _ => panic!("unexpected cut"),
        };
        let scope = Scope::new(Arc::new(ExitAfter(target)), "publication");
        Scope::run(Some(scope), || writer.append(&events[index], NOW)).unwrap();
        panic!("missed cut {key:?}");
    }
    for index in 1..=2 {
        for cut in ["transaction", "head", "anchor"] {
            let tmp = tempfile::tempdir().unwrap();
            let root = tmp.path().join("journal");
            let status = process::Command::new(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    "send_reopens_once_after_an_abrupt_exit_at_each_publication",
                ])
                .current_dir(tmp.path())
                .env(CHILD, format!("{index}-{cut}"))
                .status()
                .unwrap();
            assert_eq!(status.code(), Some(CUT), "{index} {cut}");
            assert!(root.join("events.transaction.json").is_file());
            let mut writer = Journal::open(&root, NOW, "owner").unwrap();
            let count = index + usize::from(cut == "anchor");
            assert_eq!(writer.verified_events().unwrap().len(), count);
            assert!(!root.join("events.transaction.json").exists());
            for event in &events[count..] {
                writer.append(event, NOW).unwrap();
            }
            assert!(writer.append(&events[index], NOW).is_err());
            drop(writer);
            let mut writer = Journal::open(&root, NOW, "owner").unwrap();
            let actual = writer.verified_events().unwrap();
            assert_eq!(actual.len(), 3);
            for (event, expected) in actual.iter().zip(&events) {
                assert_eq!(event["kind"], expected["kind"]);
                assert_eq!(event["seq"], expected["seq"]);
                assert_eq!(event["payload"], expected["payload"]);
            }
        }
    }
}

#[test]
fn queued_writer_commits_before_receipts_and_drains_on_close() {
    use codevalanche_agent_durable_writer::{Admission, WriterClient};
    let tmp = tempfile::tempdir().unwrap();
    let writer = WriterClient::open(tmp.path(), NOW, "queue-owner").unwrap();
    let mut tickets = Vec::new();
    for seq in 1..=20 {
        let event = json!({"v":1,"runId":"queue_run","seq":seq,"ts":NOW,"kind":if seq==1{"run.started"}else{"run.checkpointed"},"payloadV":1,"payload":{}});
        match writer.append(event, NOW.to_owned()) {
            Admission::Admitted(ticket) => tickets.push(ticket),
            _ => panic!("small queue should be admitted"),
        }
    }
    writer.close().unwrap();
    for (i, ticket) in tickets.into_iter().enumerate() {
        assert_eq!(ticket.wait().unwrap()["seq"], i + 1);
    }
    let writer = Journal::open(tmp.path(), NOW, "queue-owner").unwrap();
    assert_eq!(writer.head()["eventCount"], 20);
}

#[test]
fn stale_owner_recovery_respects_the_existing_token_specific_removal_claim() {
    use sha2::{Digest, Sha256};
    let tmp = tempfile::tempdir().unwrap();
    drop(Journal::open(tmp.path(), NOW, "owner").unwrap());
    let stale = "99999999:1:dead-token";
    let lock = tmp.path().join("durable.writer.lock");
    std::fs::write(&lock, format!("{stale}\n")).unwrap();
    let claim = tmp.path().join(format!(
        "durable.writer.lock.abandoned-{}",
        &format!("{:x}", Sha256::digest(stale.as_bytes()))[..16]
    ));
    std::fs::write(&claim, format!("{}:1:live-remover\n", std::process::id())).unwrap();
    assert!(
        Journal::open(tmp.path(), NOW, "owner").is_err(),
        "a remover holding the TS claim must fence a second remover"
    );
    assert_eq!(
        std::fs::read_to_string(&lock).unwrap(),
        format!("{stale}\n")
    );
    std::fs::remove_file(claim).unwrap();
    assert!(Journal::open(tmp.path(), NOW, "owner").is_ok());
}

#[test]
fn changed_audit_key_is_refused_before_any_acknowledged_write() {
    let tmp = tempfile::tempdir().unwrap();
    let mut journal = Journal::open(tmp.path(), NOW, "owner").unwrap();
    let before = std::fs::read(tmp.path().join("events.jsonl")).unwrap();
    std::fs::write(tmp.path().join("events.audit.key"), "different-key\n").unwrap();
    assert!(
        journal.append(&started(), NOW).is_err(),
        "a receipt must not use a key different from the persisted key"
    );
    assert_eq!(
        std::fs::read(tmp.path().join("events.jsonl")).unwrap(),
        before
    );
}
