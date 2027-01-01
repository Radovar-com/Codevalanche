/// How many times a run's conversation scope was read (the run list's cost).
pub static READ_SCOPES: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
use codevalanche_agent_runtime::runtime::*;
use codevalanche_agent_runtime::{
    actors::*, ports::*, AgentContext, AgentError, AgentResult, JournalConfig, RealClock,
    RuntimeStore,
};
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};
struct Owners {
    log: Arc<Mutex<Vec<String>>>,
    root: std::path::PathBuf,
}
impl accepted_material::ImageSupportOwner for Owners {
    fn supports_images(
        &self,
        _: &AgentContext,
        _: &ModelFacts,
    ) -> AgentResult<accepted_material::ImageSupport> {
        Ok(accepted_material::ImageSupport::Unknown)
    }
}
struct UnavailableFixtureMark;
impl quota::QuotaEffectMark for UnavailableFixtureMark {
    fn assess(&self) -> AgentResult<(Value, Value)> {
        Ok((
            json!({"status":"unavailable","reason":"fixture_effect_evidence_unavailable"}),
            json!({"status":"unavailable","reason":"fixture_effect_evidence_unavailable"}),
        ))
    }
}
impl quota::QuotaNativeOwner for Owners {
    fn roots(
        &self,
        ctx: &AgentContext,
        scope: &RunScope,
        _: &str,
    ) -> AgentResult<quota::QuotaRoots> {
        assert_eq!(scope.workspace_root, self.root);
        assert_eq!(scope.actor_id, ctx.projects.owner_id);
        Ok(quota::QuotaRoots {
            metadata_root: self.root.join(".creator"),
            authority_root: self.root.join("quota-authority"),
        })
    }
    fn watermark(
        &self,
        _: &AgentContext,
        _: &RunScope,
    ) -> AgentResult<Box<dyn quota::QuotaEffectMark>> {
        Ok(Box::new(UnavailableFixtureMark))
    }
    fn readiness(&self, _: &AgentContext, _: &RunScope, _: &Value) -> AgentResult<Value> {
        Err(AgentError::new(
            409,
            "fixture_quota_readiness_unavailable",
            "fixture_quota_readiness_unavailable",
        ))
    }
}
impl NativeAiPort for Owners {
    fn metadata(&self, _: &AgentContext, _: &MetadataQuery) -> AgentResult<ModelFacts> {
        panic!("admission must not invoke model")
    }
    fn acquire(&self, _: &AgentContext, request: &AcquireModel) -> AgentResult<ModelAdmission> {
        self.log.lock().unwrap().push("model".into());
        Ok(ModelAdmission::Ready(Arc::new(Model {
            facts: ModelFacts {
                choice: request.choice.clone(),
                account: Value::Null,
                bound_usage: BoundUsage::Unknown,
                model: Value::Null,
                connection: Value::Null,
                credential_generation: "fixture".into(),
            },
        })))
    }
}
struct Guard;
impl AdmissionGuard for Guard {}
impl NativeRunHost for Owners {
    fn project_full_access(&self, scope: &RunScope) -> bool {
        scope.conversation_id == "conversation_project"
    }
    fn retained_handoff(
        &self,
        _: &AgentContext,
        _: &dyn RunReservation,
        _: &dyn RunReservation,
    ) -> AgentResult<Box<dyn codevalanche_agent_runtime::actors::parked::RetainedHandoffAuthority>>
    {
        Err(AgentError::new(
            409,
            "fixture_handoff_not_installed",
            "fixture_handoff_not_installed",
        ))
    }
    fn lock_admission(
        &self,
        _: &AgentContext,
        _: &RunScope,
    ) -> AgentResult<Box<dyn AdmissionGuard>> {
        self.log.lock().unwrap().push("lock".into());
        Ok(Box::new(Guard))
    }
    fn reserve(
        &self,
        _: &AgentContext,
        r: &AdmissionRequest,
    ) -> AgentResult<Arc<dyn RunReservation>> {
        self.log.lock().unwrap().push("reserve".into());
        Ok(Arc::new(Reservation {
            binding: json!({"generation":"11111111-1111-4111-8111-111111111111","operationId":format!("fixture-operation:{}",r.run_id),"journalLogId":"fixture-journal","tenantId":r.scope.tenant_id,"userId":r.scope.actor_id,"origin":"studio","runId":r.requested_run_id.as_deref().unwrap_or("run_native_identity"),"admissionRequestId":r.admission_request_id,"requestSha256":r.request_sha256,"workspaceId":r.scope.workspace_id,"conversationId":r.scope.conversation_id}),
        }))
    }
    fn recover(
        &self,
        _: &AgentContext,
        _: &RunScope,
        _: &Value,
    ) -> AgentResult<Arc<dyn RunReservation>> {
        Err(AgentError::new(409, "dead", "dead"))
    }
}
struct Reservation {
    binding: Value,
}
impl RunReservation for Reservation {
    fn request_stop(&self, _: bool) -> AgentResult<()> {
        Ok(())
    }
    fn revoke(&self) -> AgentResult<()> {
        Ok(())
    }
    fn binding(&self) -> Value {
        self.binding.clone()
    }
    fn initial_policy(&self) -> AgentResult<Value> {
        Ok(json!({"permissionMode":"ask","permissionSnapshot":[],"fullAccessAuthority":null}))
    }
    fn assert_current(&self) -> AgentResult<()> {
        Ok(())
    }
    fn actor_authority(&self) -> Arc<dyn ActorAuthority> {
        Arc::new(Authority)
    }
    fn helper_runner(&self) -> Arc<dyn codevalanche_agent_process::HelperRunner> {
        Arc::new(Runner)
    }
    fn authorize_effect(&self, _: &str, _: &Value) -> AgentResult<()> {
        Ok(())
    }
    fn settle(&self, _: bool, _: bool) -> AgentResult<()> {
        SETTLED_RUNS
            .lock()
            .unwrap()
            .push(self.binding["runId"].as_str().unwrap_or("").to_owned());
        Ok(())
    }
    fn never_started(&self) -> bool {
        NEVER_STARTED.load(std::sync::atomic::Ordering::SeqCst)
    }
}
/// Set by a test binary whose host refuses every start before a process
/// exists (`RunReservation::never_started`). False everywhere else.
#[allow(dead_code)]
static NEVER_STARTED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
/// Every run whose turn the artifact owner was asked to close.
#[allow(dead_code)]
static CLOSED_TURNS: Mutex<Vec<String>> = Mutex::new(Vec::new());
/// Every run whose host reservation was settled. The desktop host settles only
/// a run that has ended, so a run still parked must never appear here.
#[allow(dead_code)]
static SETTLED_RUNS: Mutex<Vec<String>> = Mutex::new(Vec::new());
/// The delivery receipt the plan owner hands to a run once (None: none).
#[allow(dead_code)]
static HANDOFF_DELIVERY: Mutex<Option<Value>> = Mutex::new(None);
impl ConversationOwner for Owners {
    fn archive_deletions(
        &self,
        _: &AgentContext,
        _: &RunScope,
    ) -> AgentResult<Vec<ArchiveDeletion>> {
        Ok(vec![])
    }
    fn read_scope(
        &self,
        c: &AgentContext,
        w: &str,
        id: Option<&str>,
        key: Option<&str>,
    ) -> AgentResult<RunScope> {
        READ_SCOPES.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        if w == "fixture_detached_volume" {
            return Err(AgentError::new(409, "folder_unavailable", "Unavailable fixture"));
        }
        self.resolve(c, w, id, key)
    }
    fn resolve(
        &self,
        ctx: &AgentContext,
        w: &str,
        c: Option<&str>,
        _: Option<&str>,
    ) -> AgentResult<RunScope> {
        Ok(RunScope {
            tenant_id: ctx.projects.tenant_id.clone(),
            actor_id: ctx.projects.owner_id.clone(),
            workspace_id: w.into(),
            workspace_root: self.root.clone(),
            conversation_id: c.unwrap_or("default").into(),
        })
    }
    fn persist(&self, _: &AgentContext, w: &TranscriptWrite) -> AgentResult<()> {
        self.log
            .lock()
            .unwrap()
            .push(format!("at:{}:{}", w.role, w.created_at));
        self.log
            .lock()
            .unwrap()
            .push(format!("persist:{}:{}", w.role, w.message_id));
        self.log
            .lock()
            .unwrap()
            .push(format!("body:{}:{}", w.role, w.text));
        if let Some(files) = w.metadata.get("attachmentRequest") {
            self.log.lock().unwrap().push(format!("files:{}:{files}", w.message_id));
        }
        if let Some(row) = w.metadata["queueRowId"].as_str() {
            self.log.lock().unwrap().push(format!("queue-row:{row}:{}", w.message_id));
        }
        Ok(())
    }
    fn forget(&self, _: &AgentContext, _: &RunScope, message_id: &str) -> AgentResult<()> {
        self.log.lock().unwrap().push(format!("forget:{message_id}"));
        Ok(())
    }
}
impl RunQueue for Owners {
    fn assert_admissible(&self, _: &AgentContext, _: &RunScope, _: &Value) -> AgentResult<()> {
        self.log.lock().unwrap().push("queue".into());
        Ok(())
    }
    fn pause(&self, _: &AgentContext, _: &RunScope) -> AgentResult<()> {
        Ok(())
    }
    fn wake(&self, _: &RunScope) {}
}
impl ActorPlanOwner for Owners {
    fn take_handoff_delivery(&self, _: &str) -> Option<Value> {
        HANDOFF_DELIVERY.lock().unwrap().take()
    }
    fn observe_result(
        &self,
        _: &AgentContext,
        _: &RunScope,
        _: &NativeToolRequest,
        _: &dyn ModelReservation,
        _: &codevalanche_agent_runtime::actors::ActorResult,
    ) -> AgentResult<()> {
        Ok(())
    }
    fn prepare(
        &self,
        _: &AgentContext,
        _: &RunScope,
        _: &dyn ModelReservation,
        request: &NativeToolRequest,
    ) -> AgentResult<NativeActorPlan> {
        if let Some(resume) = &request.user_question_resume {
            self.log.lock().unwrap().push(format!("resume:{}", resume));
        }
        Ok(NativeActorPlan::Acp(
            codevalanche_agent_runtime::actors::acp::AcpRun {
                helper: self.root.join("helper"),
                args: vec![],
                initialize: json!({}),
                session: json!({}),
                prompt: json!({}),
            },
        ))
    }
}
struct Model {
    facts: ModelFacts,
}
impl ModelReservation for Model {
    fn facts(&self) -> &ModelFacts {
        &self.facts
    }
    fn launch_material(&self, _: &[String]) -> AgentResult<LaunchMaterial> {
        panic!("fixture actor does not spawn")
    }
    fn assert_current(&self) -> AgentResult<()> {
        Ok(())
    }
    fn yield_local_turn(&self) {
        YIELDED_LOCAL_TURNS.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    }
    fn release_local_engine(&self) {
        RELEASED_LOCAL_ENGINES.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    }
}
/// How many times a fixture run gave its local engine round back.
pub static RELEASED_LOCAL_ENGINES: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
/// How many times a fixture run gave its local engine turn to the next one.
pub static YIELDED_LOCAL_TURNS: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
struct Authority;
impl ActorAuthority for Authority {
    fn before_setup(&self) -> std::io::Result<Box<dyn codevalanche_agent_process::SetupGuard>> {
        panic!("fixture actor does not setup")
    }
    fn assert_current(&self) -> AgentResult<()> {
        Ok(())
    }
}
struct Runner;
impl codevalanche_agent_process::HelperRunner for Runner {
    fn run(
        &self,
        _: &mut std::process::Command,
        _: std::time::Duration,
        _: usize,
        _: &std::sync::atomic::AtomicBool,
        _: std::sync::mpsc::SyncSender<Result<(), codevalanche_agent_process::ProbeError>>,
    ) -> Result<codevalanche_agent_process::ProbeOutput, codevalanche_agent_process::ProbeError>
    {
        panic!("fixture actor does not launch")
    }
}
pub struct CompletedActor;
impl ActorFactory for CompletedActor {
    fn start(&self, resources: ActorResources, _: NativeActorPlan) -> AgentResult<RunningActor> {
        let (handle, _inbox) = codevalanche_agent_runtime::actors::controls::control_channel(4);
        let (done, completion) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            resources.sink.commit(json!({"type":"stdout","content":{"format":"codevalanche.assistant_delta.v1","text":"Answer from fixture"}})).unwrap();
            done.send(ActorCompletion {
                closure_confirmed: true,
                answered_at_stop: false,
                failure: None,
            })
            .unwrap();
        });
        Ok(RunningActor { handle, completion })
    }
}
impl NativeEffectOwner for Owners {
    fn execute(
        &self,
        _: &AgentContext,
        _: &RunScope,
        request: &NativeToolRequest,
    ) -> AgentResult<NativeEffectResult> {
        self.log.lock().unwrap().push(format!(
            "effect:{}:{}",
            request.capability_id, request.policy_context
        ));
        // L4b: a Codex `item/tool/call` answered with a result, or with the
        // JSON-RPC error the incumbent's router answers some families with.
        if request.capability_id == "native.tool.call" {
            match request.input["tool"].as_str() {
                Some("fixture_rpc_error") => {
                    return Ok(NativeEffectResult::Output(
                        json!({ "codevalancheRpcError": {"code":-32003,"message":"fixture_tool_failed"} }),
                    ))
                }
                Some("fixture_tool") => {
                    return Ok(NativeEffectResult::Output(
                        json!({"contentItems":[{"type":"inputText","text":"fixture tool answer"}],"success":true}),
                    ))
                }
                _ => {}
            }
        }
        Ok(NativeEffectResult::Output(
            json!({"fixture":"native effect result"}),
        ))
    }
}

impl NativeRunArtifacts for Owners {
    fn observe_retained_write_safety(
        &self,
        _: &AgentContext,
        _: &RunScope,
        _: &str,
    ) -> AgentResult<Option<Value>> {
        self.log
            .lock()
            .unwrap()
            .push("retained-safety-observed".into());
        Ok(None)
    }
    fn close_write_safety(
        &self,
        _: &AgentContext,
        _: &RunScope,
        run_id: &str,
    ) -> AgentResult<Value> {
        CLOSED_TURNS.lock().unwrap().push(run_id.to_owned());
        Ok(json!({"fixture":"write-safety-closed"}))
    }
    fn read_diff(&self, _: &AgentContext, _: &RunScope, _: &str) -> AgentResult<Value> {
        Ok(
            json!({"artifactId":"fixture-diff","format":"unified_diff","content":"fixture captured diff"}),
        )
    }
    fn read_mutation_evidence(
        &self,
        _: &AgentContext,
        _: &RunScope,
        _: &str,
        _: &Value,
    ) -> AgentResult<MutationEvidence> {
        Ok(MutationEvidence {
            undo_preimage: Some(json!({"fixture":"preimage"})),
            workspace_mutation_audit: None,
        })
    }
}

pub struct ParkedActor;
pub struct StoppedParkedActor;
impl ActorFactory for StoppedParkedActor {
    fn start(&self, resources: ActorResources, _: NativeActorPlan) -> AgentResult<RunningActor> {
        let (handle, inbox) = codevalanche_agent_runtime::actors::controls::control_channel(4);
        let (done, completion) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            while !inbox.stop_requested() {
                std::thread::sleep(std::time::Duration::from_millis(2));
            }
            inbox.set_retained(true);
            resources
                .sink
                .result(ActorResult {
                    identity: None,
                    answer: "Partial answer".into(),
                    outcome: ActorOutcome::Stopped,
                    usage: None,
                    context: None,
                })
                .unwrap();
            resources.sink.commit(json!({"kind":"actor_parked","taskCount":1,"answer":"Partial answer","answerComplete":false,"result":{"liveTasks":[{"id":"background-one","description":"fixture task"}]}})).unwrap();
            while !inbox.retire_requested() {
                std::thread::sleep(std::time::Duration::from_millis(2));
            }
            done.send(ActorCompletion {
                closure_confirmed: true,
                answered_at_stop: false,
                failure: None,
            })
            .unwrap();
        });
        Ok(RunningActor { handle, completion })
    }
}
impl ActorFactory for ParkedActor {
    fn start(&self, resources: ActorResources, _: NativeActorPlan) -> AgentResult<RunningActor> {
        let (handle, inbox) = codevalanche_agent_runtime::actors::controls::control_channel(4);
        let (done, completion) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            inbox.set_retained(true);
            inbox
                .completed_answer
                .store(true, std::sync::atomic::Ordering::Release);
            resources.sink.commit(json!({"kind":"actor_parked","sessionId":"fixture-session","taskCount":1,"answer":"Completed while background stays live","answerComplete":true,"result":{"answer":"Completed while background stays live"}})).unwrap();
            while !inbox.retire_requested() {
                std::thread::sleep(std::time::Duration::from_millis(5));
            }
            done.send(ActorCompletion {
                closure_confirmed: true,
                answered_at_stop: true,
                failure: None,
            })
            .unwrap();
        });
        Ok(RunningActor { handle, completion })
    }
}
pub fn execution_fixture(
    actor: Arc<dyn ActorFactory>,
    fail_transcript: bool,
) -> (
    tempfile::TempDir,
    Arc<NativeRuntime>,
    AgentContext,
    String,
    Arc<Mutex<Vec<String>>>,
) {
    execution_fixture_with_host(actor, fail_transcript, |host| host)
}

/// Synthetic non-host services for a test that substitutes the real desktop
/// host, FN4 conversation owner and a real protocol process. No run is admitted.
pub fn fixture_services(root: &std::path::Path) -> RuntimeServices {
    let owners = Arc::new(Owners { log: Arc::new(Mutex::new(vec![])), root: root.into() });
    RuntimeServices {
        materials: Arc::new(accepted_material::AcceptedMaterialProducer::new(owners.clone())),
        quota: Arc::new(quota::QuotaService::new(owners.clone())),
        ai: owners.clone(), host: owners.clone(), conversations: owners.clone(),
        queue: owners.clone(), plans: owners.clone(), actors: Arc::new(NativeActors),
        effects: owners.clone(), artifacts: owners,
        receipts: receipts::shared(root, receipts::ReceiptKey::new("fixture-desktop-cwd-secret-1234567890".into()).unwrap()).unwrap(),
    }
}
pub fn execution_fixture_with_host(
    actor: Arc<dyn ActorFactory>,
    fail_transcript: bool,
    wrap_host: impl FnOnce(Arc<dyn NativeRunHost>) -> Arc<dyn NativeRunHost>,
) -> (
    tempfile::TempDir,
    Arc<NativeRuntime>,
    AgentContext,
    String,
    Arc<Mutex<Vec<String>>>,
) {
    let temp =
        tempfile::tempdir_in(std::env::var_os("FN3_TEST_ROOT").expect("FN3_TEST_ROOT required"))
            .unwrap();
    let now = "2026-10-28T13:00:00.000Z";
    let log = Arc::new(Mutex::new(vec![]));
    let owners = Arc::new(Owners {
        log: log.clone(),
        root: temp.path().into(),
    });
    let store = RuntimeStore::open(JournalConfig {
        root_dir: temp.path().join("journal"),
        owner_id: "fixture-owner".into(),
        external_key: None,
        created_at: now.into(),
    })
    .unwrap();
    let conversations: Arc<dyn ConversationOwner> = if fail_transcript {
        Arc::new(FailingTranscript(owners.clone()))
    } else {
        owners.clone()
    };
    let runtime = NativeRuntime::new(
        store,
        RuntimeServices {
            materials: Arc::new(accepted_material::AcceptedMaterialProducer::new(
                owners.clone(),
            )),
            quota: Arc::new(quota::QuotaService::new(owners.clone())),
            ai: owners.clone(),
            host: wrap_host(owners.clone()),
            conversations,
            queue: owners.clone(),
            plans: owners.clone(),
            actors: actor,
            effects: owners.clone(),
            artifacts: owners.clone(),
            receipts: receipts::shared(temp.path(), receipts::ReceiptKey::new("fixture-secret-never-production-1234567890".into()).unwrap()).unwrap(),
        },
        Arc::new(RealClock),
    );
    let ctx = AgentContext {
        projects: codevalanche_projects::ProjectsContext {
            storage_root: temp.path().into(),
            profile_dir: temp.path().into(),
            home_dir: temp.path().into(),
            tenant_id: "tenant_fixture".into(),
            owner_id: "fixture-user".into(),
            now: now.into(),
            authorization: None,
        },
        request_id: "request_fixture".into(),
        now: now.into(),
    };
    let run=runtime.admit(&ctx,&json!({"action":"start_run","workspace":{"id":"workspace_fixture","rootRef":format!("local:{}",temp.path().display()),"conversationId":"conversation_fixture"},"goal":"Original model prompt","acceptedPrompt":"Visible accepted prompt"})).unwrap().run_id;
    runtime.request_tool(&ctx,&run,&json!({"capabilityId":"external_agent.run","providerId":"external-agent","toolInput":{"prompt":"Original model prompt","modelChoice":{"connectionId":"fixture","driverId":"opaque","modelId":"opaque","harnessId":"claude-code"}}})).unwrap();
    (temp, runtime, ctx, run, log)
}
struct FailingTranscript(Arc<Owners>);
impl ConversationOwner for FailingTranscript {
    fn archive_deletions(
        &self,
        c: &AgentContext,
        s: &RunScope,
    ) -> AgentResult<Vec<ArchiveDeletion>> {
        self.0.archive_deletions(c, s)
    }
    fn read_scope(
        &self,
        c: &AgentContext,
        w: &str,
        id: Option<&str>,
        key: Option<&str>,
    ) -> AgentResult<RunScope> {
        self.0.read_scope(c, w, id, key)
    }
    fn resolve(
        &self,
        c: &AgentContext,
        w: &str,
        id: Option<&str>,
        key: Option<&str>,
    ) -> AgentResult<RunScope> {
        self.0.resolve(c, w, id, key)
    }
    fn persist(&self, c: &AgentContext, w: &TranscriptWrite) -> AgentResult<()> {
        if w.role == "assistant" {
            return Err(AgentError::new(
                500,
                "fixture_transcript_refused",
                "fixture_transcript_refused",
            ));
        }
        self.0.persist(c, w)
    }
}
pub fn wait_settled(runtime: &NativeRuntime, ctx: &AgentContext, run: &str) -> ExecutionStatus {
    let started = std::time::Instant::now();
    loop {
        let status = runtime.execution_status(ctx, run).unwrap();
        if !status.running {
            return status;
        }
        assert!(
            started.elapsed().as_secs() < 10,
            "fixture execution failed to settle: {status:?}; events: {:?}",
            runtime.store.read_run(run).map(|events| events.iter().map(|event| format!("{} {}", event["ts"], event["kind"])).collect::<Vec<_>>())
        );
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
}
