// POST /api/codevalanche-desktop/agent/runs against the retained Node route
// (scripts/fn3/runs-start-oracle.mts): every refusal byte for byte, and for
// every admitted start the payload the route hands to admission, the run it
// binds and the prompt it persists.
include!("support/run_runtime.rs");
use codevalanche_agent_runtime::{
    http::{
        response::AgentResponse,
        runs::{
            admission_receipt::derive_conversation_id,
            recovery_attempts as attempts,
            service::RunsService,
            start::{RunStartConversations, StartOwners},
        },
        AgentRequest, RequestLease,
    },
    runtime::operations,
    workspace::BodyState,
};
use std::sync::atomic::AtomicBool;

const RUNS: &str = "/api/codevalanche-desktop/agent/runs";
struct Lease;
impl RequestLease for Lease {
    fn assert_current(&self) -> AgentResult<()> {
        Ok(())
    }
}
fn node() -> Value {
    serde_json::from_str(include_str!("../../../../../tests/fixtures/fn3-agent-runtime/runs-start-node.json")).unwrap()
}

/// FN4's conversation store, as the incumbent creates a first prompt's.
struct Conversations(Mutex<Vec<(String, Option<String>)>>);
impl RunStartConversations for Conversations {
    fn create(&self, _: &AgentContext, workspace: &str, key: Option<&str>) -> AgentResult<String> {
        self.0.lock().unwrap().push((workspace.into(), key.map(str::to_owned)));
        Ok(match key {
            Some(key) => derive_conversation_id(workspace, key),
            None => format!("cwc_{}", self.0.lock().unwrap().len()),
        })
    }
}
/// The native queue owner refusing a start, as its claim contention does.
struct RefusingQueue(&'static str);
impl RunQueue for RefusingQueue {
    fn assert_admissible(&self, _: &AgentContext, _: &RunScope, _: &Value) -> AgentResult<()> {
        Err(AgentError::new(409, self.0, self.0))
    }
    fn pause(&self, _: &AgentContext, _: &RunScope) -> AgentResult<()> {
        Ok(())
    }
    fn wake(&self, _: &RunScope) {}
}
/// A conversation store that refuses the accepted prompt's write.
struct RefusingPrompt(Arc<Owners>);
impl ConversationOwner for RefusingPrompt {
    fn archive_deletions(&self, c: &AgentContext, s: &RunScope) -> AgentResult<Vec<ArchiveDeletion>> {
        self.0.archive_deletions(c, s)
    }
    fn read_scope(&self, c: &AgentContext, w: &str, id: Option<&str>, key: Option<&str>) -> AgentResult<RunScope> {
        self.0.read_scope(c, w, id, key)
    }
    fn resolve(&self, c: &AgentContext, w: &str, id: Option<&str>, key: Option<&str>) -> AgentResult<RunScope> {
        self.0.resolve(c, w, id, key)
    }
    fn persist(&self, _: &AgentContext, _: &TranscriptWrite) -> AgentResult<()> {
        Err(AgentError::new(500, "fixture_prompt_refused", "fixture_prompt_refused"))
    }
}

/// The run host binding the run id admission allocated (the shared fixture
/// host names one fixed run).
struct EchoHost(Arc<Owners>);
impl NativeRunHost for EchoHost {
    fn retained_handoff(
        &self,
        c: &AgentContext,
        a: &dyn RunReservation,
        b: &dyn RunReservation,
    ) -> AgentResult<Box<dyn codevalanche_agent_runtime::actors::parked::RetainedHandoffAuthority>> {
        self.0.retained_handoff(c, a, b)
    }
    fn lock_admission(&self, c: &AgentContext, s: &RunScope) -> AgentResult<Box<dyn AdmissionGuard>> {
        self.0.lock_admission(c, s)
    }
    fn reserve(&self, c: &AgentContext, r: &AdmissionRequest) -> AgentResult<Arc<dyn RunReservation>> {
        self.0.log.lock().unwrap().push(format!("by-owner:{}", r.by_owner));
        let reserved = self.0.reserve(c, r)?;
        let mut binding = reserved.binding();
        binding["runId"] = json!(r.requested_run_id.as_deref().unwrap_or(&r.run_id));
        if r.requested_run_id.is_some() {
            binding["origin"] = json!("queue");
        }
        Ok(Arc::new(Reservation { binding }))
    }
    fn recover(&self, _: &AgentContext, _: &RunScope, _: &Value) -> AgentResult<Arc<dyn RunReservation>> {
        Err(AgentError::new(503, "fn3_reservation_not_owned", "fn3_reservation_not_owned"))
    }
    fn renew_unstarted_queue_reservation(
        &self, _: &AgentContext, request: &AdmissionRequest, binding: &Value,
    ) -> AgentResult<Arc<dyn RunReservation>> {
        assert_eq!(binding["runId"], request.run_id);
        assert_eq!(request.requested_run_id.as_deref(), Some(request.run_id.as_str()));
        assert_eq!(binding["admissionRequestId"], request.admission_request_id);
        assert_eq!(binding["requestSha256"], request.request_sha256);
        self.0.log.lock().unwrap().push(format!("renew-queue:{}", request.run_id));
        Ok(Arc::new(Reservation { binding: binding.clone() }))
    }
}

struct Fixture {
    _temp: tempfile::TempDir,
    base: tempfile::TempDir,
    runtime: Arc<NativeRuntime>,
    ctx: AgentContext,
    log: Arc<Mutex<Vec<String>>>,
    owners: Arc<Owners>,
    conversations: Arc<Conversations>,
    workspace_id: String,
    root: String,
    foreign_root: String,
}
fn fixture() -> Fixture {
    let (temp, mut runtime, _, _, log) = execution_fixture(Arc::new(CompletedActor), false);
    let base = tempfile::tempdir_in(std::env::var_os("FN3_TEST_ROOT").unwrap()).unwrap();
    let projects = |tenant: &str, owner: &str| codevalanche_projects::ProjectsContext {
        storage_root: base.path().join("projects"),
        profile_dir: base.path().join("profile"),
        home_dir: base.path().join("home"),
        tenant_id: tenant.into(),
        owner_id: owner.into(),
        now: "2026-10-29T10:00:00.000Z".into(),
        authorization: None,
    };
    let ours = projects("tenant_fixture", "fixture-user");
    let made = codevalanche_projects::registry::handle(&ours, "POST", None, &Default::default(), &json!({"name":"start"})).unwrap();
    let theirs = projects("tenant_foreign", "stranger");
    let foreign = codevalanche_projects::registry::handle(&theirs, "POST", None, &Default::default(), &json!({"name":"foreign"})).unwrap();
    let root = made["workspace"]["rootDir"].as_str().unwrap().to_owned();
    let owners = Arc::new(Owners { log: log.clone(), root: root.clone().into() });
    Arc::get_mut(&mut runtime).unwrap().services.quota = Arc::new(quota::QuotaService::new(owners.clone()));
    Arc::get_mut(&mut runtime).unwrap().services.conversations = owners.clone();
    Arc::get_mut(&mut runtime).unwrap().services.host = Arc::new(EchoHost(owners.clone()));
    std::fs::create_dir_all(base.path().join("unregistered-folder")).unwrap();
    Fixture {
        _temp: temp,
        runtime,
        ctx: AgentContext { projects: ours, request_id: "fixture".into(), now: "2026-10-29T10:00:00.000Z".into() },
        log,
        owners,
        conversations: Arc::new(Conversations(Mutex::new(vec![]))),
        workspace_id: made["workspace"]["id"].as_str().unwrap().to_owned(),
        root,
        foreign_root: foreign["workspace"]["rootDir"].as_str().unwrap().to_owned(),
        base,
    }
}
impl Fixture {
    fn real(&self, value: &Value) -> Value {
        fn replace(value: &Value, tokens: &[(&str, &str)]) -> Value {
            match value {
                Value::String(text) => Value::String(tokens.iter().fold(text.clone(), |text, (from, to)| text.replace(*from, *to))),
                Value::Array(values) => Value::Array(values.iter().map(|value| replace(value, tokens)).collect()),
                Value::Object(values) => Value::Object(values.iter().map(|(key, value)| (key.clone(), replace(value, tokens))).collect()),
                other => other.clone(),
            }
        }
        let unregistered = self.base.path().join("unregistered-folder");
        let missing = self.base.path().join("missing-folder");
        // Substitute string values, never serialized JSON: native Windows
        // separators must be escaped by serde rather than becoming JSON escapes.
        replace(value, &[
            ("<FOREIGN_ROOT>", &self.foreign_root),
            ("<UNREGISTERED>", unregistered.to_str().unwrap()),
            ("<MISSING>", missing.to_str().unwrap()),
            ("<ROOT>", &self.root),
            ("<WS>", &self.workspace_id),
        ])
    }
    fn service(&self) -> RunsService {
        RunsService::new(self.runtime.clone()).with_start(Arc::new(StartOwners {
            conversations: Some(self.conversations.clone()),
            queue_binding: None,
            queue_owner: None,
        }))
    }
    fn post(&self, service: &RunsService, body: BodyState) -> Option<AgentResponse> {
        service.dispatch(
            &self.ctx,
            &AgentRequest {
                method: "POST".into(),
                path: RUNS.into(),
                query: Default::default(),
                query_pairs: vec![],
                headers: Default::default(),
                body,
                cancelled: Arc::new(AtomicBool::new(false)),
            },
            &Lease,
        )
    }
    fn start_event(&self, run: &str) -> Value {
        self.runtime.store.read_run(run).unwrap()[0].clone()
    }
}
struct CountedActor(Arc<std::sync::atomic::AtomicUsize>);
impl ActorFactory for CountedActor {
    fn start(&self, resources: ActorResources, plan: NativeActorPlan) -> AgentResult<RunningActor> {
        self.0.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        CompletedActor.start(resources, plan)
    }
}

#[test]
fn retrying_the_same_admission_executes_the_message_once() {
    let mut f = fixture();
    let starts = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let runtime = Arc::get_mut(&mut f.runtime).unwrap();
    runtime.services.actors = Arc::new(CountedActor(starts.clone()));
    runtime.services.quota = Arc::new(quota::QuotaService::new(f.owners.clone()));
    let service = f.service();

    let send = |request_id: &str| {
        let body = json!({
            "id": request_id,
            "admissionKey": "one-message",
            "goal": "Do work",
            "workspace": {"id": f.workspace_id, "rootRef": format!("local:{}", f.root), "conversationId": "conv_retry"}
        });
        let (status, _, admitted) = answer(&f.post(&service, BodyState::Json(body)).unwrap());
        assert_eq!(status, 200, "{admitted}");
        let run = admitted["runId"].as_str().unwrap().to_owned();
        let state = f.runtime.state(&f.ctx, &run).unwrap().try_value().unwrap();
        if state["toolCalls"].as_array().unwrap().is_empty() {
            f.runtime
                .request_tool(
                    &f.ctx,
                    &run,
                    &json!({
                        "capabilityId": "external_agent.run",
                        "providerId": "external-agent",
                        "toolInput": {
                            "prompt": "Do work",
                            "modelChoice": {"connectionId": "fixture", "driverId": "opaque", "modelId": "opaque", "harnessId": "claude-code"}
                        }
                    }),
                )
                .unwrap();
        }
        f.runtime.execute(&f.ctx, &run).unwrap();
        let execution = wait_settled(&f.runtime, &f.ctx, &run);
        assert!(execution.publication_error.is_none(), "{execution:?}");
        assert_eq!(f.runtime.state(&f.ctx, &run).unwrap().try_value().unwrap()["status"], "finished");
        run
    };

    let original = send("first-delivery");
    let retried = send("second-delivery");
    assert_eq!(
        starts.load(std::sync::atomic::Ordering::SeqCst),
        1,
        "retrying one admission must start its agent exactly once"
    );
    assert_eq!(original, retried, "retry returns the run already executed");
}

fn body_of(case: &Value, f: &Fixture) -> BodyState {
    match case["raw"].as_str() {
        Some(raw) => match serde_json::from_str::<Value>(raw) {
            Ok(value) => BodyState::Json(value),
            Err(_) => BodyState::Malformed,
        },
        None => BodyState::Json(f.real(&case["body"])),
    }
}
fn answer(response: &AgentResponse) -> (u16, Option<String>, Value) {
    (
        response.status,
        response.headers.get("cache-control").cloned(),
        serde_json::from_slice(&response.body).unwrap(),
    )
}
fn case<'a>(f: &'a Value, label: &str) -> &'a Value {
    f["results"].as_array().unwrap().iter().find(|c| c["label"] == label).unwrap()
}
fn write_attempt(f: &Fixture, oracle: &Value, patch: Value) {
    let old = oracle["recovery"]["oldRunId"].as_str().unwrap();
    let scope = attempts::AttemptScope {
        tenant_id: "tenant_fixture".into(),
        workspace_id: f.workspace_id.clone(),
        old_run_id: old.into(),
        workspace_root: f.root.clone(),
        metadata_root: attempts::metadata_root_for(&f.ctx, &f.workspace_id, &f.root),
    };
    let mut attempt = json!({"format":"codevalanche.recovery.attempt.v1","tenantId":"tenant_fixture","workspaceId":f.workspace_id,"oldRunId":old,"actorId":"fixture-user","attemptKey":oracle["recovery"]["attemptKey"],"decision":"continue","displayPrompt":"Continue where you left off.","requestedAt":"2026-10-29T10:00:00.000Z","phase":"admitting","targetRunId":null,"stopRequestedAt":null,"createdAt":"2026-10-29T10:00:00.000Z","updatedAt":"2026-10-29T10:00:00.000Z","terminalAt":null});
    for (k, v) in patch.as_object().unwrap() {
        attempt[k] = v.clone();
    }
    attempts::with_attempt(&f.ctx, &scope, |a| a.write(&attempt)).unwrap();
}

#[test]
fn a_recovery_admission_passes_only_the_attempt_its_key_names() {
    let oracle = node();
    let f = fixture();
    let service = f.service();
    let reserved = f.log.lock().unwrap().len();
    let refused = |label: &str| {
        let c = case(&oracle, label);
        assert_eq!(answer(&f.post(&service, body_of(c, &f)).unwrap()), (409, Some("no-store, max-age=0".into()), f.real(&c["response"])), "{label}");
    };
    refused("recovery_no_attempt");
    write_attempt(&f, &oracle, json!({"stopRequestedAt":"2026-10-29T10:00:00.000Z"}));
    refused("recovery_attempt_stopped");
    write_attempt(&f, &oracle, json!({"decision":"repeat"}));
    refused("recovery_attempt_other_key");
    assert!(!f.log.lock().unwrap()[reserved..].iter().any(|l| l == "reserve"));
    write_attempt(&f, &oracle, json!({}));
    for label in ["recovery_attempt_matches", "recovery_no_conversation"] {
        let c = case(&oracle, label);
        let (status, _, body) = answer(&f.post(&service, body_of(c, &f)).unwrap());
        assert_eq!((status, body["ok"].clone()), (200, json!(true)), "{label}: {body}");
        let start = f.start_event(body["runId"].as_str().unwrap());
        let expected = f.real(&c["admission"]["payload"]["workspace"]);
        assert_eq!(start["payload"]["workspace"]["id"], expected["id"]);
        assert_eq!(start["payload"]["workspace"]["rootRef"], expected["rootRef"]);
        // A recovery start keeps the scope it continues: no conversation is made.
        assert!(f.conversations.0.lock().unwrap().is_empty());
    }
}

fn interrupt(rt: &NativeRuntime, run: &str) {
    let events = rt.store.read_run(run).unwrap();
    let tool = events.iter().find(|e| e["kind"] == "tool.requested").unwrap()["payload"].clone();
    let ids = json!({"toolCallId":tool["toolCallId"],"capabilityId":tool["capabilityId"],"providerId":tool["providerId"]});
    let owner = tool["operation"]["ownerId"].as_str().unwrap().to_owned();
    let instance = tool["operation"]["runtimeInstanceId"].as_str().unwrap().to_owned();
    let append = |kind: &str, payload: &Value, at: &str| {
        operations::append_tool(&rt.store, run, kind, payload, at, &owner, &instance).unwrap();
    };
    append("tool.started", &ids, "2026-10-28T13:00:01.000Z");
    let mut failed = ids.clone();
    failed["error"] = json!({"code":"external_agent_interrupted_by_runtime_restart","message":"Codevalanche restarted while the external agent was running."});
    failed["output"] = json!({"assistantMessage":"REC902_001 REC902_002 "});
    append("tool.failed", &failed, "2026-10-28T13:00:02.000Z");
}

#[test]
fn a_new_run_ends_the_interrupted_run_it_replaces_but_not_others() {
    let f = fixture();
    let workspace = |conversation: &str| json!({"id":f.workspace_id,"rootRef":format!("local:{}", f.root),"conversationId":conversation});
    let interrupted = |conversation: &str, key: &str| {
        let mut earlier = f.ctx.clone();
        earlier.now = "2026-10-28T13:00:00.000Z".into();
        let run = f.runtime.admit(&earlier, &json!({"action":"start_run","admissionKey":key,"workspace":workspace(conversation),"goal":"earlier"})).unwrap().run_id;
        f.runtime.request_tool(&earlier, &run, &json!({"capabilityId":"external_agent.run","providerId":"external-agent","toolInput":{"prompt":"earlier","modelChoice":{"connectionId":"fixture","driverId":"opaque","modelId":"opaque","harnessId":"claude-code"}}})).unwrap();
        interrupt(&f.runtime, &run);
        run
    };
    let here = interrupted("conv_here", "earlier_here");
    let elsewhere = interrupted("conv_elsewhere", "earlier_elsewhere");
    assert_eq!(f.runtime.state(&f.ctx, &here).unwrap().try_value().unwrap()["status"], "interrupted");
    let post = |id: &str| {
        let request = json!({"id":id,"admissionKey":"same-next","goal":"Next","workspace":workspace("conv_here")});
        let (status, _, body) = answer(&f.post(&f.service(), BodyState::Json(request)).unwrap());
        assert_eq!((status, body["ok"].clone()), (200, json!(true)), "{body}");
        body["runId"].clone()
    };
    assert_eq!(post("req_next"), post("req_retry"));
    assert_eq!(f.runtime.state(&f.ctx, &here).unwrap().try_value().unwrap()["status"], "cancelled");
    assert_eq!(f.runtime.state(&f.ctx, &elsewhere).unwrap().try_value().unwrap()["status"], "interrupted");
    // Sending a new prompt implicitly settles the interrupted run. Reopening
    // history must still have its partial answer under that run's own id.
    let log = f.log.lock().unwrap();
    let replies: Vec<_> = log.iter().filter(|line| line.starts_with("persist:assistant:")).collect();
    assert_eq!(replies, [&format!("persist:assistant:desktop-run-assistant:{here}")]);
    assert!(log.iter().any(|line| line == "at:assistant:2026-10-28T13:00:02.000Z"));
    assert_eq!(log.iter().filter(|line| *line == "body:assistant:REC902_001 REC902_002 ").count(), 1);
}

#[test]
fn a_start_that_needs_an_unbound_owner_declines() {
    let oracle = node();
    let f = fixture();
    let bare = RunsService::new(f.runtime.clone());
    // A first prompt needs FN4's conversation store.
    assert!(f.post(&bare, body_of(case(&oracle, "first_prompt_keyed"), &f)).is_none());
    // A named conversation does not.
    let (status, _, _) = answer(&f.post(&bare, body_of(case(&oracle, "named_conversation"), &f)).unwrap());
    assert_eq!(status, 200);
    // A well-formed queued start needs the queue's binding authority.
    let queued = json!({"id":"req_q","goal":"x","engine":{"selectedModelId":"model"},"workspace":{"id":f.workspace_id,"rootRef":format!("local:{}", f.root),"conversationId":"conv_q",
        "queueClaim":{"rowId":"pqr_row","claimantId":"client","claimId":"claim","snapshotSha256":"a".repeat(64)},
        "queueRequest":{"prompt":"x","displayPrompt":"x","submittedAt":"2026-10-29T10:00:00.000Z","modelId":"model","mode":"write","attachmentIds":[]}}});
    assert!(f.post(&bare, BodyState::Json(queued.clone())).is_none());
    // A queued start whose engine does not match its request is refused first.
    let mut other = queued;
    other["engine"]["selectedModelId"] = json!("other-model");
    assert_eq!(answer(&f.post(&bare, BodyState::Json(other)).unwrap()).0, 409);
}

/// The durable prompt queue (worker F's seam), holding one claimed row.
struct FakeQueue {
    verified: bool,
    calls: Mutex<Vec<String>>,
    snapshot: Mutex<Value>,
}
impl codevalanche_agent_runtime::workspace::queue_authority::QueueRunBinding for FakeQueue {
    fn verify(&self, _: &codevalanche_projects::ProjectsContext, _: &Value, conversation: &str, _: &Value, _: &Value) -> codevalanche_projects::ProjectsResult<bool> {
        self.calls.lock().unwrap().push(format!("verify:{conversation}"));
        Ok(self.verified)
    }
    fn snapshot(&self, _: &codevalanche_projects::ProjectsContext, _: &Value, _: &str) -> codevalanche_projects::ProjectsResult<Value> {
        Ok(self.snapshot.lock().unwrap().clone())
    }
    fn start_claim(
        &self,
        ctx: &codevalanche_projects::ProjectsContext,
        manifest: &Value,
        conversation: &str,
        binding: &Value,
        server_run: &str,
        owner: &dyn codevalanche_agent_runtime::workspace::ports::QueueRunOwner,
    ) -> codevalanche_projects::ProjectsResult<Value> {
        self.calls.lock().unwrap().push(format!("start_claim:{server_run}"));
        let scope = codevalanche_agent_runtime::workspace::ports::Scope { ctx, manifest, conversation_id: conversation };
        let row = self.snapshot.lock().unwrap()["claims"][0].clone();
        if !owner.verify_start_binding(&scope, &row, server_run, "desktop_agent")? {
            return Ok(json!({"ok":false,"error":"workspace_prompt_queue_run_binding_mismatch"}));
        }
        let snapshot = json!({"dispatchPaused":false,"claims":[{"rowId":binding["rowId"],"snapshotSha256":binding["snapshotSha256"],"delivery":{"state":"claimed","claimId":binding["claimId"],"claimantId":binding["claimantId"],"startedAt":"2026-10-29T10:00:01.000Z","serverRunId":server_run,"serverRunKind":"desktop_agent"}}]});
        *self.snapshot.lock().unwrap() = snapshot.clone();
        Ok(json!({"ok":true,"snapshot":snapshot}))
    }
}
struct FakeQueueOwner;
struct NoGuard;
impl codevalanche_agent_runtime::workspace::ports::QueueAdmissionGuard for NoGuard {}
impl codevalanche_agent_runtime::workspace::ports::QueueRunOwner for FakeQueueOwner {
    fn admission_guard<'a>(&'a self, _: &codevalanche_agent_runtime::workspace::ports::Scope<'_>) -> codevalanche_projects::ProjectsResult<Box<dyn codevalanche_agent_runtime::workspace::ports::QueueAdmissionGuard + 'a>> {
        Ok(Box::new(NoGuard))
    }
    fn occupied(&self, _: &codevalanche_agent_runtime::workspace::ports::Scope<'_>) -> codevalanche_projects::ProjectsResult<bool> {
        Ok(false)
    }
    fn run_status(&self, _: &codevalanche_agent_runtime::workspace::ports::Scope<'_>, _: &str, _: &str) -> codevalanche_projects::ProjectsResult<codevalanche_agent_runtime::workspace::ports::QueueRunStatus> {
        Ok(codevalanche_agent_runtime::workspace::ports::QueueRunStatus::Unknown)
    }
    fn recovery_evidence(&self, _: &codevalanche_agent_runtime::workspace::ports::Scope<'_>, _: &Value) -> codevalanche_projects::ProjectsResult<codevalanche_agent_runtime::workspace::ports::ClaimRecoveryEvidence> {
        Ok(codevalanche_agent_runtime::workspace::ports::ClaimRecoveryEvidence::Unknown)
    }
    fn verify_start_binding(&self, _: &codevalanche_agent_runtime::workspace::ports::Scope<'_>, _: &Value, _: &str, _: &str) -> codevalanche_projects::ProjectsResult<bool> {
        Ok(false)
    }
    fn wake(&self, _: &codevalanche_agent_runtime::workspace::ports::Scope<'_>) {}
}

#[test]
fn a_queued_start_binds_its_claimed_row_and_adopts_the_run_already_started_for_it() {
    let f = fixture();
    let queue = |verified: bool| Arc::new(FakeQueue { verified, calls: Mutex::new(vec![]), snapshot: Mutex::new(json!({"claims":[]})) });
    let service = |q: &Arc<FakeQueue>| {
        RunsService::new(f.runtime.clone()).with_start(Arc::new(StartOwners {
            conversations: Some(f.conversations.clone()),
            queue_binding: Some(q.clone()),
            queue_owner: Some(Arc::new(FakeQueueOwner)),
        }))
    };
    let binding = json!({"rowId":"pqr_row_1","claimantId":"claimant-a","claimId":"claim-1","snapshotSha256":"a".repeat(64)});
    let request = json!({"prompt":"Queued prompt","displayPrompt":"Queued prompt","submittedAt":"2026-10-29T10:00:00.000Z","modelId":"model-one","mode":"write","attachmentIds":[]});
    let body = |id: &str, model: &str, request: &Value| {
        BodyState::Json(json!({"id":id,"goal":"Queued prompt","acceptedPrompt":"Queued prompt","engine":{"selectedModelId":model},"workspace":{"id":f.workspace_id,"rootRef":format!("local:{}", f.root),"conversationId":"conv_q","queueClaim":binding,"queueRequest":request}}))
    };
    let mismatch = (409, Some("no-store, max-age=0".to_owned()), json!({"ok":false,"error":"workspace_prompt_queue_run_binding_mismatch"}));
    // The engine must be the queued request's: refused before the queue is read.
    let q = queue(true);
    assert_eq!(answer(&f.post(&service(&q), body("req_q0", "model-two", &request)).unwrap()), mismatch);
    assert!(q.calls.lock().unwrap().is_empty());
    // A claim the durable queue does not hold is refused before admission.
    let q = queue(false);
    assert_eq!(answer(&f.post(&service(&q), body("req_q1", "model-one", &request)).unwrap()), mismatch);
    assert_eq!(*q.calls.lock().unwrap(), ["verify:conv_q"]);
    // A held claim admits one run carrying the claim, recorded by start_claim.
    let q = queue(true);
    let (status, cache, started) = answer(&f.post(&service(&q), body("req_q2", "model-one", &request)).unwrap());
    assert_eq!((status, cache.as_deref(), started["ok"].clone()), (200, Some("no-store, max-age=0"), json!(true)), "{started}");
    assert!(started.get("stateSeq").is_none());
    let run = started["runId"].as_str().unwrap().to_owned();
    assert_eq!(*q.calls.lock().unwrap(), ["verify:conv_q".to_owned(), format!("start_claim:{run}")]);
    let first = f.start_event(&run);
    assert_eq!(first["payload"]["workspace"]["queueClaim"], binding);
    assert_eq!(first["payload"]["workspace"]["queueRequest"], request);
    assert_eq!(started["requestId"], "req_q2");
    // The prompt it leaves in the conversation names the row it was.
    assert!(f.log.lock().unwrap().contains(&format!("queue-row:pqr_row_1:desktop-run-user:{run}")));
    // The same row and bytes again adopt that run instead of starting another.
    let runs = f.runtime.store.list_runs_for_wire().unwrap().len();
    let (status, _, again) = answer(&f.post(&service(&q), body("req_q3", "model-one", &request)).unwrap());
    assert_eq!((status, again["runId"].as_str()), (200, Some(run.as_str())), "{again}");
    assert_eq!(f.runtime.store.list_runs_for_wire().unwrap().len(), runs);
    // The same row with other bytes is a conflicting receipt.
    let mut other = request.clone();
    other["displayPrompt"] = json!("Something else");
    let (status, _, conflict) = answer(&f.post(&service(&q), body("req_q4", "model-one", &other)).unwrap());
    assert_eq!((status, conflict), (409, json!({"requestId":"req_q4","ok":false,"error":"workspace_prompt_queue_run_binding_mismatch"})));
}

/// F04: a queued timer or another agent's message is no turn of the owner's:
/// its run carries its own mark, so Missions does not read it as their words.
#[test]
fn f04_an_automatic_queued_row_is_not_admitted_as_the_owners() {
    for (key, mark) in [("enqueue-1", "owner_route"), ("wake:wake_1", "automatic_queue"), ("peer-message:cacc_1", "automatic_queue")] {
        let f = fixture();
        let binding = json!({"rowId":"pqr_row_1","claimantId":"claimant-a","claimId":"claim-1","snapshotSha256":"a".repeat(64)});
        let request = json!({"prompt":"Queued prompt","displayPrompt":"Queued prompt","submittedAt":"2026-10-29T10:00:00.000Z","modelId":"model-one","mode":"write","attachmentIds":[]});
        let q = Arc::new(FakeQueue { verified: true, calls: Mutex::new(vec![]), snapshot: Mutex::new(json!({"claims":[{"rowId":"pqr_row_1","actor":"local-user","idempotencyKey":key}]})) });
        let service = RunsService::new(f.runtime.clone()).with_start(Arc::new(StartOwners {
            conversations: Some(f.conversations.clone()), queue_binding: Some(q), queue_owner: Some(Arc::new(FakeQueueOwner)),
        }));
        let body = json!({"id":"req_f04","goal":"Queued prompt","acceptedPrompt":"Queued prompt","engine":{"selectedModelId":"model-one"},"workspace":{"id":f.workspace_id,"rootRef":format!("local:{}", f.root),"conversationId":"conv_q","queueClaim":binding,"queueRequest":request}});
        let (status, _, started) = answer(&f.post(&service, BodyState::Json(body)).unwrap());
        assert_eq!(status, 200, "{started}");
        assert_eq!(f.start_event(started["runId"].as_str().unwrap())["payload"]["admittedVia"], mark, "{key}");
        // N31: the host is told the same before it grants the run.
        assert!(f.log.lock().unwrap().contains(&format!("by-owner:{}", mark == "owner_route")), "{key}");
    }
}

#[test]
fn the_same_queued_admission_can_request_its_first_tool_after_a_cold_replay() {
    let mut f = fixture();
    let q = Arc::new(FakeQueue { verified: true, calls: Mutex::new(vec![]), snapshot: Mutex::new(json!({"claims":[]})) });
    let service = |runtime: &Arc<NativeRuntime>| {
        RunsService::new(runtime.clone()).with_start(Arc::new(StartOwners {
            conversations: Some(f.conversations.clone()),
            queue_binding: Some(q.clone()),
            queue_owner: Some(Arc::new(FakeQueueOwner)),
        }))
    };
    let binding = json!({"rowId":"pqr_row_cold","claimantId":"backend-prompt-queue","claimId":"claim-cold","snapshotSha256":"a".repeat(64)});
    let request = json!({"prompt":"Queued prompt","displayPrompt":"Queued prompt","submittedAt":"2026-10-29T10:00:00.000Z","modelId":"model-one","mode":"write","attachmentIds":[]});
    let body = json!({"id":"req_cold","goal":"Queued prompt","acceptedPrompt":"Queued prompt","engine":{"selectedModelId":"model-one"},"workspace":{"id":f.workspace_id,"rootRef":format!("local:{}", f.root),"conversationId":"conv_q","queueClaim":binding,"queueRequest":request}});
    let (_, _, first) = answer(&f.post(&service(&f.runtime), BodyState::Json(body.clone())).unwrap());
    let run = first["runId"].as_str().expect("queued Start").to_owned();
    let events = f.runtime.store.read_run(&run).unwrap();
    assert_eq!(events.len(), 1);
    let run_count = f.runtime.store.list_runs_for_wire().unwrap().len();
    let cold = |runtime: Arc<NativeRuntime>| {
        let store = runtime.store.clone();
        let clock = runtime.clock.clone();
        let original = Arc::try_unwrap(runtime).ok().expect("only the fixture owns the old process");
        NativeRuntime::new(store, original.services, clock)
    };
    f.runtime = cold(f.runtime);

    let renewal = format!("renew-queue:{run}");
    let count_renewals = || f.log.lock().unwrap().iter().filter(|event| **event == renewal).count();
    let mut wrong = body.clone();
    wrong["workspace"]["queueClaim"]["claimId"] = json!("different-claim");
    let (_, _, refused) = answer(&f.post(&service(&f.runtime), BodyState::Json(wrong)).unwrap());
    assert_eq!(refused["ok"], false);
    assert_eq!(count_renewals(), 0);

    for _ in 0..2 {
        let (_, _, replay) = answer(&f.post(&service(&f.runtime), BodyState::Json(body.clone())).unwrap());
        assert_eq!(replay["runId"], run);
    }
    assert_eq!(count_renewals(), 1);
    let input = json!({"capabilityId":"external_agent.run","providerId":"external-agent","toolCallId":format!("external_{run}"),"toolInput":{"workspaceRoot":f.root,"prompt":"Queued prompt","selectedModelId":"model-one","mode":"write","submittedAt":"2026-10-29T10:00:00.000Z","displayPrompt":"Queued prompt","attachmentIds":[]}});
    f.runtime.request_tool(&f.ctx, &run, &input).expect("the first external tool is still authorized for this run");
    f.runtime.request_tool(&f.ctx, &run, &input).expect("replaying the tool request is idempotent");
    let events_after = f.runtime.store.read_run(&run).unwrap();
    assert_eq!(events_after[0], events[0]);
    assert_eq!(events_after.iter().filter(|event| event["kind"] == "run.started").count(), 1);
    assert_eq!(events_after.iter().filter(|event| event["kind"] == "tool.requested").count(), 1);
    assert_eq!(f.runtime.store.list_runs_for_wire().unwrap().len(), run_count);

    f.runtime = cold(f.runtime);
    let (_, _, replay) = answer(&f.post(&service(&f.runtime), BodyState::Json(body)).unwrap());
    assert_eq!(replay["runId"], run);
    assert_eq!(count_renewals(), 1, "once a tool exists, a fresh process cannot renew the reservation");
    assert_eq!(f.runtime.store.read_run(&run).unwrap(), events_after);
}

#[test]
fn queued_voice_send_reclaims_the_same_snapshot_with_its_native_default_and_permission() {
    check_queued_send_replay(true);
}

#[test]
fn queued_text_send_reports_the_state_sequence_on_admission_and_replay() {
    check_queued_send_replay(false);
}

fn check_queued_send_replay(voice_turn: bool) {
    let f = fixture();
    let queue = Arc::new(FakeQueue { verified:true, calls:Mutex::new(vec![]),snapshot:Mutex::new(json!({"claims":[]})) });
    let service = RunsService::new(f.runtime.clone()).with_start(Arc::new(StartOwners {
        conversations:Some(f.conversations.clone()), queue_binding:Some(queue), queue_owner:Some(Arc::new(FakeQueueOwner)),
    }));
    let choice = json!({"kind":"agent_default","connectionId":"fixture","driverId":"codex","harnessId":"codex"});
    let spoken = "Review the sample.";
    let effective = if voice_turn {
        codevalanche_agent_runtime::workspace::queue_coalesce::build_voice(spoken)
    } else {
        spoken.to_owned()
    };
    let submitted = "2026-10-29T10:00:00.000Z";
    let tool = json!({"workspaceRoot":f.root,"prompt":effective,"displayPrompt":spoken,
        "mode":"chat","modelChoice":choice,"submittedAt":submitted,"nativePermission":null});
    let admission_key = if voice_turn { "voice-queue" } else { "text-queue" };
    let mut body = json!({"admissionKey":admission_key,"acceptedPrompt":spoken,"engine":{"modelChoice":choice},
        "workspace":{"id":f.workspace_id,"rootRef":format!("local:{}",f.root),"conversationId":"conv_q",
            "queueClaim":{"rowId":"pqr_row_1","claimantId":"first","claimId":"lease-a","snapshotSha256":"a".repeat(64)},
            "queueRequest":{"queuePayloadVersion":2,"nativePermission":null,"prompt":spoken,"displayPrompt":spoken,
                "submittedAt":submitted,"modelChoice":choice,"mode":"chat","attachmentIds":[]}},
        "send":{"voiceTurn":voice_turn,"capabilityId":"external_agent.run","providerId":"external-agent","toolInput":tool}});
    let post = |body:&Value| {
        let (status,_,answer) = answer(&f.post(&service,BodyState::Json(body.clone())).unwrap());
        (status,answer)
    };
    let mut missing_permission = body.clone();
    missing_permission["send"]["toolInput"].as_object_mut().unwrap().remove("nativePermission");
    assert_eq!(post(&missing_permission).0,400);
    let (status,first) = post(&body);
    assert_eq!((status,&first["receipt"]["received"]),(200,&json!(true)),"{first}");
    assert_eq!(first["incidentId"], admission_key);
    let run = first["runId"].as_str().unwrap();
    assert_eq!(f.runtime.received_send(&f.ctx,run).unwrap().unwrap()["toolInput"],tool);
    body["workspace"]["queueClaim"]["claimantId"] = json!("second");
    body["workspace"]["queueClaim"]["claimId"] = json!("lease-b");
    let (status,replay) = post(&body);
    assert_eq!(status,200,"{replay}");
    if voice_turn {
        assert!(first.get("stateSeq").is_none());
        assert!(replay.get("stateSeq").is_none());
    } else {
        let initial_sequence = first["stateSeq"].as_u64().expect("queued text Send state sequence");
        assert!(initial_sequence < first["receipt"]["scheduledSeq"].as_u64().unwrap());
        assert!(replay["stateSeq"].as_u64().unwrap() > initial_sequence);
    }
    let mut expected = first["receipt"].clone();
    for key in ["claimSeq", "deliveredSeq", "terminalSeq"] {
        // A fact can appear while the queued command is replayed.
        if expected[key].is_null() {
            expected[key] = replay["receipt"][key].clone();
        }
    }
    assert!(first["receipt"]["scheduledSeq"].as_u64().is_some());
    assert_eq!(replay["receipt"], expected);
    body["send"]["toolInput"]["prompt"] = json!("Different instructions.");
    assert_eq!(post(&body).0,400);
    assert_eq!(f.runtime.received_send(&f.ctx,run).unwrap().unwrap()["toolInput"],tool);
}

#[test]
fn a_browser_bridge_request_is_left_to_the_incumbent_root_policy() {
    let oracle = node();
    let f = fixture();
    let c = case(&oracle, "named_conversation");
    let mut headers = std::collections::BTreeMap::new();
    headers.insert("X-Browser-Workspace-Policy".to_owned(), "1".to_owned());
    let request = |path: &str, body: BodyState| AgentRequest {
        method: "POST".into(),
        path: path.into(),
        query: Default::default(),
        query_pairs: vec![],
        headers: headers.clone(),
        body,
        cancelled: Arc::new(AtomicBool::new(false)),
    };
    let service = f.service();
    assert!(service.dispatch(&f.ctx, &request(RUNS, body_of(c, &f)), &Lease).is_none());
    let receipt = json!({"admissionKey":"key_named","workspaceRoot":f.root,"conversationId":null});
    assert!(service.dispatch(&f.ctx, &request("/api/codevalanche-desktop/agent/admissions/receipt", BodyState::Json(receipt)), &Lease).is_none());
    assert!(f.runtime.store.list_runs_for_wire().unwrap().len() <= 1, "nothing was admitted");
}

/// Maintainer, 14 Nov 2026 (1.1.69.2): the owner's message while the coordinator
/// was busy with an announcement turn became a run that ended "Blocked · The
/// run ended without producing an answer". The start is now refused before
/// any run exists, with the answer the composer already puts in the queue.
#[test]
fn a_start_while_the_conversation_is_busy_is_answered_as_a_busy_queue_and_starts_no_run() {
    let oracle = node();
    let mut f = fixture();
    Arc::get_mut(&mut f.runtime).unwrap().services.queue = Arc::new(RefusingQueue("conversation_run_already_running"));
    let before = f.runtime.store.list_runs_for_wire().unwrap().len();
    let (status, _, body) = answer(&f.post(&f.service(), body_of(case(&oracle, "named_conversation"), &f)).unwrap());
    assert_eq!(status, 409, "{body}");
    assert_eq!(body["error"], "codevalanche_desktop_conversation_queue_claim_active", "{body}");
    assert_eq!(body["reason"], "conversation_run_already_running");
    assert_eq!(f.runtime.store.list_runs_for_wire().unwrap().len(), before, "no Blocked run is left behind");
}

/// One request over a real loopback socket, answered by `service`.
fn serve_one(listener: &std::net::TcpListener, f: &Fixture, service: &RunsService) -> (u16, Value) {
    use std::io::{BufRead, BufReader, Read, Write};
    let (stream, _) = listener.accept().unwrap();
    let mut reader = BufReader::new(stream.try_clone().unwrap());
    let mut line = String::new();
    reader.read_line(&mut line).unwrap();
    let mut parts = line.split_whitespace();
    let (method, path) = (parts.next().unwrap().to_owned(), parts.next().unwrap().to_owned());
    let mut headers = std::collections::BTreeMap::new();
    loop {
        let mut header = String::new();
        reader.read_line(&mut header).unwrap();
        let header = header.trim_end();
        if header.is_empty() {
            break;
        }
        let (name, value) = header.split_once(':').unwrap();
        headers.insert(name.trim().to_ascii_lowercase(), value.trim().to_owned());
    }
    let mut body = vec![0; headers["content-length"].parse().unwrap()];
    reader.read_exact(&mut body).unwrap();
    let response = service
        .dispatch(
            &f.ctx,
            &AgentRequest {
                method,
                path,
                query: Default::default(),
                query_pairs: vec![],
                headers,
                body: BodyState::Json(serde_json::from_slice(&body).unwrap()),
                cancelled: Arc::new(AtomicBool::new(false)),
            },
            &Lease,
        )
        .unwrap();
    let mut stream = stream;
    // The client may already be gone: the answer is lost, as on a dropped connection.
    let _ = write!(stream, "HTTP/1.1 {} X\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", response.status, response.body.len());
    let _ = stream.write_all(&response.body);
    (response.status, serde_json::from_slice(&response.body).unwrap())
}

/// 17 Dec 2026: a Send carrying a command id, accepted by the engine, whose
/// connection drops before the client reads the answer, then resent with the
/// same id over a new connection: one execution, and the retry reads the
/// answer of that execution.
#[test]
fn a_send_resent_after_its_connection_dropped_runs_once_by_its_command_id() {
    use std::io::{Read, Write};
    let f = fixture();
    let service = f.service();
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    let body = json!({
        "goal": "Do work",
        "workspace": {"id": f.workspace_id, "rootRef": format!("local:{}", f.root), "conversationId": "conv_drop"}
    })
    .to_string();
    let request = format!(
        "POST {RUNS} HTTP/1.1\r\nHost: engine\r\nContent-Type: application/json\r\nX-Codevalanche-Command-Id: cmd_send_drop_1\r\nX-Codevalanche-Command-Scope: device:phone_1\r\nContent-Length: {}\r\n\r\n{body}",
        body.len()
    );
    let runs_before = f.runtime.store.list_runs_for_wire().unwrap().len();

    // First attempt: the engine accepts and executes; the client drops the
    // socket right after sending, so it never sees the reply.
    let mut first = std::net::TcpStream::connect(address).unwrap();
    first.write_all(request.as_bytes()).unwrap();
    first.shutdown(std::net::Shutdown::Both).unwrap();
    drop(first);
    let (accepted_status, accepted) = serve_one(&listener, &f, &service);
    assert_eq!(accepted_status, 200, "{accepted}");

    // The resend, same command id, on a fresh connection.
    let client = std::thread::spawn(move || {
        let mut second = std::net::TcpStream::connect(address).unwrap();
        second.write_all(request.as_bytes()).unwrap();
        let mut reply = String::new();
        second.read_to_string(&mut reply).unwrap();
        reply
    });
    let (retry_status, retry) = serve_one(&listener, &f, &service);
    let reply = client.join().unwrap();
    assert_eq!(retry_status, accepted_status);
    assert_eq!(retry, accepted, "the retry reads the first execution's answer");
    assert!(reply.contains(accepted["runId"].as_str().unwrap()), "the client read the stored answer: {reply}");
    assert_eq!(
        f.runtime.store.list_runs_for_wire().unwrap().len(),
        runs_before + 1,
        "exactly one run for one command"
    );

    // A new user action (a new id) is a new command.
    let other = json!({"goal":"Other","workspace":{"id":f.workspace_id,"rootRef":format!("local:{}", f.root),"conversationId":"conv_drop_other"}});
    let fresh = service
        .dispatch(
            &f.ctx,
            &AgentRequest {
                method: "POST".into(),
                path: RUNS.into(),
                query: Default::default(),
                query_pairs: vec![],
                headers: [("x-codevalanche-command-id".to_owned(), "cmd_send_drop_2".to_owned())].into_iter().collect(),
                body: BodyState::Json(other),
                cancelled: Arc::new(AtomicBool::new(false)),
            },
            &Lease,
        )
        .unwrap();
    assert_eq!(fresh.status, 200);
    assert_ne!(serde_json::from_slice::<Value>(&fresh.body).unwrap()["runId"], accepted["runId"]);
    assert_eq!(f.runtime.store.list_runs_for_wire().unwrap().len(), runs_before + 2);
}
