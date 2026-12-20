include!("support/run_runtime.rs");
/// Holds its tool running until Stop or retirement, like a live harness turn.
struct HoldingActor;
impl ActorFactory for HoldingActor {
    fn start(&self, _: ActorResources, _: NativeActorPlan) -> AgentResult<RunningActor> {
        let (handle, inbox) = codevalanche_agent_runtime::actors::controls::control_channel(4);
        let (done, completion) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            while !inbox.stop_requested() && !inbox.retire_requested() {
                std::thread::sleep(std::time::Duration::from_millis(5));
            }
            let _ = done.send(ActorCompletion {
                closure_confirmed: true,
                answered_at_stop: false,
                failure: None,
            });
        });
        Ok(RunningActor { handle, completion })
    }
}
/// Records any queue pause: the generic action must never request one.
struct RecordingQueue(Arc<std::sync::atomic::AtomicBool>);
impl RunQueue for RecordingQueue {
    fn assert_admissible(&self, _: &AgentContext, _: &RunScope, _: &Value) -> AgentResult<()> {
        Ok(())
    }
    fn pause(&self, _: &AgentContext, _: &RunScope) -> AgentResult<()> {
        self.0.store(true, std::sync::atomic::Ordering::SeqCst);
        Ok(())
    }
    fn wake(&self, _: &RunScope) {}
}
fn tool_statuses(state: &Value) -> Value {
    json!(state["toolCalls"]
        .as_array()
        .unwrap()
        .iter()
        .map(|tool| tool["status"].clone())
        .collect::<Vec<_>>())
}
#[test]
fn generic_request_cancel_is_the_journal_owner_transition_like_actual_node() {
    let fixture: Value = serde_json::from_str(include_str!(
        "../../../../../tests/fixtures/fn3-agent-runtime/run-api-cancel-node.json"
    ))
    .unwrap();
    for case in fixture["cases"].as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        let setup = case["setup"].as_str().unwrap_or("");
        let (_temp, mut runtime, mut ctx, original, _log) =
            execution_fixture(Arc::new(HoldingActor), false);
        let paused = Arc::new(std::sync::atomic::AtomicBool::new(false));
        Arc::get_mut(&mut runtime).unwrap().services.queue = Arc::new(RecordingQueue(paused.clone()));
        ctx.now = fixture["now"].as_str().unwrap().into();
        ctx.projects.now = ctx.now.clone();
        ctx.request_id = format!("api_{name}");
        let run = if setup.starts_with("running") {
            // A live native turn owns its running tool.
            runtime.execute(&ctx, &original).unwrap();
            let started = std::time::Instant::now();
            while tool_statuses(&runtime.state(&ctx, &original).unwrap().try_value().unwrap())
                != json!(["running"])
                || !runtime.store.read_run(&original).unwrap().iter().any(|e| e["kind"] == "tool.provider_entered")
            {
                assert!(started.elapsed().as_secs() < 10, "{name}: tool never started");
                std::thread::sleep(std::time::Duration::from_millis(5));
            }
            original.clone()
        } else {
            let workspace = runtime.state(&ctx, &original).unwrap().try_value().unwrap()["workspace"].clone();
            runtime
                .admit(&ctx, &json!({"action":"start_run","serverRunId":"run_fixture","workspace":workspace}))
                .unwrap()
                .run_id
        };
        match setup {
            "tool" => {
                runtime.request_tool(&ctx, &run, &json!({"toolCallId":"tool_fixture","capabilityId":"fs.read_file","providerId":"fixture","toolInput":{"relativePath":"file.txt"}})).unwrap();
            }
            "running_cancel" => {
                runtime
                    .api_action(&ctx, &run, &json!({"action":"request_cancel","reason":"first"}))
                    .unwrap();
            }
            "cancel" => {
                runtime
                    .api_action(&ctx, &run, &json!({"action":"request_cancel","autoCancelIfSafe":false,"reason":"fixture"}))
                    .unwrap();
            }
            "finish" => {
                runtime.api_action(&ctx, &run, &json!({"action":"finish_run"})).unwrap();
            }
            _ => {}
        }
        paused.store(false, std::sync::atomic::Ordering::SeqCst);
        let before = runtime.store.read_run(&run).unwrap().len();
        let result = runtime.api_action(&ctx, &run, &case["payload"]);
        let expected = &case["response"];
        assert_eq!(result.is_ok(), expected["ok"] == true, "{name}: {result:?}");
        match result {
            Ok(state) => {
                let state = state.try_value().unwrap();
                assert_eq!(state["status"], expected["state"]["status"], "{name}");
                assert_eq!(state["cancelRequested"], expected["state"]["cancelRequested"], "{name}");
                let node_statuses = json!(expected["state"]["toolCalls"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|tool| tool["status"].clone())
                    .collect::<Vec<_>>());
                assert_eq!(tool_statuses(&state), node_statuses, "{name}");
            }
            Err(error) => {
                let node = expected["error"].as_str().unwrap();
                if let Some(prefix) = node.strip_suffix(":7").filter(|p| p.ends_with("duplicate_cancel_request")) {
                    // The refused event's sequence is the run's next one.
                    assert_eq!(error.message, format!("{prefix}:{}", before + 1), "{name}");
                } else {
                    assert_eq!(error.message, node.replace("run_fixture", &run), "{name}");
                }
            }
        }
        let events = runtime.store.read_run(&run).unwrap();
        let tail: Vec<Value> = events[before..]
            .iter()
            .map(|event| {
                let mut payload = event["payload"].clone();
                // Native tool lifecycle events also carry the operation envelope.
                if let Some(object) = payload.as_object_mut() {
                    object.remove("operation");
                }
                json!({"kind":event["kind"],"payload":payload})
            })
            .collect();
        assert_eq!(json!(tail), case["tail"], "{name}");
        // The generic action never pauses the prompt queue or aborts a live actor.
        assert!(!paused.load(std::sync::atomic::Ordering::SeqCst), "{name}: generic cancel paused the queue");
        if setup.starts_with("running") {
            assert!(runtime.execution_status(&ctx, &run).unwrap().running, "{name}: live turn was stopped");
            runtime.revoke(&run).unwrap();
        }
    }
}
