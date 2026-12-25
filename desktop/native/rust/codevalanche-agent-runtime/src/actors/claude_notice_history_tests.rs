//! Feed the collector's actual private result and detail to the runtime's run sink.
//! Only the process completion is simulated. Reopen the event log after the turn.
use crate as codevalanche_agent_runtime;
include!("../../tests/support/run_runtime.rs");

const PREFIX: &str = "The circle is red.";
const CODE: &str = "claude_cli_executed_model_mismatch";
const REQUESTED: &str = "claude-opus-5-6";
const REPORTED: &str = "claude-opus-4-8";

fn classify(snapshot: &Value) -> String {
    use crate::runtime::claude_failure::{file_settled_child, ChildReport, CredentialRoute};
    let report = ChildReport {
        identity_failure: snapshot["identityFailure"]["code"].as_str().map(|code| {
            (code.to_owned(), snapshot["identityFailure"]["message"].as_str().unwrap().to_owned())
        }),
        collector_failure: snapshot["failure"].as_str().map(str::to_owned),
        stream_bound: snapshot["sessionId"].is_string(),
        has_terminal_result: snapshot["success"] == true,
        ..Default::default()
    };
    file_settled_child(&report, CredentialRoute::Subscription, None, true).code
}

struct RefusedModel;
impl ActorFactory for RefusedModel {
    fn start(&self, resources: ActorResources, _: NativeActorPlan) -> AgentResult<RunningActor> {
        let (handle, _inbox) = crate::actors::controls::control_channel(4);
        let (done, completion) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let (snapshot, result, detail) =
                super::model_result_tests::collect_turn(REQUESTED, true, REPORTED, PREFIX);
            assert!(matches!(result.outcome, ActorOutcome::Failed(_)));
            assert_eq!(snapshot["identityFailure"]["code"], CODE);
            assert!(!snapshot["events"].to_string().contains("The square is blue."));
            let code = classify(&snapshot);
            assert_eq!(code, CODE);
            resources.sink.result(result).unwrap();
            if let Some(detail) = detail {
                resources.sink.commit(detail).unwrap();
            }
            done.send(ActorCompletion {
                closure_confirmed: true, answered_at_stop: false, failure: Some(code),
            }).unwrap();
        });
        Ok(RunningActor { handle, completion })
    }
}

fn reopen(actor: Arc<dyn ActorFactory>) -> (Vec<Value>, Arc<Mutex<Vec<String>>>) {
    let (temp, runtime, ctx, id, log) = execution_fixture(actor, false);
    runtime.execute(&ctx, &id).unwrap();
    let status = wait_settled(&runtime, &ctx, &id);
    assert!(status.publication_error.is_none());
    drop(runtime);
    let reopened = RuntimeStore::open(JournalConfig {
        root_dir: temp.path().join("journal"),
        owner_id: "fixture-owner".into(),
        external_key: None,
        created_at: ctx.now.clone(),
    }).unwrap();
    let events = reopened.read_run(&id).unwrap();
    assert_eq!(crate::kernel::validate_log(&events)["ok"], true);
    (events, log)
}

#[test]
fn refusal_replays_from_the_journal_with_only_authorized_text() {
    let (events, log) = reopen(Arc::new(RefusedModel));
    let restored = crate::kernel::replay(&events).unwrap();
    assert_eq!(restored["status"], "failed");
    assert_eq!(restored["failedReason"], CODE);
    let failed = events.iter().find(|e| e["kind"] == "tool.failed").unwrap();
    assert_eq!(failed["payload"]["output"]["assistantMessage"], PREFIX);
    assert!(!json!(events).to_string().contains("The square is blue."));
    let recorded = log.lock().unwrap();
    assert_eq!(recorded.iter().filter(|s| s.starts_with("body:assistant:")).count(), 1);
    assert!(recorded.contains(&format!("body:assistant:{PREFIX}")));
    assert_eq!(restored["failedDetail"], json!({
        "requestedModel": REQUESTED, "reportedModel": REPORTED,
    }));
}

struct ConflictingAlias;
impl ActorFactory for ConflictingAlias {
    fn start(&self, resources: ActorResources, _: NativeActorPlan) -> AgentResult<RunningActor> {
        let (handle, _inbox) = crate::actors::controls::control_channel(4);
        let (done, completion) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let (snapshot, result, detail) =
                super::model_result_tests::collect_turn("opus", true, REPORTED, PREFIX);
            assert!(snapshot["identityFailure"].is_null());
            assert!(matches!(result.outcome, ActorOutcome::Failed(_)));
            let code = classify(&snapshot);
            assert_eq!(code, "claude_cli_external_agent_failed");
            resources.sink.result(result).unwrap();
            resources.sink.commit(detail.unwrap()).unwrap();
            done.send(ActorCompletion {
                closure_confirmed: true, answered_at_stop: false, failure: Some(code),
            }).unwrap();
        });
        Ok(RunningActor { handle, completion })
    }
}

#[test]
fn replaying_an_alias_conflict_keeps_the_failure_and_the_choice() {
    let (events, log) = reopen(Arc::new(ConflictingAlias));
    let restored = crate::kernel::replay(&events).unwrap();
    assert_eq!(restored["status"], "failed");
    assert_eq!(restored["failedReason"], "claude_cli_external_agent_failed");
    assert_eq!(restored["failedDetail"], json!({
        "requestedModel":"opus","reportedModel":REPORTED,
    }));
    let failed = events.iter().find(|e| e["kind"] == "tool.failed").unwrap();
    let body = failed["payload"]["output"]["assistantMessage"].as_str().unwrap();
    assert!(body.contains(PREFIX));
    let recorded = log.lock().unwrap();
    assert_eq!(recorded.iter().filter(|s| s.starts_with("body:assistant:")).count(), 1);
    assert!(recorded.contains(&format!("body:assistant:{body}")));
    assert!(!events.iter().any(|e| e["kind"] == "run.finished"));
    eprintln!("alias history includes the second model's text: {}", body.contains("The square is blue."));
}
