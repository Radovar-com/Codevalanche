//! CC3 — output is bounded. An infinitely chatty child, driving a client that
//! has STOPPED READING, must not grow the host without limit.
//!
//! The backpressure here is real, not simulated: the harness stops calling
//! `read` on the host's stdout, the OS pipe fills, the host's emitter blocks in
//! `write`, and the only thing standing between the child and unbounded memory
//! is the ring's capacity. The numbers are then read back off the wire.

#![cfg(windows)]

mod common;

use std::io::Write;
use std::time::{Duration, Instant};

use common::{baseline_child_env, HostClient};
use codevalanche_pty_protocol::MAX_SESSION_BUFFER_BYTES;
use serde_json::json;

const FIREHOSE_ENV: &str = "CODEVALANCHE_OUTPUT_BOUND_FIREHOSE";
const FIREHOSE_ENV_VALUE: &str = "enabled-by-parent-test";

/// Opens this integration test binary as the child: it re-runs only the
/// calling test, which sees `FIREHOSE_ENV` and writes directly to stdout.
/// Unlike a `cmd.exe` loop, this is not dependent on shell interpretation
/// speed, but it still traverses the real ConPTY, host reader, bounded ring,
/// and host stdout pipe.
fn open_firehose(client: &mut HostClient, id: u64) -> serde_json::Value {
    let fixture = std::env::current_exe().expect("the integration-test executable is available");
    let fixture = fixture
        .to_str()
        .expect("the integration-test executable path is valid UTF-8");
    let test = std::thread::current().name().expect("libtest names each test thread").to_owned();
    let mut env = baseline_child_env();
    env.push((FIREHOSE_ENV.to_string(), FIREHOSE_ENV_VALUE.to_string()));
    client.open_with_env(
        id,
        fixture,
        &["--exact", &test, "--nocapture"],
        120,
        30,
        &env,
    )
}

/// A real child producer for the pressure assertions below. Each pressure
/// test calls this first; it takes over only when `open_firehose` started this
/// test binary inside the pseudoconsole, and then never returns.
fn firehose_if_spawned() {
    if std::env::var(FIREHOSE_ENV).as_deref() != Ok(FIREHOSE_ENV_VALUE) {
        return;
    }

    let block = [b'X'; 64 * 1024];
    let stdout = std::io::stdout();
    let mut stdout = stdout.lock();
    loop {
        stdout
            .write_all(&block)
            .expect("the ConPTY child stdout remains writable until the host closes it");
        stdout.flush().expect("the ConPTY child stdout flushes");
    }
}

#[test]
fn a_chatty_child_cannot_grow_the_host_without_limit() {
    firehose_if_spawned();
    let mut client = HostClient::start();
    client.handshake();
    let opened = open_firehose(&mut client, 1);
    let session_id = opened["sessionId"].as_str().expect("sessionId").to_string();
    let baseline_working_set = client.working_set_bytes();

    // The client stops reading. Everything after this point is the host
    // absorbing a firehose with nowhere to put it.
    client.pause_reading();
    std::thread::sleep(Duration::from_secs(8));
    let stalled_working_set = client.working_set_bytes();
    client.resume_reading();

    // Poll until the child has actually produced a meaningful volume, so the
    // assertions below are made against pressure and not against a warm-up.
    let deadline = Instant::now() + Duration::from_secs(90);
    let mut report = None;
    let mut request_id = 100u64;
    while Instant::now() < deadline {
        request_id += 1;
        client.send(json!({ "type": "stats", "id": request_id, "sessionId": session_id }));
        let frame = client
            .wait_for(Duration::from_secs(30), |frame| {
                frame["type"] == "stats_report"
            })
            .unwrap_or_else(|seen| panic!("stats never answered; saw {} frames", seen.len()));
        let total = frame["totalBytesFromChild"].as_u64().unwrap_or(0);
        let dropped = frame["droppedBytes"].as_u64().unwrap_or(0);
        if total > 2_000_000 && dropped > 0 {
            report = Some(frame);
            break;
        }
        report = Some(frame);
        std::thread::sleep(Duration::from_millis(200));
    }
    let report = report.expect("at least one stats report");

    let total = report["totalBytesFromChild"].as_u64().unwrap();
    let delivered = report["deliveredBytes"].as_u64().unwrap();
    let dropped = report["droppedBytes"].as_u64().unwrap();
    let buffered = report["bufferedBytes"].as_u64().unwrap();
    let peak = report["peakBufferedBytes"].as_u64().unwrap();
    let capacity = report["bufferCapacityBytes"].as_u64().unwrap();

    println!("BOUND EVIDENCE");
    println!("  totalBytesFromChild = {total}");
    println!("  deliveredBytes      = {delivered}");
    println!("  droppedBytes        = {dropped}");
    println!("  bufferedBytes       = {buffered}");
    println!("  peakBufferedBytes   = {peak}");
    println!("  bufferCapacityBytes = {capacity}");
    println!("  host workingSet before stall = {baseline_working_set:?}");
    println!("  host workingSet after  stall = {stalled_working_set:?}");

    assert_eq!(
        capacity, MAX_SESSION_BUFFER_BYTES as u64,
        "the capacity reported on the wire must be the compiled-in bound"
    );
    assert!(
        total > 2_000_000,
        "the child was not chatty enough to prove anything: {total} bytes"
    );
    assert!(
        dropped > 0,
        "nothing was ever dropped, so the bound was never reached and this test \
         demonstrated no bound at all (total={total}, delivered={delivered})"
    );
    assert!(
        peak <= capacity,
        "buffered {peak} bytes exceeded the {capacity}-byte bound"
    );
    assert!(
        buffered <= capacity,
        "in-flight {buffered} bytes exceeded the {capacity}-byte bound"
    );
    assert_eq!(
        delivered + dropped + buffered,
        total,
        "every byte must be delivered, confessed, or accounted for in the \
         bounded backlog — an unexplained gap would mean silent loss"
    );

    if let (Some(before), Some(after)) = (baseline_working_set, stalled_working_set) {
        // Generous: this is a smoke check that memory did not track the
        // multi-megabyte firehose, not a precise allocator assertion.
        assert!(
            after < before + 64 * 1024 * 1024,
            "host working set grew from {before} to {after} while stalled"
        );
    }

    client.send(json!({ "type": "close", "id": 900, "sessionId": session_id }));
    client.expect_type("closed", Duration::from_secs(30));
}

#[test]
fn dropped_bytes_are_confessed_on_the_wire_not_hidden() {
    firehose_if_spawned();
    let mut client = HostClient::start();
    client.handshake();
    let opened = open_firehose(&mut client, 1);
    let session_id = opened["sessionId"].as_str().expect("sessionId").to_string();

    client.pause_reading();
    std::thread::sleep(Duration::from_secs(8));
    client.resume_reading();

    // The FIRST output frame after the stall must carry a non-zero
    // `droppedBefore`: a client that trusts the stream has to be told there is
    // a hole in it, or it will render a lie.
    let confessed = client
        .wait_for(Duration::from_secs(60), |frame| {
            frame["type"] == "output" && frame["droppedBefore"].as_u64().unwrap_or(0) > 0
        })
        .unwrap_or_else(|seen| {
            panic!(
                "no output frame ever admitted a gap; saw {} frames",
                seen.len()
            )
        });
    println!(
        "GAP CONFESSED: seq={} droppedBefore={}",
        confessed["seq"], confessed["droppedBefore"]
    );
    assert!(confessed["droppedBefore"].as_u64().unwrap() > 0);

    client.send(json!({ "type": "close", "id": 900, "sessionId": session_id }));
    client.expect_type("closed", Duration::from_secs(30));
}
