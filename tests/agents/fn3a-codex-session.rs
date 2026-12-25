#[path = "fn3a-node-support.rs"]
mod node_support;
use codevalanche_agent_process::Launch;
use codevalanche_codex_adapter::Session;
use serde_json::{json, Value};
use std::{path::PathBuf, time::Duration};
#[cfg(windows)]
fn default_helper() -> PathBuf {
    // In the profile folder; how far above the test it is depends on the Cargo version.
    let executable = std::env::current_exe().unwrap();
    executable
        .ancestors()
        .skip(1)
        .map(|directory| node_support::native_binary(directory, "codevalanche-agent-process-host"))
        .find(|helper| helper.is_file())
        .expect("build codevalanche-agent-process-host first")
}
#[test]
#[cfg(windows)]
fn existing_offline_cli_fixture_runs_through_supervisor_and_native_protocol() {
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../..");
    let node = node_support::node_path();
    let helper = std::env::var_os("FN3A_PROCESS_HELPER")
        .map(PathBuf::from)
        .unwrap_or_else(default_helper);
    let workspace = tempfile::tempdir().unwrap();
    let launch = Launch {
        helper,
        executable: node,
        args: vec![root
            .join("tests/fixtures/offline-codex-cli.mjs")
            .to_string_lossy()
            .into()],
        cwd: workspace.path().into(),
        env: std::env::vars().collect(),
    };
    let mut session = Session::spawn(launch, true).unwrap();
    let initialized = session
        .request(
            "initialize",
            json!({"clientInfo":{"name":"fn3a","version":"1"}}),
            Some(Duration::from_secs(10)),
        )
        .unwrap();
    assert_eq!(initialized["userAgent"], "offline-fake/0.156.1");
    session.notify("initialized").unwrap();
    let thread = session
        .request(
            "thread/start",
            json!({"cwd":workspace.path()}),
            Some(Duration::from_secs(10)),
        )
        .unwrap();
    let id = thread["thread"]["id"].as_str().unwrap();
    session
        .request(
            "turn/start",
            json!({"threadId":id,"input":[{"type":"text","text":"OFFLINE_REPLY"}]}),
            Some(Duration::from_secs(10)),
        )
        .unwrap();
    let mut notifications = Vec::new();
    loop {
        let event = session.next_event(Some(Duration::from_secs(10))).unwrap();
        if event["kind"] == "notification" {
            let done = event["method"] == "turn/completed";
            notifications.push(event);
            if done {
                break;
            }
        }
    }
    assert!(notifications.iter().any(
        |n| n["method"] == "item/agentMessage/delta" && n["params"]["delta"] == "OFFLINE_REPLY"
    ));
    session.dispose().unwrap();
    assert!(session.closure_confirmed());
    let cases: Vec<Value> = notifications
        .iter()
        .map(|n| {
            let mut raw = n["params"].clone();
            raw.as_object_mut()
                .unwrap()
                .insert("type".into(), n["method"].clone());
            json!({"op":"semantic","harnessId":"codex","raw":raw})
        })
        .collect();
    let mut child = std::process::Command::new(node_support::node_path())
        .arg("--experimental-strip-types")
        .arg(root.join("tests/agents/fn3a-codex-reference.mts"))
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .spawn()
        .unwrap();
    use std::io::Write;
    child
        .stdin
        .take()
        .unwrap()
        .write_all(serde_json::to_string(&cases).unwrap().as_bytes())
        .unwrap();
    let out = child.wait_with_output().unwrap();
    assert!(out.status.success());
    let expected: Value = serde_json::from_slice(&out.stdout).unwrap();
    let actual: Vec<_> = cases
        .iter()
        .map(|c| codevalanche_codex_adapter::project_semantic("codex", &c["raw"]))
        .collect();
    assert_eq!(json!(actual), expected);

    let timed:Vec<_>=notifications.iter().enumerate().map(|(index,event)|json!({"method":event["method"],"params":event["params"],"at":index*10})).collect();
    let input = json!({"baseTimeMs":1793188800000i64,"model":"model","connection":"connection","initialThreadId":id,"notifications":timed});
    let mut adapter = codevalanche_codex_adapter::CodexEventAdapter::new(
        "model",
        "connection",
        Vec::new(),
        1793188800000,
    );
    adapter.set_thread_id(id);
    for event in input["notifications"].as_array().unwrap() {
        adapter.push(
            event["method"].as_str().unwrap(),
            event["params"].clone(),
            event["at"].as_u64().unwrap(),
        );
    }
    let actual = adapter.snapshot();
    let mut child = std::process::Command::new(node_support::node_path())
        .arg("--experimental-strip-types")
        .arg(root.join("tests/agents/fn3a-codex-adapter-reference.mts"))
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(serde_json::to_string(&json!([input])).unwrap().as_bytes())
        .unwrap();
    let out = child.wait_with_output().unwrap();
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    let expected: Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(actual, expected[0]);
}

#[test]
#[cfg(windows)]
fn disposal_validates_already_received_forbidden_frames_before_confirming_closure() {
    let helper = default_helper();
    let workspace = tempfile::tempdir().unwrap();
    let launch=Launch{helper,executable:node_support::node_path(),args:vec!["-e".into(),"process.stdout.write(JSON.stringify({id:'late',method:'approval'})+'\\n');setInterval(()=>{},1000)".into()],cwd:workspace.path().into(),env:std::env::vars().collect()};
    let mut session = Session::spawn(launch, false).unwrap();
    std::thread::sleep(Duration::from_millis(300));
    assert_eq!(session.dispose().unwrap_err().code, "forbidden_message");
    assert!(session.closure_confirmed());
}

#[test]
#[cfg(windows)]
fn startup_deadlines_retain_the_named_phase_and_request_scope_accepts_late_acknowledgements() {
    let workspace = tempfile::tempdir().unwrap();
    let helper = default_helper();
    let script="require('readline').createInterface({input:process.stdin}).on('line',line=>{let m=JSON.parse(line);if(m.id===undefined)return;let reply=()=>process.stdout.write(JSON.stringify({id:m.id,result:{method:m.method}})+'\\n');if(m.method==='initialize')setTimeout(reply,100);else reply()});";
    for session_scope in [false, true] {
        let launch = Launch {
            helper: helper.clone(),
            executable: node_support::node_path(),
            args: vec!["-e".into(), script.into()],
            cwd: workspace.path().into(),
            env: std::env::vars().collect(),
        };
        let mut session = Session::spawn(launch, true).unwrap();
        let error = session
            .request_with_options(
                "initialize",
                json!({}),
                Some(Duration::from_millis(25)),
                session_scope,
                Some("initialize"),
            )
            .unwrap_err();
        assert_eq!(error.code, "timeout");
        assert_eq!(error.startup_phase.as_deref(), Some("initialize"));
        if session_scope {
            assert!(session.closure_confirmed());
        } else {
            assert!(!session.closure_confirmed());
            std::thread::sleep(Duration::from_millis(150));
            let response = session
                .request("model/list", json!({}), Some(Duration::from_secs(5)))
                .unwrap();
            assert_eq!(response["method"], "model/list");
            session.dispose().unwrap();
        }
    }
}

#[test]
#[cfg(windows)]
fn a_close_that_was_asked_for_forgives_only_what_it_cut() {
    let half = "process.stdout.write(JSON.stringify({method:'ready',params:{}})+'\\n{\"method\":\"cut');setInterval(()=>{},1000)";
    let garbage = "process.stdout.write(JSON.stringify({method:'ready',params:{}})+'\\nnot json\\n');setInterval(()=>{},1000)";
    let exits = "process.stdout.write(JSON.stringify({method:'ready',params:{}})+'\\n');process.exitCode=3";
    for (script, requested, expected) in [
        (half, false, Some("invalid_output")),
        (half, true, None),
        (garbage, true, Some("invalid_output")),
        (exits, true, Some("process_failed")),
    ] {
        let workspace = tempfile::tempdir().unwrap();
        let launch = Launch {
            helper: default_helper(),
            executable: node_support::node_path(),
            args: vec!["-e".into(), script.into()],
            cwd: workspace.path().into(),
            env: std::env::vars().collect(),
        };
        let mut session = Session::spawn(launch, true).unwrap();
        // Written at once, so the rest is already read when the first line is an event.
        let first = session.next_event(Some(Duration::from_secs(10)));
        assert!(first.map_or(script == garbage, |event| event["method"] == "ready"), "{script}");
        if script == exits {
            assert_eq!(session.next_event(Some(Duration::from_secs(10))).unwrap_err().code, "process_failed");
        }
        let ended = if requested { session.dispose_on_request() } else { session.dispose() };
        assert_eq!(ended.err().map(|error| error.code).as_deref(), expected, "{script}");
        assert_eq!(session.cli_exited(), script == exits, "{script}");
        assert!(session.closure_confirmed());
    }
}
