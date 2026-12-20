use super::*;
use serde_json::json;

const B2_KILL_NOW: &str = "2026-11-05T12:00:00.000Z";

#[test]
fn b2_acknowledgement_helper() {
    let Some(root) = std::env::var_os("B2_WRITER_KILL_ROOT") else {
        return;
    };
    use std::io::Write;

    let writer = WriterClient::open(Path::new(&root), B2_KILL_NOW, "fixture").unwrap();
    // With RUST_TEST_THREADS=1 libtest prints "test ... " without a newline.
    // Start the receipt protocol on its own line so the first ACK is observable.
    writeln!(std::io::stdout().lock()).unwrap();
    for (seq, kind) in [(1, "run.started"), (2, "run.checkpointed"), (3, "run.finished")] {
        let event = json!({"v":1,"runId":"kill_fixture","seq":seq,"ts":B2_KILL_NOW,
            "kind":kind,"payloadV":1,"payload":{}});
        let Admission::Admitted(ticket) = writer.append(event, B2_KILL_NOW.into()) else {
            panic!("the writer did not admit sequence {seq}");
        };
        assert_eq!(ticket.wait().unwrap()["seq"], seq);
        let mut output = std::io::stdout().lock();
        writeln!(output, "B2_DURABLE_ACK {seq}").unwrap();
        output.flush().unwrap();
    }
    loop {
        thread::park();
    }
}

#[test]
fn b2_acknowledged_events_replay_after_abrupt_process_kill() {
    use std::{
        io::BufRead,
        process::{Command, Stdio},
    };

    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("journal");
    let mut child = Command::new(std::env::current_exe().unwrap())
        .args(["--exact", "worker::ack_tests::b2_acknowledgement_helper", "--nocapture"])
        .env("B2_WRITER_KILL_ROOT", &root)
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let output = child.stdout.take().unwrap();
    let (observed, acknowledgements) = mpsc::channel();
    let reader = thread::spawn(move || {
        for line in std::io::BufReader::new(output).lines().map_while(Result::ok) {
            if let Some(seq) = line.strip_prefix("B2_DURABLE_ACK ") {
                observed.send(seq.parse::<u64>().unwrap()).unwrap();
            }
        }
    });
    let seen: Vec<_> = (0..3)
        .map_while(|_| acknowledgements.recv_timeout(Duration::from_secs(10)).ok())
        .collect();
    let killed = child.kill();
    let status = child.wait().unwrap();
    reader.join().unwrap();
    assert_eq!(seen, [1, 2, 3]);
    killed.unwrap();
    assert!(!status.success());

    let (writer, events) =
        WriterClient::open_with_replay(&root, B2_KILL_NOW, "fixture", None).unwrap();
    assert_eq!(writer.last_committed_head().unwrap().document()["eventCount"], 3);
    let replayed: Vec<_> = events.iter().map(|event| event["seq"].as_u64().unwrap()).collect();
    assert_eq!(replayed, seen);
    assert_eq!(events.last().unwrap()["kind"], "run.finished");
}

#[test]
fn n10_t5_a_receipt_cannot_overtake_release_of_its_admission_budget() {
    const NOW: &str = "2026-11-05T12:00:00.000Z";
    let root = tempfile::tempdir().unwrap().keep();
    let writer = Arc::new(WriterClient::open(&root, NOW, "fixture").unwrap());
    let (entered_tx, entered_rx) = mpsc::sync_channel(1);
    let (release_tx, release_rx) = mpsc::sync_channel(1);
    let control = {
        let writer = writer.clone();
        thread::spawn(move || writer.exclusive(move |_| {
            entered_tx.send(()).unwrap();
            release_rx.recv().unwrap();
        }).unwrap())
    };
    entered_rx.recv_timeout(Duration::from_secs(5)).unwrap();
    let ticket = match writer.append(json!({"v":1,"runId":"ack_order","seq":1,"ts":NOW,"kind":"run.started","payloadV":1,"payload":{}}), NOW.into()) {
        Admission::Admitted(ticket) => ticket,
        _ => panic!("empty writer must admit the event"),
    };
    // The worker is gated before this append. Hold the admission-budget lock:
    // it may finish durable I/O, but cannot yet release the event's budget.
    let pending = writer.state.0.lock().unwrap();
    assert_eq!(pending.events, 1);
    let (receipt_tx, receipt_rx) = mpsc::sync_channel(1);
    let receiver = thread::spawn(move || receipt_tx.send(ticket.wait_event()).unwrap());
    release_tx.send(()).unwrap();
    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    while writer.committed.lock().unwrap().as_ref().map_or(true, |head| head.document["eventCount"] != 1) {
        assert!(std::time::Instant::now() < deadline);
        thread::sleep(Duration::from_millis(1));
    }
    let early = receipt_rx.recv_timeout(Duration::from_millis(250));
    let overtook_budget = early.is_ok();
    drop(pending);
    let receipt = early.unwrap_or_else(|_| receipt_rx.recv_timeout(Duration::from_secs(5)).unwrap());
    assert_eq!(receipt.unwrap()["seq"], 1);
    control.join().unwrap();
    receiver.join().unwrap();
    assert!(!overtook_budget, "receipt published while its admission budget was still reserved");
}
