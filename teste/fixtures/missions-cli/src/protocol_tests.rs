use super::*;
use crate::scenario::{Mode, Scenario};
use serde_json::json;

fn scenario(mode: Mode) -> Scenario {
    Scenario {
        run_id: "qa-unit".into(),
        scenario_id: "T401".into(),
        mode,
        rules: vec![],
        workers: vec![],
    }
}

fn frame(output: &Output) -> &Value {
    match output {
        Output::Frame(frame) => frame,
        _ => panic!("expected JSON frame"),
    }
}

fn thread(server: &mut Server) -> String {
    let default = scenario(Mode::Normal);
    let initialize = server.handle(
        &json!({"id": 1, "method": "initialize", "params": {}}),
        &default,
    );
    assert_eq!(frame(&initialize[0])["id"], 1);
    assert_eq!(frame(&initialize[0])["result"]["userAgent"], IDENTITY);
    assert!(server
        .handle(&json!({"method": "initialized"}), &default)
        .is_empty());
    let output = server.handle(&json!({"id": 2, "method": "thread/start"}), &default);
    frame(&output[0])["result"]["thread"]["id"]
        .as_str()
        .unwrap()
        .into()
}

fn turn(server: &mut Server, thread_id: &str, mode: Mode) -> Vec<Output> {
    server.handle(
        &json!({"id": "start-3", "method": "turn/start", "params": {
            "threadId": thread_id, "input": [{"type": "text", "text": "fixture input"}]
        }}),
        &scenario(mode),
    )
}

#[test]
fn normal_turn_correlates_the_reply_delta_message_and_completion() {
    let mut server = Server::new(10);
    let thread_id = thread(&mut server);
    let output = turn(&mut server, &thread_id, Mode::Normal);
    assert_eq!(output.len(), 4);
    let ack = frame(&output[0]);
    let turn_id = ack["result"]["turn"]["id"].as_str().unwrap();
    assert_eq!(ack["id"], "start-3");
    let delta = frame(&output[1]);
    assert_eq!(delta["method"], "item/agentMessage/delta");
    assert_eq!(delta["params"]["threadId"], thread_id);
    assert_eq!(delta["params"]["turnId"], turn_id);
    assert_eq!(delta["params"]["delta"], "MISSION_FIXTURE_OK");
    let item = frame(&output[2]);
    assert_eq!(item["method"], "item/completed");
    assert_eq!(item["params"]["item"]["id"], delta["params"]["itemId"]);
    assert_eq!(item["params"]["item"]["text"], "MISSION_FIXTURE_OK");
    let end = frame(&output[3]);
    assert_eq!(end["method"], "turn/completed");
    assert_eq!(
        end["params"]["turn"],
        json!({"id": turn_id, "status": "completed"})
    );
}

#[test]
fn the_worker_can_discover_the_qa_permission_profiles_including_full() {
    let mut server = Server::new(10);
    let default = scenario(Mode::Normal);
    server.handle(&json!({"id": 1, "method": "initialize"}), &default);
    let result = server.handle(
        &json!({"id": 2, "method": "permissionProfile/list", "params": {"cwd": "fixture", "limit": 100}}),
        &default,
    );
    assert_eq!(
        frame(&result[0])["result"],
        json!({
            "data": [{"id": ":read-only", "allowed": true, "description": null},
                {"id": ":danger-full-access", "allowed": true, "description": null}],
            "nextCursor": null
        })
    );
}

#[test]
fn silence_accepts_only_a_steer_for_the_live_turn_and_never_completes_it() {
    let mut server = Server::new(11);
    let thread_id = thread(&mut server);
    let output = turn(&mut server, &thread_id, Mode::Silent);
    assert_eq!(output.len(), 1);
    let turn_id = frame(&output[0])["result"]["turn"]["id"].as_str().unwrap();
    for (expected, valid) in [("foreign", false), (turn_id, true)] {
        let output = server.handle(
            &json!({"id": 4, "method": "turn/steer", "params": {
                "threadId": thread_id, "expectedTurnId": expected
            }}),
            &scenario(Mode::Silent),
        );
        assert_eq!(output.len(), 1);
        if valid {
            assert_eq!(
                frame(&output[0]),
                &json!({"id": 4, "result": {"turnId": turn_id}})
            );
        } else {
            assert!(frame(&output[0]).get("error").is_some());
        }
    }
    let stopped = server.handle(
        &json!({"id": 5, "method": "turn/interrupt", "params": {
            "threadId": thread_id, "turnId": turn_id
        }}),
        &scenario(Mode::Silent),
    );
    assert_eq!(frame(&stopped[0]), &json!({"id": 5, "result": {}}));
    assert!(matches!(stopped.get(1), Some(Output::Close)));
}

#[test]
fn crash_is_an_exit_after_ack_without_a_terminal_notification() {
    let mut server = Server::new(12);
    let thread_id = thread(&mut server);
    let output = turn(&mut server, &thread_id, Mode::Crash);
    assert_eq!(output.len(), 2);
    assert_eq!(frame(&output[0])["id"], "start-3");
    assert!(matches!(output.get(1), Some(Output::Crash)));
}

#[test]
fn long_turn_streams_exactly_one_mebibyte_and_finishes() {
    let mut server = Server::new(13);
    let thread_id = thread(&mut server);
    let output = turn(&mut server, &thread_id, Mode::Long);
    let complete = frame(&output[output.len() - 2]);
    let final_text = complete["params"]["item"]["text"].as_str().unwrap();
    let streamed: String = output[1..output.len() - 2]
        .iter()
        .map(|part| frame(part)["params"]["delta"].as_str().unwrap())
        .collect();
    assert_eq!(final_text.len(), 1_048_576);
    assert!(final_text.starts_with("MISSION_FIXTURE_LONG:"));
    assert_eq!(final_text, streamed);
    assert_eq!(
        frame(output.last().unwrap())["params"]["turn"]["status"],
        "completed"
    );
}

#[test]
fn native_requests_wait_for_their_own_opaque_reply() {
    for (mode, method, result) in [
        (
            Mode::Approval,
            "item/commandExecution/requestApproval",
            json!({"decision": "accept"}),
        ),
        (
            Mode::Question,
            "item/tool/requestUserInput",
            json!({"answers": {"choice": {"answers": ["One"]}}}),
        ),
    ] {
        let mut server = Server::new(14);
        let thread_id = thread(&mut server);
        let output = turn(&mut server, &thread_id, mode);
        assert_eq!(output.len(), 2);
        let request = frame(&output[1]);
        assert_eq!(request["method"], method);
        assert!(server
            .handle(&json!({"id": "wrong", "result": result}), &scenario(mode))
            .is_empty());
        let answer = server.handle(
            &json!({"id": request["id"], "result": result}),
            &scenario(mode),
        );
        assert_eq!(frame(answer.last().unwrap())["method"], "turn/completed");
        assert!(server
            .handle(
                &json!({"id": request["id"], "result": result}),
                &scenario(mode)
            )
            .is_empty());
    }
}

#[test]
fn junk_precedes_an_otherwise_valid_completion() {
    let mut server = Server::new(15);
    let thread_id = thread(&mut server);
    let output = turn(&mut server, &thread_id, Mode::InvalidJson);
    assert!(matches!(output.get(1), Some(Output::Malformed)));
    assert_eq!(frame(output.last().unwrap())["method"], "turn/completed");
}

#[test]
fn resume_keeps_the_supplied_thread_but_fork_has_its_own_identity() {
    let mut server = Server::new(16);
    let previous = thread(&mut server);
    let config = scenario(Mode::Normal);
    let resume = server.handle(
        &json!({"id": 3, "method": "thread/resume", "params": {"threadId": "retained-thread"}}),
        &config,
    );
    assert_eq!(
        frame(&resume[0])["result"]["thread"]["id"],
        "retained-thread"
    );
    let fork = server.handle(
        &json!({"id": 4, "method": "thread/fork", "params": {"threadId": "retained-thread"}}),
        &config,
    );
    assert_ne!(frame(&fork[0])["result"]["thread"]["id"], "retained-thread");
    assert_ne!(frame(&fork[0])["result"]["thread"]["id"], previous);
}

#[test]
fn delegate_sends_the_exact_missions_tool_call_and_waits_for_success() {
    let mut server = Server::new(17);
    let thread_id = thread(&mut server);
    let mut config = scenario(Mode::Delegate);
    config.workers = vec![
        crate::scenario::Worker {
            isolation: None,
            title: "Worker A".into(),
            instructions: "QA_AGENT_TACUT".into(),
        },
        crate::scenario::Worker {
            isolation: None,
            title: "Worker B".into(),
            instructions: "Return a result.".into(),
        },
    ];
    let output = server.handle(
        &json!({"id": 3, "method": "turn/start", "params": {"threadId": thread_id}}),
        &config,
    );
    let turn_id = "mission-fixture-turn-17-1";
    let request_id = "mission-fixture-request/mission-fixture-turn-17-1";
    assert_eq!(output.len(), 2, "no final message or terminal frame yet");
    assert_eq!(
        frame(&output[0]),
        &json!({"id": 3, "result": {"turn": {"id": turn_id}}})
    );
    assert_eq!(
        frame(&output[1]),
        &json!({
            "id": request_id, "method": "item/tool/call",
            "params": {
                "threadId": thread_id, "turnId": turn_id,
                "callId": "mission-fixture-call/mission-fixture-turn-17-1",
                "tool": "missions_start_agents",
                "arguments": {"agents": [
                    {"title": "Worker A", "instructions": "QA_AGENT_TACUT"},
                    {"title": "Worker B", "instructions": "Return a result."},
                ]},
            },
        })
    );
    let success =
        json!({"success": true, "contentItems": [{"type": "inputText", "text": "{\"ok\":true}"}]});
    assert!(server
        .handle(
            &json!({"id": "another-request", "result": success}),
            &config
        )
        .is_empty());
    let reply = json!({"id": request_id, "result": success});
    let finished = server.handle(&reply, &config);
    assert_eq!(finished.len(), 3);
    assert_eq!(
        frame(&finished[1])["params"]["item"]["text"],
        "MISSION_FIXTURE_DELEGATED"
    );
    assert_eq!(
        frame(&finished[2])["params"]["turn"],
        json!({"id": turn_id, "status": "completed"})
    );
    assert!(server.handle(&reply, &config).is_empty());
}

#[test]
fn delegate_refusal_finishes_failed_once_without_a_message_or_retry() {
    for refusal in [
        json!({"result": {"success": false}}),
        json!({"result": {"success": "true"}}),
        json!({"error": {"code": -32001, "message": "private dispatcher detail"}}),
    ] {
        let mut server = Server::new(18);
        let thread_id = thread(&mut server);
        let mut config = scenario(Mode::Delegate);
        config.workers = vec![crate::scenario::Worker {
            isolation: None,
            title: "Worker".into(),
            instructions: "Wait.".into(),
        }];
        let output = server.handle(
            &json!({"id": 3, "method": "turn/start", "params": {"threadId": thread_id}}),
            &config,
        );
        let mut refusal = refusal;
        refusal["id"] = frame(&output[1])["id"].clone();
        let finished = server.handle(&refusal, &config);
        assert_eq!(finished.len(), 1);
        assert_eq!(
            frame(&finished[0]),
            &json!({
                "method": "turn/completed", "params": {"threadId": thread_id, "turn": {
                    "id": "mission-fixture-turn-18-1", "status": "failed", "error": {"message": "MISSION_FIXTURE_DELEGATION_REFUSED"}
                }}
            })
        );
        assert!(server.handle(&refusal, &config).is_empty());
    }
}

#[test]
fn quota_fixture_reports_codex_exhaustion_and_completes_only_after_release() {
    let mut server = Server::new(10);
    let thread_id = thread(&mut server);
    let mut scenario = scenario(Mode::QuotaLimit);
    scenario.scenario_id = "T407".into();
    let read_quota = json!({"id": "quota", "method": "account/rateLimits/read"});
    let blocked = server.handle(&read_quota, &scenario);
    assert_eq!(
        frame(&blocked[0])["result"]["rateLimits"]["primary"]["usedPercent"],
        100
    );

    let output = turn(&mut server, &thread_id, Mode::QuotaLimit);
    let ack = frame(&output[0]);
    let turn_id = ack["result"]["turn"]["id"].as_str().unwrap();
    assert_eq!(frame(&output[1])["method"], "account/rateLimits/updated");
    assert_eq!(
        frame(&output[1])["params"]["rateLimits"]["primary"]["usedPercent"],
        100
    );
    assert_eq!(frame(&output[2])["method"], "error");
    assert_eq!(frame(&output[2])["params"]["turnId"], turn_id);
    assert_eq!(frame(&output[2])["params"]["willRetry"], false);
    assert_eq!(
        frame(&output[2])["params"]["error"]["codexErrorInfo"],
        "usageLimitExceeded"
    );
    assert_eq!(frame(&output[3])["method"], "turn/completed");
    assert_eq!(frame(&output[3])["params"]["turn"]["status"], "failed");
    assert_eq!(
        frame(&output[3])["params"]["turn"]["error"]["codexErrorInfo"],
        "usageLimitExceeded"
    );

    server.set_quota_released(true);
    let available = server.handle(&read_quota, &scenario);
    assert_eq!(
        frame(&available[0])["result"]["rateLimits"]["primary"]["usedPercent"],
        0
    );
    let resumed = turn(&mut server, &thread_id, Mode::QuotaLimit);
    assert_ne!(frame(&resumed[0])["result"]["turn"]["id"], turn_id);
    assert_eq!(
        frame(&resumed[2])["params"]["item"]["text"],
        "MISSION_FIXTURE_QUOTA_RESUMED"
    );
    assert_eq!(
        frame(resumed.last().unwrap())["params"]["turn"]["status"],
        "completed"
    );
}

// ---- Execuție 36 (COR-H) hooks ---------------------------------------------------------------

use crate::scenario::Rule;
use std::ffi::OsString;
use std::time::{Duration, Instant};

fn hook_scenario(rule: Rule) -> Scenario {
    Scenario { run_id: "qa-unit".into(), scenario_id: "T409".into(), mode: Mode::Normal, rules: vec![rule], workers: vec![] }
}

fn rule(mode: Mode) -> Rule {
    Rule { contains: "QA_HOOK".into(), mode, ..Rule::default() }
}

fn hook_turn(server: &mut Server, thread_id: &str, scenario: &Scenario) -> Vec<Output> {
    server.handle(
        &json!({"id": "start-9", "method": "turn/start", "params": {
            "threadId": thread_id, "input": [{"type": "text", "text": "Run QA_HOOK now."}]
        }}),
        scenario,
    )
}

/// The launch of a Full worker, in the exact form of
/// `codex_delete_guard::launch_args` (the runtime's test checks the producer).
fn full_launch() -> Vec<OsString> {
    let command = r#"$ErrorActionPreference='Stop'; $info.FileName='C:\Program Files\Codevalanche\codevalanche-agent-process.exe'; $info.Arguments='--codex-delete-guard "C:\QA\projects\one"'"#;
    let key = r"C:\<session-flags>\config.toml:pre_tool_use:0:0";
    let hash = format!("sha256:{}", "ab".repeat(32));
    ["--stdio", "-c", "features.hooks=true", "-c",
        &format!("hooks.PreToolUse=[{{matcher={},hooks=[{{type=\"command\",command={},timeout=5}}]}}]", json!("^Bash$"), json!(command)),
        "-c", &format!("hooks.state={{{}={{trusted_hash={}}}}}", json!(key), json!(hash))]
        .iter().map(OsString::from).collect()
}

#[test]
fn a_full_worker_launch_lists_its_session_hook_as_trusted() {
    let hook = hooks::session_hook(&full_launch()).unwrap().unwrap();
    let mut server = Server::new(10).with_launch(Some(hook), std::env::temp_dir());
    let default = scenario(Mode::Normal);
    server.handle(&json!({"id": 1, "method": "initialize"}), &default);
    let listed = server.handle(&json!({"id": 2, "method": "hooks/list", "params": {"cwds": ["C:\\QA\\projects\\one"]}}), &default);
    let entry = &frame(&listed[0])["result"]["data"][0]["hooks"][0];
    assert_eq!(entry["key"], r"C:\<session-flags>\config.toml:pre_tool_use:0:0");
    assert_eq!(entry["matcher"], "^Bash$");
    assert!(entry["command"].as_str().unwrap().contains("--codex-delete-guard"));
    assert_eq!(entry["currentHash"], format!("sha256:{}", "ab".repeat(32)));
    assert_eq!((entry["source"].as_str(), entry["eventName"].as_str(), entry["handlerType"].as_str()), (Some("sessionFlags"), Some("preToolUse"), Some("command")));
    assert_eq!((entry["enabled"].as_bool(), entry["trustStatus"].as_str()), (Some(true), Some("trusted")));
    // A bare launch lists none; anything but -c pairs and --stdio refuses to start.
    assert_eq!(hooks::session_hook(&[OsString::from("--stdio")]), Ok(None));
    assert!(hooks::session_hook(&[OsString::from("--dangerously-bypass-approvals-and-sandbox")]).is_err());
    assert!(hooks::session_hook(&["-c", "features.hooks=true"].map(OsString::from)).is_err());
}

#[test]
fn the_pdf_worker_writes_the_same_name_with_new_content_each_attempt_and_asks_for_verification() {
    let dir = tempfile::tempdir().unwrap();
    let scenario = hook_scenario(rule(Mode::WritePdfVerify));
    let mut answers = vec![];
    for attempt in 1..=2u64 {
        let mut server = Server::new(10 + attempt as u32).with_launch(None, dir.path().to_path_buf());
        let thread_id = thread(&mut server);
        let output = hook_turn(&mut server, &thread_id, &scenario);
        let change = frame(&output[1]);
        assert_eq!(change["params"]["item"]["type"], "fileChange");
        let path = change["params"]["item"]["changes"][0]["path"].as_str().unwrap().to_owned();
        assert_eq!(path, dir.path().join("raport.pdf").to_string_lossy());
        assert_eq!(change["params"]["item"]["changes"][0]["kind"]["type"], if attempt == 1 { "add" } else { "update" });
        let bytes = std::fs::read(&path).unwrap();
        assert!(bytes.starts_with(b"%PDF-1.4") && bytes.ends_with(b"%%EOF\n"));
        assert_eq!(hooks::pdf_attempt(&bytes), attempt);
        let text = frame(output.iter().rev().nth(1).unwrap())["params"]["item"]["text"].as_str().unwrap().to_owned();
        assert!(text.contains(&format!("Please verify raport.pdf, attempt {attempt}.")), "{text}");
        assert!(text.contains("```codevalanche-report") && text.contains(r#""changed_files":["raport.pdf"]"#));
        assert_eq!(frame(output.last().unwrap())["params"]["turn"]["status"], "completed");
        answers.push(bytes);
    }
    assert_ne!(answers[0], answers[1]);
}

#[test]
fn a_worker_writes_its_own_named_file_in_its_working_folder() {
    let dir = tempfile::tempdir().unwrap();
    let mut write = rule(Mode::WriteFile);
    write.text = Some("x.txt".into());
    let scenario = hook_scenario(write);
    let mut server = Server::new(10).with_launch(None, dir.path().to_path_buf());
    let thread_id = thread(&mut server);
    let output = hook_turn(&mut server, &thread_id, &scenario);
    assert_eq!(frame(&output[1])["params"]["item"]["changes"][0]["path"], dir.path().join("x.txt").to_string_lossy().as_ref());
    assert!(std::fs::read_to_string(dir.path().join("x.txt")).unwrap().contains("x.txt"));
}

#[test]
fn the_coordinator_verifies_and_corrects_through_its_missions_tools() {
    let mut verify = rule(Mode::VerifyRead);
    verify.agent = Some("Raport PDF".into());
    let mut correct = rule(Mode::CorrectReply);
    correct.text = Some("PDF gata".into());
    correct.correction = Some("PDF-ul are încă o pagină goală.".into());
    for (rule, tool, ok_text, refused_text) in [
        (verify, "missions_verify_agent", "MISSION_FIXTURE_VERIFIED", "MISSION_FIXTURE_VERIFY_REFUSED"),
        (correct, "missions_correct", "MISSION_FIXTURE_CORRECTED", "MISSION_FIXTURE_CORRECTION_REFUSED"),
    ] {
        let scenario = hook_scenario(rule);
        for (answer, expected) in [(json!({"ok": true}), ok_text), (json!({"ok": false, "error": "no"}), refused_text)] {
            let mut server = Server::new(10);
            let thread_id = thread(&mut server);
            let output = hook_turn(&mut server, &thread_id, &scenario);
            let call = frame(&output[1]);
            assert_eq!(call["method"], "item/tool/call");
            assert_eq!(call["params"]["tool"], tool);
            if tool == "missions_verify_agent" {
                assert_eq!(call["params"]["arguments"]["agent"], "Raport PDF");
                assert_eq!(call["params"]["arguments"]["outcome"], "passed");
                assert_eq!(call["params"]["arguments"]["check"], json!({"kind": "read"}));
                assert!(call["params"]["arguments"]["note"].is_string() && call["params"]["arguments"]["covers"].is_string());
            } else {
                assert_eq!(call["params"]["arguments"], json!({"wrong": "PDF gata", "correction": "PDF-ul are încă o pagină goală."}));
            }
            let done = server.handle(&json!({"id": call["id"], "result": {"success": true,
                "contentItems": [{"type": "inputText", "text": answer.to_string()}]}}), &scenario);
            assert_eq!(frame(done.iter().rev().nth(1).unwrap())["params"]["item"]["text"], expected);
        }
    }
    let mut reply = rule(Mode::Reply);
    reply.text = Some("PDF gata".into());
    let scenario = hook_scenario(reply);
    let mut server = Server::new(10);
    let thread_id = thread(&mut server);
    let output = hook_turn(&mut server, &thread_id, &scenario);
    assert_eq!(frame(output.iter().rev().nth(1).unwrap())["params"]["item"]["text"], "PDF gata");
}

#[test]
fn an_expiring_approval_is_settled_by_the_cli_itself_unless_answered_first() {
    let mut expiring = rule(Mode::ApprovalExpires);
    expiring.expire_after_ms = Some(50);
    let scenario = hook_scenario(expiring);
    let mut server = Server::new(10);
    let thread_id = thread(&mut server);
    let output = hook_turn(&mut server, &thread_id, &scenario);
    let request = frame(&output[1]).clone();
    assert_eq!(request["method"], "item/commandExecution/requestApproval");
    assert!(server.poll_timers(Instant::now()).is_empty());
    let expired = server.poll_timers(Instant::now() + Duration::from_millis(60));
    assert_eq!(frame(&expired[0]), &json!({"method": "serverRequest/resolved", "params": {"threadId": thread_id, "requestId": request["id"]}}));
    assert_eq!(frame(expired.iter().rev().nth(1).unwrap())["params"]["item"]["text"], "MISSION_FIXTURE_REQUEST_EXPIRED");
    assert!(server.poll_timers(Instant::now() + Duration::from_secs(60)).is_empty());
    // Answered before its time: an ordinary approval, and no expiry afterwards.
    let mut server = Server::new(11);
    let thread_id = thread(&mut server);
    let output = hook_turn(&mut server, &thread_id, &scenario);
    let done = server.handle(&json!({"id": frame(&output[1])["id"], "result": {"decision": "accept"}}), &scenario);
    assert_eq!(frame(done.iter().rev().nth(1).unwrap())["params"]["item"]["text"], "MISSION_FIXTURE_APPROVED");
    assert!(server.poll_timers(Instant::now() + Duration::from_secs(60)).is_empty());
}

#[test]
fn hook_rules_carry_exactly_the_values_their_mode_reads() {
    let with = |mode: Mode, f: &dyn Fn(&mut Rule)| { let mut r = rule(mode); f(&mut r); hooks::rule_is_complete(&r) };
    assert!(with(Mode::Reply, &|r| r.text = Some("PDF gata".into())));
    assert!(!with(Mode::Reply, &|_| {}));
    assert!(!with(Mode::CorrectReply, &|r| r.text = Some("PDF gata".into())));
    assert!(!with(Mode::VerifyRead, &|_| {}));
    assert!(with(Mode::WritePdfVerify, &|_| {}));
    assert!(!with(Mode::WriteFile, &|r| r.text = Some("../x.txt".into())));
    assert!(!with(Mode::WriteFile, &|r| r.text = Some("a\\b.txt".into())));
    assert!(with(Mode::ApprovalExpires, &|r| r.expire_after_ms = Some(5_000)));
    assert!(!with(Mode::ApprovalExpires, &|r| r.expire_after_ms = Some(0)));
    assert!(!with(Mode::Normal, &|r| r.agent = Some("x".into())));
}

#[test]
fn delegated_workers_keep_the_isolation_the_scenario_declares() {
    let mut scenario = scenario(Mode::Delegate);
    scenario.workers = vec![
        crate::scenario::Worker { title: "X".into(), instructions: "QA_T11_X".into(), isolation: Some("worktree".into()) },
        crate::scenario::Worker { title: "Y".into(), instructions: "QA_T11_Y".into(), isolation: None },
    ];
    let mut server = Server::new(12);
    let thread_id = thread(&mut server);
    let output = server.handle(&json!({"id": "start-3", "method": "turn/start", "params": {"threadId": thread_id, "input": []}}), &scenario);
    assert_eq!(frame(&output[1])["params"]["arguments"]["agents"], json!([
        {"title": "X", "instructions": "QA_T11_X", "isolation": "worktree"},
        {"title": "Y", "instructions": "QA_T11_Y"},
    ]));
}
