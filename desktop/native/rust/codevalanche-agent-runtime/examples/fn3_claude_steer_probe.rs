//! Developer-only Claude stream-json fixture for live steer delivery versus
//! pickup. No provider/account/profile access. `FN3_STEER_MODE` selects:
//! `fallback` (no native replay; the steer is answered on the next turn),
//! `replay` (native user-message replay of the steer before the answer) and
//! `missing-replay` (a result arrives but the steer is never replayed; the
//! fixture exits 0 once its stdin is closed); `stop-ignored` and `stop-taken` are for Stop;
//! `stop-before-init` reads the interrupt first and sends the stopped turn's init after it;
//! `line*` keep a line of their own, as Claude Code does: an interrupt ends the turn and the next
//! waiting message starts by itself, unless `cancel_async_message` took it out (`line-old` does not
//! know that request, `line-read` had already read the message, `line-late` answers after a while, `line-ends` ends its
//! answer first); `background_tasks` moves the running command away, and the waiting messages are read;
//! `line-write*` is in the middle of its answer: a message with priority `now` ends it there with a result and is
//! read first, `background_tasks` moves nothing; `line-write-command` runs a command, `line-write-background`
//! has a helper in the background, `line-write-read` had started on the message when asked for it;
//! `line-write-uuids*` names in each result the messages it answers, as Claude Code 2.1.357 does, and
//! `line-write-uuids-early*` says it started on the urgent message before the result of the answer it cut;
//! `line-dies` ends with an error at the message that follows the first, `line-dies-read` after it said it
//! started on it, `line-write-dies` at the urgent one, `line-refused` after a result that says the turn failed;
//! `leftover-stop` and `leftover-answer` send words and a result that belong to no open turn;
//! with `-no-init` the next turn opens without an init, and with `-named` only its result names its message;
//! `refused-next` answers the second message with an error that opens no turn, and exits.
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
/// Claude Code 2.1.357: what it starts on is named at once, and replayed only with the model's first word.
/// Several waiting messages start together, as one replay of all their words.
fn start_waiting(waiting: &mut Vec<Value>) {
    start_waiting_then(waiting, false, || ());
}
fn start_waiting_then(waiting: &mut Vec<Value>, names: bool, started: impl FnOnce()) {
    let urgent = waiting.iter().any(|w| w["priority"] == "now");
    let (batch, rest): (Vec<_>, Vec<_>) = std::mem::take(waiting).into_iter().partition(|w| !urgent || w["priority"] == "now");
    *waiting = rest;
    for next in &batch {
        emit(json!({"type":"command_lifecycle","command_uuid":next["uuid"],"state":"started","session_id":SESSION}));
    }
    started();
    emit(json!({"type":"system","subtype":"init","session_id":SESSION,"model":"fixture-model"}));
    std::thread::sleep(std::time::Duration::from_millis(300));
    let words = batch.iter().map(|w| w["message"]["content"].as_str().unwrap()).collect::<Vec<_>>().join("\n");
    emit(replay(&json!(words)));
    emit(assistant("after"));
    let mut end = result("after text");
    if names { end["user_message_uuids"] = batch.iter().map(|w| w["uuid"].clone()).collect(); }
    emit(end);
}
fn result(text: &str) -> Value {
    json!({"type":"result","subtype":"success","is_error":false,"result":text,"session_id":SESSION,"usage":{"input_tokens":1,"output_tokens":2}})
}
fn leftover() {
    emit(assistant("stale"));
    emit(result("stale text"));
}
fn main() {
    let mode = std::env::var("FN3_STEER_MODE").expect("FN3_STEER_MODE required");
    let (mode, no_init, named) = match (mode.strip_suffix("-no-init"), mode.strip_suffix("-named")) {
        (Some(base), _) => (base.to_owned(), true, false),
        (_, Some(base)) => (base.to_owned(), true, true),
        _ => (mode, false, false),
    };
    let mut log = std::env::var_os("FN3_FIXTURE_LOG").map(|path| {
        scratch_append(path)
            .unwrap()
    });
    let mut user_turn = 0usize;
    let mut waiting: Vec<Value> = vec![];
    // The last turn was interrupted and nothing waited behind it.
    let mut idle = false;
    for line in io::stdin().lock().lines() {
        let line = line.unwrap();
        if let Some(log) = &mut log {
            writeln!(log, "{line}").unwrap();
            log.flush().unwrap();
        }
        let Ok(frame) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        // Stop: `stop-ignored` works on as if it never read it, `stop-taken` ends the turn once
        // the gate is there.
        if frame["type"] == "control_request" && frame["request"]["subtype"] == "interrupt" && mode == "stop-taken" {
            emit(json!({"type":"control_response","response":{"subtype":"success","request_id":frame["request_id"],"response":{}}}));
            wait_replay_gate();
            emit(json!({"type":"result","subtype":"error_during_execution","is_error":true,"session_id":SESSION,"errors":["interrupted"]}));
        }
        if frame["type"] == "control_request" && frame["request"]["subtype"] == "interrupt" && mode == "leftover-stop" {
            emit(json!({"type":"control_response","response":{"subtype":"success","request_id":frame["request_id"],"response":{}}}));
            emit(json!({"type":"result","subtype":"error_during_execution","is_error":true,"session_id":SESSION,"errors":["interrupted"]}));
            leftover();
        }
        if frame["type"] == "control_request" && frame["request"]["subtype"] == "interrupt" && mode == "stop-before-init" {
            emit(json!({"type":"control_response","response":{"subtype":"success","request_id":frame["request_id"],"response":{}}}));
            emit(json!({"type":"system","subtype":"init","session_id":SESSION,"model":"fixture-model"}));
            emit(json!({"type":"result","subtype":"error_during_execution","is_error":true,"session_id":SESSION,"errors":["interrupted"]}));
        }
        if mode.starts_with("line") && frame["type"] == "control_request" {
            let answer = |response: Value| emit(json!({"type":"control_response","response":{"subtype":"success","request_id":frame["request_id"],"response":response}}));
            if frame["request"]["subtype"] == "cancel_async_message" {
                if mode == "line-old" {
                    emit(json!({"type":"control_response","response":{"subtype":"error","request_id":frame["request_id"],"error":"Unsupported control request subtype"}}));
                    continue;
                }
                if mode == "line-late" {
                    std::thread::sleep(std::time::Duration::from_millis(1_500));
                }
                if mode == "line-write-read" {
                    emit(result("before text"));
                    start_waiting(&mut waiting);
                }
                if mode == "line-ends" {
                    emit(result("before text"));
                }
                let before = waiting.len();
                waiting.retain(|w| w["uuid"] != frame["request"]["message_uuid"]);
                answer(json!({"cancelled":waiting.len() < before,"message_uuid":frame["request"]["message_uuid"]}));
            } else if frame["request"]["subtype"] == "background_tasks" {
                answer(json!({}));
                if mode.starts_with("line-write") && mode != "line-write-command" { continue; }
                for next in std::mem::take(&mut waiting) {
                    emit(replay(&next["message"]["content"]));
                    emit(assistant("after"));
                }
            } else if frame["request"]["subtype"] == "interrupt" {
                answer(json!({"still_queued":waiting.iter().map(|w| w["uuid"].clone()).collect::<Vec<_>>()}));
                emit(json!({"type":"result","subtype":"error_during_execution","is_error":true,"session_id":SESSION,"errors":["interrupted"]}));
                idle = waiting.is_empty();
                for next in std::mem::take(&mut waiting) {
                    emit(json!({"type":"system","subtype":"init","session_id":SESSION,"model":"fixture-model"}));
                    emit(replay(&next["message"]["content"]));
                    emit(assistant("self-started"));
                    emit(result("self-started text"));
                }
            }
        }
        if frame["type"] == "control_request" && frame["request"]["subtype"] == "set_permission_mode" && mode == "background-pick" {
            emit(json!({"type":"control_response","response":{"subtype":"success","request_id":frame["request_id"],"response":{"mode":frame["request"]["mode"]}}}));
            emit(json!({"type":"system","subtype":"status","status":null,"permissionMode":frame["request"]["mode"],"session_id":SESSION}));
            background_done();
        }
        if frame["type"] != "user" {
            continue;
        }
        user_turn += 1;
        if user_turn == 1 && mode == "stop-before-init" {
            continue;
        }
        let native_replay = mode != "fallback";
        if user_turn == 1 {
            emit(
                json!({"type":"system","subtype":"init","session_id":SESSION,"model":"fixture-model","permissionMode":"default"}),
            );
            if native_replay {
                emit(replay(&frame["message"]["content"]));
            }
            emit(assistant("before"));
            if mode.starts_with("line-write") && mode.ends_with("background") { background(); }
            if mode == "line-write-command" {
                emit(json!({"type":"assistant","parent_tool_use_id":null,"message":{"id":"step","model":"fixture-model","content":[{"type":"tool_use","id":"tool-1","name":"Bash","input":{"command":"sleep 30"}}]}}));
            }
            if mode == "background-no-pending" {
                background();
                emit(result("before text"));
                wait_replay_gate();
                background_done();
            }
            if mode == "background-pick" {
                background();
                emit(result("before text"));
            }
            // Claude Code 2.1.357, after "mode acceptEdits" was allowed on a card.
            if mode == "own-mode" {
                emit(json!({"type":"system","subtype":"status","status":null,"permissionMode":"acceptEdits","session_id":SESSION}));
                emit(result("before text"));
            }
            if mode == "leftover-answer" {
                emit(result("before text"));
                wait_replay_gate();
                leftover();
            }
            if mode == "refused-next" {
                emit(result("before text"));
            }
            continue;
        }
        match mode.as_str() {
            "line-dies" => std::process::exit(1),
            "line-refused" => {
                emit(json!({"type":"result","subtype":"error_during_execution","is_error":true,"session_id":SESSION,"errors":["the turn failed"]}));
                std::process::exit(1);
            }
            "line-write-dies" if frame["priority"] == "now" => std::process::exit(1),
            "line-dies-read" => {
                emit(json!({"type":"command_lifecycle","command_uuid":frame["uuid"],"state":"started","session_id":SESSION}));
                std::process::exit(1);
            }
            "refused-next" => {
                emit(json!({"type":"result","subtype":"error_during_execution","is_error":true,"session_id":SESSION,"errors":[format!("only prompt commands are supported in streaming mode, key sk-ant-api03-{}", "aB3xQ9mK2pL7vR4t".repeat(5))]}));
                std::process::exit(1);
            }
            // One more leftover crosses the next message; Claude Code opens the new turn with its init.
            "leftover-stop" | "leftover-answer" => {
                emit(result("stale text"));
                if !no_init {
                    emit(json!({"type":"system","subtype":"init","session_id":SESSION,"model":"fixture-model"}));
                }
                let (mut sent, mut end) = (replay(&frame["message"]["content"]), result("after text"));
                if named {
                    end["user_message_uuids"] = json!([frame["uuid"]]);
                } else {
                    sent["uuid"] = frame["uuid"].clone();
                    sent["session_id"] = json!(SESSION);
                }
                emit(sent);
                emit(assistant("after"));
                emit(end);
            }
            "line-read" => {
                emit(replay(&frame["message"]["content"]));
                emit(assistant("after"));
            }
            "line" | "line-old" | "line-late" if idle => {
                idle = false;
                emit(json!({"type":"system","subtype":"init","session_id":SESSION,"model":"fixture-model"}));
                emit(replay(&frame["message"]["content"]));
                emit(assistant("next"));
            }
            mode if mode.starts_with("line-write-uuids") && frame["priority"] == "now" => {
                waiting.push(frame.clone());
                let cut = || {
                    let mut end = result("before text");
                    end["user_message_uuids"] = json!(["the-first-message"]);
                    emit(end);
                };
                if mode.contains("early") { start_waiting_then(&mut waiting, true, cut) } else { cut() }
                while !waiting.is_empty() { start_waiting_then(&mut waiting, true, || ()); }
            }
            mode if mode.starts_with("line-write") && frame["priority"] == "now" => {
                waiting.push(frame.clone());
                emit(result("before text"));
                start_waiting(&mut waiting);
                while !waiting.is_empty() { start_waiting(&mut waiting); }
            }
            mode if mode.starts_with("line-write") => waiting.push(frame.clone()),
            "line" | "line-old" | "line-late" | "line-ends" => waiting.push(frame.clone()),
            "stop-before-init" => {
                emit(json!({"type":"system","subtype":"init","session_id":SESSION,"model":"fixture-model"}));
                emit(replay(&frame["message"]["content"]));
                emit(assistant("after"));
                emit(result("after text"));
            }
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
