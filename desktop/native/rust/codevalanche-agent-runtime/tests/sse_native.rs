use codevalanche_agent_runtime::{
    sse::native::{self, ObservationIdentity, StreamRead},
    JournalConfig, RuntimeStore,
};
use serde_json::{json, Value};
use std::{
    sync::{atomic::AtomicBool, Arc},
    time::{Duration, Instant},
};
struct Identity(bool);
impl ObservationIdentity for Identity {
    fn revoked(&self) -> bool {
        self.0
    }
}
fn store() -> (tempfile::TempDir, Arc<RuntimeStore>) {
    let base = std::env::var_os("FN3_TEST_ROOT")
        .expect("FN3_TEST_ROOT must identify an owned temporary directory");
    let temporary = tempfile::tempdir_in(base).unwrap();
    let store = RuntimeStore::open(JournalConfig {
        root_dir: temporary.path().join("journal"),
        owner_id: "stream-fixture".into(),
        external_key: None,
        created_at: "2026-10-29T00:00:00.000Z".into(),
    })
    .unwrap();
    store.append("run-stream","run.started",&json!({"actor":{"id":"fixture-user","kind":"local_user"},"workspace":{"id":"fixture-workspace"},"permissionSnapshot":[]}),"2026-10-29T00:00:00.000Z").unwrap();
    (temporary, store)
}
fn frame(stream: &mut native::ObservationStream) -> (String, Value) {
    match stream.recv_timeout(Duration::from_secs(3)).unwrap() {
        StreamRead::Frame(bytes) => {
            let text = String::from_utf8(bytes).unwrap();
            let kind = text
                .lines()
                .find_map(|line| line.strip_prefix("event: "))
                .unwrap()
                .into();
            let data = text
                .lines()
                .find_map(|line| line.strip_prefix("data: "))
                .unwrap();
            (kind, serde_json::from_str(data).unwrap())
        }
        _ => panic!("expected a bounded native frame"),
    }
}

#[test]
fn desktop_live_originals_never_replace_canonical_signed_history() {
    let (_temporary, store) = store();
    let now = "2026-10-29T00:00:00.000Z";
    let identity =
        json!({"toolCallId":"tool-live","capabilityId":"fs.read_file","providerId":"fixture"});
    let mut request = identity.clone();
    request["input"] = json!({"relativePath":"file.txt"});
    store
        .append("run-stream", "tool.requested", &request, now)
        .unwrap();
    store
        .append("run-stream", "tool.started", &identity, now)
        .unwrap();
    let original = "password=fixture-secret";
    let mut output = identity;
    output["chunk"] = json!(original);
    let committed = store
        .append("run-stream", "tool.stdout", &output, now)
        .unwrap();
    assert_ne!(committed["payload"]["chunk"], original);
    let mut stream = native::observe_store(
        store.clone(),
        "run-stream".into(),
        3,
        Arc::new(AtomicBool::new(false)),
        Arc::new(Identity(false)),
    )
    .unwrap();
    let (kind, displayed) = frame(&mut stream);
    assert_eq!(kind, "agent_event");
    assert_eq!(displayed["payload"]["chunk"], original);
    assert_eq!(
        store.read_run("run-stream").unwrap().last().unwrap()["payload"],
        committed["payload"]
    );
    assert!(
        !String::from_utf8(std::fs::read(store.journal_root().join("events.jsonl")).unwrap())
            .unwrap()
            .contains(original)
    );
}
#[test]
fn native_store_observation_delivers_only_durable_order_and_detaches_without_writing() {
    let (_temporary, store) = store();
    for n in 0..2 {
        store
            .append(
                "run-stream",
                "run.checkpointed",
                &json!({"n":n}),
                "2026-10-29T00:00:01.000Z",
            )
            .unwrap();
    }
    let mut stream = native::observe_store(
        store.clone(),
        "run-stream".into(),
        0,
        Arc::new(AtomicBool::new(false)),
        Arc::new(Identity(false)),
    )
    .unwrap();
    for seq in 1..=3 {
        let (kind, event) = frame(&mut stream);
        assert_eq!(kind, "agent_event");
        assert_eq!(event["seq"], seq);
    }
    store
        .append(
            "run-stream",
            "run.finished",
            &json!({}),
            "2026-10-29T00:00:02.000Z",
        )
        .unwrap();
    let (kind, event) = frame(&mut stream);
    assert_eq!(kind, "agent_event");
    assert_eq!(event["seq"], 4);
    let (kind, end) = frame(&mut stream);
    assert_eq!(kind, "observe_end");
    assert_eq!(end["reason"], "settled");
    assert_eq!(end["lastObservedSeq"], 4);
    assert!(matches!(
        stream.recv_timeout(Duration::from_secs(1)).unwrap(),
        StreamRead::Closed
    ));
    drop(stream);
    assert_eq!(store.head_sequence("run-stream").unwrap(), 4);
}
#[test]
fn revoked_observation_emits_error_and_does_not_execute_or_change_run() {
    let (_temporary, store) = store();
    let mut stream = native::observe_store(
        store.clone(),
        "run-stream".into(),
        1,
        Arc::new(AtomicBool::new(false)),
        Arc::new(Identity(true)),
    )
    .unwrap();
    let (kind, data) = frame(&mut stream);
    assert_eq!(kind, "error");
    assert_eq!(data["message"], "codevalanche_agent_run_identity_revoked");
    drop(stream);
    assert_eq!(store.head_sequence("run-stream").unwrap(), 1);
}

#[test]
fn native_lag_range_covers_the_entire_durable_tail_and_drop_releases_only_observer() {
    let (_temporary, store) = store();
    for n in 0..70 {
        store
            .append(
                "run-stream",
                "run.checkpointed",
                &json!({"n":n}),
                "2026-10-29T00:00:01.000Z",
            )
            .unwrap();
    }
    let mut stream = native::observe_store(
        store.clone(),
        "run-stream".into(),
        0,
        Arc::new(AtomicBool::new(false)),
        Arc::new(Identity(false)),
    )
    .unwrap();
    for seq in 1..=63 {
        let (kind, event) = frame(&mut stream);
        assert_eq!(kind, "agent_event");
        assert_eq!(event["seq"], seq);
    }
    let (kind, lag) = frame(&mut stream);
    assert_eq!(kind, "lagged");
    assert_eq!(lag["fromSeq"], 64);
    assert_eq!(lag["toSeq"], 71);
    assert_eq!(lag["count"], 8);
    assert_eq!(lag["recovery"], "durable_replay_required");
    drop(stream);
    let limit = std::time::Instant::now() + Duration::from_secs(3);
    while Arc::strong_count(&store) > 1 {
        assert!(
            std::time::Instant::now() < limit,
            "detached observer retained canonical owner"
        );
        std::thread::sleep(Duration::from_millis(5));
    }
    assert_eq!(store.head_sequence("run-stream").unwrap(), 71);
    let remaining = store
        .read_window_for_wire("run-stream", 63, 64)
        .unwrap()
        .unwrap();
    assert_eq!(remaining.events.len(), 8);
    assert_eq!(remaining.head_sequence, 71);
}

fn two_reader_reconnect() -> Vec<u128> {
    let (_temporary, store) = store();
    let open = |after| {
        native::observe_store(
            store.clone(),
            "run-stream".into(),
            after,
            Arc::new(AtomicBool::new(false)),
            Arc::new(Identity(false)),
        )
        .unwrap()
    };
    let mut first = open(0);
    let mut second = open(0);
    assert_eq!(frame(&mut first).1["seq"], 1);
    assert_eq!(frame(&mut second).1["seq"], 1);

    let now = "2026-10-29T00:00:02.000Z";
    let mut elapsed = Vec::new();
    for seq in 2..=18 {
        if seq == 10 {
            // Rejoin a still productive run from the last delivered cursor.
            drop(second);
            second = open(seq - 1);
        }
        // Let both readers enter their wait after the preceding frame.
        std::thread::sleep(Duration::from_millis(12));
        let kind = if seq == 18 { "run.finished" } else { "run.checkpointed" };
        store.append("run-stream", kind, &json!({}), now).unwrap();
        let published = Instant::now();
        for stream in [&mut first, &mut second] {
            let (name, event) = frame(stream);
            elapsed.push(published.elapsed().as_micros());
            assert_eq!(name, "agent_event");
            assert_eq!(event["seq"], seq);
            assert_eq!(event["kind"], kind);
        }
    }
    for stream in [&mut first, &mut second] {
        let (name, end) = frame(stream);
        assert_eq!(name, "observe_end");
        assert_eq!(end["lastObservedSeq"], 18);
        assert_eq!(end["reason"], "settled");
        assert!(matches!(stream.recv_timeout(Duration::ZERO).unwrap(), StreamRead::Closed));
    }
    assert_eq!(store.head_sequence("run-stream").unwrap(), 18);
    elapsed
}

#[test]
fn committed_events_reach_two_readers_within_five_milliseconds_at_p95() {
    let mut elapsed = two_reader_reconnect();
    elapsed.sort_unstable();
    let p50 = elapsed[elapsed.len().div_ceil(2) - 1];
    let p95 = elapsed[(elapsed.len() * 95).div_ceil(100) - 1];
    eprintln!("B3_OBSERVATION n={} p50_us={p50} p95_us={p95} max_us={}", elapsed.len(), elapsed.last().unwrap());
    assert!(p95 < 5_000, "p95 commit-to-observer latency was {p95} µs");
}
