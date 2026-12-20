//! Q82 (lot D, D5): the request the Studio really sends, fed to the host that
//! really checks it.
//!
//! On 3 Sep (`b9c576944`) the Studio stopped claiming approval on `pty.start`:
//! the host raised its own native prompt and spent a plan-bound, single-use
//! receipt, so a renderer-asserted `approved: true` granted nothing. (The owner
//! removed that prompt on 7 Oct 2026: a contained, governed shell now starts
//! with no approval step — `src/commands/authorities/pty_plan.rs`.) The
//! adapter validator in
//! `src/commands/pty.rs` still REQUIRED `approved`, and every Rust test sent
//! `approved: true` — no test ever put the client's real request in front of the
//! validator. In the installed 0.2.7820 every new terminal in the bottom panel
//! ended at once with `codevalanche_pty_invalid_input`.
//!
//! `tests/fixtures/pty-client-requests.json` is not written by hand. It is what
//! `tests/codevalanche-desktop-pty-client-request-composition.test.mts` (repo
//! root) records when the REAL Studio hook calls the REAL
//! `src/desktop-host-bridge.js`: the exact `request` each `invoke` carries, for
//! every `pty.*` command path. The TypeScript half fails when the client starts
//! sending something the fixture does not pin; this half fails when the host
//! refuses anything the fixture pins. Together the two ends cannot drift apart
//! silently again.
//!
//! The live case at the end drives a real `codevalanche-pty-host.exe` and a real
//! PowerShell with those requests when `CODEVALANCHE_PTY_HOST_PACKAGE_DIR`
//! points at the packaged host (the repo builds one into
//! `.creator/pty-host-package/`). Without it, it asserts the fail-closed answer
//! an installation missing its terminal component must give.

use std::path::{Path, PathBuf};
use std::sync::{mpsc, Arc};
use std::time::{Duration, Instant};

use serde_json::{json, Value};

use codevalanche_desktop_shell::commands::authorities::pty::{
    fail_closed_redactor_factory, null_frame_sink, FrameSink, PtyAuthorityImpl, PtyConfig,
};
use codevalanche_desktop_shell::commands::authorities::pty_redaction::production_redactor_factory;
use codevalanche_desktop_shell::commands::authorities::workspace_roots::WorkspaceRootRegistry;
use codevalanche_desktop_shell::commands::pty::{self, PtyAuthority};
use codevalanche_desktop_shell::host_bridge;

const FIXTURE: &str = "tests/fixtures/pty-client-requests.json";
const HOST_EXE_NAME: &str = "codevalanche-pty-host.exe";

/// One `invoke` the Studio made, as the bridge put it on the wire.
#[derive(Debug, Clone)]
struct ClientRequest {
    step: String,
    path: String,
    command: String,
    request: Value,
}

fn fixture() -> Value {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join(FIXTURE);
    let raw = std::fs::read_to_string(&path)
        .unwrap_or_else(|error| panic!("the shared fixture is unreadable at {path:?}: {error}"));
    serde_json::from_str(&raw).expect("the shared fixture is not JSON")
}

fn client_requests() -> Vec<ClientRequest> {
    fixture()["requests"]
        .as_array()
        .expect("requests")
        .iter()
        .map(|entry| ClientRequest {
            step: entry["step"].as_str().expect("step").to_owned(),
            path: entry["path"].as_str().expect("path").to_owned(),
            command: entry["command"].as_str().expect("command").to_owned(),
            request: entry["request"].clone(),
        })
        .collect()
}

/// The client request the Studio sent for `path` during `step`.
fn sent(step: &str, path: &str) -> Value {
    sent_where(step, path, |_| true)
}

fn sent_where(step: &str, path: &str, filter: impl Fn(&Value) -> bool) -> Value {
    client_requests()
        .into_iter()
        .find(|entry| entry.step == step && entry.path == path && filter(&entry.request))
        .unwrap_or_else(|| panic!("the fixture has no {path} for step {step}"))
        .request
}

/// The same request addressed to the session THIS host minted.
///
/// The session id is the only field that is not the client's to choose, so it
/// is the only field replaced. Every other byte is what the Studio sent.
fn for_session(request: &Value, session_id: &str) -> Value {
    let mut request = request.clone();
    request["sessionId"] = json!(session_id);
    request
}

/// A plan request for a folder THIS host admits. The fixture's
/// `C:\work\repo` is the recorded client's folder, not one on this machine;
/// the shape and every other field stay exactly as sent.
fn in_workspace(request: &Value, workspace: &Path) -> Value {
    let mut request = request.clone();
    request["workspaceRoot"] = json!(workspace.to_string_lossy());
    request
}

/// The registered authority as `host_bridge::run` reaches it: through the
/// adapter's own `dispatch`, validate → delegate → validate.
struct Registered(PtyAuthorityImpl);

impl PtyAuthority for Registered {
    fn invoke(&self, path: &str, request: &Value) -> Value {
        self.0.invoke(path, request)
    }
}

impl Registered {
    fn call(&self, path: &str, request: &Value) -> Value {
        pty::dispatch(self, path, request)
    }
}

/// A profile with one workspace the host admits, the way a stored project is.
fn profile_with_workspace(root: &Path) -> (Arc<WorkspaceRootRegistry>, PathBuf) {
    let storage_root = root.join(".creator-workspaces");
    let workspace = storage_root.join("local").join("ws_q82");
    std::fs::create_dir_all(&workspace).expect("workspace");
    (
        Arc::new(WorkspaceRootRegistry::new(storage_root)),
        workspace,
    )
}

fn authority(
    root: &Path,
    packaged_native_dir: Option<PathBuf>,
    frame_sink: FrameSink,
) -> (Registered, PathBuf) {
    let (workspace_roots, workspace) = profile_with_workspace(root);
    let live = packaged_native_dir.is_some();
    let authority = PtyAuthorityImpl::new(PtyConfig {
        transcript_root: Some(root.join("pty-transcripts")),
        packaged_native_dir,
        frame_sink,
        redactor_factory: if live {
            production_redactor_factory()
        } else {
            fail_closed_redactor_factory()
        },
        workspace_roots,
    });
    (Registered(authority), workspace)
}

#[test]
fn every_request_the_studio_sends_passes_the_adapter_validator() {
    let refused: Vec<String> = client_requests()
        .into_iter()
        .filter_map(|entry| {
            pty::validate_request(&entry.path, &entry.request)
                .err()
                .map(|refusal| {
                    format!(
                        "{} {} {} -> {}",
                        entry.step,
                        entry.path,
                        entry.request,
                        refusal.code()
                    )
                })
        })
        .collect();
    assert!(
        refused.is_empty(),
        "the host adapter refuses requests the Studio really sends:\n{}",
        refused.join("\n")
    );
}

#[test]
fn the_fixture_composes_every_pty_command_the_bridge_can_invoke() {
    let requests = client_requests();
    for entry in &requests {
        assert_eq!(
            host_bridge::command_name_for_path(&entry.path),
            entry.command,
            "{} was recorded under the wrong command",
            entry.path
        );
        assert!(
            pty::PATHS.contains(&entry.path.as_str()),
            "{} is not a PTY path the adapter knows",
            entry.path
        );
    }
    // Every PTY command the bridge can invoke is composed here — not only the
    // two that broke.
    let wired: Vec<(&str, &str)> = host_bridge::WIRED_COMMANDS
        .iter()
        .copied()
        .filter(|(_, path)| path.starts_with("pty."))
        .collect();
    assert_eq!(wired.len(), 8, "eight PTY commands plus one subscription");
    for (command, path) in wired {
        assert!(
            requests
                .iter()
                .any(|entry| entry.path == path && entry.command == command),
            "{path} ({command}) is wired but the Studio's request for it is not composed"
        );
    }
    // And the one PTY path that is an event, not a command.
    let subscriptions = fixture()["subscriptions"].clone();
    assert_eq!(
        subscriptions,
        json!([{
            "path": "pty.subscribe",
            "channel": host_bridge::subscription_channel("pty.subscribe").expect("channel"),
        }]),
        "the Studio listens on a channel the shell does not publish on"
    );
}

/// The seam itself, in the words of the authority (owner decision, 7 Oct
/// 2026): the Studio's start goes straight through — no prompt, no approval
/// step — and an explicit `approved: false` still denies.
#[test]
fn the_studios_start_spawns_with_no_prompt_and_an_explicit_deny_still_denies() {
    let root = tempfile::tempdir().expect("tempdir");
    // No packaged host: a start the gate lets through ends at the missing
    // terminal component, which is only reachable AFTER validation and the gate.
    let (host, workspace) = authority(root.path(), None, null_frame_sink());

    let planned = host.call(
        "pty.plan",
        &in_workspace(&sent("open", "pty.plan"), &workspace),
    );
    assert_eq!(planned["ok"], json!(true), "{planned}");
    assert_eq!(planned["plan"]["risk"], json!("allow"));
    assert!(planned["plan"]["reason"].is_null(), "{planned}");
    let session_id = planned["sessionId"]
        .as_str()
        .expect("session id")
        .to_owned();

    let started = host.call(
        "pty.start",
        &for_session(&sent("open", "pty.start"), &session_id),
    );
    assert_ne!(
        started["error"],
        json!("codevalanche_pty_invalid_input"),
        "the Studio's own start request was refused at the boundary (Q82)"
    );
    assert_eq!(
        started["error"],
        json!("codevalanche_pty_native_unavailable"),
        "validation and the gate passed with no prompt; only the missing host stopped it: {started}"
    );

    // A Git Bash picked in the Studio's shell menu: its own shell reaches the
    // plan the host builds, and it is allowed like any other. There is no
    // private (no-history) shell any more (owner, 12 Oct 2026), so the plan
    // carries no such setting.
    // Git Bash is a Windows shell; the Mac/Linux menu offers the platform's
    // own bash, picked the same way.
    let expected_shell = if cfg!(windows) { "git-bash" } else { "bash" };
    let mut picked = in_workspace(&sent("shell", "pty.plan"), &workspace);
    picked["shell"] = json!(expected_shell);
    let planned = host.call("pty.plan", &picked);
    let bash_id = planned["sessionId"]
        .as_str()
        .expect("session id")
        .to_owned();
    assert_eq!(planned["plan"]["shell"], json!(expected_shell));
    assert!(planned["plan"].get("noHistory").is_none(), "{planned}");
    assert_eq!(planned["plan"]["risk"], json!("allow"));
    // The Studio no longer sends a deny (there is nothing to withdraw), but
    // the contract keeps it: `approved: false`, no viewport, passes the
    // validator and is refused before the host.
    let deny = json!({ "sessionId": bash_id, "approved": false });
    assert!(pty::validate_request("pty.start", &deny).is_ok());
    let denied = host.call("pty.start", &deny);
    assert_eq!(
        denied,
        json!({ "ok": false, "error": "codevalanche_pty_approval_required", "message": null })
    );
    let closed = host.call(
        "pty.close",
        &for_session(&sent("shell", "pty.close"), &bash_id),
    );
    assert_eq!(closed["cancelledBeforeSpawn"], json!(true), "{closed}");
    host.0.shutdown();
}

/// `true` off the request adds nothing: the validator lets the legacy full
/// shape through, and the start is decided by the plan the host built, exactly
/// as it is without the flag.
#[test]
fn a_renderer_claiming_approval_changes_nothing() {
    let root = tempfile::tempdir().expect("tempdir");
    let (host, workspace) = authority(root.path(), None, null_frame_sink());
    let planned = host.call(
        "pty.plan",
        &in_workspace(&sent("open", "pty.plan"), &workspace),
    );
    let session_id = planned["sessionId"]
        .as_str()
        .expect("session id")
        .to_owned();

    let mut claimed = for_session(&sent("open", "pty.start"), &session_id);
    claimed["approved"] = json!(true);
    let started = host.call("pty.start", &claimed);
    assert_eq!(
        started["error"],
        json!("codevalanche_pty_native_unavailable"),
        "a renderer-asserted approval was read as something: {started}"
    );

    // And a root the host never admitted stays refused with no prompt to ask.
    let hostile = host.call(
        "pty.plan",
        &in_workspace(&sent("open", "pty.plan"), &root.path().join("elsewhere")),
    );
    assert_eq!(hostile["plan"]["risk"], json!("blocked"), "{hostile}");
    let hostile_id = hostile["sessionId"].as_str().expect("session id").to_owned();
    let refused = host.call("pty.start", &for_session(&sent("open", "pty.start"), &hostile_id));
    assert_eq!(refused["error"], json!("codevalanche_pty_no_authorized_plan"));
    host.0.shutdown();
}

/// Removes CSI (`ESC [ … letter`) and OSC (`ESC ] … BEL|ST`) sequences, so a
/// line ConPTY painted with cursor moves reads as the text a person sees.
fn visible_text(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut chars = raw.chars().peekable();
    while let Some(character) = chars.next() {
        if character != '\u{1b}' {
            out.push(character);
            continue;
        }
        match chars.peek() {
            Some('[') => {
                chars.next();
                for next in chars.by_ref() {
                    if ('@'..='~').contains(&next) {
                        break;
                    }
                }
            }
            Some(']') => {
                chars.next();
                while let Some(next) = chars.next() {
                    if next == '\u{7}' {
                        break;
                    }
                    if next == '\u{1b}' && chars.peek() == Some(&'\\') {
                        chars.next();
                        break;
                    }
                }
            }
            _ => {
                chars.next();
            }
        }
    }
    out
}

/// END TO END, WITHOUT THE GUI: the Studio's own requests, through the adapter
/// and the authority, start a real PowerShell in the project folder; what the
/// Studio types reaches it; and every other path the Studio uses answers.
#[test]
fn the_studios_requests_drive_a_real_powershell_in_the_project_folder() {
    let root = tempfile::tempdir().expect("tempdir");
    let package_dir = std::env::var("CODEVALANCHE_PTY_HOST_PACKAGE_DIR")
        .ok()
        .map(PathBuf::from)
        .filter(|path| path.join(HOST_EXE_NAME).is_file());
    let (sender, frames) = mpsc::channel::<Value>();
    let sink: FrameSink = Arc::new(move |frame| {
        let _ = sender.send(frame);
    });
    let (host, workspace) = authority(root.path(), package_dir.clone(), sink);

    let planned = host.call(
        "pty.plan",
        &in_workspace(&sent("open", "pty.plan"), &workspace),
    );
    let session_id = planned["sessionId"]
        .as_str()
        .expect("session id")
        .to_owned();
    let cwd = planned["plan"]["cwd"].as_str().expect("cwd").to_owned();
    let started = host.call(
        "pty.start",
        &for_session(&sent("open", "pty.start"), &session_id),
    );
    if package_dir.is_none() {
        assert_eq!(
            started["error"],
            json!("codevalanche_pty_native_unavailable"),
            "without the host the only honest answer is a typed refusal: {started}"
        );
        host.0.shutdown();
        return;
    }

    assert_eq!(started["ok"], json!(true), "live start failed: {started}");
    assert!(
        started["pid"].as_u64().is_some_and(|pid| pid > 0),
        "{started}"
    );
    assert_eq!(started["owner"]["kind"], json!("user"));

    // Typing reaches the shell, and the shell runs where the project is.
    let typed = host.call(
        "pty.write",
        &for_session(&sent("type", "pty.write"), &session_id),
    );
    assert_eq!(typed, json!({ "ok": true }));
    let expected = format!("CWD={cwd}").to_lowercase();
    let deadline = Instant::now() + Duration::from_secs(30);
    let mut screen = String::new();
    while Instant::now() < deadline && !visible_text(&screen).to_lowercase().contains(&expected) {
        if let Ok(frame) = frames.recv_timeout(Duration::from_millis(250)) {
            if frame["type"] == json!("data") {
                screen.push_str(frame["data"].as_str().unwrap_or_default());
            }
        }
    }
    assert!(
        visible_text(&screen).to_lowercase().contains(&expected),
        "the shell did not report the project folder {cwd}:\n{}",
        visible_text(&screen)
    );

    // Every other path the Studio uses, with the bytes it sends.
    let resized = host.call(
        "pty.resize",
        &for_session(&sent("resize", "pty.resize"), &session_id),
    );
    assert_eq!(resized, json!({ "ok": true, "cols": 100, "rows": 30 }));
    let interrupted = host.call(
        "pty.interrupt",
        &for_session(&sent("interrupt", "pty.interrupt"), &session_id),
    );
    assert_eq!(interrupted["ok"], json!(true), "{interrupted}");
    let replayed = host.call(
        "pty.replay",
        &for_session(&sent("reattach", "pty.replay"), &session_id),
    );
    assert_eq!(replayed["ok"], json!(true), "{replayed}");
    let listed = host.call("pty.list", &sent("mount", "pty.list"));
    assert_eq!(listed["sessions"][0]["sessionId"], json!(session_id));
    assert_eq!(listed["sessions"][0]["cwd"], json!(cwd));

    let closed = host.call(
        "pty.close",
        &for_session(&sent("close", "pty.close"), &session_id),
    );
    assert_eq!(closed["closed"], json!(true), "{closed}");
    let listed = host.call("pty.list", &sent("mount", "pty.list"));
    assert_eq!(listed["sessions"], json!([]));
    assert_eq!(listed["ended"][0]["sessionId"], json!(session_id));
    assert_eq!(listed["ended"][0]["closedByUser"], json!(true));
    host.0.shutdown();
}
