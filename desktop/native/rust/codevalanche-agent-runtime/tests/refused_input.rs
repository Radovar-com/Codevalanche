// 1.1.19 (LOT2 0001): a refusal of a run's first input closes the run failed
// at once, with the refusal as its reason, and writes its terminal transcript
// row next to the prompt the admission already kept. A refused retry of an
// input the run already accepted leaves the run to its turn.
include!("support/run_runtime.rs");

/// Another admission of the fixture's workspace, with its own request identity.
fn admit(runtime: &NativeRuntime, ctx: &AgentContext, root: &std::path::Path, conversation: &str) -> String {
    let mut ctx = ctx.clone();
    ctx.request_id = format!("request_{conversation}");
    runtime
        .admit(&ctx, &json!({"action":"start_run","serverRunId":format!("run_{conversation}"),"workspace":{"id":"workspace_fixture","rootRef":format!("local:{}",root.display()),"conversationId":conversation},"goal":"Refused prompt","acceptedPrompt":"Refused prompt"}))
        .unwrap()
        .run_id
}
fn status(runtime: &NativeRuntime, ctx: &AgentContext, run: &str) -> Value {
    runtime.state(ctx, run).unwrap().try_value().unwrap()
}

#[test]
fn a_refused_first_input_closes_the_run_failed_with_the_refusal_as_reason() {
    let (_temp, runtime, ctx, accepted, log) = execution_fixture(Arc::new(CompletedActor), false);
    let run = admit(&runtime, &ctx, _temp.path(), "conversation_refused");
    assert_eq!(status(&runtime, &ctx, &run)["status"], "running");
    runtime.refuse_input(&ctx, &run, "projects_owner_ingress_refused");
    let state = status(&runtime, &ctx, &run);
    assert_eq!((state["status"].as_str(), state["failedReason"].as_str()), (Some("failed"), Some("projects_owner_ingress_refused")));
    let log = log.lock().unwrap().clone();
    // The prompt was kept at admission; the terminal row is written now.
    assert!(log.contains(&format!("persist:user:desktop-run-user:{run}")), "{log:?}");
    assert!(log.contains(&format!("persist:assistant:desktop-run-assistant:{run}")), "{log:?}");
    // A second refusal of a closed run changes nothing.
    runtime.refuse_input(&ctx, &run, "tool_request_conflict");
    assert_eq!(status(&runtime, &ctx, &run)["failedReason"], "projects_owner_ingress_refused");
    // A run whose turn was accepted keeps it.
    runtime.refuse_input(&ctx, &accepted, "tool_request_conflict");
    assert_eq!(status(&runtime, &ctx, &accepted)["status"], "running");
}

#[test]
fn a_failed_finish_never_reads_finished() {
    let (_temp, runtime, ctx, _accepted, _log) = execution_fixture(Arc::new(CompletedActor), false);
    let run = admit(&runtime, &ctx, _temp.path(), "conversation_failed");
    let state = runtime
        .api_action(&ctx, &run, &json!({"action":"finish_run","reason":"codevalanche_desktop_accepted_prompt_not_persisted","failed":true}))
        .unwrap();
    let view = state.try_value().unwrap();
    assert_eq!((view["status"].as_str(), view["failedReason"].as_str()), (Some("failed"), Some("codevalanche_desktop_accepted_prompt_not_persisted")));
    // Without `failed`, finish_run still finishes.
    let other = admit(&runtime, &ctx, _temp.path(), "conversation_finished");
    let state = runtime.api_action(&ctx, &other, &json!({"action":"finish_run","reason":"done"})).unwrap();
    assert_eq!(state.try_value().unwrap()["status"], "finished");
}
