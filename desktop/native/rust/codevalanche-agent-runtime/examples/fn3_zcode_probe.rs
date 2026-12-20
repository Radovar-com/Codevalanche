//! Developer-only ZCode `app-server` fixture for the ZCode actor. A scripted
//! server: no provider, account or profile access. The script (`FN3_ZCODE_SCRIPT`,
//! JSON) holds the replies per method and the steps played once `session/send`
//! is answered; every frame received is appended to `FN3_FIXTURE_LOG`.
//!
//! Launched as the person's "own ZCode runtime" it answers `<bundle> version`, and
//! reads `fn3-zcode-script.json` / writes `fn3-zcode-frames.log` beside itself when
//! the environment names none (a ZCode child gets a narrow environment).
//!
//! script: { "replies": { method: [ {"result": ..} | {"error": true} ] },
//!           "steps": [ {"notify":{method,params}} | {"request":{id,method,params}}
//!                    | {"await":N} | {"delay":ms} | {"stop":true} | {"exit":{"stderr":..}} ] }
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    io::{self, BufRead, Write},
    sync::{Arc, Condvar, Mutex},
    time::Duration,
};

fn emit(value: Value) {
    let mut out = io::stdout().lock();
    writeln!(out, "{value}").unwrap();
    out.flush().unwrap();
}
fn main() {
    if std::env::args().nth(2).as_deref() == Some("version") {
        println!("0.16.9");
        return;
    }
    let beside = std::env::current_exe().ok();
    let script_path = std::env::var_os("FN3_ZCODE_SCRIPT").map(std::path::PathBuf::from).or_else(|| beside.as_ref().map(|exe| exe.with_file_name("fn3-zcode-script.json")));
    let script: Value = script_path
        .and_then(|path| std::fs::read_to_string(path).ok())
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or_else(|| json!({}));
    let log_path = std::env::var_os("FN3_FIXTURE_LOG").or_else(|| {
        beside.filter(|exe| exe.with_file_name("fn3-zcode-script.json").is_file()).map(|exe| exe.with_file_name("fn3-zcode-frames.log").into_os_string())
    });
    let log = Arc::new(Mutex::new(log_path.as_ref().map(|path| scratch_append(path).unwrap())));
    let responses = Arc::new((Mutex::new(0usize), Condvar::new()));
    let mut counters: HashMap<String, usize> = HashMap::new();
    let mut sends = 0usize;
    // B2-stop4: every start of this CLI is one line (a held CLI takes the next turn).
    if let Some(path) = std::env::var_os("FN3_FIXTURE_NATIVE_LAUNCHES") {
        let mut file = scratch_append(path).unwrap();
        writeln!(file, "launch").unwrap();
    }
    for line in io::stdin().lock().lines() {
        let Ok(line) = line else { break };
        if let Some(file) = log.lock().unwrap().as_mut() {
            writeln!(file, "{line}").unwrap();
            file.flush().unwrap();
        }
        let Ok(frame) = serde_json::from_str::<Value>(&line) else { continue };
        let Some(method) = frame["method"].as_str() else {
            // The client's answer to a request this server made.
            let (count, signal) = &*responses;
            *count.lock().unwrap() += 1;
            signal.notify_all();
            continue;
        };
        let id = frame["id"].clone();
        let list = script["replies"][method].as_array().cloned().unwrap_or_default();
        let index = counters.entry(method.to_owned()).or_insert(0);
        let reply = list.get((*index).min(list.len().saturating_sub(1))).cloned().unwrap_or_else(|| json!({"result": {}}));
        *index += 1;
        if reply["error"] == true {
            emit(json!({"id": id, "error": {"code": -32000, "message": "scripted failure"}}));
        } else {
            emit(json!({"id": id, "result": reply["result"]}));
        }
        if method == "session/send" && reply["error"] != true {
            // Each send is a turn of its own: the script's first input id and
            // turn id are this send's (`<turn>-<n>` after the first).
            sends += 1;
            let mut steps = script["steps"].clone();
            let first = steps[0]["notify"]["params"]["payload"]["inputId"].as_str().map(str::to_owned);
            let turn = steps[0]["notify"]["params"]["turnId"].as_str().map(str::to_owned);
            if sends > 1 {
                let mut text = steps.to_string();
                if let (Some(first), Some(input)) = (first, frame["params"]["inputId"].as_str()) { text = text.replace(&first, input); }
                if let Some(turn) = turn { text = text.replace(&format!("\"{turn}\""), &format!("\"{turn}-{sends}\"")); }
                steps = serde_json::from_str(&text).unwrap();
            }
            let steps = steps.as_array().cloned().unwrap_or_default();
            let responses = responses.clone();
            let stop_marker = log_path.clone().map(|p| std::path::PathBuf::from(p).with_extension("stop"));
            std::thread::spawn(move || {
                for step in steps {
                    if let Some(notify) = step.get("notify") {
                        emit(json!({"method": notify["method"], "params": notify["params"]}));
                    } else if let Some(request) = step.get("request") {
                        emit(json!({"id": request["id"], "method": request["method"], "params": request["params"]}));
                    } else if let Some(count) = step.get("await").and_then(Value::as_u64) {
                        let (seen, signal) = &*responses;
                        let mut seen = seen.lock().unwrap();
                        while (*seen as u64) < count {
                            seen = signal.wait_timeout(seen, Duration::from_secs(10)).unwrap().0;
                        }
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
                    // Let the client read one step before the next arrives.
                    std::thread::sleep(Duration::from_millis(5));
                }
            });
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
