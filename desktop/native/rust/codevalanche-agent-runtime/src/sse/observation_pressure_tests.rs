use super::*;
use crate::JournalConfig;

struct Identity(AtomicBool);
impl ObservationIdentity for Identity {
    fn revoked(&self) -> bool {
        self.0.load(Ordering::Acquire)
    }
}

fn pair() -> (
    tempfile::TempDir,
    StorePort,
    ObservationStream,
    Arc<Identity>,
) {
    let dir = tempfile::tempdir().unwrap();
    let store = RuntimeStore::open(JournalConfig {
        root_dir: dir.path().join("journal"),
        owner_id: "observer-test".into(),
        external_key: None,
        created_at: "2026-12-12T00:00:00.000Z".into(),
    })
    .unwrap();
    let state = Arc::new(QueueState {
        queued: AtomicUsize::new(0),
        pressure: Default::default(),
        detached: AtomicBool::new(false),
        ending: Mutex::new(None),
        subscription: store.run_wakes.subscribe("synthetic"),
    });
    let (sender, receiver) = mpsc::sync_channel(protocol::HIGH_WATER_MARK);
    let identity = Arc::new(Identity(AtomicBool::new(false)));
    let port = StorePort {
        store,
        run_id: "synthetic".into(),
        sender,
        state: state.clone(),
        cancelled: Arc::new(AtomicBool::new(false)),
        identity: identity.clone(),
        clock: Arc::new(RealClock),
        started: Instant::now(),
        last_queued: 0,
        settled: true,
        head: 2,
        started_at: None,
        events: HashMap::new(),
    };
    (
        dir,
        port,
        ObservationStream {
            receiver,
            state,
            partial: Vec::new(),
        },
        identity,
    )
}

fn next(stream: &mut ObservationStream) -> Vec<u8> {
    match stream.recv_timeout(Duration::from_secs(10)).unwrap() {
        StreamRead::Frame(bytes) => bytes,
        _ => panic!("missing frame"),
    }
}

#[test]
fn indexed_event_errors_preserve_the_window_until_release() {
    let (_dir, mut port, _stream, _) = pair();
    assert_eq!(
        port.heartbeat_events("synthetic").unwrap(),
        vec![json!({"kind":"run.started","ts":null}), json!({"seq":2})]
    );
    let event = json!({"seq":2,"kind":"run.checkpointed","payload":{"text":"ț"}});
    port.events.insert(2, WireEvent::new(event.clone(), Default::default()));
    for (header, code) in [
        (json!({}), "native_stream_cursor_invalid"),
        (json!({"seq":"2"}), "native_stream_cursor_invalid"),
        (json!({"seq":-1}), "native_stream_cursor_invalid"),
        (json!({"seq":1}), "native_stream_event_unavailable"),
    ] {
        let error = port.encode_event(&header).unwrap_err();
        assert_eq!(error.status, 500);
        assert_eq!(error.code, code);
        assert_eq!(error.message, code);
    }
    let header = json!({"seq":2,"payload":"untrusted"});
    let encoded = port.encode_event(&header).unwrap();
    assert_eq!(serde_json::from_str::<Value>(&encoded).unwrap(), event);
    assert_eq!(port.encode_event(&header).unwrap(), encoded);
    port.release_window();
    assert_eq!(port.encode_event(&header).unwrap_err().code, "native_stream_event_unavailable");
}

#[test]
fn sse_pressure_renewal_uses_last_queued_event_not_planned_head() {
    let (_dir, mut port, mut stream, _) = pair();
    for seq in 1..=2 {
        let header = json!({"runId":"synthetic","seq":seq,"kind":"run.checkpointed"});
        port.events
            .insert(seq, WireEvent::new(header.clone(), Default::default()));
        if seq == 2 {
            port.started -= Duration::from_millis(pump::OBSERVATION_MAX_MS);
        }
        port.write_event(&header).unwrap();
    }
    // A terminal window was planned through 2, but the second write expired.
    let state = pump::observe(&mut port, "synthetic", 2).unwrap();
    drop(port);
    assert!(next(&mut stream).starts_with(b"event: agent_event\n"));
    let end = String::from_utf8(next(&mut stream)).unwrap();
    let data: Value =
        serde_json::from_str(end.strip_prefix("event: observe_end\ndata: ").unwrap()).unwrap();
    eprintln!("renewal={data}");
    assert_eq!(data["lastObservedSeq"], 1);
    assert_eq!(state["lastObservedSeq"], 1);
    assert_eq!(data["reason"], "renew");
}

#[test]
fn sse_pressure_revocation_does_not_splice_error_into_partial_json() {
    // The writer rechecks identity between chunks, before it can enqueue the tail.
    struct MidFrame(Arc<QueueState>, Arc<Identity>, mpsc::SyncSender<()>);
    impl ObservationIdentity for MidFrame {
        fn revoked(&self) -> bool {
            if self.0.queued.load(Ordering::Acquire) > 0 {
                let _ = self.2.try_send(());
            }
            self.1.revoked()
        }
    }
    let (_dir, mut port, mut stream, identity) = pair();
    let (sent, partial) = mpsc::sync_channel(1);
    port.identity = Arc::new(MidFrame(port.state.clone(), identity.clone(), sent));
    let writer = std::thread::spawn(move || {
        port.write(protocol::frame(
            "agent_event",
            &"x".repeat(10 * 1024 * 1024),
        ))
        .unwrap();
        pump::observe(&mut port, "synthetic", 0).unwrap();
    });
    partial.recv_timeout(Duration::from_secs(10))
        .expect("writer never published the first chunk");
    assert_eq!(stream.state.queued.load(Ordering::Acquire), 1);
    identity.0.store(true, Ordering::Release);
    stream.state.subscription.wake.notify();
    writer.join().unwrap();
    let bytes = next(&mut stream);
    eprintln!("first_visible_bytes={}", bytes.len());
    assert!(bytes.starts_with(b"event: error\n"));
    assert!(matches!(
        stream.recv_timeout(Duration::ZERO).unwrap(),
        StreamRead::Closed
    ));
}

#[test]
fn sse_pressure_observer_completes_one_large_event_before_ending() {
    let (_dir, mut port, mut stream, _) = pair();
    let writer = std::thread::spawn(move || {
        let header = json!({"runId":"synthetic","seq":1,"kind":"run.checkpointed"});
        let mut value = header.clone();
        value["text"] = json!("🍒".repeat(2 * 1024 * 1024 + 1));
        port.events
            .insert(1, WireEvent::new(value, Default::default()));
        port.write_event(&header).unwrap();
        assert!(port.events.is_empty());
        pump::observe(&mut port, "synthetic", 1).unwrap();
    });
    let text = String::from_utf8(next(&mut stream)).unwrap();
    let data: Value =
        serde_json::from_str(text.strip_prefix("event: agent_event\ndata: ").unwrap()).unwrap();
    assert!(data["text"].as_str().unwrap() == "🍒".repeat(2 * 1024 * 1024 + 1));
    let end = String::from_utf8(next(&mut stream)).unwrap();
    let data: Value =
        serde_json::from_str(end.strip_prefix("event: observe_end\ndata: ").unwrap()).unwrap();
    assert_eq!(data["lastObservedSeq"], 1);
    assert_eq!(data["reason"], "settled");
    writer.join().unwrap();
}

#[test]
fn sse_pressure_replay_notification_advances_renewal_cursor() {
    let (_dir, mut port, mut stream, _) = pair();
    port.write(protocol::frame("lagged", r#"{"fromSeq":1,"toSeq":2}"#))
        .unwrap();
    pump::observe(&mut port, "synthetic", 2).unwrap();
    drop(port);
    assert!(next(&mut stream).starts_with(b"event: lagged\n"));
    let end = String::from_utf8(next(&mut stream)).unwrap();
    let data: Value =
        serde_json::from_str(end.strip_prefix("event: observe_end\ndata: ").unwrap()).unwrap();
    assert_eq!(data["lastObservedSeq"], 2);
    assert_eq!(data["reason"], "settled");
}
