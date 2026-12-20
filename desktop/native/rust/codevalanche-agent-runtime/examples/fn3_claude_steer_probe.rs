//! Developer-only Claude stream-json fixture for live steer delivery versus
//! pickup. No provider/account/profile access. `FN3_STEER_MODE` selects:
//! `fallback` (no native replay; the steer is answered on the next turn),
//! `replay` (native user-message replay of the steer before the answer) and
//! `missing-replay` (a result arrives but the steer is never replayed; the
//! fixture exits 0 once its stdin is closed).
use serde_json::{json, Value};
use std::io::{self, BufRead, Write};
fn wait_replay_gate() {
    let path =
        std::path::PathBuf::from(std::env::var_os("FN3_REPLAY_GATE").expect("gate required"));
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
    while !path.exists() {
        assert!(
            std::time::Instant::now() < deadline,
            "fixture gate deadline"
        );
        std::thread::sleep(std::time::Duration::from_millis(5));
    }
}
fn wait_final_gate() {
    let path = std::path::PathBuf::from(
        std::env::var_os("FN3_REPLAY_FINAL_GATE").expect("final gate required"),
    );
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
    while !path.exists() {
        assert!(
            std::time::Instant::now() < deadline,
            "fixture final gate deadline"
        );
        std::thread::sleep(std::time::Duration::from_millis(5));
    }
}
fn background() {
    emit(
        json!({"type":"system","subtype":"task_started","task_id":"bg-steer","task_type":"local_agent","is_backgrounded":true}),
    );
}
fn background_done() {
    emit(
        json!({"type":"system","subtype":"task_notification","task_id":"bg-steer","status":"completed"}),
    );
}
const SESSION: &str = "11111111-1111-4111-8111-111111111111";
fn emit(value: Value) {
    let mut out = io::stdout().lock();
    writeln!(out, "{value}").unwrap();
    out.flush().unwrap();
}
fn assistant(id: &str) -> Value {
    json!({"type":"assistant","parent_tool_use_id":null,"message":{"id":id,"model":"fixture-model","content":[{"type":"text","text":format!("{id} text")}]}})
}
fn replay(content: &Value) -> Value {
    json!({"type":"user","isReplay":true,"parent_tool_use_id":null,"message":{"role":"user","content":content}})
}
fn result(text: &str) -> Value {
    json!({"type":"result","subtype":"success","is_error":false,"result":text,"session_id":SESSION,"usage":{"input_tokens":1,"output_tokens":2}})
}
fn main() {
    let mode = std::env::var("FN3_STEER_MODE").expect("FN3_STEER_MODE required");
    let mut log = std::env::var_os("FN3_FIXTURE_LOG").map(|path| {
        scratch_append(path)
            .unwrap()
    });
    let mut user_turn = 0usize;
    for line in io::stdin().lock().lines() {
        let line = line.unwrap();
        if let Some(log) = &mut log {
            writeln!(log, "{line}").unwrap();
            log.flush().unwrap();
        }
        let Ok(frame) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        if frame["type"] != "user" {
            continue;
        }
        user_turn += 1;
        let native_replay = mode != "fallback";
        if user_turn == 1 {
            emit(
                json!({"type":"system","subtype":"init","session_id":SESSION,"model":"fixture-model"}),
            );
            if native_replay {
                emit(replay(&frame["message"]["content"]));
            }
            emit(assistant("before"));
            if mode == "background-no-pending" {
                background();
                emit(result("before text"));
                wait_replay_gate();
                background_done();
            }
            continue;
        }
        match mode.as_str() {
            "fallback" => {
                // Turn 1 completes after the steer reached stdin; the steer is
                // consumed by the next turn, which answers and completes.
                emit(result("before text"));
                emit(assistant("after"));
                emit(result("after text"));
            }
            "replay" => {
                emit(replay(&frame["message"]["content"]));
                emit(assistant("after"));
                emit(result("after text"));
            }
            "missing-replay" => emit(result("before text")),
            "background-replay" => {
                if user_turn == 2 {
                    background();
                    emit(result("before text"));
                    wait_replay_gate();
                }
                emit(replay(&frame["message"]["content"]));
                background_done();
                emit(assistant("after"));
                emit(result("after text"));
            }
            "background-missing-replay" => {
                background();
                emit(result("before text"));
            }
            "background-single-replay" => {
                background();
                emit(result("before text"));
                wait_replay_gate();
                emit(replay(&frame["message"]["content"]));
                emit(assistant("after"));
                wait_final_gate();
                background_done();
                emit(result("after text"));
            }
            other => panic!("unknown mode {other}"),
        }
    }
    // EOF: the harness drained its input and exits normally.
}

/// Probe output goes through the canonical scratch doors (P12).
fn scratch_append(path: impl AsRef<std::path::Path>) -> std::io::Result<std::fs::File> {
    codevalanche_fs_journal::atomic::open_append(path.as_ref())
}
