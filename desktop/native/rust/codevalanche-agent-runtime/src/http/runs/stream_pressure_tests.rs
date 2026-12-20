use super::*;
use crate::JournalConfig;
use std::time::Instant;

struct Current;
impl ObservationIdentity for Current {
    fn revoked(&self) -> bool {
        false
    }
}

fn pair(store: Arc<RuntimeStore>, run: &str) -> (ExecutionPort, ExecutionStream) {
    let shared = Arc::new(Shared::new(store.run_wakes.subscribe(run)));
    let (sender, receiver) = mpsc::sync_channel(protocol::HIGH_WATER_MARK);
    let port = ExecutionPort {
        store,
        run_id: run.into(),
        sender,
        shared: shared.clone(),
        cancelled: Arc::new(AtomicBool::new(false)),
        identity: Arc::new(Current),
        clock: Arc::new(RealClock),
        head: 1,
        started_at: None,
        events: HashMap::new(),
        send_decisions_after: None,
        send_decisions: None,
        send_state: SendState::default(),
    };
    (
        port,
        ExecutionStream {
            first_frame: None,
            identity: Arc::new(Current),
            receiver,
            shared,
        },
    )
}

// Observe the producer's interruption checks without consuming a frame.
// A full queue is checked both on entry to backpressure and inside the wait.
struct FullQueue(Arc<Shared>, usize, mpsc::SyncSender<usize>);
impl ObservationIdentity for FullQueue {
    fn revoked(&self) -> bool {
        let queued = self.0.queued.load(Ordering::Acquire);
        if queued >= self.1 {
            let _ = self.2.try_send(queued);
        }
        false
    }
}

fn observe_full(port: &mut ExecutionPort, limit: usize) -> impl FnOnce() {
    let (tx, rx) = mpsc::sync_channel(2);
    port.identity = Arc::new(FullQueue(port.shared.clone(), limit, tx));
    move || {
        let start = Instant::now();
        for phase in ["reached capacity", "blocked at capacity"] {
            let queued = rx.recv_timeout(WAIT.saturating_sub(start.elapsed()))
                .unwrap_or_else(|e| panic!("writer never {phase} ({limit} frames): {e}"));
            assert_eq!(queued, limit, "producer exceeded the queue budget");
        }
    }
}

const MIB: usize = 1024 * 1024;
const WAIT: Duration = Duration::from_secs(10);

fn fixture() -> (tempfile::TempDir, Arc<RuntimeStore>) {
    let tmp = tempfile::tempdir().unwrap();
    let store = RuntimeStore::open(JournalConfig {
        root_dir: tmp.path().join("journal"),
        owner_id: "stream-test".into(),
        external_key: None,
        created_at: "2026-11-29T00:00:00.000Z".into(),
    })
    .unwrap();
    (tmp, store)
}

#[test]
fn sse_pressure_keeps_a_slow_viewer_bounded_and_ordered() {
    let (_tmp, store) = fixture();
    let (mut port, mut stream) = pair(store.clone(), "slow");
    let (mut neighbor, mut fast) = pair(store, "neighbor");
    let wait_full = observe_full(&mut port, 8);
    let producer = std::thread::spawn(move || {
        for i in 0..64 {
            port.write(vec![i; MIB]).unwrap();
        }
        port.write(b"event: final_response\ndata: {}\n\n".to_vec())
            .unwrap();
    });
    wait_full();
    let held = stream.shared.queued.load(Ordering::Acquire);
    let other = Instant::now();
    for i in 0..100 {
        neighbor.write(vec![i]).unwrap();
        assert!(matches!(fast.recv_timeout(WAIT).unwrap(), StreamRead::Frame(b) if b == [i]));
    }
    eprintln!("paused={held} MiB, neighbor_100={:?}", other.elapsed());
    assert!(other.elapsed() < Duration::from_secs(1));
    for i in 0..64 {
        let StreamRead::Frame(bytes) = stream.recv_timeout(WAIT).unwrap() else {
            panic!("missing {i}")
        };
        assert_eq!(bytes, vec![i; MIB]);
    }
    assert!(
        matches!(stream.recv_timeout(WAIT).unwrap(), StreamRead::Frame(b) if b == b"event: final_response\ndata: {}\n\n")
    );
    assert!(matches!(
        stream.recv_timeout(WAIT).unwrap(),
        StreamRead::Closed
    ));
    producer.join().unwrap();
    assert!(held <= 8, "paused viewer held {held} MiB");
}

#[test]
fn sse_pressure_abandon_or_cancel_releases_blocked_writer() {
    let (_tmp, store) = fixture();
    for drop_viewer in [true, false] {
        let (mut port, stream) = pair(store.clone(), "gone");
        let cancelled = port.cancelled.clone();
        let wait_full = observe_full(&mut port, 32);
        let (done, stopped) = mpsc::channel();
        let writer = std::thread::spawn(move || {
            for _ in 0..65 {
                port.write(vec![1; 256 * 1024]).unwrap();
                if port.client_gone() {
                    break;
                }
            }
            done.send(()).unwrap();
        });
        wait_full();
        assert!(!writer.is_finished(), "queue did not block the writer");
        let stop = Instant::now();
        if drop_viewer {
            drop(stream);
        } else {
            cancelled.store(true, Ordering::Release);
        }
        stopped.recv_timeout(Duration::from_secs(1).saturating_sub(stop.elapsed()))
            .unwrap_or_else(|e| panic!("writer did not stop (drop={drop_viewer}): {e}"));
        writer.join().unwrap();
        eprintln!("drop={drop_viewer} stop={:?}", stop.elapsed());
        assert!(stop.elapsed() < Duration::from_secs(1));
    }
}

#[test]
fn sse_pressure_streams_oversized_utf8_in_order_before_terminal() {
    let (_tmp, store) = fixture();
    let (mut port, mut stream) = pair(store, "unicode");
    let payload = format!("event: agent_event\ndata: x{}\n\n", "🌙".repeat(4 * MIB));
    let expected = payload.clone() + "event: final_response\ndata: {}\n\n";
    let producer = std::thread::spawn(move || {
        port.write(payload.into_bytes()).unwrap();
        port.write(b"event: final_response\ndata: {}\n\n".to_vec())
            .unwrap();
    });
    let mut actual = String::new();
    loop {
        match stream.recv_timeout(WAIT).unwrap() {
            StreamRead::Frame(part) => {
                assert!(part.len() <= 8 * MIB);
                actual.push_str(std::str::from_utf8(&part).unwrap());
            }
            StreamRead::Pending => panic!("stalled"),
            StreamRead::Closed => break,
        }
    }
    producer.join().unwrap();
    assert!(actual == expected);
}

#[test]
fn sse_pressure_releases_prefetch_before_idle_and_skips_detached_suffix() {
    let (_tmp, store) = fixture();
    let (mut port, mut stream) = pair(store, "prefetch");
    let mut deliveries = Vec::new();
    for seq in 1..=16 {
        let header = json!({"runId":"prefetch", "seq":seq, "kind":"run.checkpointed"});
        let mut value = header.clone();
        value["payload"] = json!({"text":"x".repeat(MIB / 4)});
        port.events.insert(seq, WireEvent::new(value, Default::default()));
        deliveries.push(json!({"type":"event", "event":header}));
    }
    let projection = json!({"deliveries":deliveries});
    port.deliver(&projection).unwrap();
    for seq in 1..=16 {
        let StreamRead::Frame(bytes) = stream.recv_timeout(WAIT).unwrap() else { panic!() };
        let frame = std::str::from_utf8(&bytes).unwrap();
        let data = frame.strip_prefix("event: agent_event\ndata: ").unwrap();
        let event: Value = serde_json::from_str(data).unwrap();
        assert_eq!(event["seq"], seq);
        assert_eq!(event["payload"]["text"].as_str().unwrap().len(), MIB / 4);
    }
    let held = port.events.len() * MIB / 4;
    eprintln!("retained_payload_after_drain={held}");
    // Encoding even one item now fails. A detached viewer must not try.
    port.events.clear();
    drop(stream);
    let detached = port.deliver(&projection);
    assert_eq!((held, detached.is_ok()), (0, true));
}
