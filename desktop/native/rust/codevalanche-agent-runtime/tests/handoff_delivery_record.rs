//! 12 Nov 2026 ("Fonctionnaient"): the delivery receipt of a finished turn was
//! computed and dropped, so the next turn re-sent the whole conversation to the
//! same Codex thread. The runtime now records it in the run as an artifact.
include!("support/run_runtime.rs");

struct AnsweringActor;
impl ActorFactory for AnsweringActor {
    fn start(&self, resources: ActorResources, _: NativeActorPlan) -> AgentResult<RunningActor> {
        let (handle, _inbox) = codevalanche_agent_runtime::actors::controls::control_channel(4);
        let (done, completion) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            resources.sink.commit(json!({"type":"stdout","content":{"format":"codevalanche.assistant_delta.v1","text":"Answer"}})).unwrap();
            resources.sink.result(ActorResult { identity: None, answer: "Answer".into(), outcome: ActorOutcome::Completed, usage: None, context: None }).unwrap();
            done.send(ActorCompletion { closure_confirmed: true, answered_at_stop: false, failure: None }).unwrap();
        });
        Ok(RunningActor { handle, completion })
    }
}

#[test]
fn a_finished_turn_records_its_delivery_receipt_once_where_the_next_turn_reads_it() {
    let key = codevalanche_agent_runtime::runtime::native_plans_context::session_key("resumed-thread");
    let receipt = json!({"format":"codevalanche.conversation_handoff_delivery.v1","nativeSessionId":key,"through":null});
    *HANDOFF_DELIVERY.lock().unwrap() = Some(receipt.clone());
    let (_temp, rt, ctx, run, _) = execution_fixture(Arc::new(AnsweringActor), false);
    rt.execute(&ctx, &run).unwrap();
    wait_settled(&rt, &ctx, &run);
    let events = rt.store.read_run(&run).unwrap();
    let request = &events.iter().find(|e| e["kind"] == "tool.requested").unwrap()["payload"];
    let recorded: Vec<&Value> = events.iter()
        .filter(|e| e["kind"] == "evidence.added" && e["payload"]["kind"] == "artifact")
        .filter(|e| e["payload"]["content"].as_str().and_then(|c| serde_json::from_str::<Value>(c).ok()) == Some(receipt.clone()))
        .collect();
    assert_eq!(recorded.len(), 1, "{events:#?}");
    for field in ["toolCallId", "capabilityId", "providerId"] {
        assert_eq!(recorded[0]["payload"][field], request[field]);
    }
    assert!(HANDOFF_DELIVERY.lock().unwrap().is_none());
    assert_eq!(codevalanche_agent_runtime::kernel::validate_log(&events)["ok"], true);
}
