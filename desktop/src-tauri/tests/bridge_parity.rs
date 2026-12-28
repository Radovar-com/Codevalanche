//! The renderer must not be able to tell the bridge changed under it.
//!
//! Studio talks to one object, `window.codevalancheDesktop`, built by
//! `src/desktop-host-bridge.js`. A shape test — "does it have a `pty.write`?" —
//! would pass while `pty.write` sent the wrong payload, which surfaces as a
//! terminal that silently does nothing.
//!
//! So `bridge_execution_harness.mjs` runs the real bridge under node, enumerates
//! its 102 methods, and exercises host commands with fixed sentinel arguments.
//! It records command, payload, subscription channel, unsubscribe, delivered
//! frame. `bridge-execution.expected.json` is that recording, CAPTURED from the
//! bridge (not hand-written), and these tests assert the bridge still produces
//! it. Same "generate the corpus from the real thing" pattern as the redaction
//! parity corpus.
//!
//! This used to diff the bridge against the Electron preload. The preload died
//! in the 2026-08-30 cutover; the bridge is the only host authority now, so it is
//! pinned against its own captured expectation rather than a dead second party —
//! keeping the full payload/channel/unsubscribe coverage, minus the second
//! object. The METHOD NAMES are also pinned by `tests/command_wiring.rs` and the
//! `census` module against the contract snapshot; this file pins the EXECUTION.
//!
//! Regenerate the fixture when the bridge's contract legitimately changes:
//!   node tests/bridge_execution_harness.mjs > tests/bridge-execution.expected.json
//!
//! node is a declared verification tool for this fleet and the crate already
//! runs the sidecar under it, so shelling out here costs nothing new.

use std::path::PathBuf;
use std::process::Command;

use serde_json::Value;

fn crate_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
}

/// Run the harness and return what the bridge actually did.
fn bridge_execution() -> Value {
    let harness = crate_root()
        .join("tests")
        .join("bridge_execution_harness.mjs");
    let sandbox = tempfile::tempdir().expect("bridge script sandbox");
    let rendered = sandbox.path().join("desktop-host-bridge.js");
    std::fs::write(
        &rendered,
        codevalanche_desktop_shell::desktop_host_bridge_script(),
    )
    .expect("rendered bridge script");
    let output = Command::new("node")
        .arg(&harness)
        .current_dir(crate_root())
        .env("CODEVALANCHE_DESKTOP_RENDERED_BRIDGE", &rendered)
        .output()
        .unwrap_or_else(|error| panic!("cannot run node on {}: {error}", harness.display()));

    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        output.status.success(),
        "harness failed\n--- stdout ---\n{stdout}\n--- stderr ---\n{stderr}"
    );
    serde_json::from_str(stdout.trim())
        .unwrap_or_else(|error| panic!("harness output is not JSON: {error}\n{stdout}"))
}

/// The checked-in expectation, captured from the bridge.
fn expected_fixture() -> Value {
    let path = crate_root()
        .join("tests")
        .join("bridge-execution.expected.json");
    let raw = std::fs::read_to_string(&path)
        .unwrap_or_else(|error| panic!("fixture unreadable at {path:?}: {error}"));
    serde_json::from_str(&raw).expect("fixture is not valid JSON")
}

/// Diffs one `{ name: value }` section, returning the human-readable mismatches.
///
/// Reports a drifted value, a method the fixture pins that the bridge dropped,
/// and a method the bridge grew that the fixture does not pin — so a new method
/// with no captured expectation fails rather than passing unpinned.
fn diff_section(actual: &Value, expected: &Value) -> Vec<String> {
    let actual = actual.as_object().expect("actual section is an object");
    let expected = expected.as_object().expect("expected section is an object");
    let mut problems = Vec::new();
    for (name, want) in expected {
        match actual.get(name) {
            Some(got) if got == want => {}
            Some(got) => problems.push(format!(
                "{name}: bridge now {} — fixture pins {}",
                got, want
            )),
            None => problems.push(format!("{name}: dropped from the bridge")),
        }
    }
    for name in actual.keys() {
        if !expected.contains_key(name) {
            problems.push(format!(
                "{name}: new on the bridge, not in the fixture (regenerate)"
            ));
        }
    }
    problems
}

#[test]
fn the_bridge_invokes_the_command_and_payload_the_fixture_pins() {
    // The payload half: every method's invoke `command` and `args` are exactly
    // what was captured. A transposed argument, a renamed command or a reshaped
    // request body all fail here.
    let problems = diff_section(
        &bridge_execution()["methods"],
        &expected_fixture()["methods"],
    );
    assert!(
        problems.is_empty(),
        "the bridge's invoke contract drifted from the fixture:\n{}",
        problems.join("\n")
    );
}

#[test]
fn every_subscription_uses_the_channel_unsubscribe_and_delivery_the_fixture_pins() {
    // The subscription half: the channel, that it returns an unsubscribe
    // function, and what a delivered frame hands the callback — all as captured.
    let actual = bridge_execution();
    let problems = diff_section(
        &actual["subscriptions"],
        &expected_fixture()["subscriptions"],
    );
    assert!(
        problems.is_empty(),
        "the bridge's subscription contract drifted from the fixture:\n{}",
        problems.join("\n")
    );
    assert_eq!(
        actual["subscriptions"].as_object().map(|map| map.len()),
        Some(8),
        "all eight subscriptions must be exercised (seven DesktopHost ones and PC resources)"
    );
}

#[test]
fn the_bridge_exposes_the_capability_flags_the_fixture_pins() {
    // A capability flag the renderer reads to decide whether a surface exists;
    // dropping one silently hides a feature.
    assert_eq!(
        bridge_execution()["capabilities"],
        expected_fixture()["capabilities"],
        "the bridge's capability flags drifted from the fixture"
    );
}

#[test]
fn the_bridge_offers_mobile_pairing_exactly_when_the_shell_owns_a_runtime() {
    // The renderer hides the whole Devices surface on this flag, so it has to
    // track the shell's own answer rather than a value pinned here: pinning a
    // literal would let the constant and the advertised capability drift, and
    // either direction is a lie the Studio would display as fact.
    assert_eq!(
        bridge_execution()["capabilityValues"]["mobileBridge"],
        codevalanche_desktop_shell::commands::mobile_bridge::RUNTIME_AVAILABLE,
        "the shipped Tauri bridge advertises a pairing capability the shell does not back"
    );
}

// Lot F — F3 (D-2): the Studio lists "Toggle developer tools" only where the
// build has developer tools. The flag must be the shell's own answer, never a
// literal: a release bridge advertising developer tools would bring back a row
// that does nothing, and a debug bridge hiding them would take away a tool.
#[test]
fn the_bridge_offers_developer_tools_exactly_when_the_build_has_them() {
    assert_eq!(
        bridge_execution()["capabilityValues"]["developerTools"],
        codevalanche_desktop_shell::release_seal::developer_tools_available(),
        "the bridge's developer-tools flag disagrees with the build"
    );
}

#[test]
fn the_bridge_surface_is_the_methods_the_fixture_pins() {
    // The method NAMES and nesting. The contract snapshot (via `command_wiring`
    // and the `census` module) pins the 104 DesktopHost methods; this pins that
    // bridge shape plus five Computer Use methods and the browser control.
    let actual = bridge_execution();
    assert_eq!(
        actual["methodNames"],
        expected_fixture()["methodNames"],
        "the bridge's method surface drifted from the fixture"
    );
    assert_eq!(
        actual["methodNames"].as_array().map(|names| names.len()),
        Some(109),
        "the bridge no longer exposes 103 DesktopHost methods plus 5 Computer Use methods and one browser control"
    );
    // Owner, 11 Oct 2026: no revert anywhere, neither for a CLI nor for the app.
    for retired in ["cliUpdates.revert", "updates.rollbackInfo", "updates.rollbackInstall"] {
        assert!(
            !actual["methodNames"]
                .as_array()
                .expect("bridge method names")
                .iter()
                .any(|name| name == retired),
            "{retired} came back on the bridge"
        );
    }
    assert!(
        !actual["methodNames"]
            .as_array()
            .expect("bridge method names")
            .iter()
            .any(|name| name == "cliUpdates.recoverPending"),
        "pending recovery stays inside the native authority"
    );
}

#[test]
fn every_wired_command_and_channel_is_reachable_from_the_bridge() {
    // The tables in `host_bridge.rs` are the completeness gate: a command wired
    // in Rust and forgotten in the bridge is registered, ACL-allowed and
    // unreachable.
    // The SUBSTITUTED script, not the template: a completeness check against the
    // template would pass while `__MENU_ACTION_EVENT__` shipped unsubstituted.
    let bridge = codevalanche_desktop_shell::desktop_host_bridge_script();

    for (command, path) in codevalanche_desktop_shell::host_bridge::WIRED_COMMANDS {
        assert!(
            bridge.contains(&format!("'{command}'")),
            "{path} is wired as {command} but the bridge never calls it"
        );
    }
    for (path, channel) in codevalanche_desktop_shell::host_bridge::SUBSCRIPTION_CHANNELS {
        assert!(
            bridge.contains(channel),
            "{path} publishes on {channel} but the bridge never listens"
        );
    }
}
