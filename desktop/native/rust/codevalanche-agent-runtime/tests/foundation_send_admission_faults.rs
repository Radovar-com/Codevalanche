#![allow(dead_code)]
include!("support/run_runtime.rs");
#[path = "support/agent_message_wire.rs"]
mod agent_message_wire;
extern crate self as dunce;
pub use std::fs::canonicalize;
#[path = "../../../../src-tauri/src/native_composition/fn4_run_evidence.rs"]
mod fn4_run_evidence;
#[path = "../../../../src-tauri/src/native_composition/agents_owners_transcript.rs"]
pub(crate) mod transcript_adapter;
mod agents_owners { pub(crate) use super::transcript_adapter as transcript; }
mod native_composition {
    pub mod agents_recap {
        pub(crate) fn schedule(_: &crate::AgentContext, _: &crate::TranscriptWrite) {}
    }
}
mod agents {
    pub(super) fn composed_runtime() -> Option<std::sync::Arc<super::NativeRuntime>> { None }
}

use codevalanche_agent_runtime::{
    http::{runs::service::RunsService, AgentRequest, RequestLease},
    workspace::BodyState,
};
use codevalanche_conversations::{messages, Context};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;

const RUNS: &str = "/api/codevalanche-desktop/agent/runs";
const RECEIPT: &str = "/api/codevalanche-desktop/agent/admissions/receipt";

struct StudioReads {
    projection: codevalanche_conversations::projection_sources::NativeConversationSources,
    evidence: fn4_run_evidence::ActorRunEvidence,
}
use codevalanche_conversations::{archive, goals, http as fn4_http, imports, projection, services};
impl services::NativeServices for StudioReads {
    fn workspace_authorization(&self) -> Arc<dyn codevalanche_projects::WorkspaceAuthorization> {
        Arc::new(codevalanche_projects::context::OwnerUnboundAuthorization)
    }
    fn authorize(&self, _: &Context, action: &str) -> codevalanche_conversations::Result<()> {
        assert_eq!(action, "workspace.read");
        Ok(())
    }
    fn upload_admission(&self, _: &Context) -> codevalanche_conversations::Result<Option<fn4_http::Response>> { unreachable!() }
    fn conversation_history_paging_enabled(&self, _: &Context) -> codevalanche_conversations::Result<bool> { Ok(true) }
    fn projection(&self) -> &dyn projection::ProjectionOwner { &self.projection }
    fn message_evidence(&self) -> &dyn messages::RuntimeMessageEvidence { &self.evidence }
    fn goal_evidence(&self) -> Option<&dyn goals::GoalEvidence> { None }
    fn conversation_mutation(&self) -> &dyn services::ConversationMutation { unreachable!() }
    fn import_service(&self, _: &Context) -> codevalanche_conversations::Result<Arc<imports::ImportService>> { unreachable!() }
    fn archive_services(&self) -> archive::http::ArchiveServices<'_> { unreachable!() }
    fn voice(&self, _: &Context, _: &fn4_http::Request<'_>, _: &AtomicBool) -> codevalanche_conversations::Result<fn4_http::Response> { unreachable!() }
}

#[test]
fn search_lock_child() {
    let Some(instruction) = std::env::var_os("FN3_SEARCH_LOCK_FIXTURE") else { return };
    let instruction: Value = serde_json::from_slice(&std::fs::read(instruction).unwrap()).unwrap();
    let path = |key: &str| std::path::PathBuf::from(instruction[key].as_str().unwrap());
    let now = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    let ctx = Context::new(codevalanche_projects::ProjectsContext {
        storage_root: path("storage"), profile_dir: path("profile"), home_dir: path("home"),
        tenant_id: instruction["tenant"].as_str().unwrap().into(),
        owner_id: instruction["owner"].as_str().unwrap().into(),
        now, authorization: None,
    });
    codevalanche_conversations::search::mutate::<()>(&ctx, instruction["workspace"].as_str().unwrap(), || {
        std::fs::write(path("ready"), b"held").unwrap();
        // A native holder, with its real Windows directory handle and
        // sentinel, stays alive until the parent cuts this process.
        loop { std::thread::park(); }
    }).unwrap();
}

struct SearchHolder(std::process::Child);
impl Drop for SearchHolder {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

#[test]
fn first_studio_slice_reads_a_committed_prompt_with_a_live_or_dead_search_holder() {
    let mut bank = Bank::new(true);
    bank.admit_without_dispatch(":read-only");
    let runs = bank.runtime.store.list_runs().unwrap();
    let run = runs[0]["runId"].as_str().unwrap();
    assert_eq!(bank.runtime.store.head_sequence(run).unwrap(), 1);
    assert!(bank.user_ids().is_empty());
    let wid = bank.scope["workspaceId"].as_str().unwrap();
    let cid = bank.scope["conversationId"].as_str().unwrap();
    let mut ctx = Context::new(bank.ctx.projects.clone());
    ctx.projects.authorization = Some(Arc::new(codevalanche_projects::context::OwnerUnboundAuthorization));
    ctx.projects.now = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    let ready = bank._temp.path().join("search-holder-ready");
    let instruction = bank._temp.path().join("search-holder.json");
    std::fs::write(&instruction, json!({"storage":ctx.projects.storage_root,"profile":ctx.projects.profile_dir,
        "home":ctx.projects.home_dir,"tenant":ctx.projects.tenant_id,"owner":ctx.projects.owner_id,
        "workspace":wid,"ready":ready}).to_string()).unwrap();
    let mut command = std::process::Command::new(std::env::current_exe().unwrap());
    command
        .args(["--exact", "search_lock_child"])
        .env("FN3_SEARCH_LOCK_FIXTURE", &instruction);
    let mut holder =
        SearchHolder(codevalanche_process_supervisor::spawn_background(&mut command).unwrap());
    let started = std::time::Instant::now();
    while !ready.is_file() {
        assert!(started.elapsed().as_secs() < 10 && holder.0.try_wait().unwrap().is_none());
        std::thread::sleep(std::time::Duration::from_millis(25));
    }
    let meta = ctx.metadata_root(wid, "workspace.read").unwrap();
    let lock = meta.join(".creator/conversation-search-v1.sqlite.lock");
    let original = std::fs::metadata(&lock).unwrap().modified().unwrap();
    let path = format!("/api/codevalanche/workspaces/{wid}/conversation");
    let query = std::collections::BTreeMap::from([("slice".into(),"1".into()),("limit".into(),"80".into()),("conversationId".into(),cid.into())]);
    let read = |bank: &Bank| {
        let runtime = bank.runtime.clone();
        let services = StudioReads { projection: codevalanche_conversations::projection_sources::NativeConversationSources::new(None, None),
            evidence: fn4_run_evidence::ActorRunEvidence::new(ctx.clone(), Arc::new(move || Ok(runtime.clone()))) };
        codevalanche_conversations::conversation_http::handle(&ctx, &fn4_http::Request {
            method:"GET", path:&path, query:&query,
            headers:&std::collections::BTreeMap::from([("x-codevalanche-transcript-source-revision".into(), "capture".into())]), body:b"",
        }, &services)
    };
    let prompt_id = format!("desktop-run-user:{run}");
    let assert_prompt = |response: codevalanche_conversations::Result<fn4_http::Response>, unwritten| {
        let response = response.unwrap();
        assert_eq!(response.status, 200);
        if unwritten {
            assert!(!response.headers.contains_key("x-codevalanche-transcript-source-revision"));
        }
        let body = String::from_utf8(response.body).unwrap();
        assert!(body.contains("Inspect the sample.") && body.contains(&prompt_id), "{body}");
    };
    let assert_undispatched = |bank: &Bank, phase: &str| {
        assert_eq!(bank.runtime.store.head_sequence(run).unwrap(), 1, "{phase}");
        assert_eq!(bank.reserves(), 1, "{phase}");
        assert!(
            !bank.runtime.execution_status(&bank.ctx, run).unwrap().running,
            "{phase} started execution"
        );
        let facts = bank.runtime.send_delivery_facts(&bank.ctx, run).unwrap();
        assert!(facts.scheduled_seq.is_none(), "{phase} scheduled the Send");
        assert!(facts.claim_seq.is_none(), "{phase} claimed the Send");
        assert!(facts.delivered_seq.is_none(), "{phase} delivered the Send");
    };
    let live = read(&bank);
    assert!(holder.0.try_wait().unwrap().is_none(), "first read must not take over a live holder");
    // The holder renews its lock every five seconds, so the time may move on. A read that took the
    // lock over would have removed it at its end, as the read after the holder's exit does below.
    assert!(lock.is_dir(), "the live holder still has its lock");
    assert!(std::fs::metadata(&lock).unwrap().modified().unwrap() >= original);
    assert!(bank.user_ids().is_empty(), "the live holder leaves the signed prompt in the read view");
    assert_prompt(live, true);
    assert_undispatched(&bank, "GET with live holder");

    holder.0.kill().unwrap();
    holder.0.wait().unwrap();
    assert!(lock.is_dir(), "the native lock directory should survive process exit");
    let orphan_mtime = std::fs::metadata(&lock).unwrap().modified().unwrap();
    bank.reopen();
    assert_eq!(std::fs::metadata(&lock).unwrap().modified().unwrap(), orphan_mtime);
    assert!(bank.user_ids().is_empty(), "reopen leaves the missing projection pending");
    assert_undispatched(&bank, "native reopen");

    let dead = read(&bank);
    assert!(started.elapsed().as_secs() < 15, "recovery waited for stale expiry");
    assert_undispatched(&bank, "GET after holder exit");
    #[cfg(any(windows, target_os = "linux"))]
    {
        // The orphan no longer has a handle blocking the sideline rename, nor the kernel's lock on Linux.
        // GET can repair the transcript as soon as the search lease is free.
        assert!(!lock.try_exists().unwrap(), "GET released the reclaimed search lease");
        assert_eq!(bank.user_ids(), [prompt_id.clone()]);
        assert_prompt(dead, false);
        assert_prompt(read(&bank), false);
        assert_eq!(bank.user_ids(), [prompt_id]);
        assert_undispatched(&bank, "repeated GET after holder exit");
    }
    #[cfg(not(any(windows, target_os = "linux")))]
    {
        // These platforms wait for the lease to age before reclaiming it.
        assert_eq!(std::fs::metadata(&lock).unwrap().modified().unwrap(), orphan_mtime);
        assert!(bank.user_ids().is_empty());
        assert_prompt(dead, true);
    }
}

struct Lease;
impl RequestLease for Lease {
    fn assert_current(&self) -> AgentResult<()> {
        Ok(())
    }
}

struct FaultHost {
    base: Arc<Owners>,
    lose_reply: bool,
    crash_before_issue: bool,
    recoverable: Option<Value>,
    preflight_unavailable: AtomicBool,
}
impl NativeRunHost for FaultHost {
    fn lock_admission(
        &self,
        c: &AgentContext,
        s: &RunScope,
    ) -> AgentResult<Box<dyn AdmissionGuard>> {
        self.base.lock_admission(c, s)
    }
    fn reserve(
        &self,
        c: &AgentContext,
        r: &AdmissionRequest,
    ) -> AgentResult<Arc<dyn RunReservation>> {
        let mut binding = self.base.reserve(c, r)?.binding();
        binding["runId"] = json!(r.run_id);
        if self.lose_reply {
            return Err(AgentError::new(
                503,
                "fixture_reservation_reply_lost",
                "fixture_reservation_reply_lost",
            ));
        }
        Ok(Arc::new(Reservation { binding }))
    }
    fn reserve_send(
        &self,
        ctx: &AgentContext,
        request: &AdmissionRequest,
        before_issue: &dyn Fn() -> AgentResult<()>,
    ) -> Result<Arc<dyn RunReservation>, SendReservationError> {
        assert!(!self.crash_before_issue, "fixture interrupted after staging");
        if self.preflight_unavailable.swap(false, Ordering::SeqCst) {
            return Err(SendReservationError::Unissued(AgentError::new(
                503,
                "fixture_preflight_unavailable",
                "fixture_preflight_unavailable",
            )));
        }
        before_issue().map_err(SendReservationError::Unissued)?;
        self.reserve(ctx, request)
            .map_err(SendReservationError::Unconfirmed)
    }
    fn recover(
        &self,
        c: &AgentContext,
        s: &RunScope,
        b: &Value,
    ) -> AgentResult<Arc<dyn RunReservation>> {
        if self.recoverable.as_ref() == Some(b) && b["tenantId"] == c.projects.tenant_id
            && b["userId"] == c.projects.owner_id && b["workspaceId"] == s.workspace_id
            && b["conversationId"] == s.conversation_id {
            return Ok(Arc::new(Reservation { binding: b.clone() }));
        }
        self.base.recover(c, s, b)
    }
    fn retained_handoff(
        &self,
        c: &AgentContext,
        a: &dyn RunReservation,
        b: &dyn RunReservation,
    ) -> AgentResult<Box<dyn codevalanche_agent_runtime::actors::parked::RetainedHandoffAuthority>>
    {
        self.base.retained_handoff(c, a, b)
    }
}

struct HeldResolution {
    conversation: String,
    entered: mpsc::Sender<()>,
    release: Mutex<mpsc::Receiver<()>>,
}

struct Transcript {
    scopes: Arc<Owners>,
    block_marker: Option<std::path::PathBuf>,
    fail_next_user_write: AtomicBool,
    hold: Option<HeldResolution>,
}
impl ConversationOwner for Transcript {
    fn archive_deletions(
        &self,
        c: &AgentContext,
        s: &RunScope,
    ) -> AgentResult<Vec<ArchiveDeletion>> {
        self.scopes.archive_deletions(c, s)
    }
    fn resolve(
        &self,
        c: &AgentContext,
        w: &str,
        id: Option<&str>,
        key: Option<&str>,
    ) -> AgentResult<RunScope> {
        if let Some(hold) = self
            .hold
            .as_ref()
            .filter(|h| Some(h.conversation.as_str()) == id)
        {
            hold.entered.send(()).unwrap();
            hold.release
                .lock()
                .unwrap()
                .recv_timeout(std::time::Duration::from_secs(10))
                .unwrap();
        }
        self.scopes.resolve(c, w, id, key)
    }
    fn read_scope(
        &self,
        c: &AgentContext,
        w: &str,
        id: Option<&str>,
        key: Option<&str>,
    ) -> AgentResult<RunScope> {
        self.scopes.read_scope(c, w, id, key)
    }
    fn recorded_send_prompts(&self, c: &AgentContext, scope: &RunScope, runs: &[&str]) -> AgentResult<Vec<bool>> {
        self.scopes.log.lock().unwrap().push("prompt-projection-preflight".into());
        Ok(messages::recorded_send_prompts(&Context::new(c.projects.clone()), &scope.workspace_id, &scope.conversation_id, runs)?)
    }
    fn persist(&self, c: &AgentContext, w: &TranscriptWrite) -> AgentResult<()> {
        if w.role == "user"
            && self
                .hold
                .as_ref()
                .is_none_or(|h| h.conversation == w.scope.conversation_id)
            && self.fail_next_user_write.swap(false, Ordering::SeqCst)
        {
            return Err(AgentError::new(
                500,
                "fixture_write_failure",
                "fixture_write_failure",
            ));
        }
        transcript_adapter::persist(c, w)?;
        if let Some(dir) = self.block_marker.as_ref().filter(|_| w.role == "user") {
            let record = std::fs::read_dir(dir).unwrap().next().unwrap().unwrap().path();
            std::fs::rename(&record, dir.join("before-marker")).unwrap();
            std::fs::create_dir(&record).unwrap();
        }
        Ok(())
    }
}

struct Bank {
    runtime: Arc<NativeRuntime>,
    ctx: AgentContext,
    scope: Value,
    log: Arc<Mutex<Vec<String>>>,
    _temp: tempfile::TempDir,
}
impl Bank {
    fn new(fail_write: bool) -> Self {
        let temp = tempfile::tempdir_in(std::env::var_os("FN3_TEST_ROOT").unwrap()).unwrap();
        let log = Arc::new(Mutex::new(Vec::new()));
        let now = "2026-11-19T08:00:00.000Z";
        let ctx = AgentContext {
            projects: codevalanche_projects::ProjectsContext {
                storage_root: temp.path().join("projects"),
                profile_dir: temp.path().join("profile"),
                home_dir: temp.path().join("home"),
                tenant_id: "tenant_fixture".into(),
                owner_id: "fixture-user".into(),
                now: now.into(),
                authorization: None,
            },
            request_id: "sample-send".into(),
            now: now.into(),
        };
        let project = codevalanche_projects::registry::handle(
            &ctx.projects,
            "POST",
            None,
            &Default::default(),
            &json!({"name":"Foundation"}),
        )
        .unwrap();
        let workspace = &project["workspace"];
        let id = workspace["id"].as_str().unwrap();
        let root = workspace["rootDir"].as_str().unwrap();
        let conversation = codevalanche_conversations::conversations::create(
            &Context::new(ctx.projects.clone()),
            id,
            &json!({"title":"Fixture"}),
        )
        .unwrap();
        let owners = Arc::new(Owners {
            root: root.into(),
            log: log.clone(),
        });
        let store = RuntimeStore::open(JournalConfig {
            root_dir: temp.path().join("journal"),
            owner_id: "fixture-user".into(),
            external_key: None,
            created_at: now.into(),
        })
        .unwrap();
        let mut services = fixture_services(root.as_ref());
        services.host = owners.clone();
        services.actors = Arc::new(CompletedActor);
        services.conversations = Arc::new(Transcript {
            scopes: owners,
            hold: None,
            block_marker: None,
            fail_next_user_write: AtomicBool::new(fail_write),
        });
        let runtime = NativeRuntime::new(store, services, Arc::new(RealClock));
        Self {
            runtime,
            ctx,
            scope: json!({"workspaceId":id,"workspaceRoot":root,"conversationId":conversation["id"],"admissionKey":"sample-send"}),
            log,
            _temp: temp,
        }
    }
    fn owners(&self) -> Arc<Owners> {
        Arc::new(Owners { root: self.scope["workspaceRoot"].as_str().unwrap().into(), log: self.log.clone() })
    }
    fn reopen(&mut self) {
        let owners = self.owners();
        let store = RuntimeStore::open(JournalConfig {
            root_dir: self._temp.path().join("journal"),
            owner_id: self.ctx.projects.owner_id.clone(),
            external_key: None,
            created_at: self.ctx.now.clone(),
        }).unwrap();
        let recoverable = store.first_events_for_wire().unwrap().into_iter().next()
            .map(|(_, first)| first.try_value().unwrap()["payload"]["nativeRunBinding"].clone());
        let mut services = fixture_services(&owners.root);
        services.host = Arc::new(FaultHost { base: owners.clone(), lose_reply: false, crash_before_issue: false,
            preflight_unavailable: AtomicBool::new(false), recoverable });
        services.actors = Arc::new(CompletedActor);
        services.conversations = Arc::new(Transcript {
            scopes: owners, hold: None, fail_next_user_write: AtomicBool::new(false), block_marker: None,
        });
        self.runtime = NativeRuntime::new(store, services, Arc::new(RealClock));
    }
    fn send(&self, permission: &str) -> (u16, Value) {
        self.post(RUNS, self.command(permission))
    }
    fn admit_without_dispatch(&self, permission: &str) {
        let request = self.command(permission);
        let action = codevalanche_agent_runtime::http::runs::start::start_payload(
            &request, &request["workspace"], &self.ctx.projects.owner_id, None,
        );
        let _ = self.runtime.admit_owner(&self.ctx, &action);
    }
    fn restore_transcript(&self) -> AgentResult<()> {
        self.runtime.repair_send_prompts_for_conversation(
            &self.ctx, self.scope["workspaceId"].as_str().unwrap(), self.scope["conversationId"].as_str().unwrap(),
        )
    }
    fn command(&self, permission: &str) -> Value {
        let native =
            json!({"contractId":"codex","value":permission,"native":{"permissions":permission}});
        json!({
            "id":"sample-send","incidentId":"sample-send","admissionKey":self.scope["admissionKey"],
            "workspace":{"id":self.scope["workspaceId"],"rootRef":format!("local:{}",self.scope["workspaceRoot"].as_str().unwrap()),"conversationId":self.scope["conversationId"]},
            "acceptedPrompt":"Inspect the sample.","nativePermission":native,
            "engine":{"selectedModelId":"codex:fixture-model","source":"manual","modelChoice":{"connectionId":"fixture","driverId":"codex","modelId":"fixture-model","harnessId":"codex"}},
            "send":{"voiceTurn":false,"capabilityId":"external_agent.run","providerId":"external-agent",
                    "toolInput":{"workspaceRoot":self.scope["workspaceRoot"],"prompt":"Inspect the sample. Report observations.","displayPrompt":"Inspect the sample.","nativePermission":native,"selectedModelId":"codex:fixture-model","modelChoice":{"connectionId":"fixture","driverId":"codex","modelId":"fixture-model","harnessId":"codex"}}}
        })
    }
    fn post(&self, path: &str, body: Value) -> (u16, Value) {
        let answer = RunsService::new(self.runtime.clone())
            .dispatch(
                &self.ctx,
                &AgentRequest {
                    method: "POST".into(),
                    path: path.into(),
                    query: Default::default(),
                    query_pairs: vec![],
                    headers: Default::default(),
                    cancelled: Default::default(),
                    body: BodyState::Json(body),
                },
                &Lease,
            )
            .unwrap();
        (answer.status, serde_json::from_slice(&answer.body).unwrap())
    }
    fn user_ids(&self) -> Vec<String> {
        messages::list(
            &Context::new(self.ctx.projects.clone()),
            self.scope["workspaceId"].as_str().unwrap(),
            self.scope["conversationId"].as_str().unwrap(),
        )
        .unwrap()
        .into_iter()
        .filter(|r| r.role == "user")
        .map(|r| r.id)
        .collect()
    }
    fn reserves(&self) -> usize {
        self.log
            .lock()
            .unwrap()
            .iter()
            .filter(|s| s.as_str() == "reserve")
            .count()
    }
}

#[test]
fn b2_native_send_route_timing_with_a_durable_transcript() {
    use codevalanche_agent_runtime::runtime::turn_start_trace;

    struct TimedActor;
    impl ActorFactory for TimedActor {
        fn start(&self, resources: ActorResources, plan: NativeActorPlan) -> AgentResult<RunningActor> {
            resources.sink.process_started();
            CompletedActor.start(resources, plan)
        }
    }

    let mut bank = Bank::new(false);
    let owners = bank.owners();
    let services = &mut Arc::get_mut(&mut bank.runtime).unwrap().services;
    services.host = Arc::new(FaultHost {
        base: owners,
        lose_reply: false,
        crash_before_issue: false,
        recoverable: None,
        preflight_unavailable: AtomicBool::new(false),
    });
    services.actors = Arc::new(TimedActor);
    let mut measurements = Vec::new();
    for ordinal in 1..=10 {
        let key = format!("b2-native-send-{ordinal}");
        let conversation = codevalanche_conversations::conversations::create(
            &Context::new(bank.ctx.projects.clone()),
            bank.scope["workspaceId"].as_str().unwrap(),
            &json!({"title": key}),
        )
        .unwrap();
        bank.scope["conversationId"] = conversation["id"].clone();
        let mut command = bank.command(":read-only");
        for field in ["id", "admissionKey", "incidentId"] {
            command[field] = json!(key);
        }
        let (status, answer) = bank.post(RUNS, command);
        assert_eq!(status, 200, "Send #{ordinal}: {answer}");
        let run = answer["runId"].as_str().unwrap();
        let settled = wait_settled(&bank.runtime, &bank.ctx, run);
        assert!(settled.publication_error.is_none());
        let timing = turn_start_trace::timing(run).expect("native Send timing");
        assert_eq!(timing["outcome"], "started");
        assert_eq!(bank.user_ids().len(), 1);
        println!("B2 native sample={ordinal} {timing}");
        measurements.push(timing);
    }
    println!("B2 native summary {}", turn_start_trace::medians(&measurements));
}

#[test]
fn b2_native_send_route_pairs_cold_and_retained_turns() {
    use codevalanche_agent_runtime::{
        actors::parked::RetainedHandoffAuthority, runtime::turn_start_trace,
    };
    use std::{sync::atomic::AtomicUsize, time::Duration};

    struct Transfer;
    impl RetainedHandoffAuthority for Transfer {
        fn transfer(&self) -> AgentResult<Box<dyn codevalanche_agent_process::SetupGuard>> {
            Ok(Box::new(()))
        }
    }
    struct RetainedHost(FaultHost);
    impl NativeRunHost for RetainedHost {
        fn lock_admission(
            &self,
            ctx: &AgentContext,
            scope: &RunScope,
        ) -> AgentResult<Box<dyn AdmissionGuard>> {
            self.0.lock_admission(ctx, scope)
        }
        fn reserve(
            &self,
            ctx: &AgentContext,
            request: &AdmissionRequest,
        ) -> AgentResult<Arc<dyn RunReservation>> {
            self.0.reserve(ctx, request)
        }
        fn recover(
            &self,
            ctx: &AgentContext,
            scope: &RunScope,
            binding: &Value,
        ) -> AgentResult<Arc<dyn RunReservation>> {
            self.0.recover(ctx, scope, binding)
        }
        fn retained_handoff(
            &self,
            _: &AgentContext,
            _: &dyn RunReservation,
            _: &dyn RunReservation,
        ) -> AgentResult<Box<dyn RetainedHandoffAuthority>> {
            Ok(Box::new(Transfer))
        }
    }

    #[derive(Default)]
    struct RetainedActor {
        launches: AtomicUsize,
        handoffs: Arc<AtomicUsize>,
    }
    impl ActorFactory for RetainedActor {
        fn start(
            &self,
            resources: ActorResources,
            _: NativeActorPlan,
        ) -> AgentResult<RunningActor> {
            self.launches.fetch_add(1, Ordering::SeqCst);
            let handoffs = self.handoffs.clone();
            let (handle, inbox) = codevalanche_agent_runtime::actors::controls::control_channel(4);
            let (done, completion) = mpsc::channel();
            resources.sink.process_started();
            std::thread::spawn(move || {
                resources.sink.turn_input_written();
                resources
                    .sink
                    .turn_input_accepted(&["fixture-session", "first-turn"])
                    .unwrap();
                inbox.completed_answer.store(true, Ordering::Release);
                inbox.set_retained(true);
                resources
                    .sink
                    .commit(json!({"kind":"actor_parked","sessionId":"fixture-session",
                    "taskCount":0,"answer":"First answer","answerComplete":true,
                    "result":{"answer":"First answer"}}))
                    .unwrap();

                let incoming = inbox
                    .commands
                    .recv_timeout(Duration::from_secs(10))
                    .unwrap();
                let ControlCommand::TurnHandoff(next) = incoming.command else {
                    panic!("the second Send must use the retained actor");
                };
                let guard = next.authority.transfer().unwrap();
                next.resources.sink.turn_input_written();
                drop(guard);
                inbox.adopted();
                inbox.set_retained(false);
                handoffs.fetch_add(1, Ordering::SeqCst);
                incoming.reply.send(ControlReply::Accepted).unwrap();
                next.resources
                    .sink
                    .turn_input_accepted(&["fixture-session", "second-turn"])
                    .unwrap();
                next.resources
                    .sink
                    .commit(json!({"type":"stdout","content":{
                    "format":"codevalanche.assistant_delta.v1","text":"Second answer"}}))
                    .unwrap();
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

    let mut bank = Bank::new(false);
    let owners = bank.owners();
    let actor = Arc::new(RetainedActor::default());
    let services = &mut Arc::get_mut(&mut bank.runtime).unwrap().services;
    services.host = Arc::new(RetainedHost(FaultHost {
        base: owners,
        lose_reply: false,
        crash_before_issue: false,
        recoverable: None,
        preflight_unavailable: AtomicBool::new(false),
    }));
    services.actors = actor.clone();

    let mut cold = Vec::new();
    let mut warm = Vec::new();
    let with_history = std::env::var_os("FN3_B2_TRANSCRIPT_HISTORY").is_some();
    let clean_search = std::env::var_os("FN3_B2_TRANSCRIPT_SEARCH_CLEAN").is_some();
    for pair in 1..=10 {
        let conversation = codevalanche_conversations::conversations::create(
            &Context::new(bank.ctx.projects.clone()),
            bank.scope["workspaceId"].as_str().unwrap(),
            &json!({"title": format!("B2 pair {pair}")}),
        )
        .unwrap();
        bank.scope["conversationId"] = conversation["id"].clone();
        if with_history {
            let ctx = Context::new(bank.ctx.projects.clone());
            let workspace = bank.scope["workspaceId"].as_str().unwrap();
            let conversation = bank.scope["conversationId"].as_str().unwrap();
            let body = "Review the pipeline before changing the release notes. The report lists results per branch, customer impact, and open verification steps. ".repeat(7);
            let rows: Vec<_> = (0..192)
                .map(|i| {
                    serde_json::from_value(json!({
                        "id": format!("b2-history-{i}"),
                        "conversationId": conversation,
                        "role": "assistant",
                        "title": "Assistant",
                        "body": format!("B2ProjectReview item {i}. {body}"),
                        "createdAt": "2026-11-18T10:00:00.000Z"
                    }))
                    .unwrap()
                })
                .collect();
            for batch in rows.chunks(48) {
                let saved = messages::append(
                    &ctx,
                    workspace,
                    conversation,
                    batch,
                    messages::AppendAuthority::Client,
                )
                .unwrap();
                assert_eq!(saved.len(), batch.len());
            }
            assert_eq!(
                messages::list(&ctx, workspace, conversation).unwrap().len(),
                rows.len()
            );
            if clean_search {
                let search = codevalanche_conversations::search::search(
                    &ctx, workspace, "B2ProjectReview", 1, None,
                )
                .unwrap();
                assert_eq!(search["totalMatches"], pair * 192);
            }
        }

        for (arm, outcome, samples) in [
            ("cold", "started", &mut cold),
            ("warm", "kept_cli", &mut warm),
        ] {
            if with_history {
                bank.ctx.now = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
                bank.ctx.projects.now = bank.ctx.now.clone();
            }
            let key = format!("b2-native-pair-{pair}-{arm}");
            let mut command = bank.command(":read-only");
            for field in ["id", "admissionKey", "incidentId"] {
                command[field] = json!(key);
            }
            let (status, answer) = bank.post(RUNS, command);
            assert_eq!(status, 200, "pair {pair} {arm}: {answer}");
            let run = answer["runId"].as_str().unwrap();
            let settled = wait_settled(&bank.runtime, &bank.ctx, run);
            assert!(settled.publication_error.is_none());
            assert_eq!(settled.retained, arm == "cold", "pair {pair} {arm}");
            let facts = bank.runtime.send_delivery_facts(&bank.ctx, run).unwrap();
            assert!(facts.delivered_seq.is_some(), "pair {pair} {arm}");
            let timing = turn_start_trace::timing(run).expect("native Send timing");
            assert_eq!(timing["outcome"], outcome, "pair {pair} {arm}");
            println!("B2 paired sample={pair} arm={arm} {timing}");
            samples.push(timing);
        }
        assert_eq!(bank.user_ids().len(), 2);
        assert_eq!(actor.launches.load(Ordering::SeqCst), pair);
        assert_eq!(actor.handoffs.load(Ordering::SeqCst), pair);
    }
    println!("B2 paired cold {}", turn_start_trace::medians(&cold));
    println!("B2 paired warm {}", turn_start_trace::medians(&warm));
}

#[test]
fn a_committed_send_adopts_only_its_own_admission_key_and_legacy_keeps_its_match() {
    let mut bank = Bank::new(false);
    let owners = bank.owners();
    Arc::get_mut(&mut bank.runtime).unwrap().services.host = Arc::new(FaultHost {
        base: owners, lose_reply: false, crash_before_issue: false, recoverable: None,
        preflight_unavailable: AtomicBool::new(false),
    });
    let owner = Context::new(bank.ctx.projects.clone());
    let wid = bank.scope["workspaceId"].as_str().unwrap();
    let cid = bank.scope["conversationId"].as_str().unwrap();
    let text = "Inspect the sample.";
    let rows = json!([
        {"id":"desktop-user-sample-send","conversationId":cid,"role":"user","body":text,"title":"Own draft","createdAt":bank.ctx.now},
        {"id":"desktop-user-unrelated","conversationId":cid,"role":"user","body":text,"title":"Unrelated history","createdAt":bank.ctx.now},
    ]);
    messages::append_raw(&owner, wid, cid, &rows.to_string(), messages::AppendAuthority::Client).unwrap();
    let (status, first) = bank.send(":read-only");
    assert_eq!(status, 200, "{first}");
    let first_run = first["runId"].as_str().unwrap();
    wait_settled(&bank.runtime, &bank.ctx, first_run);
    let mut second = bank.command(":read-only");
    for field in ["id","admissionKey","incidentId"] { second[field] = json!("distinct-send"); }
    let (status, second) = bank.post(RUNS, second);
    assert_eq!(status, 200, "{second}");
    let second_run = second["runId"].as_str().unwrap();
    assert_ne!(first_run, second_run);
    wait_settled(&bank.runtime, &bank.ctx, second_run);
    let rows = messages::list(&owner, wid, cid).unwrap();
    let user: Vec<_> = rows.iter().filter(|row| row.role == "user").collect();
    assert_eq!(user.len(), 3);
    assert_eq!(user.iter().find(|row| row.id == "desktop-user-sample-send").unwrap().run_id.as_deref(), Some(first_run));
    assert_eq!(user.iter().find(|row| row.id == "desktop-user-unrelated").unwrap().run_id, None);
    assert!(user.iter().any(|row| row.id == format!("desktop-run-user:{second_run}") && row.run_id.as_deref() == Some(second_run)));

    let mut legacy = bank.command(":read-only");
    legacy.as_object_mut().unwrap().remove("send");
    for field in ["id","admissionKey","incidentId"] { legacy[field] = json!("legacy-start"); }
    let (status, legacy) = bank.post(RUNS, legacy);
    assert_eq!(status, 200, "{legacy}");
    let legacy_run = legacy["runId"].as_str().unwrap();
    let rows = messages::list(&owner, wid, cid).unwrap();
    assert_eq!(rows.iter().find(|row| row.id == "desktop-user-unrelated").unwrap().run_id.as_deref(), Some(legacy_run));
}


#[test]
fn fresh_send_projects_under_the_write_lease_without_the_repair_lookup() {
    let fresh = Bank::new(false);
    fresh.admit_without_dispatch(":read-only");
    assert_eq!(fresh.user_ids().len(), 1);
    let lookups = |bank: &Bank| bank.log.lock().unwrap().iter()
        .filter(|entry| entry.as_str() == "prompt-projection-preflight").count();
    assert_eq!(lookups(&fresh), 0, "fresh Send repeated the projection lookup before the guarded write");

    let recovered = Bank::new(true);
    recovered.admit_without_dispatch(":read-only");
    assert!(recovered.user_ids().is_empty());
    assert_eq!(lookups(&recovered), 0);
    recovered.restore_transcript().unwrap();
    recovered.restore_transcript().unwrap();
    assert_eq!(lookups(&recovered), 1, "repair must still check the recorded prompt");
    assert_eq!(recovered.user_ids().len(), 1);
}
#[test]
fn signed_send_recovers_both_views_without_a_second_acceptance_record() {
    let mut bank = Bank::new(true);
    // Admit without the HTTP handler's subsequent dispatch. This is the
    // process boundary after the journal ACK and before FN4 wrote the view.
    bank.admit_without_dispatch(":read-only");
    let runs = bank.runtime.store.list_runs().unwrap();
    assert_eq!(runs.len(), 1);
    let run = runs[0]["runId"].as_str().unwrap().to_owned();
    assert_eq!(bank.runtime.store.head_sequence(&run).unwrap(), 1);
    assert!(bank.user_ids().is_empty());

    let staging = bank.runtime.store.journal_root().join("studio-send");
    let record = std::fs::read_dir(&staging).unwrap().next().unwrap().unwrap().path();
    let record: Value = serde_json::from_slice(&std::fs::read(record).unwrap()).unwrap();
    assert!(record["binding"].is_object() && record["requestSha256"].is_string());
    assert!(record.get("command").is_none() && record.get("received").is_none());
    let ack = &bank.runtime.store.read_run(&run).unwrap()[0];
    assert_eq!(ack["payload"]["studioSendV1"]["prompt"], "Inspect the sample.");
    let wire = codevalanche_agent_runtime::http::runs::reads::public_json(&ack.to_string()).unwrap();
    assert!(!wire.contains("studioSendV1") && !wire.contains("Report observations."));
    std::fs::rename(staging, bank._temp.path().join("discarded-preflight-fixture")).unwrap();
    bank.reopen();
    let (status, receipt) = bank.post(RECEIPT, bank.scope.clone());
    assert_eq!(status, 200, "{receipt}");
    assert_eq!(receipt["runId"], run);
    assert_eq!(receipt["received"], true);
    assert!(receipt["claimSeq"].is_null());
    bank.restore_transcript().unwrap();
    assert_eq!(bank.user_ids(), vec![format!("desktop-run-user:{run}")]);
    let remaining = bank.runtime.store.list_runs().unwrap();
    assert_eq!(remaining.len(), 1);
    assert_eq!(bank.runtime.store.head_sequence(&run).unwrap(), 1, "recovering the prompt must never schedule the agent");
    for _ in 0..2 {
        let (status, replay) = bank.send(":read-only");
        assert_eq!((status, &replay["runId"]), (200, &json!(run)), "{replay}");
    }
    assert_eq!(bank.reserves(), 1);
    assert_eq!(bank.runtime.store.list_runs().unwrap().len(), 1);
    assert_eq!(bank.user_ids(), vec![format!("desktop-run-user:{run}")]);
    assert_eq!(bank.runtime.store.read_run(&run).unwrap().iter().filter(|event|
        event["kind"] == "run.checkpointed" && event["payload"]["sendDelivery"] == "claimed").count(), 1);
    wait_settled(&bank.runtime, &bank.ctx, &run);
    let wid = bank.scope["workspaceId"].as_str().unwrap().to_owned();
    let cid = bank.scope["conversationId"].as_str().unwrap().to_owned();
    let transcript = Context::new(bank.ctx.projects.clone());
    let mut user = messages::list(&transcript, &wid, &cid).unwrap().into_iter().find(|row| row.role == "user").unwrap();
    assert_eq!(user.body.to_utf8_lossy(), "Inspect the sample.");
    user.body = "Edited fixture prompt".into();
    messages::append(&transcript, &wid, &cid, &[user], messages::AppendAuthority::Runtime).unwrap();
    bank.reopen();
    bank.restore_transcript().unwrap();
    assert_eq!(messages::list(&transcript, &wid, &cid).unwrap().into_iter().find(|row| row.role == "user").unwrap().body.to_utf8_lossy(), "Edited fixture prompt");
    messages::remove_runs(&transcript, &wid, &cid, &[run.clone()]).unwrap();
    bank.reopen();
    bank.restore_transcript().unwrap();
    assert!(bank.user_ids().is_empty(), "a committed removal is not a missing view");
}

#[test]
fn permission_only_change_conflicts_on_the_same_send() {
    let b = Bank::new(false);
    let (status, first) = b.send(":read-only");
    assert_eq!((status, &first["ok"]), (200, &json!(true)), "{first}");
    let ids = b.user_ids();
    assert_eq!(
        ids,
        vec![format!(
            "desktop-run-user:{}",
            first["runId"].as_str().unwrap()
        )]
    );
    let (status, second) = b.send(":workspace");
    assert_eq!(
        (status, &second["error"]),
        (409, &json!("start_request_conflict")),
        "second ok={}, error={}",
        second["ok"],
        second["error"]
    );
    assert_eq!(b.reserves(), 1);
    assert_eq!(b.user_ids(), ids);
}

#[test]
fn receipt_after_refused_transcript_reports_the_committed_send() {
    let b = Bank::new(true);
    let (status, accepted) = b.send(":read-only");
    assert_eq!(status, 200, "{accepted}");
    let run = accepted["runId"].as_str().expect("own reservation");
    assert!(b.user_ids().is_empty());
    let (status, lookup) = b.post(RECEIPT, b.scope.clone());
    assert_eq!(status, 200, "{lookup}");
    assert_eq!(lookup["runId"], run);
    assert_eq!(
        lookup["received"], true,
        "receipt before the user write: {lookup}"
    );
    let (status, repaired) = b.send(":read-only");
    assert_eq!(status, 200, "{repaired}");
    assert_eq!(repaired["receipt"]["received"], true);
    assert_eq!(repaired["runId"], run);
    assert_eq!(b.user_ids(), vec![format!("desktop-run-user:{run}")]);
    assert_eq!(b.reserves(), 1);
}

#[test]
fn stopped_draft_repair_and_lookup_return_the_same_journal_facts() {
    let bank = Bank::new(true);
    bank.admit_without_dispatch(":read-only");
    let runs = bank.runtime.store.list_runs().unwrap();
    let run = runs[0]["runId"].as_str().expect("own reservation");
    let (status, before) = bank.post(RECEIPT, bank.scope.clone());
    assert_eq!(status, 200);
    assert_eq!(before.get("stopRequestedSeq"), Some(&Value::Null));
    assert_eq!(before.get("stopConfirmedSeq"), Some(&Value::Null));
    let (status, stopped) = bank.post(&format!("{RUNS}/{run}/cancel"), json!({"reason":"user"}));
    assert_eq!((status, &stopped["ok"]), (200, &json!(true)), "{stopped}");
    let (_, pending_row) = bank.post(RECEIPT, bank.scope.clone());
    let requested = pending_row["stopRequestedSeq"].as_u64().unwrap();
    let confirmed = pending_row["stopConfirmedSeq"].as_u64().unwrap();
    assert!(confirmed > requested);
    assert_eq!(pending_row["received"], true);
    let (status, repaired) = bank.send(":read-only");
    assert_eq!(status, 200, "{repaired}");
    let receipt = &repaired["receipt"];
    assert_eq!(receipt["received"], true);
    assert_eq!(receipt["runId"], run);
    assert_eq!(receipt["stopRequestedSeq"], requested);
    assert_eq!(receipt["stopConfirmedSeq"], confirmed);
    assert_eq!(receipt["terminalSeq"], confirmed);
    assert_eq!(receipt.get("claimSeq"), Some(&Value::Null));
    let (_, replayed) = bank.send(":read-only");
    assert_eq!(replayed["receipt"], *receipt);
    let (status, lookup) = bank.post(RECEIPT, bank.scope.clone());
    assert_eq!(status, 200);
    for (field, value) in receipt.as_object().unwrap() {
        assert_eq!(lookup.get(field), Some(value), "{field}");
    }
    let contract = agent_message_wire::contract();
    for payload in [&before, &lookup] {
        agent_message_wire::assert_payload(
            "admissions.receipt.response",
            &contract["operations"]["admissions.receipt"]["response"],
            payload,
        );
    }
    agent_message_wire::studio_peer("receipt", &json!({
        "runId": run, "input": {"scope": bank.scope, "before": before, "after": lookup}
    }));
    assert_eq!(bank.reserves(), 1);
    assert_eq!(bank.user_ids().len(), 1);
}

#[test]
fn reopened_runtime_reads_only_the_callers_confirmed_tool_command() {
    let bank = Bank::new(false);
    let (_, first) = bank.send(":read-only");
    let run = first["runId"].as_str().unwrap();
    let receipt = first["receipt"].clone();
    assert_eq!(receipt["incidentId"], "sample-send");
    assert_eq!(receipt["conversationId"], bank.scope["conversationId"]);
    let Bank {
        runtime,
        ctx,
        _temp,
        scope,
        ..
    } = bank;
    drop(runtime);
    let root = scope["workspaceRoot"].as_str().unwrap();
    let store = RuntimeStore::open(JournalConfig {
        root_dir: _temp.path().join("journal"),
        owner_id: "fixture-user".into(),
        external_key: None,
        created_at: ctx.now.clone(),
    })
    .unwrap();
    let runtime = NativeRuntime::new(store, fixture_services(root.as_ref()), Arc::new(RealClock));
    let tool = runtime.received_send(&ctx, run).unwrap().unwrap();
    assert_eq!(tool["toolCallId"], format!("external_{run}"));
    assert_eq!(
        tool["toolInput"]["prompt"],
        "Inspect the sample. Report observations."
    );
    assert_eq!(tool["toolInput"]["displayPrompt"], "Inspect the sample.");
    assert_eq!(
        tool["toolInput"]["nativePermission"]["native"]["permissions"],
        ":read-only"
    );
    let mut foreign = ctx.clone();
    foreign.projects.owner_id = "other-user".into();
    assert!(runtime.received_send(&foreign, run).is_err());
    foreign = ctx;
    foreign.projects.tenant_id = "other-tenant".into();
    assert!(runtime.received_send(&foreign, run).is_err());
}

#[test]
fn preflight_refusal_allows_retry_of_the_same_draft_after_availability_returns() {
    let mut bank = Bank::new(false);
    let owners = Arc::new(Owners {
        root: bank.scope["workspaceRoot"].as_str().unwrap().into(),
        log: bank.log.clone(),
    });
    Arc::get_mut(&mut bank.runtime).unwrap().services.host = Arc::new(FaultHost {
        base: owners,
        lose_reply: false,
        crash_before_issue: false,
        recoverable: None,
        preflight_unavailable: AtomicBool::new(true),
    });
    let (status, refused) = bank.send(":read-only");
    assert_eq!(
        (status, &refused["error"]),
        (503, &json!("fixture_preflight_unavailable"))
    );
    assert_eq!(bank.reserves(), 0);
    let (status, changed) = bank.send(":workspace");
    assert_eq!(
        (status, &changed["error"]),
        (409, &json!("start_request_conflict"))
    );
    let (status, retried) = bank.send(":read-only");
    assert_eq!(
        (status, &retried["receipt"]["received"]),
        (200, &json!(true)),
        "{retried}"
    );
    assert_eq!(bank.reserves(), 1);
    assert_eq!(bank.user_ids().len(), 1);
}

#[test]
fn lost_reservation_reply_does_not_authorize_a_second_reservation() {
    let mut bank = Bank::new(false);
    let owners = Arc::new(Owners {
        root: bank.scope["workspaceRoot"].as_str().unwrap().into(),
        log: bank.log.clone(),
    });
    Arc::get_mut(&mut bank.runtime).unwrap().services.host = Arc::new(FaultHost {
        base: owners,
        lose_reply: true,
        crash_before_issue: false,
        recoverable: None,
        preflight_unavailable: AtomicBool::new(false),
    });
    let (status, _) = bank.send(":read-only");
    assert_eq!(status, 503);
    bank.reopen();
    let (status, retry) = bank.send(":read-only");
    assert_eq!(
        (status, &retry["error"]),
        (409, &json!("send_reservation_unconfirmed"))
    );
    let (status, changed) = bank.send(":workspace");
    assert_eq!(
        (status, &changed["error"]),
        (409, &json!("start_request_conflict"))
    );
    assert_eq!(bank.reserves(), 1);
    assert!(bank.user_ids().is_empty());
    assert!(bank.runtime.store.list_runs().unwrap().is_empty());
}

#[test]
fn accepted_send_names_its_own_run_when_another_conversation_finishes_first() {
    let mut bank = Bank::new(true);
    let workspace = bank.scope["workspaceId"].as_str().unwrap();
    let other = codevalanche_conversations::conversations::create(
        &Context::new(bank.ctx.projects.clone()),
        workspace,
        &json!({"title":"Other fixture"}),
    )
    .unwrap();
    let owners = Arc::new(Owners {
        root: bank.scope["workspaceRoot"].as_str().unwrap().into(),
        log: bank.log.clone(),
    });
    let (entered, waiting) = mpsc::channel();
    let (release, held) = mpsc::channel();
    let services = &mut Arc::get_mut(&mut bank.runtime).unwrap().services;
    services.host = Arc::new(FaultHost {
        base: owners.clone(),
        lose_reply: false,
        crash_before_issue: false,
        recoverable: None,
        preflight_unavailable: AtomicBool::new(false),
    });
    services.conversations = Arc::new(Transcript {
        scopes: owners,
        block_marker: None,
        fail_next_user_write: AtomicBool::new(true),
        hold: Some(HeldResolution {
            conversation: bank.scope["conversationId"].as_str().unwrap().into(),
            entered,
            release: Mutex::new(held),
        }),
    });
    std::thread::scope(|scope| {
        let first = scope.spawn(|| bank.send(":read-only"));
        waiting
            .recv_timeout(std::time::Duration::from_secs(10))
            .unwrap();
        let mut command = bank.command(":read-only");
        command["workspace"]["conversationId"] = other["id"].clone();
        let (status, successful) = bank.post(RUNS, command);
        release.send(()).unwrap();
        assert_eq!(status, 200, "{successful}");
        let (status, failed) = first.join().unwrap();
        assert_eq!(status, 200, "{failed}");
        assert_ne!(failed["runId"], successful["runId"]);
        let (_, pending) = bank.post(RECEIPT, bank.scope.clone());
        assert_eq!(pending["runId"], failed["runId"]);
        assert_eq!(pending["received"], true);
        assert_eq!(successful["receipt"]["received"], true);
        assert!(bank.user_ids().is_empty());
        let rows = messages::list(
            &Context::new(bank.ctx.projects.clone()),
            workspace,
            other["id"].as_str().unwrap(),
        )
        .unwrap();
        assert_eq!(rows.iter().filter(|r| r.role == "user").count(), 1);
        assert_eq!(bank.reserves(), 2);
        // Keep both journals available until the synthetic actors have
        // committed their output. A receipt can precede the worker's exit.
        for answer in [&successful, &failed] {
            let run = answer["runId"].as_str().unwrap();
            let settled = wait_settled(&bank.runtime, &bank.ctx, run);
            assert!(settled.publication_error.is_none(), "{settled:?}");
            let events = bank.runtime.store.read_run(run).unwrap();
            assert!(events.iter().any(|e| e["kind"] == "run.finished"), "{run}");
        }
    });
}

#[test]
fn interrupted_preflight_reopens_the_same_draft_before_any_reservation() {
    let mut bank = Bank::new(false);
    let host = FaultHost { base: bank.owners(), lose_reply: false, crash_before_issue: true, recoverable: None,
        preflight_unavailable: AtomicBool::new(false) };
    Arc::get_mut(&mut bank.runtime).unwrap().services.host = Arc::new(host);
    assert!(std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| bank.send(":read-only"))).is_err());
    assert_eq!(bank.reserves(), 0);
    bank.reopen();
    assert!(bank.runtime.store.list_runs().unwrap().is_empty());
    assert!(bank.user_ids().is_empty());
    let (status, changed) = bank.send(":workspace");
    assert_eq!((status, &changed["error"]), (409, &json!("start_request_conflict")));
    let (status, first) = bank.send(":read-only");
    assert_eq!((status, &first["receipt"]["received"]), (200, &json!(true)), "{first}");
    let (_, second) = bank.send(":read-only");
    assert_eq!(first["runId"], second["runId"]);
    assert_eq!(bank.runtime.store.list_runs().unwrap().len(), 1);
    assert_eq!(bank.reserves(), 1);
    assert_eq!(bank.user_ids(), vec![format!("desktop-run-user:{}", first["runId"].as_str().unwrap())]);
}

fn check_unavailable_reservation_staging(race_replay: bool) {
    let mut bank = Bank::new(false);
    let dir = bank.runtime.store.journal_root().join("studio-send");
    let transcript = Transcript { scopes: bank.owners(), hold: None, fail_next_user_write: AtomicBool::new(false),
        block_marker: Some(dir.clone()) };
    Arc::get_mut(&mut bank.runtime).unwrap().services.conversations = Arc::new(transcript);
    bank.admit_without_dispatch(":read-only");
    let runs = bank.runtime.store.list_runs().unwrap();
    let run = runs[0]["runId"].as_str().unwrap();
    let ids = vec![format!("desktop-run-user:{run}")];
    assert_eq!(bank.user_ids(), ids);
    assert!(std::fs::read_dir(&dir).unwrap().any(|entry| entry.unwrap().path().is_dir()));
    bank.reopen();
    for foreign_tenant in [true, false] {
        let mut foreign = bank.ctx.clone();
        if foreign_tenant { foreign.projects.tenant_id.push_str("-foreign"); }
        else { foreign.projects.owner_id.push_str("-foreign"); }
        assert!(bank.runtime.repair_received_send(&foreign, run).is_err());
    }
    let (_, pending) = bank.post(RECEIPT, bank.scope.clone());
    assert_eq!(pending["received"], true);
    assert!(pending["claimSeq"].is_null());
    let start = std::sync::Barrier::new(2);
    std::thread::scope(|threads| {
        let worker = threads.spawn(|| {
            start.wait();
            bank.runtime.repair_received_send(&bank.ctx, run).unwrap()
        });
        start.wait();
        if race_replay {
            let (status, replayed) = bank.send(":read-only");
            assert_eq!((status, &replayed["runId"]), (200, &json!(run)), "{replayed}");
        }
        worker.join().unwrap();
    });
    let (_, repaired) = bank.post(RECEIPT, bank.scope.clone());
    assert_eq!(repaired["runId"], run);
    assert_eq!(repaired["received"], true);
    assert_eq!(repaired["claimSeq"].is_number(), race_replay, "{repaired}");
    assert_eq!(bank.user_ids(), ids);
    assert_eq!(bank.runtime.store.list_runs().unwrap().len(), 1);
    assert_eq!(bank.reserves(), 1);
    let history = bank.runtime.store.read_run(run).unwrap();
    assert_eq!(history.iter().filter(|e| e["kind"] == "run.checkpointed" && e["payload"]["sendDelivery"] == "claimed").count(), usize::from(race_replay));
}

#[test]
fn unavailable_reservation_staging_allows_authorized_restart() { check_unavailable_reservation_staging(false); }

#[test]
fn unavailable_reservation_staging_allows_one_concurrent_replay() { check_unavailable_reservation_staging(true); }

#[test]
fn replay_of_a_historical_start_preserves_its_run_row_and_execution() {
    let mut bank = Bank::new(false);
    let mut start = bank.command(":read-only");
    let mut tool = start.as_object_mut().unwrap().remove("send").unwrap();
    let (status, answer) = bank.post(RUNS, start);
    assert_eq!(status, 200, "{answer}");
    let run = answer["runId"].as_str().unwrap();
    tool["toolCallId"] = json!(format!("external_{run}"));
    bank.runtime.request_tool(&bank.ctx, run, &tool).unwrap();
    bank.runtime.execute(&bank.ctx, run).unwrap();
    wait_settled(&bank.runtime, &bank.ctx, run);
    let rows = bank.user_ids();
    assert_eq!(rows, vec![format!("desktop-run-user:{run}")]);
    let history = bank.runtime.store.read_run(run).unwrap();
    assert!(history.iter().any(|e| e["kind"] == "run.finished"), "historical execution must finish");
    bank.reopen();
    let (_, lookup) = bank.post(RECEIPT, bank.scope.clone());
    assert_eq!(lookup["status"], "accepted");
    assert_eq!(lookup["runId"], run);
    let mut command = bank.command(":read-only");
    command["send"]["toolInput"]["submittedAt"] = json!("2026-11-19T10:00:00Z");
    let (status, replay) = bank.post(RUNS, command);
    assert_eq!((status, &replay["error"]), (409, &json!("start_request_conflict")), "{replay}");
    assert_eq!(replay["runId"], run);
    assert_eq!(bank.reserves(), 1);
    assert_eq!(bank.user_ids(), rows);
    assert_eq!(bank.runtime.store.list_runs().unwrap().len(), 1);
    assert_eq!(bank.runtime.store.read_run(run).unwrap(), history);
}

#[test]
fn identical_resend_returns_the_first_answer_without_a_second_run() {
    let b = Bank::new(false);
    let (status, first) = b.send(":read-only");
    assert_eq!((status, &first["ok"]), (200, &json!(true)), "{first}");
    let rows = b.user_ids();
    let (status, again) = b.send(":read-only");
    assert_eq!((status, &again["ok"], &again["runId"]), (200, &json!(true), &first["runId"]), "{again}");
    assert_eq!(b.reserves(), 1);
    assert_eq!(b.user_ids(), rows);
    assert_eq!(b.runtime.store.list_runs().unwrap().len(), 1);
}
