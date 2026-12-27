//! Developer-only protocol fixture. No provider/account/profile access.
use serde_json::{json, Value};
use std::io::{self, BufRead, Write};
use std::time::Duration;
fn emit(value: Value) {
    let mut out = io::stdout().lock();
    writeln!(out, "{value}").unwrap();
    out.flush().unwrap();
}
/// The address another CLI's server left in the shared file before this CLI
/// started its own: never announced as this one's.
static EARLIER_ADDRESS: std::sync::OnceLock<String> = std::sync::OnceLock::new();
fn fixture_answer() -> String {
    if std::env::var_os("FN3_FIXTURE_CWD_PROBE").is_some() {
        return json!({"cwd":std::env::current_dir().unwrap(),"relative":std::fs::read_to_string("cwd-marker.txt").unwrap()}).to_string();
    }
    if std::env::var_os("FN3_FIXTURE_HTTP_ANNOUNCE").is_none() { return "fixture answer".into(); }
    let path=std::env::var_os("FN3_FIXTURE_HTTP_ADDRESS").unwrap();
    let deadline=std::time::Instant::now()+Duration::from_secs(5);
    let address=loop {
        if let Ok(address)=std::fs::read_to_string(&path) {
            if address.parse::<std::net::SocketAddr>().is_ok() && EARLIER_ADDRESS.get() != Some(&address) { break address; }
        }
        assert!(std::time::Instant::now()<deadline,"fixture HTTP address was not published");
        std::thread::sleep(Duration::from_millis(5));
    };
    format!("Local: http://{address}/\nfixture answer")
}
fn emit_harness_answer() {
    emit(json!({"type":"assistant","message":{"id":"harness-message","model":"fixture-model","content":[{"type":"text","text":"harness turn answer"}]}}));
    emit(
        json!({"type":"result","subtype":"success","is_error":false,"result":"harness turn answer","session_id":"11111111-1111-4111-8111-111111111111","origin":{"kind":"task-notification"},"num_turns":1,"usage":{"input_tokens":1,"output_tokens":2}}),
    );
}

/// Optional Full regression action: real OS shell and HTTP child, confined to
/// the test's owned project/sibling-scratch pair. The normal fixture is unchanged.
fn run_full_io() {
    let Some(outside_file) = std::env::var_os("FN3_FIXTURE_FULL_IO_OUTSIDE_FILE") else { return };
    let project = std::env::current_dir().unwrap();
    let scratch = project.parent().unwrap().join("sibling-scratch");
    for path in [
        outside_file,
        std::env::var_os("FN3_FIXTURE_FULL_IO_SHELL_FILE").unwrap(),
        std::env::var_os("FN3_FIXTURE_HTTP_ADDRESS").unwrap(),
    ] {
        assert_eq!(std::path::Path::new(&path).parent(), Some(scratch.as_path()));
    }
    #[cfg(windows)]
    let mut shell = {
        use std::os::windows::process::CommandExt;
        let mut command = std::process::Command::new(std::path::PathBuf::from(std::env::var_os("SystemRoot").unwrap())
            .join("System32/WindowsPowerShell/v1.0/powershell.exe"));
        command.creation_flags(0x08000000);
        command.args(["-NoProfile", "-NonInteractive", "-Command",
            "[System.IO.File]::WriteAllText($env:FN3_FIXTURE_FULL_IO_OUTSIDE_FILE, 'outside-full-access'); [System.IO.File]::WriteAllText($env:FN3_FIXTURE_FULL_IO_SHELL_FILE, 'shell-ran')"]);
        command
    };
    #[cfg(not(windows))]
    let mut shell = {
        let mut command = std::process::Command::new("/bin/sh");
        command.args(["-c", "printf %s outside-full-access >\"$FN3_FIXTURE_FULL_IO_OUTSIDE_FILE\"; printf %s shell-ran >\"$FN3_FIXTURE_FULL_IO_SHELL_FILE\""]);
        command
    };
    assert!(shell.status().unwrap().success(), "synthetic Full IO shell failed");
    let mut server = std::process::Command::new(std::env::current_exe().unwrap());
    server.arg("owned-http-child").stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        server.creation_flags(0x08000000);
    }
    // This child inherits the CLI's original owned Job; no detach or new owner.
    let _child = server.spawn().unwrap();
}
/// S4: a server the turn itself starts (an ordinary child of the CLI, after
/// the turn began). With `FN3_FIXTURE_TURN_HTTP_PREFIX` each turn writes its
/// own address file, `<prefix><turn number>`.
fn start_turn_server(turn: usize) {
    let path = match (std::env::var_os("FN3_FIXTURE_TURN_HTTP_PREFIX"), std::env::var_os("FN3_FIXTURE_TURN_HTTP_ADDRESS")) {
        (Some(prefix), _) => {
            let mut path = prefix;
            path.push(turn.to_string());
            path
        }
        (None, Some(path)) => path,
        (None, None) => return,
    };
    let _turn_server = std::process::Command::new(std::env::current_exe().unwrap())
        .arg("owned-http-child")
        .env("FN3_FIXTURE_HTTP_ADDRESS", path)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .unwrap();
}

// Opt-in variant of the F7 probe. The reference uses fixture-thread; this
// child supplies a different native ID and captures the same real requests.
fn f7_reconnect_actor(thread: &str) {
    let args: Vec<_> = std::env::args().skip(1).collect();
    assert_eq!(args, ["app-server", "--stdio"]);
    let context = json!({
        "args": args,
        "codexHome": std::env::var("CODEX_HOME").unwrap(),
        "desktopCodexHome": std::env::var("CODEVALANCHE_DESKTOP_CODEX_HOME").unwrap(),
        "cwd": std::env::current_dir().unwrap(),
    });
    scratch_write(std::env::var_os("FN3_FIXTURE_F7_SESSION").unwrap(), context.to_string()).unwrap();
    let mut log = scratch_create_new(std::env::var_os("FN3_FIXTURE_LOG").unwrap()).unwrap();
    for line in io::stdin().lock().lines() {
        let line = line.unwrap();
        writeln!(log, "{line}").unwrap();
        log.flush().unwrap();
        let frame: Value = serde_json::from_str(&line).unwrap();
        let id = &frame["id"];
        match frame["method"].as_str() {
            Some("initialize") => emit(json!({"id":id,"result":{"userAgent":"fn3-fixture"}})),
            Some("account/read") => emit(json!({"id":id,"result":{"account":{"type":"chatgpt","id":"acct-a"}}})),
            Some("permissionProfile/list") => emit(json!({"id":id,"result":{
                "data":[{"id":":read-only","description":null,"allowed":true}],"nextCursor":null,
            }})),
            Some("config/read") => emit(json!({"id":id,"result":{
                "config":{"approval_policy":"on-request","approvals_reviewer":"user"},
            }})),
            Some("thread/start") => emit(json!({"id":id,"result":{
                "thread":{"id":thread},"activePermissionProfile":{"id":frame["params"]["permissions"]},
                "approvalPolicy":"on-request","approvalsReviewer":"user",
            }})),
            Some("turn/start") => {
                assert_eq!(frame["params"]["threadId"], thread);
                emit(json!({"id":id,"result":{"turn":{"id":"fixture-turn","status":"inProgress"}}}));
                emit(json!({"method":"item/agentMessage/delta","params":{
                    "threadId":thread,"turnId":"fixture-turn","itemId":"answer","delta":"fixture answer",
                }}));
                emit(json!({"method":"item/completed","params":{
                    "threadId":thread,"turnId":"fixture-turn",
                    "item":{"id":"answer","type":"agentMessage","text":"fixture answer"},
                }}));
                emit(json!({"method":"turn/completed","params":{
                    "threadId":thread,"turn":{"id":"fixture-turn","status":"completed"},
                }}));
            }
            _ if id.is_null() => {}
            _ => emit(json!({"id":id,"error":{"code":-32601,"message":"unsupported by offline F7 actor"}})),
        }
    }
}

// Echo only the session declaration delivered to this synthetic app-server.
// The actor independently checks the key, command and hash before thread/start.
fn codex_session_hook(args: &[String]) -> Option<Value> {
    fn field(value: &str, key: &str) -> Option<String> {
        let (_, text) = value.split_once(key)?;
        serde_json::Deserializer::from_str(text).into_iter::<String>().next()?.ok()
    }
    let [flag, features, pre_flag, pre, state_flag, state] = args.last_chunk::<6>()?;
    if flag != "-c" || features != "features.hooks=true" || pre_flag != "-c"
        || state_flag != "-c" || !pre.starts_with("hooks.PreToolUse=[{matcher=")
        || !state.starts_with("hooks.state={")
    {
        return None;
    }
    Some(json!({
        "key": field(state, "hooks.state={")?, "source": "sessionFlags",
        "matcher": field(pre, "matcher=")?, "eventName": "preToolUse", "handlerType": "command",
        "command": field(pre, "command=")?, "currentHash": field(state, "trusted_hash=")?,
        "enabled": true, "trustStatus": "trusted"
    }))
}

#[test]
fn codex_lists_only_the_session_hook_from_its_launch() {
    let helper = std::env::current_exe().unwrap();
    let mut args = codevalanche_agent_runtime::actors::codex_session_hook_args(
        &helper, r"C:\fixture project\one's workspace",
    ).unwrap();
    let hook = codex_session_hook(&args).unwrap();
    assert!(args[3].contains(&hook["command"].to_string()));
    assert!(args[5].contains(&hook["currentHash"].to_string()));
    assert!(codex_session_hook(&[]).is_none());
    assert!(codex_session_hook(&args[..5]).is_none());
    args[1] = "features.hooks=false".into();
    assert!(codex_session_hook(&args).is_none());
}

fn chunk_pause() {
    if let Some(ms) = std::env::var("FN3_ACP_CHUNK_MS").ok().and_then(|ms| ms.parse::<u64>().ok()) {
        std::thread::sleep(Duration::from_millis(ms));
    }
}
/// What the agent says in its turn, chunk by chunk; the same on stderr, cut the same way.
fn says() -> Option<Vec<String>> {
    let chunks: Vec<String> = serde_json::from_str(&std::env::var("FN3_ACP_CHUNKS").ok()?).ok()?;
    for text in &chunks {
        eprint!("{text}");
        std::thread::sleep(Duration::from_millis(20));
    }
    eprintln!();
    Some(chunks)
}
fn main() {
    if let Ok(thread) = std::env::var("FN3_FIXTURE_F7_THREAD_ID") {
        f7_reconnect_actor(&thread);
        return;
    }
    if std::env::args().any(|arg| arg == "owned-http-child") {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        codevalanche_fs_journal::atomic::replace_file(std::env::var_os("FN3_FIXTURE_HTTP_ADDRESS").unwrap().as_ref(), listener.local_addr().unwrap().to_string().as_bytes()).unwrap(); // whole: a test reads it at once
        for stream in listener.incoming() {
            let mut stream = stream.unwrap();
            let mut request = [0u8; 1024];
            let _ = std::io::Read::read(&mut stream, &mut request);
            stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 5\r\nConnection: close\r\n\r\nalive").unwrap();
        }
        return;
    }
    let provider = std::env::args()
        .skip(1)
        .find(|arg| {
            matches!(
                arg.as_str(),
                "codex"
                    | "claude"
                    | "claude-bg"
                    | "claude-handoff"
                    | "claude-drain-tail"
                    | "claude-split-stderr"
                    | "acp"
                    | "owned-http-exit"
                    | "owned-empty-exit"
            )
        })
        .expect("fixture provider required");
    if let Some(path) = std::env::var_os("FN3_FIXTURE_ARGS") {
        scratch_write(path, std::env::args().skip(1).collect::<Vec<_>>().join("\n")).unwrap();
    }
    if let Some(path) = std::env::var_os("FN3_FIXTURE_MARKER") {
        scratch_write(path, b"target started").unwrap();
    }
    let mut log = std::env::var_os("FN3_FIXTURE_LOG").map(|path| {
        scratch_append(path)
            .unwrap()
    });
    let mut user_turn = 0usize;
    // FN3_FIXTURE_CLI_MODE_FAITHFUL: on its full mode the CLI asks nothing,
    // as the real Codex (`approvalPolicy: "never"`) and Claude Code
    // (`--permission-mode bypassPermissions`) do.
    let cli_mode_faithful = std::env::var_os("FN3_FIXTURE_CLI_MODE_FAITHFUL").is_some();
    let launched_bypass = std::env::args().collect::<Vec<_>>()
        .windows(2).any(|pair| pair[0] == "--permission-mode" && pair[1] == "bypassPermissions");
    let claude_delete_probe = std::env::var("FN3_FIXTURE_CLAUDE_DELETE_HOOK").ok();
    let mut local_helpers = std::env::var("FN3_FIXTURE_LOCAL_HELPERS").ok().map(LocalHelpersProbe::new);
    let mut delete_hook_id: Option<String> = None;
    // S4: an interrupt ended the open turn; its pending question's deny then
    // adds nothing (the real CLI answered the turn once, with its tail).
    let mut interrupted = false;
    // This is an ordinary inherited child, with no task notification. The
    // production helper's Job owns it; the fixture never detaches it.
    // START_ONCE leaves the first address intact even if its server died, so
    // a later turn cannot hide lost process ownership by launching a replacement.
    let _http_child = std::env::var_os("FN3_FIXTURE_HTTP_ADDRESS")
        .filter(|path| std::env::var_os("FN3_FIXTURE_FULL_IO_OUTSIDE_FILE").is_none()
            && (std::env::var_os("FN3_FIXTURE_HTTP_START_ONCE").is_none() || !std::path::Path::new(path).exists())).map(|path| {
        let _ = EARLIER_ADDRESS.set(std::fs::read_to_string(path).unwrap_or_default());
        std::process::Command::new(std::env::current_exe().unwrap())
            .arg("owned-http-child")
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn().unwrap()
    });
    if provider == "owned-http-exit" {
        let address=std::env::var_os("FN3_FIXTURE_HTTP_ADDRESS").unwrap();
        while !std::path::Path::new(&address).exists() { std::thread::sleep(Duration::from_millis(5)); }
        return;
    }
    if provider == "owned-empty-exit" { return; }
    if let Some(path) = std::env::var_os("FN3_FIXTURE_NATIVE_LAUNCHES") {
        let mut file = scratch_append(path).unwrap();
        writeln!(file, "launch").unwrap();
    }
    let mut active_codex_turn = "fixture-turn".to_owned();
    let mut turn_starts = 0usize;
    let pending_chunks = std::env::var("FN3_FIXTURE_PENDING_CHUNKS").ok().and_then(|value| value.parse::<usize>().ok()).unwrap_or(100);
    let mut paired_steer: Option<Value> = None;
    let mut open_prompt: Option<Value> = None;
    for line in io::stdin().lock().lines() {
        let line = line.unwrap();
        if let Some(log) = &mut log {
            writeln!(log, "{line}").unwrap();
            log.flush().unwrap();
        }
        let Ok(frame) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        if std::env::var_os("FN3_FIXTURE_EXIT_DURING_PROMPT").is_some()
            && (frame["method"] == "turn/start" || frame["method"] == "session/prompt" || frame["type"] == "user") {
            return;
        }
        if provider == "codex" {
            if frame["method"] == "initialize" && silent_once("initialize") { continue; }
            match frame["method"].as_str() {
                Some("initialize") => {
                    emit(json!({"id":frame["id"],"result":{"userAgent":"fn3-fixture"}}))
                }
                Some("account/login/start") => {
                    emit(json!({"id":frame["id"],"result":{"type":"apiKey"}}))
                }
                Some("hooks/list") => {
                    let hooks: Vec<_> = codex_session_hook(&std::env::args().collect::<Vec<_>>())
                        .into_iter().collect();
                    emit(json!({"id":frame["id"],"result":{"data":[{
                        "cwd":frame["params"]["cwds"][0],"hooks":hooks
                    }]}}));
                }
                Some("permissionProfile/list") => emit(
                    json!({"id":frame["id"],"result":{"data":[{"id":"custom-mode","description":null,"allowed":true}],"nextCursor":null}}),
                ),
                Some("config/read") => emit(
                    json!({"id":frame["id"],"result":{"config":{"approval_policy":"never","approvals_reviewer":"user"}}}),
                ),
                Some("model/list") => emit(
                    json!({"id":frame["id"],"result":{"data":[{"model":"fixture-default","isDefault":true,"defaultReasoningEffort":"low"}],"nextCursor":null}}),
                ),
                Some("account/read") => emit(
                    json!({"id":frame["id"],"result":{"account":{"type":if std::env::var_os("FN3_FIXTURE_API_KEY").is_some(){"apiKey"}else{"chatgpt"},"id":"fixture-account"}}}),
                ),
                Some("thread/start" | "thread/resume" | "thread/fork") => {
                    if let Some(path) = std::env::var_os("FN3_FIXTURE_NATIVE_THREAD_LOCK") {
                        // Held until this process ends, as Codex holds its thread.
                        let lock = std::fs::File::options().create(true).truncate(false).read(true).write(true).open(path).unwrap();
                        let held = lock.try_lock().is_ok();
                        std::mem::forget(lock);
                        if !held {
                            emit(json!({"id":frame["id"],"error":{"code":-32600,"message":"thread fixture-thread already has an active writer"}}));
                            continue;
                        }
                    }
                    if silent_once(frame["method"].as_str().unwrap()) { continue; }

                    if frame["method"] == "thread/fork"
                        && std::env::var_os("FN3_FIXTURE_FORK_REFUSE").is_some()
                    {
                        emit(
                            json!({"id":frame["id"],"error":{"code":-32000,"message":"Thread not found"}}),
                        );
                        continue;
                    }
                    if frame["method"] == "thread/resume"
                        && std::env::var_os("FN3_FIXTURE_RESUME_MISSING").is_some()
                    {
                        emit(
                            json!({"id":frame["id"],"error":{"code":-32600,"message":format!("no rollout found for thread id {}", frame["params"]["threadId"].as_str().unwrap_or(""))}}),
                        );
                        continue;
                    }
                    if frame["method"] == "thread/fork"
                        && std::env::var_os("FN3_FIXTURE_FORK_SAME").is_some()
                    {
                        emit(
                            json!({"id":frame["id"],"result":{"thread":{"id":frame["params"]["threadId"]}}}),
                        );
                        continue;
                    }
                    emit(
                        json!({"id":frame["id"],"result":{"thread":{"id":"fixture-thread"},"activePermissionProfile":{"id":frame["params"]["permissions"]},"approvalPolicy":"on-request","approvalsReviewer":"auto_review"}}),
                    );
                    // A plugin server the thread config enables reports its
                    // startup, as Codex's `mcpServer/startupStatus/updated`:
                    // `fixture_status` picks it; repeated to show it is said once.
                    if let Some(config) = frame["params"]["config"].as_object() {
                        for (key, value) in config {
                            let Some(name) = key.strip_prefix("mcp_servers.").and_then(|k| k.strip_suffix(".enabled")) else { continue };
                            if value != true {
                                continue;
                            }
                            let status = config.get(&format!("mcp_servers.{name}.fixture_status")).and_then(Value::as_str).unwrap_or("ready");
                            for _ in 0..2 {
                                emit(json!({"method":"mcpServer/startupStatus/updated","params":{"threadId":"fixture-thread","name":name,"status":status,"error":null,"failureReason":null}}));
                            }
                        }
                    }
                }
                Some("thread/compact/start") => {
                    let error_mode=std::env::var("FN3_FIXTURE_COMPACT_ERROR").unwrap_or_default();
                    if error_mode != "before-ack" {emit(json!({"id":frame["id"],"result":{}}));}
                    emit(
                        json!({"method":"turn/started","params":{"threadId":"fixture-thread","turn":{"id":"compact-turn"}}}),
                    );
                    if !error_mode.is_empty() {
                        emit(json!({"method":"error","params":{"threadId":if error_mode=="foreign-thread"{"foreign"}else{"fixture-thread"},"turnId":if error_mode=="foreign-turn"{"foreign"}else{"compact-turn"},"willRetry":error_mode=="retry","error":{"message":"fixture compact rejected f1xtureOpaqueValue42"}}}));
                        if error_mode=="before-ack" {std::thread::sleep(Duration::from_millis(80));emit(json!({"id":frame["id"],"result":{}}));}
                        if error_mode=="before-ack" || error_mode=="after-ack" {continue;}
                    }
                    emit(
                        json!({"method":"item/started","params":{"threadId":"fixture-thread","turnId":"compact-turn","item":{"id":"compact-item","type":"contextCompaction"}}}),
                    );
                    if std::env::var_os("FN3_FIXTURE_COMPACT_MISSING").is_none() {
                        emit(
                            json!({"method":"item/completed","params":{"threadId":"fixture-thread","turnId":"compact-turn","item":{"id":"compact-item","type":"contextCompaction"}}}),
                        );
                    }
                    emit(
                        json!({"method":"turn/completed","params":{"threadId":"fixture-thread","turn":{"id":"compact-turn","status":"completed"}}}),
                    );
                }
                Some("turn/start") => {
                    turn_starts += 1;
                    // L5h: a second `turn/start` (a continuation) is a new turn with
                    // its own script.
                    let script = match (turn_starts, std::env::var_os("FN3_FIXTURE_TURN_SCRIPT_NEXT")) {
                        (1, _) | (_, None) => std::env::var_os("FN3_FIXTURE_TURN_SCRIPT"),
                        (_, next) => next,
                    };
                    let turn_id = if turn_starts > 1 && std::env::var_os("FN3_FIXTURE_TURN_SCRIPT_NEXT").is_some() { format!("fixture-turn-{turn_starts}") } else { "fixture-turn".to_owned() };
                    let turn_id = if std::env::var_os("FN3_FIXTURE_NATIVE_THREAD_LOCK").is_some() { format!("fixture-turn-{turn_starts}") } else { turn_id };
                    active_codex_turn = turn_id.clone();
                    // Deterministic fixture-only gap between thread readiness and the native turn ACK.
                    if let Some(path) = std::env::var_os("FN3_FIXTURE_TURN_START_GATE") {
                        let deadline=std::time::Instant::now()+Duration::from_secs(10);
                        while !std::path::Path::new(&path).exists() {
                            assert!(std::time::Instant::now()<deadline,"fixture turn ACK gate was not released");
                            std::thread::sleep(Duration::from_millis(5));
                        }
                    }
                    emit(json!({"id":frame["id"],"result":{"turn":{"id":turn_id}}}));
                    // RV1 F2: like the real Codex, an MCP server of the thread
                    // starts on its own, after the turn began: its process (an
                    // ordinary child of the CLI) and `startupStatus` frames.
                    // `before_tool`: up before the turn's first tool, as Codex
                    // does it; `beside_tool`: it starts while a tool runs.
                    if let (1, Some(address)) = (turn_starts, std::env::var_os("FN3_FIXTURE_MCP_PROCESS_ADDRESS")) {
                        let tool = json!({"method":"item/started","params":{"threadId":"fixture-thread","turnId":turn_id,"item":{"type":"commandExecution","id":"fixture-command","command":"fixture","status":"inProgress"}}});
                        let beside = std::env::var("FN3_FIXTURE_MCP_PHASE").is_ok_and(|phase| phase == "beside_tool");
                        if beside {
                            emit(tool.clone());
                            std::thread::sleep(Duration::from_millis(300));
                        }
                        emit(json!({"method":"mcpServer/startupStatus/updated","params":{"threadId":"fixture-thread","name":"fixture_mcp","status":"starting","error":null,"failureReason":null}}));
                        let _mcp = std::process::Command::new(std::env::current_exe().unwrap())
                            .arg("owned-http-child")
                            .env("FN3_FIXTURE_HTTP_ADDRESS", &address)
                            .stdin(std::process::Stdio::null())
                            .stdout(std::process::Stdio::null())
                            .stderr(std::process::Stdio::null())
                            .spawn()
                            .unwrap();
                        let deadline = std::time::Instant::now() + Duration::from_secs(10);
                        while !std::path::Path::new(&address).exists() && std::time::Instant::now() < deadline {
                            std::thread::sleep(Duration::from_millis(5));
                        }
                        emit(json!({"method":"mcpServer/startupStatus/updated","params":{"threadId":"fixture-thread","name":"fixture_mcp","status":"ready","error":null,"failureReason":null}}));
                        std::thread::sleep(Duration::from_millis(300));
                        if !beside {
                            emit(tool);
                        }
                    }
                    start_turn_server(turn_starts);
                    // L5f: a scripted turn (JSON lines emitted as they are); the
                    // turn then stays open unless the script finished it. L5h: a
                    // `{"sleep_ms": n}` line waits.
                    if let Some(path) = script {
                        for line in std::fs::read_to_string(path).unwrap().lines() {
                            if let Ok(value) = serde_json::from_str::<Value>(line) {
                                if let Some(ms) = value["sleep_ms"].as_u64() {
                                    std::thread::sleep(Duration::from_millis(ms));
                                    continue;
                                }
                                emit(value);
                            }
                        }
                        continue;
                    }
                    if std::env::var_os("FN3_FIXTURE_ATTACHMENT_ECHO").is_some() {
                        use sha2::{Digest, Sha256};
                        let reads=frame["params"]["input"].as_array().into_iter().flatten().filter_map(|item|item["path"].as_str()).map(|path|{let bytes=std::fs::read(path).unwrap();json!({"path":path,"sha256":format!("{:x}",Sha256::digest(&bytes)),"sizeBytes":bytes.len()})}).collect::<Vec<_>>();
                        if let Some(path) = std::env::var_os("FN3_FIXTURE_MATERIAL_READ") {
                            scratch_write(path, serde_json::to_vec(&reads).unwrap()).unwrap();
                        }
                        emit(
                            json!({"method":"item/completed","params":{"threadId":"fixture-thread","turnId":turn_id,"item":{"type":"userMessage","id":"native-input","content":frame["params"]["input"]}}}),
                        );
                    }

                    if std::env::var_os("FN3_FIXTURE_AUTO_ANSWER").is_some() {
                        emit(json!({"method":"item/agentMessage/delta","params":{"threadId":"fixture-thread","turnId":turn_id,"itemId":"fixture-message","delta":fixture_answer()}}));
                        emit(
                            json!({"method":"item/completed","params":{"threadId":"fixture-thread","turnId":turn_id,"item":{"id":"fixture-message","type":"agentMessage","text":fixture_answer()}}}),
                        );
                        emit(
                            json!({"method":"turn/completed","params":{"threadId":"fixture-thread","turn":{"id":turn_id,"status":"completed"}}}),
                        );
                        continue;
                    }

                    // L4b: one of Codevalanche's own tools, called by the model.
                    if let Ok(tool) = std::env::var("FN3_FIXTURE_TOOL_CALL") {
                        emit(
                            json!({"id":"tool-call/1","method":"item/tool/call","params":{"threadId":"fixture-thread","turnId":turn_id,"callId":"call-1","tool":tool,"arguments":{}}}),
                        );
                        continue;
                    }
                    // As the real Codex: a turn on `approvalPolicy: "never"` runs its
                    // command and asks nothing (opt-in, the full-access tests).
                    if cli_mode_faithful && frame["params"]["approvalPolicy"] == "never" {
                        run_full_io();
                        if std::env::var_os("FN3_FIXTURE_NATIVE_THREAD_LOCK").is_some() {
                            emit(json!({"method":"item/agentMessage/delta","params":{"threadId":"fixture-thread","turnId":turn_id,"itemId":"fixture-message","delta":format!(" number-{turn_starts}")}}));
                        }
                        emit(
                            json!({"method":"item/completed","params":{"threadId":"fixture-thread","turnId":turn_id,"item":{"id":"fixture-message","type":"agentMessage","text":fixture_answer()}}}),
                        );
                        emit(
                            json!({"method":"turn/completed","params":{"threadId":"fixture-thread","turn":{"id":turn_id,"status":"completed"}}}),
                        );
                        continue;
                    }
                    if let Some(chunks) = says() {
                        for text in &chunks {
                            emit(json!({"method":"item/agentMessage/delta","params":{"threadId":"fixture-thread","turnId":turn_id,"itemId":"fixture-message","delta":text}}));
                        }
                        emit(json!({"method":"item/completed","params":{"threadId":"fixture-thread","turnId":turn_id,"item":{"id":"fixture-message","type":"agentMessage","text":chunks.concat()}}}));
                        emit(json!({"method":"turn/completed","params":{"threadId":"fixture-thread","turn":{"id":turn_id,"status":"completed"}}}));
                        continue;
                    }
                    emit(
                        json!({"id":"opaque-request/α","method":"item/commandExecution/requestApproval","params":{"threadId":"fixture-thread","turnId":turn_id,"itemId":"fixture-command","command":"fixture"}}),
                    );
                    if std::env::var_os("FN3_FIXTURE_SERVER_RESOLVED").is_some() {
                        // The app-server settles its own request (`serverRequest/resolved`)
                        // and finishes the turn without an answer from the client.
                        std::thread::sleep(Duration::from_millis(200));
                        emit(
                            json!({"method":"serverRequest/resolved","params":{"threadId":"fixture-thread","requestId":"opaque-request/α"}}),
                        );
                        emit(
                            json!({"method":"item/completed","params":{"threadId":"fixture-thread","turnId":turn_id,"item":{"id":"fixture-message","type":"agentMessage","text":"fixture answer"}}}),
                        );
                        emit(
                            json!({"method":"turn/completed","params":{"threadId":"fixture-thread","turn":{"id":turn_id,"status":"completed"}}}),
                        );
                        continue;
                    }
                    for i in 0..pending_chunks {
                        emit(
                            json!({"method":"item/agentMessage/delta","params":{"threadId":"fixture-thread","turnId":turn_id,"itemId":"fixture-message","delta":format!("pending-{i} ")}}),
                        );
                    }
                }
                Some("turn/steer") => {
                    if std::env::var_os("FN3_FIXTURE_STEER_PAIR").is_some() {
                        if let Some(first) = paired_steer.take() {
                            let second = frame.clone();
                            std::thread::spawn(move || {
                                std::thread::sleep(std::time::Duration::from_millis(5300));
                                emit(
                                    json!({"id":second["id"],"error":{"code":-32000,"message":"fixture refusal"}}),
                                );
                                std::thread::sleep(std::time::Duration::from_millis(80));
                                emit(
                                    json!({"id":first["id"],"result":{"turnId":first["params"]["expectedTurnId"]}}),
                                );
                            });
                        } else {
                            paired_steer = Some(frame.clone());
                        }
                        continue;
                    }
                    let delay = std::env::var("FN3_FIXTURE_STEER_DELAY_MS")
                        .ok()
                        .and_then(|v| v.parse::<u64>().ok())
                        .unwrap_or(0);
                    std::thread::sleep(std::time::Duration::from_millis(delay));
                    emit(
                        json!({"id":frame["id"],"result":{"turnId":frame["params"]["expectedTurnId"]}}),
                    );
                }
                // S4: like the real Codex, the CLI answers the interrupt, ends
                // the turn and keeps running (opt-in; the default exits).
                Some("turn/interrupt") if std::env::var_os("FN3_FIXTURE_INTERRUPT_KEEPS_CLI").is_some() => {
                    emit(json!({"id":frame["id"],"result":{}}));
                    emit(json!({"method":"turn/completed","params":{"threadId":"fixture-thread","turn":{"id":active_codex_turn,"status":"interrupted"}}}));
                }
                Some("turn/interrupt") => break,
                None if frame["id"] == "opaque-request/α" || frame["id"] == "tool-call/1" => {
                    let answer=if std::env::var_os("FN3_FIXTURE_NATIVE_THREAD_LOCK").is_some(){format!("{} number-{turn_starts}",fixture_answer())}else{fixture_answer()};
                    if std::env::var_os("FN3_FIXTURE_NATIVE_THREAD_LOCK").is_some() {
                        emit(json!({"method":"item/agentMessage/delta","params":{"threadId":"fixture-thread","turnId":active_codex_turn,"itemId":"fixture-message","delta":format!(" number-{turn_starts}")}}));
                    }
                    if std::env::var_os("FN3_FIXTURE_FULL_IO_OUTSIDE_FILE").is_some() {
                        assert_eq!(frame["id"], "opaque-request/α");
                        assert_eq!(frame["result"]["decision"], "accept");
                        run_full_io();
                    }
                    emit(
                        json!({"method":"item/completed","params":{"threadId":"fixture-thread","turnId":active_codex_turn,"item":{"id":"fixture-message","type":"agentMessage","text":answer}}}),
                    );
                    emit(
                        json!({"method":"turn/completed","params":{"threadId":"fixture-thread","turn":{"id":active_codex_turn,"status":"completed"}}}),
                    );
                }
                _ => {}
            }
        } else if let Some(probe) = local_helpers.as_mut().filter(|_| provider.starts_with("claude")) {
            probe.receive(&frame);
        } else if provider.starts_with("claude") {
            match frame["type"].as_str() {
                Some("user") => {
                    user_turn += 1;
                    interrupted = false;
                    if matches!(claude_delete_probe.as_deref(), Some("startup" | "refuse" | "retire" | "closed")) {
                        assert_eq!(claude_delete_probe.as_deref(), Some("startup"), "Full prompt crossed a refused initialize");
                        let callback = delete_hook_id.as_deref().expect("Full prompt crossed initialize");
                        claude_delete_callbacks(callback);
                        continue;
                    }
                    emit(
                        json!({"type":"system","subtype":"init","session_id":"11111111-1111-4111-8111-111111111111","model":"fixture-model"}),
                    );
                    // 1.1.69.4 P0b (run_892): the API refuses the turn; the
                    // real CLI reports it as an error result and waits for input.
                    if std::env::var_os("FN3_FIXTURE_API_ERROR").is_some() {
                        emit(json!({"type":"result","subtype":"success","is_error":true,"result":"API Error: 400 {\"type\":\"error\",\"error\":{\"type\":\"invalid_request_error\",\"message\":\"Your credit balance is too low to access the Anthropic API.\"}}","session_id":"11111111-1111-4111-8111-111111111111","num_turns":1,"usage":{"input_tokens":0,"output_tokens":0}}));
                        continue;
                    }
                    // S4: the turn's own server, after the turn's init.
                    if std::env::var_os("FN3_FIXTURE_TURN_HTTP_PREFIX").is_some() {
                        std::thread::sleep(Duration::from_millis(100));
                        start_turn_server(user_turn);
                    }
                    // The handoff test runs the real collector with session binding.
                    // Give each model frame the same fixture session as system/init.
                    include!("support/claude_budget.rs");
                    if provider == "claude-handoff" {
                        let session = "11111111-1111-4111-8111-111111111111";
                        emit(json!({"type":"assistant","session_id":session,"message":{
                            "id":"fixture-message","model":"fixture-model",
                            "content":[{"type":"text","text":"fixture answer"}]
                        }}));
                        emit(json!({"type":"result","subtype":"success","is_error":false,
                            "result":"fixture answer","session_id":session,"num_turns":1,
                            "usage":{"input_tokens":1,"output_tokens":2}
                        }));
                        continue;
                    }
                    if provider == "claude-drain-tail" || provider == "claude-split-stderr" {
                        if provider == "claude-split-stderr" {
                            io::stderr().write_all(b"stderr-\xe2").unwrap();
                            io::stderr().flush().unwrap();
                            std::thread::sleep(std::time::Duration::from_millis(80));
                            io::stderr().write_all(b"\x82\xac-tail").unwrap();
                            io::stderr().flush().unwrap();
                        }
                        let assistant=json!({"type":"assistant","message":{"id":"fixture-message","model":"fixture-model","content":[{"type":"text","text":"prefix € suffix"}]}}).to_string();
                        let split = assistant.find('€').unwrap() + 1;
                        io::stdout()
                            .write_all(&assistant.as_bytes()[..split])
                            .unwrap();
                        io::stdout().flush().unwrap();

                        // The prefix marker is on stderr so stdout keeps its partial frame.
                        io::stderr().write_all(b"prefix-ready\n").unwrap();
                        io::stderr().flush().unwrap();
                        std::thread::sleep(std::time::Duration::from_millis(350));
                        io::stdout()
                            .write_all(&assistant.as_bytes()[split..])
                            .unwrap();
                        io::stdout().write_all(b"\n").unwrap();
                        let result=json!({"type":"result","subtype":"success","is_error":false,"result":"prefix € suffix","session_id":"11111111-1111-4111-8111-111111111111","usage":{"input_tokens":1,"output_tokens":2}}).to_string();
                        io::stdout().write_all(result.as_bytes()).unwrap();
                        io::stdout().flush().unwrap();
                        break;
                    }
                    if provider == "claude-bg"
                        && (user_turn == 1
                            || std::env::var_os("FN3_FIXTURE_NO_BG_REANNOUNCE").is_none())
                    {
                        emit(
                            json!({"type":"system","subtype":"task_started","task_id":"background-fixture","task_type":"local_agent","is_backgrounded":true,"description":"private fixture description"}),
                        );
                    }
                    // As the real Claude Code: on `--permission-mode bypassPermissions`
                    // it runs the command and sends no `can_use_tool` (opt-in, the
                    // full-access tests).
                    if cli_mode_faithful && launched_bypass {
                        run_full_io();
                        emit(
                            json!({"type":"assistant","message":{"id":"fixture-message","model":"fixture-model","content":[{"type":"text","text":fixture_answer()}]}}),
                        );
                        emit(
                            json!({"type":"result","subtype":"success","is_error":false,"result":fixture_answer(),"session_id":"11111111-1111-4111-8111-111111111111","usage":{"input_tokens":1,"output_tokens":2}}),
                        );
                        continue;
                    }
                    if let Some(chunks) = says() {
                        emit(json!({"type":"stream_event","event":{"type":"message_start","message":{"id":"fixture-message"}}}));
                        for text in &chunks {
                            emit(json!({"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":text}}}));
                            chunk_pause();
                        }
                        emit(json!({"type":"assistant","message":{"id":"fixture-message","model":"fixture-model","content":[{"type":"text","text":chunks.concat()}]}}));
                        emit(json!({"type":"result","subtype":"success","is_error":false,"result":chunks.concat(),"session_id":"11111111-1111-4111-8111-111111111111","num_turns":1,"usage":{"input_tokens":1,"output_tokens":2}}));
                        continue;
                    }
                    let suggestions = if std::env::var_os("FN3_FIXTURE_SUGGESTIONS").is_some() {
                        json!([{"type":"addRules","behavior":"allow","destination":"localSettings","rules":[{"toolName":"Bash","ruleContent":"fixture"}]},{"type":"addRules","behavior":"allow","destination":"userSettings","rules":[{"toolName":"Read"}]}])
                    } else {
                        json!([])
                    };
                    emit(
                        json!({"type":"control_request","request_id":"permission-fixture","request":{"subtype":"can_use_tool","tool_name":"Bash","tool_use_id":"tool-fixture","input":{"command":"fixture"},"permission_suggestions":suggestions}}),
                    );
                    for i in 0..pending_chunks {
                        emit(
                            json!({"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":format!("pending-{i} ")}}}),
                        );
                    }
                }
                Some("control_request") => {
                    if frame["request"]["subtype"] == "interrupt" && std::env::var_os("FN3_FIXTURE_INTERRUPT_IGNORED").is_some() {
                        continue;
                    }
                    if claude_delete_probe.is_some() && frame["request"]["subtype"] == "initialize" {
                        let matcher = &frame["request"]["hooks"]["PreToolUse"][0];
                        assert_eq!(matcher["matcher"], "Bash|PowerShell");
                        assert_eq!(matcher["timeout"], 600);
                        let live = matches!(claude_delete_probe.as_deref(), Some("live" | "live-refuse"));
                        assert_eq!(user_turn, usize::from(live));
                        delete_hook_id = Some(matcher["hookCallbackIds"][0].as_str().unwrap().to_owned());
                        if matches!(claude_delete_probe.as_deref(), Some("refuse" | "live-refuse")) {
                            emit(json!({"type":"control_response","response":{"subtype":"error","request_id":frame["request_id"],"error":"fixture refusal"}}));
                            continue;
                        }
                        if claude_delete_probe.as_deref() == Some("retire") {
                            continue;
                        }
                        if claude_delete_probe.as_deref() == Some("closed") {
                            break;
                        }
                    }
                    // As the real CLI (2.1): its settings in force, and a line of its
                    // own about a changed model ahead of the answer.
                    if frame["request"]["subtype"] == "get_settings" {
                        match std::env::var("FN3_FIXTURE_CLAUDE_SETTINGS").ok().as_deref() {
                            Some("silent") => {}
                            Some("refuse") => emit(json!({"type":"control_response","response":{"subtype":"error","request_id":frame["request_id"],"error":"Unsupported control request subtype"}})),
                            settings => {
                                let effective = settings.map_or(json!({}), |file| serde_json::from_str(&std::fs::read_to_string(file).unwrap()).unwrap());
                                emit(json!({"type":"control_response","response":{"subtype":"success","request_id":frame["request_id"],"response":{"effective":effective,"applied":{"model":"fixture-last-model"}}}}));
                            }
                        }
                        continue;
                    }
                    if frame["request"]["subtype"] == "set_model" {
                        emit(json!({"type":"user","message":{"role":"user","content":"<local-command-stdout>Set model to `fixture`</local-command-stdout>"},"session_id":"11111111-1111-4111-8111-111111111111","parent_tool_use_id":null}));
                    }
                    if claude_delete_probe.as_deref() == Some("live-refuse") {
                        assert_ne!(frame["request"]["mode"], "bypassPermissions", "Full mode crossed refused initialize");
                    }
                    emit(
                        json!({"type":"control_response","response":{"subtype":"success","request_id":frame["request_id"],"response":{}}}),
                    );
                    if claude_delete_probe.as_deref() == Some("live") && frame["request"]["mode"] == "bypassPermissions" {
                        claude_delete_callbacks(delete_hook_id.as_deref().expect("Full mode crossed initialize"));
                    }
                    // S4: like the real Claude Code (measured, 2.1.325), an
                    // interrupt of an open turn ends it with its own tail: the
                    // cancelled tool result, "[Request interrupted…]" and an
                    // error result; the CLI then waits for the next input.
                    if frame["request"]["subtype"] == "interrupt"
                        && std::env::var_os("FN3_FIXTURE_INTERRUPT_KEEPS_CLI").is_some()
                    {
                        emit(json!({"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"tool-fixture","is_error":true,"content":"The user doesn't want to proceed with this tool use."}]},"session_id":"11111111-1111-4111-8111-111111111111"}));
                        emit(json!({"type":"user","message":{"role":"user","content":[{"type":"text","text":"[Request interrupted by user for tool use]"}]},"session_id":"11111111-1111-4111-8111-111111111111"}));
                        emit(json!({"type":"result","subtype":"error_during_execution","is_error":true,"stop_reason":"tool_use","session_id":"11111111-1111-4111-8111-111111111111","usage":{"input_tokens":1,"output_tokens":2}}));
                        interrupted = true;
                    }
                    if frame["request"]["settings"]["effortLevel"] == "fixture-background-update" {
                        emit(
                            json!({"type":"system","subtype":"background_tasks_changed","tasks":[{"task_id":"background-updated","description":"raw updated","task_type":"local_agent"}]}),
                        );
                    }
                    if frame["request"]["settings"]["effortLevel"] == "fixture-self-start" {
                        emit(json!({"type":"system","subtype":"init","session_id":"11111111-1111-4111-8111-111111111111","model":"fixture-model"}));
                        emit(
                            json!({"type":"assistant","message":{"id":"self-started","model":"fixture-model","content":[{"type":"text","text":"self-started answer"}]}}),
                        );
                    }
                    if frame["request"]["settings"]["effortLevel"] == "fixture-self-finish" {
                        emit(
                            json!({"type":"result","subtype":"success","is_error":false,"result":"self-started answer","session_id":"11111111-1111-4111-8111-111111111111","usage":{"input_tokens":1,"output_tokens":2}}),
                        );
                    }
                }
                Some("control_response") if matches!(frame["response"]["request_id"].as_str(), Some("fixture-delete-denied" | "fixture-delete-missing-cwd")) => {
                    assert_eq!(frame["response"]["response"]["hookSpecificOutput"]["permissionDecision"], "deny");
                }
                Some("control_response") if frame["response"]["request_id"] == "fixture-delete-allowed" => {
                    assert_eq!(frame["response"]["response"]["continue"], true);
                    emit(json!({"type":"system","subtype":"init","session_id":"11111111-1111-4111-8111-111111111111","model":"fixture-model"}));
                    emit(json!({"type":"assistant","message":{"id":"fixture-shell-hook","model":"fixture-model","content":[{"type":"text","text":"shell hooks checked"}]}}));
                    emit(json!({"type":"result","subtype":"success","is_error":false,"result":"shell hooks checked","session_id":"11111111-1111-4111-8111-111111111111","usage":{"input_tokens":1,"output_tokens":2}}));
                }
                Some("control_response")
                    if frame["response"]["request_id"] == "harness-permission" =>
                {
                    emit_harness_answer();
                }
                Some("control_response")
                    if frame["response"]["request_id"] == "permission-fixture" =>
                {
                    if std::env::var_os("FN3_FIXTURE_FULL_IO_OUTSIDE_FILE").is_some() {
                        assert_eq!(frame["response"]["response"]["behavior"], "allow");
                        run_full_io();
                    }
                    if frame["response"]["response"]["behavior"] == "deny"
                        && (std::env::var_os("FN3_FIXTURE_NO_RESULT_ON_DENY").is_some() || std::mem::take(&mut interrupted))
                    {
                        continue;
                    }
                    emit(
                        json!({"type":"assistant","message":{"id":"fixture-message","model":"fixture-model","content":[{"type":"text","text":fixture_answer()}]}}),
                    );
                    emit(
                        json!({"type":"result","subtype":"success","is_error":false,"result":fixture_answer(),"session_id":"11111111-1111-4111-8111-111111111111","usage":{"input_tokens":1,"output_tokens":2}}),
                    );
                    // The measured CLI shape of a turn it starts by itself:
                    // task_notification -> ~40 ms -> system/init -> words -> result.
                    if let Some(wake) = std::env::var("FN3_FIXTURE_TASK_WAKE_MS")
                        .ok()
                        .and_then(|ms| ms.parse::<u64>().ok())
                        .filter(|_| provider == "claude-bg" && user_turn == 1)
                    {
                        std::thread::spawn(move || {
                            std::thread::sleep(Duration::from_millis(wake));
                            emit(
                                json!({"type":"system","subtype":"task_notification","task_id":"background-fixture","status":"completed","summary":std::env::var("FN3_FIXTURE_TASK_WAKE_SUMMARY").unwrap_or_else(|_| "Background command \"sleep 6\" completed (exit code 0)".into()),"output_file":"private"}),
                            );
                            std::thread::sleep(Duration::from_millis(40));
                            emit(
                                json!({"type":"system","subtype":"init","session_id":"11111111-1111-4111-8111-111111111111","model":"fixture-model"}),
                            );
                            if std::env::var_os("FN3_FIXTURE_TASK_WAKE_PERMISSION").is_some() {
                                emit(
                                    json!({"type":"control_request","request_id":"harness-permission","request":{"subtype":"can_use_tool","tool_name":"Bash","tool_use_id":"tool-harness","input":{"command":"fixture"},"permission_suggestions":[]}}),
                                );
                                return;
                            }
                            emit_harness_answer();
                        });
                    }
                }
                _ => {}
            }
        } else {
            match frame["method"].as_str() {
                Some("initialize") => emit(
                    json!({"jsonrpc":"2.0","id":frame["id"],"result":{"protocolVersion":1,"agentCapabilities":{}}}),
                ),
                Some("session/new") => emit(
                    json!({"jsonrpc":"2.0","id":frame["id"],"result":{"sessionId":"11111111-1111-4111-8111-111111111111"}}),
                ),
                Some("session/prompt") if std::env::var_os("FN3_FIXTURE_ACP_OPEN_PROMPT").is_some() => {
                    // n10 NATIV / B2-stop2: a turn that starts a server and
                    // stays open until the client's `session/cancel`.
                    user_turn += 1;
                    start_turn_server(user_turn);
                    open_prompt = Some(frame["id"].clone());
                    // n10 B2 (acp Stop race): a busy agent reads its next frame late.
                    if let Some(ms) = std::env::var("FN3_FIXTURE_SLOW_READ_MS").ok().and_then(|ms| ms.parse::<u64>().ok()) {
                        std::thread::sleep(Duration::from_millis(ms));
                    }
                }
                Some("session/prompt") => {
                    let chunks = std::env::var("FN3_ACP_CHUNKS").ok().and_then(|chunks| serde_json::from_str(&chunks).ok());
                    for text in chunks.unwrap_or_else(|| vec!["fixture answer".to_owned()]) {
                        emit(
                            json!({"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"11111111-1111-4111-8111-111111111111","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":text}}}}),
                        );
                        chunk_pause();
                    }
                    // Z-ACP: the agent may end the turn itself as cancelled.
                    let stop = std::env::var("FN3_FIXTURE_ACP_STOP_REASON").unwrap_or_else(|_| "end_turn".into());
                    emit(json!({"jsonrpc":"2.0","id":frame["id"],"result":{"stopReason":stop}}));
                }
                // As ACP says: the open prompt ends as cancelled and the agent stays.
                Some("session/cancel") if std::env::var_os("FN3_FIXTURE_ACP_OPEN_PROMPT").is_some() => {
                    if let Some(id) = open_prompt.take() {
                        emit(json!({"jsonrpc":"2.0","id":id,"result":{"stopReason":"cancelled"}}));
                    }
                }
                Some("session/cancel") => break,
                _ => {}
            }
        }
    }
}

/// A Claude session on the local engine that starts one helper agent.
struct LocalHelpersProbe {
    probe: String,
    helper: Option<String>,
    guard: Option<String>,
}
impl LocalHelpersProbe {
    fn new(probe: String) -> Self {
        Self { probe, helper: None, guard: None }
    }
    fn hook(id: &str, callback: &str, tool: &str, input: Value) {
        emit(json!({"type":"control_request","request_id":id,"request":{"subtype":"hook_callback","callback_id":callback,
            "input":{"hook_event_name":"PreToolUse","tool_name":tool,"cwd":std::env::current_dir().unwrap(),"tool_input":input}}}));
    }
    fn finish() {
        emit(json!({"type":"assistant","message":{"id":"fixture-helper","model":"fixture-model","content":[{"type":"text","text":"helper checked"}]}}));
        emit(json!({"type":"result","subtype":"success","is_error":false,"result":"helper checked","session_id":"11111111-1111-4111-8111-111111111111","usage":{"input_tokens":1,"output_tokens":2}}));
    }
    fn receive(&mut self, frame: &Value) {
        match frame["type"].as_str() {
            Some("control_request") if frame["request"]["subtype"] == "initialize" => {
                for hook in frame["request"]["hooks"]["PreToolUse"].as_array().unwrap() {
                    let callback = hook["hookCallbackIds"][0].as_str().unwrap().to_owned();
                    match hook["matcher"].as_str().unwrap() {
                        "Agent|Task" => self.helper = Some(callback),
                        "Bash|PowerShell" => self.guard = Some(callback),
                        other => panic!("unexpected hook {other}"),
                    }
                }
                assert_eq!(self.guard.is_some(), self.probe == "local-full");
                let response = if self.probe == "local-refused" {
                    json!({"subtype":"error","request_id":frame["request_id"],"error":"fixture refusal"})
                } else {
                    json!({"subtype":"success","request_id":frame["request_id"],"response":{}})
                };
                emit(json!({"type":"control_response","response":response}));
            }
            Some("user") => {
                emit(json!({"type":"system","subtype":"init","session_id":"11111111-1111-4111-8111-111111111111","model":"fixture-model"}));
                let helper = self.helper.as_deref().expect("the prompt crossed the helper rule");
                if self.probe == "local-refused" {
                    Self::finish();
                } else {
                    Self::hook("helper-start", helper, "Agent", json!({"prompt":"look","description":"d"}));
                }
            }
            Some("control_response") if frame["response"]["request_id"] == "helper-start" => {
                assert_eq!(frame["response"]["response"], json!({"hookSpecificOutput":{"hookEventName":"PreToolUse",
                    "updatedInput":{"prompt":"look","description":"d","run_in_background":false}}}));
                match self.guard.as_deref() {
                    // The helper itself asks for a deletion outside the project.
                    Some(guard) => Self::hook("helper-delete", guard, "Bash", json!({"command":"rm ../outside-fixture"})),
                    None if self.probe == "local-stop" => emit(json!({"type":"assistant","message":{"id":"fixture-helper","model":"fixture-model","content":[{"type":"text","text":"helper at work"}]}})),
                    None => Self::finish(),
                }
            }
            Some("control_response") if frame["response"]["request_id"] == "helper-delete" => {
                assert_eq!(frame["response"]["response"]["hookSpecificOutput"]["permissionDecision"], "deny");
                Self::finish();
            }
            _ => {}
        }
    }
}

fn claude_delete_callbacks(callback: &str) {
    let cwd = std::env::current_dir().unwrap();
    for (request_id, tool, command, cwd) in [
        ("fixture-delete-denied", "Bash", "rm ../outside-fixture", Some(&cwd)),
        ("fixture-delete-missing-cwd", "Bash", "pwd", None),
        ("fixture-delete-allowed", "PowerShell", "Get-Item .", Some(&cwd)),
    ] {
        emit(json!({"type":"control_request","request_id":request_id,"request":{
            "subtype":"hook_callback","callback_id":callback,
            "input":{"hook_event_name":"PreToolUse","tool_name":tool,"cwd":cwd,"tool_input":{"command":command}}
        }}));
    }
}

/// Probe output goes through the canonical scratch doors (P12).
fn scratch_write(path: impl AsRef<std::path::Path>, bytes: impl AsRef<[u8]>) -> std::io::Result<()> {
    codevalanche_fs_journal::atomic::write_scratch_file(path.as_ref(), bytes.as_ref())
}
fn scratch_append(path: impl AsRef<std::path::Path>) -> std::io::Result<std::fs::File> {
    codevalanche_fs_journal::atomic::open_append(path.as_ref())
}
fn scratch_create_new(path: impl AsRef<std::path::Path>) -> std::io::Result<std::fs::File> {
    codevalanche_fs_journal::atomic::create_new_handle(path.as_ref())
}

/// `FN3_FIXTURE_SILENT_ONCE=<method>|<file>`: the first process asked for the
/// method never answers it (the file says it was asked); a later one does.
fn silent_once(method: &str) -> bool {
    std::env::var("FN3_FIXTURE_SILENT_ONCE").ok().is_some_and(|value| {
        value.split_once('|').is_some_and(|(silent, file)| {
            silent == method && std::fs::File::options().write(true).create_new(true).open(file).is_ok()
        })
    })
}
