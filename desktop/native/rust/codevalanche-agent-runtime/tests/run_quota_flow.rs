include!("support/run_runtime.rs");

struct QuotaAi(Arc<std::sync::atomic::AtomicUsize>);
impl NativeAiPort for QuotaAi {
    fn metadata(&self, _: &AgentContext, _: &MetadataQuery) -> AgentResult<ModelFacts> {
        panic!("quota fixture cannot discover models")
    }
    fn acquire(&self, _: &AgentContext, request: &AcquireModel) -> AgentResult<ModelAdmission> {
        assert_eq!(
            request.provider_request["capabilityId"],
            "external_agent.run"
        );
        self.0.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        Ok(ModelAdmission::QuotaPaused(
            json!({"provider":"fixture-provider","modelId":"fixture-model","authRoute":"subscription","observedAt":"2026-10-29T13:00:00.000Z","resetAt":null,"rateLimitType":null,"promptAccepted":false,"partialOutput":false,"exactContinuationHandle":null,"continuity":null}),
        ))
    }
}
#[test]
fn unavailable_exact_request_creates_signed_ambiguous_pause_and_never_redispatches() {
    let (_temp, mut rt, ctx, run, _log) = execution_fixture(Arc::new(CompletedActor), false);
    let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    Arc::get_mut(&mut rt)
        .expect("fixture runtime not yet shared")
        .services
        .ai = Arc::new(QuotaAi(calls.clone()));
    rt.execute(&ctx, &run).unwrap();
    let status = wait_settled(&rt, &ctx, &run);
    assert!(status.publication_error.is_none(), "{status:?}");
    let pause = status.quota_pause.unwrap();
    assert_eq!(pause["status"], "ambiguous");
    assert_eq!(pause["resumePolicy"], "user_review_required");
    let state = rt.state(&ctx, &run).unwrap().try_value().unwrap();
    assert_eq!(state["status"], "running");
    assert_eq!(state["toolCalls"][0]["status"], "resolved");
    let scope = rt
        .services
        .conversations
        .read_scope(
            &ctx,
            "workspace_fixture",
            Some("conversation_fixture"),
            None,
        )
        .unwrap();
    let request = json!({"format":"codevalanche-desktop-agent-run-quota-request/v1","workspaceId":scope.workspace_id,"workspaceRoot":scope.workspace_root,"runId":run,"action":"run_next_actions"});
    let signed = rt
        .services
        .quota
        .inspect(&ctx, &scope, &run, &request)
        .unwrap()
        .unwrap();
    assert_eq!(signed["checkpointId"], pause["checkpointId"]);
    assert_eq!(signed["lifecycle"]["state"], "ambiguous");
    rt.execute(&ctx, &run).unwrap();
    assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst), 1);
}
