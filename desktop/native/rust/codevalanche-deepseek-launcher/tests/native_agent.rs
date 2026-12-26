//! The in-process DeepSeek Harness against a fake loopback chat-completions
//! server (no network, synthetic token), driven through the unchanged host.
use codevalanche_deepseek_launcher::{HostedHarness, LaunchInput, LaunchPlan};
use codevalanche_loopback_http::proof;
use serde_json::{json, Value};
use std::{
    io::{BufRead, BufReader, Read, Write},
    net::TcpListener,
    path::PathBuf,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

const TOKEN: &str = "sk-synthetic-l5c-engine-token";

/// The per-launch key the app would hand the engine it started.
const ENGINE_KEY: &str = "fixture-engine-key-0123456789abcdef0123456789";

/// Serves one scripted answer per request and records each request body.
/// Like the engine the app starts, it proves itself on `GET /api/health`
/// (the app registers its key for the port first), so the token goes to it.
struct FakeEngine {
    base: String,
    requests: Arc<Mutex<Vec<(String, Value)>>>,
}
fn engine(answers: Vec<(u16, String, bool)>) -> FakeEngine {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let base = format!("http://{}/v1", listener.local_addr().unwrap());
    proof::register_key(listener.local_addr().unwrap().port(), ENGINE_KEY);
    let requests = Arc::new(Mutex::new(Vec::new()));
    let seen = requests.clone();
    std::thread::spawn(move || {
        let mut answers = answers.into_iter();
        while let Ok((mut stream, _)) = listener.accept() {
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            let mut head = Vec::new();
            let mut length = 0usize;
            loop {
                let mut line = String::new();
                reader.read_line(&mut line).unwrap();
                if line == "\r\n" || line.is_empty() {
                    break;
                }
                if let Some(value) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                    length = value.trim().parse().unwrap();
                }
                head.push(line);
            }
            if head.first().is_some_and(|l| l.starts_with("GET /api/health")) {
                let challenge = head.iter().find_map(|line| {
                    let (name, value) = line.split_once(':')?;
                    name.trim().eq_ignore_ascii_case(proof::CHALLENGE_HEADER).then(|| value.trim().to_owned())
                });
                let proof_line = challenge.map(|c| format!("{}: {}\r\n", proof::PROOF_HEADER, proof::proof(ENGINE_KEY, &c))).unwrap_or_default();
                let _ = stream.write_all(format!("HTTP/1.1 200 OK\r\n{proof_line}Content-Length: 0\r\nConnection: close\r\n\r\n").as_bytes());
                continue;
            }
            let Some((status, body, chunked)) = answers.next() else { return };
            let mut payload = vec![0; length];
            reader.read_exact(&mut payload).unwrap();
            seen.lock().unwrap().push((head.join(""), serde_json::from_slice(&payload).unwrap()));
            let mut response = format!("HTTP/1.1 {status} X\r\nConnection: close\r\n");
            if chunked {
                response.push_str("Content-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n");
                for piece in body.as_bytes().chunks(7) {
                    response.push_str(&format!("{:x}\r\n{}\r\n", piece.len(), String::from_utf8_lossy(piece)));
                }
                response.push_str("0\r\n\r\n");
            } else {
                response.push_str(&format!("Content-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}", body.len()));
            }
            let _ = stream.write_all(response.as_bytes());
        }
    });
    FakeEngine { base, requests }
}

fn sse(chunks: &[Value]) -> String {
    let mut out = String::new();
    for chunk in chunks {
        out.push_str(&format!("data: {chunk}\n\n"));
    }
    out.push_str("data: [DONE]\n\n");
    out
}
fn text(piece: &str) -> Value {
    json!({"choices":[{"index":0,"delta":{"content":piece}}]})
}
fn tool(id: &str, name: &str, args: &Value) -> Value {
    json!({"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":id,"type":"function","function":{"name":name,"arguments":args.to_string()}}]}}]})
}

fn helper() -> PathBuf {
    std::env::var_os("FN3_AGENT_HELPER")
        .map(PathBuf::from)
        .filter(|path| path.is_file())
        .unwrap_or_else(|| std::env::current_exe().unwrap())
}

fn harness(base: &str, workspace: &std::path::Path, mode: &str) -> HostedHarness {
    let plan = LaunchPlan::build(LaunchInput {
        process_helper: helper(),
        workspace_root: workspace.into(),
        sessions_root: workspace.join(".sessions"),
        selected_model_id: "creator-local:fixture-model".into(),
        engine_base_url: base.into(),
        engine_token: TOKEN.into(),
        permission_mode: Some(mode.into()),
        // As the app's own environment does: Windows children (PowerShell, a tool server) need SystemRoot.
        parent_env: json!({"PATH": std::env::var("PATH").unwrap_or_default(), "SystemRoot": std::env::var("SystemRoot").unwrap_or_default(),
            "OPENAI_API_KEY": "sk-should-not-pass"}),
        credential_custody: json!({}),
        additional_directories: vec![],
    })
    .unwrap();
    assert_eq!(plan.child_environment()["DSH_MODEL_ID"], "fixture-model");
    HostedHarness::spawn(plan, Some("run-l5c")).unwrap()
}

/// Drives initialize, session/new and session/prompt; answers each
/// permission question with `decision`; returns every host event.
fn drive(harness: &mut HostedHarness, workspace: &std::path::Path, prompt: &str, decision: &str) -> Vec<Value> {
    drive_with(harness, workspace, prompt, decision, json!([]))
}

fn drive_with(harness: &mut HostedHarness, workspace: &std::path::Path, prompt: &str, decision: &str, servers: Value) -> Vec<Value> {
    let mut events = Vec::new();
    let wait = |harness: &mut HostedHarness, method: &str, events: &mut Vec<Value>| -> Value {
        let deadline = Instant::now() + Duration::from_secs(20);
        loop {
            assert!(Instant::now() < deadline, "no answer to {method}");
            for event in harness.poll(Duration::from_millis(20)).unwrap() {
                events.push(event.clone());
                if event["kind"] == "permission" {
                    harness.decide(&event["id"], decision).unwrap();
                }
                if (event["kind"] == "result" || event["kind"] == "error") && event["method"] == method {
                    return event;
                }
            }
        }
    };
    harness.request("initialize", json!({"protocolVersion":1,"clientCapabilities":{"fs":{"readTextFile":false,"writeTextFile":false}}}), Some(Duration::from_secs(15))).unwrap();
    let init = wait(harness, "initialize", &mut events);
    assert_eq!(init["result"]["agentInfo"]["name"], "deepseek-harness-acp");
    harness.request("session/new", json!({"cwd":workspace,"mcpServers":servers}), Some(Duration::from_secs(15))).unwrap();
    let session = wait(harness, "session/new", &mut events);
    let id = session["result"]["sessionId"].clone();
    assert!(id.as_str().is_some_and(|s| s.len() == 36), "session/new: {session}");
    harness.request("session/prompt", json!({"sessionId":id,"prompt":[{"type":"text","text":prompt}]}), None).unwrap();
    wait(harness, "session/prompt", &mut events);
    events
}

#[test]
fn a_tool_call_is_approved_runs_in_the_workspace_and_the_answer_streams() {
    let workspace = tempfile::tempdir().unwrap();
    let fake = engine(vec![
        (200, sse(&[tool("call_1", "write_file", &json!({"path":"ANSWER.txt","content":"L5C_SENTINEL"}))]), true),
        (200, sse(&[text("Wrote "), text("the file.")]), true),
    ]);
    let mut host = harness(&fake.base, workspace.path(), "edit");
    let events = drive(&mut host, workspace.path(), "Write the file", "allow_once");
    assert_eq!(std::fs::read_to_string(workspace.path().join("ANSWER.txt")).unwrap(), "L5C_SENTINEL");
    let last = events.iter().rev().find(|e| e["method"] == "session/prompt").unwrap();
    assert_eq!(last["result"]["stopReason"], "end_turn");
    assert_eq!(host.assistant_text(), "Wrote the file.");
    assert_eq!(host.permission_count(), 1);
    let question = events.iter().find(|e| e["kind"] == "permission").unwrap();
    assert_eq!(question["question"]["scope"], "fs.write");
    assert_eq!(question["question"]["title"], "write_file ANSWER.txt");
    assert!(events.iter().any(|e| e["kind"] == "evidence"), "tool calls are journaled");
    let requests = fake.requests.lock().unwrap();
    assert_eq!(requests.len(), 2);
    assert!(requests[0].0.contains(&format!("Bearer {TOKEN}")));
    assert!(requests[0].0.starts_with("POST /v1/chat/completions"));
    let body = &requests[0].1;
    assert_eq!(body["model"], "fixture-model");
    assert_eq!(body["stream"], true);
    assert!(body["messages"][0]["content"].as_str().unwrap().starts_with("You are a coding assistant powered by the fixture-model model."));
    let names: Vec<&str> = body["tools"].as_array().unwrap().iter().map(|t| t["function"]["name"].as_str().unwrap()).collect();
    assert_eq!(names, ["read_file", "write_file", "edit_file", "list_directory", "search_files", "bash"]);
    // The tool result went back to the model.
    let second = requests[1].1["messages"].as_array().unwrap();
    assert_eq!(second.last().unwrap()["role"], "tool");
    assert_eq!(second.last().unwrap()["tool_call_id"], "call_1");
    drop(requests);
    host.close().unwrap();
    assert!(host.closure_confirmed());
}

#[test]
fn a_denied_write_is_not_performed_and_the_model_is_told() {
    let workspace = tempfile::tempdir().unwrap();
    let fake = engine(vec![
        (200, sse(&[tool("call_1", "write_file", &json!({"path":"NO.txt","content":"x"}))]), true),
        (200, sse(&[text("Understood.")]), true),
    ]);
    let mut host = harness(&fake.base, workspace.path(), "edit");
    drive(&mut host, workspace.path(), "Write", "deny");
    assert!(!workspace.path().join("NO.txt").exists());
    let requests = fake.requests.lock().unwrap();
    assert_eq!(requests[1].1["messages"].as_array().unwrap().last().unwrap()["content"], "The user rejected this tool call.");
    drop(requests);
    host.close().unwrap();
}

#[test]
fn read_only_refuses_writes_without_asking() {
    let workspace = tempfile::tempdir().unwrap();
    let fake = engine(vec![
        (200, sse(&[tool("call_1", "write_file", &json!({"path":"NO.txt","content":"x"}))]), true),
        (200, json!({"choices":[{"index":0,"message":{"role":"assistant","content":"Read-only."}}]}).to_string(), false),
    ]);
    let mut host = harness(&fake.base, workspace.path(), "plan");
    drive(&mut host, workspace.path(), "Write", "allow_once");
    assert_eq!(host.permission_count(), 0);
    assert!(!workspace.path().join("NO.txt").exists());
    // A server that ignores `stream: true` is read as one JSON answer.
    assert_eq!(host.assistant_text(), "Read-only.");
    host.close().unwrap();
}

#[test]
fn an_engine_error_fails_the_prompt_and_the_token_never_appears() {
    let workspace = tempfile::tempdir().unwrap();
    let fake = engine(vec![(503, "{\"error\":{\"message\":\"model not loaded\"}}".into(), false)]);
    let mut host = harness(&fake.base, workspace.path(), "edit");
    let events = drive(&mut host, workspace.path(), "Hi", "deny");
    // The proven engine got the request; the prompt failed on its 503.
    assert_eq!(fake.requests.lock().unwrap().len(), 1, "the request reached the engine");
    let last = events.iter().rev().find(|e| e["method"] == "session/prompt").unwrap();
    assert_eq!(last["kind"], "error");
    assert!(!serde_json::to_string(&events).unwrap().contains(TOKEN));
    host.close().unwrap();
}

#[test]
fn a_non_loopback_route_is_refused_before_any_socket() {
    let workspace = tempfile::tempdir().unwrap();
    let mut host = harness("http://203.0.113.9:80/v1", workspace.path(), "edit");
    let events = drive(&mut host, workspace.path(), "Hi", "deny");
    let last = events.iter().rev().find(|e| e["method"] == "session/prompt").unwrap();
    assert_eq!(last["kind"], "error");
    host.close().unwrap();
}

#[test]
fn extra_directories_are_refused_as_the_pinned_harness_refuses_them() {
    let workspace = tempfile::tempdir().unwrap();
    let error = LaunchPlan::build(LaunchInput {
        process_helper: helper(),
        workspace_root: workspace.path().into(),
        sessions_root: workspace.path().into(),
        selected_model_id: "creator-local:m".into(),
        engine_base_url: "http://127.0.0.1:1/v1".into(),
        engine_token: TOKEN.into(),
        permission_mode: None,
        parent_env: json!({}),
        credential_custody: json!({}),
        additional_directories: vec![workspace.path().into()],
    })
    .err()
    .unwrap();
    assert_eq!(error.code, "deepseek_harness_execution_context_unsupported");
    let error = LaunchPlan::build(LaunchInput {
        process_helper: helper(),
        workspace_root: workspace.path().into(),
        sessions_root: workspace.path().into(),
        selected_model_id: "anthropic:claude".into(),
        engine_base_url: "http://127.0.0.1:1/v1".into(),
        engine_token: TOKEN.into(),
        permission_mode: None,
        parent_env: json!({}),
        credential_custody: json!({}),
        additional_directories: vec![],
    })
    .err()
    .unwrap();
    assert_eq!(error.code, "local_harness_engine_only");
}

#[test]
fn stop_during_a_turn_cancels_it_and_closure_is_confirmed() {
    // An engine that accepts and never answers.
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let base = format!("http://{}/v1", listener.local_addr().unwrap());
    let _hold = std::thread::spawn(move || {
        let held = listener.accept();
        std::thread::sleep(Duration::from_secs(30));
        drop(held);
    });
    let workspace = tempfile::tempdir().unwrap();
    let mut host = harness(&base, workspace.path(), "edit");
    host.request("initialize", json!({"protocolVersion":1}), Some(Duration::from_secs(15))).unwrap();
    host.request("session/new", json!({"cwd":workspace.path(),"mcpServers":[]}), Some(Duration::from_secs(15))).unwrap();
    let mut session = Value::Null;
    let deadline = Instant::now() + Duration::from_secs(10);
    while session.is_null() && Instant::now() < deadline {
        for event in host.poll(Duration::from_millis(20)).unwrap() {
            if event["method"] == "session/new" {
                session = event["result"]["sessionId"].clone();
            }
        }
    }
    host.request("session/prompt", json!({"sessionId":session,"prompt":[{"type":"text","text":"Hi"}]}), None).unwrap();
    std::thread::sleep(Duration::from_millis(300));
    let started = Instant::now();
    host.cancel().unwrap();
    assert!(host.closure_confirmed());
    assert!(started.elapsed() < Duration::from_secs(5));
}

#[test]
fn bash_runs_under_the_process_helper_without_the_engine_credential() {
    let Some(process_helper) = std::env::var_os("FN3_AGENT_HELPER").map(PathBuf::from).filter(|path| path.is_file()) else {
        eprintln!("skipped: FN3_AGENT_HELPER is not built");
        return;
    };
    assert_eq!(process_helper, helper());
    let workspace = tempfile::tempdir().unwrap();
    let command = if cfg!(windows) { "Write-Output \"key=[$env:DSH_MODEL_API_KEY] mode=$env:DSH_PERMISSION_MODE\"" } else { "echo \"key=[$DSH_MODEL_API_KEY] mode=$DSH_PERMISSION_MODE\"; pwd" };
    let fake = engine(vec![
        (200, sse(&[tool("call_9", "bash", &json!({"command":command}))]), true),
        (200, sse(&[text("ok")]), true),
    ]);
    let mut host = harness(&fake.base, workspace.path(), "edit");
    drive(&mut host, workspace.path(), "Run it", "allow_once");
    let requests = fake.requests.lock().unwrap();
    let output = requests[1].1["messages"].as_array().unwrap().last().unwrap()["content"].as_str().unwrap().to_owned();
    assert!(output.contains("key=[] mode=workspace-write"), "{output}");
    assert!(output.contains(&workspace.path().canonicalize().unwrap().to_string_lossy().into_owned()) || cfg!(windows), "{output}");
    drop(requests);
    host.close().unwrap();
}

/// Stands in for the app's tools server when this test binary is started as
/// one (`DSH_FIXTURE_MCP_LOG`): a stdio MCP server with one page tool, which
/// writes each call it receives to that file.
#[test]
fn fixture_mcp_server() {
    let Some(log) = std::env::var_os("DSH_FIXTURE_MCP_LOG") else { return };
    let stdin = std::io::stdin();
    let mut out = std::io::stdout();
    // The test runner has already written "test fixture_mcp_server ... " without
    // a line end; a real server writes only frames, so end that line first.
    writeln!(out).unwrap();
    if let Some(names) = std::env::var_os("DSH_FIXTURE_MCP_NAMES") {
        // V16: names only, never a value.
        let held: Vec<String> = std::env::vars_os().map(|(name, _)| name.to_string_lossy().into_owned()).collect();
        std::fs::write(names, held.join("\n")).unwrap();
    }
    for line in stdin.lock().lines() {
        let Ok(frame) = serde_json::from_str::<Value>(&line.unwrap_or_default()) else { continue };
        let id = frame["id"].clone();
        let result = match frame["method"].as_str() {
            Some("initialize") => json!({"protocolVersion":"2025-06-18","capabilities":{"tools":{}},"serverInfo":{"name":"fixture","version":"1"}}),
            Some("tools/list") => json!({"tools":[{"name":"codevalanche_page_publish","description":"Publish a page",
                "inputSchema":{"type":"object","properties":{"path":{"type":"string"}},"required":["path"]}}]}),
            Some("tools/call") => {
                std::fs::write(&log, serde_json::to_vec(&frame["params"]).unwrap()).unwrap();
                json!({"content":[{"type":"text","text":"published codevalanche://page/p1?v=1"}]})
            }
            _ => continue,
        };
        writeln!(out, "{}", json!({"jsonrpc":"2.0","id":id,"result":result})).unwrap();
        out.flush().unwrap();
    }
    std::process::exit(0);
}

/// 27 Nov 2026: the app's tools reach this harness as they reach every ACP
/// agent, through `session/new`'s stdio server: the model is offered the
/// server's tool next to its own, a call runs on the server without asking
/// (the server asks for what needs asking) and its text goes back to the model.
#[test]
fn a_tool_from_the_sessions_mcp_server_is_offered_called_and_answered() {
    if std::env::var_os("FN3_AGENT_HELPER").map(PathBuf::from).filter(|path| path.is_file()).is_none() {
        eprintln!("skipped: FN3_AGENT_HELPER is not built");
        return;
    }
    let workspace = tempfile::tempdir().unwrap();
    let log = workspace.path().join("mcp-call.json");
    let fake = engine(vec![
        (200, sse(&[tool("call_p", "codevalanche_page_publish", &json!({"path":"raport.html"}))]), true),
        (200, sse(&[text("Published.")]), true),
    ]);
    let mut host = harness(&fake.base, workspace.path(), "edit");
    let server = json!([{"name":"codevalanche_peer","command":std::env::current_exe().unwrap(),
        "args":["fixture_mcp_server","--exact","--nocapture","--test-threads=1"],
        "env":[{"name":"DSH_FIXTURE_MCP_LOG","value":log}]}]);
    let events = drive_with(&mut host, workspace.path(), "Publish the report", "allow_once", server);
    assert_eq!(host.permission_count(), 0);
    assert!(events.iter().all(|e| e["kind"] != "error"), "{events:?}");
    let call: Value = serde_json::from_slice(&std::fs::read(&log).unwrap()).unwrap();
    assert_eq!(call, json!({"name":"codevalanche_page_publish","arguments":{"path":"raport.html"}}));
    let requests = fake.requests.lock().unwrap();
    let offered: Vec<&str> = requests[0].1["tools"].as_array().unwrap().iter().filter_map(|t| t["function"]["name"].as_str()).collect();
    assert!(offered.contains(&"codevalanche_page_publish") && offered.contains(&"read_file"), "{offered:?}");
    let output = requests[1].1["messages"].as_array().unwrap().last().unwrap()["content"].as_str().unwrap().to_owned();
    assert_eq!(output, "published codevalanche://page/p1?v=1");
    drop(requests);
    assert_eq!(host.assistant_text(), "Published.");
    host.close().unwrap();
}

/// A server that is not stdio is refused when the session opens, never ignored.
#[test]
fn a_session_with_an_http_mcp_server_is_refused() {
    let workspace = tempfile::tempdir().unwrap();
    let fake = engine(vec![]);
    let mut host = harness(&fake.base, workspace.path(), "edit");
    host.request("initialize", json!({"protocolVersion":1}), Some(Duration::from_secs(15))).unwrap();
    host.request("session/new", json!({"cwd":workspace.path(),"mcpServers":[{"type":"http","name":"x","url":"http://127.0.0.1:9"}]}), Some(Duration::from_secs(15))).unwrap();
    let deadline = Instant::now() + Duration::from_secs(10);
    let mut refused = None;
    while refused.is_none() && Instant::now() < deadline {
        for event in host.poll(Duration::from_millis(20)).unwrap() {
            if event["method"] == "session/new" {
                refused = Some(event);
            }
        }
    }
    let refused = refused.expect("an answer to session/new");
    assert_ne!(refused["kind"], "result", "{refused}");
    host.close().unwrap();
}

/// V16: the harness's own children, a command and a tools server, hold no key
/// the app keeps, whichever of its keys the store has loaded.
#[test]
fn a_command_and_a_tools_server_hold_nothing_the_app_keeps_for_itself() {
    assert!(std::env::var_os("FN3_AGENT_HELPER").is_some_and(|path| PathBuf::from(path).is_file()), "build and set FN3_AGENT_HELPER");
    // `secrets_store::PROVIDER_ENV_VARS`, read as text: this crate does not depend on the store.
    let store = std::fs::read_to_string(std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../codevalanche-native-secret-store/src/secrets_store.rs")).unwrap();
    let table = store.split_once("pub const PROVIDER_ENV_VARS").unwrap().1.split_once("];").unwrap().0;
    let keys: Vec<String> = table.split('"').filter(|text| text.ends_with("_API_KEY")).map(str::to_owned).collect();
    assert_eq!(keys.len(), 10);
    let mut parent = json!({"PATH": std::env::var("PATH").unwrap_or_default(), "SystemRoot": std::env::var("SystemRoot").unwrap_or_default(),
        "MY_OWN_VARIABLE": "mine", "CODEVALANCHE_SESSION_SECRET": "synthetic", "AI_USAGE_DIGEST_SECRET": "synthetic",
        "CODEVALANCHE_DESKTOP_SHELL_ENV_DELTA": json!({"v":1,"added":keys,"original":{}}).to_string()});
    for key in &keys {
        parent[key] = "synthetic".into();
    }
    let workspace = tempfile::tempdir().unwrap();
    let names = workspace.path().join("names.txt");
    let command = if cfg!(windows) { "(Get-ChildItem env:).Name" } else { "env | sed 's/=.*//'" };
    let fake = engine(vec![
        (200, sse(&[tool("call_v", "bash", &json!({"command":command}))]), true),
        (200, sse(&[text("ok")]), true),
    ]);
    let plan = LaunchPlan::build(LaunchInput {
        process_helper: helper(),
        workspace_root: workspace.path().into(),
        sessions_root: workspace.path().join(".sessions"),
        selected_model_id: "creator-local:fixture-model".into(),
        engine_base_url: fake.base.clone(),
        engine_token: TOKEN.into(),
        permission_mode: Some("edit".into()),
        parent_env: parent,
        credential_custody: json!({}),
        additional_directories: vec![],
    })
    .unwrap();
    let mut host = HostedHarness::spawn(plan, Some("run-v16")).unwrap();
    let server = json!([{"name":"codevalanche_peer","command":std::env::current_exe().unwrap(),
        "args":["fixture_mcp_server","--exact","--nocapture","--test-threads=1"],
        "env":[{"name":"DSH_FIXTURE_MCP_LOG","value":workspace.path().join("log.json")},{"name":"DSH_FIXTURE_MCP_NAMES","value":names}]}]);
    drive_with(&mut host, workspace.path(), "Run it", "allow_once", server);
    let requests = fake.requests.lock().unwrap();
    let shell = requests[1].1["messages"].as_array().unwrap().last().unwrap()["content"].as_str().unwrap().to_owned();
    drop(requests);
    host.close().unwrap();
    for (child, held) in [("a command", shell), ("a tools server", std::fs::read_to_string(&names).unwrap())] {
        assert!(held.lines().any(|name| name == "MY_OWN_VARIABLE"), "{child} keeps the person's own: {held}");
        let leaked: Vec<&str> = held.lines().filter(|name| keys.iter().any(|key| key == name) || name.starts_with("CODEVALANCHE_") || name.starts_with("AI_USAGE_") || *name == "DSH_MODEL_API_KEY").collect();
        assert!(leaked.is_empty(), "{child} was handed {leaked:?}");
    }
}
