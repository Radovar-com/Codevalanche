//! n10 S3b (RV1 G4, integrator 0005 b): a failure that names what the owner
//! must fix (a Codex MCP server's name) reaches `tool.failed` with its code,
//! sentence and fields, never as a raw code alone.
include!("support/run_runtime.rs");

struct DetailedFailure { detail_code: &'static str, failure: &'static str }
impl ActorFactory for DetailedFailure {
    fn start(&self, resources: ActorResources, _: NativeActorPlan) -> AgentResult<RunningActor> {
        let (handle, _inbox) = codevalanche_agent_runtime::actors::controls::control_channel(4);
        let (done, completion) = std::sync::mpsc::channel();
        resources.sink.commit(json!({"kind": "failure_detail", "code": self.detail_code,
            "message": "Codex cannot start: the MCP server \"my.dotted\" has a name the app cannot protect.",
            "detail": {"server": "my.dotted"}}))?;
        done.send(ActorCompletion { closure_confirmed: true, answered_at_stop: false, failure: Some(self.failure.into()) }).unwrap();
        Ok(RunningActor { handle, completion })
    }
}

fn failed(actor: DetailedFailure) -> (Value, Vec<Value>) {
    let (_temp, rt, ctx, run, _) = execution_fixture(Arc::new(actor), false);
    rt.execute(&ctx, &run).unwrap();
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
    loop {
        let events = rt.store.read_run(&run).unwrap();
        if let Some(failed) = events.iter().find(|e| e["kind"] == "tool.failed") {
            return (failed["payload"]["error"].clone(), events);
        }
        assert!(std::time::Instant::now() < deadline, "the failure was not recorded");
        std::thread::sleep(std::time::Duration::from_millis(5));
    }
}

#[test]
fn n10_s3b_an_mcp_server_name_failure_names_the_server_for_the_owner() {
    let (error, events) = failed(DetailedFailure { detail_code: "mcp_server_name_unsupported", failure: "mcp_server_name_unsupported" });
    assert_eq!(error["code"], "mcp_server_name_unsupported");
    assert_eq!(error["detail"], json!({"server": "my.dotted"}));
    assert!(error["message"].as_str().unwrap().contains("\"my.dotted\""), "{error}");
    assert!(!events.iter().any(|e| e["payload"]["kind"] == "failure_detail"), "the detail is not an event of its own");
    // A detail of another failure is not filed on this one.
    let (error, _) = failed(DetailedFailure { detail_code: "mcp_server_name_unsupported", failure: "request_failed" });
    assert_eq!(error["code"], "request_failed");
    assert!(error.get("detail").is_none(), "{error}");
    assert!(!error["message"].as_str().unwrap_or("").contains("my.dotted"), "{error}");
}
