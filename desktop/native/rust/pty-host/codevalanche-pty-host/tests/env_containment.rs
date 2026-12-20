//! CC-ENV — the environment gate, proven against a live shell.
//!
//! The claim under test: a session's child receives EXACTLY the environment
//! the `open` declared — the empty list is an EMPTY environment, and a value
//! the HOST holds but the declaration does not name is invisible to the child.
//!
//! Why this matters: the host process inherits Codevalanche's environment (that is
//! how any spawned helper works), so `lpEnvironment = NULL` in `CreateProcessW`
//! would hand every interactive shell Codevalanche's provider credentials — the
//! exact leak the TypeScript plane closed with its env allow-list
//! (`pty-ipc.cjs`). These tests plant a canary in the host's own environment
//! and prove the shell cannot see it.
//!
//! Probe technique: cmd's terminal ECHO of a typed line contains the literal
//! `%NAME%` forms, so a raw substring match on them proves nothing. The RESULT
//! line is distinguished by expansion: `%ERRORLEVEL%` is a dynamic variable cmd
//! synthesizes even with an empty environment block, so `E_[0]` can only come
//! from cmd EVALUATING the line — and on that same evaluated line, `%PATH%`
//! staying literal proves PATH is absent from the child.

#![cfg(windows)]

mod common;

use std::time::Duration;

use common::HostClient;
use serde_json::json;

const CANARY_NAME: &str = "CODEVALANCHE_PTY_HOST_ENV_CANARY";

/// A canary value unique to this test process, planted in the environment the
/// HOST will inherit. `(String, String)` pairs are what the protocol carries.
fn plant_canary() -> String {
    let value = format!(
        "canary-value-{}-must-never-reach-a-shell",
        std::process::id()
    );
    std::env::set_var(CANARY_NAME, &value);
    value
}

fn pairs(entries: &[(&str, &str)]) -> Vec<(String, String)> {
    entries
        .iter()
        .map(|(name, value)| (name.to_string(), value.to_string()))
        .collect()
}

#[test]
fn the_child_sees_the_declared_environment_and_not_the_hosts() {
    let canary_value = plant_canary();
    let mut client = HostClient::start();
    client.handshake();

    let declared = pairs(&[("CODEVALANCHE_PTY_DECLARED", "declared-value-7c31")]);
    let opened = client.open_with_env(1, "cmd.exe", &["/k", "rem envtest"], 80, 25, &declared);
    let session_id = opened["sessionId"].as_str().expect("sessionId").to_string();

    client
        .wait_for_output(&session_id, ">", Duration::from_secs(45))
        .expect("the cmd prompt must appear inside the pseudoconsole");

    client.write_text(
        2,
        &session_id,
        "echo D_[%CODEVALANCHE_PTY_DECLARED%] C_[%CODEVALANCHE_PTY_HOST_ENV_CANARY%]\r\n",
    );
    // The declared value can only appear via expansion — the typed line (and
    // its echo) carries the %NAME% form. Seeing it proves the result line
    // arrived AND the declared list reached the child.
    let text = client
        .wait_for_output(
            &session_id,
            "D_[declared-value-7c31]",
            Duration::from_secs(45),
        )
        .expect("the declared variable must expand inside the child");
    assert!(
        !text.contains(&canary_value),
        "the host's canary value leaked into the shell: {text:?}"
    );

    client.send(json!({ "type": "close", "id": 3, "sessionId": session_id }));
    client.expect_type("closed", Duration::from_secs(20));
}

#[test]
fn an_empty_declaration_is_an_empty_environment_not_an_inherited_one() {
    let canary_value = plant_canary();
    let mut client = HostClient::start();
    client.handshake();

    let opened = client.open_with_env(1, "cmd.exe", &["/k", "rem emptyenv"], 80, 25, &[]);
    let session_id = opened["sessionId"].as_str().expect("sessionId").to_string();

    client
        .wait_for_output(&session_id, ">", Duration::from_secs(45))
        .expect("cmd must still start with an empty environment");

    client.write_text(
        2,
        &session_id,
        "echo E_[%ERRORLEVEL%] P_[%PATH%] C_[%CODEVALANCHE_PTY_HOST_ENV_CANARY%]\r\n",
    );
    // `E_[0]` can only come from evaluation (the echo carries `%ERRORLEVEL%`),
    // and on that SAME evaluated line `%PATH%` stayed literal — so the child
    // holds no PATH: the empty declaration built an empty environment rather
    // than falling back to the host's.
    let text = client
        .wait_for_output(&session_id, "E_[0] P_[%PATH%]", Duration::from_secs(45))
        .expect("the evaluated line must show ERRORLEVEL expanded and PATH absent");
    assert!(
        !text.contains(&canary_value),
        "an empty declaration still leaked the host's canary: {text:?}"
    );

    client.send(json!({ "type": "close", "id": 3, "sessionId": session_id }));
    client.expect_type("closed", Duration::from_secs(20));
}

#[test]
fn a_malformed_environment_entry_is_a_typed_refusal_before_any_spawn() {
    let mut client = HostClient::start();
    client.handshake();

    let refusal = client.open_raw(1, "cmd.exe", &[], 80, 25, &pairs(&[("BAD=NAME", "x")]));
    assert_eq!(refusal["type"], "error", "{refusal}");
    assert_eq!(refusal["code"], "invalid_environment");

    let nul_refusal = client.open_raw(2, "cmd.exe", &[], 80, 25, &pairs(&[("NAME", "va\0lue")]));
    assert_eq!(nul_refusal["type"], "error", "{nul_refusal}");
    assert_eq!(nul_refusal["code"], "invalid_environment");

    // Per-message refusals leave the host alive.
    client.send(json!({ "type": "ping", "id": 3 }));
    assert_eq!(client.expect_type("pong", Duration::from_secs(10))["id"], 3);
}
