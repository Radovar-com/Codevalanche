include!("support/run_runtime.rs");

// n10 T3 acceptance (Sol queue row 59, patch 0003), adapted to the
// integrator's option A (15 Nov 2026): the late diagnostic goes in its own
// durable channel, so the run's event log stays closed after its terminal
// (Sol's original asserted an `evidence.added` after the terminal, which the
// kernel, the TS validator and the writer refuse, and option A forbids).
// The intent is kept: the CLI's error after a successful reply reaches the
// diagnostics, once per occurrence, without overwriting the reply.

struct CapturedParkedActor(std::sync::mpsc::SyncSender<Arc<dyn ActorEventSink>>);
impl ActorFactory for CapturedParkedActor {
    fn start(&self, resources: ActorResources, plan: NativeActorPlan) -> AgentResult<RunningActor> {
        self.0.send(resources.sink.clone()).unwrap();
        ParkedActor.start(resources, plan)
    }
}

#[test]
fn n10_t3_a_late_native_error_reaches_the_hosted_diagnostic_without_overwriting_the_reply() {
    let (send, receive) = std::sync::mpsc::sync_channel(1);
    let (temp, runtime, ctx, run, _) = execution_fixture(Arc::new(CapturedParkedActor(send)), false);
    let _kept_fixture = temp.keep();
    runtime.execute(&ctx, &run).unwrap();
    assert!(wait_settled(&runtime, &ctx, &run).retained);
    let before = runtime.hosted_run_view(&run).unwrap().unwrap().state;
    let events_before = runtime.store.read_run(&run).unwrap();
    let sink = receive.recv_timeout(std::time::Duration::from_secs(2)).unwrap();
    assert!(runtime.late_observations(&run).unwrap().is_empty(), "control: nothing late yet");
    sink.commit(json!({"type":"stderr","content":"Stop hook error: synthetic late failure\n"})).unwrap();
    sink.commit(json!({"type":"stderr","content":"   \n"})).unwrap();
    let after = runtime.hosted_run_view(&run).unwrap().unwrap().state;
    let events_after = runtime.store.read_run(&run).unwrap();
    let late = runtime.late_observations(&run).unwrap();
    // RV4 E-F2: chunks within a minute are the same occurrence; after it, a
    // new chunk opens the next one.
    sink.commit(json!({"type":"stderr","content":"Stop hook error: synthetic late failure\n"})).unwrap();
    let folded = runtime.late_observations(&run).unwrap();
    runtime.close_late_occurrence_for_tests(&run);
    sink.commit(json!({"type":"stderr","content":"Stop hook error: synthetic late failure\n"})).unwrap();
    let late_twice = runtime.late_observations(&run).unwrap();
    // Finish the synthetic actor even when an assertion below fails.
    runtime.revoke(&run).unwrap();
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
    while runtime.execution_status(&ctx, &run).unwrap().retained {
        assert!(std::time::Instant::now() < deadline);
        std::thread::sleep(std::time::Duration::from_millis(5));
    }
    assert_eq!(after["status"], "finished");
    assert_eq!(after["toolCalls"], before["toolCalls"], "a late diagnostic must preserve the exact completed result");
    assert_eq!(events_after.len(), events_before.len(), "the run's terminal stays closed: nothing appended after it");
    assert_eq!(late.len(), 1, "native_diagnostic_missing_after_reply (blank output is no diagnostic)");
    let diagnostic = &late[0];
    assert!(diagnostic["content"].as_str().unwrap().contains("synthetic late failure"));
    assert_eq!(diagnostic["toolCallId"], before["toolCalls"][0]["toolCallId"]);
    assert_eq!(diagnostic["capabilityId"], "external_agent.run");
    assert_eq!(diagnostic["runId"], run.as_str());
    assert_eq!(diagnostic["occurrenceId"].as_str().unwrap().len(), 64);
    assert_eq!(folded.len(), 1, "a second chunk within the minute joins the occurrence");
    assert_eq!(folded[0]["occurrenceId"], late[0]["occurrenceId"]);
    assert_eq!(folded[0]["chunks"], 2);
    assert_eq!(folded[0]["content"].as_str().unwrap().matches("synthetic late failure").count(), 2);
    assert_eq!(late_twice.len(), 2);
    assert_eq!(late_twice[0], folded[0], "a closed occurrence never changes");
    assert_ne!(late_twice[1]["occurrenceId"], late_twice[0]["occurrenceId"]);
}

/// RV4 E-F2: a CLI that keeps writing on its error output after the answer
/// gives one occurrence (one row, one event for the coordinator), its text
/// kept up to 16 KiB.
#[test]
fn n10_t3_fifty_late_chunks_are_one_occurrence() {
    let (send, receive) = std::sync::mpsc::sync_channel(1);
    let (temp, runtime, ctx, run, _) = execution_fixture(Arc::new(CapturedParkedActor(send)), false);
    let _kept_fixture = temp.keep();
    runtime.execute(&ctx, &run).unwrap();
    assert!(wait_settled(&runtime, &ctx, &run).retained);
    let sink = receive.recv_timeout(std::time::Duration::from_secs(2)).unwrap();
    let line = "warning: a long diagnostic line from an MCP server that keeps logging between turns\n".repeat(8);
    for _ in 0..50 {
        sink.commit(json!({"type":"stderr","content": line})).unwrap();
    }
    let late = runtime.late_observations(&run).unwrap();
    runtime.revoke(&run).unwrap();
    assert_eq!(late.len(), 1, "50 chunks, one occurrence");
    let content = late[0]["content"].as_str().unwrap();
    assert!(content.len() <= 16 * 1024 && content.len() > 15 * 1024, "the text is kept up to 16 KiB ({} bytes)", content.len());
}

/// RV4 E-F1: the channel cannot be written (a file stands where its folder
/// should be): the commit still succeeds, the event is kept for the next
/// turn, and the run is untouched. A diagnostic never ends agent work.
#[test]
fn n10_t3_an_unwritable_channel_never_fails_the_run() {
    let (send, receive) = std::sync::mpsc::sync_channel(1);
    let (temp, runtime, ctx, run, _) = execution_fixture(Arc::new(CapturedParkedActor(send)), false);
    let _kept_fixture = temp.keep();
    runtime.execute(&ctx, &run).unwrap();
    assert!(wait_settled(&runtime, &ctx, &run).retained);
    let blocked = runtime.store.journal_root().join("late-observations");
    let _ = std::fs::remove_dir_all(&blocked);
    std::fs::write(&blocked, b"not a folder").unwrap();
    let before = runtime.hosted_run_view(&run).unwrap().unwrap().state;
    let events_before = runtime.store.read_run(&run).unwrap();
    let retained_before = runtime.retained_event_count_for_tests(&run);
    let sink = receive.recv_timeout(std::time::Duration::from_secs(2)).unwrap();
    let committed = sink.commit(json!({"type":"stderr","content":"Stop hook error: the disk is full\n"}));
    let retained_after = runtime.retained_event_count_for_tests(&run);
    let after = runtime.hosted_run_view(&run).unwrap().unwrap().state;
    let still = runtime.execution_status(&ctx, &run).unwrap().retained;
    runtime.revoke(&run).unwrap();
    assert!(committed.is_ok(), "the CLI's reader goes on: {committed:?}");
    assert_eq!(retained_after, retained_before + 1, "the event is kept for the next turn");
    assert!(still, "the kept-alive session is still there");
    assert_eq!(after, before);
    assert_eq!(runtime.store.read_run(&run).unwrap().len(), events_before.len());
}
