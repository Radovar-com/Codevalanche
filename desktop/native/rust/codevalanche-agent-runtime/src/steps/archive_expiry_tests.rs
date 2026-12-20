use super::respond;
use crate::journal_compaction::{archive, ledger};
use crate::{JournalConfig, RuntimeStore};
use codevalanche_fs_journal::io_scope::{Observer, Scope};
use serde_json::{json, Value};
use std::{
    ffi::OsString,
    fs, io,
    path::Path,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc,
    },
};

struct ArchiveReads {
    name: OsString,
    bytes: AtomicU64,
}

impl Observer for ArchiveReads {
    fn transfer(
        &self,
        _: &str,
        path: &Path,
        _: u64,
        write: bool,
        requested: usize,
        operation: &mut dyn FnMut(usize) -> io::Result<usize>,
    ) -> io::Result<usize> {
        let count = operation(requested)?;
        if !write && path.file_name() == Some(self.name.as_os_str()) {
            self.bytes.fetch_add(count as u64, Ordering::Relaxed);
        }
        Ok(count)
    }

    fn replaced(&self, _: &Path) {}
    fn operation(&self, _: &str, _: &'static str) {}
}

fn steps(store: &RuntimeStore, run: &str) -> Value {
    let response = respond(store, run, &[]).unwrap();
    assert_eq!(response.status, 200);
    serde_json::from_slice::<Value>(&response.body).unwrap()["steps"].clone()
}

fn seed(store: &RuntimeStore, run: &str) {
    let at = "2026-01-01T12:00:00Z";
    let append = |kind: &str, data| store.append(run, kind, &data, at).unwrap();
    append(
        "run.started",
        json!({"actor":{"id":"u","kind":"local_user"},"workspace":{"id":"w"},"permissionSnapshot":[]}),
    );
    let tool = json!({"capabilityId":"external_agent.run","providerId":"cli","toolCallId":"call"});
    let mut request = tool.clone();
    request["input"] = json!({"prompt":"original prompt"});
    request["cancelPolicy"] = json!("reversible");
    append("tool.requested", request);
    append("tool.started", tool.clone());
    for frame in [
        json!({"type":"assistant","message":{"content":[{"type":"tool_use","id":"cmd","name":"Bash","input":{"command":"echo evidence"}}]}}),
        json!({"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"cmd","content":"synthetic command output"}]}}),
    ] {
        let mut evidence = tool.clone();
        evidence["kind"] = json!("stream_json");
        evidence["content"] = json!(frame.to_string());
        append("evidence.added", evidence);
    }
    let mut result = tool;
    result["output"] = json!({"assistantMessage":"original answer"});
    append("tool.resolved", result);
    append("run.finished", json!({"summary":"completed"}));
}

fn read_json(path: &Path) -> Value {
    serde_json::from_slice(&fs::read(path).unwrap()).unwrap()
}

#[test]
fn mixed_archive_expiry_reopens_with_verified_facts_and_honest_steps() {
    let temp = tempfile::tempdir_in(std::env::var_os("FN3_TEST_ROOT").unwrap()).unwrap();
    let root = temp.path().join("journal");
    let open = || {
        RuntimeStore::open(JournalConfig {
            root_dir: root.clone(),
            owner_id: "archive-test".into(),
            external_key: None,
            created_at: "2026-01-01T12:00:00Z".into(),
        })
        .unwrap()
    };
    let store = open();
    seed(&store, "old");
    seed(&store, "kept");
    let history = store.read_run_full("old").unwrap();
    let original_steps = steps(&store, "old");
    assert!(original_steps
        .to_string()
        .contains("synthetic command output"));
    let other = steps(&store, "kept");
    // Provision historical signed input independently of the live-pass budget.
    // This test exercises the reader of an already published archive generation.
    let at = 1_790_000_000_000;
    crate::journal_compaction::archive_fixture_at_cutoff(&store, at, at);
    let signer = store
        .compaction_exclusive(|journal| journal.record_verifier())
        .unwrap();
    let mut document = read_json(&root.join(ledger::LEDGER));
    let first = archive::paths(&root, document["passes"][0]["id"].as_str().unwrap());
    let index = read_json(&first.index);
    let next = archive::paths(&root, "successor");
    let mut writer =
        archive::ArchiveWriter::create(&root, &next.archive, "successor", &next.relative).unwrap();
    for member in index["members"].as_array().unwrap() {
        for (line, original, masked, text) in archive::read_member(&first.archive, member).unwrap()
        {
            let event: Value = serde_json::from_str(&text).unwrap();
            if event["runId"] == "old" && event["seq"] == 5 {
                continue;
            }
            writer
                .add(archive::ArchiveRecord {
                    line,
                    run_id: event["runId"].as_str().unwrap(),
                    seq: &event["seq"],
                    original_hash: &original,
                    masked,
                    text: &text,
                })
                .unwrap();
        }
    }
    let index = writer.finish().unwrap();
    fs::write(&next.index, index.to_string()).unwrap();
    let archive_size = fs::metadata(&first.archive).unwrap().len();
    assert!((1..65_536).contains(&archive_size));
    let reads = Arc::new(ArchiveReads {
        name: first.archive.file_name().unwrap().to_owned(),
        bytes: AtomicU64::new(0),
    });
    let scope = Scope::new(reads.clone(), "archive-steps");
    assert_eq!(
        Scope::run(Some(scope), || steps(&store, "old")),
        original_steps,
    );
    assert_eq!(reads.bytes.load(Ordering::Relaxed), archive_size);
    let pass = &mut document["passes"][0];
    pass["id"] = json!("successor");
    pass["archive"] = json!(next.relative);
    pass["archiveSha256"] = index["sha256"].clone();
    pass["archiveBytes"] = index["bytes"].clone();
    pass["records"] = index["records"].clone();
    pass["indexSha256"] = json!(crate::journal_compaction::sha256_hex(
        &fs::read(&next.index).unwrap()
    ));
    pass["expiredDetails"] = json!({"old":[5]});
    let publish = |document: &Value| {
        let mut unsigned = document.clone();
        unsigned.as_object_mut().unwrap().shift_remove("mac");
        unsigned["mac"] = json!(signer.sign(
            "codevalanche-agent-durable-event-log-archive-ledger-v1",
            &unsigned
        ));
        fs::write(root.join(ledger::LEDGER), unsigned.to_string()).unwrap();
    };
    publish(&document);
    store.drain_for_shutdown().unwrap();
    drop(store);
    let reopened = open();
    let after = reopened.read_run_full("old").unwrap();
    let stub = &reopened.read_run("old").unwrap()[4];
    let mut expected = history;
    assert_eq!(stub["seq"], 5);
    assert_ne!(expected[4], *stub);
    expected[4] = stub.clone();
    assert_eq!(after, expected);
    assert_eq!(after[1]["payload"]["input"]["prompt"], "original prompt");
    assert_eq!(
        after[5]["payload"]["output"]["assistantMessage"],
        "original answer"
    );
    let snapshot = steps(&reopened, "old");
    assert_eq!(snapshot["detailsExpired"], true);
    assert!(snapshot.to_string().contains("echo evidence"));
    assert!(!snapshot.to_string().contains("synthetic command output"));
    assert_eq!(steps(&reopened, "kept"), other);
    for invalid in [
        json!([5, 5]),
        json!([999]),
        json!([6]),
        json!([4]),
        json!("5"),
    ] {
        let mut bad = document.clone();
        bad["passes"][0]["expiredDetails"]["old"] = invalid;
        publish(&bad);
        assert_eq!(
            reopened.read_run_full("old").unwrap_err().code,
            "codevalanche_agent_journal_archive_expiry_invalid"
        );
    }
    // A modified marker with the old MAC is rejected even by the open reader.
    fs::write(root.join(ledger::LEDGER), document.to_string()).unwrap();
    assert_eq!(
        reopened.read_run_full("old").unwrap_err().code,
        "codevalanche_agent_event_log_archive_ledger_mac_mismatch"
    );
    publish(&document);
    let mut wrong_index = index.clone();
    wrong_index["members"][0]["runIds"] = json!(["kept"]);
    fs::write(&next.index, wrong_index.to_string()).unwrap();
    assert_eq!(
        reopened.read_run_full("old").unwrap_err().code,
        "codevalanche_agent_journal_archive_index_mismatch"
    );
    fs::write(&next.index, index.to_string()).unwrap();
    let mut corrupt = fs::read(&next.archive).unwrap();
    corrupt[0] ^= 1;
    fs::write(next.archive, corrupt).unwrap();
    assert_eq!(
        reopened.read_run_full("old").unwrap_err().code,
        "codevalanche_agent_journal_archive_index_mismatch"
    );
}
