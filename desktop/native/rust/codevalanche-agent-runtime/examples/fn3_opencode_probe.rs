//! Developer-only OpenCode server fixture for the OpenCode actor. A scripted
//! server: no provider, account or profile access. It prints OpenCode's startup
//! line, then answers the loopback HTTP API as the script says (the script is
//! JSON in `FN3_OPENCODE_SCRIPT`); every request is appended to `FN3_FIXTURE_LOG`.
//!
//! The setup probes read more of the API: `providerBody` is the `/provider` answer (else
//! `connected` and `models`), `connectedAfterAuth` replaces `connected` once the OAuth
//! callback was made, `authMethods` is the `/provider/auth` answer, `authorize` the
//! authorize answer, `callback` the callback answer, `sessionModel` the model a session
//! reports, and `directory` defaults to the directory the request named.
//!
//! script: { "version": "1.19.3", "connected": ["openai"], "directory": "/w",
//!           "steps": [ {"emit": event} | {"await": N} | {"delay": ms} | {"stop": true} ],
//!           "permissions": [ request ], "questions": [ request ], "abortOk": true }
//! `$MSG` in an event is the message id the prompt carried.
use serde_json::{json, Value};
use std::{
    io::{BufRead, BufReader, Read, Write},
    net::{TcpListener, TcpStream},
    sync::{Arc, Condvar, Mutex},
    time::Duration,
};

struct State {
    script: Value,
    log: Option<Mutex<std::fs::File>>,
    stop_marker: Option<std::path::PathBuf>,
    feed: Mutex<Option<TcpStream>>,
    replies: (Mutex<usize>, Condvar),
    message: Mutex<String>,
    password: String,
    authorized: std::sync::atomic::AtomicBool,
}

fn respond(socket: &mut TcpStream, status: u16, body: Option<&Value>) {
    let text = body.map(|b| b.to_string()).unwrap_or_default();
    let reason = if status == 204 { "No Content" } else if status == 200 { "OK" } else { "Error" };
    let head = if status == 204 { format!("HTTP/1.1 204 {reason}\r\nConnection: close\r\n\r\n") } else {
        format!("HTTP/1.1 {status} {reason}\r\ncontent-type: application/json\r\ncontent-length: {}\r\nConnection: close\r\n\r\n{text}", text.len())
    };
    let _ = socket.write_all(head.as_bytes());
}
fn send(state: &State, event: &Value) {
    let message = state.message.lock().unwrap().clone();
    let text = event.to_string().replace("$MSG", &message);
    if let Some(feed) = state.feed.lock().unwrap().as_mut() {
        let _ = feed.write_all(format!("data: {text}\n\n").as_bytes());
        let _ = feed.flush();
    }
}
/// B2-stop4: each prompt is a turn of its own; its message and part ids are numbered.
static TURNS: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
fn play(state: Arc<State>) {
    let turn = TURNS.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1;
    std::thread::spawn(move || {
        let steps = if turn == 2 && state.script["secondSteps"].is_array() {
            &state.script["secondSteps"]
        } else {
            &state.script["steps"]
        };
        for step in steps.as_array().cloned().unwrap_or_default() {
            if let Some(event) = step.get("emit") {
                let event = if turn == 1 { event.clone() } else {
                    serde_json::from_str(&event.to_string().replace("\"msg_a1\"", &format!("\"msg_a{turn}\"")).replace("\"prt_1\"", &format!("\"prt_{turn}\""))).unwrap()
                };
                send(&state, &event);
            } else if let Some(count) = step.get("await").and_then(Value::as_u64) {
                let (seen, signal) = &state.replies;
                let mut seen = seen.lock().unwrap();
                while (*seen as u64) < count {
                    seen = signal.wait_timeout(seen, Duration::from_secs(10)).unwrap().0;
                }
            } else if let Some(ms) = step.get("delay").and_then(Value::as_u64) {
                std::thread::sleep(Duration::from_millis(ms));
            } else if step.get("stop").is_some() {
                if let Some(marker) = &state.stop_marker {
                    let _ = scratch_write(marker, "stop");
                }
            }
            std::thread::sleep(Duration::from_millis(5));
        }
    });
}

fn handle(state: Arc<State>, mut socket: TcpStream) {
    let mut reader = BufReader::new(socket.try_clone().unwrap());
    let mut line = String::new();
    if reader.read_line(&mut line).unwrap_or(0) == 0 {
        return;
    }
    let mut parts = line.split_whitespace();
    let (method, path) = (parts.next().unwrap_or("").to_owned(), parts.next().unwrap_or("").to_owned());
    let mut length = 0usize;
    let mut authorization = String::new();
    let mut named_directory = String::new();
    loop {
        let mut header = String::new();
        if reader.read_line(&mut header).unwrap_or(0) == 0 || header.trim().is_empty() {
            break;
        }
        let lower = header.to_ascii_lowercase();
        if let Some(value) = lower.strip_prefix("content-length:") {
            length = value.trim().parse().unwrap_or(0);
        }
        if lower.starts_with("x-opencode-directory:") {
            named_directory = header.splitn(2, ':').nth(1).unwrap_or("").trim().to_owned();
        }
        if lower.starts_with("authorization:") {
            authorization = header.splitn(2, ':').nth(1).unwrap_or("").trim().to_owned();
        }
    }
    let mut body = vec![0u8; length];
    let _ = reader.read_exact(&mut body);
    let body: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
    if let Some(log) = &state.log {
        let mut log = log.lock().unwrap();
        let _ = writeln!(log, "{}", json!({"method": method, "path": path, "body": body, "authorized": authorization == expected(&state.password)}));
    }
    if authorization != expected(&state.password) {
        return respond(&mut socket, 401, Some(&json!({})));
    }
    let script = &state.script;
    let directory = script["directory"].as_str().unwrap_or(if named_directory.is_empty() { "/w" } else { &named_directory });
    let session = json!({"id": "ses_fake1", "directory": directory});
    match (method.as_str(), path.as_str()) {
        ("GET", "/global/health") => respond(&mut socket, 200, Some(&json!({"healthy": true, "version": script["version"].as_str().unwrap_or("1.19.3")}))),
        ("GET", "/config") => respond(&mut socket, 200, Some(&json!({"enabled_providers": [script["provider"].as_str().unwrap_or("openai")]}))),
        ("GET", "/provider") => {
            let after = state.authorized.load(std::sync::atomic::Ordering::SeqCst) && script.get("connectedAfterAuth").is_some();
            let mut body = script.get("providerBody").cloned().unwrap_or_else(|| json!({"connected": script.get("connected").cloned().unwrap_or(json!(["openai"]))}));
            if after {
                body["connected"] = script["connectedAfterAuth"].clone();
            }
            respond(&mut socket, 200, Some(&body))
        }
        ("GET", "/provider/auth") => respond(&mut socket, 200, Some(&script.get("authMethods").cloned().unwrap_or(json!({})))),
        ("POST", p) if p.ends_with("/oauth/authorize") => respond(&mut socket, 200, Some(&script.get("authorize").cloned().unwrap_or(json!({})))),
        ("POST", p) if p.ends_with("/oauth/callback") => {
            state.authorized.store(true, std::sync::atomic::Ordering::SeqCst);
            respond(&mut socket, 200, Some(&script.get("callback").cloned().unwrap_or(json!(true))))
        }
        ("POST", "/session") => respond(&mut socket, 200, Some(&session)),
        ("GET", p) if p.starts_with("/session/ses_") && !p.ends_with("/message") => {
            let mut row = json!({"id": p.trim_start_matches("/session/"), "directory": directory});
            if let Some(model) = script.get("sessionModel") {
                row["model"] = model.clone();
            }
            respond(&mut socket, 200, Some(&row))
        }
        ("GET", "/permission") => respond(&mut socket, 200, Some(&script.get("permissions").cloned().unwrap_or(json!([])))),
        ("GET", "/question") => respond(&mut socket, 200, Some(&script.get("questions").cloned().unwrap_or(json!([])))),
        ("POST", p) if p.ends_with("/prompt_async") => {
            *state.message.lock().unwrap() = body["messageID"].as_str().unwrap_or_default().to_owned();
            respond(&mut socket, 204, None);
            play(state.clone());
        }
        ("POST", p) if p.ends_with("/abort") => respond(&mut socket, 200, Some(&json!(script["abortOk"] != false))),
        ("POST", p) if p.contains("/reply") || p.contains("/reject") => {
            respond(&mut socket, 200, Some(&json!(true)));
            let (seen, signal) = &state.replies;
            *seen.lock().unwrap() += 1;
            signal.notify_all();
        }
        ("GET", "/event") => {
            let _ = socket.write_all(b"HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\nConnection: close\r\n\r\n");
            *state.feed.lock().unwrap() = Some(socket.try_clone().unwrap());
            send(&state, &json!({"type": "server.connected", "properties": {}}));
            // The feed lives as long as the client keeps it.
            let mut sink = [0u8; 16];
            while socket.read(&mut sink).unwrap_or(0) > 0 {}
        }
        _ => respond(&mut socket, 404, Some(&json!({}))),
    }
}
fn expected(password: &str) -> String {
    use base64::Engine;
    format!("Basic {}", base64::engine::general_purpose::STANDARD.encode(format!("opencode:{password}")))
}

fn main() {
    if let Some(path) = std::env::var_os("FN3_FIXTURE_NATIVE_LAUNCHES") {
        let mut file = scratch_append(path).unwrap();
        let _ = writeln!(file, "launch");
    }
    let beside = std::env::current_exe().ok();
    let script_path = std::env::var_os("FN3_OPENCODE_SCRIPT").map(std::path::PathBuf::from).or_else(|| beside.as_ref().map(|exe| exe.with_file_name("fn3-opencode-script.json")));
    let script: Value = script_path.and_then(|path| std::fs::read_to_string(path).ok()).and_then(|text| serde_json::from_str(&text).ok()).unwrap_or_else(|| json!({}));
    let log_path = std::env::var_os("FN3_FIXTURE_LOG");
    let log = log_path.as_ref().map(|path| Mutex::new(scratch_append(path).unwrap()));
    // The servers it was given, for a run that gives any.
    if let Some(content) = std::env::var("OPENCODE_CONFIG_CONTENT").ok().and_then(|text| serde_json::from_str::<Value>(&text).ok()).filter(|content| !content["mcp"].is_null()) {
        if let Some(log) = &log {
            writeln!(log.lock().unwrap(), "{}", json!({"configured": content})).unwrap();
        }
    }
    let stop_marker = log_path.clone().map(|p| std::path::PathBuf::from(p).with_extension("stop"));
    let state = Arc::new(State {
        script,
        log,
        stop_marker,
        feed: Mutex::new(None),
        replies: (Mutex::new(0), Condvar::new()),
        message: Mutex::new(String::new()),
        password: std::env::var("OPENCODE_SERVER_PASSWORD").unwrap_or_default(),
        authorized: std::sync::atomic::AtomicBool::new(false),
    });
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    {
        let mut out = std::io::stdout().lock();
        writeln!(out, "opencode server listening on http://127.0.0.1:{port}").unwrap();
        out.flush().unwrap();
    }
    for socket in listener.incoming().flatten() {
        let state = state.clone();
        std::thread::spawn(move || handle(state, socket));
    }
}

/// Probe output goes through the canonical scratch doors (P12).
fn scratch_write(path: impl AsRef<std::path::Path>, bytes: impl AsRef<[u8]>) -> std::io::Result<()> {
    codevalanche_fs_journal::atomic::write_scratch_file(path.as_ref(), bytes.as_ref())
}
fn scratch_append(path: impl AsRef<std::path::Path>) -> std::io::Result<std::fs::File> {
    codevalanche_fs_journal::atomic::open_append(path.as_ref())
}
