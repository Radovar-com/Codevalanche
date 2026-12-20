include!("support/run_runtime.rs");
struct RefusedProvider;
impl ActorPlanOwner for RefusedProvider {
    fn prepare(&self,_:&AgentContext,_:&RunScope,_:&dyn ModelReservation,_:&NativeToolRequest)->AgentResult<NativeActorPlan>{Err(AgentError::new(409,"fixture_provider_refused","Fixture refused"))}
    fn observe_result(&self,_:&AgentContext,_:&RunScope,_:&NativeToolRequest,_:&dyn ModelReservation,_:&ActorResult)->AgentResult<()>{panic!("refused provider cannot produce a result")}
}
#[test]
fn durably_recorded_provider_refusal_is_not_a_publication_failure(){
    let oracle:Value=serde_json::from_str(include_str!("../../../../../tests/fixtures/fn3-agent-runtime/run-provider-failure-node.json")).unwrap();
    for case in oracle["cases"].as_array().unwrap(){assert_eq!(case["ok"],true);assert_eq!(case["status"],"failed");assert!(case["error"].is_null());}
    let refused=&oracle["cases"][0];
    assert_eq!(refused["mode"],"refused");
    let (_temp,mut rt,ctx,run,_)=execution_fixture(Arc::new(CompletedActor),false);Arc::get_mut(&mut rt).unwrap().services.plans=Arc::new(RefusedProvider);
    rt.execute(&ctx,&run).unwrap();let status=wait_settled(&rt,&ctx,&run);
    assert!(status.publication_error.is_none(),"canonical failure ACK is an API result, not an uncommitted response: {status:?}");
    assert_eq!(rt.state(&ctx,&run).unwrap().try_value().unwrap()["status"],"failed");
    let events=rt.store.read_run(&run).unwrap();
    let observed:Vec<Value>=events.iter().map(|e|json!({"kind":e["kind"],"error":e["payload"].get("error").cloned().unwrap_or(Value::Null)})).collect();
    assert_eq!(json!(observed),refused["events"],"the provider refusal is recorded exactly as the incumbent owner records it");
    // A second cycle on the settled run answers its state; it is not a stale publication error.
    assert_eq!(rt.execute(&ctx,&run).unwrap().try_value().unwrap()["status"],"failed");
}
