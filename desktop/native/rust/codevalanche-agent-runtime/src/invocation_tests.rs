use super::*;
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    sync::atomic::{AtomicBool, Ordering},
};

struct Transport;
impl fn2::HttpTransport for Transport {
    fn execute(&self, _: fn2::HttpRequest) -> Result<fn2::HttpResponse, fn2::TransportError> {
        Err(fn2::TransportError::Upstream)
    }
}
struct Custody;
impl fn2::SecretCustody for Custody {
    fn available(&self) -> bool {
        false
    }
    fn encrypt(&self, _: &str) -> Result<Vec<u8>, String> {
        Err("unavailable".into())
    }
    fn decrypt(&self, _: &[u8]) -> Result<String, String> {
        Err("unavailable".into())
    }
}
fn context(root: &Path, env: BTreeMap<String, String>) -> fn2::Context {
    fn2::Context::new(root.join("profile"), env, 0, Arc::new(Transport), Arc::new(Custody)).unwrap()
}
fn agent(root: &Path) -> AgentContext {
    AgentContext {
        projects: codevalanche_projects::ProjectsContext {
            storage_root: root.into(),
            profile_dir: root.join("profile"),
            home_dir: root.into(),
            tenant_id: "local-dev".into(),
            owner_id: "owner".into(),
            now: "2026-10-29T12:00:00.000Z".into(),
            authorization: None,
        },
        request_id: "req".into(),
        now: "2026-10-29T12:00:00.000Z".into(),
    }
}
fn facts(harness: &str) -> ModelFacts {
    ModelFacts {
        choice: ModelChoice {
            connection_id: "c".into(),
            driver_id: "d".into(),
            model_id: "m".into(),
            harness_id: harness.into(),
        },
        account: Value::Null,
        bound_usage: BoundUsage::Unknown,
        model: Value::Null,
        connection: Value::Null,
        credential_generation: "g".into(),
    }
}
fn request(root: &Path, harness: &str) -> AcquireModel {
    AcquireModel {
        choice: facts(harness).choice,
        native_default: None,
        effort: None,
        native_permission: None,
        workspace: root.to_path_buf(),
        workspace_id: "ws".into(),
        conversation_id: "conv".into(),
        provider_request: json!({"runId":"run_1"}),
        stop: Default::default(),
        notice: None,
    }
}
fn lease(root: &Path, cli: &str) -> PathBuf {
    let dir = root.join("profile/harnesses/update-leases");
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join(format!("{cli}.json"));
    std::fs::write(&path, "{}").unwrap();
    path
}
fn gate(root: &Path, stop: StopProbe, wait_ms: u64) -> (UpdateGateInvocation, Arc<UpdateLeaseGate>) {
    let shared = Arc::new(UpdateLeaseGate::new());
    (
        UpdateGateInvocation::with_timing(
            context(root, BTreeMap::new()),
            shared.clone(),
            stop,
            Duration::from_millis(wait_ms),
            Duration::from_millis(5),
        ),
        shared,
    )
}
fn never() -> StopProbe {
    Arc::new(|_| false)
}
fn code(result: AgentResult<InvocationAdmission>) -> String {
    match result {
        Err(error) => error.code,
        Ok(_) => "ready".into(),
    }
}

#[test]
fn a_run_with_no_update_starts_at_once_and_stays_current() {
    let temp = tempfile::tempdir().unwrap();
    let (gate, _) = gate(temp.path(), never(), 10_000);
    let started = Instant::now();
    let InvocationAdmission::Ready(lease) = gate
        .reserve(&agent(temp.path()), &request(temp.path(), "codex"), &facts("codex"))
        .unwrap()
    else {
        panic!("no update must admit");
    };
    assert!(started.elapsed() < Duration::from_secs(2));
    lease.assert_current().unwrap();
}

#[test]
fn a_run_during_an_update_of_its_cli_waits_then_gets_the_incumbent_refusal() {
    let temp = tempfile::tempdir().unwrap();
    lease(temp.path(), "claude");
    let (gate, _) = gate(temp.path(), never(), 60);
    let started = Instant::now();
    let error = match gate.reserve(
        &agent(temp.path()),
        &request(temp.path(), "claude-code"),
        &facts("claude-code"),
    ) {
        Err(error) => error,
        Ok(_) => panic!("a fresh lease must hold the run"),
    };
    assert!(started.elapsed() >= Duration::from_millis(60));
    assert_eq!(error.code, "cli_update_in_progress");
    assert_eq!(
        error.message,
        "The AI app was still being updated, so the run did not start. Try again in a moment."
    );
}

#[test]
fn a_run_waiting_for_an_update_starts_once_the_lease_is_released() {
    let temp = tempfile::tempdir().unwrap();
    let path = lease(temp.path(), "gemini");
    let (gate, _) = gate(temp.path(), never(), 10_000);
    let release = std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(50));
        std::fs::remove_file(path).unwrap();
    });
    let result = gate.reserve(
        &agent(temp.path()),
        &request(temp.path(), "gemini-cli"),
        &facts("gemini-cli"),
    );
    release.join().unwrap();
    assert_eq!(code(result), "ready");
}

#[test]
fn stop_while_waiting_is_the_persons_cancel_not_an_update_failure() {
    let temp = tempfile::tempdir().unwrap();
    lease(temp.path(), "codex");
    let asked = Arc::new(AtomicBool::new(false));
    let seen = asked.clone();
    let stop: StopProbe = Arc::new(move |run| {
        assert_eq!(run, "run_1");
        seen.load(Ordering::SeqCst)
    });
    let (gate, _) = gate(temp.path(), stop, 10_000);
    let press = {
        let asked = asked.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(30));
            asked.store(true, Ordering::SeqCst);
        })
    };
    let result = gate.reserve(&agent(temp.path()), &request(temp.path(), "codex"), &facts("codex"));
    press.join().unwrap();
    assert_eq!(code(result), "run_cancelled_before_tool_start");
}

#[test]
fn a_lease_older_than_any_live_host_no_longer_holds_runs() {
    let temp = tempfile::tempdir().unwrap();
    let path = lease(temp.path(), "codex");
    let old = SystemTime::now() - UPDATE_LEASE_MAX_AGE - Duration::from_secs(5);
    std::fs::File::options()
        .write(true)
        .open(&path)
        .unwrap()
        .set_modified(old)
        .unwrap();
    let (gate, _) = gate(temp.path(), never(), 10_000);
    assert_eq!(
        code(gate.reserve(&agent(temp.path()), &request(temp.path(), "codex"), &facts("codex"))),
        "ready"
    );
}

#[test]
fn harnesses_without_an_updatable_cli_are_not_gated() {
    let temp = tempfile::tempdir().unwrap();
    for cli in ["codex", "claude", "gemini", "kimi"] {
        lease(temp.path(), cli);
    }
    let (gate, _) = gate(temp.path(), never(), 10_000);
    for harness in ["deepseek-harness", "grok", "zcode"] {
        assert_eq!(
            code(gate.reserve(&agent(temp.path()), &request(temp.path(), harness), &facts(harness))),
            "ready",
            "{harness}"
        );
    }
}

#[test]
fn an_update_admitted_after_the_reservation_refuses_the_launch() {
    let temp = tempfile::tempdir().unwrap();
    let (gate, _) = gate(temp.path(), never(), 10_000);
    let InvocationAdmission::Ready(held) = gate
        .reserve(&agent(temp.path()), &request(temp.path(), "codex"), &facts("codex"))
        .unwrap()
    else {
        panic!()
    };
    lease(temp.path(), "codex");
    assert_eq!(held.assert_current().unwrap_err().code, "cli_update_in_progress");
}

#[test]
fn this_processes_runtime_pack_hold_holds_runs_like_a_lease() {
    let temp = tempfile::tempdir().unwrap();
    let (gate, shared) = gate(temp.path(), never(), 40);
    let ctx = context(temp.path(), BTreeMap::new());
    let inside = shared
        .with_swap(&ctx, "codex", false, || {
            Ok(code(gate.reserve(
                &agent(temp.path()),
                &request(temp.path(), "codex"),
                &facts("codex"),
            )))
        })
        .unwrap();
    assert_eq!(inside, "cli_update_in_progress");
    assert_eq!(
        code(gate.reserve(&agent(temp.path()), &request(temp.path(), "codex"), &facts("codex"))),
        "ready"
    );
}

fn program(
    root: &Path,
    env: BTreeMap<String, String>,
    harness: &str,
) -> AgentResult<Box<dyn QualifiedProgram>> {
    NpmThirdPartyPrograms.acquire(&context(root, env), &request(root, harness), &facts(harness))
}
fn code_of(result: AgentResult<Box<dyn QualifiedProgram>>) -> String {
    match result {
        Err(error) => error.code,
        Ok(_) => "ok".into(),
    }
}

#[test]
fn the_deepseek_harness_needs_no_node_and_no_program() {
    let temp = tempfile::tempdir().unwrap();
    // No desktop Node at all: the in-process harness is still admitted.
    let program = program(temp.path(), BTreeMap::new(), "deepseek-harness").unwrap();
    program.assert_current().unwrap();
    assert_eq!(program.base_command().get_args().count(), 0);
}

#[test]
fn a_third_party_program_is_never_guessed() {
    let temp = tempfile::tempdir().unwrap();
    // Gemini not installed on the person's PATH: Node's "install it first"
    // refusal, and no desktop Node stands in.
    let empty = temp.path().join("empty");
    std::fs::create_dir_all(&empty).unwrap();
    let node = temp.path().join("node");
    std::fs::write(&node, b"node").unwrap();
    let env = BTreeMap::from([
        (
            "CODEVALANCHE_DESKTOP_NODE_EXECUTABLE".to_owned(),
            node.to_string_lossy().into_owned(),
        ),
        ("PATH".to_owned(), empty.to_string_lossy().into_owned()),
    ]);
    let refusal = program(temp.path(), env.clone(), "gemini-cli").err().unwrap();
    assert_eq!(refusal.code, "gemini_cli_unavailable");
    assert!(refusal.message.contains("Install @google/gemini-cli"));
    // Native and unknown harnesses are not third-party programs here.
    for harness in ["codex", "claude-code", "grok", ""] {
        assert_eq!(
            code_of(program(temp.path(), env.clone(), harness)),
            "native_third_party_program_unavailable",
            "{harness}"
        );
    }
}

#[test]
fn gemini_runs_the_persons_own_launcher_and_needs_no_desktop_node() {
    let temp = tempfile::tempdir().unwrap();
    // An npm-global install: the launcher is what the incumbent spawns; the
    // desktop names no Node of its own.
    let prefix = temp.path().join("npm");
    let package = prefix
        .join(if cfg!(windows) { "node_modules" } else { "lib/node_modules" })
        .join("@google/gemini-cli");
    std::fs::create_dir_all(package.join("dist")).unwrap();
    std::fs::write(
        package.join("package.json"),
        r#"{"name":"@google/gemini-cli","version":"0.63.0","bin":{"gemini":"dist/index.js"}}"#,
    )
    .unwrap();
    let entry = package.join("dist/index.js");
    std::fs::write(&entry, b"#!/usr/bin/env node\n// gemini").unwrap();
    let env = BTreeMap::from([
        (
            "CODEVALANCHE_GEMINI_CLI_PATH".to_owned(),
            entry.to_string_lossy().into_owned(),
        ),
        ("npm_config_prefix".to_owned(), prefix.to_string_lossy().into_owned()),
    ]);
    let program = program(temp.path(), env, "gemini-cli").unwrap();
    let command = program.base_command();
    assert_eq!(Path::new(command.get_program()), entry);
    assert_eq!(command.get_args().count(), 0);
    program.assert_current().unwrap();
    std::fs::write(&entry, b"// replaced gemini").unwrap();
    assert_eq!(program.assert_current().err().unwrap().code, "native_third_party_program_changed");
}

#[test]
fn gemini_runs_the_persons_own_install_and_needs_no_node_of_ours() {
    let temp = tempfile::tempdir().unwrap();
    let bin = temp.path().join("bin");
    std::fs::create_dir_all(&bin).unwrap();
    let name = if cfg!(windows) { "gemini.cmd" } else { "gemini" };
    let shim = bin.join(name);
    std::fs::write(&shim, b"// the person's own gemini").unwrap();
    // Found on the person's PATH, with no desktop Node anywhere in the environment.
    let env = BTreeMap::from([("PATH".to_owned(), bin.to_string_lossy().into_owned())]);
    let found = program(temp.path(), env, "gemini-cli").unwrap();
    let command = found.base_command();
    assert_eq!(
        Path::new(command.get_program()).canonicalize().unwrap(),
        shim.canonicalize().unwrap()
    );
    assert_eq!(command.get_args().count(), 0, "the shim is run as the person would run it");
    found.assert_current().unwrap();
    std::fs::write(&shim, b"// replaced gemini").unwrap();
    assert_eq!(
        found.assert_current().unwrap_err().code,
        "native_third_party_program_changed"
    );
    // An explicit override names the program the same way.
    let other = temp.path().join(name);
    std::fs::write(&other, b"// another").unwrap();
    let env = BTreeMap::from([(
        "CODEVALANCHE_GEMINI_CLI_PATH".to_owned(),
        other.to_string_lossy().into_owned(),
    )]);
    let overridden = program(temp.path(), env, "gemini-cli").unwrap();
    assert_eq!(
        Path::new(overridden.base_command().get_program()).canonicalize().unwrap(),
        other.canonicalize().unwrap()
    );
}
