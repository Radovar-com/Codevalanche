//! T039: retain safe actor failure metadata without converting an unconfirmed
//! process closure into success or inserting diagnostics into assistant prose.
include!("support/run_runtime.rs");

struct UnconfirmedActor { failure: Option<String> }
impl ActorFactory for UnconfirmedActor {
    fn start(&self, _: ActorResources, _: NativeActorPlan) -> AgentResult<RunningActor> {
        let (handle, _inbox)=codevalanche_agent_runtime::actors::controls::control_channel(4);
        let (done,completion)=std::sync::mpsc::channel();
        done.send(ActorCompletion{closure_confirmed:false,answered_at_stop:false,
            failure:self.failure.clone()}).unwrap();
        Ok(RunningActor{handle,completion})
    }
}

fn observed(failure:Option<&str>)->Vec<Value> {
    let (_temp,rt,ctx,run,_)=execution_fixture(Arc::new(UnconfirmedActor{failure:failure.map(str::to_owned)}),false);
    rt.execute(&ctx,&run).unwrap();
    let deadline=std::time::Instant::now()+std::time::Duration::from_secs(5);
    loop {
        let events=rt.store.read_run(&run).unwrap();
        if events.iter().any(|e|e["kind"]=="tool.failed") {
            let state=rt.store.list_runs().unwrap().remove(0);
            assert_eq!(state["status"],"interrupted");
            assert!(!events.iter().any(|e|e["kind"]=="tool.resolved"||e["kind"]=="run.finished"));
            let failed=events.iter().find(|e|e["kind"]=="tool.failed").unwrap();
            assert_eq!(failed["payload"]["error"]["code"],"external_agent_interrupted_by_runtime_restart");
            assert!(failed["payload"].get("output").is_none(),"diagnostics are not assistant output");
            assert_eq!(codevalanche_agent_runtime::kernel::validate_log(&events)["ok"],true);
            return events;
        }
        assert!(std::time::Instant::now()<deadline,"fixture actor failure was not recorded");
        std::thread::sleep(std::time::Duration::from_millis(5));
    }
}
fn diagnostic(events:&[Value])->Value {
    let request=&events.iter().find(|e|e["kind"]=="tool.requested").unwrap()["payload"];
    let event=events.iter().find(|e|e["kind"]=="evidence.added"&&e["payload"]["kind"]=="diagnostic")
        .expect("the original actor failure must survive the generic closure verdict");
    for field in ["toolCallId","capabilityId","providerId"] {assert_eq!(event["payload"][field],request[field]);}
    let body:Value=serde_json::from_str(event["payload"]["content"].as_str().unwrap()).unwrap();
    assert_eq!(body["format"],"codevalanche.actor_completion_failure.v1");
    assert_eq!(body["closureConfirmed"],false);
    assert_eq!(body.as_object().unwrap().len(),3,"do not add raw messages or launch material");
    body
}

#[test]
fn t039_machine_actor_failure_is_preserved_but_unconfirmed_closure_stays_interrupted() {
    let events=observed(Some("request_failed"));
    assert_eq!(diagnostic(&events)["actorFailureCode"],"request_failed");
}
#[test]
fn t039_unsafe_actor_failure_strings_are_replaced_by_one_fixed_category() {
    let overlong=format!("fixture_{}","x".repeat(128));
    for unsafe_value in ["OPENAI_API_KEY=fixture-do-not-copy", "https://fixture.invalid/?token=fixture-secret",
        "sk-proj-fixture-do-not-copy", "sk_fixture_private_token", "raw failure with private path",
        "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",overlong.as_str()] {
        let events=observed(Some(unsafe_value));
        let body=diagnostic(&events);
        assert_eq!(body["actorFailureCode"],"actor_failure_redacted");
        assert!(!body.to_string().contains(unsafe_value));
    }
}
#[test]
fn t039_missing_actor_failure_is_explicit_without_inventing_a_cause_or_success() {
    let events=observed(None);
    assert!(diagnostic(&events)["actorFailureCode"].is_null());
}
