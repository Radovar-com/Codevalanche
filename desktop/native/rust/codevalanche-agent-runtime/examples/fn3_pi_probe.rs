//! Developer-only Pi RPC fixture for the Pi actor. A scripted child: no provider,
//! account or profile access. The script (`FN3_PI_SCRIPT`, JSON) holds the Pi
//! state, the models and the steps played once `prompt` is accepted; every frame
//! received is appended to `FN3_FIXTURE_LOG`. Like Pi's own CLI it loads no app
//! hook (n10 NATIV, Pi V3).
//!
//! Launched as the person's own node it reads `fn3-pi-script.json` / writes
//! `fn3-pi-frames.log` beside itself when the environment names none.
//!
//! script: { "runId", "connectionId", "state": {..}, "models": [{provider,id}],
//!           "steps": [ {"emit": frame} | {"await": N} | {"delay": ms} | {"stop": true}
//!                    | {"exit": {"stderr": ..}} ],
//!           "onAbort": [ {"emit": frame} .. ], "promptReply": {..} }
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
fn play(steps: Vec<Value>, responses: Arc<(Mutex<usize>, Condvar)>, stop_marker: Option<std::path::PathBuf>) {
    std::thread::spawn(move || {
        for step in steps {
            if let Some(frame) = step.get("emit") {
                emit(frame.clone());
            } else if let Some(count) = step.get("await").and_then(Value::as_u64) {
                let (seen, signal) = &*responses;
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
    let script_path = std::env::var_os("FN3_PI_SCRIPT").map(std::path::PathBuf::from).or_else(|| beside.as_ref().map(|exe| exe.with_file_name("fn3-pi-script.json")));
    let script: Value = script_path.and_then(|path| std::fs::read_to_string(path).ok()).and_then(|text| serde_json::from_str(&text).ok()).unwrap_or_else(|| json!({}));
    let log_path = std::env::var_os("FN3_FIXTURE_LOG").or_else(|| beside.filter(|exe| exe.with_file_name("fn3-pi-script.json").is_file()).map(|exe| exe.with_file_name("fn3-pi-frames.log").into_os_string()));
    let mut log = log_path.as_ref().map(|path| scratch_append(path).unwrap());
    let stop_marker = log_path.clone().map(|p| std::path::PathBuf::from(p).with_extension("stop"));
    let responses = Arc::new((Mutex::new(0usize), Condvar::new()));
    // B2-stop4: every start of this CLI is one line (a held CLI takes the next turn).
    if let Some(path) = std::env::var_os("FN3_FIXTURE_NATIVE_LAUNCHES") {
        use std::io::Write as _;
        let mut file = scratch_append(path).unwrap();
        writeln!(file, "launch").unwrap();
    }
    let mut state = script["state"].clone();
    let mut turns = 0usize;
    for line in io::stdin().lock().lines() {
        let Ok(line) = line else { break };
        if let Some(file) = log.as_mut() {
            writeln!(file, "{line}").unwrap();
            file.flush().unwrap();
        }
        let Ok(frame) = serde_json::from_str::<Value>(&line) else { continue };
        let kind = frame["type"].as_str().unwrap_or_default().to_owned();
        if kind == "extension_ui_response" {
            let (count, signal) = &*responses;
            *count.lock().unwrap() += 1;
            signal.notify_all();
            continue;
        }
        let id = frame["id"].clone();
        let reply = |data: Value| emit(json!({"type": "response", "id": id, "command": kind, "success": true, "data": data}));
        match kind.as_str() {
            "get_state" => {
                reply(state.clone());
            }
            "get_available_models" => reply(json!({"models": script["models"]})),
            "set_model" => {
                let model = json!({"provider": frame["provider"], "id": frame["modelId"]});
                state["model"] = model.clone();
                reply(model);
            }
            "switch_session" => {
                if script["switchRefused"] == true {
                    reply(json!({"cancelled": true}));
                } else {
                    reply(json!({"cancelled": false}));
                }
            }
            "prompt" => {
                reply(script["promptReply"].as_object().map(|_| script["promptReply"].clone()).unwrap_or_else(|| json!({"disposition": "started"})));
                // Each prompt is a turn of its own (the next message to the same Pi).
                turns += 1;
                let steps = if turns == 2 && script["secondSteps"].is_array() {
                    &script["secondSteps"]
                } else {
                    &script["steps"]
                };
                play(steps.as_array().cloned().unwrap_or_default(), responses.clone(), stop_marker.clone());
            }
            "abort" => {
                reply(Value::Null);
                play(script["onAbort"].as_array().cloned().unwrap_or_default(), responses.clone(), stop_marker.clone());
            }
            _ => reply(Value::Null),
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
