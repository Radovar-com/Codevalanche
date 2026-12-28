#[path = "support/actors.rs"]
mod support;
use codevalanche_agent_runtime::actors::{
    self,
    codex::{CodexOperation, CodexRun, CodexStartup, ThreadAction},
    ControlCommand,
};
use serde_json::{json, Value};
use std::{sync::Arc, time::Duration};
#[test]
fn real_session_private_result_and_native_startup_are_not_journaled() {
    let temp = support::temporary();
    let (runner, _, release) = support::runner();
    release.send(true).unwrap();
    let sink = Arc::new(support::Sink::default());
    let mut env = support::environment();
    let log = temp.path().join("input.jsonl");
    env.insert("FN3_FIXTURE_LOG".into(), log.to_str().unwrap().into());
    env.insert("FN3_FIXTURE_API_KEY".into(), "1".into());
    let actor = actors::codex::spawn(
        support::resources_with_environment(temp.path(), runner, sink.clone(), env),
        CodexRun {
            helper: support::helper(),
            args: vec!["codex".into()],
            initialize: json!({"clientInfo":{"name":"fixture","version":"1"}}),
            thread: ThreadAction::Resume(
                json!({"threadId":"fixture-thread","permissions":"custom-mode","cwd":temp.path()}),
            ),
            turn: json!({"input":[{"type":"text","text":"fixture"}]}),
            startup: CodexStartup {
                api_key: Some("fixture-private-api-key".into()),
                discover_permissions: true,
                read_personal_config: true,
                fork_fallback_tools: vec![],
                local_prompt_tokens: None,
                fresh_on_missing: None,
                follow_default_model: false,
                reactions: None,
            },
            operation: CodexOperation::Turn,
            known_secrets: vec!["fixture-private-api-key".into()],
            base_time_ms: 0,
            image_store: Box::new(|| {
                Box::new(|_| codevalanche_codex_adapter::ImageStoreResult::Unavailable)
            }),
            plugin: None,
        },
        4,
    );
    support::wait_until(|| {
        sink.0
            .lock()
            .unwrap()
            .iter()
            .any(|v| v["kind"] == "server_request")
    });
    assert!(
        matches!(actor.handle.native_identity(),Some(actors::NativeIdentity::Codex{thread_id,turn_id}) if thread_id=="fixture-thread"&&turn_id=="fixture-turn")
    );
    actor
        .handle
        .submit(ControlCommand::Respond {
            id: json!("opaque-request/α"),
            result: json!({"decision":"accept"}),
            error: None,
        })
        .unwrap()
        .recv_timeout(Duration::from_secs(3))
        .unwrap();
    let done = actor
        .completion
        .recv_timeout(Duration::from_secs(5))
        .unwrap();
    assert!(done.failure.is_none(), "{:?}", done);
    assert!(!actor.handle.is_alive());
    let frames: Vec<Value> = std::fs::read_to_string(log)
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    let methods = frames
        .iter()
        .filter_map(|v| v["method"].as_str())
        .collect::<Vec<_>>();
    assert_eq!(
        &methods[..7],
        &[
            "initialize",
            "initialized",
            "account/login/start",
            "account/read",
            "permissionProfile/list",
            "config/read",
            "thread/resume"
        ]
    );
    let turn = frames.iter().find(|v| v["method"] == "turn/start").unwrap();
    assert_eq!(turn["params"]["approvalPolicy"], "never");
    assert_eq!(turn["params"]["approvalsReviewer"], "user");
    let results = sink.1.lock().unwrap();
    assert_eq!(results.len(), 1);
    assert_eq!(
        results[0].answer,
        (0..100)
            .map(|i| format!("pending-{i} "))
            .collect::<String>()
    );
    assert!(matches!(
        results[0].outcome,
        actors::ActorOutcome::Completed
    ));
    assert!(!sink
        .0
        .lock()
        .unwrap()
        .iter()
        .any(|v| v.to_string().contains("fixture-private-api-key")));
}
fn plan(thread: ThreadAction, operation: CodexOperation) -> CodexRun {
    CodexRun {
        helper: support::helper(),
        args: vec!["codex".into()],
        initialize: json!({"clientInfo":{"name":"fixture","version":"1"}}),
        thread,
        turn: json!({"input":[{"type":"text","text":"fixture"}]}),
        startup: CodexStartup::default(),
        operation,
        known_secrets: vec![],
        base_time_ms: 0,
        image_store: Box::new(|| {
            Box::new(|_| codevalanche_codex_adapter::ImageStoreResult::Unavailable)
        }),
        plugin: None,
    }
}
#[test]
fn native_resume_and_fork_identity_mismatch_refuse_before_prompt() {
    for fork in [false, true] {
        let temp = support::temporary();
        let (runner, _, release) = support::runner();
        release.send(true).unwrap();
        let sink = Arc::new(support::Sink::default());
        let log = temp.path().join("input.jsonl");
        let mut env = support::environment();
        env.insert("FN3_FIXTURE_LOG".into(), log.to_str().unwrap().into());
        if fork {
            env.insert("FN3_FIXTURE_FORK_SAME".into(), "1".into());
        }
        let thread = if fork {
            ThreadAction::Fork(json!({"threadId":"source-thread","lastTurnId":"source-turn"}))
        } else {
            ThreadAction::Resume(json!({"threadId":"different-thread"}))
        };
        let actor = actors::codex::spawn(
            support::resources_with_environment(temp.path(), runner, sink, env),
            plan(thread, CodexOperation::Turn),
            4,
        );
        let done = actor
            .completion
            .recv_timeout(Duration::from_secs(5))
            .unwrap();
        assert_eq!(
            done.failure.as_deref(),
            Some(if fork {
                "codex_cli_thread_fork_identity_mismatch"
            } else {
                "codex_cli_thread_resume_identity_mismatch"
            })
        );
        assert!(!std::fs::read_to_string(log).unwrap().contains("turn/start"));
    }
}
#[test]
fn native_compact_requires_completed_item_not_only_rpc_ack() {
    for missing in [false, true] {
        let temp = support::temporary();
        let (runner, _, release) = support::runner();
        release.send(true).unwrap();
        let sink = Arc::new(support::Sink::default());
        let mut env = support::environment();
        if missing {
            env.insert("FN3_FIXTURE_COMPACT_MISSING".into(), "1".into());
        }
        let actor = actors::codex::spawn(
            support::resources_with_environment(temp.path(), runner, sink.clone(), env),
            plan(
                ThreadAction::Resume(json!({"threadId":"fixture-thread"})),
                CodexOperation::Compact,
            ),
            4,
        );
        let done = actor
            .completion
            .recv_timeout(Duration::from_secs(5))
            .unwrap();
        if missing {
            assert_eq!(
                done.failure.as_deref(),
                Some("codex_cli_compaction_completion_missing")
            );
        } else {
            assert!(done.failure.is_none(), "{:?}", done);
            assert!(
                matches!(actor.handle.native_identity(),Some(actors::NativeIdentity::Codex{turn_id,..}) if turn_id=="compact-turn")
            );
            assert!(matches!(
                sink.1.lock().unwrap()[0].outcome,
                actors::ActorOutcome::Completed
            ));
        }
    }
}
#[test]
fn refused_native_fork_uses_fresh_start_with_current_tools() {
    let temp = support::temporary();
    let (runner, _, release) = support::runner();
    release.send(true).unwrap();
    let sink = Arc::new(support::Sink::default());
    let log = temp.path().join("input.jsonl");
    let mut env = support::environment();
    env.insert("FN3_FIXTURE_LOG".into(), log.to_str().unwrap().into());
    env.insert("FN3_FIXTURE_FORK_REFUSE".into(), "1".into());
    env.insert("FN3_FIXTURE_AUTO_ANSWER".into(), "1".into());
    let mut config = plan(
        ThreadAction::Fork(
            json!({"threadId":"source-thread","lastTurnId":"source-turn","excludeTurns":true,"ephemeral":false}),
        ),
        CodexOperation::Turn,
    );
    config.startup.fork_fallback_tools = vec![json!({"name":"current-tool"})];
    let actor = actors::codex::spawn(
        support::resources_with_environment(temp.path(), runner, sink, env),
        config,
        4,
    );
    let done = actor
        .completion
        .recv_timeout(Duration::from_secs(5))
        .unwrap();
    assert!(done.failure.is_none(), "{:?}", done);
    let frames = std::fs::read_to_string(log)
        .unwrap()
        .lines()
        .map(|l| serde_json::from_str::<Value>(l).unwrap())
        .collect::<Vec<_>>();
    let start = frames
        .iter()
        .find(|f| f["method"] == "thread/start")
        .unwrap();
    assert!(start["params"].get("threadId").is_none());
    assert_eq!(start["params"]["dynamicTools"][0]["name"], "current-tool");
    assert_eq!(
        frames
            .iter()
            .filter(|f| f["method"] == "turn/start")
            .count(),
        1
    );
}

#[test]
fn native_compact_matching_error_settles_before_or_after_ack_and_cannot_be_overridden() {
    let oracle:Value=serde_json::from_str(include_str!("../../../../../tests/fixtures/fn3-agent-runtime/plans-producer-fix-1-node.json")).unwrap();
    let mut failures=vec![];
    for case in oracle["compact"].as_array().unwrap() {
        let mode=case["mode"].as_str().unwrap();
        let temp=support::temporary();let (runner,_,release)=support::runner();release.send(true).unwrap();
        let sink=Arc::new(support::Sink::default());let mut env=support::environment();
        env.insert("FN3_FIXTURE_COMPACT_ERROR".into(),mode.into());
        let mut config=plan(ThreadAction::Resume(json!({"threadId":"fixture-thread"})),CodexOperation::Compact);
        config.known_secrets=vec!["f1xtureOpaqueValue42".into()];
        let actor=actors::codex::spawn(support::resources_with_environment(temp.path(),runner,sink.clone(),env),config,4);
        let done=match actor.completion.recv_timeout(Duration::from_secs(3)) {
            Ok(done)=>done,
            Err(_)=>{actor.handle.retire();let _=actor.completion.recv_timeout(Duration::from_secs(5));failures.push(format!("{mode}: matching error never settled"));continue;}
        };
        assert!(done.closure_confirmed);
        if case["output"]["ok"]==true {assert!(done.failure.is_none(),"{mode}: {done:?}");}
        else if done.failure.as_deref()!=Some("fixture compact rejected [REDACTED]") {failures.push(format!("{mode}: {:?}",done.failure));}
        for event in sink.0.lock().unwrap().iter() {
            assert!(!event.to_string().contains("f1xtureOpaqueValue42"), "{mode}: public known-secret leak: {event}");
        }
    }
    assert!(failures.is_empty(),"{}",failures.join("; "));
}

/// A resumed thread the app-server no longer has (`no rollout found`) starts the
/// replacement the plan carries and sends the message once; without one the run
/// fails as `codex_cli_thread_not_found`, as Node's classification does.
static TRACE: std::sync::Mutex<Vec<String>> = std::sync::Mutex::new(vec![]);
#[test]
fn a_resumed_thread_the_server_lost_starts_the_fresh_thread_once_or_fails_not_found() {
    let oracle: Value = serde_json::from_str(include_str!(
        "../../../../../tests/fixtures/fn3-agent-runtime/codex-resume-missing-node.json"
    ))
    .unwrap();
    let wanted = oracle["provider"]["missing"]["first"]["methods"].clone();
    codevalanche_agent_runtime::runtime::run_trace::install(Arc::new(|line| TRACE.lock().unwrap().push(line.to_owned())));
    assert_eq!(oracle["direct"][1]["outcome"]["kind"], "thread_not_found");
    for fresh in [true, false] {
        let temp = support::temporary();
        let earlier_path = temp.path().join("earlier.txt");
        std::fs::write(&earlier_path, "earlier fixture material").unwrap();
        let earlier_path = earlier_path.to_str().unwrap().to_owned();
        let (runner, _, release) = support::runner();
        release.send(true).unwrap();
        let sink = Arc::new(support::Sink::default());
        let log = temp.path().join("input.jsonl");
        let mut env = support::environment();
        env.insert("FN3_FIXTURE_LOG".into(), log.to_str().unwrap().into());
        env.insert("FN3_FIXTURE_RESUME_MISSING".into(), "1".into());
        env.insert("FN3_FIXTURE_AUTO_ANSWER".into(), "1".into());
        let mut config = plan(
            ThreadAction::Resume(json!({"threadId":"gone-thread","cwd":temp.path(),"excludeTurns":true})),
            CodexOperation::Turn,
        );
        config.turn = json!({"input":[{"type":"text","text":"resumed"}]});
        if fresh {
            let material_path = earlier_path.clone();
            config.startup.fresh_on_missing = Some(actors::codex::FreshThread {
                run_id: "run_fresh_trace".into(),
                params: json!({"cwd":temp.path(),"ephemeral":false}),
                prompt: "fresh with the conversation".into(),
                attachments: vec![],
                // The earlier accepted file is copied only now that the thread is gone.
                materials: Some(Box::new(move |model| {
                    assert!(model.assert_current().is_ok());
                    vec![codevalanche_agent_runtime::runtime::native_plans::NativeAttachment {
                        kind: "document".into(),
                        file_name: "earlier.txt".into(),
                        absolute_path: material_path.clone().into(),
                        workspace_relative_path: "earlier.txt".into(),
                        mime_type: "text/plain".into(),
                        bytes: None,
                    }]
                })),
            });
        }
        let actor = actors::codex::spawn(
            support::resources_with_environment(temp.path(), runner, sink, env),
            config,
            4,
        );
        let done = actor.completion.recv_timeout(Duration::from_secs(5)).unwrap();
        let frames = std::fs::read_to_string(log)
            .unwrap()
            .lines()
            .map(|l| serde_json::from_str::<Value>(l).unwrap())
            .collect::<Vec<_>>();
        let methods = frames
            .iter()
            .filter(|f| ["thread/resume", "thread/start", "turn/start"].contains(&f["method"].as_str().unwrap_or("")))
            .map(|f| f["method"].clone())
            .collect::<Vec<_>>();
        if fresh {
            assert!(done.failure.is_none(), "{done:?}");
            assert_eq!(json!(methods), wanted);
            let start = frames.iter().find(|f| f["method"] == "thread/start").unwrap();
            assert!(start["params"].get("threadId").is_none());
            assert!(start["params"].get("excludeTurns").is_none());
            assert_eq!(start["params"]["ephemeral"], false);
            let turn = frames.iter().find(|f| f["method"] == "turn/start").unwrap();
            assert_eq!(turn["params"]["input"][0]["text"], "fresh with the conversation\n\nearlier.txt");
            assert_eq!(turn["params"]["input"][1]["type"], "mention");
            assert_eq!(turn["params"]["input"][1]["path"], earlier_path);
            // `thread.resume_missing_fresh_start`, as Node's trace line.
            let lines = TRACE.lock().unwrap().clone();
            let line = lines.iter().map(|l| serde_json::from_str::<Value>(l).unwrap()).find(|l| l["runId"] == "run_fresh_trace").expect("a trace line");
            assert_eq!(line["step"], oracle["trace"]["step"]);
            assert_eq!(line["protocolErrorCode"], oracle["trace"]["protocolErrorCode"]);
            assert_eq!(line.as_object().unwrap().keys().collect::<Vec<_>>(), oracle["trace"]["keys"].as_array().unwrap().iter().map(|k| k.as_str().unwrap()).collect::<Vec<_>>());
            assert_eq!(turn["params"]["threadId"], "fixture-thread");
        } else {
            assert_eq!(done.failure.as_deref(), Some("codex_cli_thread_not_found"));
            assert_eq!(json!(methods), json!(["thread/resume"]));
        }
    }
}

#[test]
fn a_reaction_server_does_not_change_which_cli_takes_the_next_turn() {
    let stored = || json!({"threadId":"t","config":{"fixture.setting":"same"}});
    let key = |params: Value| plan(ThreadAction::Resume(params), CodexOperation::Turn).reuse_key();
    let mut served = stored();
    actors::codex::late_reactions::add(&mut served, &json!({"command":"tools","args":[],"env":{"TOKEN":"one"}}));
    assert_ne!(served, stored());
    assert!(key(served) == key(stored()));
    let mut other = stored();
    other["config"]["mcp_servers.person.command"] = json!("theirs");
    assert!(key(other) != key(stored()), "the person's own servers still count");
}
