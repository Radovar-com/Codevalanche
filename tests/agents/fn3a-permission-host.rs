use codevalanche_claude_permission_bridge::host::{BridgeHost, RunOptions};
use codevalanche_claude_permission_bridge::post;
use serde_json::json;
use std::sync::{Arc, Mutex};
static SERIAL: Mutex<()> = Mutex::new(());

#[test]
fn next_acp_plan_survives_the_previous_turn_closing_during_preparation() {
    let _guard = SERIAL.lock().unwrap();
    let root = tempfile::tempdir().unwrap();
    let options = |name| RunOptions::new(root.path(), std::env::current_exe().unwrap(), name);
    let host = BridgeHost::acquire().unwrap();
    let previous = host.prepare(options("first"), Arc::new(|_, _| Ok(json!({})))).unwrap();
    let lease = previous.lease();
    let next = BridgeHost::reserve().unwrap();
    let abandoned = BridgeHost::reserve().unwrap();
    // The earlier actor ends after the next one has chosen its listener,
    // before the next MCP server has published its own route.
    previous.cleanup().unwrap();
    drop(lease);
    drop(abandoned);
    assert_eq!(host.stats(), (1, 0));
    let current = next.prepare(options("second"), Arc::new(|_, _| Ok(json!({})))).unwrap();
    assert_ne!(previous.token(), current.token());
    assert_eq!(host.stats(), (1, 1));
    let unused = BridgeHost::reserve().unwrap();
    current.cleanup().unwrap();
    assert_eq!(host.stats(), (1, 0));
    drop(unused);
    assert_eq!(host.stats(), (0, 0));
}

#[test]
fn http_framing_refuses_oversized_headers_and_bodies_before_tool_dispatch() {
    use std::{
        io::{BufRead, BufReader, Write},
        net::TcpStream,
        time::Duration,
    };
    let _guard = SERIAL.lock().unwrap();
    let root = tempfile::tempdir().unwrap();
    let host = BridgeHost::acquire().unwrap();
    let plan = host
        .prepare(
            RunOptions::new(root.path(), std::env::current_exe().unwrap(), "bounds"),
            Arc::new(|_, _| panic!("oversized input reached a tool handler")),
        )
        .unwrap();
    let address = host
        .url()
        .trim_start_matches("http://")
        .split('/')
        .next()
        .unwrap();
    let mut stream = TcpStream::connect(address).unwrap();
    stream
        .set_read_timeout(Some(Duration::from_secs(2)))
        .unwrap();
    let _ = stream
        .write_all(format!("POST /permission HTTP/1.1\r\nX: {}", "x".repeat(20000)).as_bytes());
    let mut response = String::new();
    BufReader::new(stream).read_line(&mut response).unwrap();
    assert!(response.starts_with("HTTP/1.1 431"), "{response:?}");
    let mut stream = TcpStream::connect(address).unwrap();
    stream
        .set_read_timeout(Some(Duration::from_secs(2)))
        .unwrap();
    stream.write_all(format!("POST /permission HTTP/1.1\r\nAuthorization: Bearer {}\r\nContent-Length: {}\r\n\r\n",plan.token(),usize::MAX).as_bytes()).unwrap();
    response.clear();
    BufReader::new(stream).read_line(&mut response).unwrap();
    assert!(response.starts_with("HTTP/1.1 413"), "{response:?}");
    plan.cleanup().unwrap();
}

/// Agents start and end while others call their tools.
#[cfg(windows)]
#[test]
fn a_program_started_during_a_call_does_not_hold_the_answer_open() {
    use std::{
        io::{Read, Write},
        net::TcpStream,
        process::{Child, Command, Stdio},
        time::Duration,
    };
    let _guard = SERIAL.lock().unwrap();
    let root = tempfile::tempdir().unwrap();
    let host = BridgeHost::acquire().unwrap();
    let started: Arc<Mutex<Option<Child>>> = Arc::default();
    let child = started.clone();
    let plan = host
        .prepare(
            RunOptions::new(root.path(), std::env::current_exe().unwrap(), "child")
                .enable("CODEVALANCHE_COMPUTER_USE_ENABLED"),
            Arc::new(move |_, _| {
                *child.lock().unwrap() = Some(
                    Command::new("ping")
                        .args(["-n", "30", "127.0.0.1"])
                        .stdin(Stdio::null())
                        .stdout(Stdio::piped())
                        .spawn()
                        .unwrap(),
                );
                Ok(json!({"answered":true}))
            }),
        )
        .unwrap();
    let address = host.url().trim_start_matches("http://").split('/').next().unwrap();
    let mut stream = TcpStream::connect(address).unwrap();
    stream.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
    let body = json!({"kind":"computer_use","tool":"computer_list_apps","arguments":{}}).to_string();
    write!(stream, "POST /permission HTTP/1.1\r\nAuthorization: Bearer {}\r\nContent-Length: {}\r\n\r\n{body}", plan.token(), body.len()).unwrap();
    let mut response = String::new();
    let read = stream.read_to_string(&mut response);
    let mut child = started.lock().unwrap().take().expect("the call started its program");
    let running = child.try_wait().unwrap().is_none();
    child.kill().unwrap();
    child.wait().unwrap();
    assert!(running, "the program ended before the answer was read");
    assert!(read.is_ok(), "the answer stayed open: {read:?}, {response:?}");
    assert!(response.contains("\"answered\":true"), "{response:?}");
    plan.cleanup().unwrap();
}

#[test]
fn tokens_isolate_runs_and_lease_holds_routes_releases() {
    let _guard = SERIAL.lock().unwrap();
    let root = tempfile::tempdir().unwrap();
    let host = BridgeHost::acquire().unwrap();
    let seen = Arc::new(Mutex::new(Vec::new()));
    let register = |id: &str| {
        let seen = seen.clone();
        let id = id.to_owned();
        host.prepare(
            RunOptions::new(root.path(), std::env::current_exe().unwrap(), &id)
                .enable("CODEVALANCHE_PEER_TOOLS_ENABLED"),
            Arc::new(move |_, cancel| {
                assert!(!cancel.is_cancelled());
                seen.lock().unwrap().push(id.clone());
                Ok(json!({"content":[{"type":"text","text":id}]}))
            }),
        )
        .unwrap()
    };
    let a = register("a");
    let b = register("b");
    assert_ne!(a.token(), b.token());
    assert_eq!(host.stats(), (1, 2));
    let body = json!({"kind":"peer","tool":"codevalanche_list_tasks","callId":"1","arguments":{}});
    assert_eq!(
        post(host.url(), a.token(), &body).unwrap()["content"][0]["text"],
        "a"
    );
    assert!(post(host.url(), "unknown", &body).is_err());
    let lease = a.lease();
    a.cleanup().unwrap();
    lease.route(None);
    assert_eq!(
        post(host.url(), a.token(), &body).unwrap()["message"],
        "claude_permission_bridge_run_ended"
    );
    lease.hold();
    let url = host.url().to_owned();
    let token = a.token().to_owned();
    let request = body.clone();
    let waiting = std::thread::spawn(move || post(&url, &token, &request));
    std::thread::sleep(std::time::Duration::from_millis(30));
    assert!(!waiting.is_finished());
    lease.route(Some(&b));
    assert_eq!(waiting.join().unwrap().unwrap()["content"][0]["text"], "b");
    b.cleanup().unwrap();
    assert_eq!(host.stats(), (1, 1));
    lease.release();
    assert_eq!(host.stats(), (0, 0));
    assert_eq!(*seen.lock().unwrap(), vec!["a", "b"]);
    assert!(!a.config_path().exists());
    assert!(!b.config_path().exists());
}

#[test]
fn computer_cancellation_before_arrival_and_cleanup_reach_handler() {
    let _guard = SERIAL.lock().unwrap();
    let root = tempfile::tempdir().unwrap();
    let host = BridgeHost::acquire().unwrap();
    let plan=host.prepare(RunOptions::new(root.path(),std::env::current_exe().unwrap(),"cancel").enable("CODEVALANCHE_COMPUTER_USE_ENABLED"),Arc::new(|_,cancel|Ok(json!({"content":[{"type":"text","text":if cancel.is_cancelled(){"interrupted"}else{"approved"}}]})))).unwrap();
    post(
        host.url(),
        plan.token(),
        &json!({"kind":"computer_use_cancel","callNonce":"first"}),
    )
    .unwrap();
    let result=post(host.url(),plan.token(),&json!({"kind":"computer_use","tool":"computer_list_windows","callNonce":"first","arguments":{}})).unwrap();
    assert_eq!(result["content"][0]["text"], "interrupted");
    assert_eq!(
        post(host.url(), plan.token(), &json!({"tool_name":"Bash"})).unwrap()["message"],
        "claude_permission_bridge_tool_unknown"
    );
    plan.cleanup().unwrap();
    assert_eq!(host.stats(), (0, 0));
}

#[test]
fn configs_preserve_base_settings_and_progressive_offer_and_private_location() {
    let _guard = SERIAL.lock().unwrap();
    let root = tempfile::tempdir().unwrap();
    let host = BridgeHost::acquire().unwrap();
    let mut options = RunOptions::new(root.path(), std::env::current_exe().unwrap(), "config")
        .enable("CODEVALANCHE_COMPUTER_USE_ENABLED")
        .enable("CODEVALANCHE_PROGRESSIVE_TOOLS");
    options.server_name = "custom".into();
    options.base_settings =
        json!({"customSetting":42,"mcpServers":{"existing":{"command":"existing"}}});
    let plan = host
        .prepare(options, Arc::new(|_, _| Ok(json!({}))))
        .unwrap();
    let config: serde_json::Value =
        serde_json::from_slice(&std::fs::read(plan.config_path()).unwrap()).unwrap();
    assert_eq!(config["customSetting"], 42);
    assert_eq!(config["mcpServers"]["existing"]["command"], "existing");
    assert_eq!(config["mcpServers"]["custom"], plan.server);
    assert_eq!(
        plan.pre_allowed_tool_names,
        vec!["mcp__custom__read_tool_guide"]
    );
    assert!(plan.config_path().starts_with(root.path()));
    let mut env = std::collections::HashMap::new();
    assert_eq!(
        codevalanche_claude_permission_bridge::host::resolve_private_root(&env),
        None
    );
    env.insert(
        "CODEVALANCHE_DESKTOP_USER_DATA_DIR".into(),
        "relative".into(),
    );
    assert_eq!(
        codevalanche_claude_permission_bridge::host::resolve_private_root(&env),
        None
    );
    env.insert(
        "CODEVALANCHE_DESKTOP_USER_DATA_DIR".into(),
        root.path().to_string_lossy().into(),
    );
    assert_eq!(
        codevalanche_claude_permission_bridge::host::resolve_private_root(&env),
        Some(root.path().join("harness-private"))
    );
    plan.cleanup().unwrap();
}

/// A late call of an ended run is refused, never answered by another live run.
/// What waited for a turn that never came, or was in flight at the end, ends too.
#[test]
fn an_ended_runs_calls_are_refused_and_never_left_waiting() {
    use std::{sync::mpsc, thread, time::Duration};
    let _guard = SERIAL.lock().unwrap();
    let root = tempfile::tempdir().unwrap();
    let host = BridgeHost::acquire().unwrap();
    let body = json!({"kind":"peer","tool":"codevalanche_list_tasks","callId":"1","arguments":{}});
    let options = |id: &str| RunOptions::new(root.path(), std::env::current_exe().unwrap(), id).enable("CODEVALANCHE_PEER_TOOLS_ENABLED");
    let live = host.prepare(options("live"), Arc::new(|_, _| Ok(json!({"run":"live"})))).unwrap();
    let (entered, arrived) = mpsc::channel();
    let ended = host
        .prepare(
            options("ended"),
            Arc::new(move |_, cancel| {
                entered.send(()).unwrap();
                while !cancel.is_cancelled() {
                    thread::yield_now();
                }
                Err("peer_call_cancelled".into())
            }),
        )
        .unwrap();
    let call = |token: &str| {
        let (url, token, body) = (host.url().to_owned(), token.to_owned(), body.clone());
        thread::spawn(move || post(&url, &token, &body))
    };
    let in_flight = call(ended.token());
    arrived.recv_timeout(Duration::from_secs(5)).unwrap();
    ended.cleanup().unwrap();
    assert_eq!(in_flight.join().unwrap().unwrap()["message"], "peer_call_cancelled");
    assert!(post(host.url(), ended.token(), &body).is_err(), "the ended run's token reached a live run");
    assert_eq!(post(host.url(), live.token(), &body).unwrap()["run"], "live");

    let lease = live.lease();
    lease.hold();
    let waiting = call(live.token());
    lease.route(None);
    assert_eq!(waiting.join().unwrap().unwrap()["message"], "claude_permission_bridge_run_ended");
    live.cleanup().unwrap();
    lease.release();
    assert_eq!(host.stats(), (0, 0));
}

/// Two calls under one id would act twice; a tool this run was not given is refused.
#[test]
fn a_repeated_computer_call_and_a_tool_not_offered_are_refused_before_the_handler() {
    let _guard = SERIAL.lock().unwrap();
    let root = tempfile::tempdir().unwrap();
    let host = BridgeHost::acquire().unwrap();
    let (url, own) = (host.url().to_owned(), Arc::new(Mutex::new(String::new())));
    let token = own.clone();
    let body = json!({"kind":"computer_use","tool":"computer_list_windows","callNonce":"same","arguments":{}});
    let again = body.clone();
    let run = host
        .prepare(
            RunOptions::new(root.path(), std::env::current_exe().unwrap(), "same").enable("CODEVALANCHE_COMPUTER_USE_ENABLED"),
            Arc::new(move |call, _| {
                let repeated = post(&url, &token.lock().unwrap(), &again).unwrap();
                Ok(json!({"repeated":repeated["message"],"turn":call["turn_id"]}))
            }),
        )
        .unwrap();
    *own.lock().unwrap() = run.token().to_owned();
    assert_eq!(post(host.url(), run.token(), &body).unwrap(), json!({"repeated":"computer_use_request_id_duplicate","turn":"claude:same"}));
    let bare = host
        .prepare(RunOptions::new(root.path(), std::env::current_exe().unwrap(), "bare"), Arc::new(|_, _| panic!("a tool nobody offered")))
        .unwrap();
    assert_eq!(post(host.url(), bare.token(), &body).unwrap()["message"], "claude_computer_use_tool_unavailable");
    bare.cleanup().unwrap();
    run.cleanup().unwrap();
}
