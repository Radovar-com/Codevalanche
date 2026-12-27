//! Developer-only Muse MSP fixture for the Muse actor. A scripted child: no
//! provider, account or profile access. The script (`FN3_MUSE_SCRIPT`, JSON)
//! holds the handshake, the session, the models and the steps played once
//! `turn/start` is accepted; every frame received is appended to
//! `FN3_FIXTURE_LOG`.
//!
//! script: { "handshake": {..}, "session": {..}, "models": [{providerId,modelId}],
//!           "ack": {..}, "steps": [ {"emit": frame} | {"await": N} | {"delay": ms} | {"stop": true}
//!                                | {"exit": {"stderr": ..}} ],
//!           "onCancel": [ {"emit": frame} .. ], "decide": {"terminal": true} }
use serde_json::{json, Value};
use std::{
    io::{self, BufRead, Write},
    sync::{Arc, Condvar, Mutex},
    time::Duration,
};

fn emit(value: Value) {
    let mut out = io::stdout().lock();
    writeln!(out, "{value}").unwrap();
    out.flush().unwrap();
}
/// n10 NATIV / B2-stop3: a dev server a turn starts (`{"server": true}`); it
/// writes its address to `FN3_FIXTURE_HTTP_ADDRESS`.
fn http_child() {
    use std::io::Read;
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    codevalanche_fs_journal::atomic::replace_file(std::env::var_os("FN3_FIXTURE_HTTP_ADDRESS").unwrap().as_ref(), listener.local_addr().unwrap().to_string().as_bytes()).unwrap(); // whole: a test reads it at once
    for stream in listener.incoming() {
        let mut stream = stream.unwrap();
        let mut request = [0u8; 1024];
        let _ = stream.read(&mut request);
        let _ = stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 5\r\nConnection: close\r\n\r\nalive");
    }
}
fn start_server() {
    let mut child = std::process::Command::new(std::env::current_exe().unwrap());
    child.arg("--http-child").stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        child.creation_flags(0x08000000);
    }
    child.spawn().unwrap();
}
fn play(steps: Vec<Value>, decided: Arc<(Mutex<usize>, Condvar)>, stop_marker: Option<std::path::PathBuf>) {
    std::thread::spawn(move || {
        for step in steps {
            if let Some(frame) = step.get("emit") {
                emit(frame.clone());
            } else if let Some(count) = step.get("await").and_then(Value::as_u64) {
                let (seen, signal) = &*decided;
                let mut seen = seen.lock().unwrap();
                while (*seen as u64) < count {
                    seen = signal.wait_timeout(seen, Duration::from_secs(10)).unwrap().0;
                }
            } else if step.get("server").is_some() {
                start_server();
            } else if let Some(ms) = step.get("delay").and_then(Value::as_u64) {
                std::thread::sleep(Duration::from_millis(ms));
            } else if step.get("stop").is_some() {
                if let Some(marker) = &stop_marker {
                    let _ = scratch_write(marker, "stop");
                }
            } else if let Some(exit) = step.get("exit") {
                if let Some(text) = exit["stderr"].as_str() {
                    eprintln!("{text}");
                }
                std::process::exit(1);
            }
            std::thread::sleep(Duration::from_millis(5));
        }
    });
}
fn main() {
    if std::env::args().any(|arg| arg == "--http-child") {
        return http_child();
    }
    let beside = std::env::current_exe().ok();
    let script_path = std::env::var_os("FN3_MUSE_SCRIPT").map(std::path::PathBuf::from).or_else(|| beside.as_ref().map(|exe| exe.with_file_name("fn3-muse-script.json")));
    let script: Value = script_path.and_then(|path| std::fs::read_to_string(path).ok()).and_then(|text| serde_json::from_str(&text).ok()).unwrap_or_else(|| json!({}));
    let log_path = std::env::var_os("FN3_FIXTURE_LOG").or_else(|| beside.filter(|exe| exe.with_file_name("fn3-muse-script.json").is_file()).map(|exe| exe.with_file_name("fn3-muse-frames.log").into_os_string()));
    let mut log = log_path.as_ref().map(|path| scratch_append(path).unwrap());
    let stop_marker = log_path.clone().map(|p| std::path::PathBuf::from(p).with_extension("stop"));
    let decided = Arc::new((Mutex::new(0usize), Condvar::new()));
    let mut turns = 0usize;
    if let Some(path) = std::env::var_os("FN3_FIXTURE_NATIVE_LAUNCHES") {
        use std::io::Write as _;
        let mut file = scratch_append(path).unwrap();
        writeln!(file, "launch").unwrap();
    }
    for line in io::stdin().lock().lines() {
        let Ok(line) = line else { break };
        if let Some(file) = log.as_mut() {
            writeln!(file, "{line}").unwrap();
            file.flush().unwrap();
        }
        let Ok(frame) = serde_json::from_str::<Value>(&line) else { continue };
        let method = frame["method"].as_str().unwrap_or_default().to_owned();
        let (id, command) = (frame["id"].clone(), frame["params"]["commandId"].clone());
        if id.is_null() {
            continue;
        }
        let reply = |mut result: Value| {
            if !command.is_null() {
                result["commandId"] = command.clone();
            }
            emit(json!({"jsonrpc": "2.0", "id": id, "result": result}));
        };
        match method.as_str() {
            // `$CWD` in the handshake is the folder the fixture runs in (the profile's home).
            "initialize" => reply(serde_json::from_str(&script["handshake"].to_string().replace("$CWD", &std::env::current_dir().map(|d| d.to_string_lossy().replace('\\', "\\\\")).unwrap_or_default())).unwrap_or(Value::Null)),
            "session/start" | "session/resume" => {
                let mut opened = json!({"session": script["session"], "viewCursor": "c1"});
                if method == "session/resume" {
                    opened["pendingRequests"] = json!([]);
                    opened["history"] = json!({});
                }
                reply(opened)
            }
            "model/list" => reply(json!({"models": script["models"]})),
            "session/setModel" => {
                reply(json!({"status": "accepted"}));
                emit(json!({"jsonrpc": "2.0", "method": "session/modelChanged", "params": {"sessionId": script["session"]["sessionId"], "providerId": frame["params"]["model"]["providerId"], "modelId": frame["params"]["model"]["modelId"]}}));
            }
            "turn/start" => {
                // B2-stop4: each turn/start is a turn of its own, `turn-<n>`.
                turns += 1;
                let turn = format!("turn-{turns}");
                let ack = script["ack"].as_object().map(|_| script["ack"].clone()).unwrap_or_else(|| json!({"status": "accepted", "turnId": "turn-1", "disposition": "started", "startedNewTurn": true}));
                let renumber = |value: Value| -> Value { serde_json::from_str(&value.to_string().replace("\"turn-1\"", &format!("\"{turn}\""))).unwrap() };
                reply(renumber(ack));
                let steps = if turns == 2 && script["secondSteps"].is_array() {
                    &script["secondSteps"]
                } else {
                    &script["steps"]
                };
                play(renumber(steps.clone()).as_array().cloned().unwrap_or_default(), decided.clone(), stop_marker.clone());
            }
            "approval/decide" => {
                reply(json!({"status": "accepted", "approvalId": frame["params"]["approvalId"], "terminal": script["decide"]["terminal"] != false}));
                let (count, signal) = &*decided;
                *count.lock().unwrap() += 1;
                signal.notify_all();
            }
            "turn/cancel" => {
                reply(json!({"status": "accepted", "turnId": frame["params"]["turnId"]}));
                play(script["onCancel"].as_array().cloned().unwrap_or_default(), decided.clone(), stop_marker.clone());
            }
            _ => reply(json!({})),
        }
    }
}

/// Probe output goes through the canonical scratch doors (P12).
fn scratch_write(path: impl AsRef<std::path::Path>, bytes: impl AsRef<[u8]>) -> std::io::Result<()> {
    codevalanche_fs_journal::atomic::write_scratch_file(path.as_ref(), bytes.as_ref())
}
fn scratch_append(path: impl AsRef<std::path::Path>) -> std::io::Result<std::fs::File> {
    codevalanche_fs_journal::atomic::open_append(path.as_ref())
}
