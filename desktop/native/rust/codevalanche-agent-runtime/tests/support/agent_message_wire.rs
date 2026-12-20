use serde_json::Value;
use std::{
    io::Write,
    path::Path,
    process::{Command, Stdio},
};

pub fn studio_peer(mode: &str, message: &Value) -> Vec<u8> {
    let peer = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../../../tests/contracts/agent-message-wire-peer.mts");
    let mut process = Command::new("node")
        .arg(peer)
        .arg(mode)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("Node for the Studio contract probe");
    process
        .stdin
        .take()
        .unwrap()
        .write_all(message.to_string().as_bytes())
        .unwrap();
    let output = process.wait_with_output().unwrap();
    assert!(
        output.status.success(),
        "{mode}: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    output.stdout
}

pub fn contract() -> Value {
    serde_json::from_str(include_str!("../../src/http/message_contract.json")).unwrap()
}

pub fn assert_payload(path: &str, schema: &Value, payload: &Value) {
    assert!(schema.is_object(), "{path}: schema missing");
    if let Err(error) = codevalanche_projects::studio::history::parse_schema(schema, payload) {
        panic!("{path}: {error}");
    }
}
