//! CC4 — the versioned contract, exercised against the real binary.
//!
//! Two classes are kept strictly apart, because conflating them is how a
//! terminal host becomes a liability:
//!   - FATAL: session-terminal, host exits non-zero. Version mismatch, missing
//!     handshake, oversized frame.
//!   - ERROR: per-message refusal, session survives. Unknown/dead session, bad
//!     dimensions, bad payload.
//!
//! A dead session answering a write with a *panic* would be neither.

#![cfg(windows)]

mod common;

use std::time::Duration;

use codevalanche_pty_protocol::{
    CAPABILITY_PTY_SESSION, CAPABILITY_PTY_STARTUP_ORDERING, MAX_FRAME_BYTES, PTY_PROTOCOL_VERSION,
};
use common::HostClient;
use serde_json::json;

#[test]
fn a_version_mismatch_is_a_fatal_refusal_not_a_best_effort_session() {
    let mut client = HostClient::start();
    client.send(json!({
        "type": "hello",
        "protocolVersion": PTY_PROTOCOL_VERSION + 1000,
        "client": "from-the-future",
    }));
    let fatal = client.expect_type("fatal", Duration::from_secs(15));
    assert_eq!(fatal["code"], "protocol_version_unsupported");
    assert_eq!(
        client.wait_exit(Duration::from_secs(15)),
        Some(2),
        "a protocol fatal must exit non-zero"
    );
}

#[test]
fn the_handshake_is_mandatory_and_first() {
    let mut client = HostClient::start();
    client.send(json!({ "type": "ping", "id": 1 }));
    let fatal = client.expect_type("fatal", Duration::from_secs(15));
    assert_eq!(fatal["code"], "handshake_required");
    assert_eq!(client.wait_exit(Duration::from_secs(15)), Some(2));
}

#[test]
fn an_oversized_frame_is_refused_rather_than_buffered() {
    let mut client = HostClient::start();
    client.handshake();
    // The budget is enforced DURING the read, so this never becomes a
    // multi-megabyte allocation inside the host.
    let huge = "x".repeat(MAX_FRAME_BYTES + 4096);
    client.send(json!({ "type": "ping", "id": 1, "pad": huge }));
    let fatal = client.expect_type("fatal", Duration::from_secs(20));
    assert_eq!(fatal["code"], "frame_too_large");
    assert_eq!(client.wait_exit(Duration::from_secs(15)), Some(2));
}

#[test]
fn the_handshake_advertises_exactly_the_pty_capability() {
    let mut client = HostClient::start();
    let ack = client.handshake();
    assert_eq!(ack["protocolVersion"], PTY_PROTOCOL_VERSION);
    assert_eq!(
        ack["capabilities"],
        json!([CAPABILITY_PTY_SESSION, CAPABILITY_PTY_STARTUP_ORDERING]),
        "ungranted capabilities must not appear, and granted ones must be named"
    );
}

#[test]
fn opened_precedes_fast_output_and_exit_even_when_the_client_pauses() {
    for (lines, pause_ms) in [(1, 200), (1000, 200), (10000, 3000)] {
        let mut client = HostClient::start();
        let ack = client.handshake();
        assert!(ack["capabilities"]
            .as_array()
            .unwrap()
            .contains(&json!(CAPABILITY_PTY_STARTUP_ORDERING)));
        client.pause_reading();
        client.send(json!({
            "type":"open", "id":1, "command":"cmd.exe",
            "args":["/d","/c",format!("for /L %i in (1,1,{lines}) do @echo H305_OUTPUT_MARKER")],
            "cols":120, "rows":40, "env":common::baseline_child_env(),
        }));
        std::thread::sleep(Duration::from_millis(pause_ms));
        client.resume_reading();
        let first = client.recv(Duration::from_secs(10)).expect("startup reply");
        assert_eq!(
            first["type"], "opened",
            "session bytes cannot race their admission reply: {first}"
        );
        let session_id = first["sessionId"].as_str().unwrap();
        let mut text = String::new();
        loop {
            let frame = client
                .recv(Duration::from_secs(10))
                .expect("output or exit");
            assert_eq!(frame["sessionId"], session_id);
            if frame["type"] == "exited" {
                break;
            }
            assert_eq!(frame["type"], "output");
            assert_eq!(frame["droppedBefore"].as_u64().unwrap_or(0), 0);
            let bytes =
                codevalanche_pty_protocol::base64::decode(frame["dataBase64"].as_str().unwrap())
                    .unwrap();
            text.push_str(&String::from_utf8_lossy(&bytes));
        }
        assert_eq!(
            text.matches("H305_OUTPUT_MARKER").count(),
            lines,
            "last output must precede exit"
        );
        client.drop_stdin();
        assert_eq!(client.wait_exit(Duration::from_secs(5)), Some(0));
    }
}

#[test]
fn pressure_exit_preserves_final_tail_and_closes_delivered_plus_dropped_accounting() {
    let mut client = HostClient::start();
    client.handshake();
    client.pause_reading();
    client.send(json!({"type":"open","id":1,"command":"cmd.exe",
        "args":["/d","/c","(for /L %i in (1,1,100000) do @echo H305_PRESSURE_LINE) & echo H305_FINAL_TAIL"],
        "cols":120,"rows":40,"env":common::baseline_child_env()}));
    std::thread::sleep(Duration::from_secs(3));
    client.resume_reading();
    let opened = client.recv(Duration::from_secs(10)).unwrap();
    assert_eq!(opened["type"], "opened");
    let session_id = opened["sessionId"].as_str().unwrap();
    let mut delivered = 0u64;
    let mut dropped = 0u64;
    let mut tail = String::new();
    loop {
        let frame = client
            .recv(Duration::from_secs(10))
            .expect("finite pressure turn must end");
        if frame["type"] == "exited" {
            break;
        }
        assert_eq!(frame["type"], "output");
        let bytes =
            codevalanche_pty_protocol::base64::decode(frame["dataBase64"].as_str().unwrap())
                .unwrap();
        delivered += bytes.len() as u64;
        dropped += frame["droppedBefore"].as_u64().unwrap_or(0);
        tail.push_str(&String::from_utf8_lossy(&bytes));
        if tail.len() > 65536 {
            tail.drain(..tail.len() - 65536);
        }
    }
    assert!(
        tail.contains("H305_FINAL_TAIL"),
        "final retained tail must precede exit"
    );
    assert_eq!(
        tail.matches("H305_FINAL_TAIL").count(),
        1,
        "the final marker is unique, not repeated in the burst"
    );
    client.send(json!({"type":"stats","id":2,"sessionId":session_id}));
    let stats = client.expect_type("stats_report", Duration::from_secs(5));
    assert_eq!(stats["bufferedBytes"], 0);
    assert_eq!(stats["deliveredBytes"], delivered);
    assert_eq!(stats["droppedBytes"], dropped);
    assert_eq!(stats["totalBytesFromChild"], delivered + dropped);
    println!("pressure receipt: delivered={delivered}, reported_dropped={dropped}, total={}, buffered=0, final_tail=true", stats["totalBytesFromChild"]);
    client.drop_stdin();
    assert_eq!(client.wait_exit(Duration::from_secs(5)), Some(0));
}

#[test]
fn closing_or_killing_a_full_output_pipe_does_not_strand_the_host() {
    for kill in [false, true] {
        let mut client = HostClient::start();
        client.handshake();
        let opened = client.open(
            1,
            "cmd.exe",
            &[
                "/d",
                "/c",
                "for /L %i in (1,1,100000) do @echo H305_CLOSE_PRESSURE",
            ],
            120,
            40,
        );
        client.pause_reading();
        std::thread::sleep(Duration::from_millis(300));
        if kill {
            client.kill_violently();
        } else {
            client.send(json!({"type":"close","id":2,"sessionId":opened["sessionId"]}));
            std::thread::sleep(Duration::from_millis(100));
            client.resume_reading();
            client.expect_type("closed", Duration::from_secs(5));
            client.drop_stdin();
            assert_eq!(client.wait_exit(Duration::from_secs(5)), Some(0));
        }
    }
}

#[test]
fn per_message_refusals_leave_the_session_alive() {
    let mut client = HostClient::start();
    client.handshake();

    client.send(json!({ "type": "not_a_real_message", "id": 7 }));
    let refusal = client.expect_type("error", Duration::from_secs(10));
    assert_eq!(refusal["code"], "unknown_message_type");

    client.send(json!("this is not even an object"));
    let malformed = client.expect_type("error", Duration::from_secs(10));
    assert_eq!(malformed["code"], "malformed_frame");

    client.send(json!({ "type": "write", "id": 8, "sessionId": "ghost", "dataBase64": "aGk=" }));
    let unknown = client.expect_type("error", Duration::from_secs(10));
    assert_eq!(unknown["code"], "unknown_session");
    assert_eq!(unknown["sessionId"], "ghost");

    client.send(json!({ "type": "ping", "id": 9 }));
    assert_eq!(
        client.expect_type("pong", Duration::from_secs(10))["id"],
        9,
        "the transport must survive every per-message refusal above"
    );
}

#[test]
fn absurd_dimensions_are_refused_at_open_and_at_resize() {
    let mut client = HostClient::start();
    client.handshake();

    client.send(json!({
        "type": "open", "id": 1, "command": "cmd.exe", "args": [], "cols": 0, "rows": 24
    }));
    let refusal = client.expect_type("error", Duration::from_secs(15));
    assert_eq!(refusal["code"], "invalid_dimensions");

    let opened = client.open(2, "cmd.exe", &["/k", "rem alive"], 80, 25);
    let session_id = opened["sessionId"].as_str().unwrap().to_string();

    client.send(json!({
        "type": "resize", "id": 3, "sessionId": session_id, "cols": 0, "rows": 24
    }));
    let bad = client.expect_type("error", Duration::from_secs(15));
    assert_eq!(bad["code"], "invalid_dimensions");

    client.send(json!({ "type": "close", "id": 4, "sessionId": session_id }));
    client.expect_type("closed", Duration::from_secs(20));
}

#[test]
fn an_interrupt_is_a_typed_control_operation_not_a_plain_write() {
    let mut client = HostClient::start();
    client.handshake();
    let opened = client.open(1, "cmd.exe", &["/k", "rem alive"], 80, 25);
    let session_id = opened["sessionId"].as_str().unwrap().to_string();

    client.send(json!({
        "type": "interrupt", "id": 2, "sessionId": session_id,
    }));
    let acknowledgement = client.expect_type("ack", Duration::from_secs(15));
    assert_eq!(acknowledgement["id"], 2);

    client.send(json!({ "type": "close", "id": 3, "sessionId": session_id }));
    client.expect_type("closed", Duration::from_secs(20));
}

#[test]
fn writing_and_resizing_a_dead_session_are_typed_refusals_never_panics() {
    let mut client = HostClient::start();
    client.handshake();
    // A child that exits immediately, with a distinctive code so the exit is
    // unambiguously the child's and not a teardown artefact.
    let opened = client.open(1, "cmd.exe", &["/c", "exit 7"], 80, 25);
    let session_id = opened["sessionId"].as_str().unwrap().to_string();

    let exited = client
        .wait_for(Duration::from_secs(45), |frame| frame["type"] == "exited")
        .unwrap_or_else(|seen| {
            panic!(
                "the child never reported exiting; saw {} frames",
                seen.len()
            )
        });
    assert_eq!(exited["sessionId"], session_id.as_str());
    assert_eq!(
        exited["exitCode"], 7,
        "the child's real exit code must survive"
    );

    client.send(json!({
        "type": "write", "id": 2, "sessionId": session_id, "dataBase64": "aGk="
    }));
    let write_refusal = client.expect_type("error", Duration::from_secs(15));
    assert_eq!(write_refusal["code"], "session_not_alive");

    client.send(json!({
        "type": "resize", "id": 3, "sessionId": session_id, "cols": 100, "rows": 40
    }));
    let resize_refusal = client.expect_type("error", Duration::from_secs(15));
    assert_eq!(resize_refusal["code"], "session_not_alive");

    client.send(json!({ "type": "ping", "id": 4 }));
    assert_eq!(
        client.expect_type("pong", Duration::from_secs(10))["id"],
        4,
        "the host must still be running: a dead session is not a dead host"
    );
}

#[test]
fn a_non_base64_payload_is_refused_before_it_reaches_the_shell() {
    let mut client = HostClient::start();
    client.handshake();
    let opened = client.open(1, "cmd.exe", &["/k", "rem alive"], 80, 25);
    let session_id = opened["sessionId"].as_str().unwrap().to_string();

    client.send(json!({
        "type": "write", "id": 2, "sessionId": session_id, "dataBase64": "not base64!!"
    }));
    let refusal = client.expect_type("error", Duration::from_secs(15));
    assert_eq!(refusal["code"], "payload_not_base64");

    client.send(json!({ "type": "close", "id": 3, "sessionId": session_id }));
    client.expect_type("closed", Duration::from_secs(20));
}

#[test]
fn a_command_that_cannot_be_spawned_is_a_typed_refusal() {
    let mut client = HostClient::start();
    client.handshake();
    client.send(json!({
        "type": "open", "id": 1,
        "command": "this-executable-does-not-exist-9f3a.exe",
        "args": [], "cols": 80, "rows": 25
    }));
    let refusal = client.expect_type("error", Duration::from_secs(20));
    assert_eq!(refusal["code"], "spawn_failed");

    client.send(json!({ "type": "ping", "id": 2 }));
    assert_eq!(client.expect_type("pong", Duration::from_secs(10))["id"], 2);
}
