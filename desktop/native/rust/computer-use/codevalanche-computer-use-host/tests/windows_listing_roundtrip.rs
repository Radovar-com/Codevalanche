#![cfg_attr(
    windows,
    expect(
        clippy::expect_used,
        clippy::unwrap_used,
        reason = "Test fixtures deliberately fail fast on setup errors."
    )
)]
#![cfg(windows)]
//! The real desktop, listed through the same NDJSON path the app uses, and
//! every answer line read back the way the app reads it. A window the app
//! cannot read back must never sink the whole list.

use codevalanche_computer_use_host::{
    run_ndjson, ComputerUseGrantStore, ComputerUseHost, WindowsBackend,
};
use codevalanche_computer_use_protocol::{
    ComputerUseResponse, ResponseEnvelope, PROTOCOL_VERSION,
};
use std::io::Cursor;

mod support;

fn request(id: &str, request: serde_json::Value) -> Vec<u8> {
    let mut line = serde_json::to_vec(&serde_json::json!({
        "protocolVersion": PROTOCOL_VERSION,
        "requestId": id,
        "runId": "listing-roundtrip-run",
        "turnId": "listing-roundtrip-turn",
        "request": request,
    }))
    .unwrap();
    line.push(b'\n');
    line
}

#[test]
fn real_desktop_listing_round_trips_every_frame() {
    if support::ran_in_own_process("real_desktop_listing_round_trips_every_frame") {
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let backend = WindowsBackend::new().expect("Windows backend initializes");
    let port = backend.control_port();
    let store = ComputerUseGrantStore::load(dir.path().join("grants.json")).unwrap();
    let mut host = ComputerUseHost::new(backend, store)
        .with_lease_root(dir.path().join("leases"))
        .with_control_port(port);
    let mut input = Vec::new();
    input.extend(request("hello", serde_json::json!({"type": "hello"})));
    input.extend(request("apps", serde_json::json!({"type": "list_apps"})));
    input.extend(request(
        "windows",
        serde_json::json!({"type": "list_windows", "appId": null}),
    ));
    let mut output = Vec::new();
    run_ndjson(Cursor::new(input), &mut output, &mut host).expect("dispatch runs");
    let mut failures = Vec::new();
    let mut answered = Vec::new();
    for line in output.split(|b| *b == b'\n').filter(|l| !l.is_empty()) {
        match serde_json::from_slice::<ResponseEnvelope>(line) {
            Ok(frame) => {
                if let ComputerUseResponse::Error { error } = &frame.response {
                    failures.push(format!("{}: host error {error:?}", frame.request_id));
                }
                if let ComputerUseResponse::Apps { apps } = &frame.response {
                    for app in apps {
                        println!(
                            "app {} {:?} windows={}",
                            app.id,
                            app.display_name,
                            app.windows.len()
                        );
                    }
                }
                answered.push(frame.request_id);
            }
            Err(error) => {
                let text = String::from_utf8_lossy(line);
                let column = error.column().saturating_sub(1);
                let start = column.saturating_sub(300);
                let fragment: String = text.chars().skip(start).take(400).collect();
                failures.push(format!("unreadable frame: {error}\n  near: {fragment}"));
            }
        }
    }
    assert!(failures.is_empty(), "{}", failures.join("\n"));
    assert_eq!(answered, ["hello", "apps", "windows"]);
}
