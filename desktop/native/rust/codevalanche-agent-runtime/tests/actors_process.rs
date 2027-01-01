#[path = "support/deepseek_engine.rs"]
mod deepseek_engine;
#[path = "support/review_cases.rs"]
mod review_cases;
#[path = "support/actors.rs"]
mod support;
use codevalanche_agent_runtime::actors::{self, ControlCommand, ControlReply};
use serde_json::{json, Value};
use std::{sync::Arc, time::Duration};
#[test]
fn claude_keeps_draining_while_native_human_request_is_pending() {
    use actors::{ActorEventSink, ActorResult};
    use codevalanche_agent_runtime::AgentResult;
    use std::sync::atomic::{AtomicUsize, Ordering};

    struct ObserveResult(Arc<support::Sink>, AtomicUsize);
    impl ActorEventSink for ObserveResult {
        fn commit(&self, event: Value) -> AgentResult<()> {
            self.0.commit(event)
        }
        fn result(&self, result: ActorResult) -> AgentResult<()> {
            self.0.result(result)
        }
        fn commit_batch(&self, events: Vec<Value>, durable: &mut dyn FnMut(usize)) -> AgentResult<()> {
            if events.windows(2).any(|p| {
                p[0]["content"]["type"] == "result"
                    && p[1]["content"]["format"] == "codevalanche.claude_cli.run_telemetry.v1"
            }) {
                self.1.fetch_add(1, Ordering::Relaxed);
            }
            self.0.commit_batch(events, durable)
        }
    }

    let temp = support::temporary();
    let (runner, _, release) = support::runner();
    release.send(true).unwrap();
    let sink = Arc::new(support::Sink::default());
    let observed = Arc::new(ObserveResult(sink.clone(), AtomicUsize::new(0)));
    let mut resources = support::resources(temp.path(), runner, sink.clone());
    resources.sink = observed.clone();
    let actor = actors::claude::spawn(
        resources,
        actors::claude::ClaudeRun {
            helper: support::helper(),
            launch_options: json!({"model":"fixture-model","streamInput":true,"extraArgs":["claude"]}),
            collector_options: json!({}),
            initial_input: json!({"type":"user","message":{"role":"user","content":"fixture"}}),
            accepts_effort: true,
            mcp: None,
            parked: None,
            plugin: None,
        },
        4,
    );
    support::wait_until(|| {
        sink.0
            .lock()
            .unwrap()
            .iter()
            .any(|e| e["kind"] == "native_request")
    });
    // The fixture emitted 100 chunks after asking permission. A blocked callback
    // would never project the later output while its waiter remains unanswered.
    support::wait_until(|| {
        sink.0
            .lock()
            .unwrap()
            .iter()
            .any(|e| e.to_string().contains("pending-99"))
    });
    let reply = actor
        .handle
        .submit(ControlCommand::Respond {
            id: json!("permission-fixture"),
            result: json!({"behavior":"allow","updatedInput":{"command":"fixture"}}),
            error: None,
        })
        .unwrap();
    assert_eq!(
        reply.recv_timeout(Duration::from_secs(3)).unwrap(),
        ControlReply::Accepted
    );
    let completed = actor
        .completion
        .recv_timeout(Duration::from_secs(5))
        .unwrap();
    assert!(completed.closure_confirmed, "{:?}", completed);
    assert!(completed.failure.is_none(), "{:?}", completed);
    let private = sink.1.lock().unwrap();
    assert_eq!(private.len(), 1);
    assert!(
        matches!(&private[0].identity,Some(actors::NativeIdentity::Claude{session_id}) if session_id=="11111111-1111-4111-8111-111111111111")
    );
    assert!(matches!(
        private[0].outcome,
        actors::ActorOutcome::Completed
    ));
    assert!(!private[0].answer.is_empty());
    assert!(!actor.handle.is_alive());
    assert_eq!(observed.1.load(Ordering::Relaxed), 1, "one complete Claude result batch");
}
#[test]
fn codex_real_session_journals_request_before_response_and_projects_tail() {
    let temp = support::temporary();
    let (runner, _, release) = support::runner();
    release.send(true).unwrap();
    let sink = Arc::new(support::Sink::default());
    let resources = support::resources(temp.path(), runner, sink.clone());
    let actor = actors::codex::spawn(
        resources,
        actors::codex::CodexRun {
            startup: Default::default(),
            operation: actors::codex::CodexOperation::Turn,
            helper: support::helper(),
            args: vec!["codex".into()],
            initialize: json!({"clientInfo":{"name":"fixture","version":"1"}}),
            thread: actors::codex::ThreadAction::Start(json!({"model":"fixture-model"})),
            turn: json!({"input":[{"type":"text","text":"fixture","text_elements":[]}]}),
            known_secrets: vec![],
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
            .any(|e| e["kind"] == "server_request")
    });
    let reply = actor
        .handle
        .submit(ControlCommand::Respond {
            id: json!("opaque-request/α"),
            result: json!({"decision":"accept"}),
            error: None,
        })
        .unwrap();
    assert_eq!(
        reply.recv_timeout(Duration::from_secs(3)).unwrap(),
        ControlReply::Accepted
    );
    let completed = actor
        .completion
        .recv_timeout(Duration::from_secs(5))
        .unwrap();
    assert!(completed.closure_confirmed, "{:?}", completed);
    assert!(completed.failure.is_none(), "{:?}", completed);
    let events = sink.0.lock().unwrap();
    let requested = events
        .iter()
        .position(|e| e["kind"] == "server_request")
        .unwrap();
    let decision = events.iter().position(|e| e["kind"] == "decision").unwrap();
    assert!(requested < decision);
    assert!(events
        .iter()
        .any(|e| e.to_string().contains("fixture answer")));
}
/// Node F1 (`readClaudeCliPermissionSuggestions` with `projectSettingsTrusted`):
/// a Claude process that does not read the folder's own settings asks for
/// "Allow always" rules in that folder; the run owner receives them for the
/// session. A process launched with the folder's settings keeps them.
#[test]
fn claude_untrusted_folder_rules_reach_the_run_owner_as_session_rules() {
    for (trusted, expected) in [(false, "session"), (true, "localSettings")] {
        let temp = support::temporary();
        let (runner, _, release) = support::runner();
        release.send(true).unwrap();
        let sink = Arc::new(support::Sink::default());
        let mut environment = support::environment();
        environment.insert("FN3_FIXTURE_SUGGESTIONS".into(), "1".into());
        let resources =
            support::resources_with_environment(temp.path(), runner, sink.clone(), environment);
        let actor = actors::claude::spawn(
            resources,
            actors::claude::ClaudeRun {
                helper: support::helper(),
                launch_options: json!({"model":"fixture-model","streamInput":true,"extraArgs":["claude"],"repositorySettingsTrusted":trusted}),
                collector_options: json!({}),
                initial_input: json!({"type":"user","message":{"role":"user","content":"fixture"}}),
                accepts_effort: true,
                mcp: None,
                parked: None,
                plugin: None,
            },
            4,
        );
        support::wait_until(|| sink.0.lock().unwrap().iter().any(|e| e["kind"] == "native_request"));
        let request = sink.0.lock().unwrap().iter().find(|e| e["kind"] == "native_request").unwrap().clone();
        let suggestions = &request["params"]["permission_suggestions"];
        assert_eq!(suggestions[0]["destination"], expected, "trusted={trusted}");
        assert_eq!(suggestions[1]["destination"], "userSettings", "trusted={trusted}");
        let reply = actor
            .handle
            .submit(ControlCommand::Respond {
                id: json!("permission-fixture"),
                result: json!({"behavior":"deny","message":"fixture"}),
                error: None,
            })
            .unwrap();
        assert_eq!(reply.recv_timeout(Duration::from_secs(3)).unwrap(), ControlReply::Accepted);
        actor.completion.recv_timeout(Duration::from_secs(10)).unwrap();
    }
}
/// Node `codexCliRunNotificationOwner` / `codexCliServerRequestRouter` (N1-01):
/// when the app-server settles a request itself (`serverRequest/resolved`), its
/// card is withdrawn and nothing is answered for it any more.
#[test]
fn codex_request_the_app_server_resolved_itself_is_withdrawn_not_answered() {
    let temp = support::temporary();
    let (runner, _, release) = support::runner();
    release.send(true).unwrap();
    let sink = Arc::new(support::Sink::default());
    let mut environment = support::environment();
    environment.insert("FN3_FIXTURE_SERVER_RESOLVED".into(), "1".into());
    let resources =
        support::resources_with_environment(temp.path(), runner, sink.clone(), environment);
    let actor = actors::codex::spawn(
        resources,
        actors::codex::CodexRun {
            startup: Default::default(),
            operation: actors::codex::CodexOperation::Turn,
            helper: support::helper(),
            args: vec!["codex".into()],
            initialize: json!({"clientInfo":{"name":"fixture","version":"1"}}),
            thread: actors::codex::ThreadAction::Start(json!({"model":"fixture-model"})),
            turn: json!({"input":[{"type":"text","text":"fixture","text_elements":[]}]}),
            known_secrets: vec![],
            base_time_ms: 0,
            image_store: Box::new(|| {
                Box::new(|_| codevalanche_codex_adapter::ImageStoreResult::Unavailable)
            }),
            plugin: None,
        },
        4,
    );
    let completed = actor
        .completion
        .recv_timeout(Duration::from_secs(10))
        .unwrap();
    assert!(completed.failure.is_none(), "{:?}", completed);
    let events = sink.0.lock().unwrap();
    let requested = events
        .iter()
        .position(|e| e["kind"] == "server_request")
        .expect("the request reached the run owner");
    let withdrawn = events
        .iter()
        .position(|e| e["kind"] == "native_request_withdrawn")
        .expect("the resolved request is withdrawn");
    assert!(requested < withdrawn);
    assert_eq!(events[withdrawn]["id"], json!("opaque-request/α"));
    assert!(!events.iter().any(|e| e["kind"] == "decision"));
}
#[test]
fn acp_actor_runs_native_correlated_initialize_session_and_prompt() {
    let temp = support::temporary();
    let (runner, _, release) = support::runner();
    release.send(true).unwrap();
    let sink = Arc::new(support::Sink::default());
    let resources = support::resources(temp.path(), runner, sink.clone());
    let actor = actors::acp::spawn(
        resources,
        actors::acp::AcpRun {
            helper: support::helper(),
            args: vec!["acp".into()],
            initialize: json!({"protocolVersion":1,"clientCapabilities":{}}),
            session: json!({"cwd":temp.path(),"mcpServers":[]}),
            prompt: json!({"prompt":[{"type":"text","text":"fixture"}]}),
        },
        4,
    );
    let completed = actor
        .completion
        .recv_timeout(Duration::from_secs(5))
        .unwrap();
    assert!(completed.closure_confirmed, "{:?}", completed);
    assert!(completed.failure.is_none(), "{:?}", completed);
    let private = sink.1.lock().unwrap();
    assert_eq!(private.len(), 1);
    assert!(
        matches!(&private[0].identity,Some(actors::NativeIdentity::Acp{session_id}) if session_id=="11111111-1111-4111-8111-111111111111")
    );
    assert_eq!(private[0].answer, "fixture answer");
    assert!(matches!(
        private[0].outcome,
        actors::ActorOutcome::Completed
    ));
    assert!(sink
        .0
        .lock()
        .unwrap()
        .iter()
        .any(|e| e["method"] == "session/prompt"));
}
#[test]
fn deepseek_runs_in_process_with_no_node() {
    use codevalanche_deepseek_launcher::{LaunchInput, LaunchPlan};
    let temp = support::temporary();
    let (runner, _, release) = support::runner();
    release.send(true).unwrap();
    let sink = Arc::new(support::Sink::default());
    let resources = support::resources(temp.path(), runner, sink.clone());
    let plan = LaunchPlan::build(LaunchInput {
        process_helper: support::helper(),
        workspace_root: temp.path().into(),
        sessions_root: temp.path().into(),
        selected_model_id: "creator-local:fixture-model".into(),
        engine_base_url: deepseek_engine::serve(vec![deepseek_engine::answer("fixture deepseek answer")]),
        engine_token: "fixture-token".into(),
        permission_mode: None,
        parent_env: serde_json::to_value(support::environment()).unwrap(),
        credential_custody: json!({}),
        additional_directories: vec![],
    })
    .unwrap();
    let actor = actors::deepseek::spawn(
        resources,
        actors::deepseek::DeepseekRun {
            plan,
            run_id: "fixture-run".into(),
            requests: vec![
                (
                    "initialize".into(),
                    json!({"protocolVersion":1,"clientCapabilities":{}}),
                ),
                (
                    "session/new".into(),
                    json!({"cwd":temp.path(),"mcpServers":[]}),
                ),
                (
                    "session/prompt".into(),
                    json!({"prompt":[{"type":"text","text":"fixture"}]}),
                ),
            ],
            mcp: None,
        },
        4,
    );
    let completed = actor
        .completion
        .recv_timeout(Duration::from_secs(5))
        .unwrap();
    assert!(completed.closure_confirmed, "{:?}", completed);
    assert!(
        completed.failure.is_none(),
        "{:?} {:?}",
        completed,
        sink.0.lock().unwrap()
    );
    // The end of a word may come on its own: it can be the start of a key.
    let shown: String = sink.0.lock().unwrap().iter().filter_map(|e| e["value"]["text"].as_str()).collect();
    assert_eq!(shown, "fixture deepseek answer");
    let private = sink.1.lock().unwrap();
    assert_eq!(private.len(), 1);
    assert!(
        matches!(&private[0].identity,Some(actors::NativeIdentity::Deepseek{session_id}) if session_id.len()==36)
    );
    assert_eq!(private[0].answer, "fixture deepseek answer");
    assert!(matches!(
        private[0].outcome,
        actors::ActorOutcome::Completed
    ));
}
#[test]
fn claude_background_owner_survives_answered_stop_until_explicit_retirement() {
    let temp = support::temporary();
    let (runner, _, release) = support::runner();
    release.send(true).unwrap();
    let sink = Arc::new(support::Sink::default());
    let resources = support::resources(temp.path(), runner, sink.clone());
    let actor = actors::claude::spawn(
        resources,
        actors::claude::ClaudeRun {
            helper: support::helper(),
            launch_options: json!({"model":"fixture-model","streamInput":true,"extraArgs":["claude-bg"]}),
            collector_options: json!({}),
            initial_input: json!({"type":"user","message":{"role":"user","content":"fixture"}}),
            accepts_effort: true,
            mcp: None,
            parked: None,
            plugin: None,
        },
        4,
    );
    support::wait_until(|| {
        sink.0
            .lock()
            .unwrap()
            .iter()
            .any(|e| e["kind"] == "native_request")
    });
    actor
        .handle
        .submit(ControlCommand::Respond {
            id: json!("permission-fixture"),
            result: json!({"behavior":"allow","updatedInput":{}}),
            error: None,
        })
        .unwrap()
        .recv_timeout(Duration::from_secs(3))
        .unwrap();
    support::wait_until(|| actor.handle.is_retained());
    assert!(actor.handle.stop().answered_before_abort);
    assert!(actor
        .completion
        .recv_timeout(Duration::from_millis(150))
        .is_err());
    actor.handle.retire();
    let completed = actor
        .completion
        .recv_timeout(Duration::from_secs(5))
        .unwrap();
    assert!(completed.closure_confirmed, "{:?}", completed);
}
#[test]
fn claude_live_effort_and_permission_require_exact_choice_and_native_ack() {
    let temp = support::temporary();
    let (runner, _, release) = support::runner();
    release.send(true).unwrap();
    let sink = Arc::new(support::Sink::default());
    let mut environment = support::environment();
    environment.insert("FN3_FIXTURE_CLAUDE_DELETE_HOOK".into(), "live".into());
    let resources = support::resources_with_environment(temp.path(), runner, sink.clone(), environment);
    let choice = resources.model.facts().choice.clone();
    let actor = actors::claude::spawn(
        resources,
        actors::claude::ClaudeRun {
            helper: support::helper(),
            launch_options: json!({"model":"fixture-model","streamInput":true,"extraArgs":["claude"]}),
            collector_options: json!({}),
            initial_input: json!({"type":"user"}),
            accepts_effort: true,
            mcp: None,
            parked: None,
            plugin: None,
        },
        4,
    );
    support::wait_until(|| {
        sink.0
            .lock()
            .unwrap()
            .iter()
            .any(|e| e["kind"] == "native_request")
    });
    let mut other = choice.clone();
    other.connection_id = "other-account".into();
    assert_eq!(
        actor
            .handle
            .submit(ControlCommand::Effort {
                picked_choice: other,
                effort: Some("future-effort".into())
            })
            .unwrap()
            .recv_timeout(Duration::from_secs(2))
            .unwrap(),
        ControlReply::NextTurn
    );
    assert_eq!(
        actor
            .handle
            .submit(ControlCommand::Effort {
                picked_choice: choice.clone(),
                effort: Some("future-effort".into())
            })
            .unwrap()
            .recv_timeout(Duration::from_secs(2))
            .unwrap(),
        ControlReply::Accepted
    );
    assert_eq!(
        actor
            .handle
            .submit(ControlCommand::Permission {
                picked_choice: choice.clone(),
                mode: "acceptEdits".into()
            })
            .unwrap()
            .recv_timeout(Duration::from_secs(2))
            .unwrap(),
        ControlReply::Accepted
    );
    assert_eq!(
        actor.handle.submit(ControlCommand::Permission {
            picked_choice: choice,
            mode: "bypassPermissions".into(),
        }).unwrap().recv_timeout(Duration::from_secs(2)).unwrap(),
        ControlReply::Accepted,
    );
    support::wait_until(|| sink.1.lock().unwrap().iter().any(|result| result.answer.contains("shell hooks checked")));
    assert!(!sink.0.lock().unwrap().iter().any(|e| e
        .to_string()
        .contains("codevalanche_apply_flag_settings_fn3_")));
    assert!(
        actor
            .completion
            .recv_timeout(Duration::from_secs(5))
            .unwrap()
            .closure_confirmed
    );
}

#[test]
fn claude_full_requires_ack_before_first_prompt_or_live_upgrade() {
    use actors::{ActorEventSink, ActorResult};
    use codevalanche_agent_runtime::AgentResult;

    struct PromptTrackingSink(Arc<support::Sink>);
    impl ActorEventSink for PromptTrackingSink {
        fn commit(&self, event: Value) -> AgentResult<()> {
            self.0.commit(event)
        }
        fn result(&self, result: ActorResult) -> AgentResult<()> {
            self.0.result(result)
        }
        fn process_started(&self) {
            self.0.0.lock().unwrap().push(json!({"kind":"fixture_process_started"}));
        }
        fn turn_input_written(&self) {
            self.0.0.lock().unwrap().push(json!({"kind":"fixture_prompt_written"}));
        }
    }

    for probe in ["startup", "refuse", "live-refuse", "retire", "closed"] {
        let temp = support::temporary();
        let (runner, _, release) = support::runner();
        release.send(true).unwrap();
        let sink = Arc::new(support::Sink::default());
        let mut environment = support::environment();
        environment.insert("FN3_FIXTURE_CLAUDE_DELETE_HOOK".into(), probe.into());
        let mut resources = support::resources_with_environment(temp.path(), runner, sink.clone(), environment);
        resources.sink = Arc::new(PromptTrackingSink(sink.clone()));
        let choice = resources.model.facts().choice.clone();
        let mode = if probe == "live-refuse" { "default" } else { "bypassPermissions" };
        let actor = actors::claude::spawn(resources, actors::claude::ClaudeRun {
            helper: support::helper(),
            launch_options: json!({"model":"fixture-model","streamInput":true,"permissionMode":mode,"extraArgs":["claude"]}),
            collector_options: json!({}),
            initial_input: json!({"type":"user"}),
            accepts_effort: true,
            mcp: None,
            parked: None,
            plugin: None,
        }, 4);
        if probe == "retire" {
            support::wait_until(|| sink.0.lock().unwrap().iter().any(|event| event["kind"] == "fixture_process_started"));
            actor.handle.retire();
        }
        if probe == "live-refuse" {
            support::wait_until(|| sink.0.lock().unwrap().iter().any(|event| event["kind"] == "native_request"));
            let mode = actor.handle.submit(ControlCommand::Permission { picked_choice: choice, mode: "bypassPermissions".into() }).unwrap();
            assert_eq!(mode.recv_timeout(Duration::from_secs(3)).unwrap(), ControlReply::NextTurn);
            let response = actor.handle.submit(ControlCommand::Respond {
                id: json!("permission-fixture"),
                result: json!({"behavior":"allow","updatedInput":{"command":"fixture"}}),
                error: None,
            }).unwrap();
            assert_eq!(response.recv_timeout(Duration::from_secs(3)).unwrap(), ControlReply::Accepted);
        }
        let done = actor.completion.recv_timeout(Duration::from_secs(8)).unwrap();
        assert!(done.closure_confirmed, "{done:?}");
        let results = sink.1.lock().unwrap();
        if probe == "startup" {
            assert!(done.failure.is_none(), "{done:?}");
            assert_eq!(results[0].answer, "shell hooks checked");
        } else if probe == "live-refuse" {
            assert!(done.failure.is_none(), "{done:?}");
            assert!(results[0].answer.contains("fixture answer"));
        } else {
            let failure = match probe {
                "refuse" => Some("native_control_refused"),
                "closed" => Some("claude_stdin_closed"),
                _ => None,
            };
            assert_eq!(done.failure.as_deref(), failure);
            assert!(results.iter().all(|result| result.answer.is_empty()));
        }
        let events = sink.0.lock().unwrap();
        assert_eq!(events.iter().any(|event| event["kind"] == "fixture_prompt_written"), matches!(probe, "startup" | "live-refuse"));
        assert!(events.iter().all(|event| event["kind"] != "native_hook"));
    }
}
/// On the local engine a helper agent stays in the turn, a deletion asked
/// through it is still refused in Full, and Stop ends the turn with it.
#[test]
fn claude_on_the_local_engine_keeps_helpers_in_the_turn_and_the_delete_guard() {
    for (probe, mode) in [("local-full", "bypassPermissions"), ("local-ask", "default"), ("local-refused", "default"), ("local-stop", "default")] {
        let temp = support::temporary();
        let (runner, _, release) = support::runner();
        release.send(true).unwrap();
        let sink = Arc::new(support::Sink::default());
        let mut environment = support::environment();
        environment.insert("FN3_FIXTURE_LOCAL_HELPERS".into(), probe.into());
        let mut resources = support::resources_with_environment(temp.path(), runner, sink.clone(), environment);
        resources.model = Arc::new(support::LocalModel(resources.model.clone()));
        let actor = actors::claude::spawn(resources, actors::claude::ClaudeRun {
            helper: support::helper(),
            launch_options: json!({"model":"fixture-model","streamInput":true,"permissionMode":mode,"extraArgs":["claude"]}),
            collector_options: json!({}),
            initial_input: json!({"type":"user"}),
            accepts_effort: true,
            mcp: None,
            parked: None,
            plugin: None,
        }, 4);
        if probe == "local-stop" {
            support::wait_until(|| sink.0.lock().unwrap().iter().any(|event| event.to_string().contains("helper at work")));
            actor.handle.stop();
        }
        let done = actor.completion.recv_timeout(Duration::from_secs(10)).unwrap();
        assert!(done.closure_confirmed, "{probe}: {done:?}");
        if probe != "local-stop" {
            assert!(done.failure.is_none(), "{probe}: {done:?}");
            assert_eq!(sink.1.lock().unwrap()[0].answer, "helper checked", "{probe}");
        }
    }
}

#[test]
fn codex_late_native_steer_ack_is_indeterminate_then_available_for_reconciliation() {
    let temp = support::temporary();
    let (runner, _, release) = support::runner();
    release.send(true).unwrap();
    let sink = Arc::new(support::Sink::default());
    let mut env = support::environment();
    env.insert("FN3_FIXTURE_STEER_DELAY_MS".into(), "5200".into());
    let resources = support::resources_with_environment(temp.path(), runner, sink.clone(), env);
    let actor = actors::codex::spawn(
        resources,
        actors::codex::CodexRun {
            startup: Default::default(),
            operation: actors::codex::CodexOperation::Turn,
            helper: support::helper(),
            args: vec!["codex".into()],
            initialize: json!({"clientInfo":{"name":"fixture","version":"1"}}),
            thread: actors::codex::ThreadAction::Resume(
                json!({"threadId":"fixture-thread","model":"fixture-model"}),
            ),
            turn: json!({"input":[]}),
            known_secrets: vec![],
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
            .any(|e| e["kind"] == "server_request")
    });
    let reply = actor
        .handle
        .submit(ControlCommand::Steer {
            text: "fixture follow-up".into(),
            expected_turn_id: "fixture-turn".into(),
            client_message_id: Some("intent-fixture".into()),
            attachments: vec![],
        })
        .unwrap();
    assert_eq!(
        reply.recv_timeout(Duration::from_secs(6)).unwrap(),
        ControlReply::Indeterminate
    );
    support::wait_until(|| {
        sink.0
            .lock()
            .unwrap()
            .iter()
            .any(|e| e["kind"] == "steer_ack" && e["accepted"] == true)
    });
    actor.handle.retire();
    assert!(
        actor
            .completion
            .recv_timeout(Duration::from_secs(5))
            .unwrap()
            .closure_confirmed
    );
}
#[test]
fn claude_retained_handoff_keeps_old_model_lease_until_actual_closure() {
    struct Transfer(Arc<std::sync::atomic::AtomicUsize>);
    impl actors::parked::RetainedHandoffAuthority for Transfer {
        fn transfer(
            &self,
        ) -> codevalanche_agent_runtime::AgentResult<Box<dyn codevalanche_agent_process::SetupGuard>>
        {
            self.0.fetch_add(1, std::sync::atomic::Ordering::AcqRel);
            Ok(Box::new(()))
        }
    }
    let temp = support::temporary();
    let (runner, _, release) = support::runner();
    release.send(true).unwrap();
    let first = Arc::new(support::Sink::default());
    let resources = support::resources(temp.path(), runner.clone(), first.clone());
    let old = Arc::downgrade(&resources.model);
    let actor = actors::claude::spawn(
        resources,
        actors::claude::ClaudeRun {
            helper: support::helper(),
            launch_options: json!({"model":"fixture-model","streamInput":true,"extraArgs":["claude-bg"]}),
            collector_options: json!({}),
            initial_input: json!({"type":"user"}),
            accepts_effort: true,
            mcp: None,
            parked: None,
            plugin: None,
        },
        4,
    );
    support::wait_until(|| {
        first
            .0
            .lock()
            .unwrap()
            .iter()
            .any(|e| e["kind"] == "native_request")
    });
    actor
        .handle
        .submit(ControlCommand::Respond {
            id: json!("permission-fixture"),
            result: json!({"behavior":"allow","updatedInput":{}}),
            error: None,
        })
        .unwrap()
        .recv_timeout(Duration::from_secs(3))
        .unwrap();
    support::wait_until(|| actor.handle.is_retained());
    let second = Arc::new(support::Sink::default());
    let transferred = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let next = support::resources(temp.path(), runner, second.clone());
    let handoff = actors::claude::ClaudeHandoff {
        resources: next,
        authority: Box::new(Transfer(transferred.clone())),
        initial_input: json!({"type":"user"}),
        collector_options: json!({}),
        accepts_effort: true,
        mcp: None,
        parked: None,
    };
    assert_eq!(
        actor
            .handle
            .submit(ControlCommand::ClaudeHandoff(Box::new(handoff)))
            .unwrap()
            .recv_timeout(Duration::from_secs(3))
            .unwrap(),
        ControlReply::Accepted
    );
    assert_eq!(transferred.load(std::sync::atomic::Ordering::Acquire), 1);
    support::wait_until(|| {
        second
            .0
            .lock()
            .unwrap()
            .iter()
            .any(|e| e["kind"] == "native_request")
    });
    assert!(old.upgrade().is_some());
    actor.handle.retire();
    assert!(
        actor
            .completion
            .recv_timeout(Duration::from_secs(5))
            .unwrap()
            .closure_confirmed
    );
    support::wait_until(|| old.upgrade().is_none());
}
#[test]
fn claude_stop_during_approval_preserves_known_background_work_without_answer_fact() {
    let temp = support::temporary();
    let (runner, _, release) = support::runner();
    release.send(true).unwrap();
    let sink = Arc::new(support::Sink::default());
    let resources = support::resources(temp.path(), runner, sink.clone());
    let actor = actors::claude::spawn(
        resources,
        actors::claude::ClaudeRun {
            helper: support::helper(),
            launch_options: json!({"model":"fixture-model","streamInput":true,"extraArgs":["claude-bg"]}),
            collector_options: json!({}),
            initial_input: json!({"type":"user"}),
            accepts_effort: true,
            mcp: None,
            parked: None,
            plugin: None,
        },
        4,
    );
    support::wait_until(|| {
        sink.0
            .lock()
            .unwrap()
            .iter()
            .any(|e| e["kind"] == "native_request")
    });
    assert!(!actor.handle.stop().answered_before_abort);
    support::wait_until(|| actor.handle.is_retained());
    assert!(actor
        .completion
        .recv_timeout(Duration::from_millis(100))
        .is_err());
    assert!(sink
        .0
        .lock()
        .unwrap()
        .iter()
        .any(|e| e["kind"] == "native_request_withdrawn"));
    actor.handle.retire();
    assert!(
        actor
            .completion
            .recv_timeout(Duration::from_secs(5))
            .unwrap()
            .closure_confirmed
    );
}
#[test]
fn failed_decision_journal_never_installs_a_waiter_or_delivers_allow() {
    struct Refusing;
    impl actors::ActorEventSink for Refusing {
        fn result(&self, _: actors::ActorResult) -> codevalanche_agent_runtime::AgentResult<()> {
            Err(codevalanche_agent_runtime::AgentError::new(
                507,
                "fixture_disk_refused",
                "fixture disk refused",
            ))
        }
        fn commit(&self, event: serde_json::Value) -> codevalanche_agent_runtime::AgentResult<()> {
            if event["kind"] == "native_request" {
                Err(codevalanche_agent_runtime::AgentError::new(
                    507,
                    "fixture_disk_refused",
                    "fixture disk refused",
                ))
            } else {
                Ok(())
            }
        }
    }
    let temp = support::temporary();
    let (runner, _, release) = support::runner();
    release.send(true).unwrap();
    let log = temp.path().join("stdin.jsonl");
    let mut env = support::environment();
    env.insert("FN3_FIXTURE_LOG".into(), log.to_str().unwrap().into());
    let mut resources = support::resources_with_environment(
        temp.path(),
        runner,
        Arc::new(support::Sink::default()),
        env,
    );
    resources.sink = Arc::new(Refusing);
    let actor = actors::claude::spawn(
        resources,
        actors::claude::ClaudeRun {
            helper: support::helper(),
            launch_options: json!({"model":"fixture-model","streamInput":true,"extraArgs":["claude"]}),
            collector_options: json!({}),
            initial_input: json!({"type":"user"}),
            accepts_effort: true,
            mcp: None,
            parked: None,
            plugin: None,
        },
        4,
    );
    let completed = actor
        .completion
        .recv_timeout(Duration::from_secs(5))
        .unwrap();
    assert!(completed.closure_confirmed);
    assert_eq!(completed.failure.as_deref(), Some("fixture_disk_refused"));
    assert!(!std::fs::read_to_string(log)
        .unwrap()
        .contains("\"behavior\":\"allow\""));
    assert!(actor
        .handle
        .submit(ControlCommand::Respond {
            id: json!("permission-fixture"),
            result: json!({"behavior":"allow"}),
            error: None
        })
        .is_err());
}

/// Audit B, D1/D4 (`codexCliExternalAgentProvider.ts`): a server the Plugins
/// page passed that fails to start is said once on the run's timeline; one
/// that starts, or one the run did not pass, says nothing.
#[test]
fn codex_says_once_which_passed_plugin_did_not_start() {
    let temp = support::temporary();
    let (runner, _, release) = support::runner();
    release.send(true).unwrap();
    let sink = Arc::new(support::Sink::default());
    let resources = support::resources(temp.path(), runner, sink.clone());
    let config = json!({
        "model": "fixture-model",
        "config": {
            "mcp_servers.Docs.enabled": true,
            "mcp_servers.Docs.fixture_status": "failed",
            "mcp_servers.Fine.enabled": true,
            "mcp_servers.Native.enabled": true,
            "mcp_servers.Native.fixture_status": "failed",
        }
    });
    let actor = actors::codex::spawn(
        resources,
        actors::codex::CodexRun {
            startup: Default::default(),
            operation: actors::codex::CodexOperation::Turn,
            helper: support::helper(),
            args: vec!["codex".into()],
            initialize: json!({"clientInfo":{"name":"fixture","version":"1"}}),
            thread: actors::codex::ThreadAction::Start(config),
            turn: json!({"input":[{"type":"text","text":"fixture","text_elements":[]}]}),
            known_secrets: vec![],
            base_time_ms: 0,
            image_store: Box::new(|| Box::new(|_| codevalanche_codex_adapter::ImageStoreResult::Unavailable)),
            plugin: Some(codevalanche_agent_runtime::runtime::plugin_launch::PluginRun::new(vec!["Docs".into(), "Fine".into()], None)),
        },
        4,
    );
    support::wait_until(|| sink.0.lock().unwrap().iter().any(|e| e["kind"] == "server_request"));
    let reply = actor
        .handle
        .submit(ControlCommand::Respond { id: json!("opaque-request/α"), result: json!({"decision":"accept"}), error: None })
        .unwrap();
    assert_eq!(reply.recv_timeout(Duration::from_secs(3)).unwrap(), ControlReply::Accepted);
    let completed = actor.completion.recv_timeout(Duration::from_secs(5)).unwrap();
    assert!(completed.failure.is_none(), "{:?}", completed);
    let events = sink.0.lock().unwrap();
    let said: Vec<&Value> = events.iter().filter(|e| e["kind"] == "evidence" && e["entry"]["kind"] == "summary").collect();
    assert_eq!(said.len(), 1, "{said:?}");
    assert_eq!(
        said[0]["entry"]["content"],
        "The plugin \u{201c}Docs\u{201d} did not start, so the agent cannot use it in this run. Check it in Settings > Plugins."
    );
}

/// n10 B2 (C-Z9 p16, RV1): the same Stop race in the generic ACP actor. Stop
/// on a session the app does not keep is the agent's `session/cancel`, and the
/// agent gets it before its process is ended, also when it reads late.
#[test]
fn n10_b2_acp_actor_stop_the_cancel_reaches_a_busy_agent_before_it_is_ended() {
    let temp = support::temporary();
    let (runner, _, release) = support::runner();
    release.send(true).unwrap();
    let sink = Arc::new(support::Sink::default());
    let log = temp.path().join("acp-stdin.log");
    let mut env = support::environment();
    env.insert("FN3_FIXTURE_ACP_OPEN_PROMPT".into(), "1".into());
    env.insert("FN3_FIXTURE_SLOW_READ_MS".into(), "150".into());
    env.insert("FN3_FIXTURE_LOG".into(), log.display().to_string());
    let resources = support::resources_with_environment(temp.path(), runner, sink.clone(), env);
    let actor = actors::acp::spawn(
        resources,
        actors::acp::AcpRun {
            helper: support::helper(),
            args: vec!["acp".into()],
            initialize: json!({"protocolVersion":1,"clientCapabilities":{}}),
            session: json!({"cwd":temp.path(),"mcpServers":[]}),
            prompt: json!({"prompt":[{"type":"text","text":"fixture"}]}),
        },
        4,
    );
    support::wait_until(|| std::fs::read_to_string(&log).is_ok_and(|l| l.contains("session/prompt")));
    let _owner = stop_trace::press(&actor.handle, "acp", "session/cancel", "written");
    let done = actor.completion.recv_timeout(Duration::from_secs(15)).unwrap();
    assert!(done.closure_confirmed, "{:?}", done);
    let received = std::fs::read_to_string(&log).unwrap();
    let cancels: Vec<_> = received.lines().filter_map(|line| serde_json::from_str::<serde_json::Value>(line).ok())
        .filter(|v| v["method"] == "session/cancel").collect();
    assert_eq!(cancels.len(), 1);
    assert_eq!(cancels[0]["params"]["_meta"]["codevalanche/stopId"], stop_trace::PRESS);
    assert!(
        std::fs::read_to_string(&log).unwrap_or_default().contains("session/cancel"),
        "la Stop, agentul ACP primește session/cancel înainte ca procesul lui să fie oprit (regula nativă)"
    );
}

/// Z-ACP (plan .28, row "ACP și Pi"): an agent that ends its turn as
/// cancelled, with no Stop pressed in the app, is not shown as answered.
#[test]
fn acp_actor_a_turn_the_agent_cancelled_itself_is_not_a_completed_answer() {
    let temp = support::temporary();
    let (runner, _, release) = support::runner();
    release.send(true).unwrap();
    let sink = Arc::new(support::Sink::default());
    let mut env = support::environment();
    env.insert("FN3_FIXTURE_ACP_STOP_REASON".into(), "cancelled".into());
    let resources = support::resources_with_environment(temp.path(), runner, sink.clone(), env);
    let actor = actors::acp::spawn(
        resources,
        actors::acp::AcpRun {
            helper: support::helper(),
            args: vec!["acp".into()],
            initialize: json!({"protocolVersion":1,"clientCapabilities":{}}),
            session: json!({"cwd":temp.path(),"mcpServers":[]}),
            prompt: json!({"prompt":[{"type":"text","text":"fixture"}]}),
        },
        4,
    );
    let done = actor.completion.recv_timeout(Duration::from_secs(15)).unwrap();
    assert!(done.closure_confirmed, "{:?}", done);
    assert_eq!(done.failure.as_deref(), Some("acp_cancelled"), "{:?}", done);
    let private = sink.1.lock().unwrap();
    assert!(
        !private.iter().any(|r| matches!(r.outcome, actors::ActorOutcome::Completed)),
        "a cancelled turn is never recorded as an answer"
    );
}

/// As `acp_connection`: the chunks go to the journal as they come.
#[test]
fn acp_actor_a_key_cut_between_two_chunks_is_not_written_down() {
    let temp = support::temporary();
    let (runner, _, release) = support::runner();
    release.send(true).unwrap();
    let sink = Arc::new(support::Sink::default());
    let key = ["Qx7", "vB2", "nLk9"].concat();
    let (start, end) = key.split_at(5);
    let mut env = support::environment();
    env.insert("FN3_ACP_CHUNKS".into(), json!(["Set API_KEY=", start, format!("{end} && npm start\nDone, task")]).to_string());
    let resources = support::resources_with_environment(temp.path(), runner, sink.clone(), env);
    let actor = actors::acp::spawn(
        resources,
        actors::acp::AcpRun {
            helper: support::helper(),
            args: vec!["acp".into()],
            initialize: json!({"protocolVersion":1,"clientCapabilities":{}}),
            session: json!({"cwd":temp.path(),"mcpServers":[]}),
            prompt: json!({"prompt":[{"type":"text","text":"fixture"}]}),
        },
        4,
    );
    let done = actor.completion.recv_timeout(Duration::from_secs(15)).unwrap();
    assert!(done.failure.is_none(), "{:?}", done);
    let events = sink.0.lock().unwrap();
    let written = format!("{events:?}");
    assert!(!written.contains(start) && !written.contains(end), "{written}");
    let shown: String = events.iter().filter_map(|event| event["params"]["update"]["content"]["text"].as_str()).collect();
    assert_eq!(shown, "Set API_KEY=[REDACTED] && npm start\nDone, task");
    assert_eq!(shown, sink.1.lock().unwrap()[0].answer);
}

/// V13: what the agent still said when the run had already failed is read when
/// its process is ended; a key cut in it is masked as during the turn.
#[test]
fn acp_actor_a_key_cut_in_what_is_read_after_the_end_is_not_written_down() {
    /// Refuses the first chunk, late enough for the others to be waiting.
    struct Refuses(Arc<support::Sink>);
    impl actors::ActorEventSink for Refuses {
        fn result(&self, result: actors::ActorResult) -> codevalanche_agent_runtime::AgentResult<()> {
            self.0.result(result)
        }
        fn commit(&self, event: Value) -> codevalanche_agent_runtime::AgentResult<()> {
            if event["params"]["update"]["content"]["text"] == "First. " {
                let begun = std::time::Instant::now();
                while begun.elapsed() < Duration::from_millis(600) {
                    std::thread::park_timeout(Duration::from_millis(50));
                }
                return Err(codevalanche_agent_runtime::AgentError::new(500, "fixture_refused", "refused"));
            }
            self.0.commit(event)
        }
    }
    let temp = support::temporary();
    let (runner, _, release) = support::runner();
    release.send(true).unwrap();
    let sink = Arc::new(support::Sink::default());
    let key = format!("{}{}", "xai-", "aB3xQ9mK2pL7vR4t".repeat(4));
    let (start, end) = key.split_at(30);
    let mut env = support::environment();
    env.insert("FN3_ACP_CHUNK_MS".into(), "100".into());
    env.insert("FN3_ACP_CHUNKS".into(), json!(["First. ", format!("Use {start}"), format!("{end} and then go on.")]).to_string());
    let mut resources = support::resources_with_environment(temp.path(), runner, sink.clone(), env);
    resources.sink = Arc::new(Refuses(sink.clone()));
    let actor = actors::acp::spawn(
        resources,
        actors::acp::AcpRun {
            helper: support::helper(),
            args: vec!["acp".into()],
            initialize: json!({"protocolVersion":1,"clientCapabilities":{}}),
            session: json!({"cwd":temp.path(),"mcpServers":[]}),
            prompt: json!({"prompt":[{"type":"text","text":"fixture"}]}),
        },
        4,
    );
    let done = actor.completion.recv_timeout(Duration::from_secs(15)).unwrap();
    assert_eq!(done.failure.as_deref(), Some("fixture_refused"), "{:?}", done);
    let events = sink.0.lock().unwrap();
    let written = format!("{events:?}");
    assert!(!written.contains(&end[10..]) && !written.contains(&start[10..]), "{written}");
    let shown: String = events.iter().filter_map(|event| event["params"]["update"]["content"]["text"].as_str()).collect();
    assert!(shown.starts_with("Use ") && shown.ends_with(" and then go on."), "{shown}");
}

/// V13: the answer is shown while it is written. The first chunk is there long
/// before the agent ends, for the agent whose chunks are held for keys too.
#[test]
fn the_first_words_are_shown_while_the_agent_still_writes() {
    struct Timed(Arc<support::Sink>, std::sync::Mutex<Vec<(std::time::Instant, String)>>);
    impl actors::ActorEventSink for Timed {
        fn result(&self, result: actors::ActorResult) -> codevalanche_agent_runtime::AgentResult<()> {
            self.0.result(result)
        }
        fn commit(&self, event: Value) -> codevalanche_agent_runtime::AgentResult<()> {
            let text = event["params"]["update"]["content"]["text"].as_str().or(event["content"]["text"].as_str());
            if let Some(text) = text.filter(|text| !text.is_empty()) {
                self.1.lock().unwrap().push((std::time::Instant::now(), text.to_owned()));
            }
            self.0.commit(event)
        }
    }
    let chunks: Vec<String> = (0..10).map(|n| format!("Word {n}, ")).collect();
    for agent in ["acp", "claude"] {
        let temp = support::temporary();
        let (runner, _, release) = support::runner();
        release.send(true).unwrap();
        let sink = Arc::new(Timed(Arc::new(support::Sink::default()), Default::default()));
        let mut env = support::environment();
        env.insert("FN3_ACP_CHUNK_MS".into(), "100".into());
        env.insert("FN3_ACP_CHUNKS".into(), json!(chunks).to_string());
        let mut resources = support::resources_with_environment(temp.path(), runner, sink.0.clone(), env);
        resources.sink = sink.clone();
        let actor = if agent == "acp" {
            actors::acp::spawn(resources, actors::acp::AcpRun {
                helper: support::helper(),
                args: vec!["acp".into()],
                initialize: json!({"protocolVersion":1,"clientCapabilities":{}}),
                session: json!({"cwd":temp.path(),"mcpServers":[]}),
                prompt: json!({"prompt":[{"type":"text","text":"fixture"}]}),
            }, 4)
        } else {
            actors::claude::spawn(resources, actors::claude::ClaudeRun {
                helper: support::helper(),
                launch_options: json!({"model":"fixture-model","streamInput":true,"extraArgs":["claude"]}),
                collector_options: json!({}),
                initial_input: json!({"type":"user","message":{"role":"user","content":"fixture"}}),
                accepts_effort: true,
                mcp: None,
                parked: None,
                plugin: None,
            }, 4)
        };
        let done = actor.completion.recv_timeout(Duration::from_secs(15)).unwrap();
        let end = std::time::Instant::now();
        assert!(done.failure.is_none(), "{agent}: {done:?}");
        let shown = sink.1.lock().unwrap();
        assert_eq!(shown.iter().map(|(_, text)| text.as_str()).collect::<String>(), chunks.concat(), "{agent}");
        let ahead = end - shown[0].0;
        println!("{agent}: {} fragments; the first {:?} came {} ms before the end", shown.len(), shown[0].1, ahead.as_millis());
        assert!(shown[0].1.starts_with("Word 0") && shown.len() > 3, "{agent}: {shown:?}");
        assert!(ahead > Duration::from_millis(700), "{agent}: {ahead:?}");
    }
}

#[path = "support/stop_trace.rs"]
mod stop_trace;
/// 1.1.90.3: when the owner-only folder for the run's `mcp.json` cannot be
/// made, Claude Code still starts, without `--mcp-config`, and the run carries
/// the code the conversation turns into a sentence in the person's language.
#[test]
fn claude_starts_without_mcp_config_and_says_so_when_the_private_settings_cannot_be_written() {
    use codevalanche_agent_runtime::runtime::plugin_launch;
    let temp = support::temporary();
    // A file where the private folder must go: nothing can be written under it.
    let blocked = temp.path().join("harness-private");
    std::fs::write(&blocked, b"not a folder").unwrap();
    let plan = json!({"pluginDirs":[],"strictMcp":true,
        "mcpServers":{"Docs":{"type":"stdio","command":"fixture-server","args":[]}}});
    let launch = plugin_launch::prepare_claude(&plan, Some(&blocked));
    assert!(!launch.extra_args.iter().any(|arg| arg == "--mcp-config"), "{:?}", launch.extra_args);
    assert!(launch.extra_args.iter().any(|arg| arg == "--strict-mcp-config"), "the other arguments stay");
    assert_eq!(launch.run.notice, Some(plugin_launch::CONNECTORS_UNAVAILABLE));
    assert_eq!(plugin_launch::CONNECTORS_UNAVAILABLE, "connectors_unavailable");

    let args_file = temp.path().join("cli-args.txt");
    let mut environment = support::environment();
    environment.insert("FN3_FIXTURE_ARGS".into(), args_file.to_string_lossy().into_owned());
    let (runner, _, release) = support::runner();
    release.send(true).unwrap();
    let sink = Arc::new(support::Sink::default());
    let resources = support::resources_with_environment(temp.path(), runner, sink.clone(), environment);
    let mut extra_args = vec!["claude".to_owned()];
    extra_args.extend(launch.extra_args.iter().cloned());
    let actor = actors::claude::spawn(
        resources,
        actors::claude::ClaudeRun {
            helper: support::helper(),
            launch_options: json!({"model":"fixture-model","streamInput":true,"extraArgs":extra_args}),
            collector_options: json!({}),
            initial_input: json!({"type":"user","message":{"role":"user","content":"fixture"}}),
            accepts_effort: true,
            mcp: None,
            parked: None,
            plugin: Some(launch.run),
        },
        4,
    );
    support::wait_until(|| sink.0.lock().unwrap().iter().any(|e| e["kind"] == "native_request"));
    actor
        .handle
        .submit(ControlCommand::Respond {
            id: json!("permission-fixture"),
            result: json!({"behavior":"allow","updatedInput":{"command":"fixture"}}),
            error: None,
        })
        .unwrap()
        .recv_timeout(Duration::from_secs(3))
        .unwrap();
    let completed = actor.completion.recv_timeout(Duration::from_secs(5)).unwrap();
    assert!(completed.failure.is_none(), "{:?}", completed);
    let started = std::fs::read_to_string(&args_file).unwrap();
    // The launcher's own empty inline config stays; the run's `mcp.json` is not there.
    let lines: Vec<&str> = started.lines().collect();
    let configs: Vec<&str> = lines.windows(2).filter(|w| w[0] == "--mcp-config").map(|w| w[1]).collect();
    assert_eq!(configs, [r#"{"mcpServers":{}}"#], "{started}");
    assert!(!started.contains("mcp.json") && !started.contains("Docs"), "{started}");
    let events = sink.0.lock().unwrap();
    let notices: Vec<&Value> = events.iter().filter(|e| e["kind"] == "evidence" && e["entry"]["notice"].is_string()).collect();
    assert_eq!(notices.len(), 1, "said once: {events:?}");
    assert_eq!(notices[0]["entry"], json!({"kind":"summary","content":"connectors_unavailable","notice":"connectors_unavailable"}));
}
