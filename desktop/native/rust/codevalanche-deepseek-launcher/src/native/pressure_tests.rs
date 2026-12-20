use super::*;
use std::sync::atomic::AtomicUsize;

fn agent() -> NativeAgent {
    NativeAgent::start(NativeConfig {
        base_url: String::new(),
        token: String::new(),
        model: "fixture".into(),
        permission_mode: String::new(),
        sessions_root: PathBuf::new(),
        helper: PathBuf::new(),
        tool_env: BTreeMap::new(),
    })
}

#[test]
fn native_pressure_pauses_flood_then_drains_text_and_terminal() {
    let mut agent = agent();
    let progress = Arc::new(AtomicUsize::new(0));
    let sent = progress.clone();
    let shared = agent.shared.clone();
    // A JSON envelope around 256 KiB takes one more packet than the text alone.
    let packets = (256 * 1024) / OUTPUT_CHUNK + 1;
    let complete = OUTPUT_FRAMES / packets;
    assert!((8..=16).contains(&complete));
    let (filled, paused) = mpsc::channel();
    let producer = std::thread::spawn(move || {
        let text = "🌙".repeat(65536);
        for n in 0..128 {
            shared.send(&json!({"n":n,"text":text}));
            if sent.fetch_add(1, Ordering::Release) + 1 == complete {
                filled.send(()).unwrap();
            }
        }
        shared.reply(&json!(1), json!({"stopReason":"end_turn"}));
    });
    let started = Instant::now();
    paused.recv_timeout(Duration::from_secs(10)).expect("output never reached the last complete frame");
    // The following frame cannot fit. Wait until the writer owns the output lock.
    while agent.shared.out.try_lock().is_ok() {
        assert!(started.elapsed() < Duration::from_secs(10), "writer did not start the overflowing frame");
        std::thread::yield_now();
    }
    let held = progress.load(Ordering::Acquire);
    assert_eq!(held, complete, "a further whole frame escaped the output budget");
    eprintln!("completed while paused={held} x 256 KiB");
    let mut frame = Vec::new();
    let mut count = 0;
    while count <= 128 {
        let ProcessEvent::Stdout(data) = agent.recv_timeout(Duration::from_secs(10)).unwrap()
        else {
            panic!("unexpected event")
        };
        frame.extend(data);
        if frame.last() == Some(&b'\n') {
            let item: Value = serde_json::from_slice(&frame).unwrap();
            if count == 128 {
                assert_eq!(item["result"]["stopReason"], "end_turn");
            } else {
                assert_eq!(item["n"], count);
                assert!(item["text"] == "🌙".repeat(65536));
            }
            count += 1;
            frame.clear();
        }
    }
    producer.join().unwrap();
    assert!(agent.stop_and_drain().unwrap().is_empty());
    assert!(held <= 16);
}

#[test]
fn native_pressure_stop_bypasses_a_full_dispatcher_and_drains_its_tail() {
    let mut agent = agent();
    let mut accepted = 0;
    // Each initialize produces one packet. Fill both queues and the one
    // request held by the dispatcher, retrying only refused input.
    let full = INPUT_FRAMES + OUTPUT_FRAMES + 1;
    let filling = Instant::now();
    loop {
        let frame = format!("{{\"id\":{accepted},\"method\":\"initialize\"}}\n");
        match agent.write(frame.as_bytes()) {
            Ok(()) => {
                accepted += 1;
                assert!(accepted <= 97, "dispatcher admitted more than 97 requests");
            }
            Err(e) if e.kind() == io::ErrorKind::WouldBlock && accepted == full => break,
            Err(e) if e.kind() == io::ErrorKind::WouldBlock => {
                assert!(filling.elapsed() < Duration::from_secs(10), "dispatcher stalled at {accepted}/{full}");
                std::thread::yield_now();
            }
            other => panic!("unexpected {other:?}"),
        }
    }
    let started = Instant::now();
    agent.write(b"{\"method\":\"session/cancel\"}\n").unwrap();
    let cancelled = agent.shared.cancel.load(Ordering::Acquire);
    let tail = agent.stop_and_drain().unwrap();
    eprintln!(
        "accepted={accepted}, tail={}, stop={:?}",
        tail.len(),
        started.elapsed()
    );
    assert!(started.elapsed() < Duration::from_secs(1));
    assert!(accepted <= 97 && cancelled);
    for (n, event) in tail.iter().enumerate() {
        let ProcessEvent::Stdout(bytes) = event else {
            panic!("unexpected frame")
        };
        let frame: Value = serde_json::from_slice(bytes).unwrap();
        assert_eq!(frame["id"], n);
    }
}

#[test]
fn native_pressure_rejects_unterminated_giant_before_growth() {
    let mut agent = agent();
    for _ in 0..16 {
        agent.write(&vec![b'a'; 1024 * 1024]).unwrap();
    }
    let failure = agent.write(b"b").unwrap_err();
    assert_eq!(failure.kind(), io::ErrorKind::InvalidData);
    assert!(agent.partial.is_empty());
}

#[test]
fn native_pressure_one_large_frame_is_chunked_before_the_reader_catches_up() {
    const TEXT: usize = 12 * 1024 * 1024;
    let mut agent = agent();
    let shared = agent.shared.clone();
    let writer = std::thread::spawn(move || {
        let mut frame = json!({});
        frame["text"] = Value::String("x".repeat(TEXT));
        shared.send(&frame);
        shared.reply(&json!(1), json!({"stopReason":"end_turn"}));
    });
    let mut offset = 0;
    let mut pieces = 0;
    loop {
        let ProcessEvent::Stdout(data) = agent.recv_timeout(Duration::from_secs(10)).unwrap()
        else {
            panic!("expected stdout")
        };
        if pieces == 0 {
            // Even after the first packet is read the remaining payload cannot fit.
            assert!(TEXT - data.len() > OUTPUT_FRAMES * OUTPUT_CHUNK);
            assert!(matches!(agent.shared.out.try_lock(), Err(std::sync::TryLockError::WouldBlock)),
                "writer released the frame lock before the reader caught up");
            assert!(!writer.is_finished());
        }
        let first = b"{\"text\":\"";
        let last = b"\"}\n";
        assert!(data.len() <= OUTPUT_CHUNK && data.capacity() <= OUTPUT_CHUNK);
        let final_piece = data.ends_with(b"\n");
        let body = if pieces == 0 {
            data.strip_prefix(first).unwrap()
        } else {
            data.as_slice()
        };
        let body = if final_piece {
            body.strip_suffix(last).unwrap()
        } else {
            body
        };
        assert!(body.iter().all(|c| *c == b'x'));
        offset += body.len();
        pieces += 1;
        if final_piece {
            break;
        }
    }
    assert_eq!(offset, TEXT);
    let ProcessEvent::Stdout(end) = agent.recv_timeout(Duration::from_secs(10)).unwrap() else {
        panic!("missing terminal")
    };
    assert_eq!(
        serde_json::from_slice::<Value>(&end).unwrap()["result"]["stopReason"],
        "end_turn"
    );
    writer.join().unwrap();
    assert!(agent.stop_and_drain().unwrap().is_empty());
    eprintln!("single_frame={offset} pieces={pieces}");
}
