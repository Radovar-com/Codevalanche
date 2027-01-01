//! What the removed TypeScript engine answered around a harness's turn, replayed through today's code: whether a
//! folder's Claude settings may load, when a message typed during a turn counts as read, Kimi's terminal sign-in,
//! and the words put into a request before the harness gets it.
#[path = "../../../../../tests/support/frozen.rs"]
mod frozen;

use codevalanche_agent_runtime::{acp_setup::kimi_login, runtime::native_preparers as preparers};
use codevalanche_claude_adapter::{Collector, StreamAction, StreamFlow, TurnResultState, TurnVerdict, NATIVE_REPLAY_ACK_WAIT_MS};
use codevalanche_projects::claude_trust;
use frozen::Frozen;
use serde_json::{json, Value};
use std::{cell::RefCell, path::Path, rc::Rc};

macro_rules! recorded {
    ($name:literal) => {
        serde_json::from_str::<Value>(include_str!(concat!("../../../../../tests/fixtures/fn3-agent-runtime/", $name))).unwrap()
    };
}
fn list(value: &Value) -> &Vec<Value> {
    value.as_array().unwrap()
}
fn text(value: &Value) -> &str {
    value.as_str().unwrap()
}

/// Every step, in order, over one real profile: the answer and the whole file it leaves.
#[cfg(unix)]
#[test]
fn a_folders_claude_settings_load_only_after_the_recorded_answers() {
    let fixture = recorded!("claude-trust-node.json");
    let mut out = Frozen::default();
    let temp = tempfile::tempdir().unwrap();
    let root = std::fs::canonicalize(temp.path()).unwrap().to_string_lossy().into_owned();
    let place = |value: &str| value.replace("<root>", &root);
    for folder in ["proj/inner/deep", "proj/declined", "other", "target", "profile"] {
        std::fs::create_dir_all(Path::new(&root).join(folder)).unwrap();
    }
    std::os::unix::fs::symlink("target", Path::new(&root).join("link")).unwrap();
    let profile = place("<root>/profile");
    let file = claude_trust::trust_file(Some(&profile)).unwrap();
    let stored = || std::fs::read_to_string(&file).map_or(Value::Null, |text| json!(text.replace(&root, "<root>")));
    let mut seconds = 0;
    for step in list(&fixture["steps"]) {
        let name = text(&step["name"]);
        let from = step["env"].as_object().map(|env| env.get("CODEVALANCHE_DESKTOP_USER_DATA_DIR").map(|dir| text(dir).to_owned()));
        let from = from.unwrap_or_else(|| Some(profile.clone()));
        let native = match text(&step["op"]) {
            "read" => json!(claude_trust::read_state(&place(text(&step["folder"])), step["inheritFrom"].as_str().map(place).as_deref(), from.as_deref()).as_str()),
            "write" => {
                let now = format!("2026-11-02T12:00:{seconds:02}.000Z");
                let answer = claude_trust::write(&place(text(&step["folder"])), step["trusted"] == true, from.as_deref(), &now);
                seconds += u64::from(answer["ok"] == true);
                answer
            }
            _ => {
                match step["text"].as_str() {
                    Some(text) => std::fs::write(&file, place(text)).unwrap(),
                    None => std::fs::remove_file(&file).unwrap(),
                }
                Value::Null
            }
        };
        out.row(name, &json!([step["result"], step["stored"]]), &json!([native, stored()]));
    }
    for step in list(&fixture["route"]) {
        let request = step["request"].as_str().and_then(|body| serde_json::from_str::<Value>(body).ok());
        let (status, body, no_store) = claude_trust::route(text(&step["method"]), Ok(place("<root>/proj")), request.as_ref(), Some(&profile), "<at>");
        let native = json!([status, no_store.then_some("no-store"), body, stored()]);
        out.row(text(&step["name"]), &json!([step["status"], step["cacheControl"], step["body"], step["stored"]]), &native);
    }
    out.same();
}

/// The name a folder's answer is kept under. Today's function takes absolute folders only: the caller refuses the
/// others, which the old one resolved against the program's own folder.
#[test]
fn a_folders_answer_is_kept_under_the_recorded_name() {
    let mut out = Frozen::default();
    for case in list(&recorded!("claude-trust-node.json")["keys"]) {
        let value = text(&case["value"]);
        if value.starts_with('/') {
            out.row(&format!("posix {value}"), &case["posix"], &json!(claude_trust::trust_key(value, false)));
        }
        out.row(&format!("windows {value}"), &case["win32"], &json!(claude_trust::trust_key(value, true)));
    }
    out.same();
}

#[test]
fn a_message_typed_during_a_turn_counts_as_read_when_it_did_before() {
    let mut out = Frozen::default();
    for case in list(&recorded!("claude-steer-node.json")["collectorCases"]) {
        let mut collector = Collector::new(json!({"replayUserMessages": case["replay"]}));
        collector.set_turn_result_policy(|_| TurnVerdict::Continue);
        let read = Rc::new(RefCell::new(vec![]));
        let sink = read.clone();
        collector.set_steer_pickup_handler(move |pickup| sink.borrow_mut().push(pickup));
        for (at, step) in list(&case["steps"]).iter().enumerate() {
            match text(&step[0]) {
                "frame" => collector.ingest_stdout(&format!("{}\n", step[1])),
                "note" => collector.note_steer_delivered(text(&step[1]), step[2].as_str()),
                "harness" => collector.note_harness_turn(),
                other => panic!("{other}"),
            }
            let turn = collector.active_turn_id();
            let ended = turn.rsplit('#').next().unwrap().parse::<u64>().unwrap() - 1;
            let native = json!({"turn": turn, "turnCount": ended, "pickups": *read.borrow()});
            out.row(&format!("{} step {at}", text(&case["name"])), &case["observations"][at], &native);
        }
    }
    out.same();
}

#[test]
fn a_turn_waits_for_a_message_sent_into_it_as_before() {
    let mut out = Frozen::default();
    for case in list(&recorded!("claude-steer-node.json")["flowCases"]) {
        let name = text(&case["name"]);
        let mut flow = StreamFlow::new(case["replay"] == true, name == "background-park");
        let (mut verdicts, mut closes, mut missing) = (vec![], vec![], 0);
        for (at, step) in list(&case["steps"]).iter().enumerate() {
            let result = |tasks, origin: Option<&str>| TurnResultState { pending_background_task_count: tasks, queued_turn_count: 0, origin_kind: origin.map(str::to_owned), message_unanswered: false };
            let state = match text(step) {
                "note" => {
                    flow.note_follow_up_delivered();
                    None
                }
                "harness" => {
                    flow.note_harness_turn();
                    None
                }
                "same-pickup" | "native-pickup" => {
                    flow.on_steer_picked_up(&json!({"messageId": "m1", "sameTurn": step == "same-pickup"}));
                    None
                }
                "timer" => {
                    flow.poll(NATIVE_REPLAY_ACK_WAIT_MS);
                    None
                }
                "result" => Some(result(0, None)),
                "background-result" => Some(result(1, None)),
                "housekeeping" => Some(result(0, Some("task-notification"))),
                other => panic!("{other}"),
            };
            if let Some(state) = state {
                verdicts.push(if flow.on_turn_result(&state, 0) == TurnVerdict::Finish { "finish" } else { "continue" });
            }
            for action in flow.take_actions() {
                match action {
                    StreamAction::CloseInput(finished) => closes.push(finished),
                    StreamAction::ReplayAckMissing => missing += 1,
                    StreamAction::PickedUp(_) => {}
                }
            }
            let native = json!({"verdicts": verdicts, "closes": closes, "missing": missing, "timer": flow.ack_pending()});
            out.row(&format!("{name} step {at}"), &case["observations"][at], &native);
        }
    }
    out.same();
}

/// Kimi's sign-in, with a real program that says the recorded lines and ends as recorded.
#[cfg(unix)]
#[test]
fn kimis_terminal_sign_in_ends_as_recorded() {
    use std::{collections::BTreeMap, os::unix::fs::PermissionsExt, sync::atomic::{AtomicBool, Ordering}, time::Duration};
    let mut out = Frozen::default();
    for case in list(&recorded!("kimi-login-node.json")["runs"]) {
        let name = text(&case["name"]);
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path().join("kimi-agent");
        std::fs::create_dir(&home).unwrap();
        // The recorded output is kept in files, so nothing in it is read as a command.
        let mut script = String::from("#!/bin/sh\nprintf '%s\\n' \"$*\" \"$PWD\" \"$KIMI_CODE_HOME\" > \"$OUTSIDE/started\"\n");
        let mut ends = false;
        for (at, step) in list(&case["steps"]).iter().enumerate() {
            let said = step["stderr"].as_str().map(|text| text.as_bytes().to_vec())
                .or_else(|| step["repeat"]["count"].as_u64().map(|count| text(&step["repeat"]["text"]).repeat(count as usize).into_bytes()))
                .or_else(|| step["stderrBytes"].as_array().map(|bytes| bytes.iter().map(|b| b.as_u64().unwrap() as u8).collect()));
            if let Some(said) = said {
                std::fs::write(temp.path().join(format!("say-{at}")), said).unwrap();
                script += &format!("cat \"$OUTSIDE/say-{at}\" >&2\n");
            } else if let Some(wait) = step["delay"].as_u64() {
                script += &format!("sleep {}\n", wait as f64 / 1000.0);
            } else if let Some(code) = step["exit"].as_i64() {
                script += &format!("exit {code}\n");
                ends = true;
            } else {
                assert_eq!(step["hang"], true, "{name}: {step}");
            }
        }
        if !ends {
            script += "exec sleep 60\n";
        }
        let program = temp.path().join("kimi");
        std::fs::write(&program, script).unwrap();
        std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o755)).unwrap();
        let place = |value: &str| value.replace("/home/kimi-agent", home.to_str().unwrap()).replace("/opt/kimi/kimi", program.to_str().unwrap());
        let kimi_home = case.get("kimiHome").map_or(Some(home.join("kimi").to_string_lossy().into_owned()), |value| value.as_str().map(place));
        let mut env = BTreeMap::from([("PATH".to_owned(), std::env::var("PATH").unwrap()), ("OUTSIDE".to_owned(), temp.path().to_string_lossy().into_owned())]);
        env.extend(kimi_home.clone().map(|dir| ("KIMI_CODE_HOME".to_owned(), dir)));
        let launch = json!({"command": case["command"].as_str().map_or(program.to_string_lossy().into_owned(), str::to_owned),
            "args": case.get("args").cloned().unwrap_or(json!(["acp"])), "dedicatedAgent": case["agent"].as_str().unwrap_or("kimi-code")});
        let cancelled = AtomicBool::new(case["abortedBefore"] == true);
        let opened = RefCell::new(vec![]);
        let open = |url: &str, instructions: Option<&str>, already: bool| {
            opened.borrow_mut().push(json!({"url": url, "instructions": instructions, "alreadyOpened": already}));
            // The person stops it once the page is open.
            if case["abortAfterMs"].is_u64() {
                cancelled.store(true, Ordering::Release);
            }
            if case["openFails"] == true { Err("refused".to_owned()) } else { Ok(()) }
        };
        let input = kimi_login::Input {
            home: &home, env: &env, cancelled: &cancelled, open_authentication_url: Some(&open),
            // Recorded with 120 ms: a real program on a busy machine needs longer to say its lines.
            timeout: case["timeoutMs"].as_u64().map_or(kimi_login::DEFAULT_TIMEOUT, |wait| Duration::from_millis(if wait == 120 { 2_000 } else { wait })),
        };
        let answer = kimi_login::run(&launch, &input);
        let started = std::fs::read_to_string(temp.path().join("started")).ok().map(|said| {
            let said: Vec<_> = said.lines().collect();
            json!({"command": "/opt/kimi/kimi", "args": said[0].split(' ').collect::<Vec<_>>(),
                "cwd": if Path::new(said[1]) == std::fs::canonicalize(&home).unwrap() { "/home/kimi-agent" } else { said[1] }, "hasKimiHome": !said[2].is_empty()})
        });
        let expected = &case["expected"];
        out.row(name, &json!([expected["error"], expected["opened"], expected["started"]]), &json!([answer.err(), *opened.borrow(), started.into_iter().collect::<Vec<_>>()]));
    }
    out.same();
}

#[test]
fn a_long_paste_becomes_the_recorded_words() {
    struct Store<'a>(&'a Value, RefCell<Vec<Value>>);
    impl Store<'_> {
        fn asked(&self, read: &str, batch: Option<&str>, ids: &[String], run: &str) {
            self.1.borrow_mut().push(json!({"read": read, "batchId": batch, "runId": run, "attachmentIds": ids}));
        }
    }
    impl preparers::PastedTextReader for Store<'_> {
        fn summaries(&self, batch: Option<&str>, ids: &[String], run: &str) -> Result<Vec<Value>, ()> {
            self.asked("summaries", batch, ids, run);
            if self.0["summariesThrow"] == true { Err(()) } else { Ok(list(&self.0["summaries"]).clone()) }
        }
        fn bytes(&self, batch: Option<&str>, ids: &[String], run: &str) -> Result<Vec<(String, Vec<u8>)>, ()> {
            use base64::Engine as _;
            self.asked("bytes", batch, ids, run);
            if self.0["bytesThrow"] == true {
                return Err(());
            }
            let kept = |id: &String| Some((id.clone(), base64::engine::general_purpose::STANDARD.decode(self.0["bytes"][id].as_str()?).unwrap()));
            Ok(ids.iter().filter_map(kept).collect())
        }
    }
    let fixture = recorded!("native-preparers-node.json");
    let mut out = Frozen::default();
    for case in list(&fixture["pasted"]) {
        let store = Store(case, RefCell::default());
        let native = preparers::pasted_text(&case["input"], case["runId"].as_str().unwrap_or(""), case["questionResume"] == true, &store);
        // The folder is the store's own today, so the reader is not told it again.
        let calls: Vec<_> = list(&case["calls"]).iter().map(|call| json!({"read": call["read"], "batchId": call["batchId"], "runId": call["runId"], "attachmentIds": call["attachmentIds"]})).collect();
        out.row(text(&case["name"]), &json!([case["changed"], case["output"], calls]), &json!([native.is_some(), native.as_ref().unwrap_or(&case["input"]), *store.1.borrow()]));
    }
    for case in list(&fixture["classify"]) {
        out.row(&case["summary"].to_string(), &case["pasted"], &json!(preparers::is_pasted_text_attachment(&case["summary"])));
    }
    out.same();
}

#[test]
fn a_side_chats_first_turn_gets_the_recorded_note() {
    let fixture = recorded!("native-preparers-node.json");
    let mut out = Frozen::default();
    for case in list(&fixture["side"]) {
        let mut reads = vec![];
        let native = preparers::side_chat(&case["input"], &case["policy"], case["runId"].as_str().unwrap_or(""), case["questionResume"] == true, |workspace, conversation| {
            reads.push(json!({"workspaceId": workspace, "conversationId": conversation}));
            if case["readThrows"] == true {
                return Err(());
            }
            let read = &case["read"];
            Ok(preparers::SideChatRead {
                conversation: Some(read["conversation"].clone()).filter(|row| !row.is_null()),
                source_title: read["sourceTitle"].as_str().map(str::to_owned),
                messages: list(&read["messages"]).clone(),
            })
        });
        out.row(text(&case["name"]), &json!([case["changed"], case["output"], case["reads"]]), &json!([native.is_some(), native.as_ref().unwrap_or(&case["input"]), reads]));
    }
    for case in list(&fixture["notes"]) {
        out.row(&format!("title {}", case["title"]), &case["note"], &json!(preparers::side_chat_note(case["title"].as_str())));
    }
    out.same();
}
