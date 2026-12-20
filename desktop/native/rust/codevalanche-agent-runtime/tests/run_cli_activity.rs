// FN-2's CLI census from the run owner (`readCodevalancheHarnessActiveCli`):
// only a live worker holds its harness's CLI; a journal run without one does not.
include!("support/run_runtime.rs");
#[test]
fn only_a_live_worker_holds_its_harness_cli() {
    let (_temp, rt, ctx, run, _log) = execution_fixture(Arc::new(ParkedActor), false);
    // The run is in the journal and not ended, but no worker runs it here.
    assert_eq!(rt.cli_in_use("claude"), Ok(false));
    rt.execute(&ctx, &run).unwrap();
    let status = wait_settled(&rt, &ctx, &run);
    assert!(status.retained, "the parked fixture keeps its worker");
    // The exact model choice names claude-code: Claude is in use, Codex is not.
    assert_eq!(rt.cli_in_use("claude"), Ok(true));
    assert_eq!(rt.cli_in_use("codex"), Ok(false));
    rt.revoke(&run).unwrap();
    let started = std::time::Instant::now();
    while rt.execution_status(&ctx, &run).unwrap().retained {
        assert!(started.elapsed().as_secs() < 10);
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
    assert_eq!(rt.cli_in_use("claude"), Ok(false));
}
