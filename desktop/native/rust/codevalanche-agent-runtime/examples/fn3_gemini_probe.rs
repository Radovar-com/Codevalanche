//! Developer-only Gemini wire/pipe fixture. No provider/account/profile access.
use serde_json::{json, Value};
use std::{
    io::{self, Read, Write},
    time::Duration,
};
fn emit(value: Value) {
    let mut out = io::stdout().lock();
    writeln!(out, "{value}").unwrap();
    out.flush().unwrap();
}
fn main() {
    let args = std::env::args().skip(1).collect::<Vec<_>>();
    if args.iter().any(|a| a == "--http-child") {
        // n10 NATIV / B2-stop3: a dev server the turn starts.
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        codevalanche_fs_journal::atomic::replace_file(std::env::var_os("FN3_FIXTURE_HTTP_ADDRESS").unwrap().as_ref(), listener.local_addr().unwrap().to_string().as_bytes()).unwrap(); // whole: a test reads it at once
        for stream in listener.incoming() {
            let mut stream = stream.unwrap();
            let mut request = [0u8; 1024];
            let _ = stream.read(&mut request);
            let _ = stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 5\r\nConnection: close\r\n\r\nalive");
        }
        return;
    }
    if args.iter().any(|a| a == "--hold-pipe") {
        std::thread::sleep(Duration::from_secs(120));
        return;
    }
    let option = |name: &str| {
        args.iter()
            .position(|a| a == name)
            .and_then(|i| args.get(i + 1))
            .cloned()
    };
    let mode = option("--fixture-mode").unwrap_or_else(|| "success".into());
    if args.iter().any(|a| a == "--acp") {
        return acp(&mode);
    }
    let mut prompt = String::new();
    io::stdin().read_to_string(&mut prompt).unwrap();
    if let Some(path) = std::env::var_os("FN3_FIXTURE_LOG") {
        scratch_write(path, prompt.as_bytes()).unwrap();
    }
    if mode == "quiet" {
        std::thread::sleep(Duration::from_millis(2300));
    }
    if mode == "session-gone" {
        eprintln!("Error resuming session: No previous sessions found");
        std::process::exit(42);
    }
    let session = if mode == "mismatch" {
        "22222222-2222-4222-8222-222222222222"
    } else {
        "11111111-1111-4111-8111-111111111111"
    };
    emit(
        json!({"type":"init","session_id":session,"model":option("--model").unwrap_or_else(||"fixture-default".into())}),
    );

    // E3/4: the provider has no capacity for the chosen model. The test
    // numbers each launch (`--fixture-attempt`, from 1); the first three
    // launches (or all, for `capacity-always`) answer as the CLI does when its
    // own retries gave up, the next one answers.
    if mode == "capacity-then-success" || mode == "capacity-always" {
        let attempt: usize = option("--fixture-attempt").and_then(|n| n.parse().ok()).expect("--fixture-attempt required");
        if mode == "capacity-always" || attempt <= 3 {
            emit(json!({"type":"result","status":"error","error":{"type":"TerminalQuotaError","message":"No capacity available for model future-model on the server (MODEL_CAPACITY_EXHAUSTED)"},"stats":{"total_tokens":0,"input_tokens":0,"output_tokens":0}}));
            std::process::exit(1);
        }
    }

    if mode == "quota-spent" {
        emit(json!({"type":"result","status":"error","error":{"type":"TerminalQuotaError","message":"You have exhausted your capacity on this model. Your quota will reset after 17h35m2s."},"stats":{"total_tokens":0,"input_tokens":0,"output_tokens":0}}));
        std::process::exit(1);
    }

    if mode == "known-diagnostics" {
        for secret in ["f1xtureOpaqueValue42", "f1xture\"Quote\\Slash\nValue42"] {
            emit(json!({"type":"error","message":secret}));
            emit(json!({"type":"error","severity":"warning","message":secret}));
            emit(json!({"type":"tool_result","status":"error","tool_id":"tool","error":{"message":secret}}));
            emit(json!({"type":"result","status":"error","error":{"type":secret,"message":secret}}));
        }
        return;
    }
    if mode == "server-before-result" {
        // The turn starts a server, says part of its answer and keeps working.
        let mut child = std::process::Command::new(std::env::current_exe().unwrap());
        child.arg("--http-child").stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            child.creation_flags(0x08000000);
        }
        child.spawn().unwrap();
        emit(json!({"type":"message","role":"assistant","content":"partial answer","delta":true}));
        std::thread::sleep(Duration::from_secs(120));
        return;
    }
    if mode == "stop-before-result" {
        std::thread::sleep(Duration::from_secs(120));
        return;
    }
    if mode != "empty" {
        let frame=json!({"type":"message","role":"assistant","content":if mode=="split"{"oracle € 尾😀 answer"}else{"oracle answer"},"delta":true}).to_string();
        if mode == "split" {
            let at = frame.find('€').unwrap() + 1;
            io::stdout().write_all(&frame.as_bytes()[..at]).unwrap();
            io::stdout().flush().unwrap();
            std::thread::sleep(Duration::from_millis(60));
            io::stdout().write_all(&frame.as_bytes()[at..]).unwrap();
            io::stdout().write_all(b"\n").unwrap();
            io::stdout().flush().unwrap();
        } else {
            emit(serde_json::from_str(&frame).unwrap());
        }
    }
    if mode != "missing" {
        let result = json!({"type":"result","status":if mode=="error"{"error"}else{"success"},"stats":{"total_tokens":3,"input_tokens":2,"output_tokens":1}});
        if mode == "split" {
            io::stdout()
                .write_all(result.to_string().as_bytes())
                .unwrap();
            io::stdout().flush().unwrap();
        } else {
            emit(result)
        }
    }
    if mode == "stop-after-result" {
        std::thread::sleep(Duration::from_secs(120));
        return;
    }
    if mode == "retained-pipe" {
        let mut child = std::process::Command::new(std::env::current_exe().unwrap());
        child.arg("--hold-pipe").stdin(std::process::Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            child.creation_flags(0x08000000);
        }
        let child = child.spawn().unwrap();
        if let Some(path) = std::env::var_os("FN3_FIXTURE_CHILD_PID") {
            scratch_write(path, child.id().to_string()).unwrap();
        }
    }
    if mode == "nonzero" {
        std::process::exit(53)
    }
}

/// The CLI's ACP mode as 0.68 speaks it: it takes the MCP servers with the
/// session, asks before a write and stays open after the answer.
fn acp(mode: &str) {
    let mut log = String::new();
    let mut prompt = Value::Null;
    for line in io::stdin().lines() {
        let line = line.unwrap();
        log.push_str(&line);
        log.push('\n');
        if let Some(path) = std::env::var_os("FN3_FIXTURE_LOG") {
            scratch_write(path, &log).unwrap();
        }
        let frame: Value = serde_json::from_str(&line).unwrap();
        let update = |update: Value| emit(json!({"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s","update":update}}));
        let text = |text: &str| json!({"type":"content","content":{"type":"text","text":text}});
        match frame["method"].as_str() {
            Some("initialize") => emit(json!({"jsonrpc":"2.0","id":frame["id"],"result":{"protocolVersion":1}})),
            Some("session/load") if mode == "session-gone" => emit(json!({"jsonrpc":"2.0","id":frame["id"],"error":{"code":-32603,"message":"Internal error","data":{"details":"Invalid session identifier"}}})),
            Some("session/load") => {
                update(json!({"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"an earlier answer"}}));
                emit(json!({"jsonrpc":"2.0","id":frame["id"],"result":{}}));
            }
            Some("session/new") => emit(json!({"jsonrpc":"2.0","id":frame["id"],"result":{"sessionId":"11111111-1111-4111-8111-111111111111"}})),
            Some("session/prompt") => {
                prompt = frame["id"].clone();
                if mode == "stop-before-result" {
                    continue;
                }
                update(json!({"sessionUpdate":"tool_call","toolCallId":"write_file__1","title":"c.txt","kind":"edit","status":"pending"}));
                emit(json!({"jsonrpc":"2.0","id":"ask","method":"session/request_permission","params":{"sessionId":"s","options":[{"optionId":"once","kind":"allow_once"},{"optionId":"cancel","kind":"reject_once"}]}}));
            }
            _ if frame["id"] == "ask" => {
                assert_eq!(frame["result"]["outcome"]["optionId"], "cancel");
                update(json!({"sessionUpdate":"tool_call_update","toolCallId":"write_file__1","status":"failed","content":[text("canceled")]}));
                update(json!({"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"oracle answer"}}));
                emit(json!({"jsonrpc":"2.0","id":prompt,"result":{"stopReason":"end_turn","usage":{"inputTokens":2,"outputTokens":1,"totalTokens":3}}}));
            }
            _ => {}
        }
    }
    // Its MCP servers keep it open after its input ends.
    std::thread::sleep(Duration::from_secs(120));
}

/// Probe output goes through the canonical scratch doors (P12).
fn scratch_write(path: impl AsRef<std::path::Path>, bytes: impl AsRef<[u8]>) -> std::io::Result<()> {
    codevalanche_fs_journal::atomic::write_scratch_file(path.as_ref(), bytes.as_ref())
}
