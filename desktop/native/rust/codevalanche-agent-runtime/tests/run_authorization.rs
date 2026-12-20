include!("support/run_runtime.rs");
struct ArchivedFixture {inner:Arc<dyn ConversationOwner>,facts:Value}
impl ConversationOwner for ArchivedFixture {
    fn archive_deletions(&self,_:&AgentContext,_:&RunScope)->AgentResult<Vec<ArchiveDeletion>>{
        let invalid=||AgentError::new(409,"fixture_archive_invalid","fixture_archive_invalid");
        self.facts.as_array().ok_or_else(invalid)?.iter().map(|row|Ok(ArchiveDeletion{conversation_id:row["conversationId"].as_str().ok_or_else(invalid)?.into(),run_ids:row["runIds"].as_array().ok_or_else(invalid)?.iter().map(|id|id.as_str().map(str::to_owned).ok_or_else(invalid)).collect::<AgentResult<Vec<_>>>()?})).collect()
    }
    fn read_scope(&self,c:&AgentContext,w:&str,id:Option<&str>,key:Option<&str>)->AgentResult<RunScope>{self.inner.read_scope(c,w,id,key)}
    fn resolve(&self,c:&AgentContext,w:&str,id:Option<&str>,key:Option<&str>)->AgentResult<RunScope>{self.inner.resolve(c,w,id,key)}
    fn persist(&self,c:&AgentContext,w:&TranscriptWrite)->AgentResult<()>{self.inner.persist(c,w)}
}

#[test]
fn authorized_workspace_reads_ignore_legacy_client_actor_labels(){
    let (_temp,rt,ctx,run,_)=execution_fixture(Arc::new(CompletedActor),false);
    let fixture:Value=serde_json::from_str(include_str!("../../../../../tests/fixtures/fn3-agent-runtime/runs-http-node.json")).unwrap();
    let initial=rt.store.read_run(&run).unwrap()[0]["payload"].clone();
    for (index,case) in fixture["authorization"].as_array().unwrap().iter().enumerate(){
        let id=format!("legacy_actor_{index}");let mut start=initial.clone();
        start.as_object_mut().unwrap().remove("runtimeContractVersion");start.as_object_mut().unwrap().remove("nativeRunBinding");start["actor"]["id"]=case["actor"].clone();
        rt.store.append(&id,"run.started",&start,&ctx.now).unwrap();
        assert_eq!(rt.authorize_run(&ctx,&id).is_ok(),case["result"]["ok"]==true);
        assert!(rt.state(&ctx,&id).is_ok());
    }
    assert!(rt.authorize_run(&ctx,"missing_run").is_ok(),"route owns missing-run response");
}
#[test]
fn admission_receipt_scope_ignores_nonidentity_workspace_metadata(){
    let (_temp,rt,ctx,run,_)=execution_fixture(Arc::new(CompletedActor),false);rt.cancel(&ctx,&run,"user").unwrap();
    let workspace=rt.state(&ctx,&run).unwrap().try_value().unwrap()["workspace"].clone();
    let mut action=json!({"action":"start_run","serverRunId":"run_receipt_extra","admissionKey":"receipt-extra","workspace":workspace,"goal":"Fixture"});
    action["workspace"]["fixtureQueueMetadata"]=json!({"submittedAt":"2026-10-29T13:00:00.000Z"});
    let admitted=rt.admit(&ctx,&action).unwrap();
    assert_eq!(rt.receipt(&ctx,&json!({"workspace":workspace,"admissionKey":"receipt-extra"})).unwrap(),Some(admitted.run_id));
}
#[test]
fn terminal_controls_defer_without_granting_native_mutation(){
    let (_temp,rt,ctx,run,_)=execution_fixture(Arc::new(CompletedActor),false);rt.cancel(&ctx,&run,"user").unwrap();
    let choice=ModelChoice{connection_id:"fixture".into(),driver_id:"opaque".into(),model_id:"opaque".into(),harness_id:"claude-code".into()};
    assert_eq!(rt.effort(&ctx,&run,choice.clone(),Some("high".into())).unwrap(),ControlReply::NextTurn);
    assert_eq!(rt.permission_mode(&ctx,&run,choice,"default".into()).unwrap(),ControlReply::NextTurn);
}
