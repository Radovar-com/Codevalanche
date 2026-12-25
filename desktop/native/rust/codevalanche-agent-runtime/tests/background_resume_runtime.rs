// L3: the whole lifecycle of a run parked on a usage limit, driven only by
// the background sweep: it pauses, the sweep finds it and is declined while the
// reset has not come (no provider call), then resumes it after the reset and
// the run finishes. Node's equivalent is the beat's
// `sweepCodevalancheDesktopResumableRuns` over
// `executeCodevalancheDesktopAgentRunWithSubscriptionQuota`.
include!("support/run_runtime.rs");
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

const RESET: &str = "2026-10-28T18:00:00.000Z";

/// Pauses on the usage limit until `ready`, then admits like the fixture.
struct PausingAi {
    ready: Arc<AtomicBool>,
    acquired: Arc<AtomicUsize>,
    inner: Arc<dyn NativeAiPort>,
}
/// The admitted model names the connection the run asked for, as the catalog
/// row does: a resume on any other account is refused.
struct SameConnection {
    facts: ModelFacts,
    inner: Arc<dyn ModelReservation>,
}
impl ModelReservation for SameConnection {
    fn facts(&self) -> &ModelFacts { &self.facts }
    fn assert_current(&self) -> AgentResult<()> { self.inner.assert_current() }
    fn launch_material(&self, args: &[String]) -> AgentResult<LaunchMaterial> { self.inner.launch_material(args) }
}
impl NativeAiPort for PausingAi {
    fn metadata(&self, ctx: &AgentContext, query: &MetadataQuery) -> AgentResult<ModelFacts> {
        self.inner.metadata(ctx, query)
    }
    fn acquire(&self, ctx: &AgentContext, request: &AcquireModel) -> AgentResult<ModelAdmission> {
        self.acquired.fetch_add(1, Ordering::SeqCst);
        if self.ready.load(Ordering::SeqCst) {
            return Ok(match self.inner.acquire(ctx, request)? {
                ModelAdmission::Ready(inner) => {
                    let mut facts = inner.facts().clone();
                    facts.connection = json!({"connectionId": request.choice.connection_id, "driverId": request.choice.driver_id});
                    ModelAdmission::Ready(Arc::new(SameConnection { facts, inner }))
                }
                other => other,
            });
        }
        Ok(ModelAdmission::QuotaPaused(json!({
            "quota": {"provider":request.choice.driver_id,"modelId":"claude:fixture","authRoute":"claude_subscription","observedAt":"2026-10-28T13:00:00.000Z","resetAt":RESET,"rateLimitType":"five_hour","promptAccepted":false,"partialOutput":false,"exactContinuationHandle":null,"continuity":null},
            "providerRequest": {"modelId":"claude:fixture","prompt":"Original model prompt","systemInstruction":null,"responseFormat":"text","jsonSchema":null,"reasoningEffort":null,"temperature":null,"maxOutputTokens":null}
        })))
    }
}
struct SameMark;
impl quota::QuotaEffectMark for SameMark {
    fn assess(&self) -> AgentResult<(Value, Value)> {
        let mark = json!({"status":"available","sha256":"b".repeat(64),"fileCount":1,"totalBytes":1});
        Ok((mark.clone(), mark))
    }
}
/// The checkpoint roots of the fixture; readiness says "not yet" until `ready`.
struct ResetOwner {
    root: std::path::PathBuf,
    ready: Arc<AtomicBool>,
    decline: &'static str,
}
impl quota::QuotaNativeOwner for ResetOwner {
    fn roots(&self, _: &AgentContext, _: &RunScope, _: &str) -> AgentResult<quota::QuotaRoots> {
        Ok(quota::QuotaRoots { metadata_root: self.root.join(".creator"), authority_root: self.root.join("quota-authority") })
    }
    fn watermark(&self, _: &AgentContext, _: &RunScope) -> AgentResult<Box<dyn quota::QuotaEffectMark>> {
        Ok(Box::new(SameMark))
    }
    fn readiness(&self, _: &AgentContext, _: &RunScope, _: &Value) -> AgentResult<Value> {
        if !self.ready.load(Ordering::SeqCst) {
            return Err(AgentError::new(
                409,
                self.decline,
                self.decline,
            ));
        }
        let evidence = json!("fixture-reset-evidence");
        let digest = codevalanche_agent_control::sha256_text(&codevalanche_agent_control::canonical_json(&evidence));
        Ok(json!({"format":"codevalanche-workspace-subscription-quota-readiness/v1","provider":"opaque","modelId":"claude:fixture","authRoute":"claude_subscription","subscriptionIdentitySha256":"a".repeat(64),"status":"ready","observedAt":"2026-10-29T00:00:00.000Z","resetAt":RESET,"evidence":evidence,"evidenceSha256":digest}))
    }
}

/// The fixture's conversations, scoped to its tenant as FN-4's registry is:
/// another tenant's session does not resolve the workspace.
struct TenantScoped(Arc<dyn ConversationOwner>);
impl ConversationOwner for TenantScoped {
    fn archive_deletions(&self, c: &AgentContext, s: &RunScope) -> AgentResult<Vec<ArchiveDeletion>> {
        self.0.archive_deletions(c, s)
    }
    fn read_scope(&self, c: &AgentContext, w: &str, id: Option<&str>, key: Option<&str>) -> AgentResult<RunScope> {
        if c.projects.tenant_id != "tenant_fixture" {
            return Err(AgentError::new(404, "workspace_not_found", "Workspace not found."));
        }
        self.0.read_scope(c, w, id, key)
    }
    fn resolve(&self, c: &AgentContext, w: &str, id: Option<&str>, key: Option<&str>) -> AgentResult<RunScope> {
        self.read_scope(c, w, id, key)
    }
    fn persist(&self, c: &AgentContext, w: &TranscriptWrite) -> AgentResult<()> {
        self.0.persist(c, w)
    }
}

type Parked = (tempfile::TempDir, Arc<NativeRuntime>, AgentContext, String, Arc<AtomicBool>, Arc<AtomicUsize>);

fn parked() -> Parked {
    parked_with_readiness_decline("workspace_subscription_quota_readiness_reset_not_reached")
}

fn parked_with_readiness_decline(decline: &'static str) -> Parked {
    let (temp, mut rt, ctx, run, _) = execution_fixture(Arc::new(CompletedActor), false);
    let ready = Arc::new(AtomicBool::new(false));
    let acquired = Arc::new(AtomicUsize::new(0));
    {
        let services = &mut Arc::get_mut(&mut rt).unwrap().services;
        services.conversations = Arc::new(TenantScoped(services.conversations.clone()));
        services.ai = Arc::new(PausingAi { ready: ready.clone(), acquired: acquired.clone(), inner: services.ai.clone() });
        services.quota = Arc::new(quota::QuotaService::new(Arc::new(ResetOwner { root: temp.path().into(), ready: ready.clone(), decline })));
    }
    rt.execute(&ctx, &run).unwrap();
    let status = wait_settled(&rt, &ctx, &run);
    let pause = status.quota_pause.clone().unwrap_or_else(|| panic!("the run paused on its usage limit: {:?} {:?} {}", status.quota_pause_error, status.publication_error, rt.state(&ctx, &run).unwrap().try_value().unwrap()));
    assert_eq!(pause["resetAt"], RESET, "{pause}");
    assert_eq!(rt.state(&ctx, &run).unwrap().try_value().unwrap()["status"], "running");
    (temp, rt, ctx, run, ready, acquired)
}

#[test]
fn the_sweep_declines_before_the_reset_and_resumes_the_run_after_it() {
    let (_temp, rt, ctx, run, ready, acquired) = parked();
    let before = acquired.load(Ordering::SeqCst);
    let (survey, _) = rt.survey_resumable_runs().unwrap();
    assert_eq!(survey.candidates.iter().map(|c| c.run_id.as_str()).collect::<Vec<_>>(), vec![run.as_str()]);

    // Before the reset: declined by the checkpoint gate, no provider attempt.
    let report = rt.sweep_resumable_runs(&ctx).to_json();
    assert_eq!(report["attempts"].as_array().unwrap().len(), 1, "{report}");
    assert_eq!(report["attempts"][0]["error"], "workspace_subscription_quota_readiness_reset_not_reached", "{report}");
    assert_eq!(report["attempts"][0]["resumed"], false);
    assert_eq!(acquired.load(Ordering::SeqCst), before, "a declined resume never reaches the provider");
    assert_eq!(rt.state(&ctx, &run).unwrap().try_value().unwrap()["status"], "running");

    // After the reset: claimed and driven to its end with no window involved.
    ready.store(true, Ordering::SeqCst);
    let report = rt.sweep_resumable_runs(&ctx).to_json();
    assert_eq!(report["attempts"][0]["pending"], true, "{report}");
    let status = wait_settled(&rt, &ctx, &run);
    assert!(status.quota_pause_error.is_none(), "{:?}", status.quota_pause_error);
    let state = rt.state(&ctx, &run).unwrap().try_value().unwrap();
    assert_eq!(state["status"], "finished", "{state}");
    assert!(acquired.load(Ordering::SeqCst) > before);

    // Nothing is parked any more.
    let report = rt.sweep_resumable_runs(&ctx).to_json();
    assert_eq!(report["candidates"], 0, "{report}");
}

#[test]
fn a_reset_without_fresh_readiness_leaves_the_checkpoint_and_provider_untouched() {
    let unavailable = "workspace_subscription_quota_readiness_subscription_unavailable";
    let (_temp, runtime, ctx, run, _, acquired) = parked_with_readiness_decline(unavailable);
    let checkpoint = runtime.execution_status(&ctx, &run).unwrap().quota_pause.unwrap();
    let before = acquired.load(Ordering::SeqCst);
    let events_before = runtime.store.read_run(&run).unwrap();

    let report = runtime.sweep_resumable_runs(&ctx).to_json();
    assert_eq!(report["attempts"].as_array().unwrap().len(), 1, "{report}");
    assert_eq!(report["attempts"][0]["error"], unavailable);
    assert_eq!(report["attempts"][0]["resumed"], false);
    assert_eq!(acquired.load(Ordering::SeqCst), before);
    let after = runtime.execution_status(&ctx, &run).unwrap().quota_pause.unwrap();
    assert_eq!(after["checkpointId"], checkpoint["checkpointId"]);
    assert_eq!(after["status"], "paused_quota");
    assert_eq!(runtime.store.read_run(&run).unwrap(), events_before);
}

#[test]
fn another_tenants_session_never_resumes_the_run() {
    let (_temp, rt, ctx, run, ready, acquired) = parked();
    ready.store(true, Ordering::SeqCst);
    let before = acquired.load(Ordering::SeqCst);
    let mut other = ctx.clone();
    other.projects.owner_id = "someone-else".into();
    other.projects.tenant_id = "tenant_other".into();
    let report = rt.sweep_resumable_runs(&other).to_json();
    assert_eq!(report["skippedForeignTenant"], 1, "{report}");
    assert_eq!(report["attempts"], json!([]));
    assert_eq!(acquired.load(Ordering::SeqCst), before);
    assert_eq!(rt.state(&ctx, &run).unwrap().try_value().unwrap()["status"], "running");

    let mut missing = ctx.clone();
    missing.projects.owner_id = String::new();
    assert_eq!(rt.sweep_resumable_runs(&missing).to_json()["refusal"], "tenant_session_missing");
}

/// L3b: one beat visits every tenant as the scheduler identity; only the
/// run's own tenant resumes it.
#[test]
fn the_tenant_pass_resumes_a_run_only_under_its_own_tenant() {
    let (_temp, rt, ctx, run, ready, _acquired) = parked();
    ready.store(true, Ordering::SeqCst);
    let reports = rt.sweep_tenants(&ctx.projects, &["tenant_other".to_owned(), "tenant_fixture".to_owned()]);
    let reports: Vec<(String, Value)> = reports.into_iter().map(|(tenant, report)| (tenant, report.to_json())).collect();
    assert_eq!(reports.len(), 2);
    assert_eq!(reports[0].0, "tenant_other");
    assert_eq!(reports[0].1["skippedForeignTenant"], 1, "{}", reports[0].1);
    assert_eq!(reports[1].0, "tenant_fixture");
    assert_eq!(reports[1].1["attempts"][0]["pending"], true, "{}", reports[1].1);
    let status = wait_settled(&rt, &ctx, &run);
    assert!(status.quota_pause_error.is_none());
    assert_eq!(rt.state(&ctx, &run).unwrap().try_value().unwrap()["status"], "finished");
    // Inside the startup window the guarded pass visits nobody.
    assert!(rt.sweep_scheduler_tenants(&ctx.projects).is_empty());
}

/// F04-D7: the limit of a turn the owner started resets while the project is
/// paused (or its agent stopped): it stays parked, and goes on after that.
#[test]
fn f04_a_reset_during_the_owners_pause_resumes_the_run_only_after_it() {
    let (_temp, rt, ctx, run, ready, acquired) = parked();
    let state = rt.state(&ctx, &run).unwrap().try_value().unwrap();
    let place = (state["workspace"]["id"].as_str().unwrap().to_owned(), state["workspace"]["conversationId"].as_str().unwrap().to_owned());
    let paused = Arc::new(AtomicBool::new(true));
    let hold = paused.clone();
    rt.set_automatic_hold(Box::new(move |workspace, conversation| Some(hold.load(Ordering::SeqCst) && (workspace, conversation) == (place.0.as_str(), place.1.as_str()))));
    ready.store(true, Ordering::SeqCst);
    let before = acquired.load(Ordering::SeqCst);
    let events = rt.store.read_run(&run).unwrap();
    for _ in 0..2 {
        let report = rt.sweep_resumable_runs(&ctx).to_json();
        assert_eq!((&report["skippedHeld"], &report["attempts"]), (&json!(1), &json!([])), "{report}");
    }
    // Opening the chat asks for the resume of the run itself.
    rt.execute(&ctx, &run).unwrap();
    let status = rt.execution_status(&ctx, &run).unwrap();
    assert_eq!((status.running, status.quota_pause.unwrap()["status"].clone()), (false, json!("paused_quota")));
    assert_eq!(acquired.load(Ordering::SeqCst), before);
    assert_eq!(rt.store.read_run(&run).unwrap(), events, "the checkpoint is untouched");

    paused.store(false, Ordering::SeqCst);
    let report = rt.sweep_resumable_runs(&ctx).to_json();
    assert_eq!(report["attempts"][0]["pending"], true, "{report}");
    wait_settled(&rt, &ctx, &run);
    assert_eq!(rt.state(&ctx, &run).unwrap().try_value().unwrap()["status"], "finished");
}

/// The limit of an automation's run resets while another automation works in the same
/// folder: the run stays parked until that one ends, and then works alone too.
#[test]
fn a_reset_while_another_automation_works_in_the_folder_resumes_the_run_only_after_it() {
    use codevalanche_agent_runtime::runtime::answer_turn::{AnswerTurn, AnswerTurns};
    struct Folder(Arc<AtomicBool>, Arc<Mutex<Vec<(String, bool)>>>);
    impl AnswerTurns for Folder {
        fn arrives(&self, _: &str, _: &str, _: &Value) -> AnswerTurn {
            if self.0.load(Ordering::SeqCst) { AnswerTurn::Waits } else { AnswerTurn::Goes }
        }
        fn done(&self, run_id: &str, _: &str, works: bool) {
            self.1.lock().unwrap().push((run_id.to_owned(), works));
        }
        fn keeps(&self, _: &str) -> bool {
            false
        }
    }
    let (_temp, rt, ctx, run, ready, acquired) = parked();
    let (busy, told) = (Arc::new(AtomicBool::new(true)), Arc::new(Mutex::new(vec![])));
    rt.set_answer_turns(Box::new(Folder(busy.clone(), told.clone())));
    ready.store(true, Ordering::SeqCst);
    let before = acquired.load(Ordering::SeqCst);
    let report = rt.sweep_resumable_runs(&ctx).to_json();
    assert_eq!((&report["skippedHeld"], &report["attempts"]), (&json!(1), &json!([])), "{report}");
    assert_eq!(acquired.load(Ordering::SeqCst), before);
    assert_eq!(std::mem::take(&mut *told.lock().unwrap()), [(run.clone(), false)], "it holds back nobody meanwhile");

    busy.store(false, Ordering::SeqCst);
    let report = rt.sweep_resumable_runs(&ctx).to_json();
    assert_eq!(report["attempts"][0]["pending"], true, "{report}");
    wait_settled(&rt, &ctx, &run);
    assert_eq!(rt.state(&ctx, &run).unwrap().try_value().unwrap()["status"], "finished");
    assert_eq!(*told.lock().unwrap(), [(run, true)]);
}
