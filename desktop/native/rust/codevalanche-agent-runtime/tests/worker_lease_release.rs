// A run whose worker ended with an error must not stay "active" for the rest
// of the app's life. The worker lease names this process, which stays alive
// with the same identity, so a lease left behind read "live" until a restart:
// a Codex run paused on its usage limit was then skipped by every resume sweep
// (Missions T407, 7 Nov 2026).
include!("support/run_runtime.rs");

/// Answers, then reports that its process tree could not be confirmed closed,
/// so the drive ends with an error after the turn itself was recorded.
struct UnconfirmedClosureActor;
impl ActorFactory for UnconfirmedClosureActor {
    fn start(&self, resources: ActorResources, _: NativeActorPlan) -> AgentResult<RunningActor> {
        let (handle, _inbox) = codevalanche_agent_runtime::actors::controls::control_channel(4);
        let (done, completion) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            resources
                .sink
                .commit(json!({"type":"stdout","content":{"format":"codevalanche.assistant_delta.v1","text":"Answer from fixture"}}))
                .unwrap();
            done.send(ActorCompletion { closure_confirmed: false, answered_at_stop: false, failure: None })
                .unwrap();
        });
        Ok(RunningActor { handle, completion })
    }
}

#[test]
fn a_worker_that_ended_in_an_error_leaves_no_live_lease_behind() {
    let (_temp, rt, ctx, run, _) = execution_fixture(Arc::new(UnconfirmedClosureActor), false);
    rt.execute(&ctx, &run).unwrap();
    let status = wait_settled(&rt, &ctx, &run);
    assert!(status.publication_error.is_some(), "the drive ended in an error: {status:?}");
    // Past the lease's heartbeat window, so only the lease file could still
    // say "live".
    std::thread::sleep(std::time::Duration::from_millis(2_500));
    assert!(!rt.run_worker_active(&run), "the ended worker's lease is released");
}

#[test]
fn a_worker_that_completed_leaves_no_live_lease_behind() {
    let (_temp, rt, ctx, run, _) = execution_fixture(Arc::new(CompletedActor), false);
    rt.execute(&ctx, &run).unwrap();
    wait_settled(&rt, &ctx, &run);
    std::thread::sleep(std::time::Duration::from_millis(2_500));
    assert!(!rt.run_worker_active(&run));
}
