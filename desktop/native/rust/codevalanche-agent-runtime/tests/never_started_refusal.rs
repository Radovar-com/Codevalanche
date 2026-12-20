//! A start the host refused before any process existed (a launch the process
//! authority rejects, a busy snapshot) is a failed start with its own code. It
//! used to be filed as "interrupted by a runtime restart" with its turn left
//! open, so the person saw "Run failed", then "Run interrupted", and every
//! later run in that folder was refused until the app restarted.
include!("support/run_runtime.rs");

struct RefusedStart;
impl ActorFactory for RefusedStart {
    fn start(&self, _: ActorResources, _: NativeActorPlan) -> AgentResult<RunningActor> {
        let (handle, _inbox) = codevalanche_agent_runtime::actors::controls::control_channel(4);
        let (done, completion) = std::sync::mpsc::channel();
        // What the Claude actor reports when its process could not be started.
        done.send(ActorCompletion { closure_confirmed: false, answered_at_stop: false, failure: Some("claude_spawn_failed".into()) }).unwrap();
        Ok(RunningActor { handle, completion })
    }
}

#[test]
fn a_start_refused_before_any_process_existed_fails_with_its_own_code_and_closes_its_turn() {
    NEVER_STARTED.store(true, std::sync::atomic::Ordering::SeqCst);
    let (_temp, rt, ctx, run, _) = execution_fixture(Arc::new(RefusedStart), false);
    rt.execute(&ctx, &run).unwrap();
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
    let events = loop {
        let events = rt.store.read_run(&run).unwrap();
        if events.iter().any(|e| e["kind"] == "run.failed") {
            break events;
        }
        assert!(std::time::Instant::now() < deadline, "the refused start was not filed: {:?}", events.iter().map(|e| e["kind"].clone()).collect::<Vec<_>>());
        std::thread::sleep(std::time::Duration::from_millis(5));
    };
    let failed = events.iter().find(|e| e["kind"] == "tool.failed").expect("the turn's failure");
    assert_eq!(failed["payload"]["error"]["code"], "claude_spawn_failed", "its own code, not a restart");
    assert!(!events.iter().any(|e| e.to_string().contains("external_agent_interrupted_by_runtime_restart")));
    assert!(!events.iter().any(|e| e["kind"] == "evidence.added" && e["payload"]["kind"] == "diagnostic"), "no unconfirmed-closure verdict");
    assert_eq!(events.iter().find(|e| e["kind"] == "run.failed").unwrap()["payload"]["reason"], "claude_spawn_failed");
    let state = rt.store.list_runs().unwrap().remove(0);
    assert_eq!(state["status"], "failed", "failed, not interrupted: nothing to continue, verify or stop");
    assert!(CLOSED_TURNS.lock().unwrap().contains(&run), "the turn is closed, so the folder is free for the next run");
    // The reservation is settled right after `run.failed` is filed (execution.rs
    // `finish_actor`, then `settle`), on the runtime's thread: wait for it.
    while !SETTLED_RUNS.lock().unwrap().contains(&run) {
        assert!(std::time::Instant::now() < deadline, "the host reservation is released");
        std::thread::sleep(std::time::Duration::from_millis(5));
    }
    assert_eq!(codevalanche_agent_runtime::kernel::validate_log(&events)["ok"], true);
}
